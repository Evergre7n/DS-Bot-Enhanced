import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as scoring from '../src/shared/board-stats.js'
import { createTaskBoard } from '../src/host/task-board.js'

const user = { user:true }, owner = { botId:'owner' }
const hour = 3600000
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'dsbot-order-'))
  t.after(() => rm(home,{ recursive:true, force:true }))
  let time = 1800000000000, input = 0
  const open = () => createTaskBoard({ home, bot:id => ({ id, name:id }), inRoom:() => true, now:() => time })
  const store = open()
  async function add(options = {}, advance = true) {
    time++
    const who = { ...owner, roomId:options.roomId }
    const { id } = await store.offer({ botId:owner.botId, source:'user', title:'Review the request', sessionId:'s',
      inputId:'m' + ++input, ...options })
    if (advance) {
      await store.act(who,{ id, action:'register' })
      await store.act(who,{ id, action:'start' })
    }
    return id
  }
  const rate = (id,importance,urgency,who = owner) => store.act(who,{ action:'score',id,importance,urgency })
  return { open, store, add, rate, now:() => time, advance:ms => { time += ms } }
}

test('quantified task priority uses a 60/40 scale with a monotonic deadline floor and stable ties', () => {
  const { taskScore, rankTasks } = scoring
  const now = 1800000000000
  const base = { id:'a', rating:{ importance:85, urgency:20 }, createdAt:4, updatedAt:99 }
  assert.equal(taskScore(base,now).score,59)
  assert.equal(taskScore({ ...base, rating:{ importance:0, urgency:0 } },now).score,0)
  assert.equal(taskScore({ ...base, rating:{ importance:100, urgency:100 } },now).score,100)
  assert.equal(taskScore({ ...base, rating:{ importance:87, urgency:11 } },now).score,56.6)
  const values = [200,168,96,72,48,24,7,6,1,0,-1].map(h => taskScore({ ...base, dueAt:now+h*hour },now).urgency)
  assert.deepEqual(values.slice(-4),[90,98,100,100])
  assert.deepEqual(values,[...values].sort((a,b) => a-b))
  assert.equal(values[0],20)
  const b = { ...base,id:'b',createdAt:2 }, c = { ...base,id:'c',createdAt:2,updatedAt:9999 }
  const cards = Object.freeze([c,base,b])
  assert.deepEqual(rankTasks(cards,now).map(x=>x.id),['b','c','a'])
  assert.ok(taskScore({priority:'urgent'},now).score>taskScore({priority:'high'},now).score)
  assert.ok(taskScore({priority:'high'},now).score>taskScore({priority:'normal'},now).score)
  assert.ok(taskScore({priority:'normal'},now).score>taskScore({priority:'low'},now).score)
})

test('the assigned Bot rates at registration, user overrides survive re-rating, notes, and restart', async t => {
  const { store,open,add,rate,advance } = await fixture(t)
  const id = await add()
  const initial = await store.get(owner,id)
  assert.equal(initial.rating.by,'owner')
  assert.ok(initial.rating.at === initial.registeredAt)
  advance(100)
  const bot = await rate(id,90,25)
  assert.equal(bot.ranking.score,64)
  assert.equal(bot.lastProgressAt,initial.lastProgressAt)
  const edited = await store.act(user,{ action:'edit',id,importance:5,urgency:0 })
  assert.equal(edited.ranking.score,3)
  await rate(id,90,99)
  await store.act(user,{ action:'edit',id,notes:'Reviewed' })
  const reopened = open()
  const saved = await reopened.get(owner,id)
  assert.equal(saved.ranking.score,3)
  assert.deepEqual(saved.scoreOverride,{ importance:5, urgency:0 })
  const cleared = await reopened.act(user,{ action:'edit',id,importance:null,urgency:null })
  assert.equal(cleared.ranking.score,93.6)
  assert.equal(cleared.lastProgressAt,initial.lastProgressAt)
})

