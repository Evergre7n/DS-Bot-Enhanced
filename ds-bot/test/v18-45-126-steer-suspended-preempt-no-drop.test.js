import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

function makeBaseAdapter() {
  const saved = new Map()
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    record: k => saved.get(k),
    saveRecord: (k, v) => saved.set(k, v),
    flushRecords: async () => {},
    presetFor: () => 'danger-full-access',
    cwdFor: async () => process.cwd(),
    toolsFor: () => [{ name: 'task_board' }, { name: 'ask_user' }],
    rt: {
      noteLocalAgentEvent: () => {},
      chatOwners: new Map([['sess-m1', 'bot-m1']]),
      groupOwners: new Map(),
      chatOf: () => 'sess-m1',
      selfOf: () => 'bot-m1',
      botOf: () => ({}),
    },
  })
  adapter.ensureMcp = async (live) => {
    live.mcp ??= { url: 'http://127.0.0.1:1/mcp', token: 'tok', calls: new Map(), close() {}, failAll() {} }
    return live.mcp
  }
  adapter.recordNativeToolOutcome = async () => {}
  adapter.stageNativeDelivery = async () => undefined
  return { adapter, saved }
}

function attachPushNext(live) {
  live.events ??= []
  live.waiters ??= []
  live.push = (event) => {
    const waiter = live.waiters.shift()
    if (waiter !== undefined) waiter(event)
    else live.events.push(event)
  }
  live.next = (signal) => {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    if (live.events.length > 0) return Promise.resolve(live.events.shift())
    return new Promise((resolve, reject) => {
      const waiter = (event) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(event)
      }
      const onAbort = () => {
        const at = live.waiters.indexOf(waiter)
        if (at !== -1) live.waiters.splice(at, 1)
        signal?.removeEventListener('abort', onAbort)
        reject(signal.reason ?? new Error('aborted'))
      }
      live.waiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  return live
}

test('Antigravity suspended turn aborted by STEER_CUT settles TURN_ABORTED_BY_USER and never drops or feeds user message to task_board', async (t) => {
  const { adapter } = makeBaseAdapter()
  t.after(() => adapter.dispose())

  const resolvedOrphans = []
  const promptCalls = []
  const ctxKey = 'sess-m1:queue:main'
  const engineSession = {
    acpSessionId: 'agy-conv-1',
    promptPending: true,
    activeToolAudit: { stopped: true, hostCalls: 2 },
    dead: false,
  }
  const live = attachPushNext({
    sessionId: 'sess-m1',
    contextKey: ctxKey,
    route: 'local-antigravity',
    spec: { kind: 'acp', nativeAntigravity: true },
    model: 'gemini-4-neon',
    preset: 'danger-full-access',
    cursorToolNames: adapter.cursorToolNames({ sessionId: 'sess-m1' }),
    cliSessionId: 'agy-conv-1',
    cwd: process.cwd(),
    schedulerAudience: 'human',
    schedulerLane: 'public',
    handed: 'peer-msg-1063',
    admittedInputId: 'peer-msg-1063',
    inputTurnId: 50,
    promptInFlight: 1,
    state: 'suspended',
    parked: false,
    dead: false,
    started: true,
    queue: [],
    pending: new Map([
      ['dsbot-tb-1', { name: 'task_board', resolve: res => resolvedOrphans.push(['tb-1', res]) }],
      ['dsbot-tb-2', { name: 'task_board', resolve: res => resolvedOrphans.push(['tb-2', res]) }],
    ]),
    nativePermissionResult: { originalInputId: 'peer-msg-1063', inputTurnId: 50, sessionId: 'sess-m1', contextKey: ctxKey },
    engine: {
      cancel: () => {},
      prompt: async (_sess, blocks, opts) => {
        promptCalls.push({ turnId: opts.turnId, text: blocks.map(b => b.text).join('') })
        queueMicrotask(() => {
          live.push({ type: 'text', turnId: opts.turnId, text: '收到，已针对审片体积限制给出零代理消耗方案。' })
          live.push({ type: 'done', turnId: opts.turnId, reason: 'end_turn' })
        })
      },
    },
    engineSession,
  })
  adapter.live.set(ctxKey, live)

  // 复现真实生产竞态：旧 turn=1063 在 50ms 后完成 nativeStatusOutput.finish() 并推送延迟 TURN_ABORTED_BY_USER
  setTimeout(() => {
    engineSession.promptPending = false
    engineSession.activeToolAudit = undefined
    live.promptInFlight = 0
    live.push({
      type: 'error',
      turnId: 50,
      error: Object.assign(new Error('The turn was aborted by user or host stop.'), { code: 'TURN_ABORTED_BY_USER' }),
    })
  }, 50)

  const userMsg = {
    id: 'user-msg-1064',
    role: 'user',
    source: { kind: 'user', steered: true },
    content: [{ type: 'text', text: '审片体积限制会影响项目质量和效率，有没有杜绝代理流量巨额消耗同时不限制体积的方法' }],
  }
  const chunks = []
  for await (const chunk of adapter.stream({
    sessionId: 'sess-m1',
    provider: 'local-antigravity',
    model: 'gemini-4-neon',
    schedulerContext: ctxKey,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    signal: new AbortController().signal,
    nativeDelivery: { admittedIds: [userMsg.id] },
    messages: [{ id: 'peer-msg-1063', role: 'user', source: { kind: 'bot', role: 'reply' }, content: [{ type: 'text', text: 'old peer' }] }, userMsg],
  })) {
    chunks.push(chunk)
  }

  // 1) 两个孤儿 task_board 调用被标错清理，绝不能把用户原文当 tool 返回值塞给它们
  assert.equal(resolvedOrphans.length, 2)
  for (const [, res] of resolvedOrphans) {
    assert.equal(res.isError, true)
    assert.doesNotMatch(res.text, /审片体积限制/)
  }
  // 2) 用户新消息被真实送入引擎，且拿到新的 inputTurnId=51
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].turnId, 51)
  assert.match(promptCalls[0].text, /审片体积限制会影响项目质量和效率/)
  // 3) 产出完整回复，没有误抛 TURN_ABORTED_BY_USER
  const textOut = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(textOut, /零代理消耗方案/)
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
})

