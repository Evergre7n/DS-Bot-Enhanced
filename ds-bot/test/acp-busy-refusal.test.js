import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine, isMiniMaxTransientBusyError } from '../src/host/local-agents/acp.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const busy = {
  code: -32603,
  message: 'Internal error: MiniMax Code Runtime failed: Session already has an active Turn. Use queue send to deliver the message after it.',
}

function fixture(scenario, spec = { nativeMiniMax: true }) {
  const engine = new AcpEngine('local-test', {})
  engine.route = spec.nativeZcode ? 'local-zcode' : spec.nativeMiniMax ? 'local-minimax' : spec.dsh ? 'local-dsh-acp' : 'local-generic-acp'
  engine.engine = spec
  if (spec.dsh) engine.caps = { agentName: 'deepseek-harness-acp' }
  engine.acpRetryDelaysMs = [0]
  const session = engine.sessionFor('host')
  session.acpSessionId = 'native'
  session.zcodeCatalogueVerified = true
  session.nativePermission = { mode: 'default' }
  session.configOptions = [{ category: 'mode', currentValue: 'default' }]
  engine.openCodeOwnerOf = () => engine
  if (spec.owned) {
    engine.openCodeIsolated = true
    engine.openCodeContext = 'host'
    engine.openCodeParent = { openCodeDrivers: new Map([['host', engine]]), sessions: engine.sessions }
    engine.minimaxScopeRoot = 'fixture'
    engine.nativeProjectMeta = { purpose: 'session' }
  }
  const prompts = []
  const destinations = []
  const peer = new JsonRpcPeer(message => {
    if (message.method !== 'session/prompt') return
    destinations.push(message.params.sessionId)
    prompts.push(message.params.prompt)
    queueMicrotask(() => {
      const update = params => engine.onNotice('session/update', { sessionId: 'native', update: params }, peer)
      scenario({
        engine, session, prompts, update,
        close: error => peer.close(error),
        reject: error => peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: message.id, error })),
        finish: () => peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })),
        thought: () => update({
          sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'accepted thought' },
        }),
      })
    })
  })
  engine.ensure = async () => peer
  engine.peer = peer
  const invoke = async (options = {}) => {
    await engine.prompt(session, [{ type: 'text', text: 'first fixture' }], options)
    for (;;) {
      const status = await session.next()
      if (['done', 'error'].includes(status.type)) return status
    }
  }
  return { engine, session, prompts, destinations, invoke }
}

test('the observed MiniMax error is recognized by the busy classifier', () => {
  assert.equal(isMiniMaxTransientBusyError(busy), true)
})

for (const [label, spec, error] of [
  ['MiniMax', { nativeMiniMax: true, owned: true }, busy],
  ['ZCode', { nativeZcode: true }, { code: 'ACP_SESSION_BUSY', message: 'Previous turn still active' }],
  ['DSH ACP', { dsh: true }, { code: 'ACP_SESSION_BUSY', message: 'Previous turn still active' }],
  ['generic ACP', {}, { code: 'ACP_SESSION_BUSY', message: 'Previous turn still active' }],
]) {
  test(`${label}: a previous pending tool cannot block a new prompt explicitly refused by its peer`, async () => {
    const f = fixture(({ prompts, reject, finish }) => {
      if (prompts.length === 1) reject(error)
      else finish()
    }, spec)
    f.session.toolCalls.set('old-id', { status: 'in_progress' })
    assert.equal((await f.invoke()).type, 'done')
    assert.deepEqual(f.prompts, [[{ type: 'text', text: 'first fixture' }], [{ type: 'text', text: 'first fixture' }]])
  })
}

test('an error with the same text from a failed transport is not a matching negative reply', async () => {
  const f = fixture(({ close }) => close(new Error(busy.message)))
  assert.equal((await f.invoke()).type, 'error')
  assert.equal(f.prompts.length, 1)
})

test('native reasoning before a subsequent busy reply prevents automatic replay', async () => {
  const f = fixture(({ thought, reject }) => { thought(); reject(busy) })
  assert.equal((await f.invoke()).type, 'error')
  assert.equal(f.prompts.length, 1)
})

test('a host call settled before a busy reply still disqualifies replay', async t => {
  const adapter = new LocalAgentAdapter({})
  const f = fixture(({ reject }) => {
    const response = mcp.onCall({ name: 'fixture', arguments: {}, callId: 'fixture' })
    const call = live.pending.get('dsbot-fixture')
    assert.ok(call)
    live.pending.delete('dsbot-fixture')
    call.resolve({ text: 'done' })
    response.then(() => reject(busy))
  })
  const live = { spec: { kind: 'acp' }, engineSession: f.session, pending: new Map(), push() {} }
  const mcp = await adapter.ensureMcp(live, () => [{ name: 'fixture' }])
  t.after(() => mcp.close())
  assert.equal((await f.invoke()).type, 'error')
  assert.equal(f.prompts.length, 1)
})

