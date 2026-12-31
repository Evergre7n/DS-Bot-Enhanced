import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/board-runtime.js'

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

test('a short review reference is issued on get only and binds one issuer, session, card and submission', async t => {
  const { exec, id, agent, store, owner, issuer, deliveryId } = await issuedReview(t)
  const detail = await exec({ action:'get', id })
  assert.equal(detail.deliveryId, deliveryId)
  assert.match(detail.reviewRef, /^R-[a-f0-9]{12}$/u)
  assert.equal((await exec({ action:'get', id })).reviewRef, detail.reviewRef)
  assert.ok((await exec({ action:'list' })).every(row => !row.reviewRef))
  const badOriginal = deliveryId.slice(0, 7) + deliveryId.slice(8)
  const accept = value => exec({ action:'accept', id, deliveryId:value })
  await assert.rejects(accept(badOriginal), /changed.*get/i)
  await assert.rejects(accept(detail.reviewRef.slice(0, -1)), /changed.*get/i)
  const original = agent.session
  agent.session = { ...original }
  await assert.rejects(accept(detail.reviewRef), /changed.*get/i)
  agent.session = original
  const second = await store.offer({ source:'bot', inputId:'other', botId:owner.botId,
    issuerId:issuer.botId, sessionId:'private-session', title:'Review another result' })
  await assert.rejects(exec({ action:'accept', id:second.id, deliveryId:detail.reviewRef }))
  assert.equal((await store.get(issuer,id)).status, 'review')
  assert.equal((await accept(detail.reviewRef)).status, 'done')
  await assert.rejects(accept(detail.reviewRef), /not awaiting review/i)
})

test('returning and replacing the delivery invalidates the review reference before and after another get', async t => {
  const { store, exec, id, owner, issuer, submit, deliveryId } = await issuedReview(t)
  const prior = (await exec({ action:'get', id })).reviewRef
  const pending = await store.act(issuer, { id, action:'rework', deliveryId, reason:'Check the new files' })
  await store.complete(id, pending.command.id, { inputId:'return' })
  await store.act(owner, { action:'start', id })
  const next = await store.act(owner, { ...submit, summary:'Checked', evidence:['message:new'] })
  await assert.rejects(exec({ action:'accept', id, deliveryId:prior }), /changed.*get/i)
  const fresh = await exec({ action:'get', id })
  assert.notEqual(fresh.reviewRef, prior)
  assert.equal(fresh.deliveryId, next.deliveries[1].id)
  await assert.rejects(exec({ action:'accept', id, deliveryId:prior }), /changed.*get/i)
  assert.equal((await exec({ action:'accept', id, deliveryId:fresh.reviewRef })).status, 'done')
})

test('issuer queues keep old reviews discoverable, separate history and never sign or expose evidence on list', async t => {
  const { exec, id, issuer, store, owner, submit, deliveryId } = await issuedReview(t)
  const other = await store.offer({ source:'user', inputId:'my-order', botId:issuer.botId, sessionId:'s', title:'My task' })
  await store.act(issuer, { action:'register', id:other.id })
  await store.admit(issuer, { id:other.id, inputId:'my-order', runId:'own-run', sessionId:'s' })
  await store.act(issuer, { ...submit, sessionId:'s', id:other.id })
  const before = await store.get(issuer, id)
  const at = before.deliveries[0].at
  t.mock.method(Date, 'now', () => at + 5 * 86400000)
  assert.equal((await exec({ action:'list' })).length, 2)
  const reviews = () => exec({ action:'list', scope:'reviews' })
  const history = () => exec({ action:'list', scope:'history' })
  const pending = await reviews()
  assert.deepEqual(pending.map(c => c.id), [id])
  assert.equal(pending[0].reviewAt, at)
  assert.doesNotMatch(JSON.stringify(pending), /secret|private-session|deliveryId|reviewRef|Complete/)
  assert.deepEqual(await history(), [])
  assert.deepEqual(await store.get(issuer, id), before)
  await assert.rejects(exec({ action:'list', scope:'everything' }), /scope/i)
  await exec({ action:'accept', id, deliveryId })
  assert.deepEqual(await reviews(), [])
  assert.deepEqual((await history()).map(c => [c.id,c.status]), [[id,'done']])
  assert.equal((await store.get(owner, id)).status, 'done')
  assert.deepEqual((await exec({ action:'list' })).map(c => c.id), [other.id])
})

