import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { onlyRetainedGates } from '../src/host/board-intake.js'

const code = readFileSync(new URL('../src/host/resume.js', import.meta.url), 'utf8')
const start = code.indexOf('function installQuietExit(')
const end = code.indexOf('export function install(rt)', start)
assert.ok(start > 0 && end > start)
const install = new Function(code.slice(start, end) + '\nreturn installQuietExit')()
const key = Symbol.for('ds-bot.quiet-exit.v1')
const id = 'd'.repeat(36)
const other = 'a'.repeat(36)

function seat(id) {
  return { id, session: { id }, phase: { kind: 'idle' }, quietExitCapable: true,
    directRequests: new Map(), inbox: { nextTurn: [], nextStep: [], hasPending: true, hasRunnablePending: true },
    wakes: [], wakeDriver(...args) { this.wakes.push(args) } }
}
function fixture(t, opts = {}) {
  const replies = []
  const channel = Object.assign(new EventEmitter(), { connected: true,
    send(msg, callback) { replies.push(msg); this.emit('reply', msg); callback() } })
  const agents = Object.create(AgentRegistry.prototype)
  const first = seat('first'), second = seat('second')
  agents.store = new Map([[first.id, { agent: first }], [second.id, { agent: second }]])
  assert.deepEqual(agents.list(), [first, second])
  assert.equal(agents.get(first.id), first)
  const saved = [], warnings = []
  const ctx = { get(k) { assert.equal(k, 'agents'); return agents },
    sessions: { async flush(s) { saved.push(s.id); return true } } }
  const snapshot = { ready: true, turns: {}, sending: [], generation: 0 }
  const rt = { state: { revision: 0 }, readOnly() {}, quietNativeBusy: () => false,
    warn(msg) { warnings.push(msg) }, async save({ required }) { assert.ok(required); this.state.revision++ } }
  const dispose = install({ channel, ctx, rt, snapshot: () => snapshot,
    flushNotes: async () => saved.push('notes'), intervalMs: 2, retryMs: 5, ...opts })
  t.after(() => { dispose(); assert.equal(globalThis[key], undefined) })
  const request = (action, requestId = id) => channel.emit('message', { type: 'ds-bot:quiet-exit', id: requestId, action })
  const wait = (state, reason, requestId = id) => {
    const matches = reply => reply.id === requestId && reply.state === state && (reason === undefined || reason === reply.reason)
    const past = replies.find(matches)
    if (past) return Promise.resolve(past)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { channel.off('reply', listener); reject(new Error('Missing quiet-exit state ' + state)) }, 1200)
      const listener = message => {
        if (!matches(message)) return
        clearTimeout(timer)
        channel.off('reply', listener)
        resolve(message)
      }
      channel.on('reply', listener)
    })
  }
  return { first, second, agents, saved, warnings, ctx, rt, snapshot, replies, request, wait, channel, dispose }
}

test('the installed registry contract reaches ready only after two durable observations and stays sealed', async t => {
  const f = fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.request('prepare')
  const saving = await f.wait('saving', 'persistence')
  assert.equal(saving.remaining, 0)
  await nextTick()
  t.mock.timers.tick(2)
  await f.wait('ready')
  assert.deepEqual(f.saved, ['first', 'second', 'notes', 'first', 'second', 'notes'])
  assert.equal(f.rt.state.revision, 2)
  assert.equal(f.replies.filter(({ state }) => state === 'ready').length, 1)
  t.mock.timers.tick(900001)
  assert.equal(globalThis[key].sealed, true)
  globalThis[key].defer(f.first, false)
  assert.deepEqual(f.first.wakes, [])
  f.request('cancel')
  await f.wait('cancelled')
  assert.deepEqual(f.first.wakes, [[false, false]])
})

test('a long turn stays paused beyond the old timeout and still reaches ready on completion', async t => {
  const f = fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.first.phase.kind = 'running'
  f.snapshot.turns.first = {}
  f.request('prepare')
  const pending = globalThis[key]
  const waiting = await f.wait('waiting', 'active')
  assert.deepEqual(Object.keys(waiting).sort(), ['at', 'id', 'reason', 'remaining', 'state', 'type'])
  assert.equal(waiting.remaining, 1)
  t.mock.timers.tick(900001)
  assert.equal(globalThis[key], pending)
  assert.deepEqual(f.saved, [])
  assert.equal(f.replies.length, 1)
  f.first.phase.kind = 'idle'
  delete f.snapshot.turns.first
  t.mock.timers.tick(2)
  await nextTick()
  t.mock.timers.tick(2)
  await f.wait('ready')
  assert.equal(globalThis[key], pending)
})