test('an active host tool, caller abort or authentication failure disqualifies replay', async () => {
  const tool = fixture(({ reject }) => reject(busy))
  assert.equal((await tool.invoke({ acpHostBusy: () => true })).type, 'error')
  assert.equal(tool.prompts.length, 1)
  const controller = new AbortController()
  const abort = fixture(({ reject }) => { reject(busy); controller.abort() })
  assert.equal((await abort.invoke({ signal: controller.signal })).type, 'error')
  assert.equal(abort.prompts.length, 1)
  const auth = fixture(({ reject }) => reject({ code: -32603, message: 'managed OAuth bearer is not synced' }))
  assert.equal((await auth.invoke()).type, 'error')
  assert.equal(auth.prompts.length, 1)
})

test('a busy code with mixed authentication, quota or HTTP failures disqualifies replay', async () => {
  for (const data of [
    { status: 429 }, { code: 'invalid_api_key' }, { error: { code: 'QUOTA_EXCEEDED' } },
    { error: { statusCode: 400 } }, { error: { message: 'login required' } }, { code: 'RATE_LIMIT' },
    { error: { message: 'permission denied' } }, { message: 'managed OAuth bearer is not synced' },
  ]) {
    const mixed = fixture(({ reject }) => reject({ code: 'ACP_SESSION_BUSY', message: busy.message, data }))
    assert.equal((await mixed.invoke()).type, 'error')
    assert.equal(mixed.prompts.length, 1)
  }
})

test('nonempty plan, usage or compaction updates leave admission uncertain', async () => {
  for (const event of [
    { sessionUpdate: 'plan', entries: [{ content: 'Started' }] },
    { sessionUpdate: 'usage_update', used: 23 },
    { sessionUpdate: 'compaction_update', status: 'in_progress' },
  ]) {
    const f = fixture(({ update, reject }) => { update(event); reject(busy) })
    assert.equal((await f.invoke()).type, 'error')
    assert.equal(f.prompts.length, 1)
  }
})

test('a host tool arriving and settling during retreat prevents another write', async () => {
  const f = fixture(({ session, reject }) => {
    reject(busy)
    setTimeout(() => { if (session.acpAttemptProgress) session.acpAttemptProgress.acceptanceUncertain = true }, 6)
  })
  f.engine.acpRetryDelaysMs = [20]
  const [out] = await Promise.all([f.invoke(), delay(30)])
  assert.equal(out.type, 'error')
  assert.equal(f.prompts.length, 1)
})

test('the retry budget is bounded even if every matching RPC rejects the prompt', async () => {
  const f = fixture(({ reject }) => reject(busy))
  f.engine.acpRetryDelaysMs = [0, 0, 0]
  assert.equal((await f.invoke()).type, 'error')
  assert.equal(f.prompts.length, 4)
})

test('a changed session during backoff disqualifies replay', async () => {
  const f = fixture(({ session, reject }) => {
    reject(busy)
    setTimeout(() => { session.acpSessionId = 'another-session' }, 5)
  })
  f.engine.acpRetryDelaysMs = [20]
  const [out] = await Promise.all([f.invoke(), delay(30)])
  assert.equal(out.type, 'error')
  assert.equal(f.prompts.length, 1)
})

test('只对模型解析前的同步延迟退避，混合拒绝、连接断开和本轮已有动作均不重发', async () => {
  const before = { code:'ACP_UPSTREAM_ERROR',
    message:'MiniMax Code Runtime failed: LocalModelResolver: managed OAuth bearer is not synced for provider "minimax".' }
  const ok = fixture(({ prompts, reject, finish }) => prompts.length === 1 ? reject(before) : finish())
  assert.equal((await ok.invoke()).type,'done')
  assert.equal(ok.prompts.length,2)
  for (const scenario of [
    ({ close }) => close(Object.assign(new Error(before.message), { code:before.code })),
    ({ reject }) => reject({ ...before, data:{ error:{ status:401 } } }),
    ({ reject }) => reject({ ...before, data:{ error:{ code:'permission_error' } } }),
    ({ thought, reject }) => { thought(); reject(before) },
  ]) {
    const refused = fixture(scenario)
    assert.equal((await refused.invoke()).type,'error')
    assert.equal(refused.prompts.length,1)
  }
})

