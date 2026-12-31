import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/board-runtime.js'
import { install as privacy } from '../src/host/privacy.js'
import { resumeText } from '../src/host/resume.js'

const user = { user:true }
const direct = { source:'bot', role:'request', issuerId:'issuer', botId:'recipient',
  sessionId:'recipient-chat', senderSessionId:'issuer-chat', inputId:'exchange', text:'请复核安装包并给出报告' }
const message = (source, text = direct.text, id = 'original') =>
  ({ role:'user', id, content:[{ type:'text', text:'[relay]\n' + text }], source:{ kind:'bot', form:'relay', ...source } })
const request = (changes, text, id) => message({ role:'request', senderSessionId:'issuer', exchangeId:'exchange', ...changes },text,id)

// 只在独立测试目录模拟宿主已准入的队列及群记录。原消息权限另以宿主自身守卫验证。
async function team(t) {
  const home = await mkdtemp(join(tmpdir(),'board-isolated-'))
  const prior = process.env.DSBOT_ISOLATED_SEAT_IDS
  process.env.DSBOT_ISOLATED_SEAT_IDS = 'recipient'
  const bots = Object.fromEntries(['issuer','recipient','other','private'].map(id => [id,{ id, name:id }]))
  bots.private.private = true
  const room = { id:'authorized-room', members:['issuer','recipient','other'], admin:'issuer' }
  const rooms = { [room.id]:room }
  const main = new Set()
  let current
  t.after(async () => {
    if (prior == null) delete process.env.DSBOT_ISOLATED_SEAT_IDS
    else process.env.DSBOT_ISOLATED_SEAT_IDS = prior
    await current.board.shutdown()
    await rm(home,{ recursive:true, force:true })
  })
  async function restart() {
    if (current) await current.board.shutdown()
    const ctx = fakeContext()
    const rt = current = {
      home, ctx, teamTools:[], state:{ bots, rooms }, readOnly:() => undefined, groupOwners:new Map(),
      selfOf:id => id?.split('-')[0], chatOf:id => id + '-chat', isBotSession:() => true,
      roomOf:id => rooms[id], botOf:id => bots[id], findBot:id => bots[id], isMain:id => main.has(id),
    }
    privacy(rt)
    install(rt)
    for (const tool of rt.teamTools) ctx.tools.register(tool)
    const board = rt.board, store = board.store
    const tool = ctx.registeredTools.get('task_board')
    function seat(botId,roomId,events = []) {
      const id = botId + '-' + (roomId ?? 'chat')
      if (roomId) rt.groupOwners.set(id,{ botId, roomId })
      const agent = { id, session:{ id, snapshotEvents:() => events }, ctx:{ tools:{ get:name => ctx.registeredTools.get(name) } } }
      const emit = (type,data) => {
        const event = { type, data, time:Date.now() }
        events.push(event)
        for (const callback of ctx.listeners.get('session/event')) callback(agent.session,event)
      }
      const run = (input,turn = 1,provider = 'direct-api') => {
        emit('turn/start',{turn})
        emit('user/message',input)
        return board.beforeModel(agent,{ provider, sessionId:id, messages:[input] })
      }
      const act = async args => JSON.parse(await tool.execute(args,{agent}))
      return { agent, run, act, emit, events }
    }
    return { board, store, seat, ctx, rt, restart, room, rooms, main, bots }
  }
  return restart()
}

test('message_bot privacy still rejects the protected destination before dispatch', async t => {
  const { ctx, store, seat } = await team(t)
  const [guard] = ctx.listeners.get('tools/execute')
  const exec = { name:'message_bot', agent:seat('issuer').agent, arguments:{ to:'recipient', message:direct.text, assignment:true } }
  await assert.rejects(guard(exec,() => assert.fail('dispatch reached')),/private Bot/)
  assert.deepEqual(await store.list(user),[])
})

