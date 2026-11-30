import { join, isAbsolute, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, rmSync, realpathSync } from 'node:fs'

// root由真实宿主exe布局取得，owner由落盘状态取得；不读取模型正文/显示名。
export async function bindOpenCodeProject({ root, hostSessionId, contextKey, cwd }) {
  if (!isAbsolute(root ?? '') || ![hostSessionId,contextKey].every(v => typeof v === 'string' && v)) {
    throw Object.assign(new Error('OpenCode has no verified host project owner.'), {code:'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED'})
  }
  const modulePath = join(root,'bridges','opencode-project-scope.mjs')
  const api = await import(pathToFileURL(modulePath).href)
  const meta = {hostRoot:root,hostPid:process.pid,purpose:'session',hostSessionId,contextKey}
  const scope = api.scopeFor(meta,cwd), record = {meta,scope}, bootId = 'dsbot-opencode-'+randomUUID()
  const bindingFile = api.createRuntimeBinding(meta,scope,bootId)
  const digest = value => createHash('sha256').update(value).digest('hex'), original = digest(readFileSync(bindingFile))
  let closed = false
  const check = () => {
    if (closed) throw api.projectScopeError(true)
    api.checkPrompt(record)
    return scope
  }
  return {
    env: {DSBOT_NATIVE_PROJECT_BINDING_FILE:bindingFile,DSBOT_OPENCODE_SCOPE_MODULE:modulePath,HARNESS_GATE_BOOT_ID:bootId},
    check,
    checkLoad: id => {check();api.checkLoad(id,scope)},
    remember: id => {check();api.rememberScope(id,scope)},
    close() {
      if (closed) return
      closed = true
      try {
        // 仅回收本对象创建且字节未变的这一个临时descriptor；持久native scope receipt保留。
        const parent = realpathSync.native(dirname(bindingFile)), expected = realpathSync.native(join(root,'gate-state','opencode','process-bindings'))
        if (parent === expected && digest(readFileSync(bindingFile)) === original) rmSync(bindingFile)
      } catch {}
    },
  }
}
