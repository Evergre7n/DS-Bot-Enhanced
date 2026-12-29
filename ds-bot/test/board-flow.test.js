import assert from 'node:assert/strict'
import test from 'node:test'
import { blockingPlan, nextAction, chooseWork } from '../src/host/board-flow.js'

const now = 1_800_000_000_000
const step = text => ({text,done:false})
const raw = (patch = {}) => ({
  id:'one', source:'user', botId:'lead', sessionId:'sid', inputId:'original',
  status:'doing', delivery:'delivered', registeredAt:now-10000, createdAt:now-11000,
  updatedAt:now-3000, lastProgressAt:now-3000, rating:{importance:70,urgency:70},
  steps:[step('Finish the package'),step('Run only after the gateway is ready')],
  runs:[{at:now-5000,checkedAt:now-5001,turn:2,sessionId:'sid',messageId:'original'}],
  events:[], deliveries:[], links:[], ...patch,
})
const fields = {reason:'Awaiting gateway', releaseWhen:'Gateway approved', reviewAt:now+60000,
  waitKind:'external', blockedIndexes:[1]}
const select = (card,children=[],at=now) => nextAction(card,children,at)
test('an external dependency blocks only the specified unfinished steps',()=>{
  const blocked = blockingPlan(raw(),fields,now)
  assert.deepEqual(blocked.indexes,[1])
  const parent = raw({blockage:blocked})
  assert.deepEqual(select(parent).indexes,[0])
  parent.steps[0].done=true
  assert.equal(select(parent),undefined)
  assert.equal(select(parent,[],now+120000),undefined,'elapsed time cannot authorize an exam')
})
test('malformed or incomplete blocking claims cannot become permission to continue',()=>{
  const card=raw()
  for(const patch of [{blockedIndexes:[-1]},{blockedIndexes:[2]},{blockedIndexes:[1,1]},
    {blockedIndexes:[0.1]},{blockedIndexes:[]},{reviewAt:now},{reviewAt:0},{reviewAt:'tomorrow'},{waitKind:'unknown'}]){
    assert.throws(()=>blockingPlan(card,{...fields,...patch},now))
  }
  for(const patch of [{releaseWhen:''},{reviewAt:undefined},{blockedIndexes:undefined}]){
    const blockage=blockingPlan(card,{...fields,...patch},now)
    assert.ok(blockage.incomplete)
    assert.equal(select({...card,blockage}),undefined)
  }
  card.steps[1].done=true
  assert.throws(()=>blockingPlan(card,fields,now))
})
test('a completed dependency can release the waiting step, a canceled one stays an issuer decision',()=>{
  const child={id:'child',botId:'peer',issuerId:'lead',required:true,status:'doing'}
  const card=raw({steps:[step('Assemble')]})
  const blockage=blockingPlan(card,{...fields,blockedIndexes:[0],waitKind:'dependency',afterTaskId:child.id},now,[child])
  const blocked={...card,status:'blocked',blockage}
  assert.equal(select(blocked,[child]),undefined)
  assert.equal(select(blocked,[{...child,status:'done'}]).kind,'release')
  assert.equal(select(blocked,[{...child,status:'ended'}]).kind,'resolve')
  assert.throws(()=>blockingPlan(card,{...fields,waitKind:'dependency',afterTaskId:'unrelated',blockedIndexes:[0]},now,[child]))
})
test('no operation is inferred from a stop, a pending delivery or an ambiguous review',()=>{
  for(const patch of [{control:{type:'pause'}},{command:{id:'pending'}},{status:'pending'},{status:'review'},
    {status:'cancelled'},{status:'ended'},{status:'paused'},{status:'done'},{status:'blocked'},{delivery:'failed'},
    {registeredAt:undefined},{recoveryPending:true},{needsCloseout:true},{isolatedOrder:{}},{proposal:{}},
    {links:[{kind:'background'}]}]) assert.equal(select(raw(patch)),undefined)
})
test('only a real delivery creates acceptance work and the author cannot self-accept it',()=>{
  const v={id:'r1',at:now-1,summary:'Result',evidence:['message:test']}
  const peer=raw({status:'review',source:'bot',issuerId:'manager',deliveries:[v]})
  assert.equal(select(peer).actor,'manager')
  assert.equal(select(peer).kind,'review')
  assert.equal(select({...peer,issuerId:'lead'}),undefined)
  assert.equal(select({...peer,deliveries:[{...v,returnedAt:now}]}),undefined)
  assert.equal(select({...peer,deliveries:[{...v,evidence:[]}]}),undefined)
  const own=raw({status:'review',deliveries:[v]})
  assert.equal(select(own).kind,'finish')
  assert.equal(select(own).actor,'lead')
})
test('the runtime uses 60/40 in descending order with the dynamic floor, even when the lower item is older',()=>{
  const lo=raw({id:'lo',rating:{importance:50,urgency:80}})
  const hi=raw({id:'hi',createdAt:now-100,rating:{importance:90,urgency:25}})
  const later=raw({id:'late',rating:{importance:70,urgency:0},dueAt:now+8*86400000})
  assert.equal(chooseWork([lo,hi,later],now)[0].id,'hi')
  assert.equal(chooseWork([lo,hi,later],later.dueAt)[0].id,'late')
  assert.equal(chooseWork([{...lo,scoreOverride:{importance:100}},hi],now)[0].id,'lo')
})

test('only a recorded waiver or actual acceptance satisfies a named child dependency',()=>{
  const child={id:'child',botId:'peer',issuerId:'lead',required:true,status:'doing'}
  const plan=blockingPlan(raw(),{...fields,waitKind:'dependency',afterTaskId:'child'},now,[child])
  const card=raw({blockage:plan})
  assert.equal(select(card,[{...child,required:false,waiver:'replaced'}]).kind,'release')
  assert.notEqual(select(card,[{...child,required:false}])?.kind,'release')
  const other=raw({blockage:blockingPlan(raw(),{...fields,waitKind:'approval',allSteps:true,blockedIndexes:undefined},now),status:'blocked'})
  assert.equal(select(other,[{...child,status:'ended'}]),undefined)
})
