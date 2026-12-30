import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const sid = '11111111-2222-4333-8444-555555555555'
const message = text => ({sessionUpdate:'agent_message_chunk', content:{type:'text',text}})
const tool = (title, id = 'same') => ({sessionUpdate:'tool_call', toolCallId:id, title, status:'pending'})

// 使用真实请求与事件队列，加载阶段模拟 ACP 原生重放。相同正文可以是这次的新回答。
function fixture({evicted = false, failLoad = false, afterReply = false} = {}) {
  const engine = new AntigravityEngine('local-antigravity', {modes:{'read-only':['plan']}}, {
    antigravityPreflight:{configPath:join(tmpdir(),'missing-fixture-config'), knownRoots:[]},
  })
  engine.agyStreamStallTimeoutMs = 0
  engine.caps = {load:true,close:true,mcpMode:'http'}
  const session = engine.sessionFor('local')
  const rpc = [], events = [], progress = []
  const push = session.push
  session.push = item => { events.push(item); push(item) }
  const emit = (update, sessionId = sid) => peer.handleLine(JSON.stringify({
    jsonrpc:'2.0',method:'session/update',params:{sessionId,update},
  }))
  let rejectOnce = evicted
  const peer = new JsonRpcPeer(({id,method},written) => {
    written?.()
    rpc.push(method)
    const finish = (result, error) => peer.handleLine(JSON.stringify({jsonrpc:'2.0',id,result,error}))
    if (method === 'session/load') {
      emit({sessionUpdate:'available_commands_update', availableCommands:[{name:'reload'}]})
      for (let i=0; i<200; i++) {
        emit(message(i ? 'before' : 'repeat'))
        emit({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'old thought'}})
      }
      emit({sessionUpdate:'plan',entries:[{content:'previous'}]})
      emit(tool('previous'))
      emit({sessionUpdate:'tool_call_update',toolCallId:'same',status:'failed'})
      emit({sessionUpdate:'usage_update',used:99,size:100})
      if (failLoad) return finish(undefined,{code:-32603,message:'fixture stopped'})
      return finish({sessionId:sid,modes:{availableModes:[{id:'plan'}]}})
    }
    if (method !== 'session/prompt') return finish({})
    if (rejectOnce) {
      rejectOnce = false
      return finish(undefined,{code:-32602,message:'Session not found'})
    }
    emit(message('repeat'))
    emit(tool('latest'))
    emit({sessionUpdate:'tool_call_update',toolCallId:'same',status:'completed'})
    emit(message('current'))
    finish({stopReason:'end_turn'})
    if (afterReply) emit(message('late'))
  })
  peer.notificationHandler = (method, params) => engine.onNotice(method,params)
  engine.ensure = async () => peer
  engine.peer = peer
  const run = () => engine.prompt(session,[{type:'text',text:'go'}],{
    turnId:'fresh',signal:AbortSignal.timeout(5000),onPromptProgress:()=>progress.push('ok'),
  })
  return {engine,session,rpc,events,emit,peer,run,progress}
}

function checkLive({events,session,progress}) {
  assert.equal(events.length,4)
  assert.deepEqual(events.map(e=>e.type),['text','activity','text','done'])
  assert.equal(events[0].text,'repeat')
  assert.equal(events[2].text,'current')
  assert.match(events[1].text,/latest/)
  assert.equal(session.toolCalls.get('same').status,'completed')
  assert.equal(session.toolCalls.size,1)
  assert.equal(progress.length,4)
  assert.equal(session.promptPending,false)
}

test('native history: verified catalogue rebind queues only live events', async () => {
  const f = fixture()
  let pulls = 0
  const mcp = {observeCatalogue:()=>async()=>++pulls === 2,tools:()=>[{name:'board'}],url:'http://127.0.0.1:1'}
  await f.engine.open('local',{cwd:tmpdir(),resumeId:sid,preset:'read-only',mcp})
  assert.deepEqual(f.rpc.slice(0,3),['session/load','session/close','session/load'])
  assert.deepEqual(f.engine.commands.get(sid),['reload'])
  assert.equal(f.events.length,0)
  assert.equal(f.session.toolCalls.size,0)
  await f.run()
  checkLive(f)
  for (const event of f.events) {
    const queued = await f.session.next()
    assert.equal(queued.turnId,'fresh')
    assert.equal(queued.type,event.type)
  }
})

test('native history: reload inside active prompt excludes replay including tools', async () => {
  const f = fixture({evicted:true})
  f.session.acpSessionId = sid
  await f.run()
  assert.deepEqual(f.rpc,['session/prompt','session/load','session/prompt'])
  checkLive(f)
})

