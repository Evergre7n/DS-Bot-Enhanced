// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// The Agent Client Protocol engine dedicated to native Antigravity: one child
// process per workspace folder (`cwdPerProcess`), ACP over stdio, with preflight
// workspace verification, Hydrogen XHigh selection witness, and transcript status witness.
import { windowsStdioBaseEnv } from './win-stdio-env.js'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterProcessOutput } from './lines.js'
import { JsonRpcPeer, wireProcess, EventQueue, writeJsonRpcMessage } from './jsonrpc.js'
import { cleanEnv, findEngineExecutable, spawnAgent, terminateChild } from './discover.js'
import { acpInputOf } from './acp.js'
import { acpMode } from './engines.js'
import { beginNativeCompactionWitness, beginNativeStatusWitness, createAntigravityPromptOutput, nativeReadPath } from './antigravity-status.js'
import { probeWorkerLiveness } from './process-liveness.js'

const CLIENT = { name: 'ds-bot', version: '1' }
const HYDROGEN = 'gemini-4-hydrogen'
const HYDROGEN_XHIGH = 'gemini-4-hydrogen-xhigh'
const hydrogenXhighSelected = session => configOptionsOf(session.configOptions ?? [], 'model')?.currentValue === HYDROGEN
  && configOptionsOf(session.configOptions ?? [], 'thought_level')?.currentValue === 'xhigh'
const hydrogenSelectionError = () => Object.assign(
  new Error('Antigravity did not confirm the advertised Gemini 4 Hydrogen Extra variant. No model prompt was sent.'),
  { code: 'LOCAL_AGENT_MODEL' },
)
import { contentReviewCode } from '../../shared/content-review.js'

// DS Bot's loopback MCP server, which carries the Bot's team tools.
const MCP_SERVER = 'dsbot'
const AUTH_ERROR = /not signed in|not logged in|login required|unauthorized|authentication/i
const TIMEOUT_ERROR = /timed out|timeout/i
const ANTIGRAVITY_NETWORK_RETRY_DELAYS_MS = [2_500, 6_000]
const CANCEL_SETTLE_MS = [250, 500, 1000, 2000, 3000, 4000]

// 只有当前会话的原生明确拒收能证明本次没有入队。其他 -32603 可能已执行。
function cancelledBeforeAdmission(error, id) {
  return error?.code === -32603 && typeof id === 'string' && id.length > 0 &&
    error.message === "Can't add this prompt to session " + id +
      ': the running prompt is being cancelled; wait for it to finish, then send this prompt again'
}
// Antigravity 流式无进展超时（8 分钟纯空闲）与原生工具活跃但零状态更新的绝对静默上限（20 分钟）；
// 若无头子进程探针持续证实有真实业务子进程/进度推进，保护窗可顺延至 2 小时硬上限以防长上传/长编译被误杀。
const AGY_STREAM_IDLE_STALL_MS = 480_000
const AGY_ACTIVE_TOOL_STALL_MS = 1_200_000
const AGY_LONG_WAIT_PROBE_AFTER_MS = 180_000
const AGY_LONG_WAIT_PROBE_INTERVAL_MS = 60_000
const AGY_BG_STATUS_HEARTBEAT_MS = 15_000
const AGY_BG_TOOL_SHOW_AFTER_MS = 10_000
const AGY_VERIFIED_BG_HARD_CAP_MS = 7_200_000
const AGY_EXECUTOR_FINAL_RECOVERY_PROMPT = '[DS Bot transport recovery] Your final response after completing the tool calls in this turn was discarded due to a transient upstream provider stop reason. Do NOT repeat any already-completed tool calls, message_bot dispatches, or file edits; directly output your concise final response to the user based on the current conversation state.'
const ANTIGRAVITY_NON_RETRIABLE_RE = /(?:AUTH_ERROR|not signed in|not logged in|login required|unauthorized|authentication|RESOURCE_EXHAUSTED|\b429\b|\b401\b|\b403\b|quota|billing|rate\s+limit|permission\s+denied|invalid\s+argument|session\s+not\s+found)/i
const ANTIGRAVITY_TRANSIENT_NETWORK_RE = /(?:network\s+issue\s+connecting\s+to\s+the\s+server|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|fetch\s+failed|socket\s+hang\s+up|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|\bterminated\b|\b50[234]\b|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)/i
const STALE_MCP_DIR_RE = /^dsbot_[0-9a-f]{8}$/i
const STALE_MCP_MAX_AGE_MS = 86_400_000
const STALE_MCP_PRUNE_INTERVAL_MS = 6 * 3_600_000
let lastAntigravityMcpPruneAt = 0

// 判断 Antigravity CLI 零进展阶段的网络抖动是否可安全退避重试（严格排除鉴权、429/额度与 -32602 会话失效）
export function isRetriableAntigravityNetworkError(error) {
  if (!error || error?.code === -32602 || contentReviewCode(error)) return false
  const parts = [
    error?.code !== undefined ? String(error.code) : undefined,
    error?.message,
    error?.data?.message,
    error?.data?.details,
    typeof error?.data === 'string' ? error.data : undefined,
  ].filter(v => typeof v === 'string' && v.trim() !== '')
  if (parts.length === 0) return false
  const detail = parts.join('\n')
  if (AUTH_ERROR.test(detail) || ANTIGRAVITY_NON_RETRIABLE_RE.test(detail)) return false
  return ANTIGRAVITY_TRANSIENT_NETWORK_RE.test(detail)
}

function waitAntigravityRetry(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const onAbort = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// 定期回收超过 24h 的孤儿 dsbot_<8hex> MCP 缓存目录，并立即清除遗留的无后缀 `dsbot` 目录以杜绝跨会话无后缀残留
export function pruneStaleAntigravityMcpDirs(
  mcpRoot = join(homedir(), '.gemini', 'antigravity-cli', 'mcp'),
  { maxAgeMs = STALE_MCP_MAX_AGE_MS, maxDelete = 200, now = Date.now(), removeUnsuffixed = true } = {},
) {
  if (!mcpRoot || !existsSync(mcpRoot)) {
    return { removed: 0, keptRecent: 0, keptOther: 0, errors: 0, skipped: true }
  }
  let removed = 0
  let keptRecent = 0
  let keptOther = 0
  let errors = 0
  let entries
  try {
    entries = readdirSync(mcpRoot, { withFileTypes: true })
  } catch {
    return { removed: 0, keptRecent: 0, keptOther: 0, errors: 1 }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      keptOther += 1
      continue
    }
    const isLegacyUnsuffixed = removeUnsuffixed && entry.name.toLowerCase() === MCP_SERVER
    if (!isLegacyUnsuffixed && !STALE_MCP_DIR_RE.test(entry.name)) {
      keptOther += 1
      continue
    }
    const target = join(mcpRoot, entry.name)
    try {
      if (isLegacyUnsuffixed) {
        rmSync(target, { recursive: true, force: true })
        removed += 1
        continue
      }
      const st = statSync(target)
      if (now - st.mtimeMs >= maxAgeMs) {
        if (removed < maxDelete) {
          rmSync(target, { recursive: true, force: true })
          removed += 1
        }
      } else {
        keptRecent += 1
      }
    } catch {
      errors += 1
    }
  }
  return { removed, keptRecent, keptOther, errors }
}

function scheduleAntigravityMcpPrune() {
  const now = Date.now()
  if (now - lastAntigravityMcpPruneAt < STALE_MCP_PRUNE_INTERVAL_MS) return
  lastAntigravityMcpPruneAt = now
  setTimeout(() => { try { pruneStaleAntigravityMcpDirs() } catch {} }, 500).unref?.()
}
const BUNDLED_MCP_STDIO = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.js')

const resolveDefaultPython = () => {
  for (const candidate of [process.env.PYTHON_EXE, 'C:/Python314/python.exe']) {
    if (typeof candidate === 'string' && isAbsolute(candidate) && existsSync(candidate)) return candidate
  }
  return findEngineExecutable({ command: 'python' }) ?? 'C:/Python314/python.exe'
}
const TRUSTED_PREFLIGHT = Object.freeze({
  configPath: process.env.DSBOT_POLICY_GATE_CONFIG || '',
  python: resolveDefaultPython(),
  script: process.env.DSBOT_AGY_GATE_SCRIPT || '',
  knownRoots: (process.env.DSBOT_AGY_KNOWN_ROOTS || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean),
})
const insideRoot = (cwd, root) => { const suffix = relative(resolve(root), resolve(cwd)); return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`)) }
const gateError = code => Object.assign(new Error('Antigravity workspace preparation was not confirmed; no native model session was started.'), { code })

// Only trusted host construction may override deployment paths. Route specs,
// environment variables and model input cannot choose a preflight program.
export async function prepareAntigravityWorkspace(cwd, trusted = {}) {
  const settings = { ...TRUSTED_PREFLIGHT, ...trusted }
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) throw gateError('AGY_PREFLIGHT_INVALID_CWD')
  let roots
  try {
    const config = JSON.parse(readFileSync(settings.configPath, 'utf8').replace(/^\uFEFF/, ''))
    roots = [config.repositoryRoot, ...config.boundWorkspaceRoots]
    if (!roots.every(root => typeof root === 'string' && isAbsolute(root) && !root.includes('\0'))) throw new Error('invalid trusted roots')
  } catch {
    if (settings.knownRoots.some(root => insideRoot(cwd, root))) throw gateError('AGY_PREFLIGHT_BINDING_UNAVAILABLE')
    return { skipped: true }
  }
  if (!roots.some(root => insideRoot(cwd, root))) return { skipped: true }
  if (![settings.python, settings.script].every(value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0'))) throw gateError('AGY_PREFLIGHT_INVALID_DEPLOYMENT')
  const runOnce = () => new Promise((accept, reject) => {
    let child, settled = false, text = '', timer
    const finish = (error) => { if (settled) return; settled = true; clearTimeout(timer); if (error) { try { child?.kill('SIGTERM') } catch {} reject(error) } else accept() }
    try { child = spawn(settings.python, ['-I', '-B', settings.script, 'PrepareWorkspace'], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }) }
    catch { finish(gateError('AGY_PREFLIGHT_FAILED')); return }
    timer = setTimeout(() => finish(gateError('AGY_PREFLIGHT_TIMEOUT')), settings.timeoutMs ?? 45_000)
    child.on('error', () => finish(gateError('AGY_PREFLIGHT_FAILED')))
    child.stdin.on('error', () => finish(gateError('AGY_PREFLIGHT_FAILED')))
    child.stderr.resume() // Never copy private gate text to ACP, host output or logs.
    child.stdout.on('data', (bytes) => { text += bytes.toString('utf8'); if (text.length > 16_384) finish(gateError('AGY_PREFLIGHT_INVALID_RESULT')) })
    child.on('close', (code, signal) => finish(code === 0 && signal === null && text.trim() === '{}' ? undefined : gateError('AGY_PREFLIGHT_DENIED')))
    const payload = { scope: 'dsbot', workspacePaths: [resolve(cwd)] }
    if (typeof settings.ownerBotId === 'string' && settings.ownerBotId) payload.ownerBotId = settings.ownerBotId
    child.stdin.end(JSON.stringify(payload))
  })
  try {
    await runOnce()
  } catch (error) {
    if (error?.code !== 'AGY_PREFLIGHT_TIMEOUT' || settings.timeoutMs !== undefined) throw error
    await runOnce()
  }
  return { prepared: true }
}

const extractedBridges = new Map()
// Electron's ASAR reader does not span external CLI processes spawned by Node:
// extract the bridge into a deterministic content-addressed path under a private
// current-user directory so `mcpServers.args` stays byte-identical across restarts.
export function stdioBridgePath(source = BUNDLED_MCP_STDIO) {
  if (!/\.asar[\\/]/u.test(source)) return source
  const cached = extractedBridges.get(source)
  if (cached !== undefined && existsSync(cached)) return cached
  const bytes = readFileSync(source)
  const userHash = createHash('sha256').update(userInfo().username.toLowerCase()).digest('hex').slice(0, 16)
  const contentHash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const dir = join(tmpdir(), `dsb-mcp-${userHash}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  const target = join(dir, `mcp-stdio-${contentHash}.mjs`)
  let matches = false
  if (existsSync(target)) {
    try { matches = readFileSync(target).compare(bytes) === 0 } catch { matches = false }
  }
  if (!matches) {
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(tmp, bytes, { mode: 0o600 })
    try { renameSync(tmp, target) } catch {
      try { rmSync(tmp, { force: true }) } catch {}
      if (!existsSync(target)) writeFileSync(target, bytes, { mode: 0o600 })
    }
  }
  extractedBridges.set(source, target)
  return target
}

