import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const sid = '11111111-2222-4333-8444-555555555555'
const refusal = (session = sid) => ({ code:-32603, message:"Can't add this prompt to session " + session +
  ': the running prompt is being cancelled; wait for it to finish, then send this prompt again' })

// 走真实 JSON-RPC 请求回调，区分写管道、明确拒绝和原生接收。
async function attempt(response, { watch = 0, overrides = {}, late } = {}) {
  const engine = new AntigravityEngine('local-antigravity', {}, {})
  const events = [], requests = [], replies = [], writes = []
  const abort = new AbortController()
  const session = { dshSessionId:'local', acpSessionId:sid, toolCalls:new Map(), push:e=>events.push(e) }
  engine.sessions.set('local',session)
  engine.agyStreamStallTimeoutMs = watch
  const notice = update => engine.onNotice('session/update',{sessionId:sid, update})
  const peer = new JsonRpcPeer(({id,method,params},written) => {
    if (method !== 'session/prompt') return
    written?.()
    requests.push(structuredClone(params))
    const index = requests.length
    const action = {abort,engine,session,notice}
    const error = response(index,action)
    if (!error) notice({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'accepted'}})
    peer.handleLine(JSON.stringify({id,...(error ? {error} : {result:{stopReason:'end_turn'}})}))
    if (index === 1 && late) setTimeout(()=>late(action),10)
  })
  engine.ensure = async () => peer
  engine.peer = peer
  const timer = setTimeout(()=>abort.abort(),16000)
  try {
    await engine.prompt(session,[{type:'text',text:'A B C'}],{turnId:'new',signal:abort.signal,
      onPromptReply:(...a)=>replies.push(a),onPromptWritten:id=>writes.push(id),...overrides})
  } finally { clearTimeout(timer) }
  assert.equal(session.promptPending,false)
  assert.equal(session.activeToolAudit,undefined)
  return {events,requests,replies,writes}
}

for (const watch of [0,60000]) test('AGY cancel: keep one input through two explicit native refusals, watch '+watch,async()=>{
  const {requests,events,replies,writes} = await attempt(i=>i<=2 ? refusal() : undefined,{watch})
  assert.equal(requests.length,3)
  assert.deepEqual(requests,[requests[0],requests[0],requests[0]])
  assert.deepEqual(writes,[1,2,3])
  assert.deepEqual(replies,[[3,true]])
  assert.deepEqual(events.filter(e=>['text','done','error'].includes(e.type)).map(e=>e.type),['text','done'])
})

for (const [label,response] of [
  ['different session',()=>refusal('wrong')],
  ['unrelated internal error',()=>({code:-32603,message:'Internal error'})],
  ['wrong code',()=>({...refusal(),code:-32601})],
  ['quoted refusal',()=>({...refusal(),message:'Earlier: '+refusal().message})],
  ['native progress',(_,{notice})=>{notice({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'running'}});return refusal()}],
  ['text',(_,{notice})=>{notice({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'running'}});return refusal()}],
  ['tool',(_,{session})=>{session.activeToolAudit.hostCalls++;return refusal()}],
]) test('AGY cancel: refuse replay after '+label,async()=>{
  const {requests,events} = await attempt(response)
  assert.equal(requests.length,1)
  assert.equal(events.at(-1).type,'error')
})

for (const [label,late] of [
  ['abort',({abort})=>abort.abort()],
  ['stop',({engine,session})=>engine.cancel(session)],
  ['new session',({session})=>{session.acpSessionId='changed'}],
  ['new peer',({engine})=>{engine.peer=undefined}],
  ['replacement',({engine})=>engine.sessions.delete('local')],
  ['late output',({notice})=>notice({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'already running'}})],
]) test('AGY cancel: stop during backoff on '+label,async()=>{
  const {requests,events} = await attempt(i=>i===1?refusal():undefined,{late})
  assert.equal(requests.length,1)
  assert.equal(events.at(-1).type,'error')
})

test('AGY cancel: persistent refusal has a finite budget and no positive receipt',async()=>{
  const {requests,events,replies} = await attempt(()=>refusal())
  assert.equal(requests.length,7)
  assert.equal(events.at(-1).type,'error')
  assert.equal(events.at(-1).error.code,'AGY_PROMPT_NOT_ACCEPTED')
  assert.deepEqual(replies,[])
})
