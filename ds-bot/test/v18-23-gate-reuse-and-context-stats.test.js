import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { classifyHostProjectScope } from '../src/host/local-agents/native-project-identity.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { executeCompactionSummaryWithFallback } from '../src/host/parts.js'
import { serialize as serializePendingMemory } from '../src/host/memory-pending.js'
import { parseQuotaResetAtMs } from '../src/host/turns.js'

test('v18.23: dsbot-side-<uuid> in temp dsb-probe-* dir resolves to outside scope while normal session stays bound', () => {
  const probeDir = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-bound-root-'))
  try {
    const config = {
      version: 1,
      repositoryRoot: workRoot,
      boundWorkspaceRoots: [workRoot],
      boundBotIds: ['bot-opsbot1'],
      contractPath: process.execPath, // existing absolute file for test
    }
    const state = {
      bots: {
        'bot-opsbot1': { id: 'bot-opsbot1', sessionId: 'session-opsbot1' },
      },
      rooms: {},
    }

    // 1. Legitimate side probe -> kind === 'outside' (exempt from 5-file constitution gate & private doc injection)
    const sideScope = classifyHostProjectScope(
      config,
      state,
      {
        hostSessionId: 'session-opsbot1',
        contextKey: 'dsbot-side-12345678-1234-4abc-8def-1234567890ab',
      },
      probeDir,
    )
    assert.equal(sideScope.kind, 'outside')

    // 2. Normal session even in probeDir for a bound Bot -> kind === 'bound' (cannot spoof by dir alone)
    const normalScope = classifyHostProjectScope(
      config,
      state,
      {
        hostSessionId: 'session-opsbot1',
        contextKey: 'session-opsbot1:queue:42a0c3c4c9fa012427646542',
      },
      probeDir,
    )
    assert.equal(normalScope.kind, 'bound')

    // 3. Spoofed dsbot-side key inside bound workspace root -> kind === 'bound' (cannot bypass gate in workspace)
    const spoofedDirScope = classifyHostProjectScope(
      config,
      state,
      {
        hostSessionId: 'session-opsbot1',
        contextKey: 'dsbot-side-12345678-1234-4abc-8def-1234567890ab',
      },
      workRoot,
    )
    assert.equal(spoofedDirScope.kind, 'bound')
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
    rmSync(workRoot, { recursive: true, force: true })
  }
})