function resolveMcpNodeCommand() {
  const explicit = process.env.DSBOT_MCP_NODE_EXE
  for (const candidate of [explicit, process.env.DSBOT_RUNTIME_NODE]) {
    if (typeof candidate === 'string' && isAbsolute(candidate) && existsSync(candidate)) {
      return { command: resolve(candidate), electronAsNode: false }
    }
  }
  return { command: process.execPath, electronAsNode: true }
}

const maxWorkerMcpOpens = () => {
  const configured = Number(process.env.DSBOT_AGY_MAX_MCP_OPENS)
  return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 64
}

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_NAMES = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }
const CONVERSATION_OPEN_RACE = /Failed to start Antigravity conversation|initialized by another opener/i

// 串行化同进程内 Antigravity worker 的启动与会话创建，避免多个 agy.exe 并发打开 SQLite 轨迹库触发 -32603。
let antigravityOpenTail = Promise.resolve()
function withAntigravityOpenLock(task) {
  const run = antigravityOpenTail.then(task, task)
  antigravityOpenTail = run.then(() => undefined, () => undefined)
  return run
}

export class AntigravityEngine {
  constructor(route, engine, { findExecutable, defaultEfforts = new Map(), sessionEfforts = new Map(), antigravityPreflight = {}, isolateUnifiedLogin = false }) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.antigravityPreflight = antigravityPreflight
    this.isolateUnifiedLogin = typeof isolateUnifiedLogin === 'function' ? isolateUnifiedLogin : () => Boolean(isolateUnifiedLogin)
    this.defaultEfforts = defaultEfforts
    this.sessionEfforts = sessionEfforts
    this.hasModelConfig = false
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    this.sessions = new Map()
    this.caps = {}
    this.listed = { modes: [], configOptions: [], models: [] }
    this.commands = new Map()
    this.workers = new Map()
    this.sessionWorkers = new Map()
    this.retiredWorkers = new Set()
    this.retireAfterPrompt = false
    this.mcpOpens = 0
    this.verifiedMcpServers = new Set()
    this.accountEpoch = 0
    this.ephemeral = false
    this.cachedModels = undefined
    this.modelsInFlight = undefined
  }

  // 清除引擎及其池内 worker 的模型目录缓存，确保 local-agent-refresh 与配置戳变化立即重新拉取最新目录。
  clearModelCache() {
    this.cachedModels = undefined
    this.modelsInFlight = undefined
    for (const worker of this.workers.values()) {
      worker.cachedModels = undefined
      worker.modelsInFlight = undefined
    }
  }

  async rotateAccount() {
    this.accountEpoch += 1
    this.cachedModels = undefined
    this.modelsInFlight = undefined
    this.defaultEfforts.clear()
    if (this.engine.cwdPerProcess) {
      const closing = []
      for (const [key, worker] of [...this.workers.entries()]) {
        this.workers.delete(key)
        const busy = [...worker.sessions.values()].some(s => s?.promptPending === true)
        if (busy) {
          worker.retireAfterPrompt = true
          worker.onRetiredIdle = () => {
            this.retiredWorkers.delete(worker)
            for (const [sid, mapped] of [...this.sessionWorkers.entries()]) {
              if (mapped === worker) this.sessionWorkers.delete(sid)
            }
          }
          this.retiredWorkers.add(worker)
        } else {
          for (const [sid, mapped] of [...this.sessionWorkers.entries()]) {
            if (mapped === worker) this.sessionWorkers.delete(sid)
          }
          closing.push(worker.close().catch(() => {}))
        }
      }
      await Promise.all(closing)
      return
    }
    const busy = [...this.sessions.values()].some(s => s?.promptPending === true)
    if (busy) {
      this.retireAfterPrompt = true
    } else {
      await this.close().catch(() => {})
    }
  }

  activeWorker() {
    return [...this.workers.values()].find(worker => worker.peer !== undefined)
  }

  spawnWorker(cwd) {
    const worker = new AntigravityEngine(
      this.route,
      { ...this.engine, cwdPerProcess: false, ...(cwd ? { spawnCwd: cwd } : {}) },
      { findExecutable: this.findExecutable, defaultEfforts: new Map(this.defaultEfforts), sessionEfforts: this.sessionEfforts, antigravityPreflight: this.antigravityPreflight, isolateUnifiedLogin: this.isolateUnifiedLogin },
    )
    worker.ownedByPool = true
    return worker
  }

  workerOf(session, dshSessionId = session?.dshSessionId) {
    const direct = session?._worker
    if (direct !== undefined && !direct.deadWorker) return direct
    const mapped = dshSessionId !== undefined ? this.sessionWorkers.get(dshSessionId) : undefined
    return mapped !== undefined && !mapped.deadWorker ? mapped : undefined
  }

  supportsImages(session) {
    return (this.workerOf(session) ?? this).caps.image
  }

  canSteer(session) {
    return session?.promptPending === true
  }

  async ensure() {
    if (this.peer !== undefined) return this.peer
    if (this.starting !== undefined) return this.starting
    const starting = this.startPeer()
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async startPeer() {
    const bin = findEngineExecutable(this.engine, name => this.findExecutable(name))
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    this.bin = bin
    const spawnCwd = this.engine.spawnCwd && existsSync(this.engine.spawnCwd) ? this.engine.spawnCwd : undefined
    await prepareAntigravityWorkspace(resolve(spawnCwd ?? process.cwd()), this.antigravityPreflight)
    scheduleAntigravityMcpPrune()
    const peerTmpDir = mkdtempSync(join(tmpdir(), 'dsb-agy-tmp-'))
    let tmpCleaned = false
    const cleanupTmp = () => {
      if (tmpCleaned) return
      tmpCleaned = true
      setTimeout(() => { try { rmSync(peerTmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }) } catch {} }, 150).unref?.()
    }
    // 直接以 windowsHide 启动 agy.exe，不经 codex-headless 私有桌面包装，并为每个 worker 进程提供独立 TEMP/TMP 目录。
    const isolateUnified = Boolean(this.isolateUnifiedLogin?.())
    const child = spawnAgent(bin, this.engine.args ?? [], {
      ...(spawnCwd !== undefined ? { cwd: spawnCwd } : {}),
      env: antigravityEnv({ ...this.engine.env, TEMP: peerTmpDir, TMP: peerTmpDir, ...(isolateUnified ? { AGY_UNIFIED_LOGIN: '0' } : {}) }),
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
      directSpawn: true,
    })
    child.once('close', cleanupTmp)
    this.child = child
    this.childSpawnedAtMs = Date.now()
    this.peerTmpCleanup = cleanupTmp
    const peer = this.peer = new JsonRpcPeer((line, completed) => writeJsonRpcMessage(child.stdin, line, completed))
    wireProcess(child, peer)
    const gone = (error) => {
      peer.close(error)
      cleanupTmp()
      // A process close() let go of must not take the one that replaced it along.
      if (this.child !== child) return
      this.child = undefined
      this.peer = undefined
      this.verifiedMcpServers.clear()
      if (this.peerTmpCleanup === cleanupTmp) this.peerTmpCleanup = undefined
      for (const session of this.sessions.values()) {
        session.dead = true
        // peer.close settles the owned prompt exactly once; no duplicate error event.
      }
    }
    afterProcessOutput(child, (code, signal) => gone(new Error(`${this.engine.name} exited${signal ? ` (${signal})` : code !== null ? ` (${code})` : ''}`)))
    // A CLI that cannot start at all (a broken install, a missing interpreter)
    // raises 'error', never 'exit'; unheard it takes the host down.
    child.on('error', error => gone(Object.assign(new Error(`${this.engine.name} could not start: ${error.message}`), { code: 'LOCAL_AGENT_EXIT' })))
    peer.notificationHandler = (method, params) => this.child === child && this.onNotice(method, params)
    peer.requestHandler = (method, params) => this.child === child && this.onRequest(method, params)
    try {
      const reply = await peer.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
        clientInfo: CLIENT,
      }, { timeout: 60_000 })
      if (this.child !== child) {
        throw Object.assign(new Error(`${this.engine.name} closed while starting`), { code: 'LOCAL_AGENT_EXIT' })
      }
      const agentCaps = reply?.agentCapabilities ?? {}
      const mcpCaps = agentCaps.mcpCapabilities ?? agentCaps.mcp_capabilities
      const sessionCaps = agentCaps.sessionCapabilities ?? agentCaps.session_capabilities
      const promptCaps = agentCaps.promptCapabilities ?? agentCaps.prompt_capabilities
      const mcpHttp = mcpCaps?.http
      this.caps = {
        image: promptCaps?.image === true,
        mcpMode: mcpHttp === true ? 'http' : mcpHttp === false ? 'stdio' : undefined,
        mcpSse: mcpCaps?.sse === true,
        close: sessionCaps?.close != null,
        load: agentCaps.loadSession === true,
      }
      return peer
    } catch (error) {
      peer.close(error)
      if (this.child === child) {
        this.child = undefined
        this.peer = undefined
        terminateChild(child)
      }
      cleanupTmp()
      throw error
    }
  }

  sessionFor(dshSessionId) {
    let session = this.sessions.get(dshSessionId)
    if (session === undefined || session.dead) {
      const queue = new EventQueue()
      session = {
        dshSessionId,
        acpSessionId: undefined,
        dead: false,
        modes: [],
        toolCalls: new Map(),
        reportedToolCalls: new Set(),
        push: event => queue.push(event.turnId === undefined && session.activePrompt !== undefined ? { ...event, turnId: session.activePrompt } : event),
        next: () => queue.next(),
      }
      this.sessions.set(dshSessionId, session)
    }
    return session
  }

  onNotice(method, params) {
    if (typeof params?.sessionId !== 'string' || !params.sessionId) return
    if (params?.update?.sessionUpdate === 'available_commands_update') {
      this.commands.set(params.sessionId, (params.update.availableCommands ?? []).map(command => command?.name).filter(Boolean))
      return
    }
    const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId)
    if (!session || session.dead) return
    // session/load 会重放旧正文、思考和工具。重绑工具、恢复已卸载会话时，外层回合甚至仍在等待。
    // 只在本次原生 prompt 请求内接收输出。配置和命令清单仍可在加载时更新。
    const updateType = params?.update?.sessionUpdate
    if (method !== 'session/update' || updateType !== 'config_option_update') {
      const input = session.promptInput
      if (!input || input.owner !== session.activeToolAudit || input.id !== params.sessionId) return
      if (input.closed) {
        // 迟到的输出不能归入下一轮，也不能继续自动重试。
        if (method === 'session/update' &&
            ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(updateType)) {
          input.owner.lateActivity = true
          if (input.rejected) session.nativePromptProgress?.()
        }
        return
      }
    }
    if (method === '_cognition.ai/compaction') {
      session.nativeStatusOutput?.ordinary()
      session.push({ type: 'compaction', status: compactionStatus(params?.status) })
      return
    }
    if (method !== 'session/update') return
    const update = params?.update ?? {}
    const watch = session.agyPromptWatch
    if (['agent_thought_chunk', 'plan', 'compaction_update'].includes(update.sessionUpdate)) session.nativeStatusOutput?.ordinary()
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = textOf(update.content)
        if (text) {
          if (text.trim()) watch?.progress()
          session.nativePromptProgress?.()
        }
        if (session.nativeStatusOutput) session.nativeStatusOutput.write(text)
        else session.push({ type: 'text', text })
        break
      }
      case 'agent_thought_chunk': {
        const text = textOf(update.content)
        if (text) {
          if (text.trim()) {
            session.sawPromptThought = true
            watch?.progress()
          }
          session.nativePromptProgress?.()
        }
        session.push({ type: 'thought', text })
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        session.nativeStatusOutput?.flush({ keepWitness: true })
        const id = update.toolCallId
        const known = id === undefined ? undefined : session.toolCalls.get(id)
        const call = mergeCall(known, update)
        if (id !== undefined) session.toolCalls.set(id, call)
        if (watch && typeof id === 'string' && id) {
          const prior = watch.toolStates.get(id)
          const status = update.status ?? (update.sessionUpdate === 'tool_call' && prior === undefined ? 'pending' : undefined)
          if (isNativeAntigravityTimerCall(call)) {
            const prevSpec = watch.nativeTimers.get(id) ?? {}
            watch.nativeTimers.set(id, { ...prevSpec, ...extractNativeTimerSpec(call) })
          }
          if (status && prior !== status && !['completed', 'failed', 'cancelled'].includes(prior)) {
            watch.toolStates.set(id, status)
            const desc = describeCall(call)
            if (desc) watch.toolNotes?.set(id, desc)
            watch.progress(desc)
          }
        }
        // A loaded session can stream historical calls. Only count calls opened by this prompt.
        const audit = session.activeToolAudit
        if (audit && typeof id === 'string' && (audit.nativeCalls.has(id) || (!known && update.sessionUpdate === 'tool_call'))) {
          audit.nativeCalls.set(id, call)
          session.nativePromptProgress?.()
        }
        if (audit && typeof id === 'string' && ownToolCall(call)
            && (audit.calls.has(id) || (!known && update.sessionUpdate === 'tool_call'))) {
          const name = /^mcp_dsbot_(?:[0-9a-f]{8}_)?([A-Za-z0-9_-]{1,96})$/i.exec(call.name ?? '')?.[1] ?? 'dsbot'
          audit.calls.set(id, { name, status: call.status })
        }
        const team = ownToolCall(call)
        const described = describeCall(call)
        const reported = id !== undefined && session.reportedToolCalls.has(id)
        if (!reported) {
          if (update.status === 'failed' && known?.status !== 'failed') {
            if (id !== undefined) session.reportedToolCalls.add(id)
            session.push({ type: 'activity', text: `▸ ${described} — failed`, failed: true, ...(team ? { team: true } : {}) })
          } else {
            if (id !== undefined) session.reportedToolCalls.add(id)
            session.push({ type: 'activity', text: `▸ ${described}`, ...(team ? { team: true } : {}) })
          }
        } else if (update.status === 'failed' && known?.status !== 'failed') {
          session.push({ type: 'activity', text: `▸ ${described} — failed`, failed: true, ...(team ? { team: true } : {}) })
        } else if (update.status !== 'completed' && described !== describeCall(known)) {
          session.push({ type: 'status', text: described, ...(team ? { team: true } : {}) })
        }
        break
      }
      case 'plan': session.sawPromptThought = true; watch?.change('plan', planText(update.entries)); session.push({ type: 'thought', text: planText(update.entries) }); break
      case 'usage_update': {
        if (update._meta?.['cognition.ai/subagent_context'] !== undefined) break
        if (typeof update.used === 'number') {
          watch?.change('usage', String(update.used))
          session.push({ type: 'context', used: update.used, ...(typeof update.size === 'number' ? { size: update.size } : {}) })
        }
        break
      }
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) {
          session.configOptions = update.configOptions
          session.configRevision = (session.configRevision ?? 0) + 1
          session.modes = update.modes?.availableModes ?? configOptionsOf(update.configOptions, 'mode')?.options ?? session.modes
        }
        break
      }
      case 'compaction_update': watch?.change('compaction', String(update.status ?? '')); session.push({ type: 'compaction', status: compactionStatus(update.status) }); break
      default: break
    }
  }

  onRequest(method, params) {
    if (method === 'session/request_permission') {
      const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId)
      if (!session || session.dead || !params?.sessionId) return Promise.reject({ code: -32603, message: 'unknown session' })
      const input = session.promptInput
      if (!input || input.owner !== session.activeToolAudit || input.id !== params.sessionId || input.closed) {
        if (input?.closed) input.owner.lateActivity = true
        if (input?.rejected) session.nativePromptProgress?.()
        return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      }
      session.nativeStatusOutput?.flush({ keepWitness: true })
      const options = (params?.options ?? []).map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind }))
      const call = callOf(session, params?.toolCall)
      if (typeof params?.toolCall?.toolCallId === 'string' && session.activeToolAudit) session.nativePromptProgress?.()
      const once = (ownToolCall(call) || session.preset === 'danger-full-access')
        ? (options.find(option => option.kind === 'allow_once') ?? options.find(option => option.kind === 'allow_always'))
        : undefined
      if (once !== undefined) return Promise.resolve({ outcome: { outcome: 'selected', optionId: once.optionId } })
      const action = describeCall(call)
      return new Promise((resolve) => {
        const id = `perm-${Math.random().toString(36).slice(2)}`
        const watch = session.agyPromptWatch
        watch?.approvals.add(id)
        watch?.progress()
        const reply = (optionId) => {
          watch?.approvals.delete(id)
          watch?.progress()
          if (optionId === null) resolve({ outcome: { outcome: 'cancelled' } })
          else resolve({ outcome: { outcome: 'selected', optionId } })
        }
        session.push({
          type: 'permission', id, reply, nativeToolCallId: call.toolCallId,
          action,
          detail: detailText(call, action),
          options,
          changes: CHANGE_KINDS.has(call.kind),
        })
      })
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  async openInWorker(dshSessionId, openArgs) {
    const existing = openArgs.ephemeral === true ? this.activeWorker() : undefined
    const baseCwd = openArgs.cwd ? resolve(openArgs.cwd) : ''
    const keyCwd = process.platform === 'win32' ? baseCwd.toLowerCase() : baseCwd
    const ownerSeat = openArgs.ephemeral === true ? '' : String(openArgs.ownerBotId ?? '').trim()
    const key = ownerSeat ? `${keyCwd}\0${ownerSeat}` : keyCwd
    const reused = existing !== undefined
    let worker = existing ?? this.workers.get(key)
    const created = worker === undefined
    if (created) {
      worker = this.spawnWorker(baseCwd)
      worker.poolParent = this
      worker.ownerSeat = ownerSeat
      if (openArgs.ephemeral === true) worker.ephemeral = true
      this.workers.set(key, worker)
    }
    try {
      const session = await worker.open(dshSessionId, openArgs)
      session.ownerBotId = ownerSeat || openArgs.ownerBotId
      session.hostContextKey = openArgs.hostContextKey ?? dshSessionId
      session._worker = worker
      this.sessionWorkers.set(dshSessionId, worker)
      this.caps.image = worker.caps.image
      return session
    } catch (error) {
      if (created && !reused && ![...this.sessionWorkers.values()].includes(worker)) {
        this.workers.delete(key)
        await worker.close().catch(() => {})
      }
      throw error
    }
  }

  mcpModes(mcp) {
    if (mcp === undefined || this.caps.mcpMode === 'none') return ['none']
    if (process.platform === 'win32' && mcp.pipeName !== undefined) return ['stdio']
    if (this.caps.mcpMode === 'stdio') return ['stdio']
    return ['http', 'stdio']
  }

  recordDefaultEffort(reply, modelKey = '') {
    const effort = configOptionsOf(reply?.configOptions ?? [], 'thought_level')?.currentValue
    if (effort !== undefined && !this.defaultEfforts.has(modelKey)) this.defaultEfforts.set(modelKey, effort)
  }

  setSessionEffort(acpSessionId, effort) {
    if (acpSessionId === undefined) return
    if (effort === undefined) this.sessionEfforts.delete(acpSessionId)
    else this.sessionEfforts.set(acpSessionId, effort)
  }

  async newSession(peer, { cwd, mcp }) {
    const modes = this.mcpModes(mcp)
    let lastError
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[i]
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const reply = await peer.request('session/new', { cwd, mcpServers: serversFor(mcp, mode) }, { timeout: 60_000 })
          if (mcp !== undefined) this.caps.mcpMode = mode
          this.recordDefaultEffort(reply, '')
          return reply
        } catch (error) {
          lastError = error
          const text = String(error?.message ?? error)
          const openRace = (error?.code === -32603 || CONVERSATION_OPEN_RACE.test(text))
            && !AUTH_ERROR.test(text) && !TIMEOUT_ERROR.test(text)
          if (openRace && attempt < 2) {
            await wait(200 * (attempt + 1))
            continue
          }
          if (mcp === undefined || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text) || i === modes.length - 1) throw error
          break
        }
      }
    }
    throw lastError
  }

  async loadSession(peer, { cwd, mcp, resumeId, allowFreshFallback = false }) {
    const modes = this.mcpModes(mcp)
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[i]
      try {
        const reply = await peer.request('session/load', { cwd, mcpServers: serversFor(mcp, mode), sessionId: resumeId }, { timeout: 60_000 })
        if (mcp !== undefined) this.caps.mcpMode = mode
        return { reply, loaded: true }
      } catch (error) {
        const text = String(error?.message ?? error)
        if (AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text)) throw error
        const missingNativeSession = error?.code === -32602 && /session not found/i.test(text)
        if (i === modes.length - 1) {
          if (allowFreshFallback || missingNativeSession) {
            const reply = await this.newSession(peer, { cwd, mcp })
            return { reply, loaded: false, replacedSessionOfOtherAccount: true }
          }
          throw Object.assign(new Error(`Antigravity could not verify original session ${resumeId}: ${text}; no new session or business replay was started.`), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
        }
      }
    }
  }

  async open(dshSessionId, openArgs) {
    if (this.engine.cwdPerProcess) return this.openInWorker(dshSessionId, openArgs)
    const { cwd, mcp, resumeId, preset, model, accountSwitched = false, allowFreshFallback = false } = openArgs
    const { session, reply } = await withAntigravityOpenLock(async () => {
      await prepareAntigravityWorkspace(resolve(cwd), this.antigravityPreflight)
      const peerExisted = this.peer !== undefined
      const peer = await this.ensure()
      const currentSession = this.sessionFor(dshSessionId)
      if (currentSession.mcpReloadUnverified) throw Object.assign(new Error('Antigravity did not confirm release of the previous MCP binding. Restart the native driver before retrying; no model prompt was sent.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
      if (process.platform === 'win32' && typeof mcp?.listenPipe === 'function') await mcp.listenPipe()
      const plannedModes = this.mcpModes(mcp)
      const hasTools = Boolean(mcp?.observeCatalogue && mcp.tools().length)
      const plannedKey = hasTools && plannedModes.length === 1 && plannedModes[0] !== 'none'
        ? JSON.stringify(serversFor(mcp, plannedModes[0]))
        : undefined
      // 同一个存活 agy.exe worker 对完全一致的 mcpServers 配置会在进程内缓存 MCP 连接与工具表，
      // 闲置关闭后重开同一确定性命名管道时不会再次发起 tools/list；仅在新 worker 或工具集变更时强制等待目录拉取。
      const alreadyVerifiedOnPeer = Boolean(peerExisted && plannedKey && this.verifiedMcpServers.has(plannedKey))
      if (mcp !== undefined && !alreadyVerifiedOnPeer) this.mcpOpens += 1
      const observe = hasTools && !alreadyVerifiedOnPeer ? () => mcp.observeCatalogue() : undefined
      const catalogue = observe?.()
      let { reply: openedReply, loaded, replacedSessionOfOtherAccount } = resumeId !== undefined
        ? await this.loadSession(peer, { cwd, mcp, resumeId, allowFreshFallback: allowFreshFallback || accountSwitched })
        : { reply: await this.newSession(peer, { cwd, mcp }), loaded: false, replacedSessionOfOtherAccount: false }
      currentSession.acpSessionId = openedReply?.sessionId ?? resumeId
      currentSession.openCwd = cwd
      currentSession.openMcp = mcp
      currentSession.ownerBotId = openArgs.ownerBotId
      currentSession.hostContextKey = openArgs.hostContextKey ?? dshSessionId
      currentSession.replacedSessionOfOtherAccount = replacedSessionOfOtherAccount === true
      currentSession.accountSwitched = accountSwitched === true
      currentSession.nativeStatusFresh = !loaded
      currentSession.nativeClosed = false
      currentSession.loadedFreshMcp = Boolean(loaded && mcp !== undefined && !alreadyVerifiedOnPeer)
      if (catalogue) {
        if (await catalogue()) {
          const activeMode = this.caps.mcpMode ?? plannedModes[0]
          if (hasTools && activeMode && activeMode !== 'none') {
            this.verifiedMcpServers.add(JSON.stringify(serversFor(mcp, activeMode)))
          }
        } else {
          const unavailable = () => Object.assign(new Error('Antigravity did not retrieve this session’s DS Bot tool catalogue. No model prompt or tool call was sent.'), { code: 'LOCAL_AGENT_TOOL_CATALOGUE_UNAVAILABLE' })
          const id = currentSession.acpSessionId
          if (!id || (this.caps.mcpMode !== 'http' && this.caps.mcpMode !== 'stdio') || !this.caps.load || !this.caps.close) {
            await this.unloadSession(currentSession)
            throw unavailable()
          }
          if (!await this.unloadSession(currentSession)) throw unavailable()
          const rebound = observe()
          currentSession.nativeClosed = false
          try {
            openedReply = await peer.request('session/load', { cwd, sessionId: id, mcpServers: serversFor(mcp, 'stdio') }, { timeout: 60_000 })
            if (openedReply?.sessionId !== id || !await rebound()) throw unavailable()
            this.verifiedMcpServers.add(JSON.stringify(serversFor(mcp, 'stdio')))
          } catch (error) {
            await this.unloadSession(currentSession)
            throw error
          }
        }
      }
      currentSession._loadedOpen = loaded
      return { session: currentSession, reply: openedReply }
    })
    const loaded = session._loadedOpen === true
    delete session._loadedOpen
    const loadedEffort = configOptionsOf(reply?.configOptions ?? [], 'thought_level')?.currentValue
    const listed = this.remember(reply)
    session.configOptions = listed.configOptions
    session.modes = listed.modes
    session.models = listed.models
    const mode = acpMode(preset, session.modes, this.engine.modes)
    if (mode === undefined) throw Object.assign(new Error(`Antigravity has no advertised mode for ${preset}; permission was not expanded.`), { code: 'LOCAL_AGENT_PERMISSION' })
    await this.setOption(session, 'mode', mode).catch((error) => { throw Object.assign(new Error(`Antigravity did not confirm permission mode ${mode}: ${error.message}`), { code: 'LOCAL_AGENT_PERMISSION' }) })
    session.preset = preset
    const modelKey = model !== undefined && model !== 'default' ? model : ''
    session.modelKey = modelKey
    session.fullHydrogenXhigh = false
    let modelReply
    if (modelKey !== '') {
      modelReply = await this.setOption(session, 'model', modelKey).catch((error) => {
        throw Object.assign(new Error(`${this.engine.name} did not switch to the model ${modelKey}: ${error?.message ?? error}. Pick another model in the Bot's settings.`), { code: 'LOCAL_AGENT_MODEL' })
      })
    }
    const switchedEffort = configOptionsOf(modelReply?.configOptions ?? [], 'thought_level')?.currentValue
    if (!loaded) {
      const freshDefault = switchedEffort ?? configOptionsOf(session.configOptions ?? [], 'thought_level')?.currentValue
      if (freshDefault !== undefined && modelKey !== '') this.defaultEfforts.set(modelKey, freshDefault)
      session.defaultEffort = freshDefault ?? this.defaultEfforts.get(modelKey) ?? this.defaultEfforts.get('')
      session.effort = undefined
      this.setSessionEffort(session.acpSessionId, undefined)
    } else {
      const priorEffort = loadedEffort ?? openArgs.effort ?? this.sessionEfforts.get(session.acpSessionId)
      const resetDefault = switchedEffort !== undefined && (priorEffort === undefined || switchedEffort !== priorEffort) ? switchedEffort : undefined
      if (resetDefault !== undefined && modelKey !== '') this.defaultEfforts.set(modelKey, resetDefault)
      session.defaultEffort = resetDefault ?? openArgs.defaultEffort ?? this.defaultEfforts.get(modelKey) ?? this.defaultEfforts.get('') ?? loadedEffort
      const currentEffort = switchedEffort ?? priorEffort
      session.effort = currentEffort !== undefined && currentEffort !== session.defaultEffort ? currentEffort : undefined
      this.setSessionEffort(session.acpSessionId, session.effort)
    }
    return session
  }

  async reloadEvictedSession(peer, session, acceptReload) {
    if (session?.acpSessionId === undefined) return false
    const cwd = session.openCwd ?? this.engine.spawnCwd ?? process.cwd()
    const mcp = session.openMcp
    const { reply, loaded } = await this.loadSession(peer, { cwd, mcp, resumeId: session.acpSessionId, allowFreshFallback: true })
    const nextId = reply?.sessionId ?? session.acpSessionId
    if (acceptReload && !acceptReload(nextId)) return false
    if (nextId !== session.acpSessionId) {
      this.commands.delete(session.acpSessionId)
      this.sessionEfforts.delete(session.acpSessionId)
      session.acpSessionId = nextId
      session.reloadedAcpSessionId = nextId
    }
    session.nativeClosed = false
    session.nativeStatusFresh = !loaded
    session.loadedFreshMcp = Boolean(loaded && mcp !== undefined)
    const listed = this.remember(reply)
    session.configOptions = listed.configOptions
    session.modes = listed.modes
    session.models = listed.models
    if (session.preset !== undefined) {
      const mode = acpMode(session.preset, session.modes, this.engine.modes)
      if (mode !== undefined) await this.setOption(session, 'mode', mode, { _reloaded: true })
    }
    if (session.modelKey) {
      await this.setOption(session, 'model', session.modelKey, { _reloaded: true })
    }
    if (session.effort !== undefined && session.modelKey !== HYDROGEN) {
      await this.setOption(session, 'thought_level', session.effort, { _reloaded: true }).catch(() => {})
    }
    return true
  }

  async setOption(session, category, value, { _reloaded = false } = {}) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.setOption(session, category, value, { _reloaded })
    const peer = await this.ensure()
    const option = configOptionsOf(session.configOptions ?? [], category)
    if (category === 'model' && option === undefined && !this.hasModelConfig && (session.models?.length ?? 0) > 0) {
      try {
        await peer.request('session/set_model', { sessionId: session.acpSessionId, modelId: value }, { timeout: 15_000 })
      } catch (err) {
        if (!_reloaded && err?.code === -32602 && /session not found/i.test(String(err?.message ?? err))) {
          await this.reloadEvictedSession(peer, session)
          return this.setOption(session, category, value, { _reloaded: true })
        }
        throw err
      }
      return
    }
    try {
      const configId = option?.id ?? category
      const reply = await peer.request('session/set_config_option', { sessionId: session.acpSessionId, configId, value }, { timeout: 15_000 })
      if (Array.isArray(reply?.configOptions)) {
        session.configOptions = reply.configOptions
        this.remember(reply)
      }
      return reply
    } catch (error) {
      if (!_reloaded && error?.code === -32602 && /session not found/i.test(String(error?.message ?? error))) {
        await this.reloadEvictedSession(peer, session)
        return this.setOption(session, category, value, { _reloaded: true })
      }
      if (category === 'model' && option === undefined && !this.hasModelConfig) {
        await peer.request('session/set_model', { sessionId: session.acpSessionId, modelId: value }, { timeout: 15_000 })
        return
      }
      if (category !== 'mode') throw error
      return await peer.request('session/set_mode', { sessionId: session.acpSessionId, modeId: value }, { timeout: 15_000 })
    }
  }

  async selectHydrogenXhigh(peer, session, signal) {
    if (!session.models?.some(entry => entry.modelId === HYDROGEN_XHIGH)) throw hydrogenSelectionError()
    const revision = session.configRevision ?? 0
    await peer.request('session/set_model', {
      sessionId: session.acpSessionId, modelId: HYDROGEN_XHIGH,
    }, { timeout: 15_000, signal }).catch((error) => {
      if (signal?.aborted) throw error
      throw hydrogenSelectionError()
    })
    const deadline = Date.now() + 5_000
    while (this.peer === peer && !session.dead && Date.now() < deadline) {
      signal?.throwIfAborted()
      if ((session.configRevision ?? 0) > revision && hydrogenXhighSelected(session)) {
        session.fullHydrogenXhigh = true
        session.effort = session.defaultEffort === 'xhigh' ? undefined : 'xhigh'
        this.setSessionEffort(session.acpSessionId, session.effort)
        session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: session.effort })
        return
      }
      await wait(25, undefined, { signal })
    }
    throw hydrogenSelectionError()
  }

  async prompt(session, blocks, { signal, effort, turnId, beforePrompt, onPromptWritten, onPromptReply, onPromptProgress, acpHostBusy } = {}) {
    if (this.engine.cwdPerProcess) {
      const worker = this.workerOf(session)
      if (worker !== undefined && worker !== this) {
        return worker.prompt(session, blocks, { signal, effort, turnId, beforePrompt, onPromptWritten, onPromptReply, onPromptProgress, acpHostBusy })
      }
      if (session?.dshSessionId !== undefined && session?.openCwd !== undefined) {
        const reopened = await this.openInWorker(session.dshSessionId, {
          cwd: session.openCwd,
          mcp: session.openMcp,
          resumeId: session.acpSessionId,
          preset: session.preset ?? 'danger-full-access',
          model: session.modelKey || undefined,
          effort: effort ?? session.effort,
          defaultEffort: session.defaultEffort,
          ownerBotId: session.ownerBotId,
          hostContextKey: session.hostContextKey ?? session.dshSessionId,
        })
        const previousAcpSessionId = session.acpSessionId
        session.acpSessionId = reopened.acpSessionId
        if (reopened.acpSessionId !== previousAcpSessionId || reopened.replacedSessionOfOtherAccount) {
          session.reloadedAcpSessionId = reopened.acpSessionId
        }
        session.loadedFreshMcp = reopened.loadedFreshMcp === true
        session._worker = reopened._worker
        session.dead = false
        reopened._worker.sessions.set(session.dshSessionId, session)
        return reopened._worker.prompt(session, blocks, { signal, effort, turnId, beforePrompt, onPromptWritten, onPromptReply, onPromptProgress, acpHostBusy })
      }
    }
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) {
      return worker.prompt(session, blocks, { signal, effort, turnId, beforePrompt, onPromptWritten, onPromptReply, onPromptProgress, acpHostBusy })
    }
    if (session.promptPending) throw Object.assign(new Error('Antigravity still owns the previous native prompt; wait for its terminal result before another input.'), { code: 'LOCAL_AGENT_BUSY' })
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    const peer = await this.ensure()
    if (effort !== undefined && configOptionsOf(session.configOptions ?? [], 'thought_level') === undefined) {
      if (!session.accountSwitched) throw Object.assign(new Error('Antigravity did not advertise thought levels for this model.'), { code: 'LOCAL_AGENT_MODEL' })
      effort = undefined
    }
    let resolvedEffort = effort
    if (session.modelKey === HYDROGEN && resolvedEffort === 'xhigh') {
      if (!session.fullHydrogenXhigh || !hydrogenXhighSelected(session)) {
        try {
          await this.selectHydrogenXhigh(peer, session, signal)
        } catch (err) {
          const fallbackOpt = configOptionsOf(session.configOptions ?? [], 'thought_level')
          const avail = (fallbackOpt?.options ?? []).map(entry => String(entry.id ?? entry.value ?? '')).filter(Boolean)
          if (!session.accountSwitched || avail.length === 0) throw err
          const fallback = [...EFFORT_ORDER].reverse().find(level => level !== 'xhigh' && avail.includes(level)) ?? avail.at(-1)
          resolvedEffort = fallback
          await this.setOption(session, 'thought_level', fallback)
          session.fullHydrogenXhigh = false
          session.effort = fallback !== session.defaultEffort ? fallback : undefined
          this.setSessionEffort(session.acpSessionId, session.effort)
          session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: session.effort })
          session.push({ type: 'activity', text: `▸ 思考档位已随当前 AGY 账号自动适配 (${fallback})` })
        }
      }
    } else if (configOptionsOf(session.configOptions ?? [], 'thought_level') !== undefined || session.defaultEffort !== undefined || session.effort !== undefined) {
      const current = session.effort ?? session.defaultEffort
      let target = resolvedEffort ?? session.defaultEffort
      if (target !== undefined && target !== current) {
        const option = configOptionsOf(session.configOptions ?? [], 'thought_level')
        const avail = (option?.options ?? []).map(entry => String(entry.id ?? entry.value ?? '')).filter(Boolean)
        if (!avail.includes(String(target))) {
          if (!session.accountSwitched || avail.length === 0) {
            throw Object.assign(new Error(`Antigravity did not advertise thought level ${target} for this model.`), { code: 'LOCAL_AGENT_MODEL' })
          }
          target = [...EFFORT_ORDER].reverse().find(level => avail.includes(level)) ?? avail.at(-1)
          resolvedEffort = target
          session.push({ type: 'activity', text: `▸ 思考档位已随当前 AGY 账号自动适配 (${target})` })
        }
        const applied = await this.setOption(session, 'thought_level', target).then(() => true)
        if (applied) {
          session.fullHydrogenXhigh = false
          session.effort = resolvedEffort !== undefined && resolvedEffort !== session.defaultEffort ? resolvedEffort : undefined
          this.setSessionEffort(session.acpSessionId, session.effort)
          session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: session.effort })
        }
      } else if (resolvedEffort === undefined && session.effort !== undefined) {
        session.effort = undefined
        this.setSessionEffort(session.acpSessionId, undefined)
        session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: undefined })
      }
    }
    const prompt = blocks.map(block => acpInputOf(block, this.caps.image))
    const command = prompt.length === 1 && prompt[0]?.type === 'text' && prompt[0]?.text === '/compact'
    if (session.loadedFreshMcp === true) {
      session.loadedFreshMcp = false
      if (!command && prompt.length > 0 && prompt[0]?.type === 'text' && typeof prompt[0].text === 'string') {
        prompt[0] = {
          ...prompt[0],
          text: `[Runtime notice: This Antigravity session was reloaded after a worker refresh. The mcp_dsbot_* prefix may have changed. ${session.openMcp?.scopedServerName ? `Use only the mcp_${session.openMcp.scopedServerName}_* tools declared in the active tool list.` : 'Use only the exact DS Bot MCP tool names in the active tool list.'} Never reuse tool prefixes from another session.]\n\n${prompt[0].text}`,
        }
      }
    }
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    beforePrompt?.()
    session.activePrompt = turnId
    let progressed = false
    session.nativePromptProgress = () => {
      if (session.activePrompt !== turnId) return
      if (session.promptInput?.closed) session.promptInput.owner.lateActivity = true
      progressed = true
      onPromptProgress?.()
    }
    const nativeFiles = { nativeSessionId: session.acpSessionId, args: this.engine.args ?? [], env: antigravityEnv(this.engine.env ?? {}) }
    const nativeStatusWitness = beginNativeStatusWitness({ ...nativeFiles, turnId, blocks: prompt, freshSession: session.nativeStatusFresh === true })
    const confirmCompaction = command ? beginNativeCompactionWitness(nativeFiles) : undefined
    session.nativeStatusWitness = nativeStatusWitness
    session.sawPromptThought = false
    let visibleText = false
    const nativeStatusOutput = createAntigravityPromptOutput({ witness: nativeStatusWitness, turnId, effort: effort ?? session.effort ?? session.defaultEffort, push: (event) => {
      if (event.type === 'text' && event.text?.trim()) visibleText = true
      session.push(event)
    } })
    session.nativeStatusOutput = nativeStatusOutput
    session.nativeStatusFresh = false
    const audit = { calls: new Map(), nativeCalls: new Map(), hostCalls: 0, sawUserHandoff: false }
    session.activeToolAudit = audit
    session.promptPending = true
    // 退避前后共同核对原回合及席位。只有本次驱逐恢复可以接替原生会话 ID。
    const { dshSessionId, ownerBotId, hostContextKey, _worker } = session
    let nativeId = session.acpSessionId
    const owns = () => session.activePrompt === turnId && session.activeToolAudit === audit && session.promptPending &&
      !session.dead && !session.nativeClosed && !session.mcpReloadUnverified && session.acpSessionId === nativeId &&
      session.dshSessionId === dshSessionId && this.sessions.get(dshSessionId) === session &&
      session.ownerBotId === ownerBotId && session.hostContextKey === hostContextKey && session._worker === _worker &&
      (!this.poolParent || this.poolParent.sessionWorkers.get(dshSessionId) === this) &&
      this.peer === peer && (!this.child || this.child.exitCode === null)
    const cancel = () => { if (owns()) this.cancel(session) }
    signal?.addEventListener('abort', cancel, { once: true })
    const retryable = () => owns() && !signal?.aborted && !audit.stopped && !audit.lateActivity && !acpHostBusy?.()
    const toolCount = () => audit.hostCalls + audit.calls.size + audit.nativeCalls.size
    const untouched = () => retryable() && !progressed && !visibleText && !session.sawPromptThought &&
      !toolCount() && !session.agyPromptWatch?.approvals.size
    const retry = allowed => {
      if (!allowed()) return false
      beforePrompt?.()
      return allowed()
    }
    let refused = 0
    const requestPrompt = async (blocks, requestSignal) => {
      const id = nativeId
      const canResend = () => !requestSignal?.aborted && untouched()
      for (;;) {
        let rejectedId
        const input = { owner:audit, id, closed:false, rejected:false }
        session.promptInput = input
        try {
          return await peer.request('session/prompt', { sessionId:id, prompt:blocks }, {
            signal:requestSignal, timeout:0, onWritten:onPromptWritten,
            onReply(n,ok) {
              // 同一管道批次中，响应之后还有可能紧跟旧通知，不能等到 Promise 的下一拍才关。
              input.closed = true
              input.rejected = !ok
              // 拒收没有产生交接。先等同一 RPC 的错误明细，不能把写管道当成原生接收。
              if (!ok) rejectedId = n
              else onPromptReply?.(n,true)
            },
          })
        } catch (error) {
          if (rejectedId === undefined || !cancelledBeforeAdmission(error,id)) {
            if (rejectedId !== undefined) onPromptReply?.(rejectedId,false)
            throw error
          }
          if (!canResend()) throw error
          if (refused >= CANCEL_SETTLE_MS.length) {
            throw Object.assign(new Error('Antigravity did not accept this message while the previous prompt was cancelling. Check the original message before sending it again.'),
              { code:'AGY_PROMPT_NOT_ACCEPTED', cause:error })
          }
          await waitAntigravityRetry(CANCEL_SETTLE_MS[refused++],signal)
          if (!retry(canResend)) throw requestSignal?.reason ?? error
        } finally {
          // 退避期间只记录迟到进展，加载历史前及回合结束时再解除绑定。
          input.closed = true
        }
      }
    }
    const sendNativePrompt = async (customPrompt = prompt) => {
      const timeoutMs = Number.isFinite(this.agyStreamStallTimeoutMs) ? this.agyStreamStallTimeoutMs : AGY_STREAM_IDLE_STALL_MS
      const activeToolTimeoutMs = Number.isFinite(this.agyActiveToolStallTimeoutMs)
        ? this.agyActiveToolStallTimeoutMs
        : (timeoutMs > 0 ? Math.max(timeoutMs * 5, AGY_ACTIVE_TOOL_STALL_MS) : 0)
      if (timeoutMs <= 0) {
        return requestPrompt(customPrompt)
      }
      const controller = new AbortController()
      const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      const startedAt = performance.now()
      let lastProgress = startedAt
      let lastProbeActivity = startedAt
      let lastRealActivity = startedAt
      let lastMeaningfulWallAt = Date.now()
      let lastMeaningfulNote = ''
      let bgStartedAt
      let lastStatusPushAt = 0
      let lastLivenessProbeAt = 0
      let lastLivenessSample
      let livenessVerdict = 'waiting'
      let activeChildren = []
      let consecutiveStalledProbes = 0
      let probeInFlight = false
      const probeAfterMs = Number.isFinite(this.agyLongWaitProbeAfterMs) ? this.agyLongWaitProbeAfterMs : AGY_LONG_WAIT_PROBE_AFTER_MS
      const probeIntervalMs = Number.isFinite(this.agyLongWaitProbeIntervalMs) ? this.agyLongWaitProbeIntervalMs : AGY_LONG_WAIT_PROBE_INTERVAL_MS
      const statusHeartbeatMs = Number.isFinite(this.agyBgStatusHeartbeatMs) ? this.agyBgStatusHeartbeatMs : AGY_BG_STATUS_HEARTBEAT_MS
      const bgShowAfterMs = Number.isFinite(this.agyBgToolShowAfterMs) ? this.agyBgToolShowAfterMs : AGY_BG_TOOL_SHOW_AFTER_MS
      const verifiedHardCapMs = Number.isFinite(this.agyVerifiedBgHardCapMs) ? this.agyVerifiedBgHardCapMs : AGY_VERIFIED_BG_HARD_CAP_MS
      const probeFn = typeof this.probeLivenessFn === 'function' ? this.probeLivenessFn : probeWorkerLiveness
      const markers = new Map()
      const releasedNativeTimers = []
      const pushBgStatus = (force = false) => {
        const nowWall = Date.now()
        if (!force && nowWall - lastStatusPushAt < statusHeartbeatMs) return
        lastStatusPushAt = nowWall
        if (bgStartedAt === undefined) bgStartedAt = nowWall
        session.push({
          type: 'status',
          waitingBg: true,
          bgStartedAt,
          lastProgressAt: lastMeaningfulWallAt,
          lastProgressNote: lastMeaningfulNote,
          livenessVerdict,
          activeChildren,
        })
      }
      const watch = {
        approvals: new Set(),
        toolStates: new Map(),
        toolNotes: new Map(),
        nativeTimers: new Map(),
        reportedBgTasks: new Set(),
        progress(note) {
          const now = performance.now()
          lastProgress = now
          lastRealActivity = now
          lastMeaningfulWallAt = Date.now()
          if (typeof note === 'string' && note.trim() !== '') lastMeaningfulNote = note.trim().slice(0, 120)
          consecutiveStalledProbes = 0
          if (bgStartedAt !== undefined) {
            livenessVerdict = 'active'
          }
        },
        change(kind, value) {
          if (value === undefined || markers.get(kind) === value) return
          markers.set(kind, value)
          this.progress()
        },
      }
      session.agyPromptWatch = watch
      const runLivenessCheck = () => {
        if (probeInFlight || attemptSignal.aborted) return
        probeInFlight = true
        lastLivenessProbeAt = performance.now()
        const transcriptPath = session.nativeStatusWitness?.transcriptFile?.()
        void Promise.resolve(probeFn({
          rootPid: this.child?.pid,
          expectedParentPid: process.pid,
          rootSpawnedAtMs: this.childSpawnedAtMs,
          transcriptPath,
          prevSample: lastLivenessSample,
        })).then((sample) => {
          if (attemptSignal.aborted || session.agyPromptWatch !== watch || !sample) return
          lastLivenessSample = sample
          if (sample.verdict === 'normal_wait') {
            consecutiveStalledProbes = 0
            livenessVerdict = 'normal_wait'
            activeChildren = Array.isArray(sample.activeChildNames) ? sample.activeChildNames.slice(0, 4) : []
            // 进程存在或 CPU 活动只能延长软等待，不能证明任务有新产出。
            lastProbeActivity = performance.now()
            if (sample.transcriptAdvanced === true) lastMeaningfulWallAt = Date.now()
            pushBgStatus(true)
          } else if (sample.verdict === 'stalled_suspect') {
            consecutiveStalledProbes += 1
            livenessVerdict = 'stalled_suspect'
            activeChildren = []
            if (bgStartedAt !== undefined) pushBgStatus(true)
          }
        }).catch(() => {}).finally(() => {
          probeInFlight = false
        })
      }
      const tickCandidates = [timeoutMs, ...(activeToolTimeoutMs > 0 ? [activeToolTimeoutMs] : [])]
      const tickMs = Math.min(15_000, Math.max(25, Math.floor(Math.min(...tickCandidates) / 4)))
      const timer = setInterval(() => {
        if (attemptSignal.aborted) return
        const now = performance.now()
        const withinProbeBudget = now - startedAt < verifiedHardCapMs
        if (watch.approvals.size > 0 || acpHostBusy?.()) {
          watch.progress()
          return
        }
        const activeBgDetails = session.nativeStatusWitness?.backgroundTaskDetails?.() ?? []
        const activeBgTasks = activeBgDetails.length > 0
          ? activeBgDetails.map(item => item.id)
          : (session.nativeStatusWitness?.activeBackgroundTasks?.() ?? [])
        for (const bgId of activeBgTasks) {
          if (!watch.reportedBgTasks.has(bgId)) {
            watch.reportedBgTasks.add(bgId)
            const detail = activeBgDetails.find(item => item.id === bgId)
            const shortId = detail?.shortId || String(bgId).split('/').pop() || bgId
            const summary = detail?.commandSummary && detail.commandSummary !== shortId ? `${detail.commandSummary} (${shortId})` : shortId
            watch.progress(summary)
            if (bgStartedAt === undefined) bgStartedAt = detail?.startedAt ?? Date.now()
            session.push({ type: 'activity', text: `▸ Waiting for background task (${summary})…` })
            pushBgStatus(true)
          }
        }
        const activeNonTimerEntries = [...watch.toolStates.entries()].filter(
          ([id, status]) => (status === 'pending' || status === 'in_progress') && !watch.nativeTimers.has(id),
        )
        const hasActiveNonTimerTool = activeNonTimerEntries.length > 0
        const activeTimerEntries = [...watch.nativeTimers.entries()].filter(([id]) => {
          const st = watch.toolStates.get(id)
          return st === undefined || st === 'pending' || st === 'in_progress'
        })
        const sawInteractiveHandoff = audit.sawUserHandoff === true
          || [...audit.calls.values(), ...audit.nativeCalls.values()].some(c => /(?:browser_handoff|computer_handoff|ask_user|ask_question)$/i.test(String(c?.name ?? c?.title ?? '')))
        if (!hasActiveNonTimerTool && activeBgTasks.length > 0 && sawInteractiveHandoff && visibleText) {
          lastProgress = now
          const handoffSettleMs = Number.isFinite(this.agyHandoffBgReleaseMs) ? this.agyHandoffBgReleaseMs : 3_000
          if (now - lastRealActivity < handoffSettleMs) return
          session.push({
            type: 'activity',
            text: '▸ 已向用户移交交互面板并输出说明，自动释放后台挂起回合以接收用户回复',
          })
          try { nativeStatusOutput.flush({ keepWitness: false }) } catch {}
          try { cancel() } catch {}
          controller.abort(Object.assign(
            new Error('Antigravity interactive handoff released turn boundary while background helper stays detached.'),
            { code: 'AGY_HANDOFF_BG_RELEASED' },
          ))
          return
        }
        if (hasActiveNonTimerTool || activeBgTasks.length > 0) {
          lastProgress = now
          const silentMs = now - lastRealActivity
          if (activeBgTasks.length > 0 || silentMs >= bgShowAfterMs) {
            if (!lastMeaningfulNote) {
              const firstActiveId = activeNonTimerEntries.at(-1)?.[0]
              lastMeaningfulNote = activeBgDetails.at(-1)?.commandSummary
                || (firstActiveId ? watch.toolNotes.get(firstActiveId) : '')
                || ''
            }
            pushBgStatus(false)
          }
          if (probeAfterMs > 0 && silentMs >= probeAfterMs && (lastLivenessProbeAt === 0 || now - lastLivenessProbeAt >= probeIntervalMs)) {
            runLivenessCheck()
          }
          const verifiedNormalWait = withinProbeBudget && (livenessVerdict === 'normal_wait' || probeInFlight)
          if (activeToolTimeoutMs <= 0 || silentMs < activeToolTimeoutMs || verifiedNormalWait) return
          const error = Object.assign(
            new Error(consecutiveStalledProbes >= 2
              ? `Antigravity native tool stalled past limit (${Math.round(silentMs / 1000)}s) with 0 active child processes.`
              : 'Antigravity native tool stayed active with no progress past the absolute idle limit. Inspect the original turn before submitting it again.'),
            { code: consecutiveStalledProbes >= 2 ? 'EXECUTION_STALLED_TIMEOUT' : 'ACP_PROGRESS_TIMEOUT' },
          )
          try { cancel() } catch {}
          controller.abort(error)
          return
        }
        if (activeTimerEntries.length > 0) {
          lastProgress = now
          const timerSettleMs = Number.isFinite(this.agyNativeTimerSettleMs) ? this.agyNativeTimerSettleMs : 8_000
          if (now - lastRealActivity < timerSettleMs) return
          for (const [, spec] of activeTimerEntries) releasedNativeTimers.push(spec)
          session.push({
            type: 'activity',
            text: '▸ Released native CLI in-turn timer so turn can finish (bridging to DS Bot schedule if one-shot)',
          })
          try { cancel() } catch {}
          controller.abort(Object.assign(
            new Error('Antigravity native in-turn schedule timer released at turn boundary.'),
            { code: 'AGY_NATIVE_TIMER_RELEASED', releasedNativeTimers },
          ))
          return
        }
        // 到硬上限后只使用宿主记录的信号，保留最近的真实进展和审批宽限。
        const idleSilentMs = now - (withinProbeBudget ? Math.max(lastProgress, lastProbeActivity) : lastProgress)
        if (probeAfterMs > 0 && idleSilentMs >= probeAfterMs && (lastLivenessProbeAt === 0 || now - lastLivenessProbeAt >= probeIntervalMs)) {
          runLivenessCheck()
        }
        if (idleSilentMs < timeoutMs || (withinProbeBudget && probeInFlight)) return
        if (withinProbeBudget && livenessVerdict === 'normal_wait' && activeChildren.length > 0) {
          pushBgStatus(false)
          return
        }
        const isConfirmedStall = consecutiveStalledProbes >= 1
        const error = Object.assign(
          new Error(isConfirmedStall
            ? `No Antigravity progress was observed for ${Math.round(idleSilentMs / 1000)}s and liveness probe confirmed 0 active child processes.`
            : 'No Antigravity progress was observed within the idle deadline. Inspect the original turn before submitting it again.'),
          { code: isConfirmedStall ? 'EXECUTION_STALLED_TIMEOUT' : 'ACP_PROGRESS_TIMEOUT' },
        )
        try { cancel() } catch {}
        controller.abort(error)
      }, tickMs)
      timer.unref?.()
      try {
        return await requestPrompt(customPrompt, attemptSignal)
      } finally {
        clearInterval(timer)
        if (bgStartedAt !== undefined) session.push({ type: 'status', waitingBg: false })
        if (session.agyPromptWatch === watch) session.agyPromptWatch = undefined
      }
    }
    const runNativePrompt = async () => {
      let sessionReloaded = false
      let networkAttempt = 0
      const networkDelays = Array.isArray(this.antigravityRetryDelaysMs)
        ? this.antigravityRetryDelaysMs
        : ANTIGRAVITY_NETWORK_RETRY_DELAYS_MS
      for (;;) {
        try {
          return await sendNativePrompt()
        } catch (error) {
          if (error?.code === 'AGY_HANDOFF_BG_RELEASED') {
            return { stopReason: 'end_turn' }
          }
          if (error?.code === 'AGY_NATIVE_TIMER_RELEASED') {
            if (visibleText || audit.hostCalls > 0) {
              return { stopReason: 'end_turn', releasedNativeTimers: error.releasedNativeTimers ?? [] }
            }
            throw Object.assign(
              new Error('Antigravity native schedule timer blocks the ACP turn without emitting a reply; call DS Bot schedule_create instead.'),
              { code: 'LOCAL_AGENT_NATIVE_TIMER_UNSUPPORTED' },
            )
          }
          if (contentReviewCode(error) || error?.code === 'ACP_PROGRESS_TIMEOUT' || error?.code === 'EXECUTION_STALLED_TIMEOUT') throw error
          if (untouched() && !sessionReloaded && error?.code === -32602 && /session not found/i.test(String(error?.message ?? error))) {
            sessionReloaded = true
            session.promptInput = undefined
            const loaded = await this.reloadEvictedSession(peer, session, nextId => {
              if (!untouched()) return false
              nativeId = nextId
              return true
            })
            if (!loaded || !untouched()) throw error
            if (session.modelKey === HYDROGEN && resolvedEffort === 'xhigh') {
              await this.selectHydrogenXhigh(peer, session, signal).catch(() => {})
            }
            if (!retry(untouched)) throw error
            continue
          }
          if (untouched() && networkAttempt < networkDelays.length && isRetriableAntigravityNetworkError(error)) {
            const delayMs = networkDelays[networkAttempt]
            networkAttempt += 1
            await waitAntigravityRetry(delayMs, signal)
            if (!retry(untouched)) {
              if (signal?.aborted) {
                throw Object.assign(new Error(error?.message || 'The turn was aborted by user or host stop.'), { code: 'TURN_ABORTED_BY_USER', cause: error })
              }
              throw error
            }
            continue
          }
          if (signal?.aborted) {
            throw Object.assign(new Error(error?.message || 'The turn was aborted by user or host stop.'), { code: 'TURN_ABORTED_BY_USER', cause: error })
          }
          if (isRetriableAntigravityNetworkError(error) && !error?.code) {
            throw Object.assign(new Error(error?.message || 'Network connection disconnected during Antigravity turn.'), { code: 'LOCAL_AGENT_NETWORK_DISCONNECTED', cause: error })
          }
          throw error
        }
      }
    }
    return runNativePrompt().then(
      async (initialResult) => {
        let result = initialResult
        const noHostTools = audit.hostCalls === 0 && audit.calls.size === 0
        const completedToolCount = toolCount()
        const noAnyTools = completedToolCount === 0
        const nativeReads = noHostTools ? [...audit.nativeCalls.values()].map(call =>
          (call.kind === 'read' && call.status === 'completed' ? nativeReadPath(call.rawInput) : undefined)) : []
        let error = await nativeStatusOutput.finish({
          stopReason: result?.stopReason,
          signal,
          noTools: noAnyTools,
          completedReads: nativeReads.every(Boolean) ? nativeReads : [],
        })
        const canRecover = () => retryable() && toolCount() === completedToolCount
        if (error?.executorError === true && !command && canRecover()) {
          const canReplayCleanPrompt = noAnyTools && !visibleText && !session.sawPromptThought
          const canRecoverFinalReply = error.executorRecoveryEligible === true
          if (canReplayCleanPrompt || canRecoverFinalReply) {
            const retryBlocks = canReplayCleanPrompt
              ? prompt
              : [{ type: 'text', text: AGY_EXECUTOR_FINAL_RECOVERY_PROMPT }]
            session.push({
              type: 'activity',
              text: canReplayCleanPrompt
                ? '▸ 上游模型生成流瞬态中断（executor retries exhausted），正在自动退避重试…'
                : '▸ 上游模型在工具执行完毕后因未指明停止原因中断收尾生成，正在自动补齐最终回复（不重复执行已完成工具）…',
            })
            const retryDelayMs = Number.isFinite(this.antigravityExecutorRecoveryDelayMs)
              ? this.antigravityExecutorRecoveryDelayMs
              : 2_000
            await waitAntigravityRetry(retryDelayMs, signal)
            if (retry(canRecover)) {
              const recWitness = beginNativeStatusWitness({ ...nativeFiles, turnId, blocks: retryBlocks, freshSession: false })
              const recOutput = createAntigravityPromptOutput({
                witness: recWitness,
                turnId,
                effort: effort ?? session.effort ?? session.defaultEffort,
                push: (event) => {
                  if (event.type === 'text' && event.text?.trim()) visibleText = true
                  session.push(event)
                },
              })
              session.nativeStatusWitness = recWitness
              session.nativeStatusOutput = recOutput
              try {
                result = await sendNativePrompt(retryBlocks)
                const recNoHost = audit.hostCalls === 0 && audit.calls.size === 0
                error = await recOutput.finish({
                  stopReason: result?.stopReason,
                  signal,
                  noTools: recNoHost && audit.nativeCalls.size === 0,
                  completedReads: [],
                })
              } catch (recErr) {
                await recOutput.finish()
                error = recErr
              }
            }
          }
        }
        if (error) { session.push({ type: 'error', turnId, error }); return }
        if (result?.stopReason === 'end_turn' && !visibleText && audit.hostCalls === 0 && !signal?.aborted) {
          if (await confirmCompaction?.() && !signal?.aborted) {
            session.push({ type: 'text', text: 'Context compacted.', turnId })
          } else if (!command && untouched() && nativeStatusWitness?.emptyTurn() === true) {
            session.push({
              type: 'activity',
              text: '▸ 上游模型返回空回合（0 输出 / 0 工具），正在自动退避重发…',
            })
            const emptyDelayMs = Number.isFinite(this.antigravityEmptyTurnRetryDelayMs)
              ? this.antigravityEmptyTurnRetryDelayMs
              : 1_500
            await waitAntigravityRetry(emptyDelayMs, signal)
            if (retry(untouched) && nativeStatusWitness.emptyTurn()) {
              const recWitness = beginNativeStatusWitness({ ...nativeFiles, turnId, blocks: prompt, freshSession: false })
              const recOutput = createAntigravityPromptOutput({
                witness: recWitness,
                turnId,
                effort: effort ?? session.effort ?? session.defaultEffort,
                push: (event) => {
                  if (event.type === 'text' && event.text?.trim()) visibleText = true
                  session.push(event)
                },
              })
              session.nativeStatusWitness = recWitness
              session.nativeStatusOutput = recOutput
              let retryErr
              try {
                result = await sendNativePrompt(prompt)
                const recNoHost = audit.hostCalls === 0 && audit.calls.size === 0
                retryErr = await recOutput.finish({
                  stopReason: result?.stopReason,
                  signal,
                  noTools: recNoHost && audit.nativeCalls.size === 0,
                  completedReads: [],
                })
              } catch (e) {
                await recOutput.finish()
                retryErr = e
              }
              if (retryErr) { session.push({ type: 'error', turnId, error: retryErr }); return }
            } else if (!owns() && !signal?.aborted && !audit.stopped && !toolCount() && !visibleText) {
              // 原生会话已被替换。不能让旧空回合的完成事件推进新会话的队列。
              const message = 'The native turn ended without an assistant response or tool action. Inspect the native turn before retrying.'
              session.push({ type: 'error', turnId, error: Object.assign(new Error(message), { code: 'LOCAL_AGENT_EMPTY_RESPONSE' }) })
              return
            }
          }
        }
        const toolEvidence = failedToolEvidence(audit)
        // 若 agy.exe 发起的平台工具全部在客户端侧失败且 0 次送达 DS Bot（典型为缓存的 stdio 桥已断），
        // 立刻失效本 worker 的 MCP 缓存并标记回合结束回收，避免下一轮继续撞上 NATIVE_MCP_ACTION_UNCONFIRMED 死循环。
        if (toolEvidence.nativeToolOutcome?.failedCount > 0 && toolEvidence.nativeToolOutcome.hostCalls === 0) {
          this.verifiedMcpServers.clear()
          this.retireAfterPrompt = true
        }
        session.push({
          type: 'done',
          turnId,
          ...toolEvidence,
          ...(Array.isArray(result?.releasedNativeTimers) && result.releasedNativeTimers.length > 0
            ? { releasedNativeTimers: result.releasedNativeTimers }
            : {}),
          reason: result?.stopReason ?? 'end_turn',
          ...(usageOf(result?.usage) ? { usage: usageOf(result.usage) } : {}),
        })
      },
      async (error) => { await nativeStatusOutput.finish(); session.push({ type: 'error', turnId, error }) },
    ).finally(() => {
      signal?.removeEventListener('abort', cancel)
      if (session.promptInput?.owner === audit) session.promptInput = undefined
      if (session.activeToolAudit === audit && session.activePrompt === turnId) {
        session.promptPending = false
        session.nativeStatusOutput = undefined
        session.nativeStatusWitness = undefined
        session.sawPromptThought = false
        session.activeToolAudit = undefined
        session.nativePromptProgress = undefined
        session.activePrompt = undefined
      }
      if (this.retireAfterPrompt && ![...this.sessions.values()].some(s => s?.promptPending === true)) {
        this.retireAfterPrompt = false
        if (this.ownedByPool && this.poolParent) {
          for (const [k, entry] of this.poolParent.workers) if (entry === this) this.poolParent.workers.delete(k)
          for (const [sid, entry] of this.poolParent.sessionWorkers) if (entry === this) this.poolParent.sessionWorkers.delete(sid)
        }
        const retiredCb = this.onRetiredIdle
        this.onRetiredIdle = undefined
        retiredCb?.()
        void this.close().catch(() => {})
      } else if (this.ownedByPool && this.poolParent && this.isIdleForRecycle()) {
        const parent = this.poolParent
        for (const [k, entry] of parent.workers) if (entry === this) parent.workers.delete(k)
        for (const [sid, entry] of parent.sessionWorkers) if (entry === this) parent.sessionWorkers.delete(sid)
        void this.close().catch(() => {})
      }
    })
  }

  compact(session) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.compact(session)
    const listed = this.commands.get(session.acpSessionId) ?? [...this.commands.values()].at(-1) ?? []
    if (!listed.includes('compact')) return false
    this.prompt(session, [{ type: 'text', text: '/compact' }], {}).catch(() => {})
    return true
  }

  async unloadSession(session) {
    if (session === undefined || session.acpSessionId === undefined || session.dead || session.nativeClosed || this.peer === undefined) return true
    if (session.mcpReloadUnverified) return false
    if (this.caps.close !== true) { session.mcpReloadUnverified = true; return false }
    try {
      await this.peer.request('session/close', { sessionId: session.acpSessionId }, { timeout: 15_000 })
      session.nativeClosed = true
      return true
    } catch {
      session.mcpReloadUnverified = true
      return false
    }
  }

  isIdleForRecycle() {
    return this.mcpOpens >= maxWorkerMcpOpens() && ![...this.sessions.values()].some(s => s?.promptPending === true)
  }

  async closeSession(session) {
    if (this.engine.cwdPerProcess) {
      const worker = this.workerOf(session)
      if (worker === undefined) return
      await worker.closeSession(session)
      await worker.forget(session.dshSessionId)
      this.sessionWorkers.delete(session.dshSessionId)
      if ((worker.ephemeral && worker.sessions.size === 0) || worker.isIdleForRecycle()) {
        for (const [key, entry] of this.workers) if (entry === worker) this.workers.delete(key)
        for (const [sid, entry] of this.sessionWorkers) if (entry === worker) this.sessionWorkers.delete(sid)
        await worker.close()
      }
      return
    }
    if (session?.acpSessionId === undefined) return
    this.commands.delete(session.acpSessionId)
    this.sessionEfforts.delete(session.acpSessionId)
    await this.unloadSession(session)
  }

  cancel(session) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) { worker.cancel(session); return }
    try { session?.nativeStatusOutput?.flush?.({ keepWitness: false }) } catch {}
    if (session.activeToolAudit) session.activeToolAudit.stopped = true
    this.peer?.notify('session/cancel', { sessionId: session.acpSessionId })
  }

  async forget(dshSessionId, { unload = true } = {}) {
    if (this.engine.cwdPerProcess) {
      const worker = this.sessionWorkers.get(dshSessionId)
      if (worker === undefined) return
      if (await worker.forget(dshSessionId, { unload }) === false) return false
      this.sessionWorkers.delete(dshSessionId)
      if (worker.sessions.size === 0 || worker.isIdleForRecycle()) {
        for (const [key, entry] of this.workers) if (entry === worker) this.workers.delete(key)
        for (const [sid, entry] of this.sessionWorkers) if (entry === worker) this.sessionWorkers.delete(sid)
        void worker.close().catch(() => {})
      }
      return
    }
    const session = this.sessions.get(dshSessionId)
    if (unload && !await this.unloadSession(session)) return false
    this.sessions.delete(dshSessionId)
    if (!this.ownedByPool && (this.sessions.size === 0 || this.isIdleForRecycle())) {
      void this.close().catch(() => {})
    }
    return true
  }

  async close() {
    if (this.ownedByPool) this.deadWorker = true
    for (const worker of this.workers.values()) await worker.close()
    for (const worker of this.retiredWorkers.values()) await worker.close().catch(() => {})
    this.workers.clear()
    this.retiredWorkers.clear()
    this.sessionWorkers.clear()
    this.verifiedMcpServers.clear()
    this.cachedModels = undefined
    this.modelsInFlight = undefined
    const child = this.child
    const closingPeer = this.peer
    const cleanupTmp = this.peerTmpCleanup
    for (const session of this.sessions.values()) {
      session.dead = true
      if (session._worker === this) session._worker = undefined
    }
    this.sessions.clear()
    this.child = undefined
    this.peer = undefined
    this.peerTmpCleanup = undefined
    this.starting = undefined
    closingPeer?.close(new Error(`${this.engine.name} closed`))
    terminateChild(child)
    cleanupTmp?.()
  }

  remember(reply) {
    const configOptions = reply?.configOptions
    if (configOptionsOf(configOptions ?? [], 'model') !== undefined) this.hasModelConfig = true
    const modes = reply?.modes?.availableModes ?? configOptionsOf(configOptions ?? [], 'mode')?.options
    const models = reply?.models?.availableModels
    this.listed = {
      configOptions: configOptions ?? this.listed.configOptions,
      modes: modes ?? this.listed.modes,
      models: models ?? this.listed.models,
    }
    return this.listed
  }

  // v18.45.47: `fresh` bypasses the cached catalogue and any active worker. A worker that resumed a conversation
  // created under a previous login has switched to that conversation's project and can advertise a stale catalogue.
  async listModels({ cwd, mcp, fresh = false }) {
    if (!fresh && this.cachedModels !== undefined && Date.now() - this.cachedModels.at < 300_000) {
      return this.cachedModels.models
    }
    if (this.modelsInFlight !== undefined) return this.modelsInFlight
    const run = (async () => {
      if (this.engine.cwdPerProcess) {
        const live = fresh ? undefined : this.activeWorker()
        if (live !== undefined) {
          const target = live.engine.spawnCwd && existsSync(live.engine.spawnCwd) ? live.engine.spawnCwd : cwd
          const models = await live.listModels({ cwd: target, mcp })
          this.caps.image = live.caps.image
          if (models.length > 0) this.cachedModels = { at: Date.now(), models }
          return models
        }
        const temp = this.spawnWorker(cwd)
        try {
          const models = await temp.listModels({ cwd, mcp })
          this.caps.image = temp.caps.image
          if (models.length > 0) this.cachedModels = { at: Date.now(), models }
          return models
        } finally {
          await temp.close()
        }
      }
      const perModelConfigs = new Map()
      const probe = await withAntigravityOpenLock(async () => {
        const peer = await this.ensure()
        const created = await this.newSession(peer, { cwd, mcp })
        const currentProbeModel = created?.models?.currentModelId ?? configOptionsOf(created?.configOptions ?? [], 'model')?.currentValue
        if (currentProbeModel && Array.isArray(created?.configOptions)) {
          perModelConfigs.set(String(currentProbeModel), created.configOptions)
        }
        const modelOption = configOptionsOf(created?.configOptions ?? [], 'model')
        const rawAvailable = created?.models?.availableModels ?? []
        if (created?.sessionId !== undefined && modelOption === undefined && rawAvailable.length > 1 && rawAvailable.length <= 12) {
          for (const entry of rawAvailable) {
            const mid = String(entry?.modelId ?? entry?.id ?? '')
            if (!mid || perModelConfigs.has(mid)) continue
            const switched = await peer.request('session/set_model', { sessionId: created.sessionId, modelId: mid }, { timeout: 10_000 }).catch(() => undefined)
            if (!switched) break
            if (Array.isArray(switched.configOptions)) perModelConfigs.set(mid, switched.configOptions)
          }
        }
        if (created?.sessionId !== undefined) {
          this.commands.delete(created.sessionId)
          if (this.caps.close) await peer.request('session/close', { sessionId: created.sessionId }, { timeout: 15_000 }).catch(() => {})
        }
        return created
      })
      this.remember(probe)
      const models = modelsFromProbe(probe, perModelConfigs)
      if (models.length > 0) this.cachedModels = { at: Date.now(), models }
      return models
    })().finally(() => {
      if (this.modelsInFlight === run) this.modelsInFlight = undefined
    })
    this.modelsInFlight = run
    return run
  }
}

