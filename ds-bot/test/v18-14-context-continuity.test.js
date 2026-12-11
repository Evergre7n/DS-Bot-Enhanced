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
        'schedule_id_json: "sched-opsbot1-hourly-patrol"',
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
        'schedule_id_json: "sched-opsbot1-hourly-patrol"',
        'occurrence_at: 2026-12-09T20:22:00Z',
        'reminder_prompt_json: "60min patrol"',
      ].join('\n'),
    }],
  }
  assert.equal(scheduleAudienceOf(tick1), 'schedule:task:sched-opsbot1-hourly-patrol')
  assert.equal(scheduleAudienceOf(tick2), 'schedule:task:sched-opsbot1-hourly-patrol')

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
    id: 'sess-opsbot1',
    surface: { nodes: [1, 2, 3, 4, 7, 8, 11] },
    snapshotEvents: (offset = 0) => events.filter(e => e.seq >= offset),
  }
  const aud = new InferenceAudience(fakeSession, msg => {
    if (msg.source?.kind === 'bot' && msg.source.exchangeId) return 'exchange:' + msg.source.exchangeId
    return 'public'
  })
  aud.update()
  assert.equal(aud.current(1), 'schedule:task:sched-opsbot1-hourly-patrol')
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
    sessionId: 'sess-opsbot1',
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
    sessionId: 'sess-opsbot1',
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
    sessionId: 'sess-opsbot1',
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
    engine.openCodeContext = 'sess-opsbot1:queue:human1'
    engine.nativeProjectMeta = { purpose: 'session', hostRoot: engine.minimaxScopeRoot, hostPid: process.pid, hostSessionId: 'sess-opsbot1', contextKey: engine.openCodeContext }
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
        completionOwner: { botId: 'OpsBot1', hostPart: 'sess-opsbot1', originalId: 'u-1', current: () => true },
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
        completionOwner: { botId: 'OpsBot1', hostPart: 'sess-opsbot1', originalId: 'u-2', current: () => true },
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
        completionOwner: { botId: 'OpsBot1', hostPart: 'sess-opsbot1', originalId: 'u-3', current: () => true },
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

