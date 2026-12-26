// Regression tests for DS Bot Enhanced v18.45.47:
// The Antigravity catalogue refresh must not reuse an active worker: a worker that resumed a conversation created under
// a previous login has switched to that conversation's project and can advertise a stale catalogue (for example a
// thinking level missing for the saved model), which failed every turn before the v18.45.46 fresh-conversation path.
import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'

function fakeEngine() {
  const calls = []
  const self = {
    engine: { cwdPerProcess: true },
    caps: {},
    cachedModels: { at: Date.now(), models: [{ id: 'stale' }] },
    activeWorker: () => ({ engine: {}, caps: { image: true }, listModels: async () => { calls.push('active'); return [{ id: 'from-active' }] } }),
    spawnWorker: () => ({ caps: { image: true }, listModels: async () => { calls.push('temp'); return [{ id: 'gemini-helium', reasoning: { efforts: [{ id: 'xhigh' }] } }] }, close: async () => { calls.push('closed') } }),
  }
  return { self, calls }
}

test('v18.45.47: a fresh catalogue probe skips the cache and any active worker', async () => {
  const { self, calls } = fakeEngine()
  const models = await AntigravityEngine.prototype.listModels.call(self, { cwd: 'C:/probe', mcp: undefined, fresh: true })
  assert.deepEqual(models.map(m => m.id), ['gemini-helium'])
  assert.deepEqual(calls, ['temp', 'closed'])
  assert.equal(self.cachedModels.models[0].id, 'gemini-helium')
})

test('v18.45.47: ordinary listings keep using the cache and the active worker', async () => {
  const { self, calls } = fakeEngine()
  const cached = await AntigravityEngine.prototype.listModels.call(self, { cwd: 'C:/probe', mcp: undefined })
  assert.deepEqual(cached.map(m => m.id), ['stale'])
  self.cachedModels = undefined
  const live = await AntigravityEngine.prototype.listModels.call(self, { cwd: 'C:/probe', mcp: undefined })
  assert.deepEqual(live.map(m => m.id), ['from-active'])
  assert.deepEqual(calls, ['active'])
})
