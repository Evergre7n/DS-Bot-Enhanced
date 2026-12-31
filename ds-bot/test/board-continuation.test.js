import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createSystemMessage, createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { installDSBotGate } from '../src/host/gate/dsbot-host.js'
import { install } from '../src/host/board-runtime.js'

const actor={botId:'owner',sessionId:'seat'}
async function setup(t,execute) {
  const ctx=new Context(), home=await mkdtemp(join(tmpdir(),'dsb-board-continue-'))
  t.after(async()=>{await ctx.fiber.dispose();await rm(home,{recursive:true,force:true,maxRetries:5})})
  await mkdir(join(home,'config'))
  await mkdir(join(home,'repo'))
  const configPath=join(home,'config','policy-gate.json')
  await writeFile(join(home,'contract'),'{}')
  await writeFile(configPath,JSON.stringify({version:1,limitBytes:8192,repositoryRoot:join(home,'repo'),
    contractPath:join(home,'contract'),boundBotIds:[],boundWorkspaceRoots:[]}))
  await mountAgentLoopTestDependencies(ctx)
  const provider='direct-api',calls=[],warnings=[],results=[],events=[],reads=[]
  const bot={id:'owner',name:'Example',model:provider+'/default',sessionId:'seat'}
  const rt={ctx,home,harnessRoot:home,teamTools:[],config:{},state:{bots:{owner:bot},rooms:{},localAgents:{sessions:{}}},
    botOf:id=>id==='owner'?bot:undefined,selfOf:id=>id==='seat'?'owner':undefined,
    isBotSession:id=>id==='seat',chatOf:()=> 'seat',roomOf:()=>undefined,groupOwners:new Map(),live:new Map(),
    readOnly:()=>undefined,isPrivate:()=>false,isMain:()=>false,load:async()=>{},save:async()=>{},isLocalAgentRoute:()=>false,
    ownsBoardStorage:()=>true,boardQueueClear:()=>true,warn:(...args)=>warnings.push(args)}
  let agent
  class Direct extends LlmAdapter {
    async *stream(options) {
      const prompt=JSON.stringify(options.messages)
      calls.push(prompt)
      await execute?.({prompt,agent,rt,results,reads,calls})
      const text='Work recorded on the requested card.'
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  ctx.on('session/flush', async session=>{
    const file=join(home,'journal.json')
    const data=JSON.stringify(session.snapshotEvents())
    await writeFile(file,data,{flush:true})
    if(data!==await readFile(file,'utf8')) throw new Error('journal mismatch')
  })
  ctx.llm.registerAdapter([provider],new Direct())
  await mountAgentLoopTestHarness(ctx)
  agent=await ctx.agentLoop.create(SessionId('seat'), {provider,model:'default'})
  rt.resolveAgent=async id=>{assert.equal(id,agent.id);return agent}
  installDSBotGate(rt,{createSystemMessage,isAgentLoopRequest,configPath})
  install(rt)
  ctx.on('session/event',(s,e)=>{if(s===agent.session)events.push(e)})
  const tool=rt.teamTools.find(t=>t.name==='task_board')
  const real=tool.execute
  tool.execute=async(args,exec)=>{
    const response=await real(args,exec)
    if(args.action==='get') reads.push(args.id)
    return response
  }
  ctx.tools.register(tool)
  const {store}=rt.board
  async function add(input='one') {
    const {id}=await store.offer({source:'user',inputId:input,sessionId:agent.id,botId:bot.id,
      title:'A goal that must never be copied to other seats',steps:['Start','Finish']})
    await store.act(actor,{id,action:'register'})
    const row={id,inputId:input,runId:'old-'+input,turn:1,sessionId:agent.id,checkedAt:Date.now(),messageId:'input-'+input}
    await store.admit(actor,row)
    await store.act(actor,{id,action:'step',index:0,outcome:'First artifact verified'})
    await store.closeout(actor,[row])
    return id
  }
  async function idle() {
    const until=Date.now()+4500
    while(!events.some(e=>e.type==='turn/end') && Date.now()<until) await wait(15)
    await rt.board.settled(true)
    const reason=events.findLast(e=>e.type==='turn/end')?.data?.reason
    assert.equal(reason?.kind,'completed',JSON.stringify({reason,warnings,active:agent.status,phase:agent.phase?.kind,
      events:events.slice(-10).map(e=>e.type),history:await store.drive.audit()}))
  }
  return {rt,ctx,agent,store,bot,tool,events,add,idle,calls,warnings,results,reads}
}

test('an idle DSH seat really wakes, reads its own card and persists the next verified step exactly once',async t=>{
  let id
  const {rt,store,add,idle,calls,events,reads}=await setup(t,async({prompt,agent,rt,reads})=>{
    assert.deepEqual(reads,[id])
    assert.ok(prompt.includes(id))
    assert.doesNotMatch(prompt,/A goal that must never/)
    const result=await rt.teamTools[0].execute({action:'step',id,index:1,outcome:'Second artifact verified'}, {agent})
    assert.equal(JSON.parse(result).id,id)
  })
  id=await add()
  await Promise.all([rt.board.pollDrive(),rt.board.pollDrive()])
  await idle()
  assert.equal(calls.length,1)
  assert.deepEqual(reads,[id])
  const card=await store.get(actor,id)
  assert.deepEqual(card.progress,{done:2,total:2})
  assert.equal(card.runs.length,1)
  assert.equal(events.filter(e=>e.type==='user/message'&&e.data.source?.role==='board').length,1)
  assert.equal((await store.list({user:true})).length,1)
})

test('a busy queue, an unanswered prompt, stopped card and a frozen seat are not woken by checks',async t=>{
  const {rt,agent,bot,store,add,calls,events}=await setup(t)
  const id=await add()
  rt.boardQueueClear=id=>!id
  await rt.board.pollDrive()
  rt.boardQueueClear=()=>true
  rt.state.questions={seat:{id:'consent'}}
  await rt.board.pollDrive()
  rt.state.questions={}
  bot.role='已冻结'
  await rt.board.pollDrive()
  bot.role='ready'
  await store.act({user:true},{id,action:'pause'})
  await rt.board.pollDrive()
  assert.equal(calls.length,0)
  assert.equal(events.filter(e=>e.type==='turn/start').length,0)
  assert.equal(agent.inbox.hasPending,false)
})

test('a department lead can record only the pending decision with no private identifiers, messages or files', async t=>{
  let target
  const {rt,store,idle,calls,bot,tool,agent,events}=await setup(t,async({prompt,agent,rt})=>{
    assert.ok(prompt.includes('intervene'))
    assert.doesNotMatch(prompt,new RegExp('Private objective|Confidential exception|hidden-actor|'+target))
    const call=args=>rt.teamTools[0].execute(args,{agent})
    await assert.rejects(call({action:'list'}))
    await assert.rejects(call({action:'get',id:target}))
    await assert.rejects(call({action:'intervene',id:target,decision:'refer',waitKind:'external'}))
    const decision=JSON.parse(await call({action:'intervene',decision:'refer',waitKind:'external'}))
    assert.deepEqual(decision,{decision:'refer'})
    await assert.rejects(call({action:'intervene',decision:'refer',waitKind:'external'}))
  })
  bot.sectionId='team'
  const worker={id:'hidden-actor',name:'Example 2',sectionId:'team',sessionId:'other',model:bot.model}
  const owner={botId:worker.id}, original=rt.selfOf
  rt.state.bots[worker.id]=worker
  rt.selfOf=sid=>sid==='other'?worker.id:original(sid)
  rt.botOf=id=>rt.state.bots[id]
  rt.chatOf=id=>rt.botOf(id)?.sessionId
  await writeFile(join(rt.home,'board-routing-v1.json'),JSON.stringify({version:1,approvals:[],
    leaders:[{botId:worker.id,leaderId:bot.id,sectionId:'team'}]}))
  const {id}=await store.offer({source:'user',sessionId:'other',botId:worker.id,inputId:'order',title:'Private objective',
    steps:['A','B']})
  target=id
  await store.act(owner,{id,action:'register'})
  const receipt={id,inputId:'order',runId:'worker-task',turn:7,sessionId:'other',messageId:'msg',checkedAt:Date.now()}
  await store.admit(owner,receipt)
  await store.act(owner,{id,action:'block',reason:'Confidential exception'})
  await store.closeout(owner,[receipt])
  await rt.board.pollDrive()
  await idle()
  assert.equal(calls.length,1)
  assert.equal((await store.get({user:true},id)).followUp.state,'unassigned')
  assert.equal(await store.get(actor,id),undefined)
  assert.equal(events.filter(e=>e.type==='turn/start').length,1)
  await assert.rejects(tool.execute({action:'intervene',decision:'retry',waitKind:'capacity'},{agent}))
})

test('the unified room continuation retains its room and cannot touch private tasks in the same seat',async t=>{
  let id,disabled
  const {rt,store,add,idle,calls,bot}=await setup(t,async({prompt,agent,rt})=>{
    assert.ok(prompt.includes(id))
    assert.ok(!prompt.includes(disabled))
    const call=async args=>JSON.parse(await rt.teamTools[0].execute(args,{agent}))
    await assert.rejects(call({action:'get',id:disabled}))
    await assert.rejects(call({action:'step',id:disabled,index:1,outcome:'unrelated'}))
    assert.equal((await call({action:'get',id})).roomId,'team')
    await call({action:'step',id,index:1,outcome:'room-only update'})
  })
  disabled=await add()
  await store.act({user:true},{id:disabled,action:'pause'})
  rt.roomOf=key=>key==='team'?{id:'team',members:[bot.id]}:undefined
  rt.canUnifyGroupSession=()=>true
  const owner={botId:bot.id,roomId:'team'}
  const task=await store.offer({...owner,source:'room',sessionId:'seat',inputId:'room:team:1',
    title:'Room objective',steps:['A','B']})
  id=task.id
  await store.act(owner,{id,action:'register'})
  const row={id,inputId:'room:team:1',runId:'group',turn:9,sessionId:'seat',messageId:'m',checkedAt:Date.now()}
  await store.admit(owner,row)
  await store.act(owner,{id,action:'step',index:0,outcome:'checked room'})
  await store.closeout(owner,[row])
  await rt.board.pollDrive()
  await idle()
  assert.equal(calls.length,1)
  assert.equal((await store.get(owner,id)).steps[1].done,true)
  assert.equal((await store.get(actor,disabled)).steps[1].done,false)
})

test('a verified capacity wait really hands the remaining step to the loop and cannot turn into an empty prompt',async t=>{
  let id
  const {rt,store,add,idle,calls}=await setup(t,async({prompt,agent,rt})=>{
    assert.ok(prompt.includes(id))
    assert.match(prompt,/可执行清单序号 1/u)
    const result=await rt.teamTools[0].execute({action:'step',id,index:1,outcome:'observed result'},{agent})
    assert.equal(JSON.parse(result).progress.done,2)
  })
  id=await add()
  await store.act(actor,{action:'block',id,reason:'awaiting capacity',waitKind:'capacity',allSteps:true,
    releaseWhen:'worker is idle',reviewAt:Date.now()+80})
  await wait(110)
  await rt.board.pollDrive()
  await idle()
  assert.equal(calls.length,1)
  assert.equal((await store.get(actor,id)).steps[1].done,true)
})

test('an actual user message arriving while a board step is in progress keeps its own audience and runs once',async t=>{
  let id
  const started=Promise.withResolvers(),release=Promise.withResolvers()
  const {rt,store,add,agent,calls,events}=await setup(t,async({prompt,calls,agent,rt})=>{
    if(calls.length===1) {
      assert.ok(prompt.includes(id))
      started.resolve()
      await release.promise
      await rt.teamTools[0].execute({action:'step',id,index:1,outcome:'Safe final write'}, {agent})
    }
  })
  id=await add()
  await rt.board.pollDrive()
  const timeout=AbortSignal.timeout(5000)
  await Promise.race([started.promise,new Promise((_,reject)=>timeout.addEventListener('abort',()=>reject(Error('no board turn'))))])
  const text='How is the local UI?'
  const input=createUserMessage({content:[{type:'text',text}],source:{kind:'user',rpcId:'real-followup'}})
  try {agent.steer(input)} finally {release.resolve()}
  const until=Date.now()+4800
  while(events.filter(e=>e.type==='turn/end').length<2 && Date.now()<until) await wait(15)
  await rt.board.settled(true)
  assert.equal((await store.get(actor,id)).steps[1].outcome,'Safe final write')
  assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','completed'],
    JSON.stringify({calls:calls.length,inbox:[agent.inbox.nextStep.length,agent.inbox.nextTurn.length],
      state:agent.status,actual:calls.map(p=>[p.includes(text),p.includes('本轮仅处理已获授权的原卡')]),
      eventOrder:events.map(e=>[e.type,e.data?.turn,e.data?.source?.kind,e.data?.target])}))
  assert.equal(events.filter(e=>e.type==='user/message' && e.data.id===input.id).length,1)
  assert.equal(calls.length,2)
  assert.ok(!calls[0].includes(text))
  assert.ok(calls[1].includes(text))
  assert.doesNotMatch(calls[1],/本轮仅处理已获授权的原卡/u)
  assert.equal((await store.list({user:true})).length,1)
})
test('a stale durable board marker cannot generate an error loop or wake a model after restart',async t=>{
  const {agent,events,idle,calls,store}=await setup(t)
  const marker=createUserMessage({content:[{type:'text',text:'[task_board] stale work marker'}],
    source:{kind:'bot',role:'board',form:'relay',exchangeId:'board-dead'}})
  agent.followup(marker)
  await idle()
  assert.equal(calls.length,0)
  assert.equal(events.filter(e=>e.type==='turn/end').length,1)
  assert.equal((await store.list({user:true})).length,0)
})
test('maintenance failure cannot leave a pending native message or permit a model call',async t=>{
  const {rt,agent,add,store,calls}=await setup(t)
  const id=await add()
  const previous=agent.runMaintenance.bind(agent)
  agent.runMaintenance=async fn=>{await previous(async signal=>{await rt.board.store.act({user:true},{action:'pause',id});await fn(signal)})}
  await rt.board.pollDrive()
  await wait(150)
  await rt.board.settled(true)
  assert.equal(calls.length,0)
  assert.equal(agent.inbox.hasPending,false)
  assert.ok((await store.get({user:true},id)).control || (await store.get({user:true},id)).status==='paused')
})

for(const source of [
  {kind:'user-question-reply',rpcId:'answer'},
  {kind:'bot',role:'reply',form:'relay',exchangeId:'receipt',senderSessionId:'observer'},
  {kind:'bot',role:'room',form:'relay',roomId:'other',exchangeId:'room-order'},
  {kind:'schedule',id:'schedule-message'},
]) test('board follow-up keeps the next input separate and restores normal routing: '+(source.role??source.kind),async t=>{
  let id
  const {agent,rt,add,calls,events}=await setup(t,async({agent,calls,rt})=>{
    if(calls.length===1) {
      agent.steer(createUserMessage({source,content:[{type:'text',text:'fixture-other-input'}]}))
      await rt.teamTools[0].execute({action:'step',id,index:1,outcome:'Finalized before switching'},{agent})
    }
  })
  const original=agent.inbox.splice
  id=await add()
  await rt.board.pollDrive()
  const until=Date.now()+4000
  while(events.filter(e=>e.type==='turn/end').length<2 && Date.now()<until) await wait(15)
  await rt.board.settled(true)
  assert.equal(calls.length,2)
  assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','completed'])
  assert.equal(events.filter(e=>e.type==='user/message' && e.data.content?.[0]?.text==='fixture-other-input').length,1)
  assert.equal(agent.inbox.splice,original)
  assert.equal(agent.inbox.hasPending,false)
  assert.doesNotMatch(calls[1],/本轮仅处理已获授权的原卡/u)
})

for (const moment of ['prepare','stream','writeback']) test('board preserves the public inbox and the original user input during '+moment, async t=>{
  const input=createUserMessage({content:[{type:'text',text:'Can you show my queue?'}],
    source:{kind:'user',rpcId:'manual-during-'+moment}})
  let id,original,prepared=false,unchanged=true,inserted=false
  const steer=agent=>{assert.equal(inserted,false); inserted=true;agent.steer(input)}
  const {agent,rt,add,calls,events,store,ctx}=await setup(t,async({agent,calls,rt})=>{
    unchanged &&= agent.inbox.splice===original
    if(calls.length!==1) return
    if(moment==='stream') steer(agent)
    await rt.teamTools[0].execute({action:'step',id,index:1,outcome:'Safe write boundary'}, {agent})
    if(moment==='writeback') steer(agent)
  })
  original=agent.inbox.splice
  if(moment==='prepare') ctx.on('agent/pre-step',(payload,next)=>{
    if(!prepared && payload.agent===agent && payload.messages.some(m=>m.source?.role==='board')){
      prepared=true
      steer(agent)
    }
    return next()
  })
  id=await add()
  await rt.board.pollDrive()
  const until=Date.now()+4500
  while(events.filter(e=>e.type==='turn/end').length<2 && Date.now()<until) await wait(15)
  await rt.board.settled(true)
  assert.ok(inserted)
  assert.equal(calls.length,2)
  assert.equal((await store.get(actor,id)).steps[1].outcome,'Safe write boundary')
  assert.equal(events.filter(e=>e.type==='user/message'&&e.data.id===input.id).length,1)
  assert.equal(events.filter(e=>e.type==='turn/end'&&e.data.reason.kind==='completed').length,2)
  assert.ok(!calls[0].includes(input.source.rpcId))
  assert.ok(calls[1].includes('Can you show my queue?'))
  assert.doesNotMatch(calls[1],/本轮仅处理已获授权的原卡/u)
  assert.equal(agent.inbox.hasPending,false)
  assert.ok(unchanged,'the board must not replace inbox methods during a live step')
})

test('several independent inputs keep their ids, order and audience at the end of a board step',async t=>{
  let id
  const batch=['Where is my report?','What is the deadline?'].map((text,i)=>createUserMessage({
    source:{kind:'user',rpcId:'user-batch-'+i},content:[{type:'text',text}],
  }))
  const {rt,agent,add,calls,events,store}=await setup(t,async({agent,calls,rt})=>{
    if(calls.length!==1) return
    for(const message of batch) agent.steer(message)
    await rt.teamTools[0].execute({action:'step',id,index:1,outcome:'Committed once'}, {agent})
  })
  id=await add()
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  const log=events.filter(e=>e.type==='user/message')
  assert.deepEqual(log.filter(e=>e.data.source?.kind==='user').map(e=>e.data.id),batch.map(m=>m.id))
  const finish=events.findIndex(e=>e.type==='turn/end')
  assert.ok(finish>=0)
  assert.ok(events.findIndex(e=>e.type==='user/message'&&e.data.id===batch[0].id)>finish)
  assert.ok(calls.length>=2)
  assert.equal(calls.filter(p=>p.includes('本轮仅处理已获授权的原卡')).length,1)
  assert.equal(agent.inbox.hasPending,false)
  assert.equal((await store.get(actor,id)).steps[1].outcome,'Committed once')
})

test('stopping a board turn preserves separately queued user work and never reclaims the same step',async t=>{
  const input=createUserMessage({source:{kind:'user',rpcId:'queued-user'},content:[{type:'text',text:'Did the report arrive?'}]})
  const {rt,agent,store,add,calls,events}=await setup(t,async({agent,calls})=>{
    if(calls.length!==1) return
    agent.followup(input)
    agent.cancel({kind:'user'},{keepInbox:true})
  })
  const id=await add()
  await rt.board.pollDrive()
  const deadline=Date.now()+3500
  while(!events.some(e=>e.type==='turn/end') && Date.now()<deadline) await wait(15)
  await rt.board.settled(true)
  await rt.board.pollDrive()
  await rt.board.settled(true)
  const entered=events.filter(e=>e.type==='user/message'&&e.data.id===input.id).length
  const waiting=[...agent.inbox.nextTurn,...agent.inbox.nextStep].filter(m=>m.id===input.id).length
  assert.equal(entered+waiting,1)
  assert.equal(events.filter(e=>e.type==='turn/start').length,entered+1)
  assert.equal(events.filter(e=>e.type==='turn/end')[0].data.reason.kind,'aborted')
  assert.equal((await store.get(actor,id)).steps[1].done,false)
  assert.ok(!(await store.drive.scan()).some(row=>row.id===id))
  assert.equal(calls.filter(p=>p.includes('本轮仅处理已获授权的原卡')).length,1)
})

test('retiring a conversation before turn end does not strand a running board claim',async t=>{
  const {rt,agent,store,add}=await setup(t,async({rt})=>{rt.isBotSession=()=>false})
  const id=await add()
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  rt.isBotSession=sid=>sid===agent.id
  const row=(await store.drive.audit()).find(c=>c.id===id)
  assert.ok(row)
  assert.equal(row.state,'scheduled')
})

test('loss of the owning seat during claim persistence never reaches the model',async t=>{
  const {rt,agent,store,add,calls}=await setup(t)
  const id=await add()
  const begin=store.drive.begin
  store.drive.begin=async(...args)=>{
    const result=await begin(...args)
    assert.ok(result)
    rt.isBotSession=()=>false
    return result
  }
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  rt.isBotSession=sid=>sid===agent.id
  assert.equal(calls.length,0)
  assert.equal((await store.get(actor,id)).steps[1].done,false)
  assert.equal((await store.drive.audit()).find(card=>card.id===id)?.state,'scheduled')
})

for (const mode of ['rejected','ignored']) test('driver '+mode+' the board wake: no lost owner lock, marker, or model call',async t=>{
  const {rt,agent,store,add,calls}=await setup(t)
  const id=await add()
  t.mock.method(agent,'wakeDriver',()=>{
    if(mode==='rejected') throw new Error('Fixture refused the wake')
  })
  await rt.board.pollDrive()
  await rt.board.pollDrive()
  await rt.board.settled(true)
  assert.equal(agent.inbox.hasPending,false)
  assert.equal(calls.length,0)
  assert.ok(rt.board.warnings.size>0)
  const record=(await store.drive.audit()).find(item=>item.id===id)
  assert.equal(record.state,'scheduled')
  assert.equal((await store.get(actor,id)).steps[1].done,false)
})

test('a failed session write is unwound inside maintenance without waking a driver',async t=>{
  const {rt,agent,store,add,calls}=await setup(t)
  const id=await add()
  const original=rt.ctx.sessions.flush.bind(rt.ctx.sessions)
  let failed=false
  t.mock.method(rt.ctx.sessions,'flush',async session=>{
    if(!failed&&session===agent.session&&agent.inbox.nextTurn.some(m=>m.source?.role==='board')){
      failed=true
      throw new Error('Test write refused')
    }
    return original(session)
  })
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.equal(failed,true)
  assert.equal(calls.length,0)
  assert.equal(agent.inbox.hasPending,false)
  assert.equal((await store.drive.audit()).find(v=>v.id===id).state,'scheduled')
})

for(const withdrawAt of ['persist','prepared','decision']) test('a coordinator loses only its own restricted grant at '+withdrawAt,async t=>{
  let refused=false
  const file=()=>join(rt.home,'board-routing-v1.json')
  const revoke=()=>writeFile(file(),JSON.stringify({version:1,leaders:[],approvals:[]}))
  const {rt,store,bot,calls,agent}=await setup(t,async({rt,agent})=>{
    if(withdrawAt!=='decision') return
    await revoke()
    await assert.rejects(rt.teamTools[0].execute({action:'intervene',decision:'refer',waitKind:'external'},{agent}))
    refused=true
  })
  bot.sectionId='team'
  const member={id:'member',sectionId:'team',sessionId:'worker',model:bot.model}
  rt.state.bots[member.id]=member
  const self=rt.selfOf
  rt.selfOf=sid=>sid===member.sessionId?member.id:self(sid)
  rt.botOf=id=>rt.state.bots[id]
  rt.chatOf=id=>rt.botOf(id)?.sessionId
  await writeFile(file(),JSON.stringify({version:1,leaders:[{botId:'member',leaderId:bot.id,sectionId:'team'}],approvals:[]}))
  const who={botId:member.id}
  const {id}=await store.offer({source:'user',sessionId:'worker',botId:member.id,inputId:'req',title:'Private original',steps:['A','B']})
  await store.act(who,{id,action:'register'})
  const row={id,inputId:'req',runId:'real',turn:1,sessionId:'worker',messageId:'source',checkedAt:Date.now()}
  await store.admit(who,row)
  await store.act(who,{id,action:'block',reason:'Private reason'})
  await store.closeout(who,[row])
  let changed=false
  if(withdrawAt==='persist'){
    const flush=rt.ctx.sessions.flush.bind(rt.ctx.sessions)
    t.mock.method(rt.ctx.sessions,'flush',async session=>{
      if(!changed&&session===agent.session&&agent.inbox.nextTurn.some(m=>m.source.role==='board')){
        await revoke()
        changed=true
      }
      return flush(session)
    })
  } else if(withdrawAt==='prepared'){
    const begin=store.drive.begin
    store.drive.begin=async(...args)=>{
      const result=await begin(...args)
      assert.equal(result.kind,'coordinate')
      await revoke()
      changed=true
      return result
    }
  }
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.equal(refused||changed,true)
  assert.equal(calls.length,withdrawAt==='decision'?1:0)
  assert.equal(await store.get(actor,id),undefined)
  const card=await store.get({user:true},id)
  assert.ok(!card.events.some(e=>e.action==='intervene'))
  assert.deepEqual(card.steps.map(s=>!!s.done),[false,false])
})

test('a failed finish is retried as a write, never as a second model run',async t=>{
  const {rt,agent,add,calls,store}=await setup(t)
  const id=await add()
  const finish=store.drive.finish
  let writes=0
  store.drive.finish=(ticket,outcome)=>{
    if(writes++===0) throw new Error('Injected loss before recording the outcome')
    return finish(ticket,outcome)
  }
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(false)
  assert.equal(calls.length,1)
  await rt.board.pollDrive()
  await rt.board.settled(true)
  assert.equal(writes,2)
  assert.equal(calls.length,1)
  assert.equal((await store.drive.audit()).find(row=>row.id===id).state,'scheduled')
})

for(const scenario of ['accept','withdraw','new-instruction','changed-owner','frozen','wrong-group','before-write','after-write','after-withdrawal','retained gate']) {
 test('a claimed legacy review stays bound to its original scope at decision time: '+scenario,async t=>{
  const mode=scenario==='retained gate'?'accept':scenario
  const {createTaskBoard}=await import('../src/host/task-board.js')
  const {taskVersion}=await import('../src/host/board-drive.js')
  const {boardFile}=await import('../src/host/board-files.js')
  let id,verified,attempted=0,refused=0,stored,sawTemp=false
  const {rt,bot,agent:reviewer,store,tool,calls,idle}=await setup(t,async({agent,rt,prompt})=>{
    assert.match(prompt,/原派单方/)
    const invoke=args=>tool.execute(args,{agent})
    if (scenario==='accept') {
      assert.match(prompt,/不查父卡或其他卡/)
      await assert.rejects(invoke({action:'get',id:'other'}),error=>
        error.message.includes('本轮只允许处理已核实的原卡') && !error.message.includes('待登记'))
      await assert.rejects(invoke({action:'list'}),/本轮只允许处理已核实的原卡/)
    }
    const detail=JSON.parse(await invoke({action:'get',id}))
    assert.equal(detail.deliveryId,stored)
    assert.equal(detail.deliveries.at(-1).restricted,0)
    assert.ok(detail.reviewRef)
    assert.equal(detail.status,'review')
    if(mode==='withdraw')await writeFile(join(rt.home,'board-routing-v1.json'),JSON.stringify({version:1,leaders:[],approvals:[]}))
    if(mode==='new-instruction')await store.act({user:true},{id,action:'edit',notes:'Wait for the updated signed result.'})
    if(mode==='changed-owner')rt.pastOwners.set('prior',{botId:'foreign'})
    if(mode==='wrong-group')rt.pastOwners.set('prior',{botId:'member',roomId:'other'})
    if(mode==='frozen')rt.state.bots.member.frozen=true
    if(mode==='after-write'||mode==='after-withdrawal'){
      const {readdirSync,writeFileSync}=await import('node:fs')
      const resolve=rt.botOf
      t.mock.method(rt,'botOf',key=>{
        if(!sawTemp && readdirSync(rt.home).some(f=>/^task-board-v1\.json\..+\.tmp$/u.test(f))){
          sawTemp=true
          if(mode==='after-write')rt.state.bots.member.frozen=true
          else writeFileSync(join(rt.home,'board-routing-v1.json'),JSON.stringify({version:1,leaders:[],approvals:[]}))
        }
        return resolve(key)
      })
    }
    if(mode==='before-write'){
      const act=store.act
      t.mock.method(store,'act',async (...args)=>{
        if(args[1].action==='accept')await act({user:true},{id,action:'edit',notes:'Updated directly before the write.'})
        return await act(...args)
      })
    }
    attempted++
    try{
      await invoke({id,action:'accept',deliveryId:detail.reviewRef})
    }catch{refused++}
  })
  const worker={id:'member',sessionId:'current',segments:[{sessionId:'prior'}],model:bot.model}
  rt.state.bots.member=worker
  rt.botOf=id=>rt.state.bots[id]
  rt.chatOf=id=>rt.botOf(id)?.sessionId
  rt.pastOwners=new Map([['prior',{botId:'member'}]])
  rt.selfOf=sid=>sid==='seat'?bot.id:['prior','current'].includes(sid)?worker.id:undefined
  rt.workDirOf=()=>rt.home
  rt.sessionFolder=()=>rt.home
  rt.allowedBoardFile=async()=>true
  const file=join(rt.home,'result.txt')
  await writeFile(file,'The records agree.')
  const local={botId:worker.id,sessionId:'prior'}
  const proof=await boardFile(rt,local,{id:'prior'},file)
  assert.ok(proof)
  const seed=createTaskBoard({home:rt.home,bot:rt.botOf})
  const base={source:'bot',botId:worker.id,issuerId:bot.id,title:'Compare records',sessionId:'prior',inputId:'order',messageId:'original',steps:['Check']}
  id=(await seed.offer(base)).id
  await seed.act(local,{id,action:'register'})
  const receipt={id,sessionId:'prior',inputId:base.inputId,runId:'official',turn:16,messageId:base.messageId,checkedAt:Date.now()}
  await seed.admit(local,receipt)
  await seed.act(local,{id,action:'step',index:0,outcome:'Read back both files.'})
  const sent=await seed.act(local,{action:'submit',id,sessionId:'prior',summary:'The records agree.',evidence:['file:'+file],files:[{...proof.meta,index:0}]})
  stored=sent.deliveries.at(-1).id
  await seed.closeout(local,[receipt])
  await seed.settled(true)
  const dbpath=join(rt.home,'task-board-v1.json')
  const db=JSON.parse(await readFile(dbpath,'utf8'))
  const old=db.cards[0]
  delete old.flowVersion
  delete old.runs[0].checkedAt
  verified=taskVersion(old,[])
  await writeFile(dbpath,JSON.stringify(db))
  await writeFile(join(rt.home,'board-routing-v1.json'),JSON.stringify({version:1,leaders:[],approvals:[{id,version:verified}]}))
  const gate=scenario==='retained gate'?retainedGate(reviewer):undefined
  const held=gate && reviewer.inbox.hasRunnablePending!==false
  await rt.board.pollDrive()
  if(held) {
    assert.deepEqual(reviewer.inbox.nextStep,[gate])
    assert.equal((await store.get({user:true},id)).status,'review')
    assert.equal(calls.length,0)
    return
  }
  await idle()
  if(gate) {
    assert.deepEqual(reviewer.inbox.nextStep,[gate])
    assert.doesNotMatch(calls[0],/Prior startup context/)
    assert.equal((await store.drive.scan()).length,0)
  }
  assert.equal(calls.length,1)
  assert.equal(attempted,1)
  if(mode.startsWith('after-'))assert.equal(sawTemp,true)
  assert.equal(refused,mode==='accept'?0:1)
  const result=await store.get({user:true},id)
  assert.equal(result.status,mode==='accept'?'done':'review')
  assert.equal(result.events.filter(x=>x.action==='accept').length,mode==='accept'?1:0)
  assert.equal(result.runs.length,1)
  assert.equal(result.sessionId,'prior')
  if(mode!=='accept'){
    await store.act({user:true},{id,action:'edit',notes:'Verify a second local update succeeds.'})
    await store.settled(true)
    const accepted=JSON.parse(await readFile(dbpath,'utf8')).cards[0]
    assert.equal(accepted.status,'review')
    assert.equal(accepted.notes,'Verify a second local update succeeds.')
  }
 })
}

function retainedGate(agent,kind='harness-policy-gate',more={}) {
  const message=createUserMessage({content:[{type:'text',text:'Prior startup context'}],source:{kind,...more}})
  agent.inbox.append('next-step',message)
  return message
}

test('an idle seat can resume past a retained gate only when the engine confirms it is not runnable', async t=>{
  let id
  const {rt,agent,store,add,idle,calls,events,reads}=await setup(t,async({prompt,agent,rt})=>{
    assert.doesNotMatch(prompt,/Prior startup context/)
    await rt.teamTools[0].execute({action:'step',id,index:1,outcome:'Second artifact verified'},{agent})
  })
  id=await add()
  const gate=retainedGate(agent)
  const state=structuredClone(gate)
  assert.equal(agent.inbox.hasPending,true)
  const inert=agent.inbox.hasRunnablePending===false
  await Promise.all([rt.board.pollDrive(),rt.board.pollDrive()])
  if(inert) {
    await idle()
    assert.deepEqual(reads,[id])
    assert.equal(calls.length,1)
    assert.deepEqual((await store.get(actor,id)).progress,{done:2,total:2})
    assert.equal(events.filter(e=>e.type==='user/message'&&e.data.source?.role==='board').length,1)
  } else {
    assert.equal(calls.length,0)
    assert.equal((await store.drive.audit())[0].state,'ready')
  }
  assert.equal(agent.inbox.nextTurn.length,0)
  assert.deepEqual(agent.inbox.nextStep,[state])
})

for(const obstacle of ['human','retry','other','control','queued']) {
  test('held startup context gives no permission past '+obstacle+' input',async t=>{
    const {rt,agent,store,add,calls}=await setup(t)
    await add()
    retainedGate(agent)
    if(obstacle==='control') retainedGate(agent,'harness-policy-gate',{exchangeId:'business'})
    else {
      const source=obstacle==='retry'?{kind:'dsbot-continuation',originTurn:2,version:1,sessionId:agent.id}
        :obstacle==='human'?{kind:'user'}:obstacle==='queued'?{kind:'harness-policy-gate'}:{kind:'other'}
      agent.inbox.append(obstacle==='queued'?'next-turn':'next-step',createUserMessage({content:[{type:'text',text:'Keep this input'}],source}))
    }
    const before=structuredClone([agent.inbox.nextStep,agent.inbox.nextTurn])
    await rt.board.pollDrive()
    assert.deepEqual([agent.inbox.nextStep,agent.inbox.nextTurn],before)
    assert.equal(calls.length,0)
    assert.equal((await store.drive.audit())[0].state,'ready')
  })
}

test('an incoming human message during the retained gate flush survives withdrawal of the board request',async t=>{
  const {rt,agent,store,add,events,calls}=await setup(t)
  const id=await add()
  const gate=retainedGate(agent)
  const next=createUserMessage({source:{kind:'user',rpcId:'now'},content:[{type:'text',text:'How is the report going?'}]})
  const flush=rt.ctx.sessions.flush.bind(rt.ctx.sessions)
  let arrived=false
  const inert=agent.inbox.hasRunnablePending===false
  t.mock.method(rt.ctx.sessions,'flush',async session=>{
    if(!arrived && session===agent.session && agent.inbox.nextTurn.some(m=>m.source?.role==='board')) {
      arrived=true
      agent.inbox.append('next-step',next)
    }
    return flush(session)
  })
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.equal(arrived,inert)
  const queued=[...agent.inbox.nextStep,...agent.inbox.nextTurn]
  assert.equal(queued.filter(m=>m.id===next.id).length+
    events.filter(e=>e.type==='user/message'&&e.data.id===next.id).length,Number(arrived))
  assert.deepEqual(queued.filter(m=>m.id===gate.id),[gate])
  assert.ok(!queued.some(m=>m.source?.role==='board'))
  assert.ok(!events.some(e=>e.type==='user/message'&&e.data.source?.role==='board'))
  assert.ok(!calls.some(text=>text.includes(id)))
  assert.equal((await store.get(actor,id)).steps[1].done,false)
})

test('a retained gate and a refused journal write preserve the input without a model call',async t=>{
  const {rt,agent,store,add,calls}=await setup(t)
  const id=await add()
  const gate=retainedGate(agent)
  const inert=agent.inbox.hasRunnablePending===false
  const flush=rt.ctx.sessions.flush.bind(rt.ctx.sessions)
  let refused=false
  t.mock.method(rt.ctx.sessions,'flush',async session=>{
    if(!refused && session===agent.session && agent.inbox.nextTurn.some(m=>m.source?.role==='board')) {
      refused=true
      return false
    }
    return flush(session)
  })
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.equal(refused,inert)
  assert.equal(calls.length,0)
  assert.deepEqual(agent.inbox.nextStep,[gate])
  assert.equal(agent.inbox.nextTurn.length,0)
  assert.equal((await store.drive.audit()).find(v=>v.id===id).state,inert?'scheduled':'ready')
})

for (const resumed of [false,true]) test('stop-only DSH admission skips the engine and leaves the next user turn available: '+resumed,async t=>{
  const {rt,agent,events,idle,calls,store}=await setup(t)
  const notice=createUserMessage({content:[{type:'text',text:'[Stopped by lead]\nKeep private.'}],
    source:{kind:'bot',form:'relay',role:'stopped',senderSessionId:'issuer',exchangeId:'stop-a',resumed}})
  agent.followup(notice)
  await idle()
  assert.equal(calls.length,0)
  const reply=events.filter(e=>e.type==='assistant/message')
  assert.equal(reply.length,1)
  assert.match(reply[0].data.message.content[0].text,/平台回执.*停止/)
  assert.equal(events.filter(e=>e.type==='tool/call').length,0)
  const line='How is the report going?'
  const next=createUserMessage({content:[{type:'text',text:line}],source:{kind:'user',rpcId:'next'}})
  agent.followup(next)
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.equal(calls.length,1)
  assert.ok(calls[0].includes(line))
  assert.equal(events.filter(e=>e.type==='turn/end').length,2)
  assert.deepEqual(await store.list({user:true}),[])
})

for(const mode of ['error','aborted','other-issuer','frozen','paused']) {
  test('the original issuer alone can verify an interrupted recovery through DSH: '+mode,async t=>{
    let target
    const {rt,bot,events,store,idle,calls}=await setup(t,async({rt,agent,prompt})=>{
      assert.ok(prompt.includes(target) && prompt.includes('原执行回合异常结束'))
      assert.doesNotMatch(prompt,/Private records/)
      const action=args=>rt.teamTools[0].execute(args,{agent})
      const current=JSON.parse(await action({id:target,action:'get'}))
      assert.equal(current.status,'blocked')
      await assert.rejects(action({id:target,action:'resume'}))
      await assert.rejects(action({id:target,action:'accept',deliveryId:'invented'}))
      await assert.rejects(action({action:'intervene',decision:'retry',waitKind:'capacity'}))
      const decision=JSON.parse(await action({action:'intervene',decision:'defer',waitKind:'external',reviewInMinutes:10}))
      assert.equal(decision.decision,'defer')
    })
    const worker={id:'member',sessionId:'other',name:'Worker',model:bot.model}
    rt.state.bots.member=worker
    rt.botOf=id=>rt.state.bots[id]
    rt.chatOf=id=>rt.botOf(id)?.sessionId
    rt.selfOf=sid=>sid==='other'?worker.id:sid==='seat'?bot.id:undefined
    const local={botId:worker.id,sessionId:worker.sessionId}
    const {id}=await store.offer({...local,source:'bot',issuerId:bot.id,inputId:'original',messageId:'a',
      title:'Private records',steps:['Check record']})
    target=id
    await store.act(local,{action:'register',id})
    const first={id,inputId:'original',messageId:'a',runId:'worker',turn:3,sessionId:'other',checkedAt:Date.now()}
    await store.admit(local,first)
    await store.interrupted(first.runId,[id],'aborted')
    const second={...first,messageId:'b',turn:4,runId:'recovered',recoveryOf:first.runId,checkedAt:Date.now()}
    await store.admit(local,second)
    await store.interrupted(second.runId,[id],mode==='aborted'?'aborted':'error')
    if(mode==='other-issuer') rt.chatOf=key=>key===bot.id?'elsewhere':rt.botOf(key)?.sessionId
    if(mode==='frozen') worker.frozen=true
    if(mode==='paused') await store.act({user:true},{id,action:'pause'})
    await Promise.all([rt.board.pollDrive(),rt.board.pollDrive()])
    if(mode==='error') await idle()
    await rt.board.pollDrive()
    const count=mode==='error'?1:0
    assert.equal(calls.length,count)
    assert.equal(events.filter(e=>e.type==='turn/start').length,count)
    const c=await store.get({user:true},id)
    assert.equal(c.events.filter(e=>e.action==='intervene').length,count)
    assert.equal(c.runs.length,1)
    assert.equal(c.runs[0].recovery.runId,second.runId)
    assert.equal(c.deliveries.length,0)
    if(mode!=='paused') assert.equal(c.status,'blocked')
  })
}

// 只用本地 DSH 模拟处理进入验收轮时随后到达的真人消息。
async function preparePeerReview(rt, store, bot, suffix='') {
  const member = { id:'member', sessionId:'worker', model:bot.model }
  rt.state.bots.member = member
  rt.botOf = id => rt.state.bots[id]
  rt.chatOf = id => rt.botOf(id)?.sessionId
  rt.selfOf = sid => sid === 'seat' ? bot.id : sid === 'worker' ? member.id : undefined
  rt.workDirOf = () => rt.home
  rt.sessionFolder = () => rt.home
  rt.allowedBoardFile = async () => true
  const worker = { botId:member.id, sessionId:'worker' }
  const file = join(rt.home, 'review'+suffix+'.txt')
  await writeFile(file, 'Matched two measurements.')
  const { boardFile } = await import('../src/host/board-files.js')
  const proof = await boardFile(rt, worker, { id:'worker' }, file)
  assert.ok(proof)
  const base = { source:'bot', botId:member.id, issuerId:bot.id, title:'Compare measurements', sessionId:'worker',
    inputId:'review-order'+suffix, messageId:'original-message'+suffix, steps:['Compare'] }
  const { id } = await store.offer(base)
  await store.act(worker, { id, action:'register' })
  const receipt = { id, sessionId:'worker', inputId:base.inputId, runId:'comparison'+suffix, turn:16, messageId:base.messageId, checkedAt:Date.now() }
  await store.admit(worker, receipt)
  await store.act(worker, { id, action:'step', index:0, outcome:'Matched.' })
  const sent = await store.act(worker, { action:'submit', id, sessionId:'worker', summary:'Measurements match.',
    evidence:['file:' + file], files:[{ ...proof.meta, index:0 }] })
  await store.closeout(worker, [receipt])
  await store.settled(true)
  return { id, deliveryId:sent.deliveries.at(-1).id, member }
}

test('review yield: handle the human message first and return to the same delivery exactly once', async t => {
  const input = createUserMessage({ source:{ kind:'user', rpcId:'review-priority' },
    content:[{ type:'text', text:'What time is it?' }] })
  const prompts = []
  let task
  const { rt, store, bot, agent, events, tool } = await setup(t, async ({ prompt, agent }) => {
    const review = prompt.includes('作为原派单方')
    prompts.push(review ? 'review' : 'user')
    if (!review) return
    const detail = JSON.parse(await tool.execute({ action:'get', id:task.id }, { agent }))
    assert.equal(detail.deliveryId, task.deliveryId)
    if (prompts.length === 1) {
      const turn = events.findLast(e => e.type === 'turn/start').data.turn
      rt.live.set(agent.id, { turn, info:{ kind:'bot', role:'board' }, calls:new Set() })
      try {
        agent.steer(input)
        await new Promise(resolve => setImmediate(resolve))
      } finally { rt.live.delete(agent.id) }
    } else await tool.execute({ action:'accept', id:task.id, deliveryId:detail.reviewRef }, { agent })
  })
  const { install:installSteer } = await import('../src/host/steer.js')
  const cuts = []
  rt.chatOwners = new Map([[agent.id, bot.id]])
  rt.markSteerCut = id => cuts.push(id)
  installSteer(rt)
  task = await preparePeerReview(rt, store, bot)
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.deepEqual(cuts,[agent.id])
  assert.equal(events.find(e => e.type === 'user/message' && e.data.id === input.id)?.data.source.steered,true)
  assert.deepEqual(prompts, ['review','user'])
  assert.deepEqual(events.find(e => e.type === 'turn/end').data.reason,
    { kind:'aborted', reason:{ kind:'hook', reason:'ds-bot/steer' } })
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.id === input.id).length, 1)
  const snapshot = await store.get({ user:true }, task.id)
  assert.equal(snapshot.status,'review')
  const order = await store.drive.scan()
  assert.deepEqual(order.map(row => [row.id,row.actor,row.kind]), [[task.id,bot.id,'review']])
  await Promise.all([rt.board.pollDrive(),rt.board.pollDrive()])
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.deepEqual(prompts, ['review','user','review'])
  const result = await store.get({ user:true }, task.id)
  assert.equal(result.status, 'done')
  assert.equal(result.deliveries.length, 1)
  assert.equal(result.deliveries[0].id, task.deliveryId)
  assert.deepEqual(await store.drive.scan(), [])
})

