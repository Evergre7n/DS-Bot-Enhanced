import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeCompactionSummaryWithFallback } from '../src/host/parts.js'

const session = { id:'fake', toolHistory:() => [] }
const ok = { finish:{kind:'stop'}, blocks:()=>[{ type:'text', text:'Still working on the same item.' }] }
function setup(levels, run, signal) {
  const calls = []
  const request = () => executeCompactionSummaryWithFallback({
    one:{provider:'fake', model:'small', reasoningEffort:'high'}, head:[], tail:[], prompt:'Checkpoint',
    session, signal, input:{}, maxTokens:128,
    info:{maxOutputTokens:512, reasoning:levels && {efforts:levels.map(id=>({id}))}},
    runAssemble:async input=>{calls.push(input);return run?run(input,calls.length):ok},
  })
  return {request,calls}
}

test('checkpoint chooses a supported level on the same model, or omits the field altogether', async () => {
  for (const [levels,chose] of [
    [['high','max'],'high'], [['high','low','off'],'off'], [['low','high'],'low'], [['none','minimal'],'none'],
    [['medium','high'],'medium'], [[],undefined], [undefined,undefined],
  ]) {
    const {request,calls}=setup(levels)
    const out=await request()
    assert.equal(calls.length,1)
    assert.equal(calls[0].model,'small')
    assert.equal(calls[0].reasoningEffort,chose)
    if (!chose) assert.ok(!Object.hasOwn(calls[0],'reasoningEffort'))
    assert.equal(calls[0].maxTokens,512)
    assert.match(out.summary,/same item/)
  }
})

test('a stale capability may be dropped once for a rejection delivered as a stream finish or exception', async () => {
  for (const throwing of [true,false]) {
    const {request,calls}=setup(['medium','high'],(opts,count)=>{
      if(count===1) {
        const message='provider "fake" model "small" does not support reasoning effort "medium"'
        if (throwing) throw new Error(message)
        return {finish:{kind:'error',failure:{message}}}
      }
      assert.ok(!Object.hasOwn(opts,'reasoningEffort'))
      return ok
    })
    assert.match((await request()).summary,/same item/)
    assert.equal(calls.length,2)
    assert.deepEqual(calls[1].messages,calls[0].messages)
  }
})

test('cancellation, transport trouble and a failed second call never cascade into additional calls', async () => {
  for (const mode of ['cancel','network','retry']) {
    const ctrl=new AbortController()
    const {request,calls}=setup(['medium','high'],(_opts,count)=>{
      if (mode==='cancel') ctrl.abort()
      if (mode==='network') throw new Error('503 unavailable')
      if (mode==='retry' && count===1) return {finish:{kind:'error',failure:{message:'unsupported reasoning_effort'}}}
      throw new Error('unsupported reasoning effort')
    },ctrl.signal)
    await assert.rejects(request,/unsupported|503/)
    assert.equal(calls.length,mode==='retry'?2:1)
  }
})

test('a truncated summary still gets a bounded text-only retry without an effort override', async () => {
  const {request,calls}=setup(['high'],(_opts,count)=>count===1?{finish:{kind:'max-tokens'},blocks:()=>[]}:ok)
  assert.match((await request()).summary,/same item/)
  assert.equal(calls.length,2)
  assert.equal(calls[1].reasoningEffort,undefined)
  assert.notDeepEqual(calls[0].messages,calls[1].messages)
})
