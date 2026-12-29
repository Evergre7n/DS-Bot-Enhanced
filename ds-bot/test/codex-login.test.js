import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter, toLlmError } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { BLOCKING_CODES, isUpstreamRecoverableFailure } from '../src/host/turns.js'

const provider='local-codex-cli'
const live={spec:{kind:'codex'},route:provider}
const expired='Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.'
const noModel="The 'example-large' model is not supported when using Codex with a ChatGPT account."
test('Codex account errors have actionable codes and never enter upstream transport retries',()=>{
  for(const [message,code] of [[expired,'LOCAL_AGENT_SIGNIN'],[noModel,'LOCAL_AGENT_ACCOUNT_PERMISSION']]){
    for (const error of [new Error(message),Object.assign(new Error('RPC failed'),{data:{error:{message}}})]) {
      const mapped=toLlmError(error,live)
      assert.equal(mapped.code,code)
      assert.ok(BLOCKING_CODES.has(mapped.code))
      assert.equal(isUpstreamRecoverableFailure(mapped),false)
    }
  }
  assert.equal(toLlmError(new Error('Account details changed'),live).code,'LOCAL_AGENT_ERROR')
  assert.equal(toLlmError(new Error('Image model is not supported'),live).code,'LOCAL_AGENT_ERROR')
  assert.equal(toLlmError(new Error(noModel),{spec:{kind:'acp'}}).code,'LOCAL_AGENT_ERROR')
})

async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),'codex-swap-'))
  const log=join(home,'rpc.jsonl'), records=new Map(), engines=[]
  const args=[fileURLToPath(new URL('./fixtures/fake-codex.mjs',import.meta.url)),'--text-only','--record',log]
  const adapter=new LocalAgentAdapter({
    rt:{warn(){}},customAgents:()=>[],findExecutable:path=>path,
    spawnEngine(kind,route,spec) {
      const engine=new CodexEngine(route,{...spec,command:process.execPath,args,env:{CODEX_HOME:home}},
        {findExecutable:path=>path})
      engines.push(engine)
      return engine
    },
    record:id=>records.get(id),saveRecord:(id,record)=>records.set(id,record),
    presetFor:()=> 'workspace-write',cwdFor:async()=>home,probeCwd:()=>home,toolsFor:()=>[],
  })
  t.after(async()=>{await adapter.dispose();await rm(home,{recursive:true,force:true,maxRetries:4})})
  async function send(sessionId,...texts) {
    const messages=texts.map((text,i)=>({id:'m'+i,role:'user',content:[{type:'text',text}],source:{kind:'user'}}))
    let response=''
    for await (const part of adapter.stream({sessionId,provider,model:'default',messages,tools:[],signal:AbortSignal.timeout(12000)})) {
      if(part.type==='text-delta') response+=part.text
    }
    return response
  }
  async function change(text) {
    await writeFile(join(home,'swap'),text)
    await rename(join(home,'swap'),join(home,'auth.json'))
  }
  async function calls(){return (await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line))}
  return {adapter,engines,records,send,change,calls,home}
}

test('same-size desktop login replacement renews the idle app-server, retains the exact thread and sends only the new input',async t=>{
  const {engines,records,send,change,calls}=await fixture(t)
  await change('first')
  assert.match(await send('seat','part-one'),/part-one/)
  const firstId=records.get('seat').cliSessionId
  assert.ok(firstId)
  assert.match(await send('seat','part-one','part-two'),/part-two/)
  assert.equal(engines.length,1)
  await change('other')
  const next=await send('seat','part-one','part-two','part-three')
  assert.match(next,/part-three/)
  assert.doesNotMatch(next,/part-one|part-two/)
  assert.equal(engines.length,2)
  assert.equal(records.get('seat').cliSessionId,firstId)
  const rpc=await calls()
  assert.equal(rpc.filter(m=>m.method==='thread/start').length,1)
  assert.deepEqual(rpc.filter(m=>m.method==='thread/resume').map(m=>m.params.threadId),[firstId])
  assert.equal(rpc.filter(m=>m.method==='turn/start').length,3)
  assert.equal(JSON.stringify(rpc).includes('auth.json'),false)
})

