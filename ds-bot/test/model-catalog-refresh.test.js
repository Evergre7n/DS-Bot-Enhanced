import test from 'node:test'
import assert from 'node:assert/strict'
import { launchOf } from '../src/host/local-agents/discover.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { prefetchLocalModels } from '../src/host/local-agents/index.js'

test('a Windows CLI dispatcher must run its own setup before forwarding arguments', () => {
  const executable = String.raw`D:\agents\tool.cmd`
  const options = { platform: 'win32', readFile: () => 'set "TOOL_REAL=other.cmd"\r\ncall "%TOOL_REAL%" %*',
    find: () => 'node.exe', exists: () => true }
  const launch = launchOf(executable, ['acp'], options)
  assert.equal(launch.file, process.env.ComSpec ?? 'cmd.exe')
  assert.match(launch.args.at(-1), /tool\.cmd acp/)
  assert.throws(() => launchOf(executable, ['bad & argument'], options))
})

test('model refresh counts each route once and continues after a failed route', async () => {
  const order = []
  const result = await prefetchLocalModels(['a', 'b', 'a', 'c', 'd'], async route => {
    order.push(route)
    if (route === 'a') throw new Error('unavailable')
    if (route === 'b') return { warning: {}, models: [{ id: 'old' }] }
    if (route === 'c') return { models: [] }
    return { models: [{ id: 'new' }] }
  }, () => false)
  assert.deepEqual(order, ['a', 'b', 'c', 'd'])
  assert.deepEqual(result.map(row => row.status), ['failed', 'failed', 'empty', 'ready'])
  assert.deepEqual(result[3].models, [{ id: 'new' }])
})

test('maintenance stops the next probe without discarding completed results', async () => {
  let stop = false
  const result = await prefetchLocalModels(['a', 'b'], async route => {
    stop = true
    return { models: [{ id: route }] }
  }, () => stop)
  assert.deepEqual(result, [{ route: 'a', models: [{ id: 'a' }], status: 'ready' }])
})

test('concurrent discovery shares work and keeps the exit handshake busy until completion', async () => {
  const rt = {}
  const adapter = new LocalAgentAdapter({ rt, customAgents: () => [] })
  const gate = Promise.withResolvers()
  let calls = 0
  adapter.askModels = async () => { calls++; await gate.promise }
  const run = () => adapter.probeModelDirectory('local-codex-cli')
  const both = Promise.all([run(), run()])
  assert.equal(calls, 1)
  assert.equal(rt.quietNativeBusy(), true)
  gate.resolve()
  await both
  assert.equal(rt.quietNativeBusy(), false)
  const key = Symbol.for('ds-bot.quiet-exit.v1')
  globalThis[key] = { sealed: true }
  try { await assert.rejects(run(), { code: 'SHUTDOWN_CLOSED' }) }
  finally { delete globalThis[key] }
  assert.equal(calls, 1)
})
