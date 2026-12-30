import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/resume.js'

// 运行真正的恢复入口。模拟繁忙席位和已经结束的回合，不向模型发起请求。
async function startup(t,{queue=false,damaged=false,finished=false,peer=false,prepare,check}={}) {
  const home = await mkdtemp(join(tmpdir(), 'board-resume-order-'))
  const record = (botId,turn) => ({ botId,turn,startSeq:turn*100,since:Date.now()-1000,
    ...(botId==='human'?{}:{trigger:{role:'request',exchangeId:botId+'-'+turn,senderSessionId:'lead'}}) })
  const recoveryTurns = []
  for (const [id,count] of [['history',7],['old',5],['other',4],['main',1],['human',1],['small',1]]) {
    for (let turn=1;turn<=count;turn++) recoveryTurns.push({sessionId:id,record:record(id,turn)})
  }
  const turns = { working:record('working',101), active:record('active',102) }
  const file = join(home,'inflight.json')
  const queued=queue?{waiting:[{at:Date.now(),args:{fromId:'main',toId:'waiting',sessionId:'waiting',
    exchangeId:'in-progress',role:'request',text:'Review the change'}}]}:{}
  const input=damaged ? {old:[null,{}, {args:{exchangeId:'removed',toId:'gone'}}],...queued} : queued
  await writeFile(file,JSON.stringify({turns,recoveryTurns,queued:input,scheduleRecoveries:{}}))
  const ids = [...new Set([...recoveryTurns.map(x=>x.sessionId),...Object.keys(turns),...Object.keys(queued)])]
  const bots = Object.fromEntries(ids.map(id=>[id,{id,sessionId:id,name:id}]))
  const live = new Map(ids.map(id=>[id,{id,status:'running',session:{id,snapshotEvents:()=>[]},
    inbox:{nextTurn:[],nextStep:[],hasPending:false}}]))
  if (queue) live.get('waiting').inbox.nextTurn.push({id:'delivery',source:{kind:'bot',exchangeId:'in-progress'}})
  let reads=0, lookups=0
  if (finished) {
    const done=live.get('working')
    done.status='idle'
    const source={kind:'bot', ...turns.working.trigger, peerRequest:peer}
    const log=[
      {seq:0,type:'turn/start',data:{turn:101}},
      {seq:1,type:'user/message',data:{source,id:'input',text:'Review'}},
      {seq:2,type:'turn/end',data:{turn:101,reason:{kind:'completed'}}}
    ]
    done.session.snapshotEvents=()=>{reads++;return log}
  }
  const ctx = fakeContext({services:{agents:live,sessions:{get:id=>live.get(id)?.session},sessionQuery:{}}})
  const failures = [], seen = new Set(), invalid = []
  const done = Promise.withResolvers()
  const rt = {ctx,home,state:{bots,rooms:{}},groupOwners:new Map(),chatOwners:new Map(ids.map(id=>[id,id])),
    workOf:()=>{lookups++;return 'done'}, ownsWork:()=>false,
    taskOwners:new Map(),live,load:async()=>{},save:async()=>{},readOnly:()=>undefined,
    warn:(...args)=>{failures.push(args);if(args[0]?.includes('picking up interrupted work failed'))done.reject(new Error(String(args[1])))},
    noteFailure:issue=>failures.push(issue),
    isLegacyGroupContext:id=>{if(!id)invalid.push(id);return false},
    chatOf:id=>id, selfOf:id=>id, isMain:id=>id==='main', isBotSession:id=>live.has(id),botOf:id=>bots[id],
    resolveAgent:async id=>{seen.add(id);return live.get(id)},
    deliver:async()=>failures.push('unexpected delivery'),reconcileTasksAfterRestart:async()=>{},
    settleRoomBatches:async()=>{},reconcileCanceledDirectWorks:async()=>{},recoverStagedPrivateReplies:async()=>{},
    reconcileLostWorks:()=>done.resolve()}
  const timer=setTimeout(()=>done.reject(new Error('startup did not finish')),8000)
  t.after(async()=>{clearTimeout(timer);await ctx.dispose();await rm(home,{force:true,recursive:true})})
  const installed=prepare?.(rt)
  if (finished) rt.state.views={working:{}}
  install(rt)
  installed?.()
  await done.promise
  check?.(rt)
  await ctx.dispose()
  assert.deepEqual(failures,[])
  const saved=JSON.parse(await readFile(file,'utf8'))
  if (finished) {
    assert.ok(!saved.recoveryTurns.some(x=>x.sessionId==='working'))
    assert.equal(lookups,peer?0:1)
    delete turns.working
  }
  assert.equal(saved.recoveryTurns.length,recoveryTurns.length+Object.keys(turns).length)
  for(const row of recoveryTurns) assert.ok(saved.recoveryTurns.some(x=>x.sessionId===row.sessionId&&x.record.turn===row.record.turn))
  for(const [id,value]of Object.entries(turns))assert.deepEqual(saved.recoveryTurns.find(x=>x.sessionId===id).record,value)
  if (queue) {
    assert.deepEqual(saved.queued,queued)
    assert.deepEqual(live.get('waiting').inbox.nextTurn.map(m=>m.id),['delivery'])
  }
  return {order:[...seen],invalid,reads}
}