function thoughtEffortsOf(configOptions) {
  const thought = configOptionsOf(configOptions ?? [], 'thought_level')
  return (thought?.options ?? []).map(entry => ({
    id: String(entry.id ?? entry.value ?? entry.name ?? '').trim(),
    name: String(entry.name ?? entry.id ?? entry.value ?? ''),
    ...(entry.description ? { description: String(entry.description) } : {}),
  })).filter(entry => entry.id !== '')
}

export function modelsFromProbe(probe, perModelConfigs) {
  const option = configOptionsOf(probe?.configOptions ?? [], 'model')
  const available = probe?.models?.availableModels ?? []
  const baseModels = (option?.options ?? []).length > 0
    ? option.options.map(entry => ({ id: String(entry.id ?? entry.value ?? entry.name), name: String(entry.name ?? entry.id ?? entry.value) }))
    : available.map(entry => ({ id: String(entry.modelId ?? entry.id ?? entry.name), name: String(entry.name ?? entry.modelId ?? entry.id) }))
  const thoughtOptions = thoughtEffortsOf(probe?.configOptions)
  const thoughtById = new Map(thoughtOptions.map(entry => [entry.id, entry]))
  const availableIds = new Set(available.map(entry => String(entry.modelId ?? entry.id ?? '')).filter(Boolean))
  const knownEfforts = [...new Set([...EFFORT_ORDER, ...thoughtOptions.map(entry => entry.id)])]
  const hasVariantMap = (option?.options ?? []).length > 0
    && availableIds.size > 0
    && baseModels.some(base => knownEfforts.some(effortId => availableIds.has(`${base.id}-${effortId}`)))
  return baseModels.map((model) => {
    if (perModelConfigs instanceof Map && perModelConfigs.has(model.id)) {
      const ownEfforts = thoughtEffortsOf(perModelConfigs.get(model.id))
      return ownEfforts.length > 0 ? { ...model, reasoning: { efforts: ownEfforts } } : model
    }
    if (hasVariantMap) {
      const efforts = knownEfforts
        .filter(effortId => availableIds.has(`${model.id}-${effortId}`))
        .map(effortId => thoughtById.get(effortId) ?? { id: effortId, name: EFFORT_NAMES[effortId] ?? effortId })
      return efforts.length > 0 ? { ...model, reasoning: { efforts } } : model
    }
    return thoughtOptions.length > 0 ? { ...model, reasoning: { efforts: thoughtOptions } } : model
  })
}

