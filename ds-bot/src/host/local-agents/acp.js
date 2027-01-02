// The Agent Client Protocol engine: one child process per route (or per working
// folder / isolated native context), ACP over stdio. A process multiplexes sessions
// unless isolated per Bot/context (Cursor, OpenCode, ZCode, MiniMax, `cwdPerProcess`).
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterProcessOutput } from './lines.js'
import { JsonRpcPeer, wireProcess, EventQueue, writeJsonRpcMessage } from './jsonrpc.js'
import { parseContextWindow } from '../../shared/context-window.js'
import { cleanEnv, findEngineExecutable, spawnAgent, terminateChild } from './discover.js'
import { acpMode } from './engines.js'
import { windowsStdioBaseEnv } from './win-stdio-env.js'
import { ensureCursorOpening } from './cursor-opening.js'
import { bindCursorPermission } from './cursor-policy.js'
import {
  isHostAppDirName,
  zcodeProjectRoot,
  zcodeProjectEnvironment,
  unverifiedProject,
  minimaxProjectRoot,
  minimaxProjectEnvironment,
  unverifiedMiniMaxProject,
  releaseMiniMaxProject,
} from './native-project-registration.js'
import {
  captureMiniMaxQuestionLaunch,
  confirmManagedMiniMaxQuestion,
  createNativeTerminalReview,
  miniMaxFormFingerprint,
  rememberMiniMaxOrdinaryText,
} from './native-terminal-review.js'
import { bindOpenCodeOpening, openCodeOpeningOnce } from './opencode-opening-policy.js'
import { bindOpenCodeProject } from './opencode-project.js'
import { loadOpenCodeSession } from './opencode-resume.js'

import { contentReviewCode } from '../../shared/content-review.js'
import { probeWorkerLiveness } from './process-liveness.js'

const CLIENT = { name: 'ds-bot', version: '1' }
const MCP_SERVER = 'dsbot'
const AUTH_ERROR = /not signed in|not logged in|login required|unauthorized|authentication/i
const TIMEOUT_ERROR = /timed out|timeout/i
const CANCEL_ACK_TIMEOUT_MS = 3_000
const ACP_STREAM_IDLE_STALL_MS = 360_000
// 原生工具处于 pending/in_progress 但长时间既无流事件也无工具状态更新时的绝对静默上限（防止漏发终态导致永久僵死）
const ACP_ACTIVE_TOOL_STALL_MS = 1_200_000
const ACP_LONG_WAIT_PROBE_AFTER_MS = 180_000
const ACP_LONG_WAIT_PROBE_INTERVAL_MS = 60_000
const ACP_BG_STATUS_HEARTBEAT_MS = 15_000
const ACP_BG_TOOL_SHOW_AFTER_MS = 10_000
const ACP_VERIFIED_BG_HARD_CAP_MS = 7_200_000
const MINIMAX_TRANSIENT_RETRY_DELAYS_MS = [2_500, 6_000]
const MINIMAX_BUSY_RETRY_DELAYS_MS = [1_500, 3_500, 7_000, 12_000, 18_000, 25_000]
const EXPLICIT_ACTIVE_TURN_REFUSAL_RE = /(?:Session\s+already\s+has\s+an\s+active\s+Turn|A\s+prompt\s+is\s+already\s+active\s+for\s+this\s+session|Use\s+queue\s+send\s+to\s+deliver\s+the\s+message\s+after\s+it)/i
const ZCODE_TRANSIENT_RETRY_DELAYS_MS = [2_500, 6_000]
const ZCODE_BUSY_RETRY_DELAYS_MS = [3_000, 6_000, 12_000, 20_000, 30_000, 30_000, 40_000, 45_000]
const ZCODE_BUSY_RE = /(?:ACP_SESSION_BUSY|zcode\s+send\s+failed:\s*backend\s+(?:still\s+busy|auto-compaction\s+in\s+progress|swallowed\s+send)|A\s+prompt\s+is\s+already\s+(?:running|active)\s+for\s+this\s+session|\bprompt\s+is\s+running\b)/i
const MINIMAX_NON_RETRIABLE_RE = /(?:2056|\(1004\)|\(1008\)|\(1026\)|\(1027\)|用量上限|quota|insufficient\s+balance|content\s+review\s+blocked|invalid_request_error|authentication_error|permission_error|invalid\s+access\s+token|unauthorized|forbidden|\b401\b|\b403\b|invalid\s+api\s+key|billing|rate\s+limit\s+exceeded)/i
const MINIMAX_TRANSIENT_RE = /(?:MiniMax\s+Code\s+Runtime\s+failed:\s*(?:terminated|fetch\s+failed|network\s+error|socket\s+hang\s+up|open\s+platform\s+service\s+unavailable(?:,\s*please\s+retry)?|Internal\s+server\s+error\b[\s\S]*?\(50[0234]\))|open\s+platform\s+service\s+unavailable(?:,\s*please\s+retry)?|managed\s+OAuth\s+bearer\s+is\s+not\s+synced|"type"\s*:\s*"(?:api_error|overloaded_error)"|unknown\s+error,\s*\d+\s*\(1000\)|\((?:1000|1001|50[0234])\)|overloaded_error|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket\s+hang\s+up|\bterminated\b)/i
const MINIMAX_BUSY_RE = /(?:ACP_SESSION_BUSY|Session\s+already\s+has\s+an\s+active\s+Turn|A\s+prompt\s+is\s+already\s+active\s+for\s+this\s+session|Use\s+queue\s+send\s+to\s+deliver\s+the\s+message\s+after\s+it)/i
const ZCODE_NON_RETRIABLE_RE = /(?:MODEL_TLS_VALIDATION_FAILED|self[- ]signed|unable\s+to\s+verify\s+the\s+first\s+certificate|certificate\s+has\s+expired|quota|insufficient\s+balance|usage\s+limit|rate\s+limit\s+exceeded|invalid\s+api\s+key|invalid\s+access\s+token|unauthorized|forbidden|permission\s+denied|\b401\b|\b403\b|context\s+length|prompt\s+is\s+too\s+long)/i
const ZCODE_TRANSIENT_RE = /(?:body_read_timeout|headers_timeout|请求体与\s*Content-Length\s*不符|ACP_UPSTREAM_TIMEOUT|ACP_UPSTREAM_TRANSPORT|model_request_failed|Model\s+request\s+failed|\[code=upstream_error\]\s*The\s+request\s+could\s+not\s+be\s+completed|"type"\s*:\s*"upstream_error"|请求参数未通过上游校验，请检查参数格式与取值：\s*(?:degraded|timeout[_\s-]*isolated|timeoutcool)\b|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ERR_INVALID_STATE|reader\s+dead|Cannot\s+connect\s+to\s+API|socket\s+hang\s+up|fetch\s+failed|network\s+error|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|\bterminated\b|\b50[0234]\b|Internal\s+server\s+error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)/i
const CURSOR_NON_RETRIABLE_RE = /(?:MODEL_TLS_VALIDATION_FAILED|unauthorized|forbidden|\b401\b|\b403\b|not\s+logged\s+in|login\s+required|quota|billing|permission\s+denied|LOCAL_AGENT_PERMISSION|LOCAL_AGENT_MODEL)/i
const CURSOR_TRANSIENT_RE = /(?:RetriableError|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|socket\s+hang\s+up|fetch\s+failed|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|\bterminated\b|\b50[234]\b|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)/i
const MINIMAX_TRANSPORT_RECOVERY_PROMPT = '[DS Bot transport recovery] The previous upstream stream was cut off mid-turn by a transient network/server error. Continue from the current session state without repeating already-completed tool calls or side-effecting edits, verify any partial state if needed, and output your complete final response.'

function extractAcpErrorDetail(error) {
  if (!error) return ''
  const parts = [
    error?.code !== undefined ? String(error.code) : undefined,
    error?.message,
    error?.data?.code,
    error?.data?.message,
    error?.data?.details,
    error?.data?.detail,
    typeof error?.data === 'string' ? error.data : undefined,
  ].filter(v => typeof v === 'string' && v.trim() !== '')
  return parts.join('\n')
}

