import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { InferenceAudience as HostInferenceAudience, jobVisibility } from '../src/host/dsh-compat/job-audience.js'
import { InferenceAudience as LoopInferenceAudience } from '../../optional-dsh-runtime-patches/patched-agent-loop/job-audience.js'
import { install as installStore } from '../src/host/store.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { historyEntry, outboundToolCallText, ownChatHistoryEntry } from '../src/host/parts.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { nativeCancellationCandidate } from '../src/host/local-agents/peer-cancellation.js'

const ISOLATED_SEAT_ID = 'session-isolated-external-demo-0001'
process.env.DSBOT_ISOLATED_SEAT_IDS = ISOLATED_SEAT_ID
process.env.DSBOT_ISOLATED_SEAT_NAMES = 'IsolatedBot6'
const UNIFY_SCHEDULE_SESSION_KEY = Symbol.for('dsbot.can-unify-schedule-session')

function makeFakeSession(id, events) {
  const surfaceNodes = events.filter(e => e.surfaceOp !== undefined).map(e => e.seq)
  return {
    id,
    surface: { nodes: surfaceNodes },
    snapshotEvents: (offset = 0) => events.filter(e => e.seq >= offset),
    eventAt: seq => events.find(e => e.seq === seq),
    deriveEventMessage: event => event?.data?.message ?? event?.data,
  }
}

test('v18.43-1: store.js 单大脑隔离闸放行内部同事与定时任务，硬拒 IsolatedBot6 与 isPrivate 席位', (t) => {
  const cleanups = []
  const rt = {
    ctx: { on: () => {}, effect: fn => cleanups.push(fn()) },
    home: '',
    log: () => {},
    warn: () => {},
    live: new Map(),
    isPrivate: id => id === 'bot-priv',
    cancelApprovals: () => {},
  }
  t.after(() => { for (const fn of cleanups) fn?.() })
  installStore(rt)

  rt.state.bots = {
    'bot-mm0': { id: 'bot-mm0', name: 'MiniMax0', sessionId: 'own-mm0' },
    'bot-ds3': { id: 'bot-ds3', name: 'DS3', sessionId: 'own-ds3' },
    [ISOLATED_SEAT_ID]: { id: ISOLATED_SEAT_ID, name: 'IsolatedBot6', sessionId: 'own-isolatedbot6' },
    'bot-priv': { id: 'bot-priv', name: 'PrivBot', private: true, sessionId: 'own-priv' },
  }
  rt.chatOwners.set('own-mm0', 'bot-mm0')
  rt.chatOwners.set('own-ds3', 'bot-ds3')
  rt.chatOwners.set('own-isolatedbot6', ISOLATED_SEAT_ID)
  rt.chatOwners.set('own-priv', 'bot-priv')
  rt.groupOwners.set('grp-ext', { botId: 'bot-mm0', roomId: 'room-ext' })

  assert.equal(rt.canUnifyPeerBrain(rt.state.bots['bot-mm0'], rt.state.bots['bot-ds3']), true)
  assert.equal(rt.canUnifyPeerBrain(rt.state.bots['bot-mm0'], rt.state.bots[ISOLATED_SEAT_ID]), false)
  assert.equal(rt.canUnifyPeerBrain(rt.state.bots[ISOLATED_SEAT_ID], rt.state.bots['bot-mm0']), false)
  assert.equal(rt.canUnifyPeerBrain(rt.state.bots['bot-mm0'], rt.state.bots['bot-priv']), false)
  assert.equal(rt.canUnifyPeerBrain(rt.state.bots['bot-priv'], rt.state.bots['bot-mm0']), false)

  assert.equal(rt.canUnifyScheduleBrain(rt.state.bots['bot-mm0']), true)
  assert.equal(rt.canUnifyScheduleBrain(rt.state.bots[ISOLATED_SEAT_ID]), false)
  assert.equal(rt.canUnifyScheduleBrain(rt.state.bots['bot-priv']), false)

  const probe = globalThis[UNIFY_SCHEDULE_SESSION_KEY]
  assert.equal(typeof probe, 'function')
  assert.equal(probe('own-mm0'), true)
  assert.equal(probe('own-isolatedbot6'), false)
  assert.equal(probe('own-priv'), false)
  assert.equal(probe('grp-ext'), false)
})

