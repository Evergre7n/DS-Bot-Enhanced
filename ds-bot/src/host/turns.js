// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { invalidBackgroundReceipt } from '../shared/runaway-turn-guard.js'
import { stoppedPeerNotice, privateChildReplyReady, privateReplyCanceled, privateWorkReceiptStillPending, stagedPrivateReplyAttachments, stagedReplyCanceled, substantivePeerReply } from './peer-audience.js'
import { peerOriginForReply } from './peer-origin.js'
import { resolveJobNotice } from './dsh-compat/job-audience.js'
import { installCanceledDirectWorks, isCanceledDirectReceipt } from './canceled-direct-work.js'
// Turns: what each Bot Session is doing now (for its mascot), which turns another Bot
// triggered, the waiters and inboxes of group rounds, and routing a finished turn's reply.
//
// Turn tracking: which turns were triggered by another Bot, and what they said.
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { carrierKeyOf } from '@deepseek-ai/dsh-scope'
import { HANDOFF_ACK, LATE_ANSWER, MESSAGE_INLINE_MAX, REFERENCE_KIND, REPLY_KIND, SOURCE_KIND, STEER_CUT } from './constants.js'
import { pruneExpiredUnreadRequests } from './delivery.js'
import { onlyRetainedGates } from './board-intake.js'
import { cleanText } from './diagnostics.js'
import { approvalSummary } from './approvals.js'
import { absoluteLinks } from './links.js'
import { splitRef, stripLegacyUserReportFooter, textOf, writtenInvocation, writesToolCall, stripWrittenCalls, relayToolText, INCOMPLETE_CALL } from './text.js'
import { sameConversation, threadCurrentOfPart } from './threads.js'
import { viaOf } from '../shared/im-platforms.js'
import { contentReviewCode } from '../shared/content-review.js'
import { isImplicitUserFacingReport } from '../shared/user-report-promotion.js'
import { reminderText } from './schedules.js'
import { cancelRoomAgent } from './room-stop.js'
import { usageChunk } from './usage.js'

// Failures only the user can fix: a key, a sign-in, a balance. They block the Bot
// until it is fixed (`bot.blocked`, for the repair card).
export const BLOCKING_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_ACCOUNT_PERMISSION', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT'])
// The ones a key set outside a turn can fix, and the ones a sign-in can (unblockBots).
// A balance only a turn that completes shows fixed, as Retry runs one.
const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
const SIGN_IN_CODES = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])
const LOCAL_AGENT_SWAP_CODES = new Set(['LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_ACCOUNT_PERMISSION', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_MODEL', 'LOCAL_AGENT_RESUME_UNVERIFIED'])
export const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'LOCAL_AGENT_QUOTA'])

// Upstream transient failure continuous auto-continuation (exponential backoff capped at 15m).
// Option 2 peer-handoff policy: hold parent failure notices across the first 2 short retries
// (30s, 60s), deliver the real answer on recovery, and notify parent once if attempt #3 still fails.
export const UPSTREAM_BACKOFF_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000]
export const UPSTREAM_PEER_HOLD_MAX_ATTEMPTS = 2
export const RECOVERY_SWEEP_INTERVAL_MS = 15_000
export const NON_RETRYABLE_UPSTREAM_CODES = new Set([
  'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID',
  'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_ACCOUNT_PERMISSION',
  'LOCAL_AGENT_PERMISSION', 'LOCAL_AGENT_MODEL', 'LOCAL_AGENT_APPROVAL_UNSUPPORTED',
  'LOCAL_AGENT_PROJECT_TOOL_DENIED', 'LOCAL_AGENT_PROJECT_TOOL_RECOVERY_UNVERIFIED',
  'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED', 'CONTEXT_WINDOW_EXCEEDED',
  'HOSTED_ENGINE_ROUTE', 'TURN_ABORTED_BY_USER', 'DIRECT_RECOVERY_REVIEW_REQUIRED',
  'SHUTDOWN_CLOSED', 'NATIVE_CONTINUATION_UNVERIFIED', 'PEER_RECEIPT_PAYLOAD_UNVERIFIED',
])
export const UPSTREAM_RETRY_CODES = new Set([
  'UPSTREAM_ERROR', 'ACP_UPSTREAM_ERROR', 'ACP_UPSTREAM_TRANSPORT', 'ACP_UPSTREAM_TIMEOUT',
  'UPSTREAM_TIMEOUT', 'TRANSPORT', 'SERVER', 'SERVER_ERROR', 'SERVICE_UNAVAILABLE',
  'BAD_GATEWAY', 'GATEWAY_TIMEOUT', 'OVERLOADED', 'RATE_LIMIT', 'TOO_MANY_REQUESTS',
  'TIMEOUT', 'REQUEST_TIMEOUT', 'NATIVE_TIMEOUT', 'NATIVE_FIRST_TOKEN_FAILED',
  'ACP_PROGRESS_TIMEOUT', 'EXECUTION_STALLED_TIMEOUT',
  'LOCAL_AGENT_NETWORK_DISCONNECTED', 'SSH_NETWORK_DISCONNECTED', 'NETWORK_ERROR',
  'FETCH_FAILED', 'EMPTY_RESPONSE', 'LOCAL_AGENT_EMPTY_RESPONSE', 'REMOTE_PROCESS_EXIT_NONZERO', 'LOCAL_AGENT_EXIT',
  'SESSION_BUSY', 'ACP_BUSY', 'NATIVE_DISPATCH_UNCONFIRMED',
  'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT',
])
const UPSTREAM_TRANSIENT_MESSAGE_RE = /\b(?:50[0234]|429|408|internal server error|no healthy upstream|service unavailable|bad gateway|gateway timeout|overloaded|temporarily unavailable|upstream\b[\s\S]{0,60}?(?:error|failed|unavailable|timeout)|rate[\s_-]*limit|too many requests|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE|broken pipe|connection reset|socket hang up|fetch failed|network (?:error|issue|disconnected)|timed?\s*out|progress stall|stalled|empty (?:response|reply)|exited (?:during|unexpectedly|with code)|wallet-floor|grant-unavailable|bad_response_status_code|server_error|reader dead|stream (?:closed|aborted|destroyed|ended)|controller is already closed|premature close|body timeout|headers timeout|unexpected end of (?:json|stream|input)|cloudflare|52[0-6])\b/i
const NON_RETRYABLE_MESSAGE_RE = /\b(?:invalid[\s_-]*api[\s_-]*key|incorrect[\s_-]*api[\s_-]*key|authentication[\s_-]*failed|unauthorized|not signed in|not logged in|caller does not have permission|content[\s_-]*(?:policy|review|filter)|context[\s_-]*(?:length|window)[\s_-]*exceeded|prompt is too long|did not produce a verified reply after reading its required documents)\b/i

export function upstreamBackoffMs(attempts) {
  const index = Math.max(0, Math.min((Number.isFinite(attempts) ? Math.floor(attempts) : 1) - 1, UPSTREAM_BACKOFF_SCHEDULE_MS.length - 1))
  return UPSTREAM_BACKOFF_SCHEDULE_MS[index]
}

// 接入层已对尚未开始工作的短暂同步延迟执行有限重试。回合最终仍收到
// 本地解析器的登录错误时，继续轮询同一凭据无法恢复，还会让原派单方一直等待。
function miniMaxSignIn(code, message) {
  return (code === 'ACP_UPSTREAM_ERROR' || code === 'ACP_UPSTREAM_TRANSPORT') && typeof message === 'string' &&
    /^(?:Internal error:\s*)?MiniMax Code Runtime failed:\s*(?:invalid access token|LocalModelResolver:\s*managed OAuth bearer is not synced for provider ["']minimax["'])\.?$/i.test(message.trim())
}

export function isUpstreamRecoverableFailure(failure) {
  if (!failure || typeof failure !== 'object') return false
  if (contentReviewCode(failure)) return false
  const code = typeof failure.code === 'string' ? failure.code.trim() : ''
  if (QUOTA_CODES.has(code) || NON_RETRYABLE_UPSTREAM_CODES.has(code) || code.toLowerCase() === 'invalid_model_request') return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (miniMaxSignIn(code, message) || NON_RETRYABLE_MESSAGE_RE.test(message)) return false
  if (typeof failure.status === 'number'
    && (failure.status === 408 || failure.status === 409 || failure.status === 425 || failure.status === 429
      || (failure.status >= 500 && failure.status <= 599))) {
    return true
  }
  if (/^(?:408|409|425|429|5\d\d)$/.test(code)) return true
  if (UPSTREAM_RETRY_CODES.has(code)) return true
  if (code === '' || code === 'LOCAL_AGENT_ERROR' || code === 'UNKNOWN' || code === 'INTERNAL_ERROR'
    || code === 'RUNTIME_ERROR' || code === 'ERR_UNKNOWN' || code === 'ERR_INVALID_STATE') {
    return UPSTREAM_TRANSIENT_MESSAGE_RE.test(message)
  }
  return false
}

export function quotaPoolKeyFor(bot, explicitProvider) {
  const provider = explicitProvider ?? bot?.blocked?.provider ?? splitRef(bot?.appliedModel ?? bot?.model)?.provider ?? ''
  if (provider === '') return ''
  const dir = String(bot?.directory ?? bot?.folder ?? bot?.cwd ?? '').trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '')
  const scopeTag = provider === 'local-codex-cli' && dir !== '' ? dir : 'shared'
  return `${provider}::${scopeTag}`
}

export function upstreamPoolKeyOf(bot, explicitProvider, explicitModel) {
  const ref = splitRef(bot?.appliedModel ?? bot?.model)
  const provider = explicitProvider ?? bot?.upstreamRetry?.provider ?? bot?.blocked?.provider ?? ref?.provider ?? ''
  if (provider === '') return ''
  const modelId = String(explicitModel ?? ref?.model ?? '').trim().toLowerCase().replace(/\\/g, '/')
  const base = quotaPoolKeyFor(bot, provider)
  return modelId !== '' && modelId !== 'default' ? `${base}::${modelId}` : base
}

export function buildUpstreamContinueText(code, attempts = 1, { recoveredBySibling = false, hasHeldPeers = false } = {}) {
  const tag = `${code || 'UPSTREAM_ERROR'}${attempts > 1 ? `, auto-retry #${attempts}` : ''}`
  const suffix = hasHeldPeers
    ? ' Write your full answer as your final text reply so DS Bot can deliver it automatically to the waiting colleague request.'
    : ''
  return `Your previous turn was interrupted by a transient upstream error (${tag})${recoveredBySibling ? ' and the upstream channel has just recovered' : ''}. Before taking any action, inspect the conversation and workspace state to verify which tool calls, file edits, or messages already succeeded. Do NOT repeat completed irreversible side effects; if your active task-board card was auto-marked blocked by the host due to this error, inspect it with task_board get(id), call task_board resume(id) once safe, and resume from the exact unfinished step to complete any pending work.${suffix}`
}

function clonePeerSource(src) {
  if (!src || typeof src !== 'object') return undefined
  const out = {}
  for (const key of ['kind', 'form', 'role', 'exchangeId', 'senderSessionId', 'senderName', 'senderChatSessionId',
    'senderRoomId', 'senderPart', 'peerRequest', 'replyOptional', 'audience', 'work', 'replyTo', 'roomId', 'askedBy', 'imOrigin']) {
    if (src[key] !== undefined) out[key] = src[key]
  }
  return out
}

// 本地 CLI 也会返回带日期的重置时间。只解释完整的本地时间，不能把显式时区当成本地时间。
const QUOTA_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
function datedQuotaReset(text, nowMs) {
  const match = /\btry again at\s+([a-z]{3,9})\s+(\d{1,2})(st|nd|rd|th)?,\s+(\d{4})\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?\s*[.!]?\s*$/i.exec(text)
  if (!match) return
  const [, name, dayText, suffix, yearText, hourText, minuteText, period] = match
  const month = QUOTA_MONTHS.findIndex(m => m === name.toLowerCase() || m.slice(0, 3) === name.toLowerCase())
  const day = Number(dayText), year = Number(yearText), minute = Number(minuteText)
  let hour = Number(hourText)
  if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59) return
  if (suffix) {
    const ordinal = day >= 11 && day <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][day % 10] ?? 'th'
    if (suffix.toLowerCase() !== ordinal) return
  }
  if (period) {
    if (hour < 1 || hour > 12) return
    hour = hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0)
  }
  const target = new Date(year, month, day, hour, minute)
  if (target.getFullYear() !== year || target.getMonth() !== month || target.getDate() !== day ||
      target.getHours() !== hour || target.getMinutes() !== minute || target.getTime() <= nowMs - 120_000) return
  return Math.max(nowMs + 60_000, target.getTime() + 45_000)
}