test('resume priority: current interruptions precede retained history after human and main sessions',async t=>{
  const {order}=await startup(t)
  assert.deepEqual(order.slice(0,2),['human','main'])
  assert.deepEqual(new Set(order.slice(2,4)),new Set(['working','active']))
  assert.deepEqual(order.slice(4),['history','old','other','small'])
})
test('resume priority: existing inbox items and queued work are preserved ahead of historical sessions',async t=>{
  const {order,invalid}=await startup(t,{queue:true})
  assert.deepEqual(order.slice(0,2),['human','main'])
  assert.deepEqual(new Set(order.slice(2,5)),new Set(['working','active','waiting']))
  assert.deepEqual(order.slice(5),['history','old','other','small'])
  assert.deepEqual(invalid,[])
})

test('resume priority: invalid queue entries cannot stop recovery or jump the line',async t=>{
  const {order,invalid}=await startup(t,{queue:true,damaged:true})
  assert.deepEqual(new Set(order.slice(2,5)),new Set(['working','active','waiting']))
  assert.deepEqual(order.slice(5),['history','old','other','small'])
  assert.deepEqual(invalid,[])
})

for (const peer of [false,true]) {
  test('resume priority: one snapshot settles a completed request, peer='+peer,async t=>{
    const {reads}=await startup(t,{finished:true,peer})
    assert.equal(reads,1)
  })
}

test('resume priority: every worker must claim a real session after yielding',async t=>{
  const {order,invalid}=await startup(t)
  assert.equal(order.length,8)
  assert.deepEqual(invalid,[])
})

test('a retained older turn protects its own work without monopolizing all later board tasks on the seat', async t=>{
  let checked=false
  await startup(t,{queue:true,check:rt=>{
    assert.equal(rt.boardQueueClear(),true)
    assert.equal(rt.boardQueueClear('waiting'),false)
    const free=rt.live.get('history')
    free.status='idle'
    assert.equal(rt.boardQueueClear('history'),true)
    const base={botId:'history',sessionId:'history',inputId:'new',messageId:'new-message',
      runs:[{inputId:'new',turn:35,sessionId:'history'}],additions:[]}
    assert.equal(rt.boardRecoveryConflict(base),false)
    assert.equal(rt.boardRecoveryConflict({...base,inputId:'history-4'}),true)
    assert.equal(rt.boardRecoveryConflict({...base,runs:[{turn:3,sessionId:'history'}]}),true)
    assert.equal(rt.boardRecoveryConflict({...base,additions:[{inputId:'history-7'}]}),true)
    assert.equal(rt.boardRecoveryConflict({...base,runs:[{turn:2,sessionId:'other-chat'}]}),false)
    rt.state.questions={history:{id:'approval'}}
    assert.equal(rt.boardQueueClear('history'),false)
    checked=true
  }})
  assert.equal(checked,true)
})

