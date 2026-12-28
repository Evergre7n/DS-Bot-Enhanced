import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { install } from '../src/host/turns.js'

const disposed = { kind: 'aborted', reason: { kind: 'disposed' } }
const completed = { kind: 'completed' }
const request = { kind: 'bot', role: 'request', exchangeId: 'ex', senderSessionId: 'a', senderName: 'Sender' }

function fixture(provider = 'local-acp-agent-zcode1', owned = true) {
  const events = new EventEmitter()
  const deliveries = []
  const closed = []
  const warnings = []
  const state = {
    bots: { a: { id: 'a', name: 'Sender' }, b: { id: 'b', name: 'Worker' } },
    works: owned ? { ex: { from: 'a', to: 'b', open: [], results: [] } } : {},
    exchangeTurns: {}, questions: {}, views: {},
  }
  const chatOwners = new Map([['a', 'a'], ['b', 'b']])
  const rt = {
    ctx: { effect() {}, on: events.on.bind(events) }, state, chatOwners,
    groupOwners: new Map(), pastOwners: new Map(), taskOwners: new Map(),
    botOf: id => state.bots[id], selfOf: id => chatOwners.get(id),
    chatOf: id => state.bots[id]?.id, isBotSession: id => chatOwners.has(id), roomOf: () => undefined,
    save: async () => {}, load: async () => {}, warn: x => warnings.push(x),
    noteFailure() {}, switchJobs: () => [], userWrote() {}, userAnswered() {},
    workOf: src => src?.work ?? (src?.role === 'request' ? src.exchangeId : undefined),
    ownsWork: (bot, key) => state.works[key]?.to === bot,
    workAsker: key => key === 'ex' ? request : undefined,
    waitsWork: () => false, answerText: (_work, text) => text,
    closeWork(key) { closed.push(key); delete state.works[key] },
    dropWork(key) { delete state.works[key] },
    deliver: async msg => { deliveries.push(msg); return msg.exchangeId ?? 'receipt' },
    resolveAgent: async () => undefined,
  }
  install(rt)
  let seq = 0
  const session = { id: 'b', snapshotEvents: () => [], requestHeader: () => ({ config: { provider, model: 'mock' } }) }
  const emit = (type, data) => events.emit('session/event', session, { type, seq: ++seq, data, time: Date.now() })
  const message = source => emit('user/message', { source, content: [{ type: 'text', text: 'Collect the report' }] })
  const run = (turn, source, reason, text = 'unsubmitted partial result') => {
    emit('turn/start', { turn })
    message(source)
    emit('assistant/message', { message: { content: [{ type: 'text', text }] } })
    emit('turn/end', { turn, reason })
  }
  return { state, rt, run, emit, message, deliveries, closed, warnings }
}

for (const provider of ['local-acp-agent-zcode1', 'local-acp-agent-minimax1', 'local-antigravity', 'local-codex-cli', 'mock']) {
  test('host disposal leaves one reply for the resumed exchange on ' + provider, () => {
    const h = fixture(provider)
    h.run(7, request, disposed)
    assert.equal(h.deliveries.length, 0)
    assert.deepEqual(h.closed, [])
    assert.ok(h.state.works.ex)
    h.run(8, { ...request, resumed: true }, completed, 'verified result')
    assert.equal(h.deliveries.length, 1)
    assert.equal(h.deliveries[0].replyTo, 'ex')
    assert.equal(h.deliveries[0].text, 'verified result')
    assert.deepEqual(h.closed, ['ex'])
  })
}

test('standalone peer request survives repeated disposal without a false receipt', () => {
  const h = fixture('mock', false)
  const src = { ...request, peerRequest: true }
  h.run(1, src, disposed)
  h.run(2, { ...src, resumed: true }, disposed)
  assert.equal(h.deliveries.length, 0)
  h.run(3, { ...src, resumed: true }, completed, 'authoritative result')
  assert.deepEqual(h.deliveries.map(x => x.text), ['authoritative result'])
})

for (const reason of [{ kind: 'user' }, { kind: 'hook', reason: 'ds-bot/stopped' }, { kind: 'other' }]) {
  test('an explicit abort still releases the sender once for ' + reason.kind, () => {
    const h = fixture()
    h.run(1, request, { kind: 'aborted', reason })
    assert.equal(h.deliveries.length, 1)
    assert.match(h.deliveries[0].text, /was stopped before it completed/)
    assert.doesNotMatch(h.deliveries[0].text, /unsubmitted/)
    assert.deepEqual(h.closed, ['ex'])
  })
}

test('a disposed work continuation cannot close its parent', () => {
  const h = fixture()
  h.run(1, { ...request, role: 'reply', exchangeId: 'response', replyTo: 'child', work: 'ex' }, disposed)
  assert.deepEqual(h.closed, [])
  assert.ok(h.state.works.ex)
  assert.equal(h.deliveries.length, 0)
})

test('the internal retry retains its pending sender across disposal', () => {
  const h = fixture()
  const retry = { internalTurn: true, probing: true, attempts: 1, code: '503', heldPeers: [request] }
  h.state.bots.b.upstreamRetry = retry
  h.run(1, { kind: 'bot', role: 'continue', exchangeId: 'auto' }, disposed)
  assert.equal(h.deliveries.length, 0)
  assert.deepEqual(h.closed, [])
  assert.deepEqual(h.state.bots.b.upstreamRetry?.heldPeers, [request])
  h.run(2, { kind: 'bot', role: 'resume', exchangeId: 'resume:b:1', resumed: true }, completed, 'final after recovery')
  assert.equal(h.state.bots.b.upstreamRetry, undefined)
  assert.deepEqual(h.deliveries.map(x => x.replyTo), ['ex'])
  assert.deepEqual(h.deliveries.map(x => x.text), ['final after recovery'])
})

test('an additional private input is deferred once with its own original exchange id', () => {
  const h = fixture()
  h.emit('turn/start', { turn: 21 })
  h.message(request)
  const second = { ...request, exchangeId: 'second', peerRequest: true, replyOptional: true }
  h.message(second)
  h.message(second)
  h.emit('turn/end', { turn: 21, reason: disposed })
  assert.deepEqual(h.closed, [])
  assert.deepEqual(h.deliveries.map(m => [m.fromId, m.toId, m.role, m.exchangeId, m.deferred, m.replyOptional]), [
    ['a', 'b', 'request', 'second', true, true],
  ])
})

test('user cancellation during an upstream hold notifies the waiting peer and clears the retry', () => {
  const h = fixture()
  h.state.bots.b.upstreamRetry = { internalTurn: true, attempts: 2, heldPeers: [request] }
  h.run(1, { kind: 'bot', role: 'continue', exchangeId: 'resume-auto' }, { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(h.state.bots.b.upstreamRetry, undefined)
  assert.deepEqual(h.deliveries.map(r => r.replyTo), ['ex'])
  assert.match(h.deliveries[0].text, /was stopped before it completed/)
})

test('an ordinary success remains a single reply when a disposal event is replayed', () => {
  const h = fixture()
  h.run(27, request, completed, 'verified answer')
  h.emit('turn/end', { turn: 27, reason: disposed })
  assert.deepEqual(h.deliveries.map(m => m.text), ['verified answer'])
  assert.deepEqual(h.closed, ['ex'])
})
