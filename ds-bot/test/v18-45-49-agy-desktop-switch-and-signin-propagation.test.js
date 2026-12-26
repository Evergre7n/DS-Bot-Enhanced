// Regression tests for DS Bot Enhanced v18.45.49:
// Switching accounts in Antigravity Desktop used to break every Antigravity seat with
// `oauth2: "unauthorized_client"` -> `-32000 Authentication required` -> misleading
// `LOCAL_AGENT_MODEL: Native saved thinking-level capability lookup failed` because:
//  1) syncFromSystemInternal treated the Desktop's write to gemini:antigravity as a retiring-worker
//     drift and overwrote it back to the previous slot's expired unified token;
//  2) index.js canFollow blocked desktop-follow whenever any single seat was mid-turn;
//  3) askModels/resolveModel swallowed -32000 Authentication required as LOCAL_AGENT_MODEL.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgyAccountManager, credMatchesUnifiedToken, parseCredentialIdentity } from '../src/host/local-agents/agy-accounts.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const makeBlob = (email, access, refresh, extra = {}) => Buffer.from(JSON.stringify({
  auth_method: 'consumer',
  id_token_email: email,
  token: { access_token: access, refresh_token: refresh, expiry: '2026-12-26T18:49:05+08:00' },
  ...extra,
}), 'utf8')

function fakeBackend(initLegacy, initUnified) {
  let legacy = initLegacy ? { blob: initLegacy, userName: 'antigravity', persist: 2 } : null
  let unified = initUnified ? { blob: initUnified, userName: 'antigravity-unified', persist: 2 } : null
  const writes = []
  return {
    get legacy() { return legacy },
    set legacy(v) { legacy = v },
    get unified() { return unified },
    set unified(v) { unified = v },
    writes,
    backend: {
      async readCred() { return legacy ? { ...legacy, blob: Buffer.from(legacy.blob) } : null },
      async readUnifiedCred() { return unified ? { ...unified, blob: Buffer.from(unified.blob) } : null },
      async writeCred(c) { writes.push(parseCredentialIdentity(c.blob)?.accountId); legacy = { ...c, blob: Buffer.from(c.blob) } },
      async protect(b) { return b },
      async unprotect(b) { return b },
      dispose() {},
    },
  }
}

test('v18.45.49: credMatchesUnifiedToken distinguishes unified-origin copies from independent CLI tokens', () => {
  const u = makeBlob('a@example.com', 'at_u', 'rt_u', { unified: true, writer_id: 'w1' })
  const same = makeBlob('a@example.com', 'at_u', 'rt_u')
  const cli = makeBlob('a@example.com', 'at_cli', 'rt_cli')
  assert.equal(credMatchesUnifiedToken(same, u), true)
  assert.equal(credMatchesUnifiedToken(cli, u), false)
})

