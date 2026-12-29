import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { install } from '../src/host/turns.js'

const disposed = { kind: 'aborted', reason: { kind: 'disposed' } }
const completed = { kind: 'completed' }
const request = { kind: 'bot', role: 'request', exchangeId: 'ex', senderSessionId: 'a', senderName: 'Sender' }

async function runRetry(h, id = 'b') {
  const bot = h.state.bots[id]
  const pending = bot.upstreamRetry
  const offset = h.deliveries.length
  await h.rt.resumeBot(bot)
  assert.equal(h.deliveries.length, offset + 1)
  const next = h.deliveries.pop()
  assert.equal(next.role, 'continue')
  assert.equal(next.toId, id)
  assert.equal(next.sessionId, id)
  assert.equal(next.audience, undefined)
  assert.equal(next.exchangeId, pending.probeExchangeId)
  assert.ok(next.exchangeId)
  assert.equal(pending.probing, true)
  return { kind:'bot', form:'relay', role:next.role, exchangeId:next.exchangeId }
}

function fixture(provider = 'local-acp-agent-zcode1', owned = true, effect = () => {}) {
  const events = new EventEmitter()
  const deliveries = []
  const closed = []
  const warnings = []
  const state = {
    bots: { a: { id: 'a', name: 'Sender' }, b: { id: 'b', name: 'Worker' } },
    works: owned ? { ex: { from: 'a', to: 'b', open: [], results: [] } } : {},
    exchangeTurns: {}, questions: {}, views: {},
  }
  const chatOwners = new Map([['a', 'a'], ['b', 'b']])
  const rt = {
    ctx: { effect, on: events.on.bind(events) }, state, chatOwners,
    groupOwners: new Map(), pastOwners: new Map(), taskOwners: new Map(),
    botOf: id => state.bots[id], selfOf: id => chatOwners.get(id),
    chatOf: id => state.bots[id]?.id, isBotSession: id => chatOwners.has(id), roomOf: () => undefined,
    save: async () => {}, load: async () => {}, warn: x => warnings.push(x),
    releaseKickoff: async () => false, noteFailure() {}, switchJobs: () => [], userWrote() {}, userAnswered() {},
    workOf: src => src?.work ?? (src?.role === 'request' ? src.exchangeId : undefined),
    ownsWork: (bot, key) => state.works[key]?.to === bot,
    workAsker: key => key === 'ex' ? request : undefined,
    waitsWork: () => false, answerText: (_work, text) => text,
    closeWork(key) { closed.push(key); delete state.works[key] },
    dropWork(key) { delete state.works[key] },
    deliver: async msg => { deliveries.push(msg); return msg.exchangeId ?? 'receipt' },
    resolveAgent: async () => undefined,
  }
  install(rt)
  let seq = 0
  const session = { id: 'b', snapshotEvents: () => [], requestHeader: () => ({ config: { provider, model: 'mock' } }) }
  const emit = (type, data) => events.emit('session/event', session, { type, seq: ++seq, data, time: Date.now() })
  const message = source => emit('user/message', { source, content: [{ type: 'text', text: 'Collect the report' }] })
  const run = (turn, source, reason, text = 'unsubmitted partial result') => {
    emit('turn/start', { turn })
    message(source)
    emit('assistant/message', { message: { content: [{ type: 'text', text }] } })
    emit('turn/end', { turn, reason })
  }
  return { state, rt, run, emit, message, deliveries, closed, warnings }
}

for (const provider of ['local-acp-agent-zcode1', 'local-acp-agent-minimax1', 'local-antigravity', 'local-codex-cli', 'mock']) {
  test('host disposal leaves one reply for the resumed exchange on ' + provider, () => {
    const h = fixture(provider)
    h.run(7, request, disposed)
    assert.equal(h.deliveries.length, 0)
    assert.deepEqual(h.closed, [])
    assert.ok(h.state.works.ex)
    h.run(8, { ...request, resumed: true }, completed, 'verified result')
    assert.equal(h.deliveries.length, 1)
    assert.equal(h.deliveries[0].replyTo, 'ex')
    assert.equal(h.deliveries[0].text, 'verified result')
    assert.deepEqual(h.closed, ['ex'])
  })
}

