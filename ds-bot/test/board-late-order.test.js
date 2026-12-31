import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { fakeContext } from './fake-ctx.js'
import { install as board } from '../src/host/board-runtime.js'
import { install as delivery } from '../src/host/delivery.js'
import { install as handoffs } from '../src/host/handoffs.js'
import { install as turns } from '../src/host/turns.js'
import { resumeText } from '../src/host/resume.js'
import { installDSBotGate } from '../src/host/gate/dsbot-host.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

async function host(t) {
  const home = await mkdtemp(join(tmpdir(),'board-late-'))
  const agents = new Map(), events = [], outgoing = [], ledger = [], pending = []
  const ctx = fakeContext({ services:{agents} })
  const bots = { a:{id:'a',name:'Issuer'}, b:{id:'b',name:'Owner'} }
  const rt = {
    home, teamTools:[], state:{bots,rooms:{},exchangeTurns:{},exchanges:[],works:{},questions:{}},
    botOf:id=>bots[id], chatOf:id=>bots[id]?.sessionId, selfOf:id=>rt.chatOwners.get(id),
    chatOwners:new Map(), groupOwners:new Map(), taskOwners:new Map(), pastOwners:new Map(),
    roomOf:()=>undefined, activeRoomOf:()=>undefined, isBotSession:id=>rt.chatOwners.has(id),
    save:async()=>{}, load:async()=>{}, ensureCapabilities:async()=>{}, hideBotUnusedTools:()=>{}, userWrote:()=>{},
    isPrivate:()=>false, readOnly:()=>undefined, canUnifyPeerBrain:()=>true,
    ledger:{ importer(){}, records:()=>ledger, append:(_,record)=>ledger.push(record), written:async()=>{} },
  }
  for (const bot of Object.values(bots)) {
    const id = bot.sessionId = 'chat-' + bot.id
    rt.chatOwners.set(id,bot.id)
    const inbox = { nextTurn:[], nextStep:[] }
    const agent = { id, session:{id,snapshotEvents:()=>events}, inbox,
      ctx:{tools:{get:(name,who)=>who === agent && ctx.registeredTools.get(name)}},
      followup:msg=>inbox.nextTurn.push(msg) }
    agents.set(id,agent)
  }
  ctx.sessionController = { resolveAgent:async id=>({agent:agents.get(id)}) }
  ctx.sessions = {flush:async()=>true}
  handoffs(rt)
  rt.ctx = ctx
  delivery(rt)
  turns(rt)
  board(rt)
  for (const tool of rt.teamTools) ctx.tools.register(tool)
  t.after(async()=>{
    await rt.board.settled()
    await ctx.dispose()
    await rm(home,{recursive:true,force:true})
  })
  const agent = agents.get('chat-b')
  const send = rt.deliver
  rt.deliver = args=>{
    outgoing.push(args)
    const result = send(args)
    pending.push(result)
    return result
  }
  return { rt, ctx, agent, agents, events, outgoing, ledger, pending }
}

// 让宿主构造首发信封，主单与补单在同一回合登记，收尾时由 joined 产生真实的 deferred 信封。
async function pair(t, { accept = true, append = false, waive = false } = {}) {
  const {rt,ctx,agent,events,outgoing,ledger,pending} = await host(t)
  const emit = (type,data)=>{
    const event = { type, data, seq:events.length+1, time:Date.now() }
    events.push(event)
    for (const fn of ctx.listeners.get('session/event')) fn(agent.session,event)
  }
  const start = (turn,...messages)=>{
    emit('turn/start',{turn})
    for (const m of messages) emit('user/message',m)
  }
  const end = async (turn,text)=>{
    emit('assistant/message',{turn,message:{role:'assistant',id:'result-'+turn,content:[{type:'text',text}]}})
    emit('turn/end',{turn,reason:{kind:'completed'}})
    await Promise.all(pending)
    await rt.board.settled()
  }
  const {store} = rt.board
  let parentId
  if (waive) {
    const parent = await store.offer({botId:'a',sessionId:'chat-a',source:'user',inputId:'p',title:'Parent'})
    parentId = parent.id
    await store.act({botId:'a'},{id:parentId,action:'register'})
  }
  const request = async (exchangeId,text,assignment=true)=>{
    rt.openWork(exchangeId,{from:'a',to:'b',fromPart:'chat-a'})
    await rt.deliver({role:'request',exchangeId,fromId:'a',toId:'b',text,fromPart:'chat-a',
      fromSessionId:'chat-a',independentRequest:assignment,boardAssignment:{assignment,text,parentId,senderSessionId:'chat-a'}})
    return agent.inbox.nextTurn.shift()
  }
  const main = await request('main','请复核发布报告')
  const extra = await request('extra',append ? '补充要求，补测离线运行' : '请检查离线环境并交付结论',!append)
  start(1,main,extra)
  const call = (messages,provider='direct-api',options={})=>{
    const args = {sessionId:agent.id,messages,provider,...options}
    return provider.startsWith('local-') ? rt.board.beforeLocal(args) : rt.board.beforeModel(agent,args)
  }
  const initial = await call([main,extra])
  const read = ()=>store.list({user:true},{ownerId:'b'})
  const cards = await read()
  assert.equal(cards.length,append ? 1 : 2)
  for (const card of cards) {
    assert.ok(initial.includes(card.id))
    assert.equal(card.status,'doing')
    if (waive && card.inputId === 'extra') {
      await store.act({botId:'a'},{id:card.id,action:'waive',reason:'Optional for this release'})
      continue
    }
    const review = await store.act({botId:'b'},{id:card.id,action:'submit',sessionId:agent.id,
      summary:'Both offline checks passed.',evidence:['https://example.test/combined']})
    if (accept || (!append && card.inputId === 'main')) {
      await store.act({botId:'a'},{id:card.id,action:'accept',deliveryId:review.deliveries.at(-1).id})
    }
  }
  await end(1,'Both offline checks passed.')
  const [late] = agent.inbox.nextTurn
  assert.equal(late.source.deferred,true)
  assert.equal(late.source.exchangeId,'extra')
  assert.equal(late.source.senderPart,'chat-a')
  assert.notEqual(late.id,extra.id)
  assert.ok(rt.state.works.extra)
  assert.equal(outgoing.filter(a=>a.replyTo === 'main').length,1)
  outgoing.length = 0
  return {rt,ctx,agent,events,ledger,outgoing,main,extra,late:agent.inbox.nextTurn.shift(),read,start,end,call,request,emit}
}

for (const provider of ['direct-api','local-codex-cli']) {
  test('accepted private orders: joined late delivery ends silently on '+provider,async t=>{
    const {rt,ctx,agent,late,outgoing,ledger,start,end,call,read} = await pair(t)
    const before = await read(), receipts = structuredClone(ledger)
    const tool = ctx.registeredTools.get('task_board')
    const execute = tool.execute, actions = []
    t.mock.method(tool,'execute',(args,exec)=>{
      assert.equal(exec.agent,agent)
      actions.push(args.action)
      return execute(args,exec)
    })
    const held = rt.state.bots.b.upstreamRetry = {heldPeers:[{exchangeId:'another'}]}
    const queued = {id:'unrelated'}
    agent.inbox.nextTurn.push(queued)
    start(2,late)
    const options = provider === 'direct-api' ? {} : {nativeDelivery:{admittedIds:[late.id]}}
    const answer = await call([late],provider,options)
    assert.equal(answer.clarification[1].text,'[PASS]')
    assert.deepEqual(actions,['get'])
    assert.ok(rt.state.works.extra)
    await end(2,answer.clarification[1].text)
    assert.equal(rt.state.works.extra,undefined)
    assert.equal(rt.state.bots.b.upstreamRetry,held)
    assert.deepEqual(outgoing,[])
    assert.deepEqual(ledger,receipts)
    assert.deepEqual(agent.inbox.nextTurn,[queued])
    assert.deepEqual(await read(),before)
    assert.equal(rt.board.warnings.size,0)
  })
}

test('accepted private orders: the exact appended input and a previously delivered reply stay closed',async t=>{
  const {rt,late,read,start,call,end,outgoing} = await pair(t,{append:true})
  await rt.deliver({role:'reply',exchangeId:'answered',fromId:'b',toId:'a',text:'Prior result',replyTo:'extra'})
  assert.equal(rt.deliveredReplyOf('b','a','extra').text,'Prior result')
  outgoing.length = 0
  const before = await read()
  assert.equal(before[0].additions[0].inputId,'extra')
  start(2,late)
  const answer = await call([late])
  assert.equal(answer.clarification[1].text,'[PASS]')
  await end(2,answer.clarification[1].text)
  assert.deepEqual(outgoing,[])
  assert.deepEqual(await read(),before)
  assert.equal(rt.deliveredReplyOf('b','a','extra').id,'answered')
})

test('accepted private orders: a new assignment with identical text still registers and answers',async t=>{
  const {rt,request,read,start,end,call,outgoing} = await pair(t)
  const fresh = await request('new','请检查离线环境并交付结论')
  start(2,fresh)
  const result = await call([fresh])
  const row = (await read()).find(card=>card.inputId === 'new')
  assert.equal(row.status,'doing')
  assert.ok(result.includes(row.id))
  await end(2,'new result')
  assert.equal(outgoing.filter(item=>item.replyTo === 'new' && item.text === 'new result').length,1)
  assert.ok(rt.state.works.extra)
})

test('accepted private orders: a submission awaiting review cannot suppress a reply',async t=>{
  const {rt,late,read,start,call} = await pair(t,{accept:false})
  start(2,late)
  await assert.rejects(call([late]),/registration receipt/)
  assert.equal((await read()).find(c=>c.inputId === 'extra').status,'review')
  assert.ok(rt.state.works.extra)
})

test('accepted private orders: waiving a parent requirement leaves the task open',async t=>{
  const {late,read,start,call} = await pair(t,{waive:true})
  const before = await read(), child = before.find(c=>c.inputId === 'extra')
  assert.equal(child.required,false)
  assert.equal(child.status,'doing')
  assert.equal(child.deliveries.length,0)
  start(2,late)
  await assert.rejects(call([late]),/replay/)
  assert.deepEqual(await read(),before)
})

test('accepted private orders: altered routes, evidence gaps and outstanding handoffs keep the original gate',async t=>{
  const env = await pair(t)
  const {rt,events,late,ledger,read,start,call} = env
  const prior = await read()
  const work = structuredClone(rt.state.works.extra)
  const initial = structuredClone(events), history = structuredClone(ledger)
  const variants = [
    m=>{m.content[0].text+=' changed'},
    m=>{m.content.push({type:'file',attachment:{name:'more'}})},
    m=>{m.source.senderChatSessionId='another'},
    m=>{m.source.senderPart='another'},
    m=>{m.source.audience='user'},
    m=>{m.source.peerRequest=true},
    m=>{delete m.source.deferred},
    ()=>{events.find(e=>e.type==='user/message' && e.data.source.exchangeId==='extra').data.content[0].text+=' changed'},
    ()=>{ledger.find(e=>e.id==='extra' && e.role==='request').to='another'},
    ()=>{ledger.splice(ledger.findIndex(e=>e.id==='extra' && e.event==='delivered'),1)},
    ()=>{rt.state.works.extra.open=['child']},
    ()=>{rt.state.works.extra.parent='parent'},
    ()=>{rt.state.works.extra.held='answer still due'},
    ()=>{rt.state.works.extra.results=[{id:'unfinished'}]},
    ()=>{rt.state.works.extra.privateReplyAttachments={}},
    ()=>{rt.state.works.extra.to='another'},
    ()=>{rt.state.canceledDirectReplies={extra:true}},
    ()=>{rt.state.stagedPrivateReplySettlements={extra:{}}},
  ]
  let turn = 2
  for (const mutate of variants) {
    events.splice(0,events.length,...structuredClone(initial))
    ledger.splice(0,ledger.length,...structuredClone(history))
    rt.state.works.extra=structuredClone(work)
    delete rt.state.canceledDirectReplies
    delete rt.state.stagedPrivateReplySettlements
    const replay = structuredClone(late)
    mutate(replay)
    start(turn++,replay)
    await assert.rejects(call([replay]),/任务已结束/,String(mutate))
    assert.ok(rt.state.works.extra)
  }
  assert.deepEqual(await read(),prior)
})