for (const [label,code,keep] of [
  ['explicit board rejection','BOARD_DELIVERY_REFUSED',false],
  ['temporary delivery failure','TEMPORARY_DELIVERY_FAILURE',true],
  ['temporary board storage failure','BOARD_DELIVERY_REFUSED',true],
  ['retired review recipient','WORK_REVIEW_STALE',false],
]) test('restart respects '+label+' on the affected entry without changing another queue item',async t=>{
  const home=await mkdtemp(join(tmpdir(),'resume-board-rejection-'))
  const file=join(home,'inflight.json')
  const item=key=>({at:Date.now(),args:{fromId:'caller',toId:'worker',sessionId:'worker',exchangeId:key,
    role:'request',text:'Verify a different report',boardAssignment:{assignment:true,parentId:'T-123456789abc'}}})
  const retained=item('waiting'),failed=item('rejected')
  if (code==='WORK_REVIEW_STALE') {
    delete failed.args.boardAssignment
    Object.assign(failed.args,{role:'reply',workAlert:true,parentExchangeId:'assigned'})
  }
  await writeFile(file,JSON.stringify({turns:{},queued:{worker:[failed,retained]},scheduleRecoveries:{},recoveryTurns:[]}))
  const bots=Object.fromEntries(['caller','worker'].map(id=>[id,{id,sessionId:id,name:id}]))
  const agents=new Map(Object.keys(bots).map(id=>[id,{id,status:'running',session:{id,snapshotEvents:()=>[]},
    inbox:{nextTurn:[],nextStep:[],hasPending:false}}]))
  agents.get('worker').inbox.nextTurn.push({id:'stay',source:{kind:'bot',exchangeId:'waiting'}})
  const messages=[], errors=[], warnings=[], setup=[]
  const ctx=fakeContext({services:{agents,sessions:{get:id=>agents.get(id)?.session},sessionQuery:{}}})
  const done=Promise.withResolvers()
  const rt={ctx,home,state:{bots,rooms:{}},groupOwners:new Map(),chatOwners:new Map(Object.keys(bots).map(id=>[id,id])),
    taskOwners:new Map(),live:agents,load:async()=>{},save:async()=>{},readOnly:()=>undefined,
    warn:(...args)=>warnings.push(args),noteFailure:info=>errors.push(info),isLegacyGroupContext:()=>false,
    chatOf:id=>id,selfOf:id=>id,isMain:()=>false,isBotSession:id=>agents.has(id),botOf:id=>bots[id],
    resolveAgent:async id=>agents.get(id),deliver:async args=>{
      messages.push(args.exchangeId)
      assert.equal(args.resent,true)
      throw Object.assign(new Error(keep?'temporary':'Parent unavailable'),{code})
    },reconcileTasksAfterRestart:async()=>{},settleRoomBatches:async()=>{},
    reconcileCanceledDirectWorks:async()=>{},recoverStagedPrivateReplies:async()=>{},
    board:{store:{preparePeerWork:async()=>{await Promise.resolve();setup.push('board')}}},
    reconcileLostWorks:()=>{setup.push('work');done.resolve()}}
  const timer=setTimeout(()=>done.reject(new Error('no restart result')),8000)
  t.after(async()=>{clearTimeout(timer);await ctx.dispose();await rm(home,{recursive:true,force:true})})
  install(rt)
  await done.promise
  await ctx.dispose()
  assert.deepEqual(messages,['rejected'])
  assert.deepEqual(setup,['board','work'])
  assert.equal(agents.get('worker').inbox.nextTurn.length,1)
  const snapshot=JSON.parse(await readFile(file,'utf8'))
  assert.deepEqual(snapshot.queued.worker,keep?[failed,retained]:[retained])
  if (!keep) {
    assert.equal(errors.length,1)
    assert.equal(errors[0].code,code)
    assert.doesNotMatch(JSON.stringify(errors),/Verify a different report|T-123456789abc/)
  } else assert.ok(warnings.length>0)
})

for (const [label, change, wakes] of [
  ['retained gate alone',()=>{},0],
  ['gate with a new turn',inbox=>inbox.nextTurn.push({id:'turn',source:{kind:'user'}}),1],
  ['gate with a new step',inbox=>inbox.nextStep.push({id:'step',source:{kind:'user'}}),1],
  ['no engine signal',inbox=>{delete inbox.hasRunnablePending},1],
  ['runnable gate',inbox=>{inbox.hasRunnablePending=true},1],
  ['unrecognized context',inbox=>{inbox.nextStep[0].source.extra='unknown'},1],
]) test('startup inbox: '+label,async t=>{
  const inbox={nextTurn:[],nextStep:[gateMessage()],hasPending:true,hasRunnablePending:false}
  change(inbox)
  const saved=structuredClone(inbox)
  let balanced=0,awakened=0
  await startup(t,{prepare:rt=>{
    const id='quiet'
    rt.state.bots[id]={id,name:id,sessionId:id}
    rt.chatOwners.set(id,id)
    rt.live.set(id,{id,inbox,status:'idle',phase:{kind:'idle'},session:{id,snapshotEvents:()=>[]},
      wakeDriver:()=>awakened++})
    return ()=>{
      const balance=rt.balancePriority
      rt.balancePriority=a=>{if (a.id===id) balanced++;return balance(a)}
    }
  }})
  assert.equal(awakened,wakes)
  assert.equal(balanced,wakes)
  assert.deepEqual(inbox,saved)
})

function gateMessage() {
  return {id:'gate',role:'user',source:{kind:'harness-policy-gate'},content:[{type:'text',text:'Retained context'}]}
}