test('standalone peer request survives repeated disposal without a false receipt', () => {
  const h = fixture('mock', false)
  const src = { ...request, peerRequest: true }
  h.run(1, src, disposed)
  h.run(2, { ...src, resumed: true }, disposed)
  assert.equal(h.deliveries.length, 0)
  h.run(3, { ...src, resumed: true }, completed, 'authoritative result')
  assert.deepEqual(h.deliveries.map(x => x.text), ['authoritative result'])
})

for (const reason of [{ kind: 'user' }, { kind: 'hook', reason: 'ds-bot/stopped' }, { kind: 'other' }]) {
  test('an explicit abort still releases the sender once for ' + reason.kind, () => {
    const h = fixture()
    h.run(1, request, { kind: 'aborted', reason })
    assert.equal(h.deliveries.length, 1)
    assert.match(h.deliveries[0].text, /was stopped before it completed/)
    assert.doesNotMatch(h.deliveries[0].text, /unsubmitted/)
    assert.deepEqual(h.closed, ['ex'])
  })
}

test('a disposed work continuation cannot close its parent', () => {
  const h = fixture()
  h.run(1, { ...request, role: 'reply', exchangeId: 'response', replyTo: 'child', work: 'ex' }, disposed)
  assert.deepEqual(h.closed, [])
  assert.ok(h.state.works.ex)
  assert.equal(h.deliveries.length, 0)
})

test('the internal retry retains its pending sender across disposal', async () => {
  const h = fixture()
  h.run(1, request, transient)
  h.run(2, await runRetry(h), disposed)
  assert.equal(h.deliveries.length, 0)
  assert.deepEqual(h.closed, [])
  assert.deepEqual(h.state.bots.b.upstreamRetry?.heldPeers, [request])
  h.run(3, { kind: 'bot', form: 'relay', role: 'resume', exchangeId: 'resume:b:2', resumed: true }, completed, 'final after recovery')
  assert.equal(h.state.bots.b.upstreamRetry, undefined)
  assert.deepEqual(h.deliveries.map(x => x.replyTo), ['ex'])
  assert.deepEqual(h.deliveries.map(x => x.text), ['final after recovery'])
})

test('an additional private input is deferred once with its own original exchange id', () => {
  const h = fixture()
  h.emit('turn/start', { turn: 21 })
  h.message(request)
  const second = { ...request, exchangeId: 'second', peerRequest: true, replyOptional: true }
  h.message(second)
  h.message(second)
  h.emit('turn/end', { turn: 21, reason: disposed })
  assert.deepEqual(h.closed, [])
  assert.deepEqual(h.deliveries.map(m => [m.fromId, m.toId, m.role, m.exchangeId, m.deferred, m.replyOptional]), [
    ['a', 'b', 'request', 'second', true, true],
  ])
})

