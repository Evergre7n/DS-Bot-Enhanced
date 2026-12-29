import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createTaskBoard } from '../src/host/task-board.js'

const user = { user:true }
const owner = { botId:'editor' }
const peer = { botId:'peer' }
const report = { action:'submit', summary:'Verified all rows in the final report.', evidence:['message:r1'] }

async function start(t, options = {}, steps = [], config = {}) {
  const home = await mkdtemp(join(tmpdir(),'board-completion-'))
  t.after(() => rm(home, { recursive:true, force:true }))
  const open = () => createTaskBoard({ home, bot:id=>({ id, name:id }), ...config })
  const board = open()
  const who = { ...owner, roomId:options.roomId }
  const { id } = await board.offer({ botId:'editor', source:'user', sessionId:'session',
    inputId:'order', title:'Verify the report', ...options })
  await board.act(who,{ action:'register', id, steps })
  await board.act(who,{ action:'start', id })
  return { board, open, id, who }
}

test('用户原单允许负责人在重启后确认本次交付，区分本人验收和执行人完成', async t => {
  const { board, id, open } = await start(t)
  const first = await board.act(owner,{ id, ...report })
  assert.equal(first.status, 'review')
  const fresh = open()
  const card = await fresh.get(owner,id)
  assert.equal(card.canComplete, true)
  assert.equal(card.deliveryId, card.deliveries.at(-1).id)
  const finish = { action:'complete', id, deliveryId:card.deliveryId }
  for (const invalid of [{ ...finish, deliveryId:undefined }, { ...finish, deliveryId:'old' }, { ...finish, action:'accept' }]) {
    await assert.rejects(fresh.act(owner,invalid))
  }
  await assert.rejects(fresh.act(peer, finish))
  await assert.rejects(fresh.act(user, finish))
  const result = await fresh.act(owner,finish)
  assert.equal(result.status,'done')
  assert.equal(result.selfCompleted,true)
  assert.equal(result.deliveries[0].acceptedAt,undefined)
  assert.equal(result.events.at(-1).by,'editor')
  assert.equal(result.events.at(-1).action,'complete')
  assert.equal(result.events.at(-1).detail,card.deliveryId)
  await assert.rejects(fresh.act(owner,finish))
  const saved = await open().get(user,id)
  assert.equal(saved.selfCompleted,true)
  assert.equal(saved.deliveries.length,1)
  assert.equal((await open().workspace(user,{})).cards[0].selfCompleted,true)
  assert.equal((await open().workspace(user,{countsOnly:true})).stats.open,0)
})

test('主动完成可与交付一起提交，清单和证据检查照常执行，普通提交仍待验',async t=>{
  const { board, id } = await start(t,{},['check'])
  const submit = { id,...report,complete:true }
  await assert.rejects(board.act(owner,submit),/Checklist/)
  await board.act(owner,{ action:'step',id,index:0,outcome:'Checked all rows' })
  await assert.rejects(board.act(owner,{...submit,evidence:[]}),/Evidence/)
  const completed = await board.act(owner,submit)
  assert.equal(completed.status,'done')
  assert.deepEqual(completed.events.slice(-2).map(x=>[x.action,x.status]),[['submit','review'],['complete','done']])
  assert.equal(completed.events.at(-1).detail,completed.deliveries[0].id)
  const normal = await start(t)
  const waiting = await normal.board.act(owner,{id:normal.id,...report})
  assert.equal(waiting.status,'review')
  const accepted = await normal.board.act(user,{id:normal.id,action:'accept',deliveryId:waiting.deliveries[0].id})
  assert.equal(accepted.status,'done')
  assert.ok(accepted.deliveries[0].acceptedAt)
  assert.ok(!accepted.selfCompleted)
})

