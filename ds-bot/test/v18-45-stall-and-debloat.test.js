import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'

import { AcpEngine } from '../src/host/local-agents/acp.js'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

function acpFixture(route = 'local-zcode', spec = { nativeZcode: true }) {
  const engine = new AcpEngine('local-test', {})
  engine.route = route
  engine.engine = spec
  engine.acpStreamStallTimeoutMs = 80
  engine.acpActiveToolStallTimeoutMs = 220
  engine.acpRetryDelaysMs = [0, 0]
  const session = engine.sessionFor('host')
  session.acpSessionId = 'child'
  session.zcodeCatalogueVerified = true
  session.nativePermission = { mode: 'default' }
  session.configOptions = [{ category: 'mode', currentValue: 'default' }]
  engine.openCodeOwnerOf = () => engine
  const outgoing = []
  const peer = new JsonRpcPeer(message => outgoing.push(message))
  peer.notificationHandler = (method, params) => engine.onNotice(method, params, peer)
  peer.requestHandler = (method, params, message) => engine.onRequest(method, params, message, peer)
  engine.ensure = async () => peer
  engine.peer = peer
  const send = (method, update, extra = {}) => peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method, params: { sessionId: session.acpSessionId, update, ...extra },
  }))
  const finish = () => peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: outgoing.filter(m => m.method === 'session/prompt').at(-1).id,
    result: { stopReason: 'end_turn' },
  }))
  const tool = (toolCallId, status, sessionUpdate = 'tool_call_update') =>
    send('session/update', { sessionUpdate, toolCallId, status })
  const start = options => engine.prompt(session, [{ type: 'text', text: 'fixture' }], { turnId: 'turn-1', ...options })
  const ended = async () => {
    for (;;) {
      const event = await session.next()
      if (['done', 'error'].includes(event.type)) return event
    }
  }
  return { engine, outgoing, session, send, finish, tool, start, ended }
}

test('ACP active tool that misses terminal completion times out after activeToolStallTimeoutMs', async () => {
  const f = acpFixture('local-zcode', { nativeZcode: true })
  const completion = f.start()
  await delay(15)
  f.tool('stuck-tool', 'in_progress', 'tool_call')
  // 超过空闲超时(80ms)但未到工具上限(220ms)前不应取消
  await delay(130)
  assert.equal(f.outgoing.filter(m => m.method === 'session/cancel').length, 0)
  // 超过工具绝对静默上限(220ms)后应触发 ACP_PROGRESS_TIMEOUT 并发送 session/cancel
  const event = await Promise.race([f.ended(), delay(450).then(() => ({ type: 'still-running' }))])
  if (event.type === 'still-running') f.finish()
  await completion
  assert.equal(event.type, 'error')
  assert.equal(event.error?.code, 'ACP_PROGRESS_TIMEOUT')
  assert.equal(f.outgoing.filter(m => m.method === 'session/cancel').length, 1)
})

test('Antigravity prompt triggers ACP_PROGRESS_TIMEOUT on idle stall and stuck native tool', async () => {
  const engine = new AntigravityEngine('local-antigravity', {}, {})
  engine.agyStreamStallTimeoutMs = 80
  engine.agyActiveToolStallTimeoutMs = 200
  engine.antigravityRetryDelaysMs = [0, 0]
  const session = engine.sessionFor('host-agy')
  session.acpSessionId = 'agy-child'
  session.configOptions = []
  const outgoing = []
  const peer = new JsonRpcPeer(message => outgoing.push(message))
  peer.notificationHandler = (method, params) => engine.onNotice(method, params)
  peer.requestHandler = (method, params) => engine.onRequest(method, params)
  engine.ensure = async () => peer
  engine.peer = peer
  const send = (method, update) => peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method, params: { sessionId: session.acpSessionId, update },
  }))
  const ended = async () => {
    for (;;) {
      const event = await session.next()
      if (['done', 'error'].includes(event.type)) return event
    }
  }
  const completion = engine.prompt(session, [{ type: 'text', text: 'fixture' }], { turnId: 'agy-1' })
  await delay(15)
  send('session/update', { sessionUpdate: 'tool_call', toolCallId: 'agy-stuck', status: 'in_progress' })
  const event = await Promise.race([ended(), delay(550).then(() => ({ type: 'still-running' }))])
  await completion
  assert.equal(event.type, 'error')
  assert.equal(event.error?.code, 'ACP_PROGRESS_TIMEOUT')
  assert.equal(outgoing.filter(m => m.method === 'session/cancel').length, 1)
})