for (const explicit of [true,false]) test('isolated private request reserves without ' +
    (explicit ? 'an explicit' : 'an inferred') + ' parent and registers once after restart', async t => {
  const { board, store, seat, restart } = await team(t)
  const sender = seat('issuer')
  await sender.run(message({kind:'user',rpcId:'hidden-work'},'请复核安装包并给出报告'))
  const [parent] = await store.list(user)
  const text = explicit ? '第二批样本' : direct.text
  const order = { ...direct, text, ...(explicit ? {assignment:true, parentId:parent.id} : {}),
    criteria:'sender-private', title:'hidden-title' }
  let sent = 0
  await board.transmit(order,async () => {
    const [,ticket] = await store.list(user)
    assert.equal(ticket.delivery,'sending')
    assert.equal(ticket.status,'pending')
    sent++
  })
  assert.equal(sent,1)
  const [same,ticket] = await store.list(user)
  assert.deepEqual(same,parent)
  assert.equal(ticket.issuerId,'issuer')
  assert.equal(ticket.source,'bot')
  assert.equal(ticket.parentId,undefined)
  assert.equal(ticket.required,false)
  assert.equal(ticket.isolatedOrder,'authorized-room')
  assert.doesNotMatch(JSON.stringify(ticket),new RegExp(parent.id + '|hidden-work|sender-private|hidden-title'))
  const next = await restart(), owner = next.seat('recipient')
  const note = await owner.run(request({resumed:true},text),3,'local-codex-cli')
  assert.ok(note.includes(ticket.id))
  const saved = await next.store.get(user,ticket.id)
  assert.equal(saved.status,'doing')
  assert.equal(saved.runs.length,1)
  assert.ok(saved.registeredAt && saved.runs[0].checkedAt <= saved.registeredAt)
  assert.equal(saved.runs[0].inputId,direct.inputId)
  assert.equal((await next.store.list(user)).length,2)
  const detail = await owner.act({action:'get',id:ticket.id})
  assert.equal(detail.title,text)
  assert.doesNotMatch(JSON.stringify(detail),/issuer|authorized-room|events|sessionId|hidden-work/)
  await assert.rejects(owner.act({action:'get',id:parent.id}),/unavailable/)
  await assert.rejects(owner.run(request({resumed:true},text,'duplicate'),4),/replay/)
})

test('pre-board isolated inbox recovers the disposed turn with the original card, not another registration',async t => {
  const { store, seat, restart } = await team(t)
  const owner = seat('recipient')
  await owner.run(request())
  owner.emit('turn/end',{turn:1,reason:{kind:'aborted',reason:{kind:'disposed'}}})
  const [first] = await store.list(user)
  const next = await restart()
  const replay = next.seat('recipient',undefined,owner.events)
  await replay.run(request({resumed:true},direct.text,'resumed'),2)
  const rows = await next.store.list(user)
  assert.equal(rows.length,1)
  assert.equal(rows[0].id,first.id)
  assert.equal(rows[0].runs.length,1)
  assert.equal(rows[0].runs[0].recovery.messageId,'resumed')
  assert.equal(rows[0].registeredAt,first.registeredAt)
  assert.equal(rows[0].issuerId,'issuer')
})

