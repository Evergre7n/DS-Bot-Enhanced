import assert from 'node:assert/strict'
import test from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { EventQueue } from '../src/host/local-agents/jsonrpc.js'

const user = (id, text) => ({ role: 'user', id, source: { kind: 'user' }, content: [{ type: 'text', text }] })
const result = (id, callId, decision = 'allow') => ({
  role: 'tool', id, toolCallId: callId, source: { kind: 'tool', callId },
  content: [{ type: 'text', text: JSON.stringify({ decision }) }],
})

function fixture(t) {
  const queue = new EventQueue()
  const records = new Map()
  const answers = []
  const prompts = []
  const ask = id => queue.push({
    type: 'permission', id, action: 'Synthetic action', changes: true,
    options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'reject' }],
    reply(option) {
      answers.push([id, option])
      if (id === 'first') ask('second')
    },
  })
  const adapter = new LocalAgentAdapter({
    customAgents: () => [{ id: 'fixture', name: 'Synthetic', command: 'fixture' }],
    spawnEngine: () => ({
      open: async () => ({ acpSessionId: 'child', next: () => queue.next() }),
      prompt(session, blocks) {
        prompts.push(blocks.map(block => block.text).join(''))
        if (prompts.length === 1) ask('first')
        else {
          queue.push({ type: 'text', text: 'Processed' })
          queue.push({ type: 'done', reason: 'stop' })
        }
      },
      close() {}, forget() {},
    }),
    record: key => records.get(key),
    saveRecord: (key, value) => records.set(key, value),
    presetFor: () => 'workspace-write',
    cwdFor: async () => process.cwd(),
    toolsFor: () => [],
  })
  adapter.ensureMcp = async () => undefined
  t.after(() => adapter.dispose())
  const messages = [user('u1', 'Original request')]
  const run = () => Array.fromAsync(adapter.stream({
    sessionId: 'host', provider: 'local-acp-fixture', model: 'default', messages: [...messages],
    schedulerAudience: 'human', schedulerLane: 'public', signal: AbortSignal.timeout(3000),
    nativeDelivery: {
      turn: 1, admittedIds: messages.filter(m => m.source.kind === 'user').map(m => m.id).reverse(),
      prepare: async () => ({}), stage: async () => {},
    },
  }))
  const live = () => [...adapter.live.values()][0]
  return { messages, run, queue, answers, prompts, live }
}

async function insertDuringSecondApproval(t) {
  const f = fixture(t)
  const first = await f.run()
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  f.messages.push(result('r1', 'first'))
  const second = await f.run()
  assert.equal(second.at(-1).reason.kind, 'tool-calls')
  f.messages.push(user('u2', 'Inserted request'))
  f.live().engineSession.running = true
  f.queue.push({ type: 'done', reason: 'stop' })
  return f
}

test('an inserted user message retains the second approval receipt and never repeats the first input', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.push(result('r2', 'second'), { ...user('ctx', 'Runtime note'), source: { kind: 'runtime-context' } })
  const final = await f.run()
  assert.equal(final.at(-1).reason.kind, 'stop')
  assert.deepEqual(f.answers, [['first', 'once'], ['second', 'once']])
  assert.equal(f.live().pending.size, 0)
  assert.equal(f.prompts.length, 2)
  assert.equal(f.prompts[1], 'Runtime note\n\nInserted request')
})

test('a denial still rejects and requires a host journal', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.push(result('r2', 'second', 'deny'))
  await assert.rejects(f.run(), { code: 'NATIVE_PERMISSION_RECEIPT_UNAVAILABLE' })
  assert.deepEqual(f.answers, [['first', 'once'], ['second', 'reject']])
})

test('free text in a matching receipt cannot grant the permission', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.push({ ...result('r2', 'second'), content: [{ type: 'text', text: 'yes, allow it' }] })
  await f.run()
  assert.deepEqual(f.answers, [['first', 'once'], ['second', null]])
})

test('a steer cannot stand in for an absent approval receipt', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  await assert.rejects(f.run(), { code: 'NATIVE_DONE_WITH_PENDING_CALLS' })
  assert.deepEqual(f.answers, [['first', 'once']])
  assert.ok(f.live().pending.has('second'))
  assert.equal(f.live().queue.length, 1)
  assert.equal(f.prompts.length, 1)
})

test('an old matching result and a new unrelated result cannot clear the pending approval', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.splice(1, 0, result('stale', 'second'))
  f.messages.push(result('r2', 'other'))
  await assert.rejects(f.run(), { code: 'NATIVE_DONE_WITH_PENDING_CALLS' })
  assert.deepEqual(f.answers, [['first', 'once']])
  assert.ok(f.live().pending.has('second'))
  assert.equal(f.prompts.length, 1)
})

test('a missing delivery cursor cannot authorize a matching receipt', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.splice(1, 1)
  f.messages.push(result('r2', 'second'))
  await assert.rejects(f.run(), { code: 'NATIVE_DONE_WITH_PENDING_CALLS' })
  assert.deepEqual(f.answers, [['first', 'once']])
  assert.ok(f.live().pending.has('second'))
})

test('a receipt before the inserted message is still consumed once', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.splice(-1, 0, result('r2', 'second'))
  const final = await f.run()
  assert.equal(final.at(-1).reason.kind, 'stop')
  assert.deepEqual(f.answers, [['first', 'once'], ['second', 'once']])
  assert.deepEqual(f.prompts.slice(1), ['Inserted request'])
})

test('an error receipt cannot grant the request', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.push({ ...result('r2', 'second'), isError: true })
  await f.run()
  assert.deepEqual(f.answers, [['first', 'once'], ['second', null]])
})

test('two separately admitted messages keep their order', { timeout: 5000 }, async t => {
  const f = await insertDuringSecondApproval(t)
  f.messages.push(user('u3', 'Third request'), result('r2', 'second'))
  await f.run()
  assert.deepEqual(f.answers, [['first', 'once'], ['second', 'once']])
  assert.equal(f.prompts.slice(1).join('\n').replace(/\n+/g, ' '), 'Inserted request Third request')
})
