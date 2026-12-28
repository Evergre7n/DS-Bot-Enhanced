import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const host = readFileSync(new URL('../../optional-electron-shell-patches/host-process.mjs', import.meta.url), 'utf8')
const start = host.indexOf('const progressStates')
const end = host.indexOf('export class HostProcess', start)
assert.ok(start >= 0 && end > start)
const transportCode = host.slice(start, end).replace('export function', 'function') + 'requestQuietExit'
const desktopNow = 20000
const persisted = { state: 'ready', remaining: 0, reason: 'persisted' }
const stale = { state: 'blocked', remaining: null, reason: 'stale-ready' }
const interrupted = { state: 'interrupted', remaining: null, reason: 'host-disconnected' }

test('human priority: only the current request can release a tray pause for user input', t => {
  const f = fixture(t)
  const msg = { state: 'cancelled', reason: 'user-input' }
  f.ready(desktopNow, { ...msg, id: randomUUID() })
  f.ready(desktopNow, { state: 'cancelled' })
  assert.deepEqual(f.states, [])
  f.ready(desktopNow, msg)
  f.ready(desktopNow)
  assert.deepEqual(f.states, [{ ...msg, remaining: null }])
  assert.equal(f.child.listenerCount('message'), 0)
  const other = fixture(t)
  other.scope.quietHost = new EventEmitter()
  other.ready(desktopNow, msg)
  assert.deepEqual(other.states, [interrupted])
})

function fixture(t) {
  const child = Object.assign(new EventEmitter(), { connected: true, exitCode: null })
  const states = []
  const sent = []
  child.send = message => { sent.push(message) }
  const scope = { quietHost: child, randomUUID, Date: { now: () => desktopNow } }
  const request = runInNewContext(transportCode, scope)
  const transport = request(state => { states.push({ ...state }) })
  t.after(() => transport.dispose())
  const { id } = sent[0]
  const ready = (at, fields = {}) => child.emit('message', { type: 'ds-bot:quiet-state', id, state: 'ready', at, ...fields })
  return { child, ready, scope, states, transport }
}

test('ready accepts one system clock tick of lead and rejects a delay of five seconds', t => {
  for (const [age, expected] of [[-1000, stale], [-17, stale], [-16, persisted], [-1, persisted],
    [0, persisted], [4999, persisted], [5000, stale], [5001, stale]]) {
    const { ready, states } = fixture(t)
    ready(desktopNow - age)
    assert.deepEqual(states, [expected], `age ${age} ms`)
  }
})

test('ready rejects malformed timestamps without attempting numeric conversion', t => {
  for (const at of [undefined, null, NaN, Infinity, -Infinity, String(desktopNow), { valueOf: null, toString: null }]) {
    const { ready, states } = fixture(t)
    ready(at)
    assert.deepEqual(states, [stale])
  }
})

test('a ready inside the skew window still requires the request and live current Host', t => {
  const wrongRequest = fixture(t)
  wrongRequest.ready(desktopNow + 1, { id: randomUUID() })
  assert.deepEqual(wrongRequest.states, [])

  const retired = fixture(t)
  retired.scope.quietHost = new EventEmitter()
  retired.ready(desktopNow + 1)
  assert.deepEqual(retired.states, [interrupted])

  const exited = fixture(t)
  exited.child.exitCode = 0
  exited.ready(desktopNow + 1)
  assert.deepEqual(exited.states, [interrupted])

  const disconnected = fixture(t)
  disconnected.child.connected = false
  disconnected.ready(desktopNow + 1)
  assert.deepEqual(disconnected.states, [interrupted])

  const cancelled = fixture(t)
  cancelled.transport.cancel()
  cancelled.ready(desktopNow + 1)
  assert.deepEqual(cancelled.states, [])
})