test('v18.43-2: Direct API 双正本 InferenceAudience 统一内部私聊/群聊/同事请求/同事回执/定时任务，且保持 IsolatedBot6/外群隔离与 UI 隐藏不变', (t) => {
  const prevProbe = globalThis[UNIFY_SCHEDULE_SESSION_KEY]
  globalThis[UNIFY_SCHEDULE_SESSION_KEY] = sid => sid === 'own-mm0'
  t.after(() => {
    if (prevProbe === undefined) delete globalThis[UNIFY_SCHEDULE_SESSION_KEY]
    else globalThis[UNIFY_SCHEDULE_SESSION_KEY] = prevProbe
  })

  for (const [label, AudClass] of [['host', HostInferenceAudience], ['loop', LoopInferenceAudience]]) {
    const events = [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { id: 'm-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真人指示' }] } },
      { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { id: 'a-user', message: { id: 'a-user', role: 'assistant', content: [{ type: 'text', text: '收到真人指示' }] } } },
      { seq: 3, type: 'turn/end', data: { turn: 1 } },

      // 同事回执（22:37 MiniMax0 场景：role=reply, work=w1）
      { seq: 4, type: 'turn/start', data: { turn: 2 } },
      { seq: 5, type: 'user/message', surfaceOp: 'append', data: { id: 'm-reply', role: 'user', source: { kind: 'bot', role: 'reply', work: 'w-1', exchangeId: 'ex-1', senderSessionId: 'bot-mm4', unifiedBrain: true }, content: [{ type: 'text', text: '[Reply from MiniMax4] wakefix CLOSED' }] } },
      { seq: 6, type: 'assistant/message', surfaceOp: 'append', data: { id: 'a-reply', message: { id: 'a-reply', role: 'assistant', content: [{ type: 'text', text: '已发 mm0-ds3-daemon-switch-2237' }] } } },
      { seq: 7, type: 'turn/end', data: { turn: 2 } },

      // 同事请求（23:10 MiniMax0 场景：role=request, exchange=ex-2）
      { seq: 8, type: 'turn/start', data: { turn: 3 } },
      { seq: 9, type: 'user/message', surfaceOp: 'append', data: { id: 'm-req', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'ex-2', senderSessionId: 'bot-mm4', unifiedBrain: true }, content: [{ type: 'text', text: '[Message from MiniMax4] 查守护切换来源' }] } },
      { seq: 10, type: 'assistant/message', surfaceOp: 'append', data: { id: 'a-req', message: { id: 'a-req', role: 'assistant', content: [{ type: 'text', text: '是我 22:37 亲手授权的' }] } } },
      { seq: 11, type: 'turn/end', data: { turn: 3 } },

      // 定时任务（非隔离内部 Bot 自动并轨）
      { seq: 12, type: 'turn/start', data: { turn: 4 } },
      { seq: 13, type: 'user/message', surfaceOp: 'append', data: { id: 'm-sched', role: 'user', source: { kind: 'schedule', scheduleId: 's-patrol' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER] patrol' }] } },
      { seq: 14, type: 'assistant/message', surfaceOp: 'append', data: { id: 'a-sched', message: { id: 'a-sched', role: 'assistant', content: [{ type: 'text', text: '巡检无异常' }] } } },
      { seq: 15, type: 'turn/end', data: { turn: 4 } },

      // 未带 unifiedBrain 的隔离消息（例如 IsolatedBot6 / 外群）必须继续隔离
      { seq: 16, type: 'turn/start', data: { turn: 5 } },
      { seq: 17, type: 'user/message', surfaceOp: 'append', data: { id: 'm-ext', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'ex-isolatedbot6', senderSessionId: ISOLATED_SEAT_ID }, content: [{ type: 'text', text: '外部隔离消息' }] } },
      { seq: 18, type: 'turn/end', data: { turn: 5 } },
    ]
    const session = makeFakeSession('own-mm0', events)
    const routeLane = msg => {
      const s = msg.source
      if (s?.kind === 'bot' && s.work) return 'work:' + s.work
      if (s?.kind === 'bot' && s.exchangeId && !s.roomId) return 'exchange:' + s.exchangeId
      return 'public'
    }
    const aud = new AudClass(session, routeLane)
    aud.update()

    assert.equal(aud.current(1), 'human', `${label} human`)
    assert.equal(aud.current(2), 'human', `${label} unified peer reply must join human`)
    assert.equal(aud.current(3), 'human', `${label} unified peer request must join human`)
    assert.equal(aud.current(4), 'human', `${label} unified schedule must join human`)
    assert.equal(aud.current(5), 'exchange:ex-isolatedbot6', `${label} isolated peer must stay isolated`)

    const allMsgs = [
      { id: 'm-user' }, { id: 'a-user' },
      { id: 'm-reply' }, { id: 'a-reply' },
      { id: 'm-req' }, { id: 'a-req' },
      { id: 'm-sched' }, { id: 'a-sched' },
      { id: 'm-ext' },
    ]
    assert.deepEqual(
      aud.visible(allMsgs, 'human').map(m => m.id),
      ['m-user', 'a-user', 'm-reply', 'a-reply', 'm-req', 'a-req', 'm-sched', 'a-sched'],
      `${label} Direct API single brain sees all internal turns continuously without leaking isolated turn`,
    )
    assert.deepEqual(
      aud.visible(allMsgs, 'exchange:ex-isolatedbot6').map(m => m.id),
      ['m-ext'],
      `${label} isolated turn sees zero internal context`,
    )

    // UI 隐藏不变式检查：jobVisibility 仍独立运行不报错
    const vis = jobVisibility(events, { sessionId: 'own-mm0', complete: true })
    assert.equal(vis.complete, true)
  }
})

