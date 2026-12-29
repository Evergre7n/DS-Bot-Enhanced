import assert from 'node:assert/strict'
import test from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { engineOf, validateCustom } from '../src/host/local-agents/engines.js'
import { findExecutable, launchOf } from '../src/host/local-agents/discover.js'

function fixture(custom = true) {
  const route = custom ? 'local-acp-sample' : 'local-devin-cli'
  const engine = new AcpEngine(route, engineOf(route, [{ id: 'sample', name: 'Sample', command: 'sample' }]))
  const session = engine.sessionFor('host')
  session.acpSessionId = 'child'
  const events = []
  session.push = event => events.push(event)
  const send = update => engine.onNotice('session/update', {
    sessionId: 'child', update: { sessionUpdate: 'tool_call_update', toolCallId: 'one', ...update },
  })
  const start = (extra = {}) => send({ sessionUpdate: 'tool_call', kind: 'execute', status: 'in_progress', ...extra })
  return { send, start, events, activities: () => events.filter(e => e.type === 'activity') }
}

const core = 'registered Core launch requires an installed app'

test('custom ACP reports one command exit even when the agent completes the call and replies', () => {
  const f = fixture()
  f.start()
  const rawOutput = { exit_code: 1, stderr: `private path: ${core}`, stdout: 'private output' }
  f.send({ status: 'completed', rawOutput })
  f.send({ status: 'completed', rawOutput })
  f.send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } })
  assert.deepEqual(f.activities(), [
    { type: 'activity', text: '▸ Run' },
    { type: 'activity', text: '▸ ACP command — exit code 1. Windows Core launch reported that an installed app is required.', commandResult: true },
  ])
  assert.deepEqual(f.events.at(-1), { type: 'text', text: 'Done' })
  assert.ok(!f.events.some(event => event.type === 'error'))
})

test('a failed ACP command retains its failure status and a structured exit code', () => {
  const f = fixture()
  f.start()
  f.send({ status: 'failed', rawOutput: { exitCode: 17, stderr: 'private output' } })
  f.send({ status: 'failed', rawOutput: { exitCode: 17 } })
  assert.deepEqual(f.activities().slice(1), [
    { type: 'activity', text: '▸ ACP command — failed (exit code 17)', failed: true, commandResult: true },
  ])
})

test('a single failed call can identify the launch error without guessing an exit code', () => {
  const f = fixture()
  f.send({ sessionUpdate: 'tool_call', kind: 'execute', status: 'failed', rawOutput: { stderr: core } })
  assert.deepEqual(f.activities(), [
    { type: 'activity', text: '▸ ACP command — failed. Windows Core launch reported that an installed app is required.', failed: true },
  ])
})

test('ambiguous or absent command details preserve the original failed activity', () => {
  for (const rawOutput of [undefined, { stderr: 'private output' }, { stdout: core }, { exitCode: 1, exit_code: 2 }]) {
    const f = fixture()
    f.start()
    f.send({ status: 'failed', rawOutput })
    assert.deepEqual(f.activities().slice(1), [{ type: 'activity', text: '▸ Run — failed', failed: true }])
  }
})

test('success, malformed fields, stdout, command text and nonterminal updates do not establish an exit', () => {
  for (const rawOutput of [
    { exitCode: 0, stderr: core }, { stdout: core }, { exitCode: '1' }, { exitCode: -2.5 },
    { exitCode: 1, exit_code: 0 }, { exitCode: 2 ** 55 }, `exit code 1: ${core}`, null,
  ]) {
    const f = fixture()
    f.start({ title: core })
    f.send({ status: 'in_progress', rawOutput: { exitCode: 1 } })
    f.send({ status: 'completed', rawOutput })
    assert.deepEqual(f.activities(), [{ type: 'activity', text: `▸ ${core}` }])
  }
})

test('other routes, team calls and non-execute tools retain their original activity', () => {
  for (const [custom, extra] of [[false, {}], [true, { rawInput: { serverName: 'dsbot' } }], [true, { kind: 'read' }]]) {
    const f = fixture(custom)
    f.start(extra)
    f.send({ status: 'completed', rawOutput: { exitCode: 1, stderr: core } })
    assert.equal(f.activities().length, 1)
  }
})

test('a final structured receipt follows preliminary output and an empty completion', () => {
  const f = fixture()
  f.start()
  f.send({ status: 'in_progress', rawOutput: { exitCode: 7 } })
  f.send({ status: 'completed' })
  assert.equal(f.activities().length, 1)
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  assert.equal(f.activities().filter(e => e.text.includes('exit code 7')).length, 1)
})

test('empty terminal metadata does not reset an already reported exit', () => {
  const f = fixture()
  f.start()
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  f.send({ status: 'completed', rawOutput: {} })
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  assert.equal(f.activities().filter(e => e.text.includes('exit code 7')).length, 1)
})

test('Windows custom ACP accepts a single executable path and rejects embedded arguments', () => {
  const validate = command => validateCustom({ name: 'Local', command, args: ['acp', 'one argument'] })
  for (const path of ['X:\\Program Files\\Example\\Example CLI.exe', 'D:/Agent Tools/本地软件/agent.EXE']) {
    assert.deepEqual(validate(path), { name: 'Local', command: path, args: ['acp','one argument'] })
  }
  for (const path of ['agent acp', 'a b', 'X:\\Program Files\\a.exe --arg', 'X:\\Tool\\a.exe b.exe',
    '"X:\\Program Files\\a.exe"', 'X:\\Program Files\\a.cmd', 'agent.exe\n', 'a\0b',
    'X:\\Program Files\\agent\rb.exe', 'X:\\Program Files\\a|b.exe', 'X:\\Program Files\\a?b.exe']) {
    assert.throws(() => validate(path), /Command must be a program name/)
  }
})

test('an executable path with spaces stays one argument through lookup and direct launch', () => {
  const exe = 'D:\\Program Files (x86)\\Sample Agent\\adapter.exe'
  const item = validateCustom({ name: 'Example', command: exe, args: ['acp', 'one argument'] })
  const path = findExecutable(item.command, { platform:'win32', isFile: file => file === exe })
  const launch = launchOf(path, item.args, { platform:'win32', readFile:assert.fail })
  assert.equal(launch.file, exe)
  assert.deepEqual(launch.args, ['acp','one argument'])
  assert.equal(launch.options?.shell, undefined)
})