test('issuer queue cursors survive a decision on the page boundary and keep their scope', async t => {
  const { store, issuer, owner, submit, exec, id } = await issuedReview(t)
  const ids = [id]
  for (let i=0; i<49; i++) {
    const inputId = 'work-' + i
    const { id } = await store.offer({ source:'bot', inputId, botId:owner.botId, issuerId:issuer.botId,
      sessionId:'private-session', title:'New job ' + i })
    await store.act(owner, { action:'register', id })
    await store.admit(owner, { id, inputId, runId:inputId, sessionId:'private-session' })
    await store.act(owner, { ...submit, id })
    ids.push(id)
  }
  const page = await exec({ action:'list', scope:'reviews' })
  assert.deepEqual(page.map(c => c.id), ids.slice(0,48))
  const end = page.at(-1)
  assert.deepEqual(end.next, { action:'list', scope:'reviews', after:end.id })
  const detail = await exec({ action:'get', id:end.id })
  await exec({ action:'accept', id:end.id, deliveryId:detail.reviewRef })
  assert.deepEqual((await exec(end.next)).map(c => c.id), ids.slice(48))
})

test('a backlog older than a day offers a private lookup only on natural assignments with no card id or implicit decision', async t => {
  const { rt, id, issuer, store, begin, admit, emit, deliveryId } = await issuedReview(t)
  rt.chatOf = key => key === 'lead' ? 's' : 'private-session'
  const before = await store.get(issuer, id)
  let clock = before.deliveries[0].at + 86400000
  t.mock.method(Date, 'now', () => clock)
  const make = (text, rpcId) => ({ role:'user', id:'in-'+rpcId, content:[{type:'text', text}], source:{ kind:'user', rpcId } })
  for (const turn of [1,2,3,4]) {
    const input = make(turn === 1 ? '你好' : '请独立检查报告并给出结论', 't'+turn)
    if (turn === 4) clock += 6 * 3600000
    begin(input, turn)
    const prompt = await admit('direct-api', input)
    assert.equal(prompt.includes('scope:"reviews"'), turn === 2 || turn === 4)
    assert.ok(!prompt.includes(id) && !prompt.includes(deliveryId))
    assert.doesNotMatch(prompt, /private-message|message:secret|Review one result/)
    emit('turn/end', {turn, reason:{kind:'completed'}})
    await rt.board.settled()
  }
  assert.deepEqual(await store.get(issuer, id), before)
})

for (const route of ['direct-api','local-codex-cli','local-antigravity','local-acp-agent-zcode1','local-acp-agent-minimax1','local-cursor-cli','local-opencode','local-acp-agent-dsh1','local-minimax-code']) {
  test(route + ' 根据本轮正式结论提交并自主完成，不能用空回复结案', async t => {
    const { rt, ctx, agent, begin, emit, admit } = await team(t)
    const tool = ctx.registeredTools.get('task_board')
    const exec = async args => JSON.parse(await tool.execute(args, { agent }))
    const input = { id:'in',role:'user',source:{ kind:'user',rpcId:'rpc' },content:[{type:'text',text:'请核对两份清单并给出结论'}] }
    begin(input)
    const prompt = await admit(route, input)
    assert.match(prompt,/complete:true/u)
    const [card] = await rt.board.store.list({user:true})
    const summary = '已逐项核对，两份清单的十项记录全部一致。'
    const pending = await exec({ action:'submit',id:card.id,summary,evidence:['message:next'],complete:true })
    assert.equal(pending.awaitingConclusion,true)
    assert.equal((await rt.board.store.get({user:true},card.id)).status,'doing')
    emit('assistant/message',{turn:1,message:{id:'final-1',role:'assistant',content:[{type:'text',text:summary}]}})
    emit('turn/end',{turn:1,reason:{kind:'completed'}})
    await rt.board.settled()
    const done = await rt.board.store.get({user:true},card.id)
    assert.equal(done.status,'done')
    assert.equal(done.selfCompleted,true)
    assert.equal(done.events.at(-1).by,'lead')
    assert.deepEqual(done.deliveries[0].evidence,['message:final-1'])
    assert.equal(done.deliveries[0].acceptedAt,undefined)
  })
}