test('scores stay within the owner and audience, reject invalid values and leave blocked or closed work alone',async t=>{
  const { store,add,rate } = await fixture(t)
  const id = await add({ source:'bot',issuerId:'peer' })
  const group = await add({ source:'room',roomId:'group' })
  const waiting = await add({},false)
  for (const who of [user,{botId:'peer'},{botId:'another'},{ ...owner,roomId:'group' }]) await assert.rejects(rate(id,99,98,who))
  await assert.rejects(rate(group,99,98))
  await assert.rejects(rate(waiting,90,98))
  for (const v of [-1,101,12.5,false,null,'10',NaN,Infinity]) await assert.rejects(rate(id,70,v))
  for (const v of [-1,101,12.5,'1']) await assert.rejects(store.act(user,{id,action:'edit',importance:v}))
  await store.act(owner,{ id,action:'block',reason:'missing requirements' })
  await assert.rejects(rate(id,99,98))
  assert.deepEqual(store.executionOrder(owner,{ sessionId:'s' }),[])
  assert.deepEqual(store.executionOrder({ ...owner,roomId:'group' },{sessionId:'s'}).map(x=>x.id),[group])
  assert.deepEqual(store.executionOrder(owner,{sessionId:'not-s'}),[])
})

test('queue keeps the active step through reprioritization and selects the new maximum at the next boundary',async t=>{
  const { store,add,rate,now,advance } = await fixture(t)
  const a = await add(), b = await add()
  await rate(a,80,75)
  await rate(b,50,15)
  const active = () => store.executionOrder(owner,{sessionId:'s'})
  assert.deepEqual(active().map(x=>x.id),[a,b])
  assert.deepEqual(active().map(x=>x.score),[78,36])
  const first = scoring.pickNext(active(),undefined,true)
  assert.equal(first.id,a)
  await store.act(user,{id:b,action:'edit',importance:99,urgency:95})
  assert.equal(scoring.pickNext(active(),first.id,false).id,a)
  await store.act(owner,{id:a,action:'plan',steps:['Run one check','Finish report']})
  await store.act(owner,{id:a,action:'step',index:0,outcome:'One checked'})
  assert.equal(scoring.pickNext(active(),first.id,true).id,b)
  const original = await store.get(owner,a)
  assert.equal(original.steps[0].done,true)
  assert.equal(original.status,'doing')
  await store.act(user,{id:b,action:'edit',importance:72,urgency:20,dueAt:now()+24*hour})
  assert.equal(active()[0].id,a)
  const rev = store.sequence()
  advance(23*hour)
  assert.equal(active()[0].id,b)
  assert.equal(store.sequence(),rev)
  await store.act(user,{id:b,action:'pause'})
  assert.deepEqual(active().map(x=>x.id),[a])
  assert.equal(scoring.pickNext(active(),b,false)?.id,a)
  await store.act(owner,{id:a,action:'step',index:1,outcome:'Report saved'})
  await store.act(owner,{id:a,action:'submit',summary:'Report with all checks completed.',evidence:['message:r1']})
  assert.deepEqual(active(),[])
  await assert.rejects(rate(a,100,100))
})

test('only explicit user priority labels set an intake preset, and an issuer cannot set the owner score',async t=>{
  const { store,add,rate } = await fixture(t)
  const ordinary = await add({ title:'Review the appendix [urgent]' })
  const high = await add({ title:'【紧急】核验报表' })
  const peer = await add({ title:'[urgent] Review order', source:'bot', issuerId:'peer' })
  const low = await add({title:'【低优先级】整理材料'})
  assert.deepEqual(store.executionOrder(owner,{sessionId:'s'}).map(c=>c.id),[high,ordinary,peer,low])
  await assert.rejects(rate(peer,100,100,{botId:'peer'}))
  const foreign = await store.get({botId:'peer'},peer)
  assert.equal(foreign.ranking,undefined)
  assert.equal(foreign.rating,undefined)
  await assert.rejects(rate(peer,100,100,{...owner,sessionId:'other-chat'}))
  const current = await store.get(owner,high)
  assert.equal(current.ranking.importance,95)
  assert.equal(current.ranking.urgency,95)
})

