import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { AcpEngine, isRetriableZcodeTransportError, isZcodeTransientBusyError } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter, toLlmError } from '../src/host/local-agents/adapter.js'
import { customRoute, engineOf } from '../src/host/local-agents/engines.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'
import { isUpstreamRecoverableFailure, turnFailure } from '../src/host/turns.js'

const rejected = 'invalid_model_request'
const route = customRoute('test-zcode')
const agents = [{ id: 'test-zcode', name: 'Test', command: 'node.exe', args: ['zcode-launch-strict.mjs'] }]
const spec = engineOf(route, agents)
const input = id => ({ role: 'user', id, source: { kind: 'user' }, content: [{ type: 'text', text: id }] })

test('ZCode rejects an invalid request once even inside a transport error', () => {
  const error = { code: -32603, message: 'model_request_failed', data: {
    code: 'ACP_UPSTREAM_ERROR', error: { type: rejected, statusCode: 400, retryable: false },
  } }
  assert.equal(spec.nativeZcode, true)
  assert.equal(isRetriableZcodeTransportError(error), false)
  assert.equal(isZcodeTransientBusyError({ ...error, message: 'already has an active turn' }), false)
  const failure = turnFailure(toLlmError(error, { spec }))
  assert.equal(failure.code, rejected)
  assert.equal(failure.status, 400)
  assert.equal(isUpstreamRecoverableFailure(failure), false)
  assert.equal(isUpstreamRecoverableFailure({ code: rejected, status: 503 }), false)
  assert.equal(isRetriableZcodeTransportError({ code: '400', message: 'ZCode turn failed: 400 degraded' }), true)
  assert.equal(isRetriableZcodeTransportError({ code: '400', message: 'ZCode turn failed: 400 degraded', retryable: false }), false)
  assert.equal(isRetriableZcodeTransportError({ code: '400', message: 'Invalid value: degraded' }), false)
  assert.equal(toLlmError(error, { spec: { kind: 'acp' } }).code, 'ACP_UPSTREAM_ERROR')
})

// 内存会话覆盖从 RPC 帧到交付检查点的路径。禁止创建外部接入进程。
function inMemoryZcode() {
  const sessionId = 'host'
  const key = sessionId + ':queue:unified-brain-' + createHash('sha256').update(route).digest('hex').slice(0, 8)
  const events = [], waiters = [], sent = [], records = {}
  const session = {
    dshSessionId: key, acpSessionId: 'native', zcodeCatalogueVerified: true, toolCalls: new Map(),
    nativePermission: { mode: 'plan' }, configOptions: [{ id: 'mode', currentValue: 'plan' }],
    push(event) { if (waiters.length) waiters.shift()(event); else events.push(event) },
  }
  let frame
  const peer = new JsonRpcPeer(({ id, method, params }) => {
    assert.equal(method, 'session/prompt')
    sent.push(params.prompt.map(item => item.text).join('\n'))
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'sample' } },
    } }))
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, ...frame }))
  })
  const engine = Object.assign(Object.create(AcpEngine.prototype), {
    route, engine: spec, openCodeIsolated: true, openCodeContext: key, sessions: new Map([[key, session]]),
    sessionWorkers: new Map(), peer, caps: { agentName: 'zcode-acp-server' }, acpStreamStallTimeoutMs: 0,
    startPeer: assert.fail, open: assert.fail,
  })
  peer.notificationHandler = (method, params) => engine.onNotice(method, params, peer)
  const adapter = new LocalAgentAdapter({
    record: id => records[id], saveRecord: (id, record) => { records[id] = structuredClone(record) },
    customAgents: () => agents, toolsFor: () => [], presetFor: () => 'read-only',
    rt: { state: { localAgents: { sessions: records } } },
  })
  adapter.armIdleClose = () => {}
  adapter.live.set(key, {
    sessionId, contextKey: key, engineSession: session, cliSessionId: 'native', engine, spec, route,
    model: 'example', checkedDshProject: true, cwd: process.cwd(), mcp: {}, state: 'idle',
    schedulerAudience: 'human', schedulerLane: 'public', cursorToolNames: '[]', preset: 'read-only',
    pending: new Map(), waiters, events, queue: [], push: event => session.push(event),
    next: async () => events.length ? events.shift() : new Promise(resolve => waiters.push(resolve)),
  })
  return {
    sent, record: () => records[key],
    async ask(messages, response) {
      frame = response
      return Array.fromAsync(adapter.stream({ provider: route, model: 'example', sessionId, messages,
        schedulerAudience: 'human', schedulerLane: 'public' }))
    },
  }
}

test('ZCode same rejected input stays failed, a new instruction runs and a success stays deduplicated', async () => {
  const f = inMemoryZcode()
  const first = input('rejected'), next = input('new')
  await assert.rejects(f.ask([first], { error: { code: rejected, message: 'rejected by provider' } }), { code: rejected })
  await assert.rejects(f.ask([first]), { code: rejected })
  assert.equal(f.sent.length, 1)
  assert.equal(f.record().zcodeRejectedInput, first.id)
  const reply = await f.ask([first, next], { result: { stopReason: 'end_turn' } })
  assert.equal(reply.at(-1).reason.kind, 'stop')
  assert.equal(f.record().zcodeRejectedInput, undefined)
  await f.ask([first, next])
  assert.equal(f.sent.length, 2)
  assert.equal(f.sent[1], next.id)
})

test('ZCode refuses to settle a failed result with partial text', async () => {
  for (const result of [{ error: { code: rejected, message: 'rejected' } }, { stopReason: 'error' }]) {
    const f = inMemoryZcode()
    await assert.rejects(f.ask([input('partial')], { result }), { code: result.error?.code ?? 'LOCAL_AGENT_ERROR' })
    assert.notEqual(f.record()?.nativeCheckpoint?.state, 'delivered')
    assert.equal(f.sent.length, 1)
  }
})
