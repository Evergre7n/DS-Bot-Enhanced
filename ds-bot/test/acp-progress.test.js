import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'

import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

function fixture(route, spec = {}) {
  const engine = new AcpEngine('local-test', {})
  engine.route = route
  engine.engine = spec
  engine.acpStreamStallTimeoutMs = 100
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
    jsonrpc: '2.0', id: outgoing.filter(message => message.method === 'session/prompt').at(-1).id,
    result: { stopReason: 'end_turn' },
  }))
  const tool = (toolCallId, status, sessionUpdate = 'tool_call_update') =>
    send('session/update', { sessionUpdate, toolCallId, status })
  const start = options => engine.prompt(session, [{ type: 'text', text: 'Offline fixture' }], { turnId: 'test-turn', ...options })
  const ended = async () => {
    for (;;) {
      const event = await session.next()
      if (['done', 'error'].includes(event.type)) return event
    }
  }
  return { engine, outgoing, session, send, finish, tool, start, ended }
}

test('post-tool ZCode stall with heartbeats yields an error and no continuation prompt', async () => {
  const f = fixture('local-zcode', { nativeZcode: true })
  const completion = f.start()
  await delay(15)
  f.tool('one', 'in_progress', 'tool_call')
  f.tool('two', 'in_progress', 'tool_call')
  f.tool('one', 'completed')
  f.tool('two', 'completed')
  for (let tick = 0; tick < 9; tick++) {
    f.send('session/heartbeat')
    f.send('session/update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } })
    f.send('session/update', { sessionUpdate: 'usage_update', used: 123 })
    f.tool('two', 'completed')
    await delay(45)
  }
  const event = await Promise.race([f.ended(), delay(50).then(() => ({ type: 'still-running' }))])
  if (event.type === 'still-running') f.finish()
  await completion
  assert.equal(event.type, 'error')
  assert.equal(event.error.code, 'ACP_PROGRESS_TIMEOUT')
  assert.equal(f.outgoing.filter(item => item.method === 'session/prompt').length, 1)
  assert.deepEqual(f.outgoing.filter(item => item.method === 'session/cancel'), [
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'child' } },
  ])
})

test('completed earlier prompt cannot keep the next MiniMax prompt permanently busy', async () => {
  const f = fixture('local-minimax', { nativeMiniMax: true })
  const first = f.start()
  await delay(15)
  f.tool('earlier', 'pending', 'tool_call')
  f.finish()
  await first
  assert.equal((await f.ended()).type, 'done')
  const second = f.start()
  const result = await Promise.race([f.ended(), delay(375).then(() => ({ type: 'still-running' }))])
  if (result.type === 'still-running') f.finish()
  await second
  assert.equal(result.error?.code, 'ACP_PROGRESS_TIMEOUT')
  assert.equal(f.outgoing.filter(item => item.method === 'session/prompt').length, 2)
})

function prepareCursor(f) {
  f.session.cursorDefault = true
  f.session.cursorHostProject = { verify() {}, scope: { kind: 'outside' } }
  f.engine.cursorPolicy = { async refresh() {}, beginPrompt() {}, finishPrompt() {}, cancelPrompt() {} }
}

function prepareOpenCode(f, t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsbot-opencode-test-'))
  const databaseDir = join(directory, 'opencode')
  const database = join(databaseDir, 'opencode.db')
  mkdirSync(databaseDir)
  const db = new DatabaseSync(database)
  t.after(() => { db.close(); unlinkSync(database); rmdirSync(databaseDir); rmdirSync(directory) })
  db.exec(`CREATE TABLE session(id,directory);
    CREATE TABLE message(id,session_id,time_created,data);
    CREATE TABLE part(id,message_id,session_id,time_created,data);`)
  db.prepare('INSERT INTO session VALUES (?,?)').run('child', directory)
  f.engine.nativeEnvironment = { XDG_DATA_HOME: directory }
  f.engine.caps = { agentName: 'OpenCode', agentVersion: '1.18.30' }
  f.engine.child = { exitCode: null }
  f.engine.openCodeWorkspace = directory
  f.engine.openCodeProject = { check() {} }
  f.recordNativeFinal = () => {
    const insertMessage = db.prepare('INSERT INTO message VALUES (?,?,?,?)')
    insertMessage.run('u', 'child', 1, JSON.stringify({ role: 'user' }))
    insertMessage.run('a', 'child', 2, JSON.stringify({ role: 'assistant', parentID: 'u', finish: 'stop', time: { created: 2, completed: 3 } }))
    db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p', 'a', 'child', 3, JSON.stringify({ type: 'text', text: 'Native final' }))
  }
}

