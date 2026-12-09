import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { pruneDeliveredQueueSessions } from '../src/host/local-agents/index.js'
import { InferenceAudience, scheduleAudienceOf, crossAudienceScheduleReportIds } from '../src/host/dsh-compat/job-audience.js'

test('v18.14 Gate #1: Schedule stable audience reuse & cross-audience public schedule report visibility to human chat', async (t) => {
  // 1a. Two distinct ticks of the same recurring DSH schedule resolve to the EXACT same stable audience key
  const tick1 = {
    id: 'message-schedule-aaaa1111',
    role: 'user',
    source: { kind: 'schedule' },
    content: [{
      type: 'text',
      text: [
        '[SCHEDULE REMINDER]',
        'Scheduled prompt.',
        'schedule_id_json: "sched-lead-hourly-patrol"',
        'occurrence_at: 2026-12-09T19:22:00Z',
        'reminder_prompt_json: "60min patrol"',
      ].join('\n'),
    }],
  }
  const tick2 = {
    id: 'message-schedule-bbbb2222',
    role: 'user',
    source: { kind: 'schedule' },
    content: [{
      type: 'text',
      text: [
        '[SCHEDULE REMINDER]',
        'Scheduled prompt.',
        'schedule_id_json: "sched-lead-hourly-patrol"',
        'occurrence_at: 2026-12-09T20:22:00Z',
        'reminder_prompt_json: "60min patrol"',
      ].join('\n'),
    }],
  }
  assert.equal(scheduleAudienceOf(tick1), 'schedule:task:sched-lead-hourly-patrol')
  assert.equal(scheduleAudienceOf(tick2), 'schedule:task:sched-lead-hourly-patrol')

  // Batch framing stability regardless of order
  const batchTick = {
    id: 'message-schedule-cccc3333',
    role: 'user',
    source: { kind: 'schedule' },
    content: [{
      type: 'text',
      text: [
        '[SCHEDULE REMINDER BATCH]',
        'Scheduled batch.',
        'reminders_json: [{"schedule_id":"s-b","occurrence_at":"t1","reminder_prompt":"p2"},{"schedule_id":"s-a","occurrence_at":"t1","reminder_prompt":"p1"}]',
      ].join('\n'),
    }],
  }
  assert.equal(scheduleAudienceOf(batchTick), 'schedule:batch:s-a,s-b')

  // 1b. Schedule turn's intermediate tool calls stay hidden from 'human', while final public assistant report IS visible to 'human'
  const schedToolAssistant = Object.freeze({
    id: 'a-sched-tool',
    role: 'assistant',
    content: [
      { type: 'text', text: 'checking status' },
      { type: 'tool-call', callId: 'c1', name: 'list_bots', arguments: '{}' },
    ],
  })
  const schedFinalReport = Object.freeze({
    id: 'a-sched-report-2022',
    role: 'assistant',
    content: [{ type: 'text', text: '待您拍板：19、官网字体自托管 20、hy3 下架 21、历史多收统计后单报' }],
  })
  const humanReply = Object.freeze({
    id: 'u-human-2024',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '19.要自托管。20.hy3下架 21.无需补退' }],
  })
  const privatePeerReq = Object.freeze({
    id: 'u-peer-secret',
    role: 'user',
    source: { kind: 'bot', role: 'request', exchangeId: 'ex-secret', senderSessionId: 'sess-other' },
    content: [{ type: 'text', text: 'internal colleague whisper' }],
  })
  const privatePeerAssistant = Object.freeze({
    id: 'a-peer-secret',
    role: 'assistant',
    content: [{ type: 'text', text: 'private reply to colleague' }],
  })

  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: tick2 },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: schedToolAssistant } },
    { seq: 3, type: 'tool/result', surfaceOp: 'append', data: { message: { id: 'tr-1', role: 'tool', toolCallId: 'c1', content: [] } } },
    { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { message: schedFinalReport } },
    { seq: 5, type: 'turn/end', data: { turn: 1 } },
    { seq: 6, type: 'turn/start', data: { turn: 2 } },
    { seq: 7, type: 'user/message', surfaceOp: 'append', data: privatePeerReq },
    { seq: 8, type: 'assistant/message', surfaceOp: 'append', data: { message: privatePeerAssistant } },
    { seq: 9, type: 'turn/end', data: { turn: 2 } },
    { seq: 10, type: 'turn/start', data: { turn: 3 } },
    { seq: 11, type: 'user/message', surfaceOp: 'append', data: humanReply },
  ]
  const fakeSession = {
    id: 'sess-lead1',
    surface: { nodes: [1, 2, 3, 4, 7, 8, 11] },
    snapshotEvents: (offset = 0) => events.filter(e => e.seq >= offset),
  }
  const aud = new InferenceAudience(fakeSession, msg => {
    if (msg.source?.kind === 'bot' && msg.source.exchangeId) return 'exchange:' + msg.source.exchangeId
    return 'public'
  })
  aud.update()
  assert.equal(aud.current(1), 'schedule:task:sched-lead-hourly-patrol')
  assert.equal(aud.current(2), 'exchange:ex-secret')
  assert.equal(aud.current(3), 'human')

  const allSurfaceMsgs = [tick2, schedToolAssistant, schedFinalReport, privatePeerReq, privatePeerAssistant, humanReply]
  const humanVisible = aud.visible(allSurfaceMsgs, 'human', new Map())
  assert.deepEqual(
    humanVisible.map(m => m.id),
    ['a-sched-report-2022', 'u-human-2024'],
    'Human audience must see final public schedule report + own reply, NEVER intermediate tool calls or colleague whispers',
  )
  assert.equal(crossAudienceScheduleReportIds().has('a-sched-report-2022'), true)

  // 1c. Warm Native CLI 'human' session receives the intervening scheduled report in promptText and only once!
  const sentPrompts = []
  const persisted = {}
  const adapter = new LocalAgentAdapter({
    rt: { state: { localAgents: { sessions: persisted } } },
    customAgents: () => [{ id: 'agent-minimax1', name: 'MiniMax', command: 'node', args: [] }],
    spawnEngine: () => ({
      open: async (_key, args) => ({
        acpSessionId: args.resumeId ?? 'mvs_warm_human_1',
        next: async () => new Promise(() => {}),
      }),
      prompt: async (session, blocks) => {
        sentPrompts.push(blocks.map(b => b.text).join('\n'))
        return { stopReason: 'end_turn' }
      },
      close: async () => {},
      forget: () => {},
    }),
    record: k => persisted[k],
    saveRecord: (k, v) => { persisted[k] = v },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-v1814-')),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  // Simulate drain immediately finishing on prompt
  adapter.sendInput = async (live, text) => { sentPrompts.push(typeof text === 'string' ? text : JSON.stringify(text)); return false }
  adapter.drain = async function* () { yield { type: 'finish', reason: { kind: 'stop' } } }

  // Turn 0: initial human turn establishes warm mvs_warm_human_1
  const u0 = { id: 'u-human-2010', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '早上好' }] }
  const a0 = { id: 'a-human-2010', role: 'assistant', content: [{ type: 'text', text: '早上好！' }] }
  for await (const _ of adapter.stream({
    sessionId: 'sess-lead1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-human-2010'] },
    messages: [u0],
  })) {}
  assert.equal(sentPrompts.length, 1)

  // Turn 1: schedule report (a-sched-report-2022) happened at 20:22, user replies at 20:24
  for await (const _ of adapter.stream({
    sessionId: 'sess-lead1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-human-2024'] },
    messages: [u0, a0, schedFinalReport, humanReply],
  })) {}
  assert.equal(sentPrompts.length, 2)
  assert.match(sentPrompts[1], /\[Scheduled report shown earlier in this chat\]/, 'Warm native human session must receive intervening public schedule report')
  assert.match(sentPrompts[1], /19、官网字体自托管/, 'Schedule report items 19/20/21 must be visible to warm native CLI')
  assert.match(sentPrompts[1], /19\.要自托管/, 'Current human reply must follow the schedule context')

  // Turn 2: subsequent human message does NOT re-inject the old 20:22 schedule report a second time
  const u2 = { id: 'u-human-2035', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '进展如何？' }] }
  const a1 = { id: 'a-human-2025', role: 'assistant', content: [{ type: 'text', text: '已派单执行。' }] }
  for await (const _ of adapter.stream({
    sessionId: 'sess-lead1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-human-2035'] },
    messages: [u0, a0, schedFinalReport, humanReply, a1, u2],
  })) {}
  assert.equal(sentPrompts.length, 3)
  assert.doesNotMatch(sentPrompts[2], /\[Scheduled report shown earlier in this chat\]/, 'Already-crossed schedule report must NOT be duplicated on later turns')
})