test('v18.43-3: 全部 7 种本地 CLI/ACP Harness 在同事回执→同事请求→定时→内部群→真人私聊间 100% 复用唯一主大脑（彻底消灭 peer-requests/peer-receipts 裂解脑）', async () => {
  const routes = [
    { route: 'local-antigravity', custom: [] },
    { route: 'local-codex-cli', custom: [] },
    { route: 'local-acp-agent-zcode1', custom: [{ id: 'agent-zcode1', name: 'ZCode', command: 'node', args: [] }] },
    { route: 'local-acp-agent-minimax1', custom: [{ id: 'agent-minimax1', name: 'MiniMax', command: 'node', args: [] }] },
    { route: 'local-cursor-cli', custom: [] },
    { route: 'local-opencode', custom: [] },
    { route: 'local-acp-agent-dsh', custom: [{ id: 'agent-dsh', name: 'DSH', command: 'node', args: [] }] },
  ]
  for (const { route, custom } of routes) {
    const sid = `own-v1843-${route}`
    const persisted = {}
    const adapter = new LocalAgentAdapter({
      rt: {
        state: { localAgents: { sessions: persisted } },
        groupOwners: new Map(),
        chatOwners: new Map([[sid, 'bot-1']]),
        isBotSession: () => true,
        selfOf: () => 'bot-1',
        resolveAgent: async () => ({ session: { snapshotEvents: () => [] } }),
      },
      customAgents: () => custom,
      spawnEngine: () => ({ close: async () => {}, forget: () => {} }),
      record: k => persisted[k],
      saveRecord: (k, v) => { persisted[k] = v },
      presetFor: () => 'workspace-write',
      cwdFor: async () => tmpdir(),
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })

    // Turn 1: 同事回执先到（复现 MiniMax0 22:37 / Chief 17:36）
    const liveReply = await adapter.liveFor({
      sessionId: sid,
      provider: route,
      model: 'test-model',
      schedulerQueued: true,
      schedulerAudience: 'human',
      schedulerLane: 'work:w-2237',
      messages: [{ id: 'm-1', role: 'user', source: { kind: 'bot', role: 'reply', work: 'w-2237', exchangeId: 'ex-2237', unifiedBrain: true }, content: [{ type: 'text', text: 'wakefix CLOSED' }] }],
    })
    liveReply.cliSessionId = `cli-unified-${route}`
    liveReply.handed = 'm-1'
    persisted[liveReply.contextKey] = adapter.recordOf(liveReply, {
      nativeCheckpoint: {
        state: 'delivered',
        updatedAt: Date.now(),
        receipt: { sessionId: sid, contextKey: liveReply.contextKey, lane: 'work:w-2237', id: 'rcpt-1', handedId: 'm-1' },
        hostReceipt: { durable: true, receiptId: 'rcpt-1', seq: 10 },
      },
      nativeOutbox: {},
    })

    // Turn 2: 1 秒后同事请求进来（复现 MiniMax0 17:47 / 23:10）
    const liveReq = await adapter.liveFor({
      sessionId: sid,
      provider: route,
      model: 'test-model',
      schedulerQueued: true,
      schedulerAudience: 'human',
      schedulerLane: 'exchange:ex-2310',
      messages: [
        { id: 'm-1', role: 'user', source: { kind: 'bot', role: 'reply', work: 'w-2237', exchangeId: 'ex-2237', unifiedBrain: true }, content: [{ type: 'text', text: 'wakefix CLOSED' }] },
        { id: 'm-2', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'ex-2310', unifiedBrain: true }, content: [{ type: 'text', text: '查授权' }] },
      ],
    })

    // Turn 3: 定时巡检进来
    const liveSched = await adapter.liveFor({
      sessionId: sid,
      provider: route,
      model: 'test-model',
      schedulerQueued: true,
      schedulerAudience: 'human',
      schedulerLane: 'public',
      messages: [{ id: 'm-3', role: 'user', source: { kind: 'schedule', scheduleId: 's-1', unifiedBrain: true }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]' }] }],
    })

    // Turn 4: 内部群聊进来
    const liveRoom = await adapter.liveFor({
      sessionId: sid,
      provider: route,
      model: 'test-model',
      schedulerQueued: true,
      schedulerAudience: 'human',
      schedulerLane: 'public',
      messages: [{ id: 'm-4', role: 'user', source: { kind: 'bot', role: 'room', roomId: 'room-internal', unifiedBrain: true }, content: [{ type: 'text', text: '群里同步' }] }],
    })

    // Turn 5: 真人私聊进来
    const liveHuman = await adapter.liveFor({
      sessionId: sid,
      provider: route,
      model: 'test-model',
      schedulerQueued: true,
      schedulerAudience: 'human',
      schedulerLane: 'public',
      messages: [{ id: 'm-5', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '汇报一下' }] }],
    })

    assert.equal(liveReq.contextKey, liveReply.contextKey, `${route}: peer request must reuse same single brain as peer reply`)
    assert.equal(liveSched.contextKey, liveReply.contextKey, `${route}: schedule must reuse same single brain`)
    assert.equal(liveRoom.contextKey, liveReply.contextKey, `${route}: unified room must reuse same single brain`)
    assert.equal(liveHuman.contextKey, liveReply.contextKey, `${route}: human DM must reuse same single brain`)
    assert.equal(liveHuman.cliSessionId, `cli-unified-${route}`, `${route}: exact same cliSessionId across all 5 turn classes`)
    assert.ok(!liveReply.contextKey.includes(':queue:peer-requests-'), `${route}: must never split into peer-requests pool`)
    assert.ok(!liveReply.contextKey.includes(':queue:peer-receipts-'), `${route}: must never split into peer-receipts pool`)
    assert.equal(liveHuman.activeTurnIsHuman, true)
  }
})