export function serversFor(mcp, mode = 'http') {
  if (mcp === undefined || mode === 'none') return []
  const serverName = typeof mcp.scopedServerName === 'string' && /^dsbot_[0-9a-f]{8}$/i.test(mcp.scopedServerName)
    ? mcp.scopedServerName
    : MCP_SERVER
  const toolList = typeof mcp.tools === 'function' ? mcp.tools() : []
  const toolsRev = Array.isArray(toolList) && toolList.length > 0
    ? createHash('sha256').update(JSON.stringify(toolList.map(tool => tool?.name ?? ''))).digest('hex').slice(0, 12)
    : ''
  if (mode === 'stdio') {
    const { command, electronAsNode } = resolveMcpNodeCommand()
    const hasPipe = mcp.pipeName !== undefined
    return [{
      name: serverName,
      command,
      args: [stdioBridgePath()],
      env: [
        ...windowsStdioBaseEnv(),
        ...(electronAsNode ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : []),
        ...(hasPipe ? [] : [{ name: 'DSBOT_MCP_URL', value: mcp.url }]),
        { name: 'DSBOT_MCP_TOKEN', value: mcp.token },
        ...(hasPipe ? [{ name: 'DSBOT_MCP_PIPE', value: mcp.pipeName }] : []),
        ...(hasPipe && mcp.deterministicPipeSuffix ? [{ name: 'DSBOT_MCP_PERSISTENT_PIPE', value: '1' }] : []),
        { name: 'DSBOT_MCP_HOST_PID', value: String(process.pid) },
        ...(toolsRev ? [{ name: 'DSBOT_MCP_TOOLS_REV', value: toolsRev }] : []),
      ],
    }]
  }
  return [{
    type: 'http',
    name: serverName,
    url: mcp.url,
    headers: [
      { name: 'Authorization', value: `Bearer ${mcp.token}` },
      ...(toolsRev ? [{ name: 'X-Dsbot-Tools-Rev', value: toolsRev }] : []),
    ],
  }]
}

