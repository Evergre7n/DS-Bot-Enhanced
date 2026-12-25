// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): host-level session tool circuit breaker,
// retry token-waste fuse, and minimal fail-closed OpenTelemetry GenAI semantic telemetry.
import { createHash, randomBytes } from 'node:crypto'
import { appendFile, mkdir, stat } from 'node:fs/promises'
import { replaceFile } from './files.js'
import { dirname, join } from 'node:path'

export const DEFAULT_FAILURE_THRESHOLD = 3
export const DEFAULT_FAILURE_WINDOW_MS = 60_000
export const DEFAULT_COOLDOWN_MS = 45_000
const TELEMETRY_LOG_MAX_BYTES = 2 * 1024 * 1024
const TELEMETRY_RING_MAX = 200

// Event × severity separation: urgent alerts, team communication, scheduling, secret cards,
// interactive handoffs, memory, and deterministic local workspace read/edit primitives
// are PERMANENTLY EXEMPT from circuit breaking so alerts and human wakeups are never suppressed.
export const EXEMPT_CRITICAL_TOOLS = new Set([
  'report_to_user',
  'message_bot',
  'post_to_group',
  'list_bots',
  'read_own_chat',
  'read_group_chat',
  'read_bot_chats',
  'get_peer_reply_intent',
  'attach_peer_reply_images',
  'ask_user',
  'show_view',
  'approve_agent_action',
  'request_secret',
  'list_secrets',
  'request_connector',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'group_goal',
  'stop_bot',
  'create_bot',
  'update_bot',
  'create_group',
  'update_group',
  'delete_group',
  'bot_recall',
  'bot_remember',
  'bot_forget',
  'browser_handoff',
  'browser_resume',
  'computer_handoff',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'skill',
  'working_directory',
  'str_replace_editor',
  'image_attachments',
  'task_start',
  'task_send',
  'task_stop',
  'task_list',
  'task_read',
])

