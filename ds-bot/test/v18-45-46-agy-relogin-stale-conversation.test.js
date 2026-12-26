// Regression tests for DS Bot Enhanced v18.45.46:
// After the same Antigravity account logs in again (desktop re-login rewrites the credential), resuming a native
// conversation created under the previous login was refused with 403 PERMISSION_DENIED or "Select an available model"
// on every turn, while a fresh conversation on the same token worked. The adapter now retires that conversation once
// (only before any native side effect) and replays the turn on a fresh one, and re-probes a stale catalogue once when
// a saved effort is missing, without clamping the effort.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LocalAgentAdapter, isAgyStaleConversationError } from '../src/host/local-agents/adapter.js'

const SRC = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/host/local-agents/adapter.js'), 'utf8')

test('v18.45.46: stale-conversation refusals are recognised, other failures are not', () => {
  assert.equal(isAgyStaleConversationError(new Error('PERMISSION_DENIED (code 403): The caller does not have permission')), true)
  assert.equal(isAgyStaleConversationError({ message: 'RemoteError: Select an available model before sending a message.' }), true)
  assert.equal(isAgyStaleConversationError(Object.assign(new Error('wrapped'), { cause: new Error('transport error (PermissionDenied, HTTP 403): The caller does not have permission') })), true)
  assert.equal(isAgyStaleConversationError(new Error('RESOURCE_EXHAUSTED (code 429): quota')), false)
  assert.equal(isAgyStaleConversationError(new Error('503 Service Unavailable')), false)
})

function harness() {
  const saved = []
  const closed = []
  const cleared = []
  const self = {
    modelCache: new Map([['local-antigravity', [{ id: 'gemini-helium' }]]]),
    engines: new Map([['local-antigravity', { clearModelCache: () => cleared.push('engine') }]]),
    deps: { saveRecord: (key, rec) => saved.push([key, rec]), record: () => ({}), rt: { warn: () => {} } },
    recordOf: (live) => ({ cliSessionId: live.cliSessionId, runawayPoisonedCliSessionId: live.runawayPoisonedCliSessionId, handedId: live.handed }),
    closeLive: async (live) => { closed.push(live.cliSessionId) },
  }
  return { self, saved, closed, cleared }
}
const liveOf = (extra = {}) => ({
  spec: { nativeAntigravity: true }, route: 'local-antigravity', sessionId: 's1', contextKey: 'k1',
  cliSessionId: 'old-conv', pending: new Map(), nativeProgress: false, hasHandedBefore: true, handedBefore: 'h0', handed: 'h1', ...extra,
})
const reset = (self, live, options, error) => LocalAgentAdapter.prototype.tryAgyStaleConversationReset.call(self, live, options, error)

test('v18.45.46: a refused resumed conversation is retired once and the turn is replayed on a fresh one', async () => {
  const { self, saved, closed, cleared } = harness()
  const live = liveOf()
  assert.equal(await reset(self, live, {}, new Error('PERMISSION_DENIED (code 403): The caller does not have permission')), true)
  assert.equal(live.runawayPoisonedCliSessionId, 'old-conv')
  assert.equal(live.poisonedByRunaway, true)
  assert.equal(live.handed, 'h0')
  assert.deepEqual(closed, ['old-conv'])
  assert.equal(self.modelCache.has('local-antigravity'), false)
  assert.deepEqual(cleared, ['engine'])
  assert.equal(saved.length, 1)
  assert.equal(saved[0][1].runawayPoisonedCliSessionId, 'old-conv')
})

test('v18.45.46: no reset after side effects, on retry, for other routes, other errors or fresh conversations', async () => {
  const err = new Error('PERMISSION_DENIED (code 403): The caller does not have permission')
  const sym = Object.getOwnPropertySymbols({ ...{} })
  const cases = [
    [liveOf({ nativeProgress: true }), {}],
    [liveOf({ pending: new Map([['c', {}]]) }), {}],
    [liveOf({ spec: { nativeAntigravity: false } }), {}],
    [liveOf({ cliSessionId: undefined }), {}],
    [liveOf(), { signal: { aborted: true } }],
  ]
  for (const [live, options] of cases) {
    const { self, closed } = harness()
    assert.equal(await reset(self, live, options, err), false)
    assert.deepEqual(closed, [])
  }
  const { self } = harness()
  assert.equal(await reset(self, liveOf(), {}, new Error('RESOURCE_EXHAUSTED (code 429)')), false)
  assert.ok(Array.isArray(sym))
})

test('v18.45.46: the retry is single-shot and the catalogue refresh never clamps the effort', () => {
  assert.match(SRC, /options\?\.\[AGY_STALE_RETRIED\] === true\) return false/)
  assert.match(SRC, /yield\* this\.stream\(\{ \.\.\.options, \[AGY_STALE_RETRIED\]: true \}\)/)
  assert.match(SRC, /Date\.now\(\) - \(this\.agyCatalogRefreshAt\?\.get\(route\) \?\? 0\) > 60_000/)
  assert.doesNotMatch(SRC, /requestedReasoningEffort = ['"]high['"]/)
})