test('v18.14 Gate #2: Peer request pooling across 15 Native CLI routes (isolated from peer-receipts, warm reuse when idle, overflow when busy)', async () => {
  const persisted = {}
  const adapter = new LocalAgentAdapter({
    rt: { state: { localAgents: { sessions: persisted } } },
    customAgents: () => [{ id: 'agent-minimax1', name: 'MiniMax', command: 'node', args: [] }],
    spawnEngine: () => ({ close: async () => {}, forget: () => {} }),
    record: k => persisted[k],
    saveRecord: (k, v) => { persisted[k] = v },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })

  // 2a. Receipt pool vs Request pool stay strictly separate (preserving v14 Gate #29 3b contract)
  const liveReceipt = await adapter.liveFor({
    sessionId: 'sess-peer',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'exchange:rep-1',
    schedulerLane: 'exchange:rep-1',
    messages: [{ id: 'm-rep-1', role: 'user', source: { kind: 'bot', role: 'reply', exchangeId: 'rep-1' }, content: [{ type: 'text', text: 'ack' }] }],
  })
  liveReceipt.cliSessionId = 'mvs_receipt_pool'

  const liveReq1 = await adapter.liveFor({
    sessionId: 'sess-peer',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'exchange:req-1',
    schedulerLane: 'exchange:req-1',
    messages: [{ id: 'm-req-1', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'req-1' }, content: [{ type: 'text', text: 'audit task 1' }] }],
  })
  liveReq1.cliSessionId = 'mvs_request_pool'
  assert.notEqual(liveReq1.contextKey, liveReceipt.contextKey, 'peer-requests pool must remain distinct from peer-receipts pool')
  assert.ok(liveReq1.contextKey.includes(':queue:peer-requests-'))

  // 2b. Sequential incoming colleague requests (exchange:req-2, work:w-3) reuse the SAME idle peer-requests native session!
  const liveReq2 = await adapter.liveFor({
    sessionId: 'sess-peer',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'exchange:req-2',
    schedulerLane: 'exchange:req-2',
    messages: [{ id: 'm-req-2', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'req-2' }, content: [{ type: 'text', text: 'audit task 2' }] }],
  })
  assert.equal(liveReq2, liveReq1, 'Sequential colleague request must reuse warm peer-requests native CLI session')
  assert.equal(liveReq2.cliSessionId, 'mvs_request_pool')
  assert.equal(liveReq2.schedulerAudience, 'exchange:req-2')

  const liveWork3 = await adapter.liveFor({
    sessionId: 'sess-peer',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'work:w-3',
    schedulerLane: 'work:w-3',
    messages: [{ id: 'm-work-3', role: 'user', source: { kind: 'bot', role: 'request', work: 'w-3', exchangeId: 'ex-w3' }, content: [{ type: 'text', text: 'work item 3' }] }],
  })
  assert.equal(liveWork3, liveReq1, 'Sequential colleague work:* request must also reuse warm peer-requests pool')
  assert.equal(liveWork3.schedulerAudience, 'work:w-3')

  // 2c. Concurrent busy request allocates a safe overflow slot instead of colliding
  liveReq1.state = 'running'
  const liveBusyOverflow = await adapter.liveFor({
    sessionId: 'sess-peer',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'exchange:req-concurrent',
    schedulerLane: 'exchange:req-concurrent',
    messages: [{ id: 'm-req-c', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'req-concurrent' }, content: [{ type: 'text', text: 'concurrent' }] }],
  })
  assert.notEqual(liveBusyOverflow.contextKey, liveReq1.contextKey, 'Concurrent colleague request while pool is running must spill to independent queue key')

  // 2d. pruneDeliveredQueueSessions protects both peer-receipts-* and peer-requests-* persistent pools
  const gcMap = {
    [liveReceipt.contextKey]: { nativeCheckpoint: { state: 'delivered', deliveredAt: 1 } },
    [liveReq1.contextKey]: { nativeCheckpoint: { state: 'delivered', deliveredAt: 1 } },
    'sess-peer:queue:ephemeral-expired': { nativeCheckpoint: { state: 'delivered', deliveredAt: 1 } },
  }
  const pruned = pruneDeliveredQueueSessions(gcMap, { now: Date.now() })
  assert.equal(pruned, 1)
  assert.ok(gcMap[liveReceipt.contextKey], 'peer-receipts pool must survive queue GC')
  assert.ok(gcMap[liveReq1.contextKey], 'peer-requests pool must survive queue GC')
  assert.equal(gcMap['sess-peer:queue:ephemeral-expired'], undefined)
})

