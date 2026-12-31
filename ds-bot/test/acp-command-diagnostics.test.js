import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { install as installDiagnostics } from '../src/host/diagnostics.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { engineOf } from '../src/host/local-agents/engines.js'
import { createCommandChecks } from '../src/host/local-agents/index.js'

const NONZERO = 'ACP_COMMAND_NONZERO'
const LAUNCH = 'ACP_COMMAND_LAUNCH_FAILED'
const FAILED = 'ACP_TOOL_FAILED'
const CUSTOM = 'local-acp-sample'
const PRIVATE = 'fixture-private-input'
const core = 'registered Core launch requires an installed app'

function fixture(t, route = CUSTOM) {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-acp-diagnostics-'))
  const cleanups = [], warnings = [], events = []
  const bot = { id: 'seat' }
  const agents = [{ id: 'sample', command: 'sample', args: [] }]
  const rt = {
    home, config: {},
    ctx: { effect: fn => cleanups.push(fn()), logger: { warn: (...args) => warnings.push(args) } },
    selfOf: id => id === 'host' ? bot.id : undefined,
    botOf: id => id === bot.id ? bot : undefined,
    isPrivate: () => bot.private === true,
    isIsolatedForUnify: () => bot.isolated === true,
  }
  installDiagnostics(rt)
  const flush = () => Promise.all(cleanups.splice(0).map(fn => fn()))
  t.after(async () => {
    await flush()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const checks = createCommandChecks(rt, () => agents)
  const spec = engineOf(route, agents)
  const engine = new AcpEngine(route, spec)
  const session = engine.sessionFor('host')
  session.acpSessionId = 'child'
  session.push = event => events.push(event)
  session.onCommandReceipt = checks.bind(route, spec, 'host')
  session.onAcpFailure = checks.bindFailure(route, spec, 'host')
  const peer = engine.peer = {}
  const emit = (toolCallId, status, rawOutput, extra = {}, sender = peer) => engine.onNotice('session/update', {
    sessionId: 'child', update: { sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput,
      kind: 'execute', title: PRIVATE, rawInput: { command: PRIVATE }, ...extra },
  }, sender)
  async function during(fn) {
    const controller = new AbortController()
    peer.request = async method => {
      assert.equal(method, 'session/prompt')
      await fn(controller)
      return { stopReason: 'end_turn' }
    }
    session.running = true
    try { await engine.requestPrompt(peer, session, [], { signal: controller.signal }) }
    finally { session.running = false }
    assert.equal(session.acpPromptWatch, undefined)
  }
  async function verify(codes) {
    await flush()
    const text = readFileSync(join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
    assert.ok(!text.includes(PRIVATE))
    const rows = text.trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(rows, await rt.diagnostics.entries())
    assert.deepEqual(rows.map(row => row.code), codes)
    assert.deepEqual(warnings, [])
    for (const row of rows) {
      assert.ok(Number.isSafeInteger(row.time))
      assert.deepEqual(row, { time: row.time, level: 'error', source: 'turn', sessionId: 'host', code: row.code, text: row.code })
    }
  }
  return { session, engine, peer, spec, checks, events, rt, bot, agents, emit, during, verify }
}

for (const route of [CUSTOM, 'local-devin-cli']) test('ACP records a terminal failure once per current call on ' + route, async t => {
  const { emit, during, session, events, verify } = fixture(t, route)
  emit('old', 'failed', { exitCode: 7 })
  await during(abort => {
    emit('old', 'failed', { exitCode: 7 })
    emit('one', 'in_progress', { exitCode: 3 }, { sessionUpdate: 'tool_call' })
    emit('one', 'completed', { exitCode: 1, stderr: PRIVATE })
    emit('one', 'completed', { exitCode: 1 })
    emit('one', 'failed', { exitCode: 1 })
    emit('late', 'completed', {})
    emit('late', 'completed', { exit_code: -1 })
    emit('launch', 'failed', { stderr: core })
    emit('embedded', 'failed', { stderr: PRIVATE + core })
    emit('read', 'failed', { exitCode: 5 }, { kind: 'read' })
    emit('unspecified', 'failed')
    emit('unspecified', 'failed', { exitCode: 3 })
    emit('exit', 'failed', { exit_code: 23 })
    emit('clean', 'completed', { exitCode: 0 })
    emit('clean', 'completed', { exitCode: 9 })
    emit('string', 'completed', { exitCode: '1', stderr: core })
    emit('invalid', 'completed', { exitCode: 4, exit_code: 3 })
    emit('huge', 'completed', { exitCode: 2 ** 55 })
    emit('edit', 'completed', { exitCode: 3 }, { kind: 'edit' })
    emit('output', 'completed', { stdout: PRIVATE + core }, { title: 'failed exit code 1' })
    emit('progress', 'pending', { exitCode: 2 })
    emit('stop', 'cancelled', { exitCode: 1 })
    emit('stop', 'failed', { exitCode: 1 })
    emit('team', 'pending', undefined, { sessionUpdate: 'tool_call', rawInput: { serverName: 'dsbot' } })
    emit('team', 'failed', { exitCode: 1 })
    emit('team2', 'failed', { exitCode: 1 }, { name: 'mcp__dsbot__message_bot' })
    emit('old-peer', 'failed', { exitCode: 1 }, {}, {})
    session.historyLoads = 1
    emit('history', 'failed')
    session.historyLoads = 0
    emit(undefined, 'failed')
    emit('', 'failed')
    emit(123, 'failed')
    session.acpPromptWatch.cancelledOrPreempted = true
    emit('preempted', 'failed')
    session.acpPromptWatch.cancelledOrPreempted = false
    abort.abort()
    emit('aborted', 'failed')
  })
  emit('after', 'failed', { exitCode: 7 })
  await during(() => {
    emit('one', 'failed', { exitCode: 7 })
    emit('exit', 'in_progress', undefined, { sessionUpdate: 'tool_call' })
    emit('exit', 'failed', { exitCode: 29 })
  })
  assert.ok(!events.some(event => event.type === 'error'))
  await verify([NONZERO, NONZERO, LAUNCH, FAILED, FAILED, FAILED, NONZERO, NONZERO])
})

test('ACP distinguishes refusal and cancellation from failure after approval', async t => {
  const f = fixture(t)
  await f.during(async () => {
    for (const [id, decision] of [['denied', 'no'], ['cancelled', null], ['permanent', 'never'], ['allowed', 'yes']]) {
      f.emit(id, 'pending', undefined, { sessionUpdate: 'tool_call' })
      const result = f.engine.onRequest('session/request_permission', {
        sessionId: 'child', toolCall: { toolCallId: id, kind: 'execute', title: PRIVATE },
        options: [{ optionId: 'no', kind: 'reject_once' }, { optionId: 'yes', kind: 'allow_once' }, { optionId: 'never', kind: 'reject_always' }],
      }, { id: 'rpc' }, f.peer)
      const event = f.events.at(-1)
      assert.equal(event.type, 'permission')
      event.reply(decision)
      await result
    }
    f.emit('denied', 'failed')
    f.emit('permanent', 'failed')
    f.emit('cancelled', 'failed')
    f.emit('allowed', 'failed', { exitCode: 17 })
  })
  await f.verify([NONZERO])
})

test('ACP rechecks the owner, isolation and registration at receipt time', async t => {
  const f = fixture(t)
  assert.equal(f.checks.bindFailure('local-codex-cli', { kind: 'codex' }, 'host'), undefined)
  assert.equal(f.checks.bindFailure(CUSTOM, { ...f.spec, command: 'replacement' }, 'host'), undefined)
  assert.equal(f.checks.bindFailure(CUSTOM, f.spec, 'unknown'), undefined)
  f.session.onAcpFailure(PRIVATE)
  await f.during(() => {
    f.bot.isolated = true
    f.emit('isolated', 'failed')
    f.bot.isolated = false
    f.bot.private = true
    f.emit('private', 'failed')
    f.bot.private = false
    f.bot.id = 'other'
    f.emit('swapped', 'failed')
    f.bot.id = 'seat'
    f.emit('visible', 'failed')
    f.agents[0] = { ...f.agents[0], command: 'other' }
    f.emit('changed', 'failed')
  })
  await f.verify([FAILED])
})

test('ACP adapter writes one diagnostic without turning a normal reply into a failed turn', async t => {
  const f = fixture(t)
  const records = new Map()
  const adapter = new LocalAgentAdapter({
    rt: f.rt, customAgents: () => f.agents, commandCheck: f.checks.bind, acpFailure: f.checks.bindFailure,
    record: id => records.get(id), saveRecord: (id, record) => records.set(id, record),
    toolsFor: () => [], cwdFor: async () => f.rt.home, probeCwd: () => f.rt.home, presetFor: () => 'workspace-write',
    findExecutable: assert.fail,
    spawnEngine(kind, route, spec) {
      const engine = new AcpEngine(route, spec)
      const peer = engine.peer = {
        close() {}, notify() {},
        async request(method, params) {
          if (method === 'session/new') return { sessionId: 'child' }
          if (method !== 'session/prompt') return {}
          const send = update => engine.onNotice('session/update', { sessionId: params.sessionId, update }, peer)
          const failure = { sessionUpdate: 'tool_call', kind: 'execute', status: 'completed', toolCallId: 'one', rawOutput: { exitCode: 11, stderr: PRIVATE } }
          send(failure)
          send(failure)
          send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished' } })
          return { stopReason: 'end_turn' }
        },
      }
      engine.ensure = async () => peer
      return engine
    },
  })
  adapter.ensureMcp = async () => undefined
  t.after(() => adapter.dispose())
  const text = [], finishes = []
  for await (const part of adapter.stream({
    provider: CUSTOM, model: 'default', sessionId: 'host', tools: [], signal: AbortSignal.timeout(8000),
    messages: [{ id: 'input', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }],
  })) {
    if (part.type === 'text-delta') text.push(part.text)
    if (part.type === 'finish') finishes.push(part.reason.kind)
  }
  assert.equal(text.join(''), 'finished')
  assert.deepEqual(finishes, ['stop'])
  await f.verify([NONZERO])
})
