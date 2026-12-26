// Regression tests for DS Bot Enhanced v18.45.53: Antigravity accounts follow only the DS Bot Settings choice.
// - followDesktop:false ignores Antigravity Desktop logins and never adopts an account written from outside DS Bot;
// - agy always runs isolated (AGY_UNIFIED_LOGIN=0) on DS Bot's own CLI credential;
// - loginSlot() signs an account into a slot through the official ACP authenticate flow and stores a refreshable
//   CLI token (tokenOrigin 'cli'); a slot holding an unrefreshable desktop token is shown as needing sign-in.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgyAccountManager, parseCredentialIdentity } from '../src/host/local-agents/agy-accounts.js'

const blob = (email, at, rt, expiry = '2026-12-26T23:00:00+08:00', extra = {}) => Buffer.from(JSON.stringify({
  auth_method: 'consumer', id_token_email: email, token: { access_token: at, refresh_token: rt, expiry }, ...extra,
}), 'utf8')

function backendWith(initial, unifiedInit = null) {
  const state = { legacy: initial ? { blob: initial, userName: 'antigravity', persist: 2 } : null, unified: unifiedInit ? { blob: unifiedInit, userName: 'antigravity-unified', persist: 2 } : null, deletes: 0 }
  state.backend = {
    async readCred() { return state.legacy ? { ...state.legacy, blob: Buffer.from(state.legacy.blob) } : null },
    async readUnifiedCred() { return state.unified ? { ...state.unified, blob: Buffer.from(state.unified.blob) } : null },
    async writeCred(c) { state.legacy = { ...c, blob: Buffer.from(c.blob) } },
    async deleteCred() { state.deletes += 1; state.legacy = null; return true },
    async protect(b) { return b },
    async unprotect(b) { return b },
    dispose() {},
  }
  return state
}

const tempHome = (t) => { const home = mkdtempSync(path.join(tmpdir(), 'dsb-v53-')); t.after(() => rmSync(home, { recursive: true, force: true })); return home }

test('v18.45.53: manual-only mode ignores desktop unified logins and heals external writes back to the chosen slot', async (t) => {
  const aCli = blob('alpha@example.com', 'at_a', 'rt_a')
  const state = backendWith(aCli)
  const mgr = new AgyAccountManager({ home: tempHome(t), backend: state.backend, followDesktop: false })
  t.after(() => mgr.dispose())
  await mgr.syncFromSystem({ notify: false })
  await mgr.switchToSlot('A', { reason: 'manual-switch' })
  const aId = parseCredentialIdentity(aCli).accountId

  // Desktop signs into beta: unified credential changes, and something writes beta into the CLI target.
  const bUni = blob('beta@example.com', 'at_b', 'rt_b', undefined, { unified: true, writer_id: 'w' })
  state.unified = { blob: bUni, userName: 'antigravity-unified', persist: 2 }
  state.legacy = { blob: blob('beta@example.com', 'at_b', 'rt_b'), userName: 'antigravity', persist: 2 }
  const view = await mgr.syncFromSystem({ notify: true })
  assert.equal(view.activeAccountId, aId)
  assert.equal(parseCredentialIdentity(state.legacy.blob).accountId, aId, 'external write healed back to slot A')
  assert.equal(view.slots.find(s => s.slot === 'B').saved, false, 'desktop account is not auto-enrolled')
  assert.equal(view.manualOnly, true)
  assert.equal(mgr.shouldIsolateUnifiedLogin(), true)
})

test('v18.45.53: loginSlot stores a refreshable CLI token and activates it when the previous slot held a desktop token', async (t) => {
  const aDesktop = blob('alpha@example.com', 'at_a', 'rt_a')
  const state = backendWith(aDesktop)
  const bCli = blob('beta@example.com', 'at_b_cli', 'rt_b_cli')
  const changes = []
  const mgr = new AgyAccountManager({
    home: tempHome(t), backend: state.backend, followDesktop: false,
    loginRunner: async () => { state.legacy = { blob: bCli, userName: 'antigravity', persist: 2 } },
    onAccountChanged: info => { changes.push(info) },
  })
  t.after(() => mgr.dispose())
  await mgr.syncFromSystem({ notify: false })
  await mgr.switchToSlot('A', { reason: 'manual-switch' })
  mgr.slots.A = { ...mgr.slots.A, tokenOrigin: 'unified' }
  assert.equal(mgr.statusView().slots.find(s => s.slot === 'A').needsLogin, true)

  const view = await mgr.loginSlot('B')
  const bId = parseCredentialIdentity(bCli).accountId
  assert.equal(state.deletes, 1)
  assert.equal(mgr.slots.B.tokenOrigin, 'cli')
  assert.equal(view.activeSlot, 'B')
  assert.equal(mgr.preferredSlot, 'B')
  assert.equal(view.activeAccountId, bId)
  assert.equal(changes.at(-1).reason, 'manual-switch')
})

test('v18.45.53: loginSlot keeps a healthy previous selection active and restores it if sign-in fails', async (t) => {
  const aCli = blob('alpha@example.com', 'at_a', 'rt_a')
  const state = backendWith(aCli)
  const bCli = blob('beta@example.com', 'at_b', 'rt_b')
  let fail = false
  const mgr = new AgyAccountManager({
    home: tempHome(t), backend: state.backend, followDesktop: false,
    loginRunner: async () => { if (fail) throw new Error('Antigravity sign-in timed out'); state.legacy = { blob: bCli, userName: 'antigravity', persist: 2 } },
  })
  t.after(() => mgr.dispose())
  await mgr.syncFromSystem({ notify: false })
  await mgr.switchToSlot('A', { reason: 'manual-switch' })
  const aId = parseCredentialIdentity(aCli).accountId
  mgr.slots.A = { ...mgr.slots.A, tokenOrigin: 'cli' }

  const view = await mgr.loginSlot('B')
  assert.equal(view.activeAccountId, aId, 'healthy previous selection stays active')
  assert.equal(parseCredentialIdentity(state.legacy.blob).accountId, aId)
  assert.equal(mgr.slots.B.tokenOrigin, 'cli')

  fail = true
  await assert.rejects(() => mgr.loginSlot('B'), /timed out/)
  assert.equal(parseCredentialIdentity(state.legacy.blob).accountId, aId, 'credential restored after a failed sign-in')
})

test('v18.45.53: library default still follows the desktop for existing integrations', () => {
  const mgr = new AgyAccountManager({ backend: null })
  assert.equal(mgr.followDesktopLogin, true)
})