test('adapter recycles stalled ACP live worker and settles pending calls on ACP_PROGRESS_TIMEOUT', async () => {
  const adapter = new LocalAgentAdapter({ record: () => undefined })
  let forgot = 0
  let closed = 0
  let resolvedPending
  const live = {
    sessionId: 's-stall',
    contextKey: 's-stall',
    route: 'local-zcode',
    spec: { kind: 'acp', nativeZcode: true },
    state: 'running',
    dead: false,
    engine: {
      async forget() { forgot += 1 },
      async close() { closed += 1 },
    },
    engineSession: {},
    pending: new Map([['c1', { name: 'message_bot', resolve: r => { resolvedPending = r } }]]),
    queue: [],
    events: [{ type: 'error', error: Object.assign(new Error('stalled'), { code: 'ACP_PROGRESS_TIMEOUT' }) }],
    waiters: [],
    next() { return Promise.resolve(this.events.shift()) },
  }
  adapter.live.set('s-stall', live)
  await assert.rejects(async () => {
    for await (const chunk of adapter.drain(live, { sessionId: 's-stall' })) {
      void chunk
      // consume
    }
  }, { code: 'ACP_PROGRESS_TIMEOUT' })
  assert.equal(live.dead, true)
  assert.equal(adapter.live.has('s-stall'), false)
  assert.equal(forgot, 1)
  assert.equal(closed, 1)
  assert.equal(live.pending.size, 0)
  assert.equal(resolvedPending?.isError, true)
})

test('MiniMax retries explicit active-Turn busy refusal after recent cancel despite stale tail updates', async () => {
  const f = acpFixture('local-minimax', { nativeMiniMax: true })
  f.engine.miniMaxBusyRetryDelaysMs = [15, 25]
  f.engine.cancel(f.session)
  let promptCalls = 0
  f.engine.peer.write = (msg) => {
    f.outgoing.push(msg)
    if (msg.method === 'session/prompt') {
      promptCalls += 1
      if (promptCalls === 1) {
        // 模拟上一轮被 steer/cancel 时的残余尾帧在同步忙拒绝前到达
        f.send('session/update', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'stale tail from cancelled turn' } })
        f.engine.peer.handleLine(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: 'ACP_SESSION_BUSY',
            message: 'Internal error: MiniMax Code Runtime failed: Session already has an active Turn. Use queue send to deliver the message after it.',
          },
        }))
      } else {
        f.send('session/update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered reply' } })
        f.engine.peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }))
      }
    }
  }
  await f.start()
  const ev = await f.ended()
  assert.equal(ev.type, 'done')
  assert.equal(promptCalls, 2)
})

test('sendInput recovers from ghost suspended state and discards stale idle MCP calls instead of queueing forever', async () => {
  const adapter = new LocalAgentAdapter({ record: () => undefined })
  let promptCalls = 0
  let staleResolved
  const live = {
    sessionId: 'ds2-ghost',
    contextKey: 'ds2-ghost',
    route: 'local-zcode',
    spec: { kind: 'acp', nativeZcode: true },
    state: 'suspended',
    dead: false,
    engine: {
      async prompt() { promptCalls += 1 },
      cancel() { throw new Error('should not cancel an already-idle engine') },
    },
    engineSession: { running: false, promptPending: false },
    pending: new Map(),
    queue: [],
    events: [{ type: 'call', name: 'message_bot', dshCallId: 'orphan-1' }],
    waiters: [],
    push() {},
  }
  await adapter.sendInput(live, 'Turn 465 real input', undefined, undefined, 'input-465')
  assert.equal(promptCalls, 1)
  assert.equal(live.queue.length, 0)
  assert.equal(live.events.length, 0)
  assert.equal(live.state, 'running')
  // 同样验证空闲孤儿 pending 在新一轮启动前会被安全结清
  live.state = 'idle'
  live.promptInFlight = 0
  live.pending.set('orphan-2', { name: 'message_bot', resolve: r => { staleResolved = r } })
  live.events.push({ type: 'call', name: 'message_bot', dshCallId: 'orphan-2' })
  await adapter.sendInput(live, 'Turn 466 real input', undefined, undefined, 'input-466')
  assert.equal(promptCalls, 2)
  assert.equal(staleResolved?.isError, true)
  assert.equal(live.pending.size, 0)
  assert.equal(live.events.length, 0)
})

