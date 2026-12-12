import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AgyAccountManager,
  createWin32CredBackend,
  maskAccountEmail,
  parseCredentialIdentity,
} from '../src/host/local-agents/agy-accounts.js'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

function makeCredBlob(email, accessToken) {
  return Buffer.from(JSON.stringify({
    auth_method: 'oauth',
    id_token_email: email,
    token: { access_token: accessToken, expiry: Date.now() + 3600_000 },
    writer_id: 'agy-cli',
  }), 'utf8')
}

function makeFakeBackend(initialBlob = null) {
  let systemCred = initialBlob
    ? { blob: Buffer.from(initialBlob), userName: 'antigravity', persist: 2 }
    : null
  let writes = 0
  return {
    get writes() { return writes },
    setSystemBlob(blob) {
      systemCred = blob ? { blob: Buffer.from(blob), userName: 'antigravity', persist: 2 } : null
    },
    getSystemBlob() {
      return systemCred?.blob ?? null
    },
    async readCred() {
      return systemCred ? { ...systemCred, blob: Buffer.from(systemCred.blob) } : null
    },
    async writeCred({ blob, userName = 'antigravity', persist = 2 }) {
      writes += 1
      systemCred = { blob: Buffer.from(blob), userName, persist }
    },
    async protect(plainBuf) {
      return Buffer.concat([Buffer.from('DPAPI_V1:', 'utf8'), plainBuf])
    },
    async unprotect(cipherBuf) {
      const prefix = 'DPAPI_V1:'
      const str = cipherBuf.toString('utf8', 0, prefix.length)
      assert.equal(str, prefix)
      return Buffer.from(cipherBuf.subarray(prefix.length))
    },
    dispose() {},
  }
}

test('parseCredentialIdentity keeps accountId stable across OAuth token refreshes and masks email', () => {
  const b1 = makeCredBlob('Alice.Dev@example.com', 'tok_111')
  const b2 = makeCredBlob('alice.dev@example.com', 'tok_222_refreshed')
  const b3 = makeCredBlob('bob.ops@example.com', 'tok_333')

  const id1 = parseCredentialIdentity(b1)
  const id2 = parseCredentialIdentity(b2)
  const id3 = parseCredentialIdentity(b3)

  assert.equal(id1.accountId, id2.accountId, 'Routine OAuth refresh on same account must keep identical accountId')
  assert.notEqual(id1.blobHash, id2.blobHash, 'Refreshed token blobHash should reflect updated token')
  assert.notEqual(id1.accountId, id3.accountId, 'Different email must produce distinct accountId')
  assert.equal(id1.mask, 'al***v@example.com')
  assert.equal(maskAccountEmail('ab@x.io'), 'a***@x.io')
})

