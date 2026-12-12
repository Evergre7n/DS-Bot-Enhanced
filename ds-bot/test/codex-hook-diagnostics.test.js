import assert from 'node:assert/strict'
import test from 'node:test'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { toLlmError } from '../src/host/local-agents/adapter.js'

const registered = { sourcePath: 'private-source', displayOrder: 1 }
const timeout = '宪法门闩校验失败，保持关闭 [SCOPE_HEADERS_TIMEOUT]。'

function fixture() {
  const engine = new CodexEngine('local-codex-cli', {}, {})
  const thread = engine.threadFor('unit')
  const events = []
  const identity = { threadId: 'thread', turnId: 'current' }
  Object.assign(thread, identity, {
    projectStop: { ...registered, prompt: registered, preTool: registered },
    push: event => events.push(event),
    turnStatus: 'inProgress',
  })
  engine.cancel = () => {}
  function hook(eventName, status, text, overrides = {}, turnId = identity.turnId) {
    const run = { ...registered, eventName, status, id: 'notice', entries: [{ text }], ...overrides }
    engine.onNotice('hook/completed', { ...identity, turnId, run })
  }
  function finish(items = []) {
    engine.onNotice('turn/completed', { ...identity, turn: { id: 'current', status: 'completed', items } })
    return events
  }
  return { hook, finish }
}

function failure(f, code, items) {
  const events = f.finish(items)
  assert.deepEqual(events.map(e => e.type), ['error'])
  const e = toLlmError(events[0].error, { spec: { kind: 'codex' } })
  assert.equal(e.code, code)
  assert.doesNotMatch(e.message, /private-source|sensitive-text|unapproved|raw-path/)
  return e.message
}

const draft = { type: 'agentMessage', id: 'a', text: 'sensitive-text' }
for (const status of ['blocked', 'failed', 'stopped']) {
  test('Codex preserves registered prompt hook status ' + status + ' without emitting the draft', () => {
    const f = fixture()
    f.hook('userPromptSubmit', status, 'sensitive-text')
    const message = failure(f, 'LOCAL_AGENT_PROMPT_HOOK_REJECTED', [draft])
    assert.ok(message.endsWith('[hook=' + status + ']'))
  })
}

test('only a fixed gate classification survives the adapter', () => {
  const f = fixture()
  f.hook('userPromptSubmit', 'stopped', timeout)
  assert.match(failure(f, 'LOCAL_AGENT_PROMPT_HOOK_REJECTED'), /\[hook=stopped gate=SCOPE_HEADERS_TIMEOUT\]$/)
})

test('unknown fields and partial matches cannot introduce a diagnostic or raw details', () => {
  for (const text of [timeout + ' raw-path', 'sensitive-text ' + timeout, timeout.replace('SCOPE_HEADERS_TIMEOUT', 'unapproved'), null, {}]) {
    const f = fixture()
    f.hook('userPromptSubmit', 'failed', text)
    assert.doesNotMatch(failure(f, 'LOCAL_AGENT_PROMPT_HOOK_REJECTED'), /gate=/)
  }
})

test('registered Stop failure carries only the fixed classification', () => {
  const f = fixture()
  f.hook('stop', 'failed', timeout.replace('SCOPE_HEADERS_TIMEOUT', 'STATE_LOCK'))
  assert.match(failure(f, 'LOCAL_AGENT_STOP_HOOK_REJECTED', [draft]), /\[hook=failed gate=STATE_LOCK\]$/)
})

test('a registered pre-tool refusal retains the exact refusal outcome with and without a later unrelated receipt', () => {
  for (const done of [false, true]) {
    const f = fixture()
    f.hook('preToolUse', 'blocked', timeout)
    const code = done ? 'LOCAL_AGENT_PROJECT_TOOL_RECOVERY_UNVERIFIED' : 'LOCAL_AGENT_PROJECT_TOOL_DENIED'
    const items = done ? [{ type: 'commandExecution', id: 'different', status: 'completed', exitCode: 0 }] : []
    assert.match(failure(f, code, items), /\[hook=blocked gate=SCOPE_HEADERS_TIMEOUT\]$/)
  }
})

test('a different source, display order or turn never marks this prompt as rejected', () => {
  const f = fixture()
  f.hook('userPromptSubmit', 'failed', timeout, { sourcePath: 'different' })
  f.hook('userPromptSubmit', 'blocked', timeout, { displayOrder: 2 })
  f.hook('userPromptSubmit', 'stopped', timeout, {}, 'prior')
  f.hook('userPromptSubmit', 'completed', timeout)
  assert.deepEqual(f.finish([draft]).map(e => e.type), ['text', 'done'])
})
