// Regression tests for DS Bot Enhanced v18.45.41:
// 1. Upstream continuous auto-continuation engine (Option 2 peer hold + exponential backoff + single-flight canary + 800ms sibling wakeup).
// 2. Antigravity account slot persistence across DS Bot restarts AND Antigravity Desktop restarts, plus 403 account-tier permission auto-failover.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgyAccountManager, parseCredentialIdentity } from '../src/host/local-agents/agy-accounts.js'
import { LocalAgentAdapter, toLlmError } from '../src/host/local-agents/adapter.js'
import {
  BLOCKING_CODES,
  UPSTREAM_BACKOFF_SCHEDULE_MS,
  UPSTREAM_PEER_HOLD_MAX_ATTEMPTS,
  buildUpstreamContinueText,
  install as installTurns,
  isUpstreamRecoverableFailure,
  upstreamBackoffMs,
  upstreamPoolKeyOf,
} from '../src/host/turns.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('v18.45.41: isUpstreamRecoverableFailure & upstreamBackoffMs classification and cap', () => {
  assert.deepEqual(UPSTREAM_BACKOFF_SCHEDULE_MS, [30_000, 60_000, 120_000, 300_000, 600_000, 900_000])
  assert.equal(UPSTREAM_PEER_HOLD_MAX_ATTEMPTS, 2)
  assert.equal(upstreamBackoffMs(1), 30_000)
  assert.equal(upstreamBackoffMs(2), 60_000)
  assert.equal(upstreamBackoffMs(3), 120_000)
  assert.equal(upstreamBackoffMs(4), 300_000)
  assert.equal(upstreamBackoffMs(5), 600_000)
  assert.equal(upstreamBackoffMs(6), 900_000)
  assert.equal(upstreamBackoffMs(10), 900_000)

  // Positive controls: ZCode numeric "503", HTTP 5xx/429/408, network/timeout/stall/exit wrappers
  assert.equal(isUpstreamRecoverableFailure({ code: '503', message: 'ZCode turn failed: 503 no healthy upstream (wallet-floor)' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: '502', message: 'Bad Gateway' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: '504', message: 'Gateway Timeout' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_ERROR', status: 503, message: 'upstream failed' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_ERROR', status: 429, message: 'rate limit' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'ACP_PROGRESS_TIMEOUT', message: 'progress stalled' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'EXECUTION_STALLED_TIMEOUT', message: 'stalled' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_NETWORK_DISCONNECTED', message: 'ECONNRESET' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_EXIT', message: 'CLI exited unexpectedly' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_ERROR', message: 'fetch failed: ETIMEDOUT' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'UNKNOWN', message: 'request timed out after 60s' }), true)

  // Negative controls: auth, sign-in, account permission, doc-gate permission, context overflow, user abort, content review, quota
  assert.equal(isUpstreamRecoverableFailure({ code: 'AUTH', message: '' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'INVALID_CREDENTIAL', message: 'invalid api key' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_SIGNIN', message: 'login required' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_ACCOUNT_PERMISSION', message: 'PERMISSION_DENIED (code 403): The caller does not have permission' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_PERMISSION', message: 'ZCode did not produce a verified reply after reading its required documents.' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'TURN_ABORTED_BY_USER', message: 'aborted by user' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'CONTENT_POLICY', message: 'content review blocked' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_QUOTA', message: 'Individual quota reached. Resets in 1h.' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_ERROR', message: 'PERMISSION_DENIED (code 403): The caller does not have permission' }), false)

  // Pool key isolates individual models behind multi-model local ACP gateways
  assert.equal(
    upstreamPoolKeyOf({ appliedModel: 'local-acp-agent-zcode1/new-provider-2\\gemini-4-neon' }),
    'local-acp-agent-zcode1::shared::new-provider-2/gemini-4-neon',
  )
  assert.notEqual(
    upstreamPoolKeyOf({ appliedModel: 'local-acp-agent-zcode1/new-provider-2\\gemini-4-neon' }),
    upstreamPoolKeyOf({ appliedModel: 'local-acp-agent-zcode1/new-provider-2\\deepseek-v4.1-flash' }),
  )
  assert.equal(
    upstreamPoolKeyOf({ appliedModel: 'local-antigravity/gemini-4-carbon' }),
    'local-antigravity::shared::gemini-4-carbon',
  )
  assert.ok(buildUpstreamContinueText('503', 2, { hasHeldPeers: true }).includes('Do NOT repeat completed irreversible side effects'))
  assert.ok(BLOCKING_CODES.has('LOCAL_AGENT_ACCOUNT_PERMISSION'))
})

async function runRetry(h, id = 'childA') {
  const bot = h.state.bots[id]
  const pending = bot.upstreamRetry
  const offset = h.deliveries.length
  await h.rt.resumeBot(bot)
  assert.equal(h.deliveries.length, offset + 1)
  const next = h.deliveries.pop()
  assert.equal(next.role, 'continue')
  assert.equal(next.toId, id)
  assert.equal(next.sessionId, id)
  assert.equal(next.audience, undefined)
  assert.equal(next.exchangeId, pending.probeExchangeId)
  assert.ok(next.exchangeId)
  assert.equal(pending.probing, true)
  return { kind:'bot', form:'relay', role:next.role, exchangeId:next.exchangeId }
}

function createMockTurnsHarness() {
  const emitter = new EventEmitter()
  const cleanups = []
  const ctx = {
    on: (ev, fn) => { emitter.on(ev, fn) },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    get: () => undefined,
  }
  const deliveries = []
  const state = {
    bots: {
      parent: { id: 'parent', name: 'ParentBot', model: 'local-antigravity/gemini-4-carbon', appliedModel: 'local-antigravity/gemini-4-carbon' },
      childA: { id: 'childA', name: 'ChildA', model: 'local-acp-agent-zcode1/new-provider-2\\gemini-4-neon', appliedModel: 'local-acp-agent-zcode1/new-provider-2\\gemini-4-neon' },
      childB: { id: 'childB', name: 'ChildB', model: 'local-acp-agent-zcode1/new-provider-2\\gemini-4-neon', appliedModel: 'local-acp-agent-zcode1/new-provider-2\\gemini-4-neon' },
      childOtherModel: { id: 'childOtherModel', name: 'ChildOther', model: 'local-acp-agent-zcode1/new-provider-2\\deepseek-v4.1-flash', appliedModel: 'local-acp-agent-zcode1/new-provider-2\\deepseek-v4.1-flash' },
    },
    rooms: {},
    works: {},
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const chatOwners = new Map([['parent', 'parent'], ['childA', 'childA'], ['childB', 'childB'], ['childOtherModel', 'childOtherModel']])
  const rt = {
    ctx,
    state,
    chatOwners,
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    botOf: id => state.bots[id],
    roomOf: () => undefined,
    chatOf: id => (state.bots[id] ? id : undefined),
    selfOf: sid => chatOwners.get(sid),
    isBotSession: sid => chatOwners.has(sid),
    readOnly: () => undefined,
    save: async () => {},
    load: async () => {},
    warn: () => {},
    noteFailure: () => {},
    userAnswered: () => {},
    userWrote: () => {},
    releaseKickoff: async () => false,
    workOf: src => (src?.work ?? (src?.role === 'request' ? src.exchangeId : undefined)),
    ownsWork: (botId, workId) => Boolean(workId && state.works[workId]?.to === botId),
    workAsker: workId => state.works[workId]?.asker,
    waitsWork: () => false,
    answerText: (_work, reply) => reply,
    closeWork: (workId) => {
      const w = state.works[workId]
      delete state.works[workId]
      return w?.parent
    },
    alertWork: () => {},
    dropWork: (workId) => { delete state.works[workId] },
    deliver: async (msg) => {
      deliveries.push(msg)
      return msg.exchangeId ?? 'ex-delivered'
    },
    resolveAgent: async () => undefined,
  }
  installTurns(rt)
  const makeSession = (id, provider, model) => ({
    id,
    requestHeader: () => ({ config: { provider, model } }),
    snapshotEvents: () => [],
  })
  return {
    emitter,
    rt,
    state,
    deliveries,
    makeSession,
    dispose: () => { for (const fn of cleanups) try { fn() } catch {} },
  }
}

test('v18.45.41: Option 2 holds peer failure across attempts 1-2 and delivers real answer on retry 2 success', async () => {
  const h = createMockTurnsHarness()
  try {
    const sessA = h.makeSession('childA', 'local-acp-agent-zcode1', 'new-provider-2\\gemini-4-neon')
    const reqSource = {
      kind: 'bot',
      form: 'relay',
      role: 'request',
      peerRequest: true,
      exchangeId: 'ex-opt2-recover',
      senderSessionId: 'parent',
      senderName: 'ParentBot',
    }
    h.state.works['ex-opt2-recover'] = { id: 'ex-opt2-recover', from: 'parent', to: 'childA', asker: reqSource }

    // Attempt 1 fails with ZCode 503
    h.emitter.emit('session/event', sessA, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    h.emitter.emit('session/event', sessA, { type: 'user/message', seq: 2, data: { source: reqSource, content: [{ type: 'text', text: 'check status' }] } })
    h.emitter.emit('session/event', sessA, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'error', error: { code: '503', message: 'ZCode turn failed: 503 no healthy upstream' } } } })

    assert.equal(h.deliveries.length, 0, 'parent must NOT receive premature failure on attempt 1')
    assert.ok(h.state.works['ex-opt2-recover'], 'work must stay open on attempt 1')
    assert.equal(h.state.bots.childA.upstreamRetry.attempts, 1)
    assert.equal(h.state.bots.childA.upstreamRetry.heldPeers.length, 1)

    const firstRetry = await runRetry(h)
    // Attempt 2 (role: continue) also fails with 503
    h.emitter.emit('session/event', sessA, { type: 'turn/start', seq: 4, data: { turn: 2 } })
    h.emitter.emit('session/event', sessA, { type: 'user/message', seq: 5, data: { source: firstRetry, content: [{ type: 'text', text: 'continue' }] } })
    h.emitter.emit('session/event', sessA, { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'error', error: { code: '503', message: 'ZCode turn failed: 503 no healthy upstream' } } } })

    assert.equal(h.deliveries.length, 0, 'parent must NOT receive premature failure on attempt 2')
    assert.ok(h.state.works['ex-opt2-recover'], 'work must still stay open on attempt 2')
    assert.equal(h.state.bots.childA.upstreamRetry.attempts, 2)

    // Also place sibling childB (same model) and childOtherModel (different model on same gateway) in upstreamRetry
    h.state.bots.childB.upstreamRetry = {
      attempts: 1,
      code: '503',
      provider: 'local-acp-agent-zcode1',
      poolKey: 'local-acp-agent-zcode1::shared::new-provider-2/gemini-4-neon',
      at: Date.now(),
      retryAfter: Date.now() + 60_000,
      probing: false,
      internalTurn: true,
    }
    h.state.bots.childOtherModel.upstreamRetry = {
      attempts: 2,
      code: '503',
      provider: 'local-acp-agent-zcode1',
      poolKey: 'local-acp-agent-zcode1::new-provider-2', // legacy coarse key must still isolate by live model
      at: Date.now(),
      retryAfter: Date.now() + 60_000,
      probing: false,
      internalTurn: true,
    }

    const secondRetry = await runRetry(h)
    assert.notEqual(firstRetry.exchangeId, secondRetry.exchangeId)
    // Retry succeeds on turn 3 -> real answer delivered to parent AND same-model sibling woken after ~800ms
    h.emitter.emit('session/event', sessA, { type: 'turn/start', seq: 7, data: { turn: 3 } })
    h.emitter.emit('session/event', sessA, { type: 'user/message', seq: 8, data: { source: secondRetry, content: [{ type: 'text', text: 'continue' }] } })
    h.emitter.emit('session/event', sessA, { type: 'assistant/message', seq: 9, data: { message: { content: [{ type: 'text', text: 'All upstream checks passed.' }] } } })
    h.emitter.emit('session/event', sessA, { type: 'turn/end', seq: 10, data: { turn: 3, reason: { kind: 'completed' } } })

    assert.equal(h.state.bots.childA.upstreamRetry, undefined, 'upstreamRetry cleared on completion')
    assert.equal(h.state.works['ex-opt2-recover'], undefined, 'work closed on real answer delivery')
    assert.equal(h.deliveries.length, 1)
    assert.equal(h.deliveries[0].toId, 'parent')
    assert.equal(h.deliveries[0].replyTo, 'ex-opt2-recover')
    assert.equal(h.deliveries[0].text, 'All upstream checks passed.')

    await new Promise(resolve => setTimeout(resolve, 950))
    const siblingWake = h.deliveries.find(d => d.toId === 'childB' && d.role === 'continue')
    assert.ok(siblingWake, 'sibling on same model must be woken after canary recovery')
    assert.ok(siblingWake.text.includes('upstream channel has just recovered'))
    const crossModelWake = h.deliveries.find(d => d.toId === 'childOtherModel')
    assert.equal(crossModelWake, undefined, 'different model on same gateway must NOT be woken prematurely')
  } finally {
    h.dispose()
  }
})

test('v18.45.41: Option 2 notifies parent on attempt 3 failure while continuing exponential backoff probes', async () => {
  const h = createMockTurnsHarness()
  try {
    const sessA = h.makeSession('childA', 'local-acp-agent-zcode1', 'new-provider-2\\gemini-4-neon')
    const reqSource = {
      kind: 'bot',
      form: 'relay',
      role: 'request',
      peerRequest: true,
      exchangeId: 'ex-opt2-attempt3',
      senderSessionId: 'parent',
      senderName: 'ParentBot',
    }
    h.state.works['ex-opt2-attempt3'] = { id: 'ex-opt2-attempt3', from: 'parent', to: 'childA', asker: reqSource }

    for (let turn = 1; turn <= 3; turn += 1) {
      const source = turn === 1 ? reqSource : await runRetry(h)
      h.emitter.emit('session/event', sessA, { type: 'turn/start', seq: turn * 3 - 2, data: { turn } })
      h.emitter.emit('session/event', sessA, {
        type: 'user/message',
        seq: turn * 3 - 1,
        data: { source, content: [{ type: 'text', text: 'run' }] },
      })
      h.emitter.emit('session/event', sessA, {
        type: 'turn/end',
        seq: turn * 3,
        data: { turn, reason: { kind: 'error', error: { code: '503', message: 'ZCode turn failed: 503 no healthy upstream' } } },
      })
    }

    assert.equal(h.deliveries.length, 1, 'parent notified exactly once on attempt 3')
    assert.equal(h.deliveries[0].toId, 'parent')
    assert.equal(h.deliveries[0].replyTo, 'ex-opt2-attempt3')
    assert.ok(h.deliveries[0].text.includes('503'))
    assert.equal(h.state.bots.childA.upstreamRetry.attempts, 3)
    assert.equal(h.state.bots.childA.upstreamRetry.heldPeers, undefined, 'heldPeers cleared after flushing to parent')
    const backoff = h.state.bots.childA.upstreamRetry.retryAfter - h.state.bots.childA.upstreamRetry.at
    assert.equal(backoff, 120_000, 'attempt 3 schedules 2m backoff')

    // User stopChat clears pending upstreamRetry cleanly
    const stopped = await h.rt.stopChat('childA')
    assert.equal(stopped, true)
    assert.equal(h.state.bots.childA.upstreamRetry, undefined)
  } finally {
    h.dispose()
  }
})

test('v18.45.41: AgyAccountManager persists manual override & cooldown across DS Bot AND Antigravity Desktop restarts', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'agy-restart-persist-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const emails = ['acctA@example.com', 'acctB@example.com']
  const mkBlob = e => Buffer.from(JSON.stringify({ id_token_email: e }))
  const ids = emails.map(e => parseCredentialIdentity(mkBlob(e)).accountId)
  const shared = { current: 0, desktop: { accountId: ids[0], generation: 100 }, clock: 1_700_000_000_000 }
  const makeBackend = () => ({
    async readCred() { return shared.current == null ? null : { blob: mkBlob(emails[shared.current]) } },
    async writeCred({ blob }) { shared.current = ids.indexOf(parseCredentialIdentity(blob).accountId) },
    async protect(b) { return b },
    async unprotect(b) { return b },
  })

  const m1 = new AgyAccountManager({
    home,
    backend: makeBackend(),
    desktopAccount: async () => shared.desktop,
    now: () => shared.clock,
  })
  await m1.saveCurrentToSlot('A')
  shared.current = 1
  await m1.saveCurrentToSlot('B')
  // User manually switches to Slot B while Desktop is logged into Slot A
  await m1.switchToSlot('B', { reason: 'manual-switch' })
  assert.equal(shared.current, 1)
  m1.dispose()

  // Simulate DS Bot restart (brand-new AgyAccountManager loading vault from disk)
  const m2 = new AgyAccountManager({
    home,
    backend: makeBackend(),
    desktopAccount: async () => shared.desktop,
    now: () => shared.clock,
  })
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await m2.syncFromSystem()).activeSlot, 'B', 'Slot B must survive DS Bot restart')
  }

  // Simulate Antigravity Desktop restart on the SAME account A (generation mtime bumps!)
  shared.desktop = { accountId: ids[0], generation: 200 }
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await m2.syncFromSystem()).activeSlot, 'B', 'Slot B must survive AGY Desktop restart on same account A')
  }

  // Verify vault contains zero plaintext email
  const vaultRaw = fs.readFileSync(path.join(home, 'agy-accounts.dpapi.json'), 'utf8')
  assert.ok(!vaultRaw.includes('acctA@example.com') && !vaultRaw.includes('acctB@example.com'))

  // Simulate 403 account-tier permission failover from Slot A -> Slot B with 30m persisted cooldown
  await m2.switchToSlot('A', { reason: 'manual-switch' })
  assert.equal(shared.current, 0)
  const fo = await m2.failoverFromAccount(ids[0], 'LOCAL_AGENT_ACCOUNT_PERMISSION', 'PERMISSION_DENIED (code 403): The caller does not have permission')
  assert.equal(fo.switched, true)
  assert.equal(fo.slot, 'B')
  m2.dispose()

  // Restart DS Bot again & bump Desktop generation on A: persisted 30m cooldown still defers A!
  shared.clock += 60_000
  shared.desktop = { accountId: ids[0], generation: 300 }
  const m3 = new AgyAccountManager({
    home,
    backend: makeBackend(),
    desktopAccount: async () => shared.desktop,
    now: () => shared.clock,
  })
  await m3.syncFromSystem()
  const status = await m3.syncFromSystem()
  assert.equal(status.activeSlot, 'B')
  assert.equal(status.desktopState, 'deferred')
  m3.dispose()
})