test('v18.43-4: 物理单大脑在后台同事回合中支持真人秒级抢占、同脑答复真人后无损续跑被抢占同事续件', async (t) => {
  const sid = 'own-preempt-single'
  const persisted = {}
  const sentPrompts = []
  let cancelCalled = 0
  const fakeEngine = {
    open: async (_k, args) => ({ acpSessionId: args.resumeId ?? 'cli-single-preempt', running: false }),
    cancel: () => { cancelCalled += 1 },
    close: async () => {},
    forget: () => {},
  }
  const adapter = new LocalAgentAdapter({
    rt: {
      state: { localAgents: { sessions: persisted } },
      groupOwners: new Map(),
      taskOwners: new Map(),
      chatOwners: new Map([[sid, 'bot-1']]),
      isBotSession: () => true,
      selfOf: () => 'bot-1',
    },
    customAgents: () => [{ id: 'agent-minimax1', name: 'MiniMax', command: 'node', args: [] }],
    spawnEngine: () => fakeEngine,
    record: k => persisted[k],
    saveRecord: (k, v) => { persisted[k] = v },
    flushRecords: async () => {},
    hasQueuedInput: (_sid, q) => q?.humanOnly === true,
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  adapter.engines.set('local-acp-agent-minimax1', fakeEngine)

  // 建立唯一主大脑，正在执行后台同事请求（originTurn=101, lane=exchange:ex-heavy）
  const live = await adapter.liveFor({
    sessionId: sid,
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'exchange:ex-heavy',
    messages: [{ id: 'm-peer-heavy', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'ex-heavy', unifiedBrain: true }, content: [{ type: 'text', text: '长任务' }] }],
  })
  live.cliSessionId = 'cli-single-preempt'
  live.engineSession = { acpSessionId: 'cli-single-preempt', running: false }
  live.cursorToolNames = '[]'
  live.handed = 'm-peer-heavy'
  live.state = 'running'

  // 1) 同事回合中允许真人抢占；真人回合中绝不自抢
  assert.equal(live.activeTurnIsHuman, false)
  assert.equal(adapter.hasUrgentHumanPreemption(live, { schedulerLane: 'exchange:ex-heavy' }), true)

  // 2) 执行抢占：取消当前 turn，保存 preemptedContinuations['101']，且单大脑 parked=false 立刻让出给真人！
  const pausedKey = await adapter.preemptNativeTurnForHuman(live, {
    schedulerLane: 'exchange:ex-heavy',
    nativeDelivery: { turn: 101 },
  })
  assert.equal(pausedKey, live.contextKey)
  assert.equal(cancelCalled, 1)
  assert.equal(live.parked, false, 'Single brain must unpark immediately so human turn reuses the same brain')
  assert.equal(live.preemptedContinuations['101']?.state, 'preempted-idle')

  // 3) 真人消息进来并复用同一颗主大脑，且覆盖 nativeCheckpoint.state = 'delivered'
  const liveHuman = await adapter.liveFor({
    sessionId: sid,
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    messages: [{ id: 'm-human-urgent', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '停一下先看这个' }] }],
  })
  assert.equal(liveHuman, live, 'Human preemption turn must execute on the exact same single brain')
  assert.equal(liveHuman.activeTurnIsHuman, true)
  assert.equal(adapter.hasUrgentHumanPreemption(liveHuman, { schedulerLane: 'public' }), false, 'Human turn must never preempt itself')
  persisted[live.contextKey] = adapter.recordOf(live, {
    handedId: 'm-human-urgent',
    nativeCheckpoint: { state: 'delivered', updatedAt: Date.now() },
  })

  // 4) 真人答完后，originTurn=101 的同事续件醒来：精准命中 preemptedContinuations['101'] 并在同一主脑无损续跑！
  adapter.sendInput = async (_l, text) => { sentPrompts.push(text); return false }
  adapter.drain = async function* () { yield { type: 'finish', reason: { kind: 'stop' } } }
  const continuationMsg = {
    id: 'dsbot-yield:own-preempt-single:101',
    role: 'user',
    source: {
      kind: 'dsbot-continuation',
      version: 1,
      sessionId: sid,
      originTurn: 101,
      previousTurn: 101,
      lane: 'exchange:ex-heavy',
      routing: { nativeContext: pausedKey, originTurn: 101 },
    },
    content: [{ type: 'text', text: 'Resume interrupted peer task 101.' }],
  }
  const chunks = []
  for await (const chunk of adapter.stream({
    sessionId: sid,
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'exchange:ex-heavy',
    schedulerContext: pausedKey,
    nativeDelivery: { control: continuationMsg.source, admittedIds: [continuationMsg.id] },
    messages: [continuationMsg],
  })) chunks.push(chunk)

  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(sentPrompts.length, 1)
  assert.match(sentPrompts[0], /Resume interrupted peer task 101/)
  assert.equal(live.preemptedContinuations['101'], undefined, 'Consumed continuation entry must be cleared')
  assert.equal(persisted[pausedKey]?.preemptedContinuations, undefined)
})

