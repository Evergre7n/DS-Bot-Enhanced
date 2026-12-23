// v18.45.23 regression tests:
// 1. H4 tool-circuit-breaker: C6 stale-epoch late success cannot wipe open/half_open bucket;
//    C5 half_open non-countable 403 cleanly closes bucket without leaving concurrent floodgate;
//    stale-epoch failure cannot unlock halfOpenInFlight; install(rt) separates parent_span_id from tool_call_id.
// 2. M-2 process-liveness: persistent idle MCP/bridge wrappers are excluded from meaningful child count,
//    while real leaf business descendants (python.exe/ssh.exe) spawned under them are still counted.
// 3. M-1 activity-row: formatLongTurnPulse adds step count + recency pulse for >=15s turns.
// 4. M-3 acp.js + usage.js: usage_update structured fallback populates done.usage without double counting,
//    and usageView() exposes asOf + watermark completeness metadata.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createToolCircuitBreaker, install as installBreaker } from '../src/host/tool-circuit-breaker.js'
import { classifyChildTree, evaluateLivenessVerdict, isPersistentIdleWrapper } from '../src/host/local-agents/process-liveness.js'
import { formatLongTurnPulse } from '../src/shared/turn-pulse.js'
import { cachedChatPatrolInputs, sourceAudienceForTurn, privateSourceContent, promoteOwnTurnTexts } from '../src/client/text.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { install as installUsage } from '../src/host/usage.js'

test('H4 C6: pre-open late success from older epoch cannot wipe an open or half_open breaker', () => {
  let clock = 10_000
  const breaker = createToolCircuitBreaker({ failureThreshold: 3, windowMs: 60_000, cooldownMs: 45_000, now: () => clock })
  // T0: slow call starts while bucket is closed (epoch 0)
  const slowTicket = breaker.beforeCall({ conversationId: 's1', toolName: 'web_fetch', parentSpanId: 's1:turn:1', toolCallId: 'call-slow' })
  assert.equal(slowTicket.allowed, true)
  assert.equal(slowTicket.breakerEpoch, 0)

  // Three countable 503 failures trip the breaker to open (epoch 1)
  for (let i = 0; i < 3; i += 1) {
    clock += 500
    const tk = breaker.beforeCall({ conversationId: 's1', toolName: 'web_fetch', parentSpanId: 's1:turn:1', toolCallId: `call-f${i}` })
    assert.equal(tk.allowed, true)
    breaker.afterFailure({ conversationId: 's1', toolName: 'web_fetch', ticket: tk, error: Object.assign(new Error('503 Service Unavailable'), { status: 503 }) })
  }

  // Confirm breaker is now open and short-circuits
  clock += 1_000
  const blocked1 = breaker.beforeCall({ conversationId: 's1', toolName: 'web_fetch', parentSpanId: 's1:turn:1', toolCallId: 'call-b1' })
  assert.equal(blocked1.allowed, false)
  assert.equal(blocked1.breakerState, 'open')

  // Now the pre-open slow call (epoch 0) resolves with success!
  clock += 500
  breaker.afterSuccess({ conversationId: 's1', toolName: 'web_fetch', ticket: slowTicket })

  // Breaker MUST STILL BE OPEN — C6 fixed!
  clock += 500
  const blocked2 = breaker.beforeCall({ conversationId: 's1', toolName: 'web_fetch', parentSpanId: 's1:turn:1', toolCallId: 'call-b2' })
  assert.equal(blocked2.allowed, false, 'Pre-open late success MUST NOT wipe an open breaker bucket')
  assert.equal(blocked2.breakerState, 'open')

  // Advance past cooldown -> half_open single probe (epoch 1) succeeds -> now breaker closes
  clock += 50_000
  const probe = breaker.beforeCall({ conversationId: 's1', toolName: 'web_fetch', parentSpanId: 's1:turn:2', toolCallId: 'call-probe' })
  assert.equal(probe.allowed, true)
  assert.equal(probe.breakerState, 'half_open')
  assert.equal(probe.probe, true)
  // Concurrent second call while probe is in flight MUST be blocked
  const concurrentBlocked = breaker.beforeCall({ conversationId: 's1', toolName: 'web_fetch', parentSpanId: 's1:turn:2', toolCallId: 'call-conc' })
  assert.equal(concurrentBlocked.allowed, false)
  breaker.afterSuccess({ conversationId: 's1', toolName: 'web_fetch', ticket: probe })

  const afterClose = breaker.beforeCall({ conversationId: 's1', toolName: 'web_fetch', parentSpanId: 's1:turn:2', toolCallId: 'call-ok' })
  assert.equal(afterClose.allowed, true)
  assert.equal(afterClose.breakerState, 'closed')
})