// 保留真实 DSH 回合和收件箱。用本地合成事件覆盖各种退出原因与不确定的工具结果。
for (const mode of ['read', 'no-read', 'pending', 'wrong-card', 'wrong-result', 'tool-error', 'write', 'duplicate',
  'bad-arguments', 'other-tool', 'other-hook', 'user-stop', 'parent-stop', 'retired', 'accepted', 'edited', 'changed-session']) {
  test('review yield: only a read-only foreground cut can reclaim the review - ' + mode, async t => {
    let task
    const { rt, bot, store, events, tool, agent, calls } = await setup(t, async ({ agent }) => {
      const turn = events.findLast(e => e.type === 'turn/start').data.turn
      const call = { turn, step:1, callId:'read-r', name:mode === 'other-tool' ? 'write' : 'task_board',
        arguments:mode === 'bad-arguments' ? '{' : JSON.stringify({ action:mode === 'write' ? 'rework' : 'get', id:mode === 'wrong-card' ? 'other' : task.id }) }
      const result = { turn, step:1, message:{ id:'result', role:'tool', isError:mode === 'tool-error', content:[],
        toolCallId:'read-r', source:{ kind:'tool', callId:mode === 'wrong-result' ? 'different' : 'read-r' } } }
      const emit = (type,data) => agent.session.append(type, data, type === 'tool/result' ? { surfaceOp:'append' } : undefined)
      if (mode !== 'no-read') {
        emit('tool/call', call)
        if (mode === 'duplicate') emit('tool/call', call)
        if (mode !== 'pending') emit('tool/result', result)
      }
      if (mode === 'accepted') {
        const card = JSON.parse(await tool.execute({ action:'get', id:task.id }, { agent }))
        await tool.execute({ action:'accept', id:task.id, deliveryId:card.reviewRef }, { agent })
      }
      if (mode === 'edited') await store.act({ user:true }, { id:task.id, action:'edit', notes:'Re-check the file.' })
      if (mode === 'retired') rt.isBotSession = () => false
      if (mode === 'changed-session') rt.chatOf = id => id === bot.id ? 'other' : 'worker'
      const cause = mode === 'user-stop' ? { kind:'user' } : mode === 'parent-stop' ? { kind:'parent' } :
        { kind:'hook', reason:mode === 'other-hook' ? 'unrelated' : 'ds-bot/steer' }
      agent.cancel(cause, { keepInbox:true })
    })
    task = await preparePeerReview(rt, store, bot)
    await rt.board.pollDrive()
    await agent.whenIdle()
    await rt.board.settled(true)
    assert.equal(calls.length, 1)
    const reason = events.find(e => e.type === 'turn/end').data.reason
    assert.equal(reason.kind, 'aborted', JSON.stringify(reason))
    const card = await store.get({ user:true },task.id)
    assert.equal(card.status, mode === 'accepted' ? 'done' : 'review')
    const allowed = ['read','no-read'].includes(mode)
    assert.equal((await store.drive.scan()).some(row => row.id === task.id), allowed)
    if (!allowed) {
      await rt.board.pollDrive()
      await rt.board.settled(true)
      assert.equal(calls.length, 1)
    }
  })
}

