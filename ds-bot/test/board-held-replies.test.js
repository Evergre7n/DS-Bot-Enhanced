import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext, fakeSessionEvents } from './fake-ctx.js'

const content = text => [{ type: 'text', text }]
const progressText = '[BLOCKED] old progress'
const user = text => ({ role: 'user', source: { kind: 'user' }, content: content(text) })

async function setup(t, { reassign = false, route } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'board-held-'))
  const agents = new Map(), wakes = []
  const sessions = { flush: async () => true }
  const sessionQuery = { observeSession: async id => ({ events: sessionOf(id).snapshotEvents(), [Symbol.dispose]() {} }) }
  const ctx = fakeContext({ services: { agents, sessions, sessionQuery } })
  t.after(async () => {
    const results = await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
    assert.deepEqual(results.filter(r => r.status === 'rejected'), [])
  })
  const { sessionOf, emit, nextTurn } = fakeSessionEvents(ctx)
  const bots = {}
  const seats = { a: 'Issuer', b: 'Worker', c: 'Helper', d: 'Reviewer' }
  for (const id of [...Object.keys(seats), ...(route ? ['taskA', 'taskB'] : [])]) {
    const name = seats[id]
    if (name) bots[id] = { id, name, role: name, sessionId: id, createdAt: 1 }
    const inbox = {
      nextStep: [], nextTurn: [],
      get hasPending() { return this.nextStep.length + this.nextTurn.length > 0 },
      remove(id) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(m => m.id === id)
          if (at !== -1) return list.splice(at, 1).length === 1
        }
        return false
      },
    }
    const agent = ctx.scopeAgent(id)
    agent.ctx.tools.get = (name, scope) => scope === agent && ctx.registeredTools.get(name)
    agents.set(id, Object.assign(agent, {
      status: 'idle', session: sessionOf(id), inbox, phase: { kind: 'idle' }, wakeDriver() { wakes.push(id) },
      followup: m => inbox.nextTurn.push(m), steer: m => inbox.nextStep.push(m),
    }))
  }
  ctx.workspaceRegistry = { get: () => undefined }
  ctx.sessions = sessions
  ctx.sessionController = { page: async () => ({ cursor: -1, records: [], hasMore: false }), resolveAgent: async id => ({ agent: agents.get(id) }) }
  if (reassign) {
    bots.a.sessionId = 'd'
    bots.d.sessionId = 'a'
    const args = { fromId: 'b', toId: 'a', sessionId: 'a', exchangeId: 'before-reassignment',
      text: 'Confidential', role: 'reply', replyTo: 'child', abandoned: true, recordExchange: false }
    await writeFile(join(home, 'inflight.json'), JSON.stringify({ turns: {}, queued: { a: [{ args, at: Date.now() }] } }))
  }
  if (route) {
    const current = ['stable', 'completed'].includes(route) ? 'taskA' : 'taskB'
    const item = { id: 'first', sessionId: current, title: 'First', status: 'running', startedAt: 1, updatedAt: 1 }
    bots.a.tasks = [item]
    if (route === 'switched') bots.a.tasks.push({ ...item, id: 'second', sessionId: 'taskA' })
    else if (current === 'taskB') item.segments = [{ sessionId: 'taskA', endedAt: 1 }]
    if (route === 'completed') item.status = 'completed'
    const args = { toId: 'a', sessionId: 'taskA', role: 'task-followup', exchangeId: 'pending-task',
      text: 'Do the next step', taskId: 'first', recordExchange: false }
    const bucket = route === 'old bucket' ? 'a' : 'taskA'
    await writeFile(join(home, 'inflight.json'), JSON.stringify({ turns: {}, queued: { [bucket]: [{ at: 1, args }] } }))
    if (route === 'forwarded' || route === 'misplaced') {
      const source = { kind: 'bot', form: 'relay', role: args.role, taskId: args.taskId, exchangeId: args.exchangeId }
      agents.get(route === 'misplaced' ? 'a' : 'taskB').inbox.nextTurn.push({ id: 'pending', source, content: content(args.text) })
    }
  }
  const path = join(home, 'state.json')
  await writeFile(path, JSON.stringify({ version: 1, mainBotIds: ['a'], bots, rooms: {}, agents: {},
    exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0 }))
  const rt = createRuntime(ctx, { home })
  await rt.load()
  assert.equal(rt.readOnly(), undefined)
  await t.waitFor(() => assert.ok(rt.referencedInflightWorkIds()), { timeout: 10_000 })

  const tool = (id, name, args) => rt.teamTools.find(t => t.name === name).execute(args, { agent: agents.get(id) })
  const send = (id, to, message, options) => tool(id, 'message_bot', { to, message, when: 'queue', ...options })
  const board = async args => JSON.parse(await tool('b', 'task_board', args))
  const queue = id => [...agents.get(id).inbox.nextStep, ...agents.get(id).inbox.nextTurn]
  async function take(id, direct) {
    const message = direct ?? queue(id)[0]
    assert.ok(message, 'Missing input for ' + id)
    if (!direct) assert.ok(agents.get(id).inbox.remove(message.id))
    nextTurn(id, message)
    await rt.board.beforeModel(agents.get(id), { provider: 'direct-api', sessionId: id, messages: [message] })
    return message.source
  }
  async function end(id, text) {
    if (text) emit(id, 'assistant/message', { message: { content: content(text) } })
    emit(id, 'turn/end', { reason: { kind: 'completed' } })
    await rt.board.settled(true)
  }
  return { rt, ctx, wakes, path, send, board, queue, take, end, nextTurn }
}

