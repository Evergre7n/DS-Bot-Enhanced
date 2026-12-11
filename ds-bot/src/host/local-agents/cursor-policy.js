// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Share the effective DS Bot session preset with the native preToolUse hook.
// Each Cursor child has its own capability file. A missing binding denies tool execution.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'

const ENTRY_SHA = '13dd7d003cbe82d8e3c2d1e22a2e889fd444d5b92f0a2e183dc4052e20f503d8'
export const LEGACY_POLICY_SHA = 'b665a73f66f49f61edbea3c36c8307130fc4994887ad32d0f4f566d198418ab7'
export const PREV_WORKSPACE_WRITE_POLICY_SHA = '94a5676e374083498d5fa8ab96cb05c61aa30f73d00e207596fcc80762da5fd9'
export const WORKSPACE_WRITE_MEMORY_POLICY_SHA = '171681db798725c799ac09b80c70beb0b1aabc483ecbf9558065630c5f6101df'
export const PEER_INTENT_POLICY_SHA = '153f4fd7093e89d978577e9df39cbf6ef9872dca1f8eeea7c34265d47ed3a57d'
export const REMEDIATED_0310_POLICY_SHA = 'c59a1ad8b92f850b778e2977e55d08e94d271be10cf3fb7e12071f458cb1cf7f'
export const BROWSER_0310_POLICY_SHA = 'b0265f21be599107a720bebd0ef7f323a7eb88fe63a31409fbfef8f5b5d278e0'
const POLICY_SHAS = new Set([LEGACY_POLICY_SHA, PREV_WORKSPACE_WRITE_POLICY_SHA, WORKSPACE_WRITE_MEMORY_POLICY_SHA, PEER_INTENT_POLICY_SHA, REMEDIATED_0310_POLICY_SHA, BROWSER_0310_POLICY_SHA])
const supported = new Set(['read-only', 'workspace-write', 'danger-full-access'])

// Host team tools permitted under `read-only` (and `workspace-write`): includes both
// 0.3.6 (`recall`) and 0.3.10 (`bot_recall`) read-only memory lookup plus read-safe team tools.
export const CURSOR_READ_ONLY_HOST_TOOLS = Object.freeze([
  'ask_user', 'message_bot', 'send_to_group', 'post_to_group', 'report_to_user',
  'get_peer_reply_intent', 'attach_peer_reply_images',
  'read_bot_chats', 'read_group_chat', 'read_own_chat', 'list_bots',
  'image_attachments', 'list_bot_models', 'list_capabilities',
  'schedule_list', 'schedule_view', 'schedule_create', 'schedule_edit',
  'recall', 'bot_recall', 'skill', 'use_pack', 'drop_pack', 'approve_agent_action',
  'task_list', 'task_read', 'read_browser', 'read_document', 'list_secrets', 'list_connectors',
])

// Team memory & workspace-scoped tools permitted in `workspace-write` and `danger-full-access`,
// but refused in `read-only`.
export const CURSOR_WORKSPACE_WRITE_HOST_TOOLS = Object.freeze([
  'remember', 'forget', 'bot_remember', 'bot_forget',
  'group_todo', 'task_start', 'task_send', 'task_stop', 'show_view', 'request_secret', 'request_connector',
  'browser_open', 'browser_snapshot', 'browser_click', 'browser_upload', 'browser_type', 'browser_select',
  'browser_press', 'browser_tabs', 'browser_back', 'browser_screenshot', 'browser_handoff', 'browser_resume',
  'computer_handoff',
])

const READ_ONLY_HOST_SET = new Set(CURSOR_READ_ONLY_HOST_TOOLS)
const WORKSPACE_WRITE_HOST_SET = new Set([...CURSOR_READ_ONLY_HOST_TOOLS, ...CURSOR_WORKSPACE_WRITE_HOST_TOOLS])

function bareDsbotToolName(rawName) {
  if (typeof rawName !== 'string' || rawName === '') return undefined
  for (const prefix of ['mcp__dsbot__', 'mcp_dsbot_', 'dsbot__', 'dsbot:', 'dsbot/', 'MCP:']) {
    if (rawName.startsWith(prefix)) return rawName.slice(prefix.length)
  }
  return rawName
}