test('AgyAccountManager auto-enrolls Slot A/B, ignores token refresh churn, switches slots, and serializes concurrent 429 failovers', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-agy-vault-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const acctABlob1 = makeCredBlob('alpha.one@example.com', 'tok_a1')
  const acctABlob2 = makeCredBlob('alpha.one@example.com', 'tok_a2_refreshed')
  const acctBBlob1 = makeCredBlob('beta.two@example.com', 'tok_b1')
  const backend = makeFakeBackend(acctABlob1)
  const events = []
  let fakeNow = 1_000_000

  const mgr = new AgyAccountManager({
    home,
    backend,
    quotaCooldownMs: 60_000,
    now: () => fakeNow,
    onAccountChanged: async (info) => { events.push(info) },
  })
  t.after(() => mgr.dispose())

  // 1. Initial sync enrolls Account A into Slot A without firing external-login notification
  const v1 = await mgr.syncFromSystem({ notify: true })
  assert.equal(v1.signedIn, true)
  assert.equal(v1.activeSlot, 'A')
  assert.equal(v1.slots[0].saved, true)
  assert.equal(v1.slots[1].saved, false)
  assert.equal(events.length, 0)

  // 2. OAuth token refresh on Account A updates vault silently without triggering swap
  const savedHashBefore = mgr.slots.A.blobHash
  backend.setSystemBlob(acctABlob2)
  await mgr.syncFromSystem({ notify: true })
  assert.notEqual(mgr.slots.A.blobHash, savedHashBefore)
  assert.equal(events.length, 0, 'OAuth refresh on same account must NOT trigger account-swap event')

  // 3. External `agy acp --login` to Account B auto-saves into empty Slot B and notifies
  backend.setSystemBlob(acctBBlob1)
  const v2 = await mgr.syncFromSystem({ notify: true })
  assert.equal(v2.activeSlot, 'B')
  assert.equal(v2.slots[0].saved, true)
  assert.equal(v2.slots[1].saved, true)
  assert.equal(events.length, 1)
  assert.equal(events[0].reason, 'external-login')
  assert.equal(events[0].slot, 'B')

  const acctAId = mgr.slots.A.accountId
  const acctBId = mgr.slots.B.accountId

  // 4. Manual 1-click switch back to Slot A writes refreshed Account A token to CredMan
  const v3 = await mgr.switchToSlot('A')
  assert.equal(v3.activeSlot, 'A')
  assert.equal(v3.activeAccountId, acctAId)
  assert.equal(JSON.parse(backend.getSystemBlob().toString('utf8')).token.access_token, 'tok_a2_refreshed')
  assert.equal(events.at(-1).reason, 'manual-switch')

  // 5. Two concurrent 429 failovers from Account A must switch to Slot B ONCE (no ping-pong!)
  const writesBeforeFailover = backend.writes
  const [f1, f2] = await Promise.all([
    mgr.failoverFromAccount(acctAId, 'LOCAL_AGENT_QUOTA'),
    mgr.failoverFromAccount(acctAId, 'LOCAL_AGENT_QUOTA'),
  ])
  assert.equal(f1.switched, true)
  assert.equal(f1.alreadySwitched, false)
  assert.equal(f1.slot, 'B')
  assert.equal(f2.switched, true)
  assert.equal(f2.alreadySwitched, true)
  assert.equal(f2.slot, 'B')
  assert.equal(backend.writes, writesBeforeFailover + 1, 'Concurrent 429 failovers must write CredMan only once')

  // 6. If Slot B ALSO hits 429 while Slot A is still in 60s cooldown, refuse ping-pong loop
  const f3 = await mgr.failoverFromAccount(acctBId, 'LOCAL_AGENT_QUOTA')
  assert.equal(f3.switched, false)
  assert.equal(f3.reason, 'no-healthy-alternate-slot')

  // 7. After cooldown expires, Slot A becomes eligible again
  fakeNow += 61_000
  const f4 = await mgr.failoverFromAccount(acctBId, 'LOCAL_AGENT_QUOTA')
  assert.equal(f4.switched, true)
  assert.equal(f4.slot, 'A')

  // 8. Vault MUST be durably written to `<home>/agy-accounts.dpapi.json` and survive host restart!
  await mgr.savingVault
  const vaultFile = join(home, 'agy-accounts.dpapi.json')
  assert.equal(existsSync(vaultFile), true, 'agy-accounts.dpapi.json must exist on disk after enroll/switch')
  const rawVault = readFileSync(vaultFile, 'utf8')
  assert.ok(!rawVault.includes('tok_a2_refreshed') && !rawVault.includes('tok_b1'), 'Vault file must not leak plaintext tokens')
  const parsedVault = JSON.parse(rawVault)
  assert.equal(parsedVault.slots.A.accountId, acctAId)
  assert.equal(parsedVault.slots.B.accountId, acctBId)

  // Simulate full DS Bot restart: fresh manager loads both slots from disk and switches cleanly
  const restarted = new AgyAccountManager({
    home,
    backend,
    quotaCooldownMs: 60_000,
    now: () => fakeNow,
  })
  t.after(() => restarted.dispose())
  const viewAfterRestart = restarted.statusView()
  assert.equal(viewAfterRestart.slots[0].saved, true, 'Slot A must survive restart')
  assert.equal(viewAfterRestart.slots[1].saved, true, 'Slot B must survive restart')
  const switchedAfterRestart = await restarted.switchToSlot('B')
  assert.equal(switchedAfterRestart.activeSlot, 'B')
  assert.equal(JSON.parse(backend.getSystemBlob().toString('utf8')).token.access_token, 'tok_b1')
})

test('AgyAccountManager invokes onError when vault persistence fails instead of swallowing silently', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-agy-vault-err-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // Create a directory at the vault file path so rename into it fails cleanly on Windows & POSIX
  const blocker = join(home, 'agy-accounts.dpapi.json')
  writeFileSync(join(home, 'dummy'), 'x')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(blocker)

  const seenErrors = []
  const backend = makeFakeBackend(makeCredBlob('err.user@example.com', 'tok_err'))
  const mgr = new AgyAccountManager({
    home,
    backend,
    onError: (op, err) => seenErrors.push({ op, msg: String(err?.message ?? err) }),
  })
  t.after(() => mgr.dispose())
  await mgr.syncFromSystem({ notify: false })
  await mgr.savingVault
  assert.ok(seenErrors.some(item => item.op === 'persistVault'), 'persistVault failure must notify onError')
})