// 判断 MiniMax Code 原生 ACP 报错是否属于可安全重试的瞬态网络/上游 5xx 中断（严格排除 2056 额度、风控与鉴权错误）
export function isRetriableMiniMaxTransportError(error) {
  if (contentReviewCode(error)) return false
  const detail = extractAcpErrorDetail(error)
  if (!detail) return false
  const nested = error.data?.error
  const diagnostic = [detail, error.status, error.statusCode, error.data?.status, error.data?.statusCode,
    nested?.status, nested?.statusCode, nested?.code, nested?.message].join(' ')
  if (MINIMAX_NON_RETRIABLE_RE.test(diagnostic) || AUTH_ERROR.test(diagnostic.replaceAll('_',' ')) ||
      /\b4\d{2}\b|permission\s+denied|rate\s+limit/i.test(diagnostic)) return false
  // 本地解析器在调用模型前报告的同步延迟与普通认证失败分开。
  if (/managed\s+OAuth\s+bearer\s+is\s+not\s+synced/i.test(detail)) {
    return error.code === 'ACP_UPSTREAM_ERROR' &&
      /LocalModelResolver:\s*managed OAuth bearer is not synced for provider ["']minimax["']\.?$/i.test(error.message ?? '')
  }
  return MINIMAX_TRANSIENT_RE.test(detail)
}

// 判断 MiniMax Code 原生 ACP 是否命中上一轮刚收尾时的瞬态会话忙（仅允许零进展时退避重放原输入）
export function isMiniMaxTransientBusyError(error) {
  if (!error || contentReviewCode(error)) return false
  const detail = extractAcpErrorDetail(error)
  const nested = error.data?.error
  const diagnostic = [detail, error.status, error.statusCode, error.data?.status, error.data?.statusCode,
    error.data?.code, nested?.status, nested?.statusCode, nested?.code, nested?.message].join(' ')
  const words = diagnostic.replaceAll('_', ' ')
  if (MINIMAX_NON_RETRIABLE_RE.test(diagnostic)
      || MINIMAX_NON_RETRIABLE_RE.test(words) || AUTH_ERROR.test(words)
      || /\b4\d{2}\b|permission\s+denied|rate\s+limit|managed\s+OAuth\s+bearer\s+is\s+not\s+synced/i.test(words)) return false
  return error?.code === 'ACP_SESSION_BUSY' || MINIMAX_BUSY_RE.test(detail)
}

// 只认结构化的请求拒绝。上游会用 400 包装可恢复的网关故障，不能单凭状态码拒绝重试。
export function zcodeRequestRejected(error) {
  const fields = [error, error?.data, error?.data?.error]
  const codes = fields.flatMap(field => [field?.code, field?.type])
    .filter(value => typeof value === 'string').map(value => value.trim().toLowerCase())
  if (codes.includes('invalid_model_request')) return true
  if (!fields.some(field => field?.retryable === false)) return false
  return codes.includes('invalid_request') || codes.includes('invalid_request_error')
    || fields.some(field => [field?.status, field?.statusCode, field?.code].some(value => value === 400 || value === '400'))
}

// 若 RPC 的 result 内携带业务错误，保留失败终态，避免将已输出的片段结算为答案。
function zcodeResultError(result) {
  const error = result?.error
  if (result?.stopReason !== 'error' && !recordOf(error) && error !== true && !(typeof error === 'string' && error.trim())) return
  const message = [error, error?.message, error?.detail, result?.message].find(value => typeof value === 'string' && value.trim())
  const source = recordOf(error) ? error : result
  const failure = new Error(message ?? 'ZCode reported a failed model turn.')
  failure.code = source.code ?? 'LOCAL_AGENT_ERROR'
  failure.data = source.data ?? (recordOf(error) ? error : undefined)
  for (const key of ['type', 'status', 'statusCode', 'retryable']) {
    if (source[key] !== undefined) failure[key] = source[key]
  }
  return failure
}

// 判断 ZCode 原生 ACP 报错是否属于可安全重试的瞬态断连/流读器中断（严格排除 TLS 校验、额度与鉴权错误）
export function isRetriableZcodeTransportError(error) {
  if (contentReviewCode(error) || zcodeRequestRejected(error)) return false
  const detail = extractAcpErrorDetail(error)
  if (!detail) return false
  if (ZCODE_NON_RETRIABLE_RE.test(detail)) return false
  // 同一网关的短格式省略中文前缀。只认完整的故障码，不在普通 400 正文中找关键词。
  if (String(error?.code) === '400' && /^ZCode turn failed:\s*400\s+(?:degraded|timeout_isolated|timeoutcool)$/iu.test(error?.message)) return true
  return ZCODE_TRANSIENT_RE.test(detail)
}

// 判断 ZCode 原生 ACP 是否命中上一轮刚收尾或后台压缩期间的瞬态会话忙锁（仅允许零进展时退避重放原输入）
export function isZcodeTransientBusyError(error) {
  if (!error || contentReviewCode(error) || zcodeRequestRejected(error)) return false
  if (error?.code === 'LOCAL_AGENT_PERMISSION' || error?.data?.code === 'LOCAL_AGENT_PERMISSION') return false
  const detail = extractAcpErrorDetail(error)
  if (!detail) return false
  if (ZCODE_NON_RETRIABLE_RE.test(detail) || AUTH_ERROR.test(detail)) return false
  return error?.code === 'ACP_SESSION_BUSY' || ZCODE_BUSY_RE.test(detail)
}

// 判断 Cursor CLI 抛出的传输异常是否可安全重试
export function isRetriableCursorTransportError(error) {
  if (contentReviewCode(error)) return false
  const detail = extractAcpErrorDetail(error)
  if (!detail) return false
  if (CURSOR_NON_RETRIABLE_RE.test(detail)) return false
  return CURSOR_TRANSIENT_RE.test(detail)
}

function hasUnsettledTools(session) {
  return [...(session.toolCalls?.values() ?? [])].some(
    call => !['completed', 'failed', 'cancelled'].includes(call.status),
  )
}

function waitRetryDelay(ms, signal) {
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
const BUNDLED_MCP_STDIO = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.js')
const fsRealDirectory = value => realpathSync.native(value)

const extractedBridges = new Map()
// Electron's ASAR reader does not span external CLI processes spawned by Node:
// extract the bridge once per process into a private 0700 temp directory.
export function stdioBridgePath(source = BUNDLED_MCP_STDIO) {
  if (!/\.asar[\\/]/u.test(source)) return source
  const cached = extractedBridges.get(source)
  if (cached !== undefined && existsSync(cached)) return cached
  const dir = mkdtempSync(join(tmpdir(), 'dsb-mcp-'))
  try { chmodSync(dir, 0o700) } catch {}
  const target = join(dir, 'mcp-stdio.mjs')
  writeFileSync(target, readFileSync(source), { flag: 'wx', mode: 0o600 })
  extractedBridges.set(source, target)
  process.once('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return target
}

let dshBridgePromise
async function dshBridgePath() {
  if (dshBridgePromise === undefined) dshBridgePromise = (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsbot-dsh-mcp-'))
    const target = join(dir, 'mcp-stdio.mjs')
    process.once('exit', () => {
      if (isAbsolute(dir) && dirname(resolve(dir)) === resolve(tmpdir())) {
        try { rmSync(dir, { recursive: true, force: true }) } catch {}
      }
    })
    try {
      await writeFile(target, await readFile(new URL('./mcp-stdio.js', import.meta.url)), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      throw error
    }
    return target
  })().catch((error) => { dshBridgePromise = undefined; throw error })
  return dshBridgePromise
}

const desktopBinaries = new Set(['ds bot', 'ds-bot', 'ds bot enhanced', 'dsbot-enhanced'])
const desktopExecutable = base => desktopBinaries.has(base) || base === 'ds bot.exe' || base === 'ds bot enhanced.exe'

// 兼容跨平台桌面壳与独立 Node 启动布局（Windows / macOS `.app` / Linux / `runtime/node`）。
export function hostRootFromExecutable(execPath = process.env.DS_BOT_APP_EXEC || process.execPath) {
  if (typeof process.env.DS_BOT_HOST_ROOT === 'string' && process.env.DS_BOT_HOST_ROOT) {
    return realpathSync.native(process.env.DS_BOT_HOST_ROOT)
  }
  const executable = realpathSync.native(execPath)
  const base = basename(executable).toLowerCase()
  const installed = dirname(executable)
  // `<root>/runtime/node.exe` or `<root>/runtime/bin/node`
  if ((base === 'node.exe' || base === 'node') && basename(installed).toLowerCase() === 'runtime') {
    return dirname(installed)
  }
  if (base === 'node' && basename(installed).toLowerCase() === 'bin' && basename(dirname(installed)).toLowerCase() === 'runtime') {
    return dirname(dirname(installed))
  }
  // Linux packaged primary-runtime: `<resources>/primary-runtime/dependencies/node/bin/node`
  if (
    base === 'node'
    && basename(installed).toLowerCase() === 'bin'
    && basename(dirname(installed)).toLowerCase() === 'node'
    && basename(dirname(dirname(installed))).toLowerCase() === 'dependencies'
    && basename(dirname(dirname(dirname(installed)))).toLowerCase() === 'primary-runtime'
  ) {
    return dirname(dirname(dirname(dirname(installed))))
  }
  // macOS packaged bundle: `<.../DS Bot.app>/Contents/MacOS/DS Bot`
  if (
    desktopBinaries.has(base)
    && basename(installed).toLowerCase() === 'macos'
    && basename(dirname(installed)).toLowerCase() === 'contents'
  ) {
    return dirname(installed)
  }
  // Windows / Linux desktop binary: `DS Bot.exe`, `DS Bot`, or `ds-bot`
  if (desktopExecutable(base)) {
    return isHostAppDirName(basename(installed)) && basename(dirname(installed)).toLowerCase() === 'app'
      ? dirname(dirname(installed))
      : installed
  }
  throw Object.assign(new Error('The Cursor gate requires a recognized host-owned DS Bot executable layout.'), { code: 'INVALID_HARNESS_ROOT' })
}

export function preferredNodeExecutable(execPath = process.env.DS_BOT_APP_EXEC || process.execPath) {
  try {
    const root = hostRootFromExecutable(execPath)
    const candidate = join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'bin/node')
    if (existsSync(candidate)) return { command: candidate, isElectron: false }
  } catch {}
  const base = basename(execPath).toLowerCase()
  // 独立 Node 宿主的应用路径用于查找安装目录，桥接脚本仍由当前 Node 解释。
  if (!process.versions.electron && execPath === process.env.DS_BOT_APP_EXEC && desktopExecutable(base)
      && /^node(?:\.exe)?$/i.test(basename(process.execPath))) {
    return { command: process.execPath, isElectron: false }
  }
  return { command: execPath, isElectron: Boolean(process.versions.electron) && desktopExecutable(base) }
}

export function nativeHarnessRoot() {
  try {
    return hostRootFromExecutable(process.env.DS_BOT_APP_EXEC || process.execPath)
  } catch {
    return undefined
  }
}

export const cursorSelection = (value) => {
  const match = /^([^[\]]+)(?:\[([^[\]]*)\])?$/.exec(value ?? '')
  if (!match) throw new Error(`Invalid Cursor model id: ${value}`)
  const parameters = []
  for (const item of (match[2] ?? '').split(',').filter(Boolean)) {
    const index = item.indexOf('=')
    if (index <= 0) throw new Error(`Invalid Cursor model parameter: ${item}`)
    parameters.push({ id: item.slice(0, index), value: item.slice(index + 1) })
  }
  return { model: match[1], parameters }
}

export const cursorEffortOption = options => (options ?? []).find(option =>
  option.category === 'thought_level' && option.type === 'select' &&
  option.options?.some(entry => !['true', 'false'].includes(String(entry.value))))

export const cursorReasoning = (model) => {
  const option = cursorEffortOption(model?.configOptions)
  return option ? {
    efforts: option.options.map(entry => ({ id: String(entry.value), name: String(entry.name ?? entry.value) })),
    defaultEffort: String(option.currentValue),
  } : { efforts: [] }
}

export const cursorModelError = message => Object.assign(new Error(message), { code: 'LOCAL_AGENT_MODEL' })

export async function cursorPreferenceDirectory(env = process.env) {
  const source = env.CURSOR_CONFIG_DIR?.trim() ||
    (env.XDG_CONFIG_HOME?.trim() ? join(env.XDG_CONFIG_HOME, 'cursor') : join(homedir(), '.cursor'))
  const path = await mkdtemp(join(tmpdir(), 'dsbot-cursor-model-'))
  let linked = false
  try {
    let preferences = {}
    try { preferences = JSON.parse(await readFile(join(source, 'cli-config.json'), 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    const reviewed = [
      'version', 'permissions', 'editor', 'display', 'notifications', 'hints',
      'modelSlashCommands', 'steering', 'rewind', 'model', 'hasChangedDefaultModel',
      'maxMode', 'maxModeAutoEnabled', 'modelParameters', 'selectedModel',
      'modelSelectionHistory', 'exploreSubagentModel', 'privacyCache', 'network',
      'approvalMode', 'autoAcceptWebSearch', 'sandbox', 'runEverythingSettingsPromptStreak', 'attribution',
      'authInfo', 'autoReviewAvailabilityCache', 'serverConfigCache',
    ]
    const recomputed = []
    const unknown = Object.keys(preferences).filter(key => !reviewed.includes(key) && !recomputed.includes(key) && /permission|approval|sandbox|trust|security|restrict|policy/i.test(key))
    if (unknown.length) throw cursorModelError(`Cursor has unreviewed CLI preference fields: ${unknown.join(', ')}`)
    await writeFile(join(path, 'cli-config.json'), JSON.stringify(Object.fromEntries(reviewed
      .filter(key => Object.hasOwn(preferences, key)).map(key => [key, preferences[key]]))), { mode: 0o600 })
    try {
      const acp = JSON.parse(await readFile(join(source, 'acp-config.json'), 'utf8'))
      await writeFile(join(path, 'acp-config.json'), JSON.stringify(typeof acp.selectedModelVariantId === 'string'
        ? { selectedModelVariantId: acp.selectedModelVariantId } : {}), { mode: 0o600 })
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const history = join(source, 'acp-sessions')
    await mkdir(history, { recursive: true })
    if (!(await stat(history)).isDirectory()) throw cursorModelError('Cursor ACP history is not a directory')
    await symlink(history, join(path, 'acp-sessions'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
    const configured = preferences.selectedModel ?? (preferences.model?.modelId ? {
      modelId: preferences.model.modelId, parameters: preferences.modelParameters?.[preferences.model.modelId] ?? [],
    } : undefined)
    return {
      path,
      defaultSelection: configured ? { model: configured.modelId, parameters: configured.parameters ?? [] } : undefined,
      async dispose() {
        if (linked) { await unlink(join(path, 'acp-sessions')); linked = false }
        await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      },
    }
  } catch (error) {
    if (linked) await unlink(join(path, 'acp-sessions')).catch(() => {})
    await rm(path, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

// Select only numeric context-window tiers advertised by the native ACP catalog.
const contextOptionIds = new Set(['context', 'contextWindow', 'context_window', 'context-window'])
export function maximumAcpContext(options) {
  for (const option of Array.isArray(options) ? options : []) {
    if (!contextOptionIds.has(option?.id) || !Array.isArray(option.options)) continue
    let best
    const candidates = option.options.flatMap(item => Array.isArray(item?.options) ? item.options : [item])
    for (const item of candidates) {
      if (typeof item?.value !== 'string' && typeof item?.value !== 'number') continue
      const value = String(item.value)
      let tokens
      try { tokens = parseContextWindow(value) } catch { continue }
      if (tokens !== undefined && (!best || tokens > best.tokens)) best = { id: option.id, tokens, value }
    }
    if (best) return best
  }
  return undefined
}

export async function selectMaximumAcpContext(engine, session) {
  const best = maximumAcpContext(session.configOptions)
  if (!best) return
  const current = () => session.configOptions?.find(opt => opt.id === best.id)?.currentValue
  if (String(current()) !== best.value) {
    await engine.setOption(session, best.id, best.value)
    if (String(current()) !== best.value) {
      throw Object.assign(new Error('The native ACP session did not confirm its maximum context window. No model prompt was sent.'), { code: 'LOCAL_AGENT_MODEL' })
    }
  }
  return best.tokens
}

export async function applyCursorSelection(engine, session, effort) {
  const selected = session.cursorSelection
  if (session.cursorDefault && selected === undefined) return
  if (engine.peer !== undefined && engine.cursorCatalogPeer !== engine.peer) {
    await engine.cursorModels()
  }
  await engine.setOption(session, 'model', selected.model)
  const availableEffort = cursorEffortOption(session.configOptions)
  const explicitEffort = !session.cursorDefault && availableEffort?.options?.some(entry => String(entry.value) === effort)
  for (const parameter of selected.parameters) {
    if (parameter.id === maximumAcpContext(session.configOptions)?.id) continue
    if (explicitEffort && parameter.id === availableEffort.id) continue
    const option = session.configOptions.find(entry => entry.id === parameter.id)
    if (!option) {
      await engine.setOption(session, parameter.id, parameter.value, { allowHidden: true })
      continue
    }
    if (!option.options?.some(entry => String(entry.value) === parameter.value)) {
      throw cursorModelError(`Cursor does not support ${parameter.id}=${parameter.value}`)
    }
    await engine.setOption(session, parameter.id, parameter.value)
  }
  const option = cursorEffortOption(session.configOptions)
  const chosen = !session.cursorDefault && option?.options?.find(entry => String(entry.value) === effort)
  if (chosen) await engine.setOption(session, option.id, String(chosen.value))
  else if (option) {
    const saved = selected.parameters.find(entry => entry.id === option.id)?.value
    const baseline = session.cursorDefaults.find(entry => entry.id === option.id)?.currentValue
    const fallback = saved ?? baseline
    if (fallback !== undefined) await engine.setOption(session, option.id, String(fallback))
  }
  await selectMaximumAcpContext(engine, session)
  session.appliedModel = session.configOptions.find(entry => entry.category === 'model')?.currentValue
  session.appliedEffort = cursorEffortOption(session.configOptions)?.currentValue
}

// MiniMax questionnaire schema, limited to one enum of safe scalar choices.
const miniMaxField = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/
const miniMaxLabel = value => typeof value === 'string' && value.trim() === value
  && value.length > 0 && value.length <= 500 && !/[\x00-\x1f\x7f]/.test(value)
const recordOf = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const keysWithin = (value, keys) => Object.keys(value).every(key => keys.includes(key))
const miniMaxQuestionFailure = (code, text) => Object.assign(new Error(text), { code })
const refuseMiniMaxQuestion = () => ({ code: -32602, message: 'This MiniMax questionnaire cannot be answered in this host context.' })

export function miniMaxForm(params) {
  const schema = params?.requestedSchema
  const properties = schema?.properties
  if (params?.mode !== 'form' || !recordOf(schema) || schema.type !== 'object'
      || !recordOf(properties) || !keysWithin(schema, ['type', 'properties', 'required'])) return
  if (Object.hasOwn(properties, 'plan-review')) {
    const plan = properties['plan-review']
    if (Object.keys(properties).length === 1 && plan?.type === 'string'
        && Array.isArray(plan.oneOf) && plan.oneOf.length === 1
        && plan.oneOf[0]?.const === 'approve') return { planReview: true }
    return
  }
  if (Object.hasOwn(properties, 'plan-enter') || Object.hasOwn(properties, 'constructor') || Object.hasOwn(properties, 'prototype')) return
  if (!keysWithin(params, ['mode', 'sessionId', 'message', 'requestedSchema']) || !miniMaxLabel(params.message)) return
  const fields = Object.keys(properties)
  const key = fields.length === 1 ? fields[0]
    : fields.length === 2 ? fields.find(name => Object.hasOwn(properties, name + '__other')) : undefined
  if (key === undefined || !miniMaxField.test(key)) return
  if (schema.required !== undefined && (fields.length !== 1 || !Array.isArray(schema.required)
      || schema.required.length !== 1 || schema.required[0] !== key)) return
  const field = properties[key]
  if (!recordOf(field) || field.type !== 'string'
      || !keysWithin(field, ['type', 'title', 'description', 'oneOf'])
      || !Array.isArray(field.oneOf) || field.oneOf.length < 2 || field.oneOf.length > 12
      || !miniMaxLabel(field.title) || (field.description !== undefined && !miniMaxLabel(field.description))) return
  let other
  if (fields.length === 2) {
    const otherKey = key + '__other'
    const definition = properties[otherKey]
    if (!recordOf(definition) || definition.type !== 'string' || !keysWithin(definition, ['type', 'title', 'description'])
        || definition.title !== field.title + ' — Other'
        || definition.description !== undefined && !miniMaxLabel(definition.description)) return
    other = { key: otherKey, title: definition.title, description: definition.description }
  }
  const options = new Map()
  const descriptions = new Map()
  const ids = new Set()
  for (const option of field.oneOf) {
    if (!recordOf(option) || !keysWithin(option, ['const', 'title', 'description'])
        || !miniMaxLabel(option.const) || !miniMaxLabel(option.title)
        || (option.description !== undefined && !miniMaxLabel(option.description))
        || options.has(option.title) || ids.has(option.const)) return
    options.set(option.title, option.const)
    ids.add(option.const)
    if (option.description !== undefined) descriptions.set(option.title, option.description)
  }
  const detail = [...new Set([params.message, field.description].filter(value => value && value !== field.title))].join(' · ')
  return { key, title: field.title, detail, options, descriptions, ...(other ? { other } : {}) }
}

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_NAMES = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }

export class AcpEngine {
  constructor(route, engine, { findExecutable, harnessRoot, miniMaxReadback, defaultEfforts = new Map(), sessionEfforts = new Map(), cancelAckTimeoutMs = CANCEL_ACK_TIMEOUT_MS } = {}) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.miniMaxReadback = miniMaxReadback
    this.defaultEfforts = defaultEfforts
    this.sessionEfforts = sessionEfforts
    this.cancelAckTimeoutMs = cancelAckTimeoutMs
    this.hasModelConfig = false
    const needsHarnessRoot = ['local-cursor-cli', 'local-opencode'].includes(route) || engine?.nativeZcode === true || engine?.nativeMiniMax === true
    let installationRoot = harnessRoot
    if (installationRoot === undefined && needsHarnessRoot) {
      installationRoot = nativeHarnessRoot()
    }
    if (installationRoot !== undefined && (typeof installationRoot !== 'string' || !isAbsolute(installationRoot) || installationRoot.includes('\0'))) {
      throw Object.assign(new Error('The native harness installation root must be an absolute host-owned path.'), { code: 'INVALID_HARNESS_ROOT' })
    }
    this.harnessRoot = installationRoot === undefined ? undefined : resolve(installationRoot)
    this.projectScopeRoot = zcodeProjectRoot(engine, this.harnessRoot, findExecutable)
    this.minimaxScopeRoot = minimaxProjectRoot(engine, this.harnessRoot, findExecutable)
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    this.sessions = new Map()
    this.caps = {}
    this.listed = { modes: [], configOptions: [], models: [] }
    this.commands = new Map()
    // V136 per-context isolated ACP drivers:
    this.cursorDrivers = new Map()
    this.openCodeDrivers = new Map()
    // 0.3.10 cwdPerProcess worker pool (for generic cwdPerProcess ACP agents):
    this.workers = new Map()
    this.sessionWorkers = new Map()
    this.pendingOpens = new Map()
    this.probeWorkers = new Set()
    this.committed = new Map()
    this.inFlight = 0
    this.keepWarm = false
    this.retired = false
  }

  isStrictManagedRoute() {
    return this.route === 'local-cursor-cli'
      || this.route === 'local-opencode'
      || this.engine.nativeZcode === true
      || this.engine.nativeMiniMax === true
      || this.caps?.agentName === 'deepseek-harness-acp'
  }

  // 业务会话采用 per-context 隔离子进程的 ACP 路由，目录探测也走一次性隔离 worker，
  // 避免顶级 peer 永久钉死首次 probeCwd 导致重探 scope.dir !== cwd 拒绝并消除探测进程泄露。
  usesIsolatedCatalogWorker() {
    return (this.engine.nativeZcode === true && !this.openCodeIsolated)
      || (this.engine.nativeMiniMax === true && !this.openCodeIsolated)
      || (this.route === 'local-opencode' && !this.openCodeIsolated)
      || (this.route === 'local-cursor-cli' && !this.cursorIsolated)
  }

  spawnCatalogWorker(cwd) {
    const worker = new AcpEngine(
      this.route,
      { ...this.engine, cwdPerProcess: false, ...(cwd ? { spawnCwd: cwd } : {}) },
      {
        findExecutable: this.findExecutable,
        harnessRoot: this.harnessRoot,
        miniMaxReadback: this.miniMaxReadback,
        defaultEfforts: new Map(this.defaultEfforts),
        sessionEfforts: this.sessionEfforts,
        cancelAckTimeoutMs: this.cancelAckTimeoutMs,
      },
    )
    if (this.route === 'local-cursor-cli') worker.cursorIsolated = true
    else worker.openCodeIsolated = true
    if (cwd && existsSync(cwd)) {
      try { worker.openCodeWorkspace = fsRealDirectory(cwd) } catch {}
    }
    return worker
  }

  activeWorker() {
    let fallback
    for (const worker of this.workers.values()) {
      if (worker.retired || worker.peer === undefined) continue
      if (worker.keepWarm) return worker
      fallback ??= worker
    }
    return fallback
  }

  hasPersistentSession(worker) {
    for (const entry of worker.committed.values()) if (!entry.ephemeral) return true
    return false
  }

  detachWorker(worker) {
    if (worker.retired) return false
    worker.retired = true
    for (const [key, entry] of this.workers) if (entry === worker) this.workers.delete(key)
    return true
  }

  maybeRetireWorker(worker) {
    if (worker.retired || worker.inFlight > 0 || worker.committed.size > 0 || worker.keepWarm) return false
    return this.detachWorker(worker)
  }

  uncommitSession(worker, dshSessionId, { forget = false, expectedSession } = {}) {
    const entry = worker.committed.get(dshSessionId)
    if (entry !== undefined && (expectedSession === undefined || entry.session === expectedSession)) {
      worker.committed.delete(dshSessionId)
      if (this.sessionWorkers.get(dshSessionId) === worker) this.sessionWorkers.delete(dshSessionId)
      if (forget && !entry.ephemeral && !this.hasPersistentSession(worker)) worker.keepWarm = false
    }
    if (expectedSession === undefined || worker.sessions.get(dshSessionId) === expectedSession) {
      void worker.forget(dshSessionId)
    }
    return this.maybeRetireWorker(worker) ? worker : undefined
  }

  spawnWorker(cwd) {
    return new AcpEngine(
      this.route,
      { ...this.engine, cwdPerProcess: false, ...(cwd ? { spawnCwd: cwd } : {}) },
      {
        findExecutable: this.findExecutable,
        harnessRoot: this.harnessRoot,
        miniMaxReadback: this.miniMaxReadback,
        defaultEfforts: new Map(this.defaultEfforts),
        sessionEfforts: this.sessionEfforts,
        cancelAckTimeoutMs: this.cancelAckTimeoutMs,
      },
    )
  }

  workerOf(session, dshSessionId = session?.dshSessionId) {
    return session?._worker ?? (dshSessionId !== undefined ? this.sessionWorkers.get(dshSessionId) : undefined)
  }

  async ensure() {
    if (this.starting !== undefined) return this.starting
    if (this.peer !== undefined) return this.peer
    const starting = this.startPeer()
    this.starting = starting
    try {
      return await starting
    } catch (error) {
      if (this.isStrictManagedRoute()) await this.close().catch(() => {})
      throw error
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async startPeer() {
    if (this.peer !== undefined) return this.peer
    if (this.engine.nativeZcode && (!this.projectScopeRoot || !this.nativeProjectMeta)) throw unverifiedProject()
    if (this.engine.nativeMiniMax) {
      if (!this.minimaxScopeRoot) throw unverifiedMiniMaxProject()
      this.nativeProjectMeta ??= { purpose: 'catalog', hostRoot: this.minimaxScopeRoot, hostPid: process.pid }
    }
    const bin = findEngineExecutable(this.engine, name => this.findExecutable(name))
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    this.bin = bin
    const cursorGate = this.route === 'local-cursor-cli'
    if (cursorGate) this.cursorPreferences ??= await cursorPreferenceDirectory({ ...process.env, ...this.engine.env })
    if (cursorGate) this.cursorGateBoot = randomUUID()
    const command = cursorGate ? join(this.harnessRoot, 'runtime', 'node.exe') : bin
    const args = cursorGate ? [join(this.harnessRoot, 'bridges', 'harness-launch.mjs'), 'cursor', ...(this.engine.args ?? [])] : (this.engine.args ?? [])
    if (cursorGate && (!(await stat(command)).isFile() || !(await stat(args[0])).isFile())) {
      throw Object.assign(new Error('The host-owned Cursor harness runtime or gate launcher is missing.'), { code: 'LOCAL_AGENT_MISSING' })
    }
    const nativeEnvironment = cleanEnv({
      ...(this.engine.nativeZcode ? { DSBOT_ZCODE_HOST_EFFORT: '1' } : {}),
      ...this.engine.env,
      ...this.openCodeProject?.env,
      ...zcodeProjectEnvironment(this.engine, this.projectScopeRoot),
      ...minimaxProjectEnvironment(this.engine, this.minimaxScopeRoot),
      ...(cursorGate ? {
        DSBOT_CURSOR_GATE_BINDING: '1',
        DSBOT_CURSOR_CONTEXT_BOOT: this.cursorGateBoot,
        CURSOR_CONFIG_DIR: this.cursorPreferences.path,
        ...this.cursorPolicy?.env,
      } : {}),
    })
    this.nativeEnvironment = nativeEnvironment
    this.miniMaxReadbackLaunch = this.ownsMiniMaxFormTransport()
      ? captureMiniMaxQuestionLaunch(this.miniMaxReadback, this.minimaxScopeRoot)
      : undefined
    const spawnCwd = this.openCodeWorkspace ?? (this.engine.spawnCwd && existsSync(this.engine.spawnCwd) ? this.engine.spawnCwd : undefined)
    const child = spawnAgent(command, args, {
      ...(spawnCwd !== undefined ? { cwd: spawnCwd } : {}),
      env: nativeEnvironment,
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    })
    this.child = child
    this.childSpawnedAtMs = Date.now()
    const peer = this.peer = new JsonRpcPeer((line, completed) => (this.engine.nativeMiniMax
      ? this.writeMiniMaxFrame(child, line)
      : writeJsonRpcMessage(child.stdin, line, completed)))
    wireProcess(child, peer)
    const gone = (error) => {
      peer.close(error)
      if (this.child !== child) return
      this.child = undefined
      this.peer = undefined
      const profile = this.cursorPreferences
      this.cursorPreferences = undefined
      if (profile) void profile.dispose().catch(() => {})
      for (const session of this.sessions.values()) {
        session.dead = true
        session.miniMaxPrompt?.pending?.controller.abort()
        for (const pending of session.nativePermissions?.values() ?? []) pending.cancel()
        if (!this.isStrictManagedRoute() && !session.promptTurn && session.running !== false) {
          session.push({ type: 'error', error })
        }
      }
    }
    afterProcessOutput(child, (code, signal) => gone(new Error(`${this.engine.name} exited${signal ? ` (${signal})` : code !== null ? ` (${code})` : ''}`)))
    child.on('error', error => gone(Object.assign(new Error(`${this.engine.name} could not start: ${error.message}`), { code: 'LOCAL_AGENT_EXIT' })))
    peer.notificationHandler = (method, params) => this.child === child && this.onNotice(method, params, peer)
    peer.requestHandler = (method, params, message) => this.child === child && this.onRequest(method, params, message, peer)
    try {
      const reply = await peer.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { compaction: {} },
          ...(cursorGate ? { _meta: { parameterizedModelPicker: true } } : {}),
          ...(this.ownsMiniMaxFormTransport() ? { elicitation: { form: {} } } : {}),
        },
        clientInfo: CLIENT,
        ...(this.nativeProjectMeta ? { _meta: { dsbotNativeProject: this.nativeProjectMeta } } : {}),
      }, { timeout: cursorGate ? 90_000 : 60_000 })
      if (this.child !== child) {
        throw Object.assign(new Error(`${this.engine.name} closed while starting`), { code: 'LOCAL_AGENT_EXIT' })
      }
      if (cursorGate && (reply?.authMethods ?? []).some(entry => entry?.id === 'cursor_login')) {
        await peer.request('authenticate', { methodId: 'cursor_login' }, { timeout: 15_000 }).catch(() => {})
      }
      if (this.engine.nativeZcode && (reply?.agentCapabilities?._meta?.dsbotZcodeSafety !== 1 || reply?.agentCapabilities?._meta?.dsbotProjectScope !== 1)) {
        await this.close()
        throw Object.assign(new Error('The ZCode bridge did not confirm DS Bot native safety compatibility; no session or model prompt was started.'), { code: 'LOCAL_AGENT_COMPATIBILITY' })
      }
      if (this.engine.nativeMiniMax) {
        const acknowledgment = reply?.agentCapabilities?._meta
        const meta = this.nativeProjectMeta
        if (acknowledgment?.dsbotMiniMaxProjectScope !== 1 || acknowledgment.dsbotMiniMaxProjectPurpose !== meta.purpose
            || meta.purpose === 'session' && (acknowledgment.dsbotMiniMaxHostSessionId !== meta.hostSessionId || acknowledgment.dsbotMiniMaxContextKey !== meta.contextKey)) {
          await this.close()
          throw Object.assign(new Error('The MiniMax entry did not verify this exact host project owner; no session or business input was started.'), { code: 'LOCAL_AGENT_COMPATIBILITY' })
        }
      }
      const agentCaps = reply?.agentCapabilities ?? {}
      const mcpCaps = agentCaps.mcpCapabilities ?? agentCaps.mcp_capabilities
      const sessionCaps = agentCaps.sessionCapabilities ?? agentCaps.session_capabilities
      const promptCaps = agentCaps.promptCapabilities ?? agentCaps.prompt_capabilities
      const mcpHttp = mcpCaps?.http
      this.caps = {
        zcodeCompactReceiptVersion: agentCaps._meta?.dsbotZcodeCompactReceiptVersion,
        agentName: reply?.agentInfo?.name,
        agentVersion: reply?.agentInfo?.version,
        image: promptCaps?.image === true,
        mcpHttp: mcpHttp === true,
        mcpMode: mcpHttp === true ? 'http' : mcpHttp === false ? 'stdio' : undefined,
        mcpSse: mcpCaps?.sse === true,
        close: sessionCaps?.close != null,
        sessionClose: sessionCaps?.close !== undefined,
      }
      if (this.ownsMiniMaxFormTransport()) this.miniMaxPeerEpoch = randomUUID()
      return peer
    } catch (error) {
      peer.close(error)
      if (this.child === child) {
        this.child = undefined
        this.peer = undefined
        terminateChild(child)
      }
      throw error
    }
  }

  createSession(dshSessionId) {
    const queue = new EventQueue()
    return {
      dshSessionId,
      acpSessionId: undefined,
      dead: false,
      modes: [],
      toolCalls: new Map(),
      reportedToolCalls: new Set(),
      push: event => queue.push(this.route === 'local-cursor-cli' && event.turnId === undefined ? { ...event, turnId: sessionTurnOf(this.sessions.get(dshSessionId)) } : event),
      next: () => queue.next(),
    }
  }

  sessionFor(dshSessionId) {
    let session = this.sessions.get(dshSessionId)
    if (session === undefined || session.dead) {
      session = this.createSession(dshSessionId)
      this.sessions.set(dshSessionId, session)
    }
    return session
  }

  writeMiniMaxFrame(child, line) {
    const session = this.sessions.get(this.openCodeContext)
    const prompt = session?.miniMaxPrompt
    const answer = prompt?.answer
    if (line.method === 'session/prompt' && line.params?.sessionId === session?.acpSessionId
        && prompt?.trace && this.child === child && prompt.trace.promptRPC === undefined) {
      prompt.trace.promptRPC = line.id
    }
    const bytes = `${JSON.stringify(line)}\n`
    if (!answer || line.method !== undefined || line.id !== answer.rpcId || line.result?.action !== 'accept') {
      return child.stdin.write(bytes)
    }
    return child.stdin.write(bytes, (error) => {
      if (!error && this.child === child && this.peer === answer.peer && !session.dead && !prompt.signal?.aborted
          && this.sessions.get(this.openCodeContext) === session && session.acpSessionId === answer.sessionId
          && session.miniMaxPrompt === prompt && prompt.answer === answer) {
        answer.written = true
      }
    })
  }

  onNotice(method, params, peer) {
    if (method === '$/cancel_request' && this.ownsMiniMaxFormTransport() && this.peer === peer) {
      for (const session of this.sessions.values()) {
        const pending = session.miniMaxPrompt?.pending
        if (pending && pending.id === params?.requestId) pending.controller.abort()
      }
      return
    }
    if (params?.update?.sessionUpdate === 'available_commands_update') {
      this.commands.set(params.sessionId, (params.update.availableCommands ?? []).map(command => command?.name).filter(Boolean))
      return
    }
    const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId)
    if (session === undefined || session.zcodeManualCompaction) return
    // 已有绑定重开时，session/load 可能把整段历史当作实时通知发送。
    // 限定在正在加载的会话，保留其他会话的输出和当前模式的回读。
    if (session.historyLoads && !['current_mode_update', 'config_option_update'].includes(params?.update?.sessionUpdate)) return
    if (session.promptTurn?.cancelled) return
    const watch = session.acpPromptWatch?.peer === peer ? session.acpPromptWatch : undefined
    if (method === '_cognition.ai/compaction') {
      if (session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true
      watch?.change('compaction', compactionStatus(params?.status))
      session.push({ type: 'compaction', status: compactionStatus(params?.status) })
      return
    }
    if (method === '_zcode/turnState' || method === '$/zcode/turnState') {
      if (params?.running === true && session.running) watch?.keepAlive?.()
      return
    }
    if (method !== 'session/update') return
    const update = params?.update ?? {}
    if (update.sessionUpdate === 'current_mode_update' && this.engine.nativeMiniMax) {
      this.observeMiniMaxMode(session, peer, update.currentModeId)
      return
    }
    if (update.sessionUpdate === 'config_option_update' && this.engine.nativeMiniMax) {
      const state = this.miniMaxModeOf(session, peer)
      if (state?.config && miniMaxHasModeConfig(update.configOptions)) {
        const mode = miniMaxModeConfig(update.configOptions)
        this.observeMiniMaxMode(session, peer, state.config.id === mode?.id ? miniMaxConfigCurrent(mode) : undefined)
      }
    }
    session.nativeTerminalReview?.observe({ kind: update.sessionUpdate, hasText: update.sessionUpdate === 'agent_message_chunk' && textOf(update.content).trim() !== '' })
    if (this.route === 'local-cursor-cli' && session.activePrompt === undefined) return
    if (session.cursorOpeningActive && !['usage_update', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (textOf(update.content).trim()) {
          watch?.progress()
          if (session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true
        }
        if (this.route === 'local-opencode' && session.openCodeAnswerChunks) session.openCodeAnswerChunks.push(textOf(update.content))
        else if (session.cursorAnswerChunks) session.cursorAnswerChunks.push(textOf(update.content))
        else if (this.ownsMiniMaxFormTransport() && session.miniMaxPrompt) {
          const prompt = session.miniMaxPrompt
          if (this.peer !== peer || prompt.signal?.aborted || session.dead
              || this.sessions.get(this.openCodeContext) !== session
              || this.openCodeParent?.openCodeDrivers.get(this.openCodeContext) !== this
              || this.openCodeParent?.sessions.get(this.openCodeContext) !== session) break
          const text = textOf(update.content)
          if (text.trim() !== '') {
            if (session.acpAttemptProgress) session.acpAttemptProgress.textChars += text.length
            if (prompt.answer && prompt.answer.sessionId === session.acpSessionId && prompt.answer.peer === peer) {
              prompt.answer.postAnswerTextChars = (prompt.answer.postAnswerTextChars ?? 0) + text.length
            }
          }
          const trace = prompt.trace
          const messageId = update.messageId
          const currentTrace = trace && trace.peerEpoch === this.miniMaxPeerEpoch
          session.push({
            type: 'text',
            text,
            ...(typeof messageId === 'string' && messageId.length > 0 ? { miniMaxMessageId: messageId } : {}),
            ...(currentTrace ? { miniMaxCompletionTrace: true } : {}),
          })
          if (currentTrace) rememberMiniMaxOrdinaryText(trace, messageId, text)
        } else {
          const text = textOf(update.content)
          const isZcodeLike = this.engine.nativeZcode === true || this.caps?.agentName === 'zcode-acp-server' || /zcode/i.test(String(this.route ?? ''))
          if ((this.isStrictManagedRoute() || isZcodeLike) && !session.running) break
          if (isZcodeLike && text !== '') {
            const nowMs = performance.now()
            const msgId = typeof update.messageId === 'string' ? update.messageId : ''
            const prev = session._lastZcodeTextChunk
            const sameTurnDualEcho = prev !== undefined
              && prev.text === text
              && (nowMs - prev.atMs) <= 45
              && (msgId.startsWith('bg_msg_') || prev.msgId.startsWith('bg_msg_') || (msgId !== '' && msgId === prev.msgId))
            session._lastZcodeTextChunk = { text, msgId, atMs: nowMs }
            if (sameTurnDualEcho) break
          }
          if ((this.engine.nativeMiniMax || isZcodeLike) && session.acpAttemptProgress && text.trim() !== '') {
            session.acpAttemptProgress.textChars += text.length
          }
          session.push({ type: 'text', text })
        }
        break
      case 'agent_thought_chunk':
        if (textOf(update.content).trim()) {
          watch?.progress()
          if (session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true
        }
        session.push({ type: 'thought', text: textOf(update.content) })
        break
      case 'tool_call':
      case 'tool_call_update': {
        const id = update.toolCallId
        const known = id === undefined ? undefined : session.toolCalls.get(id)
        const call = mergeCall(known, update)
        if (id !== undefined) session.toolCalls.set(id, call)
        // 历史工具记录用于展示，当前请求仅使用其实际观测到的工具状态。
        if (watch && typeof id === 'string' && id) {
          const prior = watch.toolStates.get(id)
          // 跨请求只接受重新开立的同号调用，旧回执不能归到当前请求。
          if (prior === undefined && known && update.sessionUpdate !== 'tool_call') watch.closedReceipts?.add(id)
          const status = update.status ?? (update.sessionUpdate === 'tool_call' && prior === undefined ? 'pending' : undefined)
          if (status && prior !== status && !['completed', 'failed', 'cancelled'].includes(prior)) {
            watch.toolStates.set(id, status)
            const desc = describeCall(call)
            if (desc) watch.toolNotes?.set(id, desc)
            watch.progress(desc)
          }
        }
        if (this.route === 'local-opencode' && ['completed', 'failed'].includes(call.status)) {
          for (const pending of session.nativePermissions?.values() ?? []) if (pending.callId === id) pending.cancel()
        }
        if (session.cursorOpeningActive) break
        if (this.route === 'local-cursor-cli') session.cursorTurnToolCount = (session.cursorTurnToolCount ?? 0) + 1
        if (session.acpAttemptProgress) session.acpAttemptProgress.toolEvents += 1
        if (this.ownsMiniMaxFormTransport() && session.miniMaxPrompt?.answer
            && session.miniMaxPrompt.answer.sessionId === session.acpSessionId
            && session.miniMaxPrompt.answer.peer === peer) {
          session.miniMaxPrompt.answer.postAnswerToolEvents = (session.miniMaxPrompt.answer.postAnswerToolEvents ?? 0) + 1
        }
        const team = ownToolCall(call)
        const described = describeCall(call)
        const reported = id !== undefined && session.reportedToolCalls.has(id)
        const receipt = this.engine.custom && !team && call.kind === 'execute' ? commandResult(update) : undefined
        // 已加载的历史工具、无标识通知及团队工具不参与本次运行的统计。
        if (receipt && peer && watch && session.running && typeof id === 'string' && id && !known?.[COMMAND_CHECKED]) {
          call[COMMAND_CHECKED] = true
          session.onCommandReceipt?.(receipt.outcome)
        }
        // 仅收当前请求的原生回执。团队工具由宿主自己的 tool/result 记账。
        if (session.onAcpFailure && peer && this.peer === peer && session.running && !session.dead &&
            watch?.closedReceipts && !watch.cancelledOrPreempted && !watch.signal.aborted &&
            typeof id === 'string' && id && !watch.closedReceipts.has(id)) {
          if (team || update.status === 'cancelled') watch.closedReceipts.add(id)
          else if (update.status === 'failed' || update.status === 'completed') {
            const outcome = call.kind === 'execute' ? (receipt ?? commandResult(update))?.outcome : undefined
            const code = outcome === 'nonzero' ? 'ACP_COMMAND_NONZERO' : outcome === 'core' ? 'ACP_COMMAND_LAUNCH_FAILED'
              : update.status === 'failed' ? 'ACP_TOOL_FAILED' : undefined
            // completed 可先到，缺少退出码时仍允许同一调用补交最终退出回执。
            if (code || outcome === 'ok') watch.closedReceipts.add(id)
            if (code) {
              try { session.onAcpFailure(code) }
              catch { console.error('[ds-bot] ACP diagnostic write failed') }
            }
          }
        }
        const result = receipt?.message
        if (result && !known?.[COMMAND_RESULT_REPORTED]) {
          // 合并后的旧输出不等于已经展示过的回执，后到的空对象也不能清掉标记。
          call[COMMAND_RESULT_REPORTED] = true
          if (id !== undefined) session.reportedToolCalls.add(id)
          session.push({
            type: 'activity', text: `▸ ACP command — ${result}`,
            ...(update.status === 'failed' ? { failed: true } : {}),
            ...(reported ? { commandResult: true } : {}),
          })
        } else if (update.status === 'failed' && known?.status !== 'failed') {
          if (id !== undefined) session.reportedToolCalls.add(id)
          session.push({ type: 'activity', text: `▸ ${described} — failed`, failed: true, ...(team ? { team: true } : {}) })
        } else if (!reported && (id === undefined || !isAnonymousMcpPlaceholder(call))) {
          if (id !== undefined) session.reportedToolCalls.add(id)
          session.push({ type: 'activity', text: `▸ ${described}`, ...(team ? { team: true } : {}) })
        } else if (reported && update.status !== 'completed' && described !== describeCall(known)) {
          session.push({ type: 'status', text: described, ...(team ? { team: true } : {}) })
        }
        if (['completed', 'failed', 'cancelled'].includes(call.status)) {
          const anyActiveNative = [...session.toolCalls.values()].some(
            c => c && !ownToolCall(c) && !['completed', 'failed', 'cancelled'].includes(c.status),
          )
          if (!anyActiveNative) session.push({ type: 'idle' })
        }
        break
      }
      case 'plan':
        if (update.entries?.length && session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true
        watch?.change('plan', planText(update.entries))
        session.push({ type: 'thought', text: planText(update.entries) })
        break
      case 'usage_update': {
        if (update._meta?.['cognition.ai/subagent_context'] !== undefined) break
        const structuredUsage = usageOf(update.usage ?? update.tokenUsage ?? (typeof update.used === 'number' ? update : (update.used ?? update)))
        const usageChange = typeof update.used === 'number' ? update.used : structuredUsage
        if (usageChange !== undefined && session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true
        watch?.change('usage', usageChange === undefined ? undefined : JSON.stringify(usageChange))
        // 用量变化已由 change 计时。反复上报相同用量不能代替原生运行心跳。
        if (structuredUsage !== undefined && session.acpAttemptUsage) {
          session.acpAttemptUsage.latestUsage = structuredUsage
        }
        if (typeof update.used === 'number') {
          session.push({ type: 'context', used: update.used, ...(typeof update.size === 'number' ? { size: update.size } : {}) })
        } else if (structuredUsage !== undefined) {
          if (session.acpAttemptUsage) session.acpAttemptUsage.emitted = true
          session.push({ type: 'usage', usage: structuredUsage })
        }
        break
      }
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) {
          session.configOptions = update.configOptions
          session.modes = update.modes?.availableModes ?? configOptionsOf(update.configOptions, 'mode')?.options ?? session.modes
        }
        break
      }
      case 'compaction_update':
        if (session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true
        watch?.change('compaction', compactionStatus(update.status))
        session.push({ type: 'compaction', status: compactionStatus(update.status) })
        break
      default: break
    }
  }

  ownsMiniMaxFormTransport() {
    return this.engine.nativeMiniMax === true && this.openCodeIsolated === true
      && this.minimaxScopeRoot !== undefined && this.nativeProjectMeta?.purpose === 'session'
  }

  miniMaxModeOf(session, peer) {
    const state = session?.miniMaxMode
    if (state?.peer !== peer || !peer || this.peer !== peer || session.dead
        || state.sessionId !== session.acpSessionId || this.openCodeContext !== session.dshSessionId
        || this.sessions.get(this.openCodeContext) !== session
        || this.openCodeParent?.openCodeDrivers.get(this.openCodeContext) !== this
        || !this.ownsMiniMaxFormTransport()
        || this.child?.killed || this.child?.exitCode != null
        || this.child?.stdin?.destroyed || this.child?.stdin?.writableEnded) return undefined
    return state
  }

  observeMiniMaxMode(session, peer, currentModeId) {
    const state = this.miniMaxModeOf(session, peer)
    if (!state) return
    const current = miniMaxModeId(currentModeId)
    state.notice += 1
    state.pendingPlan = undefined
    state.current = current
    if (state.request && state.request.value !== current) state.request.conflicted = true
    state.status = current === undefined ? 'unknown' : 'confirmed'
    const prompt = session.miniMaxPrompt
    if (prompt?.readOnly && current !== 'plan' && !prompt.modeRevoked) {
      prompt.modeRevoked = true
      prompt.failure ??= miniMaxQuestionFailure('LOCAL_AGENT_PERMISSION',
        'MiniMax reported leaving verified Plan Mode. DS Bot requested cancellation of the read-only turn.')
      prompt.pending?.controller.abort()
      peer.notify('session/cancel', { sessionId: state.sessionId })
    }
  }

  async setMiniMaxMode(session, peer, value) {
    const state = this.miniMaxModeOf(session, peer)
    if (!state || state.request || session.miniMaxPrompt || session.miniMaxPromptUnconfirmed) throw miniMaxUnconfirmedPlan()
    const previous = state.status === 'confirmed' ? state.current : undefined
    state.status = 'unknown'
    state.current = undefined
    state.pendingPlan = undefined
    const legacy = state.legacyModes.has(value)
    const config = state.config
    if (!legacy && !config?.options.some(option => option?.value === value)) throw miniMaxUnconfirmedPlan()
    const request = { value, conflicted: false }
    const notice = state.notice
    state.request = request
    try {
      const result = legacy
        ? await peer.request('session/set_mode', { sessionId: state.sessionId, modeId: value }, { timeout: 15_000 })
        : await peer.request('session/set_config_option', { sessionId: state.sessionId, configId: config.id, value }, { timeout: 15_000 })
      if (this.miniMaxModeOf(session, peer) !== state || state.request !== request
          || result?.sessionId !== undefined && result.sessionId !== state.sessionId) {
        throw miniMaxUnconfirmedPlan()
      }
      const transition = result?._meta?.['minimax-code/transition']
      if (legacy && transition === 'next_prompt') {
        state.status = 'pending'
        state.current = undefined
        if (value === 'plan' && previous === 'default' && !request.conflicted
            && this.caps.agentName === 'minimax-code'
            && /^(?:0\.(?:7|8|9)\.|[1-9]\d*\.)/.test(String(this.caps.agentVersion ?? ''))) {
          state.pendingPlan = request
        }
        return
      }
      const returnedConfig = legacy ? undefined : miniMaxModeConfig(result?.configOptions)
      const current = legacy
        ? transition === 'settled' ? (state.notice === notice ? previous : state.current) : undefined
        : returnedConfig?.id === config.id ? miniMaxSessionMode(result) : undefined
      if (request.conflicted || current !== value) throw miniMaxUnconfirmedPlan()
      state.status = 'confirmed'
      state.current = value
      if (!legacy) session.configOptions = result.configOptions
    } catch (error) {
      state.status = 'unknown'
      state.current = undefined
      throw error
    } finally {
      if (state.request === request) state.request = undefined
    }
  }

  async answerMiniMaxForm(params, message, peer) {
    const session = this.sessions.get(this.openCodeContext)
    const prompt = session?.miniMaxPrompt
    const current = () => prompt !== undefined && !prompt.signal?.aborted && session.miniMaxPrompt === prompt
      && !session.dead && this.peer === peer && this.sessions.get(this.openCodeContext) === session
      && this.openCodeParent?.openCodeDrivers.get(this.openCodeContext) === this
      && this.openCodeParent?.sessions.get(this.openCodeContext) === session
    if (!current() || session.acpSessionId !== params?.sessionId
        || !['string', 'number'].includes(typeof message?.id)) throw refuseMiniMaxQuestion()
    const question = miniMaxForm(params)
    if (question?.planReview) {
      prompt.failure ??= miniMaxQuestionFailure('MINIMAX_PLAN_REVIEW_RESTRICTED',
        (prompt.readOnly ? 'This MiniMax session is read-only. ' : '') +
        'MiniMax requested approval to leave Plan Mode and start implementation. Approval here would start a separate implementation turn. DS Bot did not grant approval or switch modes. This request remains unfinished.')
      prompt.pending?.controller.abort()
      throw refuseMiniMaxQuestion()
    }
    if (!question || typeof prompt.ask !== 'function' || prompt.pending !== undefined || prompt.failure) {
      const reason = !question ? 'MiniMax requested an unsupported questionnaire.'
        : typeof prompt.ask !== 'function' ? 'This MiniMax turn has no verified current human private-chat request.'
          : 'This MiniMax turn already has an open or unsettled question.'
      if ((!question || typeof prompt.ask !== 'function') && prompt.pending === undefined && !prompt.failure) {
        prompt.declinedUnsupportedReason ??= reason
        return { action: 'cancel' }
      }
      prompt.failure ??= miniMaxQuestionFailure('MINIMAX_QUESTION_UNAVAILABLE',
        reason + ' No answer was submitted. This request remains unfinished.')
      prompt.pending?.controller.abort()
      throw refuseMiniMaxQuestion()
    }
    const controller = new AbortController()
    const signal = prompt.signal ? AbortSignal.any([prompt.signal, controller.signal]) : controller.signal
    const pending = { id: message.id, controller }
    prompt.pending = pending
    try {
      const choice = await prompt.ask(question, signal)
      if (!current() || signal.aborted || prompt.failure || session.miniMaxPrompt?.pending !== pending) throw refuseMiniMaxQuestion()
      if (choice === null) {
        prompt.failure ??= miniMaxQuestionFailure('MINIMAX_QUESTION_CANCELLED',
          'You cancelled the MiniMax question. This request remains unfinished.')
        return { action: 'cancel' }
      }
      let content
      if (question.options.has(choice)) content = { [question.key]: question.options.get(choice) }
      else if (question.other && recordOf(choice) && keysWithin(choice, ['custom'])
          && typeof choice.custom === 'string' && choice.custom.trim() !== '') {
        content = { [question.other.key]: choice.custom }
      } else throw refuseMiniMaxQuestion()
      prompt.answer = {
        rpcId: message.id,
        peer,
        peerEpoch: this.miniMaxPeerEpoch,
        sessionId: session.acpSessionId,
        written: false,
        postAnswerTextChars: 0,
        postAnswerToolEvents: 0,
      }
      if (prompt.trace) {
        prompt.trace.acceptedForms += 1
        if (question.options.has(choice)) {
          prompt.answer.formFingerprint = miniMaxFormFingerprint(params)
          prompt.answer.optionSHA256 = createHash('sha256').update(content[question.key]).digest('hex')
        }
      }
      return { action: 'accept', content }
    } catch {
      prompt.failure ??= miniMaxQuestionFailure('MINIMAX_QUESTION_INTERRUPTED',
        'The MiniMax question ended before a verified user answer was submitted. This request remains unfinished.')
      throw refuseMiniMaxQuestion()
    } finally {
      if (prompt.pending === pending) prompt.pending = undefined
    }
  }

  onRequest(method, params, message, peer) {
    if (this.ownsMiniMaxFormTransport()) {
      if (method === 'elicitation/create') return this.answerMiniMaxForm(params, message, peer)
      const askId = params?.toolCall?.toolCallId
      if (method === 'session/request_permission' && typeof askId === 'string'
          && Array.isArray(params.options) && params.options.some(option =>
            typeof option?.optionId === 'string' && option.optionId.startsWith(`questionnaire:${askId}:`))) {
        const session = this.sessions.get(this.openCodeContext)
        if (this.peer === peer && session?.acpSessionId === params.sessionId && session.miniMaxPrompt) {
          session.miniMaxPrompt.failure ??= miniMaxQuestionFailure('MINIMAX_QUESTION_UNAVAILABLE',
            'MiniMax requested user input through an unsupported questionnaire. No answer was submitted. This request remains unfinished.')
        }
        return Promise.reject(refuseMiniMaxQuestion())
      }
    }
    if (method === 'session/request_permission') {
      const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId)
      if (session === undefined) return Promise.reject({ code: -32603, message: 'unknown session' })
      if (session.historyLoads) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      // 一次性侧通道请求（memory tidy/review/summary、steward 等）禁止执行任何工具调用，直接拒绝权限请求。
      if (session.ephemeral) {
        const options = (params?.options ?? []).map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind }))
        const reject = options.find(option => option.kind === 'reject_once')
        return Promise.resolve({ outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } })
      }
      if (session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true
      const watch = session.acpPromptWatch?.peer === peer ? session.acpPromptWatch : undefined
      const options = (params?.options ?? []).map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind }))
      const call = callOf(session, params?.toolCall)
      const nativeCallId = params?.toolCall?.toolCallId
      if (this.route === 'local-opencode' && ['completed', 'failed'].includes(session.toolCalls.get(nativeCallId)?.status)) {
        return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      }
      if (this.route === 'local-opencode') {
        const optionId = openCodeOpeningOnce({ owner: this, session, request: params, options })
        if (optionId !== undefined) return Promise.resolve({ outcome: { outcome: 'selected', optionId } })
      }
      const isOwn = ownToolCall(call)
      const cursorAllowed = !isOwn || this.route !== 'local-cursor-cli' || !this.cursorPolicy
        || this.cursorPolicy.allowsHostTool(ownToolBareName(call))
      const once = isOwn && cursorAllowed ? options.find(option => option.kind === 'allow_once') : undefined
      if (once !== undefined) return Promise.resolve({ outcome: { outcome: 'selected', optionId: once.optionId } })
      if (isOwn && this.route === 'local-cursor-cli' && this.cursorPolicy && !cursorAllowed) {
        const reject = options.find(option => option.kind === 'reject_once')
        return Promise.resolve({ outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } })
      }
      const action = describeCall(call)
      return new Promise((resolve) => {
        const id = `perm-${Math.random().toString(36).slice(2)}`
        watch?.approvals.add(id)
        const controller = this.route === 'local-opencode' ? new AbortController() : undefined
        let active = true
        const reply = (optionId) => {
          if (!active) return
          active = false
          watch?.approvals.delete(id)
          // 拒绝由原生权限回执记录，取消也不算工具执行失败。
          if (typeof nativeCallId === 'string' && !controller?.signal.aborted &&
              (optionId === null || options.some(option => option.optionId === optionId && ['reject_once','reject_always'].includes(option.kind)))) {
            watch?.closedReceipts?.add(nativeCallId)
          }
          watch?.progress()
          session.nativePermissions?.delete(id)
          session.nativeTerminalReview?.progress()
          if (optionId === null) resolve({ outcome: { outcome: 'cancelled' } })
          else resolve({ outcome: { outcome: 'selected', optionId } })
        }
        if (controller) {
          session.nativePermissions ??= new Map()
          session.nativePermissions.set(id, {
            callId: nativeCallId,
            cancel: () => {
              if (!active) return
              controller.abort(Object.assign(new Error('The exact native tool call has ended; its approval is obsolete.'), { code: 'NATIVE_APPROVAL_OBSOLETE' }))
              reply(null)
            },
          })
        }
        session.push({
          type: 'permission',
          id,
          reply,
          ...(controller ? { nativeSignal: controller.signal } : {}),
          action,
          detail: detailText(call, action),
          options,
          changes: CHANGE_KINDS.has(call.kind),
        })
      })
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  openCodeOwnerOf(session) {
    const owner = this.openCodeIsolated ? this : this.openCodeDrivers.get(session?.dshSessionId)
    if (!owner || owner.sessions.get(owner.openCodeContext) !== session
        || session?.dshSessionId !== owner.openCodeContext
        || (!this.openCodeIsolated && (session.openCodeOwner !== owner || this.sessions.get(session.dshSessionId) !== session))) {
      throw Object.assign(new Error('OpenCode session ownership was not verified; no native operation was sent.'), { code: 'LOCAL_AGENT_CONTEXT_MISMATCH' })
    }
    return owner
  }

  async openOpenCode(dshSessionId, openArgs) {
    if (typeof dshSessionId !== 'string' || !dshSessionId || typeof openArgs.cwd !== 'string'
        || !isAbsolute(openArgs.cwd) || openArgs.cwd.includes('\0')) {
      throw Object.assign(new Error('OpenCode needs an explicit owned context and workspace.'), { code: 'LOCAL_AGENT_WORKSPACE' })
    }
    let directory
    try { directory = realpathSync.native(openArgs.cwd) }
    catch (cause) { throw Object.assign(new Error('The OpenCode workspace could not be verified; no native process was started.'), { code: 'LOCAL_AGENT_WORKSPACE', cause }) }
    let existing = this.openCodeDrivers.get(dshSessionId)
    // v18.45.6：若隔离 driver 底层子进程已在空闲期自休眠或退出（peer/starting 已清空且 child 已结束），
    // 自动回收残留死壳以便下一轮通过持久化 cliSessionId 无缝重挂 session/load，避免误抛 LOCAL_AGENT_BUSY。
    if (existing && !existing.peer && !existing.starting && (!existing.child || existing.child.exitCode !== null)) {
      this.openCodeDrivers.delete(dshSessionId)
      this.sessions.delete(dshSessionId)
      await existing.close().catch(() => {})
      existing = undefined
    }
    if (existing) {
      const same = process.platform === 'win32' ? existing.openCodeWorkspace.toLowerCase() === directory.toLowerCase() : existing.openCodeWorkspace === directory
      const code = same && existing.openCodeMcp === openArgs.mcp ? 'LOCAL_AGENT_BUSY' : 'LOCAL_AGENT_CONTEXT_MISMATCH'
      throw Object.assign(new Error('This OpenCode context already owns a native process. Release it normally before opening another binding; no input was replayed.'), { code })
    }
    // Resolve each isolated ZCode worker's session model independently without mutating shared parent engine env.
    const spec = this.engine.nativeZcode && typeof openArgs.model === 'string'
      ? { ...this.engine, env: { ...this.engine.env, DSBOT_ZCODE_SESSION_MODEL: openArgs.model } }
      : this.engine
    const owner = new AcpEngine(this.route, spec, {
      findExecutable: this.findExecutable,
      harnessRoot: this.harnessRoot,
      miniMaxReadback: this.miniMaxReadback,
    })
    owner.openCodeIsolated = true
    owner.openCodeParent = this
    owner.openCodeContext = dshSessionId
    owner.openCodeWorkspace = directory
    owner.openCodeMcp = openArgs.mcp
    if (this.route === 'local-opencode') {
      owner.openCodeProject = await bindOpenCodeProject({ root: owner.harnessRoot, hostSessionId: openArgs.hostSessionId, contextKey: dshSessionId, cwd: directory })
    }
    this.openCodeDrivers.set(dshSessionId, owner)
    try {
      const session = await owner.open(dshSessionId, { ...openArgs, cwd: directory })
      session.openCodeOwner = owner
      session.openCodeWorkspace = directory
      this.caps.image = owner.caps.image
      this.sessions.set(dshSessionId, session)
      return session
    } catch (error) {
      if (this.openCodeDrivers.get(dshSessionId) === owner) this.openCodeDrivers.delete(dshSessionId)
      await owner.close()
      throw error
    }
  }

  async openInWorker(dshSessionId, openArgs) {
    const ephemeral = openArgs.ephemeral === true
    const existing = ephemeral ? this.activeWorker() : undefined
    const key = openArgs.cwd ? resolve(openArgs.cwd) : ''
    let worker = existing ?? this.workers.get(key)
    if (worker === undefined) {
      worker = this.spawnWorker(key)
      this.workers.set(key, worker)
    }
    const openToken = { forgotten: false }
    let pending = this.pendingOpens.get(dshSessionId)
    if (pending === undefined) {
      pending = new Set()
      this.pendingOpens.set(dshSessionId, pending)
    }
    pending.add(openToken)
    worker.inFlight += 1
    try {
      const session = await worker.open(dshSessionId, openArgs)
      if (openToken.forgotten || worker.retired) {
        if (worker.sessions.get(dshSessionId) === session) await worker.forget(dshSessionId)
        if (openToken.forgotten && !worker.retired && (worker.committed.size > 0 || worker.inFlight > 1 || worker.keepWarm)) {
          await worker.closeSession(session).catch(() => {})
        }
        throw Object.assign(new Error(`${this.engine.name} session closed while opening`), { code: 'LOCAL_AGENT_EXIT' })
      }
      const prevWorker = this.sessionWorkers.get(dshSessionId)
      const retiredPrev = prevWorker !== undefined && prevWorker !== worker
        ? this.uncommitSession(prevWorker, dshSessionId, { forget: true })
        : undefined
      worker.committed.set(dshSessionId, { session, ephemeral })
      if (!ephemeral) worker.keepWarm = true
      session._worker = worker
      this.sessionWorkers.set(dshSessionId, worker)
      this.caps.image = worker.caps.image
      if (retiredPrev !== undefined) void retiredPrev.close().catch(() => {})
      return session
    } finally {
      pending.delete(openToken)
      if (pending.size === 0) this.pendingOpens.delete(dshSessionId)
      worker.inFlight -= 1
      if (this.maybeRetireWorker(worker)) await worker.close().catch(() => {})
    }
  }

  mcpModes(mcp) {
    if (mcp === undefined || this.caps.mcpMode === 'none') return ['none']
    if (this.caps.mcpMode === 'stdio') return ['stdio', 'none']
    return ['http', 'stdio', 'none']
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
      try {
        const reply = await peer.request('session/new', { cwd, mcpServers: await serversFor(mcp, undefined, false, mode) }, { timeout: 60_000 })
        if (mcp !== undefined) this.caps.mcpMode = mode
        this.recordDefaultEffort(reply, '')
        return reply
      } catch (error) {
        lastError = error
        const text = String(error?.message ?? error)
        if (mcp === undefined || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text) || i === modes.length - 1) throw error
      }
    }
    throw lastError
  }

  async loadSession(peer, { cwd, mcp, resumeId }) {
    const modes = this.mcpModes(mcp)
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[i]
      try {
        const reply = await peer.request('session/load', { cwd, mcpServers: await serversFor(mcp, undefined, false, mode), sessionId: resumeId }, { timeout: 60_000 })
        if (mcp !== undefined) this.caps.mcpMode = mode
        return { reply, loaded: true }
      } catch (error) {
        const text = String(error?.message ?? error)
        if (AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text)) throw error
        if (i === modes.length - 1) return { reply: await this.newSession(peer, { cwd, mcp }), loaded: false }
      }
    }
  }

  async open(dshSessionId, openArgs) {
    const {
      cwd, mcp, resumeId, preset, model, hostSessionId, currentPreset, currentOwner,
      onResumeStatus, onMiniMaxMissingResume, verifyDshPermission,
    } = openArgs
    if (this.engine.nativeMiniMax) {
      if (!this.minimaxScopeRoot) throw unverifiedMiniMaxProject()
      if (!this.openCodeIsolated) return this.openOpenCode(dshSessionId, { cwd, mcp, resumeId, preset, model, hostSessionId, currentPreset, onMiniMaxMissingResume })
      if (typeof hostSessionId !== 'string' || !hostSessionId) throw unverifiedMiniMaxProject()
      this.nativeProjectMeta = { purpose: 'session', hostRoot: this.minimaxScopeRoot, hostPid: process.pid, hostSessionId, contextKey: dshSessionId }
    }
    if (this.engine.nativeZcode) {
      if (!this.projectScopeRoot) throw unverifiedProject()
      if (!this.openCodeIsolated) return this.openOpenCode(dshSessionId, { cwd, mcp, resumeId, preset, model, hostSessionId, currentPreset, onMiniMaxMissingResume })
      if (typeof hostSessionId !== 'string' || !hostSessionId) throw unverifiedProject()
      this.nativeProjectMeta = { purpose: 'session', hostRoot: this.projectScopeRoot, hostPid: process.pid, hostSessionId, contextKey: dshSessionId }
    }
    if (this.route === 'local-opencode' && !this.openCodeIsolated) {
      return this.openOpenCode(dshSessionId, { cwd, mcp, resumeId, preset, model, hostSessionId, currentPreset, onResumeStatus })
    }
    if (this.route === 'local-cursor-cli' && !this.cursorIsolated) {
      const isTransientCursorInitError = (err, aborted) => {
        if (aborted) return false
        const code = String(err?.code ?? '')
        if (code === 'LOCAL_AGENT_PERMISSION' || code === 'LOCAL_AGENT_MODEL') return false
        if (code === 'LOCAL_AGENT_RESUME_UNVERIFIED') {
          if (resumeId === undefined) return false
          const causeMsg = String(err?.cause?.message ?? '')
          return /session\/load timed out|initialize timed out|failed to initialize session services|closed while starting|exited/i.test(causeMsg)
        }
        const msg = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`
        return /session\/new timed out|session\/load timed out|initialize timed out|failed to initialize session services|closed while starting|exited/i.test(msg)
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let owner = this.cursorDrivers.get(dshSessionId)
        if (!owner) {
          owner = new AcpEngine(this.route, this.engine, { findExecutable: this.findExecutable, harnessRoot: this.harnessRoot })
          owner.cursorIsolated = true
          this.cursorDrivers.set(dshSessionId, owner)
        }
        try {
          owner.cursorPolicy ??= bindCursorPermission(owner.harnessRoot, hostSessionId, cwd, currentPreset, () => { terminateChild(owner.child) }, mcp?.url, currentOwner)
          await owner.cursorPolicy.refresh()
          const session = await owner.open(dshSessionId, { cwd, mcp, resumeId, preset, model, hostSessionId, currentPreset })
          session.cursorOwner = owner
          this.caps.image = owner.caps.image
          this.sessions.set(dshSessionId, session)
          return session
        } catch (error) {
          this.cursorDrivers.delete(dshSessionId)
          await owner.close().catch(() => {})
          if (attempt < 2 && isTransientCursorInitError(error, openArgs.signal?.aborted)) {
            await new Promise(resolve => setTimeout(resolve, [1_500, 4_000][attempt]))
            if (!openArgs.signal?.aborted) continue
          }
          throw error
        }
      }
    }
    if (this.engine.cwdPerProcess) return this.openInWorker(dshSessionId, openArgs)

    const peer = await this.ensure()
    const release = this.dshReleases?.get(dshSessionId)
    if (release) {
      await release.done
      if (release.peer === peer && release.error) {
        throw Object.assign(new Error('The previous native DSH session could not be closed safely; no load, new session or business input was sent. Close this route normally before resuming the original session.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED', cause: release.error })
      }
      if (this.dshReleases?.get(dshSessionId) === release) this.dshReleases.delete(dshSessionId)
    }

    const prior = this.sessions.get(dshSessionId)
    const created = prior === undefined || prior.dead
    const session = this.sessionFor(dshSessionId)
    session.ephemeral = openArgs.ephemeral === true
    if (resumeId !== undefined) session.historyLoads = (session.historyLoads ?? 0) + 1

    try {
      const strictManaged = this.isStrictManagedRoute() || verifyDshPermission === true
      const needsZcodeCatalogue = this.engine.nativeZcode === true && (mcp?.tools?.().length ?? 0) > 0
      const catalogue = needsZcodeCatalogue && typeof mcp.observeCatalogue === 'function' ? mcp.observeCatalogue() : undefined
      session.zcodeCatalogueVerified = !needsZcodeCatalogue

      let reply, loaded = false, replacement
      if (strictManaged) {
        const mcpServers = await serversFor(mcp, this.caps.agentName, this.engine.nativeZcode === true || this.engine.nativeMiniMax === true)
        if (mcpServers.some(server => server.type === 'http') && this.caps.mcpHttp === false) {
          throw Object.assign(new Error(`${this.engine.name} cannot use HTTP MCP servers; the team tools cannot reach it`), { code: 'NOT_SUPPORTED' })
        }
        const params = { cwd, mcpServers }
        if (this.openCodeProject) {
          this.openCodeProject.check()
          if (resumeId !== undefined) this.openCodeProject.checkLoad(resumeId)
        }
        if (resumeId !== undefined) {
          try {
            if (this.route === 'local-opencode' && this.openCodeProject && typeof onResumeStatus === 'function') {
              const child = this.child
              const openLoaded = await loadOpenCodeSession(peer, { ...params, sessionId: resumeId }, {
                agentName: this.caps.agentName,
                agentVersion: this.caps.agentVersion,
                verify: () => {
                  if (this.peer !== peer || this.child !== child || !child || child.killed || child.exitCode !== null) {
                    throw Object.assign(new Error('The original native process is no longer current.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
                  }
                  this.openCodeProject.checkLoad(resumeId)
                },
                record: onResumeStatus,
              })
              reply = openLoaded.reply
              loaded = true
              if (openLoaded.attempts > 1) {
                session.push({ type: 'activity', text: 'OpenCode directory metadata initially failed (-32603/directory). The same native session loaded on bounded attempt 2 before this input was sent; its failure receipt is retained.' })
              }
            } else {
              const loadTimeoutMs = this.route === 'local-cursor-cli' ? 120_000 : (this.engine.nativeZcode ? 90_000 : 60_000)
              reply = await peer.request('session/load', { ...params, sessionId: resumeId }, { timeout: loadTimeoutMs })
              loaded = true
            }
          } catch (error) {
            if (this.route === 'local-opencode' && error?.nativeLoadAttempts) throw error
            const missing = error?.data?.dsbotMiniMaxMissingSession
            const errText = extractAcpErrorDetail(error)
            const isConfirmedMissing = this.engine.nativeMiniMax
              && (error.code === -32602 || (error.code === 'ACP_MINIMAX_SESSION_MISSING' && error.data?.rpc_code === -32602))
              && error.message === `session "${resumeId}" not found`
              && missing?.version === 1 && missing.sessionId === resumeId
            // v18.45.7：将已通过宿主项目归属校验的原生会话 session/load 不可恢复超时/损坏自愈轮换统一覆盖 MiniMax 与 ZCode，
            // 消除空闲进程休眠重开满载长会话（如 DS0 / DS3）撞上 session/load timed out 或 Internal error 时的永久锁死。
            const isUnrecoverableLoadStall = !AUTH_ERROR.test(errText)
              && error?.code !== 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED'
              && error?.code !== 'LOCAL_AGENT_COMPATIBILITY'
              && error?.data?.code !== 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED'
              && (
                TIMEOUT_ERROR.test(errText)
                || error?.code === 'ACP_UPSTREAM_TIMEOUT'
                || /session\/load timed out|zcode resume failed|Resource not found|session\b[^\n]*not found|SQLITE_CORRUPT/i.test(errText)
                || (this.engine.nativeZcode === true && /\bInternal error\b/i.test(errText))
              )
            const supportsManagedRotation = (this.engine.nativeMiniMax === true || this.engine.nativeZcode === true)
              && this.openCodeIsolated === true
              && typeof onMiniMaxMissingResume === 'function'
            if (!supportsManagedRotation || (!isConfirmedMissing && !isUnrecoverableLoadStall)) {
              if (this.engine.nativeZcode) {
                const zDetail = error?.message ? ` (${String(error.message).slice(0, 140)})` : ''
                throw Object.assign(new Error(`ZCode could not verify the original native session${zDetail}; no new session or business replay was started.`), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED', cause: error })
              }
              throw Object.assign(new Error('The original native ACP session could not be verified; no new session or business input was started.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED', cause: error })
            }
            if (!isConfirmedMissing) {
              await peer.request('session/close', { sessionId: resumeId }, { timeout: 5_000 }).catch(() => {})
            }
            const vendorCode = isConfirmedMissing ? -32002 : (typeof error?.data?.rpc_code === 'number' ? error.data.rpc_code : -32603)
            const initialState = isConfirmedMissing ? 'confirmed-missing' : 'confirmed-unrecoverable'
            await onMiniMaxMissingResume({
              nativeSessionId: resumeId,
              state: initialState,
              vendorCode,
              ...(isConfirmedMissing ? {} : { reason: String(error?.message ?? 'session/load timed out').slice(0, 160) }),
            })
            reply = await peer.request('session/new', params, { timeout: 60_000 })
            if (typeof reply?.sessionId !== 'string' || !reply.sessionId || reply.sessionId === resumeId) {
              const vendorLabel = this.engine.nativeZcode ? 'ZCode' : 'MiniMax'
              throw Object.assign(new Error(`${vendorLabel} did not return a different verified native session; no business input was started.`), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
            }
            await onMiniMaxMissingResume({ nativeSessionId: resumeId, newNativeSessionId: reply.sessionId, state: 'replacement-opened', vendorCode })
            replacement = resumeId
            loaded = false
          }
          if (replacement === undefined && reply?.sessionId !== undefined && reply.sessionId !== resumeId) {
            throw Object.assign(new Error('The native ACP resume returned a different session identity; no business input was started.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
          }
        } else {
          reply = await peer.request('session/new', params, { timeout: this.route === 'local-cursor-cli' ? 120_000 : 60_000 })
        }
      } else {
        const generic = resumeId !== undefined
          ? await this.loadSession(peer, { cwd, mcp, resumeId })
          : { reply: await this.newSession(peer, { cwd, mcp }), loaded: false }
        reply = generic.reply
        loaded = generic.loaded
      }

      session.acpSessionId = reply?.sessionId ?? resumeId
      if (this.ownsMiniMaxFormTransport() && this.peer === peer
          && typeof session.acpSessionId === 'string' && session.acpSessionId) {
        const current = miniMaxSessionMode(reply)
        session.miniMaxMode = {
          peer,
          sessionId: session.acpSessionId,
          current,
          status: current === undefined ? 'unknown' : 'confirmed',
          notice: 0,
          config: miniMaxModeConfig(reply?.configOptions),
          legacyModes: new Set(Array.isArray(reply?.modes?.availableModes)
            ? reply.modes.availableModes.map(mode => miniMaxModeId(mode?.id)).filter(Boolean) : []),
        }
      }
      if (replacement !== undefined) session.miniMaxReplacementFor = replacement
      this.openCodeProject?.remember(session.acpSessionId)

      const loadedEffort = configOptionsOf(reply?.configOptions ?? [], 'thought_level')?.currentValue
      const listed = this.remember(reply)
      session.configOptions = listed.configOptions
      session.modes = listed.modes
      session.models = listed.models

      const mode = acpMode(preset, session.modes, this.engine.modes)
      if (verifyDshPermission) {
        await this.confirmDshPermission(session, preset, reply?.configOptions)
      } else if (this.engine.nativeZcode) {
        if (mode === undefined) throw Object.assign(new Error(`ZCode has no advertised permission mode for ${preset}; no model prompt was submitted.`), { code: 'LOCAL_AGENT_PERMISSION' })
        await this.setOption(session, 'mode', mode)
        session.nativePermission = { preset, mode, verifiedAt: Date.now() }
      } else if (this.route === 'local-opencode') {
        if (mode === undefined) throw Object.assign(new Error('OpenCode did not advertise a mode for the requested permission preset; no model prompt was submitted.'), { code: 'LOCAL_AGENT_PERMISSION' })
        await this.setOption(session, 'mode', mode)
        if (configOptionsOf(session.configOptions ?? [], 'mode')?.currentValue !== mode) {
          throw Object.assign(new Error('OpenCode did not confirm the requested permission mode; no model prompt was submitted.'), { code: 'LOCAL_AGENT_PERMISSION' })
        }
        session.openCodeOpening = bindOpenCodeOpening({
          hostSessionId,
          contextKey: dshSessionId,
          nativeSessionId: session.acpSessionId,
          cwd,
          currentProjectScope: () => this.openCodeProject.check(),
        })
      } else if (mode !== undefined) {
        await this.setOption(session, 'mode', mode).catch(() => {})
      }

      const modelKey = model !== undefined && model !== 'default' ? model : ''
      let modelReply
      if (this.route === 'local-cursor-cli') {
        const current = session.configOptions.find(entry => entry.category === 'model')?.currentValue
        const useDefault = model === undefined || model === 'default'
        const configured = this.cursorPreferences?.defaultSelection
        if (useDefault && !configured && (typeof current !== 'string' || current.length === 0)) {
          session.cursorSelection = undefined
          session.cursorDefault = true
          session.cursorDefaults = []
          await selectMaximumAcpContext(this, session)
          return session
        }
        const selection = useDefault && configured ? structuredClone(configured) : cursorSelection(useDefault ? current : model)
        if (useDefault && !configured) {
          selection.parameters = session.configOptions.filter(entry => !['mode', 'model'].includes(entry.category))
            .map(entry => ({ id: entry.id, value: String(entry.currentValue) }))
        }
        session.cursorSelection = selection
        session.cursorDefault = model === undefined || model === 'default'
        await this.setOption(session, 'model', selection.model)
        const catalog = await this.cursorModels()
        session.cursorDefaults = catalog.find(entry => entry.value === selection.model)?.configOptions ?? []
        await applyCursorSelection(this, session)
      } else if (modelKey !== '') {
        modelReply = await this.setOption(session, 'model', modelKey).catch((error) => {
          throw Object.assign(new Error(`${this.engine.name} did not switch to the model ${modelKey}: ${error?.message ?? error}. Pick another model in the Bot's settings.`), { code: 'LOCAL_AGENT_MODEL' })
        })
        if (this.engine.nativeZcode && mode !== undefined &&
            configOptionsOf(session.configOptions ?? [], 'mode')?.currentValue !== mode) {
          await this.setOption(session, 'mode', mode)
          session.nativePermission = { preset, mode, verifiedAt: Date.now() }
        }
      }

      if (!strictManaged) {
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
      }

      if (this.route !== 'local-cursor-cli') await selectMaximumAcpContext(this, session)
      if (needsZcodeCatalogue) session.zcodeCatalogueVerified = catalogue ? await catalogue() : false
      return session
    } catch (error) {
      if (created && this.sessions.get(dshSessionId) === session) this.sessions.delete(dshSessionId)
      throw error
    } finally {
      if (resumeId !== undefined) session.historyLoads--
    }
  }

  async confirmDshPermission(session, preset, options) {
    const findPermission = values => (Array.isArray(values)
      ? values.find(option => option.id === 'permission_preset' && option.category === 'mode')
      : undefined)
    const permission = findPermission(options)
    const failure = cause => Object.assign(
      new Error('The managed DSH session did not confirm the requested permission preset. No model prompt was submitted.', { cause }),
      { code: 'LOCAL_AGENT_PERMISSION' },
    )
    const values = permission?.options
    const mode = Array.isArray(values) && values.length > 0 ? acpMode(preset, values) : undefined
    if (mode === undefined) throw failure()
    const nativeId = session.acpSessionId
    const confirmed = session.managedDshPermission
    if (confirmed?.nativeId === nativeId && confirmed.preset === preset && permission.currentValue === mode) return
    session.managedDshPermission = undefined
    try {
      const peer = await this.ensure()
      const reply = await peer.request('session/set_config_option', {
        sessionId: nativeId,
        configId: permission.id,
        value: mode,
      }, { timeout: 15_000 })
      if (session.acpSessionId !== nativeId || findPermission(reply?.configOptions)?.currentValue !== mode) {
        throw failure()
      }
      session.configOptions = reply.configOptions
      session.managedDshPermission = { nativeId, preset }
    } catch (error) {
      if (error.code === 'LOCAL_AGENT_PERMISSION') throw error
      throw failure(error)
    }
  }

  async setOption(session, category, value, { allowHidden = false } = {}) {
    if (this.route === 'local-opencode' || this.engine.nativeZcode || this.engine.nativeMiniMax) {
      const owner = this.openCodeOwnerOf(session)
      if (owner !== this) return owner.setOption(session, category, value, { allowHidden })
    }
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.setOption(session, category, value, { allowHidden })
    const peer = await this.ensure()
    if (this.engine.nativeMiniMax && category === 'mode') return this.setMiniMaxMode(session, peer, value)
    const config = configOptionsOf(session.configOptions ?? [], category)
    if (this.engine.nativeMiniMax && category === 'model' && typeof value === 'string') {
      value = normalizeMiniMaxLegacyModel(value, config?.options)
    }
    if (category === 'model' && config === undefined && !this.hasModelConfig && (session.models?.length ?? 0) > 0 && this.route !== 'local-cursor-cli') {
      await peer.request('session/set_model', { sessionId: session.acpSessionId, modelId: value }, { timeout: 15_000 })
      return
    }
    try {
      const configId = config?.id ?? category
      if (category === 'model' && this.route !== 'local-cursor-cli' && config?.options) {
        value = resolveLegacyGroup(config.options, value)
      }
      if (this.route === 'local-cursor-cli'
          && (category !== 'model' || session.appliedModelPeer === peer)
          && session.configOptions?.some(option => option.id === configId && String(option.currentValue) === value)) return
      const timeout = this.engine.nativeZcode ? 90_000 : this.route === 'local-cursor-cli' ? 45_000 : 30_000
      const set = () => peer.request('session/set_config_option', { sessionId: session.acpSessionId, configId, value }, { timeout })
      let reply
      try {
        try { reply = await set() }
        catch (firstError) {
          if (this.engine.nativeZcode && TIMEOUT_ERROR.test(String(firstError?.message ?? firstError)) && this.peer === peer && !session.dead) {
            await new Promise(resolve => setTimeout(resolve, 1_500))
            if (this.peer === peer && !session.dead) reply = await set()
            else throw firstError
          } else throw firstError
        }
      }
      catch (error) {
        const detail = String(error.data?.message ?? error.message ?? '')
        const fullDetail = `${error?.message ?? ''} ${typeof error?.data === 'string' ? error.data : JSON.stringify(error?.data ?? '')}`
        if (this.engine.nativeMiniMax && category === 'model' && typeof value === 'string' && value.endsWith(':v:')
            && (/invalid model reasoning/i.test(fullDetail) || Number(error?.code) === -32603 || Number(error?.data?.rpc_code) === -32603 || error?.code === 'ACP_UPSTREAM_ERROR')) {
          value = `${value}thinking`
          reply = await set()
        } else if (this.route === 'local-cursor-cli' && category !== 'model'
            && /no current acp model found/i.test(fullDetail) && session.cursorSelection?.model) {
          await this.cursorModels()
          const modelConfirm = await peer.request(
            'session/set_config_option',
            { sessionId: session.acpSessionId, configId: 'model', value: session.cursorSelection.model },
            { timeout },
          )
          if (Array.isArray(modelConfirm?.configOptions)) {
            session.configOptions = modelConfirm.configOptions
            this.remember(modelConfirm)
          }
          session.appliedModelPeer = peer
          reply = await set()
        } else {
          if (this.route !== 'local-cursor-cli' || category !== 'model'
              || Number(error.code) !== -32602 || !/invalid model value/i.test(detail)) throw error
          const advertised = await this.cursorModels()
          if (!advertised.some(entry => entry.value === value)) {
            throw cursorModelError(`Cursor no longer offers the selected model ${value}. Refresh the Bot model list.`)
          }
          try { reply = await set() }
          catch (retryError) {
            throw cursorModelError(`Cursor could not select ${value} after refreshing its model list: ${retryError.data?.message ?? retryError.message}`)
          }
        }
      }
      if (this.route === 'local-cursor-cli' && category === 'model') {
        session.appliedModelPeer = peer
      }
      if (this.engine.nativeZcode && category === 'thought_level' &&
          configOptionsOf(reply?.configOptions ?? [], category)?.currentValue !== value) {
        throw Object.assign(new Error('ZCode did not acknowledge the selected thinking level.'), { code: 'LOCAL_AGENT_MODEL' })
      }
      if (this.engine.nativeZcode && category === 'mode') {
        const applied = configOptionsOf(reply?.configOptions ?? [], 'mode')?.currentValue
        if (applied !== value) throw Object.assign(new Error('ZCode did not acknowledge the selected permission mode; no model prompt was submitted.'), { code: 'LOCAL_AGENT_PERMISSION' })
        if (session.nativePermission) session.nativePermission = { ...session.nativePermission, mode: value, verifiedAt: Date.now() }
      }
      if (Array.isArray(reply?.configOptions)) {
        session.configOptions = reply.configOptions
        this.remember(reply)
      }
      if (this.route === 'local-cursor-cli' && category !== 'mode') {
        const applied = session.configOptions?.find(entry => entry.id === configId)
        if ((!applied && !allowHidden) || (applied && String(applied.currentValue) !== value)) throw cursorModelError(`Cursor did not apply ${configId}=${value}`)
      }
      return reply
    } catch (error) {
      if (this.engine.nativeZcode && category === 'mode') {
        const detail = error?.message ? ` (${String(error.message).slice(0, 120)})` : ''
        throw Object.assign(new Error(`ZCode permission selection was not confirmed${detail}; no model prompt was submitted.`), { code: 'LOCAL_AGENT_PERMISSION', cause: error })
      }
      if (category === 'model' && config === undefined && !this.hasModelConfig && this.route !== 'local-cursor-cli') {
        await peer.request('session/set_model', { sessionId: session.acpSessionId, modelId: value }, { timeout: 15_000 })
        return
      }
      if (category !== 'mode') throw error
      await peer.request('session/set_mode', { sessionId: session.acpSessionId, modeId: value }, { timeout: 15_000 }).catch(() => {})
    }
  }

  supportsImages(session) {
    const target = session?.openCodeOwner ?? session?.cursorOwner ?? this.workerOf(session) ?? this
    return target.caps.image
  }

  canSteer(session) {
    return session?.running === true
  }

  zcodeCompactionOwner(session) {
    if (this.engine.nativeZcode !== true || !session || session.dead) return undefined
    const owner = this.openCodeOwnerOf(session)
    if (owner.caps.zcodeCompactReceiptVersion !== 1 || session.dead ||
        owner.openCodeMcp?.closed || !owner.peer || typeof session.acpSessionId !== 'string' ||
        !session.acpSessionId || owner.nativeProjectMeta?.purpose !== 'session' || owner.nativeProjectMeta.contextKey !== session.dshSessionId) return undefined
    return owner
  }

  async compactZcode(session, signal, ownsContext, inputId) {
    const owner = this.zcodeCompactionOwner(session)
    const sessionId = session.acpSessionId
    if (signal.aborted) return { status: 'interrupted', stage: 'before-dispatch' }
    if (!owner || !ownsContext() || session.zcodeManualCompaction || session.nativeTerminalReview ||
        session.zcodeCatalogueVerified !== true || !session.nativePermission ||
        configOptionsOf(session.configOptions ?? [], 'mode')?.currentValue !== session.nativePermission.mode) {
      return { status: 'not-dispatched' }
    }
    const peer = owner.peer
    const operation = { state: 'pending' }
    session.zcodeManualCompaction = operation
    const uncertain = () => {
      operation.state = 'unconfirmed'
      return { status: 'unconfirmed' }
    }
    try {
      const reply = await peer.request('session/compact', {
        sessionId,
        inputId,
        _meta: { dsbotZcodeCompactReceiptVersion: 1 },
      }, { timeout: 420_000 })
      const receipt = reply?.dsbotCompactReceipt
      const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,192}$/.test(value)
      if (!ownsContext() || owner.peer !== peer || receipt?.version !== 1 ||
          receipt.sessionId !== sessionId || receipt.inputId !== inputId ||
          !id(receipt.nativeSessionId)) return uncertain()
      const { nativeSessionId } = receipt
      if (receipt.status === 'completed') {
        if (!id(receipt.checkpointId) || !id(receipt.boundaryId) || !id(receipt.operationId) ||
            !Number.isSafeInteger(receipt.revision) || receipt.revision < 1) return uncertain()
        return {
          status: 'completed',
          nativeSessionId,
          checkpointId: receipt.checkpointId,
          boundaryId: receipt.boundaryId,
          operationId: receipt.operationId,
          revision: receipt.revision,
        }
      }
      if (receipt.status === 'cancelled') return { status: 'interrupted', nativeSessionId }
      if (receipt.status === 'failed') return { status: 'failed', nativeSessionId }
      return uncertain()
    } catch {
      return uncertain()
    } finally {
      if (operation.state === 'pending') session.zcodeManualCompaction = undefined
    }
  }

  async waitForPrompt(session, signal) {
    signal?.throwIfAborted()
    if (session.pendingPrompt === undefined) return
    const turn = session.promptTurn
    let timer
    let onAbort
    try {
      await Promise.race([
        session.pendingPrompt.catch(() => {}),
        new Promise((resolve, reject) => {
          onAbort = () => reject(signal.reason ?? new Error('aborted'))
          signal?.addEventListener('abort', onAbort, { once: true })
          if (turn?.cancelled) timer = setTimeout(() => {
            turn.controller.abort(new Error('cancel acknowledgement timed out'))
            resolve()
          }, this.cancelAckTimeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.throwIfAborted()
  }

  async requestPrompt(peer, session, prompt, { signal, isHostBusy, onReply } = {}) {
    const timeoutMs = Number.isFinite(this.acpStreamStallTimeoutMs) ? this.acpStreamStallTimeoutMs : ACP_STREAM_IDLE_STALL_MS
    const activeToolTimeoutMs = Number.isFinite(this.acpActiveToolStallTimeoutMs)
      ? this.acpActiveToolStallTimeoutMs
      : (timeoutMs > 0 ? Math.max(timeoutMs * 5, ACP_ACTIVE_TOOL_STALL_MS) : 0)
    const params = { sessionId: session.acpSessionId }
    if (timeoutMs <= 0) return peer.request('session/prompt', { ...params, prompt }, { signal, timeout: 0, onReply })
    if (session.acpPromptWatch) {
      const prevWatch = session.acpPromptWatch
      const recentlyCancelled = prevWatch.cancelledOrPreempted === true
        || (Number.isFinite(session.lastCancelAt) && performance.now() - session.lastCancelAt <= 60_000)
      if (recentlyCancelled && prevWatch.settledPromise) {
        const graceMs = Math.min(5_000, Number.isFinite(this.cancelAckTimeoutMs) ? this.cancelAckTimeoutMs : CANCEL_ACK_TIMEOUT_MS)
        const { activePrompt, promptTurn, openCodePrompt, acpAttemptProgress } = session
        await Promise.race([prevWatch.settledPromise, waitRetryDelay(graceMs, signal)])
        signal?.throwIfAborted()
        // 等待旧请求退出时，宿主可能已经切换会话或转交本轮。
        if (this.peer !== peer || session.dead || session.acpSessionId !== params.sessionId
            || this.sessions.get(session.dshSessionId) !== session || session.activePrompt !== activePrompt
            || session.promptTurn !== promptTurn || session.openCodePrompt !== openCodePrompt
            || session.acpAttemptProgress !== acpAttemptProgress || isHostBusy?.()) {
          throw Object.assign(new Error('The native ACP request was preempted.'), { code: 'ACP_TURN_PREEMPTED' })
        }
      }
      if (session.acpPromptWatch) {
        throw Object.assign(new Error('The previous native ACP request is still active.'), { code: 'ACP_SESSION_BUSY', beforeNativeWrite: true })
      }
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
    const authoritativeCapMs = activeToolTimeoutMs > 0 ? activeToolTimeoutMs : ACP_ACTIVE_TOOL_STALL_MS
    const probeAfterMs = Number.isFinite(this.acpLongWaitProbeAfterMs) ? this.acpLongWaitProbeAfterMs : ACP_LONG_WAIT_PROBE_AFTER_MS
    const probeIntervalMs = Number.isFinite(this.acpLongWaitProbeIntervalMs) ? this.acpLongWaitProbeIntervalMs : ACP_LONG_WAIT_PROBE_INTERVAL_MS
    const statusHeartbeatMs = Number.isFinite(this.acpBgStatusHeartbeatMs) ? this.acpBgStatusHeartbeatMs : ACP_BG_STATUS_HEARTBEAT_MS
    const bgShowAfterMs = Number.isFinite(this.acpBgToolShowAfterMs) ? this.acpBgToolShowAfterMs : ACP_BG_TOOL_SHOW_AFTER_MS
    const verifiedHardCapMs = Number.isFinite(this.acpVerifiedBgHardCapMs) ? this.acpVerifiedBgHardCapMs : ACP_VERIFIED_BG_HARD_CAP_MS
    const probeFn = typeof this.probeLivenessFn === 'function' ? this.probeLivenessFn : probeWorkerLiveness
    const markers = new Map()
    const pushBgStatus = (force = false) => {
      const nowWall = Date.now()
      if (!force && nowWall - lastStatusPushAt < statusHeartbeatMs) return
      lastStatusPushAt = nowWall
      if (bgStartedAt === undefined) bgStartedAt = nowWall
      session.push?.({
        type: 'status',
        waitingBg: true,
        bgStartedAt,
        lastProgressAt: lastMeaningfulWallAt,
        lastProgressNote: lastMeaningfulNote,
        livenessVerdict,
        activeChildren,
      })
    }
    let resolveSettled
    const settledPromise = new Promise((resolve) => { resolveSettled = resolve })
    const watch = {
      peer,
      approvals: new Set(),
      toolStates: new Map(),
      signal: attemptSignal,
      closedReceipts: new Set(),
      toolNotes: new Map(),
      cancelledOrPreempted: false,
      settledPromise,
      abortForPreempt() {
        watch.cancelledOrPreempted = true
        session.lastCancelAt = performance.now()
        try { peer.notify('session/cancel', params) } catch {}
        if (!controller.signal.aborted) {
          controller.abort(Object.assign(new Error('The native ACP request was preempted.'), { code: 'ACP_TURN_PREEMPTED' }))
        }
        return settledPromise
      },
      progress(note) {
        const now = performance.now()
        lastProgress = now
        lastRealActivity = now
        lastMeaningfulWallAt = Date.now()
        if (typeof note === 'string' && note.trim() !== '') lastMeaningfulNote = note.trim().slice(0, 120)
        consecutiveStalledProbes = 0
      },
      keepAlive() {
        const now = performance.now()
        if (authoritativeCapMs > 0 && now - lastRealActivity >= authoritativeCapMs) return
        lastProgress = now
      },
      change(kind, value) {
        if (value === undefined || markers.get(kind) === value) return
        markers.set(kind, value)
        this.progress()
      },
    }
    session.acpPromptWatch = watch
    const runLivenessCheck = () => {
      if (probeInFlight || attemptSignal.aborted) return
      probeInFlight = true
      lastLivenessProbeAt = performance.now()
      void Promise.resolve(probeFn({
        rootPid: this.child?.pid,
        expectedParentPid: process.pid,
        rootSpawnedAtMs: this.childSpawnedAtMs,
        prevSample: lastLivenessSample,
      })).then((sample) => {
        if (attemptSignal.aborted || session.acpPromptWatch !== watch || !sample) return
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
      if (watch.approvals.size > 0 || isHostBusy?.()) {
        watch.progress()
        return
      }
      const activeToolEntries = [...watch.toolStates.entries()].filter(([, status]) => status === 'pending' || status === 'in_progress')
      const hasActiveTool = activeToolEntries.length > 0
      if (hasActiveTool) {
        lastProgress = now
        const silentMs = now - lastRealActivity
        if (silentMs >= bgShowAfterMs) {
          if (!lastMeaningfulNote) {
            const firstId = activeToolEntries.at(-1)?.[0]
            lastMeaningfulNote = firstId ? (watch.toolNotes.get(firstId) ?? '') : ''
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
            ? `Native ACP tool stalled past limit (${Math.round(silentMs / 1000)}s) with 0 active child processes.`
            : 'Native ACP tool stayed active with no progress past the absolute idle limit. Inspect the original turn before submitting it again.'),
          { code: consecutiveStalledProbes >= 2 ? 'EXECUTION_STALLED_TIMEOUT' : 'ACP_PROGRESS_TIMEOUT' },
        )
        try { peer.notify('session/cancel', params) } catch {}
        controller.abort(error)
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
      // 只确认宿主等待超时，原生终态未知，所以不触发输入重放。
      const isConfirmedStall = consecutiveStalledProbes >= 1
      const error = Object.assign(
        new Error(isConfirmedStall
          ? `No native ACP progress was observed for ${Math.round(idleSilentMs / 1000)}s and liveness probe confirmed 0 active child processes.`
          : 'No native ACP progress was observed within the idle deadline. Inspect the original turn before submitting it again.'),
        { code: isConfirmedStall ? 'EXECUTION_STALLED_TIMEOUT' : 'ACP_PROGRESS_TIMEOUT' },
      )
      try { peer.notify('session/cancel', params) } catch {}
      controller.abort(error)
    }, tickMs)
    timer.unref?.()
    try {
      return await peer.request('session/prompt', { ...params, prompt }, { signal: attemptSignal, timeout: 0, onReply })
    } finally {
      clearInterval(timer)
      if (bgStartedAt !== undefined) session.push?.({ type: 'status', waitingBg: false })
      if (session.acpPromptWatch === watch) session.acpPromptWatch = undefined
      resolveSettled?.()
    }
  }

  async prompt(session, blocks, { signal, effort, turnId, terminalOwner, terminalBusy, acpHostBusy, miniMaxQuestion } = {}) {
    if (session.zcodeManualCompaction) {
      throw Object.assign(new Error('The preceding ZCode compaction is not confirmed. Review the original conversation before submitting new work.'), { code: 'NATIVE_COMPACTION_UNCONFIRMED' })
    }
    if (this.route === 'local-opencode' || this.engine.nativeZcode || this.engine.nativeMiniMax) {
      const owner = this.openCodeOwnerOf(session)
      owner.openCodeProject?.check()
      if (owner.openCodeMcp?.closed) throw Object.assign(new Error('The owned OpenCode MCP scope has closed; no model prompt was submitted.'), { code: 'LOCAL_AGENT_MCP_SCOPE_CLOSED' })
      if (owner !== this) return owner.prompt(session, blocks, { signal, effort, turnId, terminalOwner, terminalBusy, acpHostBusy, miniMaxQuestion })
    }
    if (session.cursorOwner && session.cursorOwner !== this) return session.cursorOwner.prompt(session, blocks, { signal, effort, turnId, acpHostBusy })
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.prompt(session, blocks, { signal, effort, turnId, terminalOwner, terminalBusy, acpHostBusy, miniMaxQuestion })

    if (this.engine.nativeZcode && session.zcodeCatalogueVerified !== true) {
      throw Object.assign(new Error('ZCode did not retrieve this session’s DS Bot tool catalogue. No model prompt or tool call was sent. The original native session is retained; reconnect it before submitting new work.'), { code: 'LOCAL_AGENT_TOOL_CATALOGUE_UNAVAILABLE' })
    }
    if (this.engine.nativeZcode) {
      if (!session.nativePermission) {
        throw Object.assign(new Error('ZCode permission changed without host confirmation; no model prompt was submitted.'), { code: 'LOCAL_AGENT_PERMISSION' })
      }
      if (configOptionsOf(session.configOptions ?? [], 'mode')?.currentValue !== session.nativePermission.mode) {
        await this.setOption(session, 'mode', session.nativePermission.mode)
      }
      if (configOptionsOf(session.configOptions ?? [], 'mode')?.currentValue !== session.nativePermission.mode) {
        throw Object.assign(new Error('ZCode permission changed without host confirmation; no model prompt was submitted.'), { code: 'LOCAL_AGENT_PERMISSION' })
      }
    }

    if (this.route === 'local-cursor-cli') {
      if (!this.cursorPolicy) throw Object.assign(new Error('Cursor has no bound session permission policy.'), { code: 'LOCAL_AGENT_PERMISSION' })
      if (session.activePrompt !== undefined) throw Object.assign(new Error('The previous native Cursor turn has not ended.'), { code: 'LOCAL_AGENT_BUSY' })
      session.activePrompt = turnId
      session.running = true
      const nativeSessionId = session.acpSessionId
      try {
        await this.cursorPolicy.refresh()
        const peer = await this.ensure()
        await applyCursorSelection(this, session, effort)
        const verifyCompletion = await ensureCursorOpening(this, session, peer, signal)
        signal?.throwIfAborted()
        const cursorStreamRetriable = /(?:^|\r?\n)[ \t]*Error:\s*RetriableError:\s*\[(?:aborted|canceled|cancelled|unavailable)\][^\r\n]*\s*$/i
        const initialPrompt = blocks.map(block => acpInputOf(block, this.caps.image))
        const continuationPrompt = [{
          type: 'text',
          text: '[DS Bot transport recovery] Your previous response stream was cut off mid-turn by a transient network reset (RetriableError). Continue from the current session state without repeating already-completed tool calls, and output your complete final response.',
        }]
        let nextPrompt = initialPrompt
        let result
        let nativeToolOutcome
        const cursorDelayMs = typeof this.cursorRetryDelayMs === 'number' ? this.cursorRetryDelayMs : 1_800
        // 流内错误与请求拒绝共用退避校验，不能对新绑定发送旧输入。
        const waitForRetry = async () => {
          const count = session.cursorTurnToolCount
          const chunks = session.cursorAnswerChunks
          const length = chunks.length
          const valid = () => !signal?.aborted && this.peer === peer && (!this.child || this.child.exitCode === null)
            && !session.dead && session.activePrompt === turnId && session.acpSessionId === nativeSessionId
            && this.sessions.get(session.dshSessionId) === session
            && !hasUnsettledTools(session) && !acpHostBusy?.() && !session.nativePermissions?.size
            && session.cursorTurnToolCount === count && session.cursorAnswerChunks === chunks && chunks.length === length
          if (!valid()) return false
          await waitRetryDelay(cursorDelayMs, signal)
          signal?.throwIfAborted()
          return valid()
        }
        for (let cursorAttempt = 0; cursorAttempt < 2; cursorAttempt += 1) {
          session.cursorAnswerChunks = []
          session.cursorTurnToolCount = 0
          this.cursorPolicy.beginPrompt(nativeSessionId, turnId)
          try {
            result = await this.requestPrompt(peer, session, nextPrompt, { isHostBusy: acpHostBusy })
          } catch (error) {
            nativeToolOutcome = this.cursorPolicy.finishPrompt(nativeSessionId, turnId)
            const partialText = session.cursorAnswerChunks.join('').trim()
            const hadProgress = (session.cursorTurnToolCount ?? 0) > 0 || partialText !== ''
            if (cursorAttempt === 0 && isRetriableCursorTransportError(error) && await waitForRetry()) {
              nextPrompt = hadProgress ? continuationPrompt : initialPrompt
              continue
            }
            throw error
          }
          const joinedCursorText = session.cursorAnswerChunks.join('')
          const streamErr = result?.stopReason !== 'cancelled' && !signal?.aborted
            ? cursorStreamRetriable.exec(joinedCursorText)
            : null
          if (streamErr) {
            nativeToolOutcome = this.cursorPolicy.finishPrompt(nativeSessionId, turnId)
            const reviewCode = contentReviewCode({ message: streamErr[0] })
            if (reviewCode) throw Object.assign(new Error('The upstream service blocked this response during content review.'), { code: reviewCode })
            const cleanPrefix = joinedCursorText.slice(0, streamErr.index).trim()
            const hadProgress = (session.cursorTurnToolCount ?? 0) > 0 || cleanPrefix !== ''
            if (cursorAttempt === 0 && await waitForRetry()) {
              nextPrompt = hadProgress ? continuationPrompt : initialPrompt
              continue
            }
            throw Object.assign(new Error(streamErr[0].trim()), { code: 'LOCAL_AGENT_ERROR' })
          }
          if (result?.stopReason !== 'cancelled' && !signal?.aborted) {
            if (verifyCompletion) await verifyCompletion()
            if (session.cursorAnswerChunks.length) session.push({ type: 'text', turnId, text: joinedCursorText })
          }
          nativeToolOutcome = this.cursorPolicy.finishPrompt(nativeSessionId, turnId)
          break
        }
        session.push({
          type: 'done',
          turnId,
          reason: result?.stopReason ?? 'end_turn',
          ...(usageOf(result?.usage) ? { usage: usageOf(result.usage) } : {}),
          ...(nativeToolOutcome ? { nativeToolOutcome } : {}),
        })
      } catch (error) {
        session.push({ type: 'error', turnId, error })
      } finally {
        this.cursorPolicy.cancelPrompt(nativeSessionId, turnId)
        if (session.activePrompt === turnId) {
          session.cursorAnswerChunks = undefined
          session.cursorTurnToolCount = undefined
          session.activePrompt = undefined
          session.running = false
        }
      }
      return
    }

    if (this.route === 'local-opencode') {
      if (session.openCodePrompt !== undefined) throw Object.assign(new Error('The previous owned OpenCode prompt is still active.'), { code: 'LOCAL_AGENT_BUSY' })
      const token = session.openCodePrompt = Symbol('opencode-terminal')
      session.openCodeAnswerChunks = []
      session.running = true
      const review = createNativeTerminalReview({
        route: this.route,
        nativeSessionId: session.acpSessionId,
        owner: terminalOwner,
        isBusy: () => terminalBusy?.() !== false || session.nativePermissions?.size > 0
          || [...session.toolCalls.values()].some(call => !['completed', 'failed', 'cancelled'].includes(call.status)),
        emit: nativeTerminalReview => session.push({ type: 'activity', nativeTerminalReview }),
      })
      session.nativeTerminalReview = review
      try {
        const peer = await this.ensure()
        const { beginOpenCodeTerminal, openCodeDatabase, waitForOpenCodeText } = await import('./opencode-terminal.js')
        const verify = () => {
          signal?.throwIfAborted()
          if (session.openCodePrompt !== token || session.dead || this.peer !== peer || !this.child || this.child.exitCode !== null) {
            throw Object.assign(new Error('The original OpenCode process or prompt owner changed.'), { code: 'LOCAL_AGENT_NATIVE_TEXT_UNVERIFIED' })
          }
          this.openCodeOwnerOf(session)
          this.openCodeProject.check()
        }
        const terminal = this.caps?.agentVersion === '1.18.30'
          ? beginOpenCodeTerminal({
            database: openCodeDatabase(this.nativeEnvironment),
            sessionId: session.acpSessionId,
            cwd: this.openCodeWorkspace,
            caps: this.caps,
            verify,
          })
          : undefined
        const prompt = blocks.map(block => acpInputOf(block, this.caps.image))
        const reply = this.requestPrompt(peer, session, prompt, { signal, isHostBusy: acpHostBusy })
          .then(result => ({ result }))
        const watcher = new AbortController()
        let settled
        try {
          if (terminal && terminalOwner?.textReadback === true && terminalOwner.contextKey === session.dshSessionId
              && [terminalOwner.originalInputId, terminalOwner.inputTurnId].every(value => typeof value === 'string' && value)
              && this.openCodeParent?.openCodeDrivers.get(session.dshSessionId) === this
              && prompt.length === 1 && prompt[0].type === 'text' && prompt[0].text.trim()) {
            const readSignal = signal ? AbortSignal.any([signal, watcher.signal]) : watcher.signal
            const isBusy = () => terminalBusy?.() !== false || session.nativePermissions?.size > 0
              || [...session.toolCalls.values()].some(call => !['completed', 'failed', 'cancelled'].includes(call.status))
            const native = waitForOpenCodeText({ terminal, expected: prompt[0].text, signal: readSignal, isBusy })
              .then(final => (final ? { final } : reply), () => reply)
            settled = await Promise.race([reply, native])
            if (settled.final) {
              verify()
              if (isBusy()) settled = await reply
            }
          } else settled = await reply
        } finally { watcher.abort() }
        if (settled.final) {
          verify()
          if (this.openCodeParent.openCodeDrivers.get(session.dshSessionId) !== this
              || this.openCodeParent.sessions.get(session.dshSessionId) !== session) {
            throw Object.assign(new Error('The active OpenCode driver changed during terminal readback.'), { code: 'LOCAL_AGENT_NATIVE_TEXT_UNVERIFIED' })
          }
          review?.finish('transport-unconfirmed')
          session.dead = true
          await this.openCodeParent.forget(session.dshSessionId)
          signal?.throwIfAborted()
          session.push({
            type: 'text',
            text: settled.final.text,
            nativeCanonicalText: { ...settled.final.proof, delivery: 'durable-native-text-before-acp-reply' },
          })
          session.push({ type: 'done', reason: 'end_turn' })
        } else {
          const { result } = settled
          review?.finish('confirmed')
          if (result?.stopReason !== 'cancelled' && !signal?.aborted) {
            if (terminal) {
              const final = terminal.finish()
              if (final.text) session.push({ type: 'text', text: final.text, nativeCanonicalText: final.proof })
            } else {
              const streamed = session.openCodeAnswerChunks.join('')
              if (streamed) session.push({ type: 'text', text: streamed })
            }
          }
          session.push({ type: 'done', reason: result?.stopReason ?? 'end_turn', ...(usageOf(result?.usage) ? { usage: usageOf(result.usage) } : {}) })
        }
      } catch (error) {
        review?.finish(signal?.aborted ? 'interrupted' : Number.isInteger(error?.code) ? 'protocol-error' : 'transport-unconfirmed')
        session.push({ type: 'error', error })
      } finally {
        session.running = false
        if (session.nativeTerminalReview === review) session.nativeTerminalReview = undefined
        if (session.openCodePrompt === token) { session.openCodePrompt = undefined; session.openCodeAnswerChunks = undefined }
      }
      return
    }

    if (!this.isStrictManagedRoute()) {
      await this.waitForPrompt(session, signal)
      signal?.throwIfAborted()
    }

    const peer = await this.ensure()
    if (this.engine.nativeZcode && effort !== undefined) {
      const configured = zcodeReasoning(session.configOptions)
      if (!configured?.efforts.some(option => option.id === effort)) {
        throw Object.assign(new Error('The active ZCode model no longer advertises the selected thinking level.'), { code: 'LOCAL_AGENT_MODEL' })
      }
      if (configOptionsOf(session.configOptions ?? [], 'thought_level')?.currentValue !== effort) {
        await this.setOption(session, 'thought_level', effort).catch(() => {
          throw Object.assign(new Error('ZCode did not apply the selected thinking level; no model prompt was submitted.'), { code: 'LOCAL_AGENT_MODEL' })
        })
      }
      session.zcodeEffortApplied = true
    } else if (this.engine.nativeZcode && session.zcodeEffortApplied) {
      await peer.request('session/setThoughtLevel', { sessionId: session.acpSessionId }, { timeout: 90_000 })
      session.zcodeEffortApplied = false
    } else if (this.engine.nativeMiniMax && effort !== undefined) {
      // v18.13：原生 MiniMax 同样按 DS Bot UI 选定的思考强度下发 thought_level，不再依赖外部桥接硬编码覆写。
      const thoughtOpt = configOptionsOf(session.configOptions ?? [], 'thought_level')
      const matched = thoughtOpt?.options?.find(option => String(option.value ?? option.id ?? '') === effort)
      if (thoughtOpt !== undefined && matched !== undefined && thoughtOpt.currentValue !== effort) {
        const applied = await this.setOption(session, 'thought_level', effort).then(() => true, () => false)
        if (applied) {
          session.effort = effort !== session.defaultEffort ? effort : undefined
          this.setSessionEffort(session.acpSessionId, session.effort)
          session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: session.effort })
        }
      }
    } else if (!this.isStrictManagedRoute() && (configOptionsOf(session.configOptions ?? [], 'thought_level') !== undefined || session.defaultEffort !== undefined || session.effort !== undefined)) {
      const current = session.effort ?? session.defaultEffort
      const target = effort ?? session.defaultEffort
      if (target !== undefined && target !== current) {
        const applied = await this.setOption(session, 'thought_level', target).then(() => true, () => false)
        if (applied) {
          session.effort = effort !== undefined && effort !== session.defaultEffort ? effort : undefined
          this.setSessionEffort(session.acpSessionId, session.effort)
          session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: session.effort })
        }
      } else if (effort === undefined && session.effort !== undefined) {
        session.effort = undefined
        this.setSessionEffort(session.acpSessionId, undefined)
        session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: undefined })
      }
    }

    signal?.throwIfAborted()
    let miniMaxPrompt, admittedPlan, miniMaxInput
    const miniMaxMode = this.engine.nativeMiniMax ? this.miniMaxModeOf(session, peer) : undefined
    if (this.ownsMiniMaxFormTransport() && (session.miniMaxPrompt !== undefined || miniMaxMode?.request)) {
      throw miniMaxQuestionFailure('LOCAL_AGENT_BUSY', 'The previous MiniMax prompt or mode request is still active.')
    }
    if (this.engine.nativeMiniMax && miniMaxQuestion?.readOnly) {
      if (!miniMaxMode || this.openCodeParent?.sessions.get(this.openCodeContext) !== session
          || session.miniMaxPromptUnconfirmed) throw miniMaxUnconfirmedPlan()
      if (miniMaxMode.status !== 'confirmed' || miniMaxMode.current !== 'plan') {
        if (!miniMaxMode.pendingPlan || !ordinaryMiniMaxPlanPrompt(blocks)) throw miniMaxUnconfirmedPlan()
        admittedPlan = miniMaxMode.pendingPlan
      }
    } else if (miniMaxMode?.pendingPlan) {
      throw miniMaxUnconfirmedPlan()
    }
    if (this.ownsMiniMaxFormTransport()) {
      miniMaxInput = blocks.map(block => acpInputOf(block, this.caps.image))
      if (admittedPlan) {
        miniMaxMode.pendingPlan = undefined
        miniMaxMode.status = 'submitted'
      }
      miniMaxPrompt = session.miniMaxPrompt = { signal, readOnly: miniMaxQuestion?.readOnly === true, ask: miniMaxQuestion?.ask }
      const grant = miniMaxQuestion?.completionOwner && this.caps.agentVersion === '0.7.8' && this.miniMaxReadback?.()
      if (grant && grant === this.miniMaxReadbackLaunch) {
        miniMaxPrompt.trace = { grant, peerEpoch: this.miniMaxPeerEpoch, messages: new Map(), bytes: 0, acceptedForms: 0 }
      }
      session.miniMaxPromptUnconfirmed = true
    }

    const finishMiniMaxQuestion = () => {
      const pending = miniMaxPrompt?.pending
      if (pending) {
        miniMaxPrompt.failure ??= miniMaxQuestionFailure('MINIMAX_QUESTION_INTERRUPTED',
          'MiniMax ended this request while its question was still open. No answer was submitted.')
        pending.controller.abort()
      }
      return signal?.aborted ? undefined : miniMaxPrompt?.failure
    }

    const review = createNativeTerminalReview({
      route: this.route,
      nativeSessionId: session.acpSessionId,
      owner: terminalOwner,
      isBusy: () => terminalBusy?.() !== false || session.nativePermissions?.size > 0
        || [...session.toolCalls.values()].some(call => !['completed', 'failed', 'cancelled'].includes(call.status)),
      emit: nativeTerminalReview => session.push({ type: 'activity', nativeTerminalReview }),
    })
    session.nativeTerminalReview = review

    const turn = !this.isStrictManagedRoute() ? (session.promptTurn = { cancelled: false, controller: new AbortController() }) : undefined
    const onAbort = turn ? () => { turn.cancelled = true } : undefined
    if (onAbort) signal?.addEventListener('abort', onAbort, { once: true })
    session.running = true

    const promptPayload = miniMaxInput ?? blocks.map(block => acpInputOf(block, this.caps.image || !this.isStrictManagedRoute()))
    const requestSignal = turn ? turn.controller.signal : signal
    const isMiniMax = this.engine.nativeMiniMax === true || this.caps?.agentName === 'minimax-code' || /minimax/i.test(String(this.route ?? ''))
    const isZcode = this.engine.nativeZcode === true || this.caps?.agentName === 'zcode-acp-server' || /zcode/i.test(String(this.route ?? ''))
    const acpProgress = session.acpAttemptProgress = { textChars: 0, toolEvents: 0, hostToolCalls: 0, acceptanceUncertain: false }
    const acpUsage = session.acpAttemptUsage = { emitted: false, latestUsage: undefined }
    const runPrompt = async () => {
      let currentPayload = promptPayload
      for (let attempt = 0; ; attempt += 1) {
        let rejectedByNative = false
        const nativeSessionId = session.acpSessionId
        try {
          return await this.requestPrompt(peer, session, currentPayload, {
            signal: requestSignal,
            isHostBusy: () => Boolean(miniMaxPrompt?.pending) || acpHostBusy?.(),
            onReply: (_id, ok) => { rejectedByNative = !ok },
          })
        } catch (error) {
          if (error?.code === 'ACP_PROGRESS_TIMEOUT' || error?.code === 'ACP_TURN_PREEMPTED') throw error
          const hadProgress = acpProgress.toolEvents > 0 || acpProgress.textChars > 0
          let retryDelays = null
          const miniMaxBusy = isMiniMax && isMiniMaxTransientBusyError(error)
          const zcodeBusy = isZcode && isZcodeTransientBusyError(error)
          const isExplicitBusyCode = error?.code === 'ACP_SESSION_BUSY'
          // 通用端只接受可核对的明确拒收，不能凭传输层错误推断本次未写入。
          const genericBusy = !isMiniMax && !isZcode && isExplicitBusyCode && isMiniMaxTransientBusyError(error)
          const busy = miniMaxBusy || zcodeBusy || genericBusy
          const detail = extractAcpErrorDetail(error)
          if (!busy && (error?.code === 'ACP_SESSION_BUSY' || MINIMAX_BUSY_RE.test(detail) || (isZcode && ZCODE_BUSY_RE.test(detail)))) throw error
          // 上一轮刚被 steer/cancel 中断后的短暂窗口内，服务端明确同步拒绝新 prompt（或本地忙锁尚未退场），
          // 期间到达的 session/update 通知属于旧 Turn 残影，只要宿主侧未为本轮派发工具，就应允许退避重试。
          const refusedBeforeAdmission = rejectedByNative || (isExplicitBusyCode && error.beforeNativeWrite === true)
          const recentCancelRefusal = busy && refusedBeforeAdmission && !genericBusy
            && (isExplicitBusyCode || EXPLICIT_ACTIVE_TURN_REFUSAL_RE.test(detail) || (zcodeBusy && ZCODE_BUSY_RE.test(detail)))
            && Number.isFinite(session.lastCancelAt) && performance.now() - session.lastCancelAt <= 60_000
            && acpProgress.hostToolCalls === 0 && !acpHostBusy?.()
          const zeroProgressLocalBusy = busy && isExplicitBusyCode && refusedBeforeAdmission
            && !hadProgress && !acpProgress.acceptanceUncertain
            && acpProgress.hostToolCalls === 0 && !acpHostBusy?.()
          if (busy) {
            // 同一 RPC 明确拒绝接纳或发前命中本地会话忙锁且未观察到本轮行为时，历史工具状态不阻挡退避。
            if (!recentCancelRefusal && !zeroProgressLocalBusy && (!rejectedByNative || hadProgress || acpProgress.acceptanceUncertain || acpHostBusy?.())) throw error
            if (zcodeBusy) {
              retryDelays = Array.isArray(this.zcodeBusyRetryDelaysMs)
                ? this.zcodeBusyRetryDelaysMs
                : (Array.isArray(this.acpRetryDelaysMs) ? this.acpRetryDelaysMs : ZCODE_BUSY_RETRY_DELAYS_MS)
            } else {
              retryDelays = Array.isArray(this.miniMaxBusyRetryDelaysMs)
                ? this.miniMaxBusyRetryDelaysMs
                : (Array.isArray(this.acpRetryDelaysMs) ? this.acpRetryDelaysMs : MINIMAX_BUSY_RETRY_DELAYS_MS)
            }
          } else if (isMiniMax) {
            if (/managed\s+OAuth\s+bearer\s+is\s+not\s+synced/i.test(detail) &&
                (!rejectedByNative || hadProgress || acpProgress.acceptanceUncertain || acpProgress.hostToolCalls || acpHostBusy?.())) throw error
            if (isRetriableMiniMaxTransportError(error)) {
              retryDelays = Array.isArray(this.acpRetryDelaysMs)
                ? this.acpRetryDelaysMs
                : (Array.isArray(this.miniMaxRetryDelaysMs) ? this.miniMaxRetryDelaysMs : MINIMAX_TRANSIENT_RETRY_DELAYS_MS)
            }
          } else if (isZcode && isRetriableZcodeTransportError(error)) {
            retryDelays = Array.isArray(this.acpRetryDelaysMs)
              ? this.acpRetryDelaysMs
              : (Array.isArray(this.zcodeRetryDelaysMs) ? this.zcodeRetryDelaysMs : ZCODE_TRANSIENT_RETRY_DELAYS_MS)
          }
          // 传输错误不保证原请求未被接收。退避前后都要核对同一回合、原生会话及在途工具。
          const originalAttempt = () => session.acpSessionId === nativeSessionId
            && session.acpAttemptProgress === acpProgress
            && (!turn || session.promptTurn === turn)
            && this.sessions.get(session.dshSessionId) === session
          const { textChars, toolEvents, hostToolCalls, acceptanceUncertain } = acpProgress
          const transportReady = () => !hasUnsettledTools(session) && !acpHostBusy?.()
            && !session.nativePermissions?.size
            && (hadProgress || (!acceptanceUncertain && !hostToolCalls))
            && acpProgress.textChars === textChars && acpProgress.toolEvents === toolEvents
            && acpProgress.hostToolCalls === hostToolCalls && acpProgress.acceptanceUncertain === acceptanceUncertain
          const canRetry = retryDelays !== null
            && attempt < retryDelays.length
            && !signal?.aborted
            && !requestSignal?.aborted
            && !turn?.cancelled
            && !session.dead
            && this.peer === peer
            && (!this.child || this.child.exitCode === null)
            && originalAttempt() && (busy || transportReady())
            && !admittedPlan
            && !miniMaxPrompt?.pending
            && !miniMaxPrompt?.answer
            && !miniMaxPrompt?.failure
          if (!canRetry) throw error
          if (miniMaxPrompt?.trace) miniMaxPrompt.trace.promptRPC = undefined
          await waitRetryDelay(retryDelays[attempt], requestSignal ?? signal)
          if (signal?.aborted || requestSignal?.aborted || turn?.cancelled || session.dead
              || this.peer !== peer || (this.child && this.child.exitCode !== null)
              || !originalAttempt() || miniMaxPrompt?.pending || miniMaxPrompt?.answer || miniMaxPrompt?.failure
              || (busy ? ((!recentCancelRefusal && (acpProgress.acceptanceUncertain || acpProgress.toolEvents > 0))
                || acpProgress.hostToolCalls > 0 || acpHostBusy?.()) : !transportReady())) {
            throw error
          }
          if (recentCancelRefusal) {
            acpProgress.textChars = 0
            acpProgress.toolEvents = 0
            acpProgress.acceptanceUncertain = false
          } else if (hadProgress) {
            currentPayload = [{ type: 'text', text: MINIMAX_TRANSPORT_RECOVERY_PROMPT }]
          }
        }
      }
    }
    const reply = runPrompt()
    if (turn) session.pendingPrompt = reply

    const handled = reply.then(
      async (result) => {
        if (turn?.cancelled) return
        if (miniMaxPrompt && session.miniMaxPrompt === miniMaxPrompt && typeof result?.stopReason === 'string') {
          session.miniMaxPromptUnconfirmed = false
        }
        if (admittedPlan && session.miniMaxPromptUnconfirmed) {
          miniMaxPrompt.failure ??= miniMaxQuestionFailure('LOCAL_AGENT_PERMISSION',
            'MiniMax did not confirm the submitted Plan Mode turn. The original request requires review.')
        }
        const answer = miniMaxPrompt?.answer
        const cancelled = ['cancelled', 'aborted'].includes(result?.stopReason)
        const owner = miniMaxQuestion?.completionOwner
        const expectedPeerEpoch = miniMaxPrompt?.trace ? miniMaxPrompt.trace.peerEpoch : answer?.peerEpoch
        const current = () => !!owner && !signal?.aborted && !session.dead && this.peer === peer
          && session.acpSessionId === answer?.sessionId && answer?.peer === peer
          && session.miniMaxPrompt === miniMaxPrompt && expectedPeerEpoch === this.miniMaxPeerEpoch
          && this.openCodeParent?.openCodeDrivers.get(this.openCodeContext) === this
          && this.openCodeParent?.sessions.get(this.openCodeContext) === session
          && this.nativeProjectMeta?.hostSessionId === owner.hostPart && owner.current() === true
        const verified = answer && !cancelled && !miniMaxPrompt.failure && !miniMaxPrompt.pending && (
          miniMaxPrompt?.trace
            ? await confirmManagedMiniMaxQuestion(this.miniMaxReadback, {
              root: this.minimaxScopeRoot,
              directory: this.openCodeWorkspace,
              contextKey: this.openCodeContext,
              agentName: this.caps.agentName,
              version: this.caps.agentVersion,
              peerEpoch: this.miniMaxPeerEpoch,
              owner,
              nativeSID: session.acpSessionId,
              trace: miniMaxPrompt.trace,
              result,
              answer,
              current,
              signal,
            })
            : (answer.written === true
              && typeof result?.stopReason === 'string'
              && ((answer.postAnswerTextChars ?? 0) > 0 || (answer.postAnswerToolEvents ?? 0) > 0)
              && current())
        )
        if (answer && (signal?.aborted || cancelled)) {
          finishMiniMaxQuestion()
          review?.finish('interrupted')
          session.push({ type: 'done', reason: 'cancelled' })
          return
        }
        if (answer && (!verified || !current()) && !cancelled && !miniMaxPrompt.failure && !miniMaxPrompt.pending) {
          const failure = miniMaxQuestionFailure('MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED',
            answer.written
              ? 'MiniMax ended the turn without a verified new reply after your choice. The original request and any earlier text are retained.'
              : 'MiniMax ended the turn without confirming that your choice was sent. The original request and any earlier text are retained.')
          if (this.peer === peer && answer.peer === peer && session.miniMaxPrompt === miniMaxPrompt
              && answer.sessionId === session.acpSessionId && !session.dead && !signal?.aborted) {
            failure[Symbol.for('dsbot.retain-minimax-question-output')] = session.acpSessionId
          }
          miniMaxPrompt.failure = failure
        }
        if (miniMaxPrompt?.declinedUnsupportedReason && !miniMaxPrompt.failure && !cancelled && (acpProgress?.textChars ?? 0) === 0) {
          miniMaxPrompt.failure = miniMaxQuestionFailure('MINIMAX_QUESTION_UNAVAILABLE',
            miniMaxPrompt.declinedUnsupportedReason + ' No answer was submitted. This request remains unfinished.')
        }
        const failure = finishMiniMaxQuestion() ?? (isZcode && !cancelled && !signal?.aborted ? zcodeResultError(result) : undefined)
        review?.finish(failure ? 'protocol-error' : 'confirmed')
        // M-3：若终态 result.usage 缺失但本轮曾收到结构化 usage_update，则幂等补发一次兜底 usage，防止 MiniMax/ZCode 漏记账
        const resolvedUsage = usageOf(result?.usage) ?? (!acpUsage.emitted ? acpUsage.latestUsage : undefined)
        if (resolvedUsage) acpUsage.emitted = true
        session.push(failure
          ? { type: 'error', error: failure }
          : { type: 'done', reason: result?.stopReason ?? 'end_turn', ...(resolvedUsage ? { usage: resolvedUsage } : {}) })
        if (!failure && !cancelled) session.lastCancelAt = undefined
      },
      (error) => {
        if (turn?.cancelled) return
        review?.finish(signal?.aborted ? 'interrupted' : Number.isInteger(error?.code) ? 'protocol-error' : 'transport-unconfirmed')
        const settledDshPrompt = !signal?.aborted && this.caps?.agentName === 'deepseek-harness-acp'
          && session.managedDshPermission?.nativeId === session.acpSessionId
          && error?.code === -32603 && /^Internal error: turn failed: /i.test(error.message)
        session.push({
          type: 'error',
          error: finishMiniMaxQuestion() ?? error,
          ...(settledDshPrompt ? { dshSettledError: { nativeId: session.acpSessionId } } : {}),
        })
      },
    ).finally(() => {
      if (!turn || session.promptTurn === turn) {
        session.running = false
        if (turn && session.promptTurn === turn) session.promptTurn = undefined
      }
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      if (session.nativeTerminalReview === review) session.nativeTerminalReview = undefined
      if (admittedPlan && miniMaxMode.status === 'submitted') miniMaxMode.status = 'unknown'
      if (miniMaxPrompt && session.miniMaxPrompt === miniMaxPrompt) session.miniMaxPrompt = undefined
      if (session.acpAttemptProgress === acpProgress) session.acpAttemptProgress = undefined
      if (session.acpAttemptUsage === acpUsage) session.acpAttemptUsage = undefined
    })

    return handled
  }

  compact(session) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.compact(session)
    const listed = this.commands.get(session.acpSessionId) ?? [...this.commands.values()].at(-1) ?? []
    if (!listed.includes('compact')) return false
    this.prompt(session, [{ type: 'text', text: '/compact' }], {}).catch(() => {})
    return true
  }

  async closeSession(session) {
    if (this.engine.cwdPerProcess) {
      const worker = this.workerOf(session)
      if (worker === undefined) return
      await worker.closeSession(session)
      const retired = this.uncommitSession(worker, session.dshSessionId, { expectedSession: session })
      if (retired !== undefined) await retired.close().catch(() => {})
      return
    }
    if (session?.acpSessionId === undefined) return
    this.commands.delete(session.acpSessionId)
    this.sessionEfforts.delete(session.acpSessionId)
    if (this.caps.close) await this.peer?.request('session/close', { sessionId: session.acpSessionId }, { timeout: 15_000 }).catch(() => {})
  }

  cancel(session) {
    if (this.route === 'local-opencode' || this.engine.nativeZcode || this.engine.nativeMiniMax) {
      if (session?.openCodeOwner && session.openCodeOwner.peer === undefined) return
      const owner = this.openCodeOwnerOf(session)
      if (owner !== this) return owner.cancel(session)
    }
    if (session.cursorOwner && session.cursorOwner !== this) return session.cursorOwner.cancel(session)
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) { worker.cancel(session); return }
    if (session.promptTurn !== undefined) session.promptTurn.cancelled = true
    if (session.acpPromptWatch !== undefined) session.acpPromptWatch.cancelledOrPreempted = true
    session.lastCancelAt = performance.now()
    this.peer?.notify('session/cancel', { sessionId: session.acpSessionId })
  }

  async forget(dshSessionId, { unload = true } = {}) {
    if (this.engine.cwdPerProcess) {
      const pending = this.pendingOpens.get(dshSessionId)
      if (pending !== undefined) {
        for (const token of pending) token.forgotten = true
      }
      const worker = this.sessionWorkers.get(dshSessionId)
      if (worker === undefined) return
      const retired = this.uncommitSession(worker, dshSessionId, { forget: true })
      if (retired !== undefined) void retired.close().catch(() => {})
      return
    }
    const openCodeOwner = this.openCodeDrivers.get(dshSessionId)
    if (openCodeOwner) {
      this.openCodeDrivers.delete(dshSessionId)
      this.sessions.delete(dshSessionId)
      return openCodeOwner.close()
    }
    const owner = this.cursorDrivers.get(dshSessionId)
    if (owner) {
      this.cursorDrivers.delete(dshSessionId)
      await owner.close().catch(() => {})
    }
    const session = this.sessions.get(dshSessionId)
    this.sessions.delete(dshSessionId)
    if (unload && this.caps?.agentName === 'deepseek-harness-acp' && session?.acpSessionId && this.peer) {
      const release = { peer: this.peer, nativeSessionId: session.acpSessionId }
      this.dshReleases ??= new Map()
      this.dshReleases.set(dshSessionId, release)
      release.done = (async () => {
        try {
          if (!this.caps.sessionClose) throw new Error('The native DSH peer did not advertise session/close.')
          await release.peer.request('session/close', { sessionId: release.nativeSessionId }, { timeout: 30_000 })
        } catch (error) { release.error = error }
      })()
      await release.done
      if (!release.error && this.dshReleases.get(dshSessionId) === release) this.dshReleases.delete(dshSessionId)
    } else if (unload && session?.acpSessionId && this.peer && (this.caps?.close || this.caps?.sessionClose)) {
      await this.closeSession(session).catch(() => {})
    }
  }

  async close() {
    for (const pending of this.pendingOpens.values()) {
      for (const token of pending) token.forgotten = true
    }
    this.pendingOpens.clear()
    const toClose = new Set(this.probeWorkers)
    this.probeWorkers.clear()
    for (const worker of [...this.workers.values()]) {
      this.detachWorker(worker)
      toClose.add(worker)
    }
    this.workers.clear()
    this.sessionWorkers.clear()
    await Promise.all([...toClose].map(worker => worker.close().catch(() => {})))
    await Promise.all([...this.openCodeDrivers.values()].map(owner => owner.close()))
    this.openCodeDrivers.clear()
    await Promise.all([...this.cursorDrivers.values()].map(owner => owner.close()))
    this.cursorDrivers.clear()
    for (const session of this.sessions.values()) session.miniMaxPrompt?.pending?.controller.abort()
    const child = this.child
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    terminateChild(child)
    if (this.openCodeProject) { this.openCodeProject.close(); this.openCodeProject = undefined }
    if (this.engine.nativeMiniMax && this.nativeProjectMeta?.purpose === 'session') {
      try { await releaseMiniMaxProject(this.minimaxScopeRoot, this.nativeProjectMeta) }
      catch { console.error('MiniMax runtime binding cleanup needs review; old scope receipts and native history were retained.') }
    }
    if (this.cursorPolicy) {
      const policy = this.cursorPolicy
      this.cursorPolicy = undefined
      policy.close()
    }
    if (this.cursorPreferences) {
      const profile = this.cursorPreferences
      this.cursorPreferences = undefined
      if (child && child.exitCode === null) child.once('exit', () => { void profile.dispose().catch(() => {}) })
      else await profile.dispose()
    }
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

  async listModels({ cwd, mcp, selectedModel, signal }) {
    signal?.throwIfAborted()
    if (this.engine.cwdPerProcess) {
      const live = this.activeWorker()
      if (live !== undefined) {
        live.inFlight += 1
        try {
          const target = live.engine.spawnCwd && existsSync(live.engine.spawnCwd) ? live.engine.spawnCwd : cwd
          const models = await live.listModels({ cwd: target, mcp, selectedModel, signal })
          this.caps.image = live.caps.image
          return models
        } finally {
          live.inFlight -= 1
          if (this.maybeRetireWorker(live)) await live.close().catch(() => {})
        }
      }
      const temp = this.spawnWorker(cwd)
      this.probeWorkers.add(temp)
      try {
        const models = await temp.listModels({ cwd, mcp, selectedModel, signal })
        this.caps.image = temp.caps.image
        return models
      } finally {
        this.probeWorkers.delete(temp)
        await temp.close().catch(() => {})
      }
    }
    if (this.usesIsolatedCatalogWorker()) {
      if (this.engine.nativeZcode && (!this.projectScopeRoot || mcp)) throw unverifiedProject()
      if (this.engine.nativeMiniMax && !this.minimaxScopeRoot) throw unverifiedMiniMaxProject()
      const worker = this.spawnCatalogWorker(cwd)
      this.probeWorkers.add(worker)
      const onAbort = () => { void worker.close().catch(() => {}) }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const models = await worker.listModels({ cwd, mcp, selectedModel, signal })
        this.caps.image = worker.caps.image
        if (worker.hasModelConfig) this.hasModelConfig = true
        this.listed = worker.listed
        for (const [key, value] of worker.defaultEfforts) {
          if (!this.defaultEfforts.has(key)) this.defaultEfforts.set(key, value)
        }
        return models
      } finally {
        signal?.removeEventListener('abort', onAbort)
        this.probeWorkers.delete(worker)
        await worker.close().catch(() => {})
      }
    }
    if (this.engine.nativeZcode) {
      if (!this.projectScopeRoot || mcp) throw unverifiedProject()
      this.nativeProjectMeta = { purpose: 'catalog', hostRoot: this.projectScopeRoot, hostPid: process.pid }
      this.openCodeWorkspace = fsRealDirectory(cwd)
    } else if (this.engine.nativeMiniMax || this.route === 'local-opencode') {
      if (this.engine.nativeMiniMax && !this.minimaxScopeRoot) throw unverifiedMiniMaxProject()
      if (cwd && existsSync(cwd)) {
        try { this.openCodeWorkspace = fsRealDirectory(cwd) } catch {}
      }
    }
    if (this.route === 'local-cursor-cli') {
      return (await this.cursorModels()).map(entry => ({
        id: entry.value === 'default' ? 'default[]' : entry.value,
        name: entry.name ?? entry.value,
        reasoning: cursorReasoning(entry),
        cursorConfigOptions: (entry.configOptions ?? [])
          .filter(option => option.type === 'select' && Array.isArray(option.options))
          .map(option => ({ id: option.id, values: option.options.map(choice => String(choice.value)) })),
      }))
    }
    const peer = await this.ensure()
    signal?.throwIfAborted()
    let probe
    if (this.isStrictManagedRoute()) {
      const mcpServers = await serversFor(mcp, this.caps.agentName, this.engine.nativeZcode === true || this.engine.nativeMiniMax === true)
      probe = await peer.request('session/new', { cwd, mcpServers }, { timeout: 60_000 })
    } else {
      probe = await this.newSession(peer, { cwd, mcp })
    }
    try {
      signal?.throwIfAborted()
      this.remember(probe)
      if (this.engine.nativeZcode) {
        const option = configOptionsOf(probe?.configOptions ?? [], 'model')
        const choices = modelChoices(option?.options ?? [])
        if (selectedModel === undefined || !choices.some(choice => choice.id === selectedModel)) return choices
        let catalogue = exactZcodeThoughtCatalogue(option, selectedModel)
        if (catalogue === undefined) {
          if (!probe?.sessionId || !option?.id) throw new Error('ZCode did not return a model selector session.')
          const reply = await peer.request('session/set_config_option',
            { sessionId: probe.sessionId, configId: option.id, value: selectedModel }, { timeout: 90_000 })
          signal?.throwIfAborted()
          catalogue = exactZcodeThoughtCatalogue(configOptionsOf(reply?.configOptions ?? [], 'model'), selectedModel)
        }
        if (catalogue === undefined) return choices
        return choices.map(choice => (choice.id === selectedModel ? {
          ...choice,
          reasoning: catalogue.length ? { efforts: modelChoices(catalogue) } : undefined,
          nativeZcodeExactModel: true,
        } : choice))
      }
      const perModelConfigs = new Map()
      const currentProbeModel = probe?.models?.currentModelId ?? configOptionsOf(probe?.configOptions ?? [], 'model')?.currentValue
      if (currentProbeModel && Array.isArray(probe?.configOptions)) {
        perModelConfigs.set(String(currentProbeModel), probe.configOptions)
      }
      const modelOption = configOptionsOf(probe?.configOptions ?? [], 'model')
      const rawAvailable = probe?.models?.availableModels ?? []
      if (!this.isStrictManagedRoute() && probe?.sessionId !== undefined && modelOption === undefined && rawAvailable.length > 1 && rawAvailable.length <= 12) {
        for (const entry of rawAvailable) {
          const mid = String(entry?.modelId ?? entry?.id ?? '')
          if (!mid || perModelConfigs.has(mid)) continue
          const switched = await peer.request('session/set_model', { sessionId: probe.sessionId, modelId: mid }, { timeout: 10_000 }).catch(() => undefined)
          if (!switched) break
          if (Array.isArray(switched.configOptions)) perModelConfigs.set(mid, switched.configOptions)
        }
      }
      return modelsFromProbe(probe, perModelConfigs)
    } finally {
      if (probe?.sessionId !== undefined) {
        this.commands.delete(probe.sessionId)
        if (this.caps.close || this.caps.sessionClose) {
          await peer.request('session/close', { sessionId: probe.sessionId }, { timeout: 15_000 }).catch(() => {})
        }
      }
    }
  }

  async cursorModels() {
    const peer = await this.ensure()
    const reply = await peer.request('cursor/list_available_models', {}, { timeout: 30_000 })
    if (!Array.isArray(reply?.models)) throw cursorModelError('Cursor did not return its model configuration catalog')
    this.cursorCatalogPeer = peer
    return reply.models
  }
}