test('v18.43-5: chat-index 索引 message_bot / post_to_group 供审计全量可搜（复现 Chief #9649 与 MiniMax0 #37370），绝不污染真人聊天视图，且 readBotChat 默认最新 part 优先', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-v1843-index-'))
  const dispose = []
  const part1Events = [
    { seq: 0, time: 1000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 1001, type: 'user/message', data: { id: 'u-old', source: { kind: 'user' }, content: [{ type: 'text', text: '上个月旧消息' }] } },
    { seq: 2, time: 1002, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '旧回复' }] } } },
  ]
  const part24Events = [
    { seq: 0, time: 2000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 2001, type: 'user/message', data: { id: 'u-dm', source: { kind: 'user' }, content: [{ type: 'text', text: '今天进展如何' }] } },
    { seq: 2, time: 2002, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '今天一切正常' }] } } },
    // 复现 Chief turn 551：收同事进度更新 -> 调 message_bot 发批复 -> 末尾仅输出 [PASS]
    { seq: 3, time: 3000, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, time: 3001, type: 'user/message', data: { id: 'u-peer', source: { kind: 'bot', role: 'reply', exchangeId: 'ex-1' }, content: [{ type: 'text', text: '[Private progress update from MiniMax0]' }] } },
    { seq: 5, time: 3002, type: 'tool/call', data: { turn: 2, callId: 'c-mb-1', name: 'message_bot', arguments: JSON.stringify({ to: 'DS3', message: '【MiniMax0 授权·守护切换】req=mm0-ds3-daemon-switch-2237-20261211' }) } },
    { seq: 6, time: 3003, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '[PASS]' }] } } },
    // 复现定时任务回合内调 post_to_group
    { seq: 7, time: 4000, type: 'turn/start', data: { turn: 3 } },
    { seq: 8, time: 4001, type: 'user/message', data: { id: 'u-sched', source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]' }] } },
    { seq: 9, time: 4002, type: 'tool/call', data: { turn: 3, callId: 'c-pg-1', name: 'post_to_group', arguments: JSON.stringify({ group: 'ProjectAlpha', message: '全绿播报 req=sched-green-2330' }) } },
    { seq: 10, time: 4003, type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '[PASS]' }] } } },
  ]
  const eventsBySid = { 's-part-1': part1Events, 's-part-24': part24Events }
  const rt = {
    home,
    ctx: {
      effect: fn => dispose.push(fn()),
      sessionController: {
        page: async ({ address }) => ({
          records: (eventsBySid[address.sessionId] ?? []).map(event => ({ event })),
          hasMore: false,
        }),
      },
    },
    partsOf: () => [
      { sessionId: 's-part-1', number: 1, startedAt: 1000, endedAt: 1500 },
      { sessionId: 's-part-24', number: 24, startedAt: 2000 },
    ],
    resolveAgent: async sid => ({ session: { seq: (eventsBySid[sid] ?? []).length } }),
    historyEntry: (ev, grp) => historyEntry(ev, grp),
    clock: time => String(time),
    warn: (...args) => assert.fail(args.join(' ')),
  }
  t.after(() => { for (const close of dispose) close(); rmSync(home, { recursive: true, force: true }) })
  installChatIndex(rt)

  // 1) outboundToolCallText 截断与 historyEntry 零泄漏验证（外呼只由 chat-index 直写审计表，不进交接包/早期分页/真人视图）
  assert.match(outboundToolCallText('message_bot', { to: 'DS3', message: 'hello' }), /\[Sent via message_bot → DS3\] hello/)
  assert.ok(outboundToolCallText('message_bot', { to: 'DS3', message: 'x'.repeat(5000) }).length < 2_100, 'outbound audit text must be capped')
  assert.equal(historyEntry(part24Events[5], false), undefined, 'message_bot tool call must NEVER enter historyEntry consumers')
  assert.equal(ownChatHistoryEntry(part24Events[5], undefined), undefined)

  // 2) readBotChat 搜 req=mm0-ds3-daemon-switch-2237 与定时外发 post_to_group 100% 命中，且默认最新 part (24) 在前！
  const allRecent = await rt.readBotChat('bot-mm0', { last: 5, chars: 1000 })
  assert.deepEqual(allRecent.parts.map(p => p.number), [24, 1], 'readBotChat without part filter must return newest part first')
  assert.ok(allRecent.parts[0].lines.some(l => l.seq === 5 && l.text.includes('mm0-ds3-daemon-switch-2237-20261211')))
  assert.ok(allRecent.parts[0].lines.some(l => l.seq === 9 && l.text.includes('sched-green-2330')))

  const hitReq = await rt.readBotChat('bot-mm0', { query: 'mm0-ds3-daemon-switch-2237', last: 5, chars: 1000 })
  assert.equal(hitReq.parts[0].number, 24)
  assert.equal(hitReq.parts[0].lines.length, 1)
  assert.equal(hitReq.parts[0].lines[0].seq, 5)

  // 3) read_own_chat(includeColleagues: true) 同样可搜到自己发过的 message_bot，但 latestOwnChat 不含外呼噪音！
  const ownSearch = await rt.searchOwnChat('bot-mm0', 'mm0-ds3-daemon-switch-2237', { includeColleagues: true })
  assert.equal(ownSearch.lines.length, 1)
  assert.match(ownSearch.lines[0], /part 24 #5/)

  const ownLatest = await rt.latestOwnChat('bot-mm0', { limit: 10 })
  assert.ok(ownLatest.every(line => !line.includes('Sent via message_bot') && !line.includes('Sent via post_to_group')), 'latestOwnChat must remain clean human transcript')
})