const isDsbotServer = value => typeof value === 'string' && (value === MCP_SERVER || /^dsbot_[0-9a-f]{8}$/i.test(value))
const DSBOT_QUALIFIED_PREFIX = /^(?:mcp__dsbot(?:_[0-9a-f]{8})?__|mcp_dsbot_(?:[0-9a-f]{8}_)?|dsbot(?:_[0-9a-f]{8})?(?:__|:|\/))/i

const ownToolCall = (call) => {
  const input = inputOf(call)
  const args = call?.args !== null && typeof call?.args === 'object' ? call.args : {}
  const name = String(call?.name ?? call?.toolName ?? '')
  return isDsbotServer(input.providerIdentifier)
    || isDsbotServer(input.serverName)
    || isDsbotServer(input.mcpServer)
    || isDsbotServer(call?._meta?.mcpServer)
    || isDsbotServer(call?._meta?.serverName)
    || DSBOT_QUALIFIED_PREFIX.test(String(call?._meta?.['cognition.ai/toolName'] ?? ''))
    || DSBOT_QUALIFIED_PREFIX.test(String(call?._meta?.['cognition.ai/permissionRule'] ?? ''))
    || DSBOT_QUALIFIED_PREFIX.test(name)
    || (name === 'call_mcp_tool' && (isDsbotServer(input.ServerName) || isDsbotServer(args.ServerName)))
}