function sessionTurnOf(session) {
  return session?.activePrompt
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
    ? modelChoices(option.options)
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

async function serversFor(mcp, agentName, nativeManagedPipe = false, mode = 'http') {
  if (mcp === undefined || mode === 'none') return []
  if (process.platform === 'win32' && (agentName === 'deepseek-harness-acp'
      || nativeManagedPipe === true && (agentName === 'zcode-acp-server' || agentName === 'minimax-code'))) {
    await mcp.listenPipe({ currentUserOnly: true })
    const runtimeNode = preferredNodeExecutable()
    return [{
      name: MCP_SERVER,
      command: runtimeNode.command,
      args: [await dshBridgePath()],
      env: [
        ...windowsStdioBaseEnv(),
        ...(runtimeNode.isElectron ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : []),
        { name: 'DSBOT_MCP_URL', value: mcp.url },
        { name: 'DSBOT_MCP_TOKEN', value: mcp.token },
        { name: 'DSBOT_MCP_PIPE', value: mcp.pipeName },
        { name: 'DSBOT_MCP_HOST_PID', value: String(process.pid) },
      ],
    }]
  }
  if (mode === 'stdio') {
    const runtimeNode = preferredNodeExecutable()
    return [{
      name: MCP_SERVER,
      command: runtimeNode.command,
      args: [stdioBridgePath()],
      env: [
        ...windowsStdioBaseEnv(),
        ...(runtimeNode.isElectron ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : []),
        { name: 'DSBOT_MCP_URL', value: mcp.url },
        { name: 'DSBOT_MCP_TOKEN', value: mcp.token },
        { name: 'DSBOT_MCP_HOST_PID', value: String(process.pid) },
      ],
    }]
  }
  return [{ type: 'http', name: MCP_SERVER, url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] }]
}