async function scenario(t, status, finish, { draft = 'old draft', progress = false } = {}) {
  const { rt, path, send, board, queue, take, end, nextTurn } = await setup(t)
  const bare = status === 'unassigned'
  nextTurn('a', user('Start'))
  await send('a', 'Worker', bare ? 'What is the result?' : 'Inspect the sample', bare ? {} : { assignment: true })
  await end('a', 'Request sent')
  const order = (await take('b')).exchangeId
  const card = async () => (await rt.board.store.list({ user: true })).find(c => c.inputId === order)
  const id = (await card())?.id
  assert.equal(Boolean(id), !bare)
  await send('b', 'Helper', 'What is X?')
  const child = queue('c')[0].source.exchangeId
  if (progress) await send('b', 'Reviewer', 'What is Z?')
  if (!bare && status !== 'doing') {
    await board({ action: 'block', id, reason: 'Awaiting evidence' })
    if (status !== 'blocked') {
      const action = status === 'paused' ? 'pause' : 'cancel'
      const row = await rt.board.handle('board-action', { id, action, confirmed: true })
      await board({ action: 'checkpoint', id, controlId: row.control.id, reason: 'Stopped' })
    }
  }
  await end('b', draft)
  assert.equal((await card())?.status, bare ? undefined : status)
  assert.equal(rt.state.works[order].held, draft || undefined)
  assert.ok(rt.state.works[order].open.includes(child))

  async function reply(helper, text) {
    const { exchangeId } = await take(helper)
    await end(helper, text)
    await t.waitFor(() => assert.equal(queue('b')[0]?.source.replyTo, exchangeId), { timeout: 10_000 })
    assert.equal((await take('b')).work, order)
  }
  if (progress) {
    await reply('d', 'first result')
    await end('b', progressText)
    assert.equal(rt.state.works[order].progress[0].text, progressText)
  }
  if (finish === 'supersede') {
    await take('b', user('Replace the question'))
    assert.match(await send('b', 'Helper', 'What is Y?', { supersede: true }), /Superseded 1/)
    await end('b', 'Replaced')
    assert.equal(rt.state.works[child], undefined)
    assert.ok(!rt.referencedInflightWorkIds().has(order))
  } else {
    await reply('c', 'child result')
    assert.equal(rt.waitsWork(order), false)
    await end('b', finish === 'fresh' ? 'new answer' : undefined)
  }

  await rt.board.store.preparePeerWork()
  rt.reconcileLostWorks({ graceMs: 0 })
  const book = 'pair-a-b'
  const expected = bare || status === 'doing'
  if (expected) await t.waitFor(() => assert.equal(queue('a').length, 1), { timeout: 10_000 })
  await rt.ledger.written(book)
  await rt.save({ required: true })
  const rows = rt.ledger.records(book).filter(row => row.role === 'reply')
  const saved = JSON.parse(await readFile(path, 'utf8')).works?.[order]
  if (expected) {
    assert.equal(rows.length, 1)
    assert.equal(rows[0].replyTo, order)
    assert.equal(rows[0].id, queue('a')[0].source.exchangeId)
    assert.notEqual(queue('a')[0].source.audience, 'user')
    assert.ok(rt.ledger.records(book).some(row => row.event === 'delivered' && row.id === rows[0].id))
    assert.ok(queue('a')[0].content[0].text.endsWith(rows[0].text))
    if (bare) assert.equal(rows[0].text, draft)
    else {
      assert.match(rows[0].text, /new answer[\s\S]*child result/)
      assert.doesNotMatch(rows[0].text, /old draft/)
    }
    assert.equal(saved, undefined)
    await take('a')
    await end('a', '[PASS]')
    assert.deepEqual(queue('b'), [])
  } else {
    assert.deepEqual(rows, [])
    assert.deepEqual(queue('a'), [])
    assert.deepEqual(saved.open, [])
    assert.equal(saved.held, progress ? progressText : draft || undefined)
    if (progress) assert.equal(saved.progress[0].text, progressText)
    if (finish !== 'supersede') assert.ok(saved.results.some(r => r.id === child && r.text === 'child result'))
  }
}

