// Regression tests for DS Bot Enhanced v18.45.36:
// - channel.js isLocalAccountSettings accepts DSH local HTTP bridge (http://dsh.internal) with loopback Host/Origin
//   while strictly rejecting liveshare.internal, missing/remote Host, cross-origin requests, and non-app runtimes.
// - agy-accounts.js parseQuotaCooldownMs parses `Resets in ...` durations and stops 60s failover ping-pong
//   when both A/B slots hit their 5h quota cap concurrently.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgyAccountManager, parseCredentialIdentity, parseQuotaCooldownMs } from '../src/host/local-agents/agy-accounts.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('v18.45.36: channel.js isLocalAccountSettings allows dsh.internal+loopback and rejects liveshare/remote origins', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/channel.js'), 'utf8')
  const start = src.indexOf('const isLoopbackHost')
  const end = src.indexOf('\n  // An exact Fetch route', start)
  assert.ok(start > 0 && end > start, 'must locate isLocalAccountSettings block')
  const buildFn = dsBotApp => new Function('process', `${src.slice(start, end)}\nreturn isLocalAccountSettings;`)({ env: { DS_BOT_APP: dsBotApp } })

  const check = buildFn('1')
  const checkNonApp = buildFn('0')

  const desktopReq = new Request('http://dsh.internal/api/bot', {
    method: 'POST',
    headers: { host: '127.0.0.1:38892', origin: 'http://127.0.0.1:38892' },
  })
  assert.equal(check(desktopReq), true)
  assert.equal(check(new Request('http://dsh.internal/api/bot', { method: 'POST', headers: { host: '127.0.0.1:38892', origin: 'http://localhost:38892' } })), true)
  assert.equal(check(new Request('http://dsh.internal/api/bot', { method: 'POST', headers: { host: '127.0.0.1:38892' } })), true)
  assert.equal(check(new Request('http://127.0.0.1:38892/api/bot', { method: 'POST', headers: { origin: 'http://127.0.0.1:38892' } })), true)

  assert.equal(check(new Request('http://liveshare.internal/api/bot', { method: 'POST', headers: { host: '127.0.0.1:38892', origin: 'http://127.0.0.1:38892' } })), false)
  assert.equal(check(new Request('http://dsh.internal/api/bot', { method: 'POST' })), false)
  assert.equal(check(new Request('http://dsh.internal/api/bot', { method: 'POST', headers: { host: '192.168.8.14:38892', origin: 'http://192.168.8.14:38892' } })), false)
  assert.equal(check(new Request('http://dsh.internal/api/bot', { method: 'POST', headers: { host: '127.0.0.1:38892', origin: 'https://evil.example' } })), false)
  assert.equal(check(new Request('http://dsh.internal/api/bot', { method: 'POST', headers: { host: '127.0.0.1:38892', origin: 'http://127.0.0.1:9999' } })), false)
  assert.equal(checkNonApp(desktopReq), false)
})

test('v18.45.36: parseQuotaCooldownMs parses Resets in durations and stops 60s dual-exhausted failover ping-pong', async () => {
  assert.equal(parseQuotaCooldownMs('Individual quota reached. Resets in 1h9m47s.'), (3600 + 9 * 60 + 47) * 1000)
  assert.equal(parseQuotaCooldownMs('Individual quota reached. Resets in 55m17s.'), (55 * 60 + 17) * 1000)
  assert.equal(parseQuotaCooldownMs('Individual quota reached. Resets in 20s.', 60_000), 60_000)
  assert.equal(parseQuotaCooldownMs('Individual quota reached. Resets in 99h.'), 6 * 3600 * 1000)
  assert.equal(parseQuotaCooldownMs('RESOURCE_EXHAUSTED (code 429): generic', 60_000), 60_000)

  const emails = ['alpha01@example.com', 'alpha11@example.com']
  const mkBlob = e => Buffer.from(JSON.stringify({ id_token_email: e }))
  const ids = emails.map(e => parseCredentialIdentity(mkBlob(e)).accountId)
  let cur = 0
  let clock = 1_700_000_000_000
  const backend = {
    async readCred() { return { blob: mkBlob(emails[cur]) } },
    async writeCred({ blob }) { cur = ids.indexOf(parseCredentialIdentity(blob).accountId) },
    async protect(b) { return b },
    async unprotect(b) { return b },
  }
  const mgr = new AgyAccountManager({ backend, now: () => clock })
  await mgr.saveCurrentToSlot('A')
  cur = 1
  await mgr.saveCurrentToSlot('B')
  cur = 0
  await mgr.syncFromSystem({ notify: false })

  const r1 = await mgr.failoverFromAccount(ids[0], 'LOCAL_AGENT_QUOTA', 'Individual quota reached. Resets in 55m0s.')
  assert.equal(r1.switched, true)
  assert.equal(r1.slot, 'B')

  clock += 120_000
  const r2 = await mgr.failoverFromAccount(ids[1], 'LOCAL_AGENT_QUOTA', 'Individual quota reached. Resets in 53m0s.')
  assert.equal(r2.switched, false)
  assert.equal(r2.reason, 'no-healthy-alternate-slot')
  assert.equal(cur, 1)

  clock += 54 * 60_000
  const r3 = await mgr.failoverFromAccount(ids[1], 'LOCAL_AGENT_QUOTA', 'Individual quota reached. Resets in 10m0s.')
  assert.equal(r3.switched, true)
  assert.equal(r3.slot, 'A')

  const sv = await mgr.settingsView()
  assert.deepEqual(sv.slots.map(s => s.email), emails)
  mgr.dispose()

  const adapterSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/local-agents/adapter.js'), 'utf8')
  const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/local-agents/index.js'), 'utf8')
  assert.ok(adapterSrc.includes('this.deps.failoverAgyAccount(live.agyAccountId, mapped.code, mapped.message)'))
  assert.ok(indexSrc.includes('failoverAgyAccount: (failedId, reasonCode, detail) => agyAccounts.failoverFromAccount(failedId, reasonCode, detail)'))
})
