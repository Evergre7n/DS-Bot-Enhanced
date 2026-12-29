import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as peer from '../src/host/peer-audience.js'

function fixture(){
  const request={from:'owner',to:'sender',role:'request',text:'Review A',id:'first',time:10}
  const stop={from:'sender',to:'owner',role:'reply',text:'Writer was stopped before it completed your message. Its partial output was retained and was not delivered as an answer.',id:'stop',time:20,replyTo:request.id}
  const reply={...stop,id:'real',time:40,text:'The independent check is complete.'}
  const mark=(id,sessionId,time)=>({id,sessionId,time,event:'delivered'})
  const book=[request,mark('first','sender-chat',11),stop,reply,mark('real','here',41)]
  const events=[]
  const push=(type,data)=>events.push({seq:events.length,time:25+events.length*3,type,data})
  const message=entry=>({role:'user',id:'msg-'+entry.id,source:{kind:'bot',form:'relay',role:'reply',senderName:'Writer',senderSessionId:'sender',exchangeId:entry.id,replyTo:entry.replyTo},
    content:[{type:'text',text:'[Internal peer receipt from Writer · the original exchange is closed.]\n'+entry.text}]})
  const original=message(stop),replacement=message(reply)
  const addToQueue=m=>push('agent/inbox/spliced',{target:'next-turn',start:0,inserted:[structuredClone(m)]})
  const take=m=>{
    push('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]})
    push('user/message',m)
  }
  addToQueue(original)
  const record={botId:'owner',turn:2,startSeq:events.length,since:28,trigger:{role:'reply',exchangeId:'stop',replyTo:'first',senderSessionId:'sender'}}
  push('turn/start',{turn:2})
  take(original)
  push('turn/end',{turn:2,reason:{kind:'aborted',reason:{kind:'disposed'}}})
  addToQueue(replacement)
  push('turn/start',{turn:4})
  take(replacement)
  push('assistant/message',{turn:4,message:{role:'assistant',content:[{type:'text',text:'[PASS]'}]}})
  push('turn/end',{turn:4,reason:{kind:'completed'}})
  const session={id:'here',snapshotEvents:()=>events,get seq(){return events.length}}
  const rt={state:{works:{}},chatOf:id=>id==='owner'?'here':'sender-chat',chatOwners:new Map([['here','owner']]),
    botOf:id=>({name:id==='sender'?'Writer':'Original'}),groupOwners:new Map(),taskOwners:new Map(),isPrivate:()=>false,
    deliveredReplyOf:()=>reply,exchangeOf:key=>key==='first'?request:key==='real'?reply:undefined}
  const verify=()=>peer.replacedStopReceipt(rt,session,record,book)===true
  return {rt,book,session,events,request,record,original,replacement,stop,reply,verify}
}

test('the original recipient finished the later real reply after an interrupted stop notice with no delivered mark',()=>{
  const f=fixture()
  assert.equal(f.verify(),true)
  const first=f.events.length
  assert.equal(f.verify(),true)
  assert.equal(f.events.length,first)
  assert.equal(f.book.length,5)
})

for(const [why,edit] of Object.entries({
  'altered earlier body':f=>f.original.content[0].text+=' extra',
  'altered later body':f=>f.replacement.content[0].text+=' extra',
  'other issuer':f=>f.request.from='other',
  'other target':f=>f.reply.replyTo='unknown',
  'other session':f=>f.book.at(-1).sessionId='other',
  'prior delivery was not a system stop':f=>f.stop.text='Important instructions',
  'missing later receipt':f=>f.book.pop(),
  'different room':f=>f.original.source.roomId='outside',
  'unresolved approval':f=>f.record.approval={tool:'manual'},
  'ongoing request':f=>f.rt.state.works.first={from:'owner',to:'sender'},
  'other active sender':f=>f.replacement.source.senderSessionId='other',
  'interrupted again':f=>f.events.at(-1).data.reason.kind='interrupted',
  'no later settlement':f=>f.events.at(-2).data.message.content[0].text='working',
  'additional first input':f=>{f.events[3].data.source.retried=true},
  'private file':f=>f.reply.files=[{}],
  'truncated log':f=>f.events.shift(),
  'later review only':f=>f.reply.text='[PASS]',
  'withdrawn':f=>f.rt.state.canceledDirectReplies={first:{at:42}},
  'independent outcome on the old notice':f=>f.events[2].type='tool/call',
  'user stopped':f=>f.events[4].data.reason.reason.kind='user',
  'duplicate receipt':f=>f.book.push(f.book.at(-1)),
  'exchanged identities':f=>f.replacement.id=f.original.id,
  'cross-boundary seat':f=>f.rt.isPrivate=()=>true,
})) test('retain the original uncertain checkpoint on '+why,()=>{
  const f=fixture()
  assert.equal(f.verify(),true)
  edit(f)
  assert.equal(f.verify(),false)
})

test('a terminal internal acknowledgement may have a separate reasoning block, never a trailing action',()=>{
  const f=fixture()
  const body=f.events.at(-2).data.message.content
  body.unshift({type:'reasoning',text:'internal'})
  assert.equal(f.verify(),true)
  body.push({type:'tool-call',name:'write_file'})
  assert.equal(f.verify(),false)
})

test('the later claim cannot cross an unverified continuation or a duplicate pending original',()=>{
  const f=fixture()
  const add=d=>f.events.push({type:'user/message',data:d,seq:f.events.length})
  add({id:'control',source:{kind:'dsbot-continuation',lane:'exchange:stop',routing:{info:f.original.source}}})
  assert.equal(f.verify(),false)
})