test('work and the receiving Bot rating share one commit and never replace the user override',async t=>{
  const { store,add,advance,open } = await fixture(t)
  const id = await add()
  const act = args => store.act({ ...owner,sessionId:'s' },{ id,...args })
  const read = () => store.get(user,id)
  const last = await read()
  await assert.rejects(act({ action:'plan',steps:['not saved'],importance:101,urgency:30 }))
  await assert.rejects(act({ action:'progress',outcome:'not saved',urgency:10 }))
  await assert.rejects(act({ action:'step',index:42,outcome:'not saved',importance:79,urgency:84 }))
  await assert.rejects(store.act({ ...owner,sessionId:'different' },{ action:'plan',steps:['x'],id,importance:1,urgency:2 }))
  assert.deepEqual(await read(),last)
  const rev = store.sequence()
  advance(60000)
  const one = await act({action:'plan',steps:['Check facts','Save result'],importance:79,urgency:84})
  assert.equal(store.sequence(),rev+1)
  assert.equal(one.ranking.score,81)
  assert.equal(one.rating.automatic,undefined)
  assert.deepEqual(one.events.slice(-2).map(e=>e.action),['score','plan'])
  await store.act(user,{action:'edit',id,importance:20})
  const two = await act({action:'step',index:0,outcome:'Checked',importance:96,urgency:7})
  assert.equal(two.ranking.score,14.8)
  await act({action:'progress',outcome:'Draft saved',importance:96,urgency:7})
  await act({action:'step',index:1,outcome:'Saved'})
  await assert.rejects(act({action:'submit',importance:65,urgency:33,summary:'No evidence',evidence:[]}))
  const reloaded = await open().get(user,id)
  assert.equal(reloaded.steps.filter(x=>x.done).length,2)
  assert.deepEqual(reloaded.scoreOverride,{importance:20})
  assert.equal(reloaded.rating.urgency,7)
  assert.equal(reloaded.events.filter(e=>e.action==='score').length,2)
  await act({action:'block',reason:'Waiting for verification',importance:85,urgency:100})
  await assert.rejects(act({action:'plan',steps:['invalid'],importance:30,urgency:30}))
  assert.equal((await read()).ranking.score,52)
})

test('step-scoped waits survive reopen and cannot be bypassed by replanning, time or an unrelated acceptance', async t => {
  const {store, open, add, now, advance} = await fixture(t)
  const id=await add()
  await store.act(owner,{id,action:'plan',steps:['package locally','exam after sign-off']})
  const spec={id,action:'block',reason:'Gateway not ready',waitKind:'external',releaseWhen:'confirmed gateway switch',blockedIndexes:[1],reviewInMinutes:10}
  const partial=await store.act(owner,spec)
  assert.equal(partial.status,'doing')
  assert.deepEqual(partial.blockage.indexes,[1])
  assert.equal(partial.blockage.reviewAt,now()+600000)
  await assert.rejects(store.act(owner,{id,action:'step',index:1,outcome:'premature'}))
  await assert.rejects(store.act(owner,{id,action:'plan',steps:['force'] }))
  await store.act(owner,{id,action:'step',index:0,outcome:'local package ready'})
  await store.settled(true)
  advance(3600000)
  const copy=open()
  const waiting=await copy.get(user,id)
  assert.equal(waiting.status,'blocked')
  assert.equal(waiting.progress.done,1)
  assert.equal(waiting.blockage.kind,'external')
  await assert.rejects(copy.act(owner,{id,action:'resume'}),/解除/)
  await assert.rejects(copy.act(owner,{id,action:'block',...spec,waitKind:'capacity'}),/解除/)
  const fresh=await copy.act(owner,{id,action:'resume',outcome:'Confirmed switch record at original endpoint'})
  assert.equal(fresh.status,'doing')
  assert.equal(fresh.blockage,undefined)
  const complete=await copy.act(owner,{id,action:'step',index:1,outcome:'gated step completed'})
  assert.equal(complete.progress.done,2)
})

test('a pending human decision cannot turn into an automatic retry or be released by the owner alone', async t=>{
  const {store, add, advance}=await fixture(t)
  const id=await add()
  await store.act(owner,{id,action:'block',reason:'decision needed',waitKind:'user',releaseWhen:'user confirms',reviewInMinutes:5,allSteps:true})
  advance(540000)
  await assert.rejects(store.act(owner,{id,action:'resume',outcome:'time elapsed'}),/用户/)
  await assert.rejects(store.act(owner,{id,action:'block',reason:'reworded'}),/解除/)
  const checked=await store.get(user,id)
  await assert.rejects(store.act(user,{id,action:'release',heldSince:checked.blockage.at+1,reason:'confirmed'}))
  const release=await store.act(user,{id,action:'release',heldSince:checked.blockage.at,reason:'decision supplied'})
  assert.equal(release.status,'doing')
  assert.equal(release.blockage,undefined)
  assert.equal(release.events.at(-1).action,'release')
  assert.equal(release.events.at(-1).by,'user')
})