test('review yield: a submitted user task returns to its owner for verification without repeating the work', async t => {
  let id, delivery
  const { rt, store, add, tool, agent, calls } = await setup(t, async ({ agent, calls, prompt }) => {
    assert.match(prompt, /只核对已交付的这一版/)
    if (calls.length === 1) agent.cancel({ kind:'hook', reason:'ds-bot/steer' }, { keepInbox:true })
    else await tool.execute({ action:'complete', id, deliveryId:delivery }, { agent })
  })
  id = await add()
  await store.act(actor, { id, action:'step', index:1, outcome:'Verified.' })
  const sent = await store.act(actor, { id, action:'submit', complete:false, sessionId:agent.id,
    summary:'Both steps passed.', evidence:['message:output'] })
  delivery = sent.deliveries.at(-1).id
  for (const status of ['review','done']) {
    await rt.board.pollDrive()
    await agent.whenIdle()
    await rt.board.settled(true)
    const card = await store.get({ user:true }, id)
    assert.equal(card.status, status)
    assert.equal(card.deliveries.length, 1)
    assert.equal(card.progress.done, 2)
  }
  assert.equal(calls.length, 2)
  assert.deepEqual(await store.drive.scan(), [])
})

// 旧版本会把真人插话记成失败。只准在原实例的已登记记录与同一席位的完整回执相符时接回验收。
async function olderReview(t, mode) {
  const { createTaskBoard } = await import('../src/host/task-board.js')
  const { rt, bot, agent, store, ctx, calls } = await setup(t)
  const saved = ['shutdown','missing-queue','older-start'].includes(mode)
  let now = Date.now() - 420000
  const previous = createTaskBoard({ home:rt.home, now:() => now, bot:id => rt.botOf(id),
    routing:{ session:id => rt.botOf(id)?.sessionId, leader:() => bot.id, approvals:new Map() } })
  const task = await preparePeerReview(rt, previous, bot)
  const [row] = await previous.drive.scan()
  const ticket = await previous.drive.reserve(row)
  const input = 'board-' + ticket.token
  const t0 = now
  now += 40
  const started = await previous.drive.begin(ticket,bot.id,'seat')
  assert.equal(started.deliveryId,task.deliveryId)
  now += 540
  if (!saved) await previous.drive.finish(ticket,'interrupted')
  await previous.settled(true)
  const turn = 23
  const events = []
  function add(type,data,elapsed) {
    events.push({ type, data, time:t0+elapsed, seq:events.length })
  }
  add('turn/start',{turn},5)
  add('user/message',{ id:'marker', source:{ kind:'bot',form:'relay',role:'board',
    exchangeId:mode === 'other-token' ? 'board-another' : input, dsbotAdmission:{version:1} } },25)
  add('tool/call',{ turn,callId:'r',name:'task_board',arguments:JSON.stringify({action:'get',id:task.id}) },80)
  const result = { id:task.id,issuerId:bot.id,botId:'member',status:'review',deliveryId:mode === 'other-result' ? 'older' : task.deliveryId }
  if (mode !== 'pending') add('tool/result',{ turn,message:{ role:'tool',isError:false,toolCallId:'r',source:{kind:'tool',callId:'r'},
    content:[{type:'text',text:JSON.stringify(result)}] } },120)
  if (mode === 'side-effect') add('tool/call',{ turn,callId:'w',name:'write',arguments:'{}' },130)
  if (mode === 'extra-input') add('user/message',{ id:'another',source:{kind:'user'} },140)
  const termination = saved ? { kind:'disposed' } : mode === 'user-stop' ? {kind:'user'} : {kind:'hook',reason:'ds-bot/steer'}
  if (mode !== 'unfinished') add('turn/end',{ turn,reason:{kind:'aborted',reason:termination} },500)
  if (!saved) {
    add('turn/start',{turn:turn+1},550)
    add('user/message',{ id:'new',source:{kind:'user',rpcId:'input',steered:mode !== 'not-steered'} },600)
  }
  if (mode === 'gap') events[2].seq++
  if (mode === 'timeless') delete events[0].time
  if (mode === 'not-private') events[1].data.source.roomId = 'foreign'
  if (mode === 'invalid-stamp') events[1].data.source.dsbotAdmission.version = 2
  if (mode === 'late-steer') events.at(-1).time = t0 - 1
  if (mode === 'false-request') events.at(-1).data.source.rpcId = 5
  if (mode === 'second-marker') events[1].data.source.senderSessionId = 'other'
  if (mode === 'reused-call') {
    const repeated = events.slice(2,4).map(e=>structuredClone(e))
    events.splice(4,0,...repeated)
    events.forEach((e,i)=>{e.seq=i})
    events[4].time=t0+122
    events[5].time=t0+123
  }
  if (mode === 'duplicate') add('user/message',{id:'duplicate',source:events[1].data.source},700)
  const record = { botId:bot.id, turn, startSeq:mode === 'older-start' ? 3 : 0,
    since:t0+5, trigger:{ role:'board',exchangeId:input } }
  store.noteInterrupted(saved && mode !== 'missing-queue' ? [{sessionId:'seat',record}] : [])
  const reading=Promise.withResolvers(), finish=Promise.withResolvers()
  let opened=0, disposed=0
  ctx.provide('sessionQuery', {
    async observeSession(id,options) {
      assert.equal(id, 'seat')
      assert.equal(options.projectionMode, 'none')
      opened++
      if (mode === 'unavailable' || (mode === 'retry' && opened===1)) throw new Error('offline')
      if (mode === 'shutdown-read') {
        reading.resolve(options.signal)
        await finish.promise
        options.signal.throwIfAborted()
      }
      if (mode === 'concurrent-edit') await store.act({user:true},{id:task.id,action:'edit',notes:'New result needed.'})
      if (mode === 'frozen') task.member.frozen=true
      return { header:{id:mode === 'other-session' ? 'other' : 'seat'}, events, cursor:mode === 'older-cursor' ? 1 : events.at(-1).seq,
        [Symbol.dispose]() { disposed++ } }
    }
  })
  rt.board.startDrive()
  rt.board.startDrive()
  if (mode === 'shutdown-read') {
    const signal=await reading.promise
    const closing=rt.board.shutdown()
    const stopped=signal.aborted
    finish.resolve()
    await closing
    assert.equal(stopped,true)
    assert.equal(calls.length,0)
    assert.equal(disposed,0)
    return
  }
  await rt.board.settled(true)
  if (mode === 'retry') {
    assert.equal(opened,1)
    assert.equal(calls.length,0)
    assert.deepEqual(await store.drive.scan(),[])
    await rt.board.pollDrive()
    assert.equal(opened,1)
    assert.ok(rt.board.warnings.size)
    agent.followup(createUserMessage({source:{kind:'user',rpcId:'new-user'},content:[{type:'text',text:'What time is it?'}]}))
    await agent.whenIdle()
    await rt.board.settled(true)
    assert.equal(opened,2)
    assert.equal(disposed,1)
    assert.equal(calls.length,1)
    assert.equal(rt.board.warnings.size,0)
    assert.deepEqual((await store.drive.scan()).map(r=>[r.id,r.kind]),[[task.id,'review']])
    await rt.board.shutdown()
    return
  }
  const available=await store.drive.scan()
  const card=await store.get({user:true},task.id)
  assert.equal(card.status,'review')
  assert.equal(card.deliveries.length,1)
  assert.equal(calls.length,0)
  assert.equal(opened,1)
  assert.equal(disposed,mode === 'unavailable'?0:1)
  assert.deepEqual(available.map(r => [r.id,r.kind,r.actor]),['steered','shutdown'].includes(mode) ? [[task.id,'review','owner']] : [])
  await rt.board.shutdown()
}

