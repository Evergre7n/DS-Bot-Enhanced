import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp,rm,writeFile,readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/resume.js'

const peer=(exchangeId,urgent=false)=>createUserMessage({
  content:[{type:'text',text:'Private '+exchangeId}],
  source:{kind:'bot',form:'relay',role:'request',exchangeId,senderSessionId:'lead',senderName:'Lead',
    ...(urgent?{mainBotPriority:true}:{})},
})
const direct=()=>createUserMessage({content:[{type:'text',text:'Manual'}],source:{kind:'user',rpcId:'direct'}})

async function fixture(t,{prior=3,count=4,untrusted=false}={}) {
  const home=await mkdtemp(join(tmpdir(),'ds-board-fair-'))
  const events=[]
  const session={id:'worker',get seq(){return events.length},snapshotEvents:(after=0)=>events.slice(after),
    append(type,data) {
      const ev={seq:events.length,time:Date.now(),type,data}
      events.push(ev)
      return ev
    }}
  // 让插件记录进入实际收件箱所属的会话日志，历史回合由上面的固定样本提供。
  const live=new Map(),ctx=fakeContext({services:{agents:live,sessions:{get:()=>engine?.session}}})
  const list=[peer('old'),peer('other'),...Array.from({length:count},(_,j)=>peer('fast'+j,true))]
  const notes=list.map((m,i)=>({at:Date.now()+i,args:{sessionId:'worker',fromId:'lead',toId:'worker',
    exchangeId:m.source.exchangeId,role:'request',priority:!untrusted&&m.source.mainBotPriority===true}}))
  await writeFile(join(home,'inflight.json'),JSON.stringify({turns:{},queued:{worker:notes}}))
  for(const item of list)session.append('agent/inbox/spliced',{target:'next-turn',start:list.indexOf(item),inserted:[item]})
  for(let i=1;i<=prior;i++) {
    session.append('turn/start',{turn:i})
    session.append('user/message',peer('previous'+i,true))
    session.append('user/message',{id:'time'+i,source:{kind:'time-context'}})
    session.append('turn/end',{turn:i,reason:{kind:'completed'}})
  }
  let turn=prior,agent
  const rt={ctx,home,state:{prefs:{mainBotPreempt:true},bots:{worker:{},lead:{}},rooms:{}},
    warn:(...args)=>assert.fail(String(args[0])+' '+String(args[1]?.code??args[1])),botOf:id=>rt.state.bots[id],chatOf:id=>id,
    selfOf:id=>id,isMain:id=>id==='lead',isBotSession:id=>id==='worker',readOnly:()=>undefined,
    chatOwners:new Map([['worker','worker']]),taskOwners:new Map(),groupOwners:new Map(),live}
  install(rt)
  t.after(async()=>{
    const result=await ctx.dispose()
    await rm(home,{recursive:true,force:true,maxRetries:4})
    assert.deepEqual(result.filter(x=>x.status==='rejected'),[])
  })
  let engine,driver
  const reopen=async()=>{
    const before=agent?.inbox.nextTurn??list
    const loop=new Context()
    t.after(()=>loop.fiber.dispose())
    await mountAgentLoopTestDependencies(loop)
    driver=await mountAgentLoopTestHarness(loop)
    engine=await driver.create(SessionId('worker'))
    for(const row of before) engine.inbox.append('next-turn',row)
    agent={id:'worker',session,status:'idle',inbox:engine.inbox}
    const current=agent
    for(const name of ['agent/inbox/discarded','agent/inbox/claimed','agent/inbox/inserted']){
      loop.on(name,({message,turn})=>{
        if(current===agent) ctx.emit(name,{message,turn,agent:current})
      })
    }
    live.set('worker',agent)
    ctx.emit('agent/created',{agent})
    return agent
  }
  const pull=()=>{
    session.append('turn/start',{turn:++turn})
    const batch=driver.claim(engine,'next-turn',turn)
    assert.equal(batch.length,1)
    session.append('user/message',batch[0])
    session.append('turn/end',{turn,reason:{kind:'completed'}})
    return batch[0]
  }
  return {rt,session,reopen,pull,list,notes,get agent(){return agent}}
}

test('a cold backlog yields after three prior main turns without losing the priority of the remaining inputs',async t=>{
  const f=await fixture(t)
  await f.reopen()
  assert.equal(f.pull().source.exchangeId,'old')
  assert.equal(f.pull().source.exchangeId,'fast0')
  await f.reopen()
  assert.equal(f.pull().source.exchangeId,'fast1')
  await f.reopen()
  assert.equal(f.pull().source.exchangeId,'fast2')
  await f.reopen()
  assert.equal(f.pull().source.exchangeId,'other')
  assert.equal(f.pull().source.exchangeId,'fast3')
  assert.equal(f.agent.inbox.hasPending,false)
})