const ALLOWED_OUTCOMES = new Set(['ok', 'error', 'short_circuit'])
const ALLOWED_BREAKER_STATES = new Set(['closed', 'open', 'half_open', 'exempt'])
const ALLOWED_FAILURE_CLASSES = new Set([
  'NONE',
  'TIMEOUT',
  'RATE_LIMIT',
  'UPSTREAM_5XX',
  'TRANSPORT_UNAVAILABLE',
  'AUTH_OR_PERMISSION',
  'CLIENT_OR_TOOL_ERROR',
  'CIRCUIT_OPEN',
])
const ALLOWED_TELEMETRY_KEYS = new Set([
  'ts',
  'gen_ai.conversation.id',
  'gen_ai.operation.name',
  'span_id',
  'parent_span_id',
  'tool_call_id',
  'span_layer',
  'tool_name',
  'outcome',
  'failure_class',
  'breaker_state',
  'duration_ms',
])

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_.:/-]{1,96}$/
const SAFE_HEX_SPAN_RE = /^[0-9a-f]{16,32}$/
const SECRET_LIKE_RE = /(?:sk-[A-Za-z0-9_*.-]{6,}|Bearer\s+\S+|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|1\/\/[0-9A-Za-z_-]{12,}|eyJ[A-Za-z0-9_-]{4,}\.|AIza[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{12,}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|SYNTHETIC_CANARY)/i

export function classifyToolFailure(error) {
  if (!error) return 'CLIENT_OR_TOOL_ERROR'
  const code = String(error?.code ?? '')
  if (code === 'HOST_TOOL_CIRCUIT_OPEN') return 'CIRCUIT_OPEN'
  const status = Number(error?.status ?? error?.statusCode ?? 0)
  const msg = String(error?.message ?? '')
  if (status === 429 || /\b429\b|rate[_\s-]?limit|too many requests/i.test(`${code} ${msg}`)) {
    return 'RATE_LIMIT'
  }
  if (
    /TIMEOUT|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|timed?\s*out|deadline exceeded/i.test(`${code} ${msg}`)
  ) {
    return 'TIMEOUT'
  }
  if (
    (status >= 500 && status <= 599) ||
    /\b50[0234]\b|bad gateway|service unavailable|gateway timeout|internal server error|overloaded/i.test(`${code} ${msg}`)
  ) {
    return 'UPSTREAM_5XX'
  }
  if (
    /ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|EPIPE|UND_ERR_SOCKET|socket hang up|fetch failed|transport channel closed/i.test(`${code} ${msg}`)
  ) {
    return 'TRANSPORT_UNAVAILABLE'
  }
  if (status === 401 || status === 403 || /\b(?:401|403)\b|unauthorized|forbidden|auth(?:entication)?\s+required/i.test(`${code} ${msg}`)) {
    return 'AUTH_OR_PERMISSION'
  }
  return 'CLIENT_OR_TOOL_ERROR'
}

export function isCircuitCountableFailure(failureClass) {
  return (
    failureClass === 'TIMEOUT' ||
    failureClass === 'RATE_LIMIT' ||
    failureClass === 'UPSTREAM_5XX' ||
    failureClass === 'TRANSPORT_UNAVAILABLE'
  )
}

export function isToolExemptFromBreaker(toolName, { isUrgentAlert = false } = {}) {
  if (isUrgentAlert === true) return true
  if (typeof toolName !== 'string' || toolName === '') return true
  return EXEMPT_CRITICAL_TOOLS.has(toolName)
}

function safeConversationId(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return 'unknown'
  if (SAFE_IDENTIFIER_RE.test(s) && !SECRET_LIKE_RE.test(s)) return s
  return `conv_${createHash('sha256').update(s).digest('hex').slice(0, 16)}`
}

function safeSpanRef(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return undefined
  if (SAFE_HEX_SPAN_RE.test(s)) return s
  return createHash('sha256').update(s).digest('hex').slice(0, 16)
}

function safeToolIdentifier(raw) {
  const s = String(raw ?? '').trim()
  if (SAFE_IDENTIFIER_RE.test(s) && !SECRET_LIKE_RE.test(s)) return s
  return 'redacted_tool'
}

// Fail-closed telemetry sanitizer: never accepts prompt, arguments, tool output, or raw error text.
// If any field violates strict enum/identifier whitelists or matches secret patterns, drop/degrade to enum-only.
export function sanitizeTelemetryRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {
    ts: Number.isFinite(raw.ts) ? Math.floor(raw.ts) : Date.now(),
    'gen_ai.conversation.id': safeConversationId(raw['gen_ai.conversation.id']),
    'gen_ai.operation.name': 'execute_tool',
    span_id: SAFE_HEX_SPAN_RE.test(String(raw.span_id ?? '')) ? String(raw.span_id) : randomBytes(8).toString('hex'),
    span_layer: 'host_tool',
    tool_name: safeToolIdentifier(raw.tool_name),
    outcome: ALLOWED_OUTCOMES.has(raw.outcome) ? raw.outcome : 'error',
    failure_class: ALLOWED_FAILURE_CLASSES.has(raw.failure_class) ? raw.failure_class : 'CLIENT_OR_TOOL_ERROR',
    breaker_state: ALLOWED_BREAKER_STATES.has(raw.breaker_state) ? raw.breaker_state : 'closed',
    duration_ms: Number.isFinite(raw.duration_ms) && raw.duration_ms >= 0 ? Math.round(raw.duration_ms) : 0,
  }
  if (raw.parent_span_id !== undefined && raw.parent_span_id !== null && raw.parent_span_id !== '') {
    const p = safeSpanRef(raw.parent_span_id)
    if (p) out.parent_span_id = p
  }
  if (raw.tool_call_id !== undefined && raw.tool_call_id !== null && raw.tool_call_id !== '') {
    const c = safeSpanRef(raw.tool_call_id)
    if (c) out.tool_call_id = c
  }
  // Final fail-closed verification across serialized JSON
  for (const k of Object.keys(out)) {
    if (!ALLOWED_TELEMETRY_KEYS.has(k)) delete out[k]
  }
  const serialized = JSON.stringify(out)
  if (SECRET_LIKE_RE.test(serialized)) {
    return {
      ts: out.ts,
      'gen_ai.conversation.id': 'redacted',
      'gen_ai.operation.name': 'execute_tool',
      span_id: randomBytes(8).toString('hex'),
      span_layer: 'host_tool',
      tool_name: 'redacted_tool',
      outcome: out.outcome,
      failure_class: out.failure_class,
      breaker_state: out.breaker_state,
      duration_ms: out.duration_ms,
    }
  }
  return out
}

