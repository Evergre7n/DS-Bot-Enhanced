import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgyAccountManager } from '../src/host/local-agents/agy-accounts.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

test('AgyAccountManager exposes loginInProgress across deleteCred and loginRunner window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-agy-login-guard-'))
  try {
    let seenInProgressDuringDelete = false
    let seenInProgressDuringLogin = false
    const fakeCred = {
      blob: Buffer.from(JSON.stringify({
        account_id: 'acct-test-1',
        email: 'user1@example.com',
        refresh_token: 'rt-1',
        access_token: 'at-1',
        expiry: Date.now() + 3600_000,
      })),
    }
    let stored = fakeCred
    let mgr
    mgr = new AgyAccountManager({
      home: dir,
      followDesktop: false,
      backend: {
        supported: () => true,
        readCred: async () => stored,
        writeCred: async (c) => { stored = c },
        deleteCred: async () => {
          seenInProgressDuringDelete = mgr.isLoginInProgress()
          stored = null
        },
        protect: async (b) => b,
        unprotect: async (b) => b,
      },
      loginRunner: async () => {
        seenInProgressDuringLogin = mgr.isLoginInProgress()
        stored = fakeCred
      },
    })
    assert.equal(mgr.isLoginInProgress(), false)
    await mgr.loginSlot('A')
    assert.equal(seenInProgressDuringDelete, true)
    assert.equal(seenInProgressDuringLogin, true)
    assert.equal(mgr.isLoginInProgress(), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('askModels skips probing empty CredMan while agyLoginInProgress is true and fails over once on -32000 otherwise', async () => {
  const warnings = []
  let listCalls = 0
  let inProgress = true
  let activeId = 'acct-A'
  const adapter = new LocalAgentAdapter({
    rt: { warn: (...args) => warnings.push(args.join(' ')) },
    customAgents: () => [],
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-test-')),
    agyLoginInProgress: () => inProgress,
    agyAccountId: () => activeId,
    ensureAgyAccountId: async () => activeId,
    failoverAgyAccount: async () => { activeId = 'acct-B'; return { switched: true } },
    spawnEngine: () => ({
      usesIsolatedCatalogWorker: () => false,
      clearModelCache: () => {},
      close: async () => {},
      listModels: async () => {
        listCalls += 1
        if (activeId === 'acct-A') {
          const err = new Error('Authentication required')
          err.code = -32000
          throw err
        }
        return [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]
      },
    }),
  })

  // 1) During loginSlot window: must not spawn or warn -32000.
  const deferred = await adapter.askModels('local-antigravity')
  assert.equal(listCalls, 0)
  assert.equal(warnings.length, 0)
  assert.deepEqual(deferred, { kind: 'native-model-discovery-deferred', reason: 'sign-in-in-progress' })

  // 2) Outside loginSlot window: -32000 triggers throttled failover to acct-B and succeeds without noisy warning.
  inProgress = false
  const afterFailover = await adapter.askModels('local-antigravity')
  assert.equal(afterFailover, undefined)
  assert.equal(listCalls, 2)
  assert.equal(warnings.length, 0)
  assert.equal(adapter.modelCache.get('local-antigravity')?.[0]?.id, 'gemini-4-neon')
})