test('v18.14 Gate #3: MiniMax 0.7.4 formal mode question continuation succeeds with real progress and fails closed without progress', async () => {
  function setupMiniMaxDriver({ postText = '', postTool = false, markWritten = true } = {}) {
    const engine = new AcpEngine(
      'local-acp-agent-minimax1',
      { name: 'MiniMax Code', nativeMiniMax: true, command: 'node', args: [] },
      { findExecutable: p => p },
    )
    engine.openCodeIsolated = true
    engine.minimaxScopeRoot = join(tmpdir(), 'mm-scope')
    engine.openCodeContext = 'sess-lead1:queue:human1'
    engine.nativeProjectMeta = { purpose: 'session', hostRoot: engine.minimaxScopeRoot, hostPid: process.pid, hostSessionId: 'sess-lead1', contextKey: engine.openCodeContext }
    engine.caps = { agentName: 'minimax-code', agentVersion: '0.7.4', image: true }
    engine.miniMaxPeerEpoch = 7

    const session = engine.sessionFor(engine.openCodeContext)
    session.acpSessionId = 'mvs_074_formal'
    const parent = {
      openCodeDrivers: new Map([[engine.openCodeContext, engine]]),
      sessions: new Map([[engine.openCodeContext, session]]),
    }
    engine.openCodeParent = parent
    engine.child = { killed: false, exitCode: null, stdin: { destroyed: false, writableEnded: false, write: (_b, cb) => { if (cb) cb(null); return true } } }

    const events = []
    session.push = ev => events.push(ev)

    const peer = {
      notify: () => {},
      request: async (method) => {
        if (method === 'session/prompt') {
          // Simulate MiniMax CLI sending elicitation/create mid-turn
          const formParams = {
            mode: 'form',
            sessionId: 'mvs_074_formal',
            message: 'Confirm deployment target?',
            requestedSchema: {
              type: 'object',
              properties: {
                q1: {
                  type: 'string',
                  title: 'Target',
                  oneOf: [
                    { const: 'self_host', title: 'Self-hosted' },
                    { const: 'cdn', title: 'CDN' },
                  ],
                },
              },
              required: ['q1'],
            },
          }
          const formRes = await engine.onRequest('elicitation/create', formParams, { id: 99 }, peer)
          assert.equal(formRes.action, 'accept')
          if (markWritten) {
            engine.writeMiniMaxFrame(engine.child, { jsonrpc: '2.0', id: 99, result: formRes })
          }
          if (postTool) {
            engine.onNotice('session/update', {
              sessionId: 'mvs_074_formal',
              update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'message_bot', status: 'completed' },
            }, peer)
          }
          if (postText) {
            engine.onNotice('session/update', {
              sessionId: 'mvs_074_formal',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: postText } },
            }, peer)
          }
          return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 40 } }
        }
        return {}
      },
    }
    engine.peer = peer
    session.miniMaxMode = { peer, sessionId: 'mvs_074_formal', current: 'default', status: 'confirmed', notice: 1, legacyModes: new Set(['default', 'plan']) }
    return { engine, session, events }
  }

  // Case A: Formal MiniMax 0.7.4 (no 0.7.8 QA miniMaxReadback trace) + written answer + tool/text progress => DONE (no false red card!)
  {
    const { engine, session, events } = setupMiniMaxDriver({ postText: '三条都对上了，已分派执行。', postTool: true, markWritten: true })
    await engine.prompt(session, [{ type: 'text', text: '19.要自托管' }], {
      miniMaxQuestion: {
        readOnly: false,
        ask: async (q) => [...q.options.keys()][0],
        completionOwner: { botId: 'Lead1', hostPart: 'sess-lead1', originalId: 'u-1', current: () => true },
      },
    })
    const done = events.find(e => e.type === 'done')
    const err = events.find(e => e.type === 'error')
    assert.equal(err, undefined, 'Formal MiniMax 0.7.4 turn with verified post-answer progress must NOT emit MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED')
    assert.ok(done && done.reason === 'end_turn', 'Must emit { type: "done", reason: "end_turn" } so delivered checkpoint is committed')
  }

  // Case B: Answer never written to stdin => still FAILS CLOSED with MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED
  {
    const { engine, session, events } = setupMiniMaxDriver({ postText: 'stale text', postTool: false, markWritten: false })
    await engine.prompt(session, [{ type: 'text', text: '19.要自托管' }], {
      miniMaxQuestion: {
        readOnly: false,
        ask: async (q) => [...q.options.keys()][0],
        completionOwner: { botId: 'Lead1', hostPart: 'sess-lead1', originalId: 'u-2', current: () => true },
      },
    })
    const err = events.find(e => e.type === 'error')
    assert.equal(err?.error?.code, 'MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED', 'Unwritten answer must still fail closed')
  }

  // Case C: Answer written, but MiniMax exited with ZERO post-answer tool events and ZERO post-answer text => still FAILS CLOSED
  {
    const { engine, session, events } = setupMiniMaxDriver({ postText: '', postTool: false, markWritten: true })
    await engine.prompt(session, [{ type: 'text', text: '19.要自托管' }], {
      miniMaxQuestion: {
        readOnly: false,
        ask: async (q) => [...q.options.keys()][0],
        completionOwner: { botId: 'Lead1', hostPart: 'sess-lead1', originalId: 'u-3', current: () => true },
      },
    })
    const err = events.find(e => e.type === 'error')
    assert.equal(err?.error?.code, 'MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED', 'Zero post-answer progress must still fail closed')
  }
})