test('Antigravity suspended turn that already finished cancelling before next turn enters liveFor still delivers user message', async (t) => {
  const { adapter } = makeBaseAdapter()
  t.after(() => adapter.dispose())

  const resolvedOrphans = []
  const promptCalls = []
  const ctxKey = 'sess-m1:queue:main'
  const live = attachPushNext({
    sessionId: 'sess-m1',
    contextKey: ctxKey,
    route: 'local-antigravity',
    spec: { kind: 'acp', nativeAntigravity: true },
    model: 'gemini-4-neon',
    preset: 'danger-full-access',
    cursorToolNames: adapter.cursorToolNames({ sessionId: 'sess-m1' }),
    cliSessionId: 'agy-conv-2',
    cwd: process.cwd(),
    schedulerAudience: 'human',
    schedulerLane: 'public',
    handed: 'peer-msg-2001',
    admittedInputId: 'peer-msg-2001',
    inputTurnId: 60,
    promptInFlight: 0,
    state: 'suspended',
    parked: false,
    dead: false,
    started: true,
    queue: [],
    events: [{
      type: 'error',
      turnId: 60,
      error: Object.assign(new Error('The turn was aborted by user or host stop.'), { code: 'TURN_ABORTED_BY_USER' }),
    }],
    pending: new Map([
      ['dsbot-tb-fast', { name: 'task_board', resolve: res => resolvedOrphans.push(res) }],
    ]),
    nativePermissionResult: { originalInputId: 'peer-msg-2001', inputTurnId: 60, sessionId: 'sess-m1', contextKey: ctxKey },
    engine: {
      cancel: () => {},
      prompt: async (_sess, blocks, opts) => {
        promptCalls.push({ turnId: opts.turnId, text: blocks.map(b => b.text).join('') })
        queueMicrotask(() => {
          live.push({ type: 'text', turnId: opts.turnId, text: 'fast-finish-recovered' })
          live.push({ type: 'done', turnId: opts.turnId, reason: 'end_turn' })
        })
      },
    },
    engineSession: { acpSessionId: 'agy-conv-2', promptPending: false, activeToolAudit: undefined, dead: false },
  })
  adapter.live.set(ctxKey, live)

  const userMsg = {
    id: 'user-msg-2002',
    role: 'user',
    source: { kind: 'user', steered: true },
    content: [{ type: 'text', text: '快结束竞态下的新用户消息' }],
  }
  const chunks = []
  for await (const chunk of adapter.stream({
    sessionId: 'sess-m1',
    provider: 'local-antigravity',
    model: 'gemini-4-neon',
    schedulerContext: ctxKey,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    signal: new AbortController().signal,
    nativeDelivery: { admittedIds: [userMsg.id] },
    messages: [{ id: 'peer-msg-2001', role: 'user', source: { kind: 'bot', role: 'reply' }, content: [{ type: 'text', text: 'old' }] }, userMsg],
  })) {
    chunks.push(chunk)
  }

  assert.equal(resolvedOrphans.length, 1)
  assert.equal(resolvedOrphans[0].isError, true)
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].turnId, 61)
  assert.match(promptCalls[0].text, /快结束竞态下的新用户消息/)
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'fast-finish-recovered')
})