test('the local DSH loop consumes only the late envelope without entering the adapter again', {timeout:10000}, async t=>{
  const {rt,ctx,agents,outgoing,pending} = await host(t)
  const root = new Context()
  t.after(()=>root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  // 安装版在模型执行前要求会话检查点有持久化回执。实际写入本测试的临时目录。
  root.on('session/flush', session => writeFile(join(rt.home,'late-events.json'), JSON.stringify(session.snapshotEvents()), {flush:true}))
  let calls = 0
  class Offline extends LlmAdapter {
    async resolveModel(provider,id) {
      return {provider,id,name:id,inputModalities:['text'],context:{contextWindow:100000}}
    }
    async *stream() {
      calls++
      const text = 'Report ready.'
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  root.llm.registerAdapter(['late-test'],new Offline())
  await mountAgentLoopTestHarness(root)
  const agent = await root.agentLoop.create(SessionId('chat-b'),{provider:'late-test',model:'offline'})
  agents.set('chat-b',agent)
  for (const tool of rt.teamTools) root.tools.register(tool)
  const configPath = join(rt.home,'fixture-policy.json')
  await writeFile(configPath,JSON.stringify({version:1,limitBytes:10000,boundBotIds:[],
    repositoryRoot:rt.home,contractPath:join(rt.home,'fixture-contract')}))
  ctx.llm = root.llm
  installDSBotGate(rt,{configPath,isAgentLoopRequest:()=>true,
    createSystemMessage:text=>({role:'system',content:[{type:'text',text}]})})
  let completed = Promise.withResolvers()
  root.on('session/event',(session,event)=>{
    try {
      for (const fn of ctx.listeners.get('session/event')) fn(session,event)
      if (event.type === 'turn/end') completed.resolve(event.data.reason)
    } catch (error) {
      completed.reject(error)
      throw error
    }
  })
  const order = {role:'request',exchangeId:'x',fromId:'a',toId:'b',fromPart:'chat-a',fromSessionId:'chat-a',text:'请复核发布报告'}
  await rt.deliver({...order,independentRequest:true,boardAssignment:{assignment:true,text:order.text,senderSessionId:'chat-a'}})
  assert.equal((await completed.promise).kind,'completed')
  await Promise.all(pending)
  await rt.board.settled()
  const store = rt.board.store
  const [card] = await store.list({user:true})
  assert.equal(card.status,'doing')
  const review = await store.act({botId:'b'},{id:card.id,action:'submit',sessionId:agent.id,
    summary:'Report ready.',evidence:['https://example.test/report']})
  await store.act({botId:'a'},{id:card.id,action:'accept',deliveryId:review.deliveries[0].id})
  const saved = await store.list({user:true})
  assert.equal(calls,1)
  assert.ok(rt.deliveredReplyOf('b','a','x'))
  completed = Promise.withResolvers()
  outgoing.length = 0
  await rt.deliver({...order,deferred:true})
  const reason = await completed.promise
  await Promise.all(pending)
  await rt.board.settled()
  const events = agent.session.snapshotEvents()
  const late = events.find(e=>e.type==='user/message' && e.data.source?.deferred)
  assert.ok(late)
  assert.ok(events.some(e=>e.type==='agent/inbox/spliced' && e.seq<late.seq &&
    e.data.inserted.some(m=>m.id===late.data.id)))
  assert.deepEqual(reason,{kind:'completed'})
  assert.equal(calls,1)
  assert.equal(outgoing.length,1)
  assert.equal(outgoing[0].deferred,true)
  assert.deepEqual(await store.list({user:true}),saved)
  assert.equal(rt.board.warnings.size,0)
})

test('accepted private orders: verify the current read and the same registered, submitted and accepted card',async t=>{
  const {rt,ctx,late,start,call,read} = await pair(t)
  const before = await read(), store = rt.board.store, get = store.get
  let change
  t.mock.method(store,'get',async (...args)=>{
    const card = await get(...args)
    if (card?.inputId === 'extra') change(card)
    return card
  })
  let turn = 2
  for (const mutate of [
    c=>{c.id='different'},
    c=>{c.runs[0].checkedAt=undefined},
    c=>{c.runs[0].eventIndex=c.events.length},
    c=>{c.runs[0].messageId='different'},
    c=>{c.events.find(e=>e.action==='register').by='a'},
    c=>{c.events.find(e=>e.action==='submit').detail='different'},
    c=>{c.events.find(e=>e.action==='accept').by='b'},
    c=>{c.deliveries[0].acceptedAt++},
    c=>{c.deliveries[0].evidence=['message:next']},
    c=>{c.deliveries[0].evidence='message:fake'},
    c=>{c.reportDue='delivery'},
  ]) {
    change = mutate
    start(turn++,late)
    await assert.rejects(call([late]),/任务已结束/,String(change))
  }
  ctx.registeredTools.delete('task_board')
  start(turn++,late)
  await assert.rejects(call([late]),/工具不可用/)
  assert.deepEqual(await read(),before)
})

test('accepted private orders: single-message proof cannot replace a different admitted input',async t=>{
  const {late,start,call,read} = await pair(t)
  const before = await read()
  start(2,late)
  await assert.rejects(call([late],'local-codex-cli',{nativeDelivery:{admittedIds:[late.id,'also-admitted']}}),/任务已结束/)
  start(3,late,{id:'fresh',role:'user',source:{kind:'user'},content:[{type:'text',text:'another request'}]})
  await assert.rejects(call([late]),/任务已结束/)
  assert.deepEqual(await read(),before)
})

test('accepted private orders: do not release an outstanding result that appears after the final read',async t=>{
  const {rt,late,start,end,call,outgoing} = await pair(t)
  start(2,late)
  const answer = await call([late])
  assert.equal(answer.clarification[1].text,'[PASS]')
  rt.state.works.extra.held = 'Still owed'
  await end(2,answer.clarification[1].text)
  assert.equal(rt.state.works.extra.held,'Still owed')
  assert.deepEqual(outgoing,[])
})

// 重启件只有宿主固定指令，原文只在最初一轮和收发双方的投递账本。模拟任务在另一个正常回合先被提交、验收。
async function interrupted(t,{block=true,required=false,steps=1,priority=false,expiry=false,open=false}={}) {
  const {rt,agent,ctx,events,ledger,outgoing,pending} = await host(t)
  const {store} = rt.board
  const emit = (type,data)=>{
    const event = { type, data, seq:events.length+1, time:Date.now() }
    events.push(event)
    for (const fn of ctx.listeners.get('session/event')) fn(agent.session,event)
  }
  const text = '请复核本次交付并给出报告', input = 'restart'
  const route = {role:'request',exchangeId:input,fromId:'a',toId:'b',fromPart:'chat-a'}
  let parentId
  if (required) {
    const parent = await store.offer({botId:'a',sessionId:'chat-a',source:'user',inputId:'parent',title:'Assignment'})
    await store.act({botId:'a'},{id:parent.id,action:'register'})
    parentId = parent.id
  }
  if (open) rt.openWork(input,{from:'a',to:'b',fromPart:'chat-a'})
  await rt.deliver({...route,text,independentRequest:true,fromSessionId:'chat-a',
    expiresAt:expiry ? Date.now()+60000 : undefined,
    boardAssignment:{assignment:true,text,parentId,senderSessionId:'chat-a'}})
  const take=()=>{
    const message=structuredClone(agent.inbox.nextTurn.shift())
    message.source.dsbotAdmission = {version:1,cursor:0,burst:1,humanUsed:false,scheduleResume:false,scheduleRun:0}
    return message
  }
  const original = take()
  if (priority) original.source.mainBotPriority = true
  const clock = id=>({role:'user',id,source:{kind:'time-context',form:'snapshot',sections:[]},
    content:[{type:'text',text:'Clock'}]})
  const begin = (turn,message)=>{
    const messages = [message,clock('clock-'+turn)]
    emit('turn/start',{turn})
    for (const item of messages) emit('user/message',item)
    return messages
  }
  const invoke = messages=>rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages})
  await invoke(begin(5,original))
  const [card] = await store.list({user:true},{ownerId:'b'})
  assert.equal(card.status,'doing')
  assert.equal(card.required,required)
  const act = args=>store.act({botId:'b'},{id:card.id,...args})
  if (steps) await act({action:'plan',steps:Array.from({length:steps},(_,i)=>'check '+i)})
  const exit = {turn:5,reason:{kind:'aborted',reason:{kind:'disposed'}}}
  if (block) {
    emit('turn/end',exit)
    await rt.board.settled()
    assert.equal((await store.get({user:true},card.id)).status,'blocked')
    await act({action:'resume'})
  } else {
    // 宿主在看板记下阻塞前退出。保留原生终止事件，故意没有补写看板事件。
    events.push({type:'turn/end',seq:events.length+1,data:exit,time:card.runs[0].at})
  }
  for (let index=0;index<steps;index++) await act({action:'step',index,outcome:'checked'})
  const review = await act({action:'submit',sessionId:agent.id,summary:'Result ready.',evidence:['https://example.test/verified']})
  await store.act({botId:'a'},{id:card.id,action:'accept',deliveryId:review.deliveries[0].id})
  await rt.deliver({...route,resumed:true,text:resumeText({})})
  const late = take()
  outgoing.length=0
  return {rt,agent,original,late,events,ledger,begin,emit,invoke,outgoing,pending}
}

for (const [name,settings] of [
  ['required child after owner resume',{required:true,steps:4,priority:true,expiry:true}],
  ['later submit without a saved block',{block:false,steps:6,expiry:true}],
  ['resumed empty checklist with a pending leaf work',{steps:0,priority:true,open:true}],
]) test('accepted private recovery: '+name,async t=>{
  const {rt,agent,late,begin,emit,invoke,outgoing,pending} = await interrupted(t,settings)
  const read = ()=>rt.board.store.list({user:true})
  const before = await read()
  const messages = begin(9,late)
  let chunks
  if (settings.priority) chunks = (await invoke(messages)).clarification
  else {
    const adapter = new LocalAgentAdapter({rt,record:()=>undefined})
    adapter.liveFor = async ()=>assert.fail('Reopened the engine for an accepted order')
    chunks = []
    for await (const part of adapter.stream({sessionId:agent.id,provider:'local-codex-cli',
      messages:structuredClone(messages),nativeDelivery:{admittedIds:messages.map(m=>m.id)}})) chunks.push(part)
  }
  assert.equal(chunks[1].text,'[PASS]')
  assert.equal(chunks.at(-1).reason.kind,'stop')
  emit('assistant/message',{turn:9,message:{role:'assistant',id:'skipped',content:[{type:'text',text:chunks[1].text}]}})
  emit('turn/end',{turn:9,reason:{kind:'completed'}})
  await Promise.all(pending)
  await rt.board.settled()
  assert.deepEqual(outgoing,[])
  assert.deepEqual(await read(),before)
  assert.equal(rt.state.works.restart,undefined)
  assert.equal(rt.board.warnings.size,0)
})

test('accepted private recovery: only a proven restart of that exact delivery can be silent',async t=>{
  const {rt,late,original,events,ledger,begin,invoke} = await interrupted(t)
  const record = ledger.find(e=>e.id==='restart' && e.role==='request')
  const exit = events.find(e=>e.type==='turn/end')
  const sent = record.text, body = original.content[0].text, at = exit.time
  const before = await rt.board.store.list({user:true})
  let turn = 10
  for (const change of [
    m=>{m.content[0].text+='\nAnother request'},
    m=>{m.content[0].text=m.content[0].text.replace(resumeText({}),resumeText({approval:{tool:'check'}}))},
    m=>{m.source.senderPart='stale-part'},
    m=>{m.source.dsbotAdmission.version=2},
    m=>{m.source.dsbotAdmission.senderSessionId='other'},
    ()=>{record.text+=' changed'},
    ()=>{original.content[0].text+=' changed'},
    ()=>{exit.time=before[0].deliveries[0].at},
    ()=>{rt.state.stagedPrivateReplySettlements={restart:{}}},
    ()=>{rt.state.works.restart={from:'a',to:'b',fromPart:'chat-a',at:0,open:[],results:[],parent:'open'}},
  ]) {
    record.text=sent
    original.content[0].text=body
    exit.time=at
    delete rt.state.stagedPrivateReplySettlements
    const other = structuredClone(late)
    change(other)
    const result = await invoke(begin(turn++,other))
    assert.match(result.clarification[1].text,/已验收.*未重复执行/u,String(change))
  }
  assert.deepEqual(await rt.board.store.list({user:true}),before)
})

for (const alternate of [false,true]) test('host delivery scopes a held result to its own request on the same pair '+
  (alternate?'with intervening work':'after a clean retry'), async t=>{
  const {rt,ctx,agent,events,outgoing,agents,pending} = await host(t)
  const diagnostics=[]
  rt.noteFailure=d=>diagnostics.push(d.code)
  rt.releaseKickoff=async()=>false
  const emit=(type,data)=>{
    const e={type,data,time:Date.now(),seq:events.length+1}
    events.push(e)
    for (const fn of ctx.listeners.get('session/event')) fn(agent.session,e)
  }
  const order=async key=>{
    rt.openWork(key,{from:'a',to:'b',fromPart:'chat-a'})
    await rt.deliver({role:'request',exchangeId:key,fromId:'a',toId:'b',fromSessionId:'chat-a',fromPart:'chat-a',
      independentRequest:true,text:'Verify release '+key,
      boardAssignment:{assignment:true,text:'Verify release '+key,senderSessionId:'chat-a'}})
    return agent.inbox.nextTurn.shift()
  }
  const primary=await order('original')
  emit('turn/start',{turn:1})
  emit('user/message',primary)
  emit('turn/end',{turn:1,reason:{kind:'error',error:{code:'503',message:'temporary upstream error'}}})
  await rt.board.settled()
  assert.ok(rt.state.works.original)
  const bot=rt.state.bots.b
  assert.equal(bot.upstreamRetry.heldPeers[0].senderPart,'chat-a')
  assert.equal(bot.upstreamRetry.heldPeers[0].senderChatSessionId,'chat-a')
  assert.equal(agents.get('chat-a').inbox.nextTurn.length,0)
  let input
  if (alternate) input=await order('next')
  else {
    await rt.resumeBot(bot)
    input=agent.inbox.nextTurn.shift()
    assert.equal(input.source.role,'continue')
    assert.equal(input.source.exchangeId,bot.upstreamRetry.probeExchangeId)
  }
  emit('turn/start',{turn:2})
  emit('user/message',input)
  emit('assistant/message',{turn:2,message:{role:'assistant',id:'reply',content:[{type:'text',text:'Exact synthetic report.'}]}})
  emit('turn/end',{turn:2,reason:{kind:'completed'}})
  await Promise.all(pending)
  await rt.board.settled()
  const key=alternate?'next':'original'
  assert.deepEqual(outgoing.filter(x=>x.role==='reply').map(x=>[x.toId,x.replyTo,x.text]),
    [['a',key,'Exact synthetic report.']])
  const [reply]=agents.get('chat-a').inbox.nextTurn
  assert.equal(reply.source.replyTo,key)
  assert.equal(reply.source.senderSessionId,'b')
  assert.equal(rt.state.works[key],undefined)
  assert.ok(rt.deliveredReplyOf('b','a',key))
  if (alternate) {
    assert.ok(rt.state.works.original)
    assert.ok(diagnostics.includes('PEER_REPLY_INCOMPLETE'))
    assert.equal(rt.deliveredReplyOf('b','a','original'),undefined)
  } else assert.equal(bot.upstreamRetry,undefined)
})

for (const resent of [false,true]) test('a formal order with a foreign parent leaves no outgoing ledger or inbox entry on '+(resent?'recovery':'first send'),async t=>{
  const {rt,agent,ledger}=await host(t)
  const parent=await rt.board.store.offer({source:'user',botId:'b',inputId:'private',sessionId:'chat-b',title:'Owned by recipient'})
  await assert.rejects(rt.deliver({role:'request',fromId:'a',toId:'b',exchangeId:'invalid',text:'Check report',resent,
    fromSessionId:'chat-a',independentRequest:true,boardAssignment:{text:'Check report',assignment:true,parentId:parent.id}}),
    {code:'BOARD_DELIVERY_REFUSED',message:'Parent unavailable'})
  assert.equal(agent.inbox.nextTurn.length,0)
  assert.deepEqual(ledger,[])
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

test('a rejected board reservation never creates an outgoing record',async t=>{
  const {rt,ledger,agent}=await host(t)
  t.mock.method(rt.board.store,'offer',async()=>{throw new Error('offline reservation')})
  await assert.rejects(rt.deliver({role:'request',fromId:'a',toId:'b',exchangeId:'offline',text:'Verify data',
    fromSessionId:'chat-a',independentRequest:true,boardAssignment:{assignment:true}}),{code:'BOARD_DELIVERY_REFUSED'})
  assert.deepEqual(ledger,[])
  assert.deepEqual(agent.inbox.nextTurn,[])
})

for(const resent of [false,true]) test('reserve the exact child and persist the request before exposing the message on '+(resent?'recovery':'first send'),async t=>{
  const {rt,agent,ledger}=await host(t)
  const parent=await rt.board.store.offer({source:'user',botId:'a',inputId:'order',sessionId:'chat-a',title:'Own task'})
  const timeline=[]
  const offer=rt.board.store.offer
  rt.board.store.offer=async x=>{const value=await offer(x);timeline.push('reserved');return value}
  rt.ledger.written=async()=>{timeline.push(ledger.at(-1).event??'stored')}
  const send=agent.followup
  agent.followup=msg=>{timeline.push('enqueued');send(msg)}
  await rt.deliver({role:'request',fromId:'a',toId:'b',exchangeId:'child',text:'Review release',resent,independentRequest:true,
    boardAssignment:{assignment:true,parentId:parent.id}})
  assert.deepEqual(ledger.map(x=>[x.id,x.event]),[['child',undefined],['child','delivered']])
  assert.deepEqual(timeline.slice(0,3),['reserved','stored','enqueued'])
  assert.deepEqual(agent.inbox.nextTurn.map(m=>m.source.exchangeId),['child'])
  const cards=await rt.board.store.list({user:true})
  assert.equal(cards.length,2)
  assert.equal(cards.find(c=>c.inputId==='child').parentId,parent.id)
})

test('a ledger failure after reservation cannot insert a formal message',async t=>{
  const {rt,agent,ledger}=await host(t)
  rt.ledger.written=async()=>{throw new Error('local journal unavailable')}
  await assert.rejects(rt.deliver({role:'request',fromId:'a',toId:'b',exchangeId:'fail',text:'Verify report',
    independentRequest:true,boardAssignment:{assignment:true}}),/local journal unavailable/)
  assert.equal(agent.inbox.nextTurn.length,0)
  assert.ok(!ledger.some(use=>use.event==='delivered'))
  const [card]=await rt.board.store.list({user:true})
  assert.equal(card?.status,'ended')
  assert.equal(card.delivery,'failed')
})

for (const failure of ['session','record']) test('a work review requires both durable writes and repairs only the missing mark after '+failure+' failure',async t=>{
  const {rt,agents,ctx,ledger}=await host(t)
  rt.warn=()=>{}
  rt.openWork('review',{from:'a',fromPart:'chat-a',to:'b'})
  const inbox=agents.get('chat-a').inbox
  const send=()=>rt.alertWork('review','Review pending work',{recoveryAt:19})
  let ready=false
  ctx.sessions.flush=async()=>ready||failure!=='session'
  rt.ledger.written=async()=>{
    if (!ready&&failure==='record'&&ledger.at(-1)?.event==='delivered') {
      ledger.pop()
      throw new Error('disk unavailable')
    }
  }
  assert.equal(await send(),false)
  assert.equal(inbox.nextTurn.length,1)
  assert.equal(ledger.filter(row=>row.event==='delivered').length,0)
  rt.unreadOf=()=>inbox.nextTurn.map(row=>row.source)
  assert.equal(await send(),false)
  assert.equal(inbox.nextTurn.length,1)
  ready=true
  assert.equal(await send(),true)
  assert.equal(await send(),true)
  assert.equal(inbox.nextTurn.length,1)
  assert.equal(ledger.filter(row=>row.event==='delivered').length,1)
  assert.ok(rt.state.works.review)
})

test('an already read review is never enqueued again after a missing flush acknowledgment',async t=>{
  const {rt,agents,ctx,ledger,events}=await host(t)
  rt.warn=()=>{}
  rt.openWork('review',{from:'a',fromPart:'chat-a',to:'b'})
  const inbox=agents.get('chat-a').inbox
  const send=()=>rt.alertWork('review','Review pending work',{recoveryAt:21})
  ctx.sessions.flush=async()=>false
  assert.equal(await send(),false)
  const first=inbox.nextTurn.shift()
  events.push({type:'user/message',data:first})
  ctx.sessions.flush=async()=>true
  assert.equal(await send(),true)
  assert.equal(inbox.nextTurn.length,0)
  assert.equal(ledger.filter(row=>row.event==='delivered').length,1)
})

for(const change of ['sender','owner','abandon','close']) test('a review rechecks the original assignment immediately before admission: '+change,async t=>{
  const {rt,agents,ledger}=await host(t)
  rt.warn=()=>{}
  rt.openWork('review',{from:'a',fromPart:'chat-a',to:'b'})
  rt.ensureCapabilities=async()=>{
    if(change==='sender')rt.state.works.review.from='b'
    if(change==='owner')rt.chatOwners.set('chat-a','b')
    if(change==='abandon')rt.state.abandonedWorks={review:{}}
    if(change==='close')rt.dropWork('review')
  }
  const result=await rt.alertWork('review','Review pending work',{recoveryAt:20})
  assert.equal(result,false)
  assert.deepEqual(agents.get('chat-a').inbox.nextTurn,[])
  assert.equal(ledger.filter(row=>row.event==='delivered').length,0)
})

// 同事在同一回合交付返工、再处理其他工作时，宿主可能按最早的输入启动恢复。
async function returnedOrder(t,{final='done',extra=false,reworks=1,reason:reasonText}={}) {
  const h = await host(t)
  const {rt,ctx,agent,agents,outgoing,events,pending} = h
  const issuer = agents.get('chat-a')
  const {store} = rt.board
  const emit = (type,data)=>{
    const event = {type,data,time:Date.now(),seq:events.length}
    events.push(event)
    for (const fn of ctx.listeners.get('session/event')) fn(agent.session,event)
    return event
  }
  const take = ()=>{
    const msg = structuredClone(agent.inbox.nextTurn.shift())
    msg.source.dsbotAdmission = {version:1,cursor:0,burst:1,humanUsed:false,scheduleResume:false,scheduleRun:0}
    return msg
  }
  const invoke = messages=>rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages})
  const begin = (turn,msg)=>{
    const start = emit('turn/start',{turn})
    emit('user/message',msg)
    return start
  }
  const read = ()=>store.get({user:true},card.id)
  const command = async args=>JSON.parse(await ctx.registeredTools.get('task_board').execute(
    {id:card.id,...args},{agent:issuer}))
  const make = async id=>{
    const text='请复核附件并交付报告 '+id
    await rt.deliver({role:'request',fromId:'a',toId:'b',exchangeId:id,text,fromPart:issuer.id,
      fromSessionId:issuer.id,independentRequest:true,boardAssignment:{assignment:true,text,senderSessionId:issuer.id}})
    return take()
  }
  const original = await make('original')
  begin(1,original)
  await invoke([original])
  const [card] = await store.list({user:true},{ownerId:'b'})
  assert.equal(card.status,'doing')
  const submit = async (turn)=>{
    const callId = 'submit-'+turn
    const args = {id:card.id,action:'submit',summary:'checked '+turn,evidence:['https://example.test/receipt/'+turn]}
    emit('tool/call',{turn,name:'task_board',arguments:JSON.stringify(args),callId})
    const next = await store.act({botId:'b'},{...args,sessionId:agent.id})
    const answer = JSON.stringify({id:next.id,status:next.status,deliveryId:next.deliveries.at(-1).id})
    emit('tool/result',{turn,message:{role:'tool',source:{kind:'tool',callId},toolCallId:callId,
      content:[{type:'text',text:answer}],isError:false}})
    return next.deliveries.at(-1).id
  }
  let start,input,deliveryId = await submit(1)
  for(let turn=2;turn<=reworks+1;turn++){
    emit('turn/end',{turn:turn-1,reason:{kind:'completed'}})
    await Promise.all(pending)
    await rt.board.settled()
    const reason = reasonText ?? '补充检查 '+turn
    const receipt = await command({action:'rework',deliveryId,reason})
    assert.equal(receipt.receiptSaved,true)
    input=take()
    assert.equal(input.source.peerRequest,true)
    assert.equal(input.source.replyOptional,true)
    start=begin(turn,input)
    await invoke([input])
    if(turn<=reworks || final!=='open') deliveryId = await submit(turn)
  }
  if(final==='done') await command({action:'accept',deliveryId})
  const turn=reworks+1
  if(extra){
    const callId='unrelated'
    emit('tool/call',{turn,name:'task_board',arguments:JSON.stringify({action:'list'}),callId})
    emit('tool/result',{turn,message:{role:'tool',source:{kind:'tool',callId},toolCallId:callId,isError:false,
      content:[{type:'text',text:'[]'}]}})
  }
  emit('turn/end',{turn,reason:{kind:'aborted',reason:{kind:'disposed'}}})
  await rt.board.settled()
  const current=await read()
  assert.equal(current.status,final==='open'?'blocked':final)
  const trigger={role:'request',peerRequest:true,replyOptional:true,exchangeId:input.source.exchangeId,senderSessionId:'a'}
  const record={turn,startSeq:start.seq,since:start.time,botId:'b',trigger}
  const late=async(nextTurn=turn+1)=>{
    await rt.deliver({toId:'b',fromId:'a',...trigger,resumed:true,text:resumeText({})})
    const msg=take()
    outgoing.length=0
    begin(nextTurn,msg)
    return msg
  }
  outgoing.length=0
  return {...h,record,turn,current,input,start,late,read,invoke,emit,begin,submit,command}
}

test('rework recovery: a verified accepted version does not produce a failure reply on late replay',async t=>{
  const {late,invoke,emit,turn,pending,outgoing,current,read}=await returnedOrder(t,{extra:true})
  const msg=await late()
  const {clarification}=await invoke([msg])
  assert.equal(clarification[1].text,'[PASS]')
  emit('assistant/message',{turn:turn+1,message:{role:'assistant',id:'receipt',content:[{type:'text',text:'[PASS]'}]}})
  emit('turn/end',{turn:turn+1,reason:{kind:'completed'}})
  await Promise.all(pending)
  assert.deepEqual(outgoing,[])
  assert.deepEqual(await read(),current)
})

test('rework recovery: a human can resume the interrupted rework on the original card',async t=>{
  const {begin,turn,invoke,current,read}=await returnedOrder(t,{final:'open'})
  const msg={id:'continue',role:'user',source:{kind:'user',rpcId:'next'},content:[{type:'text',text:'请继续'}]}
  begin(turn+1,msg)
  const result=await invoke([msg])
  assert.equal(typeof result,'string')
  assert.ok(result.includes(current.id))
  const same=await read()
  assert.equal(same.issuerId,current.issuerId)
  assert.deepEqual(same.deliveries,current.deliveries)
})

async function restartRework(h, flush=async()=>true) {
  const { install } = await import('../src/host/resume.js')
  const { readFile } = await import('node:fs/promises')
  const { agent, agents, record, rt } = h
  const file = join(rt.home,'inflight.json')
  await writeFile(file,JSON.stringify({turns:{[agent.id]:record},queued:{},scheduleRecoveries:{}}))
  const ctx = fakeContext({services:{agents,sessions:{get:id=>agents.get(id)?.session,flush},sessionQuery:{}}})
  ctx.sessions={flush,get:id=>agents.get(id)?.session}
  const done=Promise.withResolvers()
  const delivered=[],failures=[]
  const started = {...rt,ctx,load:async()=>{},save:async()=>{},resolveAgent:async id=>agents.get(id),
    warn:(...args)=>failures.push(args.map(String)),noteFailure:evt=>failures.push(evt.code),
    deliver:async args=>{delivered.push(args);return args.exchangeId},
    isMain:()=>false,isLegacyGroupContext:()=>false,
    reconcileTasksAfterRestart:async()=>{},settleRoomBatches:async()=>{},
    reconcileCanceledDirectWorks:async()=>{},recoverStagedPrivateReplies:async()=>{},reconcileLostWorks:()=>done.resolve()}
  agent.status='idle'
  const timer=setTimeout(()=>done.reject(Error('missing startup signal')),6000)
  try {
    install(started)
    await done.promise
  } finally {
    clearTimeout(timer)
    await ctx.dispose()
  }
  assert.deepEqual(failures,[])
  return {delivered,saved:JSON.parse(await readFile(file,'utf8'))}
}

for(const rounds of [1,2]) test('rework recovery: startup retires only the accepted version after '+rounds+' returns',async t=>{
  const h=await returnedOrder(t,{reworks:rounds,extra:true})
  const {delivered,saved}=await restartRework(h)
  assert.equal(delivered.length,0)
  assert.deepEqual(saved.recoveryTurns,[])
  assert.deepEqual(await h.read(),h.current)
})

test('review length: restart retains a long return on its original card',async t=>{
  const reason='复'.repeat(5998)+'🌍'
  const h=await returnedOrder(t,{final:'open',reason})
  assert.equal(h.current.lastCommand.reason,reason)
  assert.equal(h.current.deliveries.at(-1).reason,reason)
  assert.ok(h.input.content[0].text.endsWith(reason))
  const {delivered,saved}=await restartRework(h)
  assert.equal(delivered.length,1)
  assert.equal(delivered[0].resumed,true)
  assert.equal(delivered[0].exchangeId,h.record.trigger.exchangeId)
  assert.equal(saved.recoveryTurns.length,1)
  assert.equal(saved.recoveryTurns[0].record.turn,h.turn)
})

test('rework recovery: startup still restores work interrupted before the next submission',async t=>{
  const h=await returnedOrder(t,{final:'open'})
  const {delivered,saved}=await restartRework(h)
  assert.equal(delivered.length,1)
  assert.equal(delivered[0].resumed,true)
  assert.equal(delivered[0].exchangeId,h.record.trigger.exchangeId)
  assert.equal(saved.recoveryTurns.length,1)
  assert.equal(saved.recoveryTurns[0].record.turn,h.turn)
})

test('rework recovery: an unconfirmed session flush cannot retire the saved input',async t=>{
  const h=await returnedOrder(t)
  let flushes=0
  const {delivered,saved}=await restartRework(h,async()=>{flushes++;return false})
  assert.ok(flushes>0)
  assert.equal(delivered.length,0)
  assert.equal(saved.recoveryTurns.length,1)
  assert.equal(saved.recoveryTurns[0].record.trigger.exchangeId,h.input.source.exchangeId)
})

test('rework recovery: partial and unrelated records never prove completion',async t=>{
  const h=await returnedOrder(t)
  const {rt,agent,events,record,ledger,current}=h
  const probe=()=>rt.board.completedRework(agent,record)
  assert.equal(await probe(),true)
  const snapshot=structuredClone({record,events,ledger})
  const key=record.trigger.exchangeId
  const sent=()=>ledger.find(v=>v.role==='request'&&v.id===key)
  const receipt=()=>events.find(v=>v.type==='tool/result'&&v.data.turn===h.turn)
  const input=()=>events.find(v=>v.type==='user/message'&&v.data.id===h.input.id)
  const restore=()=>{
    Object.assign(record,structuredClone(snapshot.record))
    events.splice(0,events.length,...structuredClone(snapshot.events))
    ledger.splice(0,ledger.length,...structuredClone(snapshot.ledger))
    for(const k of ['roomId','resumed','scheduleOrigin','nativeHuman','approval'])delete record[k]
    delete rt.state.works[key]
    delete rt.state.canceledDirectReplies
    delete rt.state.stagedPrivateReplySettlements
  }
  const checks={
    'same name, wrong sender':()=>{record.trigger.senderSessionId='wrong'},
    'required reply':()=>{record.trigger.replyOptional=false},
    'different input':()=>{record.trigger.exchangeId='other'},
    'open approval':()=>{record.approval={}},
    'group owner':()=>{record.roomId='room'},
    'human':()=>{record.nativeHuman={}},
    'scheduled':()=>{record.scheduleOrigin={}},
    'unknown command':()=>{record.trigger.work='child'},
    'misaligned start':()=>{record.startSeq++},
    'wrong turn':()=>{record.turn++},
    'wrong session time':()=>{record.since++},
    'mixed input':()=>{events.splice(-1,0,{type:'user/message',seq:events.at(-1).seq++,
      time:events.at(-1).time,data:{id:'separate',source:{kind:'user'}}})},
    'not received':()=>{ledger.splice(ledger.findIndex(v=>v.event==='delivered' && v.id===key),1)},
    'wrong recipient':()=>{sent().to='another'},
    'modified reason':()=>{sent().text+='.'},
    'missing message':()=>{input().data.id='unbound'},
    'wrong original':()=>{input().data.content[0].text+='.'},
    'ordinary request':()=>{delete input().data.source.peerRequest},
    'outside holder':()=>{input().data.source.senderRoomId='room'},
    'ambiguous restart':()=>{input().data.source.resumed=true},
    'cancelled by user':()=>{events.at(-1).data.reason.reason.kind='user'},
    'missing call':()=>{events.find(v=>v.type==='tool/call'&&v.data.turn===h.turn).data.callId='mismatch'},
    'tool failure':()=>{receipt().data.message.isError=true},
    'wrong version':()=>{receipt().data.message.content[0].text='{}'},
    'double result':()=>{events.splice(-1,0,structuredClone(receipt()))},
    'pending child':()=>{rt.state.works[key]={open:['child']}},
    'cancelled request':()=>{rt.state.canceledDirectReplies={[key]:true}},
    'reply not yet committed':()=>{rt.state.stagedPrivateReplySettlements={[key]:{}}}
  }
  for (const [name,change] of Object.entries(checks)){
    change()
    assert.equal(await probe(),false,name)
    restore()
  }
  assert.equal(await probe(),true)
  assert.deepEqual(await h.read(),current)
})

test('rework recovery: receipt is checked again after flush',async t=>{
  const h=await returnedOrder(t)
  let changed=false
  const {saved,delivered}=await restartRework(h,async()=>{
    h.rt.state.canceledDirectReplies={[h.record.trigger.exchangeId]:true}
    changed=true
    return true
  })
  assert.ok(changed)
  assert.equal(delivered.length,0)
  assert.equal(saved.recoveryTurns.length,1)
})

test('rework recovery: an unreviewed result cannot be retired as accepted',async t=>{
  const h=await returnedOrder(t,{final:'review'})
  assert.equal(await h.rt.board.completedRework(h.agent,h.record),false)
  assert.deepEqual(await h.read(),h.current)
})

for(const mode of ['other-party','other-ledger','stopped','missing-receipt','wrong-command','cancelled','pending-recovery']){
  test('rework recovery: a short continuation respects '+mode,async t=>{
    const h=await returnedOrder(t,{final:'open'})
    const {events,record,ledger}=h
    if(mode==='other-party')h.input.source.senderSessionId='someone'
    if(mode==='other-ledger')ledger.find(m=>m.id===record.trigger.exchangeId).text+='!'
    if(mode==='stopped')events.at(-1).data.reason.reason.kind='user'
    if(mode==='missing-receipt')ledger.length=0
    if(mode==='wrong-command')h.input.source.peerRequest=false
    if(mode==='cancelled')h.rt.state.canceledDirectReplies={[record.trigger.exchangeId]:true}
    if(mode==='pending-recovery')h.rt.boardRecoveryConflict=()=>true
    const current=await h.read()
    if(mode==='pending-recovery')assert.equal(current.followUp.state,'recovery')
    const msg={role:'user',id:'continue',source:{kind:'user',rpcId:'fresh'},content:[{type:'text',text:'继续'}]}
    h.begin(h.turn+1,msg)
    const result=await h.invoke([msg])
    assert.ok(result.clarification)
    assert.ok(!result.clarification[1].text.includes('请提供任务编号'))
    assert.deepEqual(await h.read(),current)
  })
}

test('rework recovery: another job cannot be acknowledged through the same request',async t=>{
  const h=await returnedOrder(t)
  const target=h.record.trigger.exchangeId
  for(const sibling of [{parent:target},{open:[target]}]) {
    h.rt.state.works.sibling=sibling
    assert.equal(await h.rt.board.completedRework(h.agent,h.record),false)
  }
  delete h.rt.state.works.sibling
  assert.equal(await h.rt.board.completedRework(h.agent,h.record),true)
})

test('rework recovery: an earlier claim with the same exchange blocks retirement',async t=>{
  const h=await returnedOrder(t)
  const earlier=h.events.find(e=>e.type==='user/message')
  earlier.data.source.exchangeId=h.record.trigger.exchangeId
  assert.equal(await h.rt.board.completedRework(h.agent,h.record),false)
})

test('rework recovery: a repeated original turn boundary cannot prove completion',async t=>{
  const h=await returnedOrder(t)
  h.events.find(e=>e.type==='turn/start').data.turn=h.turn
  assert.equal(await h.rt.board.completedRework(h.agent,h.record),false)
})

test('rework recovery: a changed command between the read and the final check remains unresolved',async t=>{
  const h=await returnedOrder(t)
  const probe=()=>h.rt.board.completedRework(h.agent,h.record)
  assert.equal(await probe(),true)
  const store=h.rt.board.store, list=store.list
  const changes={
    'owner':c=>{c.botId='another'},
    'issuer':c=>{c.issuerId='another'},
    'claim':c=>{c.runs.at(-1).inputId='another'},
    'ended':c=>{c.status='cancelled'},
    'return':c=>{c.deliveries.at(-2).reason+='.'},
    'session':c=>{c.sessionId='different'},
    'control':c=>{c.control={type:'pause'}},
    'multiple':c=>{c.runs.push(structuredClone(c.runs.at(-1)))},
    'parent':c=>{c.dependencies=[{required:true,done:false}]},
    'actor':c=>{c.events.findLast(e=>e.action==='accept').by='someone'},
    'submission id':c=>{c.deliveries.at(-1).id='another'},
    'unverified artifact':c=>{c.deliveries.at(-1).evidence=['message:next']},
    'proposal':c=>{c.proposal={}},
    'receipt':c=>{c.events.findLast(e=>e.action==='submit').at++},
    'interaction':c=>{c.events.find(e=>e.action==='rework-sent').by='someone'},
    'cancellation':c=>{c.waiver={}},
    'duplicate command':c=>{c.deliveries.at(-1).inputId=c.lastCommand.inputId}
  }
  for(const [name,mutate]of Object.entries(changes)){
    store.list=async(...args)=>{
      const rows=await list(...args)
      mutate(rows[0])
      return rows
    }
    assert.equal(await probe(),false,name)
  }
  store.list=list
  assert.deepEqual(await h.read(),h.current)
})

test('rework recovery: continuation preserves the issuer on the same interrupted return after another order',async t=>{
  const h=await returnedOrder(t,{final:'open',reworks:2})
  const {store}=h.rt.board
  const other=await store.offer({botId:'b',sessionId:h.agent.id,inputId:'unrelated',source:'user',title:'Other work'})
  await store.act({botId:'b'},{id:other.id,action:'register'})
  const prior=await store.get({user:true},other.id)
  const msg={role:'user',id:'short',source:{kind:'user',rpcId:'human'},content:[{type:'text',text:'接着做'}]}
  h.begin(h.turn+1,msg)
  const reply=await h.invoke([msg])
  assert.ok(typeof reply==='string' && reply.includes(h.current.id))
  const tool=h.ctx.registeredTools.get('task_board')
  const result=JSON.parse(await tool.execute({action:'resume',id:h.current.id},{agent:h.agent}))
  assert.equal(result.status,'doing')
  const fresh=await h.read()
  assert.equal(fresh.issuerId,'a')
  assert.equal(fresh.status,'doing')
  assert.deepEqual(fresh.deliveries,h.current.deliveries)
  assert.equal((await store.list({user:true})).length,2)
  assert.deepEqual(await store.get({user:true},other.id),prior)
})

test('rework recovery: submitted work keeps the review with its issuer and reports status without another model call', async t=>{
  const h=await returnedOrder(t,{final:'review'})
  const msg=await h.late()
  const {clarification}=await h.invoke([msg])
  assert.ok(clarification)
  assert.equal(clarification[1].text,'【任务看板】原任务 '+h.current.id+' 已提交，请核对原卡。本次恢复未重复执行。')
  assert.deepEqual(await h.read(),h.current)
  assert.equal(h.current.status,'review')
  assert.equal((await h.rt.board.store.list({user:true})).length,1)
})

test('rework recovery: a new user message beside the delayed receipt cannot be hidden by the receipt',async t=>{
  const h=await returnedOrder(t)
  const msg=await h.late()
  const user={role:'user',id:'new',source:{kind:'user',rpcId:'new'},content:[{type:'text',text:'请检查另一份报告并交付结论'}]}
  h.emit('user/message',user)
  let result,refused=false
  try {result=await h.invoke([msg,user])} catch (e) {
    assert.match(e.message,/Task board/)
    refused=true
  }
  assert.ok(refused || !result?.clarification)
  assert.deepEqual(await h.read(),h.current)
})

async function interruptedAgain(t,{steps=0,firstOnly=false,expiresAt}={}) {
  const h = await host(t)
  const {rt,ctx,events,agent,agents,outgoing} = h
  const {store} = rt.board
  const id = 'forecast-summary'
  rt.botOf('b').model = 'direct-api/test'
  agents.get('chat-a').session.snapshotEvents=()=>[]
  const emit=(type,data)=>{
    const event={type,data,time:Date.now(),seq:events.length}
    events.push(event)
    for (const fn of ctx.listeners.get('session/event')) fn(agent.session,event)
    return event
  }
  const parent=await store.offer({source:'user',botId:'a',sessionId:'chat-a',inputId:'monthly',title:'Summary'})
  await store.act({botId:'a'},{action:'register',id:parent.id})
  const route={role:'request',exchangeId:id,fromId:'a',toId:'b',fromPart:'chat-a'}
  const text='请核对本月报表并提交结果'
  rt.openWork(id,{from:'a',to:'b',fromPart:'chat-a'})
  await rt.deliver({...route,fromSessionId:'chat-a',text,independentRequest:true,expiresAt,
    boardAssignment:{assignment:true,text,parentId:parent.id,senderSessionId:'chat-a'}})
  function take() {
    const msg=structuredClone(agent.inbox.nextTurn.shift())
    msg.source.dsbotAdmission={version:1,cursor:0,burst:1,humanUsed:false,scheduleResume:false,scheduleRun:0}
    return msg
  }
  const first=take()
  const start=(turn,message)=>{
    const start=emit('turn/start',{turn})
    const messages=[message,{role:'user',id:'time-'+turn,source:{kind:'time-context',form:'snapshot',sections:[]},content:[{type:'text',text:'Today'}]}]
    for (const msg of messages) emit('user/message',msg)
    h.record={botId:'b',turn,startSeq:start.seq,since:start.time,...(turn>12?{resumed:true}:{}),
      trigger:{role:'request',exchangeId:id,senderSessionId:'a',senderPart:'chat-a'}}
    return messages
  }
  const invoke=messages=>rt.board.beforeModel(agent,{sessionId:agent.id,provider:'direct-api',messages})
  const exit=async turn=>{
    emit('turn/end',{turn,reason:{kind:'aborted',reason:{kind:'disposed'}}})
    await rt.board.settled()
  }
  await invoke(start(12,first))
  const [card]=await store.list({user:true},{ownerId:'b'})
  const read=()=>store.get({user:true},card.id)
  const change=args=>store.act({botId:'b'},{id:card.id,...args})
  if (steps) await change({action:'plan',steps:Array.from({length:steps},(_,i)=>'line '+i)})
  await exit(12)
  if(!firstOnly) {
    await rt.deliver({...route,resumed:true,text:resumeText({})})
    await invoke(start(13,take()))
    for(let index=0;index<steps;index++) await change({action:'step',index,outcome:'line verified'})
    await exit(13)
  }
  outgoing.length=0
  const prior=await read()
  assert.equal(prior.status,'blocked')
  assert.equal(prior.runs.length,1)
  assert.equal(prior.runs[0].recovery?.turn,firstOnly?undefined:13)
  return Object.assign(h,{prior,read,change,take,start,exit,invoke,emit,first})
}

test('successive exits: control restores the original interrupted private request',async t=>{
  const h=await interruptedAgain(t,{firstOnly:true})
  const {delivered,saved}=await restartRework(h)
  assert.equal(delivered.length,1)
  assert.equal(delivered[0].exchangeId,h.record.trigger.exchangeId)
  assert.equal(saved.recoveryTurns.length,1)
})

for (const steps of [0,5]) test('successive exits: retain one assignment with '+steps+' checked items through three restarts',async t=>{
  const h=await interruptedAgain(t,{steps})
  for(const next of [14,15]) {
    const before=await h.read()
    const {delivered,saved}=await restartRework(h)
    assert.equal(delivered.length,1)
    assert.equal(saved.recoveryTurns.length,1)
    const [args]=delivered
    assert.equal(args.exchangeId,before.inputId)
    assert.equal(args.resumed,true)
    assert.equal(args.fromId,before.issuerId)
    assert.equal(args.toId,before.botId)
    assert.equal(args.sessionId,before.sessionId)
    await h.rt.deliver(args)
    const message=h.take()
    const result=await h.invoke(h.start(next,message))
    assert.ok(!result?.clarification)
    const current=await h.read()
    assert.equal(current.status,'doing')
    assert.equal(current.id,before.id)
    assert.equal(current.issuerId,before.issuerId)
    assert.equal(current.parentId,before.parentId)
    assert.deepEqual(current.steps,before.steps)
    assert.equal(current.runs.length,1)
    const run=current.runs[0]
    assert.equal(run.turn,12)
    assert.equal(run.recovery.turn,next)
    assert.equal(run.recovery.messageId,message.id)
    assert.deepEqual(run.previousRecoveries,[...(before.runs[0].previousRecoveries??[]),before.runs[0].recovery])
    assert.equal((await h.rt.board.store.list({user:true},{ownerId:'b'})).length,1)
    if(next===14) await h.exit(next)
  }
  const submitted=await h.change({action:'submit',sessionId:h.agent.id,summary:'Report ready',evidence:['https://example.test/report']})
  assert.equal(submitted.status,'review')
  const done=await h.rt.board.store.act({botId:'a'},{id:submitted.id,action:'accept',deliveryId:submitted.deliveries[0].id})
  assert.equal(done.status,'done')
  assert.equal(done.steps.filter(step=>step.done).length,steps)
})

for (const firstOnly of [true,false]) test('successive exits: a human continues a disposed '+(firstOnly?'original':'recovered')+' assignment with other open cards',async t=>{
  const h=await interruptedAgain(t,{firstOnly})
  const other=await h.rt.board.store.offer({botId:'b',sessionId:h.agent.id,source:'user',inputId:'another',title:'Other active assignment'})
  await h.rt.board.store.act({botId:'b'},{id:other.id,action:'register'})
  const input={id:'resume-manually',role:'user',source:{kind:'user',rpcId:'manual-next'},
    content:[{type:'text',text:firstOnly?'继续':'请继续'}]}
  const result=await h.invoke(h.start(h.record.turn+1,input))
  assert.equal(typeof result,'string')
  assert.ok(result.includes('Continue exactly the prior work on '+h.prior.id))
  assert.ok(!result.includes('prior work on '+other.id))
  assert.deepEqual(await h.read(),h.prior)
  assert.equal((await h.rt.board.store.list({user:true},{ownerId:'b'})).length,2)
})

for(const [name,change] of [
  ['missing work',h=>{delete h.rt.state.works[h.prior.inputId]}],
  ['frozen issuer',h=>{h.rt.botOf('a').frozen=true}],
  ['disabled owner',h=>{h.rt.botOf('b').disabled=true}],
  ['unsupported model',h=>{h.rt.botOf('b').model='local-unknown/one'}],
  ['foreign issuer',h=>{h.record.trigger.senderSessionId='another'}],
  ['wrong start',h=>{h.record.startSeq++}],
  ['unknown tool result',h=>{h.events.splice(-1,0,{type:'tool/call',seq:h.events.length-1,data:{turn:13,callId:'unfinished'}}); h.events.at(-1).seq++}],
  ['later instruction',h=>{h.events.push({type:'user/message',seq:h.events.length,data:{id:'later',role:'user',source:{kind:'user',rpcId:'new'},content:[]}})}],
  ['pending decision',h=>{h.rt.state.questions[h.agent.id]={id:'unresolved'}}],
  ['submitted before restart',async h=>{
    await h.change({action:'resume'})
    await h.change({action:'submit',sessionId:h.agent.id,summary:'Report ready',evidence:['https://example.test/file']})
  }],
]) test('successive exits: no reissue for '+name,async t=>{
  const h=await interruptedAgain(t)
  await change(h)
  const before=await h.read()
  const {delivered}=await restartRework(h)
  assert.deepEqual(delivered,[])
  assert.deepEqual(await h.read(),before)
})

test('successive exits: a manual stop sends one stop receipt to the issuer and never resumes the owner',async t=>{
  const h=await interruptedAgain(t)
  h.events.at(-1).data.reason.reason.kind='user'
  const before=await h.read()
  const {delivered}=await restartRework(h)
  assert.equal(delivered.length,1)
  const [receipt]=delivered
  assert.equal(receipt.role,'reply')
  assert.equal(receipt.replyTo,before.inputId)
  assert.equal(receipt.fromId,before.botId)
  assert.equal(receipt.toId,before.issuerId)
  assert.equal(receipt.sessionId,'chat-a')
  assert.equal(receipt.text,'Owner was stopped before it could answer your message.')
  assert.equal(receipt.resumed,undefined)
  assert.deepEqual(await h.read(),before)
})

test('successive exits: no second request on a failed session flush',async t=>{
  const h=await interruptedAgain(t)
  let count=0
  const {delivered,saved}=await restartRework(h,async()=>{count++;return false})
  assert.ok(count>0)
  assert.deepEqual(delivered,[])
  assert.deepEqual(saved.recoveryTurns.map(v=>v.record.turn),[13])
})

test('successive exits: changing authorization before delivery closes admission',async t=>{
  const h=await interruptedAgain(t)
  const {delivered}=await restartRework(h)
  await h.rt.deliver(delivered[0])
  h.rt.botOf('a').frozen=true
  await assert.rejects(h.invoke(h.start(14,h.take())),/Task board/)
  assert.deepEqual(await h.read(),h.prior)
})

test('successive exits: a delayed duplicate cannot consume a later recovery',async t=>{
  const h=await interruptedAgain(t)
  const {delivered}=await restartRework(h)
  await h.rt.deliver(delivered[0])
  await h.invoke(h.start(14,h.take()))
  await h.exit(14)
  const before=await h.read()
  await h.rt.deliver(delivered[0])
  await assert.rejects(h.invoke(h.start(15,h.take())),/Task board/)
  assert.deepEqual(await h.read(),before)
})

test('successive exits: a gap before a manual continue must not claim the prior assignment',async t=>{
  const h=await interruptedAgain(t,{firstOnly:true})
  const input={id:'after-gap',role:'user',source:{kind:'user',rpcId:'continue-after-gap'},
    content:[{type:'text',text:'请继续'}]}
  const result=await h.invoke(h.start(14,input))
  assert.match(result.clarification[1].text,/无法核实上一轮的边界/)
  assert.deepEqual(await h.read(),h.prior)
})

for(const action of ['pause','cancel']) test('successive exits: '+action+' wins before the next restart',async t=>{
  const h=await interruptedAgain(t)
  const pending=await h.rt.board.store.act({user:true},{id:h.prior.id,action})
  await h.change({action:'checkpoint',controlId:pending.control.id,reason:'Saved checkpoint'})
  const before=await h.read()
  assert.equal(before.status,action==='pause'?'paused':'cancelled')
  const {delivered}=await restartRework(h)
  assert.deepEqual(delivered,[])
  assert.deepEqual(await h.read(),before)
})

test('successive exits: invalidated while flushing cannot be queued',async t=>{
  const h=await interruptedAgain(t)
  const {delivered}=await restartRework(h,async()=>{
    await h.rt.board.store.act({user:true},{id:h.prior.id,action:'pause'})
    return true
  })
  assert.deepEqual(delivered,[])
  assert.equal((await h.read()).control.type,'pause')
})

test('successive exits: a repeated startup with the same unread recovery never enqueues a second copy',async t=>{
  const h=await interruptedAgain(t)
  const {delivered}=await restartRework(h)
  await h.rt.deliver(delivered[0])
  const again=await restartRework(h)
  assert.deepEqual(again.delivered,[])
  assert.equal(h.agent.inbox.nextTurn.length,1)
  assert.equal(h.agent.inbox.nextTurn[0].source.resumeAfter,13)
  assert.deepEqual(await h.read(),h.prior)
})

test('successive exits: do not wake the owner with a missing result for a previous operation',async t=>{
  const h=await interruptedAgain(t)
  const call={type:'tool/call',data:{callId:'ongoing',turn:13,name:'write'}}
  const result={type:'tool/result',data:{turn:13,error:{code:'TOOL_OUTCOME_UNKNOWN'},message:{toolCallId:'ongoing',isError:true}}}
  h.events.splice(-1,0,call,result)
  h.events.forEach((e,i)=>e.seq=i)
  const {delivered}=await restartRework(h)
  assert.deepEqual(delivered,[])
  assert.deepEqual(await h.read(),h.prior)
})

test('successive exits: inbox expiry cannot stop work the owner already received',async t=>{
  const real=Date.now
  let now=real()
  Date.now=()=>now
  try {
    const h=await interruptedAgain(t,{expiresAt:now+60000})
    assert.equal(h.prior.expiresAt,now+60000)
    now+=120000
    const {delivered}=await restartRework(h)
    assert.equal(delivered.length,1)
    await h.rt.deliver(delivered[0])
    await h.invoke(h.start(14,h.take()))
    assert.equal((await h.read()).status,'doing')
  } finally {Date.now=real}
})

test('successive exits: an edited continuation cannot carry a different instruction',async t=>{
  const h=await interruptedAgain(t)
  const {delivered}=await restartRework(h)
  await h.rt.deliver(delivered[0])
  const input=h.take()
  input.content[0].text+=' New request unrelated to the report.'
  await assert.rejects(h.invoke(h.start(14,input)),/Task board/)
  assert.deepEqual(await h.read(),h.prior)
})

test('successive exits: an extra claim before the first turn prevents automatic delivery',async t=>{
  const h=await interruptedAgain(t)
  const claim=structuredClone(h.first)
  claim.id='extra-old'
  h.events.unshift({type:'user/message',seq:0,time:h.events[0].time,data:claim})
  h.events.forEach((e,i)=>e.seq=i)
  h.record.startSeq++
  const {delivered}=await restartRework(h)
  assert.deepEqual(delivered,[])
})

test('successive exits: a request with a missing turn between consumptions is held',async t=>{
  const h=await interruptedAgain(t)
  const {delivered}=await restartRework(h)
  await h.rt.deliver(delivered[0])
  await assert.rejects(h.invoke(h.start(15,h.take())),/Task board/)
  assert.deepEqual(await h.read(),h.prior)
})

test('successive exits: DSH runs the unfinished step once and returns one result to the original issuer',{timeout:18000},async t=>{
  const h=await host(t)
  const {rt,ctx,agents,pending,ledger}=h
  const root=new Context()
  t.after(()=>root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  let called=0, cardId
  const receipts=[],reply='The verified summary is ready.'
  const actor={botId:'b'}
  const store=rt.board.store
  const provider='restart-check'
  rt.botOf('b').model=provider+'/offline'
  class Local extends LlmAdapter {
    async resolveModel(provider,id) {
      return {provider,id,name:id,inputModalities:['text'],context:{contextWindow:100000}}
    }
    async *stream({messages}) {
      const [card]=await store.list(actor,{ownerId:'b'})
      assert.equal(card.status,'doing')
      assert.ok(JSON.stringify(messages).includes(card.id))
      called++
      cardId??=card.id
      assert.equal(cardId,card.id)
      assert.equal(card.issuerId,'a')
      const tool=rt.teamTools.find(row=>row.name==='task_board')
      const action=args=>tool.execute({id:card.id,...args},{agent})
      if(called===1) {
        await action({action:'plan',steps:['Collect','Verify']})
        await action({action:'step',index:0,outcome:'Saved totals'})
      } else {
        assert.deepEqual(card.steps.map(s=>s.done),[true,false])
      }
      if(called<=2) {
        agent.cancel({kind:'disposed'},{keepInbox:true})
        return
      }
      assert.equal(called,3)
      await action({action:'step',index:1,outcome:'Checked totals'})
      await action({action:'submit',summary:reply,evidence:['https://example.test/verified']})
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text:reply}
      yield {type:'block-end',index:0,block:{type:'text',text:reply}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  root.on('session/flush',async session=>{
    await writeFile(join(rt.home,'exit-events.json'),JSON.stringify(session.snapshotEvents()),{flush:true})
  })
  root.llm.registerAdapter([provider],new Local())
  await mountAgentLoopTestHarness(root)
  const agent=await root.agentLoop.create(SessionId('chat-b'),{provider,model:'offline'})
  agents.set(agent.id,agent)
  agents.get('chat-a').session.snapshotEvents=()=>[]
  for(const tool of rt.teamTools)root.tools.register(tool)
  const configPath=join(rt.home,'offline-policy.json')
  await writeFile(configPath,JSON.stringify({version:1,limitBytes:10000,boundBotIds:[],
    repositoryRoot:rt.home,contractPath:join(rt.home,'fixture-contract')}))
  ctx.llm=root.llm
  installDSBotGate(rt,{configPath,isAgentLoopRequest:()=>true,
    createSystemMessage:text=>({role:'system',content:[{type:'text',text}]})})
  let completed=Promise.withResolvers()
  root.on('session/event',(session,event)=>{
    try {
      for(const fn of ctx.listeners.get('session/event')) fn(session,event)
      if(event.type==='turn/end') completed.resolve(event.data.reason)
    } catch(error) {completed.reject(error); throw error}
  })
  const key='work-amounts'
  const text='请核对本月报表并提交结果'
  const opts={fromId:'a',toId:'b',fromPart:'chat-a',exchangeId:key,role:'request'}
  rt.openWork(key,{from:'a',to:'b',fromPart:'chat-a'})
  let args={...opts,fromSessionId:'chat-a',text,independentRequest:true,
    boardAssignment:{assignment:true,text,senderSessionId:'chat-a'}}
  for(let attempt=1;attempt<=3;attempt++) {
    completed=Promise.withResolvers()
    await rt.deliver(args)
    const end=await completed.promise
    await agent.whenIdle()
    await Promise.all(pending)
    await rt.board.settled()
    assert.equal(end.kind,attempt===3?'completed':'aborted',JSON.stringify(end))
    assert.equal(called,attempt)
    const card=await store.get(actor,cardId)
    receipts.push(card.runs.at(-1).recovery?.turn??card.runs.at(-1).turn)
    if(attempt===3)break
    assert.equal(end.reason?.kind,'disposed')
    assert.equal(card.status,'blocked')
    assert.equal(agent.inbox.nextTurn.length,0)
    const start=agent.session.snapshotEvents().findLast(e=>e.type==='turn/start')
    const record={botId:'b',since:start.time,turn:start.data.turn,startSeq:start.seq,
      ...(attempt===2?{resumed:true}:{}),trigger:{role:'request',senderSessionId:'a',senderPart:'chat-a',exchangeId:key}}
    // 写入检查点只需要会话编号。恢复处理必须从注册表取得 DSH 自己的实例。
    assert.equal(agent.status,'idle')
    assert.equal(agents.get(agent.id),agent)
    const boot=await restartRework({...h,record},s=>root.sessions.flush(s))
    assert.equal(boot.delivered.length,1)
    args=boot.delivered[0]
  }
  assert.equal(new Set(receipts).size,3)
  assert.equal(ledger.filter(row=>row.id===key&&row.role==='request').length,1)
  assert.equal(ledger.filter(row=>row.replyTo===key&&row.role==='reply').length,1)
  assert.ok(rt.deliveredReplyOf('b','a',key))
  const review=await store.get(actor,cardId)
  assert.equal(review.status,'review')
  assert.equal(review.deliveries.length,1)
  assert.deepEqual(review.steps.map(item=>item.outcome),['Saved totals','Checked totals'])
  assert.equal(review.runs.length,1)
  const accepted=await store.act({botId:'a'},{action:'accept',id:cardId,deliveryId:review.deliveries[0].id})
  assert.equal(accepted.status,'done')
})

test('successive exits: a queued continuation survives a restart after its predecessor was read',{timeout:12000},async t=>{
  const {install}=await import('../src/host/resume.js')
  const {readFile}=await import('node:fs/promises')
  const h=await interruptedAgain(t,{steps:2})
  const {rt,agent,agents,record}=h
  const {delivered}=await restartRework(h)
  assert.equal(delivered.length,1)
  await rt.deliver(delivered[0])
  const input=agent.inbox.nextTurn[0]
  const file=join(rt.home,'inflight.json')
  const queued={[agent.id]:[{at:Date.now(),args:delivered[0]}]}
  const recoveryTurns=[{sessionId:agent.id,record}]
  await writeFile(file,JSON.stringify({turns:{},queued,recoveryTurns,scheduleRecoveries:{}}))
  const sessions={flush:async()=>true,get:id=>agents.get(id)?.session}
  const ctx=fakeContext({services:{agents,sessions,sessionQuery:{}}})
  ctx.sessions=sessions
  const done=Promise.withResolvers()
  const errors=[],repeated=[]
  let wakes=0
  agent.status='idle'
  agent.phase={kind:'idle'}
  agent.inbox.hasPending=true
  agent.wakeDriver=()=>{wakes++}
  const started={...rt,ctx,load:async()=>{},save:async()=>{},resolveAgent:async id=>agents.get(id),
    warn:(...args)=>errors.push(args.map(String)),noteFailure:evt=>errors.push(evt.code),
    deliver:async args=>{repeated.push(args);return args.exchangeId},
    isMain:()=>false,isLegacyGroupContext:()=>false,
    reconcileTasksAfterRestart:async()=>{},settleRoomBatches:async()=>{},
    reconcileCanceledDirectWorks:async()=>{},recoverStagedPrivateReplies:async()=>{},reconcileLostWorks:()=>done.resolve()}
  const timer=setTimeout(()=>done.reject(Error('missing startup signal')),6000)
  try {
    install(started)
    await done.promise
    assert.deepEqual(errors,[])
    assert.deepEqual(repeated,[])
    assert.equal(wakes,1)
    assert.deepEqual(agent.inbox.nextTurn.map(e=>e.id),[input.id])
    const snapshot=JSON.parse(await readFile(file,'utf8'))
    assert.deepEqual(snapshot.queued,queued)
    assert.deepEqual(snapshot.recoveryTurns,recoveryTurns)
    assert.deepEqual(started.unreadOf(agent.id),delivered)
    assert.deepEqual(await h.read(),h.prior)
  } finally {
    clearTimeout(timer)
    await ctx.dispose()
  }
})

test('successive exits: a pending check cannot overwrite a newer user pause',async t=>{
  const h=await interruptedAgain(t)
  const {delivered}=await restartRework(h)
  await h.rt.deliver(delivered[0])
  const store=h.rt.board.store
  const original=store.admit
  let raced=false
  store.admit=async(who,batch)=>{
    raced=true
    await store.act({user:true},{action:'pause',id:h.prior.id})
    return original(who,batch)
  }
  try {
    await assert.rejects(h.invoke(h.start(14,h.take())),/Task board/)
  } finally { store.admit=original }
  assert.ok(raced)
  const held=await h.read()
  assert.equal(held.control.type,'pause')
  assert.deepEqual(held.runs,h.prior.runs)
})

// 返工回合因退出中断，原席在后续正常回合自行恢复并交付。旧恢复信排在它之后。
async function laterDelivery(t, accepted=false) {
  const h=await returnedOrder(t,{final:'open',reworks:2})
  const {begin,emit,turn,current,agent,rt}=h
  const next=turn+1
  begin(next,{id:'wake',role:'user',source:{kind:'schedule'},content:[{type:'text',text:'例行检查'}]})
  const id=current.id
  const call=(action,callId)=>emit('tool/call',{turn:next,name:'task_board',arguments:JSON.stringify({action,id}),callId})
  const reply=(callId,text,isError)=>emit('tool/result',{turn:next,message:{role:'tool',source:{kind:'tool',callId},
    toolCallId:callId,content:[{type:'text',text}],isError}})
  call('submit','early')
  reply('early','blocked',true)
  await new Promise(resolve=>setTimeout(resolve,3))
  const resume=call('resume','resuming')
  const doing=await rt.board.store.act({botId:'b'},{action:'resume',id,sessionId:agent.id})
  const resumed=reply('resuming',JSON.stringify({id:doing.id,status:doing.status}),false)
  const deliveryId=await h.submit(next)
  const submitted=h.events.at(-1)
  const finish=emit('turn/end',{turn:next,reason:{kind:'completed'}})
  await rt.board.settled()
  if(accepted) await h.command({action:'accept',deliveryId})
  begin(next+1,{id:'other',role:'user',source:{kind:'schedule'},content:[{type:'text',text:'其他工作'}]})
  emit('turn/end',{turn:next+1,reason:{kind:'completed'}})
  await rt.board.settled()
  const before=await h.read()
  assert.equal(before.status,accepted?'done':'review')
  const msg=await h.late(next+2)
  return {...h,before,msg,resume,resumed,submitted,finish}
}

for (const accepted of [false,true]) {
  test('late rework: a later completed turn delivered before replay, accepted='+accepted,async t=>{
    const h=await laterDelivery(t,accepted)
    const {clarification}=await h.invoke([h.msg])
    assert.equal(clarification[1].text,accepted?'[PASS]':'【任务看板】原任务 '+h.before.id+' 已提交，请核对原卡。本次恢复未重复执行。')
    assert.deepEqual(await h.read(),h.before)
    assert.equal((await h.rt.board.store.list({user:true})).length,1)
  })
}

test('late rework: unproven late delivery cannot settle a recovery',async t=>{
  const cases={
    'different resume target':h=>{h.resume.data.arguments=JSON.stringify({action:'resume',id:'other'})},
    'missing resume receipt':h=>{h.resumed.data.message.toolCallId='different'},
    'unsuccessful resume':h=>{h.resumed.data.message.isError=true},
    'wrong version':h=>{h.submitted.data.message.content[0].text=JSON.stringify({id:h.before.id,status:'review',deliveryId:'old'})},
    'different turn':h=>{h.submitted.data.turn++},
    'interrupted again':h=>{h.finish.data.reason={kind:'aborted',reason:{kind:'disposed'}}},
    'reused request':h=>{h.events.find(e=>e.data?.id==='other').data.source=h.input.source},
    'cancelled original':h=>{h.events.find(e=>e.type==='turn/end' && e.data.turn===h.turn).data.reason.reason.kind='user'}
  }
  for(const [name,change] of Object.entries(cases)) await t.test(name,async t=>{
    const h=await laterDelivery(t)
    change(h)
    await assert.rejects(h.invoke([h.msg]),/registration receipt is required/)
    assert.deepEqual(await h.read(),h.before)
  })
})

test('a delayed private notice names only the recipient’s newer verified submission',async t=>{
 const {rt,ctx,agent,agents,events}=await host(t)
 const {store}=rt.board
 rt.botOf('b').model='direct-api/test'
 agents.get('chat-a').session.snapshotEvents=()=>[]
 const emit=(type,data)=>{
   const event={type,data,time:Date.now(),seq:events.length}
   events.push(event)
   for(const fn of ctx.listeners.get('session/event'))fn(agent.session,event)
 }
 const invoke=(m,signal)=>rt.board.beforeModel(agent,{sessionId:agent.id,provider:'direct-api',messages:[m],signal})
 const base={fromId:'a',toId:'b',fromPart:'chat-a',fromSessionId:'chat-a'}
 const text='请核对本月报表并提交结果'
 await rt.deliver({...base,exchangeId:'original',text,role:'request',independentRequest:true,
    boardAssignment:{assignment:true,text,senderSessionId:'chat-a'}})
 const earlier=agent.inbox.nextTurn.shift()
 emit('turn/start',{turn:1})
 emit('user/message',earlier)
 await invoke(earlier)
 const [card]=await store.list({user:true},{ownerId:'b'})
 const originalId=card.id
 const body='请核对 '+card.id+' 原交付。'
 const enqueue=async (text,id)=>{
   await rt.deliver({...base,role:'reply',peerNotice:true,text,exchangeId:id})
   const m=agent.inbox.nextTurn.shift()
   assert.ok(m?.source.peerNotice)
   return m
 }
 const queued=await enqueue(body,'prior-note')
 const record=rt.exchangeOf('prior-note','a','b')
 assert.equal(record.peerNotice,true)
 assert.equal(record.text,body)
 const multi=await enqueue(body+'另看 T-000000000000。','mixed-note')
 const unrelated=await enqueue('另行沟通。','unrelated')
 await new Promise(resolve=>setTimeout(resolve,5))
 const result=await store.act({botId:'b'},{id:card.id,action:'submit',sessionId:agent.id,
   summary:'Result ready.',evidence:['https://example.test/totals']})
 assert.ok(result.deliveries[0].at>record.time)
 emit('turn/end',{turn:1,reason:{kind:'completed'}})
 await rt.board.settled()
 const newer=await enqueue(body,'later-note')
 const proof=result.deliveries[0]
 const status=(session,issued,sent,received)=>store.deliveryAfterNotice({botId:'b'},session,issued,originalId,sent,received)
 assert.equal(status('chat-b','a',record.time,proof.at),'review')
 assert.equal(status('another','a',record.time,proof.at),undefined)
 assert.equal(status('chat-b','other',record.time,proof.at),undefined)
 assert.equal(status('chat-b','a',proof.at,proof.at),undefined)
 assert.equal(status('chat-b','a',record.time,proof.at-1),undefined)
 const show=async(m,signal)=>{
   const n=events.length+1
   emit('turn/start',{turn:n})
   emit('user/message',m)
   const value=await invoke(m,signal)
   emit('turn/end',{turn:n,reason:{kind:'completed'}})
   await rt.board.settled()
   return value
 }
 const prior=await show(queued)
 assert.match(prior,/\[task_board\].*已提交/)
 assert.ok(prior.includes(originalId))
 assert.ok(!prior.includes('Result ready.')&&!prior.includes('https://')&&!prior.includes('原交付'))
 assert.equal(await show(newer),'')
 assert.equal(await show(unrelated),'')
 assert.equal(await show(multi),'')
 await store.act({botId:'a'},{id:card.id,action:'accept',deliveryId:result.deliveries[0].id})
 const accepted=await show(queued)
 assert.match(accepted,/\[task_board\].*已验收/)
 const variants=[
   {replyTo:'parent'},{senderSessionId:'b'},{senderPart:'other-chat'},{roomId:'room'},{senderRoomId:'room'},
   {audience:'user'},{work:'work'},{workAlert:true},{abandoned:true},{resumed:true},{retried:true},{deferred:true},
   {peerNotice:false},{exchangeId:'missing'},{exchangeId:'later-note'},{senderChatSessionId:'elsewhere'}
 ]
 for(const changes of variants) {
   const m=structuredClone(queued)
   Object.assign(m.source,changes)
   assert.equal(await show(m),'',JSON.stringify(changes))
 }
 const changed=structuredClone(queued)
 changed.content[0].text+='changed'
 assert.equal(await show(changed),'')
 assert.equal(await show(queued,AbortSignal.abort()),'')
 rt.state.canceledDirectReplies={'prior-note':true}
 assert.equal(await show(queued),'')
 delete rt.state.canceledDirectReplies
 const redirected=structuredClone(queued)
 redirected.source.senderPart='moved'
 assert.equal(await show(redirected),'')
 const final=await store.get({user:true},card.id)
 assert.equal(final.status,'done')
 assert.equal(final.runs.length,1)
 assert.equal(final.deliveries.length,1)
 assert.equal((await store.list({user:true},{ownerId:'b'})).length,1)
})

async function pendingPeerAfterExit(t) {
  const {rt,agent,ctx,events,outgoing,ledger}=await host(t)
  const store=rt.board.store
  const route={fromId:'a',fromPart:'chat-a',fromSessionId:'chat-a',toId:'b',
    role:'request',peerRequest:true,replyOptional:false,exchangeId:'needs-answer'}
  const text='请复核本次交付并给出报告'
  const emit=(type,data)=>{
    const e={type,data,seq:events.length+1,time:Date.now()}
    events.push(e)
    for (const fn of ctx.listeners.get('session/event')) fn(agent.session,e)
    return e
  }
  const enter=(turn,m)=>{
    emit('turn/start',{turn})
    m.source.dsbotAdmission={version:1,cursor:0,burst:1,humanUsed:false,scheduleResume:false,scheduleRun:0}
    emit('user/message',m)
    return m
  }
  const invoke=m=>rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages:[m]})
  const take=()=>structuredClone(agent.inbox.nextTurn.shift())
  await rt.deliver({...route,text,expiresAt:Date.now()+60000,
    boardAssignment:{assignment:true,text,senderSessionId:'chat-a'}})
  const original=enter(5,take())
  await invoke(original)
  const [card]=await store.list({user:true})
  const id=card.id
  const current=()=>store.get({user:true},id)
  assert.equal(card.status,'doing')
  emit('turn/end',{turn:5,reason:{kind:'aborted',reason:{kind:'disposed'}}})
  await rt.board.settled()
  assert.equal((await current()).status,'blocked')
  await rt.deliver({fromId:'a',toId:'b',role:'reply',exchangeId:'different',replyTo:'different-parent',text:'已核实前一步。'})
  await rt.deliver({...route,text:resumeText({}),resumed:true})
  const middle=enter(6,take())
  assert.equal(middle.source.role,'reply')
  await invoke(middle)
  const act=async args=>{
    const callId='call-'+args.action
    emit('tool/call',{turn:6,name:'task_board',callId,arguments:JSON.stringify({id,...args})})
    const result=await rt.teamTools.find(x=>x.name==='task_board').execute({id,...args},{agent})
    return emit('tool/result',{turn:6,message:{role:'tool',source:{kind:'tool',callId},
      toolCallId:callId,isError:false,content:[{type:'text',text:result}]}})
  }
  await act({action:'get'})
  await act({action:'resume'})
  const result=await act({action:'submit',summary:'Reviewed the complete output.',evidence:['https://example.test/proof']})
  emit('turn/end',{turn:6,reason:{kind:'completed'}})
  await rt.board.settled()
  const before=await current()
  assert.equal(before.status,'review')
  assert.equal(before.deliveries.length,1)
  const message=enter(7,take())
  assert.equal(message.source.exchangeId,route.exchangeId)
  assert.equal(message.source.resumed,true)
  outgoing.length=0
  return {rt,agent,events,ledger,original,message,result,before,current,invoke:()=>invoke(message),outgoing}
}

test('late mandatory reply uses the verified later submission and keeps it pending review',async t=>{
  const h=await pendingPeerAfterExit(t)
  const {clarification}=await h.invoke()
  assert.equal(clarification[1].text,'【任务看板】原任务 '+h.before.id+' 已提交，待原派单方验收。本次恢复未重复执行。')
  assert.deepEqual(await h.current(),h.before)
  assert.equal(h.outgoing.length,0)
})

test('late mandatory reply needs an unchanged assignment, route and submission',async t=>{
  const cases={
    'other room in restart':h=>{h.message.source.roomId='other'},
    'pending receipt during closing':h=>{h.rt.state.abandonedWorks={[h.before.inputId]:{}}},
    'missing restart admission version':h=>{h.message.source.dsbotAdmission={version:2}},
    'multiple content blocks':h=>{h.message.content.push({type:'text',text:'another item'})},
    'changed initial delivery':h=>{h.original.source.replyOptional=true},
    'different sender part':h=>{h.message.source.senderPart='other'},
    'different original sender':h=>{h.original.source.senderSessionId='other'},
    'moved issuer':h=>{h.rt.botOf('a').sessionId='new-part'},
    'retired issuer':h=>{h.rt.botOf('a').frozen=true},
    'cancelled at issuer':h=>{h.rt.state.canceledDirectReplies={[h.before.inputId]:true}},
    'reply already delivered':h=>{h.rt.wasReplyDelivered=()=>true},
    'private attachments pending':h=>{h.rt.state.stagedPrivateReplySettlements={[h.before.inputId]:{}}},
    'unsettled work':h=>{h.rt.state.works[h.before.inputId]={from:'a',to:'b'}},
    'nested work':h=>{h.rt.state.works['parent-work']={open:[h.before.inputId]}},
    'group source':h=>{h.original.source.senderRoomId='group'},
    'changed original':h=>{h.original.content[0].text+='new'},
    'different restart body':h=>{h.message.content[0].text+='new'},
    'prior turn stopped':h=>{h.events.find(e=>e.type==='turn/end').data.reason.reason.kind='user'},
    'failed delivery turn':h=>{h.events.findLast(e=>e.type==='turn/end').data.reason={kind:'error'}},
    'missing submission receipt':h=>{h.result.data.message.isError=true},
    'different submission':h=>{h.result.data.message.content[0].text=JSON.stringify({id:h.before.id,status:'review',deliveryId:'other'})},
    'resume belongs to another card':h=>{
      const call=h.events.find(e=>e.type==='tool/call' && e.data.callId==='call-resume')
      call.data.arguments=JSON.stringify({id:'other',action:'resume'})
    },
  }
  for (const [name,change] of Object.entries(cases)) await t.test(name,async t=>{
    const h=await pendingPeerAfterExit(t)
    change(h)
    // 改动派单席本身会刷新派生的复查状态。用操作前同一配置下的快照核对零写入。
    const prior=await h.current()
    if (name==='moved issuer'||name==='retired issuer') assert.equal(prior.followUp.state,'unassigned')
    else assert.deepEqual(prior,h.before)
    // 带群标记的消息由群路由处理。原版和新版都不能套用私聊交付回执。
    if (name==='other room in restart') assert.equal(await h.invoke(),'')
    else await assert.rejects(h.invoke(),/registration receipt is required/)
    assert.deepEqual(await h.current(),prior)
    assert.equal(h.outgoing.length,0)
  })
})

// 正式返工信还在收件箱。执行席在较早到达的普通私聊回信回合直接办理原卡，没有这封信的接单记录。
async function queuedPrivateRework(t,{returns=1,accept=true}={}) {
  const h=await host(t)
  const {rt,agent,agents,ctx,events,outgoing,pending}=h
  const {store}=rt.board
  const issuer=agents.get('chat-a'), tool=ctx.registeredTools.get('task_board')
  issuer.session.snapshotEvents=()=>[]
  const emit=(type,data)=>{
    const event={type,data,seq:events.length,time:Date.now()}
    events.push(event)
    for (const fn of ctx.listeners.get('session/event')) fn(agent.session,event)
    return event
  }
  const enter=turn=>{
    const message=structuredClone(agent.inbox.nextTurn.shift())
    emit('turn/start',{turn})
    emit('user/message',message)
    return message
  }
  const invoke=message=>rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages:[message]})
  const finish=async turn=>{
    const end=emit('turn/end',{turn,reason:{kind:'completed'}})
    await Promise.all(pending)
    await rt.board.settled()
    return end
  }
  const text='请核对本月报表并提交结果'
  const route={fromId:'a',toId:'b',fromPart:issuer.id,fromSessionId:issuer.id}
  await rt.deliver({...route,role:'request',text,exchangeId:'original',independentRequest:true,
    boardAssignment:{assignment:true,text,senderSessionId:issuer.id}})
  await invoke(enter(1))
  const [card]=await store.list({user:true},{ownerId:'b'})
  const id=card.id, read=()=>store.get({user:true},id)
  const command=async args=>JSON.parse(await tool.execute({id,...args},{agent:issuer}))
  const act=async (turn,action,options={})=>{
    const callId=action+'-'+turn, args={id,action,...options}
    emit('tool/call',{turn,name:'task_board',callId,arguments:JSON.stringify(args)})
    const text=await tool.execute(args,{agent,callId})
    const receipt=emit('tool/result',{turn,message:{role:'tool',toolCallId:callId,source:{kind:'tool',callId},
      isError:false,content:[{type:'text',text}]}})
    const result=JSON.parse(text)
    assert.equal(result.id,id)
    return {receipt,result}
  }
  const submit=turn=>act(turn,'submit',{summary:'核对报表第 '+turn+' 版，汇总金额与明细一致。',evidence:['https://example.test/report/'+turn]})
  const turn=returns+1
  for(let n=1;n<turn;n++){
    const {result}=await submit(n)
    assert.equal(result.status,'review')
    await finish(n)
    if(n===returns) await rt.deliver({...route,role:'reply',exchangeId:'earlier-reply',...(returns === 1 ? {replyTo:'other-question'} : {}),text:'已核对上次询问。'})
    const receipt=await command({action:'rework',reason:'补核明细 '+n,deliveryId:result.deliveryId})
    assert.equal(receipt.receiptSaved,true)
    if(n<returns) await invoke(enter(n+1))
  }
  const reply=enter(turn)
  assert.equal(reply.source.role,'reply')
  if(returns===3) assert.equal(reply.source.replyTo,undefined)
  assert.equal(agent.inbox.nextTurn.length,1)
  const [queued]=agent.inbox.nextTurn
  await invoke(reply)
  const got=await act(turn,'get')
  assert.equal(got.result.status,'ready')
  const started=await act(turn,'start')
  assert.equal(started.result.status,'doing')
  const {receipt:submitted,result}=await submit(turn)
  assert.equal(result.status,'review')
  const end=await finish(turn)
  if(accept) await command({action:'accept',deliveryId:result.deliveryId})
  const before=await read()
  assert.equal(before.status,accept?'done':'review')
  const key=before.lastCommand.inputId
  assert.equal(key,before.lastCommand.id)
  assert.equal(before.deliveries.at(-2).inputId,key)
  assert.equal(before.deliveries.at(-1).id,result.deliveryId)
  assert.equal(before.runs.some(row=>row.inputId===key),false)
  assert.equal(agent.inbox.nextTurn[0],queued)
  const message=enter(turn+1)
  assert.equal(message.source.exchangeId,key)
  assert.equal(message.source.senderSessionId,before.issuerId)
  assert.equal(message.source.senderName,rt.botOf(before.issuerId).name)
  assert.equal(message.source.peerRequest,true)
  assert.equal(message.source.replyOptional,true)
  assert.equal(message.source.unifiedBrain,true)
  assert.equal(message.source.resumed,undefined)
  outgoing.length=0
  return {...h,read,tool,before,message,turn:turn+1,reply,got:got.receipt,started:started.receipt,submitted,end,
    invoke:()=>invoke(message),finish,emit}
}