test('v18.23: contextOf resolves queue-scoped Bot human context & steer stopTurn drains residual cancelled event without splitting session', async () => {
  const sessions = {
    'session-opsbot1:queue:old': {
      hostSessionId: 'session-opsbot1',
      route: 'local-acp-agent-minimax1',
      model: 'm:minimax:MiniMax-M4:v:thinking',
      cliSessionId: 'mvs_human_1',
      schedulerAudience: 'human',
      context: { used: 141838, size: 1000000 },
      nativeCheckpoint: { state: 'delivered', deliveredAt: 1000 },
    },
    'session-opsbot1:queue:work1': {
      hostSessionId: 'session-opsbot1',
      route: 'local-acp-agent-minimax1',
      model: 'm:minimax:MiniMax-M4:v:thinking',
      cliSessionId: 'mvs_work_1',
      schedulerAudience: 'work:abc',
      context: { used: 260000, size: 1000000 },
      nativeCheckpoint: { state: 'delivered', deliveredAt: 2000 },
    },
  }
  const customAgents = () => [
    {
      id: 'agent-minimax1',
      name: 'MiniMax',
      kind: 'acp',
      nativeMiniMax: true,
      command: process.execPath,
      args: [],
    },
  ]
  const fakeEngine = {
    cancel() {},
    forget() {},
    close() {},
  }
  const adapter = new LocalAgentAdapter({
    customAgents,
    record: key => sessions[key],
    saveRecord: (key, val) => { sessions[key] = val },
    patchRecord: (key, patch) => { sessions[key] = { ...sessions[key], ...patch } },
    cwdFor: async () => process.cwd(),
    presetFor: () => 'danger-full-access',
    toolsFor: () => [],
    spawnEngine: () => fakeEngine,
    rt: {
      state: { localAgents: { sessions } },
      isBotSession: () => true,
      groupOwners: new Map(),
      selfOf: () => 'bot-opsbot1',
    },
  })
  adapter.engines.set('local-acp-agent-minimax1', fakeEngine)

  // 1. Before any live session is opened, contextOf('session-opsbot1') finds human queue context (141,838 / 1,000,000)
  const initialCtx = adapter.contextOf('session-opsbot1')
  assert.equal(initialCtx?.used, 141838)
  assert.equal(initialCtx?.size, 1000000)

  // 2. Open human live session, simulate steer stopTurn + late residual cancelled event, then verify next human message reuses mvs_human_1!
  const live1 = await adapter.liveFor({
    sessionId: 'session-opsbot1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    messages: [{ id: 'msg-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'A' }] }],
  })
  assert.equal(live1.cliSessionId, 'mvs_human_1')
  assert.equal(live1.contextKey, 'session-opsbot1:queue:old')

  live1.state = 'running'
  adapter.stopTurn(live1, 'ds-bot/steer')
  // Simulate late residual event arriving from ACP cancel after turn iterator exited:
  live1.push({ type: 'text', text: 'stale chunk' })
  live1.push({ type: 'done', reason: 'cancelled' })
  assert.equal(live1.events.length, 0)

  const live2 = await adapter.liveFor({
    sessionId: 'session-opsbot1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    messages: [{ id: 'msg-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'follow-up right after steer' }] }],
  })
  assert.equal(live2, live1)
  assert.equal(live2.cliSessionId, 'mvs_human_1')

  // 3. Multi-slot peer pool for work:* requests when slot 1 is busy -> lands in -s2 persistent slot instead of random one-off hash!
  const work1 = await adapter.liveFor({
    sessionId: 'session-opsbot1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'work:new-uuid-1',
    messages: [{ id: 'w-1', role: 'user', source: { kind: 'bot', role: 'request' }, content: [{ type: 'text', text: 'task 1' }] }],
  })
  assert.match(work1.contextKey, /:queue:peer-requests-[0-9a-f]{8}$/)
  work1.state = 'running' // slot 1 busy!

  const work2 = await adapter.liveFor({
    sessionId: 'session-opsbot1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'work:new-uuid-2',
    messages: [{ id: 'w-2', role: 'user', source: { kind: 'bot', role: 'request' }, content: [{ type: 'text', text: 'task 2' }] }],
  })
  assert.match(work2.contextKey, /:queue:peer-requests-[0-9a-f]{8}-s2$/)

  // 4. When background peer queues return to idle, contextOf still stably reports the user's human session context!
  work1.context = { used: 12000, size: 1000000 }
  work2.context = { used: 8000, size: 1000000 }
  work1.state = 'idle'
  work2.state = 'idle'
  const stableHumanCtx = adapter.contextOf('session-opsbot1')
  assert.equal(stableHumanCtx?.used, 141838)
  assert.equal(stableHumanCtx?.size, 1000000)
})

test('v18.24: executeCompactionSummaryWithFallback caps max reasoningEffort, ignores small stale route maxTokens, and recovers cleanly from max-tokens cutoff', async () => {
  const seenCalls = []
  const result = await executeCompactionSummaryWithFallback({
    one: { provider: 'custom-gw', model: 'step-5', reasoningEffort: 'max' },
    head: [],
    tail: [],
    prompt: 'Summarize session history.',
    maxTokens: 4096, // stale small session maxTokens
    info: { maxOutputTokens: 32768, defaultMaxTokens: 8192, reasoning: { efforts: ['medium', 'max'] } },
    session: { id: 'session-opsbot2', toolHistory: () => [] },
    input: {},
    signal: undefined,
    runAssemble: async (opts) => {
      seenCalls.push(opts)
      if (seenCalls.length === 1) {
        // First call had reasoning eat all tokens -> max-tokens with empty text
        return {
          finish: { kind: 'max-tokens' },
          blocks: () => [{ type: 'reasoning', text: 'long internal chain...' }],
          usage: { inputTokens: 100000, outputTokens: 32768 },
        }
      }
      // Second call (concise retry without heavy reasoningEffort) finishes cleanly
      return {
        finish: { kind: 'stop' },
        blocks: () => [{ type: 'text', text: 'Clean structured checkpoint summary.' }],
        usage: { inputTokens: 100050, outputTokens: 1200 },
      }
    },
  })

  assert.equal(seenCalls.length, 2)
  assert.equal(seenCalls[0].reasoningEffort, 'medium')
  assert.equal(seenCalls[0].maxTokens, 32768)
  assert.equal(seenCalls[1].reasoningEffort, undefined)
  assert.match(seenCalls[1].messages.at(-1).content[0].text, /Keep this checkpoint summary concise/)
  assert.equal(result.summary, 'Clean structured checkpoint summary.')
})

