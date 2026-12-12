// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, sep } from 'node:path'
import { Worker } from 'node:worker_threads'
import { canonicalDirectory, projectScopeError } from './native-project-identity.js'
import { bindConversationScope } from './native-conversation-scope.js'

const digest = value => createHash('sha256').update(value).digest('hex')

// 仅使用工作区内的配置，避免隔离席位继承宿主 Codex 数据。
export function isolatedCodexHomeFor(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  const candidate = join(cwd, '.codex-home')
  if (!existsSync(join(candidate, 'config.toml'))) return undefined
  try {
    const realCwd = realpathSync.native(cwd)
    const realHome = realpathSync.native(candidate)
    const norm = value => (process.platform === 'win32' ? value.toLowerCase() : value)
    if (!norm(realHome).startsWith(norm(realCwd) + sep)) return undefined
    return realHome
  } catch {
    return undefined
  }
}

const hookSHAs = new Set([
  '93defa5d3808304a4ea05da79d95f40824c25fb2c78a9d9b23ffff70f5e876ff',
  '426171bdef9233a892d6398f5a3b51de27112eac16a3829b414686222d2f60b9',
  '0b538aff5abea5f202b11a623b020c2d0c492325703e2d097a362aaaafb5696a',
  'cc28bcb5d2b347c277f340479e1e2db552f676e0882198004cf30d8ad7bea10a',
  'd85d99d3f9f5b81f33b24d21278e6172e093e57577b2f4ddc14fcf619fce2301',
  'e7af914c02287fdd8976306c8fae41d67c841ee409c1c73df7e6ff47762a4594',
  '7a9433ab486b1c1b1a047538b7fc36e350e3ee32712a2649209bfef24b46fe8c',
  'b3588831d2cf7fceb70c9041e4b92822944e5699b3f298c59ac730a6010ed2cb',
  '2502efbb13a4cf69c43f021588f0024022a192e63d9b6ac9efd2d7637738c458',
])
// Approved Windows hook launcher images for the current installation and rollback.
const headlessSHAs = new Set([
  'b4e4dc1632755282ad7d96c13f92834d644497d94da96d8f1a22df2179ddba80',
  '048b3fdda1bf78e9e0f4fa038c5dc181d8fb4589cd14e57fd8f5888dd5b58cdf',
  '42b50d635d11ed4ee9eb774564efe855a3ffcea8807328cb6b0625853e516556',
])
const requiredStages = ['sessionStart', 'preToolUse', 'userPromptSubmit', 'preCompact', 'postCompact', 'stop']
const hookError = () => Object.assign(
  new Error('The registered Codex project hook or its native delivery could not be verified. Inspect the original; no automatic replay.'),
  { code: 'LOCAL_AGENT_PROJECT_HOOK_UNVERIFIED' },
)

function isPolicyHook(row) {
  if (row.handlerType !== 'command' || typeof row.command !== 'string') return false
  const command = row.command.trim()
  const launch = /^(?:"([^"]+)"|(\S+))\s+--exec\s+(.+)$/u.exec(command)
  const match = /^(?:"([^"]+)"|(\S+))\s+-X\s+utf8\s+(?:"([^"]+)"|(\S+))$/u.exec(launch ? launch[3] : command)
  if (!match) return false
  const exe = match[1] || match[2], file = match[3] || match[4]
  if (!isAbsolute(exe) || !isAbsolute(file) || !/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/iu.test(basename(exe))) return false
  if (!['codex-hook.py', 'constitution_gate.py'].includes(basename(file).toLowerCase())) return false
  try {
    if (launch) {
      const wrapper = launch[1] || launch[2]
      if (!isAbsolute(wrapper) || basename(wrapper).toLowerCase() !== 'codex-headless.exe'
          || !statSync(wrapper).isFile() || !headlessSHAs.has(digest(readFileSync(realpathSync.native(wrapper))))) return false
    }
    if (!statSync(exe).isFile()) return false
    let bytes = readFileSync(realpathSync.native(file))
    if (basename(file).toLowerCase() === 'constitution_gate.py') {
      const shim = /^import runpy\nrunpy\.run_path\('([^'\r\n]+)', run_name='__main__'\)\n?$/u.exec(bytes.toString('utf8').replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n'))
      if (!shim || !isAbsolute(shim[1])) return false
      bytes = readFileSync(realpathSync.native(shim[1]))
    }
    return hookSHAs.has(digest(bytes))
  } catch { return false }
}

