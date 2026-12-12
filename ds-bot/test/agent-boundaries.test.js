import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { LocalAgentAdapter, isolatedCodexHomeFor } from '../src/host/local-agents/adapter.js'
import { JsonRpcPeer, rpcInputWasClosed } from '../src/host/local-agents/jsonrpc.js'

test('a null JSON-RPC error settles its call and leaves later calls usable', async () => {
  const sent = []
  const peer = new JsonRpcPeer(message => sent.push(message))
  const first = peer.request('first', {}, { timeout: 0 })
  peer.handleLine(JSON.stringify({ id: sent[0].id, error: null }))
  await assert.rejects(first, { message: 'request failed' })
  assert.equal(peer.pending.size, 0)

  const second = peer.request('second', {}, { timeout: 0 })
  peer.handleLine(JSON.stringify({ id: sent[1].id, result: 'finished' }))
  assert.equal(await second, 'finished')
})

test('a closed JSON-RPC peer drops late inbound work and replies', async () => {
  const sent = []
  const peer = new JsonRpcPeer(message => sent.push(message))
  const approval = Promise.withResolvers()
  let called = 0
  let closed = 0
  peer.closed = () => { closed++ }
  peer.requestHandler = () => { called++; return approval.promise }
  peer.notificationHandler = () => { called++ }
  peer.handleLine(JSON.stringify({ id: 92, method: 'native/request' }))
  const pending = peer.request('host/request', {}, { timeout: 0 })
  peer.close(new Error('pipe closed'))
  peer.close(new Error('duplicate close'))
  await assert.rejects(pending, { message: 'pipe closed' })
  await assert.rejects(peer.request('too-late'), rpcInputWasClosed)
  peer.handleLine(JSON.stringify({ id: 93, method: 'native/request' }))
  peer.handleLine(JSON.stringify({ method: 'native/notice' }))
  approval.resolve({ decision: 'decline' })
  await setImmediate()

  assert.equal(called, 1)
  assert.equal(closed, 1)
  assert.deepEqual(sent.map(message => message.method), ['host/request'])
})

test('native queue lookup tolerates missing contexts and respects session, provider and lane ownership', () => {
  const adapter = new LocalAgentAdapter({})
  const key = 'session:queue:peer'
  const route = 'local-codex-cli'
  assert.equal(adapter.queueContextOf('session', route, 'peer'), undefined)
  adapter.activeContext.set('session', key)
  assert.equal(adapter.queueContextOf('session', route, 'peer'), undefined)
  assert.equal(adapter.queueScoped.size, 0)

  const live = {
    route, sessionId: 'session', schedulerAudience: 'peer', schedulerLane: 'peer',
    state: 'running', engineSession: {}, pending: new Map(), queue: [], events: [],
  }
  adapter.live.set(key, live)
  adapter.activeContext.set('other-session', key)
  assert.equal(adapter.queueContextOf('other-session', route, 'peer'), undefined)
  assert.equal(adapter.queueContextOf('session', 'local-cursor-cli', 'peer'), undefined)
  assert.equal(adapter.queueContextOf('session', route, 'public'), undefined)
  assert.equal(adapter.queueScoped.size, 0)
  assert.equal(adapter.queueContextOf('session', route, 'peer'), key)
  assert.equal(live.parked, undefined)
  assert.deepEqual([...adapter.queueScoped], ['session'])

  live.state = 'idle'
  live.events.push({ type: 'done' })
  assert.equal(adapter.queueContextOf('session', route, 'peer'), key)
  assert.equal(live.parked, true)
})

test('concurrent Codex project preparation shares one isolated engine replacement', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsbot-agent-boundary-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const bindingMode = process.env.HARNESS_CONSTITUTION_BINDING
  delete process.env.HARNESS_CONSTITUTION_BINDING
  t.after(() => {
    if (bindingMode !== undefined) process.env.HARNESS_CONSTITUTION_BINDING = bindingMode
  })
  const codexHome = join(cwd, '.codex-home')
  await mkdir(codexHome)
  await writeFile(join(codexHome, 'config.toml'), 'sandbox_mode = "read-only"\n')

  const previous = { close: async () => { closed++ } }
  const replacement = {}
  const starts = []
  let closed = 0
  const adapter = new LocalAgentAdapter({
    rt: { harnessRoot: cwd, isBotSession: () => true },
    spawnEngine: (kind, route, spec) => { starts.push({ kind, route, spec }); return replacement },
  })
  const route = 'local-codex-cli'
  const live = { route, spec: { kind: 'codex', env: { TEST_AGENT_MARKER: 'preserve' } }, engine: previous }
  await Promise.all([adapter.prepareCodexProject(live, cwd), adapter.prepareCodexProject(live, cwd)])

  assert.deepEqual(starts, [{
    kind: 'codex', route, spec: { kind: 'codex', env: { TEST_AGENT_MARKER: 'preserve', CODEX_HOME: isolatedCodexHomeFor(cwd) } },
  }])
  assert.equal(closed, 1)
  assert.equal(live.engine, replacement)
  assert.equal(live.checkedProjectBinding, true)
  assert.equal(live.codexProjectOpening, undefined)
})

test('a failed RPC response write rejects outstanding calls exactly once', async () => {
  const peer = new JsonRpcPeer(message => {
    if (message.id === 'incoming') throw new Error('pipe closed')
  })
  let closed = 0
  peer.closed = () => { closed += 1 }
  peer.requestHandler = () => 'done'
  const pending = peer.request('outgoing', {}, { timeout: 0 })
  peer.handleLine(JSON.stringify({ id: 'incoming', method: 'echo' }))
  await assert.rejects(pending, /pipe closed/)
  peer.close()
  assert.equal(closed, 1)
  assert.equal(peer.pending.size, 0)
})
