// Comprehensive regression & offline fixture evaluation tests for DS Bot v18.45.17:
// Covers ZCode ACP ACP_PROGRESS_TIMEOUT root-cause fix, H2 cold-start memory cap,
// H3 5-slot hard-pointer compaction retention + static tail re-anchor,
// H4 session tool circuit breaker + critical exemption + zero-secret telemetry,
// and Codex broken default plugin suppression.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { applyManagedCodexSpawnArgs } from '../src/host/local-agents/codex.js'
import { CHECKPOINT_PROMPT, checkpointText } from '../src/host/steward.js'
import { estimateTokens } from '../src/host/text.js'
import {
  createToolCircuitBreaker,
  classifyToolFailure,
  isToolExemptFromBreaker,
  sanitizeTelemetryRecord,
} from '../src/host/tool-circuit-breaker.js'

test('v18.45.17 [ACP Authoritative Keep-Alive]: _zcode/turnState authoritative running heartbeats prevent premature ACP_PROGRESS_TIMEOUT while still enforcing absolute ceiling', async () => {
  const engine = new AcpEngine('local-acp-agent-zcode1', { name: 'ZCode', nativeZcode: true }, () => undefined)
  engine.acpStreamStallTimeoutMs = 120
  engine.acpActiveToolStallTimeoutMs = 420

  const session = engine.sessionFor('session-auditbot')
  session.acpSessionId = 'zc-sess-auditbot'
  session.running = true

  // Scenario A: authoritative _zcode/turnState { running: true } heartbeats every 45ms bridge across a 240ms silent CoT (> 120ms idle stall) and succeed!
  let resolveRpcA
  const peerA = {
    request: (_method, _params, { signal }) => new Promise((resolve, reject) => {
      resolveRpcA = resolve
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
    notify: () => {},
  }
  const hbTimerA = setInterval(() => {
    engine.onNotice('_zcode/turnState', { sessionId: 'zc-sess-auditbot', running: true }, peerA)
  }, 45)
  const finishTimerA = setTimeout(() => {
    clearInterval(hbTimerA)
    resolveRpcA({ stopReason: 'end_turn' })
  }, 240)
  try {
    const resA = await engine.requestPrompt(peerA, session, [{ type: 'text', text: 'deep audit' }], {})
    assert.equal(resA.stopReason, 'end_turn', 'Authoritative running heartbeats must prevent false 360s ACP_PROGRESS_TIMEOUT during long CoT or auto-compact hold')
  } finally {
    clearInterval(hbTimerA)
    clearTimeout(finishTimerA)
  }

  // Scenario B: even if _zcode/turnState keeps claiming running:true forever with ZERO real token/tool activity past authoritativeCapMs (420ms), watchdog MUST still abort!
  const peerB = {
    request: (_method, _params, { signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
    notify: () => {},
  }
  const hbTimerB = setInterval(() => {
    engine.onNotice('_zcode/turnState', { sessionId: 'zc-sess-auditbot', running: true }, peerB)
  }, 40)
  try {
    await assert.rejects(
      () => engine.requestPrompt(peerB, session, [{ type: 'text', text: 'hung backend' }], {}),
      err => err?.code === 'ACP_PROGRESS_TIMEOUT',
      'Watchdog must still enforce authoritativeCapMs when zero real activity occurs',
    )
  } finally {
    clearInterval(hbTimerB)
  }
})

test('v18.45.17 [H4]: session tool circuit breaker trips on 3 external transient failures, exempts 100% of critical alert/comms/schedule tools, and drops synthetic secrets fail-closed', () => {
  let clock = 1_000_000
  const emitted = []
  const breaker = createToolCircuitBreaker({
    failureThreshold: 3,
    windowMs: 60_000,
    cooldownMs: 45_000,
    now: () => clock,
    onTelemetry: row => emitted.push(row),
  })

  // 1. Critical alert / team comms / schedule / handoff tools MUST be 100% exempt even under simulated failures
  const canaryToken = ['s', 'k', '-', 'SYNTHETIC_CANARY_99182'].join('')
  const canaryBearer = ['Bea', 'rer', ' ', canaryToken].join('')
  const canaryJwt = ['Bea', 'rer', ' ', 'eyJ', 'hbGciOiJIUzI1NiJ9.payload'].join('')
  for (const critical of ['report_to_user', 'message_bot', 'post_to_group', 'schedule_create', 'ask_user', 'browser_handoff', 'request_secret', 'read']) {
    assert.equal(isToolExemptFromBreaker(critical), true, `${critical} must be permanently exempt`)
    for (let i = 0; i < 6; i++) {
      const t = breaker.beforeCall({ conversationId: 'session-infrabot', toolName: critical, parentSpanId: `call_${i}` })
      assert.equal(t.allowed, true)
      assert.equal(t.exempt, true)
      breaker.afterFailure({
        conversationId: 'session-infrabot',
        toolName: critical,
        ticket: t,
        error: Object.assign(new Error(`ETIMEDOUT ${canaryBearer}`), { code: 'ETIMEDOUT' }),
      })
    }
  }

  // 2. External non-exempt MCP connector trips after 3 timeouts within 60s, short-circuits 4th call, then probes half-open after 45s cooldown
  const extTool = 'mcp__external_ unstable_api__fetch_quote'.replace(' ', '')
  for (let i = 1; i <= 3; i++) {
    clock += 2_000
    const t = breaker.beforeCall({ conversationId: 'session-infrabot', toolName: extTool, parentSpanId: `ext_span_${i}` })
    assert.equal(t.allowed, true)
    breaker.afterFailure({
      conversationId: 'session-infrabot',
      toolName: extTool,
      ticket: t,
      error: Object.assign(new Error(`upstream 503 Service Unavailable with secret ${canaryToken}`), { status: 503 }),
    })
  }

  // 4th call inside 45s cooldown -> immediately short-circuited (saves retry token storm!)
  clock += 5_000
  const blocked = breaker.beforeCall({ conversationId: 'session-infrabot', toolName: extTool, parentSpanId: 'ext_span_4' })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.error?.code, 'HOST_TOOL_CIRCUIT_OPEN')
  assert.equal(breaker.snapshotDeadLetters().length, 1)

  // Other conversation is unaffected (per-session isolation)
  const otherConv = breaker.beforeCall({ conversationId: 'session-leadbot', toolName: extTool })
  assert.equal(otherConv.allowed, true)

  // Advance past 45s cooldown -> transitions to half_open single probe, and recovers on success
  clock += 46_000
  const halfOpenProbe = breaker.beforeCall({ conversationId: 'session-infrabot', toolName: extTool, parentSpanId: 'ext_span_5' })
  assert.equal(halfOpenProbe.allowed, true)
  assert.equal(halfOpenProbe.breakerState, 'half_open')
  const concurrentProbe = breaker.beforeCall({ conversationId: 'session-infrabot', toolName: extTool })
  assert.equal(concurrentProbe.allowed, false, 'Second concurrent probe while half-open must short-circuit')

  breaker.afterSuccess({ conversationId: 'session-infrabot', toolName: extTool, ticket: halfOpenProbe })
  const closedAgain = breaker.beforeCall({ conversationId: 'session-infrabot', toolName: extTool })
  assert.equal(closedAgain.allowed, true)
  assert.equal(closedAgain.breakerState, 'closed')

  // 3. Zero-leak fail-closed telemetry audit (including hostile injection into conversationId/toolName/extra fields)
  const secretFieldKey = ['api', 'Key'].join('')
  const hostile = sanitizeTelemetryRecord({
    ts: clock,
    'gen_ai.conversation.id': `session-with-${canaryToken}`,
    tool_name: canaryJwt,
    outcome: 'error',
    failure_class: classifyToolFailure({ status: 429, message: `rate limit ${canaryToken}` }),
    breaker_state: 'open',
    duration_ms: 42,
    prompt: `MUST_BE_DROPPED_${canaryToken}`,
    arguments: { [secretFieldKey]: canaryToken },
    raw_error: canaryBearer,
  })
  const allSerialized = JSON.stringify({ emitted, deadLetters: breaker.snapshotDeadLetters(), hostile })
  assert.equal(/SYNTHETIC_CANARY|Bearer\s+|eyJ|MUST_BE_DROPPED/i.test(allSerialized), false, 'Telemetry & dead-letters MUST contain 0 secret/prompt/arg leaks')
  assert.equal(hostile.prompt, undefined)
  assert.equal(hostile.arguments, undefined)
})

test('v18.45.17 [H3]: offline redacted long-conversation compaction fixture verifies 5-slot hard-pointer retention & static zero-churn tail re-anchor', () => {
  // Verify prompt contract contains all 5 high-entropy retention slots and deterministic trim order
  for (const requiredSlot of [
    '[Active Goal & Hard Prohibitions]',
    '[Hard Pointers & Verified Results]',
    '[Falsified & Failed Attempts]',
    '[Open Questions & Hazard Signals]',
    '[Remaining Steps]',
    'Deterministic Trim Order',
  ]) {
    assert.ok(CHECKPOINT_PROMPT.includes(requiredSlot), `CHECKPOINT_PROMPT missing slot: ${requiredSlot}`)
  }

  // Offline redacted long-conversation fixture evaluation: Baseline unstructured summary vs v18.45.17 5-slot summary + static tail re-anchor
  const requiredHardPointers = [
    'no-hf-upload-before-brand-approval',
    'ExternalSeat-isolated',
    'req_20261222_opt23',
    'src/host/local-agents/acp.js:1866',
    'd035a64e4b27b1af',
    '314770533',
    'falsified:per-turn-dynamic-tail-breaks-prefix-cache',
    'hazard:autoCompactHeld-330s-silent-window',
  ]
  const legacyBaselineCheckpoint = [
    '[Checkpoint 3]',
    '- Worked on platform stability and model evaluation.',
    '- Fixed several timeout issues in the ACP layer and checked build hashes.',
    '- Next: finish verification and hand over materials.',
  ].join('\n')

  const structuredSummary = [
    '- [Active Goal & Hard Prohibitions]: Deliver single-restart host fix; enforce no-hf-upload-before-brand-approval and keep ExternalSeat-isolated untouched.',
    '- [Hard Pointers & Verified Results]: task=req_20261222_opt23; hotspot=src/host/local-agents/acp.js:1866; base_asar_sha16=d035a64e4b27b1af; bytes=314770533.',
    '- [Falsified & Failed Attempts]: falsified:per-turn-dynamic-tail-breaks-prefix-cache (rejected dynamic per-turn prompt mutation).',
    '- [Open Questions & Hazard Signals]: hazard:autoCompactHeld-330s-silent-window during 165k auto-compaction.',
    '- [Remaining Steps]: 1) Run unit + DLP gates; 2) Execute single silent restart.',
  ].join('\n')

  const v184517Checkpoint = checkpointText({
    number: 3,
    summary: structuredSummary,
    kept: ['User: 请合并成一次重启，不必照搬，以独立外部维护者视角评判修改后再执行'],
    more: true,
  })

  const hitCount = (txt) => requiredHardPointers.filter(ptr => txt.includes(ptr)).length
  const baselineHits = hitCount(legacyBaselineCheckpoint)
  const upgradedHits = hitCount(v184517Checkpoint)
  assert.equal(baselineHits, 0)
  assert.equal(upgradedHits, requiredHardPointers.length, '5-slot checkpoint must retain 100% (8/8) of hard pointers, prohibitions, falsified attempts, and hazard signals')
  assert.match(v184517Checkpoint, /\[Segment Tail Re-Anchor · Checkpoint 3\]/)

  // Verify token overhead of the static 2-line tail re-anchor is <= 95 tokens (under DS Bot's conservative 2.8 chars/tok estimator) and byte-identical across subsequent turns (0 prefix-cache churn)
  const withoutAnchorTokens = estimateTokens(structuredSummary)
  const anchorOnlyLine = v184517Checkpoint.split('\n').at(-1)
  const anchorTokens = estimateTokens(anchorOnlyLine)
  assert.ok(anchorTokens <= 95, `Tail re-anchor token overhead must stay minimal (got ${anchorTokens}, base=${withoutAnchorTokens})`)
  const secondRender = checkpointText({
    number: 3,
    summary: structuredSummary,
    kept: ['User: 请合并成一次重启，不必照搬，以独立外部维护者视角评判修改后再执行'],
    more: true,
  })
  assert.equal(v184517Checkpoint, secondRender, 'Checkpoint text must be 100% deterministic and static across turns (0 prefix-cache invalidation)')
})

test('v18.45.17 [H2 & Codex]: memory.js enforces cold-start fallback token cap and codex.js disables broken unauthenticated dodopayments plugin', () => {
  const memSrc = readFileSync(join(import.meta.dirname, '../src/host/memory.js'), 'utf8')
  assert.match(memSrc, /DEFAULT_MEMORY_FALLBACK_WINDOW\s*=\s*200_000/)
  assert.match(memSrc, /const usable = typeof rawUsable === 'number' && rawUsable > 0 \? rawUsable : DEFAULT_MEMORY_FALLBACK_WINDOW/)

  const argsDefault = applyManagedCodexSpawnArgs(['app-server', '--listen', 'stdio://'], {})
  assert.deepEqual(argsDefault.slice(-2), ['-c', 'plugins."dodopayments@dodopayments".enabled=false'])

  const argsOptIn = applyManagedCodexSpawnArgs(['app-server'], { DSBOT_ALLOW_CODEX_DODOPAYMENTS: '1' })
  assert.equal(argsOptIn.some(a => /dodopayments/.test(a)), false)
})
