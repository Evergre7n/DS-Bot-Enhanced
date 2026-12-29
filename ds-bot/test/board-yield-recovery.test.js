import assert from 'node:assert/strict'
import { test } from 'node:test'
import { disposed, scenario, yielded } from './board-yield-fixture.js'

for (const hops of [1,2]) test('yield recovery: resume the registered request once across ' + hops + ' yield(s)', async t => {
  const { card, read, accept, end, start, next, receive, admit, store } = await scenario(t,hops)
  assert.equal((await read()).status,'doing')
  assert.ok((await accept()).includes(card.id))
  const after = await read()
  assert.equal(after.runs.length,1)
  assert.equal(after.runs[0].runId,card.runs[0].runId)
  assert.equal(after.runs[0].recovery.turn,13 + hops)
  assert.equal(after.runs[0].recovery.messageId,next.id)
  assert.equal(after.events.filter(e => e.action === 'register').length,1)
  assert.equal(after.events.filter(e => e.action === 'resume').length,1)
  end(13 + hops,disposed())
  await store.settled()
  assert.equal((await read()).status,'blocked')
  start(14 + hops)
  const duplicate = { ...next, id:'again' }
  receive(duplicate)
  await assert.rejects(admit(duplicate),/replay/i)
  assert.equal((await read()).runs[0].recovery.turn,13 + hops)
  assert.equal((await store.list({ user:true })).length,1)
})

test('yield recovery: a recorded interruption also binds to the original request', async t => {
  const { accept, read, card } = await scenario(t,1,{ kind:'interrupted' })
  assert.ok((await accept()).includes(card.id))
  assert.equal((await read()).runs[0].recovery.turn,14)
})