test('cancellation wakes only the exact live instance and retains retry semantics', async t => {
  const f = fixture(t)
  f.first.phase.kind = 'running'
  f.request('prepare')
  globalThis[key].defer(f.first, false)
  globalThis[key].defer(f.second, false)
  f.agents.store.set(f.second.id, { agent: seat(f.second.id) })
  f.request('cancel', other)
  await f.wait('cancelled', undefined, other)
  assert.equal(globalThis[key].id, id)
  f.request('cancel')
  await f.wait('cancelled')
  assert.deepEqual(f.first.wakes, [[false, false]])
  assert.deepEqual(f.second.wakes, [])
  assert.deepEqual(f.saved, [])
})

test('an unavailable registry holds the pause and automatically verifies after recovery', async t => {
  const f = fixture(t)
  f.agents.list = () => { throw new Error('unavailable') }
  f.request('prepare')
  await f.wait('blocked', 'check-failed')
  assert.equal(globalThis[key].id, id)
  f.agents.list = AgentRegistry.prototype.list
  await f.wait('ready')
  assert.equal(f.rt.state.revision, 2)
})

test('one failed lookup during cancellation cannot stop remaining wakes or the receipt', async t => {
  const f = fixture(t)
  f.snapshot.sending = ['first']
  f.request('prepare')
  globalThis[key].defer(f.first, false)
  globalThis[key].defer(f.second, false)
  f.agents.get = id => { if (id === f.first.id) throw new Error('detached'); return f.second }
  f.request('cancel')
  await f.wait('cancelled')
  assert.equal(f.warnings.length, 1)
  assert.deepEqual(f.second.wakes, [[false, false]])
})

for (const [label, state, reason, block, remaining] of [
  ['native work', 'waiting', 'native', f => { f.rt.quietNativeBusy = () => true }, 0],
  ['direct requests', 'blocked', 'direct-request', f => f.second.directRequests.set('work', {}), 1],
  ['continuations', 'blocked', 'continuation', f => f.first.inbox.nextTurn.push({ source: { kind: 'dsbot-continuation' } }), 1],
  ['approval', 'blocked', 'approval', f => { f.snapshot.turns.first = { approval: {} } }, 1],
  ['a new delivery', 'waiting', 'active', f => { f.snapshot.sending = ['first']; f.snapshot.turns.first = {} }, 1],
]) test(label + ' keeps exit paused with a status while the blocker remains', async t => {
  const f = fixture(t)
  block(f)
  f.request('prepare')
  const status = await f.wait(state, reason)
  assert.equal(status.remaining, remaining)
  assert.equal(globalThis[key].id, id)
  assert.deepEqual(f.saved, [])
})

for (const phase of ['session-save', 'queue-save', 'state-save']) {
  test(phase + ' blocks without resuming and retries the two durable observations', async t => {
    let queueFails = phase === 'queue-save'
    const f = fixture(t, { flushNotes: async () => { if (queueFails) throw new Error('queue locked') } })
    if (phase === 'session-save') f.ctx.sessions.flush = async () => false
    if (phase === 'state-save') f.rt.save = async () => { throw new Error('state locked') }
    f.request('prepare')
    await f.wait('blocked', phase)
    assert.equal(globalThis[key].id, id)
    assert.equal(f.rt.state.revision, 0)
    queueFails = false
    f.ctx.sessions.flush = async () => true
    f.rt.save = async () => { f.rt.state.revision++ }
    await f.wait('ready')
    assert.equal(f.rt.state.revision, 2)
  })
}

test('a slow persistence attempt stays cancellable and cannot report success or errors from the old request', async t => {
  const f = fixture(t, { saveWarnMs: 8 })
  const flushing = Promise.withResolvers()
  f.ctx.sessions.flush = async () => flushing.promise
  f.request('prepare')
  await f.wait('blocked', 'session-save')
  f.request('cancel')
  await f.wait('cancelled')
  const count = f.replies.length
  flushing.reject(new Error('old attempt'))
  await nextTick()
  assert.equal(f.replies.length, count)
  assert.equal(globalThis[key], undefined)
})

test('a non-completed turn holds the pause and cancellation preserves failed work', async t => {
  const f = fixture(t)
  f.ctx.sessions.flush = async () => { globalThis[key].failedSessions.add('first'); return true }
  f.request('prepare')
  await f.wait('blocked', 'turn-not-completed')
  const pending = globalThis[key]
  pending.defer(f.first, false)
  assert.equal(pending.sealed, undefined)
  f.request('cancel')
  await f.wait('cancelled')
  assert.deepEqual(f.first.wakes, [[false, true]])
})

test('the DSH failed-writer signal cannot be sealed', async t => {
  const f = fixture(t)
  f.ctx.sessions.flush = async () => { globalThis[key].failed = true; return true }
  f.request('prepare')
  await f.wait('blocked', 'check-failed')
  assert.equal(globalThis[key].sealed, undefined)
})