test('旧卡仅在用户正常输入时提示入口，不自动验收，复查后可用短引用逐项完成', async t=>{
  const {rt,ctx,agent,begin,admit,emit} = await team(t)
  const { store } = rt.board
  const exec = async args => JSON.parse(await ctx.registeredTools.get('task_board').execute(args,{agent}))
  const owner={botId:'lead'}
  const {id} = await store.offer({botId:'lead',sessionId:'s',source:'user',inputId:'earlier',title:'An older private request'})
  await store.act(owner,{action:'register',id})
  await store.act(owner,{action:'start',id})
  const previous = await store.act(owner,{action:'submit',id,summary:'已核对两份报告，结果完全一致。',evidence:['message:private']})
  const input = { id:'q',role:'user',source:{kind:'user',rpcId:'other'},content:[{type:'text',text:'你好'}] }
  begin(input)
  const prompt = await admit('direct-api',input)
  assert.match(prompt,/scope:"completions"/)
  assert.ok(!prompt.includes(id))
  assert.doesNotMatch(prompt,/An older private request|message:private/)
  assert.equal((await store.get(owner,id)).status,'review')
  const list=await exec({action:'list',scope:'completions'})
  assert.deepEqual(list.map(x=>x.id),[id])
  assert.equal(list[0].deliveryId,undefined)
  assert.deepEqual(await exec({action:'list',scope:'reviews'}),[])
  const saved=await exec({action:'get',id})
  assert.equal(saved.canComplete,true)
  assert.equal(saved.deliveryId,previous.deliveries[0].id)
  assert.match(saved.reviewRef,/^R-/u)
  await assert.rejects(exec({action:'accept',id,deliveryId:saved.reviewRef}),/Only the issuer/)
  const result=await exec({action:'complete',id,deliveryId:saved.reviewRef})
  assert.equal(result.selfCompleted,true)
  assert.deepEqual(await exec({action:'list',scope:'completions'}),[])
  assert.equal((await exec({action:'list',scope:'history'}))[0].id,id)
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
})

test('Bot tool and actual turn context switch to the top score only after progress is saved', async t => {
  const { rt, ctx, agent, begin, emit, home } = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const exec = args => tool.execute(args,{agent}).then(JSON.parse)
  const messages = ['请复核安装包','查明原因并给出结论'].map((text,i) => ({
    role:'user', id:'m'+i, source:{kind:'user',rpcId:'req'+i}, content:[{type:'text',text}],
  }))
  begin(messages[0])
  emit('user/message',messages[1])
  const ask = () => rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages})
  const intro = await ask()
  const tasks = await exec({action:'list',scope:'next'})
  assert.equal(tasks.length,2)
  const [a,b] = tasks.map(row => row.id)
  assert.ok(intro.includes('Next '+a))
  assert.ok(tasks.every(row => Number.isFinite(row.score) && !row.title && !row.evidence))
  assert.ok((await exec({action:'get',id:a})).rating.automatic)
  const score = (id,importance,urgency) => exec({action:'score',id,importance,urgency})
  await score(a,80,80)
  const result = await score(b,20,10)
  assert.deepEqual(result.nextTask,{ id:a,score:80,waiting:1 })
  await exec({action:'plan',id:a,steps:['Prepare','Save']})
  await rt.board.store.act({user:true},{action:'edit',id:b,importance:100,urgency:100})
  assert.ok((await ask()).includes('Next '+a))
  const more = await exec({action:'step',id:a,index:0,outcome:'Verified input'})
  assert.equal(more.nextTask.id,b)
  assert.equal(more.nextTask.score,100)
  const updated = await ask()
  assert.ok(updated.includes('Next '+b))
  assert.ok(updated.indexOf(b)<updated.indexOf(a))
  const blocked = await exec({action:'block',id:b,reason:'Waiting for source data'})
  assert.equal(blocked.nextTask.id,a)
  const saved = await exec({action:'get',id:a})
  assert.equal(saved.steps[0].done,true)
  assert.equal(saved.status,'doing')
  assert.deepEqual((await exec({action:'list',scope:'next'})).map(row=>row.id),[a])
  await rt.board.settled()
  const reopened = await team(t,home)
  const check = reopened.ctx.registeredTools.get('task_board')
  const cold = JSON.parse(await check.execute({action:'list',scope:'next'},{agent:reopened.agent}))
  assert.ok(!cold.some(row=>row.id===b))
})

