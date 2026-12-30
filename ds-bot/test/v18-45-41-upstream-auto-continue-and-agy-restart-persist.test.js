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
  turnFailure,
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

const nativeLoginErrors = [
  'Internal error: MiniMax Code Runtime failed: invalid access token',
  'Internal error: MiniMax Code Runtime failed: LocalModelResolver: managed OAuth bearer is not synced for provider "minimax".',
]
for (const [index,message] of nativeLoginErrors.entries()) test('native sign-in: no repeated upstream turns after terminal login failure '+index, async()=>{
  const h=createMockTurnsHarness()
  try {
    const provider='local-acp-agent-minimax1', session=h.makeSession('childA',provider,'local')
    const self=h.state.bots.childA
    self.appliedModel=self.model=provider+'/local'
    const src={kind:'bot',form:'relay',role:'request',peerRequest:true,exchangeId:'exchange',senderSessionId:'parent',senderName:'ParentBot'}
    h.state.works.exchange={id:'exchange',from:'parent',to:'childA',asker:src}
    const error={code:'ACP_UPSTREAM_ERROR',message}
    h.emitter.emit('session/event',session,{type:'turn/start',seq:1,data:{turn:1}})
    h.emitter.emit('session/event',session,{type:'user/message',seq:2,data:{source:src,content:[{type:'text',text:'verify the memo'}]}})
    h.emitter.emit('session/event',session,{type:'turn/end',seq:3,data:{turn:1,reason:{kind:'error',error}}})
    assert.equal(self.blocked?.code,'LOCAL_AGENT_SIGNIN')
    assert.equal(self.blocked.provider,provider)
    assert.equal(self.upstreamRetry,undefined)
    assert.equal(h.state.bots.childB.blocked,undefined)
    assert.equal(isUpstreamRecoverableFailure(error),false)
    assert.equal(turnFailure(error).message,'')
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(h.deliveries.length,1)
    assert.equal(h.deliveries[0].replyTo,'exchange')
    assert.equal(h.deliveries[0].toId,'parent')
    assert.doesNotMatch(h.deliveries[0].text,/access token|OAuth bearer/)
  } finally {h.dispose()}
})

test('native sign-in: a terminal failure while retrying a held request notifies the original sender exactly once',async()=>{
  const h=createMockTurnsHarness()
  try {
    const provider='local-acp-agent-minimax1',session=h.makeSession('childA',provider,'local')
    const self=h.state.bots.childA
    self.appliedModel=self.model=provider+'/local'
    const src={kind:'bot',form:'relay',role:'request',peerRequest:true,exchangeId:'held',senderSessionId:'parent',senderName:'ParentBot'}
    h.state.works.held={id:'held',from:'parent',to:'childA',asker:src}
    let seq=0
    const emit=(type,data)=>h.emitter.emit('session/event',session,{type,data,seq:++seq})
    const fail=(turn,source,error)=>{
      emit('turn/start',{turn})
      emit('user/message',{source,content:[{type:'text',text:'test request'}]})
      emit('turn/end',{turn,reason:{kind:'error',error}})
    }
    fail(1,src,{code:'503',message:'service unavailable'})
    assert.equal(self.upstreamRetry.heldPeers.length,1)
    assert.equal(h.deliveries.length,0)
    const retry=await runRetry(h)
    fail(2,retry,{code:'ACP_UPSTREAM_ERROR',message:nativeLoginErrors[1]})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(self.blocked?.code,'LOCAL_AGENT_SIGNIN')
    assert.equal(self.upstreamRetry,undefined)
    assert.equal(h.deliveries.length,1)
    assert.equal(h.deliveries[0].replyTo,'held')
    assert.equal(h.deliveries[0].toId,'parent')
    assert.doesNotMatch(h.deliveries[0].text,/access token|OAuth bearer/)
  } finally {h.dispose()}
})

test('native sign-in: keep existing local diagnostic guidance',()=>{
  const e={code:'LOCAL_AGENT_SIGNIN',message:'Use the application sign-in dialog.'}
  assert.equal(turnFailure(e).message,e.message)
})

test('native sign-in: transport, quoted and moderation failures do not masquerade as a login error',()=>{
  for(const message of ['MiniMax Code Runtime failed: socket hang up','A report about invalid access token',
    'Another provider: invalid access token','MiniMax Code Runtime failed: network error']){
    const e={code:'ACP_UPSTREAM_ERROR',message}
    assert.equal(turnFailure(e).code,e.code)
    assert.equal(isUpstreamRecoverableFailure(e),true)
  }
  assert.equal(turnFailure({code:'CONTENT_REVIEW',message:nativeLoginErrors[0]}).code,'CONTENT_REVIEW')
  assert.equal(isUpstreamRecoverableFailure({code:'503',message:'ZCode turn failed: no healthy upstream'}),true)
})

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