async function held(f,t) {
  const pending=f.send('active','hold until safe')
  pending.catch(()=>{})
  t.after(()=>pending.catch(()=>{}))
  const deadline=Date.now()+6000
  while(Date.now()<deadline){
    const live=f.adapter.live.get('active')
    if(live?.engineSession?.turnId && live.engine.canSteer(live.engineSession)) return {pending,live}
    await new Promise(resolve=>setTimeout(resolve,15))
  }
  assert.fail('active native turn did not start')
}
async function finishHeld(live,pending) {
  await live.engine.steer(live.engineSession,'safe result')
  await live.engine.steer(live.engineSession,'finish held turn')
  assert.match(await pending,/safe result/)
}

test('a route switch cannot cancel an in-flight native call or invalidate its scope',async t=>{
  const f=await fixture(t)
  const {live,pending}=await held(f,t)
  await f.adapter.closeSession('active','engine-changed')
  assert.equal(live.dead,false)
  assert.equal(live.stopped===true,false)
  await finishHeld(live,pending)
  assert.equal(f.records.get('active').cliSessionId,live.cliSessionId)
})

test('rotation on one seat does not kill another active turn on the shared app-server',async t=>{
  const f=await fixture(t)
  await f.change('first')
  await f.send('seat','first-part')
  const {live,pending}=await held(f,t)
  const before=live.engine
  assert.equal(f.adapter.live.get('seat').engine,before)
  const id=f.records.get('active').cliSessionId
  await f.change('other')
  const second=await f.send('seat','first-part','second-part')
  assert.match(second,/second-part/)
  assert.notEqual(f.adapter.live.get('seat').engine,before)
  assert.equal(live.engineSession.dead,false)
  await finishHeld(live,pending)
  assert.match(await f.send('active','hold until safe','after switch'),/after switch/)
  assert.equal(f.records.get('active').cliSessionId,id)
  assert.equal(f.adapter.live.get('active').engine,f.adapter.live.get('seat').engine)
  const calls=await f.calls()
  assert.equal(calls.filter(x=>x.method==='turn/start').length,4)
  assert.equal(calls.filter(x=>x.method==='thread/resume').length,2)
})

test('desktop login readiness never clears another route, quota, frozen or isolated seat or changed blocker', async t=>{
  const {checkCodexSignIn}=await import('../src/host/local-agents/codex.js')
  const f=await fixture(t)
  const now=Date.now()
  const seat=(id,patch={})=>({id,model:provider+'/example',appliedModel:provider+'/example',
    blocked:{provider,code:'LOCAL_AGENT_SIGNIN',at:now-10000},...patch})
  const all={a:seat('a'),b:seat('b'),frozen:seat('frozen',{role:'已冻结'}),
    other:seat('other',{appliedModel:'local-antigravity/new'}),
    isolated:seat('isolated'), hidden:seat('hidden',{private:true}),
    changed:seat('changed'),future:seat('future'),
    quota:seat('quota'),permission:seat('permission')}
  all.future.blocked.at=now+600000
  all.quota.blocked.code='LOCAL_AGENT_QUOTA'
  all.permission.blocked.code='LOCAL_AGENT_ACCOUNT_PERMISSION'
  let checks=0,result,locked=false
  const rt={state:{bots:all},readOnly:()=>locked?'read-only':undefined,isIsolatedForUnify:bot=>bot.id==='isolated',
    unblockBots:args=>{result=args}}
  const check=fn=>checkCodexSignIn(rt,{home:f.home,probe:()=>{checks++;return fn()},active:()=>true})
  await check(()=>true)
  assert.equal(checks,0)
  await f.change('first')
  await check(()=>false)
  await check(()=>null)
  assert.equal(result,undefined)
  await check(async()=>{await f.change('other');return true})
  assert.equal(result,undefined)
  await check(()=>{locked=true;return true})
  assert.equal(result,undefined)
  locked=false
  await check(()=>{all.changed.blocked={...all.changed.blocked};return true})
  assert.deepEqual([...result.verifiedLocalBlocks],[all.a.blocked,all.b.blocked])
  assert.equal(result.localAgentRoute,provider)
  assert.notEqual(result.autoResume,true)
})