test('v18.20 Gate #6: Bidirectional Continuity-of-Soul snapshot reaches warm & cold Native CLI sessions (including unmentioned group colleague posts) and rotates over-budget pooled peer queues', async (t) => {
  const { install: installSoulSync, SOUL_SYNC_SOURCE } = await import('../src/host/soul-sync.js')
  const preStepHandlers = []
  const fakeRt = {
    state: {
      rooms: {
        'room-ops-core': {
          id: 'room-ops-core',
          name: 'Core Ops Room',
          members: ['bot-opsbot1', 'bot-opsbot7'],
          log: [
            { seq: 774, time: 1796840000000, botId: 'bot-opsbot7', who: 'OpsBot7', text: '独审结论：计价包 42 行缓存价全绿放行' },
            { seq: 778, time: 1796840100000, who: 'User', text: '刚才计价包第 20 项按私聊拍板执行了吗？' },
          ],
        },
      },
      soulSync: { toGroup: {}, toOwn: {} },
    },
    ctx: {
      on: (evt, fn) => { if (evt === 'agent/pre-step') preStepHandlers.push(fn) },
    },
    load: async () => {},
    save: async () => {},
    clock: () => '02:35',
    selfOf: sid => (sid === 'sess-opsbot1-own' || sid === 'sess-opsbot1-group' ? 'bot-opsbot1' : undefined),
    botOf: id => (id === 'bot-opsbot1' ? { id: 'bot-opsbot1', name: 'OpsBot1' } : id === 'bot-opsbot7' ? { id: 'bot-opsbot7', name: 'OpsBot7' } : undefined),
    roomOf: id => (id === 'room-ops-core' ? fakeRt.state.rooms['room-ops-core'] : undefined),
    chatOwners: new Map([['sess-opsbot1-own', 'bot-opsbot1']]),
    groupOwners: new Map([['sess-opsbot1-group', { botId: 'bot-opsbot1', roomId: 'room-ops-core' }]]),
    recentOwnChatSince: async () => ({
      latest: { partNumber: 20, seq: 11395 },
      rows: [
        { partNumber: 20, seq: 11392, time: 1796839900000, who: 'user', text: '19.要自托管。20.hy3下架 21.无需补退' },
        { partNumber: 20, seq: 11395, time: 1796839950000, who: 'you', text: '三条都对上了，hy3 下架单已派发网关席' },
      ],
    }),
  }
  installSoulSync(fakeRt)
  assert.equal(preStepHandlers.length, 1)

  // 6a. Group -> Private snapshot includes unmentioned colleague group post (#774 OpsBot7) + user post (#778)
  const dmUserTurn2 = {
    id: 'u-dm-turn-2',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '群里 OpsBot7 刚报的独审结果你看到了吗？' }],
  }
  const dmDecision = await preStepHandlers[0](
    { agent: { id: 'sess-opsbot1-own' }, turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [dmUserTurn2] }),
  )
  assert.equal(dmDecision.messages.length, 2)
  assert.equal(dmDecision.messages[0].source?.kind, SOUL_SYNC_SOURCE)
  assert.match(dmDecision.messages[0].content[0].text, /OpsBot7: 独审结论：计价包 42 行缓存价全绿放行/)

  // 6b. Private -> Group snapshot includes private user/Bot messages
  const groupTurn2 = {
    id: 'u-grp-turn-2',
    role: 'user',
    source: { kind: 'bot', roomId: 'room-ops-core', role: 'group' },
    content: [{ type: 'text', text: '[Group chat "Core Ops Room"] User: 刚才计价包第 20 项按私聊拍板执行了吗？' }],
  }
  const grpDecision = await preStepHandlers[0](
    { agent: { id: 'sess-opsbot1-group' }, turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [groupTurn2] }),
  )
  assert.equal(grpDecision.messages.length, 2)
  assert.equal(grpDecision.messages[0].source?.kind, SOUL_SYNC_SOURCE)
  assert.match(grpDecision.messages[0].content[0].text, /20\.hy3下架/)

  // 6c. Warm Native CLI session MUST deliver the prepended ds-bot-soul-sync snapshot at index (start - 1) and NOT re-send on turn 3!
  const sentPrompts = []
  const openedResumeIds = []
  const persisted = {}
  const adapter = new LocalAgentAdapter({
    rt: { state: { localAgents: { sessions: persisted } } },
    customAgents: () => [{ id: 'agent-mm', name: 'MiniMax', command: 'node', args: [] }],
    spawnEngine: () => ({
      open: async (_key, args) => {
        openedResumeIds.push(args.resumeId)
        return {
          acpSessionId: args.resumeId ?? `mvs_fresh_${openedResumeIds.length}`,
          next: async () => new Promise(() => {}),
        }
      },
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
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-v1820-')),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  adapter.sendInput = async (_live, text) => { sentPrompts.push(typeof text === 'string' ? text : JSON.stringify(text)); return false }
  adapter.drain = async function* () { yield { type: 'finish', reason: { kind: 'stop' } } }

  const dmTurn1 = { id: 'u-dm-turn-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮私聊暖机' }] }
  const dmAsst1 = { id: 'a-dm-turn-1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '收到' }] }
  for await (const _ of adapter.stream({
    sessionId: 'sess-opsbot1-own',
    provider: 'local-acp-agent-mm',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-dm-turn-1'] },
    messages: [dmTurn1],
  })) {}
  assert.equal(sentPrompts.length, 1)

  // Turn 2 on warm CLI: snapshotMsg is at index 2 (start - 1), dmUserTurn2 is at index 3 (start)
  for await (const _ of adapter.stream({
    sessionId: 'sess-opsbot1-own',
    provider: 'local-acp-agent-mm',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-dm-turn-2'] },
    messages: [dmTurn1, dmAsst1, dmDecision.messages[0], dmUserTurn2],
  })) {}
  assert.equal(sentPrompts.length, 2)
  assert.match(sentPrompts[1], /Continuity of Soul · Shared context from your group chats/, 'Warm Native CLI must receive Continuity of Soul snapshot prepended before admitted user input')
  assert.match(sentPrompts[1], /OpsBot7: 独审结论：计价包 42 行缓存价全绿放行/)
  assert.match(sentPrompts[1], /群里 OpsBot7 刚报的独审结果你看到了吗/)

  // Turn 3 without new soul-sync must NOT re-send Turn 2's snapshot
  const dmAsst2 = { id: 'a-dm-turn-2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '看到了，42行全绿' }] }
  const dmTurn3 = { id: 'u-dm-turn-3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '好，继续' }] }
  for await (const _ of adapter.stream({
    sessionId: 'sess-opsbot1-own',
    provider: 'local-acp-agent-mm',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'human',
    schedulerLane: 'public',
    nativeDelivery: { admittedIds: ['u-dm-turn-3'] },
    messages: [dmTurn1, dmAsst1, dmDecision.messages[0], dmUserTurn2, dmAsst2, dmTurn3],
  })) {}
  assert.equal(sentPrompts.length, 3)
  assert.doesNotMatch(sentPrompts[2], /独审结论：计价包 42 行缓存价全绿放行/, 'Prior turn soul-sync snapshot must not be re-sent once handed advances')

  // 6d. Pooled peer-requests queue over 85% context window rotates cleanly to a fresh cliSessionId
  const overBudgetKey = 'sess-peer-target:queue:peer-requests-deadbeef'
  persisted[overBudgetKey] = {
    route: 'local-acp-agent-mm',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    cliSessionId: 'mvs_bloated_560k',
    handedId: 'u-old-peer',
    schedulerAudience: 'exchange:ex-old-1',
    pooledPeerReceipts: true,
    context: { used: 560_523, size: 200_000 },
  }
  const peerMsg = {
    id: 'u-new-peer',
    role: 'user',
    source: { kind: 'bot', role: 'request', exchangeId: 'ex-new-1', senderSessionId: 'sess-sender' },
    content: [{ type: 'text', text: '[Message from GPT0] 查一下状态' }],
  }
  for await (const _ of adapter.stream({
    sessionId: 'sess-peer-target',
    provider: 'local-acp-agent-mm',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerContext: overBudgetKey,
    schedulerAudience: 'exchange:ex-new-1',
    schedulerLane: 'exchange:ex-new-1',
    nativeDelivery: { admittedIds: ['u-new-peer'] },
    messages: [peerMsg],
  })) {}
  assert.equal(openedResumeIds.at(-1), undefined, 'Over-budget pooled peer queue must rotate to a fresh cliSessionId instead of resuming bloated 560k session')
})

test('v18.21 Gate #7: pendingPeersOf & noteWorkProgressSent identify remaining open sub-works (excluding current replyTo) and deduplicate interim progress updates', async () => {
  const { install: installHandoffs } = await import('../src/host/handoffs.js')
  const fakeRt = {
    home: mkdtempSync(join(tmpdir(), 'dsb-v1821-')),
    state: {
      bots: {
        'b-opsbot1': { id: 'b-opsbot1', name: 'OpsBot1', sessionId: 's-opsbot1' },
        'b-opsbot2': { id: 'b-opsbot2', name: 'OpsBot2', sessionId: 's-opsbot2' },
        'b-chief': { id: 'b-chief', name: 'Chief', sessionId: 's-chief' },
        'b-opsbot4': { id: 'b-opsbot4', name: 'OpsBot4', sessionId: 's-opsbot4' },
      },
      works: {},
    },
    live: new Map(),
    groupOwners: new Map(),
    readOnly: () => undefined,
    save: async () => {},
    botOf: id => fakeRt.state.bots[id],
    chatOf: id => fakeRt.state.bots[id]?.sessionId,
  }
  installHandoffs(fakeRt)
  fakeRt.openWork('w-parent', { from: 'b-opsbot2', to: 'b-opsbot1', summary: 'P1 crosscheck' })
  fakeRt.openWork('w-child-chief', { from: 'b-opsbot1', to: 'b-chief', parent: 'w-parent', summary: 'TTFB check' })
  fakeRt.openWork('w-child-opsbot4', { from: 'b-opsbot1', to: 'b-opsbot4', parent: 'w-parent', summary: 'SSH 2222 check' })

  assert.deepEqual(fakeRt.pendingPeersOf('w-parent', 'w-child-chief'), ['OpsBot4'])
  assert.deepEqual(fakeRt.pendingPeersOf('w-parent'), ['Chief', 'OpsBot4'])

  const interimReport = '【OpsBot1 → OpsBot2｜批B2.0 P1 第 7 条收口：Chief 跨部门只读协查结果】近 1h 130 步零失败'
  assert.equal(fakeRt.noteWorkProgressSent('w-parent', interimReport), true)
  assert.equal(fakeRt.noteWorkProgressSent('w-parent', interimReport), false, 'Duplicate interim progress text must not be sent twice')
  assert.equal(fakeRt.noteWorkProgressSent('w-parent', interimReport + '（补充新证据）'), true)
})

test('v18.22 Gate #8: All Local CLI Harnesses bridge built-in browser_* + computer_handoff + CUA tools cleanly, Antigravity stays <17.5KB/<19KB with zero core drops, Cursor workspace-write allows browser_*/computer_handoff, and IsolatedBot6 read-only remains 100% isolated', async () => {
  const { install: installLocalAgents } = await import('../src/host/local-agents/index.js')
  const { compactToolsForAntigravity, flattenSchema } = await import('../src/host/local-agents/mcp.js')
  const { cursorAllowsHostTool, verifyCursorHook } = await import('../src/host/local-agents/cursor-policy.js')
  const { toolDefs: browserRefsDefs } = await import('../src/host/browser/refs.js')
  const { TEAM_TOOLS } = await import('../src/host/constants.js')

  // 8a. Cursor policy allows all 12 browser_* + computer_handoff in workspace-write & danger-full-access, refuses in read-only
  for (const bTool of [...browserRefsDefs.map(t => t.name), 'computer_handoff']) {
    assert.equal(cursorAllowsHostTool('workspace-write', `mcp__dsbot__${bTool}`), true, `Cursor workspace-write must allow ${bTool}`)
    assert.equal(cursorAllowsHostTool('danger-full-access', `mcp__dsbot__${bTool}`), true, `Cursor danger-full-access must allow ${bTool}`)
    assert.equal(cursorAllowsHostTool('read-only', `mcp__dsbot__${bTool}`), false, `Cursor read-only must block ${bTool}`)
  }
  if (process.platform === 'win32' && process.env.DSBOT_LOCAL_HARNESS_ROOT) {
    assert.doesNotThrow(() => verifyCursorHook(process.env.DSBOT_LOCAL_HARNESS_ROOT), 'Registered Cursor hook SHA verification must pass with updated cursor-policy.mjs')
  }

  // 8b. Install local-agents with realistic bots across Antigravity (Chief background, AGY0 off), MiniMax (OpsBot5 background), Codex (GPT0 background, IsolatedBot6 read-only), ZCode (OpsBot4 background), Cursor, OpenCode
  let capturedAdapterOptions
  const teamTools = [
    ...TEAM_TOOLS.map(name => ({ name, description: `Team tool ${name}`, parameters: { type: 'object', properties: { q: { type: 'string' } } } })),
    ...browserRefsDefs.map(def => ({ name: def.name, description: def.description, parameters: def.parameters })),
  ]
  const allRuntimeTools = [
    ...teamTools,
    { name: 'computer_handoff', description: 'Hand desktop app control to user', parameters: { type: 'object', properties: { reason: { type: 'string' } } } },
    { name: 'cua_driver_native__list_windows', description: 'List desktop windows', parameters: { type: 'object', properties: {} } },
    { name: 'cua_driver_native__launch_app', description: 'Launch desktop app', parameters: { type: 'object', properties: { app: { type: 'string' } } } },
    { name: 'mcp__playwright__browser_navigate', description: 'Headless Edge navigate', parameters: { type: 'object', properties: { url: { type: 'string' } } } },
  ]
  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', permission: 'danger-full-access', computer: { level: 'background' } },
    agy0: { id: 'agy0', name: 'AGY0', sessionId: 'sess-agy0', permission: 'danger-full-access', computer: { level: 'off' } },
    opsbot5: { id: 'opsbot5', name: 'OpsBot5', sessionId: 'sess-opsbot5', permission: 'danger-full-access', computer: { level: 'background' } },
    opsbot4: { id: 'opsbot4', name: 'OpsBot4', sessionId: 'sess-opsbot4', permission: 'danger-full-access', computer: { level: 'background' } },
    gpt0: { id: 'gpt0', name: 'GPT0', sessionId: 'sess-gpt0', permission: 'danger-full-access', computer: { level: 'background' } },
    isolatedbot6: { id: 'isolatedbot6', name: 'IsolatedBot6', sessionId: 'sess-isolatedbot6', permission: 'read-only', computer: { level: 'off' } },
  }
  const sidToBot = Object.fromEntries(Object.values(bots).map(b => [b.sessionId, b.id]))
  const llmStub = {
    registerAdapter: (_routes, adp) => {
      capturedAdapterOptions = adp
      return Object.assign(() => {}, { replace: () => {} })
    },
  }
  const fakeRt = {
    home: mkdtempSync(join(tmpdir(), 'dsb-v1822-')),
    ctx: {
      effect: () => {},
      on: () => () => {},
      llm: llmStub,
      get: name => (name === 'llm' ? llmStub : undefined),
    },
    state: {
      bots,
      rooms: {},
      mainBotIds: ['chief'],
      connectors: { mail: { accounts: { m1: {} } } },
      localAgents: {
        custom: [
          { id: 'minimax1', name: 'MiniMax Code', command: 'node', args: [] },
          { id: 'zcode1', name: 'ZCode', command: 'node', args: [] },
        ],
        sessions: {},
      },
    },
    teamTools,
    groupOwners: new Map(),
    taskOwners: new Map(),
    selfOf: sid => sidToBot[sid],
    botOf: id => bots[id],
    roomOf: () => undefined,
    isMain: id => id === 'chief',
    isBotSession: sid => Boolean(sidToBot[sid]),
    computerEnabled: () => true,
    computerStatus: () => ({ state: 'ready' }),
    computerLevelOf: bot => bot?.computer?.level ?? 'off',
    connectorOffFor: botId => (botId === 'isolatedbot6' ? ['mcp__playwright__'] : []),
    connectorsInternals: {
      mounts: new Map([['playwright', { fiber: {} }]]),
      statuses: new Map(),
    },
    permissionCatalog: () => ({ defaultPreset: 'workspace-write' }),
    save: async () => {},
    load: async () => {},
    warn: () => {},
  }
  installLocalAgents(fakeRt)
  const toolsFor = capturedAdapterOptions?.deps?.toolsFor ?? capturedAdapterOptions?.toolsFor
  assert.ok(toolsFor, 'LocalAgentAdapter toolsFor must be registered')

  // Verify Chief (Antigravity + computer.level=background, computerLevel=undefined!) receives all 12 browser_* + read_browser + computer_handoff + CUA tools!
  const chiefTools = toolsFor({ sessionId: 'sess-chief', provider: 'local-antigravity', tools: allRuntimeTools })
  const chiefNames = new Set(chiefTools.map(t => t.name))
  for (const req of ['message_bot', 'post_to_group', 'report_to_user', 'read_browser', 'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_handoff', 'browser_resume', 'computer_handoff', 'cua_driver_native__list_windows', 'cua_driver_native__launch_app']) {
    assert.equal(chiefNames.has(req), true, `Chief (Antigravity) must receive ${req}`)
  }
  const chiefCompacted = compactToolsForAntigravity(chiefTools.map(t => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: flattenSchema(t.parameters ?? { type: 'object', properties: {} }),
  })))
  const chiefBytes = Buffer.byteLength(JSON.stringify(chiefCompacted), 'utf8')
  assert.ok(chiefBytes <= 19_000, `Chief compacted tools (${chiefBytes} B) must stay within 19,000 B guard`)
  assert.equal(chiefCompacted.some(t => t.name === 'browser_handoff'), true)
  assert.equal(chiefCompacted.some(t => t.name === 'computer_handoff'), true)

  // Verify AGY0 (Antigravity + computer.level=off) receives all 12 browser_* + headless mcp__playwright__* and NO CUA tools
  const agy0Names = new Set(toolsFor({ sessionId: 'sess-agy0', provider: 'local-antigravity', tools: allRuntimeTools }).map(t => t.name))
  assert.equal(agy0Names.has('browser_open'), true)
  assert.equal(agy0Names.has('browser_handoff'), true)
  assert.equal(agy0Names.has('mcp__playwright__browser_navigate'), true)
  assert.equal(agy0Names.has('computer_handoff'), false)
  assert.equal(agy0Names.has('cua_driver_native__launch_app'), false)

  // Verify MiniMax (OpsBot5), ZCode (OpsBot4), Codex (GPT0), Cursor, OpenCode all receive browser_open + browser_handoff + computer_handoff + CUA + mcp__playwright__*
  for (const [sid, route] of [
    ['sess-opsbot5', 'local-acp-agent-minimax1'],
    ['sess-opsbot4', 'local-acp-agent-zcode1'],
    ['sess-gpt0', 'local-codex-cli'],
    ['sess-gpt0', 'local-cursor-cli'],
    ['sess-gpt0', 'local-opencode'],
  ]) {
    const tset = new Set(toolsFor({ sessionId: sid, provider: route, tools: allRuntimeTools }).map(t => t.name))
    for (const req of ['browser_open', 'browser_handoff', 'browser_resume', 'computer_handoff', 'cua_driver_native__launch_app', 'mcp__playwright__browser_navigate']) {
      assert.equal(tset.has(req), true, `Route ${route} (${sid}) must receive ${req}`)
    }
  }

  // Verify IsolatedBot6 (read-only external seat) receives ZERO browser_*, ZERO read_browser, ZERO computer_handoff, ZERO CUA, ZERO playwright!
  const isolatedbot6Names = new Set(toolsFor({ sessionId: 'sess-isolatedbot6', provider: 'local-codex-cli', tools: allRuntimeTools }).map(t => t.name))
  for (const forbidden of ['read_browser', 'browser_open', 'browser_snapshot', 'browser_handoff', 'computer_handoff', 'cua_driver_native__list_windows', 'mcp__playwright__browser_navigate']) {
    assert.equal(isolatedbot6Names.has(forbidden), false, `IsolatedBot6 (read-only isolated external seat) must NEVER receive ${forbidden}`)
  }
})