const rejected = {
  'a different original message with the same request': o => {
    o.events.unshift({ type:'user/message', data:{ ...o.original, id:'first-copy' } })
  },
  'another recipient in the restart turn': o => {
    o.receive({ ...o.next, id:'noise', source:{ kind:'schedule' } })
  },
  'current restart reuses a continuation id': o => { o.next.id = o.chain[1].arrival.data.id },
  'changed sender chat on restart': o => { o.next.source.senderChatSessionId = 'foreign' },
  'ambiguous sender chat on the continuation': o => { o.chain[1].source.routing.info.senderChatSessionId = 'foreign' },
  'untrusted recovery role': o => { o.next.role = 'assistant' },
  'missing continuation sequence': o => { delete o.chain[1].arrival.seq },
  'missing terminal time': o => { delete o.chain[1].exit.time },
  'first yield before registration': o => {
    for (const event of o.events) {
      event.time = o.card.runs[0].at - 1
      if (event === o.firstEnd) break
    }
  },
  'cancel control': o => o.store.act({ user:true },{ id:o.card.id, action:'cancel' }),
  'already resumed by owner': async o => {
    await o.store.act({ botId:'lead' },{ id:o.card.id, action:'block', reason:'Paused' })
    await o.store.act({ botId:'lead' },{ id:o.card.id, action:'resume' })
  },
  'duplicate original before registration': o => {
    o.events.unshift({ type:'user/message', data:o.original })
  },
  'yield id used before registration': o => {
    o.events.unshift({ type:'user/message', data:o.chain[0].arrival.data })
  },
  'repeated origin after current boundary': o => {
    o.events.push({ type:'turn/start', data:{ turn:11 } },{ type:'user/message', data:o.original },
      { type:'turn/end', data:{ turn:11, reason:disposed() } })
  },
  'a second request in the continuation turn': o => {
    o.events.splice(o.events.indexOf(o.chain[1].arrival),0,{ ...o.other, data:{ ...o.other.data, id:'another' } })
    o.events.forEach((event,seq) => { event.seq = seq; event.time = o.current.time })
  },
  'a previous host recovery attempt': o => {
    o.receive(o.next)
    o.end(o.current.data.turn,{ kind:'error', error:{ message:'Task replay prevented' } })
    o.start(o.current.data.turn + 1)
    o.next = { ...o.next, id:'second' }
    o.accept = () => { o.receive(o.next); return o.admit(o.next) }
  },
  'no live restart event': o => { o.accept = () => o.admit(o.next) },
  'ordinary replay': o => { delete o.next.source.resumed },
  'deferred delivery': o => { delete o.next.source.resumed; o.next.source.deferred = true },
  'retried request': o => { o.next.source.retried = true },
  'different issuer': o => { o.next.source.senderSessionId = 'other' },
  'different sender part': o => { o.next.source.senderPart = 'other' },
  'cancelled exchange': o => { o.rt.state.canceledDirectReplies = { work:true } },
  'changed session': o => { o.rt.chatOf = () => 'other' },
  'changed original id': o => { o.original.id = 'other' },
  'changed original request': o => { o.original.source.exchangeId = 'stale' },
  'changed original issuer': o => { o.original.source.senderSessionId = 'stale' },
  'duplicate original input': o => { o.other.data.id = o.original.id },
  'wrong continuation id': o => { o.chain[0].arrival.data.id = 'forged' },
  'reused continuation id': o => { o.other.data.id = o.chain[0].arrival.data.id },
  'duplicate yield target': o => { o.otherEnd.data.reason = yielded(o.chain[0].arrival.data.id) },
  'duplicate continuation': o => { o.other.data = o.chain[0].arrival.data },
  'missing first yield id': o => { delete o.firstEnd.data.reason.continuationId },
  'stale origin': o => { o.chain[0].source.originTurn = 12 },
  'stale routing origin': o => { o.chain[0].source.routing.originTurn = 12 },
  'previous turn skipped': o => { o.chain[1].source.previousTurn = 11 },
  'wrong session': o => { o.chain[0].source.sessionId = 'foreign' },
  'wrong lane': o => { o.chain[0].source.lane = 'exchange:other' },
  'wrong version': o => { o.chain[0].source.version = 2 },
  'wrong routing kind': o => { o.chain[0].source.routing.info.kind = 'user' },
  'wrong routing role': o => { o.chain[0].source.routing.info.role = 'reply' },
  'wrong routing request': o => { o.chain[1].source.routing.info.exchangeId = 'other' },
  'wrong routing issuer': o => { o.chain[0].source.routing.info.senderSessionId = 'other' },
  'wrong routing part': o => { o.chain[0].source.routing.info.senderPart = 'other' },
  'missing routing': o => { delete o.chain[0].source.routing },
  'manual stop': o => { o.chain[1].exit.data.reason = { kind:'aborted', reason:{ kind:'user' } } },
  'error': o => { o.chain[1].exit.data.reason = { kind:'error' } },
  'completed': o => { o.chain[1].exit.data.reason = { kind:'completed' } },
  'missing terminal': o => { o.chain[1].exit.type = 'unrelated' },
  'wrong end turn': o => { o.chain[1].exit.data.turn = 13 },
  'terminal after current turn': o => { o.events.push(...o.events.splice(o.events.indexOf(o.chain[1].exit),1)) },
  'missing current boundary': o => { o.current.type = 'unrelated' },
  'duplicate end': o => { o.events.splice(-1,0,o.chain[1].exit) },
  'nonmonotonic seq': o => { o.chain[1].exit.seq = o.chain[1].arrival.seq },
  'clock regression': o => { o.chain[0].exit.time = o.chain[0].arrival.time - 1 },
  'pause': o => o.store.act({ user:true },{ id:o.card.id, action:'pause' }),
  'owner block': o => o.store.act({ botId:'lead' },{ id:o.card.id, action:'block', reason:'Awaiting approval' }),
  'submitted without call receipt': o => o.store.act({ botId:'lead' },
    { id:o.card.id, sessionId:'s', action:'submit', summary:'Checked', evidence:['message:proof'] }),
}
for (const [name, change] of Object.entries(rejected)) test('yield recovery: reject ' + name, async t => {
  const o = await scenario(t,2)
  await change(o)
  const before = await o.read()
  await assert.rejects(o.accept(),/Task board/u)
  assert.deepEqual(await o.read(),before)
  assert.equal((await o.store.list({ user:true })).length,1)
})
