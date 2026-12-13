import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'

const code = readFileSync(new URL('../src/host/resume.js', import.meta.url), 'utf8')
const start = code.indexOf('function installQuietExit(')
const end = code.indexOf('export function install(rt)', start)
assert.ok(start > 0 && end > start)
const install = new Function(code.slice(start, end) + '\nreturn installQuietExit')()
const key = Symbol.for('ds-bot.quiet-exit.v1')
const id = 'd'.repeat(36)
function seat(id) {
  return { id, session: { id }, phase: { kind: 'idle' }, quietExitCapable: true,
    directRequests: new Map(), inbox: { nextTurn: [], nextStep: [], hasPending: true },
    wakes: [], wakeDriver(...args) { this.wakes.push(args) } }
}
function fixture(t, opts = {}) {
  const channel = Object.assign(new EventEmitter(), { connected: true,
    send(msg, callback) { this.emit('reply', msg.state); callback() } })
  const agents = Object.create(AgentRegistry.prototype)
  const first = seat('first'), second = seat('second')
  agents.store = new Map([[first.id, { agent: first }], [second.id, { agent: second }]])
  assert.deepEqual(agents.list(), [first, second])
  assert.equal(agents.get(first.id), first)
  const saved = [], warnings = []
  const ctx = { get(k) { assert.equal(k, 'agents'); return agents },
    sessions: { async flush(s) { saved.push(s.id); return true } } }
  const snapshot = { ready: true, turns: {}, sending: 0, generation: 0 }
  const rt = { state: { revision: 0 }, readOnly() {}, quietNativeBusy: () => false,
    warn(msg) { warnings.push(msg) }, async save({ required }) { assert.ok(required); this.state.revision++ } }
  const dispose = install({ channel, ctx, rt, snapshot: () => snapshot,
    flushNotes: async () => saved.push('notes'), intervalMs: 2, deadlineMs: 500, ...opts })
  t.after(() => { dispose(); assert.equal(globalThis[key], undefined) })
  const request = action => channel.emit('message', { type: 'ds-bot:quiet-exit', id, action })
  const wait = async () => (await once(channel, 'reply', { signal: AbortSignal.timeout(1200) }))[0]
  const prepare = () => { const result = wait(); request('prepare'); return result }
  return { first, second, agents, saved, warnings, ctx, rt, snapshot, prepare, request }
}
test('the installed registry contract reaches ready only after two durable observations', async t => {
  const f = fixture(t)
  assert.equal(await f.prepare(), 'ready')
  assert.deepEqual(f.saved, ['first', 'second', 'notes', 'first', 'second', 'notes'])
  assert.equal(globalThis[key].sealed, true)
})
test('cancellation wakes only the exact live instance and retains retry semantics', async t => {
  const f = fixture(t)
  f.first.phase.kind = 'running'
  const reply = f.prepare()
  globalThis[key].defer(f.first, false)
  globalThis[key].defer(f.second, false)
  f.agents.store.set(f.second.id, { agent: seat(f.second.id) })
  f.request('cancel')
  assert.equal(await reply, 'cancelled')
  assert.deepEqual(f.first.wakes, [[false, false]])
  assert.deepEqual(f.second.wakes, [])
  assert.deepEqual(f.saved, [])
})
test('an unavailable registry fails closed and releases the pause', async t => {
  const f = fixture(t)
  f.agents.list = () => { throw new Error('unavailable') }
  assert.equal(await f.prepare(), 'unsafe')
  assert.equal(globalThis[key], undefined)
})
test('one failed lookup during cancellation cannot stop remaining wakes or the receipt', async t => {
  const f = fixture(t)
  f.snapshot.sending = 1
  const reply = f.prepare()
  globalThis[key].defer(f.first, false)
  globalThis[key].defer(f.second, false)
  f.agents.get = id => { if (id === f.first.id) throw new Error('detached'); return f.second }
  f.request('cancel')
  assert.equal(await reply, 'cancelled')
  assert.equal(f.warnings.length, 1)
  assert.deepEqual(f.second.wakes, [[false, false]])
})
for (const [label, block] of [
  ['native work', f => { f.rt.quietNativeBusy = () => true }],
  ['direct requests', f => f.second.directRequests.set('work', {})],
  ['continuations', f => f.first.inbox.nextTurn.push({ source: { kind: 'dsbot-continuation' } })],
  ['approval', f => { f.snapshot.turns.x = { approval: {} } }],
]) test(label + ' blocks exit until timeout', async t => {
  const f = fixture(t, { deadlineMs: 28 })
  block(f)
  assert.equal(await f.prepare(), 'expired')
  assert.deepEqual(f.saved, [])
})
test('a failed durable flush refuses exit', async t => {
  const f = fixture(t)
  f.ctx.sessions.flush = async () => false
  assert.equal(await f.prepare(), 'unsafe')
  assert.equal(f.rt.state.revision, 0)
})
test('a failed turn during preparation cannot be sealed', async t => {
  const f = fixture(t)
  f.ctx.sessions.flush = async () => { globalThis[key].failed = true; return true }
  assert.equal(await f.prepare(), 'unsafe')
})
test('a registry change mid-flush restarts verification', async t => {
  const f = fixture(t)
  f.ctx.sessions.flush = async () => { f.agents.store.delete('second'); return true }
  assert.equal(await f.prepare(), 'ready')
  assert.equal(f.rt.state.revision, 3)
})