test('v18.45.42: AgyAccountManager heals retiring-worker CredMan writeback & restart drift back to preferredSlot', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'agy-self-heal-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const mkBlob = (email, token = 't1') => Buffer.from(JSON.stringify({ id_token_email: email, token }))
  const idA = parseCredentialIdentity(mkBlob('acctA@example.com')).accountId
  const idB = parseCredentialIdentity(mkBlob('acctB@example.com')).accountId
  const idC = parseCredentialIdentity(mkBlob('acctC@example.com')).accountId
  assert.equal(new Set([idA, idB, idC]).size, 3)
  const shared = { credBlob: mkBlob('acctA@example.com', 'a-v1'), desktop: { accountId: idA, generation: 100 }, changes: [] }
  const makeBackend = () => ({
    async readCred() { return shared.credBlob ? { blob: shared.credBlob } : null },
    async writeCred({ blob }) { shared.credBlob = Buffer.from(blob) },
    async protect(b) { return b },
    async unprotect(b) { return b },
  })

  const m1 = new AgyAccountManager({
    home,
    backend: makeBackend(),
    desktopAccount: async () => shared.desktop,
    onAccountChanged: async info => { shared.changes.push(info) },
  })
  await m1.saveCurrentToSlot('A')
  shared.credBlob = mkBlob('acctB@example.com', 'b-v1')
  await m1.saveCurrentToSlot('B')
  // User explicitly chooses Slot A
  await m1.switchToSlot('A', { reason: 'manual-switch' })
  assert.equal(parseCredentialIdentity(shared.credBlob).accountId, idA)
  shared.changes.length = 0

  // Simulate retiring Slot B agy.exe worker refreshing its OAuth token and overwriting gemini:antigravity!
  const refreshedB = mkBlob('acctB@example.com', 'b-refreshed-v2')
  shared.credBlob = refreshedB
  const afterPoll = await m1.syncFromSystem({ notify: true })
  assert.equal(afterPoll.activeSlot, 'A', 'activeSlot must stay A despite retiring worker B writeback')
  assert.equal(afterPoll.activeAccountId, idA)
  assert.equal(parseCredentialIdentity(shared.credBlob).accountId, idA, 'CredMan must be healed back to Slot A')
  assert.equal(m1.slots.B.blobHash, parseCredentialIdentity(refreshedB).blobHash, 'refreshed B token preserved in inactive slot B')
  assert.equal(shared.changes.length, 0, 'no spurious external-login switch emitted')
  m1.dispose()

  // Simulate DS Bot restart while CredMan drifted to Slot B during shutdown drain
  shared.credBlob = mkBlob('acctB@example.com', 'b-refreshed-v3')
  const m2 = new AgyAccountManager({
    home,
    backend: makeBackend(),
    desktopAccount: async () => shared.desktop,
    onAccountChanged: async info => { shared.changes.push(info) },
  })
  const afterBoot = await m2.syncFromSystem({ notify: false })
  assert.equal(afterBoot.activeSlot, 'A', 'restart must heal CredMan back to persisted preferredSlot A')
  assert.equal(parseCredentialIdentity(shared.credBlob).accountId, idA)

  // Brand-new unseen 3rd account logged in externally still adopts as external-login
  await m2.clearSlot('B')
  shared.credBlob = mkBlob('acctC@example.com', 'c-v1')
  const afterExternalC = await m2.syncFromSystem({ notify: true })
  assert.equal(afterExternalC.activeAccountId, idC)
  assert.equal(afterExternalC.activeSlot, 'B')
  assert.equal(shared.changes.at(-1)?.reason, 'external-login')
  m2.dispose()
})