const isDsbotServerId = value => typeof value === 'string' && (value === MCP_SERVER || /^dsbot_[0-9a-f]{8}$/i.test(value))
const ACP_DSBOT_PREFIX_RE = /^(?:mcp__dsbot(?:_[0-9a-f]{8})?__|mcp_dsbot_(?:[0-9a-f]{8}_)?|dsbot(?:_[0-9a-f]{8})?(?:__|:|\/))(.+)$/i
const isDsbotPrefixedName = value => typeof value === 'string' && ACP_DSBOT_PREFIX_RE.test(value)

const ownToolCall = (call) => {
  const input = inputOf(call)
  const args = call?.args !== null && typeof call?.args === 'object' ? call.args : {}
  const name = String(call?.name ?? call?.toolName ?? '')
  return isDsbotServerId(input.providerIdentifier)
    || isDsbotServerId(input.serverName)
    || isDsbotServerId(input.mcpServer)
    || isDsbotServerId(call?._meta?.mcpServer)
    || isDsbotServerId(call?._meta?.serverName)
    || isDsbotPrefixedName(String(call?._meta?.['cognition.ai/toolName'] ?? ''))
    || isDsbotPrefixedName(String(call?._meta?.['cognition.ai/permissionRule'] ?? ''))
    || isDsbotPrefixedName(name)
    || (name === 'call_mcp_tool' && (isDsbotServerId(input.ServerName) || isDsbotServerId(args.ServerName)))
    || (name === 'mcp_invoke' && (isDsbotPrefixedName(input.tool_name) || isDsbotPrefixedName(args.tool_name) || isDsbotServerId(input.server) || isDsbotServerId(args.server)))
}

