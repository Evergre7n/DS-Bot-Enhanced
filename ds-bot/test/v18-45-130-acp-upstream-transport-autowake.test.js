// 验证 ACP_UPSTREAM_TRANSPORT（如 MiniMax 500）及同族上游瞬态错误可自动登记 upstreamRetry 并兜底唤醒执行席（含看板驱动回合与开机引导认领），同时严格排除认证失败与物理隔离席位。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  UPSTREAM_RETRY_CODES,
  buildUpstreamContinueText,
  install as installTurns,
  isUpstreamRecoverableFailure,
} from '../src/host/turns.js'

test('isUpstreamRecoverableFailure classifies ACP_UPSTREAM_TRANSPORT / MiniMax 500 & sibling transient codes while blocking MiniMax auth errors', () => {
  for (const code of [
    'ACP_UPSTREAM_TRANSPORT',
    'ACP_UPSTREAM_TIMEOUT',
    'UPSTREAM_TIMEOUT',
    'TRANSPORT',
    'SERVER',
    'NATIVE_TIMEOUT',
    'NATIVE_FIRST_TOKEN_FAILED',
  ]) {
    assert.ok(UPSTREAM_RETRY_CODES.has(code), `UPSTREAM_RETRY_CODES must include ${code}`)
    assert.equal(isUpstreamRecoverableFailure({ code, message: 'transient upstream failure' }), true, code)
  }

  // Exact production MOSS7 MiniMax 500 payload
  assert.equal(isUpstreamRecoverableFailure({
    code: 'ACP_UPSTREAM_TRANSPORT',
    message: 'Internal error: MiniMax Code Runtime failed: Internal server error. Please retry your request. (500)',
  }), true)
  // Generic LOCAL_AGENT_ERROR with "Internal server error" without numeric status
  assert.equal(isUpstreamRecoverableFailure({
    code: 'LOCAL_AGENT_ERROR',
    message: 'MiniMax Code Runtime failed: Internal server error. Please retry your request.',
  }), true)

  // Negative controls: MiniMax sign-in / OAuth errors must NEVER auto-retry even under ACP_UPSTREAM_TRANSPORT
  assert.equal(isUpstreamRecoverableFailure({
    code: 'ACP_UPSTREAM_TRANSPORT',
    message: 'Internal error: MiniMax Code Runtime failed: invalid access token',
  }), false)
  assert.equal(isUpstreamRecoverableFailure({
    code: 'ACP_UPSTREAM_TRANSPORT',
    message: 'MiniMax Code Runtime failed: LocalModelResolver: managed OAuth bearer is not synced for provider "minimax".',
  }), false)
  assert.equal(isUpstreamRecoverableFailure({
    code: 'ACP_UPSTREAM_ERROR',
    message: 'Internal error: MiniMax Code Runtime failed: invalid access token',
  }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'invalid_model_request', status: 400, message: 'Request rejected.' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_QUOTA', message: 'quota reached' }), false)

  // Continuation prompt instructs woken Bot to inspect & resume any host-blocked board card
  const prompt = buildUpstreamContinueText('ACP_UPSTREAM_TRANSPORT', 1, { hasHeldPeers: true })
  assert.match(prompt, /ACP_UPSTREAM_TRANSPORT/)
  assert.match(prompt, /task_board get\(id\)/)
  assert.match(prompt, /task_board resume\(id\)/)
  assert.match(prompt, /Do NOT repeat completed irreversible side effects/)
})

function makeTurnsHarness() {
  const emitter = new EventEmitter()
  const cleanups = []
  const deliveries = []
  const state = {
    bots: {
      issuer: { id: 'issuer', name: 'MOSS11', model: 'local-acp-agent-zcode1/m', appliedModel: 'local-acp-agent-zcode1/m' },
      moss7: { id: 'moss7', name: 'MOSS7', model: 'local-acp-agent-minimax1/minimax/MiniMax-M4', appliedModel: 'local-acp-agent-minimax1/minimax/MiniMax-M4' },
      iso: { id: 'iso', name: 'IsolatedSeat', private: true, model: 'local-acp-agent-minimax1/minimax/MiniMax-M4', appliedModel: 'local-acp-agent-minimax1/minimax/MiniMax-M4' },
    },
    rooms: {},
    works: {},
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const chatOwners = new Map([['issuer', 'issuer'], ['moss7', 'moss7'], ['iso', 'iso']])
  const rt = {
    ctx: {
      on: (ev, fn) => { emitter.on(ev, fn) },
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') cleanups.push(d)
      },
      get: () => undefined,
    },
    state,
    chatOwners,
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    botOf: id => state.bots[id],
    chatOf: id => id,
    selfOf: id => id,
    roomOf: () => undefined,
    isBotSession: id => Boolean(state.bots[id]),
    readOnly: () => undefined,
    save: async () => {},
    changed: () => {},
    warn: () => {},
    noteFailure: () => {},
    workOf: src => src?.work ?? (src?.role === 'request' ? src.exchangeId : undefined),
    ownsWork: (botId, wid) => state.works[wid]?.to === botId,
    workAsker: wid => {
      const w = state.works[wid]
      return w ? { kind: 'bot', role: 'request', exchangeId: wid, senderSessionId: w.from } : undefined
    },
    waitsWork: () => false,
    closeWork: () => undefined,
    answerText: (_id, text) => text,
    deliver: async args => { deliveries.push(args) },
    userAnswered: () => {},
    greetingOut: () => false,
    releaseKickoff: async () => false,
    holdKickoffAgain: () => {},
    noteCutOffTurn: () => {},
    markDelivered: () => {},
    isLegacyGroupContext: () => false,
    isSwitchingPart: () => false,
  }
  installTurns(rt)
  const dispose = () => { for (const fn of cleanups) fn() }
  const sessionOf = id => ({ id, snapshotEvents: () => [], requestHeader: () => ({ config: { provider: 'local-acp-agent-minimax1', model: 'minimax/MiniMax-M4' } }) })
  return { emitter, rt, state, deliveries, sessionOf, dispose }
}

test('arms upstreamRetry on MOSS7 peer request AND board-driven turn hitting ACP_UPSTREAM_TRANSPORT (500) and wakes cleanly', async (t) => {
  const h = makeTurnsHarness()
  t.after(h.dispose)

  // 1. Peer request (MOSS11 -> MOSS7) hits MiniMax 500 ACP_UPSTREAM_TRANSPORT
  h.state.works['ex-m7-audit'] = { from: 'issuer', to: 'moss7', open: [], at: Date.now() }
  const sess = h.sessionOf('moss7')
  h.emitter.emit('session/event', sess, { type: 'turn/start', data: { turn: 178 }, time: Date.now() })
  h.emitter.emit('session/event', sess, {
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: 'Run blind audit' }],
      source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-m7-audit', senderSessionId: 'issuer', peerRequest: true },
    },
    time: Date.now(),
  })
  h.emitter.emit('session/event', sess, {
    type: 'turn/end',
    data: {
      turn: 178,
      reason: {
        kind: 'error',
        error: {
          code: 'ACP_UPSTREAM_TRANSPORT',
          message: 'Internal error: MiniMax Code Runtime failed: Internal server error. Please retry your request. (500)',
        },
      },
    },
    time: Date.now(),
  })

  const retry1 = h.state.bots.moss7.upstreamRetry
  assert.ok(retry1, 'MOSS7 must arm upstreamRetry on ACP_UPSTREAM_TRANSPORT (500)')
  assert.equal(retry1.code, 'ACP_UPSTREAM_TRANSPORT')
  assert.equal(retry1.attempts, 1)
  assert.equal(retry1.heldPeers?.length, 1)
  assert.equal(retry1.heldPeers[0].exchangeId, 'ex-m7-audit')
  assert.equal(h.deliveries.length, 0, 'first short retry holds parent failure alert instead of failing early')

  // Waking via resumeBot/dispatchUpstreamAutoContinue sends continue with board get/resume guidance
  await h.rt.resumeBot(h.state.bots.moss7)
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].toId, 'moss7')
  assert.equal(h.deliveries[0].role, 'continue')
  assert.match(h.deliveries[0].text, /task_board resume\(id\)/)

  // Completing the woken turn clears upstreamRetry
  const probeEx = retry1.probeExchangeId
  h.emitter.emit('session/event', sess, { type: 'turn/start', data: { turn: 179 }, time: Date.now() })
  h.emitter.emit('session/event', sess, {
    type: 'user/message',
    data: { content: [{ type: 'text', text: h.deliveries[0].text }], source: { kind: 'bot', form: 'relay', role: 'continue', exchangeId: probeEx } },
    time: Date.now(),
  })
  h.emitter.emit('session/event', sess, {
    type: 'assistant/message',
    data: { turn: 179, message: { content: [{ type: 'text', text: 'Audit done.' }] } },
    time: Date.now(),
  })
  h.emitter.emit('session/event', sess, { type: 'turn/end', data: { turn: 179, reason: { kind: 'completed' } }, time: Date.now() })
  assert.equal(h.state.bots.moss7.upstreamRetry, undefined, 'upstreamRetry clears after successful recovery turn')

  // 2. Board-driven turn (role='board') hitting ACP_UPSTREAM_TRANSPORT also arms upstreamRetry (internalTurn=true, no heldPeers)
  h.deliveries.length = 0
  h.emitter.emit('session/event', sess, { type: 'turn/start', data: { turn: 180 }, time: Date.now() })
  h.emitter.emit('session/event', sess, {
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'Board auto-drive' }], source: { kind: 'bot', form: 'relay', role: 'board', exchangeId: 'board-tok-1' } },
    time: Date.now(),
  })
  h.emitter.emit('session/event', sess, {
    type: 'turn/end',
    data: { turn: 180, reason: { kind: 'error', error: { code: 'ACP_UPSTREAM_TRANSPORT', message: 'Internal server error (500)' } } },
    time: Date.now(),
  })
  const retryBoard = h.state.bots.moss7.upstreamRetry
  assert.ok(retryBoard, 'board-driven turn must also arm upstreamRetry on ACP_UPSTREAM_TRANSPORT')
  assert.equal(retryBoard.internalTurn, true)
  assert.equal(retryBoard.heldPeers, undefined)
})