for (const mode of ['steered','shutdown','missing-queue','older-start','pending','other-token','other-result',
  'side-effect','extra-input','user-stop','unfinished','not-steered','gap','duplicate','concurrent-edit','frozen','other-session','unavailable',
  'timeless','not-private','invalid-stamp','late-steer','false-request','second-marker','reused-call','older-cursor','retry','shutdown-read']) {
  test('review restore: prove a read-only receipt from the original private review - ' + mode,t => olderReview(t,mode))
}

for(const dependency of [false,true]) test('resolve notice matches the actual child grant: '+dependency,async t=>{
  let id,child,other
  const {rt,bot,store,add,idle,calls,tool}=await setup(t,async({agent})=>{
    const invoke=async args=>JSON.parse(await tool.execute(args,{agent}))
    assert.equal((await invoke({action:'get',id})).id,id)
    await assert.rejects(invoke({action:'get',id:other}),/本轮只允许处理已核实的原卡/)
    await assert.rejects(invoke({action:'waive',id:other,reason:'Outside scope'}),/本轮只允许处理已核实的原卡/)
    if(dependency) {
      assert.equal((await invoke({action:'get',id:child})).id,child)
      await invoke({action:'waive',id:child,reason:'The original requirement was cancelled'})
    } else {
      const result=await invoke({action:'intervene',decision:'defer',waitKind:'external',reviewInMinutes:10})
      assert.equal(result.decision,'defer')
    }
  })
  const worker={id:'member',sessionId:'other',name:'Worker',model:bot.model}
  rt.state.bots.member=worker
  rt.botOf=key=>rt.state.bots[key]
  rt.chatOf=key=>rt.botOf(key)?.sessionId
  rt.selfOf=sid=>sid==='other'?worker.id:sid==='seat'?bot.id:undefined
  const local={botId:worker.id,sessionId:worker.sessionId}
  const parent=await add()
  const offer=async inputId=>(await store.offer({...local,parentId:parent,inputId,source:'bot',
    issuerId:bot.id,messageId:'msg-'+inputId,title:'Confidential '+inputId,steps:['Check']})).id
  child=await offer(dependency?'stopped':'blocked')
  await store.act(actor,{id:parent,action:'block',allSteps:true,waitKind:'dependency',afterTaskId:child,
    reviewInMinutes:10,reason:'Awaiting a check',releaseWhen:'Dependency cleared'})
  if(dependency) {
    id=parent
    other=await offer('pending')
    await rt.board.stopped(worker.id,['stopped'],'Withdrawn')
  } else {
    id=child
    other=parent
    await store.act(local,{id,action:'register'})
    const row={id,inputId:'blocked',messageId:'msg-blocked',runId:'worker',turn:2,sessionId:'other',checkedAt:Date.now()}
    await store.admit(local,row)
    await store.act(local,{id,action:'block',reason:'Confidential hold'})
    await store.closeout(local,[row])
  }
  const [row]=await store.drive.scan()
  assert.deepEqual([row.id,row.kind,row.reason],[id,'resolve',dependency?'dependency':'incomplete'])
  assert.deepEqual(row.children??[],dependency?[child]:[])
  await rt.board.pollDrive()
  await idle()
  assert.equal(calls.length,1)
  if(dependency) assert.equal((await store.get(actor,child)).required,false)
  const [prompt]=calls
  assert.ok(prompt.includes(id))
  assert.ok(!prompt.includes(other))
  assert.doesNotMatch(prompt,/Confidential|A goal that must never/)
  if(dependency) {
    assert.match(prompt,/仅对本次指定的子卡/)
    assert.match(prompt,/waive/)
  } else {
    assert.doesNotMatch(prompt,/waive/i)
    assert.match(prompt,/不查父卡[、或]其他卡/)
    assert.match(prompt,/task_board intervene/)
    assert.match(prompt,/action=\\"intervene\\"/)
  }
})