for (const [route, spec, prepare] of [
  ['local-cursor-cli', {}, prepareCursor], ['local-opencode', {}, prepareOpenCode],
  ['local-minimax', { nativeMiniMax: true }], ['local-zcode', { nativeZcode: true }],
  ['local-dsh-acp', {}], ['local-generic-acp', {}],
]) {
  test(`${route} business prompt waits for a current native tool and accepts the native result`, async (t) => {
    const f = fixture(route, spec)
    if (route === 'local-dsh-acp') f.engine.caps = { agentName: 'deepseek-harness-acp' }
    prepare?.(f, t)
    const completion = f.start()
    for (let tick = 0; tick < 12 && !f.outgoing.length; tick++) await delay(5)
    assert.equal(f.outgoing[0]?.method, 'session/prompt')
    f.tool('long', 'in_progress', 'tool_call')
    await delay(330)
    assert.equal(f.outgoing.filter(item => item.method === 'session/cancel').length, 0)
    f.tool('long', 'completed')
    f.recordNativeFinal?.()
    f.finish()
    await completion
    assert.equal((await f.ended()).type, 'done')
  })

  test(`${route} business prompt reports timeout without replay when native result is absent`, async (t) => {
    const f = fixture(route, spec)
    if (route === 'local-dsh-acp') f.engine.caps = { agentName: 'deepseek-harness-acp' }
    prepare?.(f, t)
    const completion = f.start()
    const result = await Promise.race([f.ended(), delay(500, { type: 'still-running' })])
    if (result.type === 'still-running') { f.recordNativeFinal?.(); f.finish() }
    await completion
    assert.equal(result.error?.code, 'ACP_PROGRESS_TIMEOUT')
    assert.equal(f.outgoing.filter(item => item.method === 'session/prompt').length, 1)
    assert.equal(f.outgoing.filter(item => item.method === 'session/cancel' && item.id === undefined).length, 1)
  })
}

test('host tool/approval busy and real thought/text progress keep the turn alive', async () => {
  const f = fixture('local-zcode', { nativeZcode: true })
  let hostBusy = true
  const completion = f.start({ acpHostBusy: () => hostBusy })
  await delay(350)
  assert.equal(f.outgoing.some(item => item.method === 'session/cancel'), false)
  hostBusy = false
  for (let tick = 0; tick < 7; tick++) {
    f.send('session/update', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `new thought ${tick}` } })
    await delay(45)
  }
  f.send('session/update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final output' } })
  f.finish()
  await completion
  assert.equal((await f.ended()).type, 'done')
  assert.equal(f.outgoing.some(item => item.method === 'session/cancel'), false)
})

test('the adapter watches two host MCP calls until their entries settle and ignores queued input', async () => {
  const f = fixture('local-zcode', { nativeZcode: true })
  const adapter = new LocalAgentAdapter({})
  const live = {
    sessionId: 'adapter-fixture',
    route: f.engine.route,
    spec: { kind: 'acp', nativeZcode: true },
    state: 'idle',
    engine: f.engine,
    engineSession: f.session,
    pending: new Map(),
    queue: ['queued input is not active work'],
    push: event => f.session.push(event),
  }
  await adapter.sendInput(live, 'Offline fixture', undefined, undefined, 'input-fixture')
  for (const id of ['dsbot-mcp-a', 'dsbot-mcp-b']) live.pending.set(id, { name: 'message_bot' })
  await delay(320)
  live.pending.delete('dsbot-mcp-a')
  await delay(230)
  assert.equal(f.outgoing.some(item => item.method === 'session/cancel'), false)
  live.pending.delete('dsbot-mcp-b')
  const result = await Promise.race([f.ended(), delay(700, { type: 'still-running' })])
  if (result.type === 'still-running') f.finish()
  assert.equal(result.error?.code, 'ACP_PROGRESS_TIMEOUT')
  assert.equal(f.outgoing.filter(item => item.method === 'session/prompt').length, 1)
})

test('an outstanding native permission and an explicit caller abort retain their normal behavior', async () => {
  const f = fixture('local-zcode', { nativeZcode: true })
  const caller = new AbortController()
  const completion = f.start({ signal: caller.signal })
  await delay(15)
  const reply = f.engine.onRequest('session/request_permission', {
    sessionId: 'child', toolCall: { kind: 'edit', title: 'fixture' },
    options: [{ kind: 'allow_once', optionId: 'allow', name: 'Allow' }],
  }, { id: 'rpc' }, f.engine.peer)
  const permission = await f.session.next()
  assert.equal(permission.type, 'permission')
  await delay(300)
  assert.equal(f.outgoing.some(item => item.method === 'session/cancel'), false)
  permission.reply(null)
  assert.deepEqual(await reply, { outcome: { outcome: 'cancelled' } })
  caller.abort(new Error('explicit user abort'))
  await completion
  assert.equal((await f.ended()).error.message, 'explicit user abort')
  assert.equal(f.outgoing.some(item => item.method === 'session/cancel'), false)
})