function ownToolBareName(call) {
  const input = inputOf(call)
  const args = call?.args !== null && typeof call?.args === 'object' ? call.args : {}
  const explicit = input.toolName ?? input.tool_name ?? args.toolName ?? args.tool_name ?? input.ToolName ?? args.ToolName
  if (typeof explicit === 'string' && explicit !== '') {
    const mExp = ACP_DSBOT_PREFIX_RE.exec(explicit)
    return mExp ? mExp[1] : explicit
  }
  const raw = String(call?.name ?? call?.toolName ?? call?._meta?.['cognition.ai/toolName'] ?? '')
  const mRaw = ACP_DSBOT_PREFIX_RE.exec(raw)
  if (mRaw) return mRaw[1]
  const title = typeof call?.title === 'string' ? call.title.trim() : ''
  const mcpTitle = /^mcp\s*:\s*([A-Za-z0-9_-]+)$/i.exec(title)
  if (mcpTitle) return mcpTitle[1]
  return raw || undefined
}

const ANONYMOUS_MCP_TITLE = /^mcp(?:\s*:\s*tool)?$/i
const isAnonymousMcpPlaceholder = (call) => {
  if (ownToolCall(call)) return false
  const title = typeof call?.title === 'string' ? call.title.trim() : ''
  if (!ANONYMOUS_MCP_TITLE.test(title)) return false
  if (call?.name !== undefined || call?.toolName !== undefined) return false
  if (Object.keys(inputOf(call)).length > 0) return false
  if ((call?.locations?.length ?? 0) > 0) return false
  const meta = call?._meta
  if (meta !== null && typeof meta === 'object' && (
    meta.mcpServer !== undefined
    || meta.serverName !== undefined
    || meta['cognition.ai/toolName'] !== undefined
    || meta['cognition.ai/permissionRule'] !== undefined
  )) return false
  return true
}