test('a new queued message mid-flush restarts verification and is durable before ready', async t => {
  const f = fixture(t)
  const waiting = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const flush = f.ctx.sessions.flush
  f.ctx.sessions.flush = async session => {
    entered.resolve()
    await waiting.promise
    return flush(session)
  }
  f.request('prepare')
  await entered.promise
  f.first.inbox.nextTurn.push({ id: 'new-message', source: { kind: 'bot', role: 'request' } })
  f.snapshot.generation++
  globalThis[key].defer(f.first, false)
  waiting.resolve()
  await f.wait('ready')
  assert.equal(f.rt.state.revision, 3)
  assert.equal(f.saved.filter(v => v === 'notes').length, 3)
  assert.deepEqual(f.first.wakes, [])
})

test('human priority: release deferred users once even with no active turns and a busy native host', async t => {
  const f = fixture(t)
  f.rt.quietNativeBusy = () => true
  f.request('prepare')
  assert.equal((await f.wait('waiting', 'native')).remaining, 0)
  const a = globalThis[key]
  f.second.inbox.nextTurn.push({ id: 'p', source: { kind: 'bot', role: 'request' } })
  a.defer(f.second, true)
  await nextTick()
  assert.equal(globalThis[key], a)
  f.first.inbox.nextTurn.push({ id: 'u', source: { kind: 'user', rpcId: 'in' } })
  a.defer(f.first, false)
  a.defer(f.first, false)
  await f.wait('cancelled', 'user-input')
  await nextTick()
  assert.equal(globalThis[key], undefined)
  assert.deepEqual(f.first.wakes, [[false, false]])
  assert.deepEqual(f.second.wakes, [[false, true]])
  assert.deepEqual(f.replies.map(x => x.state), ['waiting', 'cancelled'])
})

test('human priority: queued question answer releases the pause even without a deferred driver', async t => {
  const f = fixture(t)
  f.first.phase = { kind: 'running' }
  f.request('prepare')
  await f.wait('waiting', 'active')
  f.first.inbox.nextStep.push({ source: { kind: 'user-question-reply' } })
  await f.wait('cancelled', 'user-input')
  assert.equal(globalThis[key], undefined)
  assert.deepEqual(f.first.wakes, [])
})

test('human priority: a user arriving mid-save releases the queue before the pending flush returns', async t => {
  const f = fixture(t)
  const waiting = Promise.withResolvers()
  f.ctx.sessions.flush = () => waiting.promise
  f.request('prepare')
  await f.wait('saving')
  f.first.inbox.nextTurn.push({ source: { kind: 'user' } })
  globalThis[key].defer(f.first, false)
  try { await f.wait('cancelled', 'user-input') } finally { waiting.resolve(true) }
  await nextTick()
  assert.equal(globalThis[key], undefined)
  assert.deepEqual(f.first.wakes, [[false, false]])
  assert.deepEqual(f.replies.map(x => x.state), ['saving', 'cancelled'])
})

test('human priority: a sealed host stays closed and cannot be revived by late input', async t => {
  const f = fixture(t)
  f.request('prepare')
  await f.wait('ready')
  f.first.inbox.nextTurn.push({ source: { kind: 'user' } })
  globalThis[key].defer(f.first, false)
  await nextTick()
  assert.equal(globalThis[key].sealed, true)
  assert.deepEqual(f.first.wakes, [])
})

test('a registry change mid-flush restarts verification', async t => {
  const f = fixture(t)
  f.ctx.sessions.flush = async () => { f.agents.store.delete('second'); return true }
  f.request('prepare')
  await f.wait('ready')
  assert.equal(f.rt.state.revision, 3)
})

test('IPC disconnection clears only its pause without scheduling work on the departing host', async t => {
  const f = fixture(t)
  f.first.phase.kind = 'running'
  f.request('prepare')
  globalThis[key].defer(f.second, false)
  f.channel.connected = false
  f.channel.emit('disconnect')
  assert.equal(globalThis[key], undefined)
  assert.deepEqual(f.second.wakes, [])
})

function archiveSeat(f, seat = f.first) {
  const id = seat.session.id
  f.rt.pastOwners = new Map([[id, { botId: 'former' }]])
  f.rt.roomOwners = new Map()
  f.rt.isBotSession = () => false
  f.snapshot.retained = () => false
  const message = { id: 'original', source: { kind: 'dsbot-continuation', version: 1, sessionId: id, previousTurn: 1 } }
  seat.inbox.nextTurn.push(message)
  return message
}

test('an idle former segment is saved twice without claiming or discarding its history', async t => {
  const f = fixture(t)
  const message = archiveSeat(f)
  f.first.inbox.nextStep.push({ ...message, id: 'second' })
  f.request('prepare')
  await f.wait('ready')
  assert.equal(f.saved.filter(id => id === f.first.id).length, 2)
  assert.equal(f.first.inbox.nextTurn[0], message)
  assert.equal(f.first.inbox.nextStep[0].id, 'second')
  assert.deepEqual(f.first.wakes, [])
})

