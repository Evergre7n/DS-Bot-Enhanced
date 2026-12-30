import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'

const fixture=fileURLToPath(new URL('./fixtures/output-after-launcher.mjs',import.meta.url))
for (const [name,Engine] of [['codex',CodexEngine],['acp',AcpEngine],['antigravity',AntigravityEngine]]) {
  for (const mode of ['direct','result','tail','empty','error']) {
    test('native pipe settles its final RPC before marking the peer dead: '+name+' / '+mode,{timeout:12000},async t=>{
      const home=await mkdtemp(join(tmpdir(),'dsb-pipe-'))
      const engine=new Engine('local-'+name+'-fixture',{
        command:process.execPath,args:[fixture],spawnCwd:home,name,
        env:{CODEX_HOME:home,DSBOT_TEST_DRAIN:mode}
      },{findExecutable:()=>process.execPath,harnessRoot:home,
        antigravityPreflight:{knownRoots:[],configPath:join(home,'test-config')}})
      t.after(async()=>{
        await engine.close()
        await rm(home,{recursive:true,force:true,maxRetries:4})
      })
      const peer=await engine.ensure()
      const child=engine.child
      const order=[]
      if(mode!=='direct')child.stdout.pause()
      const closed=once(child,'close')
      child.once('exit',()=>{
        order.push('exit')
        if(mode!=='direct')setImmediate(()=>child.stdout.resume())
      })
      const chunks=[]
      child.stdout.on('data',chunk=>{chunks.push(chunk);order.push('read')})
      const settled=[]
      const answer=await peer.request('session/prompt',{sessionId:'fixture'},{timeout:4900,
        onReply:(_id,ok)=>settled.push(ok)}).then(result=>({result}),error=>({error}))
      assert.deepEqual(await closed,[0,null])
      const raw=chunks.join('')
      if(mode!=='direct' && mode!=='empty') assert.deepEqual(order.slice(0,2),['exit','read'])
      assert.equal(peer.pending.size,0)
      assert.equal(engine.peer,undefined)
      if(mode==='empty') {
        assert.equal(raw,'')
        assert.match(answer.error?.message,/exited/)
        assert.deepEqual(settled,[])
      } else if(mode==='error') {
        assert.equal(JSON.parse(raw).error.message,'Fixture error')
        assert.match(answer.error?.message,/Fixture error/)
        assert.deepEqual(settled,[false])
      } else {
        assert.equal(JSON.parse(raw).result.stamp,mode==='direct'?'直接完成':'核对完成')
        assert.deepEqual(answer.result,JSON.parse(raw).result)
        assert.deepEqual(settled,[true])
      }
    })
  }
}

for(const mode of ['result','tail','empty','error']) {
  test('Claude respects the last status behind pipe backpressure: '+mode,{timeout:12000}, async t=>{
    const home=await mkdtemp(join(tmpdir(),'dsb-output-'))
    const engine=new ClaudeEngine('local-claude-fixture',{command:process.execPath,args:[fixture],
      name:'Claude fixture',env:{DSBOT_TEST_DRAIN:mode}},{findExecutable:()=>process.execPath})
    t.after(async()=>{
      await engine.close()
      await rm(home,{recursive:true,force:true,maxRetries:4})
    })
    const session=await engine.open('target',{cwd:home})
    const {child}=session
    const order=[],chunks=[]
    child.stdout.pause()
    child.stdout.on('data',chunk=>{chunks.push(chunk);order.push('read')})
    child.once('exit',()=>{order.push('exit');setImmediate(()=>child.stdout.resume())})
    const closed=once(child,'close')
    await engine.prompt(session,[{type:'text',text:'test'}])
    const outcome=await session.next()
    assert.deepEqual(await closed,[0,null])
    if(mode==='empty') {
      assert.match(outcome.error.message,/exited/)
      return
    }
    assert.deepEqual(order.slice(0,2),['exit','read'])
    assert.equal(JSON.parse(chunks.join('')).type,'result')
    assert.equal(session.events.some(e=>e.type==='done'||e.type==='error'),false)
    if(mode==='error')assert.match(outcome.error?.message,/Fixture error/)
    else assert.equal(outcome.type,'done')
  })
}

