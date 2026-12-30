import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

function setup(t) {
  const adapter = new LocalAgentAdapter({rt:{warn(){}},customAgents:()=>[]})
  const engine = {async forget(){},async close(){}}
  const make = id => ({
    sessionId:id,contextKey:id,cliSessionId:'native-'+id,spec:{kind:'acp'},state:'idle',
    dead:false,parked:false,pending:new Map(),queue:[],events:[],waiters:[],
    engine,engineSession:{dead:false},
  })
  const first=make('first'),other=make('other')
  const seen=new Set()
  const listen=LoopbackMcp.prototype.listen
  LoopbackMcp.prototype.listen=async function(){
    seen.add(this)
    return listen.call(this)
  }
  const live=[first,other]
  for(const item of live) adapter.live.set(item.contextKey,item)
  t.after(async()=>{
    LoopbackMcp.prototype.listen=listen
    for(const item of live) clearTimeout(item.idle)
    adapter.approvalParking.clear()
    await adapter.dispose()
    for (const server of seen) if(!server.closed)server.close()
    assert.ok([...seen].every(m=>!m.server.listening))
  })
  return {adapter,engine,first,other,seen}
}
test('overlapping tool service starts bind only one listener per live session',async t=>{
  const {adapter,first,other,seen}=setup(t)
  const services=await Promise.all(Array.from({length:16},()=>adapter.ensureMcp(first,()=>[])))
  const peer=await adapter.ensureMcp(other,()=>[])
  assert.equal(new Set(services).size,1)
  assert.equal(seen.size,2)
  assert.notEqual(peer,services[0])
  assert.ok(peer.server.listening)
  await adapter.closeLive(first,{idle:true})
  assert.ok(!services[0].server.listening && peer.server.listening)
  await assert.rejects(adapter.ensureMcp(first,()=>[]))
})

test('a local tool listener still binding when its owner retires cannot become orphaned',async t=>{
  const {adapter,first,seen}=setup(t)
  const initial=LoopbackMcp.prototype.listen
  let release, ready
  const hold=new Promise(resolve=>{release=resolve})
  const listening=new Promise(resolve=>{ready=resolve})
  LoopbackMcp.prototype.listen=async function(){
    const result=await initial.call(this)
    ready()
    await hold
    return result
  }
  const open=adapter.ensureMcp(first,()=>[]).then(x=>x,e=>e)
  await listening
  const end=adapter.closeLive(first)
  release()
  await end
  const result=await open
  assert.ok(result instanceof Error)
  assert.equal(seen.size,1)
  assert.equal([...seen][0].server.listening,false)
})

test('unload failure releases the owned listener and preserves sibling service',async t=>{
  const {adapter,first,other,engine}=setup(t)
  const a=await adapter.ensureMcp(first,()=>[])
  const b=await adapter.ensureMcp(other,()=>[])
  let calls=0
  engine.forget=async id=>{if(id===first.contextKey){calls++;throw new Error('fixture unload refused')}}
  await assert.rejects(adapter.closeLive(first),/fixture unload refused/)
  assert.equal(calls,1)
  assert.equal(a.server.listening,false)
  assert.equal(b.server.listening,true)
  assert.equal(adapter.live.get(other.contextKey),other)
})
test('concurrent close attempts unload one native seat only once',async t=>{
  const {adapter,first,engine}=setup(t)
  const a=await adapter.ensureMcp(first,()=>[])
  let calls=0
  engine.forget=async id=>{if(id===first.contextKey)calls++}
  await Promise.all([adapter.closeLive(first),adapter.closeLive(first)])
  assert.equal(calls,1)
  assert.equal(a.server.listening,false)
})
for(const state of ['dead','missing','active','waiting','parked','consent','pending','uncertain']){
  test('idle tool service cleanup is limited to unused native sessions: '+state,async t=>{
    const {adapter,first,other}=setup(t)
    const a=await adapter.ensureMcp(first,()=>[])
    const b=await adapter.ensureMcp(other,()=>[])
    first.engineSession.dead=true
    if(state==='missing')first.engineSession=undefined
    if(state==='active')first.state='running'
    if(state==='waiting')first.waiters.push(()=>{})
    if(state==='pending')first.pending.set('inflight',{resolve(){}})
    if(state==='parked')first.parked=true
    if(state==='consent')adapter.approvalParking.set('choice',{owner:first})
    if(state==='uncertain')first.engineSession.startUncertain=true
    adapter.idleRecheckMs=5000
    adapter.armIdleClose(first,10)
    await delay(75)
    const retained=!['dead','missing'].includes(state)
    assert.equal(a.server.listening,retained)
    assert.equal(first.cliSessionId,'native-first')
    assert.ok(b.server.listening)
  })
}