test('a higher scoring unfinished user task can resume at its saved step only in the same recipient scope', async t => {
  const {rt,ctx,agent,begin,emit,admit} = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const exec = args => tool.execute(args,{agent}).then(JSON.parse)
  const msg = (text,id) => ({ role:'user',id,source:{kind:'user',rpcId:id},content:[{type:'text',text}] })
  const original = msg('请复核安装包','old')
  begin(original)
  await admit('direct-api',original)
  const [base] = await exec({action:'list',scope:'next'})
  await exec({action:'score',id:base.id,importance:96,urgency:95})
  await exec({action:'plan',id:base.id,steps:['Verify package','Publish test results']})
  await exec({action:'step',id:base.id,index:0,outcome:'Checked'})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const check = await exec({action:'get',id:base.id})
  assert.equal(check.runs.at(-1).closeout.result,'reported')
  const hello = msg('你好','greeting')
  begin(hello,2)
  assert.ok(!(await admit('direct-api',hello)).includes(base.id))
  emit('turn/end',{turn:2,reason:{kind:'completed'}})
  await rt.board.settled()
  const pending = msg('查明原因并给出结论','new')
  begin(pending,3)
  const prompt = await admit('direct-api',pending)
  assert.ok(prompt.includes('Next '+base.id))
  assert.ok(!prompt.includes('Verify package'))
  const [current,newItem] = await exec({action:'list',scope:'next'})
  assert.equal(current.id,base.id)
  const live = rt.board.store
  const opts = { sessionId:agent.id, ids:new Set([newItem.id]) }
  assert.deepEqual(live.executionOrder({botId:'lead'},{...opts,recipient:{issuerId:'peer'}}).map(i=>i.id),[newItem.id])
  assert.deepEqual(live.executionOrder({botId:'lead'},opts).map(i=>i.id),[newItem.id])
  emit('tool/call',{name:'write_file'})
  await live.act({user:true},{action:'edit',id:newItem.id,importance:100,urgency:100})
  assert.ok((await admit('direct-api',pending)).includes('Next '+base.id))
  const updated = await exec({action:'step',id:base.id,index:1,outcome:'Test results ready'})
  assert.equal(updated.nextTask.id,newItem.id)
  assert.equal((await exec({action:'get',id:base.id})).runs.length,1)
})

test('the first progress receipt carries the Bot score and the final text keeps its own verified rating',async t=>{
  const { rt,ctx,agent,begin,admit } = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const exec = args => tool.execute(args,{agent}).then(JSON.parse)
  const msg = { role:'user',id:'quick',source:{kind:'user',rpcId:'quick-in'},content:[{ type:'text',text:'请把测试报告发给我' }] }
  begin(msg)
  const prompt = await admit('direct-api',msg)
  const [task] = await exec({action:'list',scope:'next'})
  assert.ok(task)
  assert.match(prompt,/importance.*urgency/)
  const id = task.id
  const before = await exec({action:'get',id})
  assert.equal(before.rating.automatic,true)
  const progress = await exec({action:'progress',id,outcome:'Checks finished',importance:80,urgency:5})
  assert.equal(progress.ranking.score,50)
  assert.equal(progress.nextTask,undefined)
  assert.equal((await exec({action:'list',scope:'next'}))[0].rated,true)
  const args = {action:'submit',id,summary:'The release passed the checks.',evidence:['message:next'],complete:true}
  await assert.rejects(exec({...args,importance:0,urgency:101}))
  assert.equal((await exec({action:'get',id})).proposal,undefined)
  const receipt = await exec({...args,importance:0,urgency:0})
  assert.ok(receipt.awaitingConclusion)
  assert.equal(receipt.ranking.score,0)
  const updated = await rt.board.store.get({user:true},id)
  assert.equal(updated.status,'doing')
  assert.equal(updated.rating.importance,0)
  assert.equal(updated.rating.by,'lead')
  assert.equal(updated.proposal.complete,true)
  assert.deepEqual(updated.events.slice(-2).map(item=>item.action),['score','awaiting-conclusion'])
})

test('an unrelated receipt cannot interrupt a focused write even if another card becomes urgent',async t=>{
  const { rt,ctx,agent,begin,emit } = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const exec = args => tool.execute(args,{agent}).then(JSON.parse)
  const messages = ['请复核安装包','查明原因并给出结论','请修复界面并验证'].map((text,i)=>({
    role:'user',id:'write-'+i,source:{kind:'user',rpcId:'write-'+i},content:[{type:'text',text}],
  }))
  begin(messages[0])
  for (const msg of messages.slice(1)) emit('user/message',msg)
  const ask = () => rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages})
  await ask()
  const tasks = await exec({action:'list',scope:'next'})
  assert.equal(tasks.length,3)
  const [active,later,urgent] = tasks.map(t=>t.id)
  await exec({action:'plan',id:active,steps:['Write','Verify']})
  emit('tool/call',{name:'write_file'})
  await rt.board.store.act({user:true},{action:'edit',id:urgent,importance:100,urgency:100})
  const result = await exec({action:'block',id:later,reason:'Source unavailable'})
  assert.equal(result.nextTask.id,active)
  assert.equal(result.nextTask.switchAfterStep,true)
  assert.ok((await ask()).includes('Next '+active))
  const saved = await exec({action:'step',id:active,index:0,outcome:'Write completed'})
  assert.equal(saved.nextTask.id,urgent)
  assert.equal((await exec({action:'get',id:active})).steps[0].done,true)
})