const modelChoices = entries => entries.flatMap((entry) => {
  if (!entry || typeof entry !== 'object') return []
  if (Array.isArray(entry.options)) return modelChoices(entry.options)
  const id = entry.value ?? entry.id ?? entry.name
  if (typeof id !== 'string' || !id.length) return []
  return [{ id, name: String(entry.name ?? id) }]
})

function normalizeMiniMaxLegacyModel(value, entries) {
  if (typeof value !== 'string') return value
  const choices = Array.isArray(entries) ? modelChoices(entries) : []
  if (choices.some(choice => choice.id === value)) return value
  const match = /^m:minimax:([^:]+):v:(.*)$/i.exec(value.trim())
  if (!match) return value
  const model = match[1].trim()
  const variant = match[2].trim().toLowerCase()
  const candidate = model === 'MiniMax-M3'
    ? (variant === 'thinking' ? 'minimax/MiniMax-M3#thinking' : 'minimax/MiniMax-M3#none-thinking')
    : `minimax/${model}`
  if (!choices.length || choices.some(choice => choice.id === candidate)) return candidate
  return value
}

function resolveLegacyGroup(entries, value) {
  if (modelChoices(entries).some(choice => choice.id === value)) return value
  const groups = entries.filter(entry => Array.isArray(entry?.options) && String(entry.id ?? entry.value ?? entry.name) === value)
  if (!groups.length) return value
  const choices = new Set(groups.flatMap(group => modelChoices(group.options).map(choice => choice.id)))
  if (choices.size === 1) return [...choices][0]
  throw new Error('This saved selection is an ACP model group. Pick a model listed inside the group in Bot settings.')
}