test('a protected group assignment is independent and only the original group issuer can explicitly accept',async t => {
  const { room, board, bots, store, seat } = await team(t)
  bots.recipient.private = true
  const record = { seq:23, botId:'issuer', text:'@other 牵头修复登录，@recipient 协助复核' }
  const mentioned = [bots.other,bots.recipient]
  board.roomLine(room,record,mentioned)
  await board.settled(true)
  const refs = await board.roomInputs(room,'recipient',[{record,mentioned}])
  assert.equal(refs.length,1)
  const [id] = refs
  const owner = seat('recipient',room.id), sender = seat('issuer',room.id)
  await owner.run(message({ role:'room', roomId:room.id, exchangeId:'call', boardRefs:refs }))
  const [leader,card] = await store.list(user)
  assert.equal(leader.progress.total,0)
  assert.equal(card.id,id)
  assert.equal(card.status,'doing')
  assert.equal(card.issuerId,'issuer')
  assert.equal(card.parentId,undefined)
  assert.equal(card.roomSeq,23)
  assert.equal(card.source,'room')
  assert.equal(card.required,false)
  const detail = await owner.act({action:'get',id})
  assert.doesNotMatch(JSON.stringify(detail),new RegExp('issuer|other|'+leader.id))
  await assert.rejects(seat('other',room.id).act({action:'get',id}),/unavailable/)
  await assert.rejects(seat('issuer').act({action:'get',id}),/unavailable/)
  await assert.rejects(seat('recipient').act({action:'get',id}),/unavailable/)
  const {deliveryId} = await owner.act({ action:'submit',id,summary:'confidential summary',evidence:['https://example.invalid/private'] })
  assert.ok(deliveryId)
  const read = await sender.act({action:'get',id})
  assert.equal(read.deliveryId,deliveryId)
  assert.doesNotMatch(JSON.stringify(read),/private|confidential|recipient|authorized-room|session|deliveries/)
  const visible = await store.list({botId:'issuer',roomId:room.id},{filter:c => c.id === id})
  assert.doesNotMatch(JSON.stringify(visible),/private|confidential|recipient|authorized-room|session|deliveries/)
  board.roomLine(room,{seq:24,botId:'issuer',text:id+' 验收通过'})
  await board.settled(true)
  assert.equal((await store.get(user,id)).status,'review')
  await assert.rejects(store.act(user,{action:'accept',id,deliveryId}),/Only the issuer/)
  await assert.rejects(owner.act({action:'accept',id,deliveryId}),/Only the issuer/)
  await assert.rejects(sender.act({action:'accept',id,deliveryId:'wrong'}),/changed/)
  await assert.rejects(sender.act({action:'rework',id,reason:'change',deliveryId}),/unavailable/)
  room.admin = 'other'
  await assert.rejects(sender.act({action:'accept',id,deliveryId}),/unavailable/)
  assert.equal(await store.get({botId:'recipient',roomId:room.id},id),undefined)
  room.admin = 'issuer'
  await sender.act({action:'accept',id,deliveryId})
  assert.equal((await store.get(user,id)).status,'done')
  assert.deepEqual((await store.get(user,leader.id)).dependencies,[])
})

test('authorization is pinned to one shared room even on restart and if the explicit text looks like chat',async t => {
  const { board, room, rooms, restart } = await team(t)
  await board.transmit({...direct,assignment:true,text:'收到。'},async () => true)
  rooms.second = {...room,id:'second'}
  room.members = ['issuer','other']
  const next = await restart()
  await assert.rejects(next.seat('recipient').run(request({resumed:true},'收到。')),/unavailable/)
  assert.deepEqual(await next.store.list({botId:'recipient'}),[])
  assert.deepEqual(await next.store.list({botId:'issuer'}),[])
  assert.equal((await next.store.list(user))[0].status,'pending')
})

test('no exception for non-members, ordinary private bots, reverse requests or untrusted relay shapes',async t => {
  const { board, store, room, main, seat } = await team(t)
  const never = () => assert.fail('sent')
  const deny = change => assert.rejects(board.transmit({...direct,assignment:true,...change},never),/isolated/)
  await deny({issuerId:'other',senderSessionId:'other-chat'})
  await deny({issuerId:undefined})
  await deny({issuerId:'missing'})
  await deny({inputId:undefined})
  await deny({botId:'private',sessionId:'private-chat'})
  await deny({botId:'issuer',issuerId:'recipient',senderSessionId:'recipient-chat',sessionId:'issuer-chat'})
  await deny({sessionId:'wrong-chat'})
  await deny({senderSessionId:'wrong-chat'})
  room.members = ['issuer','other']
  main.add('issuer')
  await deny({})
  room.members.push('recipient')
  for (const bad of [{senderSessionId:undefined},{senderSessionId:'other'},{senderRoomId:'somewhere'},
    {form:'other'},{unifiedBrain:true},{senderChatSessionId:'other-chat'}]) {
    await assert.rejects(seat('recipient').run(request(bad)),/身份不符/)
  }
  assert.deepEqual(await store.list(user),[])
  room.admin = 'other'
  await seat('recipient').run(request())
  const [ticket] = await store.list(user)
  assert.equal(ticket.status,'doing')
  await assert.rejects(store.offer({...direct,isolatedOrder:room.id,title:'unsafe',parentId:'unsafe'}),/issuer/)
  await assert.rejects(store.act({botId:'recipient'},{id:ticket.id,action:'link',ref:{kind:'schedule',id:'unsafe'}}),/unavailable/)
})