test('H4 C5: half_open probe returning non-countable 403 closes cleanly without leaving half_open floodgate', () => {
  let clock = 20_000
  const breaker = createToolCircuitBreaker({ failureThreshold: 3, windowMs: 60_000, cooldownMs: 45_000, now: () => clock })
  const staleTicket = breaker.beforeCall({ conversationId: 's2', toolName: 'web_fetch', parentSpanId: 's2:turn:1', toolCallId: 'call-stale' })

  for (let i = 0; i < 3; i += 1) {
    clock += 200
    const tk = breaker.beforeCall({ conversationId: 's2', toolName: 'web_fetch' })
    breaker.afterFailure({ conversationId: 's2', toolName: 'web_fetch', ticket: tk, error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) })
  }

  // Enter half_open after cooldown
  clock += 50_000
  const probe = breaker.beforeCall({ conversationId: 's2', toolName: 'web_fetch' })
  assert.equal(probe.allowed, true)
  assert.equal(probe.breakerState, 'half_open')

  // Stale epoch-0 failure arriving during half_open MUST NOT release halfOpenInFlight!
  breaker.afterFailure({ conversationId: 's2', toolName: 'web_fetch', ticket: staleTicket, error: Object.assign(new Error('403 Forbidden'), { status: 403 }) })
  const stillBlocked = breaker.beforeCall({ conversationId: 's2', toolName: 'web_fetch' })
  assert.equal(stillBlocked.allowed, false, 'Stale-epoch 403 MUST NOT unlock half_open in-flight guard')

  // Now the real half_open probe receives 403 (non-countable application auth refusal, transport reachable)
  breaker.afterFailure({ conversationId: 's2', toolName: 'web_fetch', ticket: probe, error: Object.assign(new Error('403 Forbidden'), { status: 403 }) })

  // Next call MUST see closed state (NOT half_open floodgate!), so 1 countable failure does NOT immediately re-open!
  const next1 = breaker.beforeCall({ conversationId: 's2', toolName: 'web_fetch' })
  assert.equal(next1.allowed, true)
  assert.equal(next1.breakerState, 'closed', 'After half_open 403, bucket must converge to closed rather than lingering half_open')
  breaker.afterFailure({ conversationId: 's2', toolName: 'web_fetch', ticket: next1, error: Object.assign(new Error('503'), { status: 503 }) })
  const next2 = breaker.beforeCall({ conversationId: 's2', toolName: 'web_fetch' })
  assert.equal(next2.allowed, true)
  assert.equal(next2.breakerState, 'closed')
})

test('H4 telemetry: install(rt) keeps parent_span_id at turn/step level separate from tool_call_id', async () => {
  const handlers = new Map()
  const rt = {
    ctx: {
      on: (ev, fn) => handlers.set(ev, fn),
      effect: () => {},
    },
    home: '',
    config: { telemetryFile: false },
  }
  installBreaker(rt)
  const execHook = handlers.get('tools/execute')
  await execHook(
    { name: 'web_fetch', callId: 'call-unique-999', turn: 7, step: 3, agent: { session: { id: 'sess-a' } } },
    async () => ({ ok: true }),
  )
  const rows = rt.toolCircuitBreaker.snapshotTelemetry()
  assert.equal(rows.length, 1)
  assert.ok(rows[0].parent_span_id, 'parent_span_id should be populated')
  assert.ok(rows[0].tool_call_id, 'tool_call_id should be populated')
  assert.notEqual(rows[0].parent_span_id, rows[0].tool_call_id, 'parent_span_id must NOT equal tool_call_id')
  assert.notEqual(rows[0].span_id, rows[0].parent_span_id)
})