test('user cancellation during an upstream hold notifies the waiting peer and clears the retry', async () => {
  const h = fixture()
  h.run(1, request, transient)
  h.run(2, await runRetry(h), transient)
  h.run(3, await runRetry(h), { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(h.state.bots.b.upstreamRetry, undefined)
  assert.deepEqual(h.deliveries.map(r => r.replyTo), ['ex'])
  assert.match(h.deliveries[0].text, /was stopped before it completed/)
})

test('an ordinary success remains a single reply when a disposal event is replayed', () => {
  const h = fixture()
  h.run(27, request, completed, 'verified answer')
  h.emit('turn/end', { turn: 27, reason: disposed })
  assert.deepEqual(h.deliveries.map(m => m.text), ['verified answer'])
  assert.deepEqual(h.closed, ['ex'])
})

const transient = {kind:'error',error:{code:'503',message:'no healthy upstream'}}
for(const next of [
  {kind:'user',rpcId:'private-followup'},
  {kind:'bot',role:'board',form:'relay',exchangeId:'board-other'},
  {kind:'schedule',scheduleInputId:'other-timer'},
  {kind:'bot',role:'request',senderSessionId:'c',senderName:'Separate',exchangeId:'second'},
  {kind:'bot',role:'reply',senderSessionId:'c',senderName:'Separate',exchangeId:'reply',replyTo:'other'},
]) test('held peer reply is never completed by an unrelated '+(next.role??next.kind)+' turn',()=>{
  const h=fixture()
  h.state.bots.c={id:'c',name:'Separate'}
  h.rt.chatOwners.set('c','c')
  h.run(1,request,transient)
  assert.deepEqual(h.deliveries,[])
  assert.equal(h.state.bots.b.upstreamRetry.heldPeers[0].exchangeId,'ex')
  h.run(2,next,completed,'SEPARATE SYNTHETIC RESULT')
  assert.equal(h.deliveries.some(item=>item.replyTo==='ex' && item.text.includes('SEPARATE SYNTHETIC RESULT')),false)
  assert.equal(h.closed.includes('ex'),false)
  assert.equal(h.state.bots.b.upstreamRetry?.heldPeers?.[0].exchangeId,'ex')
  if(next.role==='request') assert.deepEqual(h.deliveries.map(x=>x.replyTo),['second'])
})

for (const [label, change] of [
  ['different retry', src=>({...src, exchangeId:'another'})],
  ['manual user retry', src=>({...src, audience:'user'})],
  ['peer retry', src=>({...src, senderSessionId:'a'})],
  ['room retry', src=>({...src, roomId:'r'})],
  ['mismatched relay role', src=>({...src, role:'resume',resumed:true})],
  ['wrong input kind', src=>({...src, kind:'user'})],
]) test('reject held answer from '+label, async () => {
  const h=fixture()
  h.run(1,request,transient)
  const original=await runRetry(h)
  h.run(2,change(original),completed,'RESULT WITHOUT EXCLUSIVE OWNER')
  h.run(3,original,completed,'LATE FOLLOWUP AFTER INTERLEAVING')
  assert.equal(h.deliveries.length,0)
  assert.deepEqual(h.closed,[])
  assert.equal(h.state.bots.b.upstreamRetry.needsReview,true)
})

for(const extra of [
  {kind:'user'}, {kind:'schedule',scheduleInputId:'competing'},
  {kind:'bot',role:'request',exchangeId:'ex2',senderSessionId:'a'},
  {kind:'bot',role:'reply',exchangeId:'ex3',senderSessionId:'a',replyTo:'other'},
  {kind:'user-question-reply'},
]) test('no forwarding from a mixed recovery step with '+(extra.role??extra.kind), async ()=>{
  const h=fixture()
  h.run(1,request,transient)
  const src=await runRetry(h)
  h.emit('turn/start',{turn:2})
  h.message(src)
  h.message(extra)
  h.emit('assistant/message',{message:{content:[{type:'text',text:'MIXED_SYNTHETIC_ANSWER'}]}})
  h.emit('turn/end',{turn:2,reason:completed})
  assert.deepEqual(h.closed,[])
  assert.equal(h.deliveries.some(msg=>msg.text.includes('MIXED_SYNTHETIC_ANSWER')),false)
  assert.equal(h.state.bots.b.upstreamRetry.needsReview,true)
})

for (const [label, change] of [
  ['another owner',h=>{h.state.works.ex.to='a'}],
  ['closed assignment',h=>{delete h.state.works.ex}],
  ['caller removed',h=>{delete h.state.bots.a}],
  ['another session',h=>{h.state.bots.b.upstreamRetry.sessionId='elsewhere'}],
  ['multiple pending recipients',h=>{h.state.bots.b.upstreamRetry.heldPeers.push({...request,exchangeId:'second'})}],
  ['explicit cancellation',h=>{h.state.canceledDirectReplies={ex:true}}],
  ['delivery already recorded',h=>{h.rt.wasReplyDelivered=()=>true}],
]) test('revalidate before replying on recovery: '+label, async ()=>{
  const h=fixture()
  h.run(1,request,transient)
  const src=await runRetry(h)
  change(h)
  h.run(2,src,completed,'PRIVATE TEXT')
  assert.equal(h.deliveries.length,0)
  assert.deepEqual(h.closed,[])
})

test('an older retry is not a credential for a subsequent recovery', async ()=>{
  const h=fixture()
  h.run(1,request,transient)
  const src=await runRetry(h)
  h.run(2,src,transient)
  const current=await runRetry(h)
  assert.notEqual(current.exchangeId,src.exchangeId)
  h.run(3,src,completed,'STALE SYNTHETIC REPLY')
  assert.equal(h.deliveries.length,0)
  assert.deepEqual(h.closed,[])
})

for (const reason of [transient,{kind:'error',error:{code:'INVALID_CREDENTIAL',message:'SYNTHETIC_PRIVATE_DIAGNOSTIC'}},
  {kind:'aborted',reason:{kind:'user'}}]) test('foreign turn cannot settle a hold on '+(reason.error?.code??reason.kind),()=>{
  const h=fixture()
  h.run(1,request,transient)
  h.run(2,{kind:'user'},reason)
  assert.equal(h.deliveries.length,0)
  assert.deepEqual(h.closed,[])
  assert.equal(h.state.bots.b.upstreamRetry.heldPeers.length,1)
  assert.equal(h.state.bots.b.upstreamRetry.attempts,1)
})

test('the stored pending sender is not fabricated from a joined request',()=>{
  const h=fixture()
  h.emit('turn/start',{turn:1})
  h.message({kind:'user'})
  h.message(request)
  h.emit('turn/end',{turn:1,reason:transient})
  assert.equal(h.state.bots.b.upstreamRetry?.heldPeers,undefined)
  assert.equal(h.deliveries.length,1)
  assert.match(h.deliveries[0].text,/could not answer/)
  h.run(2,{kind:'user'},completed,'AFTER FAILURE')
  assert.equal(h.deliveries.length,1)
})

test('standalone sender survives an exact retry and is answered once',async ()=>{
  const h=fixture('mock',false)
  h.run(1,{...request,peerRequest:true},transient)
  const retry=await runRetry(h)
  h.run(2,retry,completed,'COMPLETE')
  h.run(3,retry,completed,'DUPLICATE')
  assert.deepEqual(h.deliveries.map(x=>[x.replyTo,x.text]),[['ex','COMPLETE']])
})

function withSweep(t) {
  const sweeps=[]
  t.mock.method(globalThis,'setInterval',(fn,ms)=>{
    assert.equal(ms,15000)
    sweeps.push(fn)
    return {unref(){}}
  })
  const h=fixture('mock',true,fn=>fn())
  assert.equal(sweeps.length,1)
  return {...h,sweep:sweeps[0]}
}

test('the real recovery sweep saves the correlation before enqueue and suppresses duplicate probes',t=>{
  const h=withSweep(t)
  h.run(1,request,transient)
  const marker=h.state.bots.b.upstreamRetry
  assert.equal(marker.sessionId,'b')
  h.sweep()
  assert.equal(h.deliveries.length,0)
  marker.retryAfter=Date.now()-1
  h.sweep()
  assert.equal(h.deliveries.length,1)
  const first=h.deliveries[0]
  assert.ok(first.exchangeId)
  assert.equal(marker.probeExchangeId,first.exchangeId)
  assert.equal(first.sessionId,'b')
  assert.equal(first.toId,'b')
  assert.equal(first.audience,undefined)
  assert.equal(first.role,'continue')
  h.sweep()
  assert.equal(h.deliveries.length,1)
  h.state.bots.b.upstreamRetry=JSON.parse(JSON.stringify(marker))
  const source={kind:'bot',form:'relay',role:'continue',exchangeId:first.exchangeId}
  h.run(2,source,completed,'EXPECTED RECOVERED RESULT')
  h.sweep()
  assert.deepEqual(h.closed,['ex'])
  assert.equal(h.deliveries.length,2)
  assert.equal(h.deliveries[1].replyTo,'ex')
  assert.equal(h.deliveries[1].text,'EXPECTED RECOVERED RESULT')
})

test('an ambiguous recovery moves back to its original work once without asking for another generation',async t=>{
  const h=withSweep(t)
  const notes=[]
  h.rt.alertWork=async(key,note)=>{notes.push({key,note});return true}
  h.run(1,request,transient)
  h.run(2,{kind:'user'},completed,'DO NOT COPY THIS')
  const marker=h.state.bots.b.upstreamRetry
  assert.equal(marker.needsReview,true)
  marker.retryAfter=Date.now()-1
  h.sweep()
  h.sweep()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(h.state.bots.b.upstreamRetry,undefined)
  assert.ok(h.state.works.ex)
  assert.equal(h.deliveries.length,0)
  assert.deepEqual(notes.map(n=>n.key),['ex'])
  assert.doesNotMatch(notes[0].note,/DO NOT COPY THIS/)
})

test('a late enqueue failure cannot reset a newer in-flight marker',async t=>{
  const h=withSweep(t)
  h.run(1,request,transient)
  const first=h.state.bots.b.upstreamRetry
  let reject
  h.rt.deliver=()=>new Promise((_,fail)=>{reject=fail})
  first.retryAfter=Date.now()-1
  h.sweep()
  const next=h.state.bots.b.upstreamRetry={...first,probeExchangeId:'another',probing:true}
  reject(new Error('offline'))
  await Promise.resolve()
  assert.equal(next.probing,true)
  assert.equal(next.probeExchangeId,'another')
})

test('a legacy pending sender without a recovery binding cannot receive text after restart',()=>{
  const h=fixture()
  h.state.bots.b.upstreamRetry={internalTurn:true,probing:true,attempts:1,heldPeers:[request]}
  h.run(1,{kind:'bot',form:'relay',role:'continue',exchangeId:'auto'},disposed)
  h.run(2,{kind:'bot',form:'relay',role:'resume',exchangeId:'resume:b:1',resumed:true},completed,'SENSITIVE')
  assert.deepEqual(h.deliveries,[])
  assert.deepEqual(h.closed,[])
})

for (const channel of ['questions','views']) test('recovery interrupted by a private '+channel+' decision retains the original work',async()=>{
  const h=fixture()
  h.run(1,request,transient)
  const retry=await runRetry(h)
  h.emit('turn/start',{turn:2})
  h.message(retry)
  h.state[channel].b={id:'decision',text:'PRIVATE DECISION'}
  h.emit('assistant/message',{message:{content:[{type:'text',text:'DECISION REPORT'}]}})
  h.emit('turn/end',{turn:2,reason:completed})
  assert.deepEqual(h.deliveries,[])
  assert.deepEqual(h.closed,[])
  assert.ok(h.state.works.ex)
})

test('an expired probe already in the inbox is not reinserted',t=>{
  const h=withSweep(t)
  h.run(1,request,transient)
  const marker=h.state.bots.b.upstreamRetry
  marker.retryAfter=0
  h.sweep()
  const old=marker.probeExchangeId
  marker.probeStartedAt=Date.now()-130000
  h.rt.ctx.get=key=>key==='agents'?new Map([['b',{inbox:{nextTurn:[{source:{exchangeId:old}}]}}]]):undefined
  h.sweep()
  assert.equal(marker.probeExchangeId,old)
  assert.equal(h.deliveries.length,1)
})

test('an in-flight or rejected review alert cannot discard the original handoff',async t=>{
  const h=withSweep(t)
  const deferred=Promise.withResolvers()
  let count=0
  h.rt.alertWork=()=>{count++;return deferred.promise}
  h.run(1,request,transient)
  h.run(2,{kind:'user'},completed,'PRIVATE ANSWER')
  const original=h.state.bots.b.upstreamRetry
  h.sweep()
  h.sweep()
  assert.equal(count,1)
  assert.equal(h.state.bots.b.upstreamRetry,original)
  deferred.resolve(false)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(h.state.bots.b.upstreamRetry,original)
  assert.ok(h.state.works.ex)
  assert.deepEqual(h.deliveries,[])
  h.sweep()
  assert.equal(count,1)
})

test('after an alert enters the sender inbox, only its own recovery marker can be released',async t=>{
  const h=withSweep(t)
  const gate=Promise.withResolvers()
  h.rt.alertWork=()=>gate.promise
  h.run(1,request,transient)
  h.run(2,{kind:'user'},completed,'PRIVATE ANSWER')
  h.sweep()
  const newer=h.state.bots.b.upstreamRetry={attempts:1,code:'503',internalTurn:false}
  gate.resolve(true)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(h.state.bots.b.upstreamRetry,newer)
  assert.ok(h.state.works.ex)
})
