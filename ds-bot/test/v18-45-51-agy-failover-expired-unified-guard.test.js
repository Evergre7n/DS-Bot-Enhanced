// Regression tests for DS Bot Enhanced v18.45.51:
// When Slot A (currently active & matching Antigravity Desktop unified login) hits a 5-hour quota 429,
// failoverFromAccount must NOT switch into Slot B if Slot B only holds an expired desktop-unified token
// (which always fails with oauth2: "unauthorized_client" under AGY_UNIFIED_LOGIN=0), and if an older
// untagged isolated slot immediately hits LOCAL_AGENT_SIGNIN while Slot A is in quota cooldown, it must
// mark that slot as unified-origin and restore the authenticated slot instead of stranding preferredSlot.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgyAccountManager, isAntigravityTokenExpired, parseCredentialIdentity } from '../src/host/local-agents/agy-accounts.js'

const makeBlob = (email, access, refresh, expiry, extra = {}) => Buffer.from(JSON.stringify({
  auth_method: 'consumer',
  id_token_email: email,
  token: { access_token: access, refresh_token: refresh, expiry },
  ...extra,
}), 'utf8')

function fakeBackend(initLegacy, initUnified) {
  let legacy = initLegacy ? { blob: initLegacy, userName: 'antigravity', persist: 2 } : null
  let unified = initUnified ? { blob: initUnified, userName: 'antigravity-unified', persist: 2 } : null
  return {
    get legacy() { return legacy },
    set legacy(v) { legacy = v },
    get unified() { return unified },
    set unified(v) { unified = v },
    backend: {
      async readCred() { return legacy ? { ...legacy, blob: Buffer.from(legacy.blob) } : null },
      async readUnifiedCred() { return unified ? { ...unified, blob: Buffer.from(unified.blob) } : null },
      async writeCred(c) { legacy = { ...c, blob: Buffer.from(c.blob) } },
      async protect(b) { return b },
      async unprotect(b) { return b },
      dispose() {},
    },
  }
}

test('v18.45.51: isAntigravityTokenExpired respects skew window', () => {
  const now = Date.parse('2026-12-26T20:00:00+08:00')
  assert.equal(isAntigravityTokenExpired(makeBlob('a@example.com', 'at', 'rt', '2026-12-26T17:43:09+08:00'), now), true)
  assert.equal(isAntigravityTokenExpired(makeBlob('a@example.com', 'at', 'rt', '2026-12-26T20:00:30+08:00'), now), true)
  assert.equal(isAntigravityTokenExpired(makeBlob('a@example.com', 'at', 'rt', '2026-12-26T20:39:48+08:00'), now), false)
})

test('v18.45.51: 429 failover skips an expired unified-origin alternate slot and preserves Slot A', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsb-v51-skip-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const now = Date.parse('2026-12-26T20:00:00+08:00')
  const bExpiredUni = makeBlob('beta@example.com', 'at_b', 'rt_b', '2026-12-26T17:43:09+08:00', { unified: true, writer_id: 'w1' })
  const bExpiredLeg = makeBlob('beta@example.com', 'at_b', 'rt_b', '2026-12-26T17:43:09+08:00')
  const aFreshUni = makeBlob('alpha@example.com', 'at_a', 'rt_a', '2026-12-26T20:39:48+08:00', { unified: true, writer_id: 'w1' })
  const aFreshLeg = makeBlob('alpha@example.com', 'at_a', 'rt_a', '2026-12-26T20:39:48+08:00')
  const aId = parseCredentialIdentity(aFreshLeg).accountId

  const state = fakeBackend(bExpiredLeg, bExpiredUni)
  const mgr = new AgyAccountManager({ home, backend: state.backend, now: () => now })
  t.after(() => mgr.dispose())

  // Enroll B as unified-origin expired and pin preferredSlot, then switch Desktop to A (fresh unified)
  await mgr.syncFromSystem({ notify: false })
  assert.equal(mgr.slots.A.tokenOrigin, 'unified')
  await mgr.switchToSlot('A', { reason: 'manual-switch' })
  state.unified = { blob: aFreshUni, userName: 'antigravity-unified', persist: 2 }
  state.legacy = { blob: aFreshLeg, userName: 'antigravity', persist: 2 }
  await mgr.syncFromSystem({ notify: false })
  assert.equal(mgr.activeAccountId, aId)

  // Now A hits 429 quota: failover must skip B (expired unified-origin) and keep A active instead of stranding on B
  const out = await mgr.failoverFromAccount(aId, 'LOCAL_AGENT_QUOTA', 'Individual quota reached. Resets in 5h')
  assert.equal(out.switched, false)
  assert.equal(out.reason, 'alternate-slot-unified-token-expired')
  assert.equal(mgr.activeAccountId, aId)
  assert.equal(mgr.preferredAccountId, aId)
})

test('v18.45.51: isolated LOCAL_AGENT_SIGNIN marks untagged legacy-unrefreshable slot and restores authenticated desktop slot', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'dsb-v51-restore-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const now = Date.parse('2026-12-26T20:00:00+08:00')
  const aFreshUni = makeBlob('alpha@example.com', 'at_a', 'rt_a', '2026-12-26T20:39:48+08:00', { unified: true, writer_id: 'w1' })
  const aFreshLeg = makeBlob('alpha@example.com', 'at_a', 'rt_a', '2026-12-26T20:39:48+08:00')
  const bExpiredLeg = makeBlob('beta@example.com', 'at_b', 'rt_b', '2026-12-26T17:43:09+08:00')
  const aId = parseCredentialIdentity(aFreshLeg).accountId
  const bId = parseCredentialIdentity(bExpiredLeg).accountId

  const state = fakeBackend(aFreshLeg, aFreshUni)
  const mgr = new AgyAccountManager({ home, backend: state.backend, now: () => now })
  t.after(() => mgr.dispose())
  await mgr.syncFromSystem({ notify: false })
  // Simulate pre-v18.45.49 untagged slot B holding an expired desktop copy
  mgr.slots.B = { slot: 'B', ...(await mgr.encryptCredSnapshot({ blob: bExpiredLeg, userName: 'antigravity', persist: 2 }, parseCredentialIdentity(bExpiredLeg))) }

  // 1) A hits 429 -> failover tries untagged B
  const first = await mgr.failoverFromAccount(aId, 'LOCAL_AGENT_QUOTA', 'Resets in 5h')
  assert.equal(first.switched, true)
  assert.equal(mgr.activeAccountId, bId)

  // 2) B immediately fails with LOCAL_AGENT_SIGNIN (unauthorized_client) while A is in 5h cooldown:
  // must tag B as unified-origin AND restore preferredSlot/activeSlot back to authenticated A.
  const second = await mgr.failoverFromAccount(bId, 'LOCAL_AGENT_SIGNIN', 'Authentication required (-32000)')
  assert.equal(second.switched, false)
  assert.equal(mgr.slots.B.tokenOrigin, 'unified')
  assert.equal(mgr.activeAccountId, aId)
  assert.equal(mgr.preferredAccountId, aId)
})