test('M-2 process-liveness: excludes idle persistent MCP/bridge wrappers while keeping real leaf business children', () => {
  const idleWrapperTree = [
    { pid: 100, ppid: 1, name: 'node.exe', cmd: 'node.exe harness-launch.mjs zcode', cpuSec: 1.0 },
    { pid: 101, ppid: 100, name: 'node.exe', cmd: 'node.exe G:\\DS-Bot\\bridges\\acp-effort.mjs', cpuSec: 0.5 },
    { pid: 102, ppid: 101, name: 'zcode-acp-server.exe', cmd: 'zcode-acp-server.exe --stdio', cpuSec: 2.0 },
    { pid: 103, ppid: 102, name: 'node.exe', cmd: 'node.exe G:\\DS-Bot\\bin\\ds-bot-mcp.mjs', cpuSec: 0.1 },
    { pid: 104, ppid: 102, name: 'conhost.exe', cmd: 'conhost.exe 0x4', cpuSec: 0.0 },
  ]
  assert.equal(isPersistentIdleWrapper(idleWrapperTree[1]), true)
  assert.equal(isPersistentIdleWrapper(idleWrapperTree[3]), true)

  const idleClassified = classifyChildTree(idleWrapperTree, 100)
  assert.equal(idleClassified.childCount, 0, 'Idle persistent MCP/bridge wrappers must NOT count as active business children')
  const prevSample = { ...idleClassified, sampledAt: 1000 }
  const idleVerdict = evaluateLivenessVerdict({ ...idleClassified, sampledAt: 61_000 }, prevSample)
  assert.equal(idleVerdict.verdict, 'stalled_suspect', 'Zero real children + zero CPU delta MUST surface stalled_suspect')

  // Now attach a real business child (python.exe) underneath the persistent wrapper!
  const activeTree = [
    ...idleWrapperTree,
    { pid: 205, ppid: 102, name: 'python.exe', cmd: 'python.exe train_model.py', cpuSec: 4.5 },
  ]
  const activeClassified = classifyChildTree(activeTree, 100)
  assert.equal(activeClassified.childCount, 1)
  assert.deepEqual(activeClassified.activeChildNames, ['python.exe'])
  const activeVerdict = evaluateLivenessVerdict({ ...activeClassified, sampledAt: 61_000 }, prevSample)
  assert.equal(activeVerdict.verdict, 'normal_wait')
})

test('M-1 activity-row: formatLongTurnPulse displays step progress & recency only on >=15s non-bg turns', () => {
  assert.equal(formatLongTurnPulse({ turnStartedAt: 100_000, lastStepAt: 105_000, stepCount: 2, nowMs: 110_000 }), '')
  assert.equal(formatLongTurnPulse({ turnStartedAt: 100_000, lastStepAt: 130_000, stepCount: 5, nowMs: 140_000, waitingBg: true }), '')
  const pulse = formatLongTurnPulse({ turnStartedAt: 100_000, lastStepAt: 155_000, stepCount: 12, nowMs: 160_000 })
  assert.equal(pulse, '已推进 12 步 · 最近活跃 5s 前')
})

test('M-3 acp.js usage_update fallback & usage.js watermark completeness metadata', async () => {
  // 1. acp.js: when usage_update carries structured token counts alongside numeric `used`,
  //    and session/prompt settles without result.usage, done event carries fallback usage once.
  const engine = new AcpEngine('local-minimax-code', { name: 'MiniMax', command: 'minimax', args: [] }, {})
  const pushed = []
  const session = {
    dshSessionId: 'dsh-mm-1',
    acpSessionId: 'acp-mm-1',
    dead: false,
    running: true,
    toolCalls: new Map(),
    reportedToolCalls: new Set(),
    acpAttemptProgress: { textChars: 0, toolEvents: 0, hostToolCalls: 0, acceptanceUncertain: false },
    acpAttemptUsage: { emitted: false, latestUsage: undefined },
    push: (ev) => pushed.push(ev),
  }
  engine.sessions.set('dsh-mm-1', session)
  engine.onNotice('session/update', {
    sessionId: 'acp-mm-1',
    update: {
      sessionUpdate: 'usage_update',
      used: 12000,
      size: 200000,
      usage: { inputTokens: 900, cachedReadTokens: 300, outputTokens: 150 },
    },
  }, undefined)
  assert.ok(pushed.some(e => e.type === 'context' && e.used === 12000))
  assert.ok(session.acpAttemptUsage.latestUsage, 'Structured usage inside usage_update must be cached on attempt')
  assert.equal(session.acpAttemptUsage.latestUsage.outputTokens, 150)

  // 2. usage.js: usageView() exposes asOf + watermark object
  const rt = {
    ctx: {
      on: () => {},
      effect: () => {},
      sessionController: {
        list: async () => ({ items: [] }),
        page: async () => ({ events: [], hasMore: false }),
      },
    },
    home: '',
    state: { bots: {}, rooms: {}, agents: {} },
    load: async () => {},
    warn: () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    own: () => undefined,
    cachedCatalog: () => [],
  }
  installUsage(rt)
  const view = await rt.usageView()
  assert.ok(Number.isFinite(view.asOf) && view.asOf > 0, 'usageView must include numeric asOf')
  assert.equal(typeof view.watermark, 'object')
  assert.equal(view.watermark.complete, true)
  assert.equal(view.watermark.unreadableTargets, 0)
})

