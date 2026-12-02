// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, isAbsolute } from 'node:path'
import { canonicalDirectory, projectScopeError } from './native-project-identity.js'
import { bindConversationScope } from './native-conversation-scope.js'

const digest = value => createHash('sha256').update(value).digest('hex')

const hookSHAs = new Set([
  '93defa5d3808304a4ea05da79d95f40824c25fb2c78a9d9b23ffff70f5e876ff',
  '426171bdef9233a892d6398f5a3b51de27112eac16a3829b414686222d2f60b9',
  '0b538aff5abea5f202b11a623b020c2d0c492325703e2d097a362aaaafb5696a',
  'cc28bcb5d2b347c277f340479e1e2db552f676e0882198004cf30d8ad7bea10a',
])
// Approved Windows hook launcher images for the current installation and rollback.
const headlessSHAs = new Set([
  'b4e4dc1632755282ad7d96c13f92834d644497d94da96d8f1a22df2179ddba80',
  '048b3fdda1bf78e9e0f4fa038c5dc181d8fb4589cd14e57fd8f5888dd5b58cdf',
  '42b50d635d11ed4ee9eb774564efe855a3ffcea8807328cb6b0625853e516556',
])
const requiredStages = ['sessionStart','preToolUse','userPromptSubmit','preCompact','postCompact','stop']
const hookError = () => Object.assign(new Error('The registered Codex project hook or its native delivery could not be verified. Inspect the original; no automatic replay.'),{code:'LOCAL_AGENT_PROJECT_HOOK_UNVERIFIED'})
function isPolicyHook(row) {
  if (row.handlerType !== 'command' || typeof row.command !== 'string') return false
  const command = row.command.trim()
  const launch = /^(?:"([^"]+)"|(\S+))\s+--exec\s+(.+)$/u.exec(command)
  const match = /^(?:"([^"]+)"|(\S+))\s+-X\s+utf8\s+(?:"([^"]+)"|(\S+))$/u.exec(launch ? launch[3] : command)
  if (!match) return false
  const exe = match[1] || match[2], file = match[3] || match[4]
  if (!isAbsolute(exe) || !isAbsolute(file) || !/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/iu.test(basename(exe))) return false
  if (!['codex-hook.py','constitution_gate.py'].includes(basename(file).toLowerCase())) return false
  try {
    if (launch) {
      const wrapper = launch[1] || launch[2]
      if (!isAbsolute(wrapper) || basename(wrapper).toLowerCase() !== 'codex-headless.exe' ||
          !statSync(wrapper).isFile() || !headlessSHAs.has(digest(readFileSync(realpathSync.native(wrapper))))) return false
    }
    if (!statSync(exe).isFile()) return false
    let bytes = readFileSync(realpathSync.native(file))
    if (basename(file).toLowerCase() === 'constitution_gate.py') {
      const shim = /^import runpy\nrunpy\.run_path\('([^'\r\n]+)', run_name='__main__'\)\n?$/u.exec(bytes.toString('utf8').replace(/^\uFEFF/u,'').replace(/\r\n/g,'\n'))
      if (!shim || !isAbsolute(shim[1])) return false
      bytes = readFileSync(realpathSync.native(shim[1]))
    }
    return hookSHAs.has(digest(bytes))
  } catch { return false }
}
async function verifyHooks(peer,cwd) {
  const list = await peer.request('hooks/list',{cwds:[cwd]},{timeout:8000})
  const entry = list?.data?.find(row => canonicalDirectory(row.cwd) === canonicalDirectory(cwd))
  if (!entry || entry.errors?.length || !Array.isArray(entry.hooks)) throw hookError()
  let stop, preTool, prompt
  for (const stage of requiredStages) {
    const policies=entry.hooks.filter(row => row.eventName === stage && isPolicyHook(row))
    if (policies.length !== 1 || !policies[0].enabled || !['managed','trusted'].includes(policies[0].trustStatus) ||
        policies[0].async === true || (policies[0].matcher && policies[0].matcher!=='*')) throw hookError()
    if (stage === 'stop' || stage === 'preToolUse' || stage === 'userPromptSubmit') {
      const { displayOrder, sourcePath } = policies[0]
      if (!Number.isInteger(displayOrder) || typeof sourcePath !== 'string' || !sourcePath) throw hookError()
      if (stage === 'stop') stop = { displayOrder, sourcePath }
      else if (stage === 'preToolUse') preTool = { displayOrder, sourcePath }
      else prompt = { displayOrder, sourcePath }
    }
  }
  return { ...stop, preTool, prompt }
}

export async function bindCodexProject(rt, live, cwd) {
  const owner = bindConversationScope(rt,live,cwd,'codex')
  if (!owner) return undefined
  const {scope} = owner
  let nativeId = live.cliSessionId, confirmed = false, closed = false, observed = false
  function verify() {
    if (closed) throw projectScopeError(true)
    owner.verify()
  }
  const token = randomBytes(32).toString('hex')
  const server = createServer((req,res) => {
    const respond = (code,value) => {
      res.writeHead(code,{'content-type':'application/json','cache-control':'no-store','connection':'close'})
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'POST' || req.url !== '/' || req.headers.authorization !== 'Bearer '+token) return respond(403,{})
    let size = 0, chunks = []
    req.on('error', () => { res.destroy() })
    req.on('data', c => { size += c.length; if (size <= 8192) chunks.push(c); else req.destroy() })
    req.on('end', () => {
      try {
        verify()
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (typeof body.nativeId !== 'string' || !body.nativeId || canonicalDirectory(body.cwd) !== scope.dir) throw projectScopeError()
        if (!confirmed && body.event === 'SessionStart' && (!nativeId || body.nativeId === nativeId)) return respond(200,{kind:'defer'})
        if (!confirmed || body.nativeId !== nativeId) throw projectScopeError()
        if (body.event === 'openingDelivered') {
          if (scope.kind !== 'bound' || !/^[0-9a-f]{64}$/u.test(body.packet ?? '')) throw hookError()
          observed = true
        } else if (['sessionstart','precompact','postcompact'].includes(String(body.event).toLowerCase())) {
          observed = scope.kind === 'outside'
        } else if (scope.kind === 'outside') observed = true
        respond(200,{kind:scope.kind})
      } catch { respond(409,{}) }
    })
  })
  server.requestTimeout = 4000
  server.headersTimeout = 4000
  await new Promise((resolve,reject) => { server.once('error', reject); server.listen(0,'127.0.0.1',resolve) })
  server.unref()
  return {
    env:{HARNESS_CONSTITUTION_BINDING:'dsbot-session-v1',HARNESS_GATE_BOOT_ID:randomUUID(),
      DSBOT_CODEX_SCOPE_PORT:String(server.address().port),DSBOT_CODEX_SCOPE_TOKEN:token},
    verify,
    verifyNative: peer => verifyHooks(peer,cwd),
    verifyDelivery() {
      verify()
      if (!observed) throw hookError()
    },
    confirm(id) {
      verify()
      if (typeof id !== 'string' || !id || (nativeId && nativeId !== id)) throw projectScopeError()
      owner.confirm(id)
      nativeId=id;confirmed=true
    },
    close() { closed=true;server.close();server.closeAllConnections() },
  }
}
