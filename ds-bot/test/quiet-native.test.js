import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

function fixture() {
  const rt = {}
  const adapter = new LocalAgentAdapter({ rt, record: () => undefined })
  const live = { sessionId: 'a', contextKey: 'a', spec: { kind: 'acp' }, state: 'idle',
    engine: {}, engineSession: {}, waiters: [], pending: new Map(), events: [] }
  adapter.resolveContextEntry = () => ({ id: 'a', live })
  return { adapter, live, busy: rt.quietNativeBusy }
}

test('maintenance stays busy while its native engine is idle and releases on failure', async () => {
  const { adapter, busy } = fixture()
  const pending = Promise.withResolvers()
  const run = adapter.maintain('a', undefined, () => pending.promise)
  const during = busy()
  pending.reject(new Error('maintenance failed'))
  await assert.rejects(run, /maintenance failed/)
  assert.equal(during, true)
  assert.equal(busy(), false)
})

test('a detached engine closing asynchronously cannot appear idle', async () => {
  const { adapter, live, busy } = fixture()
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  live.engine.forget = () => { entered.resolve(); return pending.promise }
  adapter.live.set('a', live)
  adapter.engineInUse = () => true
  const closing = adapter.closeLive(live)
  await entered.promise
  assert.equal(adapter.live.size, 0)
  const during = busy()
  pending.resolve()
  await closing
  assert.equal(during, true)
  assert.equal(busy(), false)
})

test('sealed exit rejects new maintenance before opening the session', async t => {
  const { adapter, busy } = fixture()
  const key = Symbol.for('ds-bot.quiet-exit.v1')
  assert.equal(globalThis[key], undefined)
  globalThis[key] = { sealed: true }
  t.after(() => { delete globalThis[key] })
  let entered = false
  await assert.rejects(adapter.maintain('a', undefined, () => { entered = true }), { code: 'SHUTDOWN_CLOSED' })
  assert.equal(entered, false)
  assert.equal(busy(), false)
})
