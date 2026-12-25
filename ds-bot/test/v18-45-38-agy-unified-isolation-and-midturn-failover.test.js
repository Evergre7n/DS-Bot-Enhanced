import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { antigravityEnv, AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import {
  AgyAccountManager,
  parseCredentialIdentity,
  stripUnifiedCredFields,
} from '../src/host/local-agents/agy-accounts.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

test('antigravityEnv preserves explicit AGY_UNIFIED_LOGIN=0 and blocks inherited process.env smuggling', () => {
  const prev = process.env.AGY_UNIFIED_LOGIN
  try {
    process.env.AGY_UNIFIED_LOGIN = '0'
    assert.equal(antigravityEnv({}).AGY_UNIFIED_LOGIN, undefined)
    assert.equal(antigravityEnv({ AGY_UNIFIED_LOGIN: '1' }).AGY_UNIFIED_LOGIN, undefined)

    const isolated = antigravityEnv({ AGY_UNIFIED_LOGIN: '0', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
    assert.equal(isolated.AGY_UNIFIED_LOGIN, '0')
    assert.equal(isolated.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  } finally {
    if (prev === undefined) delete process.env.AGY_UNIFIED_LOGIN
    else process.env.AGY_UNIFIED_LOGIN = prev
  }
})

test('AntigravityEngine.spawnWorker propagates isolateUnifiedLogin predicate to pooled workers', () => {
  let isolated = false
  const root = new AntigravityEngine(
    'local-antigravity',
    { name: 'Antigravity', cwdPerProcess: true },
    { findExecutable: () => undefined, isolateUnifiedLogin: () => isolated },
  )
  const worker = root.spawnWorker(tmpdir())
  assert.equal(worker.isolateUnifiedLogin(), false)
  isolated = true
  assert.equal(worker.isolateUnifiedLogin(), true)
})

test('stripUnifiedCredFields strips unified and writer_id while keeping OAuth fields and accountId identical', () => {
  const unifiedBlob = Buffer.from(JSON.stringify({
    auth_method: 'consumer',
    id_token_email: 'alpha@example.com',
    token: { access_token: 'tok_u', refresh_token: 'ref_u', expiry: '2026-12-26T02:00:00Z' },
    unified: true,
    writer_id: 'desktop-writer-id',
  }), 'utf8')
  const clean = stripUnifiedCredFields(unifiedBlob)
  const parsed = JSON.parse(clean.toString('utf8'))
  assert.equal('unified' in parsed, false)
  assert.equal('writer_id' in parsed, false)
  assert.equal(parsed.auth_method, 'consumer')
  assert.equal(parsed.token.refresh_token, 'ref_u')
  assert.equal(parseCredentialIdentity(clean).accountId, parseCredentialIdentity(unifiedBlob).accountId)
})

test('AgyAccountManager seeds empty legacy cred from unified target and auto-enrolls unseen unified account without writing unified target', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-v38-vault-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const makeUnified = (email, tok) => Buffer.from(JSON.stringify({
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: tok, refresh_token: `ref_${tok}` },
    unified: true,
    writer_id: 'desktop-1',
  }), 'utf8')

  let legacyCred = null
  let unifiedCred = { blob: makeUnified('alpha@example.com', 'a1'), userName: 'antigravity-unified', persist: 2 }
  let legacyWrites = 0

  const backend = {
    async readCred() { return legacyCred ? { ...legacyCred, blob: Buffer.from(legacyCred.blob) } : null },
    async readUnifiedCred() { return unifiedCred ? { ...unifiedCred, blob: Buffer.from(unifiedCred.blob) } : null },
    async writeCred(c) { legacyWrites += 1; legacyCred = { ...c, blob: Buffer.from(c.blob) } },
    async protect(b) { return b },
    async unprotect(b) { return b },
    dispose() {},
  }

  const mgr = new AgyAccountManager({ home, backend })
  t.after(() => mgr.dispose())

  const v1 = await mgr.syncFromSystem({ notify: false })
  assert.equal(v1.signedIn, true)
  assert.equal(v1.activeSlot, 'A')
  assert.equal(legacyWrites, 1)
  const seededJson = JSON.parse(legacyCred.blob.toString('utf8'))
  assert.equal('unified' in seededJson, false)
  assert.equal('writer_id' in seededJson, false)

  unifiedCred = { blob: makeUnified('beta@example.com', 'b1'), userName: 'antigravity-unified', persist: 2 }
  const v2 = await mgr.syncFromSystem({ notify: false })
  assert.equal(v2.activeSlot, 'A')
  assert.equal(v2.slots[0].saved, true)
  assert.equal(v2.slots[1].saved, true)
  assert.equal(legacyWrites, 1)

  await mgr.syncFromSystem({ notify: false })
  assert.equal(legacyWrites, 1)
})

test('LocalAgentAdapter.tryAgyFailover switches proactively on mid-turn quota exhaustion without replaying side-effectful turns', async () => {
  const calls = []
  let closedLives = 0
  const adapter = new LocalAgentAdapter({
    rt: { state: { bots: {}, localAgents: { sessions: {} } }, chatOwners: new Map(), groupOwners: new Map(), taskOwners: new Map() },
    customAgents: () => [],
    findExecutable: () => 'C:\\agy.exe',
    spawnEngine: () => ({}),
    usedModels: () => [],
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
    failoverAgyAccount: async (acctId, code, msg) => {
      calls.push({ acctId, code, msg })
      return { switched: true, accountId: 'acct_B', slot: 'B' }
    },
  })
  adapter.closeLive = async () => { closedLives += 1 }

  const quotaErr = Object.assign(
    new Error('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m52s.'),
    { code: 'LOCAL_AGENT_QUOTA' },
  )

  const midTurnLive = {
    spec: { nativeAntigravity: true },
    agyAccountId: 'acct_A',
    nativeProgress: true,
    pending: new Map(),
    handed: 'msg-2',
    handedBefore: 'msg-1',
    dead: false,
  }
  const replayMid = await adapter.tryAgyFailover(midTurnLive, {}, quotaErr, { allowReplay: false })
  assert.equal(replayMid, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].acctId, 'acct_A')
  assert.equal(calls[0].code, 'LOCAL_AGENT_QUOTA')
  assert.match(calls[0].msg, /Resets in 2h3m52s/)
  assert.equal(midTurnLive.handed, 'msg-2')
  assert.equal(closedLives, 1)

  const zeroProgressLive = {
    spec: { nativeAntigravity: true },
    agyAccountId: 'acct_A',
    nativeProgress: false,
    pending: new Map(),
    handed: 'msg-2',
    handedBefore: 'msg-1',
    hasHandedBefore: true,
    dead: false,
  }
  const replayZero = await adapter.tryAgyFailover(zeroProgressLive, {}, quotaErr, { allowReplay: true })
  assert.equal(replayZero, true)
  assert.equal(zeroProgressLive.handed, 'msg-1')
  assert.equal(closedLives, 2)

  const pendingLive = {
    spec: { nativeAntigravity: true },
    agyAccountId: 'acct_B',
    nativeProgress: true,
    pending: new Map([['call-1', {}]]),
    dead: false,
  }
  const replayPending = await adapter.tryAgyFailover(pendingLive, {}, quotaErr, { allowReplay: false })
  assert.equal(replayPending, false)
  assert.equal(closedLives, 2)

  const nonQuotaErr = Object.assign(new Error('ordinary runtime failure'), { code: 'LOCAL_AGENT_ERROR' })
  const countBefore = calls.length
  assert.equal(await adapter.tryAgyFailover(zeroProgressLive, {}, nonQuotaErr, { allowReplay: true }), false)
  assert.equal(calls.length, countBefore)
})