test('Problem A: browser_handoff / ask_user user-question-reply turn keeps foreground replies out of Background note (MOSS1 turn=1976)', () => {
  const sessionId = 'session-4d74ceae-c04e-4bf9-ad75-5cb0f0f7273d'
  const roster = {
    byId: { [sessionId]: { id: 'session-moss1', name: 'MOSS1' } },
    roomsById: {},
    exchangeTurns: { [sessionId]: [1975, 1977] },
  }
  const replyNode = {
    seq: 31240,
    time: 1798008223000,
    callId: 'dsbot-mcp-5b160d7c-e969-4c06-a117-c6f1916b3de9',
    outcome: 'answered',
    text: '{"kind":"answer_to_pending_handoff","tool":"browser_handoff","outcome":"done"}',
  }
  const contNode = {
    seq: 31350,
    source: {
      kind: 'dsbot-continuation',
      version: 1,
      sessionId,
      originTurn: 1976,
      previousTurn: 1976,
      lane: 'public',
      routing: { originTurn: 1976 },
    },
  }
  const chat = {
    nodes: {
      turnDataSource(turn, kind) {
        if (Number(turn) === 1976 && kind === 'user-question-reply') {
          return { getSnapshot: () => [replyNode] }
        }
        if (Number(turn) === 1979 && kind === 'turn-trigger') {
          return { getSnapshot: () => [contNode] }
        }
        return { getSnapshot: () => [] }
      },
    },
  }
  const inputs1976 = cachedChatPatrolInputs(chat, 1976)
  assert.equal(inputs1976.length, 1)
  assert.equal(inputs1976[0].source?.kind, 'user-question-reply')
  assert.equal(inputs1976[0].source?.callId, replyNode.callId)

  const readInputs = n => cachedChatPatrolInputs(chat, n)
  assert.equal(sourceAudienceForTurn(1976, readInputs, sessionId, Infinity), 'public')
  assert.equal(privateSourceContent(roster, sessionId, inputs1976, 1976, 31323), false)

  // dsbot-continuation referencing originTurn=1976 must also inherit public audience
  assert.equal(sourceAudienceForTurn(1979, readInputs, sessionId, Infinity), 'public')

  const replies = [
    '收到！我马上查看币安提现提交状态和链上交易凭证，核实后立刻为您安排书面确认回信和登记记账。',
    '已核实链上转账成功到账！以太坊主网已确认成功（14:43:47），收款地址实收 100.00 USDT。',
  ]
  const promoted = promoteOwnTurnTexts({
    rawTexts: replies,
    isNonUserOwnTurn: false,
    ownBotChat: true,
    inputs: inputs1976,
    sessionId,
    running: false,
  })
  assert.deepEqual(promoted.visibleTexts, replies)
  assert.deepEqual(promoted.bgTexts, [])
})

test('v18.45.24 TDZ guard: ActivityIndicator declares `const tool = tools.at(-1)` strictly before any `tool` reference (source & built bundle)', () => {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  for (const rel of ['src/client/activity-row.js', 'client.js']) {
    const content = fs.readFileSync(path.join(pkgRoot, rel), 'utf8')
    const startIdx = content.indexOf('function ActivityIndicator(')
    assert.ok(startIdx >= 0, `ActivityIndicator missing in ${rel}`)
    const slice = content.slice(startIdx, startIdx + 5000)
    const declIdx = slice.indexOf('const tool = tools.at(-1)')
    assert.ok(declIdx > 0, `const tool = tools.at(-1) missing in ActivityIndicator (${rel})`)
    const firstOptRef = slice.indexOf('tool?.')
    const firstTernaryRef = slice.indexOf('tool ?')
    assert.ok(firstOptRef > declIdx, `TDZ hazard in ${rel}: tool?. appears at ${firstOptRef} before const tool at ${declIdx}`)
    assert.ok(firstTernaryRef > declIdx, `TDZ hazard in ${rel}: tool ? appears at ${firstTernaryRef} before const tool at ${declIdx}`)
  }
})