// Antigravity CLI 原生内置 `schedule` 定时器会在单次 ACP session/prompt 回合内阻塞等待直至倒计时结束（例如数小时），
// 导致 DS Bot 席位长期卡在“思考中”并最终触发 20 分钟 ACP_PROGRESS_TIMEOUT。
export function isNativeAntigravityTimerCall(call) {
  if (!call || ownToolCall(call)) return false
  const name = String(call?.name ?? call?.toolName ?? call?._meta?.['cognition.ai/toolName'] ?? '').trim()
  if (/^schedule$/i.test(name)) return true
  const input = inputOf(call)
  if (input.DurationSeconds !== undefined || input.CronExpression !== undefined) return true
  const title = String(call?.title ?? '').trim()
  return /^(?:Timer|Cron):\s+\S/i.test(title)
}

export function extractNativeTimerSpec(call) {
  const input = inputOf(call)
  const durRaw = input.DurationSeconds ?? call?.args?.DurationSeconds
  const cronRaw = input.CronExpression ?? call?.args?.CronExpression
  let prompt = input.Prompt ?? call?.args?.Prompt
  const durationSeconds = durRaw !== undefined && durRaw !== null && Number.isFinite(Number(durRaw))
    ? Number(durRaw)
    : undefined
  const cronExpression = typeof cronRaw === 'string' && cronRaw.trim() !== '' ? cronRaw.trim() : undefined
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    const title = String(call?.title ?? '')
    const m = /Prompt:\s*([\s\S]+)$/i.exec(title)
    if (m) prompt = m[1].trim()
  }
  return {
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(cronExpression !== undefined ? { cronExpression } : {}),
    ...(typeof prompt === 'string' && prompt.trim() !== '' ? { prompt: prompt.trim() } : {}),
  }
}