async function verifyHooks(peer, cwd) {
  const list = await peer.request('hooks/list', { cwds: [cwd] }, { timeout: 12_000 })
  const entry = list?.data?.find(row => canonicalDirectory(row.cwd) === canonicalDirectory(cwd))
  if (!entry || entry.errors?.length || !Array.isArray(entry.hooks)) throw hookError()
  let stop, preTool, prompt
  for (const stage of requiredStages) {
    const policies = entry.hooks.filter(row => row.eventName === stage && isPolicyHook(row))
    if (policies.length !== 1 || !policies[0].enabled || !['managed', 'trusted'].includes(policies[0].trustStatus)
        || policies[0].async === true || (policies[0].matcher && policies[0].matcher !== '*')) throw hookError()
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

const STATE_CONFIRMED = 0
const STATE_OBSERVED = 1
const STATE_CLOSED = 2
const STATE_RECONFIRM_PENDING = 3
const STATE_NATIVE_ID_LEN = 4
const NATIVE_ID_OFFSET = 64
const NATIVE_ID_CAP = 448

// Dedicated off-main-thread loopback HTTP scope responder: immune to Host main-thread
// event-loop stalls (e.g. large state.json flushes across 25+ concurrent bots).
const SCOPE_WORKER_CODE = `
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const { sab, token, scopeKind, scopeDir, allowedDirs } = workerData;
const state = new Int32Array(sab, 0, 16);

function canonicalDir(value) {
  if (typeof value !== 'string' || !value || value.includes('\\0') || !path.isAbsolute(value)) {
    throw new Error('invalid path');
  }
  const real = fs.realpathSync.native(value);
  if (!fs.statSync(real).isDirectory()) throw new Error('not directory');
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function resolveScopeDir(value) {
  if (typeof value !== 'string' || !value || value.includes('\\0') || !path.isAbsolute(value)) {
    throw new Error('invalid path');
  }
  const normalized = path.resolve(value);
  try {
    return canonicalDir(normalized);
  } catch {
    let cursor = path.dirname(normalized);
    const tail = [path.basename(normalized)];
    while (cursor && cursor !== path.dirname(cursor)) {
      try {
        const base = canonicalDir(cursor);
        const joined = path.join(base, ...tail.reverse());
        return process.platform === 'win32' ? joined.toLowerCase() : joined;
      } catch {
        tail.push(path.basename(cursor));
        cursor = path.dirname(cursor);
      }
    }
    throw new Error('unresolved ancestor');
  }
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function currentNativeId() {
  const len = Atomics.load(state, ${STATE_NATIVE_ID_LEN});
  if (len <= 0 || len > ${NATIVE_ID_CAP}) return '';
  return Buffer.from(sab, ${NATIVE_ID_OFFSET}, len).toString('utf8');
}

const server = http.createServer((req, res) => {
  const respond = (code, value) => {
    res.writeHead(code, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'connection': 'close',
    });
    res.end(JSON.stringify(value));
  };
  if (Atomics.load(state, ${STATE_CLOSED}) !== 0) return respond(409, {});
  if (req.method !== 'POST' || req.url !== '/' || req.headers.authorization !== 'Bearer ' + token) {
    return respond(403, {});
  }
  let size = 0;
  const chunks = [];
  req.on('error', () => { res.destroy(); });
  req.on('data', (c) => {
    size += c.length;
    if (size <= 8192) chunks.push(c);
    else req.destroy();
  });
  req.on('end', () => {
    try {
      if (Atomics.load(state, ${STATE_CLOSED}) !== 0) return respond(409, {});
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (typeof body?.nativeId !== 'string' || !body.nativeId) return respond(409, {});
      const reqDir = resolveScopeDir(body.cwd);
      const isConfirmed = Atomics.load(state, ${STATE_CONFIRMED}) === 1;
      const expectedId = currentNativeId();

      if (!isConfirmed && body.event === 'SessionStart' && (!expectedId || body.nativeId === expectedId)) {
        if (!inside(scopeDir, reqDir) && !allowedDirs.some(base => inside(base, reqDir))) {
          return respond(409, {});
        }
        return respond(200, { kind: 'defer' });
      }
      if (!isConfirmed || body.nativeId !== expectedId) return respond(409, {});
      if (!allowedDirs.some(base => inside(base, reqDir))) return respond(409, {});

      if (body.event === 'openingDelivered') {
        if (scopeKind !== 'bound' || !/^[0-9a-f]{64}$/u.test(body.packet ?? '')) {
          return respond(409, {});
        }
        Atomics.store(state, ${STATE_RECONFIRM_PENDING}, 0);
        Atomics.store(state, ${STATE_OBSERVED}, 1);
      } else {
        const ev = String(body.event ?? '').toLowerCase();
        if (ev === 'sessionstart') {
          Atomics.store(state, ${STATE_RECONFIRM_PENDING}, 0);
          Atomics.store(state, ${STATE_OBSERVED}, scopeKind === 'outside' ? 1 : 0);
        } else if (ev === 'precompact' || ev === 'postcompact') {
          if (scopeKind === 'outside') {
            Atomics.store(state, ${STATE_RECONFIRM_PENDING}, 0);
            Atomics.store(state, ${STATE_OBSERVED}, 1);
          } else if (Atomics.load(state, ${STATE_OBSERVED}) === 1) {
            Atomics.store(state, ${STATE_RECONFIRM_PENDING}, 1);
          } else {
            Atomics.store(state, ${STATE_OBSERVED}, 0);
          }
        } else if (scopeKind === 'outside') {
          Atomics.store(state, ${STATE_OBSERVED}, 1);
        }
      }
      respond(200, { kind: scopeKind });
    } catch {
      respond(409, {});
    }
  });
});

server.requestTimeout = 15000;
server.headersTimeout = 15000;
server.once('error', (err) => {
  parentPort?.postMessage({ type: 'error', message: err?.message || String(err) });
});
server.listen(0, '127.0.0.1', () => {
  parentPort?.postMessage({ type: 'ready', port: server.address().port });
});

parentPort?.on('message', (msg) => {
  if (msg?.type === 'close') {
    Atomics.store(state, ${STATE_CLOSED}, 1);
    server.close();
    server.closeAllConnections?.();
    process.exit(0);
  }
});
`

export async function bindCodexProject(rt, live, cwd) {
  const owner = bindConversationScope(rt, live, cwd, 'codex')
  if (!owner) return undefined
  const { scope } = owner
  const allowedDirs = Array.isArray(scope.allowedDirs) && scope.allowedDirs.length > 0
    ? scope.allowedDirs
    : [scope.dir]

  let nativeId = live.cliSessionId
  let closed = false

  const sab = new SharedArrayBuffer(512)
  const state = new Int32Array(sab, 0, 16)
  const idBuf = new Uint8Array(sab, NATIVE_ID_OFFSET, NATIVE_ID_CAP)

  const writeNativeId = (id) => {
    const bytes = Buffer.from(id, 'utf8')
    if (bytes.length === 0 || bytes.length > NATIVE_ID_CAP) throw projectScopeError()
    idBuf.set(bytes, 0)
    Atomics.store(state, STATE_NATIVE_ID_LEN, bytes.length)
  }
  if (typeof nativeId === 'string' && nativeId) writeNativeId(nativeId)

  function verify() {
    if (closed) throw projectScopeError(true)
    try {
      owner.verify()
    } catch (error) {
      Atomics.store(state, STATE_CLOSED, 1)
      throw error
    }
  }

  const token = randomBytes(32).toString('hex')
  const worker = new Worker(SCOPE_WORKER_CODE, {
    eval: true,
    workerData: {
      sab,
      token,
      scopeKind: scope.kind,
      scopeDir: scope.dir,
      allowedDirs,
    },
  })
  worker.unref()

  const port = await new Promise((resolve, reject) => {
    const onMessage = (msg) => {
      if (msg?.type === 'ready' && Number.isInteger(msg.port) && msg.port > 0) {
        cleanup()
        resolve(msg.port)
      } else if (msg?.type === 'error') {
        cleanup()
        reject(new Error(msg.message || 'Codex scope worker failed to listen'))
      }
    }
    const onError = (err) => { cleanup(); reject(err) }
    const onExit = (code) => { cleanup(); reject(new Error(`Codex scope worker exited early (${code})`)) }
    const cleanup = () => {
      worker.off('message', onMessage)
      worker.off('error', onError)
      worker.off('exit', onExit)
    }
    worker.on('message', onMessage)
    worker.once('error', onError)
    worker.once('exit', onExit)
  })

  const scopeTimer = setInterval(() => {
    if (closed) return
    try {
      owner.verify()
    } catch {
      Atomics.store(state, STATE_CLOSED, 1)
    }
  }, 2_000)
  scopeTimer.unref?.()

  return {
    env: {
      HARNESS_CONSTITUTION_BINDING: 'dsbot-session-v1',
      HARNESS_GATE_BOOT_ID: randomUUID(),
      DSBOT_CODEX_SCOPE_PORT: String(port),
      DSBOT_CODEX_SCOPE_TOKEN: token,
    },
    verify,
    verifyNative: peer => verifyHooks(peer, cwd),
    verifyDelivery(opts) {
      verify()
      if (Atomics.load(state, STATE_OBSERVED) !== 1) throw hookError()
      if (opts?.final === true && Atomics.load(state, STATE_RECONFIRM_PENDING) !== 0) throw hookError()
    },
    confirm(id) {
      verify()
      if (typeof id !== 'string' || !id || (nativeId && nativeId !== id)) throw projectScopeError()
      owner.confirm(id)
      writeNativeId(id)
      Atomics.store(state, STATE_CONFIRMED, 1)
      nativeId = id
    },
    close() {
      if (closed) return
      closed = true
      Atomics.store(state, STATE_CLOSED, 1)
      clearInterval(scopeTimer)
      try { worker.postMessage({ type: 'close' }) } catch {}
      void worker.terminate().catch(() => {})
    },
  }
}