test('Non-Antigravity ACP suspended on task_board preempts cleanly without swallowing user message and resumes on cancel error', async (t) => {
  const { adapter } = makeBaseAdapter()
  t.after(() => adapter.dispose())

  const resolvedOrphans = []
  const promptCalls = []
  let cancelCalls = 0
  const ctxKey = 'sess-m1:queue:main'
  const engineSession = { acpSessionId: 'zcode-conv-1', promptPending: true, dead: false }
  const live = attachPushNext({
    sessionId: 'sess-m1',
    contextKey: ctxKey,
    route: 'local-acp-agent-zcode1',
    spec: { kind: 'acp', nativeZcode: true },
    model: 'step-5',
    preset: 'danger-full-access',
    cliSessionId: 'zcode-conv-1',
    cwd: process.cwd(),
    schedulerAudience: 'human',
    schedulerLane: 'public',
    handed: 'peer-msg-3001',
    admittedInputId: 'peer-msg-3001',
    promptInFlight: 1,
    state: 'suspended',
    parked: false,
    dead: false,
    started: true,
    queue: [],
    pending: new Map([
      ['dsbot-tb-z1', { name: 'task_board', resolve: res => resolvedOrphans.push(res) }],
    ]),
    nativePermissionResult: { originalInputId: 'peer-msg-3001', sessionId: 'sess-m1', contextKey: ctxKey },
    engine: {
      cancel: () => {
        cancelCalls += 1
        setTimeout(() => {
          engineSession.promptPending = false
          live.promptInFlight = 0
          live.push({
            type: 'error',
            error: Object.assign(new Error('The turn was aborted by user or host stop.'), { code: 'TURN_ABORTED_BY_USER' }),
          })
        }, 25)
      },
      prompt: async (_sess, blocks) => {
        promptCalls.push(blocks.map(b => b.text).join(''))
        queueMicrotask(() => {
          live.push({ type: 'text', text: 'zcode-preempt-ok' })
          live.push({ type: 'done', reason: 'end_turn' })
        })
      },
    },
    engineSession,
  })
  adapter.live.set(ctxKey, live)

  const userMsg = {
    id: 'user-msg-3002',
    role: 'user',
    source: { kind: 'user', steered: true },
    content: [{ type: 'text', text: 'ZCode 挂起态抢占新消息' }],
  }
  const chunks = []
  for await (const chunk of adapter.stream({
    sessionId: 'sess-m1',
    provider: 'local-acp-agent-zcode1',
    model: 'step-5',
    schedulerContext: ctxKey,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    signal: new AbortController().signal,
    nativeDelivery: { admittedIds: [userMsg.id] },
    messages: [{ id: 'peer-msg-3001', role: 'user', source: { kind: 'bot', role: 'reply' }, content: [{ type: 'text', text: 'old' }] }, userMsg],
  })) {
    chunks.push(chunk)
  }

  assert.equal(cancelCalls, 1)
  assert.equal(resolvedOrphans.length, 1)
  assert.equal(resolvedOrphans[0].isError, true)
  assert.equal(promptCalls.length, 1)
  assert.match(promptCalls[0], /ZCode 挂起态抢占新消息/)
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'zcode-preempt-ok')
})

test('Positive control: active ask_user card still receives user text answer normally', async (t) => {
  const { adapter } = makeBaseAdapter()
  t.after(() => adapter.dispose())

  const answered = []
  const ctxKey = 'sess-m1:queue:main'
  const engineSession = { acpSessionId: 'agy-conv-ask', promptPending: true, activeToolAudit: { stopped: false }, dead: false }
  const live = attachPushNext({
    sessionId: 'sess-m1',
    contextKey: ctxKey,
    route: 'local-antigravity',
    spec: { kind: 'acp', nativeAntigravity: true },
    model: 'gemini-4-neon',
    preset: 'danger-full-access',
    cliSessionId: 'agy-conv-ask',
    cwd: process.cwd(),
    schedulerAudience: 'human',
    schedulerLane: 'public',
    handed: 'user-msg-4001',
    admittedInputId: 'user-msg-4001',
    inputTurnId: 70,
    promptInFlight: 1,
    state: 'suspended',
    parked: false,
    dead: false,
    started: true,
    queue: [],
    pending: new Map([
      ['dsbot-ask-1', {
        name: 'ask_user',
        resolve: res => {
          answered.push(res)
          queueMicrotask(() => {
            live.push({ type: 'text', turnId: 70, text: 'ask-user-answered-ok' })
            live.push({ type: 'done', turnId: 70, reason: 'end_turn' })
          })
        },
      }],
    ]),
    nativePermissionResult: { originalInputId: 'user-msg-4001', inputTurnId: 70, sessionId: 'sess-m1', contextKey: ctxKey },
    engine: { cancel: () => {}, prompt: async () => { throw new Error('should not start a new prompt for ask_user answer') } },
    engineSession,
  })
  adapter.live.set(ctxKey, live)

  const replyMsg = {
    id: 'user-msg-4002',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '选方案 A' }],
  }
  const chunks = []
  for await (const chunk of adapter.stream({
    sessionId: 'sess-m1',
    provider: 'local-antigravity',
    model: 'gemini-4-neon',
    schedulerContext: ctxKey,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    signal: new AbortController().signal,
    nativeDelivery: { admittedIds: [replyMsg.id] },
    messages: [{ id: 'user-msg-4001', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] }, replyMsg],
  })) {
    chunks.push(chunk)
  }

  assert.deepEqual(answered, [{ text: '选方案 A' }])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ask-user-answered-ok')
})