test('a native step receipt notices a higher scoring card that became eligible after the prompt',async t=>{
  const { rt,ctx,agent,begin,emit,admit } = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const exec = args => tool.execute(args,{agent}).then(JSON.parse)
  const msg = (id,text) => ({ role:'user',id,source:{kind:'user',rpcId:id},content:[{type:'text',text}] })
  const first = msg('old-order','请复核安装包')
  begin(first)
  await admit('direct-api',first)
  const [{id}] = await exec({action:'list',scope:'next'})
  await exec({action:'plan',id,steps:['Prepare','Verify'],importance:95,urgency:99})
  await exec({action:'step',id,index:0,outcome:'Prepared'})
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await rt.board.settled()
  const owner = {user:true}
  await rt.board.store.act(owner,{action:'pause',id})
  const second = msg('new-order','查明原因并给出结论')
  begin(second,2)
  await admit('direct-api',second)
  const choices = await exec({action:'list',scope:'next'})
  assert.equal(choices.length,1)
  const current = choices[0].id
  await exec({action:'plan',id:current,steps:['Analyze','Report']})
  await rt.board.store.act(owner,{action:'unpause',id})
  const saved = await exec({action:'step',id:current,index:0,outcome:'Analyzed'})
  assert.equal(saved.nextTask.id,id)
  assert.equal(saved.nextTask.score,96.6)
  assert.equal((await exec({action:'get',id:current})).steps[0].done,true)
})

test('a delayed retry of the previous step cannot replace a newer rating or end the active write',async t=>{
  const { rt,ctx,agent,begin,emit } = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const exec = args => tool.execute(args,{agent}).then(JSON.parse)
  const messages = ['请复核安装包','查明原因并给出结论'].map((text,i)=>({
    role:'user',id:'slow-'+i,source:{kind:'user',rpcId:'slow-'+i},content:[{type:'text',text}],
  }))
  begin(messages[0])
  emit('user/message',messages[1])
  const ask = () => rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages})
  await ask()
  const [{id},other] = await exec({action:'list',scope:'next'})
  await exec({action:'plan',id,steps:['Prepare','Save']})
  const step = {action:'step',id,index:0,outcome:'Prepared',importance:70,urgency:70}
  await exec(step)
  await exec({action:'score',id,importance:90,urgency:90})
  emit('tool/call',{name:'write_file'})
  await rt.board.store.act({user:true},{action:'edit',id:other.id,importance:100,urgency:100})
  const before = await exec({action:'get',id})
  const late = await exec(step)
  const after = await exec({action:'get',id})
  assert.deepEqual(after.rating,before.rating)
  assert.equal(after.events.length,before.events.length)
  assert.ok(!late.nextTask || late.nextTask.id===id)
  assert.ok((await ask()).includes('Next '+id))
  const saved = await exec({action:'step',id,index:1,outcome:'Written'})
  assert.equal(saved.nextTask.id,other.id)
})

test('a saved step waits for all in-flight writes from this turn and ignores stale or unrelated results',async t=>{
  const { rt,ctx,agent,begin,emit } = await team(t)
  const tool = ctx.registeredTools.get('task_board')
  const exec = args => tool.execute(args,{agent}).then(JSON.parse)
  const messages = ['请复核安装包','查明原因并给出结论'].map((text,i)=>({
    role:'user',id:'async-'+i,source:{kind:'user',rpcId:'async-'+i},content:[{type:'text',text}],
  }))
  begin(messages[0])
  emit('user/message',messages[1])
  const ask = () => rt.board.beforeModel(agent,{provider:'direct-api',sessionId:agent.id,messages})
  await ask()
  const [{id},other] = await exec({action:'list',scope:'next'})
  await exec({action:'plan',id,steps:['Write','Check']})
  emit('tool/call',{name:'write_file',callId:'data',turn:1})
  emit('tool/call',{name:'commit',callId:'commit',turn:1})
  emit('tool/call',{name:'mcp__dsbot_1234abcd__task_board',callId:'step',turn:1})
  await rt.board.store.act({user:true},{action:'edit',id:other.id,importance:100,urgency:100})
  const saved = await exec({action:'step',id,index:0,outcome:'Write issued'})
  assert.equal(saved.nextTask.id,id)
  assert.equal(saved.nextTask.switchAfterStep,true)
  emit('tool/result',{turn:1,message:{toolCallId:'data'}})
  emit('tool/result',{turn:1,message:{toolCallId:'other'}})
  emit('tool/result',{turn:0,callId:'commit'})
  assert.ok((await ask()).includes('Next '+id))
  emit('tool/result',{turn:1,message:{source:{callId:'commit'}}})
  assert.ok((await ask()).includes('Next '+other.id))
  assert.equal((await exec({action:'get',id})).steps[0].done,true)
})

