// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nativeHarnessRoot } from './acp.js'
import { classifyHostProjectScope, projectScopeError, sameScope } from './native-project-identity.js'

const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const digest = value => createHash('sha256').update(value).digest('hex')

export function bindConversationScope(rt, live, cwd, provider) {
  if (!['cursor','codex','antigravity','dsh'].includes(provider)) throw projectScopeError()
  const root = typeof rt?.harnessRoot === 'string' && rt.harnessRoot ? rt.harnessRoot : nativeHarnessRoot()
  const config = join(root,'config',process.env.DSBOT_POLICY_GATE_FILENAME || 'policy-gate.json')
  if (!existsSync(config)) {
    if (provider === 'cursor' || provider === 'antigravity' || process.env.HARNESS_CONSTITUTION_BINDING || existsSync(join(root,'config','harnesses.json'))) throw projectScopeError()
    return undefined
  }
  const meta = {hostSessionId:live.sessionId, contextKey:live.contextKey ?? live.sessionId}
  const current = () => {
    if (!rt.isBotSession(meta.hostSessionId)) throw projectScopeError(true)
    return classifyHostProjectScope(read(config),rt.state,meta,cwd)
  }
  const scope = current()
  const dir = join(root,'gate-state',provider,'session-bindings')
  const fileFor = id => join(dir,digest(id)+'.json')
  function verify() {
    if (!sameScope(current(),scope)) throw projectScopeError(true)
  }
  function confirmRecord(file,id) {
    if (!existsSync(file)) throw projectScopeError(true)
    const receipt = read(file)
    if (receipt.nativeId !== id || !sameScope(scope,receipt.scope)) throw projectScopeError(true)
  }
  if (live.cliSessionId) confirmRecord(fileFor(live.cliSessionId),live.cliSessionId)
  return {
    scope, verify,
    confirm(id) {
      verify()
      if (typeof id !== 'string' || !id || (live.cliSessionId && live.cliSessionId !== id)) throw projectScopeError(true)
      mkdirSync(dir,{recursive:true,mode:0o700})
      const file = fileFor(id)
      if (!existsSync(file)) {
        const temp=join(dir,randomUUID()+'.tmp')
        try {
          writeFileSync(temp,JSON.stringify({nativeId:id,scope}),{flag:'wx',mode:0o600})
          try { linkSync(temp,file) } catch (err) { if (err.code !== 'EEXIST') throw err }
        } finally { if (existsSync(temp)) unlinkSync(temp) }
      }
      confirmRecord(file,id)
    },
  }
}