test('drain self-heals queued ACP input or times out when underlying engine is already idle', async () => {
  // 1) queue 非空时自动拉起队列头
  const adapter1 = new LocalAgentAdapter({ record: () => undefined, queuePollMs: 15, drainOrphanIdleMs: 35 })
  let resumed = 0
  const live1 = {
    sessionId: 'drain-heal',
    contextKey: 'drain-heal',
    route: 'local-zcode',
    spec: { kind: 'acp', nativeZcode: true },
    state: 'running',
    dead: false,
    engine: {
      async prompt() {
        resumed += 1
        live1.events.push({ type: 'text', text: 'healed' }, { type: 'done', reason: 'end_turn' })
      },
    },
    engineSession: { running: false, promptPending: false },
    pending: new Map(),
    queue: [{ nativeQueuedInput: true, text: 'stuck queued input', originalInputId: 'q1' }],
    events: [],
    waiters: [],
    push(ev) { this.events.push(ev) },
    next(sig) {
      if (this.events.length) return Promise.resolve(this.events.shift())
      return new Promise((_res, rej) => sig?.addEventListener('abort', () => rej(sig.reason), { once: true }))
    },
  }
  const chunks = []
  for await (const ch of adapter1.drain(live1, { sessionId: 'drain-heal' })) chunks.push(ch)
  assert.equal(resumed, 1)
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'healed'))

  // 2) queue 为空且底层已空闲时触发 ACP_PROGRESS_TIMEOUT 并回收 live
  const adapter2 = new LocalAgentAdapter({ record: () => undefined, queuePollMs: 15, drainOrphanIdleMs: 35 })
  let forgot = 0
  const live2 = {
    sessionId: 'drain-orphan',
    contextKey: 'drain-orphan',
    route: 'local-zcode',
    spec: { kind: 'acp', nativeZcode: true },
    state: 'running',
    dead: false,
    engine: { async forget() { forgot += 1 }, async close() {} },
    engineSession: { running: false, promptPending: false },
    pending: new Map(),
    queue: [],
    events: [],
    waiters: [],
    next(sig) {
      if (this.events.length) return Promise.resolve(this.events.shift())
      return new Promise((_res, rej) => sig?.addEventListener('abort', () => rej(sig.reason), { once: true }))
    },
  }
  adapter2.live.set('drain-orphan', live2)
  await assert.rejects(async () => {
    for await (const chunk of adapter2.drain(live2, { sessionId: 'drain-orphan' })) { void chunk }
  }, { code: 'ACP_PROGRESS_TIMEOUT' })
  assert.equal(live2.dead, true)
  assert.equal(forgot, 1)
})

test('quietNativeBusy ignores read-only probes, parked seats, and persisted history markers', () => {
  const rt = {}
  const adapter = new LocalAgentAdapter({
    rt,
    record: () => ({ startUncertain: true, nativeOutbox: { r1: { at: 1 } } }),
  })
  adapter.probes.set('local-zcode', Promise.resolve())
  adapter.live.set('seat-1', {
    sessionId: 'seat-1',
    contextKey: 'seat-1',
    dead: false,
    state: 'idle',
    parked: true,
    pending: new Map(),
    queue: [],
    events: [],
    engineSession: { running: false, promptPending: false, starting: false },
  })
  assert.equal(rt.quietNativeBusy(), false)
  // 真正运行中的原生回合仍应返回 true
  adapter.live.get('seat-1').state = 'running'
  assert.equal(rt.quietNativeBusy(), true)
})

test('isLocalAccountSettings accepts loopback desktop requests without requiring sec-fetch-site', () => {
  const code = readFileSync(new URL('../src/host/channel.js', import.meta.url), 'utf8')
  const start = code.indexOf('const isLoopbackHost')
  const end = code.indexOf('\n  // An exact Fetch route', start)
  assert.ok(start > 0 && end > start)
  const check = new Function(code.slice(start, end) + '\nreturn isLocalAccountSettings')()
  const prev = process.env.DS_BOT_APP
  process.env.DS_BOT_APP = '1'
  try {
    const reqNoSecFetch = new Request('http://127.0.0.1:38892/api', { method: 'POST' })
    assert.equal(check(reqNoSecFetch), true)
    const reqSameOrigin = new Request('http://127.0.0.1:38892/api', {
      method: 'POST', headers: { origin: 'http://127.0.0.1:38892' },
    })
    assert.equal(check(reqSameOrigin), true)
    const reqCrossOrigin = new Request('http://127.0.0.1:38892/api', {
      method: 'POST', headers: { origin: 'https://evil.example' },
    })
    assert.equal(check(reqCrossOrigin), false)
    const reqRemoteHost = new Request('http://192.168.8.14:38892/api', { method: 'POST' })
    assert.equal(check(reqRemoteHost), false)
  } finally {
    if (prev === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prev
  }
})