// 原接单、收件箱、落盘与撤销路径。仅抑制前一宿主的唤醒，并用可控时间模拟保存窗口。
async function unclaimedFixture(t,pair=false) {
  const { createTaskBoard }=await import('../src/host/task-board.js')
  const { createRouting,createBoardPump }=await import('../src/host/board-pump.js')
  const start=Date.now()
  let clock=start
  t.mock.method(Date,'now',()=>clock)
  const env=await setup(t)
  const {rt,ctx,bot,agent,calls,store}=env
  const routing=createRouting(rt)
  const open=()=>createTaskBoard({home:rt.home,bot:id=>rt.botOf(id),routing})
  const old=open()
  const tasks=[]
  for(const suffix of pair?['a','b','c']:['a']) tasks.push(await preparePeerReview(rt,old,bot,suffix))
  const member=rt.state.bots.member
  member.sessionId='worker-new'
  member.segments=[{sessionId:'worker'}]
  rt.pastOwners=new Map([['worker',{botId:'member'}]])
  rt.selfOf=sid=>sid==='worker-new'?'member':sid==='seat'?bot.id:undefined
  const pump=createBoardPump(rt,{drive:old.drive,routing,warn:()=>{},observe:p=>p})
  const wake=t.mock.method(agent,'wakeDriver',()=>{})
  const path=join(rt.home,'task-board-v1.json')
  const read=async()=>JSON.parse(await readFile(path,'utf8'))
  const first=[]
  const original=old.drive.reserve
  old.drive.reserve=async row=>{
    const result=await original(row)
    if(result) {
      clock+=first.length?12:11
      first.push(result)
    }
    return result
  }
  await pump.poll()
  assert.equal(agent.inbox.nextTurn.length,1)
  assert.equal((await read()).cards.find(c=>c.id===first[0].id).drive.state,'reserved')
  clock=start+1523
  await pump.poll()
  if(pair) {
    assert.equal(first.length,2)
    clock+=1518-12
    rt.boardQueueClear=sid=>!sid
    await pump.poll()
    rt.boardQueueClear=()=>true
  }
  await pump.stop()
  const history=JSON.parse(await readFile(join(rt.home,'journal.json'),'utf8'))
  history.forEach((e,i)=>{e.seq=9541+i})
  assert.deepEqual(history.map(e=>e.type),Array(first.length*2).fill('agent/inbox/spliced'))
  assert.equal(agent.inbox.nextTurn.length,0)
  assert.equal(calls.length,0)
  const failed=await read()
  for(const [i,ticket] of first.entries()) {
    const d=failed.cards.find(c=>c.id===ticket.id).drive
    assert.equal(d.state,'failed')
    assert.equal(d.started,undefined)
    assert.equal(d.notBefore-d.ended,300000)
    assert.equal(history[i*2].data.inserted[0].source.exchangeId,'board-'+ticket.token)
    assert.equal(history[i*2+1].data.outcome,'canceled')
    assert.deepEqual([history[i*2].time-d.at,history[i*2+1].time-d.at],i?[12,1518]:[11,1523])
  }
  let third
  if(pair) {
    third=await original((await old.drive.scan())[0])
    const step=await old.drive.begin(third,bot.id,'seat')
    assert.equal(step.kind,'review')
    await old.drive.finish(third,'failed')
    const m=structuredClone(history[0].data.inserted[0])
    m.source.exchangeId='board-'+third.token
    for(const type of ['agent/inbox/spliced','user/message','agent/inbox/spliced','user/message']) {
      history.push({type,seq:9541+history.length,time:clock,data:type==='user/message'?m:{inserted:[m]}})
    }
  }
  await old.settled(true)
  clock=start+8000
  await old.shutdown()
  wake.mock.restore()
  const snapshot={header:{id:'seat'},events:history,cursor:history.at(-1).seq,[Symbol.dispose](){}}
  let onRead
  ctx.provide('sessionQuery',{async observeSession(id){
    assert.equal(id,'seat')
    if(onRead) await onRead()
    return snapshot
  }})
  async function recover(hook) {
    onRead=hook
    rt.board.startDrive()
    await rt.board.settled(true)
    assert.equal(calls.length,0)
    assert.deepEqual(await store.drive.scan(),[])
    clock=start+310000
  }
  return {...env,member,read,path,first,third,history,snapshot,recover,open,tasks,
    advance:ms=>{clock+=ms},set:at=>{clock=at}}
}