test('AntigravityEngine tracks reloadedAcpSessionId on worker reopen and injects one-shot MCP tool-name reminder only after session/load', async () => {
  const sentPrompts = []
  const fakeWorker = new AntigravityEngine('local-antigravity', { name: 'Antigravity', cwdPerProcess: false }, { findExecutable: () => undefined })
  fakeWorker.peer = {
    async request(method, params) {
      if (method === 'session/prompt') {
        sentPrompts.push(params.prompt)
        return { stopReason: 'end_turn' }
      }
      return {}
    },
  }
  fakeWorker.ensure = async () => fakeWorker.peer

  const parent = new AntigravityEngine('local-antigravity', { name: 'Antigravity', cwdPerProcess: true }, { findExecutable: () => undefined })
  parent.openInWorker = async (dshSessionId) => ({
    dshSessionId,
    acpSessionId: 'new-acp-id-after-reopen',
    _worker: fakeWorker,
    loadedFreshMcp: true,
    replacedSessionOfOtherAccount: false,
  })

  const session = {
    dshSessionId: 'dsh-1',
    acpSessionId: 'old-acp-id-before-reopen',
    openCwd: process.cwd(),
    openMcp: { tools: () => [{ name: 'list_bots' }] },
    preset: 'danger-full-access',
    dead: true,
    toolCalls: new Map(),
    reportedToolCalls: new Set(),
    push: () => {},
  }

  await parent.prompt(session, [{ type: 'text', text: 'Resume suspended task' }], { turnId: 1 })
  assert.equal(session.acpSessionId, 'new-acp-id-after-reopen')
  assert.equal(session.reloadedAcpSessionId, 'new-acp-id-after-reopen', 'reloadedAcpSessionId must record changed session ID')
  assert.equal(sentPrompts.length, 1)
  assert.match(sentPrompts[0][0].text, /mcp_dsbot_\* prefix may have changed/)
  assert.match(sentPrompts[0][0].text, /Resume suspended task/)

  // Second prompt on the same session must NOT repeat the one-shot reminder
  await parent.prompt(session, [{ type: 'text', text: 'Follow-up turn' }], { turnId: 2 })
  assert.equal(sentPrompts.length, 2)
  assert.equal(sentPrompts[1][0].text, 'Follow-up turn')

  // /compact command must never be altered even if loadedFreshMcp is true
  session.loadedFreshMcp = true
  await parent.prompt(session, [{ type: 'text', text: '/compact' }], { turnId: 3 })
  assert.equal(sentPrompts[2][0].text, '/compact')
})

test('Real Win32 DPAPI protect/unprotect roundtrips binary payload cleanly without console windows', async (t) => {
  if (process.platform !== 'win32') return
  const backend = createWin32CredBackend()
  assert.ok(backend, 'Win32 credential backend should resolve Python helper')
  t.after(() => backend.dispose())
  const sample = makeCredBlob('test.roundtrip@example.com', 'secret_oauth_token_xyz')
  const encrypted = await backend.protect(sample)
  assert.ok(Buffer.isBuffer(encrypted) && encrypted.length > 0)
  assert.ok(!encrypted.toString('latin1').includes('secret_oauth_token_xyz'), 'Ciphertext must not expose plaintext token')
  const decrypted = await backend.unprotect(encrypted)
  assert.deepEqual(decrypted, sample)
})

test('AntigravityEngine.rotateAccount closes idle workers immediately and retires busy in-flight workers only after their turn settles', async () => {
  const rootEngine = new AntigravityEngine('local-antigravity', { name: 'Antigravity', cwdPerProcess: true }, { findExecutable: () => undefined })
  let closedIdle = 0
  let closedBusy = 0

  const idleWorker = {
    sessions: new Map([['s-idle', { promptPending: false }]]),
    retireAfterPrompt: false,
    async close() { closedIdle += 1 },
  }
  const busySession = { promptPending: true }
  const busyWorker = new AntigravityEngine('local-antigravity', { name: 'Antigravity', cwdPerProcess: false }, { findExecutable: () => undefined })
  busyWorker.sessions.set('s-busy', busySession)
  busyWorker.close = async () => { closedBusy += 1 }

  rootEngine.workers.set('C:\\work\\idle', idleWorker)
  rootEngine.workers.set('C:\\work\\busy', busyWorker)
  rootEngine.sessionWorkers.set('s-idle', idleWorker)
  rootEngine.sessionWorkers.set('s-busy', busyWorker)

  await rootEngine.rotateAccount()
  assert.equal(closedIdle, 1, 'Idle worker must close immediately on account swap')
  assert.equal(closedBusy, 0, 'In-flight worker must NOT be killed mid-turn')
  assert.equal(rootEngine.workers.size, 0, 'Detached from active worker map so new sessions spawn fresh workers')
  assert.equal(busyWorker.retireAfterPrompt, true)
  assert.equal(rootEngine.retiredWorkers.has(busyWorker), true)
})

