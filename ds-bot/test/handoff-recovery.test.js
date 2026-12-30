import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { install } from '../src/host/handoffs.js'
import { sweepStateGarbage } from '../src/host/state-gc.js'
import { createTaskBoard } from '../src/host/task-board.js'

function fixture(t, { waiting = true, held = false, legacy = false } = {}) {
  const home=mkdtempSync(join(tmpdir(),'held-recovery-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const expired=Date.now()-61*60000
  const peer={kind:'bot',role:'request',senderSessionId:'issuer',senderPart:'chat-a',exchangeId:'pending'}
  const retry={code:'503',internalTurn:true,attempts:1,probing:waiting,heldPeers:[peer],
    ...(legacy ? {} : {sessionId:'chat-b',probeExchangeId:'independent-probe'})}
  const state={
    bots:{
      issuer:{id:'issuer',name:'Issuer',sessionId:'chat-a'},
      worker:{id:'worker',name:'Worker',sessionId:'chat-b',upstreamRetry:retry},
      other:{id:'other',name:'Other',sessionId:'chat-c'},
    },
    rooms:{},
    works:{
      pending:{from:'issuer',to:'worker',fromPart:'chat-a',open:[],results:[],at:expired,...(held?{held:'STALE FILE CONTENT'}:{})},
      stale:{from:'issuer',to:'worker',fromPart:'chat-a',open:[],results:[],at:expired},
    },
  }
  const sent=[]
  const rt={home,state,live:new Map(),botOf:key=>state.bots[key],roomOf:()=>undefined,
    referencedInflightWorkIds:()=>new Set(waiting?['independent-probe']:[]),
    deliver:async m=>{sent.push(m)},save:async()=>{},warn(){}}
  install(rt)
  return {rt,state,retry,peer,sent}
}

for(const [label,options] of [['before probe',{waiting:false}],['during probe',{}],['after loading a legacy marker',{legacy:true}],
  ['with a partially held result',{held:true}]]) test('work survives cleanup '+label,t=>{
  const {rt,state,retry,sent}=fixture(t,options)
  assert.equal(rt.reconcileLostWorks(),1)
  assert.ok(state.works.pending)
  assert.equal(state.works.stale,undefined)
  assert.deepEqual(sent,[])
  assert.equal(rt.reconcileLostWorks(),0)
  assert.ok(state.works.pending)
  assert.deepEqual(sent,[])
  retry.heldPeers=[]
  assert.equal(rt.reconcileLostWorks(),1)
  assert.equal(state.works.pending,undefined)
  assert.equal(sent.length,options.held?1:0)
})

for (const [label,mutate] of [
  ['different issuer',q=>{q.peer.senderSessionId='other'}],
  ['different owner',q=>{q.state.works.pending.to='other'}],
  ['different sender thread',q=>{q.peer.senderPart='elsewhere'}],
  ['closed sender',q=>{delete q.state.bots.issuer}],
  ['unrelated message',q=>{q.peer.role='reply'}],
  ['user audience',q=>{q.peer.audience='user'}],
  ['cancelled exchange',q=>{q.state.canceledDirectReplies={pending:{reason:'user'}}}],
  ['malformed legacy marker',q=>{q.retry.heldPeers={}}],
]) test('a retry marker cannot retain unrelated work: '+label,t=>{
  const q=fixture(t)
  mutate(q)
  assert.equal(q.rt.reconcileLostWorks(),2)
  assert.deepEqual(q.state.works,{})
  assert.deepEqual(q.sent,[])
})

test('a retry cannot cause its parent to be released before its own result',t=>{
  const {state,rt,sent}=fixture(t)
  state.works.pending.parent='parent'
  state.works.parent={from:'other',to:'issuer',open:['pending'],results:[],at:state.works.pending.at,held:'PRIVATE PARENT'}
  assert.equal(rt.reconcileLostWorks(),1)
  assert.deepEqual(state.works.parent.open,['pending'])
  assert.deepEqual(state.works.parent.results,[])
  assert.deepEqual(sent,[])
})

test('an interrupted private work alert reaches only its issuer and never settles it',async t=>{
  const {state,rt,sent}=fixture(t,{held:true})
  assert.equal(typeof rt.alertWork,'function')
  await rt.alertWork('pending','Original assignment needs review.')
  assert.equal(sent.length,1)
  assert.equal(sent[0].toId,'issuer')
  assert.equal(sent[0].sessionId,'chat-a')
  assert.equal(sent[0].fromId,'worker')
  assert.equal(sent[0].parentExchangeId,'pending')
  assert.equal(sent[0].workAlert,true)
  assert.equal(sent[0].replyTo,undefined)
  assert.equal(sent[0].text,'Original assignment needs review.')
  assert.ok(state.works.pending)
})

async function openPeer(t, {issuerId='issuer', inputId='pending', admitted=true}={}) {
  const h=fixture(t)
  const {state,rt}=h
  delete state.bots.worker.upstreamRetry
  const create=()=>createTaskBoard({home:rt.home,bot:rt.botOf})
  const store=create()
  const owner={botId:'worker'}
  const c=await store.offer({botId:'worker',source:'bot',sessionId:'chat-b',issuerId,inputId,title:'Finish a pending report'})
  await store.act(owner,{id:c.id,action:'register'})
  if (admitted) {
    await store.admit(owner,{id:c.id,inputId,sessionId:'chat-b',messageId:'input',turn:5,runId:'run',checkedAt:Date.now()})
    await store.act(owner,{id:c.id,action:'block',reason:'Pending decision'})
  }
  rt.board={store}
  return {...h,store,create,card:c.id}
}

test('a legitimately blocked board assignment protects its exact work after a restart',async t=>{
  const {state,rt,create,sent,card}=await openPeer(t)
  const store=rt.board.store=create()
  const rows=await store.list({user:true})
  assert.equal(rows[0].status,'blocked')
  assert.equal(rt.reconcileLostWorks(),1)
  assert.ok(state.works.pending)
  assert.deepEqual(sent,[])
  const pending=await store.act({user:true},{id:card,action:'cancel'})
  assert.equal(pending.control.type,'cancel')
  assert.equal(rt.reconcileLostWorks(),0)
  assert.ok(state.works.pending)
  const cancelled=await store.act({botId:'worker'},{id:card,action:'checkpoint',controlId:pending.control.id,reason:'Progress saved'})
  assert.equal(cancelled.status,'cancelled')
  assert.equal(rt.reconcileLostWorks(),1)
  assert.equal(state.works.pending,undefined)
  assert.deepEqual(sent,[])
})

for (const [label,change] of [
  ['a different issuer',{issuerId:'other'}],
  ['a different input',{inputId:'unrelated'}],
  ['a card without admission',{admitted:false}],
]) test('the presence of '+label+' cannot keep an expired work alive',async t=>{
  const {state,rt,sent}=await openPeer(t,change)
  assert.equal(rt.reconcileLostWorks(),2)
  assert.deepEqual(state.works,{})
  assert.deepEqual(sent,[])
})

test('one interrupted retry produces one review alert even across a repeated sweep',async t=>{
  const {rt,sent}=fixture(t)
  await rt.alertWork('pending','Review this assignment.',{recoveryAt:1580000})
  assert.equal(sent.length,1)
  const first=sent[0]
  assert.match(first.exchangeId,/^dsbot-review-[a-f0-9]{64}$/)
  rt.exchangeOf=(id,a,b)=>id===first.exchangeId && a==='worker' && b==='issuer'
    ? {id,from:a,to:b,role:'reply',parentExchangeId:'pending'} : undefined
  await rt.alertWork('pending','Review this assignment.',{recoveryAt:1580000})
  assert.equal(sent.length,1)
  await rt.alertWork('pending','Review this assignment.',{recoveryAt:1580001})
  assert.equal(sent.length,2)
  assert.notEqual(first.exchangeId,sent[1].exchangeId)
})

test('a pending alert is not delivery proof and cannot be enqueued again',async t=>{
  const {rt,sent}=fixture(t)
  await rt.alertWork('pending','Review outstanding work.',{recoveryAt:1500})
  rt.unreadOf=id=>id==='chat-a'?sent:[]
  assert.equal(await rt.alertWork('pending','Review outstanding work.',{recoveryAt:1500}),false)
  assert.equal(sent.length,1)
})

test('do not send the recovery alert to a different thread after its sender part closes',async t=>{
  const {rt,state,sent}=fixture(t)
  state.works.pending.fromPart='retired'
  assert.equal(await rt.alertWork('pending','Review outstanding work.',{recoveryAt:3400}),false)
  assert.deepEqual(sent,[])
})

for (const path of ['startup','queue','step','joined','pending','carry','later','recovery','reply']) {
  test('both maintenance passes preserve a live request older than two hours in '+path,t=>{
    const {rt,state,sent}=fixture(t)
    for (const record of Object.values(state.works)) record.at=Date.now()-5*3600000
    if (path!=='recovery') delete state.bots.worker.upstreamRetry
    const info={kind:'bot',role:'request',exchangeId:'pending',senderSessionId:'issuer'}
    rt.referencedInflightWorkIds=()=>path==='startup'?null:new Set(path==='queue'?['pending']:[])
    const entry={turn:3,info:undefined}
    if (path==='step') entry.info=info
    if (path==='reply') entry.info={kind:'bot',role:'reply',replyTo:'pending'}
    if (path==='joined'||path==='later') entry[path]=[{info}]
    if (path==='pending') {delete entry.turn;entry.pending=info}
    if (path==='carry') {delete entry.turn;entry.carry={info}}
    rt.live.set('chat-b',entry)
    sweepStateGarbage(rt)
    assert.ok(state.works.pending,'general state cleanup')
    rt.reconcileLostWorks()
    assert.ok(state.works.pending,'handoff cleanup')
    assert.equal(Boolean(state.works.stale),path==='startup')
    assert.deepEqual(sent,[])
    rt.live.clear()
    rt.referencedInflightWorkIds=()=>new Set()
    delete state.bots.worker.upstreamRetry
    rt.reconcileLostWorks()
    assert.deepEqual(state.works,{})
  })
}

test('the global sweep cannot forget the child result while the parent still waits for its receipt',t=>{
  const {rt,state}=fixture(t)
  state.works.pending.at=Date.now()-6*3600000
  state.works.pending.open=['child']
  state.works.pending.results=[{id:'child',text:'not yet consumed',name:'helper'}]
  rt.referencedInflightWorkIds=()=>new Set(['pending','child'])
  sweepStateGarbage(rt)
  rt.reconcileLostWorks()
  assert.deepEqual(state.works.pending?.open,['child'])
  assert.equal(rt.waitsWork('pending'),true)
  rt.takenWork('pending','child')
  assert.equal(rt.waitsWork('pending'),false)
})

test('cold board during startup does not make a live assignment disposable',async t=>{
  const {state,rt,create}=await openPeer(t)
  rt.board.store=create()
  rt.reconcileLostWorks()
  assert.ok(state.works.pending)
  await rt.board.store.preparePeerWork()
  rt.reconcileLostWorks()
  assert.ok(state.works.pending)
  assert.equal(state.works.stale,undefined)
})

test('a queued child receipt alone protects its parent until consumed',t=>{
  const {state,rt}=fixture(t)
  delete state.bots.worker.upstreamRetry
  const parent=state.works.pending
  parent.open=['child']
  parent.results=[{id:'child',name:'helper',text:'report'}]
  rt.referencedInflightWorkIds=()=>new Set(['child'])
  rt.reconcileLostWorks()
  assert.equal(rt.waitsWork('pending'),true)
  rt.takenWork('pending','child')
  rt.reconcileLostWorks()
  assert.equal(state.works.pending,undefined)
})

test('a dangling child with no stored result is still collected',t=>{
  const {state,rt}=fixture(t)
  delete state.bots.worker.upstreamRetry
  state.works.pending.open=['child']
  rt.referencedInflightWorkIds=()=>new Set(['child'])
  rt.reconcileLostWorks()
  assert.deepEqual(state.works,{})
})

// 子派单停止后，旧暂存答复不能作为终答，父级也不能无限等待取消的子项。
for (const action of ['block', 'pause', 'cancel']) {
  test('held work retains its original draft through ' + action + ' and reload', async t => {
    const { rt, state, create, store, card, sent } = await openPeer(t)
    rt.holdWork('pending', 'unfinished draft')
    if (action !== 'block') {
      const row = await store.act({ user: true }, { id: card, action })
      await store.act({ botId: 'worker' }, {
        id: card, action: 'checkpoint', controlId: row.control.id, reason: 'Checkpoint saved',
      })
    }
    rt.board.store = create()
    assert.equal(rt.reconcileLostWorks(), 0)
    await rt.board.store.preparePeerWork()
    rt.reconcileLostWorks()
    rt.reconcileLostWorks()
    assert.deepEqual(sent, [])
    assert.equal(state.works.pending.held, 'unfinished draft')
  })
}

for (const kind of ['draft', 'progress', 'result', 'sibling', 'queued']) {
  test('cancel settles its parent once and preserves local ' + kind, async t => {
    const { rt, state, store, create, card, sent } = await openPeer(t)
    const work = state.works.pending
    work.parent = 'parent'
    state.works.parent = { from: 'other', to: 'issuer', open: ['pending'], results: [], at: work.at }
    const refs = new Set(['parent'])
    if (kind === 'sibling') {
      rt.openWork('sibling', { from: 'issuer', to: 'other', fromPart: 'chat-a', parent: 'parent' })
      refs.add('sibling')
    }
    rt.referencedInflightWorkIds = () => refs
    rt.holdWork('pending', 'private draft', kind === 'progress' ? { role: 'reply' } : undefined)
    if (kind === 'result') work.results.push({ id: 'old', name: 'Other', text: 'private excerpt' })
    const before = JSON.stringify([work.held, work.progress, work.results])
    const pending = await store.act({ user: true }, { id: card, action: 'cancel' })
    await store.act({ botId: 'worker' }, {
      id: card, action: 'checkpoint', controlId: pending.control.id, reason: 'Stopped',
    })
    if (kind === 'queued') {
      refs.add('pending')
      rt.reconcileLostWorks()
      assert.deepEqual(sent, [])
      assert.deepEqual(state.works.parent.open, ['pending'])
      refs.delete('pending')
    }
    rt.reconcileLostWorks()
    rt.board.store = create()
    await rt.board.store.preparePeerWork()
    rt.reconcileLostWorks()
    assert.deepEqual(state.works.parent.open, kind === 'sibling' ? ['sibling'] : [])
    assert.equal(state.works.parent.results.length, 1)
    assert.equal(state.works.parent.results[0].abandonedReason, 'board-cancelled')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].abandoned, true)
    assert.equal(sent[0].toId, 'issuer')
    assert.equal(sent[0].work, 'parent')
    assert.equal(sent[0].replyTo, 'pending')
    assert.match(sent[0].text, /cancel/i)
    assert.doesNotMatch(JSON.stringify([sent, state.works.parent.results]), /private draft|private excerpt/)
    assert.equal(state.works.pending, work)
    assert.equal(JSON.stringify([work.held, work.progress, work.results]), before)
  })
}
