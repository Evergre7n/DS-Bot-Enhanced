import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { historyEntry, install } from '../src/host/parts.js'

const sessionId = 'native-chat'
const block = text => ({ type: 'text', text })
const human = { kind: 'user', rpcId: 'user-rpc' }
const restart = { kind: 'bot', form: 'relay', role: 'resume', resumed: true, audience: 'user', exchangeId: 'resume:native-chat:1' }
const continuation = {
  kind: 'dsbot-continuation', version: 1, sessionId, lane: 'public', sourceClass: 'user',
  originTurn: 2, previousTurn: 2, routing: { originTurn: 2, info: restart },
}

function fixture() {
  const events = []
  const listeners = new Map()
  const session = {
    id: sessionId, get seq() { return events.length },
    snapshotEvents: (start = 0) => events.slice(start),
  }
  const rt = {
    config: { timeZone: 'UTC' }, state: {},
    chatOwners: new Map([[sessionId, 'main']]), groupOwners: new Map(), taskOwners: new Map(),
    ctx: {
      on: (name, fn) => listeners.set(name, fn),
      effect() {},
      get: name => name === 'sessions' ? new Map([[sessionId, session]]) : undefined,
      sessionController: {
        page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
      },
    },
  }
  install(rt)
  function event(type, data) {
    const row = { type, data, seq: events.length, time: 1000 + events.length }
    events.push(row)
    listeners.get('session/event')?.(session, row)
    return row
  }
  function input(turn, source, content = [block('input')]) {
    event('turn/start', { turn })
    event('user/message', { id: 'input-' + turn, source, content })
  }
  const answer = (turn, ...content) => event('assistant/message', { turn, message: { content } })
  const texts = items => items.filter(item => item.kind === 'bot').map(item => item.text)
  return { rt, session, events, event, input, answer, texts }
}

test('native restart and its same-session continuation hide a pure control receipt on live and saved projections', () => {
  const { rt, session, events, event, input, answer, texts } = fixture()
  input(1, human)
  answer(1, block('An earlier visible result'))
  event('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  input(2, restart)
  event('user/message', { source: { kind: 'time-context', form: 'snapshot' } })
  event('user/message', { source: { kind: 'skill-catalog', form: 'catalog' } })
  event('developer/message', { turn: 2, content: [] })
  const resumePass = answer(2, { type: 'reasoning', text: '▸ 已核对' }, block(' [PA'), block('SS] '))
  event('turn/end', { turn: 2, reason: { kind: 'yielded', continuationId: 'input-3' } })
  input(3, continuation)
  const continuationPass = answer(3, block('[PASS]'))

  assert.deepEqual(texts(rt.displayItems(sessionId, [resumePass], session)), [])
  assert.deepEqual(texts(rt.displayItems(sessionId, [continuationPass], session)), [])
  assert.deepEqual(texts(rt.displayItems(sessionId, events)), ['An earlier visible result'])
  const full = rt.displayItems(sessionId, events, undefined, undefined, { fullBotChat: true })
  assert.deepEqual(texts(full), ['An earlier visible result'])
  assert.equal(full.find(item => item.kind === 'steps')?.tools[0].line, '已核对')
  assert.equal(historyEntry(continuationPass, false).text, '[PASS]')
})

test('a literal user message and substantive or mixed assistant replies keep their text', () => {
  const { rt, session, events, event, input, answer, texts } = fixture()
  const image = { type: 'image', attachment: { attachmentId: 'image-1', mime: 'image/png', name: 'image.png' } }
  input(1, human, [block('[PASS]'), image])
  answer(1, block('[PASS]'))
  input(2, restart)
  answer(2, block('[PASS]'), block('恢复完成，结果已写入。'))
  input(3, { ...restart, exchangeId: 'resume:other-chat:1' })
  answer(3, block('[PASS]'))
  input(4, restart)
  event('user/message', { id: 'steer-4', source: human, content: [block('请原样输出 [PASS]')] })
  answer(4, block('[PASS]'))
  input(5, restart)
  const tool = { type: 'tool-call', toolCallId: 'call-1', toolName: 'read_file' }
  answer(5, block('[PASS]'), tool)
  input(6, restart)
  answer(6, block('[PASS]'), image)

  for (const options of [{}, { fullBotChat: true }]) {
    const rows = rt.displayItems(sessionId, events, session, undefined, options)
    assert.deepEqual(texts(rows), ['[PASS]', '[PASS]', '恢复完成，结果已写入。', '[PASS]', '[PASS]', '[PASS]', '[PASS]'])
    assert.equal(rows.find(item => item.kind === 'user').text, '[PASS]')
    assert.equal(rows.find(item => item.kind === 'user').imageRefs[0].attachmentId, 'image-1')
  }
})

test('chat list tail keeps its last visible preview through a control receipt and advances for a real reply', async () => {
  const { rt, input, answer } = fixture()
  input(1, human)
  answer(1, block('Earlier visible preview'))
  input(2, restart)
  answer(2, block('[PASS]'))
  assert.equal(rt.chatTail(sessionId), undefined)
  await setImmediate()
  assert.equal(rt.chatTail(sessionId)?.preview, 'Earlier visible preview')
  answer(2, block('A real recovery reply'))
  assert.equal(rt.chatTail(sessionId)?.preview, 'A real recovery reply')
  answer(2, block('[PASS]'))
  assert.equal(rt.chatTail(sessionId)?.preview, 'A real recovery reply')
})

test('a direct turn keeps its original record and puts a standalone receipt in the full chat notes', async () => {
  const { rt, session, events, input, answer, texts } = fixture()
  input(1, human)
  const body = '核'.repeat(374)
  const first = answer(1, block(body), {type:'tool-call',toolCallId:'a',toolName:'read'})
  const ack = answer(1, {type:'reasoning',text:'▸ Done'}, block(' [PASS]\n'))
  const snapshot = structuredClone(events)
  const all = () => rt.displayItems(sessionId,events,session,undefined,{fullBotChat:true})
  assert.deepEqual(texts(all()),[body,' [PASS]\n'])
  assert.deepEqual(all().flatMap(row=>row.notes??[]).map(n=>n.text),['[PASS]'])
  assert.deepEqual(events,snapshot)
  assert.equal(rt.chatTail(sessionId),undefined)
  await setImmediate()
  assert.equal(rt.chatTail(sessionId)?.preview,body)
  answer(1, block('[PASS]'))
  assert.equal(rt.chatTail(sessionId)?.lastAt,first.time)
  const literal = 'Result [PASS] in code'
  answer(1, block(literal))
  assert.equal(rt.chatTail(sessionId)?.preview,literal)
  assert.equal(all().filter(row=>row.seq===ack.seq).flatMap(row=>row.notes??[]).length,1)
  assert.deepEqual(texts(all()),[body,' [PASS]\n','[PASS]',literal])
})