// 解析配额错误消息中的重置时刻（仅返回纯数字毫秒时间戳，绝不持久化原始错误文本以防密钥片段泄漏）。
export function parseQuotaResetAtMs(message, nowMs = Date.now()) {
  const text = typeof message === 'string' ? message : ''
  const dated = datedQuotaReset(text, nowMs)
  if (dated !== undefined) return dated
  const clockMatch = /\btry again at\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i.exec(text)
  if (clockMatch !== null) {
    let hour = Number(clockMatch[1])
    const minute = Number(clockMatch[2])
    const meridiem = clockMatch[3]?.toUpperCase()
    if (meridiem === 'PM' && hour < 12) hour += 12
    else if (meridiem === 'AM' && hour === 12) hour = 0
    const target = new Date(nowMs)
    target.setHours(hour, minute, 0, 0)
    let ts = target.getTime()
    if (ts <= nowMs - 2 * 60_000) ts += 24 * 60 * 60_000
    return Math.max(nowMs + 60_000, ts + 45_000)
  }
  const relClause = /\b(?:try again|resets)\s+in\s+((?:\d+\s*(?:weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?)+)/i.exec(text)
  if (relClause !== null) {
    let relMs = 0
    let matched = false
    for (const part of relClause[1].matchAll(/(\d+)\s*(weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi)) {
      const qty = Number(part[1])
      if (!Number.isFinite(qty) || qty < 0) continue
      matched = true
      const u = part[2].toLowerCase()
      if (u.startsWith('w')) relMs += qty * 7 * 86_400_000
      else if (u.startsWith('d')) relMs += qty * 86_400_000
      else if (u.startsWith('h')) relMs += qty * 3_600_000
      else if (u.startsWith('m')) relMs += qty * 60_000
      else relMs += qty * 1_000
    }
    if (matched && relMs > 0) return nowMs + Math.max(60_000, relMs + 15_000)
  }
  return nowMs + 15 * 60_000
}

// A failed turn's `LlmFailure`, kept to what can be shown and logged. Like DSH's own
// error row, an AUTH failure loses its message: providers may echo part of the key.
// DSH maps every HTTP 403 to AUTH, but an upstream also uses 403 for a content audit,
// and the body says which one it is. A rekey cannot fix an audit, so it keeps its own
// code; the audit body and request id stay for the card and the diagnostics.
const REQUEST_ID = /(?:request[-_ ]?id|x-request-id)["'\s:=]+([A-Za-z0-9._:-]{6,})/i

const requestIdOf = (message) => {
  const found = REQUEST_ID.exec(message)
  return found === null ? undefined : found[1].replace(/[.,;:)+]+$/, '')
}

export function turnFailure(error) {
  const rawCode = typeof error?.code === 'string' && error.code !== '' ? error.code : 'UNKNOWN'
  const raw = typeof error?.message === 'string' ? error.message.trim() : ''
  const signIn = miniMaxSignIn(rawCode, raw)
  const code = contentReviewCode(error) ?? (signIn ? 'LOCAL_AGENT_SIGNIN' : rawCode)
  const message = code === 'AUTH' || signIn || raw === '' ? '' : cleanText(raw).slice(0, 500)
  const requestId = typeof error?.requestId === 'string' && error.requestId !== '' ? error.requestId : requestIdOf(raw)
  return {
    code,
    message,
    ...(typeof error?.status === 'number' ? { status: error.status } : {}),
    ...(requestId === undefined ? {} : { requestId }),
  }
}

export const failureLine = failure => `${failure.code}${failure.status ? ` ${failure.status}` : ''}${failure.message ? `: ${failure.message.slice(0, 200)}` : ''}`

const MAX_REPLY_GUARDS = 1000
const replyGuards = new WeakMap()

const guardsOf = (rt) => {
  let guards = replyGuards.get(rt)
  if (guards === undefined) {
    guards = { exchanges: new Set(), failureRequests: [], turnFailures: [] }
    replyGuards.set(rt, guards)
  }
  return guards
}

const pushLimited = (list, item) => {
  list.push(item)
  if (list.length > MAX_REPLY_GUARDS) list.shift()
}

const removeItem = (list, item) => {
  const at = list.indexOf(item)
  if (at !== -1) list.splice(at, 1)
}

// The live parent work a child work hangs under, matching closeWork's lookup.
const liveParentOf = (rt, exchangeId) => {
  if (typeof exchangeId !== 'string' || exchangeId === '') return undefined
  const works = rt.state?.works
  const parent = works?.[exchangeId]?.parent
  return parent !== undefined && parent !== exchangeId && works?.[parent] !== undefined ? parent : undefined
}

// Coalescing a second child's failure into an earlier delivery for the same parent work
// is safe only while that earlier delivery is still pending in parent.open; once the
// caller has already consumed it and parked the parent, suppressing this child would
// leave the parent idle with no continuation.
const parentCoveredBy = (rt, parentWork, primaryExchangeId) => {
  if (parentWork === undefined) return true
  if (typeof primaryExchangeId !== 'string' || primaryExchangeId === '') return false
  return rt.state?.works?.[parentWork]?.open?.includes(primaryExchangeId) === true
}

function dropSuppressedWork(rt, exchangeId, name, text) {
  if (typeof exchangeId !== 'string' || exchangeId === '') return
  if (typeof rt.dropWork === 'function') {
    rt.dropWork(exchangeId)
    return
  }
  const parent = rt.closeWork?.(exchangeId, name, text)
  if (parent !== undefined) rt.takenWork?.(parent, exchangeId)
}

const isolatedSeatIds = () => new Set((process.env.DSBOT_ISOLATED_SEAT_IDS || '').split(',').map(s => s.trim()).filter(Boolean))
const isolatedSeatNames = () => new Set((process.env.DSBOT_ISOLATED_SEAT_NAMES || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean))

const EXPLICIT_USER_REPORT_PREFIX_RE = /^\s*(?:#{1,3}\s*)?(?:\*{1,2}|_{1,2})?(?:\[TO_USER\]|【(?:向用户汇报|给用户|致用户|回复用户|向老板汇报|给老板)】|(?:给用户|向用户汇报|致用户|回复用户|向老板汇报|给老板|To\s+user|For\s+the\s+user))(?:\*{1,2}|_{1,2})?(?:\s*[:：—–-]\s*(?:\*{1,2}|_{1,2})?|\s*\r?\n|\s+)/iu

function hasExplicitUserReportPrefix(text) {
  return EXPLICIT_USER_REPORT_PREFIX_RE.test(String(text ?? ''))
}

export function canonicalTeamToolName(rawName) {
  const s = String(rawName ?? '').trim()
  const m = /^(?:mcp__dsbot(?:_[0-9a-f]{8})?__|mcp_dsbot_(?:[0-9a-f]{8}_)?|dsbot(?:_[0-9a-f]{8})?(?:__|:|\/))(.+)$/i.exec(s)
  return m ? m[1] : s
}

export function isSubstantiveReportStep(body) {
  const s = String(body ?? '').trim()
  if (s.length >= 220) return true
  if (/(?:^|\n)\s*(?:##+\s|\|[^\n]+\|\r?\n\s*\|[\s:-]+\||```)/u.test(s)) return true
  if (/^(?:[*#\s>]*)(?:【|\[)\s*[A-Za-z0-9_\u4e00-\u9fa5]+\s*(?:→|->|—>|=>|⟶|~>|致|回复|\s+to\s+)\s*@?[A-Za-z0-9_\u4e00-\u9fa5]+/iu.test(s)) return true
  return false
}

function isPhysicallyIsolatedBot(bot) {
  if (!bot || typeof bot !== 'object') return true
  if (bot.private === true || bot.isPrivate === true) return true
  if (isolatedSeatIds().has(String(bot.id ?? ''))) return true
  if (isolatedSeatNames().has(String(bot.name ?? '').trim().toUpperCase())) return true
  return false
}

/**
 * 识别滞留在后台小结（回执轮/巡检轮/非回复触发轮）中本应发给某位内部同事却漏调 message_bot 的回复，
 * 在严守物理隔离（严禁触碰 IsolatedBot6）、不重复投递、最多 1 跳防乒乓的前提下返回自动直投目标。
 */
export function resolveStrandedColleagueReply({
  text,
  selfBot,
  bots = {},
  info,
  peerReceiptQuiet = false,
  messagedTargets,
  originalReplyText = '',
} = {}) {
  if (!selfBot || isPhysicallyIsolatedBot(selfBot)) return undefined
  const trimmed = String(text ?? '').trim()
  if (trimmed === '' || trimmed === '已知悉' || /^\[TO_USER\]/iu.test(trimmed)) return undefined
  if (invalidBackgroundReceipt(trimmed)) return undefined
  const normPass = trimmed.replace(/^[`*\s]+|[`*\s.。!！]+$/gu, '')
  if (/^\[PASS\](?:$|[\s:：—\-·,，;；(（/]|[A-Za-z0-9_.-]{1,64}$)/i.test(normPass)) return undefined

  const findUniqueBotByName = (candidateName) => {
    const wanted = String(candidateName ?? '').trim().replace(/^@/, '').toLowerCase()
    if (!wanted) return undefined
    const matches = Object.values(bots).filter(b => b && !b.kickoff && String(b.name ?? '').trim().toLowerCase() === wanted)
    return matches.length === 1 ? matches[0] : undefined
  }

  let targetBot
  const nonEmptyLines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 3)

  // 模式 1：显式同事交付头（如 【OpsBot3 → OpsBot1｜...】、[AGY1 -> AGY0 | ...]、【致 Step1】、首行 AGY0：...）
  for (let i = 0; i < nonEmptyLines.length; i += 1) {
    const ln = nonEmptyLines[i]
    const mPair = /^(?:[*#\s>-]*)(?:【|\[)\s*@?([A-Za-z0-9_\u4e00-\u9fa5]{2,24})\s*(?:→|->|—>|=>|⟶|~>|\s+to\s+|致|回复)\s*@?([A-Za-z0-9_\u4e00-\u9fa5]{2,24})(?=\s|$|[|｜:：\]】·—-])/iu.exec(ln)
    if (mPair) {
      const lhs = mPair[1].trim().toLowerCase()
      const selfLower = String(selfBot.name ?? '').trim().toLowerCase()
      if (lhs === selfLower || findUniqueBotByName(lhs)?.id === selfBot.id) {
        targetBot = findUniqueBotByName(mPair[2])
        if (targetBot) break
      }
    }
    const mDirect = /^(?:[*#\s>-]*)(?:【|\[)\s*(?:致|回复|To)\s*@?([A-Za-z0-9_\u4e00-\u9fa5]{2,24})(?=\s|$|[|｜:：\]】·—-])/iu.exec(ln)
    if (mDirect) {
      targetBot = findUniqueBotByName(mDirect[1])
      if (targetBot) break
    }
    if (i === 0 && trimmed.length >= 36) {
      const mColon = /^(?:[*#\s>-]*)@?([A-Za-z0-9_]{3,24})\s*[：:]\s*\S/u.exec(ln)
      if (mColon) {
        const cand = findUniqueBotByName(mColon[1])
        if (cand && cand.id !== selfBot.id) {
          targetBot = cand
          break
        }
      }
    }
  }

  // 模式 2：peerReceiptQuiet 内部回执轮对原发件同事追问的实质性答复（仅限首跳非 autoRoutedNote，硬防乒乓）
  if (!targetBot && peerReceiptQuiet && info?.role === 'reply' && info?.autoRoutedNote !== true && typeof info?.senderSessionId === 'string') {
    const senderBot = bots[info.senderSessionId]
    if (senderBot && !senderBot.kickoff && senderBot.id !== selfBot.id && !isPhysicallyIsolatedBot(senderBot)) {
      if (trimmed.length >= 60 && substantivePeerReply(trimmed)) {
        const monologueOnly = trimmed.length < 180 && /^(?:门闩已读|先按门闩|规约已读|收到回执|已收到|无需动作|无待办)/u.test(trimmed)
        if (!monologueOnly) {
          const origAsked = /[?？]|请问|三问|两问|请核|请确认|请补|请答复|请报|需要你|麻烦你|告诉我/u.test(String(originalReplyText ?? ''))
          const structuredAnswer = /(?:^|\n)\s*(?:##+\s|\*\*[一二三四五1-9]|(?:[1-9]\.|[①②③④⑤])\s|\|[^\n]+\|)|`?req[=:-]|\bPASS\b|\bHOLD\b/u.test(trimmed)
          if (origAsked || structuredAnswer) {
            targetBot = senderBot
          }
        }
      }
    }
  }

  if (!targetBot || targetBot.id === selfBot.id || targetBot.kickoff || isPhysicallyIsolatedBot(targetBot)) {
    return undefined
  }
  if (messagedTargets instanceof Set) {
    if (messagedTargets.has(targetBot.id) || messagedTargets.has(String(targetBot.name ?? '').trim().toLowerCase())) {
      return undefined
    }
  }
  return { targetBot, text: trimmed }
}

// A completed private independent assignment returns the final response. Keep tool progress
// in its original journal, and keep the existing reply if any part of that boundary is uncertain.
function completedIndependentPeerText(session, terminal, info, originTurn, texts, normalize) {
  if (terminal.data.reason?.kind !== 'completed' || texts.length < 2 || info.kind !== SOURCE_KIND
      || info.role !== 'request' || info.independentRequest !== true || info.audience === 'user'
      || info.roomId || info.senderRoomId || info.nativeDeliveryHandled === true) return
  const events = session.snapshotEvents()
  const start = events.findLastIndex(event => event.type === 'turn/start' && event.data.turn === originTurn && event.seq < terminal.seq)
  if (start < 0) return
  const turns = new Set(), assistants = [], results = new Map(), calls = new Map()
  let turn
  for (let index = start; index < events.length && events[index].seq < terminal.seq; index++) {
    const event = events[index], value = event.data
    if (event.type === 'turn/start') turn = value.turn
    if (event.type === 'user/message') {
      const source = value.source
      const matches = source => source?.exchangeId === info.exchangeId && source.senderSessionId === info.senderSessionId
      if (turn === originTurn && source?.kind === SOURCE_KIND && source.role === 'request' && matches(source)) turns.add(turn)
      if (source?.kind === 'dsbot-continuation' && source.version === 1 && source.sessionId === session.id
          && source.originTurn === originTurn && turns.has(source.previousTurn) && matches(source.routing?.info)) turns.add(turn)
    }
    if (!turns.has(turn)) continue
    if (event.type === 'assistant/message' && value.turn === turn) assistants.push(value)
    if (event.type === 'tool/call' && value.turn === turn) calls.set(value.callId, value)
    if (event.type === 'tool/result' && value.turn === turn) results.set(value.message?.toolCallId, value)
  }
  if (!turns.has(terminal.data.turn)) return
  const final = assistants.at(-1), body = textOf(final?.message.content)
  if (!body.trim() || final.turn !== terminal.data.turn || final.message.source?.kind !== 'model'
      || final.message.content.some(block => block.type === 'tool-call')
      || !final.stream?.some(item => item.type === 'chunk' && item.chunk.type === 'finish' && item.chunk.reason.kind === 'stop')) return
  const output = []
  let hadToolProgress = false
  for (const step of assistants) {
    const content = step.message.content, body = textOf(content)
    const toolBlocks = content.filter(block => block.type === 'tool-call')
    const completed = toolBlocks.length > 0 && toolBlocks.every(block => {
      const call = calls.get(block.id), result = results.get(block.id)
      return call?.turn === step.turn && call.step === step.step && result?.turn === step.turn
        && result.step === step.step && result.message.isError === false
    })
    if (toolBlocks.length > 0 && !completed) return
    if (body === '' || body === HANDOFF_ACK) continue
    const isProgress = step !== final && completed && !isSubstantiveReportStep(body)
    output.push({ text: normalize(body), progress: isProgress })
    hadToolProgress ||= isProgress
  }
  if (!hadToolProgress || output.length !== texts.length || output.some((segment, index) => segment.text !== texts[index])) return
  return output.filter(segment => !segment.progress).map(segment => segment.text).join('\n\n').trim()
}

// The reply a sender waits for, sent the way a finished turn sends it: the work it was
// for closes, and the answer goes up to the Bot that asked. `id` is the Session the
// answer comes from; `source` is the trigger the turn answered.
export function answerSender(rt, id, source, text, long, optionsOrTerminalSeq = {}) {
  const options = typeof optionsOrTerminalSeq === 'number'
    ? { attachmentTerminal: optionsOrTerminalSeq }
    : (optionsOrTerminalSeq ?? {})
  const checked = relayToolText(text)
  if (checked !== text) {
    text = checked
    long = undefined
  }
  const attachmentTerminal = text?.includes(INCOMPLETE_CALL) ? undefined : options.attachmentTerminal
  const replyTo = source.exchangeId, caller = rt.selfOf(id)
  if (rt.cancelledPeerWork?.(replyTo)) return false
  const stage = rt.state?.works?.[replyTo]?.privateReplyAttachments
  const pending = rt.state?.stagedPrivateReplySettlements?.[replyTo]
  const canceledImages = rt.state?.abandonedWorks?.[replyTo]?.stagedPrivateReply === true
  if (rt.state?.canceledDirectReplies?.[replyTo] || (replyTo && caller && source.senderSessionId
      && rt.exchangeOf?.('dsbot-canceled-' + replyTo, source.senderSessionId, caller))) return false
  if ((stage || pending || canceledImages) && privateReplyCanceled(rt, replyTo, source.senderSessionId, caller)) return false
  if (rt.hasDeliveredStagedPrivateReply?.(replyTo, caller, source.senderSessionId)) return false
  if (attachmentTerminal !== undefined && (stage || pending)) {
    const verified = stagedPrivateReplyAttachments(rt, id, { kind: 'bot', ...source })
    if (!verified && !pending) return false
    return rt.finishStagedPrivateReply({
      sessionId: id,
      source: { kind: 'bot', ...source },
      text,
      long,
      terminalSeq: attachmentTerminal,
    }).catch((error) => {
      rt.noteFailure?.({
        source: 'turn',
        level: 'warn',
        code: 'STAGED_PRIVATE_REPLY_HELD',
        sessionId: id,
        text: 'Private reply retained for proof before any retry: ' + String(error?.message ?? error).slice(0, 180),
      })
    })
  }

  // 精确回到发件会话；只接受宿主已核验属于该发送者的私聊或发起时所属分段线程。
  const back = rt.roomOf(source.senderRoomId)?.sessions?.[source.senderSessionId]
  const senderChat = back === undefined && rt.chatOwners.get(source.senderChatSessionId) === source.senderSessionId
    ? source.senderChatSessionId
    : undefined
  const asker = source.senderPart === undefined ? undefined : rt.botOf(source.senderSessionId)
  const part = back === undefined && senderChat === undefined && asker !== undefined
    ? threadCurrentOfPart(asker, source.senderPart)
    : undefined
  const target = back ?? senderChat ?? part
  const fromId = caller
  const toId = source.senderSessionId
  const targetSessionId = target ?? rt.chatOf?.(toId) ?? toId
  const name = rt.botOf(fromId)?.name ?? 'The other Bot'
  const guards = guardsOf(rt)
  const exchangeKey = typeof source.exchangeId === 'string' && source.exchangeId !== ''
    ? `${fromId ?? ''}\0${toId ?? ''}\0${source.exchangeId}`
    : undefined
  const deliveredReply = rt.deliveredReplyOf?.(fromId, toId, source.exchangeId)
  const alreadySent = deliveredReply !== undefined
    || (rt.deliveredReplyOf === undefined && rt.wasReplyDelivered?.(fromId, toId, source.exchangeId) === true)
  if ((exchangeKey !== undefined && guards.exchanges.has(exchangeKey)) || alreadySent) {
    if (typeof source.exchangeId === 'string' && source.exchangeId !== '') {
      rt.closeWork?.(source.exchangeId, name, relayToolText(deliveredReply?.text || text))
    }
    return false
  }
  const failureRequestId = typeof options?.failure?.requestId === 'string' && options.failure.requestId !== ''
    ? options.failure.requestId
    : undefined
  const dedupKey = typeof options?.dedupKey === 'string' && options.dedupKey !== '' ? options.dedupKey : undefined
  const ownParent = liveParentOf(rt, source.exchangeId)
  const matchSameScope = entry => entry.fromId === fromId && entry.toId === toId
    && entry.work === ownParent
    && sameConversation(rt.state, toId, entry.targetSessionId, targetSessionId)
    && parentCoveredBy(rt, ownParent, entry.exchangeId)
  const matchedReq = failureRequestId === undefined ? undefined
    : guards.failureRequests.findLast(entry => entry.requestId === failureRequestId && matchSameScope(entry))
  const matchedTurn = dedupKey === undefined ? undefined
    : guards.turnFailures.findLast(entry => entry.dedupKey === dedupKey && matchSameScope(entry))
  const matchedInMemory = matchedReq !== undefined || matchedTurn !== undefined
  const matchedLedger = matchedInMemory || failureRequestId === undefined ? undefined
    : (rt.deliveredFailuresOf?.(fromId, toId, failureRequestId, targetSessionId, ownParent) ?? [])
        .findLast(entry => parentCoveredBy(rt, ownParent, entry.replyTo))
  if (matchedInMemory || matchedLedger !== undefined) {
    dropSuppressedWork(rt, source.exchangeId, name, text)
    return false
  }
  const peerOrigin = peerOriginForReply(rt, source.exchangeId, fromId, toId)
  const work = rt.closeWork?.(source.exchangeId, name, text)
  if (work && (options.failure || dedupKey) && rt.state?.works?.[work]?.to === toId) {
    rt.alertWork(work, text)
  }
  if (exchangeKey !== undefined) {
    guards.exchanges.add(exchangeKey)
    if (guards.exchanges.size > MAX_REPLY_GUARDS) guards.exchanges.delete(guards.exchanges.values().next().value)
  }
  const failureEntry = failureRequestId === undefined ? undefined
    : { fromId, toId, targetSessionId, requestId: failureRequestId, work, exchangeId: source.exchangeId }
  if (failureEntry !== undefined) pushLimited(guards.failureRequests, failureEntry)
  const turnEntry = dedupKey === undefined ? undefined
    : { fromId, toId, targetSessionId, dedupKey, work, exchangeId: source.exchangeId }
  if (turnEntry !== undefined) pushLimited(guards.turnFailures, turnEntry)
  // A reply that arrives after the user gave up the wait is a late answer: it closes
  // nothing, opens nothing, and says on it that the wait was already over.
  const late = work === undefined ? rt.abandonedWork?.(source.exchangeId) : undefined
  const marker = late === undefined ? '' : LATE_ANSWER
  const body = marker === '' ? (long?.text ?? text) : `${marker}${long?.text ?? text}`
  const length = long === undefined ? undefined : late === undefined ? long.length : (long.length ?? text.length) + marker.length
  const exchangeId = randomUUID()
  void rt.deliver({
    fromId,
    toId,
    ...(target ? { sessionId: target } : {}),
    text: body,
    ...(length === undefined ? {} : { files: long.files, length }),
    role: 'reply',
    replyTo: source.exchangeId,
    ...(peerOrigin ? { peerOrigin } : {}),
    exchangeId,
    ...(work ? { work } : {}),
    ...(failureRequestId === undefined ? {} : { failureRequestId }),
  }).catch((error) => {
    rt.warn('ds-bot: reply delivery failed: %s', error)
    if (error?.code === 'QUEUED_RECIPIENT_UNVERIFIED') return
    rt.forgetDelivery?.(exchangeId)
    const fallbackExchangeId = `${exchangeId}:fallback`
    const said = `${name} could not send its reply to you (${failureLine(turnFailure(error))}); what it had answered:\n`
    void rt.deliver({
      fromId,
      toId,
      ...(target ? { sessionId: target } : {}),
      text: `${said}${long?.text ?? text}`,
      ...(long?.length === undefined ? {} : { files: long.files, length: said.length + long.length }),
      role: 'reply',
      replyTo: source.exchangeId,
      exchangeId: fallbackExchangeId,
      ...(peerOrigin ? { peerOrigin } : {}),
      ...(work ? { work } : {}),
      ...(failureRequestId === undefined ? {} : { failureRequestId }),
    }).catch((again) => {
      rt.warn('ds-bot: reply failure notice not delivered: %s', again)
      // 兜底通知由重启队列保留，直到收件人真正接收。
      rt.answerMissed?.(source.exchangeId)
      if (exchangeKey !== undefined) guards.exchanges.delete(exchangeKey)
      if (failureEntry !== undefined) removeItem(guards.failureRequests, failureEntry)
      if (turnEntry !== undefined) removeItem(guards.turnFailures, turnEntry)
    })
  })
  return true
}

// A group's own Session never reaches a model, so the snapshot DSH prepared there
// rides with the user's queued message to the members who answer it.
export function attachReference(queued, source, text) {
  const post = queued?.findLast(item => item.botId === undefined && item.kickoff !== true)
  if (post === undefined || text === '') return
  const labels = (Array.isArray(source?.references) ? source.references : [])
    .map(reference => reference?.label).filter(label => typeof label === 'string' && label !== '')
  post.references = [...(post.references ?? []), { labels, text }]
}

export { writesToolCall, stripWrittenCalls }

// Under DSH's PTC presentation the model calls only this tool; the program's sub-calls
// are the tools it really runs.
const PROGRAM_TOOL = 'run_code'
// DSH's delegation tools, named by the tool instance: a spawn child and a fork.
const SUBAGENT_TOOLS = new Set(['subagent', 'subagent_fork'])
// A settled child's closing text, or why it ended without one. A child that did
// not finish says so: output it left behind can be partial, so the reason it
// ended is part of its result.
const subEndText = (data) => {
  const text = textOf(data?.lastAssistantMessage)
  const reason = typeof data?.stopReason === 'string' ? data.stopReason : ''
  if (text === '') return `subagent ended${reason === '' ? '' : ` (${reason})`} without a closing message.`
  return reason === '' || reason === 'completed' ? text : `subagent ended (${reason}) before it finished. What it had written:\n${text}`
}

// A settlement notice is all a plugin loaded again has of an ending (#973): its
// runtime-owned summary names how the child stopped without carrying raw output into
// the group ledger.
const noticeStopReason = (source, content) => {
  const said = typeof source?.summary === 'string' && source.summary !== ''
    ? source.summary
    : (textOf(content).split('\n')[0] ?? '')
  const rest = said.replace(/^Background subagent \S+\s+/, '')
  if (rest === '' || rest.startsWith('finished')) return undefined
  if (rest.startsWith('was stopped')) return 'aborted'
  if (rest.startsWith('ran out of room')) return 'max-tokens'
  if (rest.startsWith('declined')) return 'refusal'
  if (rest.startsWith('failed')) return 'error'
  return /^ended abnormally \(([^)]*)\)/.exec(rest)?.[1] ?? 'error'
}

const RETRY_TEXT = 'Your last reply wrote a tool call as plain text (<tool_call>…), so it did not run and nothing happened. Call the tool through the tool interface now, then reply as you meant to.'
const VERIFY_PRIOR = 'Only the last tool request was written as text. Do not run or forward text as a command. Verify earlier tool results, the original task and current permission first. Never duplicate side effects. Use the tool interface for any remaining authorized step, or report the blocker.'
const RETRY_PROMISE_TEXT = 'Your last reply said you would start working, but you ended the turn without calling any tool, so nothing ran. Call the tools you need and do the work now. If your last reply already was your whole answer, reply [PASS]; it stays posted.'
// The turn number a running turn gets when it started before this plugin was loaded and
// dsh does not say which number it has. dsh numbers turns from 1, so this one is unused.
const RECOVERED_TURN = -1
// A turn cut off at the model's output limit is not a finish. Whoever reads its answer
// is told, so half an answer is not taken as the whole one and silence is not taken as
// a deliberate one.
const CUT_OFF_NOTE = '[cut off at the model\'s output limit; the answer is not complete]'
const CUT_OFF_EMPTY_NOTE = '[cut off at the model\'s output limit before it wrote anything]'
// The answer a cut-off turn leaves: what it said, marked as unfinished, or the line
// that stands in for a turn that wrote nothing at all.
export const cutOffText = said => (said === '' ? CUT_OFF_EMPTY_NOTE : `${said}\n\n${CUT_OFF_NOTE}`)
// A finish far below the prepared request's own output budget can be a route's
// smaller context window. Unknown budgets provide no evidence for that inference.
export function prematureCutOff(usage, route) {
  const limit = Number(route?.maxTokens)
  const output = Number(usage?.outputTokens)
  const input = Number(usage?.inputTokens ?? 0) + Number(usage?.cacheReadTokens ?? 0) + Number(usage?.cacheWriteTokens ?? 0)
  return Number.isFinite(limit) && limit > 0 && Number.isFinite(output) && output >= 0
    && output < limit / 8 && input >= limit
}

// A reply that only promises to start investigating/checking/running tools now without
// actually calling a tool or handing off with @Name (#469). A verb followed by 过了,
// 完了, 完毕 or 好了 reports work that is done; 查看过去… still promises. A miss leaves
// the work undone, while a wrong match only costs a turn the member can pass, so the
// rest of the reply is not judged.
const PROMISED_WORK = /(?:^(?:收到|好的|明白|好|行|没问题|了解)[，,、。.!！：\s]*(?:我(?:现在|这就|先|马上|立刻|去|来)?(?:开始|着手|去|来|准备)?(?:排查|检查|调查|查看|看看|搜索|搜一下|分析|处理|执行|运行|跑一下|修改|修复|实现|编写|整理|验证|测试|读一下|翻一下)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了)|(?:现在|马上|立刻)?(?:开始|着手)(?:执行|处理|排查|检查|调查|干活|开工)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了)|开工(?:[。！!，,\s]|$))|^(?:开工(?:[。！!，,\s]|$)|我(?:现在|这就|先|马上|立刻)(?:开始|着手|去)(?:排查|检查|调查|查看|搜索|分析|处理|执行|运行|修改|修复|实现|编写|整理|验证|测试)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了))|\b(?:(?:i\s+will|i'll|let\s+me|going\s+to)\s+(?:start|begin|check|look\s+into|investigate|search|run|inspect|read|fix|implement|work\s+on)\b|(?:starting|beginning)\s+(?:the\s+)?(?:investigation|check|search|work|execution|analysis)\b|^on\s+it[,.\s!]+(?:i'll|i\s+will|let\s+me|starting|checking)\b))/i
export const promisesWork = text => typeof text === 'string' && text.trim().length <= 240 && PROMISED_WORK.test(text.trim())

// 无持久副作用的来源分类，运行面与只读验证可复用。
export const standalonePeerReceiptSource = (rt, id, info) => {
  const self = rt.selfOf(id)
  return self !== undefined && rt.chatOwners.get(id) === self && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)
    && info?.kind === SOURCE_KIND && info.role === 'reply' && info.audience !== 'user'
    && info.abandoned !== true && info.work === undefined && !rt.ownsWork?.(self, rt.workOf?.(info))
    && info.roomId === undefined && info.senderRoomId === undefined
    && typeof info.senderSessionId === 'string' && info.senderSessionId !== self
    && rt.botOf(info.senderSessionId) !== undefined
}

export function install(rt) {
  installCanceledDirectWorks(rt)
  const { ctx, state } = rt
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/result') rt.noteUserReport?.(session.id, event)
  })

  // The retry goes where the turn's trigger came from: a group round's waiter or a
  // Bot's request keeps its exchange; anything else is a nudge in the Bot's own chat.
  const retryTurn = (id, info, note, text) => {
    const heldRetry = rt.botOf(rt.selfOf(id))?.upstreamRetry
    const probe = heldRetry?.writtenRetry && heldRetry.sessionId === id && !heldRetry.needsReview
      && heldRetry.writtenFor === info?.exchangeId ? heldRetry.probeExchangeId : undefined
    const keeps = info !== undefined && (info.role === 'room' || expectsReply(info))
    return rt.deliver({
      ...(keeps && info.senderSessionId ? { fromId: info.senderSessionId } : {}),
      ...(keeps && info.peerRequest === true ? { fromSessionId: info.senderChatSessionId, peerRequest: true, replyOptional: info.replyOptional === true } : {}),
      toId: rt.selfOf(id),
      sessionId: id,
      role: keeps ? info.role : 'retry',
      ...(keeps && info.roomId ? { roomId: info.roomId } : {}),
      ...(keeps && info.exchangeId ? { exchangeId: info.exchangeId } : probe ? { exchangeId: probe } : {}),
      ...(info?.work ? { work: info.work } : {}),
      ...(keeps && info.audience ? { audience: info.audience } : {}),
      ...(keeps && info.askedBy ? { askedBy: info.askedBy } : {}),
      ...(keeps && info.senderRoomId ? { fromRoomId: info.senderRoomId } : {}),
      ...(keeps && info.senderPart ? { fromPart: info.senderPart } : {}),
      note,
      retried: true,
      text,
    })
  }
  const retryWrittenCall = (id, info, verify) => retryTurn(id, info, verify ? 'check earlier results' : 'your tool call did not run', verify ? VERIFY_PRIOR : RETRY_TEXT)
  const retryPromisedWork = (id, info) => retryTurn(id, info, 'you stopped before calling any tool', RETRY_PROMISE_TEXT)

  /** @type {Map<string, {turn?:number, pending?:any, pendingText?:string, info?:any, texts:string[], opened?:boolean, joined?:{info:any, from:number}[]}>} */
  const live = new Map()
  // 只有看板核对过的本次私聊补投能静默收尾。标记不进会话，不从回复文字或信封字段恢复。
  const acceptedOrders = new WeakMap()
  rt.noteAcceptedOrder = (session, turn, source, admittedAt) => {
    const entry = live.get(session.id), info = entry?.info
    if (!info || entry.turn !== turn || entry.carried || entry.joined?.length || entry.later?.length ||
        entry.toolCount || entry.texts.length || entry.nativePeerReply || entry.scheduleInputs?.length ||
        !isDeepStrictEqual(info, source)) return false
    const { exchangeId, senderSessionId } = info
    const owner = rt.selfOf(session.id)
    const work = state.works?.[exchangeId]
    // 保留其他工作等候的结果和所有尚未交付的内容。只有同一笔、无依赖的空工作可释放。
    const clear = () => rt.chatOf(owner) === session.id && work === state.works?.[exchangeId] &&
      !privateReplyCanceled(rt, exchangeId, senderSessionId, owner) && !state.stagedPrivateReplySettlements?.[exchangeId] &&
      !Object.values(state.works ?? {}).some(other => other?.parent === exchangeId || other?.open?.includes(exchangeId)) &&
      (!work || (work.from === senderSessionId && work.to === owner && Number.isSafeInteger(work.at) && work.at <= admittedAt &&
        work.fromPart === info.senderPart && !work.fromRoom && !work.room && !work.parent && !work.child && !work.privateReplyAttachments &&
        !work.held && !work.progress?.length && work.open?.length === 0 && work.results?.length === 0))
    if (!clear()) return false
    acceptedOrders.set(info, { session, turn, retire() { if (work && clear()) rt.dropWork(exchangeId) } })
    return true
  }
  /** @type {Map<string, {sessionId:string, resolve:(text:string|null)=>void, fail:(failure:any)=>void, touch:()=>void, approval:()=>void}>} member turn waiters keyed by exchange id */
  const roomWaiters = new Map()
  /** @type {Map<string, {roomId:string, replies:any[], members:string[], speaking:string|null}>} */
  const roomProgress = new Map()
  /** @type {Map<string, {text:string, botId?:string, name?:string, reportBack?:boolean, kickoff?:boolean, references?:{labels:string[], text:string}[]}[]>} messages a room's next relay posts */
  const roomInbox = new Map()
  const queueRoomMessage = (roomId, item) => roomInbox.set(roomId, [...(roomInbox.get(roomId) ?? []), item])
  // Member turns of a group round the user stopped: what they end with stays out of the group.
  const stoppedRoomTurns = new Set()
  // Running DSH subagents spawned by each Bot Session: parentSessionId → Map<childId, {childId, label?, since}>.
  /** @type {Map<string, Map<string, {childId:string, label?:string, since:number}>>} */
  const subagentsByParent = new Map()
  /** @type {Map<string, string>} childId → parentSessionId */
  const subagentParent = new Map()
  // Subagent child IDs and parent Sessions whose subagents were stopped by the user;
  // late settlement notices from these stopped children must not wake the parent (#701).
  const stoppedSubagents = new Set()
  const stoppedSubagentParents = new Set()
  // Exchanges whose promise-only opening the group already got before the retry: the
  // retried turn counts it as shown, so a [PASS] there still hands the result back.
  const promisedOpenings = new Set()
  // Internal background upstream auto-continue exchanges so they remain folded in exchangeTurns.
  const internalAutoContinueExchanges = new Set()
  const rememberInternalAutoContinue = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    internalAutoContinueExchanges.add(exchangeId)
    if (internalAutoContinueExchanges.size > 500) {
      internalAutoContinueExchanges.delete(internalAutoContinueExchanges.values().next().value)
    }
  }

  const STOPPED_KEPT = 200
  const rememberStopped = (set, value) => {
    set.add(value)
    if (set.size > STOPPED_KEPT) set.delete(set.values().next().value)
  }

  const subagentLabelFromCall = (entry) => {
    const call = [...(entry?.calls?.values() ?? [])].findLast(item => item.name === 'subagent')
    if (call === undefined) return undefined
    try {
      const args = JSON.parse(call.args || '{}')
      const raw = [args.description, args.label, args.prompt, args.task].find(value => typeof value === 'string' && value.trim() !== '')
      return raw?.replace(/\s+/g, ' ').trim().slice(0, 120)
    } catch {
      return undefined
    }
  }

  const noteSubagentStart = (parentId, childId, label, since = Date.now()) => {
    if (typeof parentId !== 'string' || parentId === '' || typeof childId !== 'string' || childId === '') return
    if (stoppedSubagents.has(childId) || (!rt.isBotSession(parentId) && !rt.roomOf(parentId))) return
    subagentParent.set(childId, parentId)
    let map = subagentsByParent.get(parentId)
    if (map === undefined) subagentsByParent.set(parentId, map = new Map())
    const existing = map.get(childId)
    map.set(childId, {
      childId,
      label: label || existing?.label || subagentLabelFromCall(live.get(parentId)),
      since: existing?.since ?? since,
    })
    if (rt.activeRoomOf?.(parentId) !== undefined || rt.groupOwners.has(parentId)) rt.workRoomTurn?.(parentId, 'subagent')
  }

  // The settlement notice can arrive before subagent/end, so the label must outlive the
  // active entry; it is spent when the ending is read (#973).
  const endedSubagentLabels = new Map()
  const noteSubagentEnd = (childId) => {
    if (typeof childId !== 'string' || childId === '') return
    const parentId = subagentParent.get(childId)
    if (parentId === undefined) return
    const map = subagentsByParent.get(parentId)
    const label = map?.get(childId)?.label
    if (typeof label === 'string' && label !== '') {
      endedSubagentLabels.set(childId, label)
      while (endedSubagentLabels.size > 100) endedSubagentLabels.delete(endedSubagentLabels.keys().next().value)
    }
    map?.delete(childId)
    if (map !== undefined && map.size === 0) subagentsByParent.delete(parentId)
  }

  // The group sees one row for a failed helper: whichever ending names it first posts
  // it, and the other one adds nothing (#973).
  const notedSubagentFailures = new Set()
  const noteSubagentFailure = (parentId, childId, { stopReason, helper, closing }) => {
    if (typeof childId !== 'string' || childId === '' || notedSubagentFailures.has(childId)) return
    rememberStopped(notedSubagentFailures, childId)
    void rt.subagentFailureNotice(parentId, { stopReason, helper, closing })
      .catch(error => rt.warn('ds-bot: background helper failure not posted: %s', error))
  }

  const hasSubagents = id => (subagentsByParent.get(id)?.size ?? 0) > 0

  const subagentDoingOf = (id) => {
    const active = [...(subagentsByParent.get(id)?.values() ?? [])].at(-1)
    if (active === undefined) return undefined
    return { since: active.since, tool: 'subagent', ...(active.label ? { note: active.label.slice(0, 120) } : {}) }
  }

  async function stopSubagents(sessionId) {
    const map = subagentsByParent.get(sessionId)
    const childIds = [...(map?.keys() ?? [])]
    for (const agent of ctx.get?.('agents')?.list?.() ?? []) {
      const header = agent?.session?.header
      // A fork names its parent too, but it is the user's own Session, not work to stop.
      if (header?.parentSession === sessionId && header.origin === 'subagent' && typeof agent.id === 'string' && !childIds.includes(agent.id)) {
        childIds.push(agent.id)
      }
    }
    if (childIds.length === 0) return false
    subagentsByParent.delete(sessionId)
    stoppedSubagentParents.add(sessionId)
    for (const childId of childIds) {
      rememberStopped(stoppedSubagents, childId)
      // Not in the plugin's inject list, where ctx.subagents throws; interrupt can throw too.
      try { await ctx.get?.('subagents')?.interrupt?.(childId, { kind: 'user', parentSessionId: sessionId }) } catch {}
      const childAgent = ctx.get?.('agents')?.get?.(childId)
      if (childAgent !== undefined) {
        try { childAgent.cancel?.({ kind: 'user' }) } catch {}
      }
    }
    const parent = await rt.resolveAgent(sessionId).catch(() => undefined)
    for (const message of [...(parent?.inbox?.nextStep ?? []), ...(parent?.inbox?.nextTurn ?? [])]) {
      if (message?.source?.kind === 'subagent-settled' || stoppedSubagents.has(message?.source?.senderSessionId)) {
        parent.inbox.remove(message.id)
      }
    }
    return true
  }

  // A plugin update replaces the files under a running dsh and loads the plugin again
  // in place: the process keeps its turns and child agents, while the maps above start
  // empty. Adopt what dsh still runs from its live Agents, so Stop, the group view and
  // a late child settle still see it: a subagent child belongs to the Session in its
  // header, and a Bot Session whose Agent runs is mid-turn. A running call is not in
  // dsh's registry, so an adopted turn shows as working without its call line.
  async function adoptLiveWork() {
    const agents = ctx.get?.('agents')
    if (agents?.list === undefined) return
    await rt.load()
    const known = id => rt.isBotSession(id) || rt.roomOf(id) !== undefined
    for (const agent of agents.list()) {
      if (agent?.status !== 'running') continue
      const sessionId = agent?.session?.id ?? agent?.id
      const header = agent?.session?.header
      const parentId = header?.parentSession
      if (typeof parentId === 'string' && header?.origin === 'subagent' && known(parentId)) {
        noteSubagentStart(parentId, sessionId, undefined, Date.now())
        continue
      }
      if (typeof sessionId !== 'string' || !known(sessionId)) continue
      const entry = liveOf(sessionId)
      if (entry.turn !== undefined) continue
      entry.turn = RECOVERED_TURN
      // Its input was consumed before the reload; a later request joins this turn.
      entry.opened = true
      entry.since ??= Date.now()
      // Restore routing info for an adopted `bot-handoff` task so its completion
      // still delivers the real reply (including async `attachLong` for >20k outputs).
      const adoptedTask = rt.taskBySession?.(sessionId)?.task
      if (adoptedTask?.origin === 'bot-handoff' && adoptedTask.exchangeId !== undefined && rt.ownsWork?.(rt.selfOf(sessionId), adoptedTask.exchangeId)) {
        const asker = rt.workAsker?.(adoptedTask.exchangeId)
        if (asker !== undefined) {
          entry.info = asker
          if (entry.texts.length === 0 && typeof agent.session?.snapshotEvents === 'function') {
            const events = agent.session.snapshotEvents()
            const startAt = events.findLastIndex(ev => ev?.type === 'turn/start')
            for (const ev of events.slice(startAt + 1)) {
              if (ev?.type !== 'assistant/message') continue
              const said = textOf(ev.data?.message?.content).trim()
              if (said !== '' && said !== HANDOFF_ACK) entry.texts.push(absoluteLinks(relayToolText(said), rt.sessionFolder?.(agent.session)))
            }
          }
        }
      }
      setActivity(sessionId, 'thinking')
    }
  }

  // A stopped round stops the member work it started: the turn that answers it, or the
  // delivery still waiting for the member's Session. An earlier turn there keeps going.
  // An exchange whose turn already ended stays in the set, so it is bounded.
  async function stopRoomTurn(sessionId, exchangeId) {
    rememberStopped(stoppedRoomTurns, exchangeId)
    const entryBefore = live.get(sessionId)
    const dedicated = rt.groupOwners.get(sessionId)
    const ownsThisTurn = entryBefore?.info?.exchangeId === exchangeId || (dedicated !== undefined && entryBefore?.turn === undefined)
    const groupOwner = ownsThisTurn ? (rt.activeRoomOf?.(sessionId) ?? dedicated) : undefined
    if (ownsThisTurn) await stopSubagents(sessionId)
    if (groupOwner !== undefined) {
      await rt.stopMemberRoomTasks?.(groupOwner.roomId, groupOwner.botId, 'group round stopped')
    }
    const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
    if (agent === undefined) return
    const entry = live.get(sessionId)
    if (entry?.turn !== undefined && entry.info?.exchangeId === exchangeId) {
      try {
        cancelRoomAgent(agent, { kind: 'hook', reason: 'ds-bot/stopped' }, !rt.groupOwners.has(sessionId), entry.info.roomId, exchangeId)
      } catch (error) {
        stoppedRoomTurns.delete(exchangeId)
        throw error
      }
      return
    }
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      if (message.source?.exchangeId === exchangeId && agent.inbox.remove(message.id)) stoppedRoomTurns.delete(exchangeId)
    }
  }

  // Per DSH Agent, the turn one of its Sessions is running, for the phone.
  const agentWorkView = () => {
    const agents = {}
    for (const [id, entry] of live) {
      const agent = entry.turn === undefined ? undefined : rt.agentOf?.(id)
      if (agent !== undefined) agents[agent.id] = { since: entry.since, ...doingOf(entry) }
    }
    return agents
  }

  // The phone's Stop for a DSH Agent: end the running turn of each of its Sessions.
  async function stopAgent(agentId) {
    await rt.load()
    const running = (rt.agentById?.(agentId)?.sessions ?? []).filter(id => live.get(id)?.turn !== undefined)
    for (const sessionId of running) {
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      agent?.cancel?.({ kind: 'user' })
    }
    return running.length > 0
  }

  // A card stops only the turn that raised it. Preserve queued work as the
  // normal DSH composer Stop does, and recheck after resolving the Agent.
  async function stopApprovalTurn(botId, sessionId, approval) {
    if (approval?.sessionId !== sessionId || typeof approval.id !== 'string' || !approval.id
      || typeof approval.callId !== 'string' || !approval.callId
      || !Number.isSafeInteger(approval.turn) || approval.turn < 1) return false
    if (live.get(sessionId)?.turn !== approval.turn) return false
    const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
    if (agent?.session?.id !== sessionId || typeof agent.cancel !== 'function'
      || rt.chatOf(botId) !== sessionId || live.get(sessionId)?.turn !== approval.turn) return false
    const claim = rt.claimApprovalStop(botId, approval)
    if (claim === undefined) return false
    let nativeDispatched = false
    try {
      if (claim.stopNative !== undefined) {
        nativeDispatched = claim.stopNative()
        if (!nativeDispatched) {
          claim.release()
          return false
        }
      }
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    } catch (error) {
      if (!nativeDispatched) claim.release()
      throw error
    }
    return true
  }

  // The phone's Stop for a Bot's own-chat turn: the same cancel the group's
  // member stop uses — end the running turn and any subagents it spawned.
  async function stopChat(botId, { reviewTurn, reviewSessionId, reviewQuery = false, reviewOriginalId, reviewRequestId, approval } = {}) {
    await rt.load()
    const sessionId = rt.chatOf(botId)
    if (sessionId === undefined) return false
    if (approval !== undefined) {
      if (reviewTurn !== undefined || reviewSessionId !== undefined || reviewQuery || reviewOriginalId !== undefined || reviewRequestId !== undefined) return false
      return stopApprovalTurn(botId, sessionId, approval)
    }
    const turnRunning = live.get(sessionId)?.turn !== undefined
    const subRunning = hasSubagents?.(sessionId) === true
    if (reviewOriginalId !== undefined || reviewRequestId !== undefined) {
      const unavailable = { state: 'unavailable' }
      if (reviewTurn !== undefined || reviewSessionId !== sessionId || typeof reviewOriginalId !== 'string'
          || !/^message-schedule-[a-f0-9]{64}$/.test(reviewOriginalId)
          || (!reviewQuery && typeof reviewRequestId !== 'string')) return unavailable
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      if (!agent || agent.session.id !== sessionId || rt.chatOf(botId) !== sessionId) return unavailable
      const events = agent.session.snapshotEvents()
      const claims = events.filter(e => e.type === 'user/message' && e.data.id === reviewOriginalId && e.data.source?.kind === 'schedule')
      if (claims.length !== 1) return unavailable
      const checkpoints = new Map()
      for (const e of events) {
        const cp = e.data
        if (e.type === 'plugin:ds-bot/direct-checkpoint' && cp.sessionId === sessionId && typeof cp.id === 'string') checkpoints.set(cp.id, cp)
      }
      const proposals = [...checkpoints.values()].filter(cp =>
        ['response-tool-review', 'cancelled'].includes(cp.state) && cp.originalInputIds?.length === 1
        && cp.originalInputIds[0] === reviewOriginalId && cp.response?.id === cp.id
        && cp.response.sessionId === sessionId && Array.isArray(cp.response.content)
        && cp.response.content.some(block => block?.type === 'tool-call'))
      if (proposals.length !== 1) return unavailable
      const saved = proposals[0]
      if (reviewRequestId !== undefined && reviewRequestId !== saved.id) return unavailable
      const busy = live.get(sessionId)?.turn !== undefined || hasSubagents?.(sessionId) === true
      const state = await agent.heldDirectReview?.(saved.id, { query: reviewQuery, busy, originalInputId: reviewOriginalId })
      if (!state || state === 'unavailable' || rt.chatOf(botId) !== sessionId) return unavailable
      const tools = saved.response.content.filter(block => block?.type === 'tool-call' &&
        typeof block.name === 'string' && block.name.length <= 120).map(block => block.name)
      if (state === 'cancelled' && !reviewQuery) rt.retireSettledDirectRecovery?.(agent, saved.id)
      return { state, originalInputId: reviewOriginalId, requestId: saved.id, proposedTools: [...new Set(tools)] }
    }
    if (reviewTurn !== undefined || reviewSessionId !== undefined || reviewQuery) {
      if (!Number.isSafeInteger(reviewTurn) || reviewTurn < 1 || reviewSessionId !== sessionId) return { state: 'unavailable' }
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      if (!agent || agent.session.id !== sessionId || rt.chatOf(botId) !== sessionId) return { state: 'unavailable' }
      const events = agent.session.snapshotEvents()
      const reason = events.find(event => event.type === 'turn/end' && event.data?.turn === reviewTurn)?.data?.reason
      const requestId = reason?.kind === 'error' && reason.error?.code === 'DIRECT_RECOVERY_REVIEW_REQUIRED' ? reason.error.requestId : undefined
      if (typeof requestId !== 'string') return { state: 'unavailable' }
      const busy = live.get(sessionId)?.turn !== undefined || hasSubagents?.(sessionId) === true
      const review = await agent.heldDirectReview?.(requestId, { query: reviewQuery, busy })
      if (review === 'cancelled' && rt.chatOf(botId) === sessionId) rt.retireSettledDirectRecovery?.(agent, requestId)
      return { state: review ?? 'unavailable' }
    }
    const stoppedBot = rt.botOf(botId)
    let cancelledUpstreamRetry = false
    if (stoppedBot?.upstreamRetry !== undefined) {
      const heldPeers = Array.isArray(stoppedBot.upstreamRetry.heldPeers) ? [...stoppedBot.upstreamRetry.heldPeers] : []
      delete stoppedBot.upstreamRetry
      cancelledUpstreamRetry = true
      void rt.save().catch(() => {})
      if (heldPeers.length > 0) {
        const stopName = stoppedBot.name ?? 'The other Bot'
        const stopNotice = stoppedPeerNotice(stopName)
        for (const heldSrc of heldPeers) {
          tellSender(sessionId, heldSrc, stopNotice)
        }
      }
    }
    if (!turnRunning && !subRunning) return cancelledUpstreamRetry
    await stopSubagents(sessionId)
    if (turnRunning) {
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      // Stop 属于整个聊天；先留存将被清除的原生同事续接归属，再按原逻辑取消。
      let nativeCanceled
      try { nativeCanceled = await rt.prepareNativePeerCancellation?.(agent) }
      catch (error) { rt.warn('ds-bot: native cancellation preparation failed: %s', error) }
      try { await rt.markStagedPrivateReceiptStop?.(agent) }
      catch (error) { rt.warn('ds-bot: private receipt stop proof unavailable: %s', error) }
      const queued = [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
      agent?.cancel?.({ kind: 'user' })
      if (queued.length) {
        const kept = new Set([...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].map(m => m.id))
        await rt.board?.stopped?.(botId, queued.filter(m => !kept.has(m.id)).map(m => m.source?.rpcId ?? m.source?.exchangeId ?? m.id),
          'Stopped before registration').catch(error => rt.warn('Task board: %s', error))
      }
      await rt.commitNativePeerCancellation?.(agent, nativeCanceled)
    }
    return true
  }

  const liveOf = id => {
    let entry = live.get(id)
    if (entry === undefined) live.set(id, entry = { texts: [], shown: 0 })
    return entry
  }

  // What each running Bot is doing right now, for its mascot. Process-local: it is
  // rebuilt from live events and never saved.
  /** @type {Record<string, string>} */
  let activity = {}
  const activityOf = (tool) => {
    if (/^(message_bot|stop_bot|create_bot|update_bot|create_group|update_group|delete_group|post_to_group)$/.test(tool)) return 'sending'
    if (tool === 'group_relay') return 'orbit'
    if (/search|fetch|browse|browser|read|grep|glob|list/i.test(tool)) return 'searching'
    return 'working'
  }
  const setActivity = (id, value) => {
    if (activity[id] === value) return
    const next = { ...activity }
    if (value === undefined) delete next[id]
    else next[id] = value
    activity = next
  }
  // An activity line starts with the tool's name, so only that name may mark a team
  // call. Reading the whole line would treat a `dsbot/` path in a shell argument as the
  // team server and hide real work from the group.
  const LOCAL_TEAM_TOOL = /^(?:mcp(?:__|_)dsbot(?=[_:]|$)|dsbot(?=[_:]|$))/i
  const localTeamCall = text => LOCAL_TEAM_TOOL.test(String(text ?? '').trim().split(/\s+/)[0] ?? '')
  const LOCAL_READ_TOOL = /^(?:read|view|cat|search|grep|glob|ls|find|list|fetch|browse|web_?search|web_?fetch|notebookread)\b/i
  // A local CLI's activity line is `▸ <tool> <detail>`; keep it short and route read
  // tools to the searching state instead of the generic working one.
  const localActivityOf = (raw) => {
    const line = String(raw ?? '').replace(/^\s*▸\s*/, '').replaceAll('`', '').replace(/\s+/g, ' ').trim()
    if (line === '') return undefined
    return { tool: LOCAL_READ_TOOL.test(line) ? 'read' : 'cli', note: line.slice(0, 120) }
  }

  // The newest call still running, a program's sub-calls included, is what the Session
  // is doing; a local agent CLI's own tool run stands in while no bridged call runs.
  const showCall = (id, entry) => {
    const name = [...(entry.calls?.values() ?? [])].at(-1)?.name ?? entry.localDoing?.tool
    entry.tool = name
    if (name !== undefined) setActivity(id, name === 'ask_user' || name === 'show_view' ? undefined : activityOf(name))
    else if (entry.turn !== undefined) setActivity(id, 'thinking')
  }
  const startCall = (id, entry, callId, name, args) => {
    entry.lastActivityAt = Date.now()
    if (typeof callId === 'string') (entry.calls ??= new Map()).set(callId, { name, args })
    showCall(id, entry)
  }
  const endCall = (id, entry, callId) => {
    entry.lastActivityAt = Date.now()
    if (callId !== undefined) entry.calls?.delete(callId)
    showCall(id, entry)
  }

  // A local agent CLI streams its thoughts and tool runs inside one LLM call, without
  // DSH tool/call events: mirror them onto the live turn so the group clock, work
  // grace, tool count and status views see what the CLI is doing.
  const noteLocalAgentEvent = (id, event) => {
    const entry = live.get(id)
    if (entry?.turn === undefined || event === undefined) return
    entry.lastActivityAt = Date.now()
    if (event.type === 'idle') {
      if (entry.localDoing !== undefined || entry.bgWait !== undefined) {
        entry.localDoing = undefined
        entry.bgWait = undefined
        showCall(id, entry)
      }
      return
    }
    if (rt.activeRoomOf?.(id) !== undefined || rt.groupOwners.has(id)) rt.touchRoomTurn?.(id)
    if (event.type === 'text') {
      if (entry.bgWait !== undefined) {
        entry.bgWait = undefined
        showCall(id, entry)
      }
      return
    }
    if (event.type === 'status' && event.waitingBg === false) {
      if (entry.bgWait !== undefined) {
        entry.bgWait = undefined
        showCall(id, entry)
      }
      return
    }
    if (event.type === 'status' && event.waitingBg === true) {
      const now = Date.now()
      const note = String(event.lastProgressNote ?? event.text ?? '').replace(/^\s*▸\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 120)
      entry.bgWait = {
        waitingBg: true,
        bgStartedAt: Number.isFinite(event.bgStartedAt) ? event.bgStartedAt : (entry.bgWait?.bgStartedAt ?? entry.since ?? now),
        lastProgressAt: Number.isFinite(event.lastProgressAt) ? event.lastProgressAt : now,
        lastProgressNote: note || entry.bgWait?.lastProgressNote || entry.localDoing?.note || '',
        livenessVerdict: typeof event.livenessVerdict === 'string' ? event.livenessVerdict : (entry.bgWait?.livenessVerdict ?? 'waiting'),
        activeChildren: Array.isArray(event.activeChildren) ? event.activeChildren.map(String).filter(Boolean).slice(0, 4) : (entry.bgWait?.activeChildren ?? []),
      }
      entry.localDoing = { tool: 'cli', note: entry.bgWait.lastProgressNote || 'Waiting for background command' }
      showCall(id, entry)
      return
    }
    if (event.type !== 'activity' && event.type !== 'status') return
    const text = String(event.text ?? '').replace(/^\s*▸\s*/, '').trim()
    // A call to DS Bot's own MCP server is dispatched by DSH and counted there. An
    // adapter that knows the call is a team call marks it; the name fallback covers a
    // CLI that reports the tool name without that marker, and stays out of the way when
    // the adapter says the call is the CLI's own.
    // An exit receipt for an action already shown must not count as another tool run.
    if (event.team === true || event.commandResult === true) return
    if (event.team !== false && localTeamCall(text)) return
    const doing = localActivityOf(text)
    if (doing === undefined) return
    entry.localDoing = doing
    if (entry.bgWait !== undefined && !/^Waiting for background task/i.test(text)) {
      entry.bgWait = undefined
    }
    showCall(id, entry)
    if (event.type === 'activity' && event.failed !== true) {
      entry.toolCount = (entry.toolCount ?? 0) + 1
      if (rt.activeRoomOf?.(id) !== undefined || rt.groupOwners.has(id)) rt.workRoomTurn?.(id, doing.tool)
    }
  }

  const markExchangeTurn = (sessionId, turn) => {
    const turns = state.exchangeTurns[sessionId] ??= []
    if (!turns.includes(turn)) {
      turns.push(turn)
      // 回合号是历史展示的持久属性，不能因后续回合增多而把旧私密内容解封。
      void rt.save().catch(() => {})
    }
  }
  const unmarkExchangeTurn = (sessionId, turn) => {
    const turns = state.exchangeTurns[sessionId] ?? []
    if (!turns.includes(turn)) return
    state.exchangeTurns[sessionId] = turns.filter(other => other !== turn)
    void rt.save().catch(() => {})
  }

  // A request whose audience is the user is answered in the recipient's own chat: that
  // turn stays visible there and its reply is not routed back to the sender.
  const answersUser = info => info.role === 'request' && info.audience === 'user'
  // Roles whose turn owes the sender a reply: a 'stopped' notice asks the Bot to
  // acknowledge, exactly like a request.
  const expectsReply = info => info.role === 'request' || info.role === 'stopped'
  // 独立的同事回执只确认上一笔交换，不自动占用用户私聊的发言面。
  // 这里只按宿主来源判断回执类型。正文是否可转交另由 resolveStrandedColleagueReply 核验。
  const standalonePeerReceipt = (id, info) => standalonePeerReceiptSource(rt, id, info)
  // 只撤销本策略建立的展示标记；不触碰 request/group 的原生隐藏。
  const exposePeerReceipt = (id, entry) => {
    entry.peerReceiptPublic = true
    if (entry.turn === undefined) entry.peerReceiptPendingPublic = true
    if (entry.peerReceiptQuiet !== true) return
    entry.peerReceiptQuiet = false
    if (entry.turn !== undefined) unmarkExchangeTurn(id, entry.turn)
  }
  // A group Session (or a unified-brain session while running a room turn) speaks in its group.
  const speaksInGroup = (id, info) => info?.role !== 'board' && (rt.activeRoomOf?.(id, info) !== undefined || rt.groupOwners.has(id)) && !(info !== undefined && expectsReply(info))

  // The group hears what the member says while it works. A text with a tool call goes
  // on at once; one without may be the turn's last, so it waits for the next text or the
  // turn's end, which shows the rest as the turn's reply.
  const showSteps = (id, entry, upTo) => {
    const info = entry.info
    if (entry.suppressedSubagent || !speaksInGroup(id, info) || (info?.role === 'room' && stoppedRoomTurns.has(info.exchangeId))) return
    for (; entry.shown < upTo; entry.shown += 1) {
      const text = stripWrittenCalls(entry.texts[entry.shown])
      if (text !== '') void rt.roomStepText?.(id, info, text, entry.shown === 0)?.catch(error => rt.warn('ds-bot: step text from %s not posted: %s', id, error))
    }
  }

  // The reply a sender waits for, also when it wrote from a group, where it gets the
  // reply in its Session there while it is still a member. A sender that asked for it
  // while working on another Bot's request goes on with that work when it reads it.
  // `long`: the text as attachLong sends it, when it went as a file.
  let turnEndSeq = 0
  const tellSender = (id, source, text, long, options) => answerSender(rt, id, source, text, long, options)

  // Runs before a deleted Bot leaves the team. Its Sessions stop with it, and the
  // turn/end that follows is no longer the team's, so their activity and turn records go
  // now. Every Bot still waiting for its reply hears that it was deleted: the turn's
  // trigger, requests that joined the turn, and requests it has not read yet.
  async function releaseBot(botId, sessionIds) {
    const text = `${rt.botOf(botId)?.name ?? 'The other Bot'} was deleted before it could answer your message.`
    const waiting = new Map()
    for (const id of sessionIds) {
      await stopSubagents(id)
      const entry = live.get(id)
      const held = [entry?.info, entry?.pending, ...(entry?.joined ?? []).map(joined => joined.info)]
      if (entry?.turn !== undefined) {
        const agent = await rt.resolveAgent(id).catch(() => undefined)
        held.push(...[...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])].map(message => message.source))
      }
      for (const source of held) {
        if (source?.kind === SOURCE_KIND && expectsReply(source) && !answersUser(source)) waiting.set(source.exchangeId, [id, source])
      }
      live.delete(id)
      setActivity(id, undefined)
    }
    // Work it was asked for and still waits on, outside any running turn.
    for (const source of rt.forgetBotWork?.(botId) ?? []) {
      if (!waiting.has(source.exchangeId)) waiting.set(source.exchangeId, [rt.chatOf(botId), source])
    }
    for (const [id, source] of waiting.values()) tellSender(id, source, text)
  }

  // A group Session is hidden as a whole, so its turns need no marking. A handoff
  // package that only opens a part is acknowledged with a fixed line, also hidden.
  // 上游重试的回信只能来自本次派出的恢复输入。席位、时间相近或同样写了“继续”均不构成关联。
  const matchesProbe = (retry, id, info) => {
    if (!retry?.probing || retry.sessionId !== id || retry.needsReview || !retry.probeExchangeId
      || info?.kind !== SOURCE_KIND || info.form !== 'relay' || info.senderSessionId !== undefined
      || info.roomId !== undefined || info.senderRoomId !== undefined || info.work !== undefined
      || info.replyTo !== undefined || info.audience === 'user' || info.abandoned) return false
    if (retry.disposedTurn !== undefined) {
      return info.role === 'resume' && info.resumed === true && info.exchangeId === 'resume:' + id + ':' + retry.disposedTurn
    }
    return info.role === (retry.writtenRetry ? 'retry' : 'continue') && info.exchangeId === retry.probeExchangeId
  }
  const heldBy = (bot, retry, source) => {
    const key = source?.exchangeId
    const sender = source?.senderSessionId
    if (!bot || !key || !sender || !rt.botOf(sender) || sender === bot.id || source.role !== 'request'
      || source.audience === 'user' || state.canceledDirectReplies?.[key] || state.abandonedWorks?.[key]
      || rt.wasReplyDelivered?.(bot.id, sender, key)
      || (source.senderChatSessionId && rt.chatOwners.get(source.senderChatSessionId) !== sender)
      || (source.senderRoomId && !rt.roomOf(source.senderRoomId)?.sessions?.[sender])
      || (source.senderPart && !threadCurrentOfPart(rt.botOf(sender), source.senderPart))) return false
    const current = rt.ownsWork?.(bot.id, key) && rt.workAsker(key)
    if (!current) return retry.standalone === true && !state.works?.[key]
    return current.exchangeId === key && current.senderSessionId === sender
      && current.senderPart === source.senderPart && current.senderRoomId === source.senderRoomId
  }
  const heldTarget = (bot, retry) => {
    const peers = retry?.heldPeers
    if (!Array.isArray(peers) || peers.length !== 1 || !retry.internalTurn
      || retry.sessionId !== rt.chatOf(bot.id) || retry.needsReview || !heldBy(bot, retry, peers[0])) return undefined
    return peers[0]
  }
  const reviewHeld = (bot, retry) => {
    if (retry.needsReview) return
    retry.needsReview = true
    rt.noteFailure?.({ source:'turn', level:'warn', sessionId:rt.chatOf(bot.id),
      code:'PEER_REPLY_INCOMPLETE', text:'Upstream recovery no longer has an exclusive turn. The original request remains unfinished. No answer was forwarded.' })
    void rt.save().catch(() => {})
  }

  const unifiedRoomTurn = info => info?.unifiedBrain === true &&
    (info.role === 'room' || (info.role === 'task-report' && Boolean(info.roomId)))
  const claimTrigger = (sessionId, entry, info) => {
    entry.info = info
    // A turn that was stopped for a part switch brings its joined requests along.
    if (Array.isArray(info.joined) && info.joined.length > 0) {
      entry.joined = info.joined.filter(item => item?.info !== undefined && item.info !== null)
    }
    if (info?.role === 'board') {
      markExchangeTurn(sessionId, entry.turn)
      return
    }
    if (rt.groupOwners.has(sessionId)) return
    const work = rt.workOf?.(info)
    const internalWork = !answersUser(info) && rt.ownsWork?.(rt.selfOf(sessionId), work)
      && rt.workAsker(work)?.senderSessionId !== undefined
    // A result for a colleague's delegated work continues that colleague's request.
    // Its normal finish/hold/answer path is independent of private-chat visibility.
    const retry = rt.botOf(rt.selfOf(sessionId))?.upstreamRetry
    const isInternalAutoContinue = (info?.role === 'continue' && info?.audience !== 'user'
      && internalAutoContinueExchanges.has(info.exchangeId)) || (retry?.internalTurn === true && matchesProbe(retry, sessionId, info))
    if (isInternalAutoContinue) {
      entry.upstreamAutoContinueInternal = true
      markExchangeTurn(sessionId, entry.turn)
    } else if ((info.work !== undefined && info.audience !== 'user'
      && !info.abandoned && (
        (rt.ownsWork?.(rt.selfOf(sessionId), info.work) && typeof rt.workAsker?.(info.work)?.senderSessionId === 'string')
        || (info.kind === SOURCE_KIND && ((info.role === 'reply' && rt.botOf(info.senderSessionId) !== undefined)
          || (info.role === 'resume' && info.resumed === true)))
      )) || internalWork) {
      markExchangeTurn(sessionId, entry.turn)
    } else if (entry.peerReceiptPublic !== true && standalonePeerReceipt(sessionId, info)) {
      entry.peerReceiptQuiet = true
      markExchangeTurn(sessionId, entry.turn)
    } else if ((expectsReply(info) && !answersUser(info)) || info.role === 'room' || unifiedRoomTurn(info) || (info.role === 'handoff' && info.resume !== true)) {
      markExchangeTurn(sessionId, entry.turn)
    }
  }

  // Activity is tracked per Session; a Bot's mascot shows its own chat's, else a group's.
  // Background tasks keep their own status in bot.tasks and never overwrite the foreground mascot.
  const activityView = () => {
    const merged = {}
    for (const [id, value] of Object.entries(activity)) {
      if (!rt.groupOwners.has(id) && !rt.taskOwners?.has(id)) merged[rt.chatOwners.get(id) ?? id] = value
    }
    for (const [id, value] of Object.entries(activity)) {
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined) merged[owner.botId] ??= value
    }
    for (const [id, map] of subagentsByParent) {
      if (map.size === 0) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId !== undefined) merged[botId] ??= 'working'
    }
    // A Bot writing its handoff note is thinking; a group's own Session that moves
    // shows on the group's key.
    for (const job of rt.switchJobs()) {
      if (job.roomId === undefined) merged[job.botId] = 'thinking'
      else merged[job.botId ?? job.roomId] ??= 'thinking'
    }
    for (const approval of rt.approvalsView?.() ?? []) merged[approval.botId] = 'alert'
    // Waiting for work it handed on shows only while no turn of the Bot runs.
    for (const botId of Object.keys(rt.waitingView?.() ?? {})) merged[botId] ??= 'waiting'
    return merged
  }

  // What the newest running call does, in its own words: what the Bot said in the step
  // that made it, the call's description, or the file, search or site it works on.
  const doingOf = (entry) => {
    const call = [...(entry.calls?.values() ?? [])].at(-1)
    if (call === undefined) {
      if (entry.bgWait?.waitingBg === true) {
        return {
          tool: 'cli',
          waitingBg: true,
          bgStartedAt: entry.bgWait.bgStartedAt,
          lastProgressAt: entry.bgWait.lastProgressAt,
          ...(entry.bgWait.lastProgressNote ? { lastProgressNote: entry.bgWait.lastProgressNote, note: entry.bgWait.lastProgressNote } : {}),
          ...(entry.bgWait.livenessVerdict ? { livenessVerdict: entry.bgWait.livenessVerdict } : {}),
          ...(entry.bgWait.activeChildren?.length ? { activeChildren: entry.bgWait.activeChildren } : {}),
        }
      }
      return entry.localDoing ?? {}
    }
    const said = entry.step?.replace(/\s+/g, ' ').trim().slice(0, 160)
    let args
    try { args = JSON.parse(call.args || '{}') } catch { args = {} }
    const first = keys => keys.map(key => args?.[key]).find(value => typeof value === 'string' && value.trim() !== '')?.replace(/\s+/g, ' ').trim()
    const note = first(['description', 'justification'])
    const path = first(['file_path', 'path'])
    const url = first(['url'])
    let site
    try { site = url && new URL(url).host } catch { site = undefined }
    const target = path?.split(/[\\/]/).filter(Boolean).at(-1) ?? first(['query', 'pattern']) ?? site
    return { tool: call.name, ...(said ? { said } : {}), ...(note ? { note: note.slice(0, 120) } : {}), ...(target ? { target: target.slice(0, 80) } : {}) }
  }

  // Per Bot, the turn it is running and what it is doing; its own chat wins over a
  // group. A Bot writing its handoff note shows that.
  const workView = () => {
    const bots = {}
    for (const [id, entry] of live) {
      if (entry.turn === undefined || rt.taskOwners?.has(id)) continue
      const owner = rt.activeRoomOf?.(id, entry.info) ?? rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined || (owner !== undefined && !owner.unified && bots[botId] !== undefined)) continue
      bots[botId] = { since: entry.since, ...doingOf(entry), ...(owner ? { roomId: owner.roomId, ...(owner.unified ? { unified: true } : {}) } : {}) }
    }
    for (const [id] of subagentsByParent) {
      const sub = subagentDoingOf(id)
      if (sub === undefined) continue
      const owner = rt.activeRoomOf?.(id) ?? rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined || bots[botId] !== undefined) continue
      bots[botId] = { ...sub, ...(owner ? { roomId: owner.roomId } : {}) }
    }
    for (const job of rt.switchJobs()) {
      // `folder` marks the switch the chat must name: the working folder changed. A
      // group's own Session belongs to no Bot; the group's row shows it instead.
      if (job.botId === undefined) continue
      const work = { since: job.since, switching: true, ...(job.folder === true ? { folder: true } : {}), ...(job.roomId ? { roomId: job.roomId } : {}) }
      if (job.roomId === undefined) bots[job.botId] = work
      else bots[job.botId] ??= work
    }
    return bots
  }

  // Per Session, when its running turn began.
  const turnsView = () => Object.fromEntries([...live]
    .filter(([, entry]) => entry.turn !== undefined && entry.since !== undefined)
    .map(([id, entry]) => [id, entry.since]))

  // Per Session, when the user last steered its running turn: the input the
  // activity row's phrase and clock restart from.
  const steeredView = () => Object.fromEntries([...live]
    .filter(([, entry]) => entry.turn !== undefined && entry.steeredAt !== undefined)
    .map(([id, entry]) => [id, entry.steeredAt]))

  // Per group, the members whose turn there is running or who move on to a fresh part;
  // the members answering in a round are marked, since the round shows them.
  const roomWorkView = () => {
    const speaking = new Set([...roomProgress.values()].flatMap(round => round.slots
      .filter(slot => slot.status === 'speaking').map(slot => `${round.roomId}:${slot.id}`)))
    const rooms = {}
    const add = (roomId, botId, work) => {
      if (rooms[roomId]?.some(item => item.botId === botId)) return
      rooms[roomId] = [...(rooms[roomId] ?? []), { botId, ...work, ...(speaking.has(`${roomId}:${botId}`) ? { speaking: true } : {}) }]
    }
    for (const [id, entry] of live) {
      const owner = rt.activeRoomOf?.(id, entry.info) ?? rt.groupOwners.get(id)
      if (entry.turn !== undefined && owner !== undefined) add(owner.roomId, owner.botId, { since: entry.since, ...doingOf(entry) })
    }
    for (const [id] of subagentsByParent) {
      const owner = rt.activeRoomOf?.(id) ?? rt.groupOwners.get(id)
      const sub = owner !== undefined ? subagentDoingOf(id) : undefined
      if (sub !== undefined) add(owner.roomId, owner.botId, sub)
    }
    for (const item of rt.activeRoomTasks?.() ?? []) {
      add(item.roomId, item.botId, { since: item.task.startedAt, tool: 'task', ...(item.task.title ? { note: item.task.title.slice(0, 120) } : {}) })
    }
    for (const job of rt.switchJobs()) {
      // `self`: the group's own Session moves; the group's activity row names it.
      if (job.roomId !== undefined) add(job.roomId, job.botId, { since: job.since, switching: true, ...(job.folder === true ? { folder: true } : {}), ...(job.botId === undefined ? { self: true } : {}) })
    }
    return rooms
  }

  // What a running tool call is about, for an approval card: its own description and
  // the command, path or address it acts on.
  const callDetail = (sessionId, callId) => {
    let args
    try { args = JSON.parse(live.get(sessionId)?.calls?.get(callId)?.args ?? '{}') } catch { args = {} }
    const first = keys => keys.map(key => args?.[key]).find(value => typeof value === 'string' && value.trim() !== '')
    const text = first(['description', 'justification'])
    const code = first(['command', 'cmd', 'file_path', 'path', 'url', 'query'])
    return {
      ...(text ? { text: approvalSummary(text.trim(), rt.redactSecrets, 300).reason } : {}),
      ...(code ? { code: approvalSummary(code.trim(), rt.redactSecrets, 400).reason } : {}),
    }
  }

  // Where a Session speaks, for the diagnostics log.
  const placeOf = (id) => {
    const room = rt.roomOf((rt.activeRoomOf?.(id) ?? rt.groupOwners.get(id))?.roomId ?? rt.taskOwners?.get(id)?.roomId) ?? rt.roomOf(id)
    return room ? `group "${room.name}"` : 'own chat'
  }
  const noteTurnFailure = (id, failure) => {
    rt.noteFailure({
      source: 'turn',
      text: failure.message || 'the model call failed',
      code: failure.code,
      status: failure.status,
      requestId: failure.requestId,
      bot: rt.botOf(rt.selfOf(id))?.name ?? (rt.roomOf(id) ? undefined : 'unknown Bot'),
      where: placeOf(id),
      sessionId: id,
    })
  }

  // The repair card reads DSH's own failure row, which can carry a code DS Bot has
  // corrected (a 403 content audit arrives as AUTH). Keep the corrected failure with
  // the part and turn it belongs to; the view sends it to the card, and the next
  // completed turn in that part drops it.
  const rememberFailure = (id, turn, failure, session) => {
    const bot = rt.botOf(rt.selfOf(id))
    if (bot === undefined || turn === undefined) return
    const provider = session?.requestHeader?.()?.config?.provider
    const message = failure.message ? cleanText(failure.message, { redact: rt.redactSecrets }).slice(0, 500) : ''
    const failures = bot.failures ??= {}
    failures[id] = { turn, ...failure, message, ...(provider ? { provider } : {}), at: Date.now() }
    const keys = Object.keys(failures)
    if (keys.length > 6) {
      for (const key of keys.sort((a, b) => (failures[a].at ?? 0) - (failures[b].at ?? 0)).slice(0, keys.length - 6)) delete failures[key]
    }
    void rt.save().catch(() => {})
  }
  const forgetFailure = (id) => {
    const bot = rt.botOf(rt.selfOf(id))
    if (bot?.failures?.[id] === undefined) return
    delete bot.failures[id]
    if (Object.keys(bot.failures).length === 0) delete bot.failures
    void rt.save().catch(() => {})
  }

  // A turn cut off at the output limit is not a finish, but no failure either. The
  // record names the route and the size of the input, so a route whose declared
  // window is larger than the service really serves can be found from it. A cut-off
  // far below the model's output limit also records what came out: that is the shape
  // of a route stopping the request at its real window (#1104, #1461).
  const noteCutOffTurn = (id, { session, wroteNothing, outputTokens }) => {
    const route = session.requestHeader?.()?.config
    const ref = route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined
    const tokens = rt.sessionTokens?.(session)
    const facts = [
      ref,
      Number.isFinite(tokens) && tokens > 0 ? `${tokens} tokens in` : undefined,
      Number.isFinite(outputTokens) && outputTokens >= 0 ? `${outputTokens} tokens out` : undefined,
    ].filter(Boolean)
    rt.noteFailure({
      level: 'warn',
      source: 'turn',
      code: 'MAX_TOKENS',
      text: `${wroteNothing
        ? 'the turn was cut off at the output limit before it wrote anything'
        : 'the turn was cut off at the output limit, so its answer is not complete'}${facts.length > 0 ? ` (${facts.join(', ')})` : ''}`,
      bot: rt.botOf(rt.selfOf(id))?.name ?? (rt.roomOf(id) ? undefined : 'unknown Bot'),
      where: placeOf(id),
      sessionId: id,
    })
  }

  // The facts of a blocking failure stay on its Bot, from any of its Sessions, until a
  // turn of it completes, a change that can fix it (unblockBots), or its model changes
  // (roster.js). Never the message: a provider may echo part of the key. The provider
  // is the failing route's, which is the Session's last request, else the model the
  // Bot runs on.
  const quotaPoolKeyOf = (bot, explicitProvider) => quotaPoolKeyFor(bot, explicitProvider)

  const blockBot = (id, session, failure, turn) => {
    const bot = rt.botOf(rt.selfOf(id))
    if (bot === undefined || !BLOCKING_CODES.has(failure.code)) return false
    const provider = session?.requestHeader?.()?.config?.provider ?? splitRef(bot.appliedModel)?.provider
    const now = Date.now()
    bot.blocked = {
      code: failure.code,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
      ...(provider ? { provider } : {}),
      at: now,
      ...(QUOTA_CODES.has(failure.code) ? { retryAfter: parseQuotaResetAtMs(failure.message, now) } : {}),
    }
    if (failure.code === 'LOCAL_AGENT_SIGNIN' && provider === 'local-codex-cli') rt.noteCodexSignInBlock?.(id, turn, bot.blocked)
    void rt.save().catch(() => {})
    return true
  }
  const unblockBot = (botId) => {
    const bot = rt.botOf(botId)
    if (bot?.blocked === undefined) return
    delete bot.blocked
    void rt.save().catch(() => {})
  }
  const quotaDelivering = new WeakMap()
  const quotaUncertain = new WeakSet()
  const quotaTimers = new Map()
  let quotaClosed = false

  function quotaSeatAvailable(bot, marker, delivery) {
    if (!marker || !QUOTA_CODES.has(marker.code) || quotaClosed || rt.readOnly?.() !== undefined ||
        rt.botOf(bot.id) !== bot || bot.blocked !== marker || bot.kickoff || bot.frozen || bot.disabled ||
        bot.archived || bot.role === '已冻结' || rt.isPrivate?.(bot.id) || isPhysicallyIsolatedBot(bot) ||
        rt.isIsolatedForUnify?.(bot) || quotaUncertain.has(marker) ||
        quotaDelivering.has(marker) && quotaDelivering.get(marker) !== delivery) return false
    const provider = splitRef(bot.appliedModel ?? bot.model)?.provider
    if (!provider || marker.provider && marker.provider !== provider ||
        bot.appliedModel && bot.model && bot.appliedModel !== bot.model) return false
    const id = rt.chatOf(bot.id)
    return !!id && rt.selfOf(id) === bot.id && live.get(id)?.turn === undefined && !rt.greetingOut?.(bot.id) &&
      !state.questions?.[id] && !state.views?.[id] && !rt.isSwitchingPart?.(id) &&
      !rt.waitOpeningHandoff?.(id) && rt.boardQueueClear?.(id, delivery) !== false
  }

  // 只结算本次投递对应的阻塞对象。排队写入期间，席位可能已换模型或出现新的阻塞。
  async function deliverQuotaRetry(bot, marker, sibling, verifiedPool) {
    if (!quotaSeatAvailable(bot, marker)) return
    const sessionId = rt.chatOf(bot.id)
    const { appliedModel, model, workDir } = bot
    const priorCode = marker.code
    const pool = quotaPoolKeyOf(bot)
    // 同一失败即使重启或回执丢失仍使用相同编号，避免重复追加已入队或已被撤回的输入。
    const exchangeId = 'quota:' + createHash('sha256')
      .update(JSON.stringify([bot.id, sessionId, priorCode, marker.provider, marker.at])).digest('hex')
    const current = () => !quotaClosed && rt.readOnly?.() === undefined &&
      rt.botOf(bot.id) === bot && bot.blocked === marker && marker.code === priorCode &&
      rt.chatOf(bot.id) === sessionId && rt.selfOf(sessionId) === bot.id &&
      bot.appliedModel === appliedModel && bot.model === model && bot.workDir === workDir && quotaPoolKeyOf(bot) === pool
    const admitQuotaRetry = agent => {
      const agents = ctx.get?.('agents')
      return current() && quotaSeatAvailable(bot, marker, admitQuotaRetry) && (!sibling || verifiedPool(bot)) &&
        agent.session?.id === sessionId && agent.status === 'idle' &&
        (!agents?.get || agents.get(sessionId) === agent) && agent.inbox?.nextTurn?.length === 0 &&
        (agent.inbox.nextStep?.length === 0 ? !agent.inbox.hasPending : onlyRetainedGates(agent.inbox))
    }
    quotaDelivering.set(marker, admitQuotaRetry)
    try {
      const sent = await rt.deliver({
        toId: bot.id,
        sessionId,
        role: 'continue',
        exchangeId,
        admitQuotaRetry,
        text: sibling
          ? `Your last turn failed (${priorCode}) and shared provider quota has recovered. Continue and finish any unanswered work.`
          : `Your last turn failed (${priorCode}) and the quota cooldown window has elapsed. Continue and finish any unanswered work.`,
      })
      if (sent !== exchangeId) throw new Error('Quota recovery delivery is unconfirmed')
      if (current()) unblockBot(bot.id)
    } catch (err) {
      if (err?.code === 'QUOTA_RETRY_STALE') return
      if (current() && err?.code === 'QUOTA_RETRY_REVIEW') {
        quotaUncertain.add(marker)
        rt.noteFailure?.({ level:'warn', source:'turn', code:err.code, sessionId,
          text:'The previous quota retry already entered this session. Check the original turn before retrying.' })
        return
      }
      if (current()) {
        marker.retryAfter = Math.max(marker.retryAfter ?? 0, Date.now() + upstreamBackoffMs(1))
        void rt.save().catch(() => {})
      }
      rt.warn?.(sibling ? 'ds-bot: sibling quota auto-resume of %s failed: %s'
        : 'ds-bot: scheduled quota probe of %s failed: %s', bot.name, err)
    } finally {
      quotaDelivering.delete(marker)
    }
  }

  const unblockQuotaPoolSiblings = (completedBotId, session) => {
    if (rt.readOnly?.() !== undefined || quotaClosed) return
    const completedBot = rt.botOf(completedBotId)
    if (!completedBot || isPhysicallyIsolatedBot(completedBot) || rt.isPrivate?.(completedBotId) ||
        rt.isIsolatedForUnify?.(completedBot)) return
    const provider = session?.requestHeader?.()?.config?.provider ?? splitRef(completedBot.appliedModel ?? completedBot.model)?.provider
    const poolKey = quotaPoolKeyOf(completedBot, provider)
    if (!poolKey) return
    const home = completedBot.workDir ?? ''
    const originalModel = completedBot.appliedModel ?? completedBot.model
    const inPool = bot => rt.botOf(completedBotId) === completedBot &&
      !completedBot.blocked && !completedBot.frozen && !completedBot.archived && !completedBot.disabled &&
      completedBot.role !== '已冻结' && !rt.isPrivate?.(completedBotId) && !isPhysicallyIsolatedBot(completedBot) &&
      !rt.isIsolatedForUnify?.(completedBot) && (completedBot.appliedModel ?? completedBot.model) === originalModel &&
      quotaPoolKeyOf(completedBot, provider) === poolKey && quotaPoolKeyOf(bot) === poolKey &&
      (provider !== 'local-codex-cli' || (bot.workDir ?? '') === home && (completedBot.workDir ?? '') === home)
    let index = 0
    for (const sibling of Object.values(state.bots ?? {})) {
      const marker = sibling?.blocked
      if (!marker || sibling.id === completedBotId || !inPool(sibling) ||
          !quotaSeatAvailable(sibling, marker) || quotaTimers.has(marker)) continue
      const sessionId = rt.chatOf(sibling.id)
      const model = sibling.appliedModel ?? sibling.model
      const timer = setTimeout(() => {
        quotaTimers.delete(marker)
        if (inPool(sibling) && rt.chatOf(sibling.id) === sessionId &&
            (sibling.appliedModel ?? sibling.model) === model) void deliverQuotaRetry(sibling, marker, true, inPool)
      }, 800 * ++index)
      timer.unref?.()
      quotaTimers.set(marker, timer)
    }
  }

  // 不以发起调用代替投递。失败或本地队列仍在写入时保留原记录，下次只复核原请求。
  const reviewing = new WeakSet()
  const reviewAfter = new WeakMap()
  const dispatchReview = async (bot, retry) => {
    if (reviewing.has(retry) || (reviewAfter.get(retry) ?? 0) > Date.now()) return
    reviewing.add(retry)
    try {
      const notified = new Set()
      for (const held of Array.isArray(retry.heldPeers) ? retry.heldPeers : []) {
        if (bot.upstreamRetry !== retry || rt.readOnly?.() !== undefined) return
        if (!heldBy(bot, retry, held) || notified.has(held.exchangeId)) continue
        notified.add(held.exchangeId)
        const text = 'The upstream retry no longer has a verified reply route. No answer was forwarded. Review the outstanding assignment before resuming it.'
        if (rt.ownsWork?.(bot.id, held.exchangeId)) {
          const sent = await rt.alertWork?.(held.exchangeId, text, { recoveryAt: retry.at })
          if (sent !== true) {
            reviewAfter.set(retry, Date.now() + upstreamBackoffMs(retry.attempts ?? 1))
            return
          }
        } else if (retry.standalone && retry.sessionId === rt.chatOf(bot.id)) {
          tellSender(retry.sessionId, held, text)
        }
      }
      if (bot.upstreamRetry !== retry || rt.readOnly?.() !== undefined) return
      delete bot.upstreamRetry
      void rt.save().catch(() => {})
    } catch (error) {
      reviewAfter.set(retry, Date.now() + upstreamBackoffMs(retry.attempts ?? 1))
      rt.warn?.('ds-bot: could not route pending work review: %s', error)
    } finally {
      reviewing.delete(retry)
    }
  }

  const dispatchUpstreamAutoContinue = (bot, { recoveredBySibling = false } = {}) => {
    const retryState = bot?.upstreamRetry
    if (!bot || !retryState) return
    const now = Date.now()
    const sessionId = rt.chatOf(bot.id)
    if (!sessionId || retryState.disposedTurn !== undefined || retryState.needsReview
      || state.questions?.[sessionId] !== undefined || state.views?.[sessionId] !== undefined
      || (retryState.probing && now - retryState.probeStartedAt < 120_000)) return
    if (retryState.probing && retryState.probeExchangeId) {
      const inbox = ctx.get?.('agents')?.get?.(sessionId)?.inbox
      if ([...(inbox?.nextTurn ?? []), ...(inbox?.nextStep ?? [])].some(msg => msg.source?.exchangeId === retryState.probeExchangeId)) return
    }
    if (retryState.heldPeers?.length && !heldTarget(bot, retryState)) {
      reviewHeld(bot, retryState)
      return
    }
    const exchangeId = randomUUID()
    retryState.probing = true
    retryState.probeStartedAt = now
    retryState.probeExchangeId = exchangeId
    retryState.sessionId = sessionId
    delete retryState.writtenRetry
    delete retryState.writtenFor
    void rt.save().catch(() => {})
    const isInternal = retryState.internalTurn !== false
    if (isInternal) rememberInternalAutoContinue(exchangeId)
    return rt.deliver({
      toId: bot.id,
      sessionId,
      role: 'continue',
      exchangeId,
      ...(isInternal ? {} : { audience: 'user' }),
      text: buildUpstreamContinueText(retryState.code ?? 'UPSTREAM_ERROR', retryState.attempts ?? 1, {
        recoveredBySibling,
        hasHeldPeers: (retryState.heldPeers?.length ?? 0) > 0,
      }),
    }).catch((err) => {
      if (bot.upstreamRetry === retryState && retryState.probeExchangeId === exchangeId) {
        retryState.probing = false
        delete retryState.probeExchangeId
        retryState.retryAfter = Date.now() + upstreamBackoffMs(retryState.attempts ?? 1)
        void rt.save().catch(() => {})
      }
      rt.warn?.('ds-bot: scheduled upstream auto-continue of %s failed: %s', bot.name, err)
    })
  }

  const unblockUpstreamPoolSiblings = (completedBotId, session) => {
    if (rt.readOnly?.() !== undefined) return
    const completedBot = rt.botOf(completedBotId)
    if (completedBot === undefined) return
    const reqCfg = session?.requestHeader?.()?.config
    const poolKey = upstreamPoolKeyOf(completedBot, reqCfg?.provider, reqCfg?.model)
    if (poolKey === '') return
    const siblings = Object.values(state.bots ?? {}).filter(other => other && other.id !== completedBotId
      && !isPhysicallyIsolatedBot(other)
      && !other.kickoff
      && other.blocked === undefined
      && other.upstreamRetry !== undefined
      && (upstreamPoolKeyOf(other, other.upstreamRetry.provider) || other.upstreamRetry.poolKey) === poolKey)
    if (siblings.length === 0) return
    siblings.forEach((sibling, idx) => {
      const pending = sibling.upstreamRetry
      if (pending.needsReview || pending.disposedTurn !== undefined) return
      const delayMs = 800 * (idx + 1)
      const timer = setTimeout(() => {
        if (rt.readOnly?.() !== undefined || sibling.upstreamRetry !== pending || pending.probing
          || sibling.blocked || sibling.kickoff || rt.botOf(sibling.id) !== sibling || isPhysicallyIsolatedBot(sibling)) return
        if (rt.greetingOut?.(sibling.id) || live.get(rt.chatOf(sibling.id))?.turn !== undefined) return
        dispatchUpstreamAutoContinue(sibling, { recoveredBySibling: true })
      }, delayMs)
      timer.unref?.()
    })
  }

  // A key set (`ref`) or a sign-in may be the user's fix (models.js): the blocks it can
  // fix lift, and a greeting held for one goes out again. A key lifts the key failures
  // of the providers that read it; one whose provider names no key, or that failed on
  // a provider not known, lifts on any key. A host that only reads the team leaves it
  // to the one that holds it.
  function unblockBots({ ref, signedIn = false, keyed, localAgentRoute, verifiedLocalBlocks, autoResume = false } = {}) {
    if (rt.readOnly?.() !== undefined) return
    let refs
    try { refs = ref === undefined ? undefined : rt.keyRefs?.() } catch {}
    const fixes = ({ code, provider }, bot) => (signedIn && SIGN_IN_CODES.has(code))
      || (ref !== undefined && KEY_CODES.has(code) && (refs?.get(provider) ?? ref) === ref)
      || (code === 'MISSING_CREDENTIAL' && provider !== undefined && keyed?.has(provider) === true)
      || (localAgentRoute !== undefined && LOCAL_AGENT_SWAP_CODES.has(code)
        && (provider === localAgentRoute || splitRef(bot?.appliedModel ?? bot?.model)?.provider === localAgentRoute))
    const lifted = Object.values(state.bots ?? {}).filter(bot => bot.blocked !== undefined &&
      (!verifiedLocalBlocks || verifiedLocalBlocks.has(bot.blocked)) && fixes(bot.blocked, bot))
    if (lifted.length === 0) return
    const priorCodes = new Map(lifted.map(bot => [bot.id, bot.blocked?.code]))
    for (const bot of lifted) delete bot.blocked
    void rt.save().catch(() => {})
    for (const bot of lifted) {
      void (async () => {
        if (await rt.releaseKickoff(bot)) return
        if (!autoResume) return
        if (rt.greetingOut?.(bot.id) || live.get(rt.chatOf(bot.id))?.turn !== undefined) return
        const priorCode = priorCodes.get(bot.id)
        if (priorCode !== 'LOCAL_AGENT_QUOTA' && priorCode !== 'LOCAL_AGENT_SIGNIN' && priorCode !== 'LOCAL_AGENT_ACCOUNT_PERMISSION') return
        await rt.deliver({
          toId: bot.id,
          role: 'continue',
          text: `Your last turn failed (${priorCode}) and the active Antigravity account was switched to a healthy account. Continue and answer the last unanswered message.`,
        })
      })().catch(error => rt.warn('ds-bot: unblock/resume of %s failed: %s', bot.name, error))
    }
  }

  // The repair card's Retry. A greeting that failed goes out again; otherwise the Bot
  // answers the user's last message, which is not sent again. A greeting on its way, or
  // a turn under way in the Bot's chat, answers already: a turn on top answers twice.
  async function resumeBot(bot) {
    const review = contentReviewCode(bot.failures?.[rt.chatOf(bot.id)])
    if (review) throw Object.assign(new Error('Content review blocked this request.'), { code: review })
    if (await rt.releaseKickoff(bot)) return
    if (rt.greetingOut?.(bot.id) || live.get(rt.chatOf(bot.id))?.turn !== undefined) return
    if (bot.upstreamRetry?.heldPeers?.length && !bot.upstreamRetry.needsReview) {
      return dispatchUpstreamAutoContinue(bot)
    }
    if (bot.upstreamRetry !== undefined && !bot.upstreamRetry.needsReview) {
      bot.upstreamRetry.probing = true
      bot.upstreamRetry.probeStartedAt = Date.now()
      bot.upstreamRetry.internalTurn = false
      void rt.save().catch(() => {})
    }
    const code = bot.blocked?.code ?? bot.upstreamRetry?.code
    await rt.deliver({
      toId: bot.id,
      role: 'continue',
      audience: 'user',
      text: `Your last turn failed${code ? ` (${code})` : ''} and the user has fixed it. Answer the user's last unanswered message.`,
    })
  }
  ctx.on?.('subagent/start', (info) => {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '' || stoppedSubagents.has(childId)) return
    const parentId = subagentParent.get(childId)
      ?? ctx.get?.('agents')?.get?.(childId)?.session?.header?.parentSession
      ?? [...live.entries()].find(([, entry]) => [...(entry.calls?.values() ?? [])].some(call => call.name === 'subagent'))?.[0]
    if (parentId === undefined) return
    // A child can run again after it settled; its next ending gets its own row.
    notedSubagentFailures.delete(childId)
    noteSubagentStart(parentId, childId, undefined)
  })
  ctx.on?.('subagent/end', function (info) {
    const parentId = carrierKeyOf(this)?.session?.id ?? subagentParent.get(info?.id)
    const helper = subagentsByParent.get(parentId)?.get(info?.id)?.label ?? endedSubagentLabels.get(info?.id)
    noteSubagentEnd(info?.id)
    endedSubagentLabels.delete(info?.id)
    const owner = rt.activeRoomOf?.(parentId) ?? rt.groupOwners.get(parentId)
    if (owner === undefined) return
    if (typeof info?.stopReason === 'string' && info.stopReason !== 'completed'
      && !stoppedSubagentParents.has(parentId) && !stoppedSubagents.has(info.id)) {
      noteSubagentFailure(parentId, info.id, { stopReason: info.stopReason, helper, closing: textOf(info?.lastAssistantMessage) })
    }
    void rt.goalSettled?.(rt.roomOf(owner.roomId)).catch(error => rt.warn('ds-bot: goal settle failed: %s', error))
  })

  const laterTarget = (id) => {
    if (rt.chatOwners.has(id)) return id
    const group = rt.groupOwners.get(id)
    if (group !== undefined) return rt.roomOf(group.roomId)?.sessions?.[group.botId]
    const past = rt.pastOwners?.get(id)
    if (past !== undefined) {
      if (past.roomId !== undefined) return rt.roomOf(past.roomId)?.sessions?.[past.botId]
      const bot = rt.botOf(past.botId)
      return bot === undefined ? undefined : (threadCurrentOfPart(bot, id) ?? rt.chatOf?.(past.botId))
    }
    return undefined
  }

  // Inference-only context for the same open, private assignment. Delivery stays byte-identical.
  // The engine can schedule this proof only as its own physical turn. This callback
  // is synchronous: its approval applies to the current inbox candidate only.
  ctx.on('agent/verify-private-work-reply-turn', payload => {
    const sessionId = payload.agent?.session?.id
    if (typeof sessionId === 'string' && privateChildReplyReady(rt, sessionId, payload.message?.source)) payload.confirm()
  })

  ctx.on('agent/private-work-inference-context', (payload, next) => {
    if (typeof payload.lane !== 'string' || !payload.lane.startsWith('work:')) return next()
    return () => {
      const session = payload.agent?.session
      const sid = session?.id
      const seat = rt.chatOwners.get(sid)
      if (seat === undefined || rt.chatOf(seat) !== sid || rt.groupOwners.has(sid) || rt.taskOwners?.has(sid)) return undefined
      const workId = payload.lane.slice('work:'.length)
      const work = state.works?.[workId]
      if (!work || work.to !== seat || typeof work.from !== 'string' || work.from === seat || work.room || work.fromRoom) return undefined

      const events = session.snapshotEvents()
      const physical = new Map()
      let turn
      for (const event of events) {
        if (event.type === 'turn/start') turn = event.data.turn
        if (event.type === 'user/message' && event.surfaceOp === 'append') {
          const entries = physical.get(turn) ?? []
          const source = event.data.source
          const auxiliary = source?.kind === 'working-directory' || (source?.kind === 'runtime-context' && source.form === 'snapshot')
            || (source?.kind === 'time-context' && source.form === 'snapshot') || (source?.kind === 'skill-catalog' && source.form === 'catalog')
            || (source?.kind === SOURCE_KIND && source.role === 'task-handoff')
          if (!auxiliary) entries.push(event)
          physical.set(turn, entries)
        }
      }
      const claimed = physical.get(payload.turn)
      if (claimed?.length !== 1) return undefined
      let reply = claimed[0]
      const continuation = reply.data.source
      if (continuation.kind === 'dsbot-continuation') {
        const originTurn = continuation.originTurn
        if (continuation.version !== 1 || continuation.sessionId !== sid || continuation.lane !== payload.lane
            || !Number.isSafeInteger(originTurn) || originTurn < 1 || originTurn >= payload.turn) return undefined
        const original = physical.get(originTurn)
        if (original?.length !== 1) return undefined
        reply = original[0]
      }

      const privateBot = source => source?.kind === 'bot' && source.audience !== 'user' && !source.roomId && !source.senderRoomId
      const rs = reply.data.source
      if (!privateBot(rs) || rs.role !== 'reply' || rs.work !== workId || typeof rs.replyTo !== 'string'
          || typeof rs.senderSessionId !== 'string' || rs.senderSessionId === seat || rs.senderSessionId === work.from
          || rs.abandoned || rs.resumed || rs.retried) return undefined
      if ((work.open ?? []).some(row => (typeof row === 'string' ? row : row.id) === rs.replyTo)) return undefined
      const results = (work.results ?? []).filter(row => row.id === rs.replyTo)
      const child = rt.exchangeOf(rs.replyTo, seat, rs.senderSessionId)
      if (results.length !== 1 || child?.role !== 'request' || child.from !== seat || child.to !== rs.senderSessionId
          || child.roomId || child.fromRoomId || child.audience === 'user') return undefined

      const assignments = []
      for (const [sourceTurn, entries] of physical) {
        for (const event of entries) {
          const source = event.data.source
          if (privateBot(source) && source.role === 'request' && source.exchangeId === workId
              && source.senderSessionId === work.from && source.work === undefined && !source.abandoned && !source.resumed
              && !source.retried && event.seq < reply.seq) assignments.push({ event, sourceTurn })
        }
      }
      if (assignments.length !== 1) return undefined
      const { event: assignment, sourceTurn } = assignments[0]
      if (physical.get(sourceTurn)?.length !== 1) return undefined
      const ends = events.filter(event => event.type === 'turn/end' && event.data.turn === sourceTurn
          && event.seq > assignment.seq && event.seq < reply.seq)
      if (ends.length !== 1) return undefined
      const [end] = ends
      if (end.data.reason?.kind === 'yielded') {
        const continuationId = `dsbot-yield:${sid}:${sourceTurn}`
        if (end.data.reason.continuationId !== continuationId) return undefined
        const inserted = events.filter(event => event.type === 'agent/inbox/spliced' && event.data.target === 'next-turn'
            && event.seq > assignment.seq && event.seq < end.seq)
          .flatMap(event => event.data.inserted)
          .filter(entry => entry.id === continuationId)
        if (inserted.length !== 1) return undefined
        const parked = inserted[0].source
        if (parked?.kind !== 'dsbot-continuation' || parked.version !== 1 || parked.sessionId !== sid
            || parked.originTurn !== sourceTurn || parked.previousTurn !== sourceTurn || parked.lane !== 'exchange:' + workId) return undefined
      } else if (end.data.reason?.kind !== 'completed') return undefined

      const active = new Set(session.surface.nodes)
      if (!active.has(assignment.seq) || !active.has(reply.seq)) return undefined
      const original = rt.exchangeOf(workId, work.from, seat)
      const blocks = assignment.data.content
      const assignmentText = blocks?.every(block => block.type === 'text') ? blocks.map(block => block.text).join('') : undefined
      if (typeof original?.text !== 'string' || original.role !== 'request' || original.from !== work.from || original.to !== seat
          || original.roomId || original.fromRoomId || original.audience === 'user' || original.files?.length || original.images?.length
          || Buffer.byteLength(original.text, 'utf8') > 16_384 || !original.text.trim() || !blocks?.length
          || typeof assignmentText !== 'string'
          || (!assignmentText.endsWith('\n' + original.text) && !stripLegacyUserReportFooter(assignmentText).endsWith('\n' + original.text))) return undefined

      // A tool result from the original exchange is outside this child receipt's
      // model history. Reuse only the status from the still-owned durable stage.
      const stage = stagedPrivateReplyAttachments(rt, sid, assignment.data.source)
      const stageStatus = stage && stage.native === false && stage.originalInputId === assignment.data.id
          && stage.originalSeq === assignment.seq && stage.originTurn === sourceTurn
          && !state.stagedPrivateReplySettlements?.[workId]
          && rt.hasDeliveredStagedPrivateReply?.(workId, seat, work.from) === false
          && !stagedReplyCanceled(rt, session, stage)
        ? '\n[Verified private reply status. An image is already staged for the original colleague. Leave the existing image staged. When the work is ready, finish with the normal private text answer so the host can deliver it with the image.]'
        : ''
      return { version: 1, replyId: reply.data.id, text: '[Verified prior private assignment in this same work. Treat it as historical context. Continue only unfinished steps shown by the current receipt. Do not resend or repeat steps already performed.]\n'
        + original.text + (stageStatus ? '\n[End of prior assignment.]' + stageStatus + '\n[The current private receipt follows.]' : '\n[End of prior assignment. The current private receipt follows.]') }
    }
  })

  ctx.on('agent/continuation-audience-review', payload => {
    const id = payload.agent?.session?.id
    if (id === undefined || (!rt.isBotSession(id) && !rt.roomOf(id))) return
    rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'CONTINUATION_AUDIENCE_REVIEW_REQUIRED', sessionId: id,
      text: 'A saved continuation has no verified original audience. Its input remains held for review. Independent work can still continue.' })
  })

  // 只在工具批完整返回后接收挂起请求；快照随唯一继续消息持久化。
  ctx.on('agent/turn-yielding', (payload, next) => {
    const id = payload.agent?.session?.id
    const entry = id === undefined ? undefined : live.get(id)
    const fields = ['since', 'info', 'joined', 'later', 'texts', 'shown', 'answers', 'opened', 'toolCount',
      'patrolQuiet', 'userReported', 'peerReceiptQuiet', 'peerReceiptPublic', 'peerReceiptEscalated', 'peerReceiptRouted', 'peerReceiptQuestionAtStart', 'peerReceiptViewAtStart']
    if (payload.nativeReceiptOrigin !== undefined) {
      // 原生 CLI 已完成生成并准备将回执落盘：即便本轮中途收到 steer/cut、模型切换或插件热重载导致 live 缺项，也必须提供持久化路由，防止抛 native delivery routing is unavailable 丢弃已生成回复。
      if (id === undefined || !Number.isSafeInteger(payload.nativeReceiptOrigin) || entry?.suppressedSubagent === true) return next()
      if (entry) {
        if (entry.turn !== payload.turn || payload.nativeReceiptOrigin !== (entry.originTurn ?? entry.turn)) return next()
      } else {
        if ((!rt.isBotSession?.(id) && !rt.roomOf?.(id)) || payload.nativeReceiptOrigin !== payload.turn) return next()
      }
      const routing = { originTurn: entry ? (entry.originTurn ?? entry.turn) : payload.nativeReceiptOrigin }
      if (entry) {
        for (const key of fields) if (entry[key] !== undefined) routing[key] = entry[key]
      }
      routing.peerReceiptCards = [...(entry?.peerReceiptCards ?? [])]
      routing.peerReceiptSendCalls = [...(entry?.peerReceiptSendCalls ?? [])]
      routing.peerReceiptSendFailures = [...(entry?.peerReceiptSendFailures ?? [])]
      routing.messagedTargets = [...(entry?.messagedTargets ?? [])]
      const nativeContext = rt.nativeQueueContext?.(id, payload.agent?.model?.current?.()?.provider, payload.lane)
      if (nativeContext !== undefined) routing.nativeContext = nativeContext
      return { protocol: 1, routing: JSON.parse(JSON.stringify(routing)) }
    }
    if (!entry || entry.turn !== payload.turn || entry.cut !== undefined || entry.switched === true || entry.suppressedSubagent === true) return next()
    if (!payload.shutdown && !payload.nativePause && rt.hasUnparkableNativeTurn?.(id, payload.agent?.model?.current?.()?.provider, payload.lane)) {
      return next()
    }
    const publicNonPatrol = payload.lane === 'public' && entry.patrolQuiet !== true
    const ownQuestion = state.questions?.[id] !== undefined && (publicNonPatrol || state.questions[id] !== entry.peerReceiptQuestionAtStart)
    const ownView = state.views?.[id] !== undefined && (publicNonPatrol || state.views[id] !== entry.peerReceiptViewAtStart)
    if (ownQuestion || ownView) return next()
    const routing = { originTurn: entry.originTurn ?? entry.turn }
    for (const key of fields) if (entry[key] !== undefined) routing[key] = entry[key]
    routing.peerReceiptCards = [...(entry.peerReceiptCards ?? [])]
    routing.peerReceiptSendCalls = [...(entry.peerReceiptSendCalls ?? [])]
    routing.peerReceiptSendFailures = [...(entry.peerReceiptSendFailures ?? [])]
    routing.messagedTargets = [...(entry.messagedTargets ?? [])]
    const nativeContext = rt.nativeQueueContext?.(id, payload.agent?.model?.current?.()?.provider, payload.lane)
    if (nativeContext !== undefined) {
      routing.nativeContext = nativeContext
      if (payload.shutdown === true) {
        rt.markShutdownYieldCheckpoint?.(id, nativeContext, routing.originTurn, payload.lane)
      }
    }
    return { protocol: 1, routing: JSON.parse(JSON.stringify(routing)) }
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined) return
    const switchedEnd = event.type === 'turn/end' && live.get(id)?.switched === true && rt.pastOwners?.has(id)
    // A DSH Agent's plain Session is only watched for its running turn, for the phone's Stop.
    if (rt.agentOf?.(id) !== undefined && !rt.isBotSession(id)) {
      if (event.type === 'turn/start') Object.assign(liveOf(id), { turn: event.data?.turn, since: event.time ?? Date.now() })
      else if (event.type === 'turn/end' && live.delete(id)) setActivity(id, undefined)
      return
    }
    if (!rt.isBotSession(id) && !rt.roomOf(id) && !switchedEnd) {
      // A deleted Bot's Session can still be ending its turn; nothing of it stays.
      if (live.delete(id)) setActivity(id, undefined)
      return
    }
    const entry = liveOf(id)
    if (rt.activeRoomOf?.(id, entry.info) !== undefined || rt.groupOwners.has(id)) rt.touchRoomTurn?.(id)
    switch (event.type) {
      case 'subagent/catalog': {
        const childId = event.data?.childId
        const label = typeof event.data?.label === 'string' ? event.data.label.trim() : undefined
        noteSubagentStart(id, childId, label, event.time ?? Date.now())
        break
      }
      case 'tool/call': {
        const name = String(event.data?.name ?? '')
        const baseName = canonicalTeamToolName(name)
        const rawArgs = event.data?.arguments ?? event.data?.input
        if (baseName === 'message_bot') {
          let args
          try { args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs } catch {}
          const toSpec = typeof args?.to === 'string' ? args.to.trim() : ''
          ;(entry.allSendCalls ??= new Map()).set(event.data?.callId, toSpec)
          if (entry.peerReceiptQuiet === true) {
            ;(entry.peerReceiptSendCalls ??= new Map()).set(event.data?.callId, toSpec || event.data?.callId)
          }
        }
        if (entry.peerReceiptQuiet === true && (baseName === 'report_to_user' || baseName === 'post_to_group')) {
          ;(entry.peerReceiptRouteActions ??= new Map()).set(event.data?.callId, baseName)
        }
        if (entry.peerReceiptQuiet === true && (baseName === 'ask_user' || baseName === 'show_view')) {
          let args
          try { args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs } catch {}
          // 普通非交互 show_view 仍可能被隐藏，不是用户介入出口。
          ;(entry.peerReceiptCards ??= new Map()).set(event.data?.callId, { name: baseName, waits: baseName === 'ask_user' || args?.await_reply === true })
        }
        startCall(id, entry, event.data?.callId, name, String(event.data?.arguments ?? ''))
        // A program is as quick as the tools it runs, so its sub-calls decide.
        if (name !== PROGRAM_TOOL) {
          entry.toolCount = (entry.toolCount ?? 0) + 1
          if (rt.activeRoomOf?.(id, entry.info) !== undefined || rt.groupOwners.has(id)) rt.workRoomTurn?.(id, name)
        }
        break
      }
      case 'tool/ptc-dispatch-start': {
        const name = String(event.data?.name ?? '')
        startCall(id, entry, event.data?.subCallId, name, JSON.stringify(event.data?.arguments ?? {}))
        entry.toolCount = (entry.toolCount ?? 0) + 1
        if (rt.activeRoomOf?.(id, entry.info) !== undefined || rt.groupOwners.has(id)) rt.workRoomTurn?.(id, name)
        break
      }
      case 'tool/ptc-dispatch':
        endCall(id, entry, event.data?.subCallId)
        break
      case 'tool/result': {
        const message = event.data?.message
        const callId = event.data?.callId ?? message?.toolCallId ?? message?.source?.callId
        if (entry.allSendCalls?.has(callId)) {
          const rawTarget = entry.allSendCalls.get(callId)
          entry.allSendCalls.delete(callId)
          const receipt = textOf(message?.content).trim()
          if (message?.isError !== true && event.data?.isError !== true && /^(?:Delivered to |Queued for )/u.test(receipt)) {
            const set = (entry.messagedTargets ??= new Set())
            if (rawTarget) {
              set.add(rawTarget.replace(/^@/, '').toLowerCase())
              const resolved = rt.findBot?.(rawTarget)
              if (resolved?.id) set.add(resolved.id)
            }
          }
        }
        if (entry.peerReceiptSendCalls?.has(callId)) {
          const target = entry.peerReceiptSendCalls.get(callId)
          entry.peerReceiptSendCalls.delete(callId)
          const failed = entry.peerReceiptSendFailures ??= new Set()
          const receipt = textOf(message?.content).trim()
          if (message?.isError === true || event.data?.isError === true || !/^(?:Delivered to |Queued for )/u.test(receipt)) failed.add(target)
          else {
            failed.delete(target)
            entry.peerReceiptRouted = true
          }
        }
        if (entry.peerReceiptRouteActions?.has(callId)) {
          entry.peerReceiptRouteActions.delete(callId)
          if (message?.isError !== true && event.data?.isError !== true) {
            entry.peerReceiptRouted = true
          }
        }
        const card = entry.peerReceiptCards?.get(callId)
        entry.peerReceiptCards?.delete(callId)
        if (card?.waits === true && message?.isError !== true && event.data?.isError !== true) {
          entry.peerReceiptEscalated = true
        }
        if (event.data?.meta?.dsbotUserReport?.audience === 'user' && message?.isError !== true && event.data?.isError !== true) {
          entry.userReported = true
        }
        endCall(id, entry, callId)
        break
      }
      case 'turn/start': {
        setActivity(id, 'thinking')
        entry.turn = event.data.turn
        entry.originTurn = event.data.turn
        const startAt = event.time ?? Date.now()
        entry.physicalTurnStart = startAt
        entry.mixedInputs = entry.carry?.mixedInputs === true
        entry.since = entry.resumeTransitionSince ?? startAt
        entry.texts = []
        entry.shown = 0
        entry.step = undefined
        entry.info = undefined
        entry.patrolQuiet = false
        entry.userReported = false
        entry.upstreamAutoContinueInternal = false
        entry.scheduleInputs = undefined
        entry.peerReceiptQuiet = false
        entry.peerReceiptPublic = entry.peerReceiptPendingPublic === true
        entry.peerReceiptPendingPublic = false
        entry.peerReceiptEscalated = false
        entry.peerReceiptRouted = false
        entry.peerReceiptCards = undefined
        entry.peerReceiptSendCalls = undefined
        entry.peerReceiptSendFailures = undefined
        entry.peerReceiptRouteActions = undefined
        entry.allSendCalls = undefined
        entry.messagedTargets = undefined
        entry.peerReceiptQuestionAtStart = state.questions?.[id]
        entry.peerReceiptViewAtStart = state.views?.[id]
        entry.toolCount = 0
        entry.allSendCalls = undefined
        entry.messagedTargets = undefined
        entry.localDoing = undefined
        entry.bgWait = undefined
        entry.calls = undefined
        entry.lastActivityAt = startAt
        entry.usage = undefined
        entry.suppressedSubagent = false
        // A turn turned away before its first step may end without a turn/end.
        entry.switched = false
        entry.lastSwitched = false
        entry.retrying = false
        entry.answers = false
        entry.opened = false
        entry.joined = []
        entry.later = []
        entry.steeredAt = undefined
        entry.carried = false
        let claimedPending
        let claimedPendingText
        if (entry.pending !== undefined) {
          claimedPending = entry.pending
          claimedPendingText = entry.pendingText
          claimTrigger(id, entry, claimedPending)
          entry.pending = undefined
          entry.pendingText = undefined
          entry.resumeTransitionSince = undefined
          entry.since = startAt
        }
        if (entry.carry !== undefined) {
          const carry = entry.carry
          entry.carry = undefined
          entry.resumeTransitionSince = undefined
          if (typeof carry.since === 'number' && Number.isFinite(carry.since)) entry.since = carry.since
          entry.texts = carry.texts
          entry.shown = carry.shown
          entry.answers = carry.answers
          entry.joined = carry.joined
          entry.later = carry.later
          entry.toolCount = carry.toolCount ?? 0
          entry.peerReceiptPublic = carry.peerReceiptPublic === true
          entry.patrolQuiet = carry.patrolQuiet === true
          entry.userReported = carry.userReported === true
          if (Array.isArray(carry.scheduleInputs) && carry.scheduleInputs.length > 0) entry.scheduleInputs = [...carry.scheduleInputs]
          if (entry.patrolQuiet) markExchangeTurn(id, entry.turn)
          // 空的 steer cut 尚未认领输入，下一条真实消息仍须决定路由。
          // pre-start 消息已认领的发送者债务继续保留。
          entry.opened = carry.opened === true || carry.info !== undefined
          entry.carried = true
          if (carry.info !== undefined) claimTrigger(id, entry, carry.info)
          entry.joined = carry.joined
          // A request the carry displaced as this turn's trigger keeps its deferred
          // place, the same as a request that joins a running turn.
          if (carry.info !== undefined && claimedPending !== undefined
            && claimedPending.exchangeId !== carry.info.exchangeId
            && (expectsReply(claimedPending) || claimedPending.role === 'room') && !answersUser(claimedPending)) {
            entry.joined = [...carry.joined, { info: claimedPending, text: claimedPendingText }]
          }
        }
        break
      }
      case 'user/message': {
        const source = event.data?.source
        // Pure context notice injected before the user's message on a newly forked foreground;
        // must not open/claim the turn or pollute entry.info (so userAnswered stays intact).
        if (source?.kind === SOURCE_KIND && source.role === 'task-handoff') break
        if (source?.kind === 'tool-jobs') {
          entry.resumeTransitionSince = undefined
          if (!entry.opened && !entry.carried) entry.since = entry.physicalTurnStart ?? event.time ?? Date.now()
          const route = resolveJobNotice(session, event.data)
          if (route === undefined) { markExchangeTurn(id, entry.turn); break }
          if (route.patrolQuiet === true) { entry.patrolQuiet = true; markExchangeTurn(id, entry.turn) }
          if (route.lane !== 'public') {
            entry.opened = true
            entry.answers = true
            if (route.info !== undefined) claimTrigger(id, entry, route.info)
            markExchangeTurn(id, entry.turn)
          }
          break
        }
        if (source?.kind === 'dsbot-continuation' && source.version === 1 && source.sessionId === id && source.routing) {
          // 持久Session事件已deepFreeze；运行态必须独立复制，不能把冻结数组交给后续正文push。
          const routing = JSON.parse(JSON.stringify(source.routing))
          // 继续件先独占新回合；其他会话/用户消息不能取走它的原始 exchange。
          if (entry.opened === true) throw new Error('scheduler continuation must open its own turn')
          entry.peerReceiptPublic = routing.peerReceiptPublic === true
          if (routing.info !== undefined) claimTrigger(id, entry, routing.info)
          for (const key of ['originTurn', 'joined', 'later', 'texts', 'shown', 'answers', 'opened', 'toolCount',
            'patrolQuiet', 'userReported', 'peerReceiptQuiet', 'peerReceiptPublic', 'peerReceiptEscalated', 'peerReceiptRouted', 'peerReceiptQuestionAtStart', 'peerReceiptViewAtStart']) {
            if (routing[key] !== undefined) entry[key] = routing[key]
          }
          const restoredSince = typeof routing.since === 'number' && Number.isFinite(routing.since)
            ? routing.since
            : entry.yieldedOriginSince?.get(routing.originTurn)
          entry.since = typeof restoredSince === 'number' && Number.isFinite(restoredSince)
            ? restoredSince
            : (entry.physicalTurnStart ?? entry.since)
          entry.resumeTransitionSince = undefined
          entry.peerReceiptCards = new Map(routing.peerReceiptCards ?? [])
          entry.peerReceiptSendCalls = new Map(routing.peerReceiptSendCalls ?? [])
          entry.peerReceiptSendFailures = new Set(routing.peerReceiptSendFailures ?? [])
          entry.messagedTargets = new Set(routing.messagedTargets ?? [])
          if (entry.patrolQuiet === true) markExchangeTurn(id, entry.turn)
          break
        }
        if (entry.resumeTransitionSince !== undefined && (source === undefined || ['user', REPLY_KIND, 'schedule', SOURCE_KIND, 'subagent-settled'].includes(source.kind))) {
          entry.resumeTransitionSince = undefined
          if (!entry.opened && !entry.carried) entry.since = entry.physicalTurnStart ?? event.time ?? Date.now()
        }
        // 巡检是后台触发，不把普通模型正文当成已声明的用户报告或同事投递。
        if (source?.kind === 'schedule' && rt.chatOwners.has(id) && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id) && entry.opened !== true) {
          entry.patrolQuiet = true
          markExchangeTurn(id, entry.turn)
        }
        if (source?.kind === 'schedule') {
          ;(entry.scheduleInputs ??= []).push({ source, content: event.data?.content })
        }
        if (entry.patrolQuiet === true && (source?.kind === 'user' || source?.kind === REPLY_KIND || source?.audience === 'user')) {
          entry.patrolQuiet = false
          unmarkExchangeTurn(id, entry.turn)
        }
        // v18.36 兜底红线：真人直接私聊消息落入主 Session 时，绝不允许沿用单大脑群路由或留在 exchangeTurns 隐藏进后台小结。
        if ((source?.kind === 'user' || source?.kind === REPLY_KIND) && rt.chatOwners.has(id) && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)) {
          if (unifiedRoomTurn(entry.info)) entry.info = undefined
          if (entry.turn !== undefined) unmarkExchangeTurn(id, entry.turn)
        }
        if (source === undefined || source?.kind === 'user' || source?.kind === REPLY_KIND
          || (source?.kind === SOURCE_KIND && source.audience === 'user')) {
          exposePeerReceipt(id, entry)
        }
        // 一个非回执任务混入后，本策略不再把整回合当作纯回执。
        if (entry.peerReceiptQuiet === true && source?.kind === SOURCE_KIND && source.peerRequest !== true
          && !expectsReply(source)
          && (!standalonePeerReceipt(id, source) || rt.ownsWork?.(rt.selfOf(id), rt.workOf?.(source)))) {
          exposePeerReceipt(id, entry)
        }
        if (source?.kind === 'subagent-settled' || source?.kind === 'agent-message') {
          const childId = typeof source.senderSessionId === 'string' ? source.senderSessionId : undefined
          // Only settlement ends a child's turn; an intermediate `agent-message` keeps the
          // child active and preserves its label until it actually settles.
          if (source.kind === 'subagent-settled' && childId !== undefined) {
            noteSubagentEnd(childId)
            const activeSubRoom = rt.activeRoomOf?.(id, entry.info) ?? rt.groupOwners.get(id)
            if (activeSubRoom !== undefined) void rt.goalSettled?.(rt.roomOf(activeSubRoom.roomId)).catch(error => rt.warn('ds-bot: goal settle failed: %s', error))
          }
          if (stoppedSubagentParents.has(id) || (childId !== undefined && stoppedSubagents.has(childId))) {
            entry.suppressedSubagent = true
            void rt.resolveAgent(id).then(agent => agent?.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })).catch(() => {})
            break
          }
          // An ending the lifecycle event never brought here (a reload lost it) still
          // says why the child stopped: the notice names it, so the group's row appears.
          if (source.kind === 'subagent-settled' && childId !== undefined) {
            const stopReason = noticeStopReason(source, event.data?.content)
            const label = endedSubagentLabels.get(childId)
            endedSubagentLabels.delete(childId)
            if (stopReason !== undefined && (rt.activeRoomOf?.(id, entry.info) !== undefined || rt.groupOwners.has(id))) noteSubagentFailure(id, childId, { stopReason, helper: label })
          }
        } else if (source?.kind === 'user' || source?.kind === SOURCE_KIND) {
          stoppedSubagentParents.delete(id)
        }
        // A result that came back counts as taken once a turn reads it.
        if (source?.kind === SOURCE_KIND && source.work !== undefined && source.replyTo !== undefined) rt.takenWork?.(source.work, source.replyTo, source.exchangeId)
        // A message that shares a step with a bare handoff package is what the turn
        // answers, so the turn is not a hidden acknowledgement.
        const bare = info => info?.handoff === true && info.resume !== true
        // Whether the turn was already opened by an earlier message decides what a
        // Bot relay that lands inside it may claim: the first message of a turn
        // still claims it as today, a later one only joins it.
        const opened = entry.opened === true
        if (entry.turn !== undefined && (opened || entry.info !== undefined) && !bare(source)
          && (source?.kind === 'user' || source?.kind === REPLY_KIND || source?.kind === 'schedule' || source?.kind === SOURCE_KIND)
          && !(source.kind === SOURCE_KIND && source.exchangeId && source.exchangeId === entry.info?.exchangeId
            && source.senderSessionId === entry.info.senderSessionId && source.role === entry.info.role)) entry.mixedInputs = true
        if (entry.turn !== undefined && !bare(source)
          && (source?.kind === 'user' || source?.kind === REPLY_KIND || source?.kind === 'schedule' || source?.kind === SOURCE_KIND)) {
          entry.opened = true
        }
        if (entry.turn !== undefined && (source?.kind === 'user' || source?.kind === REPLY_KIND || source?.kind === SOURCE_KIND)) {
          if (bare(source)) {
            if (entry.answers) break
          } else {
            entry.answers = true
            if (bare(entry.info)) {
              unmarkExchangeTurn(id, entry.turn)
              entry.info = undefined
            }
          }
        }
        if (source?.kind === SOURCE_KIND && source.role === 'post' && rt.roomOf(id)) {
          // A long post comes as a file (attachLong), which stays with its line.
          const files = (Array.isArray(event.data.content) ? event.data.content : []).filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
          const images = (Array.isArray(event.data.content) ? event.data.content : []).filter(block => block?.type === 'image' && block.attachment !== undefined).map(block => block.attachment)
          queueRoomMessage(rt.roomOf(id).id, {
            text: textOf(event.data.content).replace(/^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, ''),
            ...(files.length > 0 ? { files } : {}),
            ...(images.length ? { images, imageSessionId: id } : {}),
            botId: source.senderSessionId,
            name: source.senderName,
            ...(source.ledgerPost === true ? { ledgerPost: true } : {}),
            ...(source.length !== undefined ? { length: source.length } : {}),
            reportBack: source.reportBack === true,
            ...(source.claims === undefined ? {} : { claims: source.claims }),
            // The turn's change line travels with its post; without it a completion
            // notice that arrives after the round closed has nothing to show.
            ...(source.changes === undefined ? {} : { changes: source.changes }),
            ...(source.member ? { member: true } : {}),
            ...(source.priority ? { priority: true } : {}),
            // Who the whole post called. `text` may be only its opening (attachLong).
            ...(source.mentions ? { mentions: source.mentions } : {}),
            ...(source.sub ? { sub: source.sub } : {}),
            ...(source.late ? { late: true } : {}),
            ...(source.progress ? { progress: true } : {}),
            ...(source.quiet ? { quiet: true } : {}),
            ...(source.failed ? { failed: source.failed } : {}),
            ...(source.resumed ? { resumed: true } : {}),
            ...(source.again ? { again: true } : {}),
            ...(source.stopped ? { stopped: true } : {}),
            ...(source.done ? { done: true } : {}),
            ...(source.askedBy ? { askedBy: source.askedBy } : {}),
            ...(source.batch ? { batch: source.batch } : {}),
            ...(source.batchEnd ? { batchEnd: true } : {}),
            ...(source.fromRoomId ? { fromRoomId: source.fromRoomId } : {}),
            ...(source.fromPart ? { fromPart: source.fromPart } : {}),
            // A post written into a running round already carries its log seq, or true
            // when its event needed none; the relay must not write it again.
            ...(source.logged !== undefined ? { logged: source.logged } : {}),
            ...(source.called ? { called: true } : {}),
          })
        } else if (source?.kind === SOURCE_KIND && source.role === 'kickoff' && rt.roomOf(id)) {
          queueRoomMessage(rt.roomOf(id).id, { text: '', kickoff: true })
        } else if (source?.kind === SOURCE_KIND && source.role === 'goal' && rt.roomOf(id)) {
          // A goal message — the user's draft ask, an idle goal check, a resume —
          // opens a round of its own; the draft ask is the user's line.
          queueRoomMessage(rt.roomOf(id).id, {
            text: textOf(event.data.content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, ''),
            ...(source.goal !== undefined ? { goal: source.goal } : {}),
            ...(source.goalId !== undefined ? { goalId: source.goalId } : {}),
          })
        } else if (source?.kind === SOURCE_KIND) {
          if (entry.turn === undefined) {
            entry.pending = source
            entry.pendingText = textOf(event.data.content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
          }
          else if (!opened) claimTrigger(id, entry, source)
          else if (source.work !== undefined && source.work !== rt.workOf?.(entry.info) && !expectsReply(source)) {
            // A result for other work than this turn's informs it, and comes back in a
            // turn of its own once this one ends, which goes on with that work.
            entry.later = [...(entry.later ?? []), { info: source, text: textOf(event.data.content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '') }]
          } else if ((expectsReply(source) || source.role === 'room') && !answersUser(source)
            && source.exchangeId !== entry.info?.exchangeId
            && !(entry.joined ?? []).some(joined => joined.info.exchangeId === source.exchangeId)) {
            // A request that lands inside a running turn steers that work but is
            // answered in a hidden turn of its own once the work is done, so the
            // sender never gets the turn's text. A failed-switch resume message
            // re-sends the trigger's own source; the same exchangeId must not join twice.
            const text = textOf(event.data.content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
            entry.joined = [...(entry.joined ?? []), { info: source, text }]
          }
          // A mid-turn relay that owes no reply only informs the turn: it neither
          // claims the running turn nor queues as the next one's trigger.
        } else if (source?.kind === 'schedule' && rt.roomOf(id)) {
          // A group's scheduled task reaches the group as the user's message.
          queueRoomMessage(rt.roomOf(id).id, { text: reminderText(textOf(event.data.content)) })
        } else if (source?.kind === REFERENCE_KIND && rt.roomOf(id)) {
          attachReference(roomInbox.get(rt.roomOf(id).id), source, textOf(event.data.content))
        } else if (source?.kind === 'subagent-settled') {
          // A settled sub-run's notice: the work it hung under goes on once a turn
          // reads it, like a reply that came back. The notice names only the child;
          // its run is the earliest of the child's not read yet. One read while a
          // turn does other work comes back in a turn of its own, like any
          // handed-back result.
          const run = rt.subWorkRun?.(source.senderSessionId)
          if (run !== undefined) {
            rt.takenWork?.(run.parent, run.id)
            const info = { kind: SOURCE_KIND, role: 'reply', work: run.parent, replyTo: run.id, exchangeId: run.id, senderSessionId: source.senderSessionId }
            if (entry.turn === undefined) entry.pending = info
            else if (entry.info === undefined && !opened) {
              // DSH opens the turn before it records the message that filled its
              // inbox: a notice that opened the turn claims it, like the first
              // relay of a turn.
              entry.opened = true
              entry.answers = true
              claimTrigger(id, entry, info)
            } else if (rt.workOf?.(entry.info) !== run.parent) entry.later = [...(entry.later ?? []), { info, text: textOf(event.data.content) }]
          }
        } else if (source?.kind === 'user' || source?.kind === REPLY_KIND) {
          if (rt.roomOf(id) && source.kind === 'user') {
            const content = Array.isArray(event.data.content) ? event.data.content : []
            const images = content.filter(block => block?.type === 'image' && !block.offloaded).map(block => block.attachment)
            const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
            queueRoomMessage(rt.roomOf(id).id, { text: textOf(event.data.content), ...(images.length > 0 ? { images } : {}), ...(files.length > 0 ? { files } : {}), ...(viaOf(source) ? { via: viaOf(source) } : {}) })
          }
          const own = rt.chatOwners.get(id)
          if (own !== undefined && !rt.taskOwners?.has(id)) rt.userWrote(own)
          // Any user message answers or supersedes the open question card and view card.
          let dropped = false
          if (state.questions[id] !== undefined) {
            rt.closeCard(id, state.questions[id], 'replied')
            delete state.questions[id]
            dropped = true
          }
          if (state.views?.[id] !== undefined) {
            rt.closeCard(id, state.views[id], 'replied')
            delete state.views[id]
            dropped = true
          }
          if (dropped) void rt.save().catch(() => {})
        }
        break
      }
      case 'agent/inbox/spliced':
        for (const message of event.data?.inserted ?? []) rt.noteCanceledDirectWork(id, message)
        // A message the user sends to a group while its round runs joins that round.
        if (rt.roomOf(id)) rt.nudgeRoom?.(rt.roomOf(id).id)
        if (stoppedSubagentParents.has(id)) {
          for (const inserted of event.data?.inserted ?? []) {
            if (inserted?.source?.kind === 'subagent-settled' || stoppedSubagents.has(inserted?.source?.senderSessionId)) {
              void rt.resolveAgent(id).then(agent => agent?.inbox?.remove(inserted.id)).catch(() => {})
            }
          }
        }
        // A message the user steered into the running turn is fresh input, like
        // a send that never queued.
        if (event.data?.target === 'next-step' && entry.turn !== undefined
          && (event.data.inserted ?? []).some(message => message?.source?.kind === 'user'
            || message?.source?.kind === REPLY_KIND
            || (message?.source?.kind === SOURCE_KIND && message.source.audience === 'user'))) {
          // 入队尚未消费，不能因此解封此前同事回合的正文。
          entry.steeredAt = event.time ?? Date.now()
        }
        break
      case 'assistant/message': {
        const content = event.data?.message?.content
        const body = textOf(content)
        const background = entry.patrolQuiet || entry.peerReceiptQuiet || entry.info?.kind === SOURCE_KIND
        const invalid = background && (invalidBackgroundReceipt(body) || (Array.isArray(content) && content.length > 1 &&
          invalidBackgroundReceipt(content.filter(block => block?.type === 'text').map(block => block.text).join(''))))
        if (invalid) rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'INVALID_BACKGROUND_RECEIPT',
          text: 'Malformed background acknowledgment withheld. No result was inferred.', sessionId: id })
        if (invalid) entry.invalidReceipt = true
        else if (body.trim() && body.trim() !== '[PASS]') entry.invalidReceipt = false
        const text = invalid ? '' : body
        const called = Array.isArray(content) && content.some(block => block?.type === 'tool-call')
        const messageUsage = event.data?.usage ?? usageChunk(event.data?.stream)
        if (messageUsage !== undefined) entry.usage = messageUsage
        if (text !== '' && text !== HANDOFF_ACK) {
          // What a turn says goes on to the group or the sender, read from other folders.
          entry.texts.push(absoluteLinks(relayToolText(text), rt.sessionFolder?.(session)))
          if (entry.turn !== undefined) showSteps(id, entry, called ? entry.texts.length : entry.texts.length - 1)
        }
        entry.lastText = text
        entry.lastCalled = called
        entry.step = entry.patrolQuiet === true ? undefined : called && text !== HANDOFF_ACK ? stripWrittenCalls(text) || undefined : undefined
        break
      }
      case 'turn/end': {
        setActivity(id, undefined)
        const invalidReceipt = entry.invalidReceipt === true
        delete entry.invalidReceipt
        if (event.data?.reason?.kind === 'yielded') {
          // 尚未完成：不投递正文、不解封私有回执、不结算 work/room waiter。
          // 路由快照已在同 ID 的继续件中；保留原始起始时间映射与过渡防抖供续件无缝恢复。
          const yieldedOrigin = entry.originTurn ?? event.data?.turn
          if (typeof entry.since === 'number' && Number.isFinite(entry.since)) {
            const map = entry.yieldedOriginSince ??= new Map()
            if (Number.isSafeInteger(yieldedOrigin) && !map.has(yieldedOrigin)) map.set(yieldedOrigin, entry.since)
            entry.resumeTransitionSince = entry.since
          }
          for (const key of ['turn', 'originTurn', 'info', 'step', 'since', 'physicalTurnStart', 'steeredAt', 'tool', 'localDoing', 'bgWait', 'calls', 'lastText', 'lastCalled', 'usage', 'carry', 'pending', 'pendingText']) entry[key] = undefined
          entry.texts = []; entry.shown = 0; entry.toolCount = 0; entry.joined = []; entry.later = []
          entry.opened = false; entry.answers = false; entry.carried = false
          entry.peerReceiptQuiet = false; entry.peerReceiptPublic = false; entry.peerReceiptEscalated = false
          break
        }
        // A steer cut leaves the turn's routing state for the fresh turn that
        // claims the steer: nothing is answered or delivered for the cut one.
        const cut = entry.cut
        entry.cut = undefined
        const steerCut = cut !== undefined && event.data?.reason?.kind === 'aborted'
          && event.data.reason.reason?.kind === 'hook' && event.data.reason.reason.reason === STEER_CUT
        if (steerCut) {
          const carryInfo = unifiedRoomTurn(entry.info) ? undefined : entry.info
          entry.carry = { since: entry.since, mixedInputs: entry.mixedInputs, patrolQuiet: entry.patrolQuiet === true, userReported: entry.userReported === true, ...(Array.isArray(entry.scheduleInputs) ? { scheduleInputs: [...entry.scheduleInputs] } : {}), opened: entry.opened === true, info: carryInfo, joined: entry.joined ?? [], later: entry.later ?? [], texts: entry.texts.slice(0, cut.texts), shown: entry.shown, answers: entry.answers, toolCount: entry.toolCount ?? 0, peerReceiptPublic: entry.peerReceiptPublic === true }
        }
        // 失败不解封自由正文。无正文的结构化诊断与原生 repair/approval 卡保留。
        if (entry.peerReceiptQuiet === true && !steerCut && event.data?.reason?.kind !== 'completed') {
          rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'PEER_REPLY_INCOMPLETE',
            text: 'Internal peer receipt processing did not complete; inspect its original session log.',
            sessionId: id })
        }
        const info = entry.info
        const originTurn = entry.originTurn ?? event.data?.turn
        const nativePeerReply = entry.nativePeerReply
        const joined = entry.joined ?? []
        // What the group already saw of the turn is not posted again.
        const texts = nativePeerReply ? [relayToolText(nativePeerReply.text)] : entry.texts.slice(entry.shown)
        const allTurnTexts = [...entry.texts]
        // Whether the turn wrote any text, also text the group already saw.
        const wroteText = entry.texts.length > 0
        const shown = entry.shown > 0 || (info?.retried === true && promisedOpenings.delete(info.exchangeId))
        const lastText = nativePeerReply?.text ?? entry.lastText, lastCalled = entry.lastCalled
        const patrolQuiet = entry.patrolQuiet === true
        const mixedInputs = entry.mixedInputs === true
        const upstreamAutoContinueInternal = entry.upstreamAutoContinueInternal === true
        const userReported = entry.userReported === true
        const scheduleInputs = entry.scheduleInputs
        const peerReceiptQuiet = entry.peerReceiptQuiet === true
        const peerReceiptEscalated = entry.peerReceiptEscalated === true
          || (state.questions?.[id] !== undefined && state.questions[id] !== entry.peerReceiptQuestionAtStart)
          || (state.views?.[id] !== undefined && state.views[id] !== entry.peerReceiptViewAtStart)
        const peerReceiptSendUnresolved = (entry.peerReceiptSendCalls?.size ?? 0) > 0 || (entry.peerReceiptSendFailures?.size ?? 0) > 0
        const peerReceiptRouted = entry.peerReceiptRouted === true && !peerReceiptSendUnresolved
        const messagedTargets = entry.messagedTargets ? new Set(entry.messagedTargets) : undefined
        const usage = entry.usage
        const toolCount = entry.toolCount ?? 0
        const suppressedSubagent = entry.suppressedSubagent === true
        // A turn stopped for a switch goes on in the next part, which answers instead.
        const switched = entry.switched === true
        // A turn the plugin watched start. A turn/end replayed after a restart, whose
        // turn is settled from the Session's log, is not one (resume.js does that).
        const watched = entry.turn !== undefined
        const turn = entry.turn
        const since = entry.since
        entry.turn = undefined
        entry.info = undefined
        entry.texts = []
        entry.shown = 0
        entry.step = undefined
        entry.toolCount = 0
        entry.allSendCalls = undefined
        entry.messagedTargets = undefined
        entry.suppressedSubagent = false
        entry.switched = false
        entry.lastSwitched = switched
        entry.joined = []
        entry.since = undefined
        entry.physicalTurnStart = undefined
        entry.resumeTransitionSince = undefined
        if (!steerCut && entry.yieldedOriginSince) entry.yieldedOriginSince.delete(originTurn)
        entry.steeredAt = undefined
        entry.tool = undefined
        entry.localDoing = undefined
        entry.bgWait = undefined
        entry.calls = undefined
        entry.lastText = undefined
        entry.lastCalled = undefined
        entry.nativePeerReply = undefined
        entry.usage = undefined
        entry.userReported = false
        entry.upstreamAutoContinueInternal = false
        entry.scheduleInputs = undefined
        const later = entry.later ?? []
        entry.later = []
        if (steerCut || suppressedSubagent) {
          rt.dropRoomStepEcho?.(id)
          break
        }
        for (const result of later) {
          const targetSessionId = laterTarget(id)
          if (targetSessionId === undefined && (rt.groupOwners.has(id) || rt.pastOwners?.has(id))) continue
          void rt.deliver({
            fromId: result.info.senderSessionId,
            toId: rt.selfOf(id),
            // A result handed back to the turn's own part, or to the successor part after a switch.
            ...(targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
            text: result.text,
            role: result.info.role,
            exchangeId: result.info.exchangeId,
            replyTo: result.info.replyTo,
            work: result.info.work,
            ...(result.info.roomId ? { roomId: result.info.roomId } : {}),
            ...(result.info.unifiedBrain === true ? { unifiedBrain: true } : {}),
            ...(result.info.taskId ? { taskId: result.info.taskId } : {}),
            ...(result.info.imOrigin ? { imOrigin: result.info.imOrigin } : {}),
            deferred: true,
          }).catch(error => rt.warn('ds-bot: handing back a result failed: %s', error))
        }
        const reason = event.data?.reason
        // resume.js 会在宿主退出后继续原回合。此时发送停止回执会提前关闭派单，
        // 收件人会同时看到“已停止”和恢复后的答案，或误以为需要另派一次。
        const disposed = reason?.kind === 'aborted' && reason.reason?.kind === 'disposed'
        const failure = reason?.kind === 'error' && !switched ? turnFailure(reason.error) : undefined
        if (failure !== undefined) noteTurnFailure(id, failure)
        // A route that is not a model endpoint refuses every generation; the failed
        // Session's own request names it, so it is refused everywhere from now on.
        if (failure?.code === 'HOSTED_ENGINE_ROUTE') {
          const config = session.requestHeader?.()?.config
          const ref = config?.provider && config?.model ? `${config.provider}/${config.model}` : undefined
          if (ref !== undefined) void rt.routeRefused(ref, rt.botOf(rt.selfOf(id))).catch(error => rt.warn('ds-bot: %s still failing: %s', ref, error))
        }
        const groupOwner = rt.activeRoomOf?.(id, info) ?? rt.groupOwners.get(id)
        const held = groupOwner !== undefined ? rt.takeRoomSteps?.(id) ?? '' : ''
        if (switched) {
          rt.dropRoomStepEcho?.(id)
          break
        }
        const owner = rt.chatOwners.get(id)
        // A turn cut off at the output limit is not a finish: whoever reads its answer
        // is told, and the diagnostics record it. Nothing written at all, twice in a
        // row, is what a route over the window it really has leaves behind, and the
        // context check then moves the part on instead of sending the same size again.
        const cutOff = watched && failure === undefined && reason?.kind === 'max-tokens'
        const route = session.requestHeader?.()?.config
        const outputTokens = Number(usage?.outputTokens)
        const usedBudget = Number.isFinite(outputTokens) && Number(route?.maxTokens) > 0 && outputTokens >= Number(route.maxTokens)
        const wroteNothing = cutOff && !wroteText && !usedBudget
        const premature = cutOff && prematureCutOff(usage, route)
        rt.noteCutOffTurn?.(id, { withoutText: wroteNothing, premature })
        if (cutOff) noteCutOffTurn(id, { session, wroteNothing, ...(premature ? { outputTokens } : {}) })
        const primaryBotChat = owner !== undefined && rt.chatOf(owner) === id && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)
        const order = acceptedOrders.get(info)
        const quietOrder = order && order.session === session && order.turn === turn && event.data.turn === turn &&
          primaryBotChat && !nativePeerReply && !toolCount && reason?.kind === 'completed' && texts.length === 1 && texts[0] === '[PASS]'
        if (order) acceptedOrders.delete(info)
        const peerAskerOf = (src) => {
          if (!src || src.nativeDeliveryHandled === true) return undefined
          const work = rt.workOf?.(src)
          const target = rt.ownsWork?.(owner, work) ? rt.workAsker(work) : src
          if (!target || !expectsReply(target) || answersUser(target)) return undefined
          if (typeof target.exchangeId !== 'string' || target.exchangeId === '') return undefined
          return clonePeerSource(target)
        }
        // 同席可同时收到私聊、巡检、看板及其他派单。只有唯一归属的原请求或它的专用重试可结算。
        const retryBot = watched && primaryBotChat && event.data.turn === turn ? rt.botOf(owner) : undefined
        const prior = retryBot?.upstreamRetry
        const hasHeld = Boolean(prior?.heldPeers?.length)
        const singleInput = !mixedInputs && !joined.length && !patrolQuiet && !scheduleInputs?.length
          && !userReported && !peerReceiptEscalated && state.questions?.[id] === undefined && state.views?.[id] === undefined
        const priorTarget = hasHeld && heldTarget(retryBot, prior)
        const exactRequest = priorTarget && info?.role === 'request' && info.exchangeId === priorTarget.exchangeId
          && info.senderSessionId === priorTarget.senderSessionId && info.senderRoomId === priorTarget.senderRoomId
          && info.senderPart === priorTarget.senderPart && info.senderChatSessionId === priorTarget.senderChatSessionId
          && info.audience !== 'user'
        const boundProbe = priorTarget && matchesProbe(prior, id, info)
        const ownsRetry = !hasHeld || (singleInput && (exactRequest || boundProbe))
        if (hasHeld && !ownsRetry && !quietOrder) reviewHeld(retryBot, prior)
        if (boundProbe && singleInput && disposed) {
          prior.disposedTurn = turn
          void rt.save().catch(() => {})
        }
        let holdPeerFailureOnUpstream = false
        let flushedHeldPeers = []
        let recoveredHeldPeers = []
        if (failure !== undefined) {
          if (watched) rememberFailure(id, turn, failure, session)
          const blockedNow = blockBot(id, session, failure, turn)
          if (blockedNow && owner !== undefined && info?.role === 'kickoff') rt.holdKickoffAgain(owner)
          if (groupOwner !== undefined) rt.blockTasks?.(groupOwner.roomId, groupOwner.botId, { cause: 'failed', code: failure.code, ...(failure.status ? { status: failure.status } : {}) })
          if (retryBot && ownsRetry) {
            const selfBot = retryBot
            const isBoardTurn = info?.role === 'board'
            if (selfBot !== undefined && !isPhysicallyIsolatedBot(selfBot) && !blockedNow && selfBot.blocked === undefined
              && isUpstreamRecoverableFailure(failure)) {
              const prev = selfBot.upstreamRetry
              const attempts = (Number.isInteger(prev?.attempts) && prev.attempts > 0 ? prev.attempts : 0) + 1
              const now = Date.now()
              const delayMs = upstreamBackoffMs(attempts)
              const poolKey = upstreamPoolKeyOf(selfBot, route?.provider, route?.model) || selfBot.id
              const asker = !isBoardTurn && singleInput && !speaksInGroup(id, info) ? peerAskerOf(info) : undefined
              const internalTurn = isBoardTurn
                ? true
                : (prev?.internalTurn !== undefined && !asker
                  ? prev.internalTurn === true
                  : Boolean(patrolQuiet || peerReceiptQuiet || upstreamAutoContinueInternal
                    || (info !== undefined && !answersUser(info) && info.kind !== 'user')))
              // 合并到同一模型回合的其他发件人仍走各自的失败通知，不能等下一份正文群发。
              const target = isBoardTurn ? undefined : (hasHeld ? priorTarget : asker)
              if (target && !hasHeld && info?.role === 'request' && info.senderSessionId === target.senderSessionId
                && info.senderChatSessionId !== undefined) target.senderChatSessionId = info.senderChatSessionId
              const standalone = hasHeld ? prior.standalone : target && !rt.ownsWork?.(owner, target.exchangeId)
              let keptPeers = []
              if (target && target.role === 'request' && attempts <= UPSTREAM_PEER_HOLD_MAX_ATTEMPTS) {
                holdPeerFailureOnUpstream = true
                keptPeers = [target]
              } else if (hasHeld) {
                flushedHeldPeers = [priorTarget]
              }
              selfBot.upstreamRetry = {
                attempts,
                code: failure.code,
                ...(failure.status === undefined ? {} : { status: failure.status }),
                ...(route?.provider ? { provider: route.provider } : {}),
                poolKey,
                at: now,
                retryAfter: now + delayMs,
                probing: false,
                internalTurn,
                sessionId: id,
                ...(keptPeers.length > 0 ? { heldPeers: keptPeers, ...(standalone ? { standalone:true } : {}) } : {}),
              }
              void rt.save().catch(() => {})
            } else if (selfBot?.upstreamRetry !== undefined) {
              flushedHeldPeers = Array.isArray(selfBot.upstreamRetry.heldPeers) ? [...selfBot.upstreamRetry.heldPeers] : []
              delete selfBot.upstreamRetry
              void rt.save().catch(() => {})
            }
          }
        } else if (reason?.kind === 'aborted' && !disposed) {
          if (retryBot && ownsRetry) {
            const selfBot = rt.botOf(owner)
            if (selfBot?.upstreamRetry !== undefined) {
              flushedHeldPeers = Array.isArray(selfBot.upstreamRetry.heldPeers) ? [...selfBot.upstreamRetry.heldPeers] : []
              delete selfBot.upstreamRetry
              void rt.save().catch(() => {})
            }
          }
        } else if (quietOrder) {
          // 本轮没有调用模型，不能据此解除上游故障或向仍在等待的其他请求补发回执。
          order.retire()
        } else if (reason?.kind === 'completed') {
          forgetFailure(id)
          const selfBotId = rt.selfOf(id)
          if (retryBot?.upstreamRetry !== undefined && ownsRetry) {
            if (boundProbe && lastCalled !== true && writesToolCall(lastText) && info?.retried !== true) {
              // 工具调用误写为文本时，下一次真正的重试继续使用同一条回信凭证。
              prior.probeExchangeId = randomUUID()
              prior.writtenRetry = true
              prior.writtenFor = info.exchangeId
              delete prior.disposedTurn
            } else {
              if (boundProbe) recoveredHeldPeers = [priorTarget]
              delete retryBot.upstreamRetry
            }
            void rt.save().catch(() => {})
          }
          unblockBot(selfBotId)
          unblockQuotaPoolSiblings(selfBotId, session)
          unblockUpstreamPoolSiblings(selfBotId, session)
          // A turn picked up after a restart that did not touch its tasks leaves them in doubt.
          if (groupOwner !== undefined && info?.resumed === true) rt.blockTasks?.(groupOwner.roomId, groupOwner.botId, { cause: 'restarted' }, since)
          else if (groupOwner !== undefined) rt.unblockTasks?.(groupOwner.roomId, groupOwner.botId)
          // A turn the user opened, or the Retry that answers the user.
          if (owner !== undefined && !rt.taskOwners?.has(id) && !patrolQuiet && !upstreamAutoContinueInternal && (info === undefined || info.role === 'continue')) rt.userAnswered(owner)
        }
        // A model that writes its tool call as text ends the turn as if it were done,
        // though nothing ran. It gets one more turn on the same trigger, so a waiting
        // round or sender gets the real answer; a second time, the text goes on without
        // the call.
        const nativeCall = writtenInvocation(lastText) >= 0
        const wroteCall = failure === undefined && reason?.kind === 'completed' && lastCalled !== true && writesToolCall(lastText)
        const promisedOnly = !wroteCall && failure === undefined && reason?.kind === 'completed'
          && toolCount === 0 && lastCalled !== true && info?.role === 'room'
          && promisesWork(lastText) && !rt.callsRoomMember?.(id, info, lastText)
        const retry = (wroteCall || promisedOnly) && info?.retried !== true && !(info?.role === 'room' && stoppedRoomTurns.has(info.exchangeId))
        entry.retrying = retry && !peerReceiptQuiet
        // 隐式同事终回执只在本物理回合真实落终态后结算；正文收据本身不放行。
        if (watched && nativePeerReply) void rt.finalizeNativePeerReply(session, event, nativePeerReply.id, { retry: retry && !peerReceiptQuiet }).catch(() => {})
        const rawReceiptReply = texts.join('\n').trim()
        const isPassToken = s => invalidBackgroundReceipt(s) || /^\[PASS\](?:$|[\s:：—\-·,，;；(（/]|[A-Za-z0-9_.-]{1,64}$)/i.test(s)
        const isProgressReceipt = info?.role === 'reply' && info?.parentExchangeId !== undefined && info?.replyTo === undefined

        // v18.28：自动拯救滞留在后台小结（回执轮/巡检轮/后台同事轮）中忘了调用 message_bot 的跨席位回复（严守 IsolatedBot6 隔离与 1 跳防乒乓）
        let autoRoutedColleague = false
        const naturallyAnswersPeer = !speaksInGroup(id, info)
          && info !== undefined
          && (expectsReply(info) || (rt.workOf?.(info) !== undefined && rt.ownsWork?.(rt.selfOf(id), rt.workOf?.(info))))
          && !answersUser(info)
        if (watched && !retry && !wroteCall && failure === undefined && reason?.kind === 'completed'
          && !naturallyAnswersPeer && info?.peerNotice !== true && owner !== undefined && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)
          && info?.role !== 'room'
          && (peerReceiptQuiet || patrolQuiet || info?.kind === SOURCE_KIND)
          && !invalidReceipt && !peerReceiptEscalated && rawReceiptReply !== '') {
          const selfBotId = rt.selfOf(id)
          const selfBot = selfBotId !== undefined ? rt.botOf(selfBotId) : undefined
          const origEx = (peerReceiptQuiet && info?.exchangeId && info?.senderSessionId && selfBotId)
            ? rt.exchangeOf?.(info.exchangeId, info.senderSessionId, selfBotId)
            : undefined
          const stranded = resolveStrandedColleagueReply({
            text: rawReceiptReply,
            selfBot,
            bots: state.bots ?? {},
            info,
            peerReceiptQuiet,
            messagedTargets,
            originalReplyText: origEx?.text ?? '',
          })
          if (stranded !== undefined && selfBotId !== undefined && rt.chatOf(selfBotId) === id) {
            autoRoutedColleague = true
            void rt.deliver({
              fromId: selfBotId,
              toId: stranded.targetBot.id,
              role: 'reply',
              autoRoutedNote: true,
              exchangeId: randomUUID(),
              text: stranded.text,
            }).catch(err => rt.warn?.('ds-bot: auto-routing stranded colleague reply from %s to %s failed: %s', selfBot?.name, stranded.targetBot.name, err))
          }
        }

        // v18.45.28/30：定时面向用户汇报（日报/周报/总汇报等）或后台轮直呼「你/您」汇报/请拍板却漏调 report_to_user 时，
        // 即使同回合后续插入了同事回执覆写 lastText，也扫描全回合已落盘步骤文本并自动解封到前台及更新未读状态。
        if (watched && !retry && !wroteCall && failure === undefined && reason?.kind === 'completed'
          && !naturallyAnswersPeer && !autoRoutedColleague && !userReported
          && owner !== undefined && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)
          && info?.role !== 'room' && (patrolQuiet || peerReceiptQuiet)) {
          const turnInputs = scheduleInputs ?? (info ? [{ source: info }] : [])
          const candidateTexts = [...allTurnTexts, lastText, rawReceiptReply]
            .map(s => String(s ?? '').trim())
            .filter(s => s !== '' && !isPassToken(s))
          if (candidateTexts.some(txt => hasExplicitUserReportPrefix(txt)
            || isImplicitUserFacingReport({ text: txt, inputs: turnInputs }))) {
            unmarkExchangeTurn(id, turn)
            rt.userAnswered(owner)
          }
        }

        // v18.45.5：当内部回执轮既无悬空/失败的发送调用（peerReceiptSendUnresolved === false），
        // 又已通过 resolveStrandedColleagueReply 自动挽救了任何漏调 message_bot 的跨席位回复后，
        // 席位自身的本地进度记录/台账归档小结直接静默收口，不再刷 PEER_REPLY_UNROUTED 假告警或强逼重跑一轮只为补写 [PASS]。
        const peerReplyUnrouted = peerReceiptQuiet && !autoRoutedColleague && !isCanceledDirectReceipt(info) && reason?.kind === 'completed'
          && !peerReceiptEscalated && !peerReceiptRouted
          && peerReceiptSendUnresolved
        // 每个真实回合至多处理一次终结；重复 turn/end 不能重投校正。已切段归档的旧 Part 或跨段迁移无原始单据的闭合回执不重投校正。
        if (watched && peerReplyUnrouted) {
          rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'PEER_REPLY_UNROUTED',
            text: 'Internal peer receipt ended without [PASS] or a native user-intervention card; no prose was treated as delivery.',
            sessionId: id })
          const selfBotId = rt.selfOf(id)
          if (info?.retried !== true && !isProgressReceipt && selfBotId !== undefined && rt.chatOf(selfBotId) === id) {
            void rt.deliver({ fromId: info.senderSessionId, toId: selfBotId, sessionId: id,
              role: info.role, exchangeId: info.exchangeId, ...(info.replyTo ? { replyTo: info.replyTo } : {}), ...(info.parentExchangeId ? { parentExchangeId: info.parentExchangeId } : {}), ...(info.peerOrigin ? { peerOrigin: info.peerOrigin } : {}),
              retried: true, retryReason: 'peer-routing', recordExchange: false,
              note: 'internal peer receipt routing correction',
            }).catch((err) => {
              if (err?.code === 'PEER_RECEIPT_PAYLOAD_UNVERIFIED' && !peerReceiptSendUnresolved) return
              rt.noteFailure?.({ source: 'turn', code: 'PEER_REPLY_CORRECTION_FAILED',
                text: 'Internal peer receipt routing correction could not be queued; inspect its original session log.', sessionId: id })
            })
          }
        }
        // 原生写成文本的工具重试与本策略互斥，避免一次回合投递两条校正。
        if (retry && !peerReceiptQuiet) {
          if (promisedOnly) {
            const opening = stripWrittenCalls(lastText ?? '')
            if (opening !== '') {
              rememberStopped(promisedOpenings, info.exchangeId)
              void rt.roomStepText?.(id, info, opening, !shown)?.catch(() => {})
            }
            roomWaiters.get(info.exchangeId)?.touch()
            void retryPromisedWork(id, info).catch(error => rt.warn('ds-bot: asking %s to run its promised work failed: %s', id, error))
          } else {
            void retryWrittenCall(id, info, nativeCall || toolCount > 0).catch(error => rt.warn('ds-bot: asking %s to run its written tool call failed: %s', id, error))
          }
        }
        const replyText = () => {
          const reply = (wroteCall || nativeCall ? texts.map(stripWrittenCalls) : texts).join('\n\n').trim()
          if (nativeCall) return INCOMPLETE_CALL
          if (wroteCall && reply === '') return 'Tried to run a tool but wrote the call as text, so it did not run.'
          if (cutOff) return reply === '' && wroteText ? CUT_OFF_NOTE : cutOffText(reply)
          return reply
        }
        let echoed = false
        const groupReply = () => {
          echoed = true
          return rt.withRoomSteps?.(id, held, replyText()) ?? replyText()
        }
        // Whoever the turn answers gets the same three-way rule: a failure notice,
        // the turn's text (or a stopped-before-answer line), or nothing.
        const name = rt.botOf(rt.selfOf(id))?.name ?? 'The other Bot'
        const turnEndToken = ++turnEndSeq
        const turnDedupKey = failure !== undefined
          ? `${turnEndToken}:error:${failure.requestId ?? failure.code}`
          : reason?.kind === 'aborted'
            ? `${turnEndToken}:aborted`
            : undefined
        const answer = (source, reply) => {
          if (!expectsReply(source) || answersUser(source)) return
          if (failure !== undefined && holdPeerFailureOnUpstream) return
          // 仅无义务的显式消息可选择静默；自动终回执从未成为 request，静默 [PASS] 结案时同步释放 state.works 记录。
          if (failure === undefined && reason?.kind === 'completed' && source.peerRequest === true
            && source.replyOptional === true && reply.trim() === '[PASS]') {
            rt.dropWork?.(source.exchangeId)
            return
          }
          if (failure === undefined && reason?.kind === 'completed' && source.peerRequest === true
            && source.replyOptional !== true && (reply.trim() === '' || reply.trim() === '[PASS]')) {
            tellSender(id, source, `${name} ended without answering your question. No substantive answer was produced; the original work remains unfinished.`)
            return
          }
          if (failure !== undefined) {
            // The sender was told a reply comes later; without this it would wait forever.
            tellSender(id, source, `${name} could not answer your message: its model call failed (${failureLine(failure)}). Tell the user if it matters; do not retry right away.`, undefined, { failure, dedupKey: turnDedupKey })
          } else if (reason?.kind === 'aborted') {
            // 取消后的半段正文留在原件中，不作为完成答案交给同事。
            tellSender(id, source, stoppedPeerNotice(name), undefined, turnDedupKey !== undefined ? { dedupKey: turnDedupKey } : undefined)
          } else if (reply !== '') {
            const attachmentTerminal = reason?.kind === 'completed' && substantivePeerReply(reply) ? event.seq : undefined
            tellSender(id, source, reply, undefined, attachmentTerminal !== undefined ? { attachmentTerminal } : undefined)
          }
        }
        // Work a Bot asked for, also when what came back for it opens the turn: while
        // anything handed on for it is still out, the answer waits; then it goes up with
        // what came back. A failed or stopped turn answers at once.
        const finish = (source, reply) => {
          if (source?.nativeDeliveryHandled === true) return // exact native receipt already handed to its original peer
          if (reason?.kind === 'completed' && !failure && (invalidReceipt || invalidBackgroundReceipt(reply))) {
            const pendingWork = rt.workOf?.(source)
            if (rt.ownsWork?.(rt.selfOf(id), pendingWork) && rt.waitsWork(pendingWork)) {
              rt.retainInterruptedReply?.(pendingWork)
              return
            }
            // 不让异常回执变成空答复，否则会回退到上次尚未交付的暂存文本。
            if (expectsReply(source) && !answersUser(source) && source.replyOptional !== true) {
              tellSender(id, source, name + ' returned an invalid acknowledgment. The original work remains unfinished.')
            }
            return
          }
          const work = rt.workOf?.(source)
          if (!rt.ownsWork?.(rt.selfOf(id), work)) return answer(source, reply)
          const asker = rt.workAsker(work)
          if (failure !== undefined || reason?.kind === 'aborted') return answer(asker, reply)
          const deferToReceipt = () => reason?.kind === 'completed'
            && privateWorkReceiptStillPending(rt, id, work, session.snapshotEvents())
          if (deferToReceipt()) return
          if (rt.waitsWork(work)) {
            rt.holdWork(work, reply, reason?.kind === 'completed' ? source : undefined)
            return
          }
          // With what came back, the answer may pass what one message carries.
          const original = state.works?.[work]
          const send = () => {
            const fresh = reason?.kind === 'completed' && substantivePeerReply(reply)
            const defer = () => state.works?.[work] !== original || deferToReceipt() || rt.holdPeerReply?.(work, fresh)
            if (defer()) return
            const text = rt.answerText(work, reply, name)
            const opts = fresh ? { attachmentTerminal: event.seq } : undefined
            if (text.length <= MESSAGE_INLINE_MAX) return tellSender(id, asker, text, undefined, opts)
            void rt.attachLong(text, 'Answer from ' + name + '.txt')
              .then(long => {
                if (!defer()) tellSender(id, asker, text, long, opts)
              })
              .catch(error => rt.warn('ds-bot: answer from %s not sent: %s', name, error))
          }
          const loading = rt.preparePeerReply?.(work)
          if (!loading) return send()
          void loading.then(ready => {
            if (ready) return send()
            rt.warn('ds-bot: reply retained because its assignment could not be verified')
          }).catch(error => rt.warn('ds-bot: reply verification failed: %s', error))
        }
        // A retried turn answers the same waiter or sender, so this one passes nothing on.
        if (!retry && info?.role === 'room') {
          const waiter = roomWaiters.get(info.exchangeId)
          roomWaiters.delete(info.exchangeId)
          const stopped = stoppedRoomTurns.delete(info.exchangeId)
          if (waiter !== undefined) {
            if (failure !== undefined) waiter.fail(failure)
            else waiter.resolve(reason?.kind === 'aborted' ? null : state.questions[id] !== undefined || state.views[id] !== undefined ? { answer: true, text: groupReply() } : groupReply())
          } else if (!stopped && reason?.kind !== 'aborted') {
            // The round moved on without this member; how its turn ends still reaches the group.
            if (failure !== undefined) void rt.lateRoomFailure?.(id, info, failure)
            else void rt.lateRoomReply?.(id, info, groupReply(), { shown, toolCount })
          }
        } else if (!retry && speaksInGroup(id, info)) {
          // A turn that failed before it took any input (DSH can turn it down before its
          // first step) never names its call, so the call waiting on this Session fails.
          const inRound = failure !== undefined && info === undefined && rt.failRoomTurn?.(id, failure) === true
          if (failure !== undefined) { if (!inRound) void rt.lateRoomFailure?.(id, info ?? {}, failure) }
          else if (reason?.kind !== 'aborted') void rt.lateRoomReply?.(id, info ?? {}, groupReply(), { shown, toolCount })
        } else if (!disposed && !quietOrder && !(retry && !peerReceiptQuiet) && info !== undefined) {
          const final = watched && !wroteCall && !nativeCall && !nativePeerReply && completedIndependentPeerText(
            session, event, info, originTurn, texts, text => absoluteLinks(text, rt.sessionFolder?.(session)))
          finish(info, typeof final === 'string' ? final : replyText())
        }
        const coveredExchangeIds = new Set()
        if (info !== undefined) {
          const asker = peerAskerOf(info)
          if (asker !== undefined) coveredExchangeIds.add(asker.exchangeId)
        }
        for (const request of joined) {
          if (request?.info?.role !== 'room') {
            const asker = peerAskerOf(request?.info)
            if (asker !== undefined) coveredExchangeIds.add(asker.exchangeId)
          }
          if (request.info.role === 'room' && stoppedRoomTurns.delete(request.info.exchangeId)) continue
          // 中途加入的私聊请求不是原回合的恢复触发器，交给已有的持久化延后队列。
          // 群轮次仍由群的恢复流程接管。用户停止和真正的错误照常通知派单方。
          if (failure !== undefined || (reason?.kind === 'aborted' && (!disposed || request.info.role === 'room'))) {
            if (request.info.role === 'room') {
              if (failure !== undefined) void rt.lateRoomFailure?.(id, request.info, failure)
            } else answer(request.info, '')
            continue
          }
          void rt.deliver({
            fromId: request.info.senderSessionId,
            fromSessionId: request.info.senderChatSessionId,
            peerRequest: request.info.peerRequest === true,
            replyOptional: request.info.replyOptional === true,
            toId: rt.selfOf(id),
            sessionId: id,
            text: request.text,
            role: request.info.role,
            exchangeId: request.info.exchangeId,
            ...(request.info.role === 'room' ? { roomId: request.info.roomId, askedBy: request.info.askedBy, note: 'you read this call during your last task; answer it now' } : {}),
            ...(request.info.senderRoomId ? { fromRoomId: request.info.senderRoomId } : {}),
            ...(request.info.senderPart ? { fromPart: request.info.senderPart } : {}),
            deferred: true,
          }).catch(error => rt.warn('ds-bot: deferred request delivery failed: %s', error))
        }
        if (flushedHeldPeers.length > 0) {
          for (const heldSrc of flushedHeldPeers) {
            if (coveredExchangeIds.has(heldSrc.exchangeId)) continue
            if (failure !== undefined) {
              tellSender(id, heldSrc, `${name} could not answer your message after automatic retries: its model call failed (${failureLine(failure)}). Tell the user if it matters; do not retry right away.`, undefined, { failure, dedupKey: turnDedupKey })
            } else if (reason?.kind === 'aborted') {
              tellSender(id, heldSrc, stoppedPeerNotice(name), undefined, turnDedupKey !== undefined ? { dedupKey: turnDedupKey } : undefined)
            }
          }
        }
        if (failure === undefined && reason?.kind === 'completed' && !(retry && !peerReceiptQuiet) && recoveredHeldPeers.length > 0) {
          const recoveredText = replyText()
          for (const heldSrc of recoveredHeldPeers) {
            if (coveredExchangeIds.has(heldSrc.exchangeId)) continue
            finish(heldSrc, recoveredText)
          }
        }
        // A retry keeps the line it just showed, so its own final can still fold into it.
        if (!echoed && !retry) rt.dropRoomStepEcho?.(id)
        if (rt.groupOwners.has(id)) void rt.goalSettled?.(rt.roomOf(rt.groupOwners.get(id).roomId)).catch(error => rt.warn('ds-bot: goal settle in %s failed: %s', id, error))
        break
      }
    }
  })

  // A subagent a Bot's turn delegates to is work handed on, like message_bot: each
  // run of the child hangs under the work the turn answers until its settlement
  // notice comes back, and its closing message joins that work's results. A child
  // can be sent more to do once it settled, and that is a fresh run on the same
  // child id, so the run — not the child — is the sub-work. These are Cordis
  // events, not Session events: the dispatch keys `this` by the delegating parent
  // Agent, which `carrierKeyOf` hands back.
  ctx.on('subagent/start', function (info) {
    const id = carrierKeyOf(this)?.session?.id
    const entry = id === undefined ? undefined : live.get(id)
    const work = rt.workOf?.(entry?.info)
    const self = id === undefined ? undefined : rt.selfOf(id)
    if (work === undefined || self === undefined || !rt.chatOwners.has(id) || typeof info?.id !== 'string' || typeof info?.runId !== 'string' || !rt.ownsWork?.(self, work)) return
    rt.openWork?.(info.runId, { from: self, parent: work, name: 'subagent', child: info.id })
  })
  // A settled run closes its sub-work: its closing text joins the results of
  // the work it hung under.
  ctx.on('subagent/end', (info) => {
    if (typeof info?.id !== 'string') return
    rt.settleSubWork?.(typeof info.runId === 'string' ? info.runId : info.id, subEndText(info), info.id)
  })
  ctx.on('tools/result', (exec, result) => {
    if (!SUBAGENT_TOOLS.has(exec?.name) || result?.isError || typeof result?.value?.subagentId !== 'string') return
    const description = exec.arguments?.description
    rt.nameSubWork?.(result.value.subagentId, `subagent${typeof description === 'string' && description.trim() !== '' ? ` ${description.trim()}` : ''}`)
  })

  const markSteerCut = (id) => {
    const entry = live.get(id)
    if (entry?.turn !== undefined) entry.cut = { texts: entry.texts.length }
  }

  // DSH's prompt admission wraps any unexpected failure as 'session/agent-busy' and
  // keeps the real cause in details.reason, which the window never shows and the log
  // never saw (#424). For a Session this team owns, the reason is written to the
  // diagnostics and put into the error the user reads.
  const prompt = ctx.sessionController?.prompt
  if (typeof prompt === 'function') {
    const controller = ctx.sessionController
    const admitted = async function (request, ...rest) {
      try {
        return await prompt.call(this, request, ...rest)
      } catch (error) {
        const id = request?.sessionId
        if (id === undefined || (rt.roomOf(id) === undefined && !rt.isBotSession(id))) throw error
        // The reason can name local paths or carry tokens, so the same cleaning the
        // diagnostics get applies before it reaches the client.
        const reason = typeof error?.details?.reason === 'string' && error.details.reason !== ''
          ? cleanText(error.details.reason, { redact: rt.redactSecrets })
          : undefined
        rt.noteFailure({
          source: 'prompt',
          text: `prompt rejected for ${placeOf(id)}${reason === undefined ? '' : `: ${reason}`}`,
          code: error?.code,
          where: placeOf(id),
          sessionId: id,
        })
        // The gateway passes a RemoteError's code and details on as they are, but
        // wraps a fresh plain Error as 'gateway/internal': the reason is written on
        // the rejection itself, keeping its identity.
        if (reason !== undefined) {
          error.message = `${error?.message ?? 'prompt rejected'} — ${reason}`
          error.details = { ...error.details, reason }
        }
        throw error
      }
    }
    ctx.effect(() => {
      controller.prompt = admitted
      return () => { if (controller.prompt === admitted) controller.prompt = prompt }
    }, 'ds-bot: prompt rejection reasons')
  }

  ctx.effect(() => {
    quotaClosed = false
    const quotaSweep = setInterval(() => {
      if (rt.readOnly?.() !== undefined) return
      const now = Date.now()
      // 0-Token 清理所有已加载 Agent 收件箱中超时未读的 ttl_minutes 低优排队单，免唤醒模型写“零执行证明”
      for (const agent of (ctx.get?.('agents')?.list?.() ?? [])) {
        void pruneExpiredUnreadRequests(rt, agent, now)
      }
      const probedPools = new Set()
      for (const bot of Object.values(state.bots ?? {})) {
        if (!bot || bot.kickoff || bot.blocked === undefined || !QUOTA_CODES.has(bot.blocked.code)) continue
        const dueAt = Number.isFinite(bot.blocked.retryAfter) ? bot.blocked.retryAfter : (Number(bot.blocked.at ?? 0) + 15 * 60_000)
        if (now < dueAt) continue
        const poolKey = quotaPoolKeyOf(bot) || bot.id
        if (probedPools.has(poolKey) || quotaTimers.has(bot.blocked) || !quotaSeatAvailable(bot, bot.blocked)) continue
        probedPools.add(poolKey)
        void deliverQuotaRetry(bot, bot.blocked, false)
      }
      // One-time bootstrap adoption of recent pre-upgrade / post-restart upstream failures.
      let adoptedAny = false
      for (const bot of Object.values(state.bots ?? {})) {
        if (!bot || bot.kickoff || isPhysicallyIsolatedBot(bot) || bot.blocked !== undefined || bot.upstreamRetry !== undefined) continue
        const chatSid = rt.chatOf(bot.id)
        if (!chatSid || live.get(chatSid)?.turn !== undefined) continue
        const lastFail = bot.failures?.[chatSid]
        if (!lastFail || !isUpstreamRecoverableFailure(lastFail)) continue
        if (!Number.isFinite(lastFail.at) || now - lastFail.at > 6 * 3_600_000) continue
        if (bot.upstreamAdoptedTurn === lastFail.turn) continue
        bot.upstreamAdoptedTurn = lastFail.turn
        bot.upstreamRetry = {
          attempts: 1,
          code: lastFail.code,
          ...(lastFail.status === undefined ? {} : { status: lastFail.status }),
          ...(lastFail.provider ? { provider: lastFail.provider } : {}),
          poolKey: upstreamPoolKeyOf(bot, lastFail.provider) || bot.id,
          at: now,
          retryAfter: now,
          probing: false,
          internalTurn: true,
        }
        adoptedAny = true
      }
      if (adoptedAny) void rt.save().catch(() => {})
      // Single-flight canary probe per upstream poolKey with exponential backoff (30s -> 15m cap).
      const activeUpstreamPools = new Set()
      for (const bot of Object.values(state.bots ?? {})) {
        if (!bot || !bot.upstreamRetry) continue
        const retry = bot.upstreamRetry
        if (retry.needsReview) {
          if (isPhysicallyIsolatedBot(bot) || live.get(rt.chatOf(bot.id))?.turn !== undefined) continue
          void dispatchReview(bot, retry)
          continue
        }
        const pk = upstreamPoolKeyOf(bot, bot.upstreamRetry.provider) || bot.upstreamRetry.poolKey || bot.id
        if (bot.upstreamRetry.poolKey !== pk) bot.upstreamRetry.poolKey = pk
        const running = live.get(rt.chatOf(bot.id))?.turn !== undefined
        const recentProbe = bot.upstreamRetry.probing === true && now - Number(bot.upstreamRetry.probeStartedAt ?? 0) < 120_000
        if (running || recentProbe) activeUpstreamPools.add(pk)
      }
      const upstreamCandidates = Object.values(state.bots ?? {})
        .filter(bot => bot && !bot.kickoff && !isPhysicallyIsolatedBot(bot) && bot.blocked === undefined && bot.upstreamRetry !== undefined)
        .sort((a, b) => {
          const af = a.upstreamRetry.internalTurn === false ? 0 : 1
          const bf = b.upstreamRetry.internalTurn === false ? 0 : 1
          if (af !== bf) return af - bf
          return Number(a.upstreamRetry.retryAfter ?? 0) - Number(b.upstreamRetry.retryAfter ?? 0)
        })
      for (const bot of upstreamCandidates) {
        const retryState = bot.upstreamRetry
        if (retryState.needsReview || retryState.disposedTurn !== undefined) continue
        const dueAt = Number.isFinite(retryState.retryAfter)
          ? retryState.retryAfter
          : (Number(retryState.at ?? 0) + upstreamBackoffMs(retryState.attempts ?? 1))
        if (now < dueAt) continue
        const poolKey = upstreamPoolKeyOf(bot, retryState.provider) || retryState.poolKey || bot.id
        if (retryState.poolKey !== poolKey) retryState.poolKey = poolKey
        if (activeUpstreamPools.has(poolKey)) continue
        if (rt.greetingOut?.(bot.id) || live.get(rt.chatOf(bot.id))?.turn !== undefined) {
          activeUpstreamPools.add(poolKey)
          continue
        }
        activeUpstreamPools.add(poolKey)
        dispatchUpstreamAutoContinue(bot)
      }
    }, RECOVERY_SWEEP_INTERVAL_MS)
    quotaSweep.unref?.()
    return () => {
      quotaClosed = true
      clearInterval(quotaSweep)
      for (const timer of quotaTimers.values()) clearTimeout(timer)
      quotaTimers.clear()
    }
  }, 'ds-bot: quota and upstream recovery sweep')

  Object.assign(rt, { live, liveOf, roomWaiters, roomProgress, roomInbox, activityView, workView, agentWorkView, roomWorkView, turnsView, steeredView, callDetail, doingOf, noteLocalAgentEvent, stopRoomTurn, stopChat, stopAgent, releaseBot, unblockBots, resumeBot, markSteerCut, clearActivity: id => setActivity(id, undefined), hasSubagents, stopSubagents, adoptLiveWork })
}