test('v18.43-6: peer-cancellation 兼容单大脑（schedulerAudience=human 且 schedulerLane=exchange:...）', () => {
  const info = { kind: 'bot', role: 'request', exchangeId: 'ex-c1', senderSessionId: 'bot-a', unifiedBrain: true }
  const contSource = {
    kind: 'dsbot-continuation',
    version: 1,
    sessionId: 's-1',
    originTurn: 1,
    previousTurn: 1,
    lane: 'exchange:ex-c1',
    routing: { originTurn: 1, nativeContext: 's-1:queue:unified-brain-abc', info },
  }
  const contMsg = { id: 'cont-1', source: contSource }
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'orig-1', source: info } },
    { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [contMsg] } },
  ]
  const session = { id: 's-1', seq: 3, snapshotEvents: () => events }
  const row = nativeCancellationCandidate(session, contMsg, {
    sessionId: 's-1',
    contextKey: 's-1:queue:unified-brain-abc',
    schedulerLane: 'exchange:ex-c1',
    schedulerAudience: 'human',
    cliSessionId: 'cli-1',
    inputTurnId: 't-1',
    nativePermissionResult: { version: 1, sessionId: 's-1', contextKey: 's-1:queue:unified-brain-abc', inputTurnId: 't-1', originalInputId: 'orig-1' },
  }, 2)
  assert.ok(row, 'Single-brain peer continuation must remain eligible for verified cancellation')
  assert.equal(row.lane, 'exchange:ex-c1')
})