test('LocalAgentAdapter transparently fails over on 429 RESOURCE_EXHAUSTED and bridges conversation across AGY accounts', async () => {
  let activeAcct = 'acct_A'
  const records = new Map()
  const openedWith = []
  let failFirstPromptWith429 = false

  class StubAgyDriver {
    constructor() {
      this.bin = 'C:\\agy.exe'
      this.rotated = 0
    }
    supportsImages() { return true }
    canSteer() { return false }
    async rotateAccount() { this.rotated += 1 }
    async listModels() {
      return [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }]
    }
    async open(contextKey, openArgs) {
      openedWith.push({ acct: activeAcct, resumeId: openArgs.resumeId, accountSwitched: openArgs.accountSwitched })
      const acpId = `${activeAcct}-sess-${openedWith.length}`
      let queue = []
      let waiter = null
      const push = (ev) => {
        if (waiter) { const w = waiter; waiter = null; w(ev) }
        else queue.push(ev)
      }
      return {
        dshSessionId: contextKey,
        acpSessionId: acpId,
        modes: [{ id: 'code', name: 'Code' }],
        configOptions: [
          { id: 'mode', category: 'mode', currentValue: 'code', options: [{ id: 'code', value: 'code' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ id: 'high', value: 'high' }] },
        ],
        defaultEffort: 'high',
        effort: undefined,
        push,
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    }
    async prompt(session, blocks, { turnId } = {}) {
      const promptStr = blocks.map(b => b.text).join('\n')
      if (failFirstPromptWith429 && activeAcct === 'acct_A') {
        session.push({ type: 'error', turnId, error: Object.assign(new Error('429 RESOURCE_EXHAUSTED: quota limit reached'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', turnId, text: `[answered-by:${activeAcct}] len=${promptStr.length}` })
      session.push({ type: 'done', turnId, reason: 'end_turn' })
    }
    async forget() { return true }
    async close() {}
  }

  let adapter
  adapter = new LocalAgentAdapter({
    rt: {
      state: { bots: {}, localAgents: { sessions: {} } },
      chatOwners: new Map([['chat-1', 'bot-1']]),
      groupOwners: new Map(),
      taskOwners: new Map(),
      selfOf: id => id,
      botOf: () => undefined,
      isMain: () => false,
    },
    customAgents: () => [],
    findExecutable: () => 'C:\\agy.exe',
    spawnEngine: () => new StubAgyDriver(),
    usedModels: () => ['gemini-4-neon'],
    record: k => records.get(k),
    saveRecord: (k, v) => records.set(k, v),
    flushRecords: async () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => process.cwd(),
    probeCwd: () => process.cwd(),
    toolsFor: () => [],
    agyAccountId: () => activeAcct,
    ensureAgyAccountId: async () => activeAcct,
    failoverAgyAccount: async (failedId) => {
      if (failedId === 'acct_A') {
        activeAcct = 'acct_B'
        await adapter.onAgyAccountChanged('acct_B')
        return { switched: true, accountId: 'acct_B', slot: 'B' }
      }
      return { switched: false }
    },
  })

  const collectText = async (messages) => {
    let out = ''
    for await (const chunk of adapter.stream({
      sessionId: 'chat-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages,
    })) {
      if (chunk.type === 'text-delta') out += chunk.text
    }
    return out
  }

  // Turn 1 on Account A
  const msgs1 = [
    { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'You are Helper.' }] },
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello from turn 1' }] },
  ]
  const out1 = await collectText(msgs1)
  assert.match(out1, /\[answered-by:acct_A\]/)
  assert.equal(records.get('chat-1').agyAccountId, 'acct_A')

  // Turn 2: Account A hits 429 RESOURCE_EXHAUSTED -> transparent failover to Account B + full history replay!
  failFirstPromptWith429 = true
  const msgs2 = [
    ...msgs1,
    { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: out1 }] },
    { id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue on turn 2 seamlessly' }] },
  ]
  const out2 = await collectText(msgs2)
  assert.match(out2, /\[answered-by:acct_B\]/, 'Turn 2 must succeed transparently on Account B without surfacing 429 error')
  assert.equal(records.get('chat-1').agyAccountId, 'acct_B')
  assert.ok(records.get('chat-1').agySessionsByAccount?.acct_A?.cliSessionId, 'Slot A session record remains preserved')
  assert.ok(records.get('chat-1').agySessionsByAccount?.acct_B?.cliSessionId, 'Slot B session record saved cleanly')

  await adapter.dispose()
})
