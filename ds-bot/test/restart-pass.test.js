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

import { backgroundReceiptGuard, INVALID_BACKGROUND_RECEIPT, invalidBackgroundReceipt } from '../src/shared/runaway-turn-guard.js'
import { resolveStrandedColleagueReply } from '../src/host/turns.js'
import { substantivePeerReply } from '../src/host/peer-audience.js'
import { matchesConclusion } from '../src/host/board-evidence.js'

const noise = '[PASS]qc ' + 'synthetic receipt '.repeat(6) + '[PASS]'
const receipt = { kind: 'bot', role: 'reply', senderSessionId: 'sender' }

test('malformed quiet acknowledgments cannot route themselves or verify a task', () => {
  const selfBot = { id: 'receiver', name: 'Receiver' }
  const bots = { sender: { id: 'sender', name: 'Sender' }, receiver: selfBot }
  const args = { selfBot, bots, info: receipt, peerReceiptQuiet: true, originalReplyText: '请确认？' }
  assert.equal(resolveStrandedColleagueReply({ ...args, text: '1. Verified the original result against file one and the logged delivery receipt.' }).targetBot.id, 'sender')
  for (const text of [noise, INVALID_BACKGROUND_RECEIPT]) {
    assert.equal(resolveStrandedColleagueReply({ ...args, text }), undefined)
    assert.equal(substantivePeerReply(text), false)
    assert.equal(matchesConclusion({ summary: text }, text), false)
    assert.equal(quiet(receipt, [text]), true)
    assert.equal(quiet({ kind: 'user' }, [text]), false)
  }
  assert.equal(quiet(receipt, ['[PASS]qc', ' synthetic receipt [PASS]']), true)
  for (const normal of ['[PASS]', '[PASS] a result', 'Use [PASS]', '[PASS]qc', '[PASS]qc summary', 'Note ' + noise]) {
    assert.equal(invalidBackgroundReceipt(normal), false)
  }
})

test('native background receipts are checked across every split before streaming or settlement', () => {
  const create = (source, handed = 'real', nativeAntigravity = true) =>
    backgroundReceiptGuard({ handed, spec: { nativeAntigravity } }, { messages: [{ id: 'real', role: 'user', source }] })
  for (const source of [receipt, { kind: 'schedule' }]) {
    for (let i = 0; i <= noise.length; i++) {
      const guard = create(source)
      assert.equal(guard.push(noise.slice(0,i)) + guard.push(noise.slice(i)), '')
      assert.equal(guard.flush(), INVALID_BACKGROUND_RECEIPT)
      assert.equal(guard.flush(), '')
      assert.equal(guard.push('Real answer') + guard.flush(), 'Real answer')
    }
  }
  for (const guard of [create({ kind:'user' }), create({ ...receipt, audience:'user' }), create(receipt,'wrong'), create(receipt,'real',false)]) {
    assert.equal(guard.push(noise) + guard.flush(), noise)
  }
  for (const normal of ['[PASS] a result', '[PASS]', 'Code [PASS]qc note [PASS]', '[PASS]qc valid detail', '[PASS]qc sample [PASS] ok']) {
    const guard = create(receipt)
    assert.equal([...normal].map(c => guard.push(c)).join('') + guard.flush(), normal)
  }
  const guard = create(receipt)
  assert.equal(guard.push('[PASS]qc ' + 'x'.repeat(5000)) + guard.push('hidden'), '')
  assert.equal(guard.flush(), INVALID_BACKGROUND_RECEIPT)
})

test('old automatic notices are sanitized only for model input with the original inbox retained', async () => {
  const { projectBackgroundReceipts } = await import('../src/shared/runaway-turn-guard.js')
  const message = { id:'original', role:'user', source:{ ...receipt, autoRoutedNote:true },
    content:[{ type:'text', text:'Header\n' + noise }] }
  const original = structuredClone(message)
  const list = [message]
  const [projected] = projectBackgroundReceipts(list)
  assert.deepEqual(message, original)
  assert.equal(projected.id, message.id)
  assert.equal(projected.source, message.source)
  assert.ok(projected.content[0].text.startsWith('Header\n[Host notice:'))
  assert.ok(!projected.content[0].text.includes(noise))
  for (const source of [receipt, { kind:'user' }, { ...message.source, audience:'user' }]) {
    const items = [{ ...message, source }]
    assert.equal(projectBackgroundReceipts(items), items)
  }
})

test('receipt detection keeps a partial marker across the whitespace budget', () => {
  for (const n of [4088,4090,4096,4097,10000]) {
    for (const answer of [noise,'[PASS] a real result','[PASS]qc example only']) {
      const raw = ' '.repeat(n) + answer
      for (const at of [0,n-2,n,n+1,n+7,n+8,n+9,raw.length]) {
        const guard = backgroundReceiptGuard({ handed:'x', spec:{ nativeAntigravity:true } },
          { messages:[{ id:'x', role:'user', source:receipt }] })
        const streamed = guard.push(raw.slice(0,at)) + guard.push(raw.slice(at))
        if (answer === noise) assert.equal(streamed.trim(), '')
        const text = streamed + guard.flush()
        if (answer === noise) assert.equal(text.trim(), INVALID_BACKGROUND_RECEIPT)
        else assert.equal(text, raw)
      }
    }
  }
})