for (const status of ['blocked', 'paused', 'cancelled']) {
  test(status + ' assignment keeps its draft after supersede', t => scenario(t, status, 'supersede'))
  test(status + ' assignment keeps its draft after the last child returns', t => scenario(t, status, 'blank'))
}
test('cancelled assignment with progress cannot forward child results with a fresh answer',
  t => scenario(t, 'cancelled', 'fresh', { progress: true }))
for (const finish of ['blank', 'fresh']) {
  test('cancelled assignment without a draft retains child results on ' + finish + ' turn',
    t => scenario(t, 'cancelled', finish, { draft: '' }))
}
test('ordinary request releases its draft after supersede', t => scenario(t, 'unassigned', 'supersede'))
test('active assignment forwards a fresh answer with its result once', t => scenario(t, 'doing', 'fresh'))

test('recovery retains an unverified recipient without forwarding or dropping its queued reply', async t => {
  const { rt, path, queue } = await setup(t, { reassign: true })
  assert.equal(rt.selfOf('a'), 'd')
  assert.equal(rt.selfOf('d'), 'a')
  assert.deepEqual(queue('a'), [])
  assert.deepEqual(queue('d'), [])
  await rt.save({ required: true })
  const snapshot = JSON.parse(await readFile(join(path, '../inflight.json'), 'utf8'))
  assert.equal(snapshot.queued.a.length, 1)
  assert.equal(snapshot.queued.a[0].args.exchangeId, 'before-reassignment')
  assert.equal(snapshot.queued.a[0].args.toId, 'a')
})

test('changing the owner during delivery cannot admit a reply to another Bot', async t => {
  const { rt, queue, ctx } = await setup(t)
  const resolve = ctx.sessionController.resolveAgent
  let changed = false
  ctx.sessionController.resolveAgent = async id => {
    const result = await resolve(id)
    if (id === 'a') {
      changed = true
      rt.chatOwners.set(id, 'd')
    }
    return result
  }
  try {
    await assert.rejects(rt.deliver({ fromId: 'b', toId: 'a', sessionId: 'a', text: 'Private',
      role: 'reply', replyTo: 'child', exchangeId: 'changing', abandoned: true, recordExchange: false }),
    { code: 'QUEUED_RECIPIENT_UNVERIFIED' })
    assert.equal(changed, true)
    assert.deepEqual(queue('a'), [])
    assert.deepEqual(queue('d'), [])
    assert.ok(rt.referencedInflightWorkIds().has('changing'))
  } finally {
    rt.chatOwners.set('a', 'a')
    ctx.sessionController.resolveAgent = resolve
  }
})