test('v18.45.49: Desktop account switch is accepted immediately and not reverted to the old slot; retiring worker writeback is still healed', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsb-v49-switch-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const aCli = makeBlob('alpha@example.com', 'at_a_cli', 'rt_a_cli')
  const bUni = makeBlob('beta@example.com', 'at_b_u', 'rt_b_u', { unified: true, writer_id: 'w1' })
  const bLeg = makeBlob('beta@example.com', 'at_b_u', 'rt_b_u')
  const aId = parseCredentialIdentity(aCli).accountId
  const bId = parseCredentialIdentity(bLeg).accountId

  const state = fakeBackend(aCli, null)
  const changes = []
  const mgr = new AgyAccountManager({
    home,
    backend: state.backend,
    desktopAccount: async () => ({ accountId: parseCredentialIdentity(state.unified?.blob ?? aCli).accountId, generation: state.unified ? 2 : 1 }),
    canFollow: () => true,
    onAccountChanged: (info) => { changes.push(info) },
  })
  t.after(() => mgr.dispose())

  // Enroll Slot A (true CLI token), then switch Desktop to Slot B (unified token)
  await mgr.syncFromSystem({ notify: false })
  assert.equal(mgr.activeSlot, 'A')
  assert.equal(mgr.slots.A.tokenOrigin, 'cli')
  await mgr.switchToSlot('A', { reason: 'manual-switch' })

  // Desktop switches to B (writes both unified + legacy)
  state.unified = { blob: bUni, userName: 'antigravity-unified', persist: 2 }
  state.legacy = { blob: bLeg, userName: 'antigravity', persist: 2 }
  const afterB = await mgr.syncFromSystem({ notify: true })
  assert.equal(afterB.activeSlot, 'B')
  assert.equal(mgr.preferredSlot, 'B')
  assert.equal(mgr.shouldIsolateUnifiedLogin(), false)

  // Desktop switches back to A (writes unified A + legacy A): must follow immediately AND protect Slot A's true CLI token
  const aUni = makeBlob('alpha@example.com', 'at_a_u', 'rt_a_u', { unified: true, writer_id: 'w1' })
  const aLegU = makeBlob('alpha@example.com', 'at_a_u', 'rt_a_u')
  state.unified = { blob: aUni, userName: 'antigravity-unified', persist: 2 }
  state.legacy = { blob: aLegU, userName: 'antigravity', persist: 2 }
  const afterA = await mgr.syncFromSystem({ notify: true })
  assert.equal(afterA.activeSlot, 'A')
  assert.equal(mgr.preferredSlot, 'A')
  assert.equal(mgr.slots.A.tokenOrigin, 'cli', 'unified copy must not overwrite an existing true CLI token')
  assert.equal(mgr.shouldIsolateUnifiedLogin(), false)

  // Now simulate a retiring worker writing B back to gemini:antigravity ONLY while Desktop stays on A:
  // must STILL heal back to preferredSlot A!
  const bRefreshed = makeBlob('beta@example.com', 'at_b_2', 'rt_b_2')
  state.legacy = { blob: bRefreshed, userName: 'antigravity', persist: 2 }
  const healed = await mgr.syncFromSystem({ notify: true })
  assert.equal(healed.activeSlot, 'A')
  assert.equal(parseCredentialIdentity(state.legacy.blob).accountId, aId)
  assert.equal(mgr.slots.B.accountId, bId)
})

test('v18.45.49: resolveModel syncs AGY account and recovers on -32000 auth error, or throws LOCAL_AGENT_SIGNIN (never LOCAL_AGENT_MODEL)', async () => {
  let accountId = 'slot-b-expired'
  let probes = 0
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
      ensureAgyAccountId: async () => { accountId = 'slot-a-fresh'; return accountId },
    },
    probeModels: async (route) => {
      probes += 1
      self.lastModelDiscoveryError.set(route, Object.assign(new Error('Authentication required'), { code: -32000 }))
      return []
    },
    askModels: async (route) => {
      probes += 1
      if (accountId === 'slot-a-fresh') {
        self.lastModelDiscoveryError.delete(route)
        self.modelCache.set(route, [{ provider: route, id: 'gemini-4-carbon', name: 'Gemini Carbon', reasoning: { efforts: [{ id: 'high' }] } }])
      }
    },
    listModels: async (route) => self.modelCache.get(route) ?? [],
  }
  const info = await LocalAgentAdapter.prototype.resolveModel.call(self, 'local-antigravity', 'gemini-4-carbon', undefined, 'high')
  assert.equal(info.id, 'gemini-4-carbon')
  assert.equal(probes, 2)

  // Negative control: when account did not change and auth stays broken, surface LOCAL_AGENT_SIGNIN instead of LOCAL_AGENT_MODEL.
  self.modelCache.clear()
  self.deps.ensureAgyAccountId = async () => accountId
  await assert.rejects(
    () => LocalAgentAdapter.prototype.resolveModel.call(self, 'local-antigravity', 'gemini-4-carbon', undefined, 'high'),
    (err) => err?.code === 'LOCAL_AGENT_SIGNIN' && /Authentication required/.test(err.message),
  )
})

test('v18.45.49: index.js canFollow does not stall desktop follow behind a busy Antigravity worker', () => {
  const index = fs.readFileSync(path.join(ROOT, '../src/host/local-agents/index.js'), 'utf8')
  assert.match(index, /canFollow:\s*\(\)\s*=>\s*Boolean\(adapter && !disposed/)
})