function withQuotaHarness(t) {
  const saved = globalThis.setInterval
  const oldNow = Date.now
  let sweep
  globalThis.setInterval = (callback, ms, ...args) => {
    if (ms === 15_000) sweep = callback
    return saved(callback, ms, ...args)
  }
  let h
  try {
    h = createMockTurnsHarness()
  } finally {
    globalThis.setInterval = saved
  }
  t.after(() => { Date.now = oldNow; h.dispose() })
  assert.equal(typeof sweep, 'function')
  const bot = h.state.bots.childA
  bot.model = bot.appliedModel = 'local-codex-cli/test'
  const session = h.makeSession('childA', 'local-codex-cli', 'test')
  const emit = (type, data, seq) => h.emitter.emit('session/event', session, { type, data, seq })
  const now = new Date(2026, 11, 30, 9, 26, 19).getTime()
  const due = new Date(2027, 0, 5, 18, 4, 45).getTime()
  let clock = now
  Date.now = () => clock
  function begin(turn) {
    emit('turn/start', { turn }, 3 * turn - 2)
    emit('user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'local fixture' }] }, 3 * turn - 1)
  }
  begin(1)
  emit('turn/end', { turn: 1, reason: { kind: 'error', error: {
    code: 'LOCAL_AGENT_QUOTA', message: 'Usage limit. Try again at Jan 5th, 2027 6:04 PM.',
  } } }, 3)
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA')
  assert.equal(bot.upstreamRetry, undefined)
  assert.equal(JSON.stringify(bot.blocked).includes('Usage limit'), false)
  return { ...h, bot, due, now, begin, emit, async tick(at) {
    clock = at
    sweep()
    await new Promise(resolve => setImmediate(resolve))
  } }
}

test('quota sweep waits for the calendar reset across a year boundary and a persisted block', async t => {
  const h = withQuotaHarness(t)
  h.bot.blocked = JSON.parse(JSON.stringify(h.bot.blocked))
  assert.equal(h.bot.blocked.retryAfter, h.due)
  await h.tick(h.now + 15 * 60_000)
  await h.tick(h.due - 1)
  assert.equal(h.deliveries.length, 0)
  await h.tick(h.due)
  assert.deepEqual(h.deliveries.map(d => [d.role, d.toId]), [['continue', 'childA']])
  await h.tick(h.due + 15_000)
  assert.equal(h.deliveries.length, 1)
})

test('legitimate success before a dated quota reset retires the stale retry', async t => {
  const h = withQuotaHarness(t)
  h.begin(2)
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, 6)
  assert.equal(h.bot.blocked, undefined)
  await h.tick(h.due)
  assert.equal(h.deliveries.length, 0)
})

test('quota recovery must leave frozen and disabled seats untouched', async t => {
  const h = withQuotaHarness(t)
  const blocked = h.bot.blocked
  for (const flag of ['frozen', 'disabled', 'archived', 'private', 'isPrivate']) {
    h.bot[flag] = true
    await h.tick(h.due)
    assert.equal(h.deliveries.length, 0, flag)
    assert.equal(h.bot.blocked, blocked)
    delete h.bot[flag]
  }
  h.bot.role = '已冻结'
  await h.tick(h.due)
  assert.equal(h.deliveries.length, 0)
})

test('an unsuccessful quota delivery retains the original blocker and does not spin', async t => {
  const h = withQuotaHarness(t)
  const old = h.bot.blocked
  let attempts = 0
  h.rt.deliver = async () => {
    attempts++
    throw new Error('storage unavailable')
  }
  await h.tick(h.due)
  assert.equal(attempts, 1)
  assert.equal(h.bot.blocked?.code, old.code)
  assert.equal(h.bot.blocked?.at, old.at)
  await h.tick(h.due + 15_000)
  assert.equal(attempts, 1)
})

