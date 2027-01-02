import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskBoard } from '../src/host/task-board.js'

const user={user:true}, owner={botId:'worker'}
async function setup(t) {
  const home=await mkdtemp(join(tmpdir(),'board-loop-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  let now=1800000000000, n=0, writes=0
  const roster=new Map(['chief','worker','issuer','peer'].map(id=>[id,{id}]))
  const policy={session:(actor,room)=>roster.has(actor) ? actor+(room??'') : undefined,
    leader:()=> 'chief', approvals:new Map()}
  const open=()=>createTaskBoard({home,bot:id=>roster.get(id),inRoom:()=>true,
    now:()=>now, changed:()=>writes++, routing:policy})
  const store=open(), {drive}=store
  async function add(input={},close=true) {
    const botId=input.botId??owner.botId
    const who={botId,roomId:input.roomId}
    const row={inputId:'input-'+ ++n,source:'user',botId,title:'Sensitive title: never forward',sessionId:policy.session(botId,input.roomId),
      steps:['first','second'], ...input}
    const {id}=await store.offer(row)
    await store.act(who,{id,action:'register'})
    const receipt={id,runId:'run'+n,turn:n,sessionId:row.sessionId,inputId:row.inputId,checkedAt:now,messageId:'message'+n}
    await store.admit(who,receipt)
    await store.act(who,{id,action:'step',index:0,outcome:'private file and source'})
    if(close) await store.closeout(who,[receipt])
    now+=100
    return id
  }
  return {store,drive,open,add,policy,roster,home,advance:ms=>{now+=ms},writes:()=>writes}
}

test('one durable claim for the best actionable card, same authority at consumption, no heartbeat as progress',async t=>{
  const {store,drive,add,writes}=await setup(t)
  const low=await add(), high=await add(), running=await add({},false)
  await store.act(user,{id:high,action:'edit',importance:91,urgency:50})
  await store.act(user,{id:running,action:'edit',importance:100,urgency:100})
  const before=await store.get(user,high), n=writes()
  const choices=await drive.scan()
  assert.deepEqual(choices.map(row=>row.id),[high,low])
  assert.equal(choices[0].score,74.6)
  assert.equal(writes(),n)
  assert.equal(await drive.reserve(choices[1]),undefined)
  const claims=(await Promise.all([drive.reserve(choices[0]),drive.reserve(choices[0])])).filter(Boolean)
  assert.equal(claims.length,1)
  const ticket=claims[0]
  assert.equal(await drive.begin(ticket,'issuer','issuer'),undefined)
  assert.equal(await drive.begin(ticket,'worker','other'),undefined)
  assert.equal(await drive.begin({...ticket,token:'bogus'},'worker','worker'),undefined)
  assert.deepEqual((await drive.begin(ticket,'worker','worker')).indexes,[1])
  assert.equal(await drive.begin(ticket,'worker','worker'),undefined)
  assert.equal((await drive.scan()).length,0)
  const shown=await store.get(user,high)
  assert.equal(shown.drive,undefined)
  assert.equal(shown.lastProgressAt,before.lastProgressAt)
  await store.act(owner,{id:high,action:'step',index:1,outcome:'second result'})
  await drive.finish(ticket,'ok')
  assert.equal((await drive.scan())[0].id,high,'allow final delivery')
})

test('a different score, approval, stopped assignment or changed session invalidates reservation before use',async t=>{
  const {store,drive,add,policy}=await setup(t)
  const id=await add(), other=await add()
  const old=(await drive.scan())[0]
  await store.act(user,{id:other,action:'edit',importance:100,urgency:100})
  assert.equal(await drive.reserve(old),undefined)
  const ticket=await drive.reserve((await drive.scan())[0])
  await store.act(user,{id:other,action:'pause'})
  assert.equal(await drive.begin(ticket,'worker','worker'),undefined)
  await drive.finish(ticket,'withdrawn')
  const row=(await drive.scan())[0]
  assert.equal(row.id,id)
  policy.session=()=> 'different'
  assert.equal(await drive.reserve(row),undefined)
})

test('no repeated model wake from status prose, no unverified manager disclosure, no guessed fallback',async t=>{
  const {store,drive,add,advance,roster}=await setup(t)
  const id=await add({source:'bot',issuerId:'issuer'})
  const ticket=await drive.reserve((await drive.scan())[0])
  await drive.begin(ticket,'worker','worker')
  await store.act(owner,{id,action:'progress',outcome:'still working'})
  await drive.finish(ticket,'ok')
  await drive.finish(ticket,'ok')
  advance(3600000)
  const issue=(await drive.scan())[0]
  assert.equal(issue.actor,'issuer')
  assert.equal(issue.kind,'resolve')
  const relay=await drive.reserve(issue)
  await drive.begin(relay,'issuer','issuer')
  await drive.finish(relay,'ok')
  advance(3600000)
  const department=(await drive.scan())[0]
  assert.equal(department.actor,'chief')
  assert.equal(department.kind,'coordinate')
  const summary=await drive.begin(await drive.reserve(department),'chief','chief')
  assert.doesNotMatch(JSON.stringify(summary),/Sensitive|private|file|input-|message|issuer/)
  assert.equal(await store.get({botId:'chief'},id),undefined)
  roster.delete('chief')
  assert.equal((await drive.scan()).length,0)
})

test('a crash after queue insertion cannot retry the same owner action',async t=>{
  const {drive,store,open,add,advance,roster}=await setup(t)
  const id=await add()
  const ticket=await drive.reserve((await drive.scan())[0])
  await store.settled(true)
  const copy=open()
  assert.equal(await copy.drive.begin(ticket,'worker','worker'),undefined)
  advance(3600000)
  roster.get('chief').role='已冻结'
  assert.equal((await copy.drive.scan()).length,0)
  assert.equal((await copy.get(user,id)).followUp.state,'unassigned')
})

test('pre-upgrade cards need an exact source and version match before automated work',async t=>{
  const {store,open,add,home,policy}=await setup(t)
  const id=await add()
  await store.settled(true)
  const file=join(home,'task-board-v1.json')
  const db=JSON.parse(await readFile(file,'utf8'))
  delete db.cards[0].flowVersion
  await writeFile(file,JSON.stringify(db))
  const copy=open()
  assert.equal((await copy.drive.scan()).length,0)
  const old=(await copy.drive.audit())[0]
  assert.equal(old.id,id)
  assert.equal(old.state,'verify')
  policy.approvals.set(id,'mismatch')
  assert.equal((await copy.drive.scan()).length,0)
  policy.approvals.set(id,old.version)
  assert.equal((await copy.drive.scan())[0].id,id)
  await copy.act(owner,{id,action:'plan',steps:['new version']})
  assert.equal((await copy.drive.scan()).length,0)
})

test('the safe point is consumption, even when a score changes after the inbox was flushed',async t=>{
  const {drive,add,store}=await setup(t)
  const first=await add(),other=await add()
  await store.act(user,{action:'edit',id:first,importance:80,urgency:80})
  const ticket=await drive.reserve((await drive.scan())[0])
  assert.equal(ticket.id,first)
  await store.act(user,{action:'edit',id:other,importance:100,urgency:100})
  assert.equal(await drive.begin(ticket,'worker','worker'),undefined)
  await drive.finish(ticket,'withdrawn')
  const urgent=await drive.reserve((await drive.scan())[0])
  assert.equal(urgent.id,other)
  assert.equal((await drive.begin(urgent,'worker','worker')).id,other)
  await store.act(user,{action:'edit',id:other,importance:1,urgency:1})
  assert.deepEqual(await drive.scan(),[])
  await store.act(owner,{id:other,action:'step',index:1,outcome:'safe checkpoint'})
  await drive.finish(urgent,'ok')
  assert.equal((await drive.scan())[0].id,first)
})

test('a changed child or parent cannot reuse earlier permission to perform work',async t=>{
  const {drive,add,store}=await setup(t)
  const root=await add()
  const token=await drive.reserve((await drive.scan())[0])
  const child=await add({source:'bot',issuerId:'worker',botId:'peer',parentId:root})
  assert.ok(child)
  assert.equal(await drive.begin(token,'worker','worker'),undefined)
  await drive.finish(token,'withdrawn')
  const jobs=await drive.scan()
  const childJob=jobs.find(j=>j.id===child)
  assert.ok(childJob)
  const claim=await drive.reserve(childJob)
  await store.act(user,{id:root,action:'pause'})
  assert.equal(await drive.begin(claim,'peer','peer'),undefined)
})

async function escalation(t,initial={source:'bot',issuerId:'issuer'}) {
  const base=await setup(t)
  const {drive,add,advance}=base
  const id=await add(initial)
  const first=await drive.reserve((await drive.scan())[0])
  await drive.begin(first,'worker','worker')
  await drive.finish(first,'ok')
  advance(300001)
  const next=(await drive.scan())[0]
  const ticket=await drive.reserve(next)
  const summary=await drive.begin(ticket,next.actor,next.sessionId)
  return {...base,id,ticket,summary,handle:args=>drive.intervene(ticket,next.actor,next.sessionId,args)}
}
test('a stalled peer assignment takes a scoped issuer decision once, then escalates on a second stall',async t=>{
  const {id,store,drive,advance,ticket,summary,handle}=await escalation(t)
  assert.equal(summary.kind,'resolve')
  const retry={decision:'retry',waitKind:'capacity'}
  const before=await store.get(user,id)
  await assert.rejects(drive.intervene(ticket,'worker','issuer',retry))
  await assert.rejects(drive.intervene({...ticket,token:'bad'},'issuer','issuer',retry))
  await assert.rejects(drive.intervene(ticket,'issuer','another',retry))
  await assert.rejects(handle({decision:'retry'}))
  assert.deepEqual(await handle(retry),{decision:'retry'})
  await assert.rejects(handle(retry))
  assert.deepEqual(await drive.scan(),[])
  await drive.finish(ticket,'ok')
  const card=await store.get(user,id)
  assert.equal(card.lastProgressAt,before.lastProgressAt)
  assert.equal(card.events.at(-1).action,'intervene')
  assert.equal(card.botId,before.botId)
  assert.equal(card.issuerId,before.issuerId)
  const [row]=await drive.scan()
  assert.equal(row.actor,'worker')
  const attempt=await drive.reserve(row)
  await drive.begin(attempt,'worker','worker')
  await drive.finish(attempt,'ok')
  advance(300001)
  assert.equal((await drive.scan())[0].actor,'chief')
})
test('only the configured lead can coordinate, using fixed categories with no private text or card identifiers',async t=>{
  const {id,drive,store,advance,roster,ticket,handle,summary}=await escalation(t,{})
  assert.equal(summary.kind,'coordinate')
  assert.doesNotMatch(JSON.stringify(summary),new RegExp(id+'|worker|Sensitive'))
  await assert.rejects(handle({decision:'defer',waitKind:'external',reviewInMinutes:0}))
  await assert.rejects(handle({decision:'refer',waitKind:'anything'}))
  roster.get('chief').frozen=true
  await assert.rejects(handle({decision:'refer',waitKind:'capacity'}))
  roster.get('chief').frozen=false
  const value=await handle({decision:'defer',waitKind:'external',reviewInMinutes:12,reason:'never transfer this secret'})
  assert.deepEqual(Object.keys(value).sort(),['decision','reviewAt'])
  await drive.finish(ticket,'ok')
  assert.equal((await store.get(user,id)).followUp.state,'scheduled')
  advance(719999)
  assert.deepEqual(await drive.scan(),[])
  advance(1)
  assert.equal((await store.get(user,id)).followUp.state,'unassigned')
  assert.deepEqual(await drive.scan(),[])
  assert.doesNotMatch(JSON.stringify(await store.get(user,id)),/never transfer/)
})
test('escalation cannot clear a wait, approve itself, resume after cancellation or accept a different version',async t=>{
  const {drive,store,id,ticket,handle}=await escalation(t)
  await assert.rejects(handle({decision:'approve',waitKind:'approval'}))
  await store.act(owner,{id,action:'block',reason:'Permission required',releaseWhen:'approved by user',waitKind:'approval',allSteps:true,reviewInMinutes:50})
  await assert.rejects(handle({decision:'retry',waitKind:'capacity'}))
  await drive.finish(ticket,'ok')
  assert.equal((await store.get(user,id)).followUp.state,'decision')
  assert.deepEqual(await drive.scan(),[])
})
test('requesting a user decision is explicit and the assigned worker cannot lift it',async t=>{
  const {store,id,ticket,handle,drive}=await escalation(t)
  await assert.rejects(handle({decision:'user',waitKind:'external'}))
  await assert.rejects(handle({decision:'user',waitKind:'approval'}))
  assert.deepEqual(await handle({decision:'user',waitKind:'approval',reason:'Need a deployment decision',
    releaseWhen:'User confirmed the deployment window',reviewInMinutes:25}),{decision:'user'})
  await drive.finish(ticket,'ok')
  const card=await store.get(user,id)
  assert.equal(card.status,'blocked')
  assert.equal(card.blockage.kind,'approval')
  await assert.rejects(store.act(owner,{id,action:'resume'}))
  assert.deepEqual(await drive.scan(),[])
  await store.act(user,{id,action:'release',heldSince:card.blockage.at,reason:'Rechecked the current conditions'})
  assert.equal((await drive.scan())[0].actor,'worker')
})

test('the drive accounts for open cards without treating missing linkage as permission',async t=>{
  const {store,drive,add,policy,writes}=await setup(t)
  const pending=await store.offer({source:'bot',botId:'worker',issuerId:'issuer',inputId:'new',sessionId:'worker',title:'waiting'})
  const ongoing=await add({},false)
  const moved=await add({botId:'peer'})
  const controlled=await add()
  await store.act(user,{id:controlled,action:'pause'})
  policy.session=id=>id==='peer'?'replacement':id
  const before=writes()
  const audit=await drive.audit()
  const expected=new Map([[pending.id,'intake'],[ongoing,'closeout'],[moved,'session'],[controlled,'control']])
  assert.equal(audit.length,expected.size)
  for (const [id,hint] of expected) {
    assert.equal(audit.find(x=>x.id===id)?.state,hint)
    const view=await store.get(user,id)
    assert.equal(view.followUp.state,hint)
    assert.equal((await store.get({botId:view.botId},id)).followUp,undefined)
  }
  assert.deepEqual(await drive.scan(),[])
  assert.equal(writes(),before)
})

test('legacy blocker with missing instructions goes to its issuer only after exact verification',async t=>{
  const {store,open,home,policy,add}=await setup(t)
  const id=await add({source:'bot',issuerId:'issuer'})
  await store.act(owner,{id,action:'block',reason:'a prior hold'})
  await store.settled(true)
  const file=join(home,'task-board-v1.json')
  const data=JSON.parse(await readFile(file,'utf8'))
  delete data.cards[0].flowVersion
  delete data.cards[0].blockage
  await writeFile(file,JSON.stringify(data))
  const copy=open()
  const [prior]=await copy.drive.audit()
  assert.equal(prior.state,'verify')
  assert.deepEqual(await copy.drive.scan(),[])
  policy.approvals.set(id,prior.version)
  const [row]=await copy.drive.scan()
  assert.equal(row?.kind,'resolve')
  assert.equal(row?.actor,'issuer')
  const ticket=await copy.drive.reserve(row)
  assert.equal((await copy.drive.begin(ticket,'issuer','issuer')).reason,'incomplete')
  assert.equal((await copy.get(user,id)).status,'blocked')
  await assert.rejects(copy.drive.intervene(ticket,'issuer','issuer',{decision:'retry',waitKind:'capacity'}))
})

test('a local route loaded before it existed honors later addition, deletion, replacement and repair',async t=>{
  const home=await mkdtemp(join(tmpdir(),'board-route-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const target=join(home,'board-routing-v1.json')
  const { createRouting }=await import('../src/host/board-pump.js')
  const routing=createRouting({home,botOf:()=>({sectionId:'group'})})
  const config={version:1,leaders:[{botId:'worker',leaderId:'chief',sectionId:'group'}],
    approvals:[{id:'old',version:'a'.repeat(64)}]}
  await routing.load()
  assert.equal(routing.leader('worker'),undefined)
  await writeFile(target,JSON.stringify(config))
  await Promise.all([routing.load(),routing.load()])
  assert.equal(routing.leader('worker'),'chief')
  assert.equal(routing.approvals.get('old'),'a'.repeat(64))
  await writeFile(target,'not JSON')
  await assert.rejects(routing.load(),/JSON/)
  assert.equal(routing.approvals.size,0)
  assert.equal(routing.leader('worker'),undefined)
  config.approvals[0].version='b'.repeat(64)
  await writeFile(target,JSON.stringify(config))
  await routing.load()
  assert.equal(routing.approvals.get('old'),'b'.repeat(64))
  await rm(target)
  await routing.load()
  assert.equal(routing.leader('worker'),undefined)
  assert.equal(routing.approvals.size,0)
})

test('new owner instructions in notes invalidate the previously approved legacy version',async t=>{
  const {store,open,add,home,policy}=await setup(t)
  const id=await add()
  await store.settled(true)
  const file=join(home,'task-board-v1.json')
  const db=JSON.parse(await readFile(file,'utf8'))
  delete db.cards[0].flowVersion
  await writeFile(file,JSON.stringify(db))
  const copy=open()
  policy.approvals.set(id,(await copy.drive.audit())[0].version)
  const ticket=await copy.drive.reserve((await copy.drive.scan())[0])
  assert.ok(ticket)
  await copy.act(user,{action:'edit',id,notes:'Updated contract for the next step'})
  assert.equal(await copy.drive.begin(ticket,'worker','worker'),undefined)
  await copy.drive.finish(ticket,'withdrawn')
  assert.equal((await copy.drive.audit())[0].state,'verify')
})

for(const mode of ['old-chat','old-read','both','new-chat','new-no-read','no-session','different-thread',
    'wrong-issuer','wrong-endorsement','changed-checklist','foreign-proof','unbound-input','moved-worker',
    'active-switch','authority-removed','archived-owner','group','user']) {
  test('review after the worker changes parts: '+mode,async t=>{
    const {store,open,home,policy,add,roster}=await setup(t)
    const source=mode==='user'?'user':mode==='group'?'room':'bot'
    const id=await add({source,...(source==='bot'?{issuerId:'issuer'}:{}),...(mode==='group'?{roomId:'g'}:{})})
    const who={...owner,...(mode==='group'?{roomId:'g'}:{})}
    if(mode!=='moved-worker'){
      await store.act(who,{action:'step',id,index:1,outcome:'Second manifest checked.'})
      await store.act(who,{action:'submit',id,sessionId:policy.session('worker',who.roomId),summary:'All entries agree.',evidence:['message:result']})
    }
    await store.settled(true)
    const file=join(home,'task-board-v1.json')
    const db=JSON.parse(await readFile(file,'utf8'))
    const card=db.cards[0], delivery=card.deliveries[0]
    card.messageId='message1'
    if(!mode.startsWith('new-'))delete card.flowVersion
    if(['old-read','both','new-no-read'].includes(mode)){delete card.runs[0].checkedAt;delete card.runs[0].closeout}
    if(mode==='wrong-issuer')card.events.find(e=>e.action==='submit').by='issuer'
    if(mode==='wrong-endorsement')card.events.find(e=>e.action==='submit').detail='elsewhere'
    if(mode==='changed-checklist')card.steps[1].text='A different target'
    if(mode==='foreign-proof')delivery.sessionId='another'
    if(mode==='unbound-input')card.messageId='different'
    if(mode==='archived-owner')roster.get('worker').frozen=true
    await writeFile(file,JSON.stringify(db))
    const current=policy.session
    if(!['old-read','new-no-read'].includes(mode)){
      policy.session=(id,room)=>id==='worker'?(mode==='no-session'?undefined:'worker-new'):current(id,room)
      policy.ownsEarlierPart=(id,sid)=>mode!=='different-thread'&&id==='worker'&&sid==='worker'
    }
    const copy=open(), {drive}=copy
    const [row]=await drive.audit()
    if(!mode.startsWith('new-')) {
      assert.deepEqual(await drive.scan(),[])
      if(row?.version)policy.approvals.set(id,row.version)
    }
    const next=await drive.scan()
    if(!['both','old-chat','old-read','new-chat','active-switch','authority-removed'].includes(mode)){
      assert.deepEqual(next,[])
      return
    }
    assert.equal(next.length,1)
    assert.equal(next[0].kind,'review')
    assert.equal(next[0].actor,'issuer')
    const ticket=await drive.reserve(next[0])
    if(mode==='active-switch')policy.ownsEarlierPart=()=>false
    if(mode==='authority-removed')policy.approvals.clear()
    const order=await drive.begin(ticket,'issuer','issuer')
    if(['active-switch','authority-removed'].includes(mode)){
      assert.equal(order,undefined)
      await drive.finish(ticket,'withdrawn')
      return
    }
    assert.equal(order.deliveryId,delivery.id)
    const prior=await copy.get(user,id)
    assert.equal(prior.status,'review')
    assert.equal(prior.sessionId,'worker')
    assert.equal(prior.runs.length,1)
    await assert.rejects(copy.act(owner,{id,action:'accept',deliveryId:delivery.id}))
    await copy.act({botId:'issuer'},{id,action:'accept',deliveryId:delivery.id})
    assert.equal(await drive.finish(ticket,'ok'),'progress')
    assert.deepEqual(await drive.scan(),[])
  })
}

test('a previous private part must have one consistent owner in the live indexes',async ()=>{
  const {createRouting}=await import('../src/host/board-pump.js')
  const bots={worker:{id:'worker',sessionId:'current',segments:[{sessionId:'past'}]},issuer:{id:'issuer'}}
  const rt={state:{bots},botOf:id=>bots[id],pastOwners:new Map([['past',{botId:'worker'}]]),
    taskOwners:new Map(),groupOwners:new Map(),roomOwners:new Map(),chatOwners:new Map([['current','worker']])}
  const {ownsEarlierPart}=createRouting(rt)
  const check=value=>assert.equal(ownsEarlierPart('worker','past'),value)
  check(true)
  for(const map of [rt.chatOwners,rt.roomOwners,rt.taskOwners,rt.groupOwners]){
    map.set('past','stale')
    check(false)
    map.delete('past')
  }
  for (const entry of [undefined,{botId:'issuer'},{roomId:'r',botId:'worker'}]){
    rt.pastOwners.set('past',entry)
    check(false)
  }
  rt.pastOwners.set('past',{botId:'worker'})
  bots.worker.tasks=[{sessionId:'past'}]
  check(false)
  delete bots.worker.tasks
  bots.issuer.segments=[{sessionId:'past'}]
  check(false)
  delete bots.issuer.segments
  bots.worker.segments.push({sessionId:'past'})
  check(false)
  bots.worker.segments.pop()
  check(true)
})

test('a stalled historical review can be coordinated without revealing the owner or letting the lead accept',async t=>{
  const {store,add,drive,roster,policy,advance}=await setup(t)
  const id=await add({source:'bot',issuerId:'issuer',messageId:'message1'})
  await store.act(owner,{action:'step',id,index:1,outcome:'Second manifest checked.'})
  await store.act(owner,{action:'submit',id,sessionId:'worker',summary:'Verified both results.',evidence:['message:r']})
  policy.session=actor=>actor==='worker'?'fresh':actor
  policy.ownsEarlierPart=(actor,sid)=>actor==='worker'&&sid==='worker'
  const [request]=await drive.scan()
  assert.equal(request?.kind,'review')
  const ticket=await drive.reserve(request)
  const review=await drive.begin(ticket,'issuer','issuer')
  assert.equal(review.kind,'review')
  assert.equal(await drive.finish(ticket,'ok'),'stalled')
  advance(360000)
  const [escalate]=await drive.scan()
  assert.equal(escalate?.kind,'coordinate')
  assert.equal(escalate.actor,'chief')
  const lead=await drive.reserve(escalate)
  const scope=await drive.begin(lead,'chief','chief')
  assert.deepEqual(Object.keys(scope).sort(),['done','kind','reason','total'])
  await assert.rejects(store.act({botId:'chief'},{id,action:'accept',deliveryId:review.deliveryId}))
  await assert.rejects(drive.intervene(lead,'chief','chief',{decision:'retry',waitKind:'capacity'}))
  roster.get('worker').frozen=true
  await assert.rejects(drive.intervene(lead,'chief','chief',{decision:'refer',waitKind:'external'}))
  delete roster.get('worker').frozen
  await drive.intervene(lead,'chief','chief',{decision:'refer',waitKind:'external'})
  await drive.finish(lead,'ok')
  advance(1200000)
  assert.deepEqual(await drive.scan(),[])
  assert.equal((await store.get(user,id)).status,'review')
})

for(const reason of ['error','user-abort','unknown-end','paused','current','older','revoked','wrong-marker','bound-elsewhere','unregistered']) {
  test('aborted work with no closeout is never rerun from the title: '+reason,async t=>{
    const {store,home,add,open,policy,advance}=await setup(t)
    const id=await add({source:'bot',issuerId:'issuer',messageId:'message1'},false)
    if(reason!=='current')await store.interrupted('run1',[id],reason==='user-abort'?'aborted':'error')
    if(reason==='paused')await store.act(user,{action:'pause',id})
    await store.settled(true)
    const file=join(home,'task-board-v1.json')
    const data=JSON.parse(await readFile(file,'utf8')),c=data.cards[0]
    if(reason==='older'||reason==='revoked'){
      delete c.flowVersion
      delete c.runs[0].checkedAt
    }
    if(reason==='wrong-marker')c.events.at(-1).by='worker'
    if(reason==='unknown-end')c.events.at(-1).detail=c.reason='Waiting for an external response'
    if(reason==='bound-elsewhere')c.runs[0].messageId='other'
    if(reason==='unregistered')delete c.registeredAt
    await writeFile(file,JSON.stringify(data))
    const db=open()
    if(reason==='older'||reason==='revoked'){
      assert.deepEqual(await db.drive.scan(),[])
      const [current]=await db.drive.audit()
      assert.equal(current.state,'verify')
      policy.approvals.set(id,current.version)
    }
    const todo=await db.drive.scan()
    if(!['error','older','revoked'].includes(reason)){
      assert.deepEqual(todo,[])
      return
    }
    assert.equal(todo.length,1)
    assert.equal(todo[0].actor,'issuer')
    assert.equal(todo[0].kind,'resolve')
    const ticket=await db.drive.reserve(todo[0])
    if(reason==='revoked')policy.approvals.clear()
    const action=await db.drive.begin(ticket,'issuer','issuer')
    if(reason==='revoked'){assert.equal(action,undefined);return}
    assert.equal(action.reason,'failed-run')
    await assert.rejects(db.drive.intervene(ticket,'issuer','issuer',{decision:'retry',waitKind:'capacity'}))
    assert.equal((await db.get(user,id)).status,'blocked')
    await db.drive.intervene(ticket,'issuer','issuer',{decision:'defer',waitKind:'external',reviewInMinutes:10})
    await db.drive.finish(ticket,'ok')
    assert.deepEqual(await db.drive.scan(),[])
    const after=await db.get(user,id)
    assert.equal(after.status,'blocked')
    assert.equal(after.runs.at(-1).closeout,undefined)
    assert.deepEqual(after.steps.map(s=>!!s.done),[true,false])
    advance(600001)
    const [due]=await db.drive.scan()
    assert.equal(due.kind,'coordinate')
    const lead=await db.drive.reserve(due)
    const checked=await db.drive.begin(lead,'chief','chief')
    assert.equal(checked?.kind,'coordinate')
    assert.equal(checked.id,undefined)
    await db.drive.finish(lead,'ok')
    advance(600001)
    assert.deepEqual(await db.drive.scan(),[])
    assert.equal((await db.get(user,id)).status,'blocked')
  })
}

// 复现执行方提交后，派单席已取得验收资格，执行方才写入本回合的收尾回执。
for(const mode of ['peer','own','reserved','edited-before','edited-after','different-run','frozen','wrong-delivery','withdrawn','other-issuer','rework','session-changed','restarted']) {
  test('a review can overlap the final worker receipt: '+mode,async t=>{
    const {store,drive,add,policy,roster,open,advance}=await setup(t)
    const own=mode==='own'
    const actor=own?'worker':'issuer'
    const id=await add({messageId:'message1',...(own?{}:{source:'bot',issuerId:'issuer'})},false)
    await store.act(owner,{action:'step',id,index:1,outcome:'Compared both records.'})
    const delivery=await store.act(owner,{action:'submit',id,sessionId:'worker',summary:'Both records match.',evidence:['message:result']})
    const [job]=await drive.scan()
    assert.equal(job.kind,own?'finish':'review')
    const ticket=await drive.reserve(job)
    const begin=()=>drive.begin(ticket,actor,actor)
    if(mode!=='reserved')assert.equal((await begin()).deliveryId,delivery.deliveries.at(-1).id)
    const edit=()=>store.act(user,{id,action:'edit',notes:'Check against the updated record.'})
    if(mode==='edited-before')await edit()
    if(mode==='withdrawn')await drive.finish(ticket,'stopped')
    advance(11000)
    const receipt={id,runId:'run1',turn:1,messageId:'message1',sessionId:'worker'}
    if(mode==='different-run')receipt.runId='other'
    const writer=mode==='restarted'?open():store
    assert.deepEqual(await writer.closeout(owner,[receipt]),mode==='different-run'?[]:[{id,result:'review'}])
    assert.deepEqual(await writer.closeout(owner,[receipt]),[])
    if(mode==='reserved')assert.equal((await begin()).kind,'review')
    if(mode==='edited-after')await edit()
    if(mode==='frozen')roster.get('worker').frozen=true
    if(mode==='session-changed')policy.session=()=> 'somewhere-else'
    const who={botId:mode==='other-issuer'?'peer':actor,sessionId:actor}
    const args={id,action:own?'complete':mode==='rework'?'rework':'accept',
      deliveryId:mode==='wrong-delivery'?'wrong':delivery.deliveries.at(-1).id,reason:'Missing evidence'}
    const decide=()=>writer.act(who,args,undefined,undefined,ticket)
    if(['peer','own','reserved','different-run','rework'].includes(mode)){
      const card=await decide()
      if(mode==='rework')assert.equal(card.command.type,'rework')
      else assert.equal(card.status,'done')
      await assert.rejects(decide())
    } else {
      await assert.rejects(decide())
      assert.equal((await writer.get(user,id)).status,'review')
    }
  })
}

// 中断后的续接输入有独立消息编号。只有核对原输入、恢复事件和本次收尾才能移交。
for (const stage of ['failed','submitted']) {
  for (const mode of ['linked','legacy','legacy-revoked','prior-id','prior-input','no-receipt',
    'other-owner','other-session','old-event','missing-event','stale-turn','same-run','missing-id',
    'time-reversed','event-after','missing-read','stopped','frozen','wrong-authority',
    'start-index-lost','start-index-crossed','created-late','wrong-registration','early-read','opposite-receipt','bad-run']) {
    test('recovered assignment keeps its original scope: '+stage+' / '+mode,async t=>{
      const {store,open,home,policy,add,roster,advance}=await setup(t)
      const id=await add({source:'bot',issuerId:'issuer',messageId:'message1'},false)
      await store.interrupted('run1',[id],'aborted')
      const at=(await store.get(user,id)).runs.at(-1).at+100
      const receipt={id,inputId:'input-1',sessionId:'worker',messageId:'resumption',runId:'resumption-run',turn:3,recoveryOf:'run1',checkedAt:at}
      await store.admit(owner,receipt)
      advance(50)
      if(stage==='failed') {
        await store.interrupted(receipt.runId,[id],mode==='stopped'?'aborted':'error')
      } else {
        await store.act(owner,{action:'step',id,index:1,outcome:'Confirmed both records'})
        await store.act(owner,{action:'submit',id,sessionId:'worker',summary:'Records verified.',evidence:['message:report']})
        await store.closeout(owner,[receipt])
        policy.session=actor=>actor==='worker'?'active':actor
        policy.ownsEarlierPart=(actor,sid)=>actor==='worker' && sid==='worker' && mode!=='wrong-authority'
      }
      await store.settled(true)
      const file=join(home,'task-board-v1.json')
      const data=JSON.parse(await readFile(file,'utf8'))
      const c=data.cards[0], original=c.runs[0], next=original.recovery
      assert.equal(c.messageId,original.messageId)
      assert.notEqual(next.messageId,c.messageId)
      const event=c.events[next.eventIndex-1]
      assert.equal(event.action,'resume')
      if(mode.startsWith('legacy'))delete c.flowVersion
      if(mode==='prior-id')original.messageId='foreign'
      if(mode==='prior-input')original.inputId='foreign'
      if(mode==='no-receipt')delete original.checkedAt
      if(mode==='other-owner')event.by='issuer'
      if(mode==='other-session')original.sessionId='foreign'
      if(mode==='old-event')next.eventIndex=original.eventIndex
      if(mode==='missing-event')delete next.eventIndex
      if(mode==='stale-turn')next.turn=original.turn
      if(mode==='same-run')next.runId=original.runId
      if(mode==='missing-id')delete next.messageId
      if(mode==='time-reversed')next.at=original.at-1
      if(mode==='event-after')event.at=next.at+1
      if(mode==='missing-read')delete next.checkedAt
      if(mode==='start-index-lost')delete original.eventIndex
      if(mode==='start-index-crossed')original.eventIndex=next.eventIndex
      if(mode==='created-late')c.createdAt=original.at+1
      if(mode==='wrong-registration')c.events[original.eventIndex-1].by='peer'
      if(mode==='early-read')original.checkedAt=c.createdAt-1
      if(mode==='opposite-receipt')next.checkedAt=original.at-1
      if(mode==='bad-run')next.runId=11
      if(mode==='stopped' && stage==='submitted')c.control={type:'cancel'}
      if(mode==='frozen')roster.get('worker').frozen=true
      if(mode==='wrong-authority' && stage==='failed')policy.session=actor=>actor==='issuer'?undefined:actor
      await writeFile(file,JSON.stringify(data))
      const copy=open(), {drive}=copy
      if(mode.startsWith('legacy')) {
        assert.deepEqual(await drive.scan(),[])
        const [audit]=await drive.audit()
        assert.equal(audit.state,'verify')
        policy.approvals.set(id,audit.version)
      }
      const todo=await drive.scan()
      if(!['linked','legacy','legacy-revoked'].includes(mode)) {
        assert.deepEqual(todo,[])
        return
      }
      assert.equal(todo.length,1)
      assert.equal(todo[0].actor,'issuer')
      assert.equal(todo[0].kind,stage==='failed'?'resolve':'review')
      const ticket=await drive.reserve(todo[0])
      if(mode==='legacy-revoked')policy.approvals.delete(id)
      const result=await drive.begin(ticket,'issuer','issuer')
      if(mode==='legacy-revoked'){assert.equal(result,undefined);return}
      if(stage==='failed') {
        assert.equal(result.reason,'failed-run')
        await assert.rejects(drive.intervene(ticket,'issuer','issuer',{decision:'retry',waitKind:'capacity'}))
        await drive.intervene(ticket,'issuer','issuer',{decision:'defer',waitKind:'external',reviewInMinutes:10})
        assert.equal((await copy.get(user,id)).status,'blocked')
      } else {
        assert.equal(result.deliveryId,c.deliveries[0].id)
        const decision={id,action:'accept',deliveryId:result.deliveryId}
        await assert.rejects(copy.act(owner,decision))
        await copy.act({botId:'issuer',sessionId:'issuer'},decision,undefined,undefined,ticket)
        assert.equal((await copy.get(user,id)).status,'done')
      }
      await drive.finish(ticket,'ok')
      assert.deepEqual(await drive.scan(),[])
      assert.equal((await copy.get(user,id)).runs.length,1)
    })
  }
}

async function unreportedTask(t, options={}) {
  const fixture=await setup(t)
  const {store}=fixture
  const row={source:'bot',issuerId:'issuer',botId:'worker',sessionId:'worker',messageId:'original',
    inputId:'job',title:'Private task pending evidence',...options}
  const {id}=await store.offer(row)
  await store.act(owner,{id,action:'register'})
  const receipt={id,runId:'first-run',turn:1,sessionId:'worker',inputId:'job',checkedAt:1800000000000,messageId:'original'}
  await store.admit(owner,receipt)
  assert.deepEqual(await store.closeout(owner,[receipt]),[{id,result:'progress'}])
  return {...fixture,id}
}

test('unreported peer work without steps goes to its issuer, and only an explicit decision can allow one attempt',async t=>{
  const {store,drive,advance,id}=await unreportedTask(t)
  assert.deepEqual(await drive.scan(),[])
  advance(299999)
  assert.deepEqual(await drive.scan(),[])
  advance(1)
  const [row]=await drive.scan()
  assert.equal(row?.actor,'issuer')
  assert.equal(row?.kind,'resolve')
  assert.equal(row?.reason,'missing-progress')
  const ticket=await drive.reserve(row)
  assert.equal((await drive.begin(ticket,'issuer','issuer')).id,id)
  const decision={decision:'retry',waitKind:'capacity'}
  await assert.rejects(drive.intervene(ticket,'worker','issuer',decision))
  await assert.rejects(drive.intervene(ticket,'issuer','issuer',{...decision,waitKind:'external'}))
  assert.deepEqual(await drive.intervene(ticket,'issuer','issuer',decision),{decision:'retry'})
  await drive.finish(ticket,'ok')
  const [next]=await drive.scan()
  assert.equal(next?.actor,'worker')
  assert.equal(next?.kind,'work')
  const retry=await drive.reserve(next)
  assert.equal((await drive.begin(retry,'worker','worker')).id,id)
  assert.equal(await drive.finish(retry,'ok'),'stalled')
  assert.deepEqual(await drive.scan(),[])
  advance(300001)
  const [lead]=await drive.scan()
  assert.equal(lead?.kind,'coordinate')
  assert.equal(lead?.actor,'chief')
  const chief=await drive.reserve(lead)
  const summary=await drive.begin(chief,'chief','chief')
  assert.doesNotMatch(JSON.stringify(summary),/Private task|worker|original|issuer/)
  await assert.rejects(drive.intervene(chief,'chief','chief',decision))
  await drive.finish(chief,'ok')
  advance(300001)
  assert.deepEqual(await drive.scan(),[])
  const current=await store.get(user,id)
  assert.equal(current.reportDue,'progress')
  assert.equal(current.status,'doing')
  assert.equal(current.deliveries.length,0)
})

test('unreported peer work never uses a stale retry or overrides a pause',async t=>{
  const {store,drive,advance,id}=await unreportedTask(t)
  advance(300001)
  const [row]=await drive.scan()
  assert.equal(row?.actor,'issuer')
  const ticket=await drive.reserve(row)
  await drive.begin(ticket,'issuer','issuer')
  await drive.intervene(ticket,'issuer','issuer',{decision:'retry',waitKind:'capacity'})
  await drive.finish(ticket,'ok')
  await store.act(user,{id,action:'edit',notes:'hold this version for confirmation'})
  assert.equal((await drive.scan()).some(item=>item.actor==='worker'),false)
  await store.act(user,{id,action:'pause'})
  assert.deepEqual(await drive.scan(),[])
})

for(const [label,patch]of [
  ['missing message',{messageId:undefined}],
  ['human reminder',{source:'user',issuerId:undefined}],
  ['linked background',{links:[{kind:'background',id:'other'}]}],
]) test('unreported peer work excludes '+label,async t=>{
  const {drive,advance}=await unreportedTask(t,patch)
  advance(3600000)
  assert.deepEqual(await drive.scan(),[])
})

for(const mode of ['valid','disabled','no-registration','changed-input','wrong-event','unconfirmed','moved',
    'early-recovery','held','old','wrong-actor','missing-start','progress-later','bad-owner']) {
  test('missing progress after interrupted delivery uses the original receipt: '+mode, async t=>{
    const {store,open,advance,home,policy,roster}=await setup(t)
    const task={botId:'worker',issuerId:'issuer',sessionId:'worker',source:'bot',
      messageId:'original',inputId:'input',title:'Do not reissue this title'}
    const {id}=await store.offer(task)
    await store.act(owner,{id,action:'register'})
    await store.admit(owner,{id,runId:'run',inputId:'input',turn:1,messageId:'original',sessionId:'worker',checkedAt:1800000000000})
    await store.interrupted('run',[id],'aborted')
    advance(700)
    const receipt={id,inputId:'input',sessionId:'worker',messageId:'resumption',runId:'resumption-run',
      turn:3,recoveryOf:'run',checkedAt:1800000000700}
    await store.admit(owner,receipt)
    advance(10)
    assert.deepEqual(await store.closeout(owner,[receipt]),[{id,result:'progress'}])
    if(mode==='progress-later') await store.act(owner,{id,action:'progress',outcome:'Completed the first part'})
    await store.settled(true)
    const file=join(home,'task-board-v1.json')
    const db=JSON.parse(await readFile(file,'utf8'))
    const c=db.cards[0], primary=c.runs[0], next=primary.recovery
    if(mode==='disabled')roster.get('issuer').disabled=true
    if(mode==='no-registration')c.events[primary.eventIndex-1].by='other'
    if(mode==='changed-input')primary.inputId='other'
    if(mode==='wrong-event')c.events.at(-1).by='worker'
    if(mode==='unconfirmed')delete next.closeout
    if(mode==='moved')policy.session=id=>id==='worker'?'replacement':id
    if(mode==='early-recovery')next.checkedAt=primary.at-1
    if(mode==='held')policy.recovering=()=>true
    if(mode==='old')delete c.flowVersion
    if(mode==='wrong-actor')c.events[next.eventIndex-1].by='issuer'
    if(mode==='missing-start')c.events[primary.eventIndex].action='edit'
    if(mode==='bad-owner')primary.sessionId='other'
    await writeFile(file,JSON.stringify(db))
    const {drive}=open()
    advance(300000)
    const rows=await drive.scan()
    if(mode==='valid') {
      assert.deepEqual(rows.map(row=>[row.actor,row.kind,row.reason]),[['issuer','resolve','missing-progress']])
      const ticket=await drive.reserve(rows[0])
      await drive.begin(ticket,'issuer','issuer')
      await drive.intervene(ticket,'issuer','issuer',{decision:'defer',waitKind:'external',reviewInMinutes:12})
      await drive.finish(ticket,'ok')
      advance(719999)
      assert.deepEqual(await drive.scan(),[])
      advance(1)
      assert.equal((await drive.scan())[0]?.actor,'chief')
    } else if(mode==='progress-later') {
      assert.equal(rows.some(row=>row.reason==='missing-progress'),false)
    } else assert.deepEqual(rows,[])
  })
}

async function deferredToSameIssuer(t) {
  const env=await setup(t)
  const {store,add,policy,drive}=env
  policy.leader=()=> 'issuer'
  const id=await add({source:'bot',issuerId:'issuer',messageId:'message1'},false)
  await store.interrupted('run1',[id],'error')
  const [row]=await drive.scan()
  assert.equal(row.kind,'resolve')
  const ticket=await drive.reserve(row)
  assert.equal((await drive.begin(ticket,'issuer','issuer')).reason,'failed-run')
  await drive.intervene(ticket,'issuer','issuer',{decision:'defer',waitKind:'external',reviewInMinutes:6})
  assert.equal(await drive.finish(ticket,'ok'),'stalled')
  return {...env,id}
}

for(const mode of ['due','restart','permission','owner-moved','leader-removed','stopped','paused','missing-deadline']){
  test('same issuer and department lead can perform a due decision without replay: '+mode,async t=>{
    const {store,id,drive,policy,roster,advance,home,open}=await deferredToSameIssuer(t)
    advance(359999)
    assert.deepEqual(await drive.scan(),[])
    if(mode==='permission')roster.get('issuer').disabled=true
    if(mode==='owner-moved')policy.session=id=>id==='worker'?'replacement':id
    if(mode==='leader-removed')policy.leader=()=>undefined
    if(mode==='paused')await store.act(user,{action:'pause',id})
    if(mode==='stopped')await store.act(user,{action:'cancel',id})
    await store.settled(true)
    if(mode==='missing-deadline'){
      const p=join(home,'task-board-v1.json')
      const data=JSON.parse(await readFile(p,'utf8'))
      delete data.cards[0].drive.decision.reviewAt
      await writeFile(p,JSON.stringify(data))
    }
    const active=mode==='due'?store:open()
    advance(1)
    const due=await active.drive.scan()
    if(mode!=='due'&&mode!=='restart')return assert.deepEqual(due,[])
    assert.deepEqual(due.map(r=>[r.actor,r.kind]),[['issuer','resolve']])
    const tickets=(await Promise.all([active.drive.reserve(due[0]),active.drive.reserve(due[0])])).filter(Boolean)
    assert.equal(tickets.length,1)
    const [ticket]=tickets
    const action=await active.drive.begin(ticket,'issuer','issuer')
    assert.equal(action.reason,'failed-run')
    await assert.rejects(active.drive.intervene(ticket,'issuer','issuer',{decision:'retry',waitKind:'capacity'}))
    await active.drive.finish(ticket,'ok')
    advance(3600000)
    assert.deepEqual(await active.drive.scan(),[])
    const after=await active.get(user,id)
    assert.equal(after.status,'blocked')
    assert.equal(after.deliveries.length,0)
    assert.equal(after.runs.length,1)
  })
}

async function submittedForReview(t, peer=true) {
  const env=await setup(t)
  const {add,drive,store,policy}=env
  policy.leader=()=> 'issuer'
  const id=await add(peer ? {source:'bot',issuerId:'issuer',messageId:'message1'} : {})
  await store.act(owner,{id,action:'step',index:1,outcome:'Checked both samples.'})
  const sent=await store.act(owner,{id,action:'submit',sessionId:'worker',complete:false,
    summary:'Both samples agree.',evidence:['message:result']})
  const [row]=await drive.scan()
  assert.equal(row.id,id)
  const ticket=await drive.reserve(row)
  const review=await drive.begin(ticket,ticket.actor,ticket.sessionId)
  assert.equal(review.deliveryId,sent.deliveries.at(-1).id)
  return {...env,id,ticket,review}
}

for (const change of ['same','reopen','owner','issuer','session','pause','cancel','edited','accepted','reserved','concurrent','priority']) {
  test('review yield: a pending delivery stays bound to its original issuer - '+change,async t=>{
    const {store,drive,open,advance,policy,roster,id,ticket,review}=await submittedForReview(t)
    const before=await store.get(user,id)
    assert.equal(await drive.finish(ticket,'yielded'),'yielded')
    assert.equal(await drive.finish(ticket,'interrupted'),undefined)
    await store.settled(true)
    if (change==='owner') roster.get('worker').frozen=true
    if (change==='issuer') roster.get('issuer').frozen=true
    if (change==='session') policy.session=actor=>actor==='issuer'?'new-session':actor
    if (change==='pause'||change==='cancel') await store.act(user,{id,action:change})
    if (change==='edited') await store.act(user,{id,action:'edit',notes:'Recheck the latest report.'})
    if (change==='priority') await store.act(user,{id,action:'edit',importance:98,urgency:98})
    if (change==='accepted') await store.act({botId:'issuer'},{id,action:'accept',deliveryId:review.deliveryId})
    advance(360000)
    const active=change==='reopen'?open():store
    const choices=await active.drive.scan()
    if (!['same','reopen','reserved','concurrent','priority'].includes(change)) {
      assert.deepEqual(choices,[])
      return
    }
    assert.deepEqual(choices.map(row=>[row.id,row.actor,row.kind]),[[id,'issuer','review']])
    const request=choices[0]
    const candidates=await Promise.all([active.drive.reserve(request),active.drive.reserve(request)])
    assert.equal(candidates.filter(Boolean).length,1)
    const next=candidates.find(Boolean)
    assert.notEqual(next.token,ticket.token)
    if (change==='reserved') {
      await active.drive.finish(next,'withdrawn')
      assert.equal((await active.drive.scan())[0].kind,'review')
      return
    }
    if (change==='concurrent') {
      await active.act(user,{id,action:'edit',notes:'Changed while waiting.'})
      assert.equal(await active.drive.begin(next,next.actor,next.sessionId),undefined)
      await active.drive.finish(next,'withdrawn')
      assert.deepEqual(await active.drive.scan(),[])
      return
    }
    const work=await active.drive.begin(next,next.actor,next.sessionId)
    assert.equal(work.deliveryId,review.deliveryId)
    const after=await active.get(user,id)
    assert.equal(after.lastProgressAt,before.lastProgressAt)
    assert.equal(after.deliveries.length,1)
    assert.equal(after.status,'review')
    assert.equal(await active.drive.finish(next,'ok'),'stalled')
    advance(360000)
    assert.deepEqual(await active.drive.scan(),[])
  })
}

for (const mode of ['stopped','interrupted','other-actor','other-session','other-token','other-kind','finish','execute']) {
  test('review yield: do not infer a handoff or silently renew permission - '+mode,async t=>{
    if (mode==='execute') {
      const {drive,add,advance}=await setup(t)
      const id=await add()
      const ticket=await drive.reserve((await drive.scan())[0])
      await drive.begin(ticket,'worker','worker')
      assert.equal(await drive.finish(ticket,'yielded'),'failed')
      advance(360000)
      assert.ok(!(await drive.scan()).some(row=>row.id===id && row.actor==='worker'))
      return
    }
    const {drive,id,ticket,advance}=await submittedForReview(t,mode!=='finish')
    if (mode.startsWith('other-')) {
      const field=mode==='other-session'?'sessionId':mode.slice(6)
      await drive.finish({...ticket,[field]:'other'},'yielded')
      assert.deepEqual(await drive.scan(),[])
      return
    }
    await drive.finish(ticket,mode==='finish'?'yielded':mode)
    advance(360000)
    const items=await drive.scan()
    if(mode==='finish') assert.deepEqual(items.map(s=>[s.id,s.actor,s.kind]),[[id,'worker','finish']])
    else assert.deepEqual(items,[])
  })
}

async function failedRework(t,rounds,withParent=false) {
  const env=await setup(t)
  const {store,drive,advance}=env
  const issuer={botId:'issuer',sessionId:'issuer'}
  let parentId, at=1800000000000
  const tick=()=>{advance(10);at+=10}
  if(withParent) {
    const parent=await store.offer({source:'user',botId:'issuer',sessionId:'issuer',inputId:'parent',title:'Parent'})
    parentId=parent.id
    await store.act(issuer,{id:parentId,action:'register'})
  }
  const {id}=await store.offer({source:'bot',issuerId:'issuer',botId:'worker',sessionId:'worker',
    inputId:'input',messageId:'original',title:'Compare two reports.',parentId})
  tick()
  await store.act(owner,{id,action:'register'})
  let receipt={id,inputId:'input',messageId:'original',runId:'run',turn:1,sessionId:'worker',checkedAt:at-1}
  await store.admit(owner,receipt)
  if(withParent) {
    await store.interrupted(receipt.runId,[id],'aborted')
    tick()
    receipt={...receipt,recoveryOf:'run',runId:'resumed',turn:2,messageId:'resume',checkedAt:at}
    await store.admit(owner,receipt)
  }
  for(let i=1;i<=rounds;i++) {
    tick()
    const result=await store.act(owner,{id,action:'submit',sessionId:'worker',summary:'The totals match.',evidence:['message:report'+i]})
    await store.closeout(owner,[receipt])
    const review=await drive.reserve((await drive.scan())[0])
    const deliveryId=result.deliveries.at(-1).id
    assert.equal((await drive.begin(review,'issuer','issuer')).deliveryId,deliveryId)
    tick()
    const {command}=await store.act(issuer,{id,action:'rework',deliveryId,reason:'Check sample '+i},undefined,undefined,review)
    tick()
    await store.complete(id,command.id,{inputId:command.id})
    assert.equal(await drive.finish(review,'ok'),'progress')
    tick()
    receipt={id,inputId:command.id,runId:'run'+i,messageId:'message'+i,turn:i+2,sessionId:'worker',checkedAt:at-1}
    await store.admit(owner,receipt)
  }
  tick()
  await store.interrupted(receipt.runId,[id],'error')
  return {...env,id,parentId,issuer}
}

for(const rounds of [1,3]) {
  test('failed rework is bound to the last returned version and only its issuer: '+rounds,async t=>{
    const {store,open,id,issuer,advance,policy}=await failedRework(t,rounds,rounds===1)
    if(rounds===1)policy.leader=()=> 'issuer'
    await store.settled(true)
    const copy=open(), {drive}=copy
    const before=await copy.get(user,id)
    assert.equal(before.status,'blocked')
    assert.equal(before.runs.length,rounds+1)
    assert.equal(before.deliveries.length,rounds)
    assert.ok(before.deliveries.every(d=>d.returnedAt))
    const rows=await drive.scan()
    assert.deepEqual(rows.map(r=>[r.id,r.actor,r.kind,r.reason]),[[id,'issuer','resolve','failed-run']])
    const ticket=await drive.reserve(rows[0])
    assert.equal(await drive.reserve(rows[0]),undefined)
    assert.equal(await drive.begin(ticket,'worker','worker'),undefined)
    const job=await drive.begin(ticket,'issuer','issuer')
    assert.equal(job.reason,'failed-run')
    assert.equal(job.deliveryId,undefined)
    assert.equal(job.indexes,undefined)
    await assert.rejects(copy.act(issuer,{id,action:'accept',deliveryId:before.deliveries.at(-1).id},undefined,undefined,ticket))
    await assert.rejects(drive.intervene(ticket,'issuer','issuer',{decision:'retry',waitKind:'capacity'}))
    await drive.intervene(ticket,'issuer','issuer',{decision:'defer',waitKind:'external',reviewInMinutes:10})
    assert.equal(await drive.finish(ticket,'ok'),'stalled')
    advance(599999)
    assert.deepEqual(await drive.scan(),[])
    advance(1)
    const due=await drive.scan()
    assert.deepEqual(due.map(r=>[r.actor,r.kind,r.reason]),rounds===1?[['issuer','resolve','failed-run']]:[])
    const after=await copy.get(user,id)
    assert.equal(after.status,'blocked')
    assert.deepEqual(after.runs,before.runs)
    assert.deepEqual(after.deliveries,before.deliveries)
    assert.deepEqual(after.steps,before.steps)
  })
}

test('failed rework refuses broken provenance, stale receipts, waiting cards and unassigned issuers',async t=>{
  const {store,home,open,id,parentId,roster,policy}=await failedRework(t,3,true)
  await store.settled(true)
  const path=join(home,'task-board-v1.json')
  const baseline=JSON.parse(await readFile(path,'utf8'))
  const scan=async()=> (await open().drive.scan()).filter(row=>row.id===id)
  assert.equal((await scan())[0].reason,'failed-run')
  const invalid={
    legacy:c=>delete c.flowVersion,
    own:c=>c.issuerId=c.botId,
    source:c=>c.source='user',
    room:c=>c.roomId='room',
    isolated:c=>c.isolatedOrder=true,
    linked:c=>c.links.push({kind:'file',id:'report'}),
    added:c=>c.additions.push({inputId:'extra'}),
    controlled:c=>c.control={type:'cancel'},
    paused:c=>c.status='paused',
    dispatch:c=>c.command={type:'remind'},
    proposal:c=>c.proposal={id:'unbound'},
    external:c=>c.blockage={kind:'external',indexes:[]},
    approval:c=>c.blockage={kind:'approval',indexes:[]},
    human:c=>c.blockage={kind:'user',indexes:[]},
    waived:c=>{c.required=false;c.waiver='Not needed'},
    parent:(_,p)=>p.control={type:'pause'},
    cancelled:(_,p)=>p.status='cancelled',
    parentOwner:(_,p)=>p.botId='peer',
    child:(c,_,db)=>db.cards.push({...structuredClone(c),id:'child',parentId:c.id,required:true,status:'doing'}),
    offered:c=>c.events[0].by='other',
    recovery:c=>c.runs[0].recovery.messageId=c.messageId,
    unbound:c=>c.deliveries[0].evidence=['message:next'],
    original:c=>c.runs[0].messageId='different',
    intake:c=>delete c.runs[0].checkedAt,
    registered:c=>c.events.find(e=>e.action==='register').by='other',
    resumed:c=>c.events[c.runs[0].recovery.eventIndex-1].by='other',
    version:c=>c.lastCommand.deliveryId=c.deliveries[0].id,
    sender:c=>c.lastCommand.by='peer',
    command:c=>c.lastCommand.type='remind',
    missing:c=>delete c.lastCommand,
    failed:c=>c.lastCommand.error='unconfirmed',
    id:c=>c.lastCommand.id='different',
    reason:c=>c.lastCommand.reason='different',
    requested:c=>c.lastCommand.at++,
    returned:c=>delete c.deliveries[0].returnedAt,
    duplicate:c=>c.deliveries[1].id=c.deliveries[0].id,
    versionInput:c=>c.deliveries.at(-1).inputId=c.inputId,
    accepted:c=>c.deliveries[0].acceptedAt=c.createdAt,
    completed:c=>c.deliveries.at(-1).completedAt=c.createdAt,
    oldRun:c=>c.runs.splice(1,1),
    session:c=>c.runs[1].sessionId='foreign',
    input:c=>c.runs.at(-1).inputId=c.inputId,
    repeated:c=>c.runs.at(-1).runId=c.runs[0].recovery.runId,
    message:c=>c.runs.at(-1).messageId=c.messageId,
    turn:c=>c.runs.at(-1).turn=c.runs.at(-2).turn,
    unchecked:c=>delete c.runs.at(-1).checkedAt,
    early:c=>c.runs.at(-1).checkedAt=c.deliveries.at(-1).returnedAt-1,
    late:c=>c.runs.at(-1).checkedAt=c.runs.at(-1).at+1,
    index:c=>c.runs.at(-1).eventIndex--,
    submitted:c=>c.events.at(-5).detail=c.deliveries[0].id,
    requestedBy:c=>c.events.at(-4).by='user',
    sent:c=>c.events.at(-3).detail='different',
    started:c=>c.events.at(-2).at--,
    blocked:c=>c.events.at(-1).by='worker',
    aborted:c=>c.events.at(-1).detail=c.reason='Interrupted by operator',
    subsequent:c=>c.events.push({...c.events.at(-1),action:'resume'}),
  }
  for(const [name,change] of Object.entries(invalid)) {
    const data=structuredClone(baseline)
    change(data.cards.find(c=>c.id===id),data.cards.find(c=>c.id===parentId),data)
    await writeFile(path,JSON.stringify(data))
    assert.deepEqual(await scan(),[],name)
  }
  await writeFile(path,JSON.stringify(baseline))
  for(const actor of ['issuer','worker']) {
    roster.get(actor).frozen=true
    assert.deepEqual(await scan(),[],actor)
    delete roster.get(actor).frozen
  }
  policy.recovering=()=>true
  assert.deepEqual(await scan(),[])
  delete policy.recovering
  policy.session=id=>id==='worker'?'moved':id
  assert.deepEqual(await scan(),[])
})

test('failed rework rechecks controls, current version and authority at claim and decision time',async t=>{
  const {store,drive,id,parentId,roster,advance}=await failedRework(t,1,true)
  const [row]=await drive.scan()
  const first=await drive.reserve(row)
  roster.get('issuer').disabled=true
  assert.equal(await drive.begin(first,'issuer','issuer'),undefined)
  await drive.finish(first,'withdrawn')
  delete roster.get('issuer').disabled
  await store.act(user,{id,action:'edit',notes:'Verify the new requirements.'})
  assert.equal(await drive.reserve(row),undefined)
  const next=await drive.reserve((await drive.scan())[0])
  assert.equal((await drive.begin(next,'issuer','issuer')).reason,'failed-run')
  const defer=()=>drive.intervene(next,'issuer','issuer',{decision:'defer',waitKind:'external',reviewInMinutes:10})
  await store.act(user,{id:parentId,action:'pause'})
  await assert.rejects(defer())
  await drive.finish(next,'stopped')
  advance(3600000)
  assert.deepEqual(await drive.scan(),[])
  assert.equal((await store.get(user,id)).status,'blocked')
})

for(const outcome of ['stopped','failed','ok']) {
  test('failed rework never falls back to another seat after issuer review: '+outcome,async t=>{
    const {store,drive,id,advance,open}=await failedRework(t,1)
    const ticket=await drive.reserve((await drive.scan())[0])
    assert.equal((await drive.begin(ticket,'issuer','issuer')).kind,'resolve')
    await drive.finish(ticket,outcome)
    await store.settled(true)
    advance(3600000)
    const reopened=open()
    assert.deepEqual(await reopened.drive.scan(),[])
    assert.equal((await reopened.get(user,id)).status,'blocked')
  })
}

for(const mode of ['old','changed','same','distinct']) {
  test('coordination scope - review routing '+mode,async t=>{
    const {store,drive,add,open,policy,home,advance}=await setup(t)
    if(mode==='same') policy.leader=()=> 'issuer'
    const id=await add({source:'bot',issuerId:'issuer'})
    await store.act(owner,{action:'block',id,waitKind:'external',allSteps:true,
      reason:'Awaiting confirmation',releaseWhen:'Received and verified',reviewInMinutes:1})
    advance(59999)
    assert.deepEqual(await drive.scan(),[])
    advance(1)
    let board=store
    if(mode==='old') {
      await store.settled(true)
      const file=join(home,'task-board-v1.json')
      const data=JSON.parse(await readFile(file,'utf8'))
      delete data.cards[0].flowVersion
      await writeFile(file,JSON.stringify(data))
      board=open()
      const [old]=await board.drive.audit()
      assert.equal(old.state,'verify')
      policy.approvals.set(id,'mismatch')
      assert.deepEqual(await board.drive.scan(),[])
      policy.approvals.set(id,old.version)
    }
    const [row]=await board.drive.scan()
    assert.equal(row.reason,'overdue')
    const ticket=await board.drive.reserve(row)
    assert.equal((await board.drive.begin(ticket,'issuer','issuer')).kind,'resolve')
    const act=args=>board.drive.intervene(ticket,'issuer','issuer',args)
    const later={decision:'defer',waitKind:'external',reviewInMinutes:6}
    await assert.rejects(act({decision:'retry',waitKind:'capacity'}))
    await assert.rejects(act({...later,reviewInMinutes:0}))
    if(mode==='old'||mode==='changed') {
      if(mode==='old') policy.approvals.delete(id)
      else await store.act(user,{action:'edit',id,notes:'A new requirement'})
      await assert.rejects(act(later))
      await board.drive.finish(ticket,'ok')
      assert.equal((await board.get(user,id)).status,'blocked')
      return
    }
    await act(later)
    await assert.rejects(act(later))
    await board.drive.finish(ticket,'ok')
    advance(359999)
    assert.deepEqual(await board.drive.scan(),[])
    advance(1)
    const [next]=await board.drive.scan()
    assert.equal(next.kind,mode==='same'?'resolve':'coordinate')
    const claim=await board.drive.reserve(next)
    await board.drive.begin(claim,next.actor,next.sessionId)
    await assert.rejects(board.drive.intervene(claim,next.actor,next.sessionId,{decision:'retry',waitKind:'capacity'}))
    await board.drive.finish(claim,'ok')
    advance(300000)
    assert.deepEqual(await board.drive.scan(),[])
    const result=await board.get(user,id)
    assert.equal(result.followUp.state,'unassigned')
    assert.equal(result.status,'blocked')
    assert.equal(result.blockage.kind,'external')
    assert.equal(result.runs.length,1)
  })
}

test('coordination scope - invalid historical wait categories stay private',async t=>{
  const {store,open,add,advance,home}=await setup(t)
  const id=await add({source:'bot',issuerId:'issuer'})
  await store.act(owner,{id,action:'block',reason:'Waiting',allSteps:true,waitKind:'external',
    releaseWhen:'Verified',reviewInMinutes:1})
  await store.settled(true)
  const path=join(home,'task-board-v1.json')
  const data=JSON.parse(await readFile(path,'utf8'))
  data.cards[0].blockage.kind='Private malformed category'
  await writeFile(path,JSON.stringify(data))
  advance(60000)
  const {drive}=open()
  const [row]=await drive.scan()
  assert.equal(row.kind,'resolve')
  const claim=await drive.reserve(row)
  const result=await drive.begin(claim,row.actor,row.sessionId)
  assert.doesNotMatch(JSON.stringify(result),/Private malformed category/)
  await assert.rejects(drive.intervene(claim,row.actor,row.sessionId,{decision:'retry',waitKind:'capacity'}))
  await drive.finish(claim,'ok')
})

async function childReviewDue(t,leader,waitKind='dependency') {
  const env=await failedRework(t,1,true)
  const {store,drive,open,id,parentId,roster,home,policy,advance,issuer}=env
  const {createRouting}=await import('../src/host/board-pump.js')
  for(const seat of roster.values()) seat.sectionId='one'
  const route=createRouting({home,botOf:id=>roster.get(id)})
  const file=join(home,'board-routing-v1.json')
  const apply=async (leaderId,after)=>{
    const leaders=leaderId?[{botId:'worker',sectionId:'one',leaderId}]:[]
    await writeFile(file,JSON.stringify({version:1,leaders,approvals:[]}))
    if(after) {
      const {utimes}=await import('node:fs/promises')
      await utimes(file,new Date(after),new Date(after))
    }
    await route.load(true)
  }
  await apply(leader)
  Object.assign(policy,{leader:route.leader,unassignedSince:route.unassignedSince,stillCurrent:route.stillCurrent})
  advance(Math.max(0,Date.now()+1000-1800000000000))
  await store.admit(issuer,{id:parentId,runId:'p',inputId:'parent',sessionId:'issuer',turn:1,messageId:'p'})
  assert.equal((await store.get(user,parentId)).status,'doing')
  const [row]=await drive.scan()
  assert.deepEqual([row.id,row.actor,row.kind,row.reason],[id,'issuer','resolve','failed-run'])
  const ticket=await drive.reserve(row)
  assert.equal((await drive.begin(ticket,'issuer','issuer')).reason,'failed-run')
  const decision=await drive.intervene(ticket,'issuer','issuer',{decision:'defer',waitKind,reviewInMinutes:15})
  assert.equal(await drive.finish(ticket,'ok'),'stalled')
  await store.settled(true)
  advance(899999)
  assert.deepEqual(await drive.scan(),[])
  const before=(await drive.audit()).find(r=>r.id===id)
  assert.deepEqual([before.state,before.at],['scheduled',decision.reviewAt])
  advance(1)
  return {...env,file,apply,route,decision,live:open()}
}

test('private failed revision permits one due issuer check, never a worker retry',async t=>{
  const {id,live,advance,open,issuer}=await childReviewDue(t)
  const {drive}=live
  const before=await live.get(user,id)
  const rows=await drive.scan()
  assert.deepEqual(rows.map(r=>[r.id,r.actor,r.kind,r.reason]),[[id,'issuer','resolve','failed-run']])
  const tickets=(await Promise.all([drive.reserve(rows[0]),drive.reserve(rows[0])])).filter(Boolean)
  assert.equal(tickets.length,1)
  const [ticket]=tickets
  assert.equal(await drive.begin(ticket,'worker','worker'),undefined)
  const job=await drive.begin(ticket,'issuer','issuer')
  assert.deepEqual([job.reason,job.deliveryId,job.indexes,job.children],['failed-run',undefined,undefined,undefined])
  assert.equal(drive.decisionHint(ticket).canRetry,false)
  await assert.rejects(drive.intervene(ticket,'issuer','issuer',{decision:'retry',waitKind:'capacity'}))
  await assert.rejects(live.act(issuer,{id,action:'accept',deliveryId:before.deliveries[0].id},undefined,undefined,ticket))
  assert.equal(await drive.finish(ticket,'ok'),'stalled')
  await live.settled(true)
  advance(3600000)
  assert.deepEqual(await open().drive.scan(),[])
  const after=await live.get(user,id)
  assert.equal(after.status,'blocked')
  for(const k of ['runs','deliveries','steps','events']) assert.deepEqual(after[k],before[k])
})

test('private failed revision requires a verified active parent, original card, issuer and due event',async t=>{
  const {id,parentId,home,open,roster,policy}=await childReviewDue(t)
  const path=join(home,'task-board-v1.json')
  const snapshot=JSON.parse(await readFile(path,'utf8'))
  const scan=async()=>(await open().drive.scan()).filter(r=>r.id===id)
  assert.equal((await scan()).length,1)
  const invalid={
    legacy:c=>delete c.flowVersion, paused:c=>c.status='paused', stopped:c=>c.drive.state='stopped',
    wait:c=>c.blockage={kind:'user'}, approved:c=>c.deliveries[0].acceptedAt=c.createdAt,
    approval:c=>c.blockage={kind:'approval'}, isolated:c=>c.isolatedOrder=true,
    veto:c=>c.control={type:'cancel'}, stale:c=>c.notes='New instructions',
    optional:c=>c.required=false, waived:c=>c.waiver='not needed', parent:(_,p)=>p.status='paused',
    parentOwner:(_,p)=>p.botId='peer', parentHold:(_,p)=>p.status='blocked',
    isolatedParent:(_,p)=>p.isolatedOrder=true, parentControl:(_,p)=>p.control={type:'pause'},
    noScope:c=>delete c.drive.escalated, held:c=>c.drive.previous={state:'running'},
    actor:c=>c.drive.actor='chief', session:c=>c.drive.sessionId='other',
    changed:c=>c.drive.version='a'.repeat(64), event:c=>c.events.at(-1).by='worker',
    staleDeadline:c=>c.drive.notBefore++, noStart:c=>delete c.drive.started,
    laterStart:c=>c.drive.started=c.drive.decision.at+1, noFinish:c=>delete c.drive.ended,
    alteredKind:c=>c.drive.decision.kind='external', rejected:c=>c.drive.state='failed',
  }
  for(const [name,change] of Object.entries(invalid)) {
    const data=structuredClone(snapshot)
    change(data.cards.find(c=>c.id===id),data.cards.find(c=>c.id===parentId))
    await writeFile(path,JSON.stringify(data))
    assert.deepEqual(await scan(),[],name)
  }
  await writeFile(path,JSON.stringify(snapshot))
  for(const actor of ['issuer','worker'])for(const flag of ['frozen','disabled','archived']){
    roster.get(actor)[flag]=true
    assert.deepEqual(await scan(),[],actor+flag)
    delete roster.get(actor)[flag]
  }
  policy.recovering=()=>true
  assert.deepEqual(await scan(),[])
  delete policy.recovering
  assert.equal((await scan()).length,1)
})

for(const mode of ['other','removed','mismatch','missing','corrupt','external','reserve','begin','decide']){
  test('private failed revision rejects changed scope: '+mode,async t=>{
    const lead=mode==='removed'?'issuer':['other','mismatch'].includes(mode)?'chief':undefined
    const {live,roster,apply,route,file,decision}=await childReviewDue(t,lead,mode==='external'?'external':'dependency')
    const {drive}=live
    if(mode==='removed')await apply(undefined,decision.reviewAt)
    if(mode==='mismatch')roster.get('chief').sectionId='two'
    if(mode==='missing'){await rm(file);await route.load(true)}
    if(mode==='corrupt'){await writeFile(file,'{');await assert.rejects(route.load(true))}
    if(!['reserve','begin','decide'].includes(mode))return assert.deepEqual(await drive.scan(),[])
    const [row]=await drive.scan()
    assert.equal(row?.kind,'resolve')
    if(mode==='reserve'){
      await writeFile(file,'{}')
      return assert.equal(await drive.reserve(row),undefined)
    }
    const ticket=await drive.reserve(row)
    if(mode==='begin'){
      await writeFile(file,'{}')
      assert.equal(await drive.begin(ticket,'issuer','issuer'),undefined)
      return drive.finish(ticket,'withdrawn')
    }
    assert.equal((await drive.begin(ticket,'issuer','issuer')).reason,'failed-run')
    await apply('chief',decision.reviewAt)
    await assert.rejects(drive.intervene(ticket,'issuer','issuer',{decision:'defer',waitKind:'dependency',reviewInMinutes:15}))
    await drive.finish(ticket,'stopped')
  })
}
