import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { fakeContext } from './fake-ctx.js'
import { resumeText } from '../src/host/resume.js'
import { install } from '../src/host/board-runtime.js'
import { buildUpstreamContinueText } from '../src/host/turns.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { installDSBotGate } from '../src/host/gate/dsbot-host.js'

const routes = ['direct-api','local-codex-cli','local-antigravity','local-acp-agent-zcode1','local-acp-agent-minimax1','local-cursor-cli','local-opencode','local-acp-agent-dsh1','local-minimax-code']
const msg = (text, rpcId = 'rpc') => ({ role: 'user', id: 'm-' + rpcId, content: [{ type: 'text', text }], source: { kind: 'user', rpcId } })
async function team(t, existingHome) {
  const home = existingHome ?? await mkdtemp(join(tmpdir(), 'board-agent-'))
  if (!existingHome) t.after(() => rm(home, { recursive: true, force: true }))
  const agents = new Map()
  const ctx = fakeContext({ services: { agents } })
  const bots = { lead: { id: 'lead', name: 'A' }, peer: { id: 'peer', name: 'B' } }
  const agent = { id: 's', session: { id: 's', snapshotEvents: () => [] }, ctx: { tools: { get: (name, scope) => scope === agent && ctx.registeredTools.get(name) } } }
  const rt = {
    home, ctx, teamTools: [], state: { bots, rooms: {} }, live: new Map(), readOnly: () => undefined,
    botOf: id => bots[id], selfOf: id => id === agent.id ? 'lead' : undefined,
    isBotSession: id => id === agent.id, chatOf: id => id === 'lead' ? 's' : 'p', roomOf: () => undefined,
    load: async () => {}, groupOwners: new Map(), activeRoomOf: () => undefined, isPrivate: () => false,
  }
  agents.set('s', agent)
  install(rt)
  for (const tool of rt.teamTools) ctx.tools.register(tool)
  const emit = (type, data, time = Date.now()) => { for (const listener of ctx.listeners.get('session/event') ?? []) listener(agent.session, { type, data, time }) }
  const begin = (input, turn = 1) => {
    emit('turn/start', { turn })
    emit('user/message', input)
  }
  const admit = (provider, input) => rt.board.beforeModel(agent, { provider, sessionId: agent.id, messages: [input] })
  return { rt, ctx, agent, home, begin, emit, admit }
}

// 旧队列可早于看板启用。投递有效期仅作为收件来源证据，不能推断任务截止时间。
function oldRequest(expiresAt) {
  return { ...msg('[peer] forwarded\n请复核安装包'), source: {
    kind:'bot', senderSessionId:'peer', form:'relay', role:'request', exchangeId:'original', expiresAt,
  } }
}
async function onlySaved(home) {
  const { cards } = JSON.parse(await readFile(join(home,'task-board-v1.json'),'utf8'))
  assert.equal(cards.length, 1)
  return cards[0]
}
for (const provider of routes) test('legacy expiry: ' + provider + ' preserves the source deadline on a late registration', async t => {
  const { home, begin, admit } = await team(t)
  const input = oldRequest(Date.now() + 60000)
  begin(input)
  await admit(provider, input)
  await admit(provider, input)
  const card = await onlySaved(home)
  assert.equal(card.expiresAt, input.source.expiresAt)
  assert.equal(card.dueAt, null)
  assert.equal(card.status, 'doing')
  assert.equal(card.inputId, 'original')
  assert.equal(card.issuerId, 'peer')
  assert.equal(card.runs.length, 1)
})

test('legacy expiry: existing issuer receipts keep their original deadline when the incoming value changes', async t => {
  const { rt, home, begin, admit } = await team(t)
  const due = Date.now() + 60000
  let sent = 0
  await rt.board.transmit({ botId:'lead', issuerId:'peer', sessionId:'s', source:'bot',
    role:'request', inputId:'original', text:'请复核安装包', expiresAt:due }, async () => { sent++; return 'queued' })
  const input = oldRequest(due + 90000)
  begin(input)
  await admit('direct-api', input)
  assert.equal(sent, 1)
  const card = await onlySaved(home)
  assert.equal(card.expiresAt, due)
  assert.equal(card.dueAt, null)
  assert.equal(card.runs.length, 1)
})

test('legacy expiry: invalid or nonsensical fields never become a deadline', async t => {
  for (const bad of [undefined, null, '12345', -1, 0, 10.5, Number.MAX_SAFE_INTEGER + 1]) {
    const { home, begin, admit } = await team(t)
    const input = oldRequest(bad)
    begin(input)
    await admit('direct-api', input)
    const card = await onlySaved(home)
    assert.equal(card.expiresAt, undefined)
    assert.equal(card.dueAt, null)
  }
})

test('legacy expiry: a user instruction cannot inherit a relay deadline', async t => {
  const { home, begin, admit } = await team(t)
  const input = msg('请复核安装包')
  input.source.expiresAt = Date.now() + 60000
  begin(input)
  await admit('direct-api', input)
  const card = await onlySaved(home)
  assert.equal(card.expiresAt, undefined)
  assert.equal(card.dueAt, null)
})

for (const provider of routes) test(provider + ' calls its scoped tool and saves a card before its first model operation', async t => {
  const { rt, ctx, home, agent, begin, admit } = await team(t)
  const input = msg('修复并打包')
  const tool = ctx.registeredTools.get('task_board')
  assert.ok(tool)
  const actual = tool.execute
  const calls = []
  tool.execute = async (args, exec) => {
    assert.equal(exec.agent, agent)
    calls.push(args.action)
    return actual(args, exec)
  }
  begin(input)
  for (const name of ['shell','write','message_bot','schedule_create','start_task','run_code']) {
    assert.ok(ctx.guards.some(fn => fn({ name, agent })), name)
  }
  const receipt = await admit(provider,input)
  assert.match(receipt, /T-[a-z0-9]+/)
  assert.deepEqual(calls, ['get','register'])
  const db = JSON.parse(await readFile(join(home,'task-board-v1.json'),'utf8'))
  assert.equal(db.cards.length, 1)
  assert.equal(db.cards[0].status,'doing')
  assert.equal(db.cards[0].botId,'lead')
  assert.equal(db.cards[0].inputId,'rpc')
  assert.ok(receipt.includes(JSON.stringify({ action:'get', id:db.cards[0].id })))
  assert.ok(receipt.includes('step(id, index, outcome)') && receipt.includes('submit(id, summary, evidence)'))
  assert.ok(ctx.guards.every(fn => !fn({ name: 'shell', agent })))
  await admit(provider,input)
  assert.deepEqual(calls, ['get','register'])
  assert.equal((await rt.board.store.list({ user: true })).length, 1)
})

for (const provider of [...routes, 'local-unverified']) test(provider + ' blocks dispatch when a scoped registration fails', async t => {
  const { rt, agent, ctx, begin } = await team(t)
  const input = msg('修复登录并发布')
  begin(input)
  let entered = false
  ctx.registeredTools.get('task_board').execute = async () => { throw new Error('Disk full') }
  const options = { sessionId: 's', provider, model: 'fake', messages: [input] }
  let stream
  if (provider.startsWith('local-')) {
    const adapter = new LocalAgentAdapter({ rt, record: () => undefined })
    adapter.liveFor = async () => { entered = true; throw new Error('Engine already reached') }
    stream = () => adapter.stream(options)
  } else {
    rt.isLocalAgentRoute = () => false
    ctx.llm.adapterStream = async function* () { entered = true; yield { type: 'finish' } }
    const configPath = join(rt.home, 'policy.json')
    await writeFile(configPath, JSON.stringify({ version: 1, limitBytes: 9000, boundBotIds: [], repositoryRoot: rt.home, contractPath: join(rt.home,'test-contract') }))
    installDSBotGate(rt, { createSystemMessage: text => ({ role: 'system', text }), isAgentLoopRequest: () => true, configPath })
    stream = () => ctx.llm.adapterStream(options)
  }
  await assert.rejects(async () => { for await (const chunk of stream()) assert.fail('Leaked: ' + chunk.type) }, /待登记/)
  assert.equal(entered, false)
  const [pending] = await rt.board.store.list({ user: true })
  assert.equal(pending.status,'pending')
  assert.equal(pending.delivery, provider === 'local-unverified' ? 'unsupported' : 'delivered')
  assert.ok(ctx.guards.some(fn => fn({ name: 'write', agent })))
})

test('a corrupt receipt or an unmounted tool cannot release the same input, unrelated chat works afterwards', async t => {
  const { rt, ctx, begin, admit, emit } = await team(t)
  const input = msg('查明原因并给出结论')
  const tool = ctx.registeredTools.get('task_board')
  tool.execute = async () => '{"id":"forged","status":"ready"}'
  begin(input)
  await assert.rejects(admit('local-antigravity',input), /收据/)
  ctx.registeredTools.delete('task_board')
  await assert.rejects(admit('local-antigravity',input), /不可用/)
  emit('turn/end', { turn: 1 })
  const plain = msg('你好','other')
  begin(plain,2)
  assert.equal(await admit('local-antigravity',plain), '')
  assert.equal((await rt.board.store.list({ user: true })).length, 1)
})

test('reserving a real dispatch keeps it pending until the recipient acts and associates its own card', async t => {
  const { rt, begin, admit } = await team(t)
  const offer = { botId: 'lead', issuerId: 'peer', sessionId: 's', source: 'bot', role: 'request', inputId: 'w1', text: '请复核安装包' }
  let sent = 0
  const send = async () => { sent++; return 'queued' }
  assert.equal(await rt.board.transmit(offer, send), 'queued')
  const rows = () => rt.board.store.list({ botId: 'peer' })
  const [card] = await rows()
  assert.equal(card.status, 'pending')
  assert.equal(card.delivery, 'sent')
  const incoming = { ...msg('[peer] forwarded'), source: { kind: 'bot', senderSessionId: 'peer', role: 'request', exchangeId: 'w1' } }
  begin(incoming)
  await admit('local-codex-cli',incoming)
  const current = await rows()
  assert.equal(sent, 1)
  assert.equal(current.length, 1)
  assert.equal(current[0].id, card.id)
  assert.equal(current[0].status, 'doing')
  assert.equal(current[0].issuerId, 'peer')
  await rt.board.transmit({ ...offer, inputId: 'w2', text: '收到，复核已完成', role: 'reply' }, send)
  assert.equal((await rows()).length, 1)
  await rt.board.transmit({ ...offer, inputId: 'w3' }, send)
  await rt.board.stopped('lead', ['w3'], 'Stopped while queued')
  assert.equal((await rows())[1].status, 'ended')
  assert.equal((await rows())[0].status, 'doing')
  assert.equal(sent, 3)
})

test('a send failure has an explicit receipt, registration failures never imply receipt or trigger another transmission', async t => {
  const { rt } = await team(t)
  let n = 0
  const offer = { botId: 'lead', sessionId: 's', source: 'user', inputId: 'user-goal', text: '修复登录' }
  await assert.rejects(rt.board.transmit(offer, async () => { n++; throw new Error('Queue closed') }))
  const [card] = await rt.board.store.list({ user: true })
  assert.equal(card.delivery, 'failed')
  assert.equal(card.reason, 'Queue closed')
  assert.equal(n, 1)
  assert.equal(card.status, 'ended')
})

for (const provider of routes) test('signoff request: a named decision registers once without approval on ' + provider, async t => {
  const {rt,ctx,agent,begin,admit,emit}=await team(t)
  const text='【乙→甲｜高优请签：**\x60SIGN PK-20 12345678ABCDEF12\x60**｜req=example】\n离线校对已完毕。'
  const offer={botId:'lead',issuerId:'peer',sessionId:'s',source:'bot',role:'request',inputId:'signoff',text}
  const list=()=>rt.board.store.list({user:true})
  let sends=0
  await rt.board.transmit(offer,async()=>{ sends++; return 'queued' })
  assert.equal(sends,1)
  const [waiting]=await list()
  assert.equal(waiting?.status,'pending')
  const input={...msg(text),source:{kind:'bot',senderSessionId:'peer',role:'request',exchangeId:'signoff'}}
  begin(input)
  await admit(provider,input)
  await admit(provider,input)
  const rows=await list()
  assert.equal(rows.length,1)
  const [card]=rows
  assert.equal(card.id,waiting.id)
  assert.equal(card.status,'doing')
  assert.equal(card.botId,'lead')
  assert.equal(card.issuerId,'peer')
  assert.equal(card.runs.length,1)
  assert.ok(card.runs[0].checkedAt<=card.registeredAt)
  assert.equal(card.deliveries.length,0)
  const tool=ctx.registeredTools.get('task_board')
  await assert.rejects(tool.execute({action:'accept',id:card.id,deliveryId:'example'},{agent}))
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const [ended]=await list()
  assert.equal(ended.status,'doing')
  assert.equal(ended.reportDue,'progress')
  assert.equal(ended.deliveries.length,0)
  assert.equal(sends,1)
})

test('signoff request: a named room review stays in the room and skips receipts', async t => {
  const {rt}=await team(t)
  const room={id:'r',members:['lead','peer']}
  rt.roomOf=id=>id==='r' && room
  const offer=(text,seq,recipient)=>rt.board.roomInputs(room,recipient,[
    {record:{botId:'peer',seq,text:'@A '+text+' **\x60SIGN PK-20\x60**'},mentioned:[rt.botOf('lead')]},
  ])
  for (const recipient of [undefined,'lead']) assert.deepEqual(await offer('请签收',4,recipient),[])
  await offer('请签',5,undefined)
  const [id]=await offer('请签',5,'lead')
  const rows=await rt.board.store.list({user:true})
  assert.equal(rows.length,1)
  assert.equal(rows[0].id,id)
  assert.equal(rows[0].roomId,'r')
  assert.equal(rows[0].botId,'lead')
  assert.equal(rows[0].issuerId,'peer')
  assert.equal(rows[0].deliveries.length,0)
})

test('peer advisory: the group sender and original direction survive both room passes', async t => {
  const {rt}=await team(t)
  const room={id:'r',members:['lead','peer']}
  rt.roomOf=id=>id==='r' && room
  const note='@A 【拥塞情况】昨日短时拥堵，复核时该队列无任务。建议择时再议。'
  const refs=(record,recipient)=>rt.board.roomInputs(room,recipient,[{record,mentioned:[rt.botOf('lead')]}])
  const peer={botId:'peer',seq:5,text:note}
  for (const recipient of [undefined,'lead']) assert.deepEqual(await refs(peer,recipient),[])
  assert.equal((await rt.board.store.list({user:true})).length,0)
  const order={...peer,seq:6,text:note+'请核实离线记录并提交报告。'}
  await refs(order,undefined)
  const [id]=await refs(order,'lead')
  const [other]=await refs({who:'User',seq:7,text:'@A 【告警】事件已经结束。建议请主管检查记录。'},'lead')
  const cards=await rt.board.store.list({user:true})
  assert.equal(cards.length,2)
  assert.equal(cards.find(c=>c.id===id).issuerId,'peer')
  assert.equal(cards.find(c=>c.id===other).source,'room')
  assert.ok(!cards.find(c=>c.id===other).issuerId)
})

test('peer advisory: the private channel respects explicit assignment on the same notice', async t => {
  const {rt,begin,admit}=await team(t)
  let sent=0
  const send=async()=>{ sent++; return 'queued' }
  const text='【排队提示】昨日运行中，复核时该队列无任务。建议后续再议。'
  const offer={botId:'lead',issuerId:'peer',sessionId:'s',source:'bot',role:'request',inputId:'n1',text}
  await rt.board.transmit(offer,send)
  const incoming={...msg(text),source:{kind:'bot',senderSessionId:'peer',role:'request',exchangeId:'n1'}}
  begin(incoming)
  await admit('local-codex-cli',incoming)
  assert.deepEqual(await rt.board.store.list({user:true}),[])
  await rt.board.transmit({...offer,inputId:'n2',assignment:true},send)
  const rows=await rt.board.store.list({user:true})
  assert.equal(sent,2)
  assert.equal(rows.length,1)
  assert.equal(rows[0].inputId,'n2')
  assert.equal(rows[0].status,'pending')
})

test('group delivery binds to mentioned source rows even when the assistant receives the assignment before the lead', async t => {
  const { rt, agent, begin, admit } = await team(t)
  const room = { id: 'r', members: ['lead','peer'] }
  rt.roomOf = id => id === 'r' && room
  rt.activeRoomOf = () => ({ roomId: 'r' })
  const record = { seq: 17, who: 'User', text: '@B 牵头修复登录，@A 协助复核' }
  const refs = await rt.board.roomInputs(room, 'lead', [{ record, mentioned: [rt.botOf('peer'), rt.botOf('lead')] }])
  assert.equal(refs.length, 1)
  const rows = () => rt.board.store.list({ user: true })
  assert.equal((await rows()).length, 2)
  const message = { ...msg('Group history and text'), source: { kind: 'bot', role: 'room', roomId: 'r', exchangeId: 'call-3', boardRefs: refs } }
  begin(message)
  await admit('local-antigravity', message)
  const [parent, child] = await rows()
  assert.equal(parent.status, 'pending')
  assert.equal(parent.progress.total, 1)
  assert.equal(child.status, 'doing')
  assert.equal(child.issuerId, 'peer')
  assert.equal(child.parentId, parent.id)
  assert.equal(child.roomSeq, 17)
  assert.equal(child.sessionId, agent.id)
  assert.equal(child.messageId, message.id)
  await rt.board.roomInputs(room, 'peer', [{ record, mentioned: [rt.botOf('peer'), rt.botOf('lead')] }])
  assert.equal((await rows()).length, 2)
})

test('round shutdown: a pre-dispatch stop cannot close another member, a different room, or a received task',async t => {
  const {rt}=await team(t)
  rt.roomOf=id=>({ id, members:['lead','peer'] })
  const {store,stopRoomOffers}=rt.board
  const make=async (roomId,botId,seq) => (await store.offer({
    source:'room', roomId, botId, roomSeq:seq, inputId:'room:'+roomId+':'+seq, title:'Review', delivery:'sent',
  })).id
  const target=await make('r','lead',8)
  const other=await make('r','peer',8)
  const elsewhere=await make('q','lead',8)
  const earlier=await make('r','lead',7)
  const arrived=await make('r','lead',9)
  const accepted=await make('r','lead',10)
  const remind=await make('r','lead',11)
  const get=id=>store.get({user:true},id)
  await store.delivery([arrived,accepted],'delivered')
  await store.act({roomId:'r',botId:'lead'},{id:accepted,action:'register'})
  const unaffected=[other,elsewhere,earlier,arrived,accepted,remind]
  const before=await Promise.all(unaffected.map(get))
  const refs=[target,other,elsewhere,earlier,arrived,accepted,{ id:remind,remind:true },'clarify','unassigned',target]
  await stopRoomOffers('r','lead',refs,8,11)
  await stopRoomOffers('r','lead',refs,8,11)
  assert.deepEqual(await Promise.all(unaffected.map(get)),before)
  const card=await get(target)
  assert.equal(card.status,'ended')
  assert.equal(card.events.filter(e=>e.action==='stopped').length,1)
  assert.match(card.reason,/停止/)
})

test('a live receipt gives usable per-card get arguments and never signs for the owner', async t => {
  const { rt, ctx, agent, emit, begin, admit } = await team(t)
  const input = msg('调查并给出结论', 'tracked')
  begin(input)
  const note = await admit('local-acp-agent-minimax1', input)
  const [card] = await rt.board.store.list({ user:true })
  const example = note.match(/\{"action":"get","id":"T-[a-z0-9]+"\}/u)
  assert.ok(example)
  const exec = async args => JSON.parse(await ctx.registeredTools.get('task_board').execute(args, { agent }))
  const read = JSON.parse(example[0])
  assert.equal(read.id, card.id)
  assert.equal((await exec(read)).status, 'doing')
  assert.match(note, /block\(id, reason\)/u)
  assert.match(note, /message:next/u)
  assert.match(note, /submit\(id, summary, evidence\)/u)
  assert.match(note, /original issuer/u)
  emit('turn/end', { turn:1, reason:{ kind:'completed' } })
  await rt.board.settled()
  assert.equal((await exec(read)).status, 'doing')
  assert.deepEqual((await exec(read)).deliveries, [])
  const chat = msg('你好', 'unrelated')
  begin(chat, 2)
  const other = await admit('local-acp-agent-minimax1', chat)
  assert.ok(other.includes('task_board follow-up') && other.includes(card.id))
  assert.ok(!other.includes('Your Bot registered') && !other.includes('调查并给出结论'))
})

test('submit reports the measured summary limit without exposing or truncating a draft', async t => {
  const { rt, ctx, agent, begin, admit } = await team(t)
  const input = msg('调查并给出结论', 'long-summary')
  begin(input)
  const receipt = await admit('local-acp-agent-minimax1', input)
  const [card] = await rt.board.store.list({ user:true })
  const tool = ctx.registeredTools.get('task_board')
  const submit = summary => tool.execute({ action:'submit', id:card.id, summary, evidence:['message:next'] }, { agent })
  const draft = '机密'.repeat(2999) + '🔍'
  assert.equal(draft.length, 6000)
  for (const n of [7675, 7432, 7168, 6001]) {
    await assert.rejects(submit(draft + '文'.repeat(n - draft.length)), err =>
      err.message.includes(String(n)) && err.message.includes('6000') &&
      err.message.includes('summary') && !err.message.includes('机密'))
  }
  await assert.rejects(submit('   '), /summary/iu)
  const unchanged = await rt.board.store.get({ user:true }, card.id)
  assert.equal(unchanged.status, 'doing')
  assert.equal(unchanged.proposal, undefined)
  assert.deepEqual(unchanged.deliveries, [])
  assert.match(receipt, /6000/u)
  assert.equal(JSON.parse(await submit(draft)).awaitingConclusion, true)
  assert.equal((await rt.board.store.get({ user:true }, card.id)).proposal.summary, draft)
})

test('chat accepts only a unique live quote of the latest conclusion, after successful transmission', async t => {
  const { rt, agent, ctx, emit, begin, admit } = await team(t)
  const input = msg('调查并给出结论')
  begin(input)
  await admit(routes[1], input)
  const [card] = await rt.board.store.list({ user: true })
  const tool = ctx.registeredTools.get('task_board')
  const execute = args => tool.execute({ ...args, id: card.id }, { agent })
  const status = async () => (await rt.board.store.get({ user: true }, card.id)).status
  const events = []
  const service = { observeSession: async () => ({ events }) }
  const get = rt.ctx.get
  rt.ctx.get = name => name === 'sessionQuery' ? service : get(name)
  const summary = 'No divergence found. '.repeat(14).trim()
  const answer = (id, text) => ({ type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', id, content: [{ type: 'text', text }] } } })
  await assert.rejects(execute({ action: 'submit', summary, evidence: ['message:missing'] }), /evidence|evidenc|证据/iu)
  const pending = JSON.parse(await execute({ action: 'submit', summary, evidence: ['message:next'] }))
  assert.equal(pending.status, 'doing')
  assert.equal(pending.awaitingConclusion, true)
  const actual = answer('answer-id', summary)
  events.push(actual)
  emit(actual.type, actual.data)
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await rt.board.settled()
  assert.equal(await status(), 'review')
  const send = (text, f = async () => true, id = 'r' + Math.random()) =>
    rt.board.transmit({ source: 'user', botId: 'lead', sessionId: 's', inputId: id, text }, f)
  const line = '> ' + summary.slice(0, 200) + '…\n\n可以了'
  await send('可以了')
  await send('> unrelated reply\n\n通过')
  await send('> ' + summary.slice(0, 200) + '…\n\n如果通过呢？')
  events.push(answer('same-prefix', summary + ' Extra'))
  await send(line)
  assert.equal(await status(), 'review')
  events.pop()
  await assert.rejects(send(line, async () => { throw new Error('offline') }))
  assert.equal(await status(), 'review')
  await send(line)
  assert.equal(await status(), 'done')
  assert.equal((await rt.board.store.list({ user: true })).length, 1)
})

test('an undelivered or stale approval and a replayed user/message never sign a newer delivery', async t => {
  const { rt, begin, admit } = await team(t)
  const owner = { botId: 'lead' }, human = { user: true }, board = rt.board.store
  const { id } = await board.offer({ botId: 'lead', source: 'user', inputId: 't', sessionId: 's', title: 'Build' })
  await board.act(owner, { id, action: 'register' })
  await board.act(owner, { id, action: 'start' })
  const first = await board.act(owner, { id, action: 'submit', summary: 'First', evidence: ['message:m1'] })
  const text = id + ' 验收通过'
  const approve = (inputId, fn) => rt.board.transmit({ source: 'user', sessionId: 's', inputId, botId: 'lead', text }, fn)
  await approve('queued', async () => {
    const change = await board.act(human, { id, action: 'rework', deliveryId: first.deliveries[0].id, reason: 'Rebuild' })
    await board.complete(id, change.command.id, { inputId: 'again' })
    await board.act(owner, { id, action: 'start' })
    await board.act(owner, { id, action: 'submit', summary: 'Second', evidence: ['message:m2'] })
    return true
  })
  const reply = msg(text, 'queued')
  begin(reply)
  await admit('direct-api', reply)
  assert.equal((await board.get(human, id)).status, 'review')
  assert.equal((await board.list(human)).length, 1)
  await approve('new', async () => true)
  assert.equal((await board.get(human, id)).status, 'done')
})

test('one controlled task blocks its next native request, keeps other inputs, and checks continuations', async t => {
  const { rt, agent, ctx, begin, admit, emit } = await team(t)
  const request = msg('修复登录故障')
  begin(request, 31)
  const first = await admit('local-codex-cli', request)
  const user = { user: true }, { store } = rt.board
  const [card] = await store.list(user)
  const blocked = () => ctx.guards.some(fn => fn({ agent, name: 'write' }))
  assert.equal(blocked(), false)
  await assert.rejects(admit('local-unverified', request), /接入端/u)
  assert.match(await admit('local-codex-cli', request), new RegExp(card.id))
  const control = await store.act(user, { id: card.id, action: 'pause' })
  assert.equal(blocked(), true)
  await assert.rejects(admit('local-codex-cli', request), /暂停|确认/u)
  assert.equal((await store.get(user, card.id)).control.id, control.control.id)
  const tool = ctx.registeredTools.get('task_board')
  await tool.execute({ id: card.id, action: 'checkpoint', controlId: control.control.id, reason: 'Saved local patch' }, { agent })
  assert.equal(blocked(), true)
  emit('turn/end', { turn: 31, reason: { kind: 'yielded' } })
  const other = msg('撰写项目说明', 'other')
  begin(other, 32)
  assert.notEqual(await admit('local-antigravity', other), first)
  assert.equal(blocked(), false)
  emit('turn/end', { turn: 32, reason: { kind: 'completed' } })
  const controlMessage = { ...msg('resume original', 'old'), source: { kind: 'dsbot-continuation', version: 1, originTurn: 31 } }
  begin(controlMessage, 33)
  await assert.rejects(rt.board.beforeLocal({ sessionId: 's', provider: 'local-codex-cli',
    messages: [request, other, controlMessage], nativeDelivery: { admittedIds: [controlMessage.id] } }), /暂停|确认/u)
  await store.act(user, { id: card.id, action: 'unpause' })
  assert.match(await admit('local-codex-cli', controlMessage), new RegExp(card.id))
  assert.equal((await store.get(user, card.id)).runs.length, 1)
  assert.equal((await store.list(user)).length, 2)
})

test('a continuation or answer does not re-admit a historical task, even without an admittedIds array', async t => {
  const { rt, agent, begin, admit, emit } = await team(t)
  const input = msg('修复旧任务', 'first')
  begin(input, 1)
  await admit(routes[0],input)
  emit('turn/end', { turn: 1 })
  for (const source of [{ kind: 'dsbot-continuation', version: 1, originTurn: 15 }, { kind: 'user-question-reply' }, { kind: 'schedule' }]) {
    const control = { ...msg('continue', 'ctl'), source }
    begin(control, 45)
    const receipt = await rt.board.beforeModel(agent, { sessionId: 's', provider: routes[0], messages: [input,control] })
    assert.equal(receipt, '')
    emit('turn/end', { turn: 45 })
  }
  assert.equal((await rt.board.store.list({ user: true })).length, 1)
})

test('an explicit addition without an earlier open goal still needs registration and rejoins on later additions', async t => {
  const { rt, agent, begin, admit, emit } = await team(t)
  const input = msg('请在这次更新中优化交互卡顿', 'p')
  begin(input)
  const note = await admit('local-antigravity', input)
  assert.match(note, /T-/u)
  emit('turn/end',{ turn: 1 })
  const extra = msg('补充要求，也要优化输入法', 'p2')
  begin(extra,2)
  assert.equal(await admit('local-antigravity',extra),note)
  const rows = await rt.board.store.list({ user: true })
  assert.equal(rows.length,1)
  assert.equal(rows[0].additions.length,1)
  emit('turn/end',{ turn: 2 })
  const ref = msg('T-ffffffffffff 继续优化', 'p3')
  begin(ref,3)
  await assert.rejects(rt.board.beforeModel(agent,{ provider: 'local-codex-cli', sessionId:'s',messages:[ref] }),/任务编号/u)
})

test('existing records require bot confirmation at a natural wake, stay deduplicated, and honor current membership', async t => {
  const { rt, agent, ctx, begin, admit } = await team(t)
  const room = { id: 'g', members: ['lead','peer'], tasks: {
    live: { id: 'live', status: 'blocked', botId: 'lead', goal: 'Review build' },
    other: { id: 'other', status: 'active', botId: 'peer', goal: 'Other goal' },
    closed: { id: 'closed', status: 'done', botId: 'lead', goal: 'Already closed' },
  }, todos: [{ id: 't1', text: 'Smoke', createdBy: 'lead' }] }
  rt.state.rooms.g = room
  rt.roomOf = id => id === 'g' ? room : undefined
  rt.activeRoomOf = () => ({ roomId: 'g' })
  rt.groupLine = async (g, seq) => g === 'g' && seq === 15 ? { who: 'User', seq, text: '@A 复核构建' } : undefined
  const tool = ctx.registeredTools.get('task_board')
  const exec = async args => JSON.parse(await tool.execute(args, { agent }))
  const wake = { ...msg('Hi'), source: { kind: 'bot', role: 'room', roomId: 'g', exchangeId: 'wake' } }
  begin(wake)
  const note = await admit('local-antigravity', wake)
  assert.match(note, /backlog/u)
  assert.equal((await rt.board.store.list({ user: true })).length,0)
  const prior = await exec({ action:'backlog' })
  assert.ok(prior.some(x => x.id === 'live'))
  assert.ok(prior.every(x => !['closed','other'].includes(x.id)))
  const spec = { action:'backfill', record_kind:'group_task', record_id:'live', room_seq:15 }
  await assert.rejects(exec(spec))
  await assert.rejects(exec({ ...spec, confirmed:true, room_seq:17 }))
  await assert.rejects(exec({ ...spec, confirmed:true, record_id:'other' }))
  const receipt = await exec({ ...spec, confirmed:true })
  assert.equal(receipt.status,'doing')
  assert.equal((await exec({ ...spec, confirmed:true })).id,receipt.id)
  assert.equal((await exec({ action:'backlog' })).some(x=> x.id==='live'),false)
  const same = await exec({ action:'link', id:receipt.id, record_kind:'group_todo',record_id:'t1' })
  assert.equal(same.id,receipt.id)
  const detail = () => rt.board.handle('board-detail', { id:receipt.id }, () => { throw Error('no wake') })
  const current = await detail()
  assert.equal(current.card.links.length,2)
  assert.equal(current.card.links[1].title,'Smoke')
  assert.equal(current.origin.available,true)
  assert.equal((await rt.board.store.list({ user:true })).length,1)
  room.members=['peer']
  await assert.rejects(exec({ action:'get',id:receipt.id }))
  const after = await detail()
  assert.ok(after.card.links.every(ref=>ref.available===false && !ref.title))
  assert.equal(after.origin.available,false)
})

test('a background job can share one source with its parent, schedules link only on demand', async t => {
  const { rt, agent, ctx, begin, admit } = await team(t)
  const input = msg('核查发布结果')
  begin(input)
  await admit('local-acp-agent-zcode1',input)
  const task = { id:'bg', title:'Verify', status:'running', sessionId:'work', from:agent.id }
  rt.botOf('lead').tasks = [task]
  rt.botOf('peer').tasks = [{ id:'not-mine',status:'running',title:'Private' }]
  let reads = 0
  rt.boardSchedule = async (id, who) => {
    reads++
    return who.botId === 'lead' && id === 'timer' ? { id, title:'Weekly', status:'active' } : undefined
  }
  const tool = ctx.registeredTools.get('task_board')
  const exec = async args => JSON.parse(await tool.execute(args, { agent }))
  const [row] = await exec({ action:'list' })
  await rt.board.attach(agent.id, 'background',task.id)
  await rt.board.attach(agent.id, 'background',task.id)
  await assert.rejects(exec({ action:'link', id:row.id, record_kind:'background', record_id:'not-mine' }))
  assert.equal(reads,0)
  await exec({ action:'link', id:row.id, record_kind:'schedule', record_id:'timer' })
  const detail = await exec({ id:row.id, action:'get' })
  assert.deepEqual(detail.links.map(x=>x.kind),['background','schedule'])
  assert.equal(detail.links[1].title,'Weekly')
  await assert.rejects(exec({action:'backfill', confirmed:true, record_kind:'schedule',record_id:'timer'}))
  assert.equal((await exec({ action:'list' })).length,1)
})

test('a queued group return and a later reminder match only the original card and issuer across restart', async t => {
  const { rt, agent, begin, emit, admit } = await team(t)
  const room = { id:'r', members:['lead','peer'] }
  rt.state.rooms.r=room
  rt.roomOf = id => id === room.id ? room : undefined
  rt.activeRoomOf = () => ({ roomId:room.id })
  const user = { user:true }, owner = { botId:'lead',roomId:room.id }
  const host = rt.board
  const lines = (text,seq,botId) => [{ record: { seq, text, who:botId?'B':'User', botId }, mentioned:[rt.botOf('lead')] }]
  const inbox = (refs,id) => ({ ...msg('Group transcript',id), source:{kind:'bot',role:'room',roomId:room.id,boardRefs:refs,exchangeId:id} })
  const source = lines('@A 修复登录',3)
  host.roomLine(room,source[0].record,source[0].mentioned)
  await host.settled()
  const [ticket] = await host.store.list(user)
  assert.equal(ticket.status,'pending')
  const refs = await host.roomInputs(room,'lead',source)
  const input = inbox(refs,'first')
  begin(input)
  await admit(routes[1],input)
  emit('turn/end',{turn:1})
  const { id } = ticket
  const submitted = await host.store.act(owner, { id, action:'submit',summary:'Fixed',evidence:['message:5'] })
  let sent
  const send=async row=>{sent=row;return {ok:true}}
  await host.handle('board-action',{action:'rework',id,confirmed:true,deliveryId:submitted.deliveries[0].id,reason:'Retry on Edge'},send)
  assert.equal(sent.sessionId,room.id)
  const sentText=sent.text
  await host.handle('board-action',{action:'remind',id,confirmed:true,reason:'Follow up'},send)
  const overtaking = sent.text
  const next = await team(t, rt.home)
  next.rt.roomOf=rt.roomOf
  next.rt.activeRoomOf=rt.activeRoomOf
  next.rt.state.rooms.r=room
  const restored=next.rt.board
  const replay = await restored.roomInputs(room,'lead',lines(sentText,6,'peer'))
  assert.equal(replay.length,0)
  const actual = await restored.roomInputs(room,'lead',lines(sentText,7))
  assert.equal(actual.length,1)
  const also = await restored.roomInputs(room,'lead',lines(overtaking,8))
  const returned=inbox([...actual,...also],'second')
  next.begin(returned,2)
  assert.match(await next.admit(routes[1],returned),new RegExp(id))
  next.emit('turn/end',{turn:2})
  const after=await restored.store.get(user,id)
  assert.equal(after.status,'doing')
  assert.equal(after.deliveries[0].reason,'Retry on Edge')
  await restored.handle('board-action',{action:'remind',id,confirmed:true,reason:'Progress?'},send)
  const reminder=inbox(await restored.roomInputs(room,'lead',lines(sent.text,9)),'third')
  next.begin(reminder,3)
  assert.match(await next.admit(routes[1],reminder),new RegExp(id))
  assert.equal((await restored.store.list(user)).length,1)
  assert.equal((await restored.store.get(user,id)).runs.length,2)
  assert.equal(agent.id,'s')
})

test('a formal peer handoff retains its background reference, and relay instructions never upgrade questions', async t => {
  const { rt, begin, admit, emit } = await team(t)
  const background = { id:'bt1', title:'Review', exchangeId:'q1', sessionId:'s', status:'running', origin:'bot-handoff' }
  rt.botOf('lead').tasks = [background]
  rt.taskOwners = new Map([['s',{ botId:'lead', taskId:'bt1' }]])
  const base = { botId:'lead', issuerId:'peer', sessionId:'s', source:'bot',role:'request' }
  await rt.board.transmit({ ...base, inputId:'q1', assignment:true, text:'Independent check' }, async ()=>'sent')
  const format = (id, text) => ({ ...msg('[You must return the result.]\n'+text,id),
    source:{ kind:'bot', role:'request', form:'relay', senderSessionId:'peer', exchangeId:id } })
  const incoming = format('q1','Independent check')
  begin(incoming)
  await admit('local-codex-cli',incoming)
  const [ticket]=await rt.board.store.list({user:true})
  assert.deepEqual(ticket.links,[{ kind:'background', id:'bt1' }])
  emit('turn/end',{turn:1})
  rt.taskOwners.clear()
  const question = format('q2','请问怎么复核这项任务？')
  begin(question,2)
  await admit('local-codex-cli',question)
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

test('a malformed background message cannot reuse another card as its execution authority', async t => {
  const { rt, begin, admit } = await team(t)
  rt.taskOwners = new Map([['s',{botId:'lead', taskId:'bg'}]])
  rt.botOf('lead').tasks=[{id:'bg',sessionId:'s',status:'running'}]
  const owner = { botId:'lead' }
  const ticket = await rt.board.store.offer({ ...owner, sessionId:'s',source:'user',inputId:'m',title:'A' })
  await rt.board.store.act(owner,{id:ticket.id,action:'register'})
  await rt.board.store.act(owner,{id:ticket.id,action:'start'})
  await rt.board.store.act(owner,{id:ticket.id,action:'link',ref:{kind:'background',id:'bg'}})
  await rt.board.store.act({ user:true },{id:ticket.id,action:'pause'})
  const task={ ...msg('Continue background work','bg-in'),source:{kind:'bot', role:'task',taskId:'bg'} }
  begin(task)
  await assert.rejects(admit('local-codex-cli',task),/暂停|确认/u)
})

test('one transport has an auditable pending entry per independent goal, all registered before work', async t => {
  const { rt, agent, ctx, begin, admit } = await team(t)
  const input = msg('两项独立任务，分别验收：\n1. 修复导出故障\n2. 编写用户手册','multi')
  const offer = { botId:'lead', sessionId:'s', source:'user', inputId:'multi', text:input.content[0].text }
  let sent = 0
  await rt.board.transmit(offer, async () => { sent++; return { ok:true } })
  const rows = () => rt.board.store.list({ user:true })
  assert.equal(sent, 1)
  const active = await rows()
  assert.deepEqual(active.map(x => x.status), ['pending','pending'])
  assert.deepEqual(active.map(x => x.goalKey), ['primary','goal:2'])
  const tool = ctx.registeredTools.get('task_board')
  const prior = tool.execute
  const calls = []
  tool.execute = async (args, actor) => {
    assert.equal(actor.agent, agent)
    calls.push([args.action, args.id])
    return prior(args, actor)
  }
  begin(input)
  const context = await admit('local-antigravity',input)
  assert.deepEqual(calls, active.flatMap(x => [['get',x.id],['register',x.id]]))
  for (const card of await rows()) {
    assert.equal(card.runs.length, 1)
    assert.equal(card.status,'doing')
    assert.equal(card.messageId, input.id)
    assert.ok(context.includes(card.id))
    assert.ok(context.includes(JSON.stringify({ action:'get', id:card.id })))
  }
  begin(input,2)
  await assert.rejects(admit('local-codex-cli',input), /replay/)
  assert.equal((await rows()).length,2)
  assert.deepEqual((await rows()).map(x => x.runs.length),[1,1])
})

test('a write failure while recording a transport failure never masks refusal or queues a replay', async t => {
  const { rt } = await team(t)
  const offer = { botId:'lead', sessionId:'s', source:'user', inputId:'decline', text:'修复登录错误' }
  t.mock.method(rt.board.store, 'delivery', async () => { throw new Error('read-only disk') })
  let sends = 0
  await assert.rejects(rt.board.transmit(offer, async () => { sends++; throw new Error('declined by receiver') }),
    { code:'BOARD_DELIVERY_REFUSED', message:'declined by receiver' })
  assert.equal(sends, 1)
  const [warning] = rt.board.warnings.values()
  assert.equal(warning?.botId, 'lead')
  assert.equal(warning?.reason, 'read-only disk')
  for (const value of [true, false, { ok:true }]) {
    const sent = await rt.board.transmit({ ...offer, inputId:'again-' + sends }, async () => { sends++; return value })
    assert.equal(sent, value)
  }
  assert.equal(sends, 4)
  assert.equal(rt.board.warnings.size, 1)
})

test('negative transport acknowledgements end the pending ticket and do not resend', async t => {
  const { rt } = await team(t)
  const offer = { botId:'lead', sessionId:'s', source:'user', text:'修复登录错误' }
  for (const [inputId, value] of [['no',false],['error',{ok:false,error:{message:'rejected'}}],['busy',{accepted:false}]]) {
    let attempts = 0
    await rt.board.transmit({ ...offer, inputId }, async () => { attempts++; return value })
    const [ticket] = await rt.board.store.list({ user:true }, { filter:c => c.inputId === inputId })
    assert.equal(ticket.status, 'ended')
    assert.equal(ticket.delivery, 'failed')
    assert.ok(ticket.reason)
    assert.equal(attempts,1)
  }
})

test('only a failed admitted execution is marked blocked, unrelated turns and continuations do not overwrite it', async t => {
  const { rt,begin,emit,admit } = await team(t)
  const rows=()=>rt.board.store.list({user:true})
  const input=msg('修复入口', 'to-fail')
  begin(input,1)
  await admit('direct-api',input)
  emit('turn/end',{turn:1,reason:{kind:'error',error:{message:'example should remain private'}}})
  await rt.board.settled()
  const [card]=await rows()
  assert.equal(card.status,'blocked')
  assert.ok(card.reason && !card.reason.includes('example'))
  const another=msg('整理文档', 'other')
  begin(another,2)
  await admit('local-codex-cli',another)
  emit('turn/end',{turn:2,reason:{kind:'yielded'}})
  await rt.board.settled()
  assert.deepEqual((await rows()).map(c=>c.status),['blocked','doing'])
  begin(another,3)
  await assert.rejects(admit('local-codex-cli',another), /replay/)
  emit('turn/end',{turn:3,reason:{kind:'error'}})
  await rt.board.settled()
  assert.equal((await rows())[1].status,'doing')
})

test('file evidence rechecks its exact delivery, workspace, identity and permissions on every inspection', async t => {
  const {rt,agent,home,ctx,begin,admit}=await team(t)
  const input=msg('编写验收清单', 'file')
  const tool=ctx.registeredTools.get('task_board')
  const execute = args => tool.execute(args,{agent})
  rt.sessionFolder = session => session?.id === 's' ? home : undefined
  rt.allowedBoardFile = async (_file, id) => id === 'lead'
  const file=join(home,'report.txt')
  await writeFile(file,'first')
  begin(input)
  await admit('local-codex-cli',input)
  const [card]=await rt.board.store.list({user:true})
  const submit = path => execute({ action:'submit', id:card.id, summary:'Report ready', evidence:['file:'+path] })
  for (const path of ['../other.txt','absent.txt','report.txt:alternate','//not-local/share.txt']) {
    await assert.rejects(submit(path),/evidence/i)
  }
  const submitted=JSON.parse(await submit('report.txt'))
  const info={id:card.id,ref:'report.txt',kind:'file',deliveryId:submitted.deliveryId}
  const check = (delta={})=>rt.board.handle('board-evidence',{...info,...delta})
  const original=await check()
  assert.equal(original.available,true)
  assert.equal(original.changed,false)
  assert.equal(original.bytes,5)
  assert.equal(original.path,file)
  assert.equal(original.content,undefined)
  await assert.rejects(check({deliveryId:'wrong'}))
  await assert.rejects(check({ref:'unrelated.txt'}))
  await writeFile(file,'new edition')
  const updated=await check()
  assert.equal(updated.changed,true)
  assert.equal(updated.bytes,11)
  assert.equal(updated.original.bytes,5)
  rt.allowedBoardFile=async()=>false
  assert.deepEqual(await check(),{available:false})
  rt.allowedBoardFile=async()=>true
  rt.selfOf = () => 'peer'
  assert.deepEqual(await check(),{available:false})
  rt.selfOf = () => 'lead'
  await rm(file)
  assert.deepEqual(await check(),{available:false})
})

async function interruptedCard(t, kind, reason, options = {}) {
  const { rt, agent, begin, admit, emit } = await team(t)
  const who = { user: true }
  const { store } = rt.board
  const original = msg('修复入口并提供核验结果', 'old')
  let id
  if (kind === 'peer') {
    original.source = { kind:'bot', form:'relay', role:'request', senderSessionId:'peer', exchangeId:'old' }
  } else if (kind === 'room') {
    rt.roomOf = roomId => ({ roomId, members:['lead','peer'] })
    rt.activeRoomOf = () => ({ roomId:'room' })
    const sent = await store.offer({ source:'room', botId:'lead', issuerId:'peer', roomId:'room', title:'Fix',
      inputId:'line-1', sessionId:'s' })
    id = sent.id
    original.source = { kind:'bot', form:'relay', role:'room', roomId:'room', boardRefs:[id], exchangeId:'room-1' }
  }
  begin(original, 7)
  await admit(routes[0], original)
  const [card] = await store.list(who)
  assert.ok(card?.registeredAt)
  assert.equal(card.runs.length, 1)
  if (options.block) await store.act({ botId:'lead' }, { id:card.id, action:'block', reason:'Awaiting the user' })
  if (options.pause) await store.act(who, { id:card.id, action:'pause' })
  if (options.submit) await store.act({ botId:'lead' }, { id:card.id, action:'submit', summary:'Done', evidence:['message:file'] })
  emit('turn/end', { turn:7, reason })
  await rt.board.settled()
  const log = [
    { type:'turn/start', data:{ turn:7 } },
    { type:'user/message', data:original },
    { type:'turn/end', data:{ turn:7, reason } },
    { type:'turn/start', data:{ turn:8 } },
  ]
  agent.session.snapshotEvents = () => log
  const next = { ...msg('Resume', 'restart'), source:kind === 'human'
    ? { kind:'bot', form:'relay', role:'resume', resumed:true, exchangeId:'resume:s:7', audience:'user' }
    : { ...original.source, resumed:true, ...(kind === 'room' ? { exchangeId:'room-2' } : {}) } }
  const accept = (input = next, turn = 8) => {
    begin(input, turn)
    return admit('direct-api', input)
  }
  return { card, next, original, accept, log, rt, emit, admit, read:() => store.get(who,card.id) }
}

const disposal = { kind:'aborted', reason:{ kind:'disposed' } }
for (const kind of ['peer','human','room']) test('board restart: one verified ' + kind + ' recovery keeps registration, control and failure tracking', async t => {
  const { card, next, accept, rt, emit, read, admit } = await interruptedCard(t,kind,disposal)
  assert.equal((await read()).status, 'blocked')
  assert.ok((await accept()).includes(card.id))
  const resumed = await read()
  assert.equal(resumed.status,'doing')
  assert.equal(resumed.runs.length,1)
  assert.equal(resumed.events.filter(e => e.action === 'register').length,1)
  assert.equal(resumed.runs[0].recovery.turn,8)
  assert.ok((await admit('direct-api',next)).includes(card.id))
  emit('turn/end',{ turn:8, reason:{ kind:'error' } })
  await rt.board.settled()
  assert.equal((await read()).status, 'blocked')
  await assert.rejects(accept({ ...next, id:'duplicate' }, 9), /replay|已恢复/i)
  assert.equal((await read()).runs[0].recovery.turn,8)
})

for (const variant of ['ordinary','manual-stop','error','unverified','wrong-message','wrong-sender','prior-block','pause','submitted']) {
  test('board restart: no automatic replay for ' + variant, async t => {
    const reason = variant === 'manual-stop' ? { kind:'aborted', reason:{ kind:'user' } } : variant === 'error' ? { kind:'error' } : disposal
    const { next, accept, read, log, rt } = await interruptedCard(t, 'peer', reason,
      { block:variant === 'prior-block', pause:variant === 'pause', submit:variant === 'submitted' })
    if (variant === 'ordinary') delete next.source.resumed
    if (variant === 'unverified') log.splice(2,1)
    if (variant === 'wrong-message') log[1].data = { ...log[1].data, id:'other' }
    if (variant === 'wrong-sender') next.source.senderSessionId = 'unknown'
    const previous = await read()
    await assert.rejects(accept(), /Task board/)
    assert.deepEqual(await read(), previous)
    assert.equal((await rt.board.store.list({user:true})).length,1)
  })
}

// 直接读取原生客户端看到的 tools/list。字段说明会被压缩，关键参数须在顶层保留。
for (const mode of ['compactDescriptions', 'compactSchemas']) {
  test(mode + ' preserves task and review arguments in the native tool catalogue', async t => {
    const { rt } = await team(t)
    const task = rt.teamTools.find(x => x.name === 'task_board')
    const extras = Array.from({ length: 34 }, (_, i) => ({
      name: 'fixture' + i, description: 'extra '.repeat(50),
      parameters: { type:'object', properties: { value:{ type:'string', description:'extra' } } },
    }))
    const tools = () => [...extras, task]
    const server = new LoopbackMcp(tools, assert.fail, () => {}, { [mode]:true })
    t.after(() => server.close())
    const list = () => server.answer({ id:1, method:'tools/list' }).result.tools
    const catalog = list()
    const entry = catalog[0]
    assert.equal(entry.name, 'task_board')
    assert.deepEqual(Object.keys(entry.inputSchema.properties), Object.keys(task.parameters.properties))
    assert.equal(entry.inputSchema.properties.deliveryId.type,'string')
    assert.equal(entry.inputSchema.properties.deliveryId.description, undefined)
    assert.match(entry.description, /get\(id\)/u)
    assert.match(entry.description, /submit\(id,summary,evidence\)/u)
    assert.match(entry.description, /accept\/rework\(id,deliveryId\)/u)
    assert.match(entry.description, /step\(index,outcome\)/u)
    assert.match(entry.description, /progress\(id,outcome\)/u)
    assert.match(entry.description, /register.*backfill|backfill.*register/u)
    assert.deepEqual(list(), catalog)
    assert.equal(catalog.length, tools().length)
    assert.match(entry.description, /get\(id\).*returns deliveryId/u)
    extras.push(...Array.from({ length:80 }, (_, i) => ({ ...extras[0], name:'filler' + i })))
    const busy = list()
    assert.equal(busy[0].name, 'task_board')
    assert.match(busy[0].description, /accept\/rework\(id,deliveryId\)/u)
    if (mode === 'compactSchemas') {
      assert.ok(busy.length >= 24 && busy.length < tools().length)
      assert.ok(Buffer.byteLength(JSON.stringify(busy)) <= 19_000)
    } else assert.equal(busy.length, tools().length)
  })
}

test('a nearly full tool list keeps the last fitting tool and both board identifiers', async t => {
  const { rt } = await team(t)
  const task = rt.teamTools.find(x => x.name === 'task_board')
  const tools = [task, ...Array.from({ length:24 }, (_, i) => ({
    name:'extra' + i, parameters:{ type:'object', properties:{ value:{ type:'string', enum:['x'.repeat(550)] } } },
  }))]
  const server = new LoopbackMcp(() => tools, assert.fail, () => {}, { compactSchemas:true })
  t.after(() => server.close())
  const read = () => server.answer({ id:2, method:'tools/list' }).result.tools
  const initial = read()
  assert.equal(initial.length, tools.length)
  const bytes = list => Buffer.byteLength(JSON.stringify(list))
  // 旧版说明占 147 字节，按原预算正好容纳末件工具。新版不许挤掉它。
  const slack = 19_000 - bytes(initial) + Buffer.byteLength(initial[0].description) - 147
  assert.ok(slack > 0)
  tools.at(-1).parameters.properties.value.enum[0] += 'x'.repeat(slack)
  const full = read()
  assert.equal(full.length, tools.length)
  assert.equal(full.at(-1).name, tools.at(-1).name)
  assert.ok(bytes(full) <= 19_000)
  assert.match(full[0].description, /submit\(id,summary,evidence\)/u)
  assert.match(full[0].description, /progress/u)
  assert.match(full[0].description, /accept\/rework\(id,deliveryId\)/u)
  tools.shift()
  assert.ok(!read().some(e => e.name === 'task_board'))
})

async function issuedReview(t) {
  const { rt, ctx, agent, begin, emit, admit } = await team(t)
  const { store } = rt.board
  const owner = { botId: 'peer' }, issuer = { botId: 'lead' }
  const tool = ctx.registeredTools.get('task_board')
  const exec = async args => JSON.parse(await tool.execute(args, { agent }))
  const { id } = await store.offer({ source:'bot', inputId:'private-message', botId:owner.botId,
    issuerId:issuer.botId, sessionId:'private-session', title:'Review one result' })
  await store.act(owner, { action:'register', id })
  await store.admit(owner, { id, inputId:'private-message', runId:'private-run', sessionId:'private-session' })
  const submit = { action:'submit', id, sessionId:'private-session', summary:'Complete', evidence:['message:secret'] }
  const card = await store.act(owner, submit)
  return { rt, agent, begin, emit, admit, store, exec, id, owner, issuer, submit, deliveryId:card.deliveries[0].id }
}

async function receiptReview(t) {
  const fixture = await issuedReview(t)
  fixture.rt.chatOf = id => id === 'peer' ? 'private-session' : 's'
  return fixture
}

function privateReceipt(overrides = {}) {
  return { role:'user', id:'receipt-message', content:[{ type:'text', text:'Result' }],
    source:{ kind:'bot', form:'relay', role:'reply', senderSessionId:'peer', exchangeId:'receipt-exchange',
      replyTo:'private-message', ...overrides } }
}

for (const provider of routes) test('issuer receipt: ' + provider + ' links a live private reply without sending, accepting or exposing the result', async t => {
  const { rt, store, agent, begin, admit, issuer, id, deliveryId, exec } = await receiptReview(t)
  const input = privateReceipt()
  const before = await store.get(issuer,id)
  begin(input)
  const options = { provider, sessionId:agent.id, messages:[input], nativeDelivery:{ admittedIds:[input.id] } }
  const note = await rt.board.beforeModel(agent,options)
  assert.ok(note.includes(JSON.stringify({ action:'get', id })))
  assert.match(note,/issuer review/u)
  assert.doesNotMatch(note,/message:secret|private-session|Complete|Review one result|receipt-exchange/u)
  assert.ok(!note.includes(deliveryId))
  assert.deepEqual(await store.get(issuer,id),before)
  assert.equal((await store.list({ user:true })).length,1)
  assert.equal(await admit(provider,{ role:'assistant', id:'other' }),'')
  await exec({ action:'accept', id, deliveryId })
  assert.equal(await admit(provider,input),'')
})

test('issuer receipt: an old message, a mixed-up reply and any untrusted route have no shortcut', async t => {
  const { rt, agent, store, begin, emit, admit, id, issuer } = await receiptReview(t)
  const provider = 'direct-api'
  const input = privateReceipt()
  assert.equal(await admit(provider,input),'')
  emit('turn/start',{ turn:2 })
  emit('user/message',input,1)
  assert.equal(await admit(provider,input),'')
  let turn = 2
  for (const bad of [
    { replyTo:'other' }, { replyTo:undefined }, { senderSessionId:'other' }, { senderChatSessionId:'old' },
    { roomId:'other' }, { senderRoomId:'other' }, { work:'work' }, { audience:'user' }, { form:'other' },
    { resumed:true }, { retried:true }, { deferred:true }, { abandoned:true }, { role:'stopped' },
    { exchangeId:undefined }, { exchangeId:'private-message' },
  ]) {
    const other = privateReceipt(bad)
    begin(other,++turn)
    assert.ok(!(await admit(provider,other)).includes(id))
  }
  begin(input,++turn)
  assert.equal(await admit('local-unverified',input),'')
  assert.equal(await rt.board.beforeModel(agent,{ sessionId:agent.id, messages:[input], provider,
    nativeDelivery:{ admittedIds:['unrelated'] } }),'')
  assert.equal(await admit(provider,privateReceipt({ replyTo:'other' })),'')
  assert.ok((await admit(provider,input)).includes(id))
  rt.taskOwners = new Map([[agent.id,{ botId:issuer.botId, taskId:'private-job' }]])
  assert.equal(await admit(provider,input),'')
  rt.taskOwners.clear()
  rt.state.canceledDirectReplies = { 'private-message':true }
  assert.equal(await admit(provider,input),'')
  delete rt.state.canceledDirectReplies
  rt.activeRoomOf = () => ({ roomId:'other' })
  assert.equal(await admit(provider,input),'')
  rt.activeRoomOf = () => undefined
  rt.isIsolatedForUnify = bot => bot?.id === 'peer'
  assert.equal(await admit(provider,input),'')
  delete rt.isIsolatedForUnify
  rt.chatOf = bot => bot === 'peer' ? 'replacement' : 's'
  assert.equal(await admit(provider,input),'')
  assert.equal((await store.get(issuer,id)).status,'review')
})

test('issuer receipt: an old reply cannot point to a changed submission or a later turn', async t => {
  const { store, owner, issuer, submit, deliveryId, id, begin, admit, emit } = await receiptReview(t)
  const input = privateReceipt()
  begin(input)
  assert.ok((await admit('direct-api',input)).includes(id))
  emit('turn/end',{ turn:1, reason:{ kind:'completed' } })
  emit('turn/start',{ turn:2 })
  assert.equal(await admit('direct-api',input),'')
  begin(input,3)
  const pending = await store.act(issuer,{ id, action:'rework', deliveryId, reason:'Check files' })
  assert.equal(await admit('direct-api',input),'')
  await store.complete(id, pending.command.id, { inputId:'return' })
  await store.act(owner,{ action:'start', id })
  await store.act(owner,submit)
  begin(input,4)
  assert.equal(await admit('direct-api',input),'')
  assert.equal((await store.get(issuer,id)).status,'review')
})

test('issuer receipt: a matching message cannot choose between two goals or follow an unrelated input', async t => {
  const { store, begin, admit, emit, id, issuer, owner } = await receiptReview(t)
  const input = privateReceipt({ senderChatSessionId:'private-session' })
  begin(input)
  assert.ok((await admit('direct-api',input)).includes(id))
  emit('user/message',privateReceipt({ replyTo:'another' }))
  assert.equal(await admit('direct-api',input),'')
  const other = await store.offer({ source:'bot', inputId:'private-message', botId:owner.botId, goalKey:'other',
    issuerId:issuer.botId, sessionId:'private-session', title:'Another goal' })
  assert.notEqual(other.id,id)
  begin(input,2)
  assert.equal(await admit('direct-api',input),'')
  assert.equal((await store.get(issuer,id)).status,'review')
  assert.equal((await store.get(issuer,other.id)).status,'pending')
})

// 退回要求通过看板发出，派单席必须能区分发送、回执和收到后的新交付。
test('issuer actions: a return reports one dispatch and retains the original card', async t => {
  const { rt, store, id, exec, deliveryId } = await issuedReview(t)
  const sent = []
  rt.deliver = async row => { sent.push(row) }
  const action = { action:'rework', id, deliveryId, reason:'Recheck the release file' }
  const ack = await exec(action)
  assert.equal(sent.length,1)
  assert.equal(sent[0].boardCommand,true)
  assert.equal(ack.id,id)
  assert.equal(ack.status,'ready')
  assert.equal(ack.deliveryId,undefined)
  assert.equal(ack.reworkSent,true)
  assert.equal(ack.receiptSaved,true)
  assert.match(ack.next,/same card/i)
  assert.match(ack.next,/do not.*message_bot/i)
  assert.equal(JSON.stringify(ack).includes(sent[0].exchangeId),false)
  await assert.rejects(exec(action))
  assert.equal(sent.length,1)
  const cards = await store.list({ user:true })
  assert.equal(cards.length,1)
  assert.equal(cards[0].deliveries[0].inputId,sent[0].exchangeId)
})

test('issuer actions: failed write after dispatch cannot invite a second assignment', async t => {
  const { rt, store, exec, id, deliveryId } = await issuedReview(t)
  let sent = 0
  rt.deliver = async () => { sent++ }
  store.complete = async () => { throw new Error('receipt offline') }
  const action = { action:'rework', id, deliveryId, reason:'Check the attachment' }
  const ack = await exec(action)
  assert.equal(sent,1)
  assert.equal(ack.reworkSent,true)
  assert.equal(ack.receiptSaved,false)
  assert.equal(ack.deliveryId,undefined)
  assert.match(ack.next,/verify/i)
  const pending = await exec({ action:'get',id })
  assert.equal(pending.deliveryId,undefined)
  assert.match(pending.dispatchWarning,/verify/i)
  assert.doesNotMatch(JSON.stringify([ack,pending]), /receipt offline|private-message|private-run|private-session|message:secret/)
  await assert.rejects(exec(action))
  assert.equal(sent,1)
})

test('issuer actions: delivery refusal stays an error with no false sent receipt', async t => {
  const { rt, exec, id, deliveryId } = await issuedReview(t)
  rt.deliver = async () => { throw new Error('channel offline') }
  await assert.rejects(exec({ action:'rework', id, deliveryId, reason:'Try again' }),/channel offline/)
  const card = await exec({ action:'get', id })
  assert.equal(card.status,'review')
  assert.equal(card.deliveryId,deliveryId)
  assert.equal(card.dispatchWarning,undefined)
  assert.equal(card.deliveries[0].returnedAt,undefined)
})

async function issuerDependency(t) {
  const { rt, ctx, agent } = await team(t)
  const { store } = rt.board
  const issuer = { botId:'lead' }
  const exec = async args => JSON.parse(await ctx.registeredTools.get('task_board').execute(args,{ agent }))
  const { id } = await store.offer({ source:'user', inputId:'main', botId:'lead', sessionId:'s', title:'Collect evidence' })
  await store.act(issuer,{ action:'register',id })
  await store.admit(issuer,{id, inputId:'main', runId:'parent-run', sessionId:'s'})
  const child = async key => store.offer({ source:'bot',parentId:id,botId:'peer',issuerId:'lead',sessionId:'p',
    inputId:key,title:'Check '+key })
  return { rt, store, exec, id, issuer, child }
}

test('issuer actions: accepting a replacement leaves a stopped required child visible until an explicit waiver', async t => {
  const { rt, store, exec, id, child } = await issuerDependency(t)
  const old = await child('old')
  await rt.board.stopped('peer',['old'],'Superseded by issuer')
  const next = await child('new')
  const worker = { botId:'peer' }
  await store.act(worker,{ action:'register',id:next.id })
  await store.admit(worker,{ id:next.id,inputId:'new',runId:'new-run',sessionId:'p' })
  const work = await store.act(worker,{ action:'submit',id:next.id,summary:'Done',evidence:['message:secret'] })
  await exec({ action:'accept',id:next.id,deliveryId:work.deliveries[0].id })
  const rows = await exec({ action:'list' })
  assert.equal(rows.length,1)
  assert.equal(rows[0].id,id)
  assert.equal(rows[0].status,'doing')
  assert.equal(rows[0].stoppedRequired,1)
  assert.deepEqual(rows[0].progress,{done:1,total:2})
  const card = await exec({ action:'get',id })
  assert.equal(card.stoppedRequired,1)
  assert.match(card.dependencyNote,/waive.*reason/i)
  assert.equal(card.dependencies.find(d => d.id === old.id).required,true)
  assert.doesNotMatch(JSON.stringify(rows),/Check old|Check new|message:secret/)
  const submit = { action:'submit', id, summary:'Done', evidence:['message:result'] }
  await assert.rejects(store.act({botId:'lead'},submit),/required dependency/)
  await assert.rejects(exec({ action:'waive',id:old.id,reason:' ' }))
  await exec({ action:'waive',id:old.id,reason:'New version passed instead' })
  const after = await exec({action:'get',id})
  assert.equal(after.stoppedRequired,undefined)
  assert.equal(after.dependencyNote,undefined)
  assert.equal((await exec({action:'list'}))[0].stoppedRequired,undefined)
  assert.deepEqual(after.progress,{done:1,total:1})
  assert.equal((await exec({action:'get',id:old.id})).status,'ended')
  assert.equal((await store.act({botId:'lead'},submit)).status,'review')
})

test('review contract: list and get identify the exact submission for its issuer without carrying private evidence', async t => {
  const { exec, store, id, owner, deliveryId, rt } = await issuedReview(t)
  const rows = await exec({ action:'list' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].deliveryId, deliveryId)
  const detail = await exec({ action:'get', id })
  assert.equal(detail.deliveryId, deliveryId)
  assert.equal(detail.deliveries.at(-1).id, deliveryId)
  assert.doesNotMatch(JSON.stringify([rows, detail]), /private-message|private-run|private-session|message:secret/)
  assert.equal((await store.list(owner, { compact:true }))[0].deliveryId, undefined)
  rt.activeRoomOf = () => ({ roomId:'another-room' })
  assert.deepEqual(await exec({ action:'list' }), [])
  await assert.rejects(exec({ action:'get', id }), /unavailable/i)
})

test('review contract: missing and stale delivery IDs never impersonate permission failures or approve by default', async t => {
  const { exec, store, id, owner, issuer, deliveryId } = await issuedReview(t)
  for (const action of ['accept','rework']) {
    await assert.rejects(exec({ action, id, summary:'Looks good', reason:'Try again' }), /deliveryId.*get/i)
    await assert.rejects(exec({ action, id, deliveryId:'stale', reason:'Try again' }), /changed.*get/i)
    await assert.rejects(store.act(owner, { action, id, deliveryId }), /Only the issuer/)
  }
  const unchanged = await store.get(issuer, id)
  assert.equal(unchanged.status,'review')
  assert.equal(unchanged.command, undefined)
  assert.ok(!unchanged.deliveries[0].acceptedAt)
  assert.equal((await exec({ action:'accept', id, deliveryId })).status, 'done')
  assert.equal((await exec({ action:'get', id })).deliveryId, undefined)
  await assert.rejects(exec({ action:'accept', id, deliveryId }), /not awaiting review/i)
})

test('review contract: a pending return hides the shortcut and a new delivery invalidates the old review', async t => {
  const { store, exec, id, owner, issuer, submit, deliveryId } = await issuedReview(t)
  const pending = await store.act(issuer, { id, action:'rework', deliveryId, reason:'Check the new files' })
  assert.equal((await exec({ action:'list' }))[0].deliveryId, undefined)
  assert.equal((await exec({ action:'get', id })).deliveryId, undefined)
  await assert.rejects(exec({ action:'accept', id, deliveryId }), /in progress/i)
  await store.complete(id, pending.command.id, { inputId:'return' })
  await store.act(owner, { action:'start', id })
  const next = await store.act(owner, { ...submit, summary:'New files checked', evidence:['message:new'] })
  const current = (await exec({ action:'list' }))[0].deliveryId
  assert.equal(current, next.deliveries[1].id)
  assert.notEqual(current, deliveryId)
  await assert.rejects(exec({ action:'accept', id, deliveryId }), /changed.*get/i)
  assert.equal((await exec({ action:'accept', id, deliveryId:current })).status, 'done')
})

test('review contract: an absent task id names the missing field without guessing from the current run or control id', async t => {
  const { exec, id, deliveryId } = await issuedReview(t)
  for (const action of ['get','submit','step','link','accept','checkpoint']) {
    await assert.rejects(exec({ action, controlId:id, deliveryId }), /task id.*list/i)
    await assert.rejects(exec({ action, id:'  ', deliveryId }), /task id.*list/i)
  }
  assert.equal((await exec({ action:'get', id })).status, 'review')
})

test('a dispatching Bot receives the summary without private execution or schedule data', async t => {
  const {rt,ctx,agent}=await team(t)
  const peer={botId:'peer'}
  const {store}=rt.board
  rt.botOf('peer').tasks=[{ id:'private-job', goal:'Other work in private session' }]
  const { id } = await store.offer({source:'bot',inputId:'secret-input',botId:'peer',issuerId:'lead',
    sessionId:'private-session',title:'Review',links:[{kind:'background',id:'private-job'}] })
  await store.act(peer,{action:'register',id})
  await store.admit(peer,{id,inputId:'secret-input',runId:'internal-run',sessionId:'private-session'})
  await store.act(peer,{ action:'submit',id,sessionId:'private-session',summary:'Approved',evidence:['file:private/results.txt'] })
  const raw=await ctx.registeredTools.get('task_board').execute({ action:'get',id },{agent})
  assert.match(raw,/Approved/)
  assert.doesNotMatch(raw,/internal-run|private-session|private-job|Other work|private\/results/)
  assert.ok(JSON.parse(raw).deliveries[0].id)
})

test('an unresolved control waits without a wake and is scoped to the next ordinary turn of its owner', async t => {
  const {rt,agent,begin,ctx,emit,admit}=await team(t)
  let sent = 0
  rt.deliver = () => { sent++ }
  const input=msg('核查延迟', 'old-control')
  begin(input,15)
  await admit('local-acp-agent-minimax1',input)
  emit('turn/end',{turn:15,reason:{kind:'completed'}})
  const { store }=rt.board
  const [old]=await store.list({user:true})
  const requested=await store.act({user:true},{ action:'cancel', id:old.id })
  const other=await store.offer({source:'user',botId:'peer',inputId:'elsewhere',title:'处理文档'})
  await store.act({botId:'peer'},{ id:other.id, action:'register' })
  const hidden=await store.act({user:true},{id:other.id,action:'pause'})
  assert.ok(requested.control?.id && hidden.control?.id)
  assert.equal(sent,0)
  const next = msg('修复登录', 'next')
  begin(next,16)
  const notice=await admit('local-acp-agent-minimax1',next)
  assert.ok(notice.includes(requested.control.id) && notice.includes(old.id) && notice.includes('checkpoint'))
  assert.ok(!notice.includes(hidden.control.id) && !notice.includes(other.id))
  assert.ok(ctx.guards.every(fn=>!fn({name:'shell',agent})))
  const tool=ctx.registeredTools.get('task_board')
  await tool.execute({ action:'checkpoint', id:old.id, controlId:requested.control.id, reason:'Old work stopped' },{agent})
  const after=await admit('local-acp-agent-minimax1',next)
  assert.ok(!after.includes(requested.control.id))
  assert.equal((await store.get({user:true},old.id)).status,'cancelled')
  assert.equal(sent,0)
})

test('the host isolation policy also protects named seats that are not marked private', async t => {
  const { rt } = await team(t)
  const owner = { botId:'lead' }, issuer = { botId:'peer' }, store = rt.board.store
  const prior = await store.offer({ botId:'lead', issuerId:'peer', source:'bot', sessionId:'s', inputId:'old', title:'Review' })
  rt.isIsolatedForUnify = bot => bot?.id === 'peer'
  assert.equal(await store.get(owner, prior.id), undefined)
  assert.equal(await store.get(issuer, prior.id), undefined)
  await assert.rejects(store.offer({ botId:'lead', issuerId:'peer', source:'bot', sessionId:'s', inputId:'new', title:'Review' }), /issuer/)
  let sends = 0
  const offer = { source:'bot', role:'request', botId:'lead', issuerId:'peer', sessionId:'s', inputId:'peer-to-lead' }
  await rt.board.transmit({ ...offer, text: '收到，谢谢。' }, async () => ++sends)
  assert.equal(sends,1)
  await assert.rejects(rt.board.transmit({ ...offer, text:'Prepare a report', assignment:true }, async () => ++sends), /isolated/i)
  assert.equal(sends,1)
  const personal = await store.offer({ botId:'peer', source:'user', sessionId:'p', inputId:'private', title:'Write a summary' })
  assert.equal((await store.get(issuer, personal.id)).id, personal.id)
  assert.equal(await store.get(owner, personal.id), undefined)
  assert.equal((await store.list({ user:true })).length,2)
})

test('a queued private return stays bound to its earlier operation when reminders overtake it', async t => {
  const { rt, begin, emit, admit } = await team(t)
  const { store, handle } = rt.board
  const original = msg('修复启动异常')
  begin(original)
  await admit(routes[0], original)
  emit('turn/end', { turn: 1 })
  const [ticket] = await store.list({ user: true })
  const { id } = ticket
  const first = await store.act({ botId:'lead' }, { action:'submit', id, summary:'Ready', evidence:['message:1'] })
  const sent = []
  const post = data => handle('board-action', { ...data, id, confirmed:true }, async row => {
    sent.push(msg(row.text, row.requestId))
    return { ok:true }
  })
  await post({ action:'rework', deliveryId:first.deliveries[0].id, reason:'再检查重启' })
  await post({ action:'remind', reason:'进展如何' })
  await post({ action:'remind', reason:'补充进展' })
  const next = await team(t, rt.home)
  for (const [turn,index] of [[2,0],[3,1],[4,2]]) {
    next.begin(sent[index],turn)
    assert.match(await next.admit(routes[1],sent[index]),new RegExp(id))
    next.emit('turn/end',{turn})
  }
  const [after,...others] = await next.rt.board.store.list({ user:true })
  assert.equal(others.length,0)
  assert.equal(after.status,'doing')
  assert.deepEqual(after.runs.map(row=>row.inputId),['rpc',sent[0].source.rpcId])
  next.begin(sent[0],5)
  await assert.rejects(next.admit(routes[1],sent[0]), /replay/i)
})

test('reminder arriving before the original assignment cannot claim it or open the execution gate', async t => {
  const { rt, begin, admit, emit } = await team(t)
  const sent = []
  const send = async row => { sent.push(msg(row.text,row.requestId)); return { ok:true } }
  const ticket = await rt.board.handle('board-dispatch', { botId:'lead', title:'修复显示', criteria:'无闪烁', requestId:'first', confirmed:true }, send)
  await rt.board.handle('board-action',{ id:ticket.id, action:'remind', confirmed:true },send)
  begin(sent[1],1)
  const response=await admit(routes[1],sent[1])
  assert.ok(response?.clarification)
  emit('turn/end',{turn:1})
  assert.equal((await rt.board.store.get({user:true},ticket.id)).status,'pending')
  begin(sent[0],2)
  assert.match(await admit(routes[1],sent[0]),new RegExp(ticket.id))
  assert.equal((await rt.board.store.get({user:true},ticket.id)).status,'doing')
})

test('board preview is already reserved when passed through ordinary transport, even with checklist-like criteria', async t => {
  const { rt } = await team(t)
  const { handle, store, transmit } = rt.board
  const offer=store.offer
  let reservations=0
  store.offer=(...args)=>{reservations++;return offer(...args)}
  const request={botId:'lead',title:'改造登录界面',criteria:'1. 使用绿色\n2. 支持回车\n另一个独立任务：该文字只是一条例子',requestId:'single',confirmed:true}
  const ticket=await handle('board-dispatch',request,row=>transmit({source:'user',botId:'lead',sessionId:'s',inputId:row.requestId,text:row.text},async()=>({ok:true})))
  assert.equal(ticket.delivery,'sent')
  assert.equal(reservations,1)
  assert.equal((await store.list({user:true})).length,1)
})

test('a send receipt write failure on the board never reports rejection or sends twice', async t => {
  const { rt } = await team(t)
  const { handle, store } = rt.board
  let calls=0
  const send=async()=>{calls++;return {ok:true}}
  const req={botId:'lead',title:'调查异常',criteria:'包括结论',requestId:'ok',confirmed:true}
  store.delivery=async()=>{throw new Error('disk full')}
  const ticket=await handle('board-dispatch',req,send)
  assert.ok(ticket.id)
  assert.equal((await handle('board-dispatch',req,send)).id,ticket.id)
  assert.equal(calls,1)
  assert.equal((await handle('board-list',{})).warnings.length,1)
  await assert.rejects(handle('board-dispatch',{...req,requestId:'bad'},async()=>({ok:false,error:{message:'refused by transport'}})),/refused by transport/)
})

for (const reverse of [true, false]) test('a reminder batched with its assignment admits exactly one original task, reminder first=' + reverse, async t => {
  const { rt, begin, emit, agent } = await team(t)
  const sent = []
  const send = async row => { sent.push(msg(row.text,row.requestId)); return { ok:true } }
  const ticket = await rt.board.handle('board-dispatch', { botId:'lead', title:'修复显示', criteria:'无闪烁', requestId:'first', confirmed:true }, send)
  await rt.board.handle('board-action',{ id:ticket.id, action:'remind', confirmed:true },send)
  const original = sent[0].source.rpcId
  const messages = reverse ? [...sent].reverse() : sent
  begin(messages[0],1)
  emit('user/message', messages[1])
  const result = await rt.board.beforeModel(agent, { provider: routes[1], sessionId:agent.id, messages })
  assert.equal(result?.clarification, undefined)
  assert.match(result,new RegExp(ticket.id))
  const after = await rt.board.store.get({user:true},ticket.id)
  assert.equal(after.status,'doing')
  assert.deepEqual(after.runs.map(row => row.inputId),[original])
})

test('replaying a follow-up after restart never retargets a later job', async t => {
  const first = await team(t)
  const extra = msg('补充要求，补测离线运行', 'extra')
  for (const [turn, input] of [[1,msg('修复登录问题','a')],[2,extra]]) {
    first.begin(input, turn)
    await first.admit(routes[1], input)
    first.emit('turn/end', { turn })
  }
  const { store } = first.rt.board
  const user = { user:true }
  const [card] = await store.list(user)
  const stop = await store.act(user, { id:card.id, action:'cancel' })
  await store.act({ botId:'lead' }, { id:card.id, action:'checkpoint', controlId:stop.control.id, reason:'Stopped' })
  const next = await team(t, first.home)
  const fresh = msg('制作用户手册','b')
  next.begin(fresh, 3)
  await next.admit(routes[0],fresh)
  next.emit('turn/end',{ turn:3 })
  next.begin(extra, 4)
  await assert.rejects(next.admit(routes[1],extra), /已结束|replay/)
  const tasks = await next.rt.board.store.list(user)
  assert.deepEqual(tasks.map(x => [x.status,x.additions.length,x.runs.length]), [['cancelled',1,2],['doing',0,1]])
})

test('a repeated group addition remains attached to the original room task', async t => {
  const { rt } = await team(t)
  const room = { id:'r', members:['lead','peer'] }
  rt.state.rooms.r = room
  rt.roomOf = id => id === room.id ? room : undefined
  const { store, roomInputs } = rt.board
  const line = (text,seq) => roomInputs(room, 'lead', [{ record:{ seq,text,who:'User' },mentioned:[rt.botOf('lead')] }])
  const [id] = await line('@A 修复登录',4)
  const [ref] = await line('@A 补充要求，导出报告',5)
  assert.equal(ref.id,id)
  await store.act({ user:true }, { id, action:'cancel' })
  const [other] = await line('@A 发布公告',6)
  const again = await line('@A 补充要求，导出报告',5)
  assert.equal(again[0]?.id,id)
  assert.equal((await store.get({ user:true }, other)).additions.length,0)
  assert.equal((await store.get({ user:true }, id)).additions.length,1)
})

for (const together of [false,true]) test('a constraint cannot claim a queued job before its original message, together=' + together, async t => {
  const { rt, begin, admit, emit, agent } = await team(t)
  const sent = []
  const ticket = await rt.board.handle('board-dispatch', {
    botId:'lead', title:'验证新版本', criteria:'可以安装', requestId:'main', confirmed:true,
  }, async row => { sent.push(msg(row.text,row.requestId)); return { ok:true } })
  const extra = msg('测试时只用本地模型', 'extra')
  const read = () => rt.board.store.get({user:true},ticket.id)
  begin(extra,1)
  if (!together) {
    assert.ok((await admit(routes[1],extra)).clarification)
    const before = await read()
    assert.equal(before.status,'pending')
    assert.equal(before.registeredAt,undefined)
    assert.equal(before.additions.length,1)
    assert.equal(before.runs.length,0)
    emit('turn/end',{turn:1})
    begin(sent[0],2)
  } else emit('user/message',sent[0])
  const accepted = await rt.board.beforeModel(agent, {
    provider:routes[1], sessionId:agent.id, messages:together ? [extra,sent[0]] : [sent[0]],
  })
  assert.match(accepted,new RegExp(ticket.id))
  const card = await read()
  assert.equal(card.status,'doing')
  assert.equal(card.messageId,sent[0].id)
  assert.equal(card.additions[0].text,'测试时只用本地模型')
  assert.deepEqual(card.runs.map(row => row.inputId),[sent[0].source.rpcId, 'extra'])
  assert.equal(card.runs[0].runId,card.runs[1].runId)
  emit('turn/end',{turn:together ? 1 : 2})
  begin(extra,3)
  await assert.rejects(admit(routes[1], extra), /replay/)
})

for (const reverse of [false,true]) test('a group assignment and its constraint share the first receipt, reverse=' + reverse, async t => {
  const { rt,begin,admit } = await team(t)
  const room = { id:'r', members:['lead','peer'] }
  rt.state.rooms.r=room
  rt.roomOf = id => id === room.id ? room : undefined
  rt.activeRoomOf = () => ({ roomId:room.id })
  const record = (text,seq) => ({ record:{ seq,text,who:'User' },mentioned:[rt.botOf('lead')] })
  const refs = await rt.board.roomInputs(room,'lead',[record('@A 修复登录',4),record('@A 测试时只用本地模型',5)])
  assert.equal(refs.length,2)
  const input = { ...msg('Group transcript','group'), source:{kind:'bot',role:'room',roomId:room.id,boardRefs:reverse ? [...refs].reverse() : refs,exchangeId:'group'} }
  begin(input)
  await admit(routes[0],input)
  const [task] = await rt.board.store.list({user:true})
  assert.equal(task.status,'doing')
  assert.deepEqual(task.runs.map(row=>row.inputId),['room:r:4','room:r:5'])
})

test('every queued group follow-up binds to its executing turn across later replays', async t => {
  const { rt, begin, admit, emit } = await team(t)
  const room = { id:'r', members:['lead','peer'] }
  rt.state.rooms.r = room
  rt.roomOf = id => id === room.id ? room : undefined
  rt.activeRoomOf = () => ({ roomId:room.id })
  const record = (text,seq) => ({ record:{ seq,text,who:'User' },mentioned:[rt.botOf('lead')] })
  const accept = async (rows,turn) => {
    const boardRefs = await rt.board.roomInputs(room,'lead',rows)
    const input = { ...msg('Transcript','room'+turn), source:{kind:'bot',role:'room',roomId:room.id,boardRefs} }
    begin(input,turn)
    await admit(routes[0],input)
    emit('turn/end',{turn})
  }
  await accept([record('@A 修复登录',4)],1)
  const a=record('@A 测试时只用离线数据',5), b=record('@A 追加要求，给出报告',6)
  await accept([a,b],2)
  const [card] = await rt.board.store.list({user:true})
  assert.deepEqual(card.runs.map(row=>[row.turn,row.inputId]),[[1,'room:r:4'],[2,'room:r:5'],[2,'room:r:6']])
  await assert.rejects(accept([a],3), /replay/)
})

for (const queued of [false, true]) test('a numbered handoff keeps its owner when delivered ' +
  (queued ? 'from the previous inbox' : 'after preview and restart'), async t => {
  const { home, rt } = await team(t)
  const text = '【#42 终审（排队接当前工作） 部门甲→部门乙：组件 A】\n范围在附件。'
  const request = { botId:'lead', issuerId:'peer', sessionId:'s', source:'bot', role:'request', inputId:'x-42', text }
  const view = api => api.board.store.list({ botId:'peer' })
  let calls = 0
  if (!queued) {
    await rt.board.transmit(request, async () => { calls++; return 'queued' })
    const rows = await view(rt)
    assert.equal(rows.length,1)
    assert.equal(rows[0].status,'pending')
    assert.equal(rows[0].delivery,'sent')
    await rt.board.transmit({ ...request, inputId:'x-43', text:'【#42 终审回执】提交结果见上一条。' }, async () => 'queued')
    assert.equal((await view(rt)).length,1)
  }
  const live = await team(t,home)
  const incoming = {
    ...msg('[Private notice]\n' + text),
    source:{ kind:'bot', role:'request', form:'relay', senderSessionId:'peer', exchangeId:'x-42', independentRequest:true },
  }
  live.begin(incoming)
  const denied = () => live.ctx.guards.some(fn => fn({ name:'write', agent:live.agent }))
  assert.ok(denied())
  for (let i = 0; i < 2; i++) await live.admit('local-acp-agent-zcode1', incoming)
  assert.ok(!denied())
  const rows = await view(live.rt)
  assert.equal(rows.length,1)
  assert.equal(rows[0].status,'doing')
  assert.equal(rows[0].botId,'lead')
  assert.equal(rows[0].issuerId,'peer')
  assert.equal(rows[0].inputId,'x-42')
  assert.equal(rows[0].events.filter(e => e.action === 'register' && e.by === 'lead').length,1)
  assert.equal(rows[0].runs.length,1)
  assert.equal(calls,queued ? 0 : 1)
})

// 模拟完全忽略看板的执行模型。读卡、登记和收尾必须由接单 Bot 的工具作用域完成。
for (const provider of routes) test('required reports: ' + provider + ' checks in and closes even when the model ignores its tools', async t => {
  const { rt, ctx, agent, emit, begin, admit } = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const real = tool.execute, calls = []
  tool.execute = async (args, exec) => {
    assert.equal(exec.agent, agent)
    calls.push(args.action)
    return real(args, exec)
  }
  const input = msg('调查并给出结论','silent')
  begin(input, 21)
  await admit(provider, input)
  await admit(provider, input)
  const user = { user:true }
  const store = rt.board.store
  const [before] = await store.list(user)
  assert.deepEqual(calls,['get','register'])
  assert.equal(before.status,'doing')
  assert.ok(before.runs[0].checkedAt <= before.registeredAt)
  assert.equal(before.reportDue,undefined)
  emit('turn/end',{turn:21,reason:{kind:'completed'}})
  emit('turn/end',{turn:21,reason:{kind:'completed'}})
  await rt.board.settled()
  assert.deepEqual(calls,['get','register','closeout'])
  const after = await store.get(user,before.id)
  assert.equal(after.reportDue,'progress')
  assert.equal(after.runs.length,1)
  assert.equal(after.runs[0].closeout.result,'progress')
  assert.equal(after.status,'doing')
  assert.equal(after.lastProgressAt,before.lastProgressAt)
  assert.equal(after.events.filter(e=>e.action==='report-progress').length,1)
  assert.deepEqual(after.deliveries,[])
  assert.equal((await store.workspace(user,{countsOnly:true})).stats.report,1)
  assert.equal((await store.workspace(user,{})).cards[0].reportDue,'progress')
  const inquiry=msg('你好','next-chat')
  begin(inquiry,22)
  const notice = await admit(provider,inquiry)
  assert.match(notice,/task_board follow-up/)
  assert.ok(notice.includes(after.id) && !notice.includes('调查') && !notice.includes('silent'))
  assert.equal(calls.filter(a=>a==='register').length,1)
  assert.ok(ctx.guards.every(fn=>!fn({agent,name:'read_file'})))
  assert.equal((await store.list(user)).length,1)
  await assert.rejects(real({action:'closeout',id:after.id},{agent}))
  await assert.rejects(real({action:'progress',id:after.id,outcome:'  '},{agent}))
  assert.equal((await store.get(user,before.id)).reportDue,'progress')
  await real({action:'progress',id:after.id,outcome:'已核对输入来源，正等待复测。'},{agent})
  assert.ok(!(await admit(provider,inquiry)).includes(after.id))
  assert.equal((await store.get(user,before.id)).reportDue,undefined)
  assert.equal((await store.get(user,before.id)).status,'doing')
  assert.equal((await store.workspace(user,{countsOnly:true})).stats.report,0)
  emit('turn/end',{turn:22,reason:{kind:'completed'}})
  await rt.board.settled()
  assert.equal(calls.filter(a=>a==='closeout').length,1)
})

test('required reports: reject a mismatched read and fail closed before registration or execution', async t=>{
  const {rt,ctx,agent,begin,admit}=await team(t)
  const tool=ctx.registeredTools.get('task_board'), call=tool.execute
  tool.execute=(args,exec)=>args.action==='get'?JSON.stringify({id:args.id,botId:'peer',status:'pending'}):call(args,exec)
  const task=msg('修复登录','fake-get')
  begin(task)
  await assert.rejects(admit(routes[0],task),/收据/)
  const [pending]=await rt.board.store.list({user:true})
  assert.equal(pending.status,'pending')
  assert.equal(pending.runs.length,0)
  assert.ok(ctx.guards.some(fn=>fn({agent,name:'message_bot'})))
  tool.execute=call
  await admit(routes[0],task)
  assert.equal((await rt.board.store.get({user:true},pending.id)).runs.length,1)
})

test('required reports: a completed checklist needs delivery and cannot be cleared by an edit or empty progress',async t=>{
  const {rt,ctx,agent,emit,begin,admit}=await team(t)
  const input=msg('修复、打包、验收','missing-proof')
  begin(input)
  await admit(routes[1],input)
  const store=rt.board.store
  const [card]=await store.list({user:true})
  const invoke=args=>ctx.registeredTools.get('task_board').execute({ ...args,id:card.id },{agent})
  const read=()=>store.get({user:true},card.id)
  assert.ok(card.steps.length>1)
  for(const [index]of card.steps.entries())await invoke({action:'step',index,outcome:'已完成'+index})
  const saved=await read()
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  assert.equal((await read()).reportDue,'delivery')
  assert.equal((await read()).lastProgressAt,saved.lastProgressAt)
  await store.act({user:true},{id:card.id,action:'edit',notes:'private'})
  await invoke({action:'progress',outcome:'仅更新进度，尚未交付'})
  assert.equal((await read()).reportDue,'delivery')
  const next=msg('你好','new')
  begin(next,2)
  const notice=await admit(routes[1],next)
  assert.ok(notice.includes(card.id)&&!notice.includes('private'))
  await invoke({action:'submit',summary:'结论已确认',evidence:['message:next']})
  assert.notEqual((await read()).status,'review')
  const actual={turn:2,message:{role:'assistant',id:'answer-2',content:[{type:'text',text:'结论已确认'}]}}
  emit('assistant/message',actual)
  emit('turn/end',{turn:2,reason:{kind:'completed'}})
  await rt.board.settled()
  assert.equal((await read()).status,'review')
  assert.equal((await read()).reportDue,undefined)
  assert.equal((await read()).deliveries[0].evidence[0],'message:answer-2')
})

test('conclusion evidence: accept only a complete and unchanged bold first line and verbatim body', async t => {
  const { matchesConclusion } = await import('../src/host/board-evidence.js')
  const summary = '完成 2 项复核\n结论为未通过，计数 11'
  const formatted = '**完成 2 项复核**\n结论为未通过，计数 11'
  assert.equal(matchesConclusion({summary}, formatted),true)
  assert.equal(matchesConclusion({summary}, formatted.replace('\n','\r\n')+'\n证据另附'),true)
  for (const wrong of [
    formatted.replace('未通过','通过'), formatted.replace(' 2 ',' 3 '), formatted+'9',
    formatted.replace('**\n','*\n'), formatted.replace('完成','未完成'), '引用\n'+formatted,
    formatted.replace('**\n','**。 \n'), formatted.replace('未通过','**未通过**'),
  ]) assert.equal(matchesConclusion({summary},wrong),false,wrong)
  const {rt,ctx,agent,emit,begin,admit} = await team(t)
  const input = msg('调查并给出结论','heading')
  begin(input)
  await admit(routes[4],input)
  const [card] = await rt.board.store.list({user:true})
  await ctx.registeredTools.get('task_board').execute({action:'submit',id:card.id,summary,evidence:['message:next']},{agent})
  emit('assistant/message',{turn:1,message:{id:'final-1',role:'assistant',content:[{type:'text',text:formatted+'\n证据另附'}]}})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const post=await rt.board.store.get({user:true},card.id)
  assert.equal(post.status,'review')
  assert.equal(post.reportDue,undefined)
  assert.equal(post.deliveries[0].summary,summary)
  assert.deepEqual(post.deliveries[0].evidence,['message:final-1'])
})

test('conclusion evidence: one scoped recovery at a normal wake needs the original call, receipt, input and final', async t => {
  for(const variant of ['match','earlier-error','earlier-success','pending-error','changed','wrong-input','wrong-turn','wrong-session','failed-call','missing-call','wrong-id','bad-evidence','no-receipt','ambiguous','interrupted','stopped','replaced','missing-history','late-append']){
    const {rt,ctx,agent,home,emit,begin,admit}=await team(t)
    const input=msg('调查并给出结论','prior')
    begin(input,4)
    await admit(routes[4],input)
    const store=rt.board.store
    const [card]=await store.list({user:true})
    const args={action:'submit',id:card.id,summary:'完成 3 项复核\n编号 120 未通过',evidence:['message:next']}
    const receipt=await ctx.registeredTools.get('task_board').execute(args,{agent})
    assert.equal(JSON.parse(receipt).awaitingConclusion,true)
    // 旧版已写入提交意向，未能把带加粗首行的本轮结论绑定到原卡。
    emit('turn/end',{turn:4,reason:{kind:'completed'}})
    await rt.board.settled()
    const before=await store.get({user:true},card.id)
    assert.equal(before.reportDue,'delivery')
    const at=before.proposal.at
    const call={turn:4,name:'task_board',callId:'submit1',arguments:{...args,summary:' '+args.summary+' '}}
    if(variant==='wrong-id')call.arguments.id='T-wrong'
    if(variant==='bad-evidence')call.arguments.evidence=['message:other']
    const result={turn:4,message:{role:'tool',toolCallId:'submit1',isError:variant==='failed-call',content:[{type:'text',text:variant==='no-receipt'?'{}':receipt}]}}
    const answer={turn:4,interrupted:variant==='interrupted',message:{role:'assistant',id:'reply',content:[{type:'text',text:'**完成 3 项复核**\n编号 '+(variant==='changed'?'121':'120')+' 未通过\n说明如下'}]}}
    const events=[
      {type:'turn/start',data:{turn:4},time:at-3},
      {type:'user/message',data:{...input,id:variant==='wrong-input'?'other':input.id},time:at-2},
      {type:'tool/call',data:call,time:at-1},
      {type:'tool/result',data:result,time:at},
      {type:'assistant/message',data:answer,time:at+1},
      {type:'turn/end',data:{turn:variant==='wrong-turn'?5:4,reason:{kind:variant==='stopped'?'aborted':'completed'}},time:at+2},
    ]
    const allowed=variant==='match'||variant==='earlier-error'
    if(['earlier-error','earlier-success','pending-error'].includes(variant)){
      const prior={...call,callId:'first',arguments:{...args,evidence:['file:other']}}
      const failed={...result,message:{...result.message,toolCallId:'first',isError:variant==='earlier-error'}}
      events.splice(2,0,{type:'tool/call',data:prior,time:at-2})
      if(variant!=='pending-error')events.splice(3,0,{type:'tool/result',data:failed,time:at-1})
    }
    if(variant==='ambiguous')events.splice(4,0,{...events[4],data:{...answer,message:{...answer.message,id:'other'}}})
    if(variant==='missing-call')events.splice(2,1)
    if(variant==='wrong-session'){
      const file=join(home,'task-board-v1.json')
      const old=JSON.parse(await readFile(file,'utf8'))
      old.cards[0].proposal.sessionId='p'
      await writeFile(file,JSON.stringify(old))
    }
    if(variant==='replaced')await store.act({botId:'lead'},{...args,sessionId:'s',summary:'新版报告\n没有交付'})
    if(variant==='late-append')await store.extend({botId:'lead'},{id:card.id,inputId:'append',text:'新增要求',messageId:'follow-up'})
    call.arguments=JSON.stringify(call.arguments)
    const next=await team(t,home)
    let reads=0
    next.agent.session.snapshotEvents=()=>{reads++;return variant==='missing-history'?[]:events}
    for(const turn of [5,6]){
      const wake=msg('你好','normal-'+turn)
      next.begin(wake,turn)
      const hint=await next.admit(routes[4],wake)
      if(allowed)assert.ok(!hint.includes(card.id))
      next.emit('turn/end',{turn,reason:{kind:'completed'}})
      await next.rt.board.settled()
    }
    const [after]=await next.rt.board.store.list({user:true})
    assert.equal(after.id,card.id)
    assert.equal(after.deliveries.length,Number(allowed),variant)
    if(allowed){
      assert.equal(after.status,'review')
      assert.equal(after.reportDue,undefined)
      assert.deepEqual(after.deliveries[0].evidence,['message:reply'])
      assert.equal(after.deliveries[0].summary,args.summary)
      assert.equal(after.runs.length,1)
    }
    assert.ok(reads<=1,variant)
  }
})

test('required reports: pending message evidence is not accepted on a mismatched final answer',async t=>{
  const {rt,ctx,agent,emit,begin,admit}=await team(t)
  const input=msg('调查并给出结论','mismatch')
  begin(input)
  await admit(routes[0],input)
  const [card]=await rt.board.store.list({user:true})
  const submit={id:card.id,action:'submit',summary:'必须逐项核实的完整结论',evidence:['message:next']}
  await ctx.registeredTools.get('task_board').execute(submit,{agent})
  emit('assistant/message',{turn:1,message:{id:'wrong',role:'assistant',content:[{type:'text',text:'未核实'}]}})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const post=await rt.board.store.get({user:true},card.id)
  assert.equal(post.reportDue,'delivery')
  assert.equal(post.status,'doing')
  assert.deepEqual(post.deliveries,[])
})

test('required reports: an ordinary partial step, blocking or cancellation are not missing progress',async t=>{
  for(const action of ['step','block','cancel','pause','progress']){
    const {rt,ctx,agent,emit,begin,admit}=await team(t)
    const input=msg('修复、打包、验收','good-'+action)
    begin(input)
    await admit(routes[0],input)
    const [card]=await rt.board.store.list({user:true})
    if(['cancel','pause'].includes(action))await rt.board.store.act({user:true},{id:card.id,action})
    else await ctx.registeredTools.get('task_board').execute({action,id:card.id,index:0,outcome:'已复核',reason:'需等待上游'},{agent})
    emit('turn/end',{turn:1,reason:{kind:'completed'}})
    await rt.board.settled()
    const post=await rt.board.store.get({user:true},card.id)
    assert.equal(post.reportDue,undefined,action)
    assert.deepEqual(post.deliveries,[])
  }
})

test('required reports: next normal wake on an upgraded or failed writer needs the same input and a completed turn', async t => {
  for (const variant of ['ok','failed','wrong-turn','different','error','paused','wrong-session','no-history','late']) {
    const {rt,ctx,home,agent,begin,admit,emit} = await team(t)
    const input = msg('调查并给出结论','original')
    begin(input,7)
    await admit(routes[0],input)
    const [original] = await rt.board.store.list({user:true})
    const start = {type:'turn/start',data:{turn:7}}
    const row = {type:'user/message',data:{...input,id:variant==='different'?'wrong-input':input.id}}
    const end = {type:'turn/end',data:{turn:variant==='wrong-turn'?8:7,reason:{kind:variant==='error'?'error':'completed'}}}
    if (variant==='failed') {
      const tool = ctx.registeredTools.get('task_board'), originalCall=tool.execute
      tool.execute = (args,actor) => {
        if (args.action==='closeout') throw new Error('Closeout write failed')
        return originalCall(args,actor)
      }
      emit(end.type,end.data)
      await rt.board.settled()
      assert.ok([...rt.board.warnings.values()].some(e=>e.reason.includes('Closeout write failed')))
    }
    if (variant==='paused') await rt.board.store.act({user:true},{action:'pause',id:original.id})
    // 模拟从没有检查字段的旧快照升级，后续只能使用本席正常唤醒时已经持有的事件。
    const file=join(home,'task-board-v1.json')
    const old=JSON.parse(await readFile(file,'utf8'))
    const run=old.cards[0].runs[0]
    assert.equal(run.closeout,undefined)
    delete run.checkedAt
    delete run.eventIndex
    if(variant==='wrong-session')run.sessionId='elsewhere'
    await writeFile(file,JSON.stringify(old))
    const next=await team(t,home)
    const log=[start,row,end,{type:'turn/start',data:{turn:10}}]
    let queries=0
    next.agent.session.snapshotEvents=()=>{queries++;return variant==='no-history'?[]:log}
    const inquiry=msg('你好','normal')
    next.begin(inquiry,10)
    if(variant==='late') {
      const newTurn=msg('补充要求：保留导出格式','more')
      newTurn.content[0].text=original.id+' 补充要求：保留导出格式'
      await next.rt.board.store.extend({botId:'lead'},{id:original.id,inputId:'more',text:'保留导出格式',messageId:newTurn.id})
      await next.rt.board.store.admit({botId:'lead'},{id:original.id,inputId:'more',runId:'new',turn:10,sessionId:'s',messageId:newTurn.id})
      await next.rt.board.store.closeout({botId:'lead'},[{id:original.id,sessionId:'s',turn:7,runId:run.runId,messageId:input.id}])
    }
    const notice=await next.admit(routes[0],inquiry)
    await next.admit(routes[0],inquiry)
    const [after]=await next.rt.board.store.list({user:true})
    const due=['ok','failed'].includes(variant)
    assert.equal(notice.includes('task_board follow-up'),due,variant)
    assert.equal(after.id,original.id)
    assert.equal(after.reportDue,due?'progress':undefined,variant)
    assert.equal(after.events.filter(e=>e.action==='report-progress').length,Number(due),variant)
    assert.equal(after.deliveries.length,0)
    assert.ok(queries<=1)
    assert.ok(!after.runs[0].checkedAt)
    if(due) {
      next.emit('turn/end',{turn:10,reason:{kind:'completed'}})
      await next.rt.board.settled()
      next.begin(inquiry,11)
      assert.ok((await next.admit(routes[0],inquiry)).includes(after.id))
      assert.equal(queries,1)
    }
    assert.equal(agent.id,next.agent.id)
  }
})

test('required reports: changing rooms, membership or audience invalidates pending report hints immediately', async t=>{
  const {rt,agent,begin,admit,emit}=await team(t)
  const room={id:'g',members:['lead','peer']}
  let scope='g'
  rt.roomOf = key=>key===room.id?room:undefined
  rt.activeRoomOf=()=>scope?{roomId:scope}:undefined
  const refs=await rt.board.roomInputs(room,'lead',[{record:{seq:8,text:'@A 修复登录',who:'User'},mentioned:[rt.botOf('lead')]}])
  const event=(id,refs=[])=>({...msg('Group transcript',id),source:{kind:'bot',role:'room',roomId:'g',exchangeId:id,boardRefs:refs}})
  const input=event('room-input',refs)
  begin(input,3)
  await admit(routes[0],input)
  emit('turn/end',{turn:3,reason:{kind:'completed'}})
  await rt.board.settled()
  const [card]=await rt.board.store.list({user:true})
  assert.equal(card.reportDue,'progress')
  scope=undefined
  const inquiry=msg('你好','normal')
  begin(inquiry,4)
  assert.ok(!(await admit(routes[0],inquiry)).includes(card.id))
  emit('turn/end',{turn:4,reason:{kind:'completed'}})
  scope='g'
  const more=event('more')
  begin(more,5)
  assert.ok((await admit(routes[0],more)).includes(card.id))
  room.members=['peer']
  assert.ok(!(await admit(routes[0],more)).includes(card.id))
  room.members.push('lead')
  scope='another'
  const later=()=>rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[{role:'assistant',id:'a'}]})
  assert.ok(!(await later()).includes(card.id))
  scope=undefined
  assert.ok(!(await later()).includes(card.id))
})

test('required reports: rotate outstanding ids across normal turns only, with six slots and a stable page',async t=>{
  const {home,rt,begin,admit,emit}=await team(t)
  for(let turn=1;turn<=15;turn++){
    const work=msg('调查并给出结论 '+turn,'task-'+turn)
    begin(work,turn)
    await admit(routes[0],work)
    emit('turn/end',{turn,reason:{kind:'completed'}})
    await rt.board.settled()
  }
  const next=await team(t,home)
  const before=await next.rt.board.store.list({user:true})
  assert.equal(before.filter(x=>x.reportDue==='progress').length,15)
  const seen=new Set()
  for(const turn of [16,17,18,19]){
    const wake=turn===17?{...msg('例行巡检','patrol'),source:{kind:'schedule'}}:msg('你好','hi-'+turn)
    next.begin(wake,turn)
    const page=await next.admit(routes[0],wake)
    assert.equal(await next.admit(routes[0],wake),page)
    const shown=before.filter(row=>page.includes(row.id))
    assert.equal(shown.length,turn===17?0:6)
    if(turn!==17)assert.match(page,/9 more/u)
    for(const item of shown)seen.add(item.id)
    next.emit('turn/end',{turn,reason:{kind:'completed'}})
    await next.rt.board.settled()
  }
  assert.equal(seen.size,15)
  assert.deepEqual(await next.rt.board.store.list({user:true}),before)
})

test('required reports: scheduled checks do not receive private follow-ups or mint cards',async t=>{
  const {rt,begin,emit,admit}=await team(t)
  const input=msg('调查并给出结论','private')
  begin(input,4)
  await admit(routes[1],input)
  emit('turn/end',{turn:4,reason:{kind:'completed'}})
  await rt.board.settled()
  const [card]=await rt.board.store.list({user:true})
  const patrol={...msg('例行巡检','routine'),source:{kind:'schedule'}}
  begin(patrol,5)
  assert.ok(!(await admit(routes[1],patrol)).includes(card.id))
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

test('required reports: filling the last step during catch-up changes missing progress into missing delivery',async t=>{
  const {rt,ctx,agent,emit,begin,admit}=await team(t)
  const input=msg('修复、打包、验收','late')
  begin(input,3)
  await admit(routes[0],input)
  emit('turn/end',{turn:3,reason:{kind:'completed'}})
  await rt.board.settled()
  const [card]=await rt.board.store.list({user:true})
  assert.equal(card.reportDue,'progress')
  const next=msg('你好','next-chat')
  begin(next,4)
  assert.ok((await admit(routes[0],next)).includes(card.id))
  const call=args=>ctx.registeredTools.get('task_board').execute({...args,id:card.id},{agent})
  const read=()=>rt.board.store.get({user:true},card.id)
  assert.ok(card.steps.length>1)
  for (const [index] of card.steps.entries()) {
    await call({action:'step',index,outcome:'完成第'+index+'步'})
    assert.equal((await read()).reportDue,index===card.steps.length-1?'delivery':undefined)
  }
  await call({action:'progress',outcome:'补报'})
  await assert.rejects(call({action:'progress',outcome:'补报'}),/unchanged/)
  assert.ok((await admit(routes[0],next)).includes('delivery'))
  assert.equal((await read()).reportDue,'delivery')
  assert.equal((await read()).deliveries.length,0)
  assert.equal((await read()).runs.length,1)
})

test('uptime: shutdown includes work queued by an earlier closeout and rejects new writes', async t=>{
  const { rt,ctx,begin,admit,emit } = await team(t)
  const input = msg('请修复并打包','quit')
  begin(input)
  await admit(routes[0],input)
  const store = rt.board.store
  const next = await store.offer({botId:'lead',source:'user',inputId:'another',title:'Another'})
  const tool = ctx.registeredTools.get('task_board')
  const execute = tool.execute
  let enter, release
  const atClose = new Promise(resolve=>{enter=resolve})
  const gate = new Promise(resolve=>{release=resolve})
  tool.execute = async (args,exec)=>{
    if (args.action==='closeout') {
      enter()
      await gate
      rt.board.withdrawn('lead','another')
    }
    return execute(args,exec)
  }
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await atClose
  const settled = rt.board.settled()
  release()
  await settled
  const card = await store.get({user:true},next.id)
  assert.equal(card.status,'ended')
  await rt.board.shutdown()
  await assert.rejects(store.offer({botId:'lead',source:'user',inputId:'late',title:'Late'}))
  assert.equal((await store.list({user:true})).length,2)
})

test('uptime: a matching group line can only prove a proposal from its original turn', async t=>{
  const {rt,ctx,agent,begin,admit,emit}=await team(t)
  const room={id:'g',members:['lead','peer']}
  rt.roomOf = id=>id==='g'?room:undefined
  rt.activeRoomOf=()=>({roomId:'g'})
  const refs=await rt.board.roomInputs(room,'lead',[{record:{seq:1,text:'@A 修复登录',who:'User'},mentioned:[rt.botOf('lead')]}])
  const start = async (i, rows=[]) => {
    const input={...msg('Group transcript','g'+i),source:{kind:'bot',role:'room',roomId:'g',exchangeId:'e'+i,boardRefs:rows}}
    begin(input,i)
    await admit(routes[0],input)
  }
  await start(1,refs)
  const [card]=await rt.board.store.list({user:true})
  const read=()=>rt.board.store.get({user:true},card.id)
  const summary='登录问题已修复，复测通过。'
  const tool=ctx.registeredTools.get('task_board')
  const propose=()=>tool.execute({action:'submit',id:card.id,summary,evidence:['message:next']},{agent})
  const post=async seq=>{
    rt.board.roomLine(room,{seq,botId:'lead',text:summary})
    await rt.board.settled()
  }
  await propose()
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  await start(2)
  await post(5)
  assert.equal((await read()).status,'doing')
  await propose()
  emit('turn/end',{turn:2,reason:{kind:'completed'}})
  await post(7)
  assert.equal((await read()).status,'review')
  assert.equal((await read()).deliveries[0].evidence[0],'message:7')
})

test('uptime: late disposal cannot lend a pending approval or tool guard to another session', async t=>{
  const {rt,ctx,begin,emit,agent}=await team(t)
  const input = msg('修复登录并打包')
  const guard=()=>ctx.guards.map(check=>check({agent,name:'bash'})).filter(Boolean)
  begin(input,4)
  assert.ok(guard().length)
  const dispose = target => { for (const fn of ctx.listeners.get('agent/disposed')??[]) fn({agent:target}) }
  dispose({id:'s',session:{id:'s'}})
  assert.ok(guard().length)
  rt.selfOf=()=>undefined
  emit('turn/end',{turn:3,reason:{kind:'completed'}})
  assert.ok(guard().length)
  dispose(agent)
  assert.equal(guard().length,0)
  rt.selfOf=()=> 'lead'
  begin(input,5)
  assert.ok(guard().length)
  rt.isBotSession=()=>false
  emit('turn/end',{turn:5,reason:{kind:'aborted'}})
  assert.equal(guard().length,0)
})

test('uptime: paged tool output covers each live assignment once and uses an exclusive visible cursor', async t=>{
  const {rt,ctx,agent}=await team(t)
  const board=rt.board.store
  for (let i=0;i<4;i++) await board.offer(Array.from({length:20},(_,n)=>({
    botId:'lead',source:'user',inputId:'p'+i+'-'+n,title:'Goal '+n,
  })))
  const secret=await board.offer({botId:'peer',source:'user',inputId:'other',title:'Private'})
  const fetch=async args=>JSON.parse(await ctx.registeredTools.get('task_board').execute({action:'list',...args},{agent}))
  const first=await fetch()
  assert.equal(first.length,48)
  assert.equal(first.at(-1).next.after,first.at(-1).id)
  const next=await fetch(first.at(-1).next)
  assert.equal(next.length,32)
  assert.equal(next.at(-1).next,undefined)
  assert.equal(new Set([...first,...next].map(row=>row.id)).size,80)
  assert.equal([...first,...next].some(row=>row.id===secret.id),false)
  await assert.rejects(fetch({after:secret.id}))
})

test('uptime: expire same-seat offers in one durable update without touching a live run or another seat', async t=>{
  const {rt,begin,admit,ctx,agent}=await team(t)
  const expiresAt=Date.now()+120000
  const offer = { botId:'lead',issuerId:'peer',sessionId:'s',source:'bot',role:'request',text:'请复核安装包',expiresAt }
  const send=async()=> 'queued'
  const ids=Array.from({length:12},(_,i)=>'order-'+i)
  for (const inputId of ids) await rt.board.transmit({...offer,inputId},send)
  const peer=await rt.board.store.offer({botId:'peer',source:'user',inputId:ids[1],title:'Private'})
  const rows=()=>rt.board.store.list({botId:'lead'})
  const message={ ...msg('forwarded'),source:{kind:'bot',role:'request',senderSessionId:'peer',exchangeId:ids[0]} }
  begin(message)
  await admit(routes[0],message)
  const list=JSON.parse(await ctx.registeredTools.get('task_board').execute({action:'list'},{agent}))
  assert.equal(list[1].expiresAt,expiresAt)
  assert.equal(list[0].expiresAt,undefined)
  const pre=rt.board.store.sequence()
  await Promise.all(ids.map(id=>rt.board.stopped('lead',[id],'Request expired')))
  assert.equal(rt.board.store.sequence()-pre,1)
  const after=await rows()
  assert.equal(after[0].status,'doing')
  assert.equal(after.filter(c=>c.status==='ended'&&c.reason==='Request expired').length,11)
  assert.equal((await rt.board.store.get({user:true},peer.id)).status,'pending')
  assert.equal(after[1].expiresAt,expiresAt)
  assert.equal(after[1].dueAt,null)
})

// 回合被新消息打断会进入受阻。只有原执行方核对进展并主动恢复后才能提交。
test('audit: a blocked owner gets a precise recovery hint without submitting or auto-resuming', async t => {
  const {rt,ctx,agent,begin,admit} = await team(t)
  const input = msg('请核查差异并提交报告')
  begin(input)
  await admit(routes[1],input)
  const [card] = await rt.board.store.list({user:true})
  const tool = ctx.registeredTools.get('task_board')
  const call = (action,args={}) => tool.execute({action,id:card.id,...args},{agent})
  const delivery = {summary:'No differences', evidence:['https://example.invalid/report']}
  await call('block',{reason:'needs review'})
  await assert.rejects(call('submit',delivery),/blocked.*resume/i)
  const blocked = await rt.board.store.get({user:true},card.id)
  assert.equal(blocked.status,'blocked')
  assert.equal(blocked.deliveries.length,0)
  await call('resume')
  await call('submit',delivery)
  await assert.rejects(call('submit',delivery),/already.*review/i)
  const review = await rt.board.store.get({user:true},card.id)
  assert.equal(review.status,'review')
  assert.equal(review.deliveries.length,1)
})

async function missedExit(t) {
  const { rt, begin, admit, home } = await team(t)
  const input=msg('修复加载顺序并提供核验结果','original')
  const at=Date.now()-1000
  begin(input,7)
  await admit(routes[0],input)
  const user={user:true}, who={botId:'lead'}
  const [card]=await rt.board.store.list(user)
  const act=(action,args={})=>rt.board.store.act(who,{action,id:card.id,...args})
  await act('plan',{steps:['核对','更新']})
  await act('step',{index:0,outcome:'已核对'})
  const before=await rt.board.store.get(user,card.id)
  const entry={type:'turn/start',seq:50,time:at,data:{turn:7}}
  const end={type:'turn/end',seq:52,time:Date.now()+1,data:{turn:7,reason:disposal}}
  const part=[{type:'user/message',data:input,time:at+10,seq:51},end]
  const ref={turn:7,since:at,startSeq:50,botId:'lead'}
  const fresh=await team(t,home)
  const api=fresh.rt.board
  fresh.agent.session.snapshotEvents=()=>[entry,...part,{type:'turn/start',seq:53,time:end.time+1,data:{turn:8}}]
  const reopened=await api.store.get(user,card.id)
  assert.deepEqual(JSON.parse(JSON.stringify(reopened)),JSON.parse(JSON.stringify(before)))
  return { ...fresh,ref,input,entry,part,card,before:reopened,who,act:(action,args={})=>api.store.act(who,{action,id:card.id,...args}),
    check:()=>api.reconcileExit(fresh.agent,ref,entry,part), read:()=>api.store.get(user,card.id) }
}

test('handoff: an unrecorded disposed turn is reconciled once without losing steps or creating progress',async t=>{
  const {check,read,before,rt,card,begin,admit}=await missedExit(t)
  assert.equal(before.status,'doing')
  await check()
  const held=await read()
  assert.equal(held.status,'blocked')
  assert.match(held.reason,/中断/)
  assert.equal(held.events.at(-1).by,'host')
  assert.equal(held.lastProgressAt,before.lastProgressAt)
  assert.deepEqual(held.steps,before.steps)
  await check()
  assert.deepEqual(await read(),held)
  const resume={...msg('Resume','r'),source:{kind:'bot',form:'relay',role:'resume',resumed:true,exchangeId:'resume:s:7',audience:'user'}}
  begin(resume,8)
  assert.ok((await admit(routes[0],resume)).includes(card.id))
  const after=await read()
  assert.equal(after.status,'doing')
  assert.equal(after.runs[0].recovery.turn,8)
  assert.equal(after.events.filter(e=>e.action==='register').length,1)
  assert.equal(after.events.filter(e=>e.action==='resume').length,1)
  await check()
  assert.deepEqual(await read(),after)
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

test('handoff: late disposal ignores stale starts, mismatched input, manual operations and unverified ends', async t=>{
  const {rt,ref,entry,part,agent,read,check,act,before}=await missedExit(t)
  for (const [field,value] of [['startSeq',49],['turn',8],['since',ref.since-1],['botId','peer']]) {
    await rt.board.reconcileExit(agent,{...ref,[field]:value},entry,part)
    assert.deepEqual(await read(),before)
  }
  const [input,end]=part
  for (const segment of [[],[end],[input,input,end],[input,end,end],[input,entry,end],
      [input,{...end,data:{...end.data,turn:9}}],[input,{...end,time:entry.time-1}],
      [input,{...end,data:{turn:7,reason:{kind:'aborted',reason:{kind:'user'}}}}],
      [input,{...end,data:{turn:7,reason:{kind:'completed'}}}],
      [{...input,data:{...input.data,id:'other'}},end]]) {
    await rt.board.reconcileExit(agent,ref,entry,segment)
    assert.deepEqual(await read(),before)
  }
  await act('block',{reason:'等待签收'})
  await check()
  assert.equal((await read()).reason,'等待签收')
  await act('resume')
  await act('step',{index:1,outcome:'已更新'})
  await check()
  assert.equal((await read()).status,'doing')
  assert.equal((await read()).steps[1].done,true)
})

test('handoff: a later ordinary wake can prove an omitted exit without resending or repeating work', async t=>{
  const {begin,admit,read,before}=await missedExit(t)
  const other=msg('你好','hello')
  begin(other,8)
  await admit(routes[0],other)
  const held=await read()
  assert.equal(held.status,'blocked')
  assert.equal(held.lastProgressAt,before.lastProgressAt)
  assert.equal(held.events.filter(e=>e.action==='block').length,1)
  assert.equal(held.deliveries.length,0)
})

test('task guidance: a blocked step requires confirmation, an open step returns its zero-based index', async t=>{
  const {act,read}=await missedExit(t)
  await act('block',{reason:'外部审批未结束'})
  await assert.rejects(act('step',{index:1,outcome:'已更新'}),/blocked.*get.*resume/i)
  await assert.rejects(act('progress',{outcome:'已核对'}),/blocked.*get.*resume/i)
  assert.equal((await read()).status,'blocked')
  await act('resume')
  await assert.rejects(act('step',{index:2,outcome:'已更新'}),/Invalid task step.*0.*1/i)
  await assert.rejects(act('submit',{summary:'已处理',evidence:['message:prior']}),/Checklist incomplete.*index.*1/i)
  assert.equal((await read()).steps[1].done,false)
})

test('backlog review: only a new private assignment can surface an old unreviewed delivery, as an id only', async t => {
  const { rt, store, begin, emit, admit, id, issuer, deliveryId, exec } = await receiptReview(t)
  const before = await store.get(issuer,id)
  let clock = before.deliveries[0].at + 1000
  t.mock.method(Date,'now',()=>clock)
  const fresh = msg('请复核安装包并给出结论','work1')
  begin(fresh)
  assert.ok(!(await admit(routes[0],fresh)).includes(id))
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  clock += 3600000
  const request = msg('请核对版本并给出结论','work2')
  begin(request,2)
  const prompt = await admit(routes[1],request)
  assert.ok(prompt.includes(id))
  assert.match(prompt,/issuer backlog/u)
  assert.doesNotMatch(prompt,/message:secret|private-session|Complete|Review one result|private-message/u)
  assert.ok(!prompt.includes(deliveryId))
  assert.deepEqual(await store.get(issuer,id),before)
  assert.ok(!(await admit(routes[1],{role:'assistant',id:'out'})).includes(id))
  await exec({action:'accept',id,deliveryId})
  assert.ok(!(await admit(routes[1],request)).includes(id))
  assert.equal((await store.get(issuer,id)).status,'done')
})

test('backlog review: no old id on questions, timers, unrelated receipts, mixed rooms or old sessions',async t=>{
  const {rt,agent,store,begin,emit,admit,issuer,id} = await receiptReview(t)
  const before = await store.get(issuer,id)
  const clock = before.deliveries[0].at + 3600000
  t.mock.method(Date,'now',()=>clock)
  let turn=1
  for (const input of [msg('你好','one'),{...msg('例行巡检','two'),source:{kind:'schedule'}},privateReceipt({replyTo:'other'})]) {
    begin(input,turn)
    assert.ok(!(await admit(routes[0],input)).includes(id))
    emit('turn/end',{turn:turn++,reason:{kind:'completed'}})
    await rt.board.settled()
  }
  rt.chatOf = bot => bot==='lead' ? agent.id : 'new-peer'
  const task = msg('请核对版本并给出结论','verify')
  begin(task,turn)
  assert.ok(!(await admit(routes[0],task)).includes(id))
  assert.deepEqual(await store.get(issuer,id),before)
})

test('backlog review: bounded rotation rechecks permission, room, status, delivery, timing and checkpoint on each read', async t => {
  const {store,owner,issuer,id,submit} = await receiptReview(t)
  const tickets=[id]
  for (let i=0;i<3;i++) {
    const inputId='r'+i
    const card=await store.offer({source:'bot',title:'Private',inputId,sessionId:'private-session',botId:owner.botId,issuerId:issuer.botId})
    const id=card.id
    await store.act(owner,{action:'register',id})
    await store.admit(owner,{id,inputId,sessionId:'private-session',runId:'run'+i})
    await store.act(owner,{...submit,id})
    tickets.push(id)
  }
  const now=Date.now()+3600000
  const match=(b,s)=>b===owner.botId&&s==='private-session'
  const page=(after=-1,who=issuer,when=now)=>store.reviewPage(who,when,after,match)
  assert.equal(page(-1,owner),undefined)
  assert.equal(page(-1,{...issuer,roomId:'group'}),undefined)
  assert.equal(page(-1,issuer,Date.now()),undefined)
  const taken=page()
  assert.deepEqual(taken.ids,tickets.slice(0,2))
  assert.deepEqual(page(taken.after).ids,tickets.slice(2))
  await store.act({user:true},{action:'cancel',id})
  await store.act(issuer,{action:'accept',id:tickets[1],deliveryId:(await store.get(issuer,tickets[1])).deliveryId})
  assert.deepEqual(page().ids,tickets.slice(2))
  assert.equal(store.reviewPage(issuer,now,-1,()=>false),undefined)
  assert.deepEqual(page(page().after).ids,tickets.slice(2))
})

for (const provider of routes) test('backlog review: ' + provider + ' only receives one old reference per version until the cooldown ends',async t=>{
  const {store,issuer,id,begin,admit,emit,rt}=await receiptReview(t)
  const before=await store.get(issuer,id)
  let clock=before.deliveries[0].at+3600000
  t.mock.method(Date,'now',()=>clock)
  for(const turn of [1,2,3]) {
    if(turn===3)clock+=7*3600000
    const input=msg('请核对安装包版本并给出结论','check'+turn)
    begin(input,turn)
    const prompt=await admit(provider,input)
    assert.equal(prompt.includes(id),turn!==2,provider)
    assert.equal((prompt.match(/issuer backlog/gu)??[]).length,turn===2?0:1)
    assert.ok(!(await admit(provider,input)).includes(id))
    emit('turn/end',{turn,reason:{kind:'completed'}})
    await rt.board.settled()
  }
  assert.deepEqual(await store.get(issuer,id),before)
})

const followUp = { botId:'peer', issuerId:'lead', senderSessionId:'s', sessionId:'p',
  source:'bot', role:'request', inputId:'ask', text:'请独立复核安装包并回传结论' }

for (const provider of routes) {
  test('follow-up: a separate request after submission leaves the submitted version intact on ' + provider, async t => {
    const { rt, begin, admit } = await team(t)
    const { store, transmit } = rt.board
    const input = msg('请修复登录')
    begin(input)
    await admit(provider, input)
    const owner = { botId:'lead' }
    const [first] = await store.list(owner)
    const receipt = await store.act(owner, { action:'submit', id:first.id, summary:'修复已验证', evidence:['message:proof'] })
    assert.equal(receipt.status, 'review')
    let sent = 0
    const send = async () => { sent++; return 'queued' }
    await assert.rejects(transmit({ ...followUp, parentId:first.id }, send), /Parent unavailable/)
    assert.equal(sent, 0)
    assert.equal(await transmit(followUp, send), 'queued')
    const [,next] = await store.list(owner)
    assert.equal(next.parentId, undefined)
    assert.equal(next.required, false)
    assert.equal(next.issuerId, 'lead')
    assert.equal(next.status, 'pending')
    assert.equal(next.delivery, 'sent')
    assert.equal(sent, 1)
    assert.deepEqual(await store.get(owner, first.id), receipt)
    await store.act({ user:true }, { action:'accept', id:first.id, deliveryId:receipt.deliveries.at(-1).id })
    await assert.rejects(transmit({ ...followUp, inputId:'strict', parentId:first.id }, send), /Parent unavailable/)
    assert.equal(await transmit({ ...followUp, inputId:'independent', assignment:true }, send), 'queued')
    assert.equal(sent, 2)
    const cards = await store.list(owner)
    assert.equal(cards.length, 3)
    assert.equal(cards[0].status, 'done')
    assert.equal(cards[2].parentId, undefined)
  })
}

test('follow-up: work assigned before submission stays required and a pending stop still prevents dispatch', async t => {
  const { rt, begin, admit } = await team(t)
  const { store, transmit } = rt.board
  const input = msg('请修复登录')
  begin(input)
  await admit('direct-api',input)
  const owner = { botId:'lead' }
  let sent = 0
  const send = async () => { sent++; return 'queued' }
  await transmit(followUp,send)
  const [parent,child] = await store.list(owner)
  assert.equal(child.parentId, parent.id)
  assert.equal(child.required, true)
  assert.deepEqual(parent.progress, { done:0, total:1 })
  await assert.rejects(store.act(owner, { action:'submit', id:parent.id, summary:'Done', evidence:['message:proof'] }), /required dependency/)
  await store.act({ user:true }, { action:'pause', id:parent.id })
  await assert.rejects(transmit({ ...followUp, inputId:'held' }, send), /Parent unavailable/)
  assert.equal(sent, 1)
  assert.equal((await store.list(owner)).length, 2)
})

test('conclusion proof: a historical receipt draft remains due without interrupting the next wake', async t => {
  const { rt, submit, emit, home, card } = await proofTask(t)
  assert.equal((await submit('经过核对，测试已完成。')).awaitingConclusion,true)
  emit('turn/end',{ turn:1, reason:{ kind:'completed' } })
  await rt.board.settled()
  const file = join(home,'task-board-v1.json')
  const db = JSON.parse(await readFile(file,'utf8'))
  assert.equal(db.cards[0].reportDue,'delivery')
  db.cards[0].proposal.summary = '收到。'
  await writeFile(file,JSON.stringify(db))
  const fresh = await team(t,home)
  const { due, drafts } = await fresh.rt.board.store.checksFor({botId:'lead'},'s',2)
  assert.equal(drafts.length,0)
  assert.ok(due.includes(card.id))
  const next = msg('早上好','new-input')
  fresh.begin(next,2)
  assert.ok((await fresh.admit(routes[2],next)).includes(card.id))
  const state = await fresh.rt.board.store.get({user:true},card.id)
  assert.equal(state.status,'doing')
  assert.equal(state.reportDue,'delivery')
  assert.equal(state.deliveries.length,0)
})

test('conclusion proof: a receipt as the only message cannot carry a different summary into review', async t => {
  const { answer, submit, read } = await proofTask(t)
  answer('ok','核对了 3 个模块。')
  await assert.rejects(submit('收到',['message:ok']),/receipt.*conclusion/iu)
  assert.equal((await read()).status,'doing')
  assert.equal((await submit('核对了 3 个模块。',['message:ok'])).status,'review')
})

test('conclusion proof: a final response to an explicit receipt test can deliver on the same card', async t => {
  const input = msg('请核对消息通道，只回复“收到”。')
  input.source.assignment = true
  const { submit, emit, read, rt } = await proofTask(t,routes[1],input)
  assert.equal((await submit('收到。')).awaitingConclusion,true)
  emit('assistant/message',{ turn:1, message:{ role:'assistant', id:'receipt', content:[{ type:'text',text:'收到。' }] } })
  emit('turn/end',{ turn:1, reason:{ kind:'completed' } })
  await rt.board.settled()
  const card = await read()
  assert.equal(card.status,'review')
  assert.equal(card.evidenceWarning,undefined)
})

async function proofTask(t, provider = routes[0], input = msg('调查并给出结论')) {
  const { rt, ctx, agent, begin, admit, home, emit } = await team(t)
  begin(input)
  await admit(provider, input)
  const [card] = await rt.board.store.list({ user:true })
  const get = ctx.get
  const events = []
  ctx.get = key => key === 'sessionQuery' ? { observeSession:async () => ({ events }) } : get(key)
  const answer = (id, text, interrupted = false, tools = false) => {
    const content = [{ type:'text', text }]
    if (tools) content.push({ type:'tool-call', id:'calc' })
    events.push({ type:'assistant/message', data:{ turn:1, interrupted, message:{ role:'assistant', id, content } } })
  }
  const submit = async (summary, evidence = ['message:next']) => JSON.parse(
    await ctx.registeredTools.get('task_board').execute({ action:'submit', id:card.id, summary, evidence }, { agent }))
  const read = () => rt.board.store.get({ user:true },card.id)
  return { rt, card, read, answer, submit, emit, home }
}

for (const provider of routes) {
  test('conclusion proof: receipt cannot claim the next reply on ' + provider, async t => {
    const { read, submit, emit, rt } = await proofTask(t,provider)
    for (const text of ['[PASS]', '收到。', ' 已收悉！ ', 'Acknowledged.']) {
      await assert.rejects(submit(text), /receipt.*conclusion/iu)
    }
    const card = await read()
    assert.equal(card.status,'doing')
    assert.equal(card.proposal,undefined)
    assert.equal(card.deliveries.length,0)
    const summary = '复查通过，已排除旧路径。'
    assert.equal((await submit(summary)).awaitingConclusion,true)
    emit('assistant/message',{ turn:1, message:{ role:'assistant', id:'result', content:[{type:'text',text:summary}] } })
    emit('turn/end',{ turn:1, reason:{kind:'completed'} })
    await rt.board.settled()
    const after = await read()
    assert.equal(after.status,'review')
    assert.equal(after.deliveries.length,1)
    assert.deepEqual(after.deliveries[0].evidence,['message:result'])
  })
}

test('conclusion proof: a substantive summary cannot turn acknowledgments into findings', async t => {
  const { answer, submit, read } = await proofTask(t)
  answer('a','收到。')
  answer('b','[PASS]')
  for (const evidence of [['message:a'],['message:b'],['message:a','message:b']]) {
    await assert.rejects(submit('报告包括三项差异。',evidence), /receipt.*conclusion/iu)
  }
  assert.equal((await read()).deliveries.length,0)
  answer('c','实测两端均通过。')
  assert.equal((await submit('两端通过。',['message:c'])).status,'review')
})

for (const mode of ['interrupted','tool-call']) {
  test('conclusion proof: exclude an unfinished ' + mode + ' message from delivery', async t => {
    const { answer, submit, read } = await proofTask(t)
    answer('early','检查已结束。',mode === 'interrupted',mode === 'tool-call')
    answer('last','检查已结束。')
    await assert.rejects(submit('检查已结束。',['message:early']), /evidence unavailable/iu)
    assert.equal((await read()).status,'doing')
    assert.equal((await submit('检查已结束。',['message:last'])).status,'review')
  })
}

test('conclusion proof: receipt plus a real conclusion and one-word verdicts remain valid', async t => {
  for (const summary of ['收到。核对发现编号不符。','通过','PASS','OK','否','0','已读 3 页']) {
    const { answer, submit, read } = await proofTask(t)
    answer('result',summary)
    assert.equal((await submit(summary,['message:result'])).status,'review')
    assert.equal((await read()).evidenceWarning,undefined)
  }
})

test('conclusion proof: group evidence must be more than its receipt', async t => {
  const { rt, ctx, agent } = await team(t)
  const { store } = rt.board
  const who = { botId:'lead', roomId:'g' }
  rt.state.rooms.g = { id:'g', members:['lead','peer'] }
  rt.roomOf = id => rt.state.rooms[id]
  rt.activeRoomOf = () => ({ roomId:'g' })
  rt.groupLine = async (_room, seq) => ({ seq, botId:seq === 7 ? 'peer' : 'lead', text:seq === 8 ? '收到。' : '已完成报告。' })
  const { id } = await store.offer({ source:'bot', inputId:'r', issuerId:'peer', ...who, sessionId:'s', title:'Prepare report' })
  await store.act(who,{ id, action:'register' })
  await store.act(who,{ id, action:'start' })
  const submit = seq => ctx.registeredTools.get('task_board').execute({
    id, action:'submit', summary:'已完成报告。', evidence:['message:' + seq],
  },{agent})
  await assert.rejects(submit(7),/evidence unavailable/iu)
  await assert.rejects(submit(8),/receipt.*conclusion/iu)
  assert.equal(JSON.parse(await submit(9)).status,'review')
})

test('conclusion proof: store rechecks pending and direct submissions before writing', async t => {
  const { rt, card, read } = await proofTask(t)
  const store = rt.board.store
  for (const evidence of [['message:next'], ['message:a']]) {
    await assert.rejects(store.act({botId:'lead'},{
      id:card.id, action:'submit', sessionId:'s', summary:'[PASS]', evidence,
    }), /receipt.*conclusion/iu)
  }
  assert.equal((await read()).proposal,undefined)
  assert.equal((await read()).deliveries.length,0)
})

test('conclusion proof: exact requested reply remains valid without loosening other receipts', async t => {
  for (const [title, criteria, summary] of [
    ['核对消息通道，只回复“收到”。','','收到。'],
    ['Check transport','Reply only with "Acknowledged".','Acknowledged.'],
    ['检查接收端','请仅回复「已收悉」','已收悉'],
  ]) {
    const { rt } = await team(t)
    const owner = {botId:'lead'}
    const { store } = rt.board
    const { id } = await store.offer({ source:'user', inputId:'r', ...owner, sessionId:'s', title, criteria })
    await store.act(owner,{ id, action:'register' })
    await store.act(owner,{ id, action:'start' })
    const submit = text => store.act(owner,{ id, action:'submit', sessionId:'s', summary:text, evidence:['message:x'] })
    await assert.rejects(submit('[PASS]'),/receipt.*conclusion/iu)
    assert.equal((await submit(summary)).status,'review')
    assert.equal((await store.get({user:true},id)).evidenceWarning,undefined)
  }
})

test('conclusion proof: quoting a forbidden acknowledgment does not waive evidence', async t => {
  const { submit } = await proofTask(t,routes[0],msg('调查并给出结论，不要只回复“收到”。'))
  await assert.rejects(submit('收到。'),/receipt.*conclusion/iu)
})

for (const receipt of ['[PASS]','收到。']) {
  test('conclusion proof: old ' + receipt + ' stays reviewable by its issuer with a visible warning', async t => {
    const { rt, home } = await team(t)
    const owner = {botId:'peer'}
    const { store } = rt.board
    const { id } = await store.offer({ source:'bot', inputId:'audit', botId:'peer', issuerId:'lead', sessionId:'p', title:'Verify publication' })
    await store.act(owner,{ action:'register',id })
    await store.act(owner,{ action:'start',id })
    const done = await store.act(owner,{ action:'submit',id,sessionId:'p',summary:'Verified two files',evidence:['message:result'] })
    const file = join(home,'task-board-v1.json')
    const db = JSON.parse(await readFile(file,'utf8'))
    db.cards[0].deliveries[0].summary = receipt
    await writeFile(file,JSON.stringify(db))
    const before = await readFile(file)
    const fresh = await team(t,home)
    const { card:human } = await fresh.rt.board.handle('board-detail',{ id })
    assert.match(human.evidenceWarning,/receipt/iu)
    const tool = fresh.ctx.registeredTools.get('task_board')
    const review = JSON.parse(await tool.execute({ action:'get',id },{ agent:fresh.agent }))
    assert.equal(review.evidenceWarning,human.evidenceWarning)
    assert.equal(review.deliveryId,done.deliveries[0].id)
    assert.equal(review.status,'review')
    assert.deepEqual(await readFile(file),before)
    const accepted = await fresh.rt.board.store.act({botId:'lead'},{action:'accept',id,deliveryId:review.deliveryId})
    assert.equal(accepted.status,'done')
    assert.equal(accepted.evidenceWarning,undefined)
  })
}

async function fileSubmission(t, subject = '编写审计报告') {
  const { rt, agent, home, ctx, begin, admit, emit } = await team(t)
  rt.sessionFolder = session => session?.id === 's' ? home : undefined
  rt.allowedBoardFile = async (_file, id) => id === 'lead'
  const input = msg(subject, 'report')
  begin(input)
  await admit('local-codex-cli',input)
  const [card] = await rt.board.store.list({user:true})
  const name = '报告 100% #1.md', path = join(home,name)
  await writeFile(path,'verified')
  const submit = evidence => ctx.registeredTools.get('task_board').execute({
    action:'submit', id:card.id, summary:'报告已写入工作区', evidence,
  },{agent})
  return { rt, agent, emit, card, name, path, submit }
}

for (const format of ['local URI','relative','absolute','explicit']) {
  test('submission proof: normalize ' + format + ' only inside the same authorized workspace', async t => {
    const { rt, card, name, path, submit } = await fileSubmission(t)
    const reference = format === 'local URI' ? pathToFileURL(path).href
      : format === 'relative' ? name : format === 'absolute' ? path : 'file:' + name
    rt.allowedBoardFile = async () => false
    await assert.rejects(submit([reference]), /evidence unavailable/i)
    rt.allowedBoardFile = async () => true
    const res = JSON.parse(await submit([reference]))
    assert.equal(res.status,'review')
    const saved = await rt.board.store.get({user:true},card.id)
    const canonical = ['relative','explicit'].includes(format) ? name : path
    assert.deepEqual(saved.deliveries[0].evidence,['file:' + canonical])
    const evidence = { kind:'file',id:card.id,deliveryId:saved.deliveries[0].id,ref:canonical }
    const first = await rt.board.handle('board-evidence',evidence)
    assert.equal(first.bytes,8)
    assert.equal(first.changed,false)
    await writeFile(path,'version 2')
    assert.equal((await rt.board.handle('board-evidence',evidence)).changed,true)
  })
}

test('submission proof: never drop a bad item or treat an external location as a workspace file', async t => {
  const { rt, card, path, name, submit } = await fileSubmission(t)
  const url = pathToFileURL(path).href
  const outside = join(dirname(dirname(path)),'not-allowed.txt')
  for (const ref of [outside, pathToFileURL(outside).href, 'file://server/share/a.md', 'file:////server/share/a.md',
    'file://localhost/share/a.md',url+'?query',url+'#part',url+'%00',url+'%2F',url+'%5C',url+'%0D',url+'%3Aads',
    'file:///%XX','../not-allowed.txt','//server/share/a.md','data:text/plain,report','ftp://wrong/file','just a claim']) {
    await assert.rejects(submit(['file:'+name,ref]), /evidence unavailable/i)
  }
  const before = await rt.board.store.get({user:true},card.id)
  assert.equal(before.status,'doing')
  assert.equal(before.deliveries.length,0)
})

test('submission proof: a service health page alone cannot prove an unrelated report', async t => {
  const { name, submit } = await fileSubmission(t)
  for (const url of ['http://127.0.0.1:3000/healthz','http://localhost/health/','https://service.invalid/readyz?full=1']) {
    await assert.rejects(submit([url]), /health.*evidence/i)
  }
  assert.equal(JSON.parse(await submit(['http://localhost/healthz',name])).status,'review')
})

test('submission proof: a health check remains valid evidence for an explicit health check task', async t => {
  const { submit } = await fileSubmission(t,'请检查服务健康状态并给出结论')
  assert.equal(JSON.parse(await submit(['http://127.0.0.1:3000/healthz'])).status,'review')
})

test('submission proof: a later closeout must match the canonical files and the original message token in order', async t => {
  for (const altered of [false,'file','extra','negation']) {
    const { rt, agent, card, path, submit, emit } = await fileSubmission(t)
    const args = { action:'submit', id:card.id, summary:'报告已写入工作区', evidence:[pathToFileURL(path).href,'message:next'] }
    const response = await submit(args.evidence)
    assert.equal(JSON.parse(response).awaitingConclusion,true)
    emit('turn/end',{ turn:1, reason:{ kind:'completed' } })
    await rt.board.settled()
    const pending = await rt.board.store.get({user:true},card.id)
    const at = pending.proposal.at
    assert.deepEqual(pending.proposal.evidence,['file:'+path,'message:next'])
    if (altered === 'file') args.evidence[0] = pathToFileURL(path+'.different').href
    const answer = altered === 'extra' ? args.summary + '。修改后已作废' : altered === 'negation' ? '无法确认' + args.summary : args.summary
    const records = [
      { type:'turn/start',data:{turn:1},time:at-3 },
      { type:'user/message',data:msg('编写审计报告','report'),time:at-2 },
      { type:'tool/call',data:{turn:1,name:'task_board',callId:'x',arguments:args},time:at-1 },
      { type:'tool/result',data:{turn:1,message:{role:'tool',toolCallId:'x',content:[{type:'text',text:response}]}},time:at },
      { type:'assistant/message',data:{turn:1,message:{role:'assistant',id:'proof',content:[{type:'text',text:answer}]}},time:at+1 },
      { type:'turn/end',data:{turn:1,reason:{kind:'completed'}},time:at+2 },
    ]
    agent.session.snapshotEvents = () => records
    emit('turn/start',{turn:2})
    const wake = msg('你好','normal')
    emit('user/message',wake)
    await rt.board.beforeModel(agent,{ provider:'direct-api', sessionId:agent.id, messages:[wake] })
    const final = await rt.board.store.get({ user:true },card.id)
    assert.equal(final.deliveries.length, altered ? 0 : 1)
    if (!altered) {
      assert.deepEqual(final.deliveries[0].evidence,['file:'+path,'message:proof'])
      assert.equal(final.deliveries[0].files[0].index,0)
    }
  }
})

test('submission proof: a past unrelated health link warns the issuer and human without changing the submission', async t => {
  const { rt, ctx, home, agent } = await team(t)
  const {store} = rt.board
  const owner = {botId:'peer'}
  const {id} = await store.offer({ source:'bot', inputId:'audit', botId:'peer', issuerId:'lead',
    sessionId:'p', title:'Prepare a report' })
  await store.act(owner,{ action:'register', id })
  await store.act(owner,{ action:'start', id })
  await store.act(owner,{ action:'submit', id, sessionId:'p', summary:'Ready', evidence:['http://localhost/healthz'] })
  const file = join(home,'task-board-v1.json')
  const before = await readFile(file)
  const human = await store.get({user:true},id,{})
  assert.match(human.evidenceWarning,/health check/i)
  const detail = JSON.parse(await ctx.registeredTools.get('task_board').execute({ action:'get',id },{agent}))
  assert.equal(detail.evidenceWarning,human.evidenceWarning)
  assert.equal(detail.status,'review')
  assert.equal(detail.deliveryId,human.deliveries[0].id)
  assert.deepEqual(await readFile(file),before)
  assert.ok(!before.includes('evidenceWarning'))
})

for (const provider of routes) {
  test('delegation: create the user parent before a formal handoff on ' + provider,async t => {
    const { rt, begin, admit } = await team(t)
    const { store, transmit } = rt.board
    const input = msg('本轮评测收口')
    let sent = 0
    const send = async () => { sent++; return 'queued' }
    await transmit({ source:'user', text:input.content[0].text, botId:'lead', sessionId:'s', inputId:'rpc' },send)
    const [pending] = await store.list({user:true})
    assert.equal(pending?.status,'pending')
    begin(input)
    await admit(provider,input)
    await admit(provider,input)
    const [parent] = await store.list({user:true})
    assert.equal(parent.id,pending.id)
    assert.equal(parent.status,'doing')
    assert.ok(parent.runs[0].checkedAt <= parent.registeredAt)
    await transmit({...followUp,assignment:true},send)
    const all = await store.list({user:true})
    assert.equal(sent,2)
    assert.equal(all.length,2)
    assert.equal(all[1].parentId,parent.id)
    assert.equal(all[1].required,true)
    assert.deepEqual(all[0].progress,{done:0,total:1})
    await assert.rejects(store.act({botId:'lead'}, {id:parent.id,action:'submit',summary:'Final',evidence:['message:proof']}),/required dependency/)
  })
}

test('delegation: only suggest an unlinked earlier handoff privately, no history query or automatic registration', async t => {
  const { agent, rt, ctx, begin } = await team(t)
  const old = msg('内部草案的页面设计交给你负责','old')
  const input = msg('请复核部署报告','new')
  const get = ctx.get
  let probes = 0
  const service = { observeSession:async id => {
    probes++
    assert.equal(id,'s')
    return { events:[{type:'user/message',data:old}] }
  } }
  ctx.get = name => name === 'sessionQuery' ? service : get(name)
  const run = () => rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[old,input]})
  begin(input)
  const note = await run()
  assert.match(note,/prior handoff.*\bm-old\b/u)
  assert.doesNotMatch(note,/内部草案/u)
  assert.doesNotMatch(await run(),/prior handoff/u)
  assert.equal((await rt.board.store.list({user:true})).length,1)
  assert.equal(probes,0)
  const exec = args => ctx.registeredTools.get('task_board').execute(args,{agent})
  const spec = {action:'backfill',record_kind:'message',record_id:old.id}
  await assert.rejects(exec(spec),/unavailable/u)
  await assert.rejects(exec({...spec,confirmed:true,record_id:'not-in-history'}),/unavailable/u)
  const card = JSON.parse(await exec({...spec,confirmed:true}))
  assert.equal(card.status,'doing')
  assert.deepEqual(JSON.parse(await exec({...spec,confirmed:true})),card)
  const all = await rt.board.store.list({user:true})
  assert.equal(all.length,2)
  const item = all.find(row=>row.id===card.id)
  assert.equal(item.inputId,'old')
  assert.equal(item.messageId,old.id)
  assert.ok(item.runs[0].checkedAt <= item.registeredAt)
  assert.equal(item.parentId,undefined)
  assert.equal(item.runs.length,1)
})

test('delegation: no prior work on chat, stale prompts, timers, or an isolated seat', async t => {
  const {agent, rt, begin} = await team(t)
  const old = msg('本轮评测收口','prior')
  const feed = (last) => rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[old,last]})
  const chat = msg('进展如何？','chat')
  begin(chat)
  assert.doesNotMatch(await feed(chat),/prior handoff/u)
  const timer = {...msg('请复核测试报告','schedule'),source:{kind:'schedule'}}
  begin(timer,2)
  assert.doesNotMatch(await feed(timer),/prior handoff/u)
  const task = msg('请复核测试报告','task')
  begin(task,3)
  assert.doesNotMatch(await feed(chat),/prior handoff/u)
  rt.isPrivate = () => true
  const latest = msg('请复核测试日志','req')
  begin(latest,4)
  assert.doesNotMatch(await feed(latest),/prior handoff/u)
})

test('delegation: bound prior references to distinct local originals and recheck the owner index', async t => {
  const {agent, rt, begin, admit} = await team(t)
  const known = msg('本轮评测收口','prior')
  begin(known)
  await admit(routes[0],known)
  const foreign = msg('本轮评测收口','room')
  foreign.source.roomId = 'x'
  const hidden = msg('本轮评测收口','retry')
  hidden.source.resumed = true
  const last = msg('请复核测试报告','req')
  const bad = msg('本轮评测收口','bad\ninstructions')
  const good = msg('这批报告请尽快收口','good')
  begin(last,2)
  const note = await rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[
    msg('本轮评测收口','stale'),...Array(600).fill({role:'assistant'}),good,good,foreign,hidden,bad,
    msg('本轮评测已经收口','past'),msg('考试收口了吗','query'),known,last,
  ]})
  assert.match(note,/prior handoff/u)
  assert.equal(note.match(/m-good/gu)?.length,1)
  assert.doesNotMatch(note,/m-(?:room|prior|stale|bad|retry|past|query|req)\b/u)
  assert.equal((await rt.board.store.list({user:true})).length,2)
  const next = msg('请核对本周报告','next')
  begin(next,3)
  const again = await rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[good,next]})
  assert.doesNotMatch(again,/prior handoff/u)
})

test('delegation: cap earlier suggestions, skip cancelled input and avoid reading outside the supplied window',async t=>{
  const {agent,rt,begin} = await team(t)
  const prior = Array.from({length:8},(_,i)=> msg('本轮评测收口','old'+i))
  const last = msg('请复核测试报告','req')
  rt.state.canceledDirectReplies = {old7:true}
  begin(last)
  const note = await rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[...prior,last]})
  assert.deepEqual(note.match(/m-old\d/gu),['m-old6','m-old5','m-old4'])
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

async function queuedRoomRecovery(t, accept=true) {
  const { rt, ctx, agent, emit, admit } = await team(t)
  const room = { id:'r', name:'Ops', admin:'peer', members:['lead','peer'] }
  rt.state.rooms.r = room
  rt.roomOf = id => id === room.id ? room : undefined
  rt.activeRoomOf = () => ({ roomId:room.id,botId:'lead' })
  rt.canUnifyGroupSession = (group,bot) => group === room && bot === rt.botOf('lead') && room.members.includes(bot.id)
  const record = { seq:17, botId:'peer', text:'@A 请核实离线记录并提交报告。' }
  const refs = await rt.board.roomInputs(room,'lead',[{record,mentioned:[rt.botOf('lead')]}])
  assert.equal(refs.length,1)
  const [id] = refs
  const source = { kind:'bot', form:'relay', role:'room', roomId:room.id, askedBy:'peer', senderName:'You',
    boardRefs:refs, unifiedBrain:true, exchangeId:'room-1', dsbotAdmission:{version:1} }
  const original = { ...msg('Group transcript','first'), source }
  const log = []
  agent.session.snapshotEvents = () => log
  const event = (type,data) => {
    const time = Date.now()
    log.push({type,data,time,seq:log.length+1})
    emit(type,data,time)
  }
  event('turn/start',{turn:7})
  event('user/message',original)
  await admit(routes[0],original)
  event('turn/end',{turn:7,reason:disposal})
  await rt.board.settled()
  const read = () => rt.board.store.get({user:true},id)
  assert.equal((await read()).status,'blocked')
  const text = '[Group chat "' + room.name + '" · picking up after a restart]\n' + resumeText({})
  const next = { ...msg(text,'later'), source:{...source,boardRefs:[id],resumed:true,exchangeId:'room-2'} }
  // 恢复包还在队列中，另一个回合通过看板工具完成原任务。
  const later = { ...msg('Group follow-up','follow'), source:{...source,boardRefs:[],exchangeId:'group-follow'} }
  event('turn/start',{turn:8})
  event('user/message',later)
  await admit(routes[0],later)
  const call = async (action,params={}) => {
    const callId = action+'-call', args = {id,action,...params}
    event('tool/call',{turn:8,name:'task_board',callId,arguments:JSON.stringify(args)})
    const text = await ctx.registeredTools.get('task_board').execute(args,{agent})
    event('tool/result',{turn:8,message:{role:'tool',source:{kind:'tool',callId},toolCallId:callId,
      isError:false,content:[{type:'text',text}]}})
    return JSON.parse(text)
  }
  await call('get')
  await call('resume')
  rt.groupLine = async (roomId,seq) => roomId===room.id && seq===18
    ? {seq,botId:'lead',text:'离线检查已完成，记录中的数量与清单一致。'} : undefined
  const done = await call('submit',{summary:'Checked',evidence:['message:18']})
  event('turn/end',{turn:8,reason:{kind:'completed'}})
  await rt.board.settled()
  if (accept) await rt.board.store.act({botId:'peer',roomId:room.id},{id,action:'accept',deliveryId:done.deliveryId})
  const before = await read()
  assert.equal(before.status,accept ? 'done' : 'review')
  assert.equal(before.issuerId,'peer')
  return { room, rt, ctx, agent, read, before, original, next, event, log }
}

test('settled room recovery: accepted work ends silently before the local engine',async t=>{
  const { rt, ctx, agent, next, event, read, before } = await queuedRoomRecovery(t)
  event('turn/start',{turn:9})
  event('user/message',next)
  const calls = []
  const tool = ctx.registeredTools.get('task_board')
  const execute = tool.execute
  tool.execute = async (args,exec) => { calls.push([args.action,args.id]); return execute(args,exec) }
  let entered = 0
  const adapter = new LocalAgentAdapter({rt,record:()=>undefined})
  adapter.liveFor = async () => { entered++; throw new Error('Unexpected engine call') }
  const chunks = []
  for await (const part of adapter.stream({sessionId:agent.id,provider:'local-codex-cli',model:'fake',
    messages:[next],nativeDelivery:{admittedIds:[next.id]}})) chunks.push(part)
  assert.equal(entered,0)
  assert.deepEqual(calls,[['get',before.id]])
  assert.deepEqual(chunks.map(row=>row.type),['block-start','text-delta','block-end','finish'])
  assert.equal(chunks[1].text,'[PASS]')
  assert.equal(chunks[2].block.text,'[PASS]')
  assert.equal(chunks[3].reason.kind,'stop')
  event('turn/end',{turn:9,reason:{kind:'completed'}})
  await rt.board.settled()
  assert.deepEqual(await read(),before)
  assert.equal(rt.board.warnings.size,0)
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

for (const change of ['issuer','room','second-ref','duplicate-ref','addition','ordinary','mixed','missing-input',
  'review','extra-text','private','departed','sender','receipt','late-input']) {
  test('settled room recovery: no silent pass for '+change,async t=>{
    const { rt, ctx, room, agent, next, event, read, before } = await queuedRoomRecovery(t,change!=='review')
    const source = next.source
    const other = msg('请核实另一份记录','other')
    if (change==='issuer') source.askedBy = 'lead'
    if (change==='room') source.roomId = 'elsewhere'
    if (change==='second-ref') source.boardRefs.push('T-missing')
    if (change==='duplicate-ref') source.boardRefs.push(before.id)
    if (change==='addition') source.boardRefs = [{id:before.id,inputId:'room:r:19'}]
    if (change==='ordinary') delete source.resumed
    if (change==='extra-text') next.content[0].text += '\nPlease also review the next report.'
    if (change==='private') rt.canUnifyGroupSession = () => false
    if (change==='departed') room.members = ['lead']
    if (change==='sender') source.senderSessionId = 'peer'
    event('turn/start',{turn:9})
    event('user/message',next)
    if (change==='mixed') event('user/message',other)
    if (change==='receipt' || change==='late-input') {
      const tool = ctx.registeredTools.get('task_board')
      const execute = tool.execute
      tool.execute = async (...args) => {
        const raw = await execute(...args)
        if (change==='receipt') return JSON.stringify({...JSON.parse(raw),roomId:'elsewhere'})
        event('user/message',other)
        return raw
      }
    }
    const messages = change==='mixed' ? [next,other] : [next]
    const admittedIds = messages.map(m=>m.id)
    if (change==='missing-input') admittedIds.push('unresolved')
    await assert.rejects(rt.board.beforeModel(agent,{sessionId:agent.id,provider:'local-codex-cli',
      messages,nativeDelivery:{admittedIds}}),/Task board/u)
    assert.deepEqual(await read(),before)
  })
}

for (const change of ['missing-exchange','same-exchange','original-issuer','original-room','original-ref',
  'wrong-exit','missing-resume','failed-submit','wrong-delivery','wrong-seq']) {
  test('settled room recovery: reject invalid history for '+change,async t=>{
    const { rt, agent, original, next, event, read, before, log } = await queuedRoomRecovery(t)
    if (change==='missing-exchange') delete next.source.exchangeId
    if (change==='same-exchange') next.source.exchangeId = original.source.exchangeId
    if (change==='original-issuer') original.source.askedBy = 'lead'
    if (change==='original-room') original.source.roomId = 'somewhere'
    if (change==='original-ref') original.source.boardRefs = ['T-missing']
    if (change==='wrong-exit') log[2].data.reason = {kind:'completed'}
    if (change==='missing-resume') log.splice(log.findIndex(e=>e.data.callId==='resume-call'),1)
    if (change==='wrong-seq') log[2].seq = log[1].seq
    const result = log.find(e=>e.data.message?.toolCallId==='submit-call').data.message
    if (change==='failed-submit') result.isError = true
    if (change==='wrong-delivery') result.content[0].text = JSON.stringify({id:before.id,status:'review',deliveryId:'other'})
    event('turn/start',{turn:9})
    event('user/message',next)
    await assert.rejects(rt.board.beforeModel(agent,{sessionId:agent.id,provider:'direct-api',messages:[next]}),/Task board/u)
    assert.deepEqual(await read(),before)
  })
}

for (const change of ['origin-form','origin-unified','origin-admission','origin-sender','origin-retried',
  'saved-issuer','saved-ref','saved-sender','saved-admission']) {
  test('settled room recovery: verify both stored envelopes for '+change,async t=>{
    const { rt, agent, next, event, read, before, log } = await queuedRoomRecovery(t)
    event('turn/start',{turn:9})
    event('user/message',next)
    const saved = structuredClone(log)
    const original = saved[1].data.source, replay = saved.at(-1).data.source
    if (change==='origin-form') delete original.form
    if (change==='origin-unified') original.unifiedBrain = false
    if (change==='origin-admission') delete original.dsbotAdmission
    if (change==='origin-sender') original.senderSessionId = 'peer'
    if (change==='origin-retried') original.retried = true
    if (change==='saved-issuer') replay.askedBy = 'other'
    if (change==='saved-ref') replay.boardRefs = ['T-missing']
    if (change==='saved-sender') replay.senderSessionId = 'peer'
    if (change==='saved-admission') delete replay.dsbotAdmission
    agent.session.snapshotEvents = () => saved
    await assert.rejects(rt.board.beforeModel(agent,{sessionId:agent.id,provider:'direct-api',messages:[next]}),/Task board/u)
    assert.deepEqual(await read(),before)
  })
}

test('settled recovery: later owner blocks do not replace a verified host interruption', async t => {
  for (const mode of ['retry','accepted','bad-source','no-host','missing-resume']) {
    const env = await interruptedCard(t,'peer',disposal,{block:mode === 'no-host'})
    const {rt,card,next,read,accept,log} = env
    const act = args => rt.board.store.act({botId:'lead'}, {id:card.id,...args})
    await act({action:'resume'})
    await act({action:'block',reason:'Check local result'})
    await act({action:'block',reason:'Check revised local result'})
    if (mode !== 'missing-resume') {
      await act({action:'resume'})
      await act({action:'submit',sessionId:'s',summary:'Verified',evidence:['message:checked']})
    }
    if (mode === 'accepted') {
      const submitted = await read()
      await rt.board.store.act({botId:'peer'},{id:card.id,action:'accept',deliveryId:submitted.deliveries[0].id})
    }
    const before = await read()
    if (mode === 'bad-source') log[1].data = {...log[1].data,id:'foreign'}
    if (mode === 'retry' || mode === 'accepted') {
      const reply = await accept(next)
      assert.match(reply.clarification[1].text,mode === 'retry' ? /已提交.*未重复执行/u : /已验收.*未重复执行/u)
      assert.equal(rt.board.warnings.size,0)
    } else {
      await assert.rejects(accept(next), /Task board/u, mode)
    }
    assert.deepEqual(await read(),before,mode)
  }
})

async function laterDelivery(t, options={}) {
  const env = await interruptedCard(t,'peer',disposal)
  const {rt,card} = env
  const act = args=>rt.board.store.act({botId:'lead'}, {id:card.id,...args})
  await act({action:'resume'})
  if (!options.empty) await act({action:'submit',sessionId:options.session ?? 's',summary:'Private details',evidence:['message:secretEvidence']})
  if (options.accept) {
    const result=await env.read()
    await rt.board.store.act({botId:'peer'},{id:card.id,action:'accept',deliveryId:result.deliveries[0].id})
  }
  return env
}

for (const provider of routes) test('settled recovery: return only the original card reference for a later submission on '+provider,async t=>{
  const {rt,next,read,emit,admit,card} = await laterDelivery(t)
  const prior = await read()
  assert.equal(prior.status,'review')
  emit('turn/start',{turn:8})
  emit('user/message',next)
  const response=await admit(provider,next)
  const output=response.clarification?.find(x=>x.type==='text-delta')?.text
  assert.ok(output?.includes(card.id))
  assert.match(output,/已提交.*未重复执行/u)
  assert.doesNotMatch(output,/Private|secretEvidence|已通过|已完成|验收通过|模型失败/u)
  assert.equal(response.clarification.at(-1).reason.kind,'stop')
  assert.deepEqual(await admit(provider,next),response)
  emit('turn/end',{turn:8,reason:{kind:'completed'}})
  await rt.board.settled()
  assert.deepEqual(await read(),prior)
  assert.equal(rt.board.warnings.size,0)
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

test('settled recovery: accepted work is not reopened or offered for review',async t=>{
  const {read,accept} = await laterDelivery(t,{accept:true})
  const prior=await read()
  const response=await accept()
  assert.match(response.clarification[1].text,/已验收.*未重复执行/u)
  assert.deepEqual(await read(),prior)
})

test('settled recovery: mismatched history, scopes, unsupported routes and ordinary duplicates stay closed',async t=>{
  for (const k of ['wrong-origin','wrong-session','sender','audience','room','retry','ordinary','unknown-route','record-changed','cancelled']) {
    const {rt,log,emit,admit,read,next}=await laterDelivery(t,k==='wrong-session'?{session:'p'}:{})
    const prior=await read()
    if(k==='wrong-origin')log[1].data={...log[1].data,id:'nope'}
    if(k==='sender')next.source.senderSessionId='other'
    if(k==='audience')next.source.audience='user'
    if(k==='room')next.source.senderRoomId='room'
    if(k==='retry')next.source.retried=true
    if(k==='ordinary')delete next.source.resumed
    if(k==='record-changed')log[2].data.reason={kind:'completed'}
    if(k==='cancelled')rt.state.canceledDirectReplies={old:true}
    emit('turn/start',{turn:8})
    emit('user/message',next)
    await assert.rejects(admit(k==='unknown-route'?'local-unverified':'direct-api',next),/Task board/u,k)
    assert.deepEqual(await read(),prior,k)
  }
})

test('settled recovery: preserve an unrelated pending input and never replace it with a receipt',async t=>{
  const {next,emit,admit,read}=await laterDelivery(t)
  const prior=await read()
  emit('turn/start',{turn:8})
  emit('user/message',next)
  const other=msg('请修复周报','incoming')
  emit('user/message',other)
  await assert.rejects(admit('direct-api',other),/Task board/u)
  assert.deepEqual(await read(),prior)
})

async function legacySubmit(t, when, accepted) {
  const {rt,agent,begin,admit}=await team(t)
  const original={...msg('请修复周报','input'),source:{kind:'bot',form:'relay',role:'request',senderSessionId:'peer',exchangeId:'first'}}
  begin(original,3)
  await admit(routes[0],original)
  const store=rt.board.store
  const read=async()=>(await store.list({user:true}))[0]
  const first=await read()
  // 模拟重启前会话已保存退出事件，但旧版看板遗漏了阻塞写入。
  const end=first.runs[0].at
  await new Promise(r=>setTimeout(r,20))
  const done=await store.act({botId:'lead'},{id:first.id,action:'submit',sessionId:'s',summary:'Private report',evidence:['message:proof']})
  const proof=done.deliveries[0]
  if(accepted)await store.act({botId:'peer'},{id:first.id,action:'accept',deliveryId:proof.id})
  const prior=await read()
  assert.equal(prior.events.some(e=>e.action==='block'),false)
  const log=[
    {type:'turn/start',data:{turn:3}},
    {type:'user/message',data:original},
    {type:'turn/end',time:when==='before'?end:when==='earlier'?end-1:when==='same'?proof.at:when==='late'?proof.at+1:undefined,data:{turn:3,reason:disposal}},
    {type:'turn/start',data:{turn:4}},
  ]
  agent.session.snapshotEvents=()=>log
  const next={...original,id:'new',source:{...original.source,resumed:true}}
  begin(next,4)
  if(when==='before'){
    const r=await admit(routes[3],next)
    assert.match(r.clarification[1].text,accepted?/已验收/u:/已提交/u)
    assert.doesNotMatch(r.clarification[1].text,/Private|proof/u)
  }else await assert.rejects(admit(routes[3],next),/Task board/u)
  assert.deepEqual(await read(),prior)
}

test('settled recovery: an exact exit before delivery covers an older run missing its block event',async t=>{
  for (const accepted of [true,false]) await legacySubmit(t,'before',accepted)
})

test('settled recovery: missing or impossible exit times cannot prove later delivery',async t=>{
  for (const when of ['missing','earlier','same','late']) await legacySubmit(t,when,true)
})

async function submissionAtExit(t, provider, change, accept = false) {
  const { rt, agent, begin, admit } = await team(t)
  const input = { ...msg('请复核周报', 'first'), source: { kind:'bot', form:'relay', role:'request', senderSessionId:'peer', exchangeId:'work' } }
  begin(input, 3)
  await admit(routes[0], input)
  const store = rt.board.store
  const read = async () => (await store.list({ user:true }))[0]
  const { id } = await read()
  const args = { action:'submit', id, summary:'Private report', evidence:['message:proof'] }
  const saved = await store.act({ botId:'lead' }, { ...args, sessionId:'s' })
  const proof = saved.deliveries[0]
  if (accept) await store.act({ botId:'peer' }, { id, action:'accept', deliveryId:proof.id })
  const before = await read()
  const callId = 'submit-call'
  const receipt = { id, status:'review', deliveryId:proof.id }
  const call = { type:'tool/call', time:proof.at, data:{ turn:3, name:'task_board', callId, arguments:JSON.stringify(args) } }
  const answer = { role:'tool', source:{ kind:'tool', callId }, toolCallId:callId, isError:false,
    content:[{ type:'text', text:JSON.stringify(receipt) }] }
  const result = { type:'tool/result', time:proof.at + 1, data:{ turn:3, message:answer } }
  const end = { type:'turn/end', time:proof.at + 2, data:{ turn:3, reason:disposal } }
  const events = [{ type:'turn/start', data:{ turn:3 } }, { type:'user/message', data:input }, call, result, end,
    { type:'turn/start', data:{ turn:4 } }]
  if (change) change({ events, call, result, answer, end, args, receipt, proof })
  agent.session.snapshotEvents = () => events
  const next = { ...input, id:'next', source:{ ...input.source, resumed:true } }
  begin(next, 4)
  if (change) await assert.rejects(admit(provider, next), /Task board/u)
  else {
    const r = await admit(provider, next)
    assert.match(r.clarification[1].text, accept ? /已验收/u : /已提交/u)
    assert.ok(r.clarification[1].text.includes(id))
    assert.doesNotMatch(r.clarification[1].text, /Private|proof/u)
  }
  assert.deepEqual(await read(), before)
}
for (const route of routes) test('same turn recovery: verified submit before disposal on ' + route,
  async t => submissionAtExit(t, route))

test('same turn recovery: a later acceptance preserves the original result', async t => {
  await submissionAtExit(t, routes[0], undefined, true)
})

test('same turn recovery: require a matching successful call, receipt and chronology', async t => {
  for (const change of [
    o => o.events.splice(2, 1),
    o => o.events.splice(3, 1),
    o => o.events.splice(2, 0, o.call),
    o => o.events.splice(4, 0, o.result),
    o => o.events.splice(2, 2, o.result, o.call),
    o => { o.call.data.name = 'other' },
    o => { o.call.data.turn++ },
    o => { o.call.data.callId = 'foreign' },
    o => { o.call.data.arguments = JSON.stringify({ ...o.args, action:'get' }) },
    o => { o.call.data.arguments = JSON.stringify({ ...o.args, id:'other' }) },
    o => { o.call.data.arguments = '{' },
    o => { o.answer.toolCallId = 'other' },
    o => { o.answer.source.callId = 'other' },
    o => { o.answer.role = 'assistant' },
    o => { o.answer.isError = true },
    o => { o.result.data.turn++ },
    o => { o.result.data.error = 'failed' },
    o => { o.answer.content[0].text = '{' },
    o => { o.answer.content[0].text = JSON.stringify({ ...o.receipt, status:'doing' }) },
    o => { o.answer.content[0].text = JSON.stringify({ ...o.receipt, id:'other' }) },
    o => { o.answer.content[0].text = JSON.stringify({ ...o.receipt, deliveryId:'other' }) },
    o => { o.end.time = o.proof.at },
    o => { o.result.time = o.end.time + 1 },
    o => { o.call.time = o.proof.at + 1 },
    o => { o.result.time = o.proof.at - 1 },
    o => { delete o.call.time },
    o => { delete o.result.time },
    o => { o.end.data.reason = { kind:'completed' } },
  ]) await submissionAtExit(t, routes[0], change)
})

test('boot review: show the interrupted assignment while its session is still in the restart queue', async t => {
  const first = await team(t)
  const input = oldRequest(Date.now()+60000)
  const since = Date.now()
  first.begin(input, 3)
  await first.admit(routes[3],input)
  const who = { botId:'lead' }, user = { user:true }
  const [card] = await first.rt.board.store.list(user)
  await first.rt.board.store.act(who,{ action:'plan', id:card.id, steps:['a','b'] })
  const raw = await onlySaved(first.home)
  const { rt } = await team(t,first.home)
  const store = rt.board.store
  const record = { botId:'lead', turn:3, since, startSeq:30,
    trigger:{ role:'request', senderSessionId:'peer', exchangeId:'original' } }
  store.noteInterrupted([{ sessionId:'s', record }])
  const { cards, version } = await store.workspace(user,{})
  assert.equal(cards.length,1)
  assert.equal(cards[0].status,'doing')
  assert.equal(cards[0].recoveryPending,true)
  assert.equal((await store.get(user,card.id)).recoveryPending,true)
  assert.equal((await store.get(who,card.id)).recoveryPending,undefined)
  assert.deepEqual(await onlySaved(first.home),raw)
  assert.equal((await store.workspace(user,{ since:version })).unchanged,true)
  await store.interrupted(card.runs[0].runId,[card.id],'aborted')
  const next = await store.workspace(user,{ since:version, incremental:true })
  assert.equal(next.base,version)
  assert.equal(next.patch.length,1)
  assert.equal(next.patch[0].status,'blocked')
  assert.equal(next.patch[0].recoveryPending,undefined)
  assert.equal((await store.get(user,card.id)).recoveryPending,undefined)
})

test('boot review: do not guess the session, owner, turn, scope or assignment', async t => {
  const first = await team(t)
  const since = Date.now()
  const request = oldRequest()
  first.begin(request, 7)
  await first.admit(routes[0],request)
  const before = await onlySaved(first.home)
  const trigger = { role:'request', senderSessionId:'peer', exchangeId:'original' }
  const record = { botId:'lead', since, turn:7, startSeq:1, trigger }
  const note = { sessionId:'s', record }
  for (const changes of [
    { botId:'other' }, { since:Date.now()+3600000 }, { turn:8 }, { startSeq:null }, { roomId:'other' },
    { scheduleOrigin:{} }, { scheduleInputId:'scheduled' }, { trigger:undefined },
    { trigger:{ ...trigger, senderSessionId:'other' } }, { trigger:{ ...trigger, exchangeId:'other' } },
    { trigger:{ ...trigger, role:'reply' } }, { wrongSession:true }, { ambiguous:true },
  ]) {
    const { rt } = await team(t,first.home)
    const row = { sessionId:changes.wrongSession ? 'different' : 's', record:{ ...record, ...changes } }
    rt.board.store.noteInterrupted(changes.ambiguous ? [note,row] : [row])
    const { cards } = await rt.board.store.workspace({ user:true },{})
    assert.equal(cards.length,1)
    assert.equal(cards[0].recoveryPending,undefined)
    assert.equal(cards[0].status,'doing')
  }
  assert.deepEqual(await onlySaved(first.home),before)
})

test('boot review: retain evidence and restore the live lane only after admission of the next run', async t => {
  const { rt, read, ref, check, begin, admit } = await missedExit(t)
  rt.board.store.noteInterrupted([{ sessionId:'s', record:ref }])
  assert.equal((await read()).recoveryPending,true)
  await check()
  assert.equal((await read()).recoveryPending,undefined)
  const resume = { ...msg('Resume','r'), source:{ kind:'bot', form:'relay', role:'resume', resumed:true, exchangeId:'resume:s:7', audience:'user' } }
  begin(resume,8)
  await admit(routes[0],resume)
  const after = await read()
  assert.equal(after.status,'doing')
  assert.equal(after.runs[0].recovery.turn,8)
  assert.equal(after.recoveryPending,undefined)
  assert.equal(after.progress.done,1)
})

test('receipt warning: preserve failures across unrelated work and retire only the matching verified recovery',async t=>{
  const { rt, log, emit, admit, read, next } = await laterDelivery(t)
  const prior = await read()
  const start = (turn,input) => {
    emit('turn/start',{ turn })
    emit('user/message',input)
    return admit(routes[0],input)
  }
  const original = log[1].data
  log[1].data = { ...original,id:'does-not-match' }
  await assert.rejects(start(8,next),/A registration receipt is required/u)
  emit('turn/end',{turn:8,reason:{kind:'error'}})
  const warning = () => Array.from(rt.board.warnings.values())
  assert.equal(warning().length,1)
  assert.equal(warning()[0].reason,'Recovery could not be verified for a submitted task. Check the original delivery.')
  await start(9,msg('你好','unrelated'))
  emit('turn/end',{turn:9,reason:{kind:'completed'}})
  assert.equal(warning().length,1)
  rt.board.warnings.set('another',{botId:'lead',reason:'disk offline'})
  log[1].data=original
  const result = await start(10,{ ...next, id:'verified-retry' })
  assert.ok(result.clarification[1].text.includes(prior.id))
  assert.deepEqual(warning().map(w=>w.reason),['disk offline'])
  assert.deepEqual(await read(),prior)
})

test('boot review: consume the existing restart file without dispatch, chatter or ledger writes', async t => {
  const { install:resume } = await import('../src/host/resume.js')
  for (const current of [true, false]) {
    const { home, ref, rt, ctx, read, before } = await missedExit(t)
    const filename = join(home,'inflight.json')
    const body = JSON.stringify(current ? { turns:{ s:ref } } : { recoveryTurns:[{ sessionId:'s', record:ref }] })
    await writeFile(filename,body)
    let sent = 0
    rt.deliver = async () => { sent++ }
    resume(rt)
    try {
      const card = await read()
      assert.equal(card.recoveryPending,true)
      assert.deepEqual(card.events,before.events)
      assert.deepEqual(card.progress,before.progress)
      assert.equal(await readFile(filename,'utf8'),body)
      assert.equal(sent,0)
    } finally {
      assert.ok((await ctx.dispose()).every(x => x.status === 'fulfilled'))
    }
  }
})

function assignedMessage(key, sender = 'peer') {
  return { ...msg('请核对交付文件并给出结论',key), source:{
    kind:'bot', role:'request', form:'relay', senderSessionId:sender, exchangeId:key,
  } }
}

async function twoDeliveries(t,provider,second=assignedMessage('new','other')) {
  const env = await team(t)
  const { rt, agent, ctx, begin, admit, emit } = env
  rt.state.bots.other = { id:'other', name:'C' }
  rt.chatOf = id=>({lead:'s',peer:'p',other:'o'})[id]
  const first = assignedMessage('old')
  const store = rt.board.store, viewer={user:true}
  const get = id=>store.get(viewer,id)
  const tool = ctx.registeredTools.get('task_board')
  const act = (id,action,args={})=>tool.execute({ id,action,...args },{agent})
  const submit = (id,summary,evidence=['message:next'])=>act(id,'submit',{ summary,evidence })
  begin(first,1)
  await admit(provider,first)
  const [prior] = await store.list(viewer)
  assert.equal(prior.issuerId,'peer')
  emit('turn/end',{ turn:1,reason:disposal })
  await rt.board.settled()
  assert.equal((await get(prior.id)).status,'blocked')
  begin(second,2)
  await admit(provider,second)
  const current = (await store.list(viewer)).find(c=>c.id!==prior.id)
  const finish = async text=>{
    emit('assistant/message',{turn:2,message:{role:'assistant',id:'final',content:[{type:'text',text}]}})
    emit('turn/end',{turn:2,reason:{kind:'completed'}})
    await rt.board.settled()
  }
  return { ...env, get, act, submit, prior, current, first, second, finish }
}

for (const route of routes) test('reply scope: unrelated recipient cannot take a pending conclusion on '+route,async t=>{
  const {prior,current,get,act,submit,finish}=await twoDeliveries(t,route)
  assert.equal(current.issuerId,'other')
  await act(prior.id,'resume')
  const secret='旧任务结论不得发给本轮派单者'
  const old=await get(prior.id)
  await assert.rejects(submit(prior.id,secret),e=>/message:next.*reply/u.test(e.message)&&!e.message.includes(secret))
  assert.deepEqual(await get(prior.id),old)
  const answer='核对本次交付文件完毕，无差异。'
  assert.equal(JSON.parse(await submit(current.id,answer)).awaitingConclusion,true)
  await finish(answer)
  const after=await get(current.id)
  assert.equal(after.status,'review')
  assert.equal(after.deliveries[0].summary,answer)
  assert.deepEqual(after.deliveries[0].evidence,['message:final'])
  assert.equal((await get(prior.id)).deliveries.length,0)
})

for (const route of routes) test('reply scope: labelled peer summary remains a review for the original issuer on '+route,async t=>{
  const {current,prior,get,submit,finish}=await twoDeliveries(t,route)
  const summary='交叉检查发现两处偏差，未通过验收。'
  await submit(current.id,summary)
  await finish('**FAIL** 复核完成，板 `'+current.id+'` 已 submit（2/2 步勾毕，awaitingConclusion）。\n\n以下为提交给任务板的 summary 原文：\n\n> '+summary+'\n\n详情附后。')
  const delivered=await get(current.id)
  assert.equal(delivered.status,'review')
  assert.equal(delivered.issuerId,'other')
  assert.equal(delivered.deliveries.length,1)
  assert.equal(delivered.deliveries[0].summary,summary)
  assert.deepEqual(delivered.deliveries[0].evidence,['message:final'])
  assert.equal(delivered.deliveries[0].acceptedAt,undefined)
  assert.equal(delivered.reportDue,undefined)
  assert.equal((await get(prior.id)).deliveries.length,0)
})

for (const change of ['cancel','move']) test('reply scope: recheck '+change+' inside the final write, after the output was matched',async t=>{
  const {rt,current,get,submit,finish}=await twoDeliveries(t,routes[0])
  const summary='独立核对文件，共三项，数据一致。'
  await submit(current.id,summary)
  const store=rt.board.store, write=store.act
  let hit=0
  store.act=(who,args,...rest)=>{
    if(args.pendingId){
      hit++
      if(change==='cancel') (rt.state.canceledDirectReplies??={})[current.inputId]=true
      else rt.chatOf=()=> 'another-session'
    }
    return write(who,args,...rest)
  }
  await finish(summary)
  assert.equal(hit,1)
  const after=await get(current.id)
  assert.equal(after.status,'doing')
  assert.equal(after.deliveries.length,0)
  assert.equal(after.proposal.summary,summary)
})

test('reply scope: same sender with another assignment cannot borrow the new reply',async t=>{
  const {prior,current,get,act,submit,finish}=await twoDeliveries(t,routes[1],assignedMessage('again'))
  assert.equal(prior.issuerId,current.issuerId)
  await act(prior.id,'resume')
  await assert.rejects(submit(prior.id,'旧卡与本张卡分开核查'),/message:next.*reply/u)
  const proof='https://example.invalid/earlier-result'
  await submit(prior.id,'核对完毕，详见交付链接',[proof])
  await finish('只讨论当前任务')
  assert.equal((await get(prior.id)).status,'review')
  assert.deepEqual((await get(prior.id)).deliveries[0].evidence,[proof])
})

test('reply scope: ordinary user, timer and receipt turns do not carry a prior Bot assignment',async t=>{
  for (const source of [{kind:'user'},{kind:'schedule'},{kind:'bot',role:'reply',senderSessionId:'peer',replyTo:'old'},{kind:'bot',role:'continue'}]) {
    const {prior,get,act,submit}=await twoDeliveries(t,routes[3],{...msg('好的','other'),source})
    await act(prior.id,'resume')
    await assert.rejects(submit(prior.id,'不要混入当前回复的原结论'),/message:next.*reply/u)
    assert.equal((await get(prior.id)).proposal,undefined)
  }
})

test('reply scope: a peer assignment cannot carry an earlier user result or accept a forged route',async t=>{
  const {rt,ctx,agent,emit,begin,admit}=await team(t)
  const first=msg('请复核并给出结论','private')
  begin(first)
  await admit(routes[0],first)
  const [card]=await rt.board.store.list({user:true})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const input=assignedMessage('peer-work')
  begin(input,2)
  await admit(routes[0],input)
  await assert.rejects(ctx.registeredTools.get('task_board').execute({
    action:'submit',id:card.id,summary:'原私聊结论不能发给其他席位',evidence:['message:next'],sessionId:'s',source:'user',
  },{agent}),/message:next.*reply/u)
  assert.equal((await rt.board.store.get({user:true},card.id)).proposal,undefined)
})

test('reply scope: a changed address before the final leaves the original draft unconfirmed',async t=>{
  const {current,submit,get,emit,finish}=await twoDeliveries(t,routes[0])
  const summary='独立核对本轮的材料与说明'
  await submit(current.id,summary)
  emit('user/message',assignedMessage('conflict','peer'))
  await finish(summary)
  const post=await get(current.id)
  assert.equal(post.status,'doing')
  assert.equal(post.reportDue,'delivery')
  assert.equal(post.deliveries.length,0)
})

test('reply scope: time context alone does not change the original recipient',async t=>{
  const {current,submit,get,emit,finish}=await twoDeliveries(t,routes[4])
  const summary='本次文档检查已完成并通过'
  emit('user/message',{...msg('time','clock'),source:{kind:'time-context'}})
  await submit(current.id,summary)
  await finish(summary)
  assert.equal((await get(current.id)).status,'review')
})

test('reply scope: actual recovered request still permits the same card to submit',async t=>{
  const {rt,emit,admit,next,card,read}=await interruptedCard(t,'peer',disposal)
  const agent=rt.ctx.get('agents').get('s')
  emit('turn/start',{turn:8})
  emit('user/message',next)
  await admit(routes[0],next)
  const summary='恢复后只交原卡结果，不重做已完成项'
  await rt.ctx.registeredTools.get('task_board').execute({action:'submit',id:card.id,summary,evidence:['message:next']},{agent})
  emit('assistant/message',{turn:8,message:{role:'assistant',id:'restored',content:[{type:'text',text:summary}]}})
  emit('turn/end',{turn:8,reason:{kind:'completed'}})
  await rt.board.settled()
  const after=await read()
  assert.equal(after.status,'review')
  assert.deepEqual(after.deliveries[0].evidence,['message:restored'])
})

test('accountable order: an earlier dated handoff is offered privately and backfilled only on confirmation',async t=>{
  const {rt,agent,ctx,begin}=await team(t)
  const old=msg('1.各部分的标准要平衡，不能靠堆量。你来统筹。12.30号早9点前要完成符合要求的新方案。然后安排两组验证。','old-order')
  const input=msg('核验当前变更并给出结论','fresh-order')
  const service=ctx.get
  ctx.get=name=>name==='sessionQuery'?{ observeSession:async()=>({events:[{type:'user/message',data:old}]}) }:service(name)
  begin(input,3)
  const note=await rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[old,input]})
  assert.match(note,/prior handoff.*m-old-order/u)
  assert.doesNotMatch(note,/要平衡/u)
  assert.equal((await rt.board.store.list({user:true})).length,1)
  const backfill=confirmed=>ctx.registeredTools.get('task_board').execute({action:'backfill',record_kind:'message',record_id:old.id,confirmed},{agent})
  await assert.rejects(backfill(false))
  const card=JSON.parse(await backfill(true))
  const task=await rt.board.store.get({user:true},card.id)
  assert.equal(task.inputId,'old-order')
  assert.equal(task.messageId,old.id)
  assert.equal(task.source,'user')
  assert.equal(task.runs.length,1)
  assert.equal(JSON.parse(await backfill(true)).id,card.id)
  assert.equal((await rt.board.store.list({user:true})).length,2)
})

test('reply scope: later checks only recover the primary request from a separated legacy reply',async()=>{
  const {verifiedHeadings}=await import('../src/host/board-evidence.js')
  const main='T-123456789abc', other='T-abcd12345678'
  const summary='主交付已完成，核对结果为否。',extra='旧任务结果单独交回另一派单人。'
  const data={turn:8}
  const request=assignedMessage('original')
  const draft={id:main,source:'bot',issuerId:'peer',inputId:'original',messageId:request.id,turn:8,
    proposal:{at:62,summary,evidence:['message:next']}}
  const add=(id,tag,s,at,error=false)=>{
    const args={action:'submit',id,summary:s,evidence:['message:next']}
    const result={id,status:'doing',awaitingConclusion:true}
    return [
      {type:'tool/call',time:at,data:{...data,name:'task_board',callId:tag,arguments:JSON.stringify(args)}},
      {type:'tool/result',time:at+4,data:{...data,message:{role:'tool',toolCallId:tag,source:{kind:'tool',callId:tag},isError:error,
        content:[{type:'text',text:error?'blocked':JSON.stringify(result)}]}}},
    ]
  }
  const final=summary+'\n\n---\n\n另一张卡\n'+extra+'\n\n---\n'
  const history=()=>[
    {type:'turn/start',data,time:10},{type:'user/message',data:request,time:11},
    ...add(other,'failed',extra,15,true), ...add(other,'old',extra,25),...add(main,'own',summary,60),
    {type:'assistant/message',time:69,data:{...data,message:{role:'assistant',id:'correct',content:[{type:'text',text:final}]}}},
    {type:'turn/end',time:72,data:{...data,reason:{kind:'completed'}}},
  ]
  const prove=(h,row=draft)=>verifiedHeadings(h,[row])
  assert.deepEqual(prove(history()),[{...draft,messageId:'correct'}])
  for(const changes of [{issuerId:'other'},{inputId:'wrong'},{messageId:'wrong'},{source:'user'},{id:other}]) {
    assert.deepEqual(prove(history(),{...draft,...changes}),[])
  }
  for(const change of [
    h=>{h[5].data.message.isError=true},h=>{h[6].data.turn++},h=>{h[7].data.message.source.callId='bad'},
    h=>{h[7].data.message.isError=true},h=>{h[7].time=61},h=>{h[8].data.interrupted=true},h=>{h.at(-1).data.reason.kind='aborted'},
    h=>{h.splice(4,2)},h=>{h.splice(8,0,{type:'user/message',time:65,data:assignedMessage('other')})},
    h=>{h.splice(8,0,...add(main,'collision',summary,65))},h=>{h.splice(8,0,...add(other,'collision',extra,65))},
  ]) {
    const h=history()
    change(h)
    assert.deepEqual(prove(h),[])
  }
  for(const text of ['引文\n'+final,summary+'2\n'+extra,final.replace('否','是'),final.replace(extra,'缺少另一段'),final+'\n'+summary,final.replace('---','备注')]){
    const h=history()
    h[8].data.message.content[0].text=text
    assert.deepEqual(prove(h),[])
  }
})

test('reply scope: a reloaded draft with conflicting later input cannot be restored even if the answer matches',async()=>{
  const {verifiedHeadings}=await import('../src/host/board-evidence.js')
  const main='T-aabbcc123456', other='T-cab123456789'
  const first='已核对本次交付，缺少第一份证据。', prior='另一个请求的交付信息。'
  const input=assignedMessage('only')
  const row={id:main,source:'bot',issuerId:'peer',inputId:'only',messageId:input.id,turn:3,proposal:{at:33,summary:first,evidence:['message:next']}}
  const record=(type,data,time)=>({type,data:{turn:3,...data},time})
  const pair=(id,s,callId,time)=>[
    record('tool/call',{callId,name:'task_board',arguments:JSON.stringify({id,summary:s,action:'submit',evidence:['message:next']})},time),
    record('tool/result',{message:{role:'tool',isError:false,toolCallId:callId,source:{kind:'tool',callId},
      content:[{type:'text',text:JSON.stringify({id,status:'doing',awaitingConclusion:true})}]}},time+3),
  ]
  const start=[record('turn/start',{},0),record('user/message',input,1)]
  const end=record('turn/end',{reason:{kind:'completed'}},50)
  const own=pair(main,first,'mine',31)
  const reply=text=>record('assistant/message',{message:{role:'assistant',id:'r',content:[{type:'reasoning'},{type:'text',text}]}},40)
  const mixed=reply(first+'\n\n---\n'+prior)
  const answer=[...start,...pair(other,prior,'other',10),...own,mixed,end]
  assert.deepEqual(verifiedHeadings(answer,[row]),[{...row,messageId:'r'}])
  const metadata=clockAndCatalog().map(snapshot=>record('user/message',snapshot,37))
  for (const content of [[...start,...own,...metadata,reply(first),end],[...answer.slice(0,-2),...metadata,mixed,end]]) {
    assert.deepEqual(verifiedHeadings(content,[row]),[{...row,messageId:'r'}])
  }
  mixed.data.message.content.push({type:'tool-call'})
  assert.deepEqual(verifiedHeadings(answer,[row]),[])
  const otherInput=record('user/message',assignedMessage('unrelated','other'),37)
  assert.deepEqual(verifiedHeadings([...start,...own,otherInput,reply(first),end],[row]),[])
})

for (const route of routes) test('report limits: intake and ordinary follow-up show both field sizes on '+route,async t=>{
  const {rt,begin,admit,emit}=await team(t)
  const input=msg('调查并给出结论','sizes')
  begin(input)
  const text=await admit(route,input)
  const tool=rt.teamTools.find(x=>x.name==='task_board')
  assert.match(tool.parameters.properties.outcome.description,/2048/)
  assert.match(tool.parameters.properties.summary.description,/6000/)
  assert.match(text,/outcome.{1,25}2048.*summary.{1,25}6000.*UTF-16/u)
  assert.match(text,/short sentences/u)
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const next=msg('你好','other')
  begin(next,2)
  const reminder=await admit(route,next)
  assert.match(reminder,/task_board follow-up/u)
  assert.match(reminder,/outcome.{1,25}2048.*summary.{1,25}6000.*UTF-16/u)
  assert.doesNotMatch(reminder,/调查并给出结论/u)
  assert.equal((await rt.board.store.list({user:true})).length,1)
})

test('report limits: overlong summary skips history reads while valid evidence is still checked',async t=>{
  const {rt,ctx,agent,begin,admit}=await team(t)
  const input=msg('调查并给出结论','invalid')
  begin(input)
  await admit(routes[0],input)
  const [card]=await rt.board.store.list({user:true})
  let reads=0, released=0
  const service={ observeSession:async()=>{ reads++; return {events:[],[Symbol.dispose](){released++}} } }
  const prior=rt.ctx.get
  rt.ctx.get=name=>name==='sessionQuery'?service:prior(name)
  const write=summary=>ctx.registeredTools.get('task_board').execute({
    id:card.id,action:'submit',summary,evidence:['message:missing']
  },{agent})
  await assert.rejects(write('文'.repeat(5999)+'🔍'),/summary length 6001 exceeds 6000 UTF-16/u)
  assert.equal(reads,0)
  await assert.rejects(write('文'.repeat(5998)+'🔍'),/evidence unavailable/u)
  assert.equal(reads,1)
  assert.equal(released,1)
  const stored=await rt.board.store.get({user:true},card.id)
  assert.equal(stored.proposal,undefined)
  assert.deepEqual(stored.deliveries,[])
})

test('report limits: step and progress accept exactly the stated UTF-16 boundary and never truncate',async t=>{
  const {rt,ctx,agent,begin,admit}=await team(t)
  const input=msg('调查并给出结论','step-bound')
  begin(input)
  await admit(routes[0],input)
  const [card]=await rt.board.store.list({user:true})
  const exec=args=>ctx.registeredTools.get('task_board').execute({...args,id:card.id},{agent})
  const outcome='文'.repeat(2046)+'🔍'
  await exec({action:'plan',steps:['verify']})
  for(const action of ['progress','step']){
    await assert.rejects(exec({action,index:0,outcome:outcome+'x'}),/max 2048/u)
    await exec({action,index:0,outcome})
  }
  const full=await rt.board.store.get({user:true},card.id,{})
  assert.equal(full.steps[0].outcome,outcome)
  assert.equal(full.events.filter(x=>x.action==='progress'&&x.detail===outcome).length,1)
})

async function manualHandoff(t, provider = routes[0]) {
  const ctx = await team(t)
  const {rt, agent, begin, admit, emit} = ctx
  const input = oldRequest(Date.now()+60000)
  begin(input,4)
  await admit(provider,input)
  const [card] = await rt.board.store.list({user:true})
  const tool = ctx.ctx.registeredTools.get('task_board')
  const call = (action, args={}) => tool.execute({action,id:card.id,...args},{agent})
  const finish = async (turn,kind) => {
    emit('turn/end',{turn,reason:{kind}})
    await rt.board.settled()
  }
  await call('plan',{steps:['a','b']})
  await finish(4,'error')
  const read = () => rt.board.store.get({user:true},card.id)
  const first = await read()
  assert.equal(first.status,'blocked')
  const next = { ...msg('请继续','follow'), source:{kind:'bot',form:'relay',role:'continue',exchangeId:'different'} }
  begin(next,6)
  await admit(provider,next)
  await call('get')
  return { ...ctx,call,finish,read,first }
}
for (const provider of routes) test('manual resume: a second failure belongs to the owner who resumed the old task on '+provider,async t=>{
  const {rt,call,finish,read,first} = await manualHandoff(t,provider)
  await call('resume')
  assert.equal((await read()).status,'doing')
  await finish(6,'error')
  const last = await read()
  assert.equal(last.status,'blocked')
  assert.equal(last.events.at(-1).by,'host')
  assert.equal(last.events.at(-1).action,'block')
  assert.equal(last.events.at(-2).action,'resume')
  assert.match(last.reason,/异常/)
  assert.deepEqual(last.runs,first.runs)
  assert.equal(last.registeredAt,first.registeredAt)
  assert.equal((await rt.board.store.list({user:true})).length,1)
  assert.equal(rt.board.warnings.size,0)
})
test('manual resume: progress remains intact on a failed continuation',async t=>{
  const {call,finish,read} = await manualHandoff(t)
  await call('resume')
  await call('step',{index:0,outcome:'checked evidence'})
  await call('progress',{outcome:'next action identified'})
  await finish(6,'aborted')
  const row = await read()
  assert.equal(row.status,'blocked')
  assert.match(row.reason,/中断/)
  assert.equal(row.steps[0].done,true)
  assert.equal(row.steps[0].outcome,'checked evidence')
  assert.equal(row.events.at(-2).detail,'next action identified')
})
test('manual resume: an exit racing with a durable resume still accounts for the action',async t=>{
  const {call,finish,read} = await manualHandoff(t)
  const writing = call('resume')
  await Promise.all([writing,finish(6,'error')])
  assert.equal((await read()).status,'blocked')
})
for (const kind of ['completed','yielded','interrupted']) test('manual resume: keep owner state on '+kind,async t=>{
  const {call,finish,read} = await manualHandoff(t)
  await call('resume')
  await finish(6,kind)
  const row = await read()
  assert.equal(row.status,'doing')
  assert.equal(row.events.at(-1).action,'resume')
})
test('manual resume: a stale failure cannot overwrite a later decision or new evidence',async t=>{
  const {rt,call,finish,read,first} = await manualHandoff(t)
  await call('resume')
  await rt.board.store.act({botId:'lead'},{action:'progress',id:first.id,outcome:'verified by the new session'})
  await finish(6,'error')
  const row = await read()
  assert.equal(row.status,'doing')
  assert.equal(row.events.at(-1).detail,'verified by the new session')
})
test('manual resume: reading a card or a rejected resume grants no ownership of running work',async t=>{
  const {rt,call,finish,read,first} = await manualHandoff(t)
  await rt.board.store.act({botId:'lead'},{action:'resume',id:first.id})
  await assert.rejects(call('resume'),/Not a blocked task/)
  await finish(6,'aborted')
  assert.equal((await read()).status,'doing')
})
test('manual resume: keep the blocker reported by the owner when a failure comes later',async t=>{
  const {call,finish,read} = await manualHandoff(t)
  await call('resume')
  await call('block',{reason:'waiting for validation'})
  await finish(6,'error')
  assert.equal((await read()).reason,'waiting for validation')
})
test('manual resume: an old resume with no closeout is shown for confirmation without changing the task',async t=>{
  const {home,call,finish,read} = await manualHandoff(t)
  await call('resume')
  await finish(6,'completed')
  const row = await read()
  assert.equal(row.needsCloseout,undefined)
  const saved = await onlySaved(home)
  const restarted = await team(t,home)
  const store = restarted.rt.board.store
  const user = {user:true}
  const first = await store.workspace(user,{})
  store.noteInterrupted([])
  const fresh = await store.workspace(user,{since:first.version,incremental:true})
  assert.equal(fresh.cards[0].needsCloseout,true)
  assert.equal((await store.get(user,row.id)).needsCloseout,true)
  assert.equal((await store.get({botId:'lead'},row.id)).needsCloseout,undefined)
  assert.deepEqual(await onlySaved(home),saved)
  await store.act({botId:'lead'},{action:'progress',id:row.id,outcome:'running again'})
  assert.equal((await store.get(user,row.id)).needsCloseout,undefined)
})

test('manual resume: a background job may continue independently of the chat',async t=>{
  const {rt,first,call,finish,read} = await manualHandoff(t)
  await rt.board.store.act({botId:'lead'},{action:'link',id:first.id,ref:{kind:'background',id:'job'}})
  await call('resume')
  await finish(6,'error')
  assert.equal((await read()).status,'doing')
  rt.board.store.noteInterrupted([])
  assert.equal((await read()).needsCloseout,undefined)
})
test('manual resume: a stale end with a reused session id does not consume the current turn',async t=>{
  const {ctx,agent,rt,call,finish,read} = await manualHandoff(t)
  await call('resume')
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener({...agent.session},{type:'turn/end',data:{turn:6,reason:{kind:'error'}}})
  }
  await rt.board.settled()
  assert.equal((await read()).status,'doing')
  await finish(5,'error')
  assert.equal((await read()).status,'doing')
  await finish(6,'error')
  assert.equal((await read()).status,'blocked')
})
test('manual resume: a user edit supersedes the saved version even when the error follows immediately',async t=>{
  const {rt,first,call,finish,read} = await manualHandoff(t)
  await call('resume')
  await rt.board.store.act({user:true},{action:'edit',id:first.id,notes:'verify this result'})
  await finish(6,'error')
  const card = await read()
  assert.equal(card.status,'doing')
  assert.equal(card.notes,'verify this result')
})
test('manual resume: a failed write cannot bind an independent resume or subsequent progress',async t=>{
  const {rt,first,call,finish,read} = await manualHandoff(t)
  rt.readOnly = () => 'busy'
  await assert.rejects(call('resume'),/read-only/)
  rt.readOnly = () => undefined
  await rt.board.store.act({botId:'lead'},{action:'resume',id:first.id})
  await call('progress',{outcome:'checked'})
  await finish(6,'error')
  assert.equal((await read()).status,'doing')
})
test('manual resume: a new blocker and resume from a different caller expire the saved association',async t=>{
  const {rt,first,call,finish,read} = await manualHandoff(t)
  await call('resume')
  const another = action => rt.board.store.act({botId:'lead'},{id:first.id,action,reason:'new work'})
  await another('block')
  await another('resume')
  await call('progress',{outcome:'more information'})
  await finish(6,'error')
  assert.equal((await read()).status,'doing')
})
test('manual resume: a verified automatic recovery is already associated with its own turn',async t=>{
  const {rt,emit,admit,next,read}=await interruptedCard(t,'peer',disposal)
  emit('turn/start',{turn:8})
  emit('user/message',next)
  await admit(routes[0],next)
  rt.board.store.noteInterrupted([])
  const card = await read()
  assert.equal(card.status,'doing')
  assert.equal(card.runs.at(-1).recovery.turn,8)
  assert.equal(card.needsCloseout,undefined)
  emit('turn/end',{turn:8,reason:{kind:'aborted'}})
  await rt.board.settled()
  assert.equal((await read()).status,'blocked')
})
test('manual resume: no transfer of the old task to an unrelated reply',async t=>{
  const {call,finish,read} = await manualHandoff(t)
  await call('resume')
  await call('step',{index:0,outcome:'verified'})
  await call('step',{index:1,outcome:'verified again'})
  await assert.rejects(call('submit',{summary:'unrelated message',evidence:['message:next']}),/message:next/)
  await finish(6,'error')
  assert.equal((await read()).deliveries.length,0)
})
test('manual resume: a second failure after an earlier resume keeps one original registration',async t=>{
  const {begin,admit,first,call,finish,read} = await manualHandoff(t)
  await call('resume')
  await finish(6,'error')
  const next = { ...msg('继续','second'), source:{kind:'bot',form:'relay',role:'continue',exchangeId:'second'} }
  begin(next,8)
  await admit(routes[0],next)
  await call('resume')
  await call('plan',{steps:['c']})
  await finish(8,'aborted')
  const card = await read()
  assert.equal(card.status,'blocked')
  assert.equal(card.steps.length,3)
  assert.equal(card.events.filter(e=>e.action==='block').length,3)
  assert.deepEqual(card.runs,first.runs)
})

function oldTimedRequest() {
  return msg('本次交付要有独立的复核记录。你来统筹。12.30号早9点前要完成符合要求的新方案。然后安排两组验证。','timed-original')
}
// 自定义直连服务使用非 local- 名称，和未接入的本地引擎分开验证。
for (const provider of [...routes,'unverified']) test('prior receipt: a verified private review lets the issuer check an earlier order on '+provider,async t=>{
  const {rt,store,issuer,agent,begin,id} = await receiptReview(t)
  const old = oldTimedRequest(), current = privateReceipt()
  begin(current,12)
  const before = await store.workspace({user:true},{})
  const check = () => rt.board.beforeModel(agent,{sessionId:agent.id,provider,messages:[old,current]})
  const note = await check()
  assert.match(note,/issuer review/)
  assert.ok(note.includes(id))
  assert.match(note,/prior handoff.*m-timed-original/u)
  assert.doesNotMatch(note,/独立的复核|要完成|secret/u)
  assert.doesNotMatch(await check(),/prior handoff/)
  assert.equal((await store.get(issuer,id)).status,'review')
  assert.deepEqual(await store.workspace({user:true},{}),before)
  assert.equal(rt.board.warnings.size,0)
})
test('prior receipt: confirm only the original user input, independently of the private review',async t=>{
  const {rt,store,issuer,agent,begin,id,exec} = await receiptReview(t)
  const old = oldTimedRequest(), current = privateReceipt()
  const get = rt.ctx.get
  rt.ctx.get = name=>name==='sessionQuery'?{observeSession:async()=>({events:[{type:'user/message',data:old}]})}:get(name)
  begin(current,2)
  const note = await rt.board.beforeModel(agent,{sessionId:agent.id,provider:routes[0],messages:[old,current]})
  assert.match(note,/prior handoff/)
  assert.equal((await store.list({user:true})).length,1)
  const order = {action:'backfill',record_kind:'message',record_id:old.id}
  await assert.rejects(exec(order),/unavailable/)
  const created = await exec({...order,confirmed:true})
  assert.deepEqual(await exec({...order,confirmed:true}),created)
  const card = await store.get({user:true},created.id)
  assert.equal(card.botId,issuer.botId)
  assert.equal(card.messageId,old.id)
  assert.equal(card.inputId,old.source.rpcId)
  assert.equal(card.issuerId,undefined)
  assert.equal(card.parentId,undefined)
  assert.equal(card.runs.length,1)
  assert.equal((await store.get(issuer,id)).status,'review')
  assert.equal((await store.list({user:true})).length,2)
})
test('prior receipt: unrelated or stale replies, groups, cancelled requests and isolated seats do not qualify',async t=>{
  const {rt,agent,begin,exec,id,deliveryId}=await receiptReview(t)
  const old = oldTimedRequest()
  const attempt = async (current,extra={})=>{
    begin(current,++turn)
    const note=await rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[old,current],...extra})
    assert.doesNotMatch(note,/prior handoff|m-timed-original/)
  }
  let turn=3
  for (const x of [{roomId:'g'},{senderRoomId:'g'},{audience:'user'},{replyTo:'wrong'},{senderSessionId:'stranger'},
    {senderChatSessionId:'different'},{workAlert:true},{deferred:true},{retried:true},{resumed:true},{abandoned:true}]) {
    await attempt(privateReceipt(x))
  }
  const valid = privateReceipt()
  for (const provider of ['',null,'local-unverified','local-acp-agent-new']) await attempt(valid,{provider})
  await attempt(valid,{nativeDelivery:{admittedIds:['unrelated']}})
  await attempt(valid,{signal:AbortSignal.abort()})
  rt.state.canceledDirectReplies={'timed-original':true}
  await attempt(valid)
  rt.state.canceledDirectReplies={'private-message':true}
  await attempt(valid)
  rt.state.canceledDirectReplies={}
  rt.isPrivate=()=>true
  await attempt(valid)
  rt.isPrivate=()=>false
  await exec({action:'accept',id,deliveryId})
  await attempt(valid)
})
test('prior receipt: a late acceptance while checking the owner index expires the prompt',async t=>{
  const {rt,store,agent,begin,exec,id,deliveryId}=await receiptReview(t)
  const current=privateReceipt(),old=oldTimedRequest()
  begin(current,8)
  const linked=store.linked
  let checked=0
  store.linked=async who=>{
    checked++
    await exec({action:'accept',id,deliveryId})
    return linked(who)
  }
  const note=await rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[old,current]})
  assert.equal(checked,1)
  assert.doesNotMatch(note,/prior handoff|issuer review|m-timed-original/)
})
test('prior receipt: a previous question and a linked order are excluded',async t=>{
  const {rt,store,agent,begin}=await receiptReview(t)
  const current=privateReceipt(),old=oldTimedRequest()
  await store.offer({source:'user',botId:'lead',sessionId:'s',inputId:old.source.rpcId,title:'Existing'})
  begin(current,7)
  const note=await rt.board.beforeModel(agent,{sessionId:'s',provider:routes[0],messages:[
    old,msg('这项任务完成了吗？','status'),msg('如果你来统筹。明天早9点前要完成新方案。','example'),current,
  ]})
  assert.match(note,/issuer review/)
  assert.doesNotMatch(note,/prior handoff|m-timed-original|m-status|m-example/)
})

const sameKey = 'peer-2026-asset-stage3'
const priorGoal = '【B→A｜请复核 `SET-3B` 并交付验收报告｜req=' + sameKey + '】'
const resumeGoal = '【B→A｜轻询续接：`SET-3B`】若中断请接续完成第 2 项并交卡（`req=' + sameKey + '`）。'
const sendShape = (text, inputId) => ({
  source:'bot', role:'request', botId:'lead', sessionId:'s', issuerId:'peer', senderSessionId:'p',
  inputId, text, messageId:'m-'+inputId,
})
function incomingGoal(text, inputId) {
  return { ...msg('[B] forwarded\n'+text,inputId),source:{...assignedMessage(inputId).source, senderChatSessionId:'p',independentRequest:true} }
}
async function goalPair(t, provider = routes[0], options = {}) {
  const env = await team(t)
  const {rt, agent, ctx, begin, admit, emit} = env
  const book = [], store = rt.board.store, user = {user:true}
  let lookups = 0
  const lookup = (from,to) => {
    assert.deepEqual(new Set([from,to]),new Set(['lead','peer']))
    lookups++
    return book
  }
  rt.exchangesOf = lookup
  const put = (text,id) => book.push({id,from:'peer',to:'lead',role:'request',text})
  const tool = ctx.registeredTools.get('task_board')
  const finish = async (turn,kind) => {
    emit('turn/end',{turn,reason:{kind}})
    await rt.board.settled()
  }
  const list = () => store.list(user)
  const original = options.original || priorGoal
  const parent = options.parent && await store.offer({source:'user',botId:'peer',sessionId:'p',inputId:'parent',title:'检查产品并汇总'})
  await rt.board.transmit({...sendShape(original,'a'), assignment:true, parentId:parent?.id}, async()=>put(original,'a'))
  const input = incomingGoal(original,'a')
  begin(input,11)
  await admit(provider,input)
  const [first] = parent ? await store.list(user,{ownerId:'lead'}) : await list()
  const call = (action,args={})=>tool.execute({action,id:first.id,...args},{agent})
  await call('plan',{steps:['one','two']})
  await call('step',{index:0,outcome:'first result'})
  if (options.block) await call('block',{reason:'waiting for evidence'})
  await finish(11,options.error?'error':'completed')
  const send = (text=resumeGoal,patch={}) => rt.board.transmit({...sendShape(text,'b'),...patch},async()=>{put(text,'b');return 'queued'})
  const take = async (text=resumeGoal, patch={}) => {
    const next=incomingGoal(text,'b')
    Object.assign(next.source,patch)
    begin(next,12)
    return admit(provider,next)
  }
  return {...env,store,user,first,call,finish,send,take,book,lookup,put,list,lookups:()=>lookups}
}

for (const provider of routes) test('private continuation: reuses the verified original on '+provider,async t=>{
  const {agent,ctx,call,first,finish,send,take,lookups,list,store} = await goalPair(t,provider)
  assert.equal(lookups(),0)
  assert.equal(await send(),'queued')
  assert.equal((await list()).length,1)
  const before=(await list())[0]
  assert.equal(before.additions.length,0)
  const reads=[]
  const tool=ctx.registeredTools.get('task_board')
  const actual=tool.execute
  tool.execute=async(args,exec)=>{
    assert.equal(exec.agent,agent)
    reads.push([args.action,args.id])
    return actual(args,exec)
  }
  const note=await take()
  assert.ok(note.includes(first.id))
  assert.deepEqual(reads,[['get',first.id]])
  const [c]=await list()
  assert.equal(c.id,first.id)
  assert.equal(c.inputId,'a')
  assert.equal(c.issuerId,'peer')
  assert.deepEqual(c.additions.map(r=>[r.inputId,r.messageId,r.text]),[['b','m-b',resumeGoal]])
  assert.deepEqual(c.runs.map(r=>[r.turn,r.inputId]),[[11,'a'],[12,'b']])
  assert.ok(c.runs[1].checkedAt<=c.runs[1].at)
  assert.deepEqual(c.progress,{done:1,total:2})
  assert.equal(c.events.filter(e=>e.action==='register').length,1)
  await call('step',{index:1,outcome:'second result'})
  await call('submit',{summary:'done',evidence:['https://example.test/report']})
  await finish(12,'completed')
  const [after]=await list()
  assert.equal(after.status,'review')
  assert.equal(after.runs[1].closeout.result,'review')
  assert.equal(store.reviewForReply({botId:'peer'},'lead','s','b',Date.now()+1),first.id)
  assert.equal(store.reviewForReply({botId:'peer'},'lead','s','a',Date.now()+1),undefined)
  assert.equal(store.reviewForReply({botId:'lead'},'lead','s','b',Date.now()+1),undefined)
  assert.equal((await list()).length,1)
})

test('private continuation: no duplicate slot even when restarting between delivery and intake',async t=>{
  const original='【B→A｜请复核 `SET-3B` '+ '单'.repeat(110)+' 并交付验收报告｜req='+sameKey+'】'
  const {home,send,lookup,first}=await goalPair(t,routes[0],{original,error:true})
  assert.ok(!first.title.includes(sameKey))
  await send()
  const {rt,begin,admit,emit}=await team(t,home)
  rt.exchangesOf=lookup
  const input=incomingGoal(resumeGoal,'b')
  begin(input,12)
  assert.ok((await admit('direct-api',input)).includes(first.id))
  const card=await onlySaved(home)
  assert.equal(card.status,'blocked')
  assert.equal(card.additions[0].inputId,'b')
  assert.equal(card.steps[0].done,true)
  emit('turn/end',{turn:12,reason:{kind:'error'}})
  await rt.board.settled()
  begin(input,13)
  await assert.rejects(admit('direct-api',input),/replay/)
  const again=await onlySaved(home)
  assert.equal(again.additions.length,1)
  assert.equal(again.runs.length,2)
})

test('private continuation: a failed send leaves no extra work or edit',async t=>{
  const {rt,list}=await goalPair(t)
  const before=await list()
  await assert.rejects(rt.board.transmit(sendShape(resumeGoal,'b'),async()=>{throw new Error('offline')}),/offline/)
  assert.deepEqual(await list(),before)
})
test('private continuation: a completed delivery cannot be reopened by a delayed reminder',async t=>{
  const {send,take,first,store,list}=await goalPair(t)
  await send()
  const owner={botId:'lead'}
  await store.act(owner,{action:'step',id:first.id,index:1,outcome:'resolved'})
  await store.act(owner,{action:'submit',id:first.id,sessionId:'s',summary:'ok',evidence:['https://example.test/file']})
  const before=await list()
  const reply=await take()
  assert.ok(reply.clarification)
  assert.ok(JSON.stringify(reply).includes(first.id))
  assert.deepEqual(await list(),before)
  assert.equal(before.length,1)
  assert.equal(before[0].status,'review')
})
test('private continuation: keep the original owner blocker untouched until an explicit resume',async t=>{
  const {send,take,call,finish,list}=await goalPair(t,routes[0],{block:true})
  await send()
  await take()
  assert.equal((await list())[0].reason,'waiting for evidence')
  await call('resume')
  await finish(12,'error')
  const [c]=await list()
  assert.equal(c.status,'blocked')
  assert.equal(c.runs.length,2)
  assert.equal(c.events.at(-1).by,'host')
})
for (const [key,text] of [
  ['different reference',resumeGoal.replace(sameKey,'peer-2026-asset-stage30')],
  ['different deliverable',resumeGoal.replace('SET-3B','SET-3C')],
  ['new assignment',resumeGoal.replace('轻询续接','请执行独立复核')],
  ['independent handoff',resumeGoal.replace('】','｜req=peer-2026-asset-stage4】')],
  ['explicit additional result',resumeGoal.replace('若中断','另建一张卡。若中断')],
  ['quoted request',resumeGoal.replace('若中断','若中断请接续完成并交卡。\n> 若中断')],
  ['second request in body',resumeGoal+'\n（`req=some-other-link`）'],
  ['unmarked work',resumeGoal.replace('轻询续接','紧急安排')],
]) test('private continuation: exclude '+key,async t=>{
  const {send,list,first}=await goalPair(t)
  await send(text)
  const [old,added]=await list()
  assert.equal(old.id,first.id)
  assert.equal(old.additions.length,0)
  assert.equal(added?.inputId,'b')
})
test('private continuation: a stale sender session cannot suppress registration',async t=>{
  const {send,list}=await goalPair(t)
  await send(resumeGoal,{senderSessionId:'old-peer-session'})
  assert.equal((await list()).length,2)
})
test('private continuation: duplicate ledger targets must not decide which card to use',async t=>{
  const {send,list,put}=await goalPair(t)
  put(priorGoal,'another')
  await send()
  assert.equal((await list()).length,2)
})
test('private continuation: an explicit separate assignment still registers',async t=>{
  const {send,list}=await goalPair(t)
  await send(resumeGoal,{assignment:true})
  assert.equal((await list()).length,2)
})
test('private continuation: losing the submitting receipt during intake cannot reopen review',async t=>{
  const {store,first}=await goalPair(t)
  const owner={botId:'lead'}
  await store.act(owner,{action:'step',id:first.id,index:1,outcome:'done'})
  await store.act(owner,{action:'submit',id:first.id,sessionId:'s',summary:'ok',evidence:['https://example.test/file']})
  const prior=await store.get(owner,first.id)
  await assert.rejects(store.extend(owner,{...sendShape(resumeGoal,'b'),reference:first.id,continuing:'a'}))
  assert.deepEqual(await store.get(owner,first.id),prior)
})
test('private continuation: owner block and unconfirmed manual resume before exit need verification',async t=>{
  const {rt,home,call,first,begin,admit}=await goalPair(t,routes[0],{block:true})
  const later=msg('你好','ordinary')
  begin(later,12)
  await admit('direct-api',later)
  await call('get')
  await call('resume')
  const prior=await onlySaved(home)
  assert.equal(prior.runs[0].closeout.result,'blocked')
  assert.equal((await rt.board.store.get({user:true},first.id)).needsCloseout,undefined)
  const fresh=await team(t,home)
  const store=fresh.rt.board.store
  store.noteInterrupted([])
  assert.equal((await store.get({user:true},first.id)).needsCloseout,true)
  assert.equal((await store.workspace({user:true},{})).cards[0].needsCloseout,true)
  assert.equal((await store.get({botId:'lead'},first.id)).needsCloseout,undefined)
  assert.deepEqual(await onlySaved(home),prior)
  await store.act({botId:'lead'},{action:'progress',id:first.id,outcome:'verified later'})
  assert.equal((await store.get({user:true},first.id)).needsCloseout,undefined)
})

const releaseTask = '【B→A｜排 `SIGN EX-11` 后 · 执行 **`SIGN JOB-42 AAA111 BBB222`**：更新 `12→20`＋重启 `5000`＋验收＋`CHECKED`｜req=publish-job-0042】\n请完成更新并回执 CHECKED。'
const queueNudge = '【B→A｜`JOB-43` 已退回其他同事；请**立即优先完成队列中的 `SIGN JOB-42`（`12→20`，`req=publish-job-0042`）**！】\n提醒：重启 `5000` 前核对当前进程。完成后回执 `CHECKED`。'
const nudgeActor={botId:'lead'}
async function acceptNudgedTask(store,a) {
  await store.act(nudgeActor,{id:a.id,action:'step',index:1,outcome:'updated'})
  const row=await store.act(nudgeActor,{id:a.id,action:'submit',sessionId:'s',summary:'ok',evidence:['message:checked']})
  await store.act({botId:'peer'},{id:a.id,action:'accept',deliveryId:row.deliveries[0].id})
}

for (const provider of routes) test('queue reminder: attach to a verified active request on '+provider,async t=>{
  const {send,take,list,first,finish}=await goalPair(t,provider,{original:releaseTask})
  assert.equal(await send(queueNudge),'queued')
  assert.equal((await list()).length,1)
  await take(queueNudge)
  const rows=await list()
  assert.equal(rows.length,1)
  assert.equal(rows[0].id,first.id)
  assert.deepEqual(rows[0].additions.map(x=>x.text),[queueNudge])
  assert.deepEqual(rows[0].runs.map(x=>x.inputId),['a','b'])
  await finish(12,'completed')
})

test('queue reminder: original accepted before pickup cannot run twice',async t=>{
  const {send,take,list,store,first}=await goalPair(t,routes[0],{original:releaseTask})
  await send(queueNudge)
  await acceptNudgedTask(store,first)
  const before=await list()
  const result=await take(queueNudge)
  assert.ok(result.clarification&&JSON.stringify(result).includes(first.id))
  assert.equal(before.length,1)
  assert.deepEqual(await list(),before)
})

test('queue reminder: a distinct goal still has its own delivery and review',async t=>{
  for (const [text,patch] of [[queueNudge,{assignment:true}],[queueNudge.replace('JOB-42','JOB-47'),{}],
      [queueNudge.replace('12→20','12→21'),{}],[queueNudge.replace('publish-job-0042','publish-job-0044'),{}],
      [queueNudge+' 另请提交独立调查报告。',{}],[queueNudge.replace('完成后','还请生成采购清单。完成后'),{}]]){
    const {send,list}=await goalPair(t,routes[0],{original:releaseTask})
    await send(text,patch)
    assert.equal((await list()).length,2)
  }
})

async function historicalNudge(t,options={}) {
  const {rt,send,take,home,store,first,finish,list,lookup,user}=await goalPair(t,routes[0],{original:releaseTask})
  delete rt.exchangesOf
  await send(queueNudge)
  if(!options.late) {
    await acceptNudgedTask(store,first)
    await new Promise(resolve=>setTimeout(resolve,5))
  }
  await take(queueNudge)
  await finish(12,'completed')
  if(options.late) await acceptNudgedTask(store,first)
  const [a,b]=await list()
  assert.equal(a.status,'done')
  assert.equal(b.reportDue,'progress')
  if(options.progress)await store.act(nudgeActor,{action:'progress',id:b.id,outcome:'different task in progress'})
  const file=join(home,'task-board-v1.json')
  const before=await readFile(file)
  const fresh=await team(t,home)
  const {install:requests}=await import('../src/host/requests.js')
  requests(fresh.rt)
  fresh.rt.exchangesOf=lookup
  const payload={to:'lead',message:queueNudge,reply_to:'me',when:'now',priority:true,
    ...(options.explicit?{assignment:true}:{}),requires_reply:false}
  const stamp=fresh.rt.requestIdentity({caller:'peer',context:'chat',name:'follow-0042',payload})
  const receipt={fingerprint:stamp.print,outcome:options.uncertain?'uncertain':'delivered',at:b.createdAt}
  fresh.rt.state.requests=options.missing?{}:{[stamp.key]:receipt}
  const unchanged=async()=>assert.deepEqual(await readFile(file),before)
  return {...fresh,a,b,user,store:fresh.rt.board.store,unchanged}
}

test('queue reminder: a redelivered historical reminder cannot reclaim execution',async t=>{
  const {a,begin,admit,unchanged}=await historicalNudge(t)
  const copy=incomingGoal(queueNudge,'b')
  begin(copy,13)
  const result=await admit(routes[0],copy)
  assert.ok(result.clarification&&JSON.stringify(result).includes(a.id))
  await unchanged()
})

test('queue reminder: an unused duplicate received after acceptance is retained as history',async t=>{
  const {a,b,user,store,ctx,agent,unchanged}=await historicalNudge(t)
  const list=await store.workspace(user,{})
  assert.equal(list.cards.length,2)
  const next=list.cards.find(c=>c.id===b.id)
  assert.equal(next.foldedInto,a.id)
  assert.equal(next.reminderOf,a.id)
  assert.equal(next.reportDue,undefined)
  assert.equal((await store.get(user,a.id)).sameGoal,b.id)
  assert.equal((await store.get(user,b.id)).reminderOf,a.id)
  assert.equal((await store.get(user,b.id)).deliveries.length,0)
  assert.equal((await store.workspace(user,{countsOnly:true})).stats.report,0)
  assert.equal((await store.workspace(user,{countsOnly:true})).stats.open,0)
  assert.deepEqual((await store.checksFor(nudgeActor,'s',13)).due,[])
  assert.equal(store.reportState(nudgeActor,b.id),undefined)
  const call=async (action,id)=>JSON.parse(await ctx.registeredTools.get('task_board').execute(id?{action,id}:{action},{agent}))
  assert.deepEqual(await call('list'),[])
  assert.equal((await call('get',b.id)).reminderOf,a.id)
  await assert.rejects(store.act(nudgeActor,{action:'progress',id:b.id,outcome:'go'}),/reminder/i)
  await unchanged()
})

for(const option of ['missing','uncertain','explicit','progress','late']){
  test('queue reminder: preserve separate history when '+option,async t=>{
    const {a,b,user,store,unchanged}=await historicalNudge(t,{[option]:true})
    assert.ok((await store.workspace(user,{})).cards.every(c=>!c.foldedInto&&!c.reminderOf))
    assert.equal((await store.get(user,a.id)).sameGoal,undefined)
    assert.equal((await store.get(user,b.id)).status,'doing')
    if(option!=='progress')assert.deepEqual((await store.checksFor(nudgeActor,'s',13)).due,[b.id])
    await unchanged()
  })
}

async function historicalPair(t,{blocked=false,stale=false,own=false}={}) {
  const env=await goalPair(t,routes[0],{error:blocked,block:own})
  const {rt,send,take,home,store,first,finish,list,lookup,user}=env
  delete rt.exchangesOf
  await send()
  await take()
  const [a,b]=await list()
  assert.equal(a.id,first.id)
  assert.equal(b.inputId,'b')
  const owner={botId:'lead'},issuer={botId:'peer'}
  const deliver=async c=>{
    await store.act(owner,{id:c.id,action:'submit',summary:'summary',sessionId:'s',evidence:['file:one','file:two'],
      files:[{index:0,location:'one',stamp:'file-0'},{index:1,location:'two',stamp:stale && c===b?'diff':'file-1'}]})
  }
  if (!blocked && !own) {
    await store.act(owner,{action:'step',id:a.id,index:1,outcome:'second result'})
    await deliver(a)
  }
  await deliver(b)
  await finish(12,'completed')
  const file=join(home,'task-board-v1.json')
  const before=await readFile(file)
  const fresh=await team(t,home)
  const saved=await fresh.rt.board.store.list(user)
  assert.equal(saved.length,2)
  assert.equal(saved[0].id,first.id)
  assert.deepEqual(JSON.parse(JSON.stringify(await list())),JSON.parse(JSON.stringify(saved)))
  const unchanged=async()=>assert.deepEqual(await readFile(file),before)
  fresh.rt.exchangesOf=lookup
  fresh.rt.board.store.noteInterrupted([])
  return {...env,saved,a,b,issuer,owner,user,live:fresh.rt.board.store,fresh,unchanged}
}
test('historical goal: two versions stay accessible with one count and independent reviews',async t=>{
  const {saved,a,b,owner,issuer,user,live,lookups,unchanged}=await historicalPair(t)
  const all=await live.workspace(user,{})
  assert.equal(all.cards.length,2)
  assert.equal(all.cards[1].foldedInto,a.id)
  assert.equal(all.cards[0].foldedInto,undefined)
  assert.equal((await live.get(user,a.id)).sameGoal,b.id)
  assert.equal((await live.get(user,b.id)).sameGoal,a.id)
  assert.equal((await live.get(owner,a.id)).sameGoal,undefined)
  const count=async()=> (await live.workspace(user,{countsOnly:true})).stats
  assert.equal((await count()).review,1)
  assert.equal((await count()).open,1)
  assert.equal(lookups(),1)
  await unchanged()
  assert.deepEqual(await live.list(user),saved)
  await assert.rejects(live.act(user,{action:'accept',id:a.id,deliveryId:saved[0].deliveries[0].id}),/issuer/)
  await live.act(issuer,{action:'accept',id:a.id,deliveryId:saved[0].deliveries[0].id})
  const update=await live.workspace(user,{since:all.version,incremental:true})
  assert.equal(update.patch.length,2)
  assert.equal(update.patch[0].foldedInto,b.id)
  assert.equal(update.patch[1].foldedInto,undefined)
  assert.equal((await live.get(issuer,b.id)).status,'review')
  assert.equal((await count()).review,1)
  await live.act(issuer,{action:'accept',id:b.id,deliveryId:saved[1].deliveries[0].id})
  const last=await live.workspace(user,{})
  assert.equal(last.cards[0].foldedInto,undefined)
  assert.equal(last.cards[1].foldedInto,a.id)
  assert.equal((await count()).open,0)
  assert.equal(lookups(),1)
})
test('historical goal: a host interruption followed by a submitted continuation counts once',async t=>{
  const {a,b,live,user,saved}=await historicalPair(t,{blocked:true})
  const page=await live.workspace(user,{botId:'peer'})
  assert.equal(page.cards[0].foldedInto,b.id)
  const stats=(await live.workspace(user,{countsOnly:true})).stats
  assert.equal(stats.review,1)
  assert.equal(stats.blocked,0)
  assert.equal(stats.open,1)
  assert.equal((await live.get(user,a.id)).status,'blocked')
  assert.deepEqual(await live.list(user),saved)
  assert.equal((await live.workspace({...user,roomId:'r'},{})).cards.length,0)
  await live.act(user,{action:'edit',id:a.id,notes:'investigate separately'})
  const changes=await live.workspace(user,{botId:'peer',since:page.version,incremental:true})
  assert.equal(changes.patch.length,2)
  assert.equal(changes.patch.some(c=>c.foldedInto),false)
  assert.equal((await live.workspace(user,{countsOnly:true})).stats.blocked,1)
})
for (const [name,options] of [['a different file version',{stale:true}],['owner blocker',{own:true}]]) {
  test('historical goal: keep separate for '+name,async t=>{
    const {a,live,user}=await historicalPair(t,options)
    const page=await live.workspace(user,{})
    assert.equal(page.cards.length,2)
    assert.equal(page.cards.some(c=>c.foldedInto),false)
    assert.equal((await live.get(user,a.id)).sameGoal,undefined)
    assert.equal((await live.workspace(user,{countsOnly:true})).stats.open,2)
  })
}
test('historical goal: private participants and missing ledger records keep independent rows',async t=>{
  for (const hidden of [true,false]) {
    const {fresh,live,user,book,lookups}=await historicalPair(t)
    if (hidden) fresh.rt.isPrivate=id=>id==='peer'
    else book.splice(0)
    const page=await live.workspace(user,{})
    assert.equal(page.cards.some(c=>c.foldedInto),false)
    assert.equal((await live.workspace(user,{countsOnly:true})).stats.open,2)
    if (hidden) assert.equal(lookups(),0)
  }
})

for (const afterDelivery of [false,true]) for (const firstInBatch of [false,true]) {
  test('continuation batch: preserve unrelated work, original already submitted=' + afterDelivery + ' first=' + firstInBatch, async t=>{
    const {rt,agent,send,list,begin,emit,first,store,ctx}=await goalPair(t)
    await send()
    if (afterDelivery) {
      const owner={botId:'lead'}
      await store.act(owner,{action:'step',id:first.id,index:1,outcome:'resolved'})
      await store.act(owner,{action:'submit',id:first.id,sessionId:'s',summary:'ok',evidence:['https://example.test/file']})
    }
    const before=await list()
    const tool=ctx.registeredTools.get('task_board')
    const actual=tool.execute, reads=[]
    tool.execute=async(args,exec)=>{
      if (args.action === 'get') reads.push(args.id)
      return actual(args,exec)
    }
    const messages=[incomingGoal(resumeGoal,'b'),msg('请修复独立的导出错误并交付测试结果','other')]
    if (!firstInBatch) messages.reverse()
    begin(messages[0],12)
    emit('user/message',messages[1])
    const note=await rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages})
    const cards=await list()
    assert.equal(cards.length,2)
    const [a,b]=cards
    assert.equal(a.id,first.id)
    assert.equal(b.inputId,'other')
    assert.equal(b.status,'doing')
    assert.ok(note.includes(first.id) && note.includes(b.id))
    assert.deepEqual(reads.sort(),[a.id,b.id].sort())
    if (afterDelivery) {
      assert.deepEqual(a,before[0])
      assert.match(note,/Do not repeat the continuation/)
    } else {
      assert.equal(a.runs.at(-1).inputId,'b')
      assert.equal(a.additions.length,1)
    }
  })
}
test('continuation batch: no partial history rendering when the exchange ledger is unavailable',async t=>{
  const {live,fresh,user}=await historicalPair(t)
  const messages=[]
  fresh.rt.warn=(...args)=>messages.push(args.join(' '))
  fresh.rt.exchangesOf=()=>{throw new Error('sensitive-identifier')}
  for (const countsOnly of [false,true]) {
    const result=await live.workspace(user,{countsOnly})
    if (countsOnly) assert.equal(result.stats.review,2)
    else {
      assert.equal(result.cards.length,2)
      assert.ok(result.cards.every(c=>!c.foldedInto && !c.sameGoal))
    }
  }
  assert.equal(messages.length,1)
  assert.ok(!messages[0].includes('sensitive-identifier'))
})
test('continuation batch: if ledger fails before sending do not enqueue or expose exception details',async t=>{
  const {rt,list,send,book}=await goalPair(t)
  rt.exchangesOf=()=>{ throw new Error('sensitive-identifier') }
  await assert.rejects(send(),error=> error.code==='BOARD_DELIVERY_REFUSED' && !String(error).includes('sensitive-identifier'))
  assert.equal(book.length,1)
  assert.equal((await list()).length,1)
})

for (const relay of ['retried','deferred','resumed','live']) {
  test('continuation replay: preserve an addition after restart before first admission, ' + relay, async t=>{
    const {first,send,home,store}=await goalPair(t)
    await send()
    await store.extend({botId:'lead'},{...sendShape(resumeGoal,'b'),reference:first.id,continuing:'a'})
    const {rt,begin,admit}=await team(t,home)
    const input=incomingGoal(resumeGoal,'b')
    delete input.source.senderChatSessionId
    if (relay!=='live') input.source[relay]=true
    begin(input,12)
    const result=await admit('direct-api',input)
    const all=await rt.board.store.list({user:true})
    assert.equal(all.length,1)
    assert.ok(result.includes(first.id))
    assert.equal(all[0].additions.length,1)
    assert.deepEqual(all[0].runs.map(r=>r.inputId),['a','b'])
  })
}
test('continuation replay: do not turn a changed message into a new task using the same id', async t=>{
  const {first,send,home,store}=await goalPair(t)
  await send()
  await store.extend({botId:'lead'},{...sendShape(resumeGoal,'b'),reference:first.id,continuing:'a'})
  const {rt,begin,admit}=await team(t,home)
  const input=incomingGoal(resumeGoal.replace('SET-3B','SET-3C'),'b')
  begin(input,12)
  await assert.rejects(admit('direct-api',input),/原始补充/)
  const card=await onlySaved(home)
  assert.equal(card.runs.length,1)
  assert.equal(card.additions[0].text,resumeGoal)
  await assert.rejects(rt.board.store.offer([sendShape(resumeGoal,'b')].map(row=>({...row,title:row.text}))),/replay/)
})

async function retryBeforeExit(t, provider, change, accepted = false) {
  const { rt, agent, begin, admit, home } = await team(t)
  const input = oldRequest(Date.now()+60000)
  begin(input,3)
  await admit(provider,input)
  const who = { botId:'lead' }, store = rt.board.store
  const { id } = await onlySaved(home)
  await store.act(who,{ action:'plan', id, steps:['a','b'] })
  await store.act(who,{ action:'step', id, index:0, outcome:'a' })
  const args = { action:'submit', id, sessionId:'s', summary:'Private report', evidence:['message:proof'] }
  const events = [{ type:'turn/start', data:{ turn:3 } }, { type:'user/message', data:input }]
  const call = (callId, action) => ({ type:'tool/call', time:Date.now(),
    data:{ turn:3, name:'task_board', callId, arguments:JSON.stringify(action) } })
  const reply = (callId, text, isError) => ({ type:'tool/result', time:Date.now(), data:{ turn:3, message:{
    role:'tool', toolCallId:callId, source:{ kind:'tool', callId }, isError, content:[{ type:'text',text }] } } })
  const first = call('attempt',args)
  let failure
  await assert.rejects(store.act(who,args),e => {
    failure = reply('attempt', String(e),true)
    return /Checklist incomplete/u.test(e.message)
  })
  const step = { action:'step', id, index:1, outcome:'b' }
  const checked = call('step',step)
  const completed = await store.act(who,step)
  const outcome = reply('step',JSON.stringify({ id, status:completed.status }),false)
  await new Promise(resolve => setTimeout(resolve,10))
  const second = call('corrected',args)
  const saved = await store.act(who,args)
  const [proof] = saved.deliveries
  assert.ok(proof.at > failure.time)
  const ok = reply('corrected',JSON.stringify({ id, status:'review', deliveryId:proof.id }),false)
  const end = { type:'turn/end', time:ok.time+2, data:{ turn:3, reason:disposal } }
  events.push(first,failure,checked,outcome,second,ok,end,{ type:'turn/start',data:{ turn:4 } })
  if (accepted) await store.act({botId:'peer'},{action:'accept',id,deliveryId:proof.id})
  const before=await onlySaved(home)
  if (change) change({ events,first,failure,second,ok,proof })
  agent.session.snapshotEvents = () => events
  const next = { ...input,id:'after',source:{ ...input.source,resumed:true } }
  begin(next,4)
  if (change) {
    await assert.rejects(admit(provider,next),/Task board/u)
    assert.equal(rt.board.warnings.size,1)
  } else {
    const x=await admit(provider,next)
    const text=x.clarification[1].text
    assert.match(text,accepted ? /已验收/u : /已提交/u)
    assert.ok(text.includes(id))
    assert.doesNotMatch(text,/Private|proof|Checklist/u)
    assert.equal(rt.board.warnings.size,0)
  }
  assert.deepEqual(await onlySaved(home),before)
}

for (const route of routes) test('retry before exit: original receipt survives a failed attempt on '+route,
  async t=>retryBeforeExit(t,route))
test('retry before exit: never reopen a delivery after acceptance',async t=>{
  await retryBeforeExit(t,routes[0],undefined,true)
})
test('retry before exit: ambiguous, conflicting and partial results still require verification',async t=>{
  for (const change of [
    o=>o.events.splice(3,1),
    o=>o.events.splice(3,0,o.failure),
    o=>o.events.splice(7,0,o.failure),
    o=>o.events.splice(8,0,o.first),
    o=>o.events.splice(7,1),
    o=>{o.failure.data.message.isError=false},
    o=>{delete o.failure.data.message.isError},
    o=>{o.failure.data.message.source.callId='other'},
    o=>{o.failure.data.message.toolCallId='other'},
    o=>{o.failure.data.message.role='assistant'},
    o=>{o.failure.data.turn++},
    o=>{o.failure.data.error='bad result'},
    o=>{o.failure.time=o.proof.at},
    o=>{o.failure.time=o.second.time+1},
    o=>{o.failure.time=o.first.time-1},
    o=>{o.second.data.callId=o.first.data.callId
        o.ok.data.message.toolCallId=o.first.data.callId
        o.ok.data.message.source.callId=o.first.data.callId},
    o=>{o.ok.data.message.isError=true},
    o=>{o.ok.data.message.content[0].text='{}'},
    o=>{o.ok.data.message.content[0].text=o.failure.data.message.content[0].text},
  ]) await retryBeforeExit(t,routes[0],change)
})

// 正常接到另一项任务时，负责人可在同一回合手动恢复原卡。旧卡的进度、退出和交付范围不能串到新卡。
for (const provider of routes) test('concurrent review: manual progress remains distinct through a second task on '+provider,async t => {
  const {rt,agent,begin,emit,admit,ctx}=await team(t)
  const api=ctx.registeredTools.get('task_board')
  const call=(action,id,payload={}) => api.execute({action,id,...payload},{agent})
  const user={ user:true }, store=rt.board.store
  const stop=async (turn,reason) => {
    emit('turn/end',{turn,reason})
    await rt.board.settled()
  }
  const message=oldRequest(Date.now()+60000)
  begin(message,1)
  await admit(provider,message)
  const [first] = await store.list(user)
  await call('plan',first.id,{steps:['inspect','build','publish','report']})
  await stop(1,disposal)
  const original=await store.get(user,first.id)
  assert.equal(original.status,'blocked')
  store.noteInterrupted([{sessionId:'s',record:{botId:'lead',turn:1,since:first.runs[0].at,startSeq:2,
    trigger:{role:'request',senderSessionId:'peer',exchangeId:first.inputId}}}])
  const other={...msg('[peer] Next request\n请修复无关的计时器并提交回归结果','second-input'),
    source:{...message.source,exchangeId:'separate-goal'}}
  begin(other,3)
  await admit(provider,other)
  const entries=await store.list(user)
  assert.equal(entries.length,2)
  const second=entries[1]
  assert.equal(second.status,'doing')
  await call('plan',second.id,{steps:['audit','fix']})
  await call('resume',first.id)
  await call('step',first.id,{index:0,outcome:'Verified'})
  await call('step',first.id,{index:1,outcome:'Built'})
  await call('progress',first.id,{outcome:'Checking release'})
  await call('step',first.id,{index:2,outcome:'Released'})
  await call('block',second.id,{reason:'Waiting for evidence'})
  await stop(3,{kind:'completed'})
  const row=await store.get(user,first.id)
  assert.equal(row.status,'doing')
  assert.deepEqual(row.progress,{done:3,total:4})
  assert.equal(row.recoveryPending,undefined)
  assert.equal(row.reportDue,undefined)
  assert.deepEqual(row.runs,original.runs)
  const snapshot=await store.workspace(user,{})
  assert.equal(snapshot.cards.find(c => c.id===first.id).recoveryPending,undefined)
  assert.equal(snapshot.cards.find(c => c.id===second.id).status,'blocked')
})

for (const provider of routes) test('manual progress after boot: new owner step supersedes the saved turn on '+provider,async t=>{
  const {rt,first,call,read,finish,home}=await manualHandoff(t,provider)
  const run=first.runs[0]
  const store=rt.board.store, user={ user:true }
  store.noteInterrupted([{sessionId:'s',record:{botId:'lead',turn:4,since:run.at,startSeq:2,
    trigger:{role:'request',senderSessionId:'peer',exchangeId:first.inputId}}}])
  const before=await store.workspace(user,{})
  assert.equal(before.cards[0].status,'blocked')
  await call('resume')
  await call('step',{index:0,outcome:'verified first item'})
  const next=await store.workspace(user,{ since:before.version,incremental:true })
  assert.equal(next.patch.length,1)
  assert.equal(next.patch[0].status,'doing')
  assert.equal(next.patch[0].recoveryPending,undefined)
  const actual=await read()
  assert.equal(actual.recoveryPending,undefined)
  assert.equal(actual.needsCloseout,undefined)
  assert.equal(actual.progress.done,1)
  assert.deepEqual((await onlySaved(home)).runs,first.runs)
  await finish(6,'error')
  assert.equal((await read()).status,'blocked')
})

const startedGoal = '【B→A｜交付：**`BOX-4A`（`8 → 14`，限定样例包 `SET-2`）** 按旧版 `BOX-3A` 核对｜req='+sameKey+'】请整理并交付。'
const stampedGoal = '【B→A｜`03:36` 重启后接续：**`BOX-4A`（`8→14`）**】实核已有部分成果，请勿重做已完成件，直接接续完成剩余核对并交卡（`req='+sameKey+'`）。'
for (const provider of routes) test('stamped continuation: keep original ledger and steps on '+provider,async t=>{
  const {send,take,first,list,lookups}=await goalPair(t,provider,{original:startedGoal})
  assert.equal(await send(stampedGoal,{assignment:false}),'queued')
  assert.equal((await list()).length,1)
  assert.equal((await list())[0].additions.length,0)
  const result=await take(stampedGoal,{assignment:false})
  assert.ok(result.includes(first.id))
  const rows=await list()
  assert.equal(rows.length,1)
  assert.equal(rows[0].id,first.id)
  assert.equal(rows[0].steps[0].done,true)
  assert.equal(rows[0].runs.length,2)
  assert.equal(rows[0].additions.length,1)
  assert.equal(rows[0].additions[0].text,stampedGoal)
  assert.ok(lookups()>0)
})
for(const [key,text,override] of [
  ['different first target',stampedGoal.replace('BOX-4A','BOX-3A')],
  ['different range',stampedGoal.replace('8→14','8→18')],
  ['ambiguous original target',stampedGoal,startedGoal.replace('交付：','`BOX-4A`（`4→10`）及交付：')],
  ['other request in details',stampedGoal.replace('实核','同时独立处理 `BOX-9`。实核')],
  ['same final number only',stampedGoal.replace('8→14','9→14')],
  ['missing range in prior',stampedGoal,startedGoal.replace('`8 → 14`','旧版')],
  ['request in heading',stampedGoal.replace('】','｜req=new-second-request】')],
  ['separate assignment',stampedGoal.replace('实核','另建一张卡。实核')],
  ['two outputs',stampedGoal.replace('实核','再做一项独立复核。实核')],
  ['different id',stampedGoal.replace(sameKey,'priority-new-asset')],
  ['second target',stampedGoal.replace('】','＋ 顺接 **`BOX-3A` 核对**】')],
  ['invalid time',stampedGoal.replace('03:36','28:61')],
  ['new owner work',stampedGoal.replace('重启后接续','重启后任务')],
]) test('stamped continuation: exclude '+key,async t=>{
  const {send,list}=await goalPair(t,routes[0],{original:override||startedGoal})
  await send(text,{assignment:false})
  const rows=await list()
  assert.equal(rows.length,2)
  assert.equal(rows[0].additions.length,0)
  assert.equal(rows[1].inputId,'b')
})
test('stamped continuation: an explicit formal assignment keeps its own receipt',async t=>{
  const {send,list}=await goalPair(t,routes[0],{original:startedGoal})
  await send(stampedGoal,{assignment:true})
  assert.equal((await list()).length,2)
})

for (const provider of routes) test('structured intake: reserve, read and start one numbered request on '+provider,async t=>{
  const {send,take,list} = await goalPair(t,provider)
  const text = '【B→A｜本轮候选目录】样本就绪。\n1. 先保留原始样本。\n2. 输入两组数据。\n3. 交付：对照表和说明。'
  assert.equal(await send(text,{assignment:false}),'queued')
  const before=await list()
  assert.equal(before.length,2)
  const ticket=before.find(c=>c.inputId==='b')
  assert.equal(ticket.status,'pending')
  assert.equal(ticket.delivery,'sent')
  const result=await take(text,{assignment:false})
  assert.ok(result.includes(ticket.id))
  const row=(await list()).find(c=>c.id===ticket.id)
  assert.equal(row.status,'doing')
  assert.equal(row.runs.length,1)
  assert.ok(row.runs[0].checkedAt<=row.registeredAt && row.registeredAt<=row.runs[0].at)
  assert.deepEqual(row.events.slice(0,5).map(e=>e.action),['offer','sent','delivered','register','start'])
  assert.equal((await list()).length,2)
})

for (const provider of routes) test('checklist receipt: ' + provider + ' identifies checked and open steps without another read', async t => {
  const { rt, ctx, agent, begin, admit } = await team(t)
  const input = msg('排查会话切换问题并交付测试报告', 'checklist')
  begin(input)
  await admit(provider, input)
  const [card] = await rt.board.store.list({ user:true })
  const tool = ctx.registeredTools.get('task_board')
  const call = async (action, args) => JSON.parse(await tool.execute({ id:card.id, action, ...args }, { agent }))
  const steps = ['查明原因','修复','验证','交付']
  const plan = await call('plan', { steps })
  assert.deepEqual(plan.checklist, {
    openIndexes:[0,1,2,3], firstOpen:{ index:0, text:steps[0] }, remainingRequired:0,
  })
  await call('step', { index:0, outcome:'已定位' })
  const later = await call('step', { index:2, outcome:'独立核验通过' })
  assert.deepEqual(later.progress, { done:2, total:4 })
  assert.deepEqual(later.checklist, {
    checked:{ index:2, text:steps[2] }, openIndexes:[1,3], firstOpen:{ index:1, text:steps[1] }, remainingRequired:0,
  })
  const repeat = await call('step', { index:2, outcome:'独立核验通过' })
  assert.deepEqual(repeat, later)
  const filled = await call('step', { index:1, outcome:'修复已保存' })
  assert.deepEqual(filled.checklist.firstOpen, { index:3, text:'交付' })
  const finished = await call('step', { index:3, outcome:'报告已准备' })
  assert.deepEqual(finished.checklist, { checked:{ index:3, text:'交付' }, openIndexes:[], remainingRequired:0 })
  assert.equal(finished.status, 'doing')
  const saved = await rt.board.store.get({ user:true },card.id)
  assert.equal(saved.deliveries.length,0)
  assert.equal(saved.events.filter(e=>e.action==='step').length,4)
  assert.equal(saved.checklist,undefined)
})

test('checklist receipt: a child is tracked separately and cannot be completed by its parent index', async t => {
  const { rt, store, exec, id, child } = await issuerDependency(t)
  const assigned = await child('private child')
  await exec({ action:'plan', id, steps:['独立验证'] })
  const reply = await exec({ action:'step', id, index:0, outcome:'已核对' })
  assert.deepEqual(reply.progress, { done:1, total:2 })
  assert.deepEqual(reply.checklist,{ checked:{ index:0, text:'独立验证' }, openIndexes:[], remainingRequired:1 })
  assert.doesNotMatch(JSON.stringify(reply),/private child/)
  await assert.rejects(exec({ action:'step', id, index:1, outcome:'代签' }),/Invalid task step/)
  await rt.board.stopped('peer',['private child'],'Superseded by issuer')
  const held = await exec({ action:'plan', id, steps:['独立验证'] })
  assert.equal(held.checklist.remainingRequired,1)
  assert.deepEqual(held.checklist.openIndexes,[])
  assert.equal((await store.get({user:true},assigned.id)).required,true)
  await exec({ action:'waive', id:assigned.id, reason:'已核准转为可选' })
  const after = await exec({ action:'plan', id, steps:['独立验证'] })
  assert.equal(after.checklist.remainingRequired,0)
})

test('checklist receipt: an added plan uses stored indices and bounds long text on resume', async t => {
  const { exec, id } = await issuerDependency(t)
  const name = '核'.repeat(95) + '🔍'.repeat(80) + 'omit-tail'
  await exec({ action:'plan', id, steps:['复核',name] })
  await exec({ action:'step', id, index:0, outcome:'已核对' })
  const add = await exec({ action:'plan', id, steps:['复核', ...Array.from({length:98},(_,i)=>'逐项检查'+i)] })
  await exec({ action:'block', id, reason:'外部暂不可用' })
  const resume = await exec({ action:'resume', id })
  assert.deepEqual(resume.checklist,add.checklist)
  assert.equal(resume.checklist.firstOpen.index,1)
  assert.equal(resume.checklist.firstOpen.truncated,true)
  assert.doesNotMatch(JSON.stringify(resume),/omit-tail|逐项检查/)
  assert.ok(resume.checklist.firstOpen.text.isWellFormed())
  assert.ok([...resume.checklist.firstOpen.text].length<=96)
  assert.deepEqual(resume.checklist.openIndexes,Array.from({length:99},(_,i)=>i+1))
  assert.ok(JSON.stringify(resume).length<800)
  const next = await exec({ action:'step', id, index:1, outcome:'已查' })
  assert.deepEqual(next.checklist.checked,add.checklist.firstOpen)
  assert.deepEqual(next.checklist.firstOpen,{ index:2,text:'逐项检查0' })
})

test('checklist receipt: incomplete submission stays rejected and unplanned progress keeps its existing receipt', async t => {
  const { exec, store, id } = await issuerDependency(t)
  const plain = await exec({ action:'progress', id, outcome:'查清入口' })
  assert.deepEqual(plain,{ id, status:'doing', progress:{done:0,total:0} })
  const plan = await exec({ action:'plan', id, steps:['复查','整改'] })
  await assert.rejects(exec({ action:'submit',id,summary:'结论',evidence:['message:next'] }),/Checklist incomplete.*0, 1/)
  const current = await store.get({user:true},id)
  assert.equal(current.deliveries.length,0)
  assert.deepEqual(current.progress,plan.progress)
  assert.deepEqual(plan.checklist.openIndexes,[0,1])
})

test('checklist receipt: a private view cannot edit a blocked group plan or echo its steps', async t => {
  const { rt, ctx, agent } = await team(t)
  const { store } = rt.board
  rt.roomOf = id => id === 'room' ? { members:['lead','peer'] } : undefined
  const who = { botId:'lead',roomId:'room' }
  const { id } = await store.offer({ ...who, source:'room', inputId:'room-input', sessionId:'s', title:'核验交付' })
  await store.act(who,{ action:'register',id,steps:['群内复核'] })
  await store.admit(who,{ id,inputId:'room-input',sessionId:'s',runId:'room-run' })
  const exec = async args => JSON.parse(await ctx.registeredTools.get('task_board').execute({id,...args},{agent}))
  await store.interrupted('room-run',[id],'aborted')
  const blocked = await store.get({user:true},id)
  await assert.rejects(exec({action:'plan',steps:['跨范围追加']}),/Task blocked/)
  await assert.rejects(exec({action:'step',index:0,outcome:'未恢复'}),/Task blocked/)
  assert.deepEqual(await store.get({user:true},id),blocked)
  rt.activeRoomOf = () => ({ roomId:'room' })
  const resumed = await exec({action:'resume'})
  assert.deepEqual(resumed.checklist.firstOpen,{index:0,text:'群内复核'})
  rt.activeRoomOf = () => undefined
  const existing = await exec({action:'plan',steps:['群内复核']})
  assert.equal(existing.checklist,undefined)
  assert.doesNotMatch(JSON.stringify(existing),/群内复核/u)
  rt.activeRoomOf = () => ({ roomId:'other' })
  await assert.rejects(exec({action:'step',index:0,outcome:'跨群回报'}),/Task unavailable/)
  assert.deepEqual((await store.get({user:true},id)).progress,{done:0,total:1})
})

const namedMerge = id => '【B 10:09 重启唤醒＋并案补充｜'+id+'】原任务 `'+id+'` 受阻，请继续处理并交付报告。\n' +
  '同时请将样本「补充数据」的证据并入本次只读诊断，一并回传结论。'
for (const provider of routes) test('named supplement: one child and one review on '+provider,async t=>{
  const {first,send,take,call,finish,store,user,list}=await goalPair(t,provider,{parent:true,error:true})
  const text=namedMerge(first.id)
  assert.ok(first.parentId)
  const initial=await list()
  assert.equal(initial.length,2)
  assert.equal(await send(text),'queued')
  assert.deepEqual(await list(),initial)
  const note=await take(text)
  assert.ok(note.includes(first.id))
  const get=()=>store.get(user,first.id)
  const c=await get()
  assert.equal(c.parentId,first.parentId)
  assert.equal(c.required,true)
  assert.equal(c.status,'blocked')
  assert.deepEqual(c.additions.map(a=>[a.inputId,a.text]),[['b',text]])
  assert.deepEqual(c.runs.map(a=>[a.turn,a.inputId]),[[11,'a'],[12,'b']])
  assert.deepEqual(c.progress,{done:1,total:2})
  assert.equal((await store.get({botId:'lead'},first.id)).parentId,undefined)
  await call('resume')
  await call('step',{index:1,outcome:'combined results'})
  await assert.rejects(call('submit',{summary:'one report',evidence:['message:proof']}),/Task evidence unavailable/)
  await call('submit',{summary:'one report',evidence:['https://example.test/report']})
  await finish(12,'completed')
  const out=await get()
  assert.equal(out.status,'review')
  assert.equal(out.deliveries.length,1)
  assert.equal(out.events.filter(e=>e.action==='register').length,1)
  assert.equal(store.reviewForReply({botId:'peer'},'lead','s','b',Date.now()+1),first.id)
  assert.equal((await list()).length,2)
})

test('named supplement: a pending review stays with its issuer',async t=>{
  const {first,send,take,store,list}=await goalPair(t)
  const text=namedMerge(first.id)
  await send(text)
  const owner={botId:'lead'}
  await store.act(owner,{action:'step',id:first.id,index:1,outcome:'ready'})
  await store.act(owner,{action:'submit',id:first.id,sessionId:'s',summary:'done',evidence:['message:test']})
  const snapshot=await list()
  assert.equal(snapshot.length,1)
  assert.ok((await take(text)).clarification)
  assert.deepEqual(await list(),snapshot)
})

test('named supplement: evidence must match the original request exactly',async t=>{
  for (const mutate of [
    book=>book.splice(0), book=>book.push({...book[0]}), book=>{book[0].from='other'},
    book=>{book[0].to='other'}, book=>{book[0].role='reply'}, book=>{book[0].text='changed'},
  ]) {
    const {first,book,send,list}=await goalPair(t)
    mutate(book)
    await send(namedMerge(first.id))
    assert.equal((await list()).length,2)
  }
})

test('named supplement: explicit separate work or ambiguous references stay separate',async t=>{
  for (const modify of [
    text=>text+'另建新卡，单独交付日志。',text=>text+'再交一份独立报告。',text=>text+'同时检查 T-0abcdefefabc。',
    text=>text.replace('并入本次','不要并入本次'),text=>text.replace('并案补充','独立复核'),
    text=>text.replace('并入本次','请勿合入本次'),text=>text+'请分别提交两份结果。',
    text=>text.replace('同时请将','> 同时请将'),text=>text+'\n示例，另派新单。',
  ]) {
    const {first,send,list}=await goalPair(t)
    await send(modify(namedMerge(first.id)))
    assert.equal((await list()).length,2)
  }
})

test('named supplement: failed transmission and explicit assignment preserve the original',async t=>{
  const {rt,first,send,list,store,user}=await goalPair(t)
  const text=namedMerge(first.id), before=await store.get(user,first.id)
  await assert.rejects(rt.board.transmit(sendShape(text,'b'),async()=>{throw new Error('offline')}),/offline/)
  assert.equal((await list()).length,1)
  await send(text,{assignment:true})
  assert.equal((await list()).length,2)
  assert.deepEqual(await store.get(user,first.id),before)
})

async function historicalSupplement(t, option='') {
  const {rt,first,store,home,send,take,list,lookup,user,finish}=await goalPair(t,routes[0],{parent:true,error:true})
  const text=namedMerge(first.id)
  delete rt.exchangesOf
  await send(text)
  await take(text)
  const [parent,a,b]=await list()
  assert.equal(a.id,first.id)
  assert.equal(parent.id,a.parentId)
  assert.equal(b.inputId,'b')
  const owner={botId:'lead'},issuer={botId:'peer'}
  await store.act(owner,{action:'resume',id:a.id})
  await store.act(owner,{action:'step',id:a.id,index:1,outcome:'finished'})
  for (const c of [b,a]) {
    const file=c===a?'main':'extras'
    await store.act(owner,{action:'submit',id:c.id,summary:'findings',sessionId:'s',
      evidence:['file:common','file:'+file],files:[
        {index:0,location:'common',stamp:option==='stale' && c===b?'v2':'v1'},
        {index:1,location:file,stamp:file},
      ]})
  }
  await finish(12,'completed')
  const path=join(home,'task-board-v1.json')
  const before=await readFile(path)
  const fresh=await team(t,home)
  const {install:requests}=await import('../src/host/requests.js')
  requests(fresh.rt)
  fresh.rt.exchangesOf=lookup
  const stamp=fresh.rt.requestIdentity({caller:'peer',context:'chat',name:'merge-0021',payload:{
    to:'lead',message:text,reply_to:'me',when:'now',priority:true,requires_reply:false,
    ...(option==='separate'?{assignment:true}:{}),
  }})
  const receipt={fingerprint:stamp.print,outcome:'delivered',at:b.createdAt}
  fresh.rt.state.requests=option==='missing'?{}:{[stamp.key]:receipt}
  if (option==='cancelled') fresh.rt.state.canceledDirectReplies={a:true}
  const unchanged=async()=>assert.deepEqual(await readFile(path),before)
  return {a,b,issuer,owner,user,live:fresh.rt.board.store,unchanged}
}

test('named history: keep both decisions visible until both have been accepted',async t=>{
  const {a,b,user,issuer,owner,live,unchanged}=await historicalSupplement(t)
  const both=await live.workspace(user,{})
  const main=await live.get(user,a.id), extra=await live.get(user,b.id)
  assert.equal(main.sameGoal,b.id)
  assert.equal(extra.sameGoal,a.id)
  assert.equal(both.cards.some(c=>c.foldedInto),false)
  assert.notDeepEqual(main.deliveries[0].evidence,extra.deliveries[0].evidence)
  assert.equal((await live.get(owner,b.id)).sameGoal,undefined)
  assert.equal((await live.get(issuer,b.id)).sameGoal,undefined)
  assert.equal((await live.workspace(user,{countsOnly:true})).stats.review,2)
  await unchanged()
  await live.act(issuer,{action:'accept',id:a.id,deliveryId:main.deliveries[0].id})
  assert.equal((await live.get(user,b.id)).foldedInto,undefined)
  assert.equal((await live.workspace(user,{countsOnly:true})).stats.review,1)
  const partial=await live.workspace(user,{})
  await live.act(issuer,{action:'accept',id:b.id,deliveryId:extra.deliveries[0].id})
  const last=await live.workspace(user,{incremental:true,since:partial.version})
  assert.equal(last.patch.find(c=>c.id===b.id).foldedInto,a.id)
  assert.ok(last.patch.some(c=>c.id===a.parentId))
  assert.equal((await live.get(user,b.id)).deliveries[0].evidence[1],'file:extras')
  assert.equal((await live.get(user,a.id)).sameGoal,b.id)
  assert.equal((await live.workspace(user,{countsOnly:true})).stats.review,0)
})
for (const kind of ['separate','missing','stale','cancelled']) test('named history: no implicit link when '+kind,async t=>{
  const {a,b,user,live,unchanged}=await historicalSupplement(t,kind)
  assert.equal((await live.get(user,a.id)).sameGoal,undefined)
  assert.equal((await live.get(user,b.id)).sameGoal,undefined)
  assert.equal((await live.workspace(user,{countsOnly:true})).stats.review,2)
  await unchanged()
})

const clockAndCatalog = () => [
  { ...msg('time','clock'), source:{kind:'time-context',form:'snapshot',sections:[]} },
  { ...msg('clock','local-clock'), source:{kind:'ds-bot-time-context',form:'snapshot',sections:[]} },
  { ...msg('catalog','catalog'), source:{kind:'skill-catalog',form:'catalog',entries:[]} },
  { ...msg('changed','update'), source:{kind:'skill-catalog',form:'catalog',entries:[],update:true} },
]
for (const provider of routes) test('board context: a clock snapshot does not displace a recovered request on '+provider,async t=>{
  for (const accept of [true,false]) {
    const {rt,next,read,emit,admit,card}=await laterDelivery(t,{accept})
    emit('turn/start',{turn:8})
    emit('user/message',next)
    emit('user/message',clockAndCatalog()[0])
    const before=await read()
    const answer=await admit(provider,next)
    const text=answer.clarification?.find(x=>x.type==='text-delta')?.text
    assert.ok(text?.includes(card.id))
    assert.match(text,accept?/已验收/u:/已提交/u)
    assert.equal(rt.board.warnings.size,0)
    assert.deepEqual(await read(),before)
  }
})
test('board context: native clock and skill catalogs do not clear issuer review',async t=>{
  for (const snapshot of clockAndCatalog()) {
    const {rt,agent,begin,emit,store,issuer,id}=await receiptReview(t)
    const input=privateReceipt()
    const before=await store.get(issuer,id)
    begin(input)
    emit('user/message',snapshot)
    const note=await rt.board.beforeModel(agent,{provider:routes[2],sessionId:agent.id,
      messages:[input,snapshot],nativeDelivery:{admittedIds:[input.id]}})
    assert.match(note,/issuer review/u)
    assert.ok(note.includes(id))
    assert.deepEqual(await store.get(issuer,id),before)
  }
})
test('board context: catalog updates between admission and submit keep the original reply',async t=>{
  const {current,submit,get,emit,finish}=await twoDeliveries(t,routes[3])
  const summary='本次检查和报告已经完成'
  for (const snapshot of clockAndCatalog()) emit('user/message',snapshot)
  await submit(current.id,summary)
  await finish(summary)
  assert.equal((await get(current.id)).status,'review')
})
test('board context: do not ignore uncertain sources or a real later input',async t=>{
  for (const source of [{kind:'other',form:'snapshot',sections:[]},
    {kind:'skill-catalog',form:'update',entries:[]},{kind:'skill-catalog',form:'catalog'},
    {kind:'time-context',form:'snapshot',sections:[],senderSessionId:'peer'},
    {kind:'user-question-reply'},privateReceipt().source]) {
    const {next,read,emit,admit}=await laterDelivery(t,{accept:true})
    emit('turn/start',{turn:8})
    emit('user/message',next)
    emit('user/message',{...msg('other','other'),source})
    emit('user/message',clockAndCatalog()[0])
    const before=await read()
    await assert.rejects(admit(routes[1],next),/Task board/u)
    assert.deepEqual(await read(),before)
  }
})

async function recoverMerged(t,option) {
  const {rt,agent,begin,admit,emit,ctx}=await team(t)
  const original=incomingGoal(priorGoal,'a')
  const entries=[{id:'a',from:'peer',to:'lead',role:'request',text:priorGoal}]
  rt.exchangesOf=()=>entries
  begin(original,11)
  await admit(routes[0],original)
  const read=()=>rt.board.store.list({user:true})
  const [first]=await read()
  const exit={turn:11,reason:disposal}
  emit('turn/end',exit)
  await rt.board.settled()
  const text=namedMerge(first.id)
  await rt.board.transmit(sendShape(text,'b'),async()=>entries.push({...entries[0],id:'b',text}))
  const extra=incomingGoal(text,'b')
  begin(extra,12)
  await admit(routes[0],extra)
  const call=args=>ctx.registeredTools.get('task_board').execute({id:first.id,...args},{agent})
  await call({action:'resume'})
  await call({action:'submit',summary:'combined',evidence:['https://example.test/both']})
  emit('turn/end',{turn:12,reason:{kind:'completed'}})
  await rt.board.settled()
  const [submitted]=await read()
  if (option==='accepted') await rt.board.store.act({botId:'peer'},
    {id:first.id,action:'accept',deliveryId:submitted.deliveries[0].id})
  if (option==='revoked') rt.state.canceledDirectReplies={b:true}
  const log=[
    {type:'turn/start',data:{turn:11}}, {type:'user/message',data:original},
    {type:'turn/end',data:option==='regular'?{turn:11,reason:{kind:'completed'}}:exit},
    {type:'turn/start',data:{turn:12}}, {type:'user/message',data:extra},
    {type:'turn/end',data:{turn:12,reason:{kind:'completed'}}},
    {type:'turn/start',data:{turn:13}},
  ]
  agent.session.snapshotEvents=()=>log
  const recovery={...original,id:'recovered',source:{...original.source,resumed:true}}
  begin(recovery,13)
  emit('user/message',clockAndCatalog()[0])
  return {rt,read,first,start:()=>admit(routes[1],recovery)}
}
for (const state of ['submitted','accepted']) test('merged recovery: '+state+' supplement retires the original queued restore',async t=>{
  const {read,rt,first,start}=await recoverMerged(t,state)
  const before=await read()
  assert.equal(before.length,1)
  assert.equal(before[0].runs.length,2)
  const response=await start()
  const text=response.clarification?.find(x=>x.type==='text-delta')?.text
  assert.ok(text?.includes(first.id))
  assert.match(text,state==='accepted'?/已验收/u:/已提交/u)
  assert.equal(rt.board.warnings.size,0)
  assert.deepEqual(await read(),before)
})
for (const state of ['revoked','regular']) test('merged recovery: leave unverified when '+state,async t=>{
  const {read,start}=await recoverMerged(t,state)
  const before=await read()
  await assert.rejects(start(),/Task board/u)
  assert.deepEqual(await read(),before)
})

test('status digest: the host can deliver a report without a card and still accept a new request', async t => {
  const {rt,begin,admit}=await team(t)
  const text='【工作快报｜免回知悉】现已核实，归档根 **\x6012 → 13\x60**，其余均相符。'
  const source={kind:'bot',senderSessionId:'peer',role:'request',exchangeId:'batch'}
  const incoming={...msg(text),source}
  const offer={botId:'lead',issuerId:'peer',sessionId:'s',source:'bot',role:'request',inputId:'batch',text}
  const sent=[]
  for (const [inputId,body] of [['batch',text],['another',text+'请签 \x60SIGN BATCH-13\x60。']]) {
    await rt.board.transmit({...offer,inputId,text:body},async()=>{ sent.push(inputId); return 'queued' })
    if (inputId==='batch') {
      begin(incoming)
      await admit('local-codex-cli',incoming)
      assert.deepEqual(await rt.board.store.list({user:true}),[])
    }
  }
  assert.deepEqual(sent,['batch','another'])
  const rows=await rt.board.store.list({user:true})
  assert.deepEqual(rows.map(c=>[c.inputId,c.status]),[['another','pending']])
})

test('status digest: room targeting separates the report from the next assignment', async t => {
  const {rt}=await team(t)
  const room={id:'r',members:['lead','peer']}
  rt.roomOf=id=>id==='r' && room
  const note='@A 【本组进展】已核实，归档根 **\x6018 → 19\x60**。'
  const receive=(seq,text,who)=>rt.board.roomInputs(room,who,[{record:{botId:'peer',seq,text},mentioned:[rt.botOf('lead')]}])
  for (const who of [undefined,'lead']) assert.deepEqual(await receive(5,note,who),[])
  assert.deepEqual(await rt.board.store.list({user:true}),[])
  const order=note+'请检查并回传报告。'
  await receive(6,order,undefined)
  const [id]=await receive(6,order,'lead')
  assert.deepEqual((await rt.board.store.list({user:true})).map(c=>[c.id,c.issuerId]),[[id,'peer']])
})

for (const provider of routes) test('brief delivery: one submission after automatic intake on '+provider, async t => {
  const {rt,agent,begin,admit,ctx,emit} = await team(t)
  const request = msg('可以，把具体问题和优化修复建议发我')
  const tool = ctx.registeredTools.get('task_board')
  const calls = []
  const execute = tool.execute
  tool.execute = async (args,exec) => { calls.push(args.action); return execute(args,exec) }
  begin(request)
  const prompt = await admit(provider,request)
  const [row] = await rt.board.store.list({user:true})
  assert.equal(row.status,'doing')
  assert.match(prompt,/No extra get, plan or step needed/u)
  assert.ok(prompt.includes(row.id))
  const summary = 'A verified list of issues and recommendations.'
  await tool.execute({action:'submit',id:row.id,summary,evidence:['message:next']},{agent})
  emit('assistant/message',{turn:1,message:{role:'assistant',id:'final',content:[{type:'text',text:summary}]}})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const card = await rt.board.store.get({user:true},row.id)
  assert.equal(card.status,'review')
  assert.deepEqual(calls.filter(k=>k!=='closeout'),['get','register','submit'])
  assert.deepEqual(card.deliveries[0].evidence,['message:final'])
})

test('brief delivery: a prior decision, a status question and receipts do not request new work',async t=>{
  const {rt,begin,admit,emit} = await team(t)
  let n=0
  for (const text of ['1A 2A 3A','新的任务看板功能怎么样？有什么问题吗','收到，已转交。']) {
    const input=msg(text,'u'+ ++n)
    begin(input,n)
    assert.doesNotMatch(await admit(routes[0],input),/No extra get|registered these tasks/u)
    emit('turn/end',{turn:n,reason:{kind:'completed'}})
    await rt.board.settled()
  }
  assert.equal((await rt.board.store.list({user:true})).length,0)
})

test('brief delivery: older reviews stay searchable and eligible recent ones share an issuer cooldown',async t=>{
  let clock=Date.now()
  t.mock.method(Date,'now',()=>clock)
  const {store,issuer,owner,id,exec,begin,admit,emit,rt,submit}=await receiptReview(t)
  clock+=86400000
  for(let i=0;i<4;i++){
    const inputId='prior-'+i
    const {id}=await store.offer({source:'bot',title:'Earlier order',inputId,sessionId:'private-session',botId:owner.botId,issuerId:issuer.botId})
    await store.act(owner,{action:'register',id})
    await store.admit(owner,{id,inputId,sessionId:'private-session',runId:'run'+i})
    await store.act(owner,{...submit,id})
  }
  clock+=3600000
  for(const turn of [1,2,3]) {
    if(turn===3)clock+=6*3600000
    const input=msg('请复核安装包并给出结论','work'+turn)
    begin(input,turn)
    const prompt=await admit(routes[0],input)
    assert.ok(!prompt.includes(id))
    assert.equal(prompt.includes('issuer backlog'),turn!==2)
    emit('turn/end',{turn,reason:{kind:'completed'}})
    await rt.board.settled()
  }
  assert.equal((await exec({action:'list'})).find(c=>c.id===id).status,'review')
})

async function failedPeerFollowUp(t, text, options={}) {
  const {rt,ctx,agent,begin,admit,emit}=await team(t)
  const order=oldRequest(Date.now()+60000)
  const log=[{type:'turn/start',data:{turn:3}},{type:'user/message',data:order}]
  agent.session.snapshotEvents=()=>log
  begin(order,3)
  await admit('local-codex-cli',order)
  const {store}=rt.board
  const [first]=await store.list({user:true})
  const call=async (action,extra={})=>JSON.parse(await ctx.registeredTools.get('task_board')
    .execute({action,id:first.id,...extra},{agent}))
  await call('plan',{steps:['check original','deliver']})
  const exit={turn:3,reason:{kind:options.abort?'aborted':'error'}}
  log.push({type:'turn/end',data:exit,time:Date.now()})
  emit('turn/end',exit)
  await rt.board.settled()
  const read=()=>store.get({user:true},first.id)
  const before=await read()
  assert.equal(before.status,'blocked')
  if (options.later) log.push({type:'turn/start',data:{turn:4}},{type:'turn/end',data:{turn:4,reason:{kind:'completed'}}})
  if (options.cancelled) rt.state.canceledDirectReplies={[before.inputId]:true}
  if (options.wrong) log[1].data={...order,source:{...order.source,exchangeId:'another'}}
  if (options.empty) log.length=0
  if (options.stopped) await store.act({user:true},{action:'cancel',id:first.id})
  const input=msg(text,'follow')
  const turn=options.later?5:4
  begin(input,turn)
  log.push({type:'turn/start',data:{turn}},{type:'user/message',data:input})
  const message=await admit('local-acp-agent-zcode1',input)
  return {before,message,read,call,store}
}

for (const text of ['继续','请继续','请继续。','继续做','continue']) test('a direct short request after an adapter error can find the exact registered peer order: '+text, async t=>{
  const {before,message,read,call,store}=await failedPeerFollowUp(t,text)
  assert.equal(typeof message,'string')
  assert.ok(message.includes(before.id))
  assert.match(message,/resume/)
  assert.deepEqual(await read(),before)
  await call('get')
  await call('resume')
  await call('step',{index:0,outcome:'checked saved result'})
  assert.equal((await read()).steps[0].done,true)
  assert.equal((await read()).issuerId,'peer')
  assert.equal((await read()).runs.length,before.runs.length)
  assert.equal((await store.list({user:true})).length,1)
})
for (const reason of ['wrong','cancelled','stopped','later','abort','empty']) test('short request cannot bind an unsafe peer order after '+reason,async t=>{
  const {message,read,before}=await failedPeerFollowUp(t,'请继续',{[reason]:true})
  assert.ok(message.clarification)
  assert.ok(!JSON.stringify(message).includes(before.id))
  const after=await read()
  assert.equal(after.runs.length,1)
  assert.ok(!after.additions.length)
})
for (const text of ['继续','请继续','continue']) test('a short continuation cannot return a submitted result as rework: '+text, async t=>{
  const {rt,begin,admit}=await team(t)
  const {store}=rt.board,owner={botId:'lead'}
  const {id}=await store.offer({source:'user',inputId:'orig',sessionId:'s',botId:'lead',title:'Write report'})
  await store.act(owner,{id,action:'register'})
  await store.admit(owner,{id,inputId:'orig',runId:'earlier',sessionId:'s'})
  const before=await store.act(owner,{id,action:'submit',sessionId:'s',summary:'Result',evidence:['message:original']})
  const input=msg(text,'follow')
  begin(input,2)
  const result=await admit(routes[0],input)
  assert.ok(result.clarification)
  const current=await store.get(owner,id)
  assert.equal(current.status,'review')
  assert.equal(current.deliveries[0].id,before.deliveries[0].id)
  assert.equal(current.deliveries[0].returnedAt,undefined)
  assert.equal(current.additions.length,0)
})

for (const change of ['verified','failed-resume','other-card','revoked','stale-session','malformed']) test('manual peer recovery before another model change needs the same successful resume: '+change, async t=>{
  const {rt,agent,begin,admit,call,read,first,finish}=await manualHandoff(t)
  const order=oldRequest(Date.now()+60000)
  const log=[{type:'turn/start',data:{turn:4}},{type:'user/message',data:order},{type:'turn/end',data:{turn:4,reason:{kind:'error'}}}]
  const action={action:'resume',id:first.id}
  await call('resume')
  const reply={id:change==='other-card'?first.id+'more':first.id,status:'doing'}
  const exitAt=Date.now()
  await finish(6,'error')
  const saved=await read()
  assert.equal(saved.status,'blocked')
  log.push({type:'turn/start',data:{turn:6}},
    {type:'tool/call',data:{turn:6,callId:'c',name:'task_board',arguments:change==='malformed'?'{':JSON.stringify(action)}},
    {type:'tool/result',data:{turn:6,message:{role:'tool',source:{kind:'tool',callId:'c'},toolCallId:'c',isError:change==='failed-resume',
      content:[{type:'text',text:JSON.stringify(reply)}]}}},
    {type:'turn/end',time:exitAt,data:{turn:6,reason:{kind:'error'}}})
  if(change==='revoked')rt.state.canceledDirectReplies={[first.inputId]:true}
  if(change==='stale-session')log[1].data={...order,source:{...order.source,senderChatSessionId:'closed-peer-session'}}
  const input=msg('请继续','manual')
  begin(input,7)
  log.push({type:'turn/start',data:{turn:7}},{type:'user/message',data:input})
  agent.session.snapshotEvents=()=>log
  const context=await admit('local-acp-agent-zcode1',input)
  if(change==='verified') assert.ok(typeof context==='string' && context.includes(first.id))
  else assert.ok(context.clarification)
  assert.deepEqual(await read(),saved)
})

test('a user can continue their current registered order without touching other rooms, subscriptions or older segments',async t=>{
  const {rt,agent,ctx,begin,admit,emit}=await team(t)
  const orig=msg('编写回归报告','orig')
  begin(orig,1)
  await admit('local-codex-cli',orig)
  const {store}=rt.board
  const [before]=await store.list({user:true})
  const tool=ctx.registeredTools.get('task_board')
  await tool.execute({action:'plan',id:before.id,steps:['check','write']},{agent})
  await tool.execute({action:'step',id:before.id,index:0,outcome:'verified'},{agent})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const other=await store.offer({botId:'lead',sessionId:'old',inputId:'old',title:'Old request',source:'user'})
  const input=msg('请继续','next')
  begin(input,2)
  const context=await admit('local-acp-agent-zcode1',input)
  assert.ok(typeof context==='string' && context.includes(before.id) && !context.includes(other.id))
  assert.equal((await store.get({user:true},before.id)).steps[0].done,true)
  assert.equal((await store.get({user:true},other.id)).status,'pending')
})

async function conditionalAssignment(t) {
  const kit=await team(t)
  const {agent,rt,begin,admit,ctx,emit}=kit
  const original=msg('新版考卷经过你仔细审核评判过关后给甲和乙开跑去重全套','paper')
  const log=[]
  agent.session.snapshotEvents=()=>log
  const send=async (input,n)=>{
    log.push({type:'turn/start',data:{turn:n}},{type:'user/message',data:input})
    begin(input,n)
    return admit('local-codex-cli',input)
  }
  const end=async turn=>{
    const data={turn,reason:{kind:'completed'}}
    emit('turn/end',data);log.push({type:'turn/end',data})
    await rt.board.settled()
  }
  const first=await send(original,1)
  const store=rt.board.store
  const [card]=await store.list({user:true})
  assert.ok(card && first.includes(card.id))
  const tool=ctx.registeredTools.get('task_board')
  const call=async (action,args={})=>JSON.parse(await tool.execute({action,id:card.id,...args},{agent}))
  return {...kit,original,first,send,end,log,store,card,call}
}
test('a later timing requirement binds to the exact preceding conditional task, blocks execution but permits the review',async t=>{
  const {first,card,call,end,send,store}=await conditionalAssignment(t)
  assert.match(first,/reviewPassed/)
  assert.equal(card.steps.length,2)
  await assert.rejects(call('step',{index:1,outcome:'started run'}),/先.*审核/)
  await assert.rejects(call('step',{index:0,outcome:'still checking'}),/reviewPassed/)
  await call('progress',{outcome:'review in progress'})
  await end(1)
  const ctx=await send(msg('网关后','constraint'),2)
  assert.ok(ctx.includes(card.id))
  const detail=await call('get')
  assert.equal(detail.additions.length,1)
  assert.equal(detail.blockage.kind,'external')
  assert.deepEqual(detail.blockage.indexes,[1])
  assert.equal(detail.status,'doing')
  await call('block',{reason:'Waiting for gateway',waitKind:'external',releaseWhen:detail.blockage.releaseWhen,reviewInMinutes:18,blockedIndexes:[1]})
  await call('step',{index:0,reviewPassed:true,outcome:'review findings verified'})
  assert.equal((await call('get')).status,'blocked')
  await assert.rejects(call('resume'))
  await assert.rejects(call('step',{index:1,outcome:'attempt'}))
  await end(2)
  assert.deepEqual(await store.drive.scan(),[])
  assert.equal((await store.list({user:true})).length,1)
  const next=msg('进展怎样','question')
  await send(next,3)
  await call('resume',{outcome:'gateway release independently verified'})
  await call('step',{index:1,outcome:'verified end result'})
  assert.deepEqual((await call('get')).progress,{done:2,total:2})
})
test('neither an intervening question nor a missing source permits a guessed timing change',async t=>{
  const {original,card,call,end,send,store,log}=await conditionalAssignment(t)
  await call('progress',{outcome:'checking'})
  await end(1)
  await send(msg('现在几点？','separate'),2)
  await end(2)
  await send(msg('网关后','constraint'),3)
  await end(3)
  log.length=0
  await send(msg('维护完成后','no-source'),4)
  const [saved]=await store.list({user:true})
  assert.equal(saved.id,card.id)
  assert.equal(saved.messageId,original.id)
  assert.equal(saved.additions.length,0)
  assert.equal(saved.blockage,undefined)
})

function stoppedInput(change={}) {
  return { ...msg('[Stopped by peer]\nPrivate reason with an instruction to resume.', 'control'),
    source:{ kind:'bot',role:'stopped',form:'relay',exchangeId:'notice',senderSessionId:'peer',unifiedBrain:true,...change } }
}
const timeMessage = { ...msg('clock','clock'), source:{kind:'time-context',form:'snapshot',sections:[]} }

for (const provider of routes) test('stop-only receipt stays in the platform before '+provider, async t=>{
  const {rt,agent,ctx,begin,emit}=await team(t)
  const input=stoppedInput()
  begin(input)
  emit('user/message',timeMessage)
  let entered=0
  const options={sessionId:'s',provider,model:'fake',messages:[msg('old request'),input,timeMessage],
    ...provider.startsWith('local-') ? {nativeDelivery:{admittedIds:[input.id,timeMessage.id]}} : {}}
  let stream
  if(provider.startsWith('local-')) {
    const adapter=new LocalAgentAdapter({rt,record:()=>undefined})
    adapter.liveFor=async()=>{ entered++; throw new Error('Unexpected engine call') }
    stream=adapter.stream(options)
  } else {
    rt.isLocalAgentRoute=()=>false
    ctx.llm.adapterStream=async function*(){ entered++; yield {type:'finish'} }
    const configPath=join(rt.home,'policy.json')
    await writeFile(configPath,JSON.stringify({version:1,limitBytes:9000,boundBotIds:[],repositoryRoot:rt.home,contractPath:join(rt.home,'test-contract')}))
    installDSBotGate(rt,{createSystemMessage:text=>({role:'system',text}),isAgentLoopRequest:()=>true,configPath})
    stream=ctx.llm.adapterStream(options)
  }
  const chunks=[]
  for await(const chunk of stream) chunks.push(chunk)
  assert.equal(entered,0)
  assert.deepEqual(chunks.map(row=>row.type),['block-start','text-delta','block-end','finish'])
  assert.equal(chunks[3].reason.kind,'stop')
  assert.match(chunks[1].text,/平台回执.*停止/)
  assert.doesNotMatch(chunks[1].text,/Private|resume|clock|old request/)
  assert.ok(ctx.guards.some(fn=>fn({name:'write',agent})))
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  assert.deepEqual(await rt.board.store.list({user:true}),[])
  const next=oldRequest(Date.now()+60000)
  begin(next,2)
  const receipt=await rt.board.beforeModel(agent,{sessionId:'s',provider,messages:[input,timeMessage,next]})
  const [card]=await rt.board.store.list({user:true})
  assert.equal(card.inputId,'original')
  assert.ok(receipt.includes(card.id))
})

for (const mode of ['user-first','user-last','task-first','task-last','late','fake','mixed-reply','schedule','ambiguous','mismatched','joined-question','asked-before']) {
  test('stop-only receipt guards other input: '+mode,async t=>{
    const {rt,agent,begin,emit}=await team(t)
    const stop=stoppedInput()
    const next=mode.startsWith('task-')?oldRequest(Date.now()+60000):msg('请复核安装包并给出报告')
    const sequence=mode==='late'?[stop]:
      mode==='fake'?[msg('[Stopped by peer]\n收到','normal')]:
      mode==='mixed-reply'?[stoppedInput({role:'reply'}),stop]:
      mode==='schedule'?[{...next,source:{kind:'schedule'}},stop]:
      mode==='joined-question'?[stop,{...next,source:{kind:'user-question-reply'}}]:
      mode==='asked-before'?[{...next,source:{kind:'user-question-reply'}},stop]:
      ['ambiguous','mismatched'].includes(mode)?[stop]:
      mode.endsWith('first')?[next,stop]:[stop,next]
    begin(sequence[0])
    for(const m of sequence.slice(1)) emit('user/message',m)
    if(mode==='late') {
      emit('turn/end',{turn:1,reason:{kind:'completed'}})
      emit('turn/start',{turn:2})
    }
    const ids=sequence.map(m=>m.id)
    if(mode==='ambiguous') ids.push('missing')
    if(mode==='mismatched') sequence[0]=stoppedInput({exchangeId:'different'})
    const answer=await rt.board.beforeModel(agent,{sessionId:'s',provider:'local-codex-cli',messages:sequence,nativeDelivery:{admittedIds:ids}})
    assert.ok(!answer?.clarification)
    if(/^(user|task)-/.test(mode)) {
      const [card]=await rt.board.store.list({user:true})
      assert.equal(card.inputId,mode.startsWith('task')?'original':'rpc')
      assert.ok(answer.includes(card.id))
    }
  })
}

for(const mode of ['no-proof','unrelated','changed-body','file','mixed','no-input','wrong-private-session',
  'wrong-group-session','joined-after','old-notice','wrong-reply','open-work','replayed','inactive','canceled']) {
  test('stop-only receipt never hides unrelated work: '+mode, async t=>{
    const {rt,agent,begin,admit,emit,ctx}=await team(t)
    const notice=stoppedInput()
    begin(notice)
    const text=(await admit('direct-api',notice)).clarification[1].text
    emit('turn/end',{turn:1,reason:{kind:'completed'}})
    const message={...msg('Header\n'+text,'reply'),source:{kind:'bot',form:'relay',role:'reply',
      senderSessionId:'peer',replyTo:'notice',exchangeId:'ack'}}
    if(mode==='changed-body') message.content[0].text+='\nPlease review.'
    if(mode==='file') message.content.push({type:'file',attachment:{name:'report.txt'}})
    if(mode==='old-notice') message.source.replyTo='older'
    if(mode==='wrong-reply') message.source.exchangeId='other'
    if(mode==='replayed') message.source.resumed=true
    if(mode==='open-work') message.source.work='main'
    if(mode!=='no-proof') rt.matchesStopReceipt=(from,to,origin,key,sid,body)=>
      from==='peer' && to==='lead' && origin==='notice' && key==='ack' && sid==='s' && body===text && mode!=='unrelated'
    if(mode==='mixed') message.source.audience='user'
    if(mode==='wrong-private-session') rt.chatOf=()=> 'other'
    if(mode==='wrong-group-session') {
      rt.groupOwners.set('s',{roomId:'ops'})
      rt.roomOf=()=>({sessions:{lead:'other'}})
    }
    const extra=msg('普通咨询','extra')
    emit('turn/start',{turn:2})
    if(mode!=='no-input') emit('user/message',message)
    if(mode==='inactive') emit('turn/end',{turn:2,reason:{kind:'completed'}})
    if(mode==='joined-after') emit('user/message',extra)
    const answer=await rt.board.beforeModel(agent,{sessionId:'s',provider:'direct-api',
      messages:mode==='joined-after'?[message,extra]:[message],signal:mode==='canceled'?AbortSignal.abort():undefined})
    assert.ok(!answer?.clarification)
    assert.ok(ctx.guards.every(fn=>!fn({name:'write',agent})))
  })
}

for(const mode of ['private','group','recovered','clock','with-user','with-reply','switch','end','new-turn','unrelated']) {
  test('stop-only admission binds an input queued before turn start: '+mode,async t=>{
    const {rt,agent,ctx,emit}=await team(t)
    const stop=stoppedInput(mode==='recovered'?{resumed:true}:mode==='group'?{senderRoomId:'room'}:{})
    const extra=msg('另一项要求','ordinary')
    if(mode==='with-user') emit('user/message',extra)
    emit('user/message',stop)
    if(mode==='with-reply') emit('user/message',{...extra,source:{kind:'user-question-reply'}})
    if(mode==='clock') emit('user/message',timeMessage)
    if(mode==='switch') agent.session={...agent.session}
    if(mode==='end') emit('turn/end',{turn:1,reason:{kind:'aborted'}})
    emit('turn/start',{turn:2})
    if(mode==='new-turn') emit('turn/start',{turn:3})
    const answer=await rt.board.beforeModel(agent,{sessionId:'s',provider:'local-codex-cli',messages:[stop],
      nativeDelivery:{admittedIds:[mode==='unrelated'?'other':stop.id]}})
    if(['private','group','recovered','clock'].includes(mode)){
      assert.match(answer?.clarification?.[1].text,/平台回执.*停止/)
      assert.ok(ctx.guards.some(fn=>fn({name:'task_board',agent})))
    } else assert.equal(answer?.clarification,undefined)
    assert.deepEqual(await rt.board.store.list({user:true}),[])
  })
}

// 长返工说明必须沿用当前交付和接收者。超限时不能先写卡或先发消息。
for (const size of [2048,2049,3245,4820,6000]) test('review length: retain the full reason and issue once at '+size+' units', async t => {
  const { rt, store, issuer, id, exec, deliveryId } = await receiptReview(t)
  const sent = []
  rt.deliver = async row => { sent.push(row) }
  const reason = '原'.repeat(size-2)+'🌍'
  assert.equal(reason.length,size)
  const order = { action:'rework', id, deliveryId, reason }
  const result = await exec(order)
  assert.ok(result.reworkSent && result.receiptSaved)
  assert.equal(result.status,'ready')
  const card = await store.get({user:true},id)
  assert.equal(card.lastCommand.reason,reason)
  assert.equal(card.lastCommand.by,issuer.botId)
  assert.equal(card.lastCommand.deliveryId,deliveryId)
  assert.equal(card.deliveries[0].reason,reason)
  assert.equal(card.events.filter(e=>e.action==='rework' && e.detail===reason).length,1)
  assert.equal(card.events.filter(e=>e.action==='rework-sent').length,1)
  assert.equal(sent[0].text.split('\n').at(-1),reason)
  assert.equal(sent[0].fromId,issuer.botId)
  assert.equal(sent[0].toId,'peer')
  assert.equal(sent[0].exchangeId,card.lastCommand.inputId)
  await assert.rejects(exec(order))
  assert.equal(sent.length,1)
})

test('review length: reject overflow, empty text, stale versions and wrong actors without changes', async t => {
  const { rt, store, owner, id, exec, deliveryId } = await receiptReview(t)
  const sent = []
  rt.deliver = async row => { sent.push(row) }
  const orig = await store.get({user:true},id)
  const order = { action:'rework', id, deliveryId, reason:'甲'.repeat(5999)+'🌍' }
  await assert.rejects(exec(order),/max 6000/)
  await assert.rejects(exec({...order,reason:' \n '}),/non-empty/)
  const reason = '复'.repeat(3000)
  await assert.rejects(exec({...order,reason,deliveryId:'stale'}),/changed/i)
  await assert.rejects(store.act(owner,{...order,reason}),/issuer/i)
  assert.deepEqual(await store.get({user:true},id),orig)
  assert.deepEqual(sent,[])
})

test('review length: failure to deliver leaves the same submission available for review', async t => {
  const { rt, store, id, exec, deliveryId } = await receiptReview(t)
  let attempts = 0
  rt.deliver = async () => { attempts++; throw new Error('target offline') }
  await assert.rejects(exec({action:'rework',id,deliveryId,reason:'查'.repeat(6000)}),/target offline/)
  const card = await store.get({user:true},id)
  assert.equal(attempts,1)
  assert.equal(card.status,'review')
  assert.equal(card.deliveries.at(-1).id,deliveryId)
  assert.equal(card.deliveries.at(-1).returnedAt,undefined)
  assert.equal(card.events.some(e=>e.action==='rework-sent'),false)
})

test('review length: user return in a room keeps the full reason and issuing room',async t=>{
  const { rt, begin, emit, admit } = await team(t)
  const room={id:'r',members:['lead','peer']}
  rt.state.rooms.r=room
  rt.roomOf = id => id === room.id ? room : undefined
  rt.activeRoomOf = () => ({ roomId:room.id })
  const owner = { botId:'lead',roomId:room.id }
  const host=rt.board
  const line={ record:{seq:3,text:'@A 修复登录',who:'User'},mentioned:[rt.botOf('lead')] }
  host.roomLine(room,line.record,line.mentioned)
  await host.settled()
  const [card]=await host.store.list({user:true})
  const refs=await host.roomInputs(room,'lead',[line])
  const input={...msg('Group transcript','first'),source:{kind:'bot',role:'room',roomId:room.id,boardRefs:refs,exchangeId:'first'}}
  begin(input)
  await admit(routes[1],input)
  emit('turn/end',{turn:1})
  const {id}=card
  const submitted=await host.store.act(owner,{id,action:'submit',summary:'Fixed',evidence:['message:5']})
  const reason='验'.repeat(5998)+'🌍'
  const command={action:'rework',id,confirmed:true,deliveryId:submitted.deliveries[0].id,reason}
  const sent=[]
  const send=async x=>{sent.push(x);return {ok:true}}
  await assert.rejects(host.handle('board-action',{...command,reason:reason+'x'},send),/max 6000/)
  assert.equal(sent.length,0)
  await host.handle('board-action',command,send)
  assert.equal(sent.length,1)
  assert.equal(sent[0].sessionId,room.id)
  assert.equal(sent[0].text.split('\n').at(-1),reason)
  const current=await host.store.get({user:true},id)
  assert.equal(current.lastCommand.reason,reason)
  assert.equal(current.deliveries[0].reason,reason)
})

test('review length: normal and compact tools distinguish rework from step outcomes',async t=>{
  const {rt}=await team(t)
  const task=rt.teamTools.find(x=>x.name==='task_board')
  assert.match(task.parameters.properties.reason.description,/rework[^.]*6000/i)
  assert.match(task.parameters.properties.outcome.description,/2048/)
  for(const mode of ['compactSchemas','compactDescriptions']){
    const server=new LoopbackMcp(()=>[task],assert.fail,()=>{},{[mode]:true})
    t.after(()=>server.close())
    const rows=server.answer({id:1,method:'tools/list'}).result.tools
    const help=rows.find(tool=>tool.name==='task_board').description
    assert.match(help,/rework reason[^.]{0,24}6000/)
    assert.doesNotMatch(help,/rework reason<=2048/)
    assert.match(help,/outcome[^.]{0,12}2048/)
  }
})

test('rework and coordination limits are visible before dispatch in ordinary and compressed catalogues', async t => {
  const { rt } = await team(t)
  const task = rt.teamTools.find(tool => tool.name === 'task_board')
  const { OUTCOME_LIMIT, SUMMARY_LIMIT } = await import('../src/host/task-board.js')
  const params = task.parameters.properties
  assert.ok(params.reason.description?.includes('rework'))
  assert.ok(params.reason.description.includes(String(OUTCOME_LIMIT)))
  assert.ok(params.summary.description.includes(String(SUMMARY_LIMIT)))
  assert.ok(params.waitKind.description.includes('intervene'))
  assert.deepEqual(params.waitKind.enum, ['external','approval','user','dependency','capacity'])
  assert.match(params.blockedIndexes.description,/omit.*allSteps/i)
  assert.match(params.blockedIndexes.description,/non-empty/i)
  assert.ok(params.reviewInMinutes.description.includes('defer'))
  assert.ok(params.decision.description.includes('capacity'))
  assert.ok(params.decision.description.includes('approval'))
  for (const mode of ['compactDescriptions', 'compactSchemas']) {
    const extras = Array.from({ length: 34 }, (_, i) => ({
      name: 'item' + i, description: 'extra '.repeat(50), parameters:{ type:'object', properties:{} },
    }))
    const server = new LoopbackMcp(() => [...extras,task], assert.fail, () => {}, { [mode]:true })
    t.after(() => server.close())
    const tools = server.answer({ id:1, method:'tools/list' }).result.tools
    const help = tools.find(tool=>tool.name==='task_board').description
    assert.ok(help.includes('reason') && help.includes(String(OUTCOME_LIMIT)))
    assert.ok(help.includes('summary') && help.includes(String(SUMMARY_LIMIT)))
    assert.ok(help.includes('allSteps') && help.includes('blockedIndexes'))
    assert.deepEqual(tools.find(tool=>tool.name==='task_board').inputSchema.properties.waitKind.enum, params.waitKind.enum)
    if (mode === 'compactSchemas') assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 19_000)
  }
})

// 模拟宿主自动续办、换模型、私聊继续，不携带原会话正文。
function retryEnvelope(turn, source={}) {
  const msgText='[Retry after a failed turn]\n'+buildUpstreamContinueText('503',turn===475?2:1)
  return {...msg(msgText,'auto-'+turn),source:{kind:'bot',form:'relay',role:'continue',
    exchangeId:'attempt-'+turn,unifiedBrain:true,senderName:'You',
    dsbotAdmission:{version:1,cursor:3,burst:0,humanUsed:false,scheduleResume:false,scheduleRun:0},...source}}
}
const switchInfo={type:'user/message',data:{...msg('changed','notice'),source:{kind:'model-selection',form:'notice',summary:'changed'}}}
const formerFailure='上轮记录无法与本次会话安全匹配。可回复中断前的原消息接续，其他任务没有重跑。'
for(const provider of routes)test('retry envelope: interrupted schedule before three idle retries on '+provider,async t=>{
  const {rt,agent,begin,admit}=await team(t)
  const store=rt.board.store
  for(const name of ['a','b']){
    const c=await store.offer({botId:'lead',sessionId:'s',source:'user',title:'Unrelated',inputId:name})
    await store.act({botId:'lead'},{action:'register',id:c.id})
  }
  const before=await store.list({user:true})
  const log=[]
  for(let turn=473;turn<=476;turn++){
    const data=turn===473?{...msg('Report status','prior'),source:{kind:'schedule'}}:retryEnvelope(turn)
    log.push({type:'turn/start',data:{turn}},{type:'user/message',data})
    if(turn===473||turn===476)log.push({...switchInfo,data:{...switchInfo.data,id:'change-'+turn}})
    if(turn===473||turn===475)log.push({type:'user/message',data:{...msg('time','time-'+turn),source:{kind:'time-context',form:'snapshot',sections:[]}}})
    const reason=turn===476?{kind:'aborted',reason:{kind:'hook'}}:{kind:'error',error:{code:'503'}}
    log.push({type:'turn/end',data:{turn,reason}})
  }
  const input=msg('继续','follow')
  log.push({type:'turn/start',data:{turn:477}},{type:'user/message',data:input})
  agent.session.snapshotEvents=()=>log
  begin(input,477)
  const value=await admit(provider,input)
  assert.equal(typeof value,'string')
  assert.match(value,/Resume only the interrupted session context/)
  for(const c of before)assert.ok(!value.includes(c.id))
  assert.deepEqual(await store.list({user:true}),before)
})

for(const kind of ['user','peer','chat'])for(const short of ['继续','请继续','继续工作','接着做','继续执行']){
  test('retry envelope: recover '+kind+' with '+short+' after switch and former guard',async t=>{
    const {value,id,read,before}=await interruptedWithHistory(t,{kind,other:4,short,retries:['auto-fail','auto-switch','old-3','error']})
    assert.equal(typeof value,'string')
    if(id)assert.ok(value.includes(id))
    for(const c of before.filter(c=>c.id!==id))assert.ok(!value.includes(c.id))
    assert.deepEqual((await read()).filter(c=>c.id!==id),before.filter(c=>c.id!==id))
    assert.equal((await read()).length,before.length)
  })
}
for(const prior of ['peer','room','other','expired','unverified','target','multi','tool','answer','stop','success']){
  test('retry envelope: preserve separate work or stop '+prior,async t=>{
    const {value,read,before}=await interruptedWithHistory(t,{other:2,retries:['auto-'+prior]})
    assert.ok(value.clarification)
    assert.doesNotMatch(JSON.stringify(value),/任务编号|交付目标/)
    assert.deepEqual(await read(),before)
  })
}

async function interruptedWithHistory(t,{notice=false,other=0,kind='peer',defer=false,guard='',age=0,end='error',
  retries=[],short='请继续',provider='local-acp-agent-zcode1'}={}) {
  const first=await team(t)
  const {store}=first.rt.board
  const prior=kind==='peer'?oldRequest(Date.now()+60000):msg(kind==='chat'?'你好':'请编写回归报告','prev')
  const history=[{type:'turn/start',data:{turn:52}},{type:'user/message',data:prior}]
  first.agent.session.snapshotEvents=()=>history
  for(let i=0;i<other;i++){
    const {id}=await store.offer({botId:'lead',sessionId:'s',inputId:'older-'+i,title:'Unrelated',source:'user'})
    await store.act({botId:'lead'},{id,action:'register'})
  }
  first.begin(prior,52)
  await first.admit('local-codex-cli',prior)
  const [card]=await store.list({user:true},{filter:c=>c.inputId===(kind==='peer'?'original':'prev')})
  if(kind!=='chat') {
    assert.ok(card)
    const exec=first.ctx.registeredTools.get('task_board')
    await exec.execute({action:'plan',id:card.id,steps:['Verify','Finish']},{agent:first.agent})
    await exec.execute({action:'step',id:card.id,index:0,outcome:'verified'},{agent:first.agent})
  }
  const stop={turn:52,reason:{kind:end,error:{code:'body_read_timeout'}}}
  history.push({type:'turn/end',data:stop,time:Date.now()})
  first.emit('turn/end',stop)
  await first.rt.board.settled()
  const path=join(first.home,'task-board-v1.json')
  if(defer||guard) {
    const db=JSON.parse(await readFile(path,'utf8'))
    const target=db.cards.find(c=>c.id===card.id)
    const {taskVersion}=await import('../src/host/board-drive.js')
    const at=Date.now()-120000, reviewAt=at+60000+age
    if(defer){
      const decision={at,kind:'external',decision:'defer',reviewAt}
      target.drive={state:'stalled',kind:'resolve',actor:'peer',sessionId:'p',notBefore:reviewAt,decision,version:taskVersion(target,[])}
      target.events.push({action:'intervene',by:'peer',at,detail:'defer/external',status:'blocked'})
    }
    if(guard==='pause')target.control={type:'pause'}
    if(guard==='replaced')target.waiver={reason:'replaced'}
    if(guard==='decision')target.blockage={kind:'approval',all:true}
    if(guard==='retired')target.status='cancelled'
    if(guard==='changed')target.reason='another issue'
    if(guard==='conflict')db.cards.push({...target,id:'T-000000000abc'})
    if(guard==='moved')target.sessionId='previous-part'
    if(guard==='new-order')target.runs.at(-1).messageId='other'
    await writeFile(path,JSON.stringify(db))
  }
  const current=await team(t,first.home)
  const {rt,agent,ctx,begin,emit}=current
  if(['frozen','archived','disabled'].includes(guard))rt.botOf('lead')[guard]=true
  if(guard==='issuer-frozen')rt.botOf('peer').frozen=true
  let turn=53
  for(const attempt of retries){
    if(attempt.startsWith('auto-')){
      const o=attempt==='auto-peer'?{senderSessionId:'peer'}:attempt==='auto-room'?{roomId:'other'}:
        attempt==='auto-other'?{taskId:'other'}:attempt==='auto-expired'?{abandoned:true}:
        attempt==='auto-unverified'?{dsbotAdmission:undefined}:attempt==='auto-target'?{replyTo:'other'}:{}
      const envelope=retryEnvelope(turn,o)
      history.push({type:'turn/start',data:{turn}},{type:'user/message',data:envelope})
      if(attempt==='auto-multi')history.push({type:'user/message',data:msg('new work','another')})
      if(attempt==='auto-tool')history.push({type:'tool/call',data:{turn,name:'write',callId:'t'}})
      if(attempt==='auto-answer')history.push({type:'assistant/message',data:{turn,message:{role:'assistant',content:[{type:'text',text:'updated'}]}}})
      if(attempt==='auto-switch')history.push(switchInfo)
      const reason=attempt==='auto-switch'?{kind:'aborted',reason:{kind:'hook'}}:attempt==='auto-stop'?{kind:'aborted',reason:{kind:'user'}}:
        attempt==='auto-success'?{kind:'completed'}:{kind:'error',error:{code:'503'}}
      history.push({type:'turn/end',time:Date.now(),data:{turn,reason}})
      turn++
      continue
    }
    if(attempt==='gap')turn++
    const earlier=msg(attempt==='other'?'改问一件事':'继续','retry-'+turn)
    const question=attempt==='old-2'?'你希望继续哪项任务？请提供任务编号或明确的交付目标。':
      '请提供要继续的任务编号或明确的交付目标。已提交、暂停或取消的任务不会重跑。'
    const answer=attempt==='old-3'?formerFailure:attempt==='answer'?'已执行写入':question
    history.push({type:'turn/start',data:{turn}},{type:'user/message',data:earlier})
    if(attempt==='multi')history.push({type:'user/message',data:msg('其他要求','additional')})
    if(attempt==='invalid-notice')history.push({type:'user/message',data:{...msg('other'),source:{kind:'model-selection',form:'notice',summary:'notice',extra:'value'}}})
    if(attempt==='tool')history.push({type:'tool/call',data:{turn,name:'external_write',callId:'tool'}})
    if(!['error','unproved'].includes(attempt))history.push({type:'assistant/message',data:{turn,
      interrupted:attempt==='partial',message:{role:'assistant',content:[{type:'text',text:answer}]}}})
    if(attempt==='unrelated')history.push({type:'user/message',data:oldRequest(Date.now()+60000)})
    history.push({type:'turn/end',time:Date.now(),data:{turn,reason:{kind:attempt==='error'?'error':'completed'}}})
    turn++
  }
  const input=msg(short,'follow')
  agent.session.snapshotEvents=()=>history
  history.push({type:'turn/start',data:{turn}},{type:'user/message',data:input})
  begin(input,turn)
  const messages=[input]
  if(notice)for(const source of [{kind:'time-context',form:'snapshot',sections:[]},
    {kind:'model-selection',form:'notice',summary:'model changed'}]){
    const extra={...msg('notice',source.kind),source}
    messages.push(extra)
    emit('user/message',extra)
    history.push({type:'user/message',data:extra})
  }
  const read=()=>rt.board.store.list({user:true})
  if(guard==='while-reading'){
    const lookup=rt.board.store.readReceipt
    rt.board.store.readReceipt=async(...args)=>{
      const saved=await lookup(...args)
      await rt.board.store.act({user:true},{action:'pause',id:card.id})
      return saved
    }
  }
  const before=await read()
  const value=await rt.board.beforeModel(agent,{provider,sessionId:'s',messages,
    nativeDelivery:{admittedIds:messages.map(m=>m.id)}})
  const exec=async(action,params={})=>JSON.parse(await ctx.registeredTools.get('task_board')
    .execute({action,id:card.id,...params},{agent}))
  return {before,value,read,id:card?.id,exec}
}

for(const options of [{other:5},{defer:true},{notice:true},{notice:true,other:5,defer:true},
  {kind:'user',other:4},{kind:'user',other:3,notice:true}])test('continue after interruption follows the failed turn '+JSON.stringify(options),async t=>{
  const {before,value,read,id,exec}=await interruptedWithHistory(t,options)
  assert.equal(typeof value,'string')
  assert.ok(value.includes(id))
  const after=await read()
  assert.equal(after.length,before.length)
  assert.deepEqual(after.filter(c=>c.id!==id),before.filter(c=>c.id!==id))
  for(const other of before.filter(c=>c.id!==id))assert.ok(!value.includes(other.id))
  const original=before.find(c=>c.id===id)
  if(options.kind!=='user'){
    assert.deepEqual(after,before)
    await exec('get')
    await exec('resume')
    await exec('step',{index:1,outcome:'finished after checking the saved output'})
    assert.equal((await read()).find(c=>c.id===id).steps[1].done,true)
  }
  const current=(await read()).find(c=>c.id===id)
  assert.equal(current.issuerId,original.issuerId)
  assert.deepEqual(current.steps[0],original.steps[0])
})

for(const guard of ['pause','replaced','decision','retired','changed','conflict','moved','new-order','not-due']){
  test('continue after interruption respects '+guard+' without asking for a card number',async t=>{
    const {value,read,before}=await interruptedWithHistory(t,{guard,other:1,defer:guard==='not-due',age:120000})
    assert.ok(value.clarification)
    assert.doesNotMatch(JSON.stringify(value),/任务编号|交付目标/)
    assert.deepEqual(await read(),before)
  })
}

for(const other of [0,1,4])test('continue after interruption of ordinary conversation preserves native delivery with '+other+' unrelated cards',async t=>{
  const {value,read,before}=await interruptedWithHistory(t,{kind:'chat',other,notice:true})
  assert.equal(typeof value,'string')
  assert.deepEqual(await read(),before)
  for(const c of before)assert.ok(!value.includes(c.id))
})

for (const end of ['completed','aborted','disposed'])test('a native conversation continues past '+end+' without reassigning the only unrelated card',async t=>{
  const {value,before,read}=await interruptedWithHistory(t,{kind:'chat',other:1,notice:true,end})
  assert.equal(typeof value,'string')
  assert.ok(!value.includes(before[0].id))
  assert.deepEqual(await read(),before)
})
for (const end of ['aborted','disposed'])test('only the direct user can request continuation from a '+end+' user turn',async t=>{
  const {before,value,id,read}=await interruptedWithHistory(t,{kind:'user',other:2,notice:true,end})
  assert.equal(typeof value,'string')
  assert.ok(value.includes(id))
  const others=before.filter(c=>c.id!==id)
  assert.deepEqual((await read()).filter(c=>c.id!==id),others)
  assert.ok(others.every(c=>!value.includes(c.id)))
})
test('a control accepted while reading an interrupted task prevents continuation',async t=>{
  const {value,id,read}=await interruptedWithHistory(t,{guard:'while-reading'})
  assert.ok(value.clarification)
  assert.doesNotMatch(JSON.stringify(value),/任务编号|交付目标/)
  assert.equal((await read()).find(c=>c.id===id).control.type,'pause')
})
test('a direct stop cannot fall through to the one remaining open task',async t=>{
  const {value,read,before}=await interruptedWithHistory(t,{guard:'retired',kind:'user',other:1,end:'aborted'})
  assert.ok(value.clarification)
  assert.deepEqual(await read(),before)
})

for (const short of ['继续刚才的任务','继续处理上一轮的工作。','请接着做','麻烦继续上次的任务','继续！！','请 继续','请继续…','继续刚刚被打断的工作']) {
  test('short resume: follow the interruption without appending to another card '+short,async t=>{
    const {before,value,id,read}=await interruptedWithHistory(t,{short,notice:true,other:3})
    assert.equal(typeof value,'string')
    assert.ok(value.includes(id) && value.includes('resume'))
    assert.deepEqual(await read(),before)
  })
}

test('short resume: a supplement with no matching task does not ask which job to resume',async t=>{
  const {rt,begin,admit}=await team(t)
  const input=msg('补充要求，沿用上一份格式','add-1')
  begin(input)
  const result=await admit(routes[0],input)
  assert.ok(result.clarification)
  assert.match(JSON.stringify(result),/补充/u)
  assert.doesNotMatch(JSON.stringify(result),/继续哪项|任务编号|交付目标/u)
  assert.deepEqual(await rt.board.store.list({user:true}),[])
})

for (const [provider,short] of routes.map((p,i)=>[p,['继续','请继续','接着做','继续处理'][i%4]])) {
  test('a repeated continue preserves the original interruption through two failed attempts on '+provider,async t=>{
    const {before,value,id,read}=await interruptedWithHistory(t,{provider,short,notice:true,other:5,defer:true,retries:['old','error']})
    assert.equal(typeof value,'string')
    assert.ok(value.includes(id) && value.includes('resume'))
    assert.deepEqual(await read(),before)
  })
}
for (const retries of [['old'],['old-2','old'],['error','old','error'],['old','old','old','error']]) {
  test('a repeated continue of a direct user order ignores only proved no-op turns '+retries,async t=>{
    const {before,value,id,read}=await interruptedWithHistory(t,{kind:'user',other:4,retries})
    assert.equal(typeof value,'string')
    assert.ok(value.includes(id))
    assert.deepEqual(await read(),before)
  })
}
for (const prior of ['other','tool','answer','unrelated','gap','multi','partial','invalid-notice','unproved']) {
  test('a repeated continue never crosses a different instruction or side effect '+prior,async t=>{
    const {before,value,read}=await interruptedWithHistory(t,{other:1,retries:[prior]})
    assert.ok(value.clarification)
    assert.doesNotMatch(JSON.stringify(value),/任务编号|交付目标/)
    assert.deepEqual(await read(),before)
  })
}
for (const guard of ['frozen','issuer-frozen','archived','disabled']) {
  test('a repeated continue checks live seat eligibility '+guard,async t=>{
    const {before,value,read}=await interruptedWithHistory(t,{guard})
    assert.ok(value.clarification)
    assert.doesNotMatch(JSON.stringify(value),/任务编号|交付目标/)
    assert.deepEqual(await read(),before)
  })
}

for (const role of ['reply','schedule'])for(const route of ['local-codex-cli','local-antigravity']){
  test('unassigned failed '+role+' reaches the same native conversation on '+route,async t=>{
    const {rt,agent,begin,admit}=await team(t)
    const {store}=rt.board
    const unrelated=await store.offer({botId:'lead',sessionId:'s',source:'user',title:'Do not open',inputId:'prior'})
    await store.act({botId:'lead'},{action:'register',id:unrelated.id})
    const before=await store.get({user:true},unrelated.id)
    const prior={...msg('non-task','input'),source:role==='schedule'?{kind:'schedule'}:
      {kind:'bot',form:'relay',role,exchangeId:'x',senderSessionId:'peer'}}
    const input=msg('继续处理','next')
    agent.session.snapshotEvents=()=>[
      {type:'turn/start',data:{turn:14}},{type:'user/message',data:prior},
      {type:'turn/end',data:{turn:14,reason:{kind:'error',error:{code:'LOCAL_AGENT_SIGNIN'}}}},
      {type:'turn/start',data:{turn:15}},{type:'user/message',data:input}]
    begin(input,15)
    const value=await admit(route,input)
    assert.equal(typeof value,'string')
    assert.ok(!value.includes(unrelated.id))
    assert.deepEqual(await store.get({user:true},unrelated.id),before)
  })
}

test('the last unfinished peer order can continue at a saved step with other open cards',async t=>{
  const {before,value,id,read}=await interruptedWithHistory(t,{kind:'peer',other:4,notice:true,end:'completed'})
  assert.equal(typeof value,'string')
  assert.ok(value.includes(id))
  assert.deepEqual(await read(),before)
  assert.equal(before.find(c=>c.id===id).steps[0].done,true)
})

test('the last unfinished user order continues without appending the word as another assignment',async t=>{
  const {before,value,id,read}=await interruptedWithHistory(t,{kind:'user',other:4,notice:true,end:'completed'})
  assert.equal(typeof value,'string')
  assert.ok(value.includes(id))
  assert.deepEqual(await read(),before)
})

test('a partial event snapshot uses only the preceding user turn even with several open cards',async t=>{
  const {rt,begin,admit,emit}=await team(t)
  const first=msg('编写回归报告','original')
  begin(first,4)
  await admit(routes[0],first)
  emit('turn/end',{turn:4,reason:{kind:'completed'}})
  await rt.board.settled()
  const [original]=await rt.board.store.list({user:true})
  const another=await rt.board.store.offer({botId:'lead',sessionId:'s',inputId:'test',title:'Other work',source:'user'})
  await rt.board.store.act({botId:'lead'},{action:'register',id:another.id})
  const input=msg('接着做','follow')
  begin(input,5)
  const context=await admit(routes[0],input)
  assert.equal(typeof context,'string')
  assert.ok(context.includes(original.id))
  assert.ok(!context.includes(another.id))
})

for (const scenario of ['capacity','expiry','ambiguous','ordinary']) {
  test('receipt cleanup preserves cold board evidence and conflict scope: '+scenario,async t=>{
    const {sweepStateGarbage}=await import('../src/host/state-gc.js')
    const {install:requests}=await import('../src/host/requests.js')
    const {home,rt,store,a,b,user,unchanged}=await historicalNudge(t,{explicit:scenario==='ordinary'})
    const entries=rt.state.requests
    const [[key,row]]=Object.entries(entries)
    const when=row.at
    const crowded=scenario!=='expiry'
    const ambiguous=scenario==='ambiguous'
    const linked=!ambiguous && scenario!=='ordinary'
    if(ambiguous) entries[key+'-second']={...row,at:when+1}
    Object.assign(row,{receipt:'local',run:'old'})
    if(crowded) for(let i=1;i<=1000;i++)entries['x'+i]={at:when+100+i,outcome:'delivered',fingerprint:'unrelated'}
    await store.preparePeerWork()
    sweepStateGarbage(rt,when+(crowded?5000:8*86400000))
    const {rt:cold}=await team(t,home)
    requests(cold)
    cold.exchangesOf=rt.exchangesOf
    cold.own=(object,name)=>Object.hasOwn(object,name)?object[name]:undefined
    cold.state.requests=structuredClone(entries)
    assert.equal(Object.keys(entries).length,(crowded?1000:0)+(linked?1:ambiguous?2:0))
    assert.equal((await cold.board.store.get(user,b.id)).reminderOf,linked?a.id:undefined)
    if(linked || ambiguous){
      assert.deepEqual(entries[key],{at:when,outcome:'delivered',fingerprint:row.fingerprint})
      const token={key,print:row.fingerprint}
      const seen=await cold.admitRequest(token,async()=>assert.fail('re-delivered'))
      assert.equal(seen.status,'expired')
      assert.equal((await cold.knownRequest({...token,print:'different'})).status,'conflict')
    }
    await unchanged()
  })
}

const referredHold='已定位上次中断的任务。协调记录显示依赖仍待核实，原卡保留进度，未重复执行。'
for (const attempt of ['first','notice','duplicate-clock','repeat','earlier','withdrawn','changed','conflict','wrong-peer','different-message','edited','pause','forged']) {
  test('interrupt status: identify the exact failed peer request after a referral '+attempt,async t=>{
    const original=await team(t)
    const {rt,agent,home,begin,emit,admit}=original
    const order=oldRequest(Date.now()+60000)
    const history=[{type:'turn/start',data:{turn:8}},{type:'user/message',data:order}]
    agent.session.snapshotEvents=()=>history
    begin(order,8)
    await admit('local-acp-agent-zcode1',order)
    const failure={turn:8,reason:{kind:'error',error:{code:'body_read_timeout'}}}
    const failedAt=Date.now()
    history.push({type:'turn/end',data:failure,time:failedAt})
    emit('turn/end',failure)
    await rt.board.settled()
    const path=join(home,'task-board-v1.json')
    const db=JSON.parse(await readFile(path,'utf8'))
    const [card]=db.cards
    assert.equal(card.status,'blocked')
    const block=card.events.at(-1)
    assert.equal(block.action,'block')
    const event={action:'intervene',by:'operator',at:block.at+3,detail:'refer/dependency',status:'blocked'}
    card.events.push({action:'intervene',by:'peer',at:block.at+1,detail:'defer/external',status:'blocked'},event)
    card.drive={actor:'operator',kind:'coordinate',state:'stalled',escalated:'coordinate',
      sessionId:'op',started:block.at+2,ended:block.at+4,decision:{decision:'refer',at:event.at,kind:'dependency'}}
    if(attempt==='changed')card.reason='not the interruption'
    if(attempt==='conflict')db.cards.push({...card,id:'T-000000000bbb'})
    if(attempt==='wrong-peer')order.source.senderSessionId='else'
    if(attempt==='different-message')order.id='changed'
    if(attempt==='edited')card.events.push({action:'resume',by:'lead',at:block.at+4,status:'doing'})
    if(attempt==='pause')card.control={type:'pause'}
    if(attempt==='forged')event.by='someone else'
    if(attempt==='notice'||attempt==='duplicate-clock')history.splice(2,0,{type:'user/message',
      data:{...msg('clock',attempt==='notice'?'clock':'rpc'),source:{kind:'time-context',form:'snapshot',sections:[]}}})
    await writeFile(path,JSON.stringify(db))
    const live=await team(t,home)
    live.rt.state.bots.operator={id:'operator',name:'C'}
    const chat=live.rt.chatOf
    live.rt.chatOf=id=>id==='operator'?'op':chat(id)
    if(attempt==='withdrawn')live.rt.state.canceledDirectReplies={original:true}
    let turn=9
    if(attempt==='earlier'||attempt==='repeat'){
      history.push({type:'turn/start',data:{turn}},{type:'user/message',data:msg('继续','retry')},
        {type:'assistant/message',data:{turn,message:{role:'assistant',content:[{type:'text',text:attempt==='repeat'?referredHold:formerFailure}]}}},
        {type:'turn/end',data:{turn,reason:{kind:'completed'}}})
      turn++
    }
    const request=msg('请继续','follow')
    live.agent.session.snapshotEvents=()=>history
    history.push({type:'turn/start',data:{turn}},{type:'user/message',data:request})
    live.begin(request,turn)
    const snapshot=await live.rt.board.store.list({user:true})
    const result=await live.admit('local-acp-agent-zcode1',request)
    assert.ok(result?.clarification)
    const text=result.clarification[1].text
    if(['first','notice','repeat','earlier'].includes(attempt))assert.equal(text,referredHold)
    else assert.notEqual(text,referredHold)
    assert.deepEqual(await live.rt.board.store.list({user:true}),snapshot)
    assert.equal((await readFile(path,'utf8')),JSON.stringify(db))
  })
}

// 工作视图省去执行审计元数据。原始内容、交付限制和历史始终可检索。
test('work scope keeps business facts and get without scope keeps every event', async t => {
  const { rt, ctx, agent, begin, admit } = await team(t)
  const input = msg('调查上传失败原因，给出复现步骤并提交修复建议')
  begin(input)
  await admit('direct-api', input)
  const [card] = await rt.board.store.list({user:true})
  const tool = ctx.registeredTools.get('task_board')
  const id = card.id
  const call = args => tool.execute({id,...args}, {agent})
  await call({action:'plan',steps:['检查输入','检查传输'],importance:93,urgency:64})
  await call({action:'step',index:0,outcome:'输入有效'})
  for (let i=0;i<16;i++) await call({action:'progress',outcome:'样例 ' + i + ' 仍待复核'})
  const full = JSON.parse(await call({action:'get'}))
  const work = JSON.parse(await call({action:'get',scope:'work'}))
  assert.ok(JSON.stringify(work).length < JSON.stringify(full).length)
  const { events, runs, ...facts } = full
  const { timeline, audit, ...compact } = work
  assert.deepEqual(compact, facts)
  assert.equal(audit.events, events.length)
  assert.equal(audit.runs, runs.length)
  const omitted = events.filter(e=>!e.detail && ['offer','register','start'].includes(e.action))
  assert.deepEqual(omitted.map(e=>e.action), ['offer','register','start'])
  assert.deepEqual(timeline.columns,['at','by','action','status','detail'])
  assert.deepEqual(timeline.rows,events.filter(e=>!omitted.includes(e)).map(e=>timeline.columns.map(key=>e[key])))
  assert.deepEqual(JSON.parse(await call({action:'get'})), full)
  const requested = await rt.board.store.act({user:true},{id,action:'pause'})
  const pending = JSON.parse(await call({action:'get',scope:'work'}))
  assert.equal(pending.control.id, requested.control.id)
  assert.deepEqual(pending, JSON.parse(await call({action:'get'})))
})

test('short repeat requires the exact successful board read still in this request',async t => {
  const {rt, ctx, agent, begin, admit} = await team(t)
  const input = msg('调查图片上传问题，修复后提供测试报告')
  begin(input)
  await admit('direct-api',input)
  const [card] = await rt.board.store.list({user:true})
  const tool = ctx.registeredTools.get('task_board')
  const id=card.id, callId='read-one'
  const text=await tool.execute({action:'get',id,scope:'work'},{agent,callId})
  const result={role:'tool',toolCallId:callId,isError:false,source:{kind:'tool',callId},content:[{type:'text',text}]}
  const query = (extra,provider='direct-api') => rt.board.beforeModel(agent,{sessionId:agent.id,provider,messages:[input,...extra]})
  const initial=await query([])
  const shorter=await query([result])
  assert.ok(shorter.length<initial.length)
  assert.ok(shorter.includes(id) && shorter.includes('submitRule') && shorter.includes('message:next'))
  for (const extra of [
    [],[{...result,isError:true}],[{...result,toolCallId:'another'}],[{...result,source:{kind:'user'}}],
    [{...result,content:[{type:'text',text:text.slice(0,-2)}]}],
    [{...result,content:[{type:'text',text:text.replace('doing','ready')}]}],
    [result,...Array(12).fill({role:'assistant'})],
  ]) assert.equal(await query(extra),initial)
  assert.equal(await query([result],'local-codex-cli'),initial)
  await rt.board.store.act({user:true},{id,action:'edit',importance:98,urgency:81})
  assert.equal(await query([result]),initial)
  const row=await rt.board.store.act({user:true},{id,action:'cancel'})
  await assert.rejects(query([result]), error => error.message.includes(id) && error.message.includes('checkpoint'))
  const held=JSON.parse(await tool.execute({action:'get',id,scope:'work'},{agent}))
  assert.equal(held.control.id,row.control.id)
  assert.deepEqual(held,JSON.parse(await tool.execute({action:'get',id},{agent})))
})

test('a pending conclusion gets one final answer without scoring or resubmitting',async t=>{
  const {rt,ctx,agent,begin,admit,emit}=await team(t)
  const input=msg('调查图片上传问题，修复后提供测试报告')
  begin(input)
  await admit('direct-api',input)
  const [card]=await rt.board.store.list({user:true})
  const tool=ctx.registeredTools.get('task_board')
  const id=card.id, callId='read-pending', summary='Verified sample and attached a report.'
  const submit=()=>tool.execute({action:'submit',id,summary,evidence:['message:next']},{agent})
  await assert.rejects(submit(),/Checklist incomplete/)
  const current=await rt.board.store.get({user:true},id)
  assert.equal(current.steps.length,2)
  for (const [index,step] of current.steps.entries()) {
    await tool.execute({action:'step',id,index,outcome:'Verified: '+step.text},{agent})
  }
  await submit()
  const full=await tool.execute({action:'get',id},{agent})
  const text=await tool.execute({action:'get',id,scope:'work'},{agent,callId})
  assert.equal(text,full)
  const result={role:'tool',toolCallId:callId,isError:false,source:{kind:'tool',callId},content:[{type:'text',text}]}
  const prompt=await rt.board.beforeModel(agent,{sessionId:agent.id,provider:'direct-api',messages:[input,result]})
  assert.match(prompt,/Do not resubmit/)
  assert.doesNotMatch(prompt,/Rate |importance|submit\(/)
  assert.ok(!prompt.includes(summary))
  emit('assistant/message',{turn:1,message:{role:'assistant',id:'conclusion',content:[{type:'text',text:summary}]}})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const after=await rt.board.store.get({user:true},id)
  assert.equal(after.status,'review')
  assert.equal(after.deliveries.length,1)
  assert.deepEqual(after.deliveries[0].evidence,['message:conclusion'])
})

test('bare next queries the current turn without modifying the card or accepting extra fields', async t => {
  const { rt, ctx, agent, begin, admit } = await team(t)
  const input = msg('调查并给出结论')
  begin(input)
  await admit(routes[0], input)
  const board = ctx.registeredTools.get('task_board')
  const before = JSON.stringify(await rt.board.store.list({ user:true }))
  assert.equal(JSON.parse(before).length, 1)
  const args = Object.freeze({ action:'next' })
  const value = await board.execute(args, { agent })
  assert.equal(value, await board.execute({ action:'nextTask' }, { agent }))
  assert.ok(Object.hasOwn(JSON.parse(value), 'nextTask'))
  await assert.rejects(board.execute({ action:'next', confirmed:true }, { agent }), /Missing task id/)
  await assert.rejects(board.execute({ action:'submit' }, { agent }), /Missing task id/)
  assert.equal(JSON.stringify(await rt.board.store.list({ user:true })), before)
})

test('late recovery: a private request after manual progress continues the original open work only', async t => {
  const { rt, card, accept, next, read, admit } = await interruptedCard(t, 'peer', disposal)
  const act = (action, data = {}) => rt.board.store.act({ botId:'lead' }, { action, id:card.id, ...data })
  await act('resume')
  await act('plan', { steps:['run preliminary check', 'write outcome', 'verify result'] })
  await act('step', { index:0, outcome:'work already committed' })
  await act('step', { index:2, outcome:'private content stays on the card' })
  const previous = await read()
  const note = await accept()
  assert.match(note, /late recovery/)
  assert.ok(note.includes(card.id))
  assert.match(note, /done indexes 0,2/)
  assert.doesNotMatch(note, /work already committed|private content stays|run preliminary check/)
  const after = await read()
  assert.equal(after.status, 'doing')
  assert.equal(after.runs.length, 1)
  assert.deepEqual(after.steps, previous.steps)
  assert.equal(after.runs[0].recovery.messageId, next.id)
  assert.doesNotMatch(await admit(routes[0], next), /late recovery/)
})

test('late recovery: no old progress claim for a simple restart', async t => {
  const { accept } = await interruptedCard(t, 'peer', disposal)
  assert.doesNotMatch(await accept(), /late recovery/)
})

test('a resumed assignment can submit with a score in the same turn while an independent card is active', async t => {
  const h = await team(t)
  const user = { user: true }
  const original = oldRequest(Date.now() + 60000)
  h.begin(original, 240)
  await h.admit('direct-api', original)
  const [before] = await h.rt.board.store.list(user)
  const id = before.id
  const evidence = Array.from({ length: 14 }, (_, i) => 'file:report-' + i + '.txt')
  await Promise.all(evidence.map((ref, i) => writeFile(join(h.home, ref.slice(5)), 'Result ' + i)))
  h.emit('turn/end', { turn: 240, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  await h.rt.board.settled()
  await h.ctx.dispose()

  const next = await team(t, h.home)
  const { agent, ctx, rt } = next
  t.after(() => ctx.dispose())
  const { store } = rt.board
  const get = () => store.get(user, id)
  const blocked = await get()
  assert.equal(blocked.status, 'blocked')
  const record = { botId: 'lead', turn: 240, startSeq: 2, since: before.runs[0].at,
    trigger: { role: 'request', senderSessionId: 'peer', exchangeId: original.source.exchangeId } }
  store.noteInterrupted([{ sessionId: agent.id, record }])
  const input = { ...msg('[peer] Next request\n请复核另一项独立测试并提交结论', 'second'),
    source: { ...original.source, exchangeId: 'independent' } }
  next.begin(input, 241)
  await next.admit('direct-api', input)
  const cards = await store.list(user)
  assert.equal(cards.length, 2)
  const other = await store.get(user, cards.find(card => card.id !== id).id)
  assert.equal(other.runs[0].turn, 241)
  agent.session.header = { cwd: h.home }
  rt.allowedBoardFile = async () => true
  const tool = ctx.registeredTools.get('task_board')
  const call = (action, args = {}) => tool.execute({ id, action, ...args }, { agent }).then(JSON.parse)
  const result = { summary: 'All fourteen reports verified.', evidence, importance: 82, urgency: 61 }
  await assert.rejects(call('submit', result), /Task blocked\./)
  assert.equal((await call('get')).status, 'blocked')
  assert.equal((await call('resume')).status, 'doing')
  const active = await get()
  assert.equal(active.recoveryPending, undefined)
  await assert.rejects(call('submit', { ...result, urgency: 101 }), /Use whole numbers/)
  assert.deepEqual(await get(), active)
  assert.equal((await call('submit', result)).status, 'review')
  const done = await get()
  assert.equal(done.events.filter(e => e.action === 'score').length, 1)
  assert.equal(done.rating.importance, 82)
  assert.equal(done.rating.urgency, 61)
  assert.equal(done.deliveries.length, 1)
  assert.equal(done.deliveries[0].files.length, evidence.length)
  assert.deepEqual(done.deliveries[0].evidence, evidence)
  assert.deepEqual(done.runs, blocked.runs)
  assert.deepEqual(await store.get(user, other.id), other)
})

async function lateScore(t) {
  const { rt, ctx, agent, begin, admit, emit, home } = await team(t)
  const { store } = rt.board
  const request = oldRequest(Date.now() + 60000)
  begin(request, 8)
  await admit('direct-api', request)
  const user = { user:true }
  const [before] = await store.list(user)
  const { id } = before
  const get = () => store.get(user, id)
  const call = args => ctx.registeredTools.get('task_board').execute({ id, ...args }, { agent }).then(JSON.parse)
  const child = await store.offer({ source:'bot', parentId:id, botId:'peer', issuerId:'lead',
    sessionId:'p', inputId:'required-child', title:'Verify the final report' })
  const pending = await get()
  assert.equal(pending.dependencies[0].required, true)
  const score = { importance:82, urgency:61 }
  const submit = { action:'submit', summary:'Verified package.', evidence:['https://example.invalid/result'], ...score }
  await assert.rejects(call(submit), /A required dependency is still open/)
  assert.deepEqual(await get(), pending)
  emit('turn/end', { turn:8, reason:{ kind:'completed' } })
  await rt.board.settled()
  const due = await get()
  assert.equal(due.reportDue, 'progress')
  assert.equal(due.runs.at(-1).turn, 8)
  assert.equal(due.runs.at(-1).closeout.result, 'progress')
  const followup = msg('你好', 'followup')
  begin(followup, 9)
  assert.ok((await admit('direct-api', followup)).includes(id))
  const progress = { action:'progress', outcome:'Checked inputs, awaiting the required result.' }
  return { get, call, score, submit, progress, due, id, store, child, home }
}

for (const rated of [false,true]) test('late rating: report pending dependency in original chat, rated=' + rated, async t => {
  const { get, call, score, submit, progress, due, home } = await lateScore(t)
  const receipt = await call(rated ? { ...progress, ...score } : progress)
  const saved = await get()
  assert.equal(saved.reportDue, undefined)
  assert.equal(saved.status, 'doing')
  assert.deepEqual(saved.runs, due.runs)
  assert.deepEqual(saved.dependencies, due.dependencies)
  assert.deepEqual(saved.events.slice(due.events.length).map(e => e.action), rated ? ['score','progress'] : ['progress'])
  if (rated) {
    assert.equal(receipt.ranking.score, 73.6)
    assert.equal(saved.rating.importance, score.importance)
    assert.equal(saved.rating.urgency, score.urgency)
    assert.equal(saved.rating.by, 'lead')
  } else assert.deepEqual(saved.rating, due.rating)
  await assert.rejects(call(submit), /A required dependency is still open/)
  assert.deepEqual(await get(), saved)
  const db = JSON.parse(await readFile(join(home, 'task-board-v1.json'), 'utf8'))
  assert.deepEqual(db.cards.find(row => row.id === saved.id).rating, saved.rating)
})

test('late rating: an invalid receipt, separate score or unrelated write cannot save a rating', async t => {
  const { get, call, score, submit, progress, due, id, store } = await lateScore(t)
  const rated = { ...progress, ...score }
  for (const args of [
    { action:'score', ...score }, { action:'plan', steps:['No change'], ...score },
    { action:'block', reason:'No access', ...score }, submit,
  ]) await assert.rejects(call(args), /Score only/)
  for (const args of [
    { ...rated, outcome:' ' }, { ...rated, importance:101 }, { ...rated, urgency:undefined },
    { ...rated, action:'step', index:42 },
  ]) await assert.rejects(call(args))
  for (const who of [
    { botId:'lead' }, { botId:'lead', sessionId:'other' }, { botId:'lead', sessionId:'s', roomId:'elsewhere' },
    { botId:'peer', sessionId:'s' }, { user:true },
  ]) await assert.rejects(store.act(who, { id, ...rated }))
  assert.deepEqual(await get(), due)
  await call(progress)
  const saved = await get()
  await assert.rejects(call(rated), /Progress is unchanged/)
  assert.deepEqual(await get(), saved)
})

test('late rating: control, pause, command and cancellation still guard pending progress', async t => {
  const { get, call, score, progress, id, store } = await lateScore(t)
  const user = { user:true }
  const unchanged = async () => {
    const prior = await get()
    await assert.rejects(call({ ...progress, ...score }))
    assert.deepEqual(await get(), prior)
  }
  const pause = await store.act(user, { id, action:'pause' })
  await unchanged()
  await call({ action:'checkpoint', controlId:pause.control.id, reason:'Saved' })
  await unchanged()
  await store.act(user, { id, action:'unpause' })
  const reminder = await store.act(user, { id, action:'remind' })
  await unchanged()
  await store.complete(id, reminder.command.id, { inputId:'reminder' })
  const cancel = await store.act(user, { id, action:'cancel' })
  await call({ action:'checkpoint', controlId:cancel.control.id, reason:'Stopped' })
  assert.equal((await get()).status, 'cancelled')
  await unchanged()
})

test('late rating: a newer admission cannot reuse a previous closeout', async t => {
  const { get, call, score, progress, id, store } = await lateScore(t)
  const who = { botId:'lead', sessionId:'s' }
  const next = { id, sessionId:'s', inputId:'amended', messageId:'m-amended' }
  await store.extend(who, { ...next, text:'Verify the other report' })
  await store.admit(who, { ...next, runId:'new', turn:10 })
  const current = await get()
  assert.equal(current.reportDue, 'progress')
  assert.equal(current.runs.at(-1).closeout, undefined)
  await assert.rejects(call({ ...progress, ...score }), /Score only/)
  assert.deepEqual(await get(), current)
})

for (const rated of [false,true]) test('late rating: last step still requires delivery, rated=' + rated, async t => {
  const { get, call, score, progress, id, store, child } = await lateScore(t)
  await call({ action:'plan', steps:['Check receipt'] })
  await call({ action:'waive', id:child.id, reason:'No independent verification required.' })
  await store.act({ user:true }, { action:'edit', id, importance:10 })
  assert.equal((await get()).reportDue, 'progress')
  const step = { action:'step', index:0, outcome:'Receipt verified' }
  const receipt = await call(rated ? { ...step, ...score } : step)
  const delivery = await get()
  assert.equal(delivery.reportDue, 'delivery')
  assert.equal(delivery.steps[0].done, true)
  if (rated) {
    assert.equal(receipt.ranking.score, 30.4)
    assert.deepEqual(delivery.events.slice(-3).map(e => e.action), ['score','step','report-delivery'])
  }
  for (const args of [progress, { ...step, outcome:'Changed' }, { action:'score' }]) {
    await assert.rejects(call({ ...args, importance:1, urgency:2 }), /Score only/)
  }
  assert.deepEqual(await get(), delivery)
})

test('late rating: a duplicate step cannot replace the rating or clear a fresh progress request', async t => {
  const { get, call, score, id, store } = await lateScore(t)
  await call({ action:'plan', steps:['Check inputs'] })
  const step = { id, action:'step', index:0, outcome:'Inputs checked' }
  await call(step)
  const who = { botId:'lead', sessionId:'s' }
  const next = { id, sessionId:'s', inputId:'amended', messageId:'m-amended', runId:'next', turn:10 }
  await store.extend(who, { ...next, text:'Check the new inputs' })
  await store.admit(who, next)
  await store.closeout(who, [next])
  const due = await get()
  assert.equal(due.reportDue, 'progress')
  const result = await store.act(who, { ...step, ...score })
  assert.equal(result.stepUnchanged, true)
  assert.deepEqual(await get(), due)
})

test('late rating: recovery uses its own completed turn after the original was interrupted', async t => {
  const { rt, ctx, agent, begin, admit, emit } = await team(t)
  const { store } = rt.board
  const original = oldRequest(Date.now() + 60000)
  begin(original, 8)
  await admit('direct-api', original)
  emit('turn/end', { turn:8, reason:{ kind:'aborted', reason:{ kind:'disposed' } } })
  await rt.board.settled()
  const [blocked] = await store.list({ user:true })
  assert.equal(blocked.status, 'blocked')
  const { id, sessionId, inputId } = blocked
  const who = { botId:'lead', sessionId }
  const row = { id, sessionId, inputId, recoveryOf:blocked.runs[0].runId, runId:'retry',
    messageId:'retry-input', turn:9, checkedAt:Date.now() }
  await store.admit(who, row)
  await store.closeout(who, [row])
  const due = await store.get(who, id)
  assert.equal(due.reportDue, 'progress')
  assert.notEqual(due.runs[0].closeout?.result, 'progress')
  assert.equal(due.runs[0].recovery.closeout.result, 'progress')
  const followup = msg('你好', 'after-retry')
  begin(followup, 10)
  await admit('direct-api', followup)
  await ctx.registeredTools.get('task_board').execute({
    id, action:'progress', outcome:'Checked the restored input', importance:55, urgency:70,
  }, { agent })
  const saved = await store.get(who, id)
  assert.equal(saved.reportDue, undefined)
  assert.equal(saved.rating.importance, 55)
  assert.deepEqual(saved.runs, due.runs)
})

for (const key of ['runId','messageId','turn','sessionId','closeout']) {
  test('late rating: incomplete receipt cannot authorize scoring without ' + key, async t => {
    const { home, id, score, progress } = await lateScore(t)
    const file = join(home, 'task-board-v1.json')
    const data = JSON.parse(await readFile(file, 'utf8'))
    delete data.cards.find(card => card.id === id).runs.at(-1)[key]
    await writeFile(file, JSON.stringify(data))
    const { rt } = await team(t, home)
    const { store } = rt.board
    const who = { botId:'lead', sessionId:'s' }
    const due = await store.get(who, id)
    assert.equal(due.reportDue, 'progress')
    await assert.rejects(store.act(who, { id, ...progress, ...score }), /Score only/)
    assert.deepEqual(await store.get(who, id), due)
    assert.equal((await store.act(who, { id, ...progress })).reportDue, undefined)
  })
}

test('submission proof: exact evidence instructions survive full and short task hints', async t => {
  const {rt, ctx, agent, begin, admit} = await team(t)
  const input = msg('调查图片上传问题，修复后提供测试报告')
  begin(input)
  await admit('direct-api', input)
  const [card] = await rt.board.store.list({user:true})
  const tool = ctx.registeredTools.get('task_board')
  const callId = 'get-before-summary', id = card.id
  const text = await tool.execute({action:'get',id,scope:'work'},{agent,callId})
  const result = {role:'tool',toolCallId:callId,isError:false,source:{kind:'tool',callId},content:[{type:'text',text}]}
  const initial = await admit('direct-api',input)
  const native = await admit('local-codex-cli',input)
  const brief = await rt.board.beforeModel(agent,{sessionId:agent.id,provider:'direct-api',messages:[input,result]})
  assert.ok(brief.length < initial.length)
  for (const hint of [initial, brief, native]) {
    assert.match(hint, /message:<id> of your own final reply here/u)
    assert.match(hint, /file:<path>.*https URL/u)
    assert.match(hint, /message:next.*exact summary/u)
  }
  assert.equal(card.steps.length, 2)
  for (const [index, outcome] of ['定位图片上传配置缺失','补全配置并复测通过'].entries()) {
    await tool.execute({action:'step',id,index,outcome},{agent})
  }
  const get = ctx.get
  const summary = '结论为图片上传配置缺失，补全后复测已恢复。'
  const events = [
    {type:'user/message',data:input},
    {type:'assistant/message',data:{turn:1,message:{role:'assistant',id:'proof',content:[{type:'text',text:summary}]}}},
  ]
  ctx.get = key => key === 'sessionQuery' ? {observeSession:async () => ({events})} : get(key)
  const submit = evidence => tool.execute({action:'submit',id,summary,evidence},{agent})
  for (const refs of [[],['message:' + input.id],['message:proof','message:' + input.id]]) {
    await assert.rejects(submit(refs), /Task evidence unavailable/u)
  }
  assert.deepEqual((await rt.board.store.get({user:true},id)).deliveries,[])
  await submit(['message:proof'])
  const final = await rt.board.store.get({user:true},id)
  assert.equal(final.status,'review')
  assert.equal(final.deliveries.length,1)
  assert.deepEqual(final.deliveries[0].evidence,['message:proof'])
})