test('v18.45.42: adapter.js tryAgyFailover does NOT switch away from user slot on 403 PERMISSION_DENIED', async () => {
  const agyLive = { spec: { nativeAntigravity: true }, agyAccountId: 'acct-a', nativeProgress: false, pending: new Map(), dead: true }
  const mapped = toLlmError(new Error('PERMISSION_DENIED (code 403): The caller does not have permission'), agyLive)
  assert.equal(mapped.code, 'LOCAL_AGENT_ERROR')

  const calls = []
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    failoverAgyAccount: async (failedId, reasonCode, detail) => {
      calls.push({ failedId, reasonCode, detail })
      return { switched: true, slot: 'B', accountId: 'acct-b' }
    },
  })
  const replayed = await adapter.tryAgyFailover(
    agyLive,
    { signal: undefined },
    new Error('PERMISSION_DENIED (code 403): The caller does not have permission'),
    { allowReplay: true },
  )
  assert.equal(replayed, false, '403 PERMISSION_DENIED must never silently hijack user-selected account')
  assert.equal(calls.length, 0)

  // Index.js autoResume still includes auto-failover:* for real 429 quota failovers
  const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/local-agents/index.js'), 'utf8')
  assert.ok(indexSrc.includes("swapReason.startsWith('auto-failover:')"))
})