test('bootstrap adoption automatically wakes MOSS7 after restart when bot.failures holds recent ACP_UPSTREAM_TRANSPORT (500) while excluding isolated seat', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const h = makeTurnsHarness()
  t.after(h.dispose)
  const now = Date.now()
  h.state.bots.moss7.failures = {
    moss7: {
      turn: 178,
      code: 'ACP_UPSTREAM_TRANSPORT',
      message: 'Internal error: MiniMax Code Runtime failed: Internal server error. Please retry your request. (500)',
      provider: 'local-acp-agent-minimax1',
      at: now - 60_000,
    },
  }
  h.state.bots.iso.failures = {
    iso: {
      turn: 10,
      code: 'ACP_UPSTREAM_TRANSPORT',
      message: 'Internal server error (500)',
      provider: 'local-acp-agent-minimax1',
      at: now - 60_000,
    },
  }

  // Advance one 15s recovery sweep
  t.mock.timers.tick(15_500)
  await Promise.resolve()

  assert.equal(h.state.bots.moss7.upstreamAdoptedTurn, 178)
  assert.ok(h.state.bots.moss7.upstreamRetry, 'bootstrap sweep must adopt MOSS7 ACP_UPSTREAM_TRANSPORT failure')
  assert.equal(h.deliveries.length, 1, 'bootstrap sweep must immediately wake MOSS7')
  assert.equal(h.deliveries[0].toId, 'moss7')
  assert.equal(h.deliveries[0].role, 'continue')
  assert.equal(h.state.bots.iso.upstreamRetry, undefined, 'isolated seat must NEVER be auto-woken')
})