test('one cancelled goal cannot cancel the submitted goal in the same request', async t => {
  const { rt, send, take, end, nextTurn, board, queue } = await setup(t)
  nextTurn('a', user('Start'))
  await send('a', 'Worker', 'Independent goals: Inspect sample A; Inspect sample B', { assignment: true })
  await end('a', 'Sent')
  const order = (await take('b')).exchangeId
  const cards = (await rt.board.store.list({ user: true })).filter(card => card.inputId === order)
  assert.equal(cards.length, 2)
  await send('b', 'Helper', 'What is X?')
  const id = cards[0].id
  await board({ id, action: 'block', reason: 'Awaiting evidence' })
  const row = await rt.board.handle('board-action', { id, action: 'cancel', confirmed: true })
  await board({ id, action: 'checkpoint', controlId: row.control.id, reason: 'Stopped' })
  await board({ id: cards[1].id, action: 'submit', summary: 'Second result', evidence: ['https://example.invalid/test'] })
  await end('b', 'unfinished draft')
  await take('c')
  await end('c', 'child content')
  await t.waitFor(() => assert.equal(queue('b').length, 1))
  await take('b')
  await end('b', 'Second result')
  await t.waitFor(() => assert.equal(queue('a').length, 1))
  rt.reconcileLostWorks({ graceMs: 0 })
  const [answer] = queue('a')
  assert.equal(answer.source.replyTo, order)
  assert.equal(answer.source.abandoned, undefined)
  assert.match(answer.content[0].text, /Second result/)
  assert.doesNotMatch(answer.content[0].text, /child content|unfinished draft/)
  assert.deepEqual((await rt.board.store.list({ user: true })).filter(card => card.inputId === order)
    .map(card => card.status).sort(), ['cancelled', 'review'])
})

for (const route of ['stable', 'new part', 'forwarded', 'switched', 'misplaced', 'completed', 'old bucket']) {
  test('a restored task input remains in the original thread / ' + route, async t => {
    const { rt, queue, wakes, path } = await setup(t, { route })
    const target = route === 'stable' ? 'taskA' : 'taskB'
    const eligible = ['stable', 'new part', 'forwarded'].includes(route)
    const saved = JSON.parse(await readFile(join(path, '../inflight.json'), 'utf8'))
    const copies = Object.values(saved.queued).flat().filter(row => row.args.exchangeId === 'pending-task')
    assert.equal(copies.length, 1)
    assert.equal(copies[0].args.taskId, 'first')
    assert.equal(queue('a').length, route === 'misplaced' ? 1 : 0)
    assert.equal(queue('taskA').length, eligible && target === 'taskA' ? 1 : 0)
    assert.equal(queue('taskB').length, eligible && target === 'taskB' ? 1 : 0)
    assert.equal(wakes.includes('a'), false)
    if (eligible) {
      assert.equal(queue(target)[0].source.exchangeId, 'pending-task')
      assert.equal(rt.taskOwners.get(target).taskId, 'first')
      assert.equal(rt.botOf('a').tasks[0].status, 'running')
    } else assert.equal(wakes.includes('taskA'), false)
  })
}

test('an isolated group cannot be redirected to the private inbox', async t => {
  const { rt, queue } = await setup(t)
  rt.state.rooms.one = { id: 'one', members: ['a', 'b'], sessions: {} }
  rt.botOf('b').isPrivate = true
  assert.equal(rt.canUnifyGroupSession(rt.roomOf('one'), rt.botOf('a')), false)
  await assert.rejects(rt.deliver({ toId: 'a', sessionId: 'a', role: 'room', roomId: 'one',
    text: 'Restricted', unifiedBrain: true, exchangeId: 'no-private-delivery' }),
  { code: 'QUEUED_RECIPIENT_UNVERIFIED' })
  assert.deepEqual(queue('a'), [])
})