for(const returns of [1,3]) test('queued private rework: accepted before original delivery after '+returns+' returns',async t=>{
  const h=await queuedPrivateRework(t,{returns})
  const {rt,tool,agent,before,turn,message,ledger}=h
  const tail=before.events.slice(-6)
  assert.deepEqual(tail.map(e=>[e.action,e.status,e.by]),[
    ['submit','review','b'],['rework','review','a'],['rework-sent','ready','a'],
    ['start','doing','b'],['submit','review','b'],['accept','done','a']
  ])
  assert.equal(tail[3].detail,'')
  assert.equal(tail[5].detail,before.deliveries.at(-1).id)
  const saved=structuredClone(ledger)
  const note=t.mock.method(rt,'noteAcceptedOrder')
  const read=t.mock.method(tool,'execute')
  const answer=await h.invoke()
  assert.equal(answer.clarification[1].text,'[PASS]')
  assert.deepEqual(read.mock.calls.map(c=>c.arguments[0]),[{action:'get',id:before.id}])
  assert.equal(read.mock.calls[0].arguments[1].agent,agent)
  assert.equal(note.mock.callCount(),1)
  const call=note.mock.calls[0]
  assert.equal(call.arguments[0],agent.session)
  assert.deepEqual(call.arguments.slice(1),[turn,message.source,tail[3].at])
  assert.equal(call.result,true)
  h.emit('assistant/message',{turn,message:{role:'assistant',id:'silent',content:[{type:'text',text:answer.clarification[1].text}]}})
  await h.finish(turn)
  assert.deepEqual(h.outgoing,[])
  assert.deepEqual(ledger,saved)
  assert.deepEqual(await h.read(),before)
  assert.equal((await rt.board.store.list({user:true})).length,1)
  assert.equal(rt.board.warnings.size,0)
})