test('a missing receipt holds the business request; an ordinary notice never creates a card', async t => {
  const { ctx, board, store, seat } = await team(t)
  const receiver = seat('recipient')
  await board.transmit({...direct,text:'谢谢'},async () => true)
  await receiver.run(request({},'谢谢'))
  assert.deepEqual(await store.list(user),[])
  ctx.registeredTools.delete('task_board')
  await assert.rejects(receiver.run(request(),2),/工具不可用/)
  assert.equal((await store.list(user))[0].status,'pending')
  assert.match(ctx.guards[0]({agent:receiver.agent,name:'read'}),/pending/)
})

test('a host resume without a reservation requires one interrupted original in the same owner session',async t => {
  const { seat, store } = await team(t)
  const original = request()
  const interrupted = input => [
    { type:'turn/start',data:{ turn:7 } },
    { type:'user/message',data:input },
    { type:'turn/end',data:{ turn:7, reason:{ kind:'interrupted' } } },
  ]
  const recovery = request({resumed:true},resumeText({approval:{tool:'internal-tool',reason:'private reason'}}),'restart')
  const finished = interrupted(original)
  finished[2].data.reason = {kind:'completed'}
  for (const history of [[],finished,interrupted(request({ senderSessionId:'other' })),
    interrupted(request({ exchangeId:'mismatch' })),[...interrupted(original),...interrupted(original)]]) {
    await assert.rejects(seat('recipient',undefined,history).run(recovery,8),/原始派单/)
  }
  assert.deepEqual(await store.list(user),[])
  await seat('recipient',undefined,interrupted(original)).run(recovery,8)
  const [ticket] = await store.list(user)
  assert.equal(ticket.status,'doing')
  assert.equal(ticket.title,direct.text)
  assert.equal(ticket.messageId,original.id)
  assert.equal(ticket.runs[0].messageId,recovery.id)
  assert.doesNotMatch(JSON.stringify(ticket),/private reason|internal-tool|restarted/)
})

test('group recovery verifies the same room input without repeating registration', async t => {
  const { room, bots, board, store, seat, restart } = await team(t)
  const record = { botId:'issuer',seq:9,text:'@recipient 请复核安装包并提交报告' }
  const refs = await board.roomInputs(room,'recipient',[{ record,mentioned:[bots.recipient] }])
  const source = { role:'room',roomId:room.id,boardRefs:refs,exchangeId:'room-call' }
  const owner = seat('recipient',room.id)
  await owner.run(message(source))
  owner.emit('turn/end',{turn:1,reason:{kind:'aborted',reason:{kind:'disposed'}}})
  const [first] = await store.list(user)
  const next = await restart()
  const replay = message({...source,resumed:true,exchangeId:'again'},resumeText({}),'group-restart')
  await next.seat('recipient',room.id,owner.events).run(replay,2)
  const rows = await next.store.list(user)
  assert.equal(rows.length,1)
  assert.equal(rows[0].registeredAt,first.registeredAt)
  assert.equal(rows[0].runs[0].recovery.messageId,'group-restart')
  assert.equal(rows[0].issuerId,'issuer')
  assert.equal(rows[0].status,'doing')
})

test('an existing hidden delegation never becomes an independent order after isolation', async t => {
  const { board, store, seat } = await team(t)
  delete process.env.DSBOT_ISOLATED_SEAT_IDS
  await board.transmit({...direct,assignment:true,text:'第二批样本'},async () => true)
  const [original] = await store.list(user)
  process.env.DSBOT_ISOLATED_SEAT_IDS = 'recipient'
  await assert.rejects(seat('recipient').run(request({},'第二批样本')),/unavailable/)
  await assert.rejects(board.transmit(direct,() => assert.fail('sent')),/issuer/)
  assert.deepEqual(await store.list(user),[original])
})