test('unclaimed review: two canceled empty markers and a started third use separate proofs',async t=>{
  const {store,first,third,read,recover,tasks,calls}=await unclaimedFixture(t,true)
  const before=await read()
  await recover()
  const resumed=await read()
  assert.deepEqual(resumed.cards.find(c=>c.id===third.id),before.cards.find(c=>c.id===third.id))
  for(const ticket of first) {
    const [row]=await store.drive.scan()
    assert.deepEqual([row?.id,row?.actor,row?.kind,row?.sessionId],[ticket.id,'owner','review','seat'])
    const candidates=await Promise.all([store.drive.reserve(row),store.drive.reserve(row)])
    assert.equal(candidates.filter(Boolean).length,1)
    const next=candidates.find(Boolean)
    assert.notEqual(next.token,ticket.token)
    assert.equal(await store.drive.begin(ticket,ticket.actor,'seat'),undefined)
    const result=await store.drive.begin(next,'owner','seat')
    assert.equal(result.deliveryId,tasks.find(e=>e.id===ticket.id).deliveryId)
    assert.equal(result.kind,'review')
    await store.drive.finish(next,'failed')
    const {drive,...actual}=(await read()).cards.find(c=>c.id===ticket.id)
    const {drive:prior,...original}=before.cards.find(c=>c.id===ticket.id)
    assert.deepEqual(actual,original)
    assert.equal(drive.unclaimedRetry,true)
  }
  assert.deepEqual(await store.drive.scan(),[])
  assert.equal(calls.length,0)
})