test('quota sweep waits for saved input and approvals before making a single delivery', async t => {
  const h = withQuotaHarness(t)
  let pending = true
  h.rt.boardQueueClear = id => id === h.bot.id && !pending
  await h.tick(h.due)
  assert.equal(h.deliveries.length, 0)
  pending = false
  h.state.questions[h.bot.id] = {}
  await h.tick(h.due + 15_000)
  assert.equal(h.deliveries.length, 0)
  delete h.state.questions[h.bot.id]
  let resolve
  h.rt.deliver = msg => {
    h.deliveries.push(msg)
    return new Promise(ok => { resolve = ok })
  }
  await h.tick(h.due + 30_000)
  await h.tick(h.due + 45_000)
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.bot.blocked.code, 'LOCAL_AGENT_QUOTA')
  const replacement = h.bot.blocked = { code:'LOCAL_AGENT_SIGNIN', at:h.due + 50_000 }
  resolve(h.deliveries[0].exchangeId)
  await h.tick(h.due + 60_000)
  assert.equal(h.bot.blocked, replacement)
})

test('completion in a different Codex workspace cannot clear a blocked seat', async t => {
  const h = withQuotaHarness(t)
  const sibling = h.state.bots.childB
  sibling.model = sibling.appliedModel = h.bot.model
  sibling.workDir = 'another-seat'
  const marker = sibling.blocked = { ...h.bot.blocked }
  h.begin(2)
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, 6)
  assert.equal(sibling.blocked, marker)
  await new Promise(resolve => setTimeout(resolve, 915))
  assert.equal(h.deliveries.length, 0)
})

test('a quota peer frozen during the stagger remains blocked without a model wakeup', async t => {
  const h = withQuotaHarness(t)
  const sibling = h.state.bots.childB
  sibling.model = sibling.appliedModel = h.bot.model
  const marker = sibling.blocked = { ...h.bot.blocked }
  h.begin(2)
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, 6)
  sibling.frozen = true
  await new Promise(resolve => setTimeout(resolve, 915))
  assert.equal(h.deliveries.length, 0)
  assert.equal(sibling.blocked, marker)
})

test('matching quota recovery accepts exactly one verified delivery even when the due sweep overlaps', async t => {
  const h = withQuotaHarness(t)
  const sibling = h.state.bots.childB
  sibling.model = sibling.appliedModel = h.bot.model
  sibling.blocked = { ...h.bot.blocked }
  h.begin(2)
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, 6)
  await h.tick(h.due)
  await new Promise(resolve => setTimeout(resolve, 925))
  await h.tick(h.due + 15_000)
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].toId, 'childB')
  assert.equal(h.deliveries[0].role, 'continue')
  assert.equal(sibling.blocked, undefined)
})

test('a mismatched quota dispatch receipt is not a verified enqueue', async t => {
  const h = withQuotaHarness(t)
  const marker = h.bot.blocked
  const attempts = []
  h.rt.deliver = async args => {
    attempts.push(args.exchangeId)
    return 'unrelated'
  }
  await h.tick(h.due)
  await h.tick(h.due + 15_000)
  assert.equal(attempts.length, 1)
  assert.equal(h.bot.blocked, marker)
  assert.ok(marker.retryAfter > h.due + 15_000)
})

test('a quota retry never races with new work or a seat crossing its authorization boundary', async t => {
  const h = withQuotaHarness(t)
  const marker = h.bot.blocked
  h.rt.isIsolatedForUnify = bot => bot === h.bot
  await h.tick(h.due)
  h.rt.isIsolatedForUnify = () => false
  h.rt.isSwitchingPart = () => true
  await h.tick(h.due + 15_000)
  h.rt.isSwitchingPart = () => false
  h.begin(2)
  await h.tick(h.due + 30_000)
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.bot.blocked, marker)
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, 6)
  assert.equal(h.bot.blocked, undefined)
})

test('provider recovery does not supersede a new block recorded while a peer wakeup waits', async t => {
  const h = withQuotaHarness(t)
  const sibling = h.state.bots.childB
  sibling.model = sibling.appliedModel = h.bot.model
  sibling.blocked = { ...h.bot.blocked }
  h.begin(2)
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, 6)
  const next = sibling.blocked = { code: 'LOCAL_AGENT_SIGNIN', at: h.now + 500 }
  await new Promise(resolve => setTimeout(resolve, 925))
  assert.equal(sibling.blocked, next)
  assert.equal(h.deliveries.length, 0)
})

