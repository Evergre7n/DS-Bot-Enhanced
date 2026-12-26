// Regression tests for DS Bot Enhanced v18.45.52:
// A LOCAL_AGENT_SIGNIN raised during capability lookup happens before stream(), so tryAgyFailover never ran and
// seats on an unrefreshable Antigravity slot failed every turn. resolveModel now hands the failure to the account
// manager (throttled per route) and retries a fresh probe when the active account changed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const ROOT = path.dirname(fileURLToPath(import.meta.url))

function harness({ failoverSwitches }) {
  let accountId = 'slot-b-dead'
  const calls = []
  const self = {
    modelCache: new Map(),
    lastModelDiscoveryError: new Map(),
    zcodeExactModels: new Map(),
    windows: new Map(),
    engines: new Map([['local-antigravity', { clearModelCache: () => {} }]]),
    deps: {
      customAgents: () => [],
      rt: { state: { bots: { m1: { model: 'local-antigravity/gemini-4-carbon', effort: 'high' } } } },
      agyAccountId: () => accountId,
      ensureAgyAccountId: async () => accountId,
      failoverAgyAccount: async (failedId, code) => {
        calls.push([failedId, code])
        if (failoverSwitches) accountId = 'slot-a-auth'
        return { switched: failoverSwitches }
      },
    },
    probeModels: async (route) => {
      self.lastModelDiscoveryError.set(route, Object.assign(new Error('Authentication required'), { code: -32000 }))
    },
    askModels: async (route) => {
      if (accountId === 'slot-a-auth') {
        self.lastModelDiscoveryError.delete(route)
        self.modelCache.set(route, [{ provider: route, id: 'gemini-4-carbon', name: 'Gemini Carbon', reasoning: { efforts: [{ id: 'high' }] } }])
      }
    },
    listModels: async (route) => self.modelCache.get(route) ?? [],
  }
  return { self, calls }
}

test('v18.45.52: capability-lookup sign-in failure triggers account failover and recovers on the restored slot', async () => {
  const { self, calls } = harness({ failoverSwitches: true })
  const info = await LocalAgentAdapter.prototype.resolveModel.call(self, 'local-antigravity', 'gemini-4-carbon', undefined, 'high')
  assert.equal(info.id, 'gemini-4-carbon')
  assert.deepEqual(calls, [['slot-b-dead', 'LOCAL_AGENT_SIGNIN']])
})

test('v18.45.52: without a healthy slot the failover is throttled and LOCAL_AGENT_SIGNIN is surfaced', async () => {
  const { self, calls } = harness({ failoverSwitches: false })
  const isSignin = (err) => err?.code === 'LOCAL_AGENT_SIGNIN'
  await assert.rejects(() => LocalAgentAdapter.prototype.resolveModel.call(self, 'local-antigravity', 'gemini-4-carbon', undefined, 'high'), isSignin)
  await assert.rejects(() => LocalAgentAdapter.prototype.resolveModel.call(self, 'local-antigravity', 'gemini-4-carbon', undefined, 'high'), isSignin)
  assert.equal(calls.length, 1, 'second lookup inside 60 s must not call failover again')
})

test('v18.45.52: restoring the authenticated slot uses an auto-failover reason so blocked seats auto-resume', () => {
  const src = fs.readFileSync(path.join(ROOT, '../src/host/local-agents/agy-accounts.js'), 'utf8')
  assert.match(src, /reason: 'auto-failover:restore-authenticated-slot'/)
})