test('native history: failed load and idle notices cannot leak into a later turn', async () => {
  const f = fixture({failLoad:true,afterReply:true})
  f.session.acpSessionId = sid
  await assert.rejects(f.engine.loadSession(f.peer,{cwd:tmpdir(),resumeId:sid}), /fixture stopped/)
  f.emit(message('before admission'))
  assert.equal(f.events.length,0)
  await f.run()
  f.emit(message('after finalization'))
  checkLive(f)
})

test('native history: late frame in the response batch is outside the completed prompt', async () => {
  const f = fixture({afterReply:true})
  f.session.acpSessionId = sid
  await f.run()
  checkLive(f)
})

test('native history: idle configuration is retained, permissions and unaddressed output stay out', async () => {
  const f = fixture()
  f.session.acpSessionId = sid
  const empty = f.engine.sessionFor('unbound')
  const stray = []
  empty.push = event=>stray.push(event)
  f.engine.onNotice('session/update',{update:message('missing address')})
  assert.deepEqual(stray,[])
  f.emit({sessionUpdate:'config_option_update',configOptions:[{id:'layout',currentValue:'list'}]})
  assert.equal(f.session.configOptions[0].currentValue,'list')
  f.session.preset = 'danger-full-access'
  const permission = await f.engine.onRequest('session/request_permission',{
    sessionId:sid,options:[{kind:'allow_once',optionId:'only'}],toolCall:{toolCallId:'old'},
  })
  assert.equal(permission.outcome.outcome,'cancelled')
  assert.equal(f.events.length,0)
  await f.run()
  checkLive(f)
})

// 在真实 RPC 退避窗口内换绑，记录发送目标和正文。空回复用本轮的独立原生记录作证。
async function recovery(kind, change, { early = false, sameBatch = false, watch = 0, beforePrompt } = {}) {
  const f = fixture()
  const { session, engine, peer, emit } = f
  session.acpSessionId = sid
  session.ownerBotId = 'seat'
  session.hostContextKey = 'local:public'
  engine.agyStreamStallTimeoutMs = watch
  engine.antigravityRetryDelaysMs = [12]
  engine.antigravityExecutorRecoveryDelayMs = 12
  engine.antigravityEmptyTurnRetryDelayMs = 12
  const dir = kind === 'empty' ? mkdtempSync(join(tmpdir(),'agy-recovery-')) : undefined
  engine.engine.args = ['--gemini-dir',dir ?? join(tmpdir(),'missing-agy-fixture')]
  const prompts = [], cancels = []
  let timer, changed = false
  const mutate = () => { changed = true; change?.(f) }
  const originalWrite = peer.write
  peer.write = (req, written) => {
    if (req.method === 'session/cancel') return cancels.push(req.params.sessionId)
    if (kind === 'eviction' && req.method === 'session/load') {
      if (change) mutate()
      return peer.handleLine(JSON.stringify({id:req.id,result:{sessionId:'reloaded'}}))
    }
    if (req.method !== 'session/prompt') return originalWrite(req,written)
    written?.()
    prompts.push(req.params)
    const reply = error => peer.handleLine(JSON.stringify({id:req.id,...(error ? {error} : {result:{stopReason:'end_turn'}})}))
    if (prompts.length > 1) {
      emit(message('resumed'),req.params.sessionId)
      return reply()
    }
    if (kind === 'empty') {
      const log = join(dir,'antigravity-cli','brain',sid,'.system_generated','logs')
      mkdirSync(log,{recursive:true})
      writeFileSync(join(log,'transcript_full.jsonl'),JSON.stringify({
        step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:'go',created_at:new Date().toISOString(),
      })+'\n')
    }
    if (kind === 'final') {
      emit(tool('done'))
      emit({sessionUpdate:'tool_call_update',toolCallId:'same',status:'completed'})
    }
    if (kind === 'executor' || kind === 'final') emit(message('\n⚠ agent executor error: Output retries exhausted after 4 attempts\n'))
    if (early) mutate()
    if (kind === 'eviction') return reply({code:-32602,message:'Session not found'})
    reply(kind === 'network' ? {code:-32603,message:'socket hang up'} : undefined)
    if (!early && change) {
      if (sameBatch) mutate()
      else timer = setTimeout(mutate,0)
    }
  }
  session.nativeStatusFresh = kind === 'empty'
  const controller = new AbortController()
  f.abort = () => controller.abort()
  const deadline = setTimeout(()=>controller.abort('deadline'),5000)
  try {
    await engine.prompt(session,[{type:'text',text:'go'}],{
      turnId:'fresh',signal:controller.signal,beforePrompt:()=>beforePrompt?.(f,prompts.length),
    })
    if (change) assert.ok(changed)
    assert.notEqual(controller.signal.reason,'deadline')
    return {...f,prompts,cancels}
  } finally {
    clearTimeout(timer)
    clearTimeout(deadline)
    if (dir) rmSync(dir,{recursive:true,force:true})
  }
}