test('after an engine change list all includes blocked and finished assignments in this scope only',async t=>{
  const {ctx,rt,agent}=await team(t)
  const {store}=rt.board
  const tool=ctx.registeredTools.get('task_board')
  const exec=async args=>JSON.parse(await tool.execute(args,{agent}))
  const owner={botId:'lead'}
  const first=await store.offer({source:'bot',botId:'lead',issuerId:'peer',inputId:'prior',title:'Resume locally',sessionId:'s'})
  await store.act(owner,{id:first.id,action:'register'})
  await store.act(owner,{id:first.id,action:'block',reason:'Original CLI stopped'})
  const ended=await store.offer({source:'user',botId:'lead',inputId:'old',title:'Older request',sessionId:'s'})
  await store.act({user:true},{id:ended.id,action:'cancel'})
  await store.offer({source:'user',botId:'peer',inputId:'other',title:'Not a participant',sessionId:'p'})
  rt.roomOf=()=>({members:['lead','peer']})
  await store.offer({source:'room',botId:'lead',roomId:'r',inputId:'room',title:'Room only',sessionId:'r:s'})
  const all=await exec({action:'list',scope:'all'})
  assert.equal(all.length,2)
  assert.deepEqual(new Set(all.map(card=>card.id)),new Set([first.id,ended.id]))
  assert.equal(all.find(card=>card.id===first.id).status,'blocked')
  assert.ok(all.every(card=>!card.reviewRef && !card.evidence && !card.deliveries && !card.deliveryId))
  await assert.rejects(exec({action:'list',scope:'global'}),/Unknown task list scope/)
})

test('mine, active and blocked let a returning seat find its unfinished work without revealing other rooms or granting review', async t=>{
  const {ctx,rt,agent}=await team(t)
  const {store}=rt.board
  const exec=async scope=>JSON.parse(await ctx.registeredTools.get('task_board').execute({action:'list',scope},{agent}))
  const more=async (botId,inputId,issuerId,roomId)=>store.offer({source:roomId?'room':issuerId?'bot':'user',botId,issuerId,
    inputId,roomId,title:'Review '+inputId,sessionId:botId==='lead'?'s':'p'})
  const own=await more('lead','waiting','peer')
  await store.act({botId:'lead'},{id:own.id,action:'register'})
  await store.act({botId:'lead'},{id:own.id,action:'block',reason:'Previous connection expired'})
  const open=await more('lead','ready')
  const sent=await more('peer','delegated','lead')
  const ended=await more('lead','ended')
  await store.act({user:true},{id:ended.id,action:'cancel'})
  await more('peer','unrelated')
  rt.roomOf=()=>({members:['lead','peer']})
  await more('lead','private-room',undefined,'r')
  for (const [name,ids] of [['mine',[own.id,open.id]],['active',[own.id,open.id,sent.id]],['blocked',[own.id]]]) {
    const rows=await exec(name)
    assert.deepEqual(new Set(rows.map(row=>row.id)),new Set(ids),name)
    assert.ok(rows.every(row=>!row.reviewRef && !row.deliveryId && !row.evidence && !row.deliveries))
  }
  assert.equal((await exec('blocked'))[0].status,'blocked')
  assert.deepEqual(await exec('next'),[])
})

