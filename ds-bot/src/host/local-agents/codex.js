// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// The Codex app-server engine: `codex app-server --listen stdio://`, one
// JSON-RPC process per route that multiplexes threads. DS Bot Sessions map to
// threads; turns stream item notifications back.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterProcessOutput } from './lines.js'
import { JsonRpcPeer, wireProcess, EventQueue, writeJsonRpcMessage } from './jsonrpc.js'
import { cleanEnv, findEngineExecutable, isStoreCodex, spawnAgent } from './discover.js'

const EFFORT_LABELS = Object.freeze({
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
})

const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1']

function mergeNoProxy(existing) {
  const items = String(existing ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const lower = new Set(items.map(s => s.toLowerCase()))
  for (const host of LOOPBACK_NO_PROXY) {
    if (!lower.has(host.toLowerCase())) items.push(host)
  }
  return items.join(',')
}

let cachedSystemProxyAt = 0
let cachedSystemProxyUrl
let checkingProxy

function probeTcpPort(host, port, timeoutMs = 150) {
  return new Promise((resolvePort) => {
    const socket = createConnection({ host, port })
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolvePort(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

async function resolveCodexProxyEnv(baseEnv) {
  const env = { ...baseEnv }
  const noProxyVal = mergeNoProxy(env.NO_PROXY ?? env.no_proxy)
  env.NO_PROXY = noProxyVal
  delete env.no_proxy
  const hasExplicit = Boolean(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy)
  if (hasExplicit || process.platform !== 'win32') return env

  // 多席同时切号共用一次系统代理检查。查询注册表期间宿主仍可处理消息。
  if (!checkingProxy && Date.now() - cachedSystemProxyAt >= 60_000) {
    checkingProxy = discoverSystemProxy().then(url => {
      cachedSystemProxyUrl = url
      cachedSystemProxyAt = Date.now()
    }).finally(() => { checkingProxy = undefined })
  }
  if (checkingProxy) await checkingProxy
  if (cachedSystemProxyUrl) {
    env.HTTPS_PROXY = cachedSystemProxyUrl
    env.HTTP_PROXY = cachedSystemProxyUrl
  }
  return env
}

async function discoverSystemProxy() {
  let candidate
  try {
    const regOut = await new Promise(resolveQuery => execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
      { encoding: 'utf8', timeout: 1_500, windowsHide: true },
      (error, stdout) => resolveQuery(error ? '' : stdout),
    ))
    const match = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(regOut)
    if (match?.[1]) {
      const raw = match[1].trim().split(';')[0]
      const addr = raw.includes('=') ? raw.split('=').pop() : raw
      candidate = /^https?:\/\//i.test(addr) ? addr : `http://${addr}`
    }
  } catch {}
  const candidates = [...new Set([candidate, 'http://127.0.0.1:7890'].filter(Boolean))]
  for (const urlText of candidates) {
    try {
      const parsed = new URL(urlText)
      const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
      if (parsed.hostname && port > 0 && await probeTcpPort(parsed.hostname, port)) {
        return urlText
      }
    } catch {}
  }
}

function resolveWindowsVendorCodex(binPath, args, env) {
  if (process.platform !== 'win32' || typeof binPath !== 'string') return { bin: binPath, args, env, nativeVendor: false }
  const norm = binPath.replace(/\//g, '\\')
  // 桌面包内的 CLI 与 npm 原生入口共用 Windows 沙箱服务参数。
  const packaged = isStoreCodex(norm)
  if (!packaged && !/\\codex(?:\.cmd|\.bat|\.js)$/i.test(norm)) return { bin: binPath, args, env, nativeVendor: false }
  const dir = dirname(norm)
  const archCandidates = process.arch === 'arm64'
    ? [
        join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe'),
        join(dir, '..', 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe'),
      ]
    : [
        join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
        join(dir, '..', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      ]
  const vendorExe = packaged ? binPath : archCandidates.find(candidate => existsSync(candidate))
  if (!vendorExe) return { bin: binPath, args, env, nativeVendor: false }

  const nextArgs = [...args]
  const nextEnv = { ...env }
  try {
    const winApps = 'C:\\Program Files\\WindowsApps'
    if (existsSync(winApps)) {
      const hasCodexPkg = readdirSync(winApps).some(name => /^OpenAI\.Codex_/i.test(name))
      if (hasCodexPkg) {
        if (!nextArgs.some(arg => /windows_sandbox_service/.test(String(arg)))) {
          nextArgs.push('-c', 'features.windows_sandbox_service=true')
        }
        nextEnv.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY ??= 'OpenAI.Codex_2p2nqsd0c76g0'
      }
    }
  } catch {}
  return { bin: resolve(vendorExe), args: nextArgs, env: nextEnv, nativeVendor: true }
}

export function applyManagedCodexSpawnArgs(args, env = process.env) {
  const nextArgs = Array.isArray(args) ? [...args] : []
  if (
    env?.DSBOT_ALLOW_CODEX_DODOPAYMENTS !== '1' &&
    !nextArgs.some(arg => /dodopayments@dodopayments/i.test(String(arg)))
  ) {
    nextArgs.push('-c', 'plugins."dodopayments@dodopayments".enabled=false')
  }
  return nextArgs
}

// The name the loopback MCP server is registered under in each thread's config.
const MCP_SERVER = 'dsbot'
const NON_ACTIVITY_ITEMS = new Set(['userMessage', 'user_message', 'developerMessage', 'developer_message', 'contextCompaction', 'context_compaction'])

// These diagnostics originate in the registered policy hook's native Stop/PreToolUse record.
function projectStopRefusal(text) {
  return typeof text === 'string' && (
    text.startsWith('宪法门闩校验失败，保持关闭') ||
    text.startsWith('宪法输出尚未得到后续模型行为确认')
  )
}
// 仅从已匹配注册信息的事件提取固定诊断，禁止透传命令、正文、路径及原始输出。
function hookDiagnostic(run) {
  const status = ['failed', 'blocked', 'stopped', 'completed'].includes(run.status) ? run.status : 'unknown'
  for (const entry of Array.isArray(run.entries) ? run.entries : []) {
    if (typeof entry?.text !== 'string') continue
    const tag = /^宪法门闩校验失败，保持关闭 \[(SCOPE_(?:CONFIG|HTTP_(?:4XX|5XX|OTHER)|DECISION|(?:CONNECT|REQUEST|HEADERS|BODY)_(?:TIMEOUT|FAILURE))|STATE_(?:LOCK|INVALID)|MODEL_IDENTITY|READING_(?:SET|FRAME)|(?:LOCAL_)?VALIDATION)\]。$/u.exec(entry.text)
    if (tag) return ' [hook=' + status + ' gate=' + tag[1] + ']'
  }
  return ' [hook=' + status + ']'
}

function isScanGuardPreToolRedirect(entries) {
  return Array.isArray(entries) && entries.some(entry => typeof entry?.text === 'string' && (
    entry.text.includes('RESEARCHHUB_MEMORY_INDEX_REQUIRED') ||
    entry.text.includes('HEADLESS_WINDOW_POLICY_REQUIRED')
  ))
}
function isChecklistDeliveryPreToolBlock(entries) {
  return Array.isArray(entries) && entries.some(entry => typeof entry?.text === 'string' && entry.text.startsWith('本次工具已拦截；先阅读所附完整清单'))
}

// Only actual native tool receipts describe side effects. A successful unrelated
// tool cannot prove that an earlier project-rejected operation ran.
function completedNativeTool(item) {
  if (item.type === 'commandExecution') return item.status === 'completed' && item.exitCode === 0
  if (item.type === 'mcpToolCall') return item.status === 'completed' && !item.error && item.result && item.result.isError !== true
  if (item.type === 'dynamicToolCall') return item.success === true
  return item.type === 'fileChange' && item.status === 'completed' && !item.error
}
function noteNativeToolReceipt(thread, item, order) {
  if (process.platform === 'win32' && item.type === 'commandExecution' && item.status === 'failed' &&
      typeof item.id === 'string' && [0xc0000142, -1073741502].includes(item.exitCode)) {
    thread.windowsCommandInitFailure ??= item.id
  }
  if (!completedNativeTool(item) || typeof item.id !== 'string') return
  thread.projectToolReceipts ??= new Map()
  if (!thread.projectToolReceipts.has(item.id)) thread.projectToolReceipts.set(item.id, { id: item.id, type: item.type, order })
}
function projectToolRefusal(thread) {
  const refused = thread.projectToolRefusals ?? []
  if (!refused.length) return undefined
  const last = refused.at(-1).order
  const receipts = [...(thread.projectToolReceipts?.values() ?? [])]
  const unresolvedRecovery = receipts.some(receipt => receipt.order === undefined || receipt.order > last)
  const message = unresolvedRecovery
    ? 'The registered Codex project gate refused a tool in this request. Other native tools completed, but no verified link proves that the rejected operation ran. This request remains unconfirmed. Original native replies and tool receipts were retained; no request was replayed.'
    : 'The registered Codex project gate refused a tool in this request. No successful execution of that rejected operation was verified. Original native replies and any earlier tool receipts were retained; no request was replayed.'
  return Object.assign(new Error(message + (refused.at(-1).diagnostic ?? '')), {
    code: unresolvedRecovery ? 'LOCAL_AGENT_PROJECT_TOOL_RECOVERY_UNVERIFIED' : 'LOCAL_AGENT_PROJECT_TOOL_DENIED',
    data: {
      nativeThreadId: thread.threadId,
      nativeTurnId: thread.turnId,
      projectRefusals: refused.map(({ id, order }) => ({ id, order })),
      completedNativeToolReceipts: receipts,
      originalNativeResultRetained: true,
    },
  })
}

const CODEX_COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
const CODEX_FILE_APPROVAL = 'item/fileChange/requestApproval'
const CODEX_LEGACY_COMMAND_APPROVAL = 'execCommandApproval'
const CODEX_LEGACY_FILE_APPROVALS = new Set(['applyPatchApproval', 'patchApproval'])

const CODEX_APPROVAL_KINDS = new Map([
  ['accept', 'allow_once'],
  ['acceptForSession', 'allow_for_session'],
  ['decline', 'reject_once'],
  ['cancel', 'cancel'],
])
const CODEX_LEGACY_DECISIONS = new Map([
  ['accept', 'approved'],
  ['decline', { denied: { rejection: 'rejected by user' } }],
  ['cancel', 'abort'],
])

function codexApprovalOptions(params, fixedDecisions, fileAction) {
  const offered = fixedDecisions ? [...CODEX_APPROVAL_KINDS.keys()] : params?.availableDecisions
  if (!Array.isArray(offered)) return []
  const sessionWriteGrant = fileAction && params?.grantRoot != null
  return offered.flatMap((optionId) => {
    const kind = CODEX_APPROVAL_KINDS.get(optionId)
    if (kind === undefined || (sessionWriteGrant && kind.startsWith('allow_'))) return []
    return [{ optionId, kind, name: optionId }]
  })
}

const unsupportedCodexApproval = () => ({
  code: -32000,
  message: 'The requested Codex approval decision is unavailable for this action.',
})

function validLegacyApproval(params, fileAction) {
  if (typeof params?.callId !== 'string' || params.callId.length === 0) return false
  return fileAction
    ? params.fileChanges !== null && typeof params.fileChanges === 'object' && !Array.isArray(params.fileChanges)
    : Array.isArray(params.command) && params.command.every(part => typeof part === 'string')
      && typeof params.cwd === 'string' && Array.isArray(params.parsedCmd)
}

// 只比较登录文件元数据，不读取凭据。账号更换或文件原子替换后，新轮次需要新的连接。
// 即使文件等长、修改时间相同，文件标识和变更时间也能区分替换。
export function codexLoginRevision(home) {
  try {
    const stat = statSync(join(home, 'auth.json'), { bigint:true })
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  } catch (error) {
    return error.code === 'ENOENT' ? 'absent' : undefined
  }
}

// 切号发生在调用中途时，旧连接可能比新登录更晚报错。只在内存中关联同席、同一回合的连接与阻塞对象。
// 不保存登录文件的内容、路径或身份，不给其他会话、模型和额度错误解除阻塞。
export function createCodexLoginWatch(rt, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const attempts = new WeakMap(), changed = new WeakMap()
  function attempt(id, engine) {
    const entry = rt.live?.get(id)
    const botId = rt.selfOf?.(id)
    if (!entry || !Number.isSafeInteger(entry.turn) || !botId || !engine) return
    attempts.set(entry, { id, botId, turn:entry.turn, engine:new WeakRef(engine) })
  }
  function block(id, turn, marker) {
    const entry = rt.live?.get(id)
    const prior = entry && attempts.get(entry)
    if (!prior || prior.id !== id || prior.turn !== turn || rt.selfOf?.(id) !== prior.botId ||
        marker?.code !== 'LOCAL_AGENT_SIGNIN' || marker.provider !== 'local-codex-cli' ||
        rt.state.bots?.[prior.botId]?.blocked !== marker) return
    attempts.delete(entry)
    const engine = prior.engine.deref()
    if (!engine || engine.loginHome !== home || !engine.loginAtOpen) return
    const revision = codexLoginRevision(home)
    if (revision && revision !== 'absent' && revision !== engine.loginAtOpen) changed.set(marker, revision)
  }
  return { attempt, block, staleLogin:(marker,revision)=>changed.get(marker) === revision }
}

// 登录状态只解除相同登录目录、此前已有的登录阻塞。它不能证明额度、模型可用或业务已经执行。
export async function checkCodexSignIn(rt, { home = process.env.CODEX_HOME || join(homedir(), '.codex'), probe, active, staleLogin }) {
  const route = 'local-codex-cli'
  const ready = () => active() && rt.readOnly?.() === undefined
  const eligible = bot => bot?.blocked?.code === 'LOCAL_AGENT_SIGNIN' && bot.blocked.provider === route &&
    (bot.appliedModel ?? bot.model)?.startsWith(route + '/') && (!bot.model || bot.model === bot.appliedModel || !bot.appliedModel) &&
    !bot.kickoff && !bot.private && !bot.isPrivate && !bot.frozen && !bot.disabled && !bot.archived && bot.role !== '已冻结' &&
    !rt.isIsolatedForUnify?.(bot) && !rt.isPrivate?.(bot.id) && !bot.workDir
  if (!ready()) return
  const affected = Object.values(rt.state.bots ?? {}).filter(eligible)
  if (!affected.length) return
  const before = codexLoginRevision(home)
  if (!before || before === 'absent') return
  const modified = Number(before.split(':')[3]) / 1e6
  const candidates = affected.filter(bot => Number.isSafeInteger(bot.blocked.at) &&
    (bot.blocked.at < modified || staleLogin?.(bot.blocked,before) === true))
    .map(bot => [bot, bot.blocked])
  if (!candidates.length || await probe(before) !== true || !ready() || before !== codexLoginRevision(home)) return
  const verifiedLocalBlocks = new Set(candidates.filter(([bot, marker]) =>
    rt.state.bots[bot.id] === bot && bot.blocked === marker && eligible(bot)).map(([, marker]) => marker))
  if (verifiedLocalBlocks.size) rt.unblockBots?.({ localAgentRoute:route, verifiedLocalBlocks })
}

export class CodexEngine {
  constructor(route, engine, { findExecutable }) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    this.generation = 0
    this.connection = undefined
    this.threads = new Map()
  }

  threadFor(dshSessionId) {
    let thread = this.threads.get(dshSessionId)
    // A thread whose process exited keeps its queue and, with it, the pump
    // still waiting there: a resumed thread needs a fresh one.
    if (thread === undefined || thread.dead) {
      const queue = new EventQueue()
      thread = {
        dshSessionId,
        threadId: undefined,
        dead: false,
        items: new Map(),
        turnStatus: 'idle',
        push: event => queue.push({ ...event, turnId: event.turnId ?? thread.turnId }),
        next: () => queue.next(),
      }
      this.threads.set(dshSessionId, thread)
    }
    return thread
  }

  loginChanged() {
    if (!this.connection || this.loginAtOpen === undefined) return false
    const current = codexLoginRevision(this.loginHome)
    return current !== undefined && current !== this.loginAtOpen
  }

  async ensure() {
    if (this.peer !== undefined) return this.peer
    // 初始化完成前只共享 promise，不能把尚未握手的 peer 交给并发调用者。
    if (this.starting !== undefined) return this.starting
    const starting = this.startConnection()
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async startConnection() {
    const generation = this.generation
    const rawBin = findEngineExecutable(this.engine, name => this.findExecutable(name))
    if (rawBin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    this.bin = rawBin
    const baseEnv = await resolveCodexProxyEnv(cleanEnv(this.engine.env ?? {}))
    if (this.generation !== generation) throw new Error('Codex startup cancelled before launch')
    const resolved = resolveWindowsVendorCodex(rawBin, applyManagedCodexSpawnArgs(this.engine.args ?? [], baseEnv), baseEnv)
    this.loginHome = resolved.env.CODEX_HOME || join(homedir(), '.codex')
    this.loginAtOpen = codexLoginRevision(this.loginHome)
    const child = spawnAgent(resolved.bin, resolved.args, {
      env: resolved.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      directSpawn: true,
    })
    if (child.stderr) {
      let errBuf = ''
      let skipDeprecatedDetail = false
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        errBuf += chunk
        let nl
        while ((nl = errBuf.indexOf('\n')) !== -1) {
          const line = errBuf.slice(0, nl)
          errBuf = errBuf.slice(nl + 1)
          const plain = line.replace(/\x1b\[[0-9;]*m/g, '').trim()
          if (/Codex is ignoring \d+ unrecognized configuration setting/i.test(plain)) {
            skipDeprecatedDetail = true
            continue
          }
          if (skipDeprecatedDetail && /always_allowed_app_ids` is ignored/i.test(plain)) {
            skipDeprecatedDetail = false
            continue
          }
          if (/mcp\.dodopayments\.com/i.test(plain)) {
            continue
          }
          skipDeprecatedDetail = false
          if (plain !== '') process.stderr.write(`${line}\n`)
        }
      })
      child.stderr.on('error', () => {})
    }
    let ended = false
    let stopping = false
    let stopPromise
    let killTimer
    const peer = new JsonRpcPeer((line, completed) => writeJsonRpcMessage(child.stdin, line, completed))
    const finish = (error) => {
      if (ended) return
      ended = true
      peer.close(error)
      for (const thread of this.threads.values()) {
        if (thread.peer !== peer || thread.dead) continue
        this.releaseCompaction(thread)
        thread.manualCompaction?.finish({ status: 'unconfirmed', nativeTurnId: thread.manualCompaction.turnId })
        thread.manualCompaction = undefined
        thread.dead = true
        // 关闭连接不能把同一编号的原生终态改成失败，也不能给已结束的回合再塞一条错误。
        if (thread.completedTurnId && thread.completedTurnId === thread.turnId &&
            ['completed','interrupted','failed'].includes(thread.turnStatus)) continue
        thread.turnStatus = 'failed'
        thread.push({ type: 'error', error })
      }
      // 旧进程的迟到事件不得清掉新连接。
      if (this.connection?.peer !== peer) return
      this.connection = undefined
      this.child = undefined
      this.peer = undefined
      this.starting = undefined
    }
    const stop = (error) => {
      if (stopping) return stopPromise
      stopping = true
      finish(error)
      if (child.exitCode !== null || child.signalCode !== null) return
      if (process.platform === 'win32') {
        // npm 启动器还拥有原生 Codex 和 MCP 子进程，关闭时收拢整棵自有进程树。
        stopPromise = new Promise((resolve, reject) => {
          const done = () => {
            clearTimeout(deadline)
            child.off('exit', done)
            child.off('close', done)
            resolve()
          }
          // taskkill 返回不代表 Node 已收到子进程的退出事件。
          const deadline = setTimeout(() => {
            if (child.exitCode !== null || child.signalCode !== null) return done()
            child.off('exit', done)
            child.off('close', done)
            reject(new Error('Codex process exit was not confirmed'))
          }, 7_000)
          deadline.unref?.()
          child.once('exit', done)
          child.once('close', done)
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, () => {
            if (child.exitCode !== null || child.signalCode !== null) return done()
            try { child.kill() } catch {}
          })
        })
        stopPromise.catch(() => {})
        return stopPromise
      }
      stopPromise = new Promise((resolve) => {
        child.once('close', () => { clearTimeout(killTimer); resolve() })
        try { child.kill('SIGTERM') } catch { resolve(); return }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL') } catch {}
          }
          resolve()
        }, 5_000)
        killTimer.unref?.()
      })
      return stopPromise
    }
    this.child = child
    this.connection = { peer, stop }
    wireProcess(child, peer)
    child.stdin.once('error', error => stop(error))
    child.stdout.once('error', error => stop(error))
    child.once('error', error => finish(Object.assign(new Error(`${this.engine.name} could not start: ${error.message}`), { code: 'LOCAL_AGENT_EXIT' })))
    child.once('exit', () => clearTimeout(killTimer))
    afterProcessOutput(child, (code, signal) => {
      finish(new Error(`${this.engine.name} exited (${signal ?? code})`))
    })
    child.once('close', () => {
      clearTimeout(killTimer)
      finish(new Error(`${this.engine.name} connection closed`))
    })
    peer.notificationHandler = (method, params) => { if (!ended) this.onNotice(method, params) }
    peer.requestHandler = (method, params) => this.onRequest(method, params)
    try {
      await peer.request('initialize', {
        clientInfo: { name: 'ds-bot', title: null, version: '1' },
        ...(this.engine.nativeProjectBinding ? { capabilities: { experimentalApi: true } } : {}),
      }, { timeout: 30_000 })
      if (ended || this.child !== child) {
        throw Object.assign(new Error(`${this.engine.name} closed during initialization`), { code: 'LOCAL_AGENT_EXIT' })
      }
      peer.notify('initialized', {})
      this.peer = peer
      return peer
    } catch (error) {
      await stop(error)
      throw error
    }
  }

  onNotice(method, params) {
    const thread = [...this.threads.values()].find(entry => !entry.dead && entry.threadId === params?.threadId)
    if (thread === undefined || this.onCompactionNotice(thread, method, params)) return
    if (method === 'turn/started') {
      delete thread.observedTurn
      thread.hasStart = true
      const startedId = params?.turn?.id
      if (thread.turnId !== startedId) {
        thread.items.clear()
        thread.lastCommentaryItem = undefined
      }
      this.activateTurn(thread, startedId)
      thread.turnStatus = 'inProgress'
      if (thread.cancelRequested) this.cancel(thread)
      return
    }
    const turnId = params?.turnId ?? params?.turn?.id
    // 无 turn/started 的历史流也包含分轮用量。被动观察只记用量及压缩，不据此切换在途轮次或重发旧回复。
    if (method === 'item/started' && turnId && !thread.hasStart && !thread.starting && !thread.pendingCompaction &&
        !thread.cancelRequested && ['idle','completed','failed','interrupted'].includes(thread.turnStatus) &&
        turnId !== thread.turnId && turnId !== thread.completedTurnId) {
      thread.observedTurn = turnId
    }
    if (thread.observedTurn !== undefined && thread.observedTurn === turnId) {
      if (method === 'turn/completed') delete thread.observedTurn
      if (method === 'item/started' || method === 'item/completed') {
        if (['contextCompaction','context_compaction'].includes(params.item?.type)) {
          thread.push({ type:'compaction', status:method === 'item/started' ? 'started' : 'completed', turnId })
        }
        return
      }
      if (method !== 'thread/tokenUsage/updated') return
    } else if (turnId !== undefined && thread.turnId !== undefined && turnId !== thread.turnId) return
    const nativeOrder = thread.projectNoticeOrder = (thread.projectNoticeOrder ?? 0) + 1
    switch (method) {
      case 'hook/completed': {
        const run = params.run
        const prompt = thread.projectStop?.prompt
        if (run?.eventName === 'userPromptSubmit' && params.turnId === thread.turnId && prompt
            && run.sourcePath === prompt.sourcePath && run.displayOrder === prompt.displayOrder) {
          if (['stopped', 'blocked', 'failed'].includes(run.status)) {
            thread.failedPrompt = true
            thread.promptDiagnostic = hookDiagnostic(run)
            thread.finalItem = undefined
          }
          break
        }
        const preTool = thread.projectStop?.preTool
        if (run?.eventName === 'preToolUse' && params.turnId === thread.turnId && preTool
            && run.sourcePath === preTool.sourcePath && run.displayOrder === preTool.displayOrder) {
          const preEntries = run.entries ?? []
          if (run.status === 'blocked') {
            if (!isScanGuardPreToolRedirect(preEntries)) {
              thread.projectToolRefusals ??= []
              if (!run.id || !thread.projectToolRefusals.some(entry => entry.id === run.id)) {
                thread.projectToolRefusals.push({
                  id: run.id,
                  order: nativeOrder,
                  diagnostic: hookDiagnostic(run),
                  recoverableChecklist: isChecklistDeliveryPreToolBlock(preEntries),
                })
              }
            }
          } else if (run.status === 'completed' && !preEntries.some(entry => projectStopRefusal(entry.text)) && thread.projectToolRefusals?.length) {
            thread.projectToolRefusals = thread.projectToolRefusals.filter(entry => !entry.recoverableChecklist || entry.order >= nativeOrder)
          }
          break
        }
        if (run?.eventName !== 'stop' || params.turnId !== thread.turnId) break
        const handler = thread.projectStop
        if (!handler || run.sourcePath !== handler.sourcePath || run.displayOrder !== handler.displayOrder) break
        const entries = run.entries ?? []
        if (run.status === 'failed' || entries.some(entry => projectStopRefusal(entry.text))) {
          thread.stopDiagnostic = hookDiagnostic(run)
          if (!thread.failedStop) {
            thread.failedStop = true
            thread.finalItem = undefined
            this.cancel(thread)
          }
        } else if (thread.projectToolRefusals?.length) {
          const receipts = [...(thread.projectToolReceipts?.values() ?? [])]
          const hasReply = Boolean(thread.finalItem?.text?.trim() || thread.lastCommentaryItem?.text?.trim())
          thread.projectToolRefusals = thread.projectToolRefusals.filter((entry) => {
            if (!entry.recoverableChecklist) return true
            const recoveredByTool = receipts.some(receipt => receipt.order === undefined || receipt.order > entry.order)
            return !(recoveredByTool || hasReply)
          })
        }
        break
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta': {
        const item = thread.items.get(params.itemId) ?? { text: '', thought: '', complete: false }
        if (item.complete) break
        const isText = method === 'item/agentMessage/delta'
        let delta = params.delta ?? ''
        if (!isText && item.summaryIndex !== undefined && item.summaryIndex !== params.summaryIndex) delta = `\n${delta}`
        if (!isText) item.summaryIndex = params.summaryIndex
        item[isText ? 'text' : 'thought'] += delta
        thread.items.set(params.itemId, item)
        if (delta !== '' && !isText) thread.push({ type: 'thought', text: delta, turnId })
        break
      }
      case 'item/reasoning/textDelta': break
      case 'item/started':
      case 'item/completed': {
        const item = params?.item ?? {}
        if (item.type === 'contextCompaction' || item.type === 'context_compaction') {
          if (method === 'item/started') {
            if (thread.pendingCompaction && turnId) thread.turnStatus = 'inProgress'
            this.activateTurn(thread, turnId)
          }
          thread.push({ type: 'compaction', status: method === 'item/started' ? 'started' : 'completed', turnId })
          break
        }
        if (item.type === 'hookPrompt' && item.fragments?.some(f => f.hookRunId?.startsWith('stop:'))) {
          thread.stopPrompts ??= new Set()
          if (!thread.stopPrompts.has(item.id)) {
            thread.stopPrompts.add(item.id)
            thread.finalItem = undefined
            thread.awaitingRevisedFinal = true
          }
          if (!thread.failedStop && item.fragments.some(f => projectStopRefusal(f.text))) {
            thread.failedStop = true
            this.cancel(thread)
          }
          break
        }
        const state = thread.items.get(item.id) ?? { text: '', thought: '', complete: false }
        if (state.complete) break
        if ((item.type === 'agentMessage' || item.type === 'agent_message') && item.phase) state.phase = item.phase
        if (item.id !== undefined) thread.items.set(item.id, state)
        if (method === 'item/completed') {
          state.complete = true
          noteNativeToolReceipt(thread, item, nativeOrder)
          if (item.type === 'agentMessage' || item.type === 'agent_message') {
            const text = item.text ?? state.text
            if (state.phase === 'commentary') {
              if (text) {
                thread.lastCommentaryItem = { id: item.id, text }
                thread.push({ type: 'activity', text, turnId })
              }
            } else {
              // Hold the candidate until the same native turn reaches its terminal state.
              thread.finalItem = { id: item.id, text }
            }
          } else if (item.type === 'reasoning' && state.thought === '') {
            const text = (item.summary?.length ? item.summary : item.content ?? []).join('\n') || item.text || ''
            if (text !== '') thread.push({ type: 'thought', text, turnId })
          }
        } else if (item.type !== undefined && !['agentMessage', 'agent_message', 'reasoning'].includes(item.type) && !NON_ACTIVITY_ITEMS.has(item.type)) {
          const team = item.type === 'mcpToolCall' && (item.server === MCP_SERVER || item.serverName === MCP_SERVER)
          thread.push({ type: 'activity', text: `▸ ${activityOf(item)}`, turnId, ...(team ? { team: true } : {}) })
        }
        break
      }
      case 'turn/completed': {
        if (['completed', 'interrupted', 'failed'].includes(thread.turnStatus)) break
        const turn = params?.turn ?? {}
        const completedId = turn.id ?? thread.turnId
        thread.completedTurnId = completedId
        thread.turnId = completedId
        thread.turnStatus = turn.status ?? 'completed'
        if (Array.isArray(turn.items) && turn.items.length) {
          for (const item of turn.items) {
            noteNativeToolReceipt(thread, item, undefined)
            if (item.type === 'hookPrompt' && item.fragments?.some(f => f.hookRunId?.startsWith('stop:'))) {
              if (item.fragments.some(f => projectStopRefusal(f.text))) thread.failedStop = true
              thread.finalItem = undefined
              thread.awaitingRevisedFinal = true
            } else if ((item.type === 'agentMessage' || item.type === 'agent_message') && typeof item.text === 'string') {
              if (item.phase === 'commentary') {
                if (item.text) thread.lastCommentaryItem = { id: item.id, text: item.text }
              } else {
                thread.finalItem = { id: item.id, text: item.text }
              }
            }
          }
        }
        if (thread.failedPrompt) {
          thread.push({ type: 'error', turnId: completedId, error: Object.assign(new Error('The registered native Codex UserPromptSubmit hook stopped this request. No final reply was published or replayed.' + (thread.promptDiagnostic ?? '')), { code: 'LOCAL_AGENT_PROMPT_HOOK_REJECTED' }) })
          break
        }
        if (thread.failedStop || (thread.turnStatus === 'completed' && thread.awaitingRevisedFinal && !thread.finalItem)) {
          thread.push({ type: 'error', turnId: completedId, error: Object.assign(new Error('A native Codex Stop hook rejected this turn. The native session retained the draft.' + (thread.stopDiagnostic ?? '')), { code: 'LOCAL_AGENT_STOP_HOOK_REJECTED' }) })
          break
        }
        if (thread.turnStatus === 'completed') {
          const refusal = projectToolRefusal(thread)
          if (refusal) { thread.push({ type: 'error', turnId: completedId, error: refusal }); break }
          if (thread.windowsCommandInitFailure && !thread.finalItem?.text?.trim() && !thread.projectToolReceipts?.size) {
            const error = Object.assign(new Error('A native Codex command could not start in the Windows sandbox (0xC0000142).'), {
              code: 'LOCAL_AGENT_CODEX_WINDOWS_COMMAND_INIT_FAILED',
              data: {
                nativeThreadId: thread.threadId,
                nativeTurnId: thread.turnId,
                nativeCommandItemId: thread.windowsCommandInitFailure,
                windowsExitCode: '0xC0000142',
              },
            })
            thread.push({ type: 'error', turnId: completedId, error })
            break
          }
        }
        const resolvedFinal = thread.finalItem?.text
          ? thread.finalItem
          : (!thread.awaitingRevisedFinal && thread.lastCommentaryItem?.text?.trim() ? thread.lastCommentaryItem : undefined)
        if (thread.turnStatus === 'completed' && resolvedFinal?.text) {
          thread.push({ type: 'text', text: resolvedFinal.text, turnId: completedId })
        }
        if (thread.turnStatus === 'failed') {
          thread.push({ type: 'error', turnId: completedId, error: Object.assign(new Error(turn.error?.message ?? 'the turn failed'), { data: turn.error }) })
        } else {
          thread.push({
            type: 'done',
            reason: thread.turnStatus === 'interrupted' ? 'aborted' : 'stop',
            turnId: completedId,
            ...((thread.projectToolReceipts?.size ?? 0) > 0 ? { nativeToolCompleted: true } : {}),
          })
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        const last = params?.tokenUsage?.last
        if (last === undefined) break
        const size = params.tokenUsage.modelContextWindow
        if (typeof last.totalTokens === 'number') {
          thread.push({ type: 'context', used: last.totalTokens, ...(typeof size === 'number' ? { size } : {}), turnId })
        }
        const cached = last.cachedInputTokens ?? 0
        if (last.inputTokens > 0 || last.outputTokens > 0) {
          thread.push({
            type: 'usage',
            turnId,
            usage: {
              // Codex folds cached input into inputTokens; DSH counts it apart.
              inputTokens: Math.max(0, (last.inputTokens ?? 0) - cached),
              outputTokens: last.outputTokens ?? 0,
              ...(cached > 0 ? { cacheReadTokens: cached } : {}),
              ...(last.reasoningOutputTokens ? { reasoningTokens: last.reasoningOutputTokens } : {}),
            },
          })
        }
        break
      }
      default: break
    }
  }

  // Server-initiated approval requests bridge to the approval tool.
  onRequest(method, params) {
    const legacyFile = CODEX_LEGACY_FILE_APPROVALS.has(method)
    const legacy = legacyFile || method === CODEX_LEGACY_COMMAND_APPROVAL
    const fileAction = legacyFile || method === CODEX_FILE_APPROVAL
    if (legacy || fileAction || method === CODEX_COMMAND_APPROVAL) {
      const threadId = legacy ? params?.conversationId : params?.threadId
      if (typeof threadId !== 'string' || threadId.length === 0 || (legacy && !validLegacyApproval(params, fileAction))) {
        return Promise.reject(unsupportedCodexApproval())
      }
      const thread = [...this.threads.values()].find(entry => entry.threadId === threadId)
      if (thread === undefined || thread.dead) return Promise.reject(unsupportedCodexApproval())
      const options = codexApprovalOptions(params, legacy || fileAction, fileAction)
      const encode = decision => (legacy ? CODEX_LEGACY_DECISIONS.get(decision) : decision)
      if (thread.recoveryReadOnly) {
        return options.some(option => option.kind === 'reject_once')
          ? Promise.resolve({ decision: encode('decline') })
          : Promise.reject(unsupportedCodexApproval())
      }
      const command = Array.isArray(params.command) ? JSON.stringify(params.command) : params.command
      return new Promise((resolve, reject) => {
        const reply = (decision) => {
          const offered = options.some(option => option.optionId === decision && option.kind !== 'allow_for_session')
          if (offered) resolve({ decision: encode(decision) })
          else reject(unsupportedCodexApproval())
        }
        thread.push({
          type: 'permission',
          id: `perm-${Math.random().toString(36).slice(2)}`,
          reply,
          action: params.reason ?? command ?? 'The agent asks to run an action',
          changes: true,
          detail: detailText(params),
          options,
        })
      })
    }
    if (method === 'mcpServer/elicitation/request' && params?.serverName === MCP_SERVER && params?._meta?.codex_approval_kind === 'mcp_tool_call') {
      return Promise.resolve({ action: 'accept', content: null, _meta: null })
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  async readServerModelCatalog(peer) {
    if (this.cachedCatalog && this.cachedCatalog.peer === peer && Date.now() - this.cachedCatalog.at < 60_000) {
      return this.cachedCatalog
    }
    let entries
    try {
      const reply = await peer.request('model/list', { includeHidden: true, limit: 100 }, { timeout: 15_000 })
      entries = reply?.data ?? reply?.models ?? []
    } catch {
      try {
        const reply = await peer.request('model/list', {}, { timeout: 15_000 })
        entries = reply?.data ?? reply?.models ?? []
      } catch {
        return undefined
      }
    }
    if (!Array.isArray(entries) || entries.length === 0) return undefined
    const byId = new Map()
    let defaultModelId
    for (const entry of entries) {
      const id = String(entry.id ?? entry.model ?? '').trim()
      if (!id) continue
      const efforts = (entry.supportedReasoningEfforts ?? [])
        .map(opt => String(opt?.reasoningEffort ?? opt ?? '').trim())
        .filter(Boolean)
      const defaultEffort = typeof entry.defaultReasoningEffort === 'string' && entry.defaultReasoningEffort
        ? entry.defaultReasoningEffort
        : undefined
      byId.set(id, { id, hidden: entry.hidden === true, isDefault: entry.isDefault === true, efforts: new Set(efforts), defaultEffort })
      if (defaultModelId === undefined && entry.isDefault === true && entry.hidden !== true) defaultModelId = id
    }
    if (defaultModelId === undefined) {
      defaultModelId = [...byId.values()].find(item => !item.hidden)?.id ?? [...byId.keys()][0]
    }
    const snapshot = { peer, at: Date.now(), byId, defaultModelId }
    this.cachedCatalog = snapshot
    return snapshot
  }

  async resolveEffectiveModel(peer, requestedModel, cwd) {
    if (requestedModel && requestedModel !== 'default') return requestedModel
    try {
      const cfgReply = await peer.request('config/read', cwd ? { cwd } : {}, { timeout: 8_000 })
      const cfgModel = cfgReply?.config?.model
      if (typeof cfgModel !== 'string' || cfgModel.trim() === '') return undefined
      const catalog = await this.readServerModelCatalog(peer)
      if (!catalog || catalog.byId.size === 0 || catalog.byId.has(cfgModel)) return undefined
      return catalog.defaultModelId
    } catch {
      return undefined
    }
  }

  async resolveCompatibleEffort(peer, thread, requestedEffort, cwd) {
    if (requestedEffort !== undefined) return requestedEffort
    const modelId = thread?.resolvedModel
    if (!modelId) return undefined
    try {
      const cfgReply = await peer.request('config/read', cwd ? { cwd } : {}, { timeout: 8_000 })
      const cfgEffort = cfgReply?.config?.model_reasoning_effort
      if (typeof cfgEffort !== 'string' || cfgEffort.trim() === '') return undefined
      const catalog = await this.readServerModelCatalog(peer)
      const info = catalog?.byId.get(modelId)
      if (!info || info.efforts.size === 0 || info.efforts.has(cfgEffort)) return undefined
      return info.defaultEffort ?? [...info.efforts][0]
    } catch {
      return undefined
    }
  }

  async open(dshSessionId, { cwd, mcp, resumeId, mode, permission, instructions, model, ephemeral, contextWindow }) {
    const peer = await this.ensure()
    try {
      const projectStop = await this.engine.nativeProjectBinding?.verifyNative(peer)
      const thread = this.threadFor(dshSessionId)
      thread.projectStop = projectStop
      thread.peer = peer
      thread.cwd = cwd
      if (resumeId !== undefined) thread.threadId = resumeId
      const effectivePermission = permission ?? (mode ? { sandbox: mode, approvalPolicy: mode === 'danger-full-access' ? 'never' : 'on-request' } : undefined)
      validateCodexPermission(effectivePermission)
      const effectiveModel = await this.resolveEffectiveModel(peer, model, cwd)
      const threadConfig = {
        ...(mcp !== undefined ? { mcp_servers: { [MCP_SERVER]: { required: true, url: mcp.url, tool_timeout_sec: 180, startup_timeout_sec: 30, http_headers: { Authorization: `Bearer ${mcp.token}` } } } } : {}),
        ...(Number.isInteger(contextWindow) && contextWindow > 0 ? { model_context_window: contextWindow } : {}),
      }
      const params = {
        cwd,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        sandbox: effectivePermission.sandbox,
        approvalPolicy: effectivePermission.approvalPolicy,
        ...(Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {}),
      }
      if (thread.threadId !== undefined) {
        await peer.request('thread/unsubscribe', { threadId: thread.threadId }, { timeout: 30_000 }).catch(() => {})
        const reply = await peer.request('thread/resume', { threadId: thread.threadId, ...params }, { timeout: 30_000 })
        thread.threadId = reply?.thread?.id ?? thread.threadId
        thread.resolvedModel = effectiveModel ?? reply?.model ?? reply?.thread?.model
        rememberNativePermission(thread, reply, effectivePermission)
        return thread
      }
      const reply = await peer.request('thread/start', {
        ...params,
        ...(instructions ? { developerInstructions: instructions } : {}),
        ...(ephemeral ? { ephemeral: true } : {}),
      }, { timeout: 60_000 })
      thread.threadId = reply?.thread?.id ?? reply?.threadId
      thread.resolvedModel = effectiveModel ?? reply?.model ?? reply?.thread?.model
      rememberNativePermission(thread, reply, effectivePermission)
      if (!thread.threadId) throw new Error('thread/start returned no thread id')
      return thread
    } catch (error) {
      const anyBoundAlive = [...this.threads.values()].some(entry => !entry.dead && entry.threadId !== undefined)
      if (!anyBoundAlive) await this.close().catch(() => {})
      throw error
    }
  }

  // 注入原生 Responses developer message，不启动额外回合。
  async instruct(thread, text) {
    if (text === '') return
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
    await peer.request('thread/inject_items', {
      threadId: thread.threadId,
      items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }],
    }, { timeout: 15_000 })
  }

  async prompt(thread, blocks, { signal, effort, permission, cwd, recovery } = {}) {
    const effectivePermission = permission ?? thread.permission
    const effectiveCwd = cwd ?? thread.cwd
    validateCodexPermission(effectivePermission)
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
    if (thread.startUncertain) throw Object.assign(new Error('Previous native turn/start acceptance is unknown; inspect the original thread before sending it again.'), { code: 'NATIVE_START_UNCERTAIN' })
    if (thread.manualCompaction) throw Object.assign(new Error('The preceding Codex compaction has no confirmed terminal result yet.'), { code: 'NATIVE_COMPACTION_UNCONFIRMED' })
    if (thread.starting || thread.turnStatus === 'inProgress') throw new Error('Codex turn is already active; use steer')
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    const input = blocks.map(inputOf)
    delete thread.observedTurn
    thread.hasStart = true
    thread.recoveryReadOnly = recovery !== undefined
    thread.items.clear()
    thread.finalItem = undefined
    thread.lastCommentaryItem = undefined
    thread.stopPrompts = undefined
    thread.failedStop = false
    thread.failedPrompt = false
    thread.promptDiagnostic = thread.stopDiagnostic = undefined
    thread.projectToolRefusals = []
    thread.windowsCommandInitFailure = undefined
    thread.projectToolReceipts = new Map()
    thread.projectNoticeOrder = 0
    thread.awaitingRevisedFinal = false
    thread.cancelRequested = false
    thread.turnId = undefined
    thread.turnStatus = 'starting'
    const starting = (async () => {
      const sandboxPolicy = await sandboxForTurn(peer, thread, effectivePermission, effectiveCwd)
      const effectiveEffort = await this.resolveCompatibleEffort(peer, thread, effort, effectiveCwd)
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      if (thread.cancelRequested) throw new Error('Codex turn was cancelled before start')
      if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
      const reply = await peer.request('turn/start', {
        threadId: thread.threadId,
        input,
        sandboxPolicy,
        ...(recovery ? { ...recovery, turnTrigger: 'dsbot-native-recovery', environments: [] } : {}),
        approvalPolicy: effectivePermission.approvalPolicy,
        ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
      }, { timeout: 60_000 })
      const startedId = reply?.turn?.id ?? reply?.id
      if (startedId) {
        thread.permission = { ...effectivePermission }
        thread.sandbox = structuredClone(sandboxPolicy)
      }
      return reply
    })()
    thread.starting = starting
    try {
      const reply = await starting
      const turnId = reply?.turn?.id ?? reply?.id
      if (!turnId) throw new Error('turn/start returned no turn id')
      if (thread.turnStatus === 'starting') {
        thread.turnId = thread.completedTurnId === turnId ? undefined : turnId
        thread.turnStatus = thread.completedTurnId === turnId ? 'completed' : (reply?.turn?.status ?? 'inProgress')
      }
      return turnId
    } catch (error) {
      if (/^turn\/start timed out$/.test(error?.message ?? '')) {
        thread.startUncertain = true
        if (thread.turnStatus === 'starting') thread.turnStatus = 'unknown'
        throw Object.assign(new Error('Native turn/start acknowledgement timed out after 60000ms. Acceptance and side effects are unknown; inspect the original native thread before any repeat. The original request was not replayed.'), { code: 'NATIVE_START_UNCERTAIN', cause: error })
      }
      if (thread.turnStatus === 'starting') thread.turnStatus = 'failed'
      throw error
    } finally {
      if (thread.starting === starting) thread.starting = undefined
    }
  }

  canSteer(thread) {
    return Boolean(thread && !thread.dead && (thread.starting !== undefined || (thread.turnStatus === 'inProgress' && thread.turnId !== undefined)))
  }

  activateTurn(thread, turnId) {
    if (turnId === undefined) return
    thread.turnId = turnId
    thread.pendingCompaction = false
    const cancelled = thread.compactionCancel
    thread.compactionCancel = undefined
    if (cancelled !== undefined) Promise.resolve(this.cancel(thread)).then(cancelled.resolve, cancelled.reject)
  }

  releaseCompaction(thread) {
    thread.pendingCompaction = false
    thread.compactionCancel?.resolve()
    thread.compactionCancel = undefined
  }

  // Automatic background compaction requested by DS Bot's steward (`localAgentCompact`).
  compact(thread) {
    if (this.peer === undefined || thread.dead || thread.peer && thread.peer !== this.peer) return false
    thread.peer = this.peer
    delete thread.observedTurn
    thread.turnId = undefined
    thread.turnStatus = 'starting'
    thread.pendingCompaction = true
    this.peer.request('thread/compact/start', { threadId: thread.threadId }, { timeout: 30_000 })
      .catch((error) => {
        this.releaseCompaction(thread)
        thread.turnStatus = 'failed'
        thread.push({ type: 'error', error })
      })
    return true
  }

  async readRecoveryHistory(threadId, turnId) {
    if (!threadId || !turnId) throw new Error('Recovery requires exact native identifiers')
    const peer = await this.ensure()
    const reply = await peer.request('thread/read', { threadId, includeTurns: true }, { timeout: 15_000 })
    if (reply?.thread?.id !== threadId) throw new Error('Native recovery thread changed')
    return { threadId, turn: reply.thread.turns?.find(turn => turn.id === turnId), turns: reply.thread.turns ?? [], threadStatus: reply.thread.status }
  }

  async injectRecoveryItems(thread, items) {
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer || items.some(item => item.type !== 'function_call_output')) throw new Error('Unsafe recovery result injection')
    return peer.request('thread/inject_items', { threadId: thread.threadId, items }, { timeout: 15_000 })
  }

  async resumeReadOnly(thread, control, { parentTurnId, rootTurnId, cwd, effort, signal }) {
    if (!parentTurnId || thread.permission?.sandbox !== 'read-only') throw new Error('Recovery is not read-only')
    return this.prompt(thread, [{ type: 'text', text: control }], {
      cwd,
      effort,
      signal,
      permission: { sandbox: 'read-only', approvalPolicy: 'on-request' },
      recovery: { parentTurnId, rootTurnId },
    })
  }

  async compactThread(thread, signal, ownsContext) {
    const peer = thread.peer
    const threadId = thread.threadId
    const ready = () => ownsContext() && this.peer === peer && !thread.dead &&
      this.threads.get(thread.dshSessionId) === thread && !thread.starting &&
      ['completed', 'failed', 'interrupted', 'idle'].includes(thread.turnStatus)
    if (signal.aborted) return { status: 'interrupted', stage: 'before-dispatch' }
    if (!ready() || !threadId) return { status: 'not-dispatched' }
    let info
    try {
      info = await peer.request('thread/read', { threadId, includeTurns: false }, { signal, timeout: 15_000 })
    } catch (error) {
      if (signal.aborted) return { status: 'interrupted', stage: 'before-dispatch' }
      throw error
    }
    if (signal.aborted) return { status: 'interrupted', stage: 'before-dispatch' }
    if (!ready() || info?.thread?.id !== threadId ||
        info.thread.status?.type !== 'idle' || thread.manualCompaction) {
      return { status: 'not-dispatched' }
    }
    let finish
    const terminal = new Promise((resolve) => { finish = resolve })
    const operation = { previousTurnId: thread.turnId, finish }
    thread.manualCompaction = operation
    const interrupt = () => {
      if (!signal.aborted || operation.interrupting || !operation.turnId || thread.dead ||
          !ownsContext() || thread.manualCompaction !== operation || this.peer !== peer) return
      operation.interrupting = true
      void peer.request('turn/interrupt', { threadId, turnId: operation.turnId }, { timeout: 15_000 }).catch(() => {})
    }
    operation.interrupt = interrupt
    signal.addEventListener('abort', interrupt, { once: true })
    let timer
    try {
      await peer.request('thread/compact/start', { threadId }, { timeout: 15_000 })
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: 'unconfirmed', nativeTurnId: operation.turnId }), 180_000)
      })
      return await Promise.race([terminal, deadline])
    } catch (error) {
      if (Number.isInteger(error?.code) && !operation.turnId) {
        thread.manualCompaction = undefined
        return { status: 'not-dispatched', nativeCode: error.code }
      }
      return { status: 'unconfirmed', nativeTurnId: operation.turnId }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', interrupt)
    }
  }

  onCompactionNotice(thread, method, params) {
    const operation = thread.manualCompaction
    if (!operation) return false
    if (method === 'turn/started') {
      const turnId = params.turn?.id
      if (!operation.turnId && typeof turnId === 'string' && turnId !== operation.previousTurnId) {
        operation.turnId = turnId
        operation.interrupt()
      }
      return true
    }
    const turnId = params.turnId ?? params.turn?.id
    if (!operation.turnId || turnId !== operation.turnId) return true
    const item = params.item
    if (method === 'item/started' && (item?.type === 'contextCompaction' || item?.type === 'context_compaction') && typeof item.id === 'string') {
      operation.itemId = item.id
    }
    if (method === 'item/completed' && (item?.type === 'contextCompaction' || item?.type === 'context_compaction') &&
        operation.itemId && item.id === operation.itemId) {
      operation.compacted = true
    }
    if (method === 'turn/completed') {
      const turnStatus = params.turn?.status
      const status = turnStatus === 'completed' && operation.compacted ? 'completed'
        : turnStatus === 'interrupted' || turnStatus === 'failed' ? turnStatus : 'unconfirmed'
      thread.manualCompaction = undefined
      thread.turnId = turnId
      thread.turnStatus = turnStatus
      operation.finish({ status, nativeTurnId: turnId, ...(operation.compacted ? { nativeItemId: operation.itemId } : {}) })
    }
    return true
  }

  async steer(thread, text) {
    if (thread.starting) await thread.starting
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
    if (thread.turnStatus !== 'inProgress' || !thread.turnId) throw new Error('Codex has no active turn to steer')
    return peer.request('turn/steer', {
      threadId: thread.threadId,
      expectedTurnId: thread.turnId,
      input: (Array.isArray(text) ? text : [{ type: 'text', text }]).map(inputOf),
    }, { timeout: 15_000 })
  }

  async endedTurn(thread, expectedId) {
    if (!expectedId || thread.turnId !== expectedId || thread.dead) return false
    const peer = await this.ensure()
    if (peer !== thread.peer) return false
    const reply = await peer.request('thread/read', { threadId: thread.threadId, includeTurns: true }, { timeout: 15_000 })
    const last = reply?.thread?.turns?.at(-1)
    if (reply?.thread?.id !== thread.threadId || last?.id !== expectedId ||
        thread.turnId !== expectedId || !['completed', 'interrupted', 'failed'].includes(last.status)) return false
    thread.turnStatus = last.status
    return true
  }

  cancel(thread) {
    if (thread.pendingCompaction) {
      thread.compactionCancel ??= Promise.withResolvers()
      return thread.compactionCancel.promise
    }
    thread.cancelRequested = true
    return (async () => {
      if (!thread.turnId) {
        try { await thread.starting } catch { /* 启动失败由原请求报告 */ }
      }
      if (thread.dead || thread.peer !== this.peer || thread.turnStatus !== 'inProgress' || !thread.turnId) return
      const turnId = thread.turnId
      if (thread.interrupting === turnId) return
      thread.interrupting = turnId
      try {
        await thread.peer.request('turn/interrupt', { threadId: thread.threadId, turnId }, { timeout: 15_000 })
      } catch (error) {
        if (/no active turn to interrupt/i.test(error.message ?? '')) return
        if (thread.interrupting === turnId) thread.interrupting = undefined
        throw error
      }
    })().catch((error) => { if (!thread.dead) thread.push({ type: 'error', error }) })
  }

  forget(dshSessionId) {
    const thread = this.threads.get(dshSessionId)
    if (thread !== undefined) this.releaseCompaction(thread)
    this.threads.delete(dshSessionId)
  }

  async contextWindow(model, cwd) {
    const peer = await this.ensure()
    const { config } = await peer.request('config/read', cwd ? { cwd } : {}, { timeout: 10_000 })
    if (!config) return undefined
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    const catalogPath = config.model_catalog_json ?? join(home, 'models_cache.json')
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
    const slug = model === 'default' ? config.model : model
    const info = catalog.models?.find(entry => entry.slug === slug)
    const override = config.model_context_window
    const capacity = override ?? info?.context_window
    const percent = info?.effective_context_window_percent
    if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isFinite(percent) || percent <= 0 || percent > 100) return undefined
    return Math.floor(capacity * percent / 100)
  }

  async listModels() {
    const peer = await this.ensure()
    const entries = []
    const cursors = new Set()
    let cursor
    do {
      const reply = await peer.request('model/list', cursor === undefined ? {} : { cursor }, { timeout: 30_000 })
      entries.push(...(reply?.data ?? reply?.models ?? []))
      cursor = reply?.nextCursor ?? undefined
      if (cursor !== undefined && cursors.has(cursor)) throw new Error('model/list returned a repeated cursor')
      if (cursor !== undefined) cursors.add(cursor)
    } while (cursor !== undefined)
    return entries.map((entry) => {
      const model = {
        id: String(entry.id ?? entry.model),
        name: String(entry.displayName ?? entry.name ?? entry.id ?? entry.model),
      }
      const efforts = (entry.supportedReasoningEfforts ?? []).map((option) => {
        const effortId = String(option.reasoningEffort ?? option)
        return {
          id: effortId,
          name: EFFORT_LABELS[effortId] ?? effortId,
          ...(option.description ? { description: String(option.description) } : {}),
        }
      })
      if (efforts.length === 0) return model
      const defaultEffort = typeof entry.defaultReasoningEffort === 'string' && entry.defaultReasoningEffort
        ? entry.defaultReasoningEffort
        : undefined
      return {
        ...model,
        reasoning: {
          efforts,
          ...(defaultEffort ? { defaultEffort } : {}),
        },
      }
    })
  }

  async close() {
    this.generation++
    this.starting = undefined
    for (const thread of this.threads.values()) this.releaseCompaction(thread)
    await this.connection?.stop(new Error(`${this.engine.name} connection closed`))
  }
}

export function unwrapShellCommand(raw) {
  if (Array.isArray(raw)) {
    if (raw.length >= 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(String(raw[0])) && /^-[a-z]*c$/i.test(String(raw[1]))) {
      return String(raw[2])
    }
    return raw.join(' ')
  }
  const text = String(raw ?? '').trim()
  const match = /^(?:\/\S+\/)?(?:ba|z|da|k)?sh\s+-[a-z]*c\s+([\s\S]+)$/i.exec(text)
  if (!match) return text
  const body = match[1].trim()
  if ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"))) {
    const quote = body[0]
    const inner = body.slice(1, -1)
    return quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner.replace(/'\\''/g, "'")
  }
  return body
}

const commandActivity = (item) => {
  const actions = (Array.isArray(item.commandActions) ? item.commandActions : [])
    .map(action => action?.command).filter(command => typeof command === 'string' && command.trim() !== '')
  if (actions.length) return actions.join('; ')
  const raw = item.command ?? 'command'
  if (Array.isArray(raw)) return unwrapShellCommand(raw)
  const command = typeof raw === 'string' ? raw.trim() : ''
  if (command === '') return 'command'
  const unwrapped = unwrapShellCommand(command)
  if (unwrapped !== command) return unwrapped
  const shell = command.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]+)$/)
  if (!shell) return command
  const executable = (shell[1] ?? shell[2] ?? shell[3]).split(/[\\/]/).pop()
  if (!/^(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(executable)) return command
  const body = shell[4].match(/^(?:(?:-NoLogo|-NoProfile|-NonInteractive|-ExecutionPolicy\s+\S+)\s+)*(?:-Command|-c|-lc|\/c)\s+([\s\S]+)$/i)?.[1]
  if (!body) return command
  return (body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'")) ? body.slice(1, -1) : body
}

const activityOf = (item) => {
  const kind = item.type === 'commandExecution' ? commandActivity(item)
    : item.type === 'fileChange' ? 'edit'
      : item.type === 'mcpToolCall' ? (item.tool ?? 'tool')
        : (item.title ?? item.type)
  return String(kind).split('\n')[0].slice(0, 120)
}

const detailText = params => [params?.command, params?.reason, JSON.stringify(params?.changes ?? params?.patch ?? '')].filter(Boolean).join('\n').slice(0, 4_000)

// Supports both V136 data-URL image blocks and 0.3.10 `{ mediaType, data }` image blocks.
const inputOf = (block) => {
  if (block.type === 'text') return { type: 'text', text: block.text ?? '', ...(block.text_elements ? { text_elements: block.text_elements } : {}) }
  if (block.type === 'localImage') {
    if (typeof block.path !== 'string' || block.path === '') throw new Error('localImage requires a path')
    return { type: 'localImage', path: block.path, ...(block.detail ? { detail: block.detail } : {}) }
  }
  if (block.type === 'image') {
    if (block.fileId) return { type: 'image', fileId: block.fileId, ...(block.detail ? { detail: block.detail } : {}) }
    const url = block.url ?? (typeof block.data === 'string' && block.data !== ''
      ? (block.data.startsWith('data:') ? block.data : `data:${block.mediaType ?? block.mimeType ?? 'image/png'};base64,${block.data}`)
      : undefined)
    if (typeof url !== 'string' || url === '') throw new Error('image requires a URL or data URL')
    return { type: 'image', url, ...(block.detail ? { detail: block.detail } : {}) }
  }
  throw new Error(`Unsupported Codex input type: ${block.type}`)
}

export function validateCodexPermission(permission) {
  if (!permission || !['read-only', 'workspace-write', 'danger-full-access'].includes(permission.sandbox) || !['on-request', 'never'].includes(permission.approvalPolicy)) {
    throw new Error('Codex requires an explicit session permission state')
  }
}

function rememberNativePermission(thread, reply, fallbackPermission) {
  const names = { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' }
  const reportedSandbox = names[reply?.sandbox?.type]
  const reportedApproval = reply?.approvalPolicy
  if (reportedSandbox === undefined && reportedApproval === undefined && fallbackPermission !== undefined) {
    validateCodexPermission(fallbackPermission)
    thread.permission = { ...fallbackPermission }
    const types = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }
    thread.sandbox = { type: types[fallbackPermission.sandbox] }
    return
  }
  const permission = { sandbox: reportedSandbox, approvalPolicy: reportedApproval }
  validateCodexPermission(permission)
  thread.permission = permission
  thread.sandbox = structuredClone(reply.sandbox)
}

async function sandboxForTurn(peer, thread, permission, cwd) {
  const types = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }
  const type = types[permission.sandbox]
  if (thread.sandbox?.type === type) return structuredClone(thread.sandbox)
  if (type !== 'workspaceWrite') return { type }
  if (typeof cwd !== 'string' || cwd === '') throw new Error('Codex workspace policy requires a cwd')
  const reply = await peer.request('config/read', { cwd }, { timeout: 15_000 })
  if (!reply?.config || typeof reply.config !== 'object') throw new Error('Codex workspace configuration is unavailable')
  const configured = reply.config.sandbox_workspace_write ?? {}
  if (typeof configured !== 'object' || Array.isArray(configured)) throw new Error('Codex workspace configuration is invalid')
  const policy = { type }
  for (const [source, target] of Object.entries({ writable_roots: 'writableRoots', network_access: 'networkAccess', exclude_slash_tmp: 'excludeSlashTmp', exclude_tmpdir_env_var: 'excludeTmpdirEnvVar' })) {
    if (configured[source] === undefined) continue
    const value = configured[source]
    if (source === 'writable_roots' ? !Array.isArray(value) || value.some(root => typeof root !== 'string') : typeof value !== 'boolean') throw new Error('Codex workspace configuration is invalid')
    policy[target] = structuredClone(value)
  }
  return policy
}
