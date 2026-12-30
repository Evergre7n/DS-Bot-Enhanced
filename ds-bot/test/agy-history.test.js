import assert from 'node:assert/strict'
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