test('startup inbox: a retained gate cannot settle an interrupted turn without a user message',async t=>{
  const events=[
    {seq:100,type:'turn/start',data:{turn:1}},
    {seq:101,type:'turn/end',data:{turn:1,reason:{kind:'aborted',reason:{kind:'disposed'}}}},
  ]
  let wake=0
  await startup(t,{prepare:rt=>{
    const a=rt.live.get('human')
    a.session.snapshotEvents=()=>events
    Object.assign(a,{status:'idle',phase:{kind:'idle'},wakeDriver:()=>wake++,
      inbox:{nextTurn:[],nextStep:[gateMessage()],hasPending:true,hasRunnablePending:false}})
  }})
  assert.equal(wake,0)
})

const stoppedByPlatform = {kind:'aborted',reason:{kind:'hook',reason:'ds-bot/stopped'}}

for (const mode of ['live', 'reboot', 'other hook']) test('schedule stop is retained once without replay / '+mode, async t => {
  const home = await mkdtemp(join(tmpdir(), 'stopped-schedule-'))
  const file = join(home, 'inflight.json')
  const expected = mode !== 'other hook'
  const reason = expected ? stoppedByPlatform : {kind:'aborted',reason:{kind:'hook',reason:'ds-bot/steer'}}
  const history = [
    {type:'turn/start',seq:1,time:100,data:{turn:7}},
    {type:'user/message',seq:2,time:101,data:{id:'order',source:{kind:'schedule',via:'platform-alert-outbox'},content:[{type:'text',text:'Private sample'}]}},
    {type:'turn/end',seq:3,time:102,data:{turn:7,reason}},
  ]
  const prior = {rootMessageId:'order',turn:7,startSeq:1,at:101}
  await writeFile(file,JSON.stringify({turns:{},queued:{},scheduleRecoveries:mode==='live'?{}:{seat:{order:prior}}}))
  t.after(()=>rm(home,{recursive:true,force:true}))
  async function boot(emit) {
    const records = emit ? [] : [...history]
    const warnings=[], errors=[], sent=[]
    const session = {id:'seat',snapshotEvents:()=>records}
    const agent = {id:'seat',session,status:'idle',phase:{kind:'idle'},
      inbox:{nextTurn:[],nextStep:[],hasPending:false,locate:()=>false,append:()=>sent.push('appended')},
      wakeDriver:()=>sent.push('wake')}
    const agents = new Map([['seat',agent]])
    const ctx = fakeContext({services:{agents,sessions:{get:()=>session},sessionQuery:{}}})
    const bot={id:'seat',name:'seat',sessionId:'seat'}
    const done=Promise.withResolvers()
    const rt={ctx,home,state:{bots:{seat:bot},rooms:{}},groupOwners:new Map(),chatOwners:new Map([['seat','seat']]),
      taskOwners:new Map(),live:new Map(),load:async()=>{},save:async()=>{},readOnly:()=>undefined,
      warn:(...args)=>errors.push(args),noteFailure:issue=>warnings.push(issue),isLegacyGroupContext:()=>false,
      chatOf:id=>id,selfOf:id=>id,isBotSession:id=>id==='seat',botOf:id=>id==='seat'?bot:undefined,
      resolveAgent:async()=>agent,deliver:async()=>sent.push('delivery'),reconcileTasksAfterRestart:async()=>{},
      settleRoomBatches:async()=>{},reconcileCanceledDirectWorks:async()=>{},recoverStagedPrivateReplies:async()=>{},
      reconcileLostWorks:()=>done.resolve()}
    const timer=setTimeout(()=>done.reject(new Error('startup did not finish')),8000)
    try {
      install(rt)
      await done.promise
      if (emit) for (const event of history) {
        records.push(event)
        for (const listener of ctx.listeners.get('session/event')??[]) await listener(session,event)
      }
    } finally {
      clearTimeout(timer)
      await ctx.dispose()
    }
    assert.deepEqual(errors,[])
    assert.deepEqual(sent,[])
    const saved=JSON.parse(await readFile(file,'utf8'))
    assert.doesNotMatch(JSON.stringify([saved.scheduleReviews,warnings]),/Private sample/)
    if (expected) {
      const row={sessionId:'seat',rootMessageId:'order',originTurn:7,turn:7,inputId:'order',code:'SCHEDULE_STOPPED'}
      assert.deepEqual(saved.scheduleReviews,{[JSON.stringify(['seat','order'])]:row})
      assert.deepEqual(saved.scheduleRecoveries,{})
    } else {
      assert.deepEqual(saved.scheduleReviews??{},{})
      assert.deepEqual(saved.scheduleRecoveries,{seat:{order:prior}})
    }
    return warnings.map(e=>e.code)
  }
  assert.deepEqual(await boot(mode==='live'),[expected?'SCHEDULE_CONTINUATION_REVIEW':'SCHEDULE_RECOVERY_UNKNOWN'])
  assert.deepEqual(await boot(false),expected?[]:['SCHEDULE_RECOVERY_UNKNOWN'])
})