for (const provider of ['direct-api','local-acp-agent-zcode1','local-codex-cli']) {
  test(provider+' can read nextTask without an id without moving the current write or touching another sender',async t=>{
    const {rt,ctx,agent,begin,emit,home}=await team(t)
    const tool=ctx.registeredTools.get('task_board')
    const read=(args={action:'nextTask'})=>tool.execute(args,{agent}).then(JSON.parse)
    const messages=['请复核安装包','查明原因并给出结论'].map((text,i)=>({
      role:'user',id:'visible-'+i,source:{kind:'user',rpcId:'visible-'+i},content:[{type:'text',text}],
    }))
    begin(messages[0])
    emit('user/message',messages[1])
    await rt.board.beforeModel(agent,{provider,sessionId:agent.id,messages})
    const [first,second]=await read({action:'list',scope:'next'})
    await read({action:'plan',id:first.id,steps:['write','check']})
    await rt.board.store.act({user:true},{action:'edit',id:second.id,importance:100,urgency:100})
    const mark=rt.board.store.sequence()
    const next=await read()
    assert.deepEqual(next,{nextTask:{id:first.id,score:first.score,waiting:1,switchAfterStep:true}})
    assert.deepEqual(await read(),next)
    assert.equal(rt.board.store.sequence(),mark)
    await read({action:'step',id:first.id,index:0,outcome:'first result'})
    assert.deepEqual((await read()).nextTask,{id:second.id,score:100,waiting:1})
    await rt.board.store.act({user:true},{action:'pause',id:second.id})
    const readable=await read()
    assert.ok(readable.nextTask?.id===first.id || readable.nextTask===null)
    assert.ok(!JSON.stringify(readable).includes(second.id))
    const later=await team(t,home)
    const check=later.ctx.registeredTools.get('task_board')
    assert.deepEqual(JSON.parse(await check.execute({action:'nextTask'},{agent:later.agent})),{nextTask:null})
    await assert.rejects(read({action:'get'}),/Missing task id/)
    await assert.rejects(read({action:'submit'}),/Missing task id/)
  })
}

test('nextTask does not reveal the previous task in a new receipt turn',async t=>{
  const {ctx,agent,begin,admit,emit}=await team(t)
  const tool=ctx.registeredTools.get('task_board')
  const input={id:'specific',role:'user',source:{kind:'user',rpcId:'specific'},content:[{type:'text',text:'请修复排版并验证'}]}
  begin(input)
  await admit('local-acp-agent-zcode1',input)
  const query=()=>tool.execute({action:'nextTask'},{agent}).then(JSON.parse)
  assert.ok((await query()).nextTask?.id)
  emit('turn/end',{turn:1,reason:{kind:'completed'}})
  const follow={id:'other',role:'user',source:{kind:'bot',role:'reply',form:'relay',senderSessionId:'peer',exchangeId:'ack'},content:[{type:'text',text:'OK'}]}
  begin(follow,2)
  await admit('local-acp-agent-zcode1',follow)
  assert.deepEqual(await query(),{nextTask:null})
})

for (const source of ['user','bot']) test('the owner sees the correct submission rule on lookup and on the last step: '+source, async t=>{
  const {rt,ctx,agent}=await team(t)
  const store=rt.board.store, owner={botId:'lead'}
  const exec=async args=>JSON.parse(await ctx.registeredTools.get('task_board').execute(args,{agent}))
  const {id}=await store.offer({source, inputId:'origin',botId:'lead',sessionId:'s',title:'Verify two items',
    ...(source==='bot'?{issuerId:'peer'}:{})})
  await store.act(owner,{action:'register',id})
  await store.admit(owner,{id,inputId:'origin',runId:'work',sessionId:'s'})
  const first=await exec({action:'get',id})
  assert.match(first.submitRule,source==='bot'?/omit complete.*assigning Bot/iu:/verified.*complete:true/iu)
  assert.equal(first.canComplete,undefined)
  const plan=await exec({action:'plan',steps:['Read manifest','Check result'],id})
  assert.equal(plan.submitRule,undefined)
  const before=await exec({action:'step',id,index:0,outcome:'Read both input entries.'})
  assert.equal(before.submitRule,undefined)
  const last=await exec({action:'step',id,index:1,outcome:'Both entries match their results.'})
  assert.equal(last.submitRule,first.submitRule)
  const args={action:'submit',id,summary:'Both results match.',evidence:['message:m1']}
  if(source==='bot'){
    const issuer={botId:'peer'}
    assert.equal((await store.get(issuer,id)).submitRule,undefined)
    await assert.rejects(store.act(owner,{...args,complete:true}),/Only the assigned bot can complete a user task/u)
    assert.equal((await store.get(owner,id)).deliveries.length,0)
    const sent=await store.act(owner,args)
    assert.equal(sent.status,'review')
    assert.equal(sent.submitRule,undefined)
    const deliveryId=sent.deliveries[0].id
    assert.equal((await store.act(issuer,{action:'accept',id,deliveryId})).status,'done')
  }else{
    const done=await store.act(owner,{...args,complete:true})
    assert.equal(done.status,'done')
    assert.equal(done.submitRule,undefined)
  }
})

