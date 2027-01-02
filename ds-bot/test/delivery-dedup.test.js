import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { answerSender } from '../src/host/turns.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

const settle = async (check, ms = 4000) => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), 'condition not reached')
}

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

const baseSeed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function createLoopRig(t, seed = baseSeed()) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-loop-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  root.on('session/flush', session => {
    assert.ok(session.id === 'a' || session.id === 'b')
    writeFileSync(join(home, session.id + '.log'), JSON.stringify(session.snapshotEvents()), { flush:true })
  })

  const stepGate = Promise.withResolvers()
  const modes = { b: 'two-step-fail', requestId: 'req-dup-1319', callCount: 0 }

  root.tools.register({
    name: 'wait_step',
    description: 'Pause mid-turn so another Bot message can steer in',
    parameters: {},
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute() {
      await stepGate.promise
      return { ok: true }
    },
  })

  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } }
    }
    async *stream(options) {
      modes.callCount += 1
      if (options.sessionId === 'b' && modes.b !== 'success') {
        const last = options.messages.at(-1)
        const hasToolResult = last?.role === 'tool'
        if (!hasToolResult && modes.b === 'two-step-fail') {
          const args = '{}'
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: `call_${modes.callCount}`, name: 'wait_step', argumentsDelta: args }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `call_${modes.callCount}`, name: 'wait_step', arguments: args } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'INVALID_REQUEST',
              status: 400,
              message: `invalid tool payload (request_id: ${modes.requestId})`,
              requestId: modes.requestId,
            },
          },
        }
        return
      }
      const reply = modes.reply ? await modes.reply(options) : `Handled ${options.messages.length}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['dedup-test'], new TestAdapter())
  await mountAgentLoopTestHarness(root)

  const agents = new Map()
  for (const id of Object.keys(seed.bots)) {
    const bot = seed.bots[id]
    const sessions = [bot.sessionId, ...(bot.openParts ?? []).map(part => part.sessionId)]
    for (const sessionId of sessions) {
      agents.set(sessionId, await root.agentLoop.create(SessionId(sessionId), { provider: 'dedup-test', model: 'test' }))
    }
  }

  const deliveries = []
  const ctx = fakeContext({
    services: {
      agents: root.agents,
      llm: root.llm,
      sessions: root.sessions,
      tools: root.tools,
      workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
      sessionController: {
        resolveAgent: async sessionId => ({ agent: agents.get(sessionId) }),
        create: async () => ({ sessionId: 's-unused' }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
        inspect: async sessionId => ({ events: agents.get(sessionId)?.session.snapshotEvents() ?? [] }),
      },
      sessionTitle: { rename: async () => {} },
    },
  })
  Object.assign(ctx, {
    agents: root.agents,
    llm: root.llm,
    sessions: root.sessions,
    tools: root.tools,
    workspaceRegistry: ctx.get('workspaceRegistry'),
    sessionController: ctx.get('sessionController'),
    sessionTitle: ctx.get('sessionTitle'),
  })
  root.on('session/event', (session, event) => {
    if (event.type === 'user/message' && event.data?.source?.kind === 'bot') {
      deliveries.push({ sessionId: session.id, source: event.data.source, text: textOf({ content: event.data.content }) })
    }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, event)
    }
  })
  root.on('agent/inbox/discarded', (payload) => {
    for (const listener of ctx.listeners.get('agent/inbox/discarded') ?? []) listener(payload)
  })

  const constitutionGateConfigPath = join(home, 'fixture-policy.json')
  const repositoryRoot = join(home, 'other-repository')
  mkdirSync(repositoryRoot, { recursive: true })
  writeFileSync(constitutionGateConfigPath, JSON.stringify({
    version: 1, limitBytes: 10000, repositoryRoot, contractPath: join(home, 'fixture-contract'), boundBotIds: [],
  }))
  const rt = createRuntime(ctx, { home, constitutionGateConfigPath })
  // Exercise the in-turn steering path, not busy-foreground task spawning.
  t.mock.method(rt, 'shouldMoveForeground', () => false)
  t.after(async () => {
    stepGate.resolve()
    await ctx.dispose()
    await root.fiber.dispose()
    // 最后一轮投递可在测试宿主收尾时才写入回执。等账本排空后再回收临时目录。
    await rt.board.settled()
    await rt.ledger.flush()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await rt.load()
  const tool = (name, args, sessionId) => rt.teamTools.find(def => def.name === name).execute(args, { agent: agents.get(sessionId) })
  return { home, rt, agents, tool, stepGate, modes, deliveries, controller:ctx.sessionController }
}

async function createRestartHost(t, home, logs, services) {
  const agents = new Map()
  const sessions = { get: id => agents.get(id)?.session, flush: async () => true }
  // 使用生产读取器提供的会话和末尾游标。缺字段、错会话、缺页另以独立负例校验。
  const sessionQuery = { observeSession: async id => {
    const events = logs.get(id) ?? []
    return { source:'prepared', header:{ id }, events, cursor:events.length-1, [Symbol.dispose]() {} }
  } }
  const ctx = fakeContext({ services: { agents, sessions, sessionQuery, ...services } })
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const inbox = { nextStep: [], nextTurn: [], remove: () => false }
      agents.set(sessionId, {
        id: sessionId, session: { id: sessionId, snapshotEvents: () => logs.get(sessionId) ?? [] },
        calls,
        inbox,
        status: 'idle',
        followup(message) { calls.push(message) },
        steer(message) { calls.push(message) },
        cancel() {},
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { ...ctx.llm, listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      inspect: async sessionId => ({ events: logs.get(sessionId) ?? [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions,
  })
  const rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data) => {
    const session = agents.get(id)?.session ?? { id }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, { type, seq: ++seq, data })
    }
  }
  await rt.load()
  const host = { ctx, rt, agentOf, emit, stop: () => ctx.dispose() }
  return host
}

test('a real receiving Agent invokes its own board tool before a peer task reaches the model', async t => {
  const { home, rt, agents, tool, stepGate, modes } = await createLoopRig(t)
  const received = []
  const def = rt.teamTools.find(entry => entry.name === 'task_board')
  const execute = def.execute
  t.mock.method(def, 'execute', async (args, exec) => {
    if (args.action === 'register') {
      assert.equal(exec.agent, agents.get('b'))
      assert.equal(modes.callCount, 0)
      received.push(args.id)
    }
    return execute(args, exec)
  })
  await tool('message_bot', { to: 'Writer', message: 'Prepare a release note', assignment: true, request_id: 'notes' }, 'a')
  await settle(() => modes.callCount >= 1 && rt.live.get('b')?.tool === 'wait_step')
  const cards = JSON.parse(readFileSync(join(home, 'task-board-v1.json'), 'utf8')).cards
  assert.equal(cards.length, 1)
  assert.equal(cards[0].botId, 'b')
  assert.equal(cards[0].issuerId, 'a')
  assert.equal(cards[0].status, 'doing')
  assert.deepEqual(received, [cards[0].id])
  assert.equal(JSON.parse(await tool('task_board', { action: 'list' }, 'a'))[0].id, cards[0].id)
  stepGate.resolve()
  await settle(() => modes.callCount >= 2)
})

test('a failed turn with steered follow-ups pushes only one failure notice per request_id and settles open works', async (t) => {
  const { home, rt, agents, tool, stepGate, modes, deliveries } = await createLoopRig(t)

  // Chief sends an initial task to Writer; Writer starts working and pauses in wait_step.
  await tool('message_bot', { to: 'Writer', message: 'Run task 1' }, 'a')
  await settle(() => modes.callCount >= 1 && rt.live.get('b')?.tool === 'wait_step')

  // While Writer is mid-turn, Chief steers a follow-up update (default when: 'now').
  await tool('message_bot', { to: 'Writer', message: 'Also include check 2' }, 'a')
  await settle(() => agents.get('b').inbox.nextStep.length === 1)

  // Let wait_step finish so Writer claims the steered follow-up and hits INVALID_REQUEST.
  stepGate.resolve()
  await agents.get('b').whenIdle()
  await settle(() => deliveries.some(entry => entry.sessionId === 'a' && entry.source.role === 'reply'))
  await agents.get('a').whenIdle()
  await realDelay(30)

  const failureRepliesToChief = deliveries.filter(entry => entry.sessionId === 'a' && entry.source.role === 'reply' && entry.text.includes('req-dup-1319'))
  assert.equal(failureRepliesToChief.length, 1, 'Chief must receive the failure notice for req-dup-1319 only once')
  // The works are closed in memory; their save is queued without being awaited. Write
  // the state before reading the file, so a slow CI disk cannot show a stale work.
  await rt.save({ required: true })
  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(Object.keys(state.works ?? {}), [], 'all works bound to the failed turn must be closed')

  // A subsequent turn that fails with a new request_id still notifies Chief.
  modes.b = 'fail-once'
  modes.requestId = 'req-new-456'
  await tool('message_bot', { to: 'Writer', message: 'Retry with clean args' }, 'a')
  await agents.get('b').whenIdle()
  await settle(() => deliveries.some(entry => entry.sessionId === 'a' && entry.source.role === 'reply' && entry.text.includes('req-new-456')))
  await agents.get('a').whenIdle()
  const newReplies = deliveries.filter(entry => entry.sessionId === 'a' && entry.source.role === 'reply' && entry.text.includes('req-new-456'))
  assert.equal(newReplies.length, 1)
})

test('answerSender is idempotent per exchangeId and per failure requestId while preserving late replies after abandonWork', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-answer-'))
  const seed = baseSeed()
  // 这些请求仍在交接，使用真实的近期时间，避免启动清理将其当作过期孤项。
  const at = Date.now() - 10
  seed.works = {
    'ex-1': { from: 'a', to: 'b', open: [], results: [], at: at + 1 },
    'ex-parent': { from: 'a', to: 'b', open: ['ex-child-1', 'ex-child-2'], results: [], at: at + 1 },
    'ex-child-1': { from: 'a', to: 'b', parent: 'ex-parent', open: [], results: [], at: at + 2 },
    'ex-child-2': { from: 'a', to: 'b', parent: 'ex-parent', open: [], results: [], at: at + 3 },
    'ex-abandoned-parent': { from: 'a', to: 'a', open: ['ex-late'], results: [], at: at + 1 },
    'ex-late': { from: 'a', to: 'b', parent: 'ex-abandoned-parent', open: [], results: [], at: at + 2 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const host = await createRestartHost(t, home, new Map())
  t.after(async () => {
    await host.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const { rt } = host
  const src1 = { kind: 'bot', role: 'reply', exchangeId: 'ex-1', senderSessionId: 'b' }
  const req1 = { kind: 'bot', role: 'request', exchangeId: 'ex-1', senderSessionId: 'a' }
  answerSender(rt, 'b', req1, 'Final report verbatim')
  answerSender(rt, 'b', req1, 'Final report verbatim')
  await settle(() => host.agentOf('a').calls.length >= 1)
  await realDelay(30)
  assert.equal(host.agentOf('a').calls.length, 1, 'same exchangeId must only deliver once')

  // Failure deduplication by requestId also cleans up duplicate child open work entries.
  const child1 = { kind: 'bot', role: 'request', exchangeId: 'ex-child-1', senderSessionId: 'a' }
  const child2 = { kind: 'bot', role: 'request', exchangeId: 'ex-child-2', senderSessionId: 'a' }
  const failure = { code: 'INVALID_REQUEST', status: 400, requestId: 'req-same-99', message: 'bad arg' }
  answerSender(rt, 'b', child1, 'Writer failed (req-same-99)', undefined, { failure })
  answerSender(rt, 'b', child2, 'Writer failed (req-same-99)', undefined, { failure })
  await settle(() => host.agentOf('a').calls.length >= 2)
  await realDelay(30)
  assert.equal(host.agentOf('a').calls.length, 2, 'same requestId failure must only deliver once')
  assert.equal(rt.state.works['ex-child-2'], undefined, 'suppressed duplicate work must be removed')
  assert.deepEqual(rt.state.works['ex-parent'].open, ['ex-child-1'], 'suppressed duplicate must not stay stuck in parent.open')

  // abandonWork + late answer still delivers once, then a replay is blocked.
  rt.abandonWork('ex-late', 'user')
  await settle(() => host.agentOf('a').calls.length >= 3)
  const lateSource = { kind: 'bot', role: 'request', exchangeId: 'ex-late', senderSessionId: 'a' }
  answerSender(rt, 'b', lateSource, 'Actual late completion')
  await settle(() => host.agentOf('a').calls.length >= 4)
  answerSender(rt, 'b', lateSource, 'Actual late completion')
  await realDelay(30)
  assert.equal(host.agentOf('a').calls.length, 4, 'late reply arrives once and replay is blocked')
  assert.equal(src1.exchangeId, 'ex-1')
})

test('reconcileEnded does not duplicate replies or request_id failures after the asker moves to a fresh part', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-reconcile-'))
  const logs = new Map()
  const seed = baseSeed()
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const first = await createRestartHost(t, home, logs)
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

  const request = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-part-switch', senderName: 'Chief', senderSessionId: 'a' }
  first.rt.openWork('ex-part-switch', { from: 'a', to: 'b' })
  first.emit('b', 'turn/start', { turn: 1 })
  first.emit('b', 'user/message', { content: [{ type: 'text', text: '[Message from Chief]\nCheck' }], source: request })
  first.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'The plan is ready.' }] } })

  // Deliver the reply to part 'a', Chief consumes it, then Chief advances to part 'a-2'.
  await first.rt.deliver({ fromId: 'b', toId: 'a', sessionId: 'a', text: 'The plan is ready.', role: 'reply', replyTo: 'ex-part-switch', exchangeId: 'reply-1' })
  const deliveredReply = first.agentOf('a').calls[0]
  first.emit('a', 'user/message', { content: deliveredReply.content, source: deliveredReply.source })
  first.rt.state.bots.a.segments = [{ sessionId: 'a', endedAt: 10 }]
  first.rt.state.bots.a.sessionId = 'a-2'
  await first.rt.save({ required: true })

  // Leave inflight.turns.b active as if plugin reload/restart happened before Writer's turn/end persisted,
  // while Writer's durable log holds the completed turn and Chief's new part 'a-2' has no record of it.
  logs.set('b', [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: request, content: [{ type: 'text', text: '[Message from Chief]\nCheck' }] } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'The plan is ready.' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  logs.set('a-2', [])
  await first.stop()

  const second = await createRestartHost(t, home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  await new Promise(resolve => setImmediate(resolve))
  await realDelay(30)

  assert.equal(second.agentOf('a-2').calls.length, 0, 'reply already in pair ledger must not be re-delivered after part switch')
  assert.equal(second.agentOf('a').calls.length, 0)
  assert.equal(second.agentOf('b').calls.length, 0)
  await second.stop()
})

test('resumeAll settles already-ended turns from disk without re-running or duplicating replies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-resume-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

  const seed = baseSeed()
  seed.works = { 'ex-ended': { from: 'a', to: 'b', open: [], results: [], at: 1 } }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const logs = new Map()
  const request = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-ended', senderName: 'Chief', senderSessionId: 'a' }
  logs.set('b', [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: request, content: [{ type: 'text', text: '[Message from Chief]\nFinish' }] } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'Already finished answer.' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  logs.set('a', [])

  // Pre-seed inflight.turns as left behind if inflight.json did not clear on crash.
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { b: { botId: 'b', since: 1, trigger: { role: 'request', exchangeId: 'ex-ended', senderSessionId: 'a' } } },
    queued: {},
  }))

  const first = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await settle(() => first.agentOf('a').calls.length >= 1 || first.agentOf('b').calls.length >= 1)
  assert.equal(first.agentOf('b').calls.length, 0, 'completed turn on disk must not be re-run with resumeTurn')
  assert.equal(first.agentOf('a').calls.length, 1, 'completed turn reply must settle to Chief once')
  assert.match(textOf(first.agentOf('a').calls[0]), /Already finished answer\./)
  await first.stop()

  // Second crash before inflight clears: now reply is already in pair ledger, so nothing is re-sent.
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { b: { botId: 'b', since: 1, trigger: { role: 'request', exchangeId: 'ex-ended', senderSessionId: 'a' } } },
    queued: {},
  }))
  const second = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await new Promise(resolve => setImmediate(resolve))
  await realDelay(30)
  assert.equal(second.agentOf('b').calls.length, 0)
  assert.equal(second.agentOf('a').calls.length, 0, 'already-delivered reply must not be sent again')
  await second.stop()
})

test('a saved peer request recovers by its original id and emits a single answer across two boots', t => checkPeerReboot(t, false))
test('a resumed board request stays unread on a third boot until its own receipt', t => checkPeerReboot(t, true))

test('an older host lost the unread count but the verified inbox still holds one board request', t => checkPeerReboot(t, 'legacy'))

test('handoff: restart blocks a missed task interruption before the queued request is consumed', t => checkPeerReboot(t, 'missed'))

async function checkPeerReboot(t, extraBoot) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-disposed-'))
  const seed = baseSeed()
  const key = 'ex-persisted'
  seed.works = { [key]: { from: 'a', to: 'b', open: [], results: [], at: 1 } }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const logs = new Map([['a', []], ['b', []]])
  let active
  t.after(async () => {
    await active?.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const trigger = { kind: 'bot', form: 'relay', role: 'request', exchangeId: key, senderName: 'Chief', senderSessionId: 'a' }
  const push = (type, data) => {
    const events = logs.get('b')
    const event = { type, seq: events.length + 1, time: Date.now(), data }
    events.push(event)
    const session = active.agentOf('b').session
    for (const listener of active.ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, event)
    }
  }
  const notes = () => {
    try { return JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8')) } catch { return {} }
  }
  active = await createRestartHost(t, home, logs)
  const open = async input => {
    const agent = active.agentOf('b')
    agent.ctx = { tools: { get: name => active.rt.teamTools.find(tool => tool.name === name) } }
    push('user/message', input)
    return active.rt.board.beforeModel(agent, { provider: 'direct-api', sessionId: agent.id, messages: [input] })
  }
  const rows = () => active.rt.board.store.list({ user: true })
  const outgoing = []
  t.mock.method(active.rt, 'deliver', async msg => { outgoing.push(msg); return msg.exchangeId ?? 'reply-1' })
  push('turn/start', { turn: 1 })
  await open({ role: 'user', id: 'input-1', source: trigger, content: [{ type: 'text', text: 'Prepare a release report and send it to me.' }] })
  const [ticket] = await rows()
  assert.equal(ticket.status, 'doing')
  const owner = { botId: 'b' }
  await active.rt.board.store.act(owner, { id:ticket.id, action:'plan', steps:['Check files','Write report'] })
  await active.rt.board.store.act(owner, { id:ticket.id, action:'step', index:0, outcome:'Verified' })
  push('assistant/message', { message: { content: [{ type: 'text', text: 'Incomplete' }] } })
  await settle(() => notes().turns?.b?.trigger?.exchangeId === key)
  const [checkpoint] = await rows()
  // 模拟退出时回合日志已写入，看板末次状态写入未到达。
  if (extraBoot === 'missed') t.mock.method(active.rt.board.store,'interrupted',async () => {})
  push('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  await active.rt.board.settled()
  if (extraBoot === 'missed') assert.equal((await rows())[0].status,'doing')
  await active.rt.save()
  await active.stop()
  assert.equal(notes().turns.b.trigger.exchangeId, key)
  assert.deepEqual(outgoing, [])
  assert.ok(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).works[key])
  if (extraBoot) {
    // 已挂入收件箱但排在其他任务后，再次正常关机。原回合读过同一编号，不能代替续办回合的签收。
    const second = await createRestartHost(t, home, logs)
    active = second
    await settle(() => second.agentOf('b').calls.length === 1 && second.rt.referencedInflightWorkIds() !== null, 10000)
    const [pending] = second.agentOf('b').calls
    if (extraBoot === 'missed') {
      const [saved] = await rows()
      assert.equal(saved.status,'blocked')
      assert.equal(saved.lastProgressAt,checkpoint.lastProgressAt)
      assert.equal(saved.events.filter(e=>e.action==='block').length,1)
      assert.deepEqual(saved.steps,checkpoint.steps)
    }
    assert.equal(pending.source.exchangeId, key)
    assert.equal(pending.source.resumed, true)
    assert.deepEqual(second.rt.unreadOf('b').map(m => m.exchangeId), [key])
    await second.rt.save()
    await second.stop()
    assert.deepEqual(notes().queued.b.map(m => m.args.exchangeId), [key])
    if (extraBoot === 'legacy') {
      const old = notes()
      assert.equal(old.recoveryTurns[0].record.trigger.exchangeId, key)
      delete old.queued.b
      writeFileSync(join(home, 'inflight.json'), JSON.stringify(old))
    }
    active = await createRestartHost(t, home, logs)
    active.agentOf('b').inbox.nextTurn.push(pending)
    await settle(() => active.rt.referencedInflightWorkIds() !== null, 10000)
    assert.equal(active.agentOf('b').calls.length, 0)
    assert.equal(active.agentOf('b').inbox.nextTurn.length, 1)
    const box = active.agentOf('b').inbox.nextTurn
    if (extraBoot === 'legacy') {
      box[0] = { ...pending, source: { ...pending.source, senderSessionId: 'other' } }
      assert.deepEqual(active.rt.unreadOf('b'), [])
      box[0] = { ...pending, source: { ...pending.source, resumed: false } }
      assert.deepEqual(active.rt.unreadOf('b'), [])
      box[0] = pending
    }
    assert.deepEqual(active.rt.unreadOf('b').map(m => m.exchangeId), [key])
    assert.match(active.rt.statusOf('b'), /not read yet: 1 from Chief/)
    box.shift()
    outgoing.push({ ...pending.source, text:pending.content[0].text, fromId:pending.source.senderSessionId, toId:'b' })
  } else {
    active = await createRestartHost(t, home, logs)
  }
  t.mock.method(active.rt, 'deliver', async msg => { outgoing.push(msg); return msg.exchangeId ?? 'reply-2' })
  await settle(() => outgoing.length > 0, 10000)
  assert.deepEqual(outgoing.map(v => [v.role, v.exchangeId, v.resumed, v.fromId, v.toId]), [['request', key, true, 'a', 'b']])
  push('turn/start', { turn: 2 })
  const notice = await open({ role:'user', id:'input-2', source:{ ...trigger, resumed:outgoing[0].resumed }, content:[{ type:'text', text:outgoing[0].text }] })
  assert.ok(notice.includes(ticket.id))
  assert.deepEqual(active.rt.unreadOf('b'), [])
  assert.doesNotMatch(active.rt.statusOf('b'), /not read yet:/)
  const [current, extra] = await rows()
  assert.equal(extra, undefined)
  assert.equal(current.id, ticket.id)
  assert.equal(current.status, 'doing')
  assert.equal(current.progress.done, 1)
  assert.equal(current.events.filter(event => event.action === 'register').length, 1)
  assert.equal(current.runs.length, 1)
  await active.rt.board.store.act(owner, { id:ticket.id, action:'step', index:1, outcome:'Done' })
  await active.rt.board.store.act(owner, { id:ticket.id, action:'submit', summary:'Verified conclusion', evidence:['message:result'] })
  push('assistant/message', { message: { content: [{ type: 'text', text: 'Verified conclusion' }] } })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => outgoing.length >= 2)
  await active.rt.save()
  await active.stop()
  active = undefined
  assert.equal(outgoing.length, 2)
  assert.deepEqual([outgoing[1].role, outgoing[1].replyTo, outgoing[1].text], ['reply', key, 'Verified conclusion'])
  assert.equal(notes().turns?.b, undefined)
  assert.equal(notes().recoveryTurns?.some(r => r.record.trigger?.exchangeId === key), false)
  assert.equal(notes().queued?.b, undefined)
}

async function checkAttachmentRecovery(t, prefix) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-attachment-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const services = { attachments: fakeAttachments() }
  const seed = baseSeed()
  // 这些请求仍在交接，使用真实的近期时间，避免启动清理将其当作过期孤项。
  const at = Date.now() - 10
  seed.works = {
    // 用户发起的根任务没有发件 Bot。
    parent: { to: 'a', open: ['child'], results: [], at: at + 1 },
    child: { from: 'a', to: 'b', parent: 'parent', open: [], results: [], at: at + 1 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const logs = new Map()
  const first = await createRestartHost(t, home, logs, services)
  const full = '结论\n'.repeat(70_000) + 'End of report.'
  const attachment = await first.rt.attachLong(full, 'Answer from Writer.txt')
  await first.rt.deliver({
    fromId: 'b', toId: 'a', ...attachment, role: 'reply', replyTo: 'child',
    text: prefix + attachment.text, length: prefix.length + attachment.length,
  })
  first.emit('a', 'user/message', { source: first.agentOf('a').calls[0].source })
  await first.stop()

  const request = { kind: 'bot', role: 'request', exchangeId: 'child', senderSessionId: 'a' }
  logs.set('b', [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: request } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { b: { botId: 'b', since: 1, trigger: request } },
    queued: {},
  }))
  const restarted = await createRestartHost(t, home, logs, services)
  t.mock.timers.tick(3000)
  await settle(() => restarted.rt.state.works.child === undefined)
  assert.ok(restarted.rt.answerText('parent', '', 'Chief').endsWith(prefix + full), 'parent keeps the entire reply, not its preview or a dialog-sized prefix')
  assert.equal(restarted.agentOf('a').calls.length, 0)
  assert.equal(restarted.agentOf('b').calls.length, 0)
  await restarted.stop()
}

test('restart keeps the full attachment-backed reply in the parent work without re-delivery', t => checkAttachmentRecovery(t, ''))

test('restart keeps the fallback notice with the full attachment-backed reply', t => checkAttachmentRecovery(t, 'Writer could not send its reply to you (offline); what it had answered:\n'))

test('restart settles a completed peer handoff task from disk and replies to the asking Bot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-task-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const seed = baseSeed()
  seed.bots.b.tasks = [{ id: 'task-1', sessionId: 'b-task', title: 'Peer request', origin: 'bot-handoff', status: 'running', exchangeId: 'child' }]
  seed.works = { child: { from: 'a', to: 'b', open: [], results: [], at: 1 } }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const request = { kind: 'bot', role: 'request', exchangeId: 'child', senderSessionId: 'a' }
  const logs = new Map([['b-task', [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: request } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Peer task finished.' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]]])
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { 'b-task': { botId: 'b', since: 1, trigger: request } },
    queued: {},
  }))
  const host = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await settle(() => host.rt.state.bots.b.tasks[0].status === 'completed' && host.agentOf('a').calls.length > 0)
  assert.equal(host.agentOf('a').calls.length, 1)
  assert.match(textOf(host.agentOf('a').calls[0]), /Peer task finished\./)
  assert.equal(host.agentOf('b-task').calls.length, 0)
  assert.equal(host.agentOf('b').calls.length, 0)
  await host.stop()
})

async function checkUnreadTaskReply(t, inInbox) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-task-queued-'))
  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Reviewer', role: 'Reviewer', sessionId: 'c', createdAt: 3 }
  seed.bots.b.tasks = [{ id: 'task-1', sessionId: 'b-task', title: 'Peer request', origin: 'bot-handoff', status: 'waiting_work', exchangeId: 'request' }]
  seed.works = {
    request: { from: 'a', to: 'b', open: ['review'], results: [{ id: 'review', name: 'Reviewer', text: 'Review result.' }], at: 1 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const request = { kind: 'bot', role: 'request', exchangeId: 'request', senderSessionId: 'a' }
  const reply = { fromId: 'c', toId: 'b', sessionId: 'b-task', role: 'reply', replyTo: 'review', work: 'request', exchangeId: 'review-reply', text: 'Review result.' }
  const logs = new Map([['b-task', [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: request } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Waiting for review.' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]]])
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { 'b-task': { botId: 'b', since: 1, trigger: request } },
    queued: inInbox ? {} : { 'b-task': [{ at: 2, args: reply }] },
  }))
  const host = await createRestartHost(t, home, logs)
  t.after(async () => {
    await host.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  if (inInbox) host.agentOf('b-task').inbox.nextTurn.push({ source: { kind: 'bot', exchangeId: reply.exchangeId } })
  const reconciliation = t.mock.method(host.rt, 'reconcileTasksAfterRestart')
  t.mock.timers.tick(3000)
  await settle(() => reconciliation.mock.callCount() > 0)
  await reconciliation.mock.calls[0].result
  assert.deepEqual(host.agentOf('b-task').calls.map(({ source }) => source.exchangeId), inInbox ? [] : ['review-reply'])
  assert.equal(host.agentOf('b').calls.length, 0)
  assert.equal(host.agentOf('a').calls.length, 0)
  assert.equal(host.rt.state.bots.b.tasks[0].status, 'waiting_work')
  assert.deepEqual(host.rt.state.works.request.open, ['review'])
}

test('restart replays an unread child reply in its background task without rerunning the earlier turn', t => checkUnreadTaskReply(t, false))

test('restart keeps a task active when a child reply is still in the agent inbox', t => checkUnreadTaskReply(t, true))

test('answerSender keeps separate continuations for distinct parent works sharing a failed turn', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-parents-'))
  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Lead', role: 'Lead', sessionId: 'c', createdAt: 3 }
  // 这些请求仍在交接，使用真实的近期时间，避免启动清理将其当作过期孤项。
  const at = Date.now() - 10
  seed.works = {
    'ex-no-parent': { from: 'a', to: 'b', open: [], results: [], at: at + 1 },
    'parent-1': { from: 'c', to: 'a', open: ['child-p1'], results: [], at: at + 1 },
    'child-p1': { from: 'a', to: 'b', parent: 'parent-1', open: [], results: [], at: at + 2 },
    'parent-2': { from: 'c', to: 'a', open: ['child-p2'], results: [], at: at + 1 },
    'child-p2': { from: 'a', to: 'b', parent: 'parent-2', open: [], results: [], at: at + 3 },
    'parent-consumed': { from: 'c', to: 'a', open: ['child-c1', 'child-c2'], results: [], at: at + 1 },
    'child-c1': { from: 'a', to: 'b', parent: 'parent-consumed', open: [], results: [], at: at + 2 },
    'child-c2': { from: 'a', to: 'b', parent: 'parent-consumed', open: [], results: [], at: at + 3 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const host = await createRestartHost(t, home, new Map())
  t.after(async () => {
    await host.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const { rt } = host
  const failure = { code: 'INVALID_REQUEST', status: 400, requestId: 'req-shared-parents', message: 'bad' }
  const dedupKey = 'turn:b:1:error:req-shared-parents'

  // Unparented work followed by parent-1 and parent-2 in the same failed turn: each distinct
  // parent work must receive its own continuation carrying `work`.
  assert.equal(answerSender(rt, 'b', { kind: 'bot', role: 'request', exchangeId: 'ex-no-parent', senderSessionId: 'a' }, 'Writer failed', undefined, { failure, dedupKey }), true)
  assert.equal(answerSender(rt, 'b', { kind: 'bot', role: 'request', exchangeId: 'child-p1', senderSessionId: 'a' }, 'Writer failed', undefined, { failure, dedupKey }), true)
  assert.equal(answerSender(rt, 'b', { kind: 'bot', role: 'request', exchangeId: 'child-p2', senderSessionId: 'a' }, 'Writer failed', undefined, { failure, dedupKey }), true)
  await settle(() => host.agentOf('a').calls.length >= 3)
  assert.deepEqual(
    host.agentOf('a').calls.map(msg => [msg.source.replyTo, msg.source.work]),
    [['ex-no-parent', undefined], ['child-p1', 'parent-1'], ['child-p2', 'parent-2']],
    'distinct parent works must never be suppressed by another parent or unparented failure',
  )

  // Same parent work, but once the first failed child was already consumed out of parent.open,
  // a second child's failure must still deliver so the parked parent is woken up.
  const sameParentFailure = { code: 'INVALID_REQUEST', status: 400, requestId: 'req-consumed-parent', message: 'bad' }
  assert.equal(answerSender(rt, 'b', { kind: 'bot', role: 'request', exchangeId: 'child-c1', senderSessionId: 'a' }, 'Writer failed', undefined, { failure: sameParentFailure }), true)
  await settle(() => host.agentOf('a').calls.length >= 4)
  rt.takenWork('parent-consumed', 'child-c1')
  assert.equal(answerSender(rt, 'b', { kind: 'bot', role: 'request', exchangeId: 'child-c2', senderSessionId: 'a' }, 'Writer failed', undefined, { failure: sameParentFailure }), true)
  await settle(() => host.agentOf('a').calls.length >= 5)
  assert.deepEqual(
    [host.agentOf('a').calls[4].source.replyTo, host.agentOf('a').calls[4].source.work],
    ['child-c2', 'parent-consumed'],
  )
})

test('resumeAll checks the upstream work and asker for role=reply continuation turns', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-reply-resume-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Lead', role: 'Lead', sessionId: 'c', createdAt: 3 }
  // 这些请求仍在交接，使用真实的近期时间，避免启动清理将其当作过期孤项。
  const at = Date.now() - 10
  seed.works = {
    'up-work': { from: 'c', to: 'a', open: [], results: [{ id: 'sub-req', from: 'Writer', text: 'sub done' }], at: at + 1 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const logs = new Map([['a', []], ['b', []], ['c', []]])

  // First boot: Writer already delivered the child reply (`sub-reply` -> `sub-req`) to Chief,
  // and Chief was interrupted mid-continuation (`role: 'reply'`) before answering Lead (`up-work`).
  // resumeAll must NOT mistake the child reply for an already-delivered upstream answer.
  const seedHost = await createRestartHost(t, home, logs)
  await seedHost.rt.deliver({
    fromId: 'b', toId: 'a', sessionId: 'a', text: 'sub done',
    role: 'reply', replyTo: 'sub-req', exchangeId: 'sub-reply', work: 'up-work',
  })
  // 用收件席实际接到的回复建立中断记录。恢复必须能在日志里核实原始轮次。
  const input = seedHost.agentOf('a').calls[0]
  logs.set('a', [
    { type:'turn/start', seq:1, time:at + 1, data:{turn:1} },
    { type:'user/message', seq:2, time:at + 2, data:input },
    { type:'turn/end', seq:3, time:at + 3, data:{ turn:1, reason:{ kind:'aborted', reason:{ kind:'disposed' } } } },
  ])
  await seedHost.stop()

  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: {
      a: {
        botId: 'a',
        turn: 1, since: at + 1,
        trigger: { role: 'reply', exchangeId: 'sub-reply', work: 'up-work', senderSessionId: 'b' },
      },
    },
    queued: {},
  }))
  const first = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await settle(() => first.agentOf('a').calls.length >= 1)
  assert.equal(first.agentOf('a').calls[0].source.role, 'resume')
  assert.equal(first.agentOf('a').calls[0].source.exchangeId, 'resume:a:1')
  assert.equal(first.agentOf('a').calls[0].source.senderSessionId, undefined)
  assert.equal(first.agentOf('b').calls.length, 0)
  assert.equal(first.agentOf('a').calls[0].source.work, 'up-work', 'unanswered upstream work must resume')

  // Now Chief delivers the upstream answer to Lead (`up-work`), then crashes before inflight clears.
  await first.rt.deliver({
    fromId: 'a', toId: 'c', sessionId: 'c', text: 'upstream final answer',
    role: 'reply', replyTo: 'up-work', exchangeId: 'up-reply',
  })
  await first.stop()

  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: {
      a: {
        botId: 'a',
        turn: 1, since: at + 1,
        trigger: { role: 'reply', exchangeId: 'sub-reply', work: 'up-work', senderSessionId: 'b' },
      },
    },
    queued: {},
  }))
  const second = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await new Promise(resolve => setImmediate(resolve))
  await realDelay(30)
  assert.equal(second.agentOf('a').calls.length, 0, 'already-answered upstream work must not resume again')
  assert.equal(second.agentOf('c').calls.length, 0, 'already-delivered upstream reply must not duplicate')
  assert.equal(second.rt.state.works['up-work'], undefined, 'upstream work is closed once confirmed delivered')
  await second.stop()
})

for (const mismatch of ['wrong-work', 'wrong-recipient', 'missing-history']) {
  test('restart retains an unverified work receipt for review: ' + mismatch, async t => {
    t.mock.timers.enable({ apis:['setTimeout'] })
    const home = mkdtempSync(join(tmpdir(), 'ds-bot-receipt-'))
    const seed = baseSeed()
    seed.bots.c = { id:'c', name:'Lead', role:'Lead', sessionId:'c', createdAt:3 }
    const at = Date.now() - 10
    seed.works = { parent:{ from:'c', to:mismatch === 'wrong-recipient' ? 'b' : 'a', open:[], results:[], at } }
    // 即使同一收件席持有另一个有效任务，缺失 replyTo 时也不能把中断记录转移给它。
    seed.works.other = { from:'c', to:'a', open:[], results:[], at }
    const trigger = { role:'reply', exchangeId:'reply', work:'parent', senderSessionId:'b' }
    const original = { kind:'bot', ...trigger, replyTo:'request', work:mismatch === 'wrong-work' ? 'other' : 'parent' }
    const events = mismatch === 'missing-history' ? [] : [
      { type:'turn/start', seq:1, time:at, data:{turn:1} },
      { type:'user/message', seq:2, time:at + 1, data:{id:'receipt', source:original} },
      { type:'turn/end', seq:3, time:at + 2, data:{turn:1, reason:{kind:'aborted', reason:{kind:'disposed'}}} },
    ]
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
    writeFileSync(join(home, 'inflight.json'), JSON.stringify({ queued:{}, turns:{ a:{botId:'a', turn:1, since:at, trigger} } }))
    const host = await createRestartHost(t, home, new Map([['a',events],['b',[]],['c',[]]]))
    t.after(async () => {
      await host.stop()
      rmSync(home, { recursive:true, force:true, maxRetries:5, retryDelay:20 })
    })
    const seen = []
    t.mock.method(host.rt,'noteFailure', note => seen.push(note.code))
    t.mock.timers.tick(3000)
    await settle(() => seen.includes(mismatch === 'missing-history' ? 'QUEUE_TURN_HISTORY_UNKNOWN' : 'PEER_WORK_RECOVERY_REVIEW'))
    for (const key of ['a','b','c']) assert.equal(host.agentOf(key).calls.length,0)
    assert.equal(host.rt.state.works.parent.from,'c')
  })
}

test('reconcileEnded settles distinct parent works that steered into the same failed turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-reconcile-steered-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Lead', role: 'Lead', sessionId: 'c', createdAt: 3 }
  seed.works = {
    'p1': { from: 'c', to: 'a', open: ['req-1'], results: [], at: 1 },
    'p2': { from: 'c', to: 'a', open: ['req-2'], results: [], at: 1 },
    'req-1': { from: 'a', to: 'b', parent: 'p1', open: [], results: [], at: 2 },
    'req-2': { from: 'a', to: 'b', parent: 'p2', open: [], results: [], at: 3 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const req1 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-1', senderName: 'Chief', senderSessionId: 'a' }
  const req2 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-2', senderName: 'Chief', senderSessionId: 'a' }
  const logs = new Map([
    ['a', []],
    ['b', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: req1, content: [{ type: 'text', text: 'first' }] } },
      { type: 'user/message', seq: 3, data: { source: req2, content: [{ type: 'text', text: 'second' }] } },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'error', error: { code: 'INVALID_REQUEST', status: 400, requestId: 'req-rec-1', message: 'bad' } } } },
    ]],
  ])
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { b: { botId: 'b', since: 1, trigger: { role: 'request', exchangeId: 'req-1', senderSessionId: 'a' } } },
    queued: {},
  }))

  const host = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await settle(() => host.agentOf('a').calls.length >= 2)
  assert.deepEqual(
    host.agentOf('a').calls.map(msg => [msg.source.replyTo, msg.source.work]),
    [['req-1', 'p1'], ['req-2', 'p2']],
    'reconcileEnded must notify every distinct parent work steered into the failed turn',
  )
  await host.stop()
})

// A turn that completed successfully but crashed before the deferred delivery of a
// request it read as steering leaves that request open: its caller or parent waits
// forever. The durable log still holds it, so the next start hands it back.
test('a completed turn hands a steered request back after a restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-reconcile-completed-'))
  let host
  t.after(async () => {
    await host?.stop()
    rmSync(home, { recursive:true, force:true, maxRetries:5, retryDelay:20 })
  })

  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Lead', role: 'Lead', sessionId: 'c', createdAt: 3 }
  const at = Date.now() - 10
  seed.works = {
    p1: { from: 'c', to: 'a', open: ['req-1'], results: [], at: at + 1 },
    p2: { from: 'c', to: 'a', open: ['req-2'], results: [], at: at + 1 },
    'req-1': { from: 'a', to: 'b', parent: 'p1', open: [], results: [], at: at + 2 },
    'req-2': { from: 'a', to: 'b', parent: 'p2', open: [], results: [], at: at + 3 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const req1 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-1', senderName: 'Chief', senderSessionId: 'a' }
  const req2 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-2', senderName: 'Chief', senderSessionId: 'a' }
  const image = { id: 'img-1', name: 'shot.png', mediaType: 'image/png' }
  const logs = new Map([
    ['a', []],
    ['b', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: req1, content: [{ type: 'text', text: 'first' }] } },
      { type: 'user/message', seq: 3, data: { source: req2, content: [{ type: 'text', text: 'second' }, { type: 'image', attachment: image }] } },
      { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'first answer' }] } } },
      { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
  ])
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { b: { botId: 'b', since: 1, trigger: { role: 'request', exchangeId: 'req-1', senderSessionId: 'a' } } },
    queued: {},
  }))

  host = await createRestartHost(t, home, logs)
  const recovery = t.mock.method(host.rt, 'reconcileTasksAfterRestart')
  t.mock.timers.tick(3000)
  // 两个收件回调发生在后续写盘之前，必须等待恢复和真实磁盘状态，不能手工替宿主补写。
  await settle(() => {
    if (recovery.mock.callCount()) return true
    t.mock.timers.tick(25)
    return false
  })
  await recovery.mock.calls[0].result
  assert.equal(host.rt.state.works['req-1'], undefined)
  await settle(() => {
    if (JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).works?.['req-1'] === undefined) return true
    t.mock.timers.tick(25)
    return false
  })

  const replies = host.agentOf('a').calls
  assert.equal(replies.filter(msg => msg.source.replyTo === 'req-1').length, 1, 'the primary request is answered once')
  assert.equal(replies.filter(msg => msg.source.replyTo === 'req-2').length, 0, 'the steered request is not answered with the turn\'s text')
  const handed = host.agentOf('b').calls
  assert.equal(handed.length, 1, 'the steered request is handed back once')
  assert.equal(handed[0].source.exchangeId, 'req-2')
  assert.equal(handed[0].source.role, 'request')
  assert.equal(handed[0].source.deferred, true, 'it reads as one the Bot already read')
  assert.match(textOf(handed[0]), /second/, 'the request keeps its text')
  assert.match(textOf(handed[0]), /answer it now/, 'it asks for the turn it still owes')
  assert.deepEqual(handed[0].content.filter(block => block.type === 'image').map(block => block.attachment), [image], 'the attachments are kept')

  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(state.works['req-1'], undefined, 'the answered request is closed')
  assert.deepEqual(state.works['req-2'], seed.works['req-2'], 'the handed-back request keeps its work and parent')
  assert.deepEqual(state.works['p2'].open, ['req-2'], 'its parent work still waits for it')
})

// The deferred delivery may already be in the durable log when the crash happens; it
// must not be handed back a second time.
test('a request already deferred before the crash is not handed back twice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-reconcile-deferred-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Lead', role: 'Lead', sessionId: 'c', createdAt: 3 }
  const at = Date.now() - 10
  seed.works = {
    p1: { from: 'c', to: 'a', open: ['req-1'], results: [], at: at + 1 },
    p2: { from: 'c', to: 'a', open: ['req-2'], results: [], at: at + 1 },
    'req-1': { from: 'a', to: 'b', parent: 'p1', open: [], results: [], at: at + 2 },
    'req-2': { from: 'a', to: 'b', parent: 'p2', open: [], results: [], at: at + 3 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const req1 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-1', senderName: 'Chief', senderSessionId: 'a' }
  const req2 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-2', senderName: 'Chief', senderSessionId: 'a' }
  const logs = new Map([
    ['a', []],
    ['b', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: req1, content: [{ type: 'text', text: 'first' }] } },
      { type: 'user/message', seq: 3, data: { source: req2, content: [{ type: 'text', text: 'second' }] } },
      { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'first answer' }] } } },
      { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'user/message', seq: 6, data: { source: { ...req2, deferred: true }, content: [{ type: 'text', text: '[Message from Chief · you read it during your last task; answer it now]\nsecond' }] } },
    ]],
  ])
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { b: { botId: 'b', since: 1, trigger: { role: 'request', exchangeId: 'req-1', senderSessionId: 'a' } } },
    queued: {},
  }))

  const host = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await settle(() => host.agentOf('a').calls.length >= 1)
  await realDelay(30)
  assert.equal(host.agentOf('a').calls.filter(msg => msg.source.replyTo === 'req-1').length, 1, 'the primary request is answered once')
  assert.equal(host.agentOf('b').calls.length, 0, 'the deferred request is not handed back again')
  assert.deepEqual(host.rt.state.works['p2'].open, ['req-2'], 'its parent work is still waiting for its own turn')
  await host.stop()
})

// A completed turn with two steered requests under independent parent works, ready for
// a restart to recover the second one.
function completedSteerFixture() {
  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Lead', role: 'Lead', sessionId: 'c', createdAt: 3 }
  seed.works = {
    p1: { from: 'c', to: 'a', open: ['req-1'], results: [], at: 1 },
    p2: { from: 'c', to: 'a', open: ['req-2'], results: [], at: 1 },
    'req-1': { from: 'a', to: 'b', parent: 'p1', open: [], results: [], at: 2 },
    'req-2': { from: 'a', to: 'b', parent: 'p2', open: [], results: [], at: 3 },
  }
  const req1 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-1', senderName: 'Chief', senderSessionId: 'a' }
  const req2 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-2', senderName: 'Chief', senderSessionId: 'a' }
  const logs = new Map([
    ['a', []],
    ['b', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: req1, content: [{ type: 'text', text: 'first' }] } },
      { type: 'user/message', seq: 3, data: { source: req2, content: [{ type: 'text', text: 'second' }] } },
      { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'first answer' }] } } },
      { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
  ])
  return { seed, logs, req2 }
}

function completedSteerHome(t, name, seed) {
  const home = mkdtempSync(join(tmpdir(), `ds-bot-${name}-`))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { b: { botId: 'b', since: 1, trigger: { role: 'request', exchangeId: 'req-1', senderSessionId: 'a' } } },
    queued: {},
  }))
  return home
}

// Hold the agent resolution recovery makes for its own inbox check (the first one
// for a cold Session now that resumeAll no longer cold-hydrates sessions just to
// check whether they are running), so the test can let the normal path act between
// that check and the delivery.
function holdRecoveryResolve(host) {
  const gate = Promise.withResolvers()
  const release = Promise.withResolvers()
  const resolve = host.ctx.sessionController.resolveAgent
  let seen = 0
  host.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'b' && ++seen === 1) { gate.resolve(); await release.promise }
    return resolve(id)
  }
  return { gate: gate.promise, release: () => release.resolve() }
}

// Run one normal deferred delivery of the same request just before recovery delivers
// it, the way the live turn path can.
function commitBeforeRecovery(host, req2) {
  const real = host.rt.deliver
  let injected = false
  host.rt.deliver = async (args) => {
    if (!injected && args.deferred === true && args.exchangeId === req2.exchangeId) {
      injected = true
      // In flight, not awaited: recovery must meet the delivery already going.
      void real({ fromId: 'a', toId: 'b', sessionId: 'b', text: 'second', role: 'request', exchangeId: req2.exchangeId, deferred: true })
    }
    return real(args)
  }
}

test('recovery does not hand a request back again when the normal path delivered it first', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { seed, logs, req2 } = completedSteerFixture()
  const home = completedSteerHome(t, 'ds-bot-dedup-reconcile-raced', seed)
  const host = await createRestartHost(t, home, logs)
  commitBeforeRecovery(host, req2)
  t.mock.timers.tick(3000)
  await settle(() => host.agentOf('a').calls.length >= 1 && host.agentOf('b').calls.length >= 1)
  await realDelay(30)
  const handed = host.agentOf('b').calls.filter(msg => msg.source.exchangeId === 'req-2' && msg.source.deferred === true)
  assert.equal(handed.length, 1, 'the request is handed back exactly once')
  await host.stop()
})


test('a deferred delivery that failed is sent again on retry in the same run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-retry-'))
  let host
  t.after(async () => {
    await host?.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseSeed()))
  host = await createRestartHost(t, home, new Map())
  const agent = host.agentOf('b')
  const followup = agent.followup
  let follows = 0
  agent.followup = (message) => {
    follows += 1
    if (follows === 1) throw new Error('transient delivery failure')
    followup.call(agent, message)
  }
  const args = { fromId: 'a', toId: 'b', sessionId: 'b', text: 'retry me', role: 'request', exchangeId: 'req-retry', deferred: true }
  await assert.rejects(() => host.rt.deliver(args), /transient delivery failure/)
  await host.rt.deliver(args)
  assert.equal(follows, 2, 'the retry reaches the delivery again')
  assert.equal(host.agentOf('b').calls.filter(msg => msg.source.exchangeId === 'req-retry').length, 1, 'the retry lands in the inbox')
})

test('a concurrent duplicate waits for the delivery already going and shares its failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-concurrent-'))
  let host
  t.after(async () => {
    await host?.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseSeed()))
  host = await createRestartHost(t, home, new Map())
  const agent = host.agentOf('b')
  const followup = agent.followup
  let follows = 0
  agent.followup = (message) => {
    follows += 1
    if (follows === 1) throw new Error('transient delivery failure')
    followup.call(agent, message)
  }
  const args = { fromId: 'a', toId: 'b', sessionId: 'b', text: 'send once', role: 'request', exchangeId: 'req-once', deferred: true }
  const first = host.rt.deliver(args)
  const second = host.rt.deliver({ ...args })
  await assert.rejects(first, /transient delivery failure/)
  await assert.rejects(second, /transient delivery failure/)
  assert.equal(follows, 1, 'the duplicate never starts a second delivery')
  assert.equal(host.agentOf('b').calls.filter(msg => msg.source.exchangeId === 'req-once').length, 0, 'nothing reached the inbox')
})

test('recovery does not hand a request back after its work closed while it checked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { seed, logs } = completedSteerFixture()
  const home = completedSteerHome(t, 'ds-bot-dedup-reconcile-closed', seed)
  const host = await createRestartHost(t, home, logs)
  const held = holdRecoveryResolve(host)
  t.mock.timers.tick(3000)
  await held.gate
  // The work is settled by the normal path while recovery waits on its checks.
  host.rt.closeWork('req-2', 'Writer', 'already answered')
  held.release()
  await settle(() => host.agentOf('a').calls.length >= 1)
  await realDelay(30)
  assert.equal(host.agentOf('b').calls.length, 0, 'a closed work has nothing left to answer')
  await host.stop()
})

// A turn that carried a steered request across a part switch holds it under
// source.joined on the handoff message rather than as a separate user/message.
// A crash between turn/end in the new part and deferred delivery must still recover it.
test('a steered request carried across a part switch via source.joined is recovered after a crash', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-reconcile-handoff-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

  const seed = baseSeed()
  seed.bots.c = { id: 'c', name: 'Lead', role: 'Lead', sessionId: 'c', createdAt: 3 }
  seed.bots.b.segments = [{ sessionId: 'b', endedAt: 10 }]
  seed.bots.b.sessionId = 'b-2'
  seed.works = {
    p1: { from: 'c', to: 'a', open: ['req-1'], results: [], at: 1 },
    p2: { from: 'c', to: 'a', open: ['req-2'], results: [], at: 1 },
    'req-1': { from: 'a', to: 'b', parent: 'p1', open: [], results: [], at: 2 },
    'req-2': { from: 'a', to: 'b', parent: 'p2', open: [], results: [], at: 3 },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const req2 = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'req-2', senderName: 'Chief', senderSessionId: 'a' }
  const handoff = {
    kind: 'bot',
    form: 'relay',
    role: 'request',
    exchangeId: 'req-1',
    senderName: 'Chief',
    senderSessionId: 'a',
    handoff: true,
    resume: true,
    joined: [{ info: req2, text: '[URGENT]\nsecond across switch' }],
  }
  const logs = new Map([
    ['a', []],
    ['b-2', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: handoff, content: [{ type: 'text', text: '# Handoff\nYou were in the middle of a turn.' }] } },
      { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'first answer after switch' }] } } },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
  ])
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: { 'b-2': { botId: 'b', since: 1, trigger: { role: 'request', exchangeId: 'req-1', senderSessionId: 'a' } } },
    queued: {},
  }))

  const host = await createRestartHost(t, home, logs)
  t.mock.timers.tick(3000)
  await settle(() => host.agentOf('a').calls.length >= 1 && host.agentOf('b-2').calls.length >= 1)

  const replies = host.agentOf('a').calls
  assert.equal(replies.filter(msg => msg.source.replyTo === 'req-1').length, 1, 'the primary request is answered once')
  assert.equal(replies.filter(msg => msg.source.replyTo === 'req-2').length, 0, 'the carried request is not answered with the turn\'s text')
  const handed = host.agentOf('b-2').calls
  assert.equal(handed.length, 1, 'the carried steered request is handed back once')
  assert.equal(handed[0].source.exchangeId, 'req-2')
  assert.equal(handed[0].source.role, 'request')
  assert.equal(handed[0].source.deferred, true)
  assert.match(textOf(handed[0]), /\[URGENT\]\nsecond across switch/, 'the carried text is kept verbatim')
  assert.doesNotMatch(textOf(handed[0]), /# Handoff/, 'the handoff body is not re-sent as the steered request')
  assert.equal(host.rt.state.works['req-1'], undefined)
  assert.deepEqual(host.rt.state.works['p2'].open, ['req-2'])
  await host.stop()
})

// While recoverJoinedRequests awaits alreadyAnswered / resolveAgent, a live turn can
// already pick up the deferred exchangeId — clearing queued notes and inbox while the
// work is still open. Recovery must check rt.live before delivering a second copy.
test('recovery does not duplicate a request a newly started live turn already owns', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { seed, logs, req2 } = completedSteerFixture()
  const home = completedSteerHome(t, 'ds-bot-dedup-reconcile-live-owned', seed)
  const host = await createRestartHost(t, home, logs)
  const held = holdRecoveryResolve(host)
  t.mock.timers.tick(3000)
  await held.gate

  // The Bot's next turn starts and reads req-2 while recovery is paused on resolveAgent:
  // unreadOf and agent.inbox are both empty, and req-2's work is still open.
  host.emit('b', 'turn/start', { turn: 2 })
  host.emit('b', 'user/message', {
    content: [{ type: 'text', text: '[Message from Chief · you read it during your last task; answer it now]\nsecond' }],
    source: { ...req2, deferred: true },
  })
  assert.equal(host.rt.unreadOf('b').length, 0)
  assert.equal(host.rt.live.get('b')?.info?.exchangeId, 'req-2')

  held.release()
  await settle(() => host.agentOf('a').calls.length >= 1)
  await realDelay(30)
  assert.equal(host.agentOf('b').calls.length, 0, 'a request already owned by a live turn must not be delivered again')
  await host.stop()
})

test('a Main Bot priority move preserves exactly one durable pending request until actual receipt or removal', async t => {
  const seed = baseSeed()
  seed.prefs.mainBotPreempt = true
  const { home, rt, agents, tool, stepGate, modes, deliveries } = await createLoopRig(t, seed)
  t.after(() => stepGate.resolve())
  await tool('message_bot', { to: 'Writer', message: 'Prepare the report', assignment: true }, 'a')
  await settle(() => modes.callCount >= 1 && rt.live.get('b')?.tool === 'wait_step')
  const send = (exchangeId, priority) => rt.deliver({
    fromId: 'a', toId: 'b', text: 'Please review the source ' + exchangeId,
    role: 'request', exchangeId, priority, steer: false, independentRequest: true,
    boardAssignment: { assignment: true },
  })
  const idOf = item => item?.source?.exchangeId
  const notes = () => rt.unreadOf('b').map(args => args.exchangeId)
  const persisted = () => (JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8')).queued.b ?? []).map(x => x.args.exchangeId)
  const b = agents.get('b')
  await send('ordinary', false)
  await send('priority', true)
  assert.deepEqual(b.inbox.nextTurn.map(idOf), ['priority', 'ordinary'])
  assert.deepEqual(notes(), ['priority', 'ordinary'])
  await settle(() => persisted().join(',') === 'priority,ordinary')
  const cards = await rt.board.store.list({ user: true })
  const urgent = cards.find(card => card.inputId === 'priority')
  assert.equal(urgent.status, 'pending')
  assert.equal(urgent.delivery, 'sent')
  // 真正的撤回仍须从内存和落盘队列移除，保留同轮其他请求。
  assert.equal(b.inbox.remove(b.inbox.nextTurn.find(m => idOf(m) === 'ordinary').id), true)
  assert.deepEqual(notes(), ['priority'])
  await settle(() => persisted().join(',') === 'priority')
  await rt.board.settled()
  const discarded = await rt.board.store.get({ user: true }, cards.find(card => card.inputId === 'ordinary').id)
  assert.equal(discarded.status, 'ended')
  assert.equal(discarded.delivery, 'stopped')
  assert.ok(discarded.reason)
  assert.equal((await rt.board.store.get({ user:true }, urgent.id)).status, 'pending')
  modes.b = 'success'
  stepGate.resolve()
  await settle(() => deliveries.some(row => row.source.exchangeId === 'priority'))
  await settle(() => !notes().includes('priority') && !persisted().includes('priority'))
  assert.equal(deliveries.filter(row => row.source.exchangeId === 'priority').length, 1)
  assert.equal(deliveries.some(row => row.source.exchangeId === 'ordinary'), false)
})

test('a refused formal assignment cannot be silently sent again on restart', async t => {
  const { rt, agents, stepGate } = await createLoopRig(t)
  t.after(() => stepGate.resolve())
  t.mock.method(agents.get('b'), 'followup', () => { throw new Error('Declined by the receiving queue') })
  const send = () => rt.deliver({
    fromId:'a', toId:'b', text:'Prepare a report', role:'request', exchangeId:'refused',
    independentRequest:true, steer:false, boardAssignment:{ assignment:true },
  })
  await assert.rejects(send, /Declined/)
  const [card] = await rt.board.store.list({ user:true })
  assert.equal(card.status,'ended')
  assert.equal(card.delivery,'failed')
  assert.deepEqual(rt.unreadOf('b'),[])
  await assert.rejects(send, /closed|stopped/)
  assert.equal(agents.get('b').followup.mock.callCount(),1)
  assert.deepEqual(rt.unreadOf('b'),[])
})

test('a missing task parent or failed reservation never sneaks through restart recovery', async t => {
  const { rt, agents, stepGate } = await createLoopRig(t)
  t.after(() => stepGate.resolve())
  t.mock.method(agents.get('b'),'followup', () => { throw new Error('Should not reach the inbox') })
  const send = (exchangeId, parentId) => rt.deliver({
    fromId:'a', toId:'b', text:'Prepare a report', role:'request', exchangeId,
    independentRequest:true, steer:false, boardAssignment:{ assignment:true, parentId },
  })
  await assert.rejects(send('missing-parent', 'T-123456789abc'), {code:'BOARD_DELIVERY_REFUSED'})
  assert.deepEqual(rt.unreadOf('b'), [])
  t.mock.method(rt.board.store,'offer',async () => { throw new Error('disk unavailable') })
  await assert.rejects(send('missing-reservation'), {code:'BOARD_DELIVERY_REFUSED'})
  assert.equal(agents.get('b').followup.mock.callCount(), 0)
  assert.deepEqual(rt.unreadOf('b'), [])
  assert.equal((await rt.board.store.list({user:true})).length, 0)
  assert.ok([...rt.board.warnings.values()].some(row => row.botId === 'b' && row.reason.includes('disk unavailable')))
})

test('separate explicit goals never replace one another in a busy recipient inbox without request IDs', async t => {
  const { rt, tool, agents, stepGate, modes } = await createLoopRig(t)
  t.after(() => stepGate.resolve())
  const send = message => tool('message_bot',{ to:'Writer', when:'queue', message },'a')
  await send('Prepare the first outline')
  await settle(() => modes.callCount >= 1 && rt.live.get('b')?.tool === 'wait_step')
  await send('Review the data quality')
  await send('Write the next appendix')
  const pending = (await rt.board.store.list({ user:true })).filter(x=>x.status==='pending')
  assert.equal(pending.length, 2)
  const messages = agents.get('b').inbox.nextTurn.filter(m => m.source?.role === 'request')
  assert.equal(messages.length, 2)
  assert.ok(messages.every(m => m.source.independentRequest === true))
  assert.equal(new Set(messages.map(m=>m.source.exchangeId)).size, 2)
  const remove = messages.find(m => m.source.exchangeId === pending[0].inputId)
  assert.equal(agents.get('b').inbox.remove(remove.id), true)
  await rt.board.settled()
  assert.equal((await rt.board.store.get({user:true},pending[0].id)).delivery,'stopped')
  assert.equal((await rt.board.store.get({user:true},pending[1].id)).delivery,'sent')
  modes.b = 'success'
  stepGate.resolve()
})

for (const afterInsert of [false, true]) test('reorder while insertion throws ' + (afterInsert ? 'after commit' : 'before commit') + ' keeps one delivery', async t => {
  const seed = baseSeed()
  seed.prefs.mainBotPreempt = true
  const { rt, agents, tool, stepGate, modes } = await createLoopRig(t, seed)
  t.after(() => stepGate.resolve())
  await tool('message_bot', { to:'Writer', message:'Prepare the report', assignment:true }, 'a')
  await settle(() => modes.callCount >= 1 && rt.live.get('b')?.tool === 'wait_step')
  const send = (exchangeId, priority) => rt.deliver({
    fromId:'a',toId:'b',text:'Please review ' + exchangeId,role:'request',exchangeId,priority,
    steer:false,independentRequest:true,boardAssignment:{ assignment:true },
  })
  const inbox = agents.get('b').inbox
  await send('ordinary',false)
  const prepend = inbox.prepend.bind(inbox)
  t.mock.method(inbox,'prepend', (...args) => {
    if (afterInsert) prepend(...args)
    throw new Error('dispatch interrupted')
  })
  await send('priority',true)
  assert.equal(inbox.prepend.mock.callCount(),1)
  const expected = afterInsert ? ['priority','ordinary'] : ['ordinary','priority']
  assert.deepEqual(inbox.nextTurn.map(m=>m.source.exchangeId),expected)
  assert.deepEqual(rt.unreadOf('b').map(m=>m.exchangeId),expected)
  await rt.board.settled()
  const pending = (await rt.board.store.list({user:true})).filter(x=>x.status==='pending')
  assert.equal(pending.length,2)
  assert.ok(pending.every(x=>x.delivery==='sent'))
  modes.b = 'success'
  stepGate.resolve()
})

test('board journey reaches the receiving agents, child acceptance and an explicit user verdict through real DSH turns', async t => {
  const { rt, agents, tool, modes, controller } = await createLoopRig(t)
  const cards = () => rt.board.store.list({user:true})
  const detail = id => rt.board.store.get({user:true},id)
  const calls = []
  controller.prompt = async ({sessionId,requestId,content}) => {
    calls.push({sessionId,requestId})
    agents.get(sessionId).followup(createUserMessage({content,source:{kind:'user',rpcId:requestId}}))
    return {accepted:true}
  }
  const send = async ({sessionId,requestId,text}) => {
    await rt.sendUser({sessionId,requestId,content:[{type:'text',text}]})
    return {ok:true}
  }
  const enter = []
  const problems = []
  const board = (seat,args) => tool('task_board',args,seat).then(JSON.parse)
  let parent, child
  modes.b = 'success'
  modes.reply = async ({sessionId}) => {
    try {
      const mine = (await cards()).find(c=>c.botId===sessionId)
      enter.push([sessionId,mine?.status])
      assert.ok(mine)
      if (sessionId === 'b') {
        assert.equal(mine.parentId,parent.id)
        assert.equal(mine.issuerId,'a')
        assert.equal(mine.status,'doing')
        const summary = 'Regression checks passed in the test fixture'
        const submitted = await board('b',{id:mine.id,action:'submit',evidence:['message:next'],summary})
        assert.equal(submitted.awaitingConclusion,true)
        child = mine.id
        return summary
      }
      if (!parent) {
        assert.equal(mine.status,'doing')
        parent = mine
        await tool('message_bot',{to:'Writer',message:'Review the regression checks',assignment:true,when:'queue'},'a')
        return 'Waiting for review'
      }
      if (mine.status==='doing' && mine.progress.done===1) {
        const summary = 'The artifact was built and the independent review passed'
        await board('a',{id:mine.id,action:'submit',evidence:['message:next'],summary})
        return summary
      }
      return 'Acknowledged'
    } catch (error) { problems.push(error); return 'Fixture failed' }
  }
  const reach = async check => {
    for (let i=0;i<300;i++) {
      if (problems.length) throw problems[0]
      if (await check()) return
      await realDelay(20)
    }
    assert.fail(JSON.stringify({enter,cards:(await cards()).map(x=>[x.status,x.delivery,x.reason]),warnings:[...rt.board.warnings.values()]}))
  }
  const input = {botId:'a',title:'Produce the reviewed build',criteria:'A second Bot must verify it',requestId:'board-one',confirmed:true}
  const ticket = await rt.board.handle('board-dispatch',input,send)
  await reach(async()=>child && (await detail(child)).status==='review')
  const reviewed = await detail(child)
  assert.equal(ticket.id,parent.id)
  assert.match(reviewed.deliveries[0].evidence[0],/^message:(?!next$).+/)
  assert.deepEqual((await detail(parent.id)).progress,{done:0,total:1})
  const acceptance = {action:'accept',id:child,deliveryId:reviewed.deliveries[0].id}
  await assert.rejects(rt.board.handle('board-action',{...acceptance,confirmed:true},send))
  assert.equal((await board('a',acceptance)).status,'done')
  assert.deepEqual((await detail(parent.id)).progress,{done:1,total:1})
  await send({sessionId:'a',requestId:'board-follow',text:'继续 ' + parent.id})
  await reach(async()=>(await detail(parent.id)).status==='review')
  assert.equal((await cards()).length,2)
  assert.equal((await rt.board.handle('board-dispatch',input,send)).id,parent.id)
  assert.equal(calls.length,2)
  await send({sessionId:'a',requestId:'board-ok',text:parent.id + ' 验收通过'})
  await reach(async()=>(await detail(parent.id)).status==='done')
  assert.equal((await cards()).length,2)
  assert.equal((await detail(parent.id)).runs.length,2)
  assert.deepEqual((await detail(parent.id)).progress,{done:1,total:1})
  assert.equal((await detail(child)).runs.length,1)
})

test('a unified group task report returns only to its verified room, never to the private conversation', async t => {
  const { home, rt, modes, deliveries, tool } = await createLoopRig(t)
  modes.b = 'success'
  const room = rt.state.rooms.r = { id:'r', name:'Project', members:['a','b'], admin:'a', log:[], seq:0 }
  const bot = rt.botOf('b')
  const full = 'Example review. '.repeat(260) + 'End of report.'
  mkdirSync(join(home, 'task-reports'), { recursive: true })
  writeFileSync(join(home, 'task-reports', 'k_test.txt'), full)
  bot.tasks = [
    { id:'k_test', roomId:room.id, from:'b', title:'Review', status:'completed', reportFile:'k_test.txt', endedAt:Date.now() },
    { id:'k_other', roomId:'other', from:'b', status:'completed', endedAt:Date.now() },
  ]
  const routed = []
  let owner, report, unrelated, board
  modes.reply = async () => {
    owner = rt.activeRoomOf('b')
    report = await tool('task_read', { task: deliveries[0].source.taskId }, 'b')
    unrelated = await tool('task_read', { task: 'k_other' }, 'b')
    board = await tool('group_task', { action: 'show' }, 'b')
    return 'Group report finished'
  }
  t.mock.method(rt,'lateRoomReply',async (sessionId, info, text) => {
    routed.push([sessionId,info.roomId,text])
  })
  await rt.deliver({ toId:'b',sessionId:'b',role:'task-report',roomId:'r',taskId:'k_test',text:'Group summary',recordExchange:false })
  await settle(() => deliveries.length > 0 && !rt.live.get('b')?.turn)
  const source = deliveries[0].source
  assert.deepEqual(owner,{botId:'b',roomId:'r',unified:true})
  assert.equal(report, 'k_test · Review · completed\n\n' + full)
  assert.match(unrelated, /No such task of yours/)
  assert.match(await tool('task_read', { task: 'k_test' }, 'b'), /No such task of yours/)
  assert.match(board, /^Tasks in "Project"/)
  assert.equal(source.unifiedBrain,true)
  assert.deepEqual(routed,[['b','r','Group report finished']])
  assert.ok(rt.state.exchangeTurns.b?.includes(1))
  assert.equal(rt.activeRoomOf('b'),undefined)
  assert.equal(rt.activeRoomOf('a',source),undefined)
  for (const change of [{ taskId:'different' }, {roomId:'other'}, {senderSessionId:'a'}, {audience:'user'}, {role:'reply'}]) {
    assert.equal(rt.activeRoomOf('b',{...source,...change}),undefined)
  }
  room.members=['a']
  assert.equal(rt.activeRoomOf('b',source),undefined)
  room.members=['a','b']
  rt.botOf('a').private=true
  assert.equal(rt.activeRoomOf('b',source),undefined)
  delete rt.botOf('a').private
  bot.tasks[0].roomId=undefined
  assert.equal(rt.activeRoomOf('b',source),undefined)
})

for (const location of ['recovery notes', 'next-turn', 'next-step']) {
  test('startup expires only unread requests before waking ' + location, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const home = mkdtempSync(join(tmpdir(), 'ds-bot-expiry-'))
    const seed = baseSeed()
    const expiresAt = Date.now() - 5000
    const request = { role: 'request', fromId: 'a', toId: 'b', text: 'Draft the plan', independentRequest: true }
    const lost = { ...request, exchangeId: 'expired', expiresAt }
    const live = { ...request, exchangeId: 'valid', expiresAt: Date.now() + 60_000 }
    seed.works = { expired: { from: 'a', to: 'b', open: [], results: [], at: Date.now() - 7000 } }
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
    writeFileSync(join(home, 'inflight.json'), JSON.stringify({
      turns: {}, queued: { b: [lost, live].map(args => ({ args, at: Date.now() - 6000 })) },
    }))
    const host = await createRestartHost(t, home, new Map())
    t.after(async () => {
      await host.stop()
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })
    const { rt } = host
    const offered = await rt.board.store.offer([lost, live].map(args => ({
      source: 'bot', botId: 'b', issuerId: 'a', sessionId: 'b', title: args.text,
      inputId: args.exchangeId, delivery: 'sent',
    })))
    const agent = host.agentOf('b')
    const wakes = []
    const items = location === 'recovery notes' ? [] : [lost, live].map(args => ({
      id: 'msg-' + args.exchangeId, source: { ...args, kind: 'bot', senderSessionId: 'a' },
    }))
    agent.inbox = {
      nextStep: location === 'next-step' ? items : [],
      nextTurn: location === 'next-turn' ? items : [],
      get hasPending() { return items.length > 0 },
      remove(id) {
        const index = items.findIndex(item => item.id === id)
        if (index < 0) return false
        items.splice(index, 1)
        return true
      },
    }
    agent.phase = { kind: 'idle' }
    agent.wakeDriver = () => wakes.push(items.map(m => m.source.exchangeId))
    const reconciliation = t.mock.method(rt, 'reconcileTasksAfterRestart')
    t.mock.timers.tick(3000)
    // 恢复会原子写入收据。模拟时钟也要推进 Windows 正在替换文件时的有限重试。
    await settle(() => {
      if (reconciliation.mock.callCount()) return true
      t.mock.timers.tick(25)
      return false
    }, 10000)
    await reconciliation.mock.calls[0].result
    await rt.board.settled()
    assert.deepEqual(agent.calls.map(row => row.source.exchangeId), location === 'recovery notes' ? ['valid'] : [])
    assert.deepEqual(wakes, location === 'recovery notes' ? [] : [['valid']])
    assert.equal(rt.state.works?.expired, undefined)
    const [closed, pending] = await Promise.all(offered.map(c => rt.board.store.get({user:true}, c.id)))
    assert.deepEqual([closed.status, closed.delivery, closed.reason], ['ended', 'stopped', 'Request expired'])
    assert.equal(pending.status, 'pending')
    await host.stop()
    const snapshot = JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8'))
    assert.deepEqual(snapshot.queued.b.map(item => item.args.exchangeId), ['valid'])
  })
}

test('an isolated node test host has no access to the Windows account backend', async t => {
  const { AgyAccountManager } = await import('../src/host/local-agents/agy-accounts.js')
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-test-profile-'))
  const calls = []
  // 验证启动时传入的依赖，不启动真实账号监听。
  t.mock.method(AgyAccountManager.prototype, 'startWatching', function () { calls.push(this.supported()) })
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseSeed()))
  const host = await createRestartHost(t, home, new Map())
  t.after(async () => {
    await host.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  assert.deepEqual(calls, [false])
})

for (const [when, activePriority, priority, explicit] of [
  ['now', true, true, true], ['now', false, true, true], ['queue', true, true, true],
  ['now', true, true, false], ['now', false, false, true], ['now', false, false, false],
]) {
  test(`priority receipt: ${when} ${priority ? 'priority' : 'standard'} ${explicit ? 'explicit' : 'inferred'} during ${activePriority ? 'priority' : 'ordinary'} work`, async t => {
    const seed = baseSeed()
    seed.prefs.mainBotPreempt = true
    const { home, rt, agents, tool, stepGate, modes, deliveries } = await createLoopRig(t, seed)
    t.after(() => stepGate.resolve())
    const send = (message, urgent, timing, assignment = true) => tool('message_bot', {
      to: 'Writer', message, priority: urgent, when: timing, assignment,
    }, 'a')
    await send('Prepare the first report', activePriority, 'now')
    await settle(() => modes.callCount >= 1 && rt.live.get('b')?.tool === 'wait_step')
    const sent = await send('Review the second report and deliver a written summary', priority, when, explicit)
    const { nextStep, nextTurn:pending } = agents.get('b').inbox
    assert.equal(nextStep.length, 0)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].source.mainBotPriority === true, priority)
    const cards = JSON.parse(readFileSync(join(home, 'task-board-v1.json'), 'utf8')).cards
    assert.equal(cards.length, 2)
    assert.equal(cards.find(c => c.inputId === pending[0].source.exchangeId)?.status, 'pending')
    assert.match(sent, /Queued for Writer/)
    if (priority) {
      assert.match(sent, /with Main Bot priority/)
      assert.match(sent, /read and interruption are unconfirmed/i)
      assert.match(sent, /equal-priority/i)
    } else assert.doesNotMatch(sent, /with Main Bot priority/)
    assert.doesNotMatch(sent, /it yields|it reads your message right after|handle your message first/)
    const input = pending[0].source.exchangeId
    modes.b = 'success'
    stepGate.resolve()
    await settle(() => deliveries.some(row => row.source.exchangeId === input))
    // 收件事件先于登记工具。等接单持久化及处理回合结束后，再核对次数。
    const matching = () => JSON.parse(readFileSync(join(home, 'task-board-v1.json'), 'utf8')).cards.filter(c => c.inputId === input)
    await settle(() => matching().some(c => c.registeredAt) && rt.live.get('b')?.turn === undefined)
    const events = () => agents.get('b').session.snapshotEvents().filter(e => e.type === 'turn/end')
    await settle(() => events().length >= 2)
    await rt.board.settled()
    assert.deepEqual(events().map(e => e.data.reason.kind), ['completed','completed'])
    assert.equal(rt.board.warnings.size, 0)
    const results = matching()
    assert.equal(results.length, 1)
    assert.equal(results[0].events.filter(e => e.action === 'register').length, 1)
    assert.equal(deliveries.filter(row => row.source.exchangeId === input).length, 1)
  })
}

test('a busy receiver actually admits three priority orders then an older one and checks in exactly once per input',async t=>{
  const seed=baseSeed()
  seed.prefs.mainBotPreempt=true
  const {rt,agents,tool,stepGate,modes,deliveries}=await createLoopRig(t,seed)
  t.after(()=>stepGate.resolve())
  const b=agents.get('b')
  b.ctx.on('agent/inbox/claimed',payload=>{
    for(const listener of rt.ctx.listeners.get('agent/inbox/claimed')??[]) listener(payload)
  })
  await tool('message_bot',{to:'Writer',message:'Prepare a fixture report',assignment:true},'a')
  await settle(()=>modes.callCount>=1&&rt.live.get('b')?.tool==='wait_step')
  const requests=['first','second','p1','p2','p3','p4','p5','p6','p7']
  const send=exchangeId=>rt.deliver({fromId:'a',toId:'b',text:'Produce the fixture report '+exchangeId,
    role:'request',exchangeId,priority:exchangeId.startsWith('p'),steer:false,independentRequest:true,
    boardAssignment:{assignment:true}})
  for(const id of requests) await send(id)
  const order=()=>deliveries.filter(row=>row.sessionId==='b'&&requests.includes(row.source.exchangeId)).map(x=>x.source.exchangeId)
  assert.deepEqual(order(),[])
  assert.equal(b.inbox.nextTurn.filter(m=>m.source.mainBotPriority===true).length,3)
  modes.b='success'
  stepGate.resolve()
  await settle(()=>order().length===requests.length,7500)
  assert.deepEqual(order(),['p1','p2','p3','first','p4','p5','p6','second','p7'])
  await settle(()=>!rt.unreadOf('b').some(x=>requests.includes(x.exchangeId)))
  await rt.board.settled()
  const cards=await rt.board.store.list({user:true})
  for(const id of requests) {
    const bound=cards.filter(x=>x.inputId===id)
    assert.equal(bound.length,1)
    const live=await rt.board.store.get({user:true},bound[0].id)
    assert.equal(live.runs.filter(x=>x.inputId===id&&Number.isSafeInteger(x.checkedAt)).length,1)
    assert.equal(live.delivery,'delivered')
  }
})

test('ordinary work arriving in an existing burst does not starve on the real receiving loop',async t=>{
  const seed=baseSeed()
  seed.prefs.mainBotPreempt=true
  const {rt,agents,tool,stepGate,modes,deliveries}=await createLoopRig(t,seed)
  t.after(()=>stepGate.resolve())
  const b=agents.get('b')
  b.ctx.on('agent/inbox/claimed',payload=>{
    for(const listener of rt.ctx.listeners.get('agent/inbox/claimed')??[]) listener(payload)
  })
  await tool('message_bot',{to:'Writer',message:'Prepare a fixture report',assignment:true},'a')
  await settle(()=>modes.callCount>=1&&rt.live.get('b')?.tool==='wait_step')
  const requests=['p1','p2','p3','p4','p5','p6','p7','first','second']
  const send=exchangeId=>rt.deliver({fromId:'a',toId:'b',text:'Produce the fixture report '+exchangeId,
    role:'request',exchangeId,priority:exchangeId.startsWith('p'),steer:false,independentRequest:true,
    boardAssignment:{assignment:true}})
  for(const id of requests) await send(id)
  const order=()=>deliveries.filter(row=>row.sessionId==='b'&&requests.includes(row.source.exchangeId)).map(x=>x.source.exchangeId)
  assert.deepEqual(order(),[])
  assert.equal(b.inbox.nextTurn.length,9)
  modes.b='success'
  stepGate.resolve()
  await settle(()=>order().length===requests.length,7500)
  assert.deepEqual(order(),['p1','p2','p3','first','p4','p5','p6','second','p7'])
  await settle(()=>!rt.unreadOf('b').some(x=>requests.includes(x.exchangeId)))
  await rt.board.settled()
  const recorded=b.session.snapshotEvents().filter(e=>e.type==='plugin:ds-bot/priority-rotation')
  assert.equal(recorded.length,1)
  assert.doesNotMatch(JSON.stringify(recorded),/fixture report/)
  const cards=await rt.board.store.list({user:true})
  for(const id of requests) {
    const bound=cards.filter(x=>x.inputId===id)
    assert.equal(bound.length,1)
    const live=await rt.board.store.get({user:true},bound[0].id)
    assert.equal(live.runs.filter(x=>x.inputId===id&&Number.isSafeInteger(x.checkedAt)).length,1)
    assert.equal(live.delivery,'delivered')
  }
})

for(const mode of ['complete','missing','expired','wrong-target']) test('cold stop notice verification '+mode+' neither resends nor changes the peer ledger',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const home=mkdtempSync(join(tmpdir(),'ds-stop-verified-'))
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:4}))
  const state=baseSeed()
  const ask={id:'ask',role:'request',from:'a',to:'b',time:10,text:'Report one result'}
  const early={id:'early',role:'reply',from:'b',to:'a',replyTo:'ask',time:20,text:'Writer was stopped before it completed your message. Its partial output was retained and was not delivered as an answer.'}
  const later={...early,id:'later',time:40,text:'Final verified answer'}
  const book=[ask,{id:'ask',event:'delivered',sessionId:'b',time:11},early,later]
  if(mode!=='missing')book.push({id:'later',event:'delivered',sessionId:mode==='wrong-target'?'b':'a',time:41})
  mkdirSync(join(home,'ledger'))
  const path=join(home,'ledger','pair-a-b.jsonl')
  const initial=book.map(row=>JSON.stringify(row)).join('\n')+'\n'
  writeFileSync(path,initial)
  const entries=[]
  const emit=(type,data)=>entries.push({type,data,seq:entries.length,time:23+entries.length*4})
  function take(record,turn){
    const message={role:'user',id:'msg-'+record.id,source:{kind:'bot',form:'relay',role:'reply',senderSessionId:'b',
      senderName:'Writer',exchangeId:record.id,replyTo:record.replyTo},content:[{type:'text',
      text:'[Internal peer receipt from Writer · the original exchange is closed.]\n'+record.text}]}
    emit('agent/inbox/spliced',{target:'next-turn',start:0,inserted:[message]})
    emit('turn/start',{turn})
    emit('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]})
    emit('user/message',message)
  }
  take(early,3)
  emit('turn/end',{turn:3,reason:{kind:'aborted',reason:{kind:'disposed'}}})
  take(later,4)
  emit('assistant/message',{turn:4,message:{role:'assistant',content:[{type:'reasoning',text:'local test'},{type:'text',text:'[PASS]'}]}})
  emit('turn/end',{turn:4,reason:{kind:mode==='expired'?'error':'completed'}})
  const retained={sessionId:'a',record:{botId:'a',turn:3,startSeq:1,since:27,trigger:{role:'reply',exchangeId:'early',replyTo:'ask',senderSessionId:'b'}}}
  const journal=join(home,'inflight.json')
  writeFileSync(journal,JSON.stringify({turns:{},queued:{},recoveryTurns:[retained]}))
  writeFileSync(join(home,'state.json'),JSON.stringify(state))
  const host=await createRestartHost(t,home,new Map([['a',entries],['b',[]]]))
  host.agentOf('a').session.seq=entries.length
  try {
    t.mock.timers.tick(3000)
    await settle(()=>host.rt.boardQueueClear())
    assert.equal(host.agentOf('a').calls.length,0)
    assert.equal(host.agentOf('b').calls.length,0)
  } finally { await host.stop() }
  const saved=JSON.parse(readFileSync(journal,'utf8'))
  assert.deepEqual(saved.recoveryTurns,mode==='complete'?[]:[retained])
  assert.equal(readFileSync(path,'utf8'),initial)
})

for(const shape of ['unavailable','truncated','budget','already','empty'])test('an archived reply history that is '+shape+' preserves the correct recovery obligation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const home=mkdtempSync(join(tmpdir(),'ds-recover-cut-'))
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:4}))
  const seed=baseSeed(),exchangeId='ex-archive',prior='a-previous'
  seed.bots.a.segments=[{sessionId:prior,endedAt:29}]
  seed.works={[exchangeId]:{from:'a',to:'b',open:[],results:[],at:1}}
  const trigger={role:'request',exchangeId,senderSessionId:'a'}
  const retained={sessionId:'b',record:{botId:'b',since:3,turn:1,startSeq:0,trigger}}
  const journal=join(home,'inflight.json')
  writeFileSync(join(home,'state.json'),JSON.stringify(seed))
  writeFileSync(journal,JSON.stringify({turns:{},queued:{},recoveryTurns:[retained]}))
  const entries=[
    {type:'turn/start',time:3,seq:0,data:{turn:1}},
    {type:'user/message',time:4,seq:1,data:{id:'held',source:{kind:'bot',form:'relay',senderName:'Chief',...trigger},content:[{type:'text',text:'[Message from Chief]\nCheck A'}]}},
    {type:'assistant/message',time:11,seq:2,data:{message:{content:[{type:'text',text:'The result A'}]}}},
    {type:'turn/end',time:12,seq:3,data:{turn:1,reason:{kind:'completed'}}},
  ]
  const stamp={type:'user/message',time:13,seq:0,data:{id:'reply',content:[{type:'text',text:'The result A'}],source:{
    kind:'bot',form:'relay',senderSessionId:'b',replyTo:exchangeId,exchangeId:'returned',role:'reply'}}}
  const logs=new Map([['a',[]],['b',entries]])
  let reads=0
  const priorEvents=shape==='already'?[stamp]:shape==='truncated'?[{...stamp,seq:9,data:{}}]:[]
  const sessionQuery={observeSession:async id=>{
    if(id===prior){
      reads++
      if(['unavailable','budget'].includes(shape))throw new Error('fixture archive unavailable')
    }
    const events=id===prior?priorEvents:logs.get(id)??[]
    return {header:{id},source:'prepared',events,cursor:events.length-1,[Symbol.dispose](){}}
  }}
  const host=await createRestartHost(t,home,logs,{sessionQuery})
  host.ctx.sessionController.page=async({address,beforeSeq})=>{
    if(address.sessionId!==prior){
      const evs=(logs.get(address.sessionId)??[]).filter(e=>beforeSeq===undefined||e.seq<beforeSeq)
      return {cursor:evs.at(-1)?.seq??-1,records:evs.map(event=>({event})),hasMore:false}
    }
    reads++
    if(shape==='unavailable')throw new Error('simulated timeout')
    if(shape==='budget')return {cursor:500,records:[{event:{type:'step/start',seq:(beforeSeq??501)-1,data:{}}}],hasMore:true}
    return {cursor:priorEvents.at(-1)?.seq??-1,records:priorEvents.map(event=>({event})),hasMore:false}
  }
  let calls
  try {
    t.mock.timers.tick(3000)
    await settle(()=>host.rt.boardQueueClear())
    calls=host.agentOf('a').calls
    assert.equal(host.agentOf('b').calls.length,0)
  }finally{await host.stop()}
  assert.ok(reads>0,'the declared older conversation was consulted')
  assert.equal(calls.length,shape==='empty'?1:0)
  assert.deepEqual(JSON.parse(readFileSync(journal,'utf8')).recoveryTurns,
    ['empty','already'].includes(shape)?[]:[retained])
})

for (const mode of ['shared','concurrent-ledger','invalid-cursor','wrong-session','wrong-owner','canceled-notice','abort-header','retries','no-answer','placeholder','work-alert','replay-empty','no-header','no-cursor','interrupted-notice','peer-already','peer-incomplete']) {
  test('concurrent recovery qualified by recipient history: '+mode,async t=>{
    t.mock.timers.enable({apis:['setTimeout']})
    const home=mkdtempSync(join(tmpdir(),'ds-twin-recovery-'))
    t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:4}))
    const seed=baseSeed(),prior='a-before'
    seed.bots.a.segments=[{sessionId:prior,endedAt:61}]
    seed.bots.c={id:'c',name:'Judge',role:'Check',sessionId:'c',createdAt:4}
    const logs=new Map([['a',[]]])
    const retained=[]
    seed.works={}
    for (const id of ['b','c']){
      const exchangeId='ask-'+id
      const trigger={role:'request',exchangeId,senderSessionId:'a',...(mode.startsWith('peer-')?{peerRequest:true}:{})}
      retained.push({sessionId:id,record:{botId:id,since:4,turn:1,startSeq:0,trigger}})
      if(!mode.startsWith('peer-'))seed.works[exchangeId]={from:'a',to:id,open:[],results:[],at:2}
      logs.set(id,[
        {seq:0,time:4,type:'turn/start',data:{turn:1}},
        {seq:1,time:5,type:'user/message',data:{id:'in-'+id,source:{kind:'bot',form:'relay',senderName:'Chief',...trigger},content:[{type:'text',text:'[Message from Chief]\nPlease check'}]}},
        {seq:2,time:15,type:'assistant/message',data:{message:{content:[{type:'text',text:'Verified '+id}]}}},
        {seq:3,time:16,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}},
      ])
    }
    const journal=join(home,'inflight.json')
    writeFileSync(journal,JSON.stringify({turns:{},queued:{},recoveryTurns:retained}))
    writeFileSync(join(home,'state.json'),JSON.stringify(seed))
    const begun=Promise.withResolvers(),allow=Promise.withResolvers()
    let count=0,released=0
    const sessionQuery={observeSession:async (id,options)=>{
      if(id!==prior)return {source:'prepared',header:{id},cursor:(logs.get(id)??[]).length-1,events:logs.get(id)??[],[Symbol.dispose](){}}
      assert.equal(options.projectionMode,'none')
      count++
      begun.resolve()
      await allow.promise
      const resultOf=id=>{
        const result=mode==='canceled-notice'?seed.bots[id].name+' was stopped before it completed your message. Its partial output was retained and was not delivered as an answer.'
        :mode==='abort-header'?'[Reply from Writer]\nWriter was stopped before it could answer your message.'
        :mode==='interrupted-notice'?'[Reply from Writer]\nWriter was interrupted by a restart before it could answer your message.'
        :mode==='retries'?'[Internal peer receipt from Writer · recovery]\nWriter could not answer your message after automatic retries: its model call failed (err).'
        :mode==='no-answer'?'[Reply from Writer]\nWriter ended without answering your question. No substantive answer was produced; the original work remains unfinished.'
        :mode==='placeholder'?'[Internal peer receipt from Writer · the original exchange is closed.]\n[PASS]'
        :mode==='work-alert'?'[Work alert from Writer · the assignment is still open.]\nPlease check'
        :mode==='replay-empty'?'[Internal peer receipt · recovery of the same delivered reply]\n[Host instruction] This exchange is closed.\n[Original peer result follows.]\n[PASS]'
        :'Verified '+id
        return result
      }
      const events=mode==='concurrent-ledger'?[]:['b','c'].map((from,seq)=>({
        seq,time:20+seq,type:'user/message',data:{id:'reply-'+from,source:{kind:'bot',form:'relay',
          role:'reply',exchangeId:'ok-'+from,replyTo:'ask-'+from,senderSessionId:mode==='wrong-owner'?'other':from,...(mode==='work-alert'?{workAlert:true}:{})},
          content:[{type:'text',text:resultOf(from)}]}
      }))
      return {source:'prepared',header:mode==='no-header'?undefined:{id:mode==='wrong-session'?'elsewhere':id},events,
        cursor:mode==='no-cursor'?undefined:['invalid-cursor','peer-incomplete'].includes(mode)?10:events.length-1,[Symbol.dispose](){released++}}
    }}
    const host=await createRestartHost(t,home,logs,{sessionQuery})
    try {
      t.mock.timers.tick(3000)
      await Promise.race([begun.promise,realDelay(600)])
      assert.equal(count,1)
      await realDelay(35)
      assert.equal(count,1)
      if(mode==='concurrent-ledger') {
        for(const from of ['b','c']){
          const book='pair-a-'+from
          const item={from,to:'a',id:'new-'+from,text:'Verified '+from,time:35,role:'reply',replyTo:'ask-'+from}
          host.rt.ledger.append(book,item)
          host.rt.ledger.append(book,{id:item.id,event:'delivered',time:36,sessionId:'a'})
        }
        await host.rt.ledger.flush()
      }
      allow.resolve()
      await settle(()=>host.rt.boardQueueClear())
      assert.equal(count,1)
      assert.equal(released,1)
      for(const id of ['a','b','c'])assert.equal(host.agentOf(id).calls.length,0)
    }finally{allow.resolve();await host.stop()}
    const saved=JSON.parse(readFileSync(journal,'utf8')).recoveryTurns
    assert.deepEqual(saved.map(x=>x.sessionId).sort(),['shared','concurrent-ledger','peer-already'].includes(mode)?[]:['b','c'])
  })
}

for(const cause of ['busy','wrong-target','missing-cursor','incomplete-claim'])test('a peer background task remains unsettled without a reliable receipt cut: '+cause, async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const home=mkdtempSync(join(tmpdir(),'ds-receipt-task-'))
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:20}))
  const seed=baseSeed()
  seed.bots.b.tasks=[{id:'t1',sessionId:'b-task',title:'Peer request',origin:'bot-handoff',status:'running',exchangeId:'child'}]
  seed.works={child:{from:'a',to:'b',open:[],results:[],at:1}}
  seed.bots.a.segments=[{sessionId:'previous',endedAt:1}]
  const trigger={kind:'bot',role:'request',exchangeId:'child',senderSessionId:'a'}
  const logs=new Map([['b-task',[
    {seq:0,type:'turn/start',time:1,data:{turn:1}},
    {seq:1,type:'user/message',time:2,data:{id:'q',source:trigger}},
    {seq:2,type:'assistant/message',time:3,data:{message:{content:[{type:'text',text:'Subtask completed.'}]}}},
    {seq:3,type:'turn/end',time:4,data:{turn:1,reason:{kind:'completed'}}},
  ]]])
  const journal=join(home,'inflight.json')
  const checkpoint={sessionId:'b-task',record:{botId:'b',turn:1,since:1,startSeq:0,trigger}}
  writeFileSync(join(home,'state.json'),JSON.stringify(seed))
  writeFileSync(journal,JSON.stringify({turns:{},queued:{},recoveryTurns:[checkpoint]}))
  let attempts=0,broken=true
  const sessionQuery={observeSession:async id=>{
    const events=logs.get(id)??[]
    const suspect=broken && id==='previous'
    if(suspect){
      attempts++
      if(cause==='busy')throw Error('fixture busy')
      if(cause==='incomplete-claim')return {source:'prepared',header:{id},cursor:0,events:[{seq:0,type:'user/message'}],[Symbol.dispose](){}}
    }
    return {source:'prepared',header:{id:suspect&&cause==='wrong-target'?'somewhere':id},
      cursor:suspect&&cause==='missing-cursor'?undefined:events.length-1,events,[Symbol.dispose](){}}
  }}
  const first=await createRestartHost(t,home,logs,{sessionQuery})
  try {
    t.mock.timers.tick(3000)
    await settle(()=>attempts>0 && first.rt.boardQueueClear())
    assert.equal(first.agentOf('a').calls.length,0,'no duplicate sent to origin')
    assert.equal(first.agentOf('b-task').calls.length,0,'work must not restart')
    assert.equal(first.rt.state.bots.b.tasks[0].status,'running','owner checkpoint remains pending')
    assert.ok(first.rt.state.works.child)
  }finally{await first.stop()}
  assert.deepEqual(JSON.parse(readFileSync(journal,'utf8')).recoveryTurns,[checkpoint])
  broken=false
  const next=await createRestartHost(t,home,logs,{sessionQuery})
  try{
    t.mock.timers.tick(3000)
    await settle(()=>next.rt.state.bots.b.tasks[0].status==='completed' && next.agentOf('a').calls.length>0 && next.rt.boardQueueClear())
    await next.rt.ledger.flush()
    assert.equal(next.rt.deliveredReplyOf('b','a','child')?.text,'Subtask completed.')
    assert.equal(next.agentOf('a').calls.length,1)
    assert.match(textOf(next.agentOf('a').calls[0]),/Subtask completed\./)
    assert.equal(next.agentOf('b-task').calls.length,0)
  }finally{await next.stop()}
  assert.equal(JSON.parse(readFileSync(journal,'utf8')).recoveryTurns.length,0)
})

for(const stage of ['before-state','after-state','after-receipt','not-queued'])test('handoff receipt remains recoverable when the host closes at '+stage, async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const home=mkdtempSync(join(tmpdir(),'ds-restart-handoff-'))
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:20}))
  const seed=baseSeed()
  seed.bots.b.tasks=[{id:'t1',sessionId:'b-task',title:'Report',origin:'bot-handoff',status:'running',exchangeId:'child'}]
  seed.works={child:{from:'a',to:'b',open:[],results:[],at:1}}
  const trigger={kind:'bot',role:'request',exchangeId:'child',senderSessionId:'a'}
  const logs=new Map([['b-task',[
    {seq:0,type:'turn/start',time:1,data:{turn:1}},
    {seq:1,type:'user/message',time:2,data:{id:'q',source:trigger}},
    {seq:2,type:'assistant/message',time:3,data:{message:{content:[{type:'text',text:'Subtask completed.'}]}}},
    {seq:3,type:'turn/end',time:4,data:{turn:1,reason:{kind:'completed'}}},
  ]]])
  const journal=join(home,'inflight.json')
  const checkpoint={sessionId:'b-task',record:{botId:'b',turn:1,since:1,startSeq:0,trigger}}
  writeFileSync(join(home,'state.json'),JSON.stringify(seed))
  writeFileSync(journal,JSON.stringify({turns:{},queued:{},recoveryTurns:[checkpoint]}))
  const held=Promise.withResolvers(),release=Promise.withResolvers(),resumed=Promise.withResolvers()
  const first=await createRestartHost(t,home,logs)
  let input,reached=false
  const claimed=delivery=>{
    assert.ok(delivery?.source?.exchangeId)
    assert.equal(delivery?.source.replyTo,'child')
    assert.equal(delivery?.source.senderSessionId,'b')
    assert.match(textOf(delivery),/Subtask completed\./)
    logs.set('a',[
      {seq:0,time:9,type:'turn/start',data:{turn:1}},
      {seq:1,time:10,type:'user/message',data:delivery},
      {seq:2,time:11,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}},
    ])
  }
  try{
    const settleTask=first.rt.reconcileEndedTask
    t.mock.method(first.rt,'reconcileEndedTask',async (...args)=>{
      const result=stage==='before-state'?undefined:await settleTask(...args)
      reached=true
      held.resolve()
      await release.promise
      resumed.resolve()
      return result
    })
    t.mock.timers.tick(3000)
    await Promise.race([held.promise,realDelay(1200)])
    assert.equal(reached,true)
    // 结算与投递可以并发，观察到任务状态时收件方不一定已经落盘。
    await settle(()=>first.rt.deliveredReplyOf('b','a','child')?.text==='Subtask completed.')
    await first.rt.ledger.flush()
    assert.equal(first.agentOf('a').calls.length,1)
    input=first.agentOf('a').calls[0]
    assert.equal(first.agentOf('b-task').calls.length,0)
    if(stage==='before-state' || stage==='after-state')claimed(input)
    assert.equal(JSON.parse(readFileSync(journal,'utf8')).recoveryTurns.length,1)
  }finally{await first.stop();release.resolve()}
  await resumed.promise
  const saved=JSON.parse(readFileSync(journal,'utf8'))
  assert.equal(saved.recoveryTurns.length,1)
  assert.equal(saved.queued.a.length,1)
  assert.equal(saved.queued.a[0].args.exchangeId,input.source.exchangeId)
  for(let boot=2;boot<=3;boot++){
    const next=await createRestartHost(t,home,logs)
    try{
      if(boot===2 && stage==='after-receipt')next.agentOf('a').inbox.nextTurn.push(input)
      t.mock.timers.tick(3000)
      await settle(()=>next.rt.boardQueueClear())
      if(boot===2 && stage==='not-queued'){
        await settle(()=>next.agentOf('a').calls.length>0)
        assert.equal(next.agentOf('a').calls.length,1)
        assert.equal(next.agentOf('a').calls[0].source.exchangeId,input.source.exchangeId)
        claimed(next.agentOf('a').calls[0])
      }else assert.equal(next.agentOf('a').calls.length,0)
      if(boot===2 && stage==='after-receipt')claimed(input)
      assert.equal(next.agentOf('b-task').calls.length,0)
      assert.equal(next.agentOf('b').calls.length,0)
      assert.equal(next.rt.state.bots.b.tasks[0].status,'completed')
      assert.equal(next.rt.state.works.child,undefined)
    }finally{await next.stop()}
    const final=JSON.parse(readFileSync(journal,'utf8'))
    assert.equal(final.recoveryTurns.length,0)
    if(boot===3)assert.deepEqual(final.queued,{})
  }
})