export function createToolCircuitBreaker({
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  windowMs = DEFAULT_FAILURE_WINDOW_MS,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = () => Date.now(),
  onTelemetry,
} = {}) {
  /** @type {Map<string, { state: 'closed'|'open'|'half_open', epoch: number, failures: number[], openedAt: number, halfOpenInFlight: boolean, lastFailureClass: string }>} */
  const buckets = new Map()
  const recentTelemetry = []
  const deadLetters = []

  const keyOf = (conversationId, toolName) => `${conversationId}\0${toolName}`

  const emitTelemetry = (raw) => {
    const clean = sanitizeTelemetryRecord(raw)
    if (!clean) return null
    recentTelemetry.push(clean)
    if (recentTelemetry.length > TELEMETRY_RING_MAX) recentTelemetry.shift()
    onTelemetry?.(clean)
    return clean
  }

  function beforeCall({ conversationId, toolName, parentSpanId, toolCallId, manualWakeup = false, isUrgentAlert = false }) {
    const t0 = now()
    const spanId = randomBytes(8).toString('hex')
    if (isToolExemptFromBreaker(toolName, { isUrgentAlert })) {
      return { allowed: true, exempt: true, breakerState: 'exempt', breakerEpoch: 0, probe: false, spanId, parentSpanId, toolCallId, startedAt: t0 }
    }
    const key = keyOf(conversationId, toolName)
    let entry = buckets.get(key)
    if (!entry) {
      return { allowed: true, exempt: false, breakerState: 'closed', breakerEpoch: 0, probe: false, spanId, parentSpanId, toolCallId, startedAt: t0 }
    }
    entry.failures = entry.failures.filter(ts => t0 - ts <= windowMs)
    if (entry.state === 'open') {
      const elapsed = t0 - entry.openedAt
      // Authorized manual human wakeup or expired cooldown transitions to half-open single probe
      if (manualWakeup === true || elapsed >= cooldownMs) {
        entry.state = 'half_open'
        entry.halfOpenInFlight = true
        return { allowed: true, exempt: false, breakerState: 'half_open', breakerEpoch: entry.epoch, probe: true, spanId, parentSpanId, toolCallId, startedAt: t0 }
      }
      const remainSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000))
      const record = emitTelemetry({
        ts: t0,
        'gen_ai.conversation.id': conversationId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        tool_call_id: toolCallId,
        tool_name: toolName,
        outcome: 'short_circuit',
        failure_class: 'CIRCUIT_OPEN',
        breaker_state: 'open',
        duration_ms: 0,
      })
      if (record) {
        deadLetters.push({
          ts: record.ts,
          'gen_ai.conversation.id': record['gen_ai.conversation.id'],
          tool_name: record.tool_name,
          failure_class: 'CIRCUIT_OPEN',
        })
        if (deadLetters.length > TELEMETRY_RING_MAX) deadLetters.shift()
      }
      const err = Object.assign(
        new Error(
          `[Circuit Breaker Open] External tool "${safeToolIdentifier(toolName)}" failed ${failureThreshold} consecutive times (${entry.lastFailureClass}) and is temporarily isolated for ${remainSec}s to prevent retry token waste. Do not retry it in a tight loop; use an alternative path or report status via report_to_user / message_bot.`,
        ),
        { code: 'HOST_TOOL_CIRCUIT_OPEN' },
      )
      return { allowed: false, exempt: false, breakerState: 'open', breakerEpoch: entry.epoch, probe: false, spanId, parentSpanId, toolCallId, startedAt: t0, error: err }
    }
    if (entry.state === 'half_open') {
      // Half-open strictly allows at most ONE in-flight recovery probe unless an authorized manual wakeup overrides.
      if (entry.halfOpenInFlight && !manualWakeup) {
        const err = Object.assign(
          new Error(`[Circuit Breaker Half-Open] A recovery probe for "${safeToolIdentifier(toolName)}" is already in flight.`),
          { code: 'HOST_TOOL_CIRCUIT_OPEN' },
        )
        emitTelemetry({
          ts: t0,
          'gen_ai.conversation.id': conversationId,
          span_id: spanId,
          parent_span_id: parentSpanId,
          tool_call_id: toolCallId,
          tool_name: toolName,
          outcome: 'short_circuit',
          failure_class: 'CIRCUIT_OPEN',
          breaker_state: 'half_open',
          duration_ms: 0,
        })
        return { allowed: false, exempt: false, breakerState: 'half_open', breakerEpoch: entry.epoch, probe: false, spanId, parentSpanId, toolCallId, startedAt: t0, error: err }
      }
      entry.halfOpenInFlight = true
      return { allowed: true, exempt: false, breakerState: 'half_open', breakerEpoch: entry.epoch, probe: true, spanId, parentSpanId, toolCallId, startedAt: t0 }
    }
    return { allowed: true, exempt: false, breakerState: entry.state, breakerEpoch: entry.epoch, probe: false, spanId, parentSpanId, toolCallId, startedAt: t0 }
  }

  function afterSuccess({ conversationId, toolName, ticket }) {
    const t1 = now()
    let stateAfter = ticket.exempt ? 'exempt' : 'closed'
    if (!ticket.exempt) {
      const key = keyOf(conversationId, toolName)
      const entry = buckets.get(key)
      if (entry) {
        const ticketEpoch = Number.isInteger(ticket.breakerEpoch) ? ticket.breakerEpoch : 0
        // C6 修复：熔断开启前发出的旧代慢请求晚到成功绝不可清掉后续打开的 open / half_open 熔断桶！
        const validHalfOpenProbe = entry.state === 'half_open' && ticket.probe === true && ticket.breakerState === 'half_open' && ticketEpoch === entry.epoch
        const validClosedSettle = entry.state === 'closed' && ticketEpoch === entry.epoch
        if (validHalfOpenProbe || validClosedSettle) {
          buckets.delete(key)
          stateAfter = 'closed'
        } else {
          stateAfter = entry.state
        }
      }
    }
    emitTelemetry({
      ts: t1,
      'gen_ai.conversation.id': conversationId,
      span_id: ticket.spanId,
      parent_span_id: ticket.parentSpanId,
      tool_call_id: ticket.toolCallId,
      tool_name: toolName,
      outcome: 'ok',
      failure_class: 'NONE',
      breaker_state: stateAfter,
      duration_ms: Math.max(0, t1 - ticket.startedAt),
    })
  }

  function afterFailure({ conversationId, toolName, ticket, error }) {
    const t1 = now()
    const failureClass = classifyToolFailure(error)
    let stateAfter = ticket.exempt ? 'exempt' : 'closed'
    if (!ticket.exempt) {
      const key = keyOf(conversationId, toolName)
      let entry = buckets.get(key)
      const ticketEpoch = Number.isInteger(ticket.breakerEpoch) ? ticket.breakerEpoch : 0
      if (!entry) {
        entry = { state: 'closed', epoch: 0, failures: [], openedAt: 0, halfOpenInFlight: false, lastFailureClass: failureClass }
        buckets.set(key, entry)
      }
      if (ticketEpoch < entry.epoch) {
        // 旧代慢失败不干扰当前代的 open / half_open 状态与在途探针锁
        stateAfter = entry.state
      } else if (entry.state === 'half_open') {
        if (ticket.probe === true && ticket.breakerState === 'half_open' && ticketEpoch === entry.epoch) {
          entry.halfOpenInFlight = false
          if (isCircuitCountableFailure(failureClass)) {
            entry.lastFailureClass = failureClass
            entry.failures = [t1]
            entry.state = 'open'
            entry.openedAt = t1
            entry.epoch += 1
            stateAfter = 'open'
          } else {
            // C5 修复：半开单探针收到 403/4xx 等非计数应用层响应说明传输通路已通，明确收敛至 closed（清空旧故障计数），
            // 严禁遗留 state==='half_open' && halfOpenInFlight===false 的并发放闸悬空态！
            buckets.delete(key)
            stateAfter = 'closed'
          }
        } else {
          stateAfter = entry.state
        }
      } else if (entry.state === 'open') {
        stateAfter = 'open'
      } else {
        // closed 态同代失败计数
        if (isCircuitCountableFailure(failureClass)) {
          entry.lastFailureClass = failureClass
          entry.failures = entry.failures.filter(ts => t1 - ts <= windowMs)
          entry.failures.push(t1)
          if (entry.failures.length >= failureThreshold) {
            entry.state = 'open'
            entry.openedAt = t1
            entry.epoch += 1
            entry.halfOpenInFlight = false
          }
        }
        stateAfter = entry.state
      }
    }
    emitTelemetry({
      ts: t1,
      'gen_ai.conversation.id': conversationId,
      span_id: ticket.spanId,
      parent_span_id: ticket.parentSpanId,
      tool_call_id: ticket.toolCallId,
      tool_name: toolName,
      outcome: 'error',
      failure_class: failureClass,
      breaker_state: stateAfter,
      duration_ms: Math.max(0, t1 - ticket.startedAt),
    })
  }

  return {
    beforeCall,
    afterSuccess,
    afterFailure,
    snapshotTelemetry: () => [...recentTelemetry],
    snapshotDeadLetters: () => [...deadLetters],
    resetSession: (conversationId) => {
      const prefix = `${conversationId}\0`
      for (const k of [...buckets.keys()]) {
        if (k.startsWith(prefix)) buckets.delete(k)
      }
    },
  }
}