export function cursorAllowsHostTool(preset, rawToolName) {
  const name = bareDsbotToolName(rawToolName)
  if (!name) return false
  if (preset === 'danger-full-access') return true
  if (preset === 'workspace-write') return WORKSPACE_WRITE_HOST_SET.has(name)
  if (preset === 'read-only') return READ_ONLY_HOST_SET.has(name)
  return false
}

const sessions = new Map()
const problem = detail => Object.assign(new Error('Cursor permission enforcement is unavailable. ' + detail), { code: 'LOCAL_AGENT_PERMISSION' })
const fingerprint = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
const sameFile = (a, b) => {
  const left = realpathSync.native(a), right = realpathSync.native(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

// Isolated and official entries differ only in two instance-owned configuration paths.
function entryFingerprint(entry, harnessRoot) {
  const root = realpathSync.native(harnessRoot).split(sep).join('/')
  let contents = readFileSync(entry, 'utf8')
  for (const name of [process.env.DSBOT_POLICY_GATE_FILENAME || 'policy-gate.json', 'harnesses.json']) {
    const suffix = '/config/' + name
    const parts = contents.split(root + suffix)
    if (parts.length !== 2) throw problem('The Cursor hook is bound to a different instance.')
    contents = parts.join((process.env.DSBOT_CANONICAL_ROOT || '<DSBOT_ROOT>') + suffix)
  }
  return createHash('sha256').update(contents).digest('hex')
}

export function verifyCursorHook(harnessRoot) {
  const config = read(join(harnessRoot, 'config', 'harnesses.json')).instances?.cursor
  const env = config?.environment ?? {}
  if (!Array.isArray(config?.args) || !config.args.length || !isAbsolute(config.args[0]) ||
      Object.keys(env).some(key => /^DSBOT_CURSOR_POLICY_/i.test(key))) throw problem('Check the managed Cursor launcher.')
  const home = process.platform === 'win32' ? env.USERPROFILE ?? homedir() : env.HOME ?? homedir()
  const entry = join(dirname(config.args[0]), 'cursor-entry.mjs')
  const policy = join(dirname(entry), 'cursor-policy.mjs')
  const hooks = read(join(home, '.cursor', 'hooks.json')).hooks
  const registeredHook = (hook) => {
    if (hook.failClosed !== true || (hook.matcher && hook.matcher !== '*') || hook.type && hook.type !== 'command') return false
    const parts = /^\s*"([^"]+)"\s+"([^"]+)"\s*$/.exec(hook.command ?? '')
    return parts && isAbsolute(parts[1]) && isAbsolute(parts[2]) && /^node(?:\.exe)?$/i.test(basename(parts[1])) &&
      statSync(parts[1]).isFile() && sameFile(parts[2], entry)
  }
  const registered = ['preToolUse', 'beforeMCPExecution'].every(stage =>
    Array.isArray(hooks?.[stage]) && hooks[stage].some(registeredHook))
  if (!registered || entryFingerprint(entry, harnessRoot) !== ENTRY_SHA || !POLICY_SHAS.has(fingerprint(policy))) {
    throw problem('Restore the registered fail-closed Cursor permission hook.')
  }
}

export function publishCursorPermission(sessionId, readPreset) {
  const current = [...(sessions.get(sessionId) ?? [])]
  if (!current.length) return
  try {
    const preset = readPreset()
    for (const binding of current) binding.set(preset)
  } catch (error) {
    for (const binding of current) {
      try { binding.revoke() } catch { /* The revoked binding already denies further actions. */ }
    }
    throw error
  }
}

export function bindCursorPermission(harnessRoot, sessionId, cwd, currentPreset, stopChild, mcpURL, currentOwner) {
  if (!sessionId || typeof currentPreset !== 'function' || !isAbsolute(cwd)) throw problem('The caller has no bound DS Bot session.')
  const ownerId = currentOwner?.()
  if (typeof ownerId !== 'string' || !ownerId) throw problem('The current session has no project owner.')
  verifyCursorHook(harnessRoot)
  const parent = join(harnessRoot, 'data', 'runtime', 'cursor-permissions')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(parent, 'session-'))
  const path = join(dir, 'policy.json')
  const workspace = realpathSync.native(cwd)
  let rev = 0, active = true, preset
  const socketName = 'dsbot-cursor-' + randomUUID()
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + socketName : join(tmpdir(), socketName + '.sock')
  const token = randomBytes(32).toString('hex')
  const snapshot = () => ({ version: 1, sessionId, ownerId, preset, cwd: workspace })
  const observations = createCursorPolicyObserver()
  const server = createServer((socket) => {
    let frame = ''
    socket.setEncoding('utf8').setTimeout(30_000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('data', async (chunk) => {
      frame += chunk
      if (frame.length > 65_536) return socket.destroy()
      if (!frame.includes('\n')) return
      socket.pause()
      try {
        const req = JSON.parse(frame.trim())
        if (!active || !supported.has(preset) || req.sessionId !== sessionId || req.token !== token) return socket.destroy()
        if (req.kind === 'cursor-policy-observation-bind' || req.kind === 'cursor-policy-observation') {
          const result = req.kind === 'cursor-policy-observation-bind' ? observations.bind(req) : observations.observe(req)
          socket.end(JSON.stringify(result) + '\n')
          return
        }
        const observed = rev
        const latest = await currentPreset()
        if (!active || currentOwner() !== ownerId || socket.destroyed) return socket.destroy()
        if (observed === rev) set(latest)
        socket.end(JSON.stringify(snapshot()) + '\n')
      } catch { socket.destroy() }
    })
  })
  server.maxConnections = 128
  const listening = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipe, () => {
      server.removeListener('error', reject)
      server.on('error', () => binding.revoke())
      server.unref()
      resolve()
    })
  })
  const set = (next) => {
    if (!active || !supported.has(next)) throw problem('Select a supported permission preset for this session.')
    const data = JSON.stringify({ version: 1, sessionId, ownerId, preset: next, cwd: workspace })
    if (preset === next && existsSync(path) && readFileSync(path, 'utf8') === data) return
    const tmp = join(dir, randomUUID() + '.tmp')
    try {
      writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
      renameSync(tmp, path)
      preset = next
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp)
    }
  }
  const binding = {
    get preset() { return preset },
    allowsHostTool(toolName) { return cursorAllowsHostTool(preset, toolName) },
    beginPrompt(nativeSessionId, inputTurnId) { observations.begin(nativeSessionId, inputTurnId) },
    finishPrompt(nativeSessionId, inputTurnId) { return observations.finish(nativeSessionId, inputTurnId) },
    cancelPrompt(nativeSessionId, inputTurnId) { observations.cancel(nativeSessionId, inputTurnId) },
    env: { ...(mcpURL ? { DSBOT_CURSOR_POLICY_MCP_URL: mcpURL } : {}), DSBOT_CURSOR_POLICY_VERSION: '1', DSBOT_CURSOR_POLICY_SESSION: sessionId, DSBOT_CURSOR_POLICY_PATH: path, DSBOT_CURSOR_POLICY_PIPE: pipe, DSBOT_CURSOR_POLICY_TOKEN: token },
    set(next) { rev++; set(next) },
    async refresh() {
      try {
        await listening
        verifyCursorHook(harnessRoot)
        const observed = rev
        const next = await currentPreset()
        if (!active || currentOwner() !== ownerId) throw problem('This session permission binding has expired.')
        if (observed === rev) set(next)
      } catch (error) {
        binding.revoke()
        throw error
      }
    },
    revoke() {
      if (!active) return
      active = false
      try {
        if (server.listening) server.close()
        if (existsSync(path)) unlinkSync(path)
      } finally { stopChild() }
    },
    close() {
      const live = sessions.get(sessionId)
      if (live) {
        live.delete(binding)
        if (!live.size) sessions.delete(sessionId)
      }
      active = false
      if (server.listening) server.close()
      if (existsSync(path)) unlinkSync(path)
      if (existsSync(dir)) rmdirSync(dir)
    },
  }
  if (!sessions.has(sessionId)) sessions.set(sessionId, new Set())
  sessions.get(sessionId).add(binding)
  return binding
}

