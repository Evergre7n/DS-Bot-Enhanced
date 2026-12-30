import assert from 'node:assert/strict'
import {test} from 'node:test'
import {historyProjection, historyStep, historySteps, replayPrefix} from '../src/client/native-history.js'

// 只用合成事件。静默间隔前是 ACP 回放，后面是真实工具和新内容。
function example(pairs = 16, turn = 1, seq = 5) {
  const stream = [], content = []
  let time = 1700000000000
  const append = (type, texts, elapsed = 0, silence = 0) => {
    const index = content.length
    const block = {type,text:texts.join('')}
    const dt = texts.slice(1).map(()=>elapsed)
    content.push(block)
    stream.push({type:'chunk',time,chunk:{type:'block-start',index,blockType:type}},
      {type:type+'-chunks',time0:time,index,dt,texts})
    time += elapsed * dt.length + silence
    stream.push({type:'chunk',time,chunk:{type:'block-end',index,block}})
  }
  for (let i=0; i<pairs; i++) {
    append('text',['Old answer '+i,'[PASS]'],1)
    append('reasoning',['▸ Prior tool '+i],0,i===pairs-1 ? 3000 : 0)
  }
  append('text',['New answer'])
  append('reasoning',['▸ Current tool'])
  content.push({type:'tool-call',name:'current',id:'tool-1',arguments:'{}'})
  return {type:'assistant/message',surfaceOp:'append',seq,time,data:{turn,step:1,
    message:{id:'msg-'+seq,role:'assistant',source:{kind:'model',provider:'local-antigravity'},content},stream}}
}

const asData = ({seq,time,data:{turn,step,message}}) => {
  const blocks = message.content.map(({type,...b})=>({kind:type,...b}))
  return {status:'settled',time,turn,step,blocks,finalNode:{seq,time,turn,step,messageId:message.id,blocks}}
}
function project(event) {
  const hp = historyProjection
  const match = hp.match[event.type](event)
  assert.ok(match)
  const state = hp.start({}, {event})
  assert.equal(hp.buildLocationData({state},'step'),null)
  const proof = hp.buildLocationData({state},'turn')
  assert.equal(hp.buildLocationData({state},'turn',proof),proof)
  return {turn:proof.turn,data:new Map([[proof.key,proof.value]])}
}

test('history display: changes only the burst prefix, never timestamps or neighboring records',()=>{
  const event = example(200)
  const current = asData(event), other = asData(example(16,2,6))
  const steps = Object.freeze([current,other])
  const before = JSON.stringify([event,current])
  const location = project(event)
  const view = historySteps(steps,location)
  assert.equal(view[0],historyStep(current,location))
  assert.equal(view,historySteps(steps,location))
  assert.equal(view[1],other)
  assert.equal(view[0].finalNode.blocks,view[0].blocks)
  assert.deepEqual(view[0].blocks,current.blocks.slice(400))
  assert.equal(view[0].time,event.time)
  assert.equal(view[0].finalNode.seq,event.seq)
  assert.equal(view[0].finalNode.messageId,event.data.message.id)
  assert.equal(JSON.stringify([event,current]),before)
  assert.equal(historySteps(steps,undefined),steps)
  assert.equal(historyStep(current,{data:new Map()}),current)
})

test('history display: a different time line, stale proof or live stream cannot fold the step',()=>{
  const event=example(), data=asData(event), location=project(event)
  assert.equal(historyStep(data,project(example(16,1,18))),data)
  for (const step of [
    {...data,step:2}, {...data,turn:2}, {...data,status:'running'}, {...data,blocks:data.blocks.slice(1)},
    {...data,finalNode:{...data.finalNode,messageId:'other'}}, {...data,finalNode:undefined},
  ]) assert.equal(historyStep(step,location),step)
})

test('history display: a quotation, normal pacing, partial log or an unrelated route never suffices',()=>{
  assert.equal(replayPrefix(example(15)),0)
  for (const mutate of [
    e=>{e.surfaceOp='replace'}, e=>{e.data.message.source.provider='local-codex-cli'},
    e=>{e.data.message.role='user'}, e=>{e.data.stream[2].time+=800},
    e=>{e.data.stream[1].dt[0]=-1}, e=>{e.data.stream[1].texts[0]='wrong'},
    e=>{e.data.stream[1].dt=[]}, e=>{e.data.stream[3].chunk.index=0},
    e=>{e.data.stream[0].chunk.type='finish'}, e=>{e.data.stream[4].type='tool-call-chunks'},
    e=>{e.data.stream[95].time-=1001}, e=>{e.data.stream[96].chunk.blockType='image'},
    e=>{e.data.stream[1].texts[1]=e.data.message.content[0].text='quote'},
    e=>{e.data.message.content[0].type='tool-call'}, e=>{e.data.message.content[1].text='normal reasoning'},
    e=>{e.data.stream=e.data.stream.slice(0,96)}, e=>{e.data.stream=undefined},
    e=>{e.data.stream[4].texts[0]=e.data.message.content[1].text='thought'},
    e=>{e.data.stream[1].texts[1]=''; e.data.message.content[0].text='Old answer 0'},
  ]) {
    const ev = example()
    mutate(ev)
    assert.equal(replayPrefix(ev),0,String(mutate))
  }
})
