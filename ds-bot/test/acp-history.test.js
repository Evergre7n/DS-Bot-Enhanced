import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

for (const strict of [false, true]) test('native history: ACP reopen ' + (strict?'managed':'generic') + ' retains current events only', async () => {
  const engine = new AcpEngine('local-test', {})
  const current = engine.sessionFor('target'), neighbor = engine.sessionFor('other')
  const events=[], adjacent=[]
  current.acpSessionId = 'original'
  current.push = item => events.push(item)
  neighbor.acpSessionId = 'neighbor'
  neighbor.push = item => adjacent.push(item)
  const emit = (update, sessionId = 'original') => engine.onNotice('session/update',{sessionId,update},peer)
  const body = text => ({sessionUpdate:'agent_message_chunk',content:{type:'text',text}})
  let loads = 0
  const started = Promise.withResolvers()
  let inFlight
  const peer = new JsonRpcPeer(({id,method,params}) => {
    if (method==='session/prompt' && params.sessionId==='neighbor') {
      inFlight=id
      started.resolve()
      return
    }
    if (method==='session/load') {
      loads++
      emit(body('old'))
      emit({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'earlier'}})
      emit({sessionUpdate:'tool_call',toolCallId:'previous',title:'history',status:'pending'})
      emit({sessionUpdate:'available_commands_update',availableCommands:[{name:'reload'}]})
      emit(body('parallel'),'neighbor')
      peer.handleLine(JSON.stringify({id:inFlight,result:{stopReason:'end_turn'}}))
    }
    if (method==='session/prompt') emit(body('new'))
    const result=method==='session/prompt'?{stopReason:'end_turn'}:{sessionId:'original'}
    peer.handleLine(JSON.stringify({jsonrpc:'2.0',id,result}))
  })
  if (strict) engine.caps={agentName:'deepseek-harness-acp', load:true}
  engine.peer=peer
  engine.ensure=async()=>peer
  const parallel=engine.prompt(neighbor,[{type:'text',text:'work'}],{turnId:'other',signal:AbortSignal.timeout(4000)})
  await Promise.race([started.promise,parallel.then(()=>assert.fail('neighbor did not start'))])
  const loaded=await engine.open('target',{cwd:tmpdir(),resumeId:'original',preset:'read-only'})
  assert.equal(loaded,current)
  assert.equal(loads,1)
  assert.equal(events.length,0)
  assert.equal(current.toolCalls.size,0)
  assert.deepEqual(engine.commands.get('original'),['reload'])
  await parallel
  assert.deepEqual(adjacent.map(x=>x.type),['text','done'])
  assert.deepEqual(adjacent.filter(x=>x.type==='text').map(x=>x.text),['parallel'])
  await engine.prompt(current,[{type:'text',text:'go'}],{turnId:'only',signal:AbortSignal.timeout(4000)})
  assert.deepEqual(events.map(x=>x.type),['text','done'])
  assert.equal(events[0].text,'new')
})

test('native history: failed reopen releases its guard and discards pending approvals', async () => {
  const engine = new AcpEngine('local-test', {})
  const s = engine.sessionFor('host')
  s.acpSessionId = 'bound'
  const events = []
  s.push = x=>events.push(x)
  const notice = text=>engine.onNotice('session/update',{
    sessionId:'bound',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}},
  },peer)
  let choice
  const peer={async request(method) {
    if (method==='session/load') {
      notice('old')
      choice = await engine.onRequest('session/request_permission',{
        sessionId:'bound',options:[{kind:'allow_once',optionId:'one'}],toolCall:{toolCallId:'old'},
      },{},peer)
      throw Error('session/load timed out')
    }
    if (method==='session/prompt') {
      notice('after recovery')
      return {stopReason:'end_turn'}
    }
    throw Error('Unexpected '+method)
  }}
  engine.peer = peer
  engine.ensure = async()=>peer
  await assert.rejects(engine.open('host',{cwd:tmpdir(),resumeId:'bound',preset:'read-only'}),/timed out/)
  assert.equal(choice.outcome.outcome,'cancelled')
  assert.deepEqual(events,[])
  await engine.prompt(s,[{type:'text',text:'go'}],{turnId:'new',signal:AbortSignal.timeout(4000)})
  assert.deepEqual(events.map(x=>x.type),['text','done'])
  assert.equal(events[0].text,'after recovery')
})