test('incomplete approval stays protected until the original human releases it',async t=>{
  const {store,add}=await fixture(t)
  const id=await add()
  await store.act(owner,{id,action:'block',reason:'needs signoff',waitKind:'approval'})
  const held=await store.get(user,id)
  assert.equal(held.blockage.incomplete,true)
  await assert.rejects(store.act(owner,{id,action:'block',reason:'no longer needed',waitKind:'capacity',
    releaseWhen:'idle',reviewInMinutes:1}),/解除/)
  await assert.rejects(store.act(owner,{id,action:'resume',outcome:'I approve'}),/用户/)
  await store.act(owner,{id,action:'block',reason:'needs signoff',waitKind:'approval',
    releaseWhen:'approved',reviewInMinutes:1})
  await assert.rejects(store.act(owner,{id,action:'resume'}),/用户/)
})

const missingChild = {action:'block',waitKind:'dependency',reason:'Waiting for verified response',
  releaseWhen:'Confirm the signed original result',allSteps:true,reviewInMinutes:3}
const running = {...owner,sessionId:'s'}

test('missing child: owner can correct a stale category without releasing the recorded hold',async t=>{
  const {store,add,advance}=await fixture(t)
  const id=await add({source:'bot',issuerId:'peer',steps:['Verify','Submit']})
  const held=await store.act(running,{id,...missingChild})
  assert.equal(held.status,'blocked')
  assert.equal(held.blockage.incomplete,true)
  const update={id,...missingChild,heldSince:held.blockage.at,waitKind:'external'}
  advance(hour)
  await assert.rejects(store.act(running,{id,action:'resume',outcome:'time elapsed'}),/afterTaskId/)
  for(const change of [{heldSince:undefined},{heldSince:held.blockage.at+1},{waitKind:'capacity'},
    {releaseWhen:'when idle'},{reason:'replacement'},{blockedIndexes:[0],allSteps:undefined},{reviewInMinutes:undefined}]){
    await assert.rejects(store.act(running,{...update,...change}))
  }
  for(const actor of [user,{botId:'peer'},owner,{...owner,sessionId:'else'}]) await assert.rejects(store.act(actor,update))
  assert.deepEqual((await store.get(user,id)).blockage,held.blockage)
  const corrected=await store.act(running,update)
  assert.equal(corrected.status,'blocked')
  assert.equal(corrected.blockage.kind,'external')
  assert.equal(corrected.blockage.incomplete,false)
  assert.deepEqual(corrected.blockage.indexes,[0,1])
  assert.equal(corrected.blockage.releaseWhen,held.blockage.releaseWhen)
  assert.equal(corrected.events.filter(event=>event.action==='block').length,2)
  await assert.rejects(store.act(running,{id,action:'step',index:0,outcome:'skip'}))
  await assert.rejects(store.act(running,{id,action:'resume'}),/outcome/)
  const resumed=await store.act(running,{id,action:'resume',outcome:'Signed response received and checked.'})
  assert.equal(resumed.status,'doing')
  assert.equal(resumed.progress.done,0)
})

test('missing child: pending child cannot become an external wait or be silently waived',async t=>{
  const {store,add}=await fixture(t)
  const id=await add()
  const held=await store.act(running,{id,...missingChild})
  const child=await store.offer({source:'bot',issuerId:owner.botId,parentId:id,botId:'child',sessionId:'s2',
    title:'Check the signed response',inputId:'child'})
  await assert.rejects(store.act(running,{id,...missingChild,waitKind:'external',heldSince:held.blockage.at}))
  const named=await store.act(running,{id,...missingChild,afterTaskId:child.id})
  assert.equal(named.blockage.afterTaskId,child.id)
  assert.equal(named.blockage.incomplete,false)
  await assert.rejects(store.act(running,{id,...missingChild,heldSince:named.blockage.at,waitKind:'external'}))
  await assert.rejects(store.act(running,{action:'resume',id,outcome:'time elapsed'}),/必需子卡/)
})

test('missing child: correction can preserve a stricter user hold, never release it',async t=>{
  const {store,add}=await fixture(t)
  const id=await add()
  const held=await store.act(running,{id,...missingChild})
  const corrected=await store.act(running,{id,...missingChild,heldSince:held.blockage.at,waitKind:'approval'})
  await assert.rejects(store.act(running,{id,...missingChild,heldSince:corrected.blockage.at,waitKind:'external'}))
  await assert.rejects(store.act(running,{id,action:'resume',outcome:'self-approved'}),/用户/)
  await assert.rejects(store.act(user,{id,action:'release',heldSince:held.blockage.at,reason:'stale'}))
  assert.equal((await store.act(user,{id,action:'release',heldSince:corrected.blockage.at,reason:'Approved'})).status,'doing')
})