test('without changed login metadata a blocked CLI is not probed or woken',async t=>{
  const {checkCodexSignIn}=await import('../src/host/local-agents/codex.js')
  const f=await fixture(t)
  await f.change('before failure')
  const rt={state:{bots:{b:{id:'b',model:provider+'/example',blocked:{provider,code:'LOCAL_AGENT_SIGNIN',at:Date.now()+50}}}},
    readOnly:()=>undefined,unblockBots:()=>assert.fail('must not clear')}
  let checks=0
  await checkCodexSignIn(rt,{home:f.home,probe:()=>{checks++;return true},active:()=>true})
  assert.equal(checks,0)
})

test('parallel acquisition during login renewal cannot detach the replacement or leave a second owner',async t=>{
  const f=await fixture(t)
  await f.change('first')
  await f.send('seat','check one')
  const old=f.adapter.live.get('seat')
  const first=f.records.get('seat').cliSessionId
  await f.change('other')
  const options={sessionId:'seat',model:'default',provider}
  const [a,b]=await Promise.all([f.adapter.liveFor(options),f.adapter.liveFor(options)])
  assert.equal(a===b,true)
  assert.equal(a===f.adapter.live.get('seat'),true)
  assert.equal(a.dead,false)
  assert.equal(old.dead,true)
  assert.equal(a.cliSessionId,first)
  assert.equal(f.engines.length,2)
  assert.match(await f.send('seat','check one','check two'),/check two/)
  assert.equal((await f.calls()).filter(x=>x.method==='thread/resume').length,1)
})

test('late items from another turn cannot steer, report progress or overwrite context after a live turn',async()=>{
  const engine=new CodexEngine(provider,{}, {findExecutable:()=>undefined})
  const thread=engine.threadFor('seat')
  thread.threadId='t'
  const out=[]
  thread.push=e=>out.push(e)
  engine.onNotice('turn/started',{threadId:'t',turn:{id:'real'}})
  engine.onNotice('turn/completed',{threadId:'t',turn:{id:'real',status:'completed'}})
  const before=out.length
  engine.onNotice('item/started',{threadId:'t',turnId:'stale',item:{type:'contextCompaction',id:'old'}})
  engine.onNotice('thread/tokenUsage/updated',{threadId:'t',turnId:'stale',tokenUsage:{last:{totalTokens:300}}})
  assert.equal(thread.turnId,'real')
  assert.equal(out.length,before)
  assert.equal(engine.canSteer(thread),false)
})

test('same route in a different home does not see a desktop replacement', async t=>{
  const one=await fixture(t), two=await fixture(t)
  await one.change('first')
  await two.change('first')
  await one.send('a','one')
  await two.send('b','two')
  await one.change('other')
  assert.equal(one.engines[0].loginChanged(),true)
  assert.equal(two.engines[0].loginChanged(),false)
  assert.match(await two.send('b','two','next input'),/next input/)
  assert.equal(two.engines.length,1)
})

test('immediate close while Codex is preparing the process cancels that startup without poisoning the next handshake',async t=>{
  const f=await fixture(t)
  const engine=f.adapter.engine(provider)
  const opening=engine.ensure()
  const rejected=assert.rejects(opening,/closed|cancelled|retired|exited|replaced/i)
  await engine.close()
  await rejected
  assert.equal(engine.peer,undefined)
  assert.equal(engine.child,undefined)
  const replacement=await engine.ensure()
  assert.equal(replacement,engine.peer)
  assert.ok(engine.child?.pid)
})

