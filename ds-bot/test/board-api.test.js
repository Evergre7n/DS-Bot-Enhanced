import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createTaskBoard } from '../src/host/task-board.js'
import { createBoardApi } from '../src/host/board-api.js'

const user = { user: true }
const owner = { botId: 'a' }
const goal = { botId: 'a', title: 'Publish build', criteria: 'Tests pass', requestId: 'post-123456', confirmed: true }

async function rig(t) {
  const home = await mkdtemp(join(tmpdir(), 'board-api-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const bots = { a: { id: 'a', name: 'Alpha' }, b: { id: 'b', name: 'Beta' } }
  const fake = [], history = []
  const rt = {
    home, botOf: id => bots[id], roomOf: () => undefined, chatOf: id => 'session-' + id, selfOf: id => id === 'session-a' ? 'a' : undefined,
    ctx: { get: name => name === 'sessionQuery' && { observeSession: async () => ({ events: history, [Symbol.dispose]() {} }) } },
    live: new Map(), state: { bots, rooms: {}, sections: [] },
  }
  const send = async envelope => { fake.push(envelope); return { ok: true, value: true } }
  const store = createTaskBoard({ home, bot: rt.botOf })
  const api = createBoardApi(rt, store, new Map())
  const call = (endpoint, body = {}) => api.handle(endpoint, body, send)
  return { rt, fake, store, call, history }
}

test('only a confirmed preview dispatches once, concurrent clicks and a retry cannot send it again', async t => {
  const { call, fake } = await rig(t)
  await assert.rejects(call('board-dispatch', { ...goal, confirmed: false }))
  await assert.rejects(call('board-dispatch', { ...goal, botId: 'nobody' }))
  assert.equal(fake.length, 0)
  const [a,b] = await Promise.all([call('board-dispatch',goal),call('board-dispatch',goal)])
  assert.equal(a.id, b.id)
  assert.equal(a.status, 'pending')
  assert.equal(a.delivery, 'sent')
  await call('board-dispatch',goal)
  await assert.rejects(call('board-dispatch', { ...goal, title: 'Different task' }))
  assert.equal(fake.length, 1)
  assert.match(fake[0].text, /Publish build/)
  assert.match(fake[0].text, /Tests pass/)
  assert.equal(fake[0].sessionId, 'session-a')
  assert.equal((await call('board-list')).cards.length, 1)
  assert.equal((await call('board-list',{ botId: 'b' })).cards.length, 0)
  await assert.rejects(call('board-action',{ id: a.id, botId: 'a', action: 'register' }))
})

test('source requires current ownership and an exact journal id, stale references return unavailable', async t => {
  const { call, rt, history, store } = await rig(t)
  const { id } = await call('board-dispatch', goal)
  await store.delivery(id, 'delivered', { messageId: 'msg-1' })
  history.push({ type: 'user/message', data: { id: 'msg-2', content: [{ type: 'text', text: 'Wrong' }] } })
  const detail = () => call('board-detail', { id })
  assert.equal((await detail()).origin.available, false)
  history.push({ type: 'user/message', data: { id: 'msg-1', source: { kind: 'user', rpcId: goal.requestId }, content: [{ type: 'text', text: 'Original' }] } })
  assert.equal((await detail()).origin.text, 'Original')
  rt.selfOf = () => 'b'
  assert.equal((await detail()).origin.available, false)
  assert.doesNotMatch(JSON.stringify(await detail()), /Original|Wrong/)
})

test('an explicit return is sent to the same owner and a reminder never marks the card complete', async t => {
  const { call, fake, store } = await rig(t)
  const { id } = await call('board-dispatch',goal)
  await store.delivery(id, 'delivered', { messageId: 'm' })
  await store.act(owner, { id, action: 'register' })
  await store.act(owner, { id, action: 'start' })
  const act = args => call('board-action', { id, ...args })
  await act({ action: 'edit', notes: 'Private' })
  assert.equal(fake.length, 1)
  await assert.rejects(act({ action: 'remind' }))
  await act({ action: 'remind', confirmed: true })
  assert.equal(fake.length, 2)
  assert.equal((await store.list(user))[0].status, 'doing')
  const submission = await store.act(owner, { id, action: 'submit', summary: 'Build ready', evidence: ['file:dist/out'] })
  const rework = { action: 'rework', deliveryId: submission.deliveries[0].id, reason: 'Verify signatures' }
  await assert.rejects(act(rework))
  const returned = await act({ ...rework, confirmed: true })
  assert.equal(fake.length, 3)
  assert.match(fake.at(-1).text, /Verify signatures/)
  assert.equal(returned.status,'ready')
  assert.equal((await store.list(user)).length, 1)
  await assert.rejects(act({ ...rework, confirmed: true }))
  assert.equal(fake.length, 3)
})

test('sidebar counts never send the task list and a matching version elides unchanged cards across polls', async t => {
  const { call, store, rt } = await rig(t)
  const card = await call('board-dispatch', goal)
  const first = await call('board-list')
  assert.equal(typeof first.version, 'string')
  assert.equal(first.cards.length, 1)
  const stats = await call('board-list', { countsOnly:true })
  assert.deepEqual(Object.keys(stats), ['stats'])
  assert.equal(stats.stats.open, 1)
  assert.equal(stats.stats.overdue, 0)
  const unchanged = await call('board-list', { since:first.version })
  assert.equal(unchanged.cards, undefined)
  assert.equal(unchanged.unchanged, true)
  assert.deepEqual((await call('board-list',{ botId:'b',since:first.version })).cards, [])
  assert.equal((await call('board-list',{ countsOnly:true, botId:'b' })).stats.open,0)
  rt.state.bots.a.model = 'local-untested/1'
  const delta = await call('board-list', { since:first.version })
  assert.deepEqual(delta.unsupported, ['a'])
  await store.act(user,{ action:'edit', id:card.id, dueAt:Date.now() - 60000 })
  const changed = await call('board-list', { since:first.version })
  assert.notEqual(changed.version, first.version)
  assert.equal(changed.cards[0].id, card.id)
  assert.equal((await call('board-list',{ countsOnly:true })).stats.overdue, 1)
  const other = createBoardApi(rt,createTaskBoard({ home:rt.home,bot:rt.botOf }),new Map())
  const reloaded = await other.handle('board-list',{ since:changed.version })
  assert.equal(reloaded.cards[0].id, card.id)
})

test('uptime: detail pages bound the response, keep the latest run and enforce scope before slicing', async t => {
  const { store, call } = await rig(t)
  const { id } = await call('board-dispatch', goal)
  for (let i = 0; i < 51; i++) await store.act(user,{ action:'edit', id, notes:String(i) })
  const full = await call('board-detail',{ id })
  const pages = (history = {}) => call('board-detail',{ id, history })
  const last = (await pages()).card
  assert.equal(last.events.length, 40)
  assert.equal(last.history.events.total, full.card.events.length)
  await store.act(user,{ action:'edit', id, notes:'new' })
  const older = (await pages({ events:last.history.events.start })).card
  assert.equal(older.history.events.start, 0)
  assert.deepEqual([...older.events, ...last.events], full.card.events)
  assert.equal(older.notes,'new')
  assert.equal((await pages({ events:-2 })).card.events.length,40)
  assert.equal((await pages({ events:Number.MAX_SAFE_INTEGER })).card.events.length,40)
  await assert.rejects(call('board-detail',{ id, history:{},botId:'b' }))
  await assert.rejects(call('board-detail',{ id, history:{},roomId:'other' }))
  assert.equal((await store.get(user,id)).events.length, full.card.events.length+1)
})