test('a busy native session is reconsidered later using a fully initialized adapter',async t=>{
  const {adapter,first,other}=setup(t)
  const mcp=await adapter.ensureMcp(first,()=>[])
  const peer=await adapter.ensureMcp(other,()=>[])
  first.state='running'
  adapter.idleRecheckMs=20
  adapter.armIdleClose(first,10)
  await delay(55)
  assert.equal(mcp.server.listening,true)
  first.state='idle'
  await delay(80)
  assert.equal(mcp.server.listening,false)
  assert.equal(first.dead,true)
  assert.equal(first.cliSessionId,'native-first')
  assert.ok(peer.server.listening)
})

test('a slow stream opening on an empty engine survives idle cleanup and releases its listener afterwards',async t=>{
  const {adapter,first}=setup(t)
  first.openStreams=1
  first.engineSession=undefined
  const mcp=await adapter.ensureMcp(first,()=>[])
  adapter.idleRecheckMs=20
  adapter.armIdleClose(first,10)
  await delay(60)
  assert.equal(mcp.server.listening,true)
  first.openStreams=0
  await delay(80)
  assert.equal(mcp.server.listening,false)
})

test('a listener that fails after binding is closed and a subsequent acquisition succeeds',async t=>{
  const {adapter,first,seen}=setup(t)
  const initial=LoopbackMcp.prototype.listen
  LoopbackMcp.prototype.listen=async function(){
    await initial.call(this)
    throw new Error('fixture listen failed')
  }
  await assert.rejects(adapter.ensureMcp(first,()=>[]),/fixture listen failed/)
  assert.equal([...seen][0].server.listening,false)
  LoopbackMcp.prototype.listen=initial
  const next=await adapter.ensureMcp(first,()=>[])
  assert.ok(next.server.listening)
  assert.equal(seen.size,2)
})

for(const scenario of ['join','disposed'])test('Antigravity route acquisition during asynchronous account selection: '+scenario,async t=>{
  let release
  const selection=new Promise(resolve=>{release=resolve})
  let spawned=0
  const adapter=new LocalAgentAdapter({
    rt:{warn(){}},customAgents:()=>[],record:()=>undefined,presetFor:()=> 'workspace-write',
    ensureAgyAccountId:()=>selection,spawnEngine:()=>{spawned++;return {async close(){}}}
  })
  t.after(()=>adapter.dispose())
  const options={provider:'local-antigravity',sessionId:'test',model:'default',messages:[]}
  const a=adapter.liveFor(options), b=adapter.liveFor(options)
  if(scenario==='disposed') await adapter.dispose()
  release('test-account')
  if(scenario==='join') {
    const [first,second]=await Promise.all([a,b])
    assert.equal(first===second,true)
    assert.equal(adapter.live.size,1)
    assert.equal(spawned,1)
  } else {
    await Promise.all([assert.rejects(a,/disposed/),assert.rejects(b,/disposed/)])
    assert.equal(adapter.live.size,0)
    assert.equal(spawned,0)
  }
})

for (const disposed of [false,true]) test('a retiring seat waits independently of the live map: '+disposed,async t=>{
  const {adapter,first,engine}=setup(t)
  Object.assign(adapter.deps,{record:()=>undefined,presetFor:()=> 'workspace-write',spawnEngine:()=>engine})
  await adapter.ensureMcp(first,()=>[])
  let unblock,mark
  const pending=new Promise(resolve=>{unblock=resolve})
  const unloading=new Promise(resolve=>{mark=resolve})
  engine.forget=async key=>{if(key==='first'){mark();await pending}}
  const closing=adapter.closeLive(first)
  await unloading
  let resolved=false
  try {
    assert.equal(adapter.live.has('first'),false)
    assert.equal(adapter.deps.rt.quietNativeBusy(),true)
    const acquire=disposed?adapter.dispose():adapter.liveFor({sessionId:'first',provider:'local-codex-cli',model:'default',messages:[]})
    acquire.then(()=>{resolved=true})
    await delay(25)
    assert.equal(resolved,false)
    unblock()
    const next=await acquire
    await closing
    if(!disposed){
      assert.equal(next.dead,false)
      assert.notEqual(next,first)
      assert.equal(adapter.live.get('first'),next)
    }
    // 已销毁的适配器一直拒绝新的维护。通过关闭计数与应用状态分别验证。
    assert.equal(adapter.closingLives.size,0)
    assert.equal(adapter.quietSideStarts,0)
    assert.equal(adapter.disposed,disposed)
    assert.equal(adapter.deps.rt.quietNativeBusy(),disposed)
    if(disposed) assert.equal(adapter.live.size,0)
  } finally {
    unblock()
    await closing
  }
})