test('a concurrent Codex open with explicit receiver permissions shares one initialized server',async t=>{
  const f=await fixture(t)
  const engine=f.adapter.engine(provider)
  const opts={cwd:f.home,permission:{sandbox:'read-only',approvalPolicy:'never'}}
  const [a,b]=await Promise.all([engine.open('a',opts),engine.open('b',opts)])
  assert.notEqual(a.threadId,b.threadId)
  assert.equal(a.peer,b.peer)
  assert.equal(a.peer,engine.peer)
  assert.equal((await f.calls()).filter(m=>m.method==='thread/start').length,2)
})

test('the refreshed login can predate a late error from an older in-flight CLI connection',async t=>{
  const {createCodexLoginWatch,checkCodexSignIn}=await import('../src/host/local-agents/codex.js')
  const f=await fixture(t)
  await f.change('old')
  const bot={id:'bot',model:provider+'/example'}
  const entry={turn:7}
  const rt={state:{bots:{bot}},live:new Map([['active',entry]]),selfOf:id=>id==='active'?'bot':undefined,
    readOnly:()=>undefined}
  const watcher=createCodexLoginWatch(rt,f.home)
  f.adapter.deps.trackCodexAttempt=watcher.attempt
  const {pending,live}=await held(f,t)
  await f.change('new')
  await live.engine.steer(live.engineSession,'fail stale login')
  await assert.rejects(pending,{code:'LOCAL_AGENT_SIGNIN'})
  bot.blocked={provider,code:'LOCAL_AGENT_SIGNIN',at:Date.now()+20}
  const original=bot.blocked
  entry.turn=undefined
  watcher.block('active',7,original)
  let count=0,unblocked
  rt.unblockBots=options=>{unblocked=options}
  const probe=async response=>checkCodexSignIn(rt,{home:f.home,active:()=>true,
    staleLogin:watcher.staleLogin,probe:()=>{count++;return response}})
  await probe(false)
  assert.equal(count,1)
  assert.equal(unblocked,undefined)
  await probe(true)
  assert.deepEqual([...unblocked.verifiedLocalBlocks],[original])
  assert.notEqual(unblocked.autoResume,true)
  const sequence=await f.calls()
  assert.equal(sequence.filter(m=>m.method==='turn/start').length,1)
  assert.equal(JSON.stringify(bot.blocked).includes('auth.json'),false)
  bot.blocked={...original}
  unblocked=undefined
  await probe(true)
  assert.equal(unblocked,undefined)
  assert.equal(count,2)
})

test('an unrelated turn, another home or unchanged login never supplies a late failure proof',async t=>{
  const {createCodexLoginWatch,codexLoginRevision,checkCodexSignIn}=await import('../src/host/local-agents/codex.js')
  const f=await fixture(t)
  await f.change('old')
  const old=codexLoginRevision(f.home)
  await f.change('new')
  for(const fault of ['same','different','turn','seat','session','provider','billing','model','expired']) {
    const bot={id:'bot',model:provider+'/example'}
    const entry={turn:18}
    const rt={state:{bots:{bot}},live:new Map([['active',entry]]),selfOf:()=>bot.id,readOnly:()=>undefined,
      unblockBots:()=>assert.fail(fault)}
    const watcher=createCodexLoginWatch(rt,f.home)
    const engine={loginHome:fault==='different'?join(f.home,'other'):f.home,
      loginAtOpen:fault==='same'?codexLoginRevision(f.home):fault==='expired'?undefined:old}
    watcher.attempt('active',engine)
    if(fault==='seat') rt.selfOf=()=> 'different-seat'
    if(fault==='session') rt.live.set('active',{turn:18})
    bot.blocked={provider:fault==='provider'?'different':provider,at:Date.now()+100,
      code:fault==='billing'?'LOCAL_AGENT_QUOTA':fault==='model'?'LOCAL_AGENT_ACCOUNT_PERMISSION':'LOCAL_AGENT_SIGNIN'}
    watcher.block('active',fault==='turn'?19:18,bot.blocked)
    await checkCodexSignIn(rt,{home:f.home,active:()=>true,staleLogin:watcher.staleLogin,probe:()=>assert.fail(fault)})
  }
})