test('unclaimed review: second unclaimed failure remains closed after another reboot',async t=>{
  const {rt,recover,agent,calls,read,open,advance}=await unclaimedFixture(t)
  await recover()
  t.mock.method(agent,'wakeDriver',()=>{})
  await rt.board.pollDrive()
  assert.equal(agent.inbox.nextTurn.length,1)
  advance(1500)
  await rt.board.pollDrive()
  await rt.board.settled(true)
  const d=(await read()).cards[0].drive
  assert.equal(d.state,'failed')
  assert.equal(d.started,undefined)
  assert.equal(d.unclaimedRetry,true)
  await rt.board.shutdown()
  advance(310000)
  const next=open()
  let checks=0
  await next.drive.reconcileReviews(async()=>{checks++;return new Map([[d.token,{unclaimed:true}]])})
  assert.equal(checks,0)
  assert.deepEqual(await next.drive.scan(),[])
  assert.equal(calls.length,0)
})

for(const mode of ['gap','order','late','early','missing-cancel','claimed','interleaved','other-token','duplicate-token',
  'user-message','not-empty','other-room','other-source','wrong-start','wrong-target','wrong-count','wrong-outcome',
  'wrong-session','subagent','bad-cursor','stale-owner','past-conflict','disabled','frozen','changed-issuer',
  'busy-storage','recovery','bad-version','bad-key','legacy','started','bad-start','wrong-actor',
  'decision','prior','retried','earlier-end','different-cooldown','escalated','old-delivery','pause','cancel',
  'accepted','edited','during-read','frozen-during-read','new-owner-during-read']) {
  test('unclaimed review: refuse '+mode,async t=>{
    const {rt,store,member,bot,history,snapshot,recover,read,path,tasks,calls}=await unclaimedFixture(t)
    const [put,cancel]=history
    const [input]=put.data.inserted
    const {id,deliveryId}=tasks[0]
    const raw=await read()
    const card=raw.cards[0],d=card.drive
    const edit=()=>store.act({user:true},{action:'edit',id,notes:'New criteria.'})
    if(mode==='gap') cancel.seq++
    if(mode==='order') cancel.time=put.time-1
    if(mode==='early') put.time=d.at-1
    if(mode==='late') cancel.time=d.ended+1
    if(mode==='missing-cancel') history.pop()
    if(mode==='claimed') cancel.data.outcome='claimed'
    if(mode==='interleaved') history.splice(1,0,{type:'turn/start',data:{turn:3},time:put.time})
    if(mode==='other-token') input.source.exchangeId='board-wrong'
    if(mode==='duplicate-token') history.push(structuredClone(put))
    if(mode==='user-message') history.push({type:'user/message',data:input,time:cancel.time})
    if(mode==='not-empty') input.content[0].text='An actual instruction'
    if(mode==='other-room') input.source.roomId='other'
    if(mode==='other-source') input.source.senderSessionId='other'
    if(mode==='wrong-start') cancel.data.start=1
    if(mode==='wrong-target') put.data.target='next-step'
    if(mode==='wrong-count') cancel.data.removedCount=2
    if(mode==='wrong-outcome') delete cancel.data.outcome
    if(mode==='wrong-session') snapshot.header.id='other'
    if(mode==='subagent') snapshot.header.origin='subagent'
    if(['interleaved','duplicate-token','user-message'].includes(mode)) history.forEach((e,i)=>{e.seq=9541+i})
    snapshot.cursor=history.at(-1).seq-(mode==='bad-cursor'?1:0)
    if(mode==='stale-owner') rt.pastOwners.clear()
    if(mode==='past-conflict') bot.segments=[{sessionId:'worker'}]
    if(mode==='disabled') bot.disabled=true
    if(mode==='frozen') member.frozen=true
    if(mode==='changed-issuer') bot.sessionId='new-issuer'
    if(mode==='busy-storage') rt.ownsBoardStorage=()=>false
    if(mode==='recovery') rt.boardRecoveryConflict=()=>true
    if(mode==='bad-version') d.version='stale'
    if(mode==='bad-key') d.key='stale'
    if(mode==='legacy') delete card.flowVersion
    if(mode==='started') d.started=put.time
    if(mode==='bad-start') d.started=null
    if(mode==='wrong-actor') d.actor='member'
    if(mode==='decision') d.decision={decision:'retry'}
    if(mode==='prior') d.previous={state:'failed'}
    if(mode==='retried') d.unclaimedRetry=true
    if(mode==='earlier-end') d.ended=d.at-1
    if(mode==='different-cooldown') d.notBefore--
    if(mode==='escalated') d.escalated='coordinate'
    if(mode==='old-delivery') card.deliveries[0].id='other'
    await writeFile(path,JSON.stringify(raw))
    if(mode==='pause'||mode==='cancel') await store.act({user:true},{action:mode,id})
    if(mode==='accepted') await store.act({botId:bot.id},{action:'accept',deliveryId,id})
    if(mode==='edited') await edit()
    await recover(async()=>{
      if(mode==='during-read') await edit()
      if(mode==='frozen-during-read') bot.disabled=true
      if(mode==='new-owner-during-read') rt.pastOwners.clear()
    })
    assert.deepEqual(await store.drive.scan(),[])
    const result=(await read()).cards[0]
    assert.notEqual(result.drive?.state,'yielded')
    assert.equal(calls.length,0)
  })
}

test('unclaimed review: one real DSH review wake after the original cooldown, never a worker turn',async t=>{
  const {rt,store,bot,agent,tasks,calls,events,recover,read,set,advance}=await unclaimedFixture(t)
  const before=(await read()).cards[0]
  await recover()
  set(before.drive.notBefore-1)
  await rt.board.pollDrive()
  assert.equal(calls.length,0)
  assert.equal(agent.inbox.nextTurn.length,0)
  set(before.drive.notBefore)
  rt.state.questions={seat:{id:'pending'}}
  await rt.board.pollDrive()
  rt.state.questions={}
  bot.disabled=true
  await rt.board.pollDrive()
  bot.disabled=false
  rt.boardQueueClear=()=>false
  await rt.board.pollDrive()
  rt.boardQueueClear=()=>true
  assert.equal(calls.length,0)
  assert.equal(agent.inbox.nextTurn.length,0)
  await rt.board.pollDrive()
  await agent.whenIdle()
  await rt.board.settled(true)
  assert.equal(calls.length,1)
  assert.ok(calls[0].includes('作为原派单方'))
  assert.ok(calls[0].includes(tasks[0].id))
  assert.equal(events.filter(e=>e.type==='turn/start').length,1)
  const after=(await read()).cards[0]
  assert.equal(after.drive.actor,bot.id)
  assert.equal(after.drive.kind,'review')
  assert.equal(after.status,'review')
  assert.deepEqual(after.runs,before.runs)
  assert.deepEqual(after.deliveries,before.deliveries)
  advance(360000)
  assert.deepEqual(await store.drive.scan(),[])
})