test('v18.25: parseQuotaResetAtMs parses wall-clock & relative quota reset hints safely and memory-pending accepts >1MB up to 4MB records', () => {
  const noon = new Date(2026, 11, 10, 12, 49, 0, 0).getTime()
  const resetAt = parseQuotaResetAtMs(
    'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:43 PM.',
    noon,
  )
  const expected = new Date(2026, 11, 10, 15, 43, 0, 0).getTime() + 45_000
  assert.equal(resetAt, expected)

  const relReset = parseQuotaResetAtMs('Rate limited, please try again in 20 minutes.', noon)
  assert.equal(relReset, noon + 20 * 60_000 + 15_000)

  const defaultReset = parseQuotaResetAtMs('Quota exceeded without timestamp', noon)
  assert.equal(defaultReset, noon + 15 * 60_000)

  // Verify 1.5 MiB pending memory batch serializes cleanly without throwing memory/too-large
  const payload15MB = { id: 'tidy-1', time: noon, op: 'tidy', scope: 'bot', steps: [{ data: 'x'.repeat(1_500_000) }], row: {} }
  const raw = serializePendingMemory(payload15MB)
  assert.ok(raw.length > 1_500_000)
})

test('v18.26: sweepStateGarbage prunes >3h abandoned zombie state.works cascades while keeping <3h and actively running live works', async () => {
  const { sweepStateGarbage } = await import('../src/host/state-gc.js')
  const now = 1_800_000_000_000
  const FOUR_HOURS = 4 * 3_600_000
  const ONE_HOUR = 1 * 3_600_000

  const state = {
    bots: {
      'bot-mgr': { id: 'bot-mgr', name: 'OpsBot1', sessionId: 'session-mgr' },
      'bot-wrk': { id: 'bot-wrk', name: 'OpsBot4', sessionId: 'session-wrk' },
    },
    rooms: {},
    works: {
      'w-zombie-parent': { from: 'bot-mgr', to: 'bot-wrk', open: ['w-zombie-child'], at: now - FOUR_HOURS },
      'w-zombie-child': { from: 'bot-wrk', to: 'bot-mgr', parent: 'w-zombie-parent', open: [], at: now - FOUR_HOURS },
      'w-fresh-leaf': { from: 'bot-mgr', to: 'bot-wrk', open: [], at: now - ONE_HOUR },
      'w-live-long': { from: 'bot-mgr', to: 'bot-wrk', open: [], at: now - FOUR_HOURS },
    },
  }
  const live = new Map([
    ['session-wrk', { turn: 42, info: { exchangeId: 'w-live-long' } }],
  ])
  const rt = { state, live, readOnly: () => undefined }
  const res = sweepStateGarbage(rt, now)
  assert.equal(res.changed, true)
  assert.equal(state.works['w-zombie-child'], undefined)
  assert.equal(state.works['w-zombie-parent'], undefined)
  assert.ok(state.works['w-fresh-leaf'], 'fresh <2h work must be preserved')
  assert.ok(state.works['w-live-long'], 'actively running >2h live turn work must be preserved')
})

test('v18.29: mechanical default ttl_minutes=120 on peer message_bot + 2h zombie state.works GC', async () => {
  const { DEFAULT_PEER_QUEUE_TTL_MIN, resolveEffectivePeerExpiresAt } = await import('../src/host/tools.js')
  const { sweepStateGarbage } = await import('../src/host/state-gc.js')

  assert.equal(DEFAULT_PEER_QUEUE_TTL_MIN, 120)
  const t0 = 1_700_000_000_000

  // Omitted ttl_minutes on ordinary peer request -> defaults to 120 min
  const d1 = resolveEffectivePeerExpiresAt({ rawTtlArg: undefined, room: undefined, replyTo: undefined, effectivePriority: false, nowMs: t0 })
  assert.equal(d1.explicitTtlMin, undefined)
  assert.equal(d1.effectiveTtlMin, 120)
  assert.equal(d1.effectiveExpiresAt, t0 + 120 * 60_000)

  // Explicit ttl_minutes=0 opts out cleanly
  const dOptOut = resolveEffectivePeerExpiresAt({ rawTtlArg: 0, room: undefined, replyTo: undefined, effectivePriority: false, nowMs: t0 })
  assert.equal(dOptOut.explicitTtlMin, 0)
  assert.equal(dOptOut.effectiveExpiresAt, undefined)

  // User-facing or Main Bot priority=true does not auto-expire when omitted
  const dUser = resolveEffectivePeerExpiresAt({ rawTtlArg: undefined, room: undefined, replyTo: 'user', effectivePriority: false, nowMs: t0 })
  assert.equal(dUser.effectiveExpiresAt, undefined)
  const dPrio = resolveEffectivePeerExpiresAt({ rawTtlArg: undefined, room: undefined, replyTo: undefined, effectivePriority: true, nowMs: t0 })
  assert.equal(dPrio.effectiveExpiresAt, undefined)

  // 2.5h (150m) abandoned leaf work is now collected under tightened 2h GC, while 90m work stays
  const st = {
    bots: { b1: { id: 'b1', sessionId: 's1' }, b2: { id: 'b2', sessionId: 's2' } },
    works: {
      'w-150m': { from: 'b1', to: 'b2', open: [], at: t0 - 150 * 60_000 },
      'w-90m': { from: 'b1', to: 'b2', open: [], at: t0 - 90 * 60_000 },
    },
  }
  const gcRes = sweepStateGarbage({ state: st, live: new Map(), readOnly: () => undefined }, t0)
  assert.equal(gcRes.changed, true)
  assert.equal(st.works['w-150m'], undefined, '150m abandoned work must be pruned at 2h threshold')
  assert.ok(st.works['w-90m'], '90m active work must be preserved')
})