test('v18.43.2-7: 让出续件回来时交接标记已被同会话后续回合覆盖，热会话下改为同一原生会话续跑而不是放弃', async (t) => {
  const sid = 'own-yield-reused'
  const persisted = {}
  const sentPrompts = []
  const fakeEngine = {
    open: async (_k, args) => ({ acpSessionId: args.resumeId ?? 'cli-yield-reused', running: false }),
    cancel: () => {},
    close: async () => {},
    forget: () => {},
  }
  const adapter = new LocalAgentAdapter({
    rt: {
      state: { localAgents: { sessions: persisted } },
      groupOwners: new Map(),
      taskOwners: new Map(),
      chatOwners: new Map([[sid, 'bot-1']]),
      isBotSession: () => true,
      selfOf: () => 'bot-1',
      resolveAgent: async () => ({ session: { snapshotEvents: () => [] } }),
    },
    customAgents: () => [{ id: 'agent-minimax1', name: 'MiniMax', command: 'node', args: [] }],
    spawnEngine: () => fakeEngine,
    record: k => persisted[k],
    saveRecord: (k, v) => { persisted[k] = v },
    flushRecords: async () => {},
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  adapter.engines.set('local-acp-agent-minimax1', fakeEngine)

  const live = await adapter.liveFor({
    sessionId: sid,
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'exchange:ex-yield',
    messages: [{ id: 'm-peer-yield', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'ex-yield', unifiedBrain: true }, content: [{ type: 'text', text: '后台长任务' }] }],
  })
  // 模拟：第 1245 回合让出后，同一会话又处理了一条真人消息，交接标记已指向那条后续消息
  live.cliSessionId = 'cli-yield-reused'
  live.engineSession = { acpSessionId: 'cli-yield-reused', running: false }
  live.cursorToolNames = '[]'
  live.handed = 'm-later-human'
  live.state = 'idle'
  live.parked = true // 模拟优先回合通过显式 context 接管后遗留的 parked 标记

  // 模拟真实多步续跑闭环（复现 MiniMax0 turn 1334 事故）：
  // Step 1：续跑发 resumeText 后发起 tool/call (message_bot)，live.state='running', live.pending 挂起等待结果；
  // Step 2：宿主执行完工具后携带 tool/result 回到 adapter.stream()，必须精准命中 live.handed === control.id、
  // 解锁 live.pending 并完成最终回复，绝不再在 Step 2 误判 fresh=true 抛出 NATIVE_CONTINUATION_UNVERIFIED！
  const resolvedToolResults = []
  let drainStep = 0
  adapter.sendInput = async (l, text) => {
    sentPrompts.push(text)
    l.state = 'running'
    return false
  }
  adapter.drain = async function* (l) {
    drainStep += 1
    if (drainStep === 1) {
      l.pending.set('call-mb-1', {
        name: 'message_bot',
        resolve: async res => { resolvedToolResults.push(res) },
      })
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    l.state = 'idle'
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  const continuationMsg = {
    id: `dsbot-yield:${sid}:1245`,
    role: 'user',
    source: {
      kind: 'dsbot-continuation', version: 1, sessionId: sid,
      originTurn: 1245, previousTurn: 1245, lane: 'exchange:ex-yield',
      routing: { nativeContext: live.contextKey, originTurn: 1245 },
    },
    content: [{ type: 'text', text: 'Continue the yielded work.' }],
  }
  // Step 1: 续跑启动并发起 message_bot
  const step1Chunks = []
  for await (const chunk of adapter.stream({
    sessionId: sid,
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'exchange:ex-yield',
    schedulerContext: live.contextKey,
    nativeDelivery: { control: continuationMsg.source, admittedIds: [continuationMsg.id] },
    messages: [continuationMsg],
  })) step1Chunks.push(chunk)

  assert.equal(step1Chunks.at(-1)?.reason?.kind, 'tool-calls')
  assert.equal(sentPrompts.length, 1)
  assert.match(sentPrompts[0], /第 1245 回合/)
  assert.match(sentPrompts[0], /不要重复已完成的动作/)
  assert.equal(live.handed, continuationMsg.id, 'Step 1 must advance live.handed to continuation control.id')
  assert.equal(live.pending.size, 1)
  assert.equal(persisted[live.contextKey]?.continuationReview?.code, 'NATIVE_CONTINUATION_RESUMED_SAME_SESSION')

  // Step 2: 宿主回填 message_bot 的 tool/result，必须解锁 live.pending 并完成最终交付！
  const toolResultMsg = {
    id: 'tr-mb-1',
    role: 'tool',
    toolCallId: 'call-mb-1',
    isError: false,
    content: [{ type: 'text', text: 'Sent to DS2.' }],
  }
  const step2Chunks = []
  for await (const chunk of adapter.stream({
    sessionId: sid,
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerQueued: true,
    schedulerAudience: 'human',
    schedulerLane: 'exchange:ex-yield',
    schedulerContext: live.contextKey,
    nativeDelivery: { control: continuationMsg.source, admittedIds: [continuationMsg.id] },
    messages: [
      continuationMsg,
      { id: 'asst-tc-1', role: 'assistant', content: [{ type: 'tool-call', id: 'call-mb-1', name: 'message_bot', arguments: '{}' }] },
      toolResultMsg,
    ],
  })) step2Chunks.push(chunk)

  assert.equal(step2Chunks.at(-1)?.reason?.kind, 'stop', 'Step 2 must complete cleanly without NATIVE_CONTINUATION_UNVERIFIED')
  assert.equal(resolvedToolResults.length, 1, 'Step 2 must deliver tool/result into live.pending')
  assert.match(resolvedToolResults[0].text, /Sent to DS2/)
  assert.equal(live.pending.size, 0)
  assert.equal(live.handed, 'tr-mb-1', 'Step 2 must advance live.handed to resolvedToolMessage.id')
  assert.equal(sentPrompts.length, 1, 'Step 2 must NOT re-send resumeText')

  // 有缓冲事件或挂起调用时不冒险续跑，保持原有的放弃保护
  live.handed = 'm-later-human'
  live.state = 'idle'
  live.events.push({ type: 'text', text: 'stale' })
  await assert.rejects(async () => {
    for await (const _ of adapter.stream({
      sessionId: sid,
      provider: 'local-acp-agent-minimax1',
      model: 'm:minimax:MiniMax-M4:v:thinking',
      schedulerQueued: true,
      schedulerAudience: 'human',
      schedulerLane: 'exchange:ex-yield',
      schedulerContext: live.contextKey,
      nativeDelivery: { control: continuationMsg.source, admittedIds: [continuationMsg.id] },
      messages: [continuationMsg],
    })) {}
  }, err => err?.code === 'NATIVE_CONTINUATION_UNVERIFIED' || err?.failure?.code === 'NATIVE_CONTINUATION_UNVERIFIED' || /handed input marker/.test(String(err?.message)))
})