for (const kind of ['network','executor','final','empty']) {
  test('native recovery: '+kind+' resumes only on the original owner', async () => {
    const { prompts, events } = await recovery(kind,undefined,{watch:60000})
    assert.deepEqual(prompts.map(p=>p.sessionId),[sid,sid])
    if (kind === 'final') assert.match(prompts[1].prompt[0].text,/^\[DS Bot transport recovery\]/)
    else assert.deepEqual(prompts[1],prompts[0])
    assert.deepEqual(events.filter(e=>e.type==='text').map(e=>e.text),['resumed'])
    assert.equal(events.at(-1).type,'done')
  })
  for (const [label,change] of [
    ['native id',({session})=>{session.acpSessionId='other'}],
    ['turn',({session})=>{session.activePrompt='new'}],
    ['seat',({session})=>{session.ownerBotId='other'}],
    ['context',({session})=>{session.hostContextKey='local:private'}],
    ['binding',({engine})=>{engine.sessions.delete('local')}],
    ['closed',({session})=>{session.nativeClosed=true}],
    ['worker',({session})=>{session._worker={}}],
    ['stop',({engine,session})=>engine.cancel(session)],
    ['host tool',({session})=>{session.activeToolAudit.hostCalls++;session.nativePromptProgress()}],
    ['native tool',({emit})=>emit(tool('late','another'))],
    ['audit tool',({session})=>session.activeToolAudit.nativeCalls.set('late',{status:'pending'})],
  ]) test('native recovery: '+kind+' stops after '+label, async () => {
    const { prompts, events } = await recovery(kind,change)
    assert.deepEqual(prompts.map(p=>p.sessionId),[sid])
    assert.equal(events.some(e=>e.text==='resumed'),false)
    assert.equal(events.filter(e=>['error','done'].includes(e.type)).length,1)
    if (kind === 'empty' && ['native id','turn','seat','context','binding','closed','worker'].includes(label)) {
      assert.equal(events.at(-1).type,'error')
      assert.equal(events.at(-1).error.code,'LOCAL_AGENT_EMPTY_RESPONSE')
    }
  })
  test('native recovery: '+kind+' revalidates the queue before writing', async () => {
    const checks = []
    const { prompts } = await recovery(kind,undefined,{beforePrompt:({session},sent)=>{
      checks.push(sent)
      if (sent) session.ownerBotId = 'new'
    }})
    assert.deepEqual(checks,[0,1])
    assert.equal(prompts.length,1)
  })
}

test('native recovery: an eviction can install the session id returned by its own load', async () => {
  const { prompts,session } = await recovery('eviction')
  assert.deepEqual(prompts.map(p=>p.sessionId),[sid,'reloaded'])
  assert.equal(session.reloadedAcpSessionId,'reloaded')
})

test('native recovery: eviction cannot overwrite a concurrent rebind', async () => {
  const { prompts,session } = await recovery('eviction',({session})=>{session.acpSessionId='other'})
  assert.deepEqual(prompts.map(p=>p.sessionId),[sid])
  assert.equal(session.acpSessionId,'other')
})

for (const [label,change] of [
  ['thought',({emit})=>emit({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'running'}})],
  ['plan',({emit})=>emit({sessionUpdate:'plan',entries:[{content:'running'}]})],
  ['partial',({emit})=>emit(message('partial'))],
  ['tool',({emit})=>emit(tool('running'))],
  ['rebind',({session})=>{session.acpSessionId='other'}],
]) test('native recovery: no network replay after initial '+label, async () => {
  const { prompts,events } = await recovery('network',change,{early:true,watch:60000})
  assert.equal(prompts.length,1)
  assert.equal(events.at(-1).type,'error')
})

test('native recovery: replacement audit keeps ownership through previous cleanup', async () => {
  const { prompts,session } = await recovery('network',({session})=>{
    session.activeToolAudit = {replacement:true}
    session.sawPromptThought = true
  })
  assert.equal(prompts.length,1)
  assert.equal(session.activeToolAudit.replacement,true)
  assert.equal(session.promptPending,true)
  assert.equal(session.sawPromptThought,true)
  assert.equal(session.activePrompt,'fresh')
})

test('native recovery: host tool arriving in the reply batch cannot start executor recovery', async () => {
  const { prompts } = await recovery('executor',({session})=>{
    session.activeToolAudit.hostCalls++
    session.nativePromptProgress()
  },{sameBatch:true})
  assert.equal(prompts.length,1)
})

for (const rebind of [false,true]) test('native recovery: abort can cancel only the original binding, rebind '+rebind, async () => {
  const { prompts,cancels } = await recovery('network',({session,abort})=>{
    if (rebind) session.acpSessionId = 'other'
    abort()
  })
  assert.equal(prompts.length,1)
  assert.deepEqual(cancels,rebind ? [] : [sid])
})