test('v18.30: ZCode model_request_failed & ETIMEDOUT stall watchdog errors are classified as retriable across ACP', async () => {
  const { isRetriableZcodeTransportError, isMiniMaxTransientBusyError } = await import('../src/host/local-agents/acp.js')

  // Exact OpsBot2 group failure observed at 21:47:11
  const zErr = new Error('ZCode turn failed: model_request_failed Model request failed. (Turn execution failed)')
  assert.equal(isRetriableZcodeTransportError(zErr), true)

  // 360s zero-event stream stall watchdog error
  const stallErr = Object.assign(new Error('ACP session/prompt stream stalled with 0 events for 360s (ETIMEDOUT)'), { code: 'ETIMEDOUT' })
  assert.equal(isRetriableZcodeTransportError(stallErr), true)

  // Non-retriable auth/quota errors remain strictly excluded
  assert.equal(isRetriableZcodeTransportError(new Error('ZCode turn failed: model_request_failed 401 unauthorized invalid api key')), false)
  assert.equal(isMiniMaxTransientBusyError(Object.assign(new Error('Session already has an active Turn'), { code: 'ACP_SESSION_BUSY' })), true)
})

test('v18.27: externalHarnessConfigStamp detects ZCode/MiniMax/Codex/Cursor config mtime changes for automatic modelCache invalidation', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { externalHarnessConfigStamp } = await import('../src/host/local-agents/desktop-context-window.js')

  const zHome = mkdtempSync(join(tmpdir(), 'dsbot-zcode-stamp-'))
  mkdirSync(join(zHome, 'v2'), { recursive: true })
  const pcfg = join(zHome, 'v2', 'provider_config.json')
  writeFileSync(pcfg, '{"schemaVersion":1,"a":1}', 'utf8')
  const s1 = externalHarnessConfigStamp({ route: 'local-acp-agent-zcode1', spec: { nativeZcode: true }, dirs: { zcodeHome: zHome } })
  assert.ok(s1.includes('provider_config.json:'))
  writeFileSync(pcfg, '{"schemaVersion":1,"a":123456}', 'utf8')
  const s2 = externalHarnessConfigStamp({ route: 'local-acp-agent-zcode1', spec: { nativeZcode: true }, dirs: { zcodeHome: zHome } })
  assert.notEqual(s1, s2, 'stamp must change immediately when provider_config.json changes')
})