test('Bot 派单不能自结，主卡不能跳过未验收的必需依赖',async t=>{
  const { board,id } = await start(t)
  const { id:child } = await board.offer({ source:'bot', botId:'peer', issuerId:'editor', sessionId:'p',
    parentId:id, inputId:'sub',title:'Check row labels' })
  await board.act(peer,{action:'register',id:child})
  await board.act(peer,{action:'start',id:child})
  await assert.rejects(board.act(peer,{id:child,...report,complete:true}))
  const sent = await board.act(peer,{id:child,...report})
  const deliveryId=sent.deliveries[0].id
  assert.ok(!sent.canComplete)
  await assert.rejects(board.act(peer,{action:'complete',id:child,deliveryId}))
  await assert.rejects(board.act(owner,{id,...report,complete:true}),/dependency/)
  await board.act(owner,{action:'accept',id:child,deliveryId})
  const final = await board.act(owner,{id,...report,complete:true})
  assert.equal(final.status,'done')
  assert.equal(final.progress.done,1)
})

test('下一条结论必须真实落盘后才可完成，丢失、错误或跨任务的结论不生效',async t=>{
  const { board, open, id } = await start(t)
  const cmd = {id,...report,sessionId:'session',complete:true,evidence:['message:next']}
  await assert.rejects(board.act(owner,cmd,()=>false))
  const saved = await board.act(owner,cmd,()=>true)
  assert.equal(saved.status,'doing')
  assert.equal(saved.deliveries.length,0)
  await assert.rejects(board.act(owner,{id,action:'complete',deliveryId:saved.proposal.id}))
  const fresh = open()
  await assert.rejects(fresh.act(owner,{...report,id,pendingId:'wrong'}))
  const final = await fresh.act(owner,{...report,id,sessionId:'session',pendingId:saved.proposal.id})
  assert.equal(final.status,'done')
  assert.equal(final.deliveries[0].evidence[0],'message:r1')
  assert.equal(final.selfCompleted,true)
})

test('用户打回已自行完成的卡，投递未确认前保留结果，返工后拒绝上一版编号',async t=>{
  const { board, id } = await start(t)
  const first = await board.act(owner,{id,...report,complete:true})
  const deliveryId=first.deliveries[0].id
  const rework={action:'rework',id,deliveryId,reason:'Check the missing appendix'}
  await assert.rejects(board.act(owner,rework))
  await assert.rejects(board.act(user,{...rework,reason:''}))
  await assert.rejects(board.act(user,{...rework,deliveryId:'old'}))
  const posted=await board.act(user,rework)
  assert.equal(posted.status,'done')
  assert.equal(posted.command.deliveryId,deliveryId)
  const ready=await board.complete(id,posted.command.id,{inputId:'returned'})
  assert.equal(ready.status,'ready')
  assert.ok(!ready.selfCompleted)
  assert.equal(ready.deliveries[0].reason,rework.reason)
  await board.act(owner,{action:'start',id})
  const updated=await board.act(owner,{id,...report,summary:'Rechecked the appendix.'})
  assert.equal(updated.deliveries.length,2)
  await assert.rejects(board.act(owner,{action:'complete',id,deliveryId}))
  const accepted=await board.act(user,{action:'accept',id,deliveryId:updated.deliveries.at(-1).id})
  await assert.rejects(board.act(user,{...rework,deliveryId:accepted.deliveries.at(-1).id}))
})

test('群交办仅限原群和执行席，退出群后不再有完成权限',async t=>{
  let inGroup=true
  const { board, id, who } = await start(t,{source:'room',roomId:'team',roomSeq:3},[],{inRoom:()=>inGroup})
  const posted=await board.act(who,{id,...report})
  const complete={action:'complete',id,deliveryId:posted.deliveries[0].id}
  await assert.rejects(board.act(owner,complete))
  await assert.rejects(board.act({...owner,roomId:'other'},complete))
  inGroup=false
  await assert.rejects(board.act(who,complete))
  inGroup=true
  assert.equal((await board.act(who,complete)).status,'done')
})