test('an interrupted burst keeps only its remaining positions across two consecutive reopens',async t=>{
  const f=await fixture(t,{prior:1})
  const got=[]
  for(let n=0;n<f.list.length;n++) {
    await f.reopen()
    got.push(f.pull())
  }
  assert.deepEqual(got.map(m=>m.source.exchangeId),['fast0','fast1','old','fast2','fast3','other'])
  for(const m of f.list){
    const match=got.filter(row=>row.id===m.id)
    assert.equal(match.length,1)
    assert.deepEqual(match[0].content,m.content)
    assert.equal(match[0].source.senderSessionId,'lead')
  }
})

test('a human input stays first, a real cancellation clears just its own durable note',async t=>{
  const f=await fixture(t)
  const a=await f.reopen()
  assert.equal(f.rt.unreadOf('worker').length,f.list.length)
  const human=direct()
  a.inbox.prepend('next-turn',human)
  assert.equal(a.inbox.remove(f.list.at(-1).id),true)
  assert.deepEqual(f.rt.unreadOf('worker').map(x=>x.exchangeId),f.list.slice(0,-1).map(m=>m.source.exchangeId))
  assert.equal(f.pull().id,human.id)
  assert.equal(f.pull().id,f.list[0].id)
  assert.equal(f.pull().id,f.list[2].id)
})

test('only the original authorized priority can return after a fair handoff',async t=>{
  for(const mode of ['spoof','disabled','revoked']) {
    const f=await fixture(t,{untrusted:mode==='spoof'})
    const a=await f.reopen()
    if(mode==='disabled') f.rt.state.prefs.mainBotPreempt=false
    if(mode==='revoked') f.rt.isMain=()=>false
    assert.equal(f.pull().source.exchangeId,'old')
    assert.equal(f.pull().source.exchangeId,'other')
    assert.ok(a.inbox.nextTurn.every(m=>m.source.mainBotPriority!==true))
  }
})

test('reordering is stable across repeated checks and restores only the right recipient after withdrawal',async t=>{
  const f=await fixture(t,{count:9})
  const a=await f.reopen()
  const held=a.inbox.nextTurn.slice()
  for(let i=0;i<50;i++) f.rt.balancePriority(a)
  assert.deepEqual(a.inbox.nextTurn,held)
  assert.deepEqual(a.inbox.nextTurn.map(m=>m.id),f.list.map(m=>m.id))
  assert.equal(a.inbox.remove(held[0].id),true)
  assert.equal(f.pull().source.exchangeId,'other')
  assert.equal(f.pull().source.exchangeId,'fast0')
  assert.ok(!f.rt.unreadOf('worker').some(x=>x.exchangeId==='old'))
  assert.equal(f.rt.unreadOf('worker').length,f.list.length-1)
})

test('a fresh priority request cannot pass an existing wait at the next boundary',async t=>{
  const f=await fixture(t,{count:0})
  const a=await f.reopen()
  const late=peer('late',true)
  a.inbox.prepend('next-turn',late)
  f.rt.balancePriority(a)
  assert.equal(f.pull().source.exchangeId,'old')
  assert.equal(f.pull().source.exchangeId,'other')
  assert.equal(f.pull().id,late.id)
})

test('a history with no priority or no actionable queue is never sampled on unrelated claims',async t=>{
  const f=await fixture(t,{count:0})
  let reads=0
  const read=f.session.snapshotEvents
  f.session.snapshotEvents=from=>{ reads++;return read(from) }
  await f.reopen()
  assert.equal(f.pull().source.exchangeId,'old')
  assert.equal(f.pull().source.exchangeId,'other')
  assert.equal(reads,0)
})

test('read-only takeover and foreign sessions leave every queued input intact',async t=>{
  for (const mode of ['read-only','foreign']) {
    const f=await fixture(t)
    if(mode==='foreign') f.rt.isBotSession=()=>false
    else f.rt.readOnly=()=> 'busy'
    const a=await f.reopen()
    assert.deepEqual(a.inbox.nextTurn,f.list)
    assert.deepEqual(f.rt.unreadOf('worker').map(x=>x.exchangeId),f.list.map(m=>m.source.exchangeId))
  }
})

test('a cold reorder also commits the same order in the durable recovery copy',async t=>{
  const f=await fixture(t,{prior:1})
  const a=await f.reopen()
  const order=a.inbox.nextTurn.map(m=>m.source.exchangeId)
  assert.equal(order[0],'fast0')
  await f.rt.ctx.dispose()
  const journal=JSON.parse(await readFile(join(f.rt.home,'inflight.json'),'utf8'))
  assert.deepEqual(journal.queued.worker.map(x=>x.args.exchangeId),order)
  assert.deepEqual(journal.queued.worker.map(x=>x.at).sort((a,b)=>a-b),f.notes.map(x=>x.at))
  assert.equal(new Set(journal.queued.worker.map(x=>x.args.exchangeId)).size,order.length)
})