test('unclaimed review: ambiguous token shared between two receipts cannot authorize either',async t=>{
  const {path,first,read,recover,store}=await unclaimedFixture(t,true)
  const db=await read()
  db.cards.find(c=>c.id===first[1].id).drive.token=first[0].token
  await writeFile(path,JSON.stringify(db))
  await recover()
  assert.deepEqual(await store.drive.scan(),[])
})

for(const change of ['edit','moved','disabled','accepted','paused','cancelled']) {
  test('unclaimed review: recheck at consumption after '+change,async t=>{
    const {rt,store,recover,bot,tasks,calls}=await unclaimedFixture(t)
    await recover()
    const {id,deliveryId}=tasks[0]
    const current=await store.drive.scan()
    assert.equal(current.length,1)
    const ticket=await store.drive.reserve(current[0])
    if(change==='edit') await store.act({user:true},{id,action:'edit',notes:'New criteria'})
    if(change==='moved') rt.pastOwners.clear()
    if(change==='disabled') bot.disabled=true
    if(change==='accepted') await store.act({botId:bot.id},{id,action:'accept',deliveryId})
    if(change==='paused') await store.act({user:true},{id,action:'pause'})
    if(change==='cancelled') await store.act({user:true},{id,action:'cancel'})
    assert.equal(await store.drive.begin(ticket,bot.id,'seat'),undefined)
    await store.drive.finish(ticket,'withdrawn')
    assert.deepEqual(await store.drive.scan(),[])
    assert.equal(calls.length,0)
  })
}

test('unclaimed review: explicit pause and unpause open a fresh mandate, separate from the failed one',async t=>{
  const {store,tasks,read}=await unclaimedFixture(t)
  const {id}=tasks[0]
  const before=(await read()).cards[0].drive
  await store.act({user:true},{action:'pause',id})
  await store.act({user:true},{action:'unpause',id})
  const [fresh]=await store.drive.scan()
  assert.equal(fresh.kind,'review')
  assert.notEqual(fresh.key,before.key)
  assert.notEqual(fresh.version,before.version)
})

test('unclaimed review: explicit rework and new submission retain their own ordinary review',async t=>{
  const {store,tasks,read,member,rt,bot,advance}=await unclaimedFixture(t)
  member.sessionId='worker'
  rt.selfOf=sid=>sid==='worker'?'member':sid==='seat'?bot.id:undefined
  const {id,deliveryId}=tasks[0]
  const before=(await read()).cards[0].drive
  const issuer={botId:bot.id,sessionId:'seat'}
  const worker={botId:'member',sessionId:'worker'}
  const {command}=await store.act(issuer,{action:'rework',id,deliveryId,reason:'Check the second sample.'})
  await store.complete(id,command.id,{inputId:command.id})
  advance(100)
  const receipt={id,inputId:command.id,runId:'new-check',messageId:'new-notice',turn:17,sessionId:'worker',checkedAt:Date.now()}
  await store.admit(worker,receipt)
  const sent=await store.act(worker,{action:'submit',id,sessionId:'worker',summary:'The second sample matches.',evidence:['message:second']})
  await store.closeout(worker,[receipt])
  const [fresh]=await store.drive.scan()
  assert.equal(fresh.kind,'review')
  assert.equal(fresh.deliveryId,sent.deliveries.at(-1).id)
  assert.notEqual(fresh.deliveryId,deliveryId)
  assert.notEqual(fresh.key,before.key)
})

test('unclaimed review: history is not opened when there is no eligible ticket',async t=>{
  const {rt,ctx,calls}=await setup(t)
  let opened=0
  ctx.provide('sessionQuery',{async observeSession(){opened++;throw new Error('unexpected history access')}})
  rt.board.startDrive()
  await rt.board.settled(true)
  assert.equal(opened,0)
  assert.equal(calls.length,0)
})

for (const mode of ['external','coordinate','partial','dependency','work','lead-work','missing','user','approval','paused']) {
  test('coordination scope - ' + mode, async t => {
    let at = Date.now(), target, child
    t.mock.method(Date,'now',()=>at)
    const lead = mode==='coordinate' || mode==='lead-work', work = mode==='work' || mode==='lead-work'
    const retry = work || mode==='missing'
    const {rt,bot,store,idle,calls,add} = await setup(t,async({agent,rt})=>{
      const use = async args => JSON.parse(await rt.teamTools[0].execute(args,{agent}))
      if (lead) await assert.rejects(use({action:'get',id:target}))
      else assert.equal((await use({action:'get',id:target})).id,target)
      const decide = (decision,waitKind,fields={})=>use({action:'intervene',decision,waitKind,...fields})
      if (retry) {
        await assert.rejects(decide('retry','external'))
        assert.deepEqual(await decide('retry','capacity'),{decision:'retry'})
      } else {
        await assert.rejects(decide('retry','capacity'),/协调资格或任务状态已变化/)
        await assert.rejects(decide('user','approval',{reason:'Check',releaseWhen:'Confirmed',reviewInMinutes:10}),/协调资格或任务状态已变化/)
        if (child) {
          assert.equal((await use({action:'get',id:child})).id,child)
          await use({action:'waive',id:child,reason:'The requirement was cancelled'})
          await assert.rejects(decide('defer','dependency',{reviewInMinutes:5}),/协调资格或任务状态已变化/)
          return
        }
        if (!lead) {
          const issuerView=await use({action:'get',id:target})
          assert.equal(issuerView.blockage,undefined)
          assert.equal(issuerView.reason,'Private hold')
          assert.equal((await rt.board.store.get({user:true},target)).blockage.kind,'external')
        }
        assert.equal((await decide('defer','external',{reviewInMinutes:6})).decision,'defer')
      }
      await assert.rejects(decide('refer','external'))
    })
    bot.sectionId='unit'
    const member={id:'hidden-actor',sessionId:'other',model:bot.model,sectionId:'unit'}
    rt.state.bots[member.id]=member
    rt.botOf=id=>rt.state.bots[id]
    rt.chatOf=id=>rt.botOf(id)?.sessionId
    rt.selfOf=sid=>sid==='other'?member.id:sid==='seat'?bot.id:undefined
    if (lead) await writeFile(join(rt.home,'board-routing-v1.json'),JSON.stringify({
      version:1,approvals:[],leaders:[{botId:member.id,leaderId:bot.id,sectionId:'unit'}]}))
    const local={botId:member.id,sessionId:member.sessionId}
    const parentId=mode==='dependency'?await add():undefined
    const {id}=await store.offer({...local,parentId,source:lead?'user':'bot',issuerId:lead?undefined:bot.id,
      inputId:'task',messageId:'source',title:'Private assignment',steps:mode==='partial'||work?['A','B']:[]})
    target=parentId??id
    if (parentId) {
      child=id
      await store.act(actor,{action:'block',id:parentId,waitKind:'dependency',afterTaskId:id,allSteps:true,
        reason:'Wait for confirmation',releaseWhen:'Child approved',reviewInMinutes:10})
      await rt.board.stopped(member.id,['task'],'Withdrawn')
    } else {
      await store.act(local,{id,action:'register'})
      const receipt={id,inputId:'task',messageId:'source',runId:'work',turn:1,sessionId:'other',checkedAt:at}
      await store.admit(local,receipt)
      if (!retry) await store.act(local,{id,action:'block',reason:'Private hold',releaseWhen:'Verified',
        waitKind:['user','approval'].includes(mode)?mode:'external',reviewInMinutes:1,
        ...(mode==='partial'?{blockedIndexes:[1]}:{allSteps:true})})
      if (work) await store.act(local,{id,action:'step',index:0,outcome:'First result'})
      await store.closeout(local,[receipt])
      if (mode==='paused') await store.act({user:true},{action:'pause',id})
      if (work || mode==='partial') {
        const [row]=await store.drive.scan()
        assert.equal(row.kind,'work')
        assert.deepEqual(row.indexes,[work?1:0])
        const ticket=await store.drive.reserve(row)
        assert.equal((await store.drive.begin(ticket,member.id,'other')).kind,'work')
        assert.equal(await store.drive.finish(ticket,'ok'),'stalled')
      }
      at+=retry||mode==='partial'?300000:60000
    }
    const current=()=>store.get({user:true},target)
    const before=await current()
    if (mode==='external') {
      assert.equal(before.status,'blocked')
      assert.deepEqual([before.blockage.all,before.blockage.incomplete,before.blockage.indexes],[true,false,[]])
      assert.equal(before.blockage.reviewAt,at)
    }
    await rt.board.pollDrive()
    if (['user','approval','paused'].includes(mode)) {
      assert.equal(calls.length,0)
      assert.deepEqual(await store.drive.scan(),[])
      assert.equal(before.followUp.state,mode==='paused'?'control':'decision')
      return
    }
    await idle()
    assert.equal(calls.length,1)
    const after=await current(), [prompt]=calls
    assert.deepEqual(after.blockage,before.blockage)
    assert.deepEqual(after.steps,before.steps)
    assert.equal(after.runs.length,before.runs.length)
    assert.doesNotMatch(prompt,/Private assignment|Private hold|hidden-actor/)
    if (lead) assert.ok(!prompt.includes(target))
    if (parentId) {
      assert.match(prompt,/waive/)
      assert.equal((await store.get(actor,child)).required,false)
    } else if (retry) {
      assert.equal(after.followUp.kind,'work')
    } else {
      assert.equal(after.followUp.state,'scheduled')
      assert.equal(after.followUp.at,at+360000)
    }
    assert.match(prompt,/task_board intervene/)
    assert.match(prompt,/action=\\"intervene\\"/)
    assert.match(prompt,/defer.+refer/)
    assert.equal(prompt.includes('retry（'),retry)
    assert.equal(prompt.includes('可选 user'),mode==='work')
    if (mode==='external'||mode==='partial') assert.match(prompt,/waitKind=external/)
    if (mode==='dependency') {
      assert.match(prompt,/waitKind=dependency/)
      assert.match(prompt,/未豁免时/)
    }
    if (lead) assert.doesNotMatch(prompt,/waitKind=external|原等待条件/)
  })
}