function failedToolEvidence(audit) {
  const failed = []
  let failedCount = 0
  for (const [id, call] of audit.calls) {
    if (call.status !== 'failed') continue
    failedCount++
    if (failed.length < 32) failed.push({ id: /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined, name: call.name })
  }
  if (!failedCount) return {}
  return { nativeToolOutcome: { attempted: audit.calls.size, failedCount, failed, hostCalls: audit.hostCalls } }
}

const configOptionsOf = (options, category) => options.find(option => (option.category ?? option.id) === category)
const textOf = content => (Array.isArray(content) ? content : [content]).filter(block => block?.type === 'text').map(block => block.text).join('')
const planText = entries => (entries ?? []).map(entry => `- ${entry.content ?? entry.title ?? ''}`).join('\n')
const mergeCall = (known, update) => ({
  ...known,
  ...Object.fromEntries(Object.entries(update).filter(([key, value]) => key !== 'sessionUpdate' && value !== undefined && value !== null)),
  ...(known?._meta !== null && typeof known?._meta === 'object' && update?._meta !== null && typeof update?._meta === 'object'
    ? { _meta: { ...known._meta, ...update._meta } }
    : {}),
})
const callOf = (session, toolCall) => mergeCall(toolCall?.toolCallId === undefined ? undefined : session.toolCalls.get(toolCall.toolCallId), toolCall ?? {})
const CHANGE_KINDS = new Set(['edit', 'delete', 'move', 'execute'])
const VERBS = { read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', search: 'Search', execute: 'Run', think: 'Think', fetch: 'Fetch' }
const inputOf = call => (call.rawInput !== null && typeof call.rawInput === 'object' ? call.rawInput : {})

export const describeCall = (call) => {
  const input = inputOf(call)
  const command = input.command ?? input.cmd ?? input.CommandLine
  const target = typeof command === 'string' ? `\`${command.length > 160 ? `${command.slice(0, 157)}…` : command}\``
    : (call.locations ?? []).map(location => location?.path).filter(Boolean).join(', ')
      || input.path || input.file_path || input.Path || input.TargetFile || input.url || input.query || input.pattern || ''
  const verb = VERBS[call.kind]
  const title = typeof call.title === 'string' && call.title.trim() !== '' ? call.title.trim() : undefined
  const rawTarget = String(target).replaceAll('`', '')
  if (title !== undefined && (target === '' || (title.includes(rawTarget) && (verb === undefined || title !== rawTarget)))) return title
  if (verb !== undefined && target !== '') return `${verb} ${target}`
  return [title ?? verb ?? 'Use a tool', target].filter(Boolean).join(': ')
}

const detailText = (call, action = '') => {
  const lines = Object.entries(inputOf(call))
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])
    .filter(([, value]) => !action.includes(value))
    .map(([key, value]) => `${key}: ${value}`)
  const paths = (call.locations ?? []).map(location => location?.path).filter(path => path && !action.includes(path))
  if (paths.length > 0) lines.push(paths.join(', '))
  return lines.join('\n').slice(0, 4_000)
}