test('queued private rework: no silent receipt before issuer acceptance',async t=>{
  const h=await queuedPrivateRework(t,{accept:false})
  const note=t.mock.method(h.rt,'noteAcceptedOrder')
  await assert.rejects(h.invoke(),/registration receipt is required/)
  assert.equal(note.mock.callCount(),0)
  assert.deepEqual(await h.read(),h.before)
  assert.deepEqual(h.outgoing,[])
})

test('queued private rework: incomplete or conflicting evidence keeps the gate closed',async t=>{
  const cases={
    'different sender':h=>{h.message.source.senderSessionId='b'},
    'different sender name':h=>{h.message.source.senderName='Owner'},
    'mandatory response':h=>{h.message.source.replyOptional=false},
    'changed request':h=>{h.message.content[0].text+=' changed'},
    'changed original dispatch':h=>{h.ledger.find(r=>r.id===h.message.source.exchangeId && r.role==='request').text+=' changed'},
    'no delivered marker':h=>{
      const index=h.ledger.findIndex(r=>r.id===h.message.source.exchangeId && r.event==='delivered')
      assert.ok(index>=0)
      h.ledger.splice(index,1)
    },
    'unverified get':h=>{h.got.data.message.isError=true},
    'wrong start target':h=>{
      const call=h.events.find(e=>e.type==='tool/call' && e.data.callId===h.started.data.message.toolCallId)
      call.data.arguments=JSON.stringify({action:'start',id:'different'})
    },
    'no start receipt':h=>{h.started.data.message.toolCallId='unrelated'},
    'no submission receipt':h=>{h.submitted.data.message.isError=true},
    'submission for prior version':h=>{
      const block=h.submitted.data.message.content[0]
      block.text=JSON.stringify({...JSON.parse(block.text),deliveryId:h.before.deliveries.at(-2).id})
    },
    'incomplete submission turn':h=>{h.end.data.reason={kind:'error'}},
    'reused private rework request':h=>{h.reply.source.exchangeId=h.message.source.exchangeId},
    'unsettled child':h=>{h.rt.state.works.child={parent:h.message.source.exchangeId}},
    'cancelled by issuer':h=>{h.rt.state.canceledDirectReplies={[h.message.source.exchangeId]:true}}
  }
  for(const [name,change] of Object.entries(cases)) await t.test(name,async t=>{
    const h=await queuedPrivateRework(t)
    change(h)
    const gate=name==='different sender' ? /派单身份不符/ : /任务已结束，未重复执行/
    await assert.rejects(h.invoke(),gate)
    assert.deepEqual(await h.read(),h.before)
    assert.deepEqual(h.outgoing,[])
  })
})