const ordinaryMiniMaxPlanPrompt = blocks => Array.isArray(blocks) && blocks.length > 0
  && blocks.every(block => block?.type === 'image'
    || block?.type === 'text' && typeof block.text === 'string' && !block.text.trimStart().startsWith('/'))
  && blocks.some(block => block.type === 'text' && block.text.trim().length > 0)

const miniMaxModeId = value => (value === 'default' || value === 'plan' ? value : undefined)
const miniMaxUnconfirmedPlan = () => miniMaxQuestionFailure('LOCAL_AGENT_PERMISSION',
  'MiniMax did not confirm Plan Mode for this read-only session. No model prompt was sent.')
const miniMaxModeConfig = (options) => {
  if (!Array.isArray(options)) return undefined
  const declared = options.filter(option => (option?.category ?? option?.id) === 'mode')
  const [option] = declared
  return declared.length === 1 && option?.type === 'select' && typeof option.id === 'string'
    && option.id && Array.isArray(option.options) ? option : undefined
}
const miniMaxHasModeConfig = options => Array.isArray(options)
  && options.some(option => (option?.category ?? option?.id) === 'mode')
const miniMaxConfigCurrent = (config) => {
  const current = miniMaxModeId(config?.currentValue)
  return current && config.options.some(option => option?.value === current) ? current : undefined
}
const miniMaxSessionMode = (reply) => {
  const legacy = miniMaxModeId(reply?.modes?.currentModeId)
  const hasLegacy = reply?.modes?.currentModeId !== undefined
  const hasConfig = miniMaxHasModeConfig(reply?.configOptions)
  const configured = miniMaxConfigCurrent(miniMaxModeConfig(reply?.configOptions))
  if (hasConfig && configured === undefined) return undefined
  if (hasLegacy && (legacy === undefined || hasConfig && configured !== legacy)) return undefined
  return hasLegacy ? legacy : configured
}