export function install(rt) {
  const { ctx, home, config } = rt
  const toFile = config.telemetryFile !== false && config.diagnosticsFile !== false && typeof home === 'string' && home !== ''
  const logPath = toFile ? join(home, 'logs', 'tool-telemetry.jsonl') : undefined
  let writing = Promise.resolve()
  let stopped = false

  ctx.effect?.(() => () => {
    stopped = true
    return writing
  }, 'ds-bot: minimal tool telemetry')

  const appendRow = (cleanRow) => {
    if (!toFile || stopped || !logPath) return
    writing = writing.then(async () => {
      await mkdir(dirname(logPath), { recursive: true })
      const size = await stat(logPath).then(info => info.size, () => 0)
      if (size > TELEMETRY_LOG_MAX_BYTES) await replaceFile(logPath, `${logPath}.1`).catch(() => {})
      await appendFile(logPath, `${JSON.stringify(cleanRow)}\n`, 'utf8')
    }).catch(() => {})
  }

  const breaker = createToolCircuitBreaker({
    failureThreshold: Number.isInteger(config.toolBreakerThreshold) && config.toolBreakerThreshold >= 2
      ? config.toolBreakerThreshold
      : DEFAULT_FAILURE_THRESHOLD,
    windowMs: Number.isInteger(config.toolBreakerWindowMs) && config.toolBreakerWindowMs >= 1_000
      ? config.toolBreakerWindowMs
      : DEFAULT_FAILURE_WINDOW_MS,
    cooldownMs: Number.isInteger(config.toolBreakerCooldownMs) && config.toolBreakerCooldownMs >= 1_000
      ? config.toolBreakerCooldownMs
      : DEFAULT_COOLDOWN_MS,
    onTelemetry: appendRow,
  })

  ctx.on('tools/execute', async (exec, next) => {
    const toolName = String(exec?.name ?? '')
    const sessionId = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? 'unknown')
    // H4 修复：parent_span_id 取真实回合/步骤级标识，工具自身 callId 独立入 tool_call_id，杜绝父子自指
    const turnRef = exec?.turn ?? exec?.agent?.turn ?? exec?.agent?.currentTurn
    const stepRef = exec?.step ?? exec?.agent?.step
    const parentSpanId = typeof exec?.parentSpanId === 'string' && exec.parentSpanId
      ? exec.parentSpanId
      : (typeof exec?.turnSpanId === 'string' && exec.turnSpanId
          ? exec.turnSpanId
          : (turnRef !== undefined
              ? `${sessionId}:turn:${turnRef}${stepRef !== undefined ? `:step:${stepRef}` : ''}`
              : `session:${sessionId}`))
    const toolCallId = typeof exec?.callId === 'string' && exec.callId ? exec.callId : undefined
    const ticket = breaker.beforeCall({
      conversationId: sessionId,
      toolName,
      parentSpanId,
      toolCallId,
    })
    if (!ticket.allowed) {
      throw ticket.error
    }
    try {
      const result = await next()
      if (result && typeof result === 'object' && result.isError === true) {
        const syntheticErr = Object.assign(new Error(String(result.code ?? 'tool_result_is_error')), {
          code: result.code,
          status: result.status,
        })
        breaker.afterFailure({ conversationId: sessionId, toolName, ticket, error: syntheticErr })
      } else {
        breaker.afterSuccess({ conversationId: sessionId, toolName, ticket })
      }
      return result
    } catch (error) {
      breaker.afterFailure({ conversationId: sessionId, toolName, ticket, error })
      throw error
    }
  })

  rt.toolCircuitBreaker = breaker
}
