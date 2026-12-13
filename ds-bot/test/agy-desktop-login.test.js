import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyAccountManager, desktopAccountReader, parseCredentialIdentity } from '../src/host/local-agents/agy-accounts.js'

const emails = ['test01@example.com', 'test11@example.com']
const blob = address => Buffer.from(JSON.stringify({ id_token_email: address }))
const ids = emails.map(address => parseCredentialIdentity(blob(address)).accountId)
async function setup() {
  const state = { writes: 0, busy: false, current: 0, desktop: { accountId: ids[1], generation: 10 }, reasons: [] }
  const backend = {
    async readCred() {
      if (state.unreadable) throw new Error('read failed')
      return state.current == null ? null : { blob: blob(emails[state.current]) }
    },
    async writeCred({ blob: value }) {
      state.writes++
      if (!state.skip) state.current = ids.indexOf(parseCredentialIdentity(value).accountId)
    },
    async protect(buf) { return buf },
    async unprotect(buf) { return buf },
  }
  const m = state.m = new AgyAccountManager({ backend,
    desktopAccount: async () => state.desktop, canFollow: () => !state.busy,
    onAccountChanged: async info => { state.reasons.push(info.reason) },
  })
  await m.saveCurrentToSlot('A')
  state.current = 1
  await m.saveCurrentToSlot('B')
  state.current = null
  state.read = () => m.syncFromSystem()
  return state
}

test('same mask, unique slot, complete addresses confined to the settings response', async () => {
  const t = await setup()
  const plain = t.m.statusView()
  assert.equal(plain.slots[0].mask, plain.slots[1].mask)
  assert.deepEqual((await t.m.settingsView()).slots.map(s => s.email), emails)
  for (const address of emails) {
    assert.ok(!JSON.stringify(t.m.statusView()).includes(address))
    assert.ok(!JSON.stringify(t.m.slots).includes(address))
  }
  t.m.slots.A.accountId = ids[1]
  assert.ok(!(await t.m.settingsView()).slots[0].email)
})
test('login on B with no CLI identity is restored once and followed by A', async () => {
  const t = await setup()
  assert.equal((await t.read()).desktopState, 'switching')
  await Promise.all([t.read(), t.read(), t.read()])
  assert.equal(t.current, 1)
  assert.deepEqual(t.reasons, ['desktop-login'])
  assert.equal(t.writes, 1)
  assert.equal(t.m.statusView().desktopSlot, 'B')
  t.desktop = { accountId: ids[0], generation: 12 }
  await t.read()
  assert.equal((await t.read()).activeSlot, 'A')
  assert.equal(t.writes, 2)
})
test('no switch for missing marker, unknown account, busy turn or failed read', async () => {
  const t = await setup()
  const saved = t.desktop
  for (const d of [{ state: 'signed-out' }, { state: 'unavailable' }, { accountId: 'unknown', generation: 10 }]) {
    t.desktop = d
    await t.read()
    assert.equal((await t.read()).desktopState, d.state ?? 'unmatched')
  }
  t.desktop = saved
  t.busy = true
  await t.read()
  assert.equal((await t.read()).desktopState, 'deferred')
  t.busy = false
  t.unreadable = true
  await t.read()
  assert.equal(t.writes, 0)
  t.unreadable = false
  assert.equal((await t.read()).activeSlot, 'B')
})
test('manual choice and quota failover survive polls', async () => {
  const t = await setup()
  await t.read()
  await t.read()
  await t.m.switchToSlot('A')
  for (let i = 0; i < 3; i++) assert.equal((await t.read()).activeSlot, 'A')
  await t.m.switchToSlot('B')
  await t.m.failoverFromAccount(ids[1])
  assert.equal((await t.read()).activeSlot, 'A')
  t.desktop.generation++
  await t.read()
  assert.equal((await t.read()).desktopState, 'deferred')
})
test('unconfirmed credential and rejected session do not spin', async () => {
  for (const skip of [true,false]) {
    const t = await setup()
    t.skip = skip
    await t.read()
    await t.read()
    t.current = null
    await t.read()
    assert.equal((await t.read()).desktopState, 'sign-in-required')
    assert.equal(t.writes, 1)
  }
})
test('desktop identity needs both local signals, no mail or history in result', async t => {
  const home = await mkdtemp(join(tmpdir(),'desktop-test-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  const read = desktopAccountReader(home,home)
  await mkdir(join(home,'Antigravity'))
  const file = join(home,'Antigravity','app_storage.json')
  await writeFile(file,JSON.stringify({'agy.onboarding.lastLoginUsername':'  TEST01@EXAMPLE.COM '}))
  assert.equal((await read()).state,'unavailable')
  await mkdir(join(home,'.gemini'))
  const mark = join(home,'.gemini','antigravity-unified-session')
  await writeFile(mark,'')
  assert.equal((await read()).accountId,ids[0])
  assert.ok(!JSON.stringify(await read()).includes('@'))
  await writeFile(file,JSON.stringify({'agy.onboarding.lastLoginUsername':''}))
  assert.equal((await read()).state,'signed-out')
  await rm(mark)
  assert.equal((await read()).state,'unavailable')
})