const configOptionsOf = (options, category) => options.find(option => (option.category ?? option.id) === category)
const zcodeReasoning = (options) => {
  const thought = configOptionsOf(options ?? [], 'thought_level')
  if (thought?.type !== 'select' || !Array.isArray(thought.options)) return undefined
  const efforts = modelChoices(thought.options)
  return efforts.length ? { efforts } : undefined
}
const exactZcodeThoughtCatalogue = (option, model) => {
  const catalogue = option?._meta?.dsbotZcodeThoughtCatalogue
  if (option?.currentValue !== model || catalogue?.source !== 'session/read' || catalogue.model !== model
      || !Array.isArray(catalogue.levels) || catalogue.levels.some(level =>
        typeof level?.value !== 'string' || !level.value || typeof level.name !== 'string')
      || new Set(catalogue.levels.map(level => level.value)).size !== catalogue.levels.length) return undefined
  return catalogue.levels
}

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
const COMMAND_RESULT_REPORTED = Symbol('command result reported')
const COMMAND_CHECKED = Symbol('command receipt accounted for')
const CHANGE_KINDS = new Set(['edit', 'delete', 'move', 'execute'])
const VERBS = { read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', search: 'Search', execute: 'Run', think: 'Think', fetch: 'Fetch' }
const inputOf = call => (call.rawInput !== null && typeof call.rawInput === 'object' ? call.rawInput : {})

// An adapter can complete a tool call even when the command exited nonzero.
// Read only the terminal receipt. Never copy the command or its output into the diagnostic.
function commandResult(update) {
  if (update?.status !== 'completed' && update?.status !== 'failed') return
  const output = update.rawOutput
  if (!output || typeof output !== 'object') return
  const code = output.exitCode ?? output.exit_code
  if (output.exitCode != null && output.exit_code != null && output.exitCode !== output.exit_code) return
  const nonzero = Number.isSafeInteger(code) && code !== 0
  const failed = update.status === 'failed'
  if (!failed && !nonzero) return code === 0 ? { outcome:'ok' } : undefined
  const core = typeof output.stderr === 'string' && /\bregistered Core launch requires an installed app\b/i.test(output.stderr)
  if (!core && !nonzero) return
  const exit = nonzero ? `exit code ${code}` : ''
  const result = failed ? (exit ? `failed (${exit})` : 'failed') : exit
  return { outcome:core ? 'core' : 'nonzero',
    message:core ? `${result}. Windows Core launch reported that an installed app is required.` : result }
}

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
  if (typeof usage?.inputTokens !== 'number' && typeof usage?.outputTokens !== 'number'
      && typeof usage?.input_tokens !== 'number' && typeof usage?.output_tokens !== 'number') return undefined
  const read = usage.cachedReadTokens ?? 0
  const write = usage.cachedWriteTokens ?? 0
  const input = usage.inputTokens ?? usage.input_tokens ?? 0
  const output = usage.outputTokens ?? usage.output_tokens ?? 0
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

// ACP 图片携带裸 base64 与 MIME；同时兼容 V136 `data:` URL 与 0.3.10 `{ mimeType/mediaType, data }`。
export const acpInputOf = (block, imageCapability) => {
  if (block.type === 'text') return { type: 'text', text: block.text ?? '' }
  if (block.type !== 'image' || imageCapability !== true) {
    throw new Error('ACP image input was not negotiated or contains an unsupported block')
  }
  const inline = block.url ?? (typeof block.data === 'string' && block.data.startsWith('data:') ? block.data : undefined)
  if (inline !== undefined) {
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(inline)
    if (!match || Buffer.from(match[2], 'base64').toString('base64') !== match[2]) {
      throw new Error('ACP image requires valid inline base64 bytes')
    }
    return { type: 'image', mimeType: match[1], data: match[2] }
  }
  const mimeType = block.mimeType ?? block.mediaType ?? 'image/png'
  const data = String(block.data ?? '')
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)
      || data === '' || Buffer.from(data, 'base64').toString('base64') !== data) {
    throw new Error('ACP image requires valid inline base64 bytes')
  }
  return { type: 'image', mimeType, data }
}