// 覆盖真实投递函数与恢复扫描之间的边界，绝不连接模型或访问用户配置。
async function quotaWithDelivery(t) {
  const h = withQuotaHarness(t)
  const { install } = await import('../src/host/delivery.js')
  const { rt, bot } = h
  const events = []
  const accepted = []
  const agent = {
    id:bot.id, status:'idle', inbox:{ nextTurn:[], nextStep:[] },
    session:{ id:bot.id, snapshotEvents:()=>events.slice() },
    followup(message) {
      accepted.push(message)
      events.push({type:'agent/inbox/spliced',data:{target:'next-turn',start:0,inserted:[message]}})
      this.inbox.nextTurn.push(message)
    },
  }
  rt.ledger = { importer: () => {} }
  rt.groupOwners = new Map()
  rt.ctx.sessions = { flush: async () => true }
  rt.ctx.sessionController = { resolveAgent:async () => ({agent}) }
  rt.ensureCapabilities = async () => {}
  rt.hideBotUnusedTools = () => {}
  rt.ctx.get = key => key === 'agents' ? new Map([[agent.id, agent]]) : undefined
  rt.state.exchanges ??= []
  const warnings = []
  rt.warn = (...args) => warnings.push(args)
  install(rt)
  return {...h,agent,events,accepted,warnings}
}

test('quota journal requires a durable acknowledgement before removing the blocker',async t=>{
  const h=await quotaWithDelivery(t)
  const original=h.bot.blocked
  let flushes=0
  h.rt.ctx.sessions.flush=async()=>{flushes++;return false}
  await h.tick(h.due)
  assert.equal(h.accepted.length,1)
  assert.equal(flushes,1)
  assert.equal(h.bot.blocked,original)
  assert.ok(h.bot.blocked.retryAfter>h.due)
  assert.ok(h.warnings.length)
})

test('quota journal accepts one real continuation in the original idle session',async t=>{
  const h=await quotaWithDelivery(t)
  await h.tick(h.due)
  assert.equal(h.accepted.length,1)
  assert.equal(h.bot.blocked,undefined)
  assert.equal(h.accepted[0].source.role,'continue')
  assert.equal(h.accepted[0].source.senderSessionId,undefined)
  assert.equal(h.warnings.length,0)
})

for (const action of ['freeze','switch','model','workspace','marker','ownership','pending','start','shutdown','approval','handoff']) {
  test('quota journal rechecks at enqueue: '+action,async t=>{
    const h=await quotaWithDelivery(t)
    const stop={code:'LOCAL_AGENT_SIGNIN',at:h.due}
    const expected=action==='marker'?stop:h.bot.blocked
    let calls=0
    h.rt.ensureCapabilities=async()=>{
      calls++
      if(action==='freeze')h.bot.frozen=true
      if(action==='switch')h.rt.chatOf=()=> 'another'
      if(action==='model')h.bot.model=h.bot.appliedModel='local-codex-cli/other'
      if(action==='workspace')h.bot.workDir='different'
      if(action==='marker')h.bot.blocked=stop
      if(action==='ownership')h.rt.selfOf=()=> 'other'
      if(action==='pending')h.agent.inbox.nextStep.push({id:'user'})
      if(action==='start')h.agent.status='running'
      if(action==='shutdown')h.dispose()
      if(action==='approval')h.state.questions[h.bot.id]={}
      if(action==='handoff')h.rt.isSwitchingPart=()=>true
    }
    await h.tick(h.due)
    assert.equal(calls,1)
    assert.equal(h.accepted.length,0)
    assert.equal(h.bot.blocked,expected)
  })
}

test('quota journal never repeats a partially confirmed admission across reload or withdrawal',async t=>{
  const h=await quotaWithDelivery(t)
  h.rt.ctx.sessions.flush=async()=>{throw Error('late write failure')}
  await h.tick(h.due)
  assert.equal(h.accepted.length,1)
  const marker=JSON.parse(JSON.stringify(h.bot.blocked))
  const first=h.agent.inbox.nextTurn.shift()
  h.events.push({type:'agent/inbox/spliced',data:{target:'next-turn',start:0,removedCount:1,inserted:[]}})
  h.bot.blocked=marker
  h.rt.ctx.sessions.flush=async()=>true
  await h.tick(marker.retryAfter+1000)
  assert.equal(h.accepted.length,1)
  assert.ok(first.source.exchangeId)
  assert.equal(h.bot.blocked,marker)
})