// Exact native-hook observations are scoped to one ACP input, never model text.
export function createCursorPolicyObserver() {
  let active
  const retired = new Set()
  const valid = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0')
  const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  const hash = value => createHash('sha256').update(value).digest('hex')
  const owned = req => active && req.nativeSessionId === active.nativeSessionId && valid(req.toolUseId)
    && hex(req.actionSHA256) && valid(req.toolName)
  return {
    begin(nativeSessionId, inputTurnId) {
      if (active || !valid(nativeSessionId) || !(Number.isSafeInteger(inputTurnId) || valid(inputTurnId))) throw problem('Cursor input observation ownership is invalid.')
      active = { nativeSessionId, inputTurnId, nonce: randomBytes(32).toString('hex'), actions: new Map(), events: new Set() }
    },
    bind(req) {
      if (!owned(req) || retired.has(req.toolUseId) || !['preToolUse', 'postToolUse'].includes(req.stage)) return { accepted: false }
      let entry = active.actions.get(req.toolUseId)
      if (!entry && req.stage === 'preToolUse' && active.actions.size < 256) {
        entry = { toolUseIdSHA256: hash(req.toolUseId), actionSHA256: req.actionSHA256, toolName: req.toolName, observed: false, denied: false, resolved: false }
        active.actions.set(req.toolUseId, entry)
      }
      if (!entry || entry.actionSHA256 !== req.actionSHA256 || entry.toolName !== req.toolName) return { accepted: false }
      return { accepted: true, inputNonce: active.nonce }
    },
    observe(req) {
      if (!owned(req) || req.inputNonce !== active.nonce) return { accepted: false }
      const entry = active.actions.get(req.toolUseId)
      if (!entry || entry.actionSHA256 !== req.actionSHA256 || entry.toolName !== req.toolName
          || !(req.stage === 'preToolUse' && ['allow', 'deny'].includes(req.decision) || req.stage === 'postToolUse' && req.decision === 'success')) return { accepted: false }
      const id = JSON.stringify([req.stage, req.toolUseId, req.actionSHA256, req.decision])
      if (active.events.has(id)) return { accepted: true, duplicate: true }
      active.events.add(id)
      if (req.stage === 'preToolUse') {
        entry.observed = true
        if (req.decision === 'deny') {
          entry.denied = true
          entry.code = /^[A-Z_]{1,80}$/.test(req.code ?? '') ? req.code : 'POLICY_DENIED'
        }
      } else {
        // A successful unrelated read cannot resolve a refused operation.
        for (const previous of active.actions.values()) {
          if (previous.denied && previous.actionSHA256 === entry.actionSHA256 && previous.toolName === entry.toolName) previous.resolved = true
        }
      }
      return { accepted: true }
    },
    finish(nativeSessionId, inputTurnId) {
      if (!active || active.nativeSessionId !== nativeSessionId || active.inputTurnId !== inputTurnId) throw problem('Cursor result observation ownership is invalid.')
      const result = active; active = undefined
      for (const id of result.actions.keys()) retired.add(id)
      const entries = [...result.actions.values()], denied = entries.filter(v => v.denied), unresolved = denied.filter(v => !v.resolved)
      const incomplete = entries.some(v => !v.observed)
      if (!denied.length && !incomplete) return undefined
      return {
        version: 1,
        source: 'cursor-policy',
        nativeSessionId,
        inputTurnId,
        status: incomplete ? 'native_policy_observation_incomplete' : unresolved.length ? 'native_permission_denied' : 'completed_after_native_permission_denial',
        deniedCount: denied.length,
        unresolvedCount: unresolved.length,
        resolvedCount: denied.length - unresolved.length,
        actions: denied.map(({ toolUseIdSHA256, actionSHA256, toolName, code, resolved }) => ({ toolUseIdSHA256, actionSHA256, toolName, code, resolved })),
      }
    },
    cancel(nativeSessionId, inputTurnId) {
      if (active?.nativeSessionId === nativeSessionId && active.inputTurnId === inputTurnId) {
        for (const id of active.actions.keys()) retired.add(id)
        active = undefined
      }
    },
  }
}