const transportFailures = [
  ['ZCode', { nativeZcode: true }, { code: -32603, message: 'ZCode turn failed: body_read_timeout' }],
  ['ZCode provider', { nativeZcode: true }, { code: -32603, message: 'model_request_failed Provider returned a server error.' }],
  ['MiniMax', { nativeMiniMax: true, owned: true }, { code: -32603, message: 'MiniMax Code Runtime failed: fetch failed' }],
]
for (const [label, spec, error] of transportFailures) {
  for (const event of [
    'session', 'replaced', 'attempt', 'permission', 'usage', 'host', 'unfinished', 'abort',
    'late-text', 'settled', 'thought', 'partial', 'same',
  ]) {
    test(label + ' transport backoff: ' + event, async () => {
      const controller = new AbortController()
      let active = false
      let fired = false
      const f = fixture(({ engine, session, prompts, update, reject, finish }) => {
        if (prompts.length > 1) return finish()
        if (event === 'thought') update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pending' } })
        if (event === 'partial') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } })
        reject(error)
        setTimeout(() => {
          fired = true
          if (event === 'session') session.acpSessionId = 'other-native'
          if (event === 'replaced') engine.sessions.set(session.dshSessionId, engine.createSession(session.dshSessionId))
          if (event === 'attempt') session.acpAttemptProgress = { ...session.acpAttemptProgress }
          if (event === 'permission') session.nativePermissions = new Map([['check', {}]])
          if (event === 'late-text') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } })
          if (event === 'settled') update({ sessionUpdate: 'tool_call', toolCallId: 'late', status: 'completed', title: 'completed' })
          if (event === 'usage') update({ sessionUpdate: 'usage_update', used: 23 })
          if (event === 'host') active = true
          if (event === 'unfinished') session.toolCalls.set('pending', { status: 'in_progress' })
          if (event === 'abort') controller.abort()
        }, 4)
      }, spec)
      f.engine.acpRetryDelaysMs = [18]
      const [out] = await Promise.all([f.invoke({ signal: controller.signal, acpHostBusy: () => active }), delay(27)])
      assert.equal(fired, true)
      const retry = event === 'same' || event === 'partial'
      assert.deepEqual(f.destinations, retry ? ['native', 'native'] : ['native'])
      assert.equal(f.prompts.length, retry ? 2 : 1)
      if (event !== 'abort') assert.equal(out.type, retry ? 'done' : 'error')
      if (event === 'partial') assert.match(f.prompts[1][0].text, /^\[DS Bot transport recovery\]/)
      if (event === 'same') assert.deepEqual(f.prompts[1], f.prompts[0])
    })
  }
}

for (const failure of ['rpc', 'stream']) {
  for (const event of ['session', 'host', 'unfinished', 'late-text', 'closed', 'same', 'partial']) {
    test('Cursor ' + failure + ' transport backoff: ' + event, async () => {
      let active = false
      let fired = false
      const f = fixture(({ session, prompts, update, reject, finish }) => {
        if (prompts.length > 1) return finish()
        const say = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
        if (event === 'partial') say('partial output\n')
        if (failure === 'rpc') reject({ code: -32603, message: 'ECONNRESET' })
        else {
          say('Error: RetriableError: [unavailable]')
          finish()
        }
        setTimeout(() => {
          fired = true
          if (event === 'session') session.acpSessionId = 'different-native'
          if (event === 'host') active = true
          if (event === 'unfinished') session.toolCalls.set('pending', { status: 'in_progress' })
          if (event === 'closed') session.dead = true
          if (event === 'late-text') say('late')
        }, 4)
      }, {})
      f.engine.route = 'local-cursor-cli'
      f.engine.cursorRetryDelayMs = 18
      f.engine.cursorPolicy = { refresh() {}, beginPrompt() {}, finishPrompt() {}, cancelPrompt() {} }
      f.session.cursorDefault = true
      f.session.cursorHostProject = { verify() {}, scope: { kind: 'outside' } }
      const [out] = await Promise.all([f.invoke({ turnId: 'fixture-turn', acpHostBusy: () => active }), delay(27)])
      assert.equal(fired, true)
      const retry = event === 'same' || event === 'partial'
      assert.deepEqual(f.destinations, retry ? ['native', 'native'] : ['native'])
      assert.equal(f.prompts.length, retry ? 2 : 1)
      assert.equal(out.type, retry ? 'done' : 'error')
      if (event === 'same') assert.deepEqual(f.prompts[1], f.prompts[0])
      if (event === 'partial') assert.match(f.prompts[1][0].text, /^\[DS Bot transport recovery\]/)
    })
  }
}

for (const action of ['session', 'peer', 'host', 'turn', 'same']) {
  test('while settling an old ACP cancellation: ' + action, async () => {
    const f = fixture(({ finish }) => finish(), { nativeZcode: true })
    const { engine, session } = f
    let active = false
    let release
    const settledPromise = new Promise(resolve => { release = resolve })
    let started
    const waiting = new Promise(resolve => { started = resolve })
    session.acpPromptWatch = { cancelledOrPreempted: true, get settledPromise() { started(); return settledPromise } }
    engine.cancelAckTimeoutMs = 150
    engine.acpRetryDelaysMs = []
    const pending = f.invoke({ acpHostBusy: () => active })
    await waiting
    assert.equal(f.prompts.length, 0)
    assert.ok(session.acpAttemptProgress)
    if (action === 'session') session.acpSessionId = 'other-native'
    if (action === 'peer') engine.peer = undefined
    if (action === 'host') active = true
    if (action === 'turn') session.acpAttemptProgress = { ...session.acpAttemptProgress }
    session.acpPromptWatch = undefined
    release()
    const out = await pending
    assert.equal(f.prompts.length, action === 'same' ? 1 : 0)
    assert.equal(out.type, action === 'same' ? 'done' : 'error')
  })
}