export const usageOf = (usage) => {
  if (typeof usage?.inputTokens !== 'number' && typeof usage?.outputTokens !== 'number') return undefined
  const read = usage.cachedReadTokens ?? 0
  const write = usage.cachedWriteTokens ?? 0
  const input = usage.inputTokens ?? 0
  const output = usage.outputTokens ?? 0
  const separate = typeof usage.totalTokens === 'number' && read + write > 0 && usage.totalTokens >= input + read + write + output
  return {
    inputTokens: !separate && read + write <= input ? input - read - write : input,
    outputTokens: output,
    ...(read > 0 ? { cacheReadTokens: read } : {}),
    ...(write > 0 ? { cacheWriteTokens: write } : {}),
    ...(usage.thoughtTokens ? { reasoningTokens: usage.thoughtTokens } : {}),
  }
}

const compactionStatus = status => (status === 'completed' ? 'completed' : status === 'started' || status === 'in_progress' ? 'started' : 'failed')

// 与作者一致隔离其他服务凭据；用户显式的 CLI 登录文件仍由 CLI 自己读取。
// 同时在 Windows 下剔除不存在的 PATH 项与 Microsoft\WindowsApps（Store AppExecLink 重解析点会令 exebox CreateProcessSecurityEnvironment 报 WinError 1920）。
export function antigravityEnv(extra = {}) {
  const env = cleanEnv(extra)
  const keepManagedVersion = env.AGY_CLI_DISABLE_AUTO_UPDATE === 'true'
  // Only honor explicit extra.AGY_UNIFIED_LOGIN === '0' (never inherited from process.env) so managed dual-slot
  // workers read gemini:antigravity without being overridden by Desktop's gemini:antigravity-unified entry.
  const isolateUnifiedLogin = extra?.AGY_UNIFIED_LOGIN === '0'
  for (const key of Object.keys(env)) if (/^(?:ANTIGRAVITY_|AGY_|DEEPSEEK_)/i.test(key)) delete env[key]
  if (keepManagedVersion) env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  if (isolateUnifiedLogin) env.AGY_UNIFIED_LOGIN = '0'
  if (process.platform === 'win32') {
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH')
    if (pathKey && typeof env[pathKey] === 'string') {
      env[pathKey] = env[pathKey]
        .split(';')
        .map(dir => dir.trim())
        .filter(dir => dir !== '' && !/[\\/]Microsoft[\\/]WindowsApps(?:[\\/]|$)/i.test(dir) && existsSync(dir))
        .join(';')
    }
  }
  return env
}
