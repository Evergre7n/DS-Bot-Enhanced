import assert from 'node:assert/strict'
import test from 'node:test'
import * as adapter from '../src/host/local-agents/adapter.js'

test('MiniMax startup policy follows live gate status without asserting a status', () => {
  const spec = { kind: 'acp', nativeMiniMax: true }
  const before = 'Team instructions'
  const guide = adapter.nativeGateInstructions(spec, before)
  assert.ok(guide.startsWith(before))
  assert.match(guide, /current.*hook/i)
  assert.match(guide, /READY.*do not repeat/i)
  assert.match(guide, /pending.*complete/i)
  assert.equal(adapter.nativeGateInstructions(spec, ''), '')
  for (const kind of ['codex', 'acp', 'claude']) {
    assert.equal(adapter.nativeGateInstructions({ kind }, before), before)
  }
})

test('a new native session cannot inherit the previous full context, a resume keeps it', () => {
  for (const spec of [{ nativeMiniMax: true }, { nativeZcode: true }, { nativeAntigravity: true }]) {
    const context = { used: 400000, size: 400000 }
    const live = { spec, context, cliSessionId: 'same', compacting: { before: context }, compactions: 3 }
    adapter.adoptNativeSession(live, 'same', false)
    assert.equal(live.context, context)
    adapter.adoptNativeSession(live, undefined, true)
    assert.equal(live.context, context)
    adapter.adoptNativeSession(live, 'new', true)
    assert.equal(live.cliSessionId, 'new')
    assert.equal(live.compactions, 3)
    if (spec.nativeAntigravity) assert.equal(live.context, context)
    else {
      assert.equal(live.context, undefined)
      assert.equal(live.compacting, undefined)
    }
  }
})

test('cold resume preserves an under-capacity session even after three compactions', () => {
  const rec = { context: { used: 410000, size: 1000000 }, compactions: 3 }
  const capacity = record => adapter.atNativeCapacity(record, 'local-acp-test', {}, 'test')
  assert.equal(capacity(rec), false)
  rec.context.used = rec.context.size
  assert.equal(capacity(rec), true)
  assert.equal(capacity({ ...rec, parked: true }), false)
  assert.equal(capacity({ ...rec, startUncertain: true }), false)
  assert.equal(capacity({ ...rec, nativeOutbox: { item: {} } }), false)
  assert.equal(capacity({ ...rec, context: { ...rec.context, stale: true } }), false)
})