test('same-ID reorder cannot hide a nested user withdrawal inside an insertion notification',async t=>{
  const f=await fixture(t,{prior:3})
  const a=await f.reopen()
  const removed=f.list.at(-1)
  let actual=0
  f.rt.ctx.on('agent/inbox/inserted',({agent,message})=>{
    if (message.id===f.list[2].id && agent.inbox.remove(removed.id)) actual++
  })
  assert.equal(f.pull().source.exchangeId,'old')
  assert.equal(actual,1)
  assert.ok(!a.inbox.nextTurn.some(m=>m.id===removed.id))
  assert.ok(!f.rt.unreadOf('worker').some(x=>x.exchangeId===removed.source.exchangeId))
})

test('no seat may recover its old priority if the Main Bot was demoted before the reopen',async t=>{
  const f=await fixture(t,{prior:0})
  f.rt.isMain=()=>false
  const a=await f.reopen()
  assert.ok(a.inbox.nextTurn.every(m=>m.source.mainBotPriority!==true))
  assert.equal(f.pull().source.exchangeId,'old')
})

test('new arrivals respect three prior turns before the first write and ordinary intake ends that wait',async t=>{
  const f=await fixture(t,{count:0})
  const a=await f.reopen()
  assert.equal(f.rt.holdMainPriority(a),true)
  assert.equal(f.pull().source.exchangeId,'old')
  assert.equal(f.rt.holdMainPriority(a),false)
})

test('repeating a cold check leaves an unrelated user on its original side of the peer queue',async t=>{
  const f=await fixture(t,{prior:0})
  const a=await f.reopen()
  const before=a.inbox.nextTurn.slice()
  const human=direct()
  a.inbox.splice('next-turn',1,0,[human])
  f.rt.balancePriority(a)
  const after=a.inbox.nextTurn.filter(m=>m.id!==human.id)
  assert.deepEqual(after,before)
  assert.deepEqual(a.inbox.nextTurn[1],human)
})

test('a long burst issues one fair sequence with bounded queue writes',async t=>{
  const f=await fixture(t,{prior:0,count:80})
  const a=await f.reopen()
  const extra=Array.from({length:18},(_,n)=>peer('regular'+n))
  for(const row of extra) a.inbox.append('next-turn',row)
  const size=a.inbox.nextTurn.length
  const order=[],ids=new Set()
  let inserted=0
  f.rt.ctx.on('agent/inbox/inserted',()=>{inserted++})
  while(a.inbox.hasPending && order.length<size) {
    const row=f.pull()
    order.push(row.source.exchangeId)
    ids.add(row.id)
  }
  assert.equal(ids.size,size)
  assert.equal(a.inbox.hasPending,false)
  const ordinary=order.filter(s=>!s.startsWith('fast'))
  assert.deepEqual(ordinary,['old','other',...extra.map(m=>m.source.exchangeId)])
  for(let i=0;i<ordinary.length;i++)assert.equal(order.indexOf(ordinary[i]),4*i+3)
  // 允许整批校序和一次恢复优先标记，长队列不能在每次开工时重写所有正文。
  assert.ok(inserted<=size*3,'inserted '+inserted+' entries for '+size+' inputs')
})

for(const mode of ['staged','spliced','restored','withdrawn'])test('crash cut at '+mode+' restores only witnessed private inputs once',async t=>{
  const { appendPluginRecord }=await import('@deepseek-ai/dsh-session')
  const { restoreRotation }=await import('../src/host/priority-rotation.js')
  const root=new Context()
  t.after(()=>root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  const driver=await mountAgentLoopTestHarness(root)
  const agent=await driver.create(SessionId('audit'))
  const {session,inbox}=agent
  const rows=[peer('pA',true),peer('ordinary'),peer('pB',true)]
  for(const m of rows)inbox.append('next-turn',m)
  appendPluginRecord(session,'plugin:ds-bot/priority-rotation',{version:1,sessionId:session.id,start:0,ids:rows.map(m=>m.id)})
  const [mark]=session.snapshotEvents().slice(-1)
  assert.doesNotMatch(JSON.stringify(mark.data),/Private|senderSessionId|content/)
  if(mode!=='staged')inbox.splice('next-turn',0,3,[rows[1]])
  if(mode==='restored')inbox.splice('next-turn',0,1,rows)
  if(mode==='withdrawn')inbox.remove(rows[1].id)
  const moving=new Map()
  assert.equal(!!restoreRotation(session,inbox,moving),mode==='spliced')
  assert.equal(!!restoreRotation(session,inbox,moving),false)
  assert.equal(moving.size,0)
  assert.deepEqual(inbox.nextTurn,mode==='withdrawn'?[]:rows)
})

test('a late ordinary workload visible in the durable history receives its turn even when the agent was just opened',async t=>{
  const f=await fixture(t,{prior:0,count:11})
  const a=await f.reopen()
  const more=[peer('m1'),peer('m2')]
  for(const row of more)a.inbox.append('next-turn',row)
  await f.reopen()
  const order=[]
  while(f.agent.inbox.hasPending && order.length<15)order.push(f.pull().source.exchangeId)
  assert.deepEqual(order.slice(0,12),['fast0','fast1','fast2','old','fast3','fast4','fast5','other','fast6','fast7','fast8','m1'])
  assert.equal(new Set(order).size,15)
})