test('v18.18 Gate #4: Cross-audience report_to_user from colleague receipt / background turn projects into human audience & warm Native CLI', async (t) => {
  const humanOpen = Object.freeze({
    id: 'u-human-open',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '跟进状态' }],
  })
  const humanOpenReply = Object.freeze({
    id: 'a-human-open',
    role: 'assistant',
    content: [{ type: 'text', text: '好的，已分派核查。' }],
  })
  const peerReceiptIn = Object.freeze({
    id: 'u-peer-receipt',
    role: 'user',
    source: { kind: 'bot', role: 'reply', exchangeId: 'ex-6c11b841', senderSessionId: 'sess-colleague' },
    content: [{ type: 'text', text: '[Reply from Colleague] JSON schema diff confirmed.' }],
  })
  const peerAssistantToolCall = Object.freeze({
    id: 'a-peer-toolcall',
    role: 'assistant',
    content: [
      { type: 'tool-call', callId: 'call-rep-1', name: 'report_to_user', arguments: JSON.stringify({ message: '修法三选一：A 最小止血 / B 推荐字段拆分 / C 结构化接口根治。你可直接回一个字母。' }) },
    ],
  })
  const reportText = '修法三选一：A 最小止血 / B 推荐字段拆分 / C 结构化接口根治。你可直接回一个字母。'
  const peerToolResultMsg = Object.freeze({
    id: 'tr-user-report-0107',
    role: 'tool',
    toolCallId: 'call-rep-1',
    isError: false,
    content: [{ type: 'text', text: 'Reported to user.' }],
  })
  const peerFinalInternal = Object.freeze({
    id: 'a-peer-pass',
    role: 'assistant',
    content: [{ type: 'text', text: '[PASS]' }],
  })
  const humanChoiceC = Object.freeze({
    id: 'u-human-choice-c',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'C' }],
  })

  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: humanOpen },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: humanOpenReply } },
    { seq: 3, type: 'turn/end', data: { turn: 1 } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', surfaceOp: 'append', data: peerReceiptIn },
    { seq: 6, type: 'assistant/message', surfaceOp: 'append', data: { message: peerAssistantToolCall } },
    { seq: 7, type: 'tool/call', data: { turn: 2, step: 1, callId: 'call-rep-1', name: 'report_to_user', arguments: JSON.stringify({ message: reportText }) } },
    {
      seq: 8,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        message: peerToolResultMsg,
        meta: { dsbotUserReport: { version: 1, audience: 'user', message: reportText } },
      },
    },
    { seq: 9, type: 'assistant/message', surfaceOp: 'append', data: { message: peerFinalInternal } },
    { seq: 10, type: 'turn/end', data: { turn: 2 } },
    { seq: 11, type: 'turn/start', data: { turn: 3 } },
    { seq: 12, type: 'user/message', surfaceOp: 'append', data: humanChoiceC },
  ]

  const fakeSession = {
    id: 'sess-lead-bot',
    surface: { nodes: [1, 2, 5, 6, 8, 9, 12] },
    snapshotEvents: (offset = 0) => events.filter(e => e.seq >= offset),
  }
  const aud = new InferenceAudience(fakeSession, msg => {
    if (msg.source?.kind === 'bot' && msg.source.exchangeId) return 'exchange:' + msg.source.exchangeId
    return 'public'
  })
  aud.update()
  assert.equal(aud.current(1), 'human')
  assert.equal(aud.current(2), 'exchange:ex-6c11b841')
  assert.equal(aud.current(3), 'human')

  const surfaceMessages = [humanOpen, humanOpenReply, peerReceiptIn, peerAssistantToolCall, peerToolResultMsg, peerFinalInternal, humanChoiceC]
  const visibleToHuman = aud.visible(surfaceMessages, 'human', new Map())
  assert.deepEqual(
    visibleToHuman.map(m => ({ id: m.id, role: m.role, text: m.content[0]?.text })),
    [
      { id: 'u-human-open', role: 'user', text: '跟进状态' },
      { id: 'a-human-open', role: 'assistant', text: '好的，已分派核查。' },
      { id: 'user-report:tr-user-report-0107', role: 'assistant', text: reportText },
      { id: 'u-human-choice-c', role: 'user', text: 'C' },
    ],
    'Human audience must receive report_to_user projected as synthetic assistant text without orphan tool blocks or internal colleague messages',
  )
  assert.equal(crossAudienceScheduleReportIds().has('user-report:tr-user-report-0107'), true)

  // Verify warm Native CLI 'human' session bridges the report_to_user bubble right before user's "C" and only once
  const sentPrompts = []
  const persisted = {}
  const adapter = new LocalAgentAdapter({
    rt: { state: { localAgents: { sessions: persisted } } },
    customAgents: () => [{ id: 'agent-mm', name: 'MiniMax', command: 'node', args: [] }],
    spawnEngine: () => ({
      open: async (_key, args) => ({
        acpSessionId: args.resumeId ?? 'mvs_warm_lead_1',
        next: async () => new Promise(() => {}),
      }),
      prompt: async (_session, blocks) => {
        sentPrompts.push(blocks.map(b => b.text).join('\n'))
        return { stopReason: 'end_turn' }
      },
      close: async () => {},
      forget: () => {},
    }),
    record: k => persisted[k],
    saveRecord: (k, v) => { persisted[k] = v },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-v1818-')),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  adapter.sendInput = async (_live, text) => { sentPrompts.push(typeof text === 'string' ? text : JSON.stringify(text)); return false }
  adapter.drain = async function* () { yield { type: 'finish', reason: { kind: 'stop' } } }

  for await (const _ of adapter.stream({
    sessionId: 'sess-lead-bot',
    provider: 'local-acp-agent-mm',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-human-open'] },
    messages: [humanOpen],
  })) {}
  assert.equal(sentPrompts.length, 1)

  for await (const _ of adapter.stream({
    sessionId: 'sess-lead-bot',
    provider: 'local-acp-agent-mm',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-human-choice-c'] },
    messages: visibleToHuman,
  })) {}
  assert.equal(sentPrompts.length, 2)
  assert.match(sentPrompts[1], /修法三选一/, 'Warm native human session must receive intervening report_to_user choices before single-letter reply C')
  assert.match(sentPrompts[1], /\bC\b/, 'User single-letter reply C must follow the bridged report_to_user choices')
})