test('private acceptance uses the original issuer and version without sharing receipts, evidence or session history', async t => {
  const { board, seat, store, rt } = await team(t)
  const owner = seat('recipient'), sender = seat('issuer')
  const summary = 'private delivery text'
  await owner.run(request())
  const [{id}] = await store.list(user)
  await owner.act({action:'submit',id,summary,evidence:['message:next']})
  owner.emit('assistant/message',{turn:1,message:{id:'private-evidence',content:[{type:'text',text:summary}]}})
  owner.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await board.settled(true)
  const ticket = await store.get(user,id)
  assert.equal(ticket.status,'review')
  assert.deepEqual(ticket.deliveries[0].evidence,['message:private-evidence'])
  const deliveryId = ticket.deliveries[0].id
  await board.transmit({...direct,inputId:'verdict',text:id+' 验收通过'},async () => true)
  assert.equal((await store.get(user,id)).status,'review')
  const list = await sender.act({action:'list'})
  const detail = await sender.act({action:'get',id})
  assert.equal(detail.deliveryId,deliveryId)
  assert.doesNotMatch(JSON.stringify([list,detail]),/recipient|private-evidence|private delivery|sessionId|exchange|authorized-room/)
  await assert.rejects(seat('issuer','authorized-room').act({action:'get',id}),/unavailable/)
  rt.taskOwners = new Map([[sender.agent.id,{botId:'issuer',taskId:'bg'}]])
  await assert.rejects(sender.act({action:'accept',id,deliveryId}),/unavailable/)
  rt.taskOwners.clear()
  assert.equal((await sender.act({action:'accept',id,deliveryId})).status,'done')
})

test('group orders from a non-admin, other room, or revoked seat never authorize execution', async t => {
  const { room, bots, board, store, seat } = await team(t)
  const line = botId => [{ record:{ botId,seq:19,text:'@recipient 请核实数据并提交报告' },mentioned:[bots.recipient] }]
  await assert.rejects(board.roomInputs(room,'recipient',line('other')),/issuer/)
  const refs = await board.roomInputs(room,'recipient',line('issuer'))
  const source = { role:'room',roomId:room.id,boardRefs:refs,exchangeId:'call' }
  await assert.rejects(seat('recipient','another').run(message(source)),/scope/)
  room.admin = 'other'
  await assert.rejects(board.roomInputs(room,'recipient',line('issuer')),/issuer/)
  await assert.rejects(seat('recipient',room.id).run(message(source)),/unavailable/)
  const [ticket] = await store.list(user)
  assert.equal(ticket.status,'pending')
  assert.equal(ticket.runs.length,0)
})

test('the issuing seat stops receiving an acceptance prompt once an isolated order is done',async t=>{
  const { board, seat, store } = await team(t)
  const owner=seat('recipient'), sender=seat('issuer')
  await owner.run(request())
  const [{id}]=await store.list(user)
  const summary='private delivery text'
  await owner.act({action:'submit',id,summary,evidence:['message:next']})
  owner.emit('assistant/message',{turn:1,message:{id:'private-evidence',content:[{type:'text',text:summary}]}})
  owner.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await board.settled(true)
  const detail=await sender.act({action:'get',id})
  assert.match(detail.next,/original channel/)
  const {deliveryId}=detail
  assert.ok(deliveryId)
  await sender.act({action:'accept',id,deliveryId})
  const final=await sender.act({action:'get',id})
  assert.deepEqual(Object.keys(final).sort(),['id','next','status','title'])
  assert.equal(final.status,'done')
  assert.equal(final.next,'已验收，无需重复操作。')
  assert.doesNotMatch(JSON.stringify(final),/recipient|private-evidence|private delivery|sessionId|exchange|authorized-room/)
})
