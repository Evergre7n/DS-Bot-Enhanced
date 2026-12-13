import assert from 'node:assert/strict'
import { test } from 'node:test'
import { previewOf, publicTurnContent, quietPeerPass } from '../src/client/text.js'

const id = 'session-owner'
const roster = { byId: { [id]: { id: 'bot' } }, roomsById: {}, exchangeTurns: {} }
const resume = {
  kind: 'bot', role: 'resume', resumed: true, audience: 'user',
  exchangeId: 'resume:' + id + ':15',
}
const step = (blocks, status = 'settled') => ({
  turn: 17, seq: 88, status,
  blocks: blocks.map(text => ({ kind: 'text', text })),
})
const input = (source, seq = 80) => ({ source, seq })
const quiet = (source, texts, status) => quietPeerPass([input(source)], step(texts, status), roster, id)
const projection = (response, status) => ({
  byId: { [id]: { projectionValues: { turnOutline: [
    { turn: 14, seq: 60, response: 'Previous answer' },
    { turn: 17, seq: 88, response, status },
  ] } } },
})
const chat = (source, blocks) => ({
  nodes: { turnDataSource: (_, kind) => ({
    getSnapshot: () => kind === 'turn-trigger' ? [input(source)] : kind === 'assistant-step' ? [step(blocks)] : [],
  }) },
})

test('restart acknowledgments stay silent in a live or replayed own chat', () => {
  assert.equal(quiet(resume, [' [PASS]\n']), true)
  assert.equal(quiet(resume, ['[PA', 'SS]']), true)
  for (const text of ['[', '[P', '[PA', '[PAS', '[PASS', '[PASS]']) {
    assert.equal(quiet(resume, [text], 'running'), true)
  }
  const next = { kind: 'dsbot-continuation', version: 1, sessionId: id, routing: { info: resume } }
  assert.equal(quiet(next, ['[PASS]']), true)
  assert.equal(quiet({ ...next, sessionId: 'other' }, ['[PASS]']), false)
  assert.equal(quiet({ ...resume, exchangeId: 'resume:other:15' }, ['[PASS]']), false)
  assert.equal(quiet({ ...resume, exchangeId: 'resume:' + id + ':17' }, ['[PASS]']), false)
  assert.equal(quietPeerPass([input(resume), input({ kind: 'user' }, 84)], step(['[PASS]']), roster, id), false)
  assert.equal(quietPeerPass([input(resume), input({ kind: 'user' }, 91)], step(['[PASS]']), roster, id), true)
})

test('the marker does not hide a real answer or a human request', () => {
  for (const text of ['[P', '[PASS] a result', 'Use [PASS]', '`[PASS]`', 'PASS', '[PASSING]']) {
    assert.equal(quiet(resume, [text]), false)
  }
  assert.equal(quiet(resume, ['[PASS]', 'an answer']), false)
  assert.equal(quiet({ kind: 'user' }, ['[PASS]']), false)
  assert.equal(quiet({ kind: 'bot', role: 'reply', senderSessionId: 'peer' }, ['[PASS]']), true)
  assert.equal(publicTurnContent(chat(resume, ['[PASS]']), 17, roster, id).response, '')
  assert.equal(publicTurnContent(chat(resume, ['a real result']), 17, roster, id).response, 'a real result')
})

test('an unloaded restart outline falls back to a previous answer or report', () => {
  const outline = projection('[PASS]')
  assert.equal(previewOf(outline, id), 'Previous answer')
  assert.equal(previewOf(outline, id, [], [{ seq: 75, message: 'A report' }]), 'A report')
  assert.equal(previewOf(projection(' [PA', 'running'), id), 'Previous answer')
  assert.equal(previewOf(projection('[PASS] accepted'), id), '[PASS] accepted')
  assert.equal(previewOf(projection(), id, [], [], () => ({ prompt: '[PASS]' })), '[PASS]')
  assert.equal(previewOf(projection('[PASS]'), id, [], [], () => ({ response: '[PASS]' })), '[PASS]')
})
