import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRosterDelta, restoreRoster } from '../src/shared/roster-delta.js'
const wire = value => JSON.parse(JSON.stringify(value))
const model = () => ({
  revision: 1, modelsKey: 'default', bots: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
  rooms: [{ id: 'r', members: ['a','b'] }], exchangeTurns: { a: [1], b: [4] },
  userReportsBySession: { a: ['old'], b: ['shared'] }, models: [{ ref: 'registered' }], readOnly: null,
  activity: { a: 'live' }, secrets: ['public label'],
})
test('raw change detection survives in-place edits and shares only unchanged collections', () => {
  const host = createRosterDelta('boot')
  const state = model()
  const a = restoreRoster(wire(host.encode(state, '')))
  const v = a.snapshot.key
  assert.deepEqual(a.value, state)
  state.revision++
  state.bots[1].name = 'New B'
  state.rooms[0].members.pop()
  delete state.userReportsBySession.a
  state.exchangeTurns.a.push(8)
  state.secrets.length = 0
  const response = wire(host.encode(state, v))
  const b = restoreRoster(response, a.snapshot)
  assert.deepEqual(b.value, state)
  assert.notEqual(v, b.snapshot.key)
  assert.equal(b.value.models, a.value.models)
  assert.equal(b.value.exchangeTurns.b, a.value.exchangeTurns.b)
  assert.notEqual(b.value.bots, a.value.bots)
  assert.equal(b.value.bots[0], a.value.bots[0])
  assert.deepEqual(a.value, model())
  assert.equal(restoreRoster({ unchanged: true }, b.snapshot).snapshot, b.snapshot)
  state.bots.shift()
  state.models.reverse()
  state.userReportsBySession.c = []
  const c = restoreRoster(wire(host.encode(state,b.snapshot.key)), b.snapshot)
  assert.deepEqual(c.value, state)
  assert.equal(host.matches(c.snapshot.key), true)
})

test('stale clients, lost deltas, reordered requests and host restarts rebase with complete data', () => {
  const host = createRosterDelta('one')
  const state = model()
  const first = restoreRoster(wire(host.encode(state, '')))
  state.bots.reverse()
  state.revision++
  const lost = wire(host.encode(state, first.snapshot.key))
  const received = wire(host.encode(state, first.snapshot.key))
  assert.equal(received.parts.base, undefined)
  assert.deepEqual(restoreRoster(received).value, state)
  assert.deepEqual(restoreRoster(lost, first.snapshot).value, state)
  assert.throws(() => restoreRoster(lost, { key: 'stale' }), /snapshot/)
  assert.throws(() => restoreRoster({ parts: { key: 'b', base: first.snapshot.key, changes: { secrets: null } } }, first.snapshot), /delta/)
  const reboot = createRosterDelta('two')
  const reset = wire(reboot.encode(model(), received.parts.key))
  assert.equal(reset.parts.base, undefined)
  assert.deepEqual(restoreRoster(reset).value, model())
  assert.deepEqual(restoreRoster(model(),first.snapshot).value, model())
})

test('a long roster transmits one changed report without resending other histories', () => {
  const host = createRosterDelta('run'), state = model()
  for (let i=0; i<128; i++) state.userReportsBySession['s'+i] = [{ turn: 3, message: 'e'.repeat(10000) }]
  const a = restoreRoster(wire(host.encode(state, '')))
  state.userReportsBySession.s91[0].message = 'Revised'
  state.revision++
  const update = wire(host.encode(state, a.snapshot.key))
  assert.equal(update.parts.changes.userReportsBySession.put.length, 1)
  assert.ok(JSON.stringify(update).length < JSON.stringify(state).length / 100)
  assert.deepEqual(restoreRoster(update, a.snapshot).value, state)
})

test('delta matches JSON for sparse arrays and changes of collection shape', () => {
  const host = createRosterDelta('run')
  const state = { revision: 0, agents: ['first', 'second'], bots: [], rooms: [] }
  let received = restoreRoster(wire(host.encode(state, '')))
  const sparse = Array(2)
  sparse[1] = 'last'
  for (const next of [sparse, [undefined, 'last'], { first: 'only' }, [], undefined, ['back']]) {
    state.revision++
    state.agents = next
    received = restoreRoster(wire(host.encode(state, received.snapshot.key)), received.snapshot)
    assert.deepEqual(received.value, wire(state))
  }
})