async function quotaWithRestart(t) {
  const h = await quotaWithDelivery(t)
  const {install} = await import('../src/host/resume.js')
  const {rt,bot} = h
  const home = await mkdtemp(path.join(tmpdir(),'quota-resume-'))
  const get = rt.ctx.get
  const sessions = { ...rt.ctx.sessions, get:id=>id===bot.id ? h.agent.session : undefined }
  rt.ctx.get = key => key==='sessions' ? sessions : key==='sessionQuery' ? {} : get(key)
  const close = []
  const ready = Promise.withResolvers()
  rt.ctx.effect = fn => {
    const dispose=fn()
    if (typeof dispose === 'function') close.push(dispose)
  }
  Object.assign(rt,{
    home, taskOwners:new Map(), chatOwners:new Map([[bot.id,bot.id]]),
    isLegacyGroupContext:()=>false, isMain:()=>false,
    reconcileTasksAfterRestart:async()=>{}, settleRoomBatches:async()=>{},
    reconcileCanceledDirectWorks:async()=>{}, recoverStagedPrivateReplies:async()=>{},
    reconcileLostWorks:()=>ready.resolve(),
  })
  const closeAndRead=async()=>{
    for(const finish of close.splice(0))await finish()
    return JSON.parse(await fs.promises.readFile(path.join(home,'inflight.json'),'utf8'))
  }
  t.after(async()=>{
    for(const finish of close.splice(0))await finish()
    await rm(home,{recursive:true,force:true})
  })
  const timer=setTimeout(()=>ready.reject(Error('restart readiness was not observed')),3500)
  try {
    install(rt)
    await ready.promise
    await new Promise(resolve=>setImmediate(resolve))
  } finally { clearTimeout(timer) }
  assert.equal(rt.boardQueueClear(bot.id),true)
  return {...h,closeAndRead}
}

for(const mode of ['normal','freeze','unconfirmed','different-input']){
  test('quota restart journal keeps normal messages and never replays an automatic check: '+mode,async t=>{
    const h=await quotaWithRestart(t)
    const {bot,rt}=h
    const before=bot.blocked
    const state={busy:false,observed:0}
    rt.ensureCapabilities=async()=>{
      state.observed++
      state.busy ||= !rt.boardQueueClear(bot.id)
      if(mode==='freeze')bot.frozen=true
      if(mode==='different-input'&&state.observed===1) {
        await rt.deliver({toId:bot.id,role:'continue',exchangeId:'saved-user-task',text:'Keep this input'})
      }
    }
    if(mode==='unconfirmed')rt.ctx.sessions.flush=async()=>false
    await h.tick(h.due)
    assert.ok(state.busy)
    assert.ok(state.observed>=1)
    const result=await h.closeAndRead()
    assert.deepEqual((result.queued[bot.id]??[]).map(r=>r.args.exchangeId),mode==='different-input'?['saved-user-task']:[])
    assert.equal(h.accepted.length,mode==='freeze'?0:1)
    if(mode==='different-input')assert.equal(h.accepted[0].source.exchangeId,'saved-user-task')
    assert.equal(bot.blocked,mode==='normal'?undefined:before)
  })
}

for (const kind of ['idle-gate','gate-with-user','active-gate','unknown-gate','mixed-gate']) {
  test('quota recovery distinguishes an idle policy gate from runnable input: '+kind,async t=>{
    const h=await quotaWithDelivery(t)
    const gate={id:'policy',role:'user',source:{kind:'harness-policy-gate'},content:[{type:'text',text:'fixture'}]}
    const inbox=h.agent.inbox
    inbox.hasPending=true
    inbox.hasRunnablePending=kind==='active-gate'
    inbox.nextStep.push(gate)
    if(kind==='unknown-gate')delete inbox.hasRunnablePending
    if(kind==='mixed-gate')inbox.nextStep.push({id:'next',source:{kind:'user'}})
    if(kind==='gate-with-user')inbox.nextTurn.push({id:'newer',source:{kind:'user'}})
    await h.tick(h.due)
    assert.equal(h.accepted.length,Number(kind==='idle-gate'))
    assert.equal(inbox.nextStep[0],gate)
    assert.equal(h.bot.blocked===undefined,kind==='idle-gate')
  })
}

for(const change of ['session','provider','disable-source','change-source-model']){
  test('a scheduled quota sibling rechecks both ends before activation: '+change,async t=>{
    const h=withQuotaHarness(t)
    const sibling=h.state.bots.childB
    sibling.model=sibling.appliedModel=h.bot.model
    const marker=sibling.blocked={...h.bot.blocked}
    h.begin(2)
    h.emit('turn/end',{turn:2,reason:{kind:'completed'}},6)
    if(change==='session')h.rt.chatOf=id=>id==='childB'?'changed':id
    if(change==='provider')sibling.model=sibling.appliedModel='local-codex-cli/different'
    if(change==='disable-source')h.bot.disabled=true
    if(change==='change-source-model')h.bot.model=h.bot.appliedModel='local-codex-cli/different'
    await new Promise(resolve=>setTimeout(resolve,920))
    assert.equal(h.deliveries.length,0)
    assert.equal(sibling.blocked,marker)
  })
}