for (const [label, change] of [
  ['active chat, task or member', f => { f.rt.isBotSession = () => true }],
  ['current shared room', f => f.rt.roomOwners.set(f.first.id, 'live')],
  ['unknown owner', f => f.rt.pastOwners.clear()],
  ['unresolved schedule or recovery', f => { f.snapshot.retained = () => true }],
  ['pending question', f => { f.rt.state.questions = { first: {} } }],
  ['pending view', f => { f.rt.state.views = { first: {} } }],
  ['wrong identity', (_, m) => { m.source.sessionId = 'another' }],
  ['approval', (_, m) => { m.source.approval = {} }],
  ['direct checkpoint', (_, m) => { m.source.directRequest = {} }],
  ['pending work', (f, m) => { f.rt.state.works = { w: { open: true } }; m.source.routing = { joined: [{ info: { exchangeId: 'w' } }] } }],
  ['same exit observed running', f => { f.first.phase.kind = 'running' }],
  ['delivery active', f => { f.snapshot.sending = [f.first.id] }]
]) {
  test('retains a continuation when disposition is ' + label, async t => {
    const f = fixture(t)
    change(f, archiveSeat(f))
    f.request('prepare')
    await f.wait('blocked', 'continuation')
    assert.equal(f.saved.length, 0)
    assert.equal(f.first.inbox.nextTurn.length, 1)
  })
}

test('activation while flushing history invalidates a candidate and requires cancellation', async t => {
  const f = fixture(t)
  archiveSeat(f)
  f.ctx.sessions.flush = async () => { f.rt.isBotSession = () => true; return true }
  f.request('prepare')
  await f.wait('blocked', 'continuation')
  assert.ok(!f.replies.some(r => r.state === 'ready'))
  f.request('cancel')
  await f.wait('cancelled')
})

test('history does not skip save failure', async t => {
  const f = fixture(t)
  archiveSeat(f)
  f.ctx.sessions.flush = async () => false
  f.request('prepare')
  await f.wait('blocked', 'session-save')
  assert.ok(!f.replies.some(r => r.state === 'ready'))
})

test('uptime: a quiet exit waits for board writes, includes changes during state save and can be cancelled', async t => {
  const f = fixture(t)
  let seq = 0, unblock, entered
  const gate = new Promise(resolve => { unblock = resolve })
  const pending = new Promise(resolve => { entered = resolve })
  let calls = 0
  f.rt.board = { sequence: () => seq, async settled() { calls++; entered(); await gate } }
  const save = f.rt.save.bind(f.rt)
  f.rt.save = async args => { await save(args); if (f.rt.state.revision === 1) seq++ }
  f.request('prepare')
  await Promise.race([pending, f.wait('ready')])
  try {
    assert.equal(f.replies.some(r=>r.state==='ready'),false)
    assert.equal(f.rt.state.revision,0)
  } finally { unblock() }
  await f.wait('ready')
  assert.ok(calls >= 3)
  assert.equal(f.rt.state.revision,3)
  f.request('cancel')
  await f.wait('cancelled')
})

test('uptime: a failed board flush cannot seal shutdown and the pause can be lifted', async t => {
  const f = fixture(t)
  f.rt.board = { async settled(){ throw new Error('storage failed') } }
  f.request('prepare')
  const reply = await Promise.race([f.wait('blocked'),f.wait('ready')])
  assert.equal(reply.state,'blocked')
  assert.equal(f.rt.state.revision,0)
  f.request('cancel')
  await f.wait('cancelled')
  assert.ok(!f.replies.some(r=>r.state==='ready'))
})

test('maintenance cancellation preserves gate-only notes and wakes real work', async t => {
  const f = fixture(t, { retainedOnly: onlyRetainedGates })
  const note = { id:'prior', role:'user', source:{kind:'harness-policy-gate'}, content:[{type:'text',text:'Prior context'}] }
  const pending = { id:'pending', role:'user', source:{kind:'user'} }
  for (const agent of [f.first,f.second]) {
    agent.inbox.nextStep.push(note)
    agent.inbox.hasRunnablePending = false
  }
  f.first.phase.kind = 'running'
  f.request('prepare')
  globalThis[key].defer(f.first, false)
  globalThis[key].defer(f.second, false)
  f.second.inbox.nextTurn.push(pending)
  f.request('cancel')
  await f.wait('cancelled')
  assert.deepEqual(f.first.wakes, [])
  assert.deepEqual(f.first.inbox.nextStep, [note])
  assert.deepEqual(f.second.wakes, [[false,false]])
  assert.deepEqual(f.second.inbox.nextTurn, [pending])
  assert.deepEqual(f.warnings, [])
})