test('v18.28: canonicalTeamToolName, isSubstantiveReportStep, and resolveStrandedColleagueReply rescue stranded colleague notes safely', async () => {
  const { canonicalTeamToolName, isSubstantiveReportStep, resolveStrandedColleagueReply } = await import('../src/host/turns.js')

  assert.equal(canonicalTeamToolName('mcp__dsbot__message_bot'), 'message_bot')
  assert.equal(canonicalTeamToolName('mcp_dsbot_report_to_user'), 'report_to_user')
  assert.equal(canonicalTeamToolName('ask_user'), 'ask_user')

  assert.equal(isSubstantiveReportStep('先读一下文件再复算。'), false)
  assert.equal(isSubstantiveReportStep('## 一、核验结论\n| 项 | 结果 |\n|---|---|\n| H4 | PASS |'), true)

  const bots = {
    'bot-m1': { id: 'bot-m1', name: 'OpsBot1' },
    'bot-m3': { id: 'bot-m3', name: 'OpsBot3' },
    'bot-a0': { id: 'bot-a0', name: 'AGY0' },
    'bot-a1': { id: 'bot-a1', name: 'AGY1' },
    'session-isolated-external-demo-0001': { id: 'session-isolated-external-demo-0001', name: 'IsolatedBot6' },
  }

  // 1. Explicit header 【OpsBot3 → OpsBot1｜...】 in background receipt note
  const hit1 = resolveStrandedColleagueReply({
    text: '【OpsBot3 → OpsBot1｜ct r3 三问答复】req=opsbot3-opsbot1-ct-r3-triple-answers\n一、放行单：没有，无人签，本席自落。',
    selfBot: bots['bot-m3'],
    bots,
    info: { role: 'reply', senderSessionId: 'bot-m1' },
    peerReceiptQuiet: true,
  })
  assert.equal(hit1?.targetBot?.id, 'bot-m1')

  // 2. Explicit third-party colleague header 【AGY1→AGY0｜...】 after receiving child receipt
  const hit2 = resolveStrandedColleagueReply({
    text: '【AGY1→AGY0｜GPT1 两项真提速小单超时口径与分工对齐闭合】\n① 超时与长流防误杀已入后台任务，PASS。',
    selfBot: bots['bot-a1'],
    bots,
    info: { role: 'reply', senderSessionId: 'bot-m3' },
    peerReceiptQuiet: true,
  })
  assert.equal(hit2?.targetBot?.id, 'bot-a0')

  // 3. Unheaded substantive reply to a follow-up question in peerReceiptQuiet (1-hop allowed, 2nd-hop autoRoutedNote blocked!)
  const hit3 = resolveStrandedColleagueReply({
    text: '1. 放行单核查结果：当日由本席先备份原版回滚点后直接落位，无外部签发人。\n2. 新增 18 项覆盖多域同证不污染与深层通配。\n3. 巡检预算维持 120s 不变。',
    selfBot: bots['bot-m3'],
    bots,
    info: { role: 'reply', senderSessionId: 'bot-m1' },
    peerReceiptQuiet: true,
    originalReplyText: '请问这三项放行单、新增项与耗时预算分别是什么？',
  })
  assert.equal(hit3?.targetBot?.id, 'bot-m1')

  const hop2Blocked = resolveStrandedColleagueReply({
    text: '收到你的三项核查结果，口径我已经记入总表并归档保存，后续按此执行不再追问。' + '补充说明字数凑够六十个字以上验证防乒乓护栏严格生效。',
    selfBot: bots['bot-m1'],
    bots,
    info: { role: 'reply', senderSessionId: 'bot-m3', autoRoutedNote: true },
    peerReceiptQuiet: true,
  })
  assert.equal(hop2Blocked, undefined, '2nd-hop autoRoutedNote without explicit arrow header must never ping-pong')

  // 4. Dedup guard when message_bot already sent to target in this turn
  const dedupBlocked = resolveStrandedColleagueReply({
    text: '【OpsBot3 → OpsBot1｜ct r3 三问答复】已经通过工具发过了，这里是小结留底。',
    selfBot: bots['bot-m3'],
    bots,
    info: { role: 'reply', senderSessionId: 'bot-m1' },
    peerReceiptQuiet: true,
    messagedTargets: new Set(['bot-m1']),
  })
  assert.equal(dedupBlocked, undefined, 'must not duplicate when message_bot already delivered to target')

  // 5. Physical isolation hard guard for configured isolated seat (both directions strictly blocked!)
  process.env.DSBOT_ISOLATED_SEAT_IDS = 'session-isolated-external-demo-0001'
  process.env.DSBOT_ISOLATED_SEAT_NAMES = 'IsolatedBot6'
  const isolatedbot6ToInternal = resolveStrandedColleagueReply({
    text: '【IsolatedBot6 → OpsBot1｜试图发给内部席位】不应自动路由。',
    selfBot: bots['session-isolated-external-demo-0001'],
    bots,
    peerReceiptQuiet: true,
  })
  assert.equal(isolatedbot6ToInternal, undefined)
  const internalToIsolatedBot6 = resolveStrandedColleagueReply({
    text: '【OpsBot1 → IsolatedBot6｜试图发给隔离席位】不应自动路由。',
    selfBot: bots['bot-m1'],
    bots,
    peerReceiptQuiet: true,
  })
  assert.equal(internalToIsolatedBot6, undefined)
})