for(const source of ['bot','user']) test('resume returns current submit rule and guards peer self-completion: '+source,async t=>{
  const {rt,ctx,agent}=await team(t)
  const store=rt.board.store, owner={botId:'lead'}
  const exec=async args=>JSON.parse(await ctx.registeredTools.get('task_board').execute(args,{agent}))
  const {id}=await store.offer({source,inputId:'orig',botId:'lead',sessionId:'s',title:'Verify progress',
    ...(source==='bot'?{issuerId:'peer'}:{})})
  await store.act(owner,{action:'register',id})
  await store.admit(owner,{id,inputId:'orig',runId:'work',sessionId:'s'})
  await store.interrupted('work',[id],'aborted')
  const args={action:'submit',id,summary:'Verified progress with the full index.',evidence:['https://example.test/result'],complete:true}
  await assert.rejects(exec(args),/Task blocked/)
  const resumed=await exec({action:'resume',id})
  assert.equal(resumed.status,'doing')
  assert.match(resumed.submitRule,source==='bot'?/omit complete.*assigning Bot/iu:/verified.*complete:true/iu)
  const before=await store.get(owner,id)
  if(source==='bot'){
    for(const evidence of [args.evidence,['message:next'],['message:nonexistent']]){
      await assert.rejects(exec({...args,evidence}),/Only the assigned bot can complete a user task.*Omit complete on submit.*assigning Bot/)
      assert.deepEqual(await store.get(owner,id),before)
    }
    delete args.complete
    await assert.rejects(exec({...args,evidence:['message:nonexistent']}),/Task evidence unavailable/)
    const sent=await exec(args)
    assert.equal(sent.status,'review')
    assert.equal(sent.submitRule,undefined)
    assert.equal((await store.get(owner,id)).deliveries.length,1)
    const receipt={action:'accept',id,deliveryId:sent.deliveryId}
    await assert.rejects(store.act(owner,receipt),/Only the issuer/)
    assert.equal((await store.act({botId:'peer'},receipt)).status,'done')
  }else{
    assert.equal((await exec(args)).status,'done')
  }
})

test('missing child: prompt and lookup preserve the same correction instructions and scope',async t=>{
  const {rt,ctx,agent}=await team(t)
  const store=rt.board.store, owner={botId:'lead'}
  const tool=ctx.registeredTools.get('task_board')
  const exec=async args=>JSON.parse(await tool.execute(args,{agent}))
  const {id}=await store.offer({source:'bot',issuerId:'peer',inputId:'wait',botId:'lead',sessionId:'s',title:'Verify reply'})
  await store.act(owner,{action:'register',id})
  await store.admit(owner,{id,inputId:'wait',runId:'work',sessionId:'s'})
  const args={id,action:'block',waitKind:'dependency',allSteps:true,reviewInMinutes:10,
    reason:'Waiting for posted result',releaseWhen:'Verify the external report'}
  const held=await exec(args)
  assert.equal(held.status,'blocked')
  assert.match(held.required,/afterTaskId.*heldSince.*external/)
  assert.equal((await exec({id,action:'get'})).waitRule,held.required)
  assert.equal((await store.get({botId:'peer'},id)).waitRule,undefined)
  assert.equal((await store.get({user:true},id)).waitRule,undefined)
  const corrected=await exec({...args,heldSince:held.blockage.at,waitKind:'external'})
  assert.equal(corrected.status,'blocked')
  assert.equal(corrected.required,undefined)
  assert.equal((await exec({id,action:'get'})).waitRule,undefined)
  await assert.rejects(exec({id,action:'resume'}),/outcome/)
  assert.equal((await exec({id,action:'resume',outcome:'Published report checked.'})).status,'doing')
})

test('late reply after review keeps an accepted delivery read-only', async t => {
  const {store, issuer, id, exec, deliveryId} = await issuedReview(t)
  const live = await exec({action:'get',id})
  assert.equal(live.next, undefined)
  assert.equal(live.deliveryId,deliveryId)
  assert.equal((await exec({action:'accept',id,deliveryId})).status,'done')
  const before = await store.get(issuer,id)
  for (const scope of [undefined,'work']) {
    const detail = await exec(scope ? {action:'get',id,scope} : {action:'get',id})
    assert.equal(detail.status,'done')
    assert.equal(detail.deliveryId,undefined)
    assert.equal(detail.reviewRef,undefined)
    assert.equal(detail.next,'已验收，无需重复操作。')
    assert.ok(detail.deliveries.at(-1).acceptedAt)
    assert.doesNotMatch(JSON.stringify(detail),/message:secret/)
  }
  await assert.rejects(exec({action:'accept',id,deliveryId}),/not awaiting review/i)
  assert.deepEqual(await store.get(issuer,id),before)
})