for (const mode of ['normal','drain','retire']) test('Codex final turn stays with its connection on '+mode, {timeout:12000},async t=>{
  const home=await mkdtemp(join(tmpdir(),'dsb-final-'))
  const engine=new CodexEngine('local-codex-cli',{
    name:'Codex fixture',command:process.execPath,env:{CODEX_HOME:home},
    args:[fileURLToPath(new URL('./fixtures/fake-codex.mjs',import.meta.url)),'--text-only','--exit-after-turn'],
  },{findExecutable:()=>process.execPath})
  t.after(async()=>{
    await engine.close()
    await rm(home,{recursive:true,force:true,maxRetries:4})
  })
  const thread=await engine.open('seat',{cwd:home,mode:'workspace-write',model:'default'})
  const {child,peer}=engine
  const order=[],events=[]
  const closed=once(child,'close')
  const original=peer.write
  let retirement
  peer.write=(message,...rest)=>{
    if(message.method==='turn/start') {
      if(mode!=='normal') child.stdout.pause()
      child.stdout.on('data',()=>order.push('data'))
      child.once('exit',()=>{
        order.push('exit')
        if(mode==='retire')retirement=engine.close()
        if(mode!=='normal')setImmediate(()=>child.stdout.resume())
      })
    }
    return original(message,...rest)
  }
  thread.push=e=>events.push(e)
  const response=await engine.prompt(thread,[{type:'text',text:'final-only'}]).then(turn=>({turn}),error=>({error}))
  assert.deepEqual(await closed,[0,null])
  if(mode!=='normal')assert.deepEqual(order.slice(0,2),['exit','data'])
  assert.equal(thread.dead,true)
  assert.equal(engine.peer,undefined)
  if(mode==='retire') {
    await retirement
    assert.match(response.error.message,/connection closed/)
    assert.deepEqual(events.map(e=>e.type),['error'])
    const next=engine.threadFor('seat')
    assert.notEqual(next,thread)
    assert.equal(next.turnStatus,'idle')
  } else {
    assert.ok(response.turn)
    assert.equal(thread.completedTurnId,response.turn)
    assert.equal(thread.turnStatus,'completed')
    assert.deepEqual(events.filter(e=>['text','done','error'].includes(e.type)).map(e=>e.type),['text','done'])
    assert.match(events.find(e=>e.type==='text').text,/final-only/)
  }
})

for(const delayed of [false,true]) test('ACP natural exit after the final prompt has one terminal status: '+delayed,{timeout:12000},async t=>{
  const home=await mkdtemp(join(tmpdir(),'dsb-acp-end-'))
  const engine=new AcpEngine('local-acp-fixture',{
    name:'ACP fixture',command:process.execPath,args:[fileURLToPath(new URL('./fixtures/fake-acp.mjs',import.meta.url)),'--exit-after-turn'],
  },{findExecutable:()=>process.execPath,harnessRoot:home})
  t.after(async()=>{
    await engine.close()
    await rm(home,{recursive:true,force:true,maxRetries:4})
  })
  const session=await engine.open('seat',{cwd:home,preset:'workspace-write'})
  const {child}=engine
  const events=[],order=[]
  const closed=once(child,'close')
  session.push=e=>events.push(e)
  if(delayed) child.stdout.pause()
  child.stdout.on('data',()=>order.push('data'))
  child.once('exit',()=>{order.push('exit');if(delayed)setImmediate(()=>child.stdout.resume())})
  await engine.prompt(session,[{type:'text',text:'isolated-final'}])
  assert.deepEqual(await closed,[0,null])
  if(delayed)assert.deepEqual(order.slice(0,2),['exit','data'])
  assert.ok(events.some(e=>e.type==='text' && e.text.includes('isolated-final')))
  assert.equal(session.dead,true)
  assert.deepEqual(events.filter(e=>['done','error'].includes(e.type)).map(e=>e.type),['done'])
})