test('v18.22 Gate #9: Zero-window synchronous pre-load route registration eliminates NO_ADAPTER on boot/hot-reload across all Harnesses, and turn-yielding preserves nativeReceiptOrigin durable routing under steer/cut & hot-reload', async () => {
  const { writeFileSync } = await import('node:fs')
  const { install: installLocalAgents } = await import('../src/host/local-agents/index.js')
  const { install: installTurns } = await import('../src/host/turns.js')

  // 9a. Simulate cold boot / Cordis hot-reload BEFORE async rt.load() resolves (state.bots={} and state.localAgents=undefined in memory, while state.json exists on disk)
  const homeDir = mkdtempSync(join(tmpdir(), 'dsb-v1822-boot-'))
  writeFileSync(join(homeDir, 'state.json'), JSON.stringify({
    bots: {
      m1: { id: 'm1', name: 'OpsBot1', model: 'local-acp-agent-minimax1/m:minimax:MiniMax-M4:v:thinking' },
      m4: { id: 'm4', name: 'OpsBot4', model: 'local-acp-agent-zcode1/builtin:bigmodel-coding-plan\\GLM-5.4' },
      g0: { id: 'g0', name: 'GPT0', model: 'local-codex-cli/gpt-6.1-terra' },
      c0: { id: 'c0', name: 'Chief', model: 'local-antigravity/gemini-4-neon' },
    },
    localAgents: {
      custom: [
        { id: 'agent-minimax1', name: 'MiniMax Code', command: 'node', args: [] },
        { id: 'agent-zcode1', name: 'ZCode', command: 'node', args: [] },
      ],
      sessions: {},
    },
  }), 'utf8')

  let syncRegisteredRoutes = []
  let registeredAdapter
  let resolveLoad
  const loadPromise = new Promise((r) => { resolveLoad = r })
  const llmService = {
    registerAdapter: (routes, adp) => {
      syncRegisteredRoutes = [...routes]
      registeredAdapter = adp
      return Object.assign(() => {}, { replace: next => { syncRegisteredRoutes = [...next] } })
    },
  }
  const bootRt = {
    home: homeDir,
    ctx: {
      effect: () => {},
      on: () => () => {},
      llm: llmService,
      get: name => (name === 'llm' ? llmService : undefined),
    },
    state: {}, // Empty pre-load state!
    teamTools: [],
    groupOwners: new Map(),
    taskOwners: new Map(),
    selfOf: () => undefined,
    botOf: () => undefined,
    load: () => loadPromise,
    save: async () => {},
    warn: () => {},
  }
  installLocalAgents(bootRt)
  // IMMEDIATELY (t = 0.000 ms, before loadPromise resolves!), all custom & used routes MUST already be registered!
  for (const expectedRoute of ['local-acp-agent-minimax1', 'local-acp-agent-zcode1', 'local-codex-cli', 'local-antigravity']) {
    assert.equal(syncRegisteredRoutes.includes(expectedRoute), true, `Route ${expectedRoute} must be registered synchronously at t=0ms before rt.load() resolves`)
  }
  assert.equal(registeredAdapter.providerInfo('local-acp-agent-minimax1').name, 'MiniMax Code')
  resolveLoad()

  // 9b. Verify turns.js agent/turn-yielding ALWAYS returns { protocol: 1, routing } when nativeReceiptOrigin is present, even if entry.cut !== undefined, entry.switched === true, or live map lost entry during hot-reload!
  const listeners = new Map()
  const liveMap = new Map()
  const turnsRt = {
    home: homeDir,
    ctx: {
      effect: () => {},
      on: (evt, fn) => { listeners.set(evt, fn); return () => {} },
      get: () => undefined,
    },
    state: { bots: { m1: { id: 'm1', name: 'OpsBot1', sessionId: 'sess-m1' } }, rooms: {}, works: {}, questions: {}, views: {} },
    live: liveMap,
    chatOwners: new Map([['sess-m1', 'm1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    isBotSession: sid => sid === 'sess-m1',
    roomOf: () => undefined,
    agentOf: () => undefined,
    selfOf: sid => (sid === 'sess-m1' ? 'm1' : undefined),
    botOf: id => (id === 'm1' ? { id: 'm1', name: 'OpsBot1', sessionId: 'sess-m1' } : undefined),
    nativeQueueContext: (id, _prov, lane) => `${id}:queue:${lane}`,
    save: async () => {},
    load: async () => {},
    warn: () => {},
  }
  installTurns(turnsRt)
  const onYielding = listeners.get('agent/turn-yielding')
  assert.ok(onYielding, 'agent/turn-yielding listener must be registered')

  // Case 1: Mid-turn steer/cut set entry.cut = 'steer' AND entry.switched = true -> ordinary yield returns undefined, BUT nativeReceiptOrigin MUST still return { protocol: 1, routing }!
  liveMap.set('sess-m1', { turn: 515, originTurn: 515, cut: 'ds-bot/steer', switched: true, toolCount: 4 })
  const normalYield = onYielding({ agent: { session: { id: 'sess-m1' } }, turn: 515, step: 1, lane: 'public' }, () => undefined)
  assert.equal(normalYield, undefined, 'Ordinary step yield must still decline when entry.cut is set')
  const receiptYieldOnCut = onYielding({ agent: { session: { id: 'sess-m1' }, model: { current: () => ({ provider: 'local-acp-agent-minimax1' }) } }, turn: 515, step: 1, lane: 'public', nativeReceiptOrigin: 515 }, () => undefined)
  assert.equal(receiptYieldOnCut?.protocol, 1, 'nativeReceiptOrigin must succeed even when entry.cut/switched is set')
  assert.equal(receiptYieldOnCut?.routing?.originTurn, 515)

  // Case 2: Hot-reload cleared liveMap ('sess-m1' missing from liveMap) -> nativeReceiptOrigin===turn on valid Bot session still synthesizes { protocol: 1, routing }!
  liveMap.clear()
  const receiptYieldAfterReload = onYielding({ agent: { session: { id: 'sess-m1' }, model: { current: () => ({ provider: 'local-acp-agent-minimax1' }) } }, turn: 515, step: 1, lane: 'public', nativeReceiptOrigin: 515 }, () => undefined)
  assert.equal(receiptYieldAfterReload?.protocol, 1, 'nativeReceiptOrigin must succeed even if liveMap entry was lost across hot-reload')
  assert.equal(receiptYieldAfterReload?.routing?.originTurn, 515)
})
