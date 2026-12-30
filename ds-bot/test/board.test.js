import assert from 'node:assert/strict'
import { mkdtemp, open as hold, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createTaskBoard } from '../src/host/task-board.js'

const human = { user: true }
const owner = { botId: 'lead' }
const reviewer = { botId: 'review' }
const assignment = { botId: 'lead', source: 'user', inputId: 'in-1', sessionId: 's-1', title: 'Prepare release' }

async function bench(t) {
  const home = await mkdtemp(join(tmpdir(), 'task-board-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const open = () => createTaskBoard({ home, bot: id => ['lead','review','third'].includes(id) ? { id, name: id } : undefined })
  return { board: open(), open, home }
}

test('a bot must register a delivered assignment before starting, including concurrent retries and restart', async t => {
  const { board, open } = await bench(t)
  const ticket = await board.offer(assignment)
  assert.equal(ticket.status, 'pending')
  assert.equal((await board.list(human)).length, 1)
  await assert.rejects(board.act(reviewer, { action: 'register', id: ticket.id }))
  await assert.rejects(board.act(owner, { action: 'start', id: ticket.id }))
  const args = { action: 'register', id: ticket.id, steps: ['Prepare','Verify'] }
  const [a,b] = await Promise.all([board.act(owner, args), board.act(owner, args)])
  assert.equal(a.id, b.id)
  assert.equal(a.status, 'ready')
  const reopened = open()
  const same = await reopened.offer({ ...assignment, sessionId: 's-2' })
  assert.equal(same.id, a.id)
  assert.equal((await reopened.list(human)).length, 1)
  assert.equal((await reopened.act(owner, { action: 'start', id: a.id })).status, 'doing')
})

async function started(board, input = assignment, steps = []) {
  const id = (await board.offer(input)).id
  const who = { botId: input.botId }
  await board.act(who, { id, action: 'register', steps })
  await board.act(who, { id, action: 'start' })
  return id
}

// 在隔离目录直接占用替换目标，覆盖 Windows 的实际文件共享语义。
const windows = { skip: process.platform !== 'win32' }
for (const delta of [false, true]) {
  test('board contention: commit a single step once after a short read on ' + (delta ? 'delta' : 'base'), windows, async t => {
    const { board, home, open } = await bench(t)
    let id = await started(board, assignment, ['Verify'])
    const file = join(home, 'task-board-v1.json')
    if (delta) {
      const src = JSON.parse(await readFile(file, 'utf8'))
      src.cards = Array.from({ length: 256 }, (_, i) => ({ ...src.cards[0], id: 'item-' + i, inputId: 'input-' + i }))
      await writeFile(file, JSON.stringify(src))
      id = 'item-0'
      await open().act(human, { id, action: 'edit', notes: 'before' })
    }
    const updates = []
    const live = createTaskBoard({ home, bot: id => ({ id }), changed: r => updates.push(r) })
    const path = file + (delta ? '.delta' : '')
    const revision = JSON.parse(await readFile(path, 'utf8')).revision
    const reader = await hold(path, 'r')
    const timer = setTimeout(() => void reader.close(), 120)
    try {
      await live.act(owner, { id, action: 'step', index: 0, outcome: 'Verified' })
      await live.settled(true)
    } finally {
      clearTimeout(timer)
      await reader.close()
    }
    assert.deepEqual(updates, [revision + 1])
    assert.equal(JSON.parse(await readFile(path, 'utf8')).revision, revision + 1)
    assert.deepEqual((await open().get(owner, id)).progress, { done: 1, total: 1 })
    assert.equal((await readdir(home)).some(name => name.endsWith('.tmp')), false)
  })
}

test('board contention: revoked ownership prevents a pending replacement', windows, async t => {
  const { board, home, open } = await bench(t)
  const id = await started(board, assignment, ['Verify'])
  const path = join(home, 'task-board-v1.json')
  const reader = await hold(path, 'r')
  let checks = 0
  const live = createTaskBoard({ home, bot: id => ({ id }), owns: () => ++checks < 3 })
  try {
    await assert.rejects(live.act(owner, { id, action: 'step', index: 0, outcome: 'Lost' }), /read-only/)
    await assert.rejects(live.settled(true), /read-only/)
  } finally { await reader.close() }
  assert.equal(checks, 3)
  assert.equal((await open().get(owner, id)).progress.done, 0)
  assert.equal((await readdir(home)).some(name => name.endsWith('.tmp')), false)
})

test('board contention: bounded failure retains original data and allows the next write', windows, async t => {
  const { board, home, open } = await bench(t)
  const id = await started(board, assignment, ['Verify'])
  const path = join(home, 'task-board-v1.json')
  const old = await readFile(path)
  const reader = await hold(path, 'r')
  const args = { id, action: 'step', index: 0, outcome: 'Verified' }
  const at = performance.now()
  try {
    await assert.rejects(board.act(owner, args), /busy/i)
    await assert.rejects(board.settled(true), /busy/i)
    assert.ok(performance.now() - at < 3000)
  } finally { await reader.close() }
  assert.deepEqual(await readFile(path), old)
  assert.equal((await readdir(home)).some(name => name.endsWith('.tmp')), false)
  await board.act(owner, args)
  await board.settled(true)
  assert.equal((await open().get(owner, id)).progress.done, 1)
})

test('a parent waits for the issuing bot to accept each required result, then for its own issuer', async t => {
  const { board } = await bench(t)
  const id = await started(board, assignment, ['Build'])
  const sub = await started(board, { botId: 'review', issuerId: 'lead', source: 'bot', inputId: 'via-1', title: 'Inspect', parentId: id })
  const main = () => board.list(human).then(cards => cards.find(c => c.id === id))
  const submit = { action: 'submit', id, summary: 'Packaged', evidence: ['file:dist/package.zip'] }
  assert.deepEqual((await main()).progress, { done: 0, total: 2 })
  await board.act(owner, { id, action: 'step', index: 0, outcome: 'Built' })
  await assert.rejects(board.act(owner, { id, action: 'step', index: 1, outcome: 'fake' }))
  await assert.rejects(board.act(owner, submit), /dependency/i)
  await assert.rejects(board.act(reviewer, { action: 'submit', id: sub, summary: 'Looks good' }))
  const first = await board.act(reviewer, { action: 'submit', id: sub, summary: 'Checked', evidence: ['message:r1'] })
  assert.equal(first.status, 'review')
  const accept = { action: 'accept', id: sub, deliveryId: first.deliveries[0].id }
  await assert.rejects(board.act(reviewer, accept))
  await assert.rejects(board.act(human, accept))
  await assert.rejects(board.act(owner, submit), /dependency/i)
  assert.equal((await board.act(owner, accept)).status, 'done')
  const parent = await main()
  assert.deepEqual(parent.progress, { done: 2, total: 2 })
  assert.equal(parent.dependencies[0].summary, 'Checked')
  assert.equal(parent.status, 'doing')
  const final = await board.act(owner, submit)
  assert.equal(final.status, 'review')
  assert.equal((await board.act(human, { action: 'accept', id, deliveryId: final.deliveries[0].id })).status, 'done')
  await assert.rejects(board.act(owner, { id, action: 'start' }))
  assert.equal((await board.list({ botId: 'third' })).length, 0)
  assert.equal((await board.list(reviewer)).length, 1)
})

test('state guidance: the owner sees the real registration phase and cannot post progress on a cancelled request', async t => {
  const {board}=await bench(t)
  const {id}=await board.offer(assignment)
  const report=()=>board.act(owner,{id,action:'progress',outcome:'check'})
  await assert.rejects(report(),/not in progress.*get/i)
  await board.act(owner,{id,action:'register'})
  await assert.rejects(report(),/registered.*start/i)
  await board.act(owner,{id,action:'start'})
  assert.equal((await report()).status,'doing')
  const other=await board.offer({...assignment,inputId:'another'})
  await board.act(human,{id:other.id,action:'cancel',reason:'withdrawn'})
  await assert.rejects(board.act(owner,{id:other.id,action:'progress',outcome:'late'}),/ended before registration/i)
  assert.equal((await board.get(owner,other.id)).status,'ended')
  assert.equal((await board.get(owner,id)).status,'doing')
  const pause=await board.act(human,{id,action:'pause'})
  await assert.rejects(report(),/waiting for a task checkpoint/i)
  await board.act(owner,{id,action:'checkpoint',controlId:pause.control.id,reason:'safe'})
  await assert.rejects(report(),/paused/i)
  await board.act(human,{id,action:'cancel'})
  await assert.rejects(report(),/cancelled/i)
  assert.equal((await board.get(owner,id)).status,'cancelled')
})

for (const accepted of [false, true]) {
  test('state guidance: stale progress after ' + (accepted ? 'acceptance' : 'submission') + ' cannot reopen a card or blame its owner', async t => {
    const { board, open } = await bench(t)
    const id = await started(board)
    const sent = await board.act(owner, { action:'submit', id, summary:'Verified', evidence:['message:release'] })
    if (accepted) await board.act(human, { action:'accept', id, deliveryId:sent.deliveries[0].id })
    const before = await board.get(owner,id)
    assert.equal(before.status,accepted ? 'done' : 'review')
    const expected = accepted ? /already accepted.*no further progress/i : /in review.*issuer/i
    for (const action of ['progress','plan','step','block','submit']) {
      await assert.rejects(board.act(owner,{ id, action, index:0, outcome:'stale' }),expected)
    }
    await assert.rejects(board.act(reviewer,{ id, action:'progress', outcome:'x' }), /Task unavailable/)
    await assert.rejects(board.act({ ...owner, roomId:'other' },{ id, action:'progress', outcome:'x' }),/Task unavailable/)
    assert.deepEqual(await board.get(owner,id),before)
    assert.deepEqual(JSON.parse(JSON.stringify(await open().get(owner,id))),JSON.parse(JSON.stringify(before)))
  })
}

test('a return needs a reason and a confirmed send, stale approvals cannot accept a newer delivery', async t => {
  const { board, open } = await bench(t)
  const id = await started(board)
  const submit = { action: 'submit', id, summary: 'First', evidence: ['message:answer1'] }
  const first = await board.act(owner, submit)
  const deliveryId = first.deliveries[0].id
  const request = { action: 'rework', id, deliveryId }
  await assert.rejects(board.act(human, request))
  const pending = await board.act(human, { ...request, reason: 'Missing tests' })
  assert.equal(pending.status, 'review')
  const op = pending.command.id
  await assert.rejects(board.act(human, { id, action: 'accept', deliveryId }))
  await assert.rejects(board.complete(id, 'wrong-operation', { inputId: 'send-1' }))
  const next = await board.complete(id, op, { inputId: 'send-1' })
  assert.equal(next.status, 'ready')
  assert.equal(next.deliveries[0].reason, 'Missing tests')
  await board.act(owner, { action: 'start', id })
  const second = await board.act(owner, { ...submit, summary: 'Retested', evidence: ['message:answer2'] })
  const after = open()
  assert.equal((await after.list(human))[0].deliveries.length, 2)
  await assert.rejects(after.act(human, { action: 'accept', id, deliveryId }))
  await after.act(human, { action: 'accept', id, deliveryId: second.deliveries[1].id })
})

test('required children can be waived only with a recorded reason from their issuer', async t => {
  const { board } = await bench(t)
  const id = await started(board)
  const sub = await started(board, { botId: 'review', issuerId: 'lead', source: 'bot', inputId: 'via-2', title: 'Optional proof', parentId: id })
  await board.act(reviewer, { action: 'block', id: sub, reason: 'No data' })
  const waive = { id: sub, action: 'waive', reason: 'Optional metric only' }
  await assert.rejects(board.act(reviewer, waive))
  await assert.rejects(board.act(owner, { ...waive, reason: ' ' }))
  await board.act(owner, waive)
  const main = await board.act(owner, { action: 'submit', id, summary: 'Done', evidence: ['message:m'] })
  assert.equal(main.progress.total, 0)
  assert.equal(main.dependencies[0].waiver, waive.reason)
  assert.equal(main.dependencies[0].status, 'blocked')
})

test('only a confirmed per-task checkpoint pauses work, no other owner queue is touched', async t => {
  const { board, open } = await bench(t)
  const id = await started(board, assignment, ['Build'])
  const second = await started(board, { ...assignment, inputId: 'in-2' })
  await board.act(owner, { id, action: 'step', index: 0, outcome: 'Saved' })
  const pending = await board.act(human, { id, action: 'pause' })
  assert.equal(pending.status, 'doing')
  assert.equal(pending.control.type, 'pause')
  await assert.rejects(board.act(owner, { id, action: 'checkpoint', controlId: 'stale' }))
  await assert.rejects(board.act(owner, { id, action: 'submit', summary: 'Saved', evidence: ['message:x'] }))
  const saved = await board.act(owner, { id, action: 'checkpoint', controlId: pending.control.id, reason: 'Saved at step 1' })
  assert.equal(saved.status, 'paused')
  assert.equal(saved.progress.done, 1)
  assert.equal((await board.list(human)).find(c => c.id === second).status, 'doing')
  const next = open()
  const back = await next.act(human, { id, action: 'unpause' })
  assert.equal(back.status, 'doing')
  assert.equal(back.steps[0].outcome, 'Saved')
  const cancel = await next.act(human, { id, action: 'cancel' })
  assert.equal(cancel.status, 'doing')
  const cancelled = await next.act(owner, { id, action: 'checkpoint', controlId: cancel.control.id, reason: 'Stopped' })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal((await next.list(human)).find(c => c.id === second).status, 'doing')
})

test('edits do not signal progress, incomplete items block review, failed writes grant nothing', async t => {
  const { board, home, open } = await bench(t)
  const id = await started(board)
  const plan = await board.act(owner, { id, action: 'plan', steps: ['Inspect', 'Test'] })
  const edit = { id, action: 'edit', priority: 'urgent', notes: 'For me', dueAt: Date.now() + 3600000 }
  await assert.rejects(board.act(owner, edit))
  const edited = await board.act(human, edit)
  assert.equal(edited.priority, 'urgent')
  assert.equal(edited.lastProgressAt, plan.lastProgressAt)
  assert.equal(edited.progress.total, 2)
  await assert.rejects(board.act(owner, { action: 'submit', id, summary: 'OK', evidence: ['message:answer'] }))
  const ticket = await board.offer({ ...assignment, inputId: 'in-3' })
  const locked = createTaskBoard({ home, bot: () => true, writable: () => false })
  await assert.rejects(locked.act(owner, { id: ticket.id, action: 'register' }), /read-only/i)
  assert.equal((await open().list(human)).find(c => c.id === ticket.id).status, 'pending')
})

test('scope follows current membership, unrelated rooms and isolated bots cannot read delegated work', async t => {
  const { home } = await bench(t)
  const members = new Set(['lead','review','third'])
  const board = createTaskBoard({ home, bot: id => ({ id }), inRoom: (_,id) => members.has(id), isolated: id => id === 'guest' })
  const id = await started(board, { ...assignment, roomId: 'room-a' })
  const sub = await started(board, { botId: 'review', issuerId: 'lead', parentId: id, inputId: 'secret', title: 'Private proof', source: 'bot' })
  await board.act(reviewer, { id: sub, action: 'submit', summary: 'Private proof', evidence: ['message:dm'] })
  assert.equal((await board.list({ ...owner, roomId: 'room-a' })).length, 1)
  assert.doesNotMatch(JSON.stringify(await board.list({ user: true, roomId: 'room-a' })), /Private proof|secret|message:dm/)
  assert.equal((await board.list({ user: true, roomId: 'room-b' })).length, 0)
  assert.equal((await board.list({ botId: 'third', roomId: 'room-a' })).length, 0)
  await assert.rejects(board.offer({ ...assignment, botId: 'guest', issuerId: 'lead', parentId: id }))
  assert.equal((await board.list({ botId: 'guest' })).length, 0)
  members.delete('lead')
  await assert.rejects(board.act(owner, { id, action: 'plan', steps: ['New'] }))
  assert.equal((await board.list({ ...owner, roomId: 'room-a' })).length, 0)
  assert.equal((await board.list(human)).length, 2)
})

test('pending offers distinguish send from receipt, rejection and termination survive restarts without resends', async t => {
  const { board, open } = await bench(t)
  const pending = await board.offer({ ...assignment, delivery: 'sending' })
  const { id } = pending
  const register = { action: 'register', id }
  await assert.rejects(board.act(owner, register))
  await board.delivery(id, 'sent', { sessionId: 'actual' })
  await assert.rejects(board.act(owner, register))
  await board.delivery(id, 'delivered', { messageId: 'message-42' })
  await board.delivery(id, 'sent')
  const refused = await board.act(owner, { id, action: 'decline', reason: 'Wrong owner' })
  assert.equal(refused.status, 'ended')
  assert.equal(refused.messageId, 'message-42')
  assert.equal(refused.reason, 'Wrong owner')
  const stopped = await board.offer({ ...assignment, inputId: 'stop-me', delivery: 'sent' })
  await board.delivery(stopped.id, 'stopped', { reason: 'Removed from inbox' })
  const other = await board.offer({ ...assignment, inputId: 'wait', delivery: 'unsupported' })
  await assert.rejects(board.act(owner, { action: 'register', id: other.id }))
  const after = open()
  await assert.rejects(after.act(owner, register))
  assert.equal((await after.offer(assignment)).status, 'ended')
  assert.equal((await after.list(human)).find(c => c.id === stopped.id).status, 'ended')
  assert.equal((await after.list(human)).find(c => c.id === other.id).status, 'pending')
})

test('the same source and target grant a single execution, even if a fresh host retries after a crash', async t => {
  const { board, open } = await bench(t)
  const id = (await board.offer(assignment)).id
  const input = { id, inputId: assignment.inputId, runId: 'run-1' }
  await assert.rejects(board.admit(owner, input))
  await board.act(owner, { action: 'register', id })
  await assert.rejects(board.admit(reviewer, input))
  const ready = await board.admit(owner, input)
  assert.equal(ready.status, 'doing')
  assert.equal((await board.admit(owner, input)).events.length, ready.events.length)
  await assert.rejects(open().admit(owner, { ...input, runId: 'run-2' }), /replay/i)
  await assert.rejects(board.admit(owner, { ...input, inputId: 'wrong' }))
  const update = { ...input, inputId: 'in2', runId: 'run-2', text: 'Also check the installer', sessionId: 'part2', messageId: 'real2' }
  await board.extend(owner, update)
  await board.extend(owner, update)
  const next = await board.admit(owner, update)
  assert.equal(next.additions.length, 1)
  assert.equal(next.additions[0].text, update.text)
  const independent = await board.offer({ ...assignment, goalKey: 'second', title: 'Follow up report' })
  assert.notEqual(independent.id, id)
  assert.equal((await board.list(human)).length, 2)
})

test('summary and exact-id reads preserve dependencies and never fetch private notes or past results into a list', async t => {
  const { board,open } = await bench(t)
  const { id } = await board.offer(assignment)
  await board.act(owner,{ action:'register', id, steps:['publish'] })
  await board.act(human,{ action:'edit', id, notes:'private delivery notes' })
  const child = await board.offer({ ...assignment, botId:'review', issuerId:'lead', source:'bot', inputId:'r', parentId:id })
  const loaded = open()
  const [summary, detail, first] = await Promise.all([
    loaded.list(human,{compact:true}),loaded.get(human,id),loaded.get(owner,id),
  ])
  assert.equal(summary.length,2)
  assert.equal(summary[0].progress.total,2)
  assert.equal(Object.hasOwn(summary[0],'notes'),false)
  assert.equal(Object.hasOwn(summary[0],'events'),false)
  assert.equal(Object.hasOwn(summary[0],'deliveries'),false)
  assert.equal(detail.notes,'private delivery notes')
  assert.equal(detail.dependencies[0].id,child.id)
  assert.equal(Object.hasOwn(first,'notes'),false)
  assert.equal(await loaded.get(reviewer,id),undefined)
  detail.steps[0].text = 'external change'
  assert.equal((await loaded.get(owner,id)).steps[0].text, 'publish')
  await assert.rejects(loaded.act(reviewer,{ action:'accept',id,deliveryId:'no' }))
  assert.deepEqual(await loaded.get(owner,id),first)
})

test('large boards commit only touched rows, recover exact receipts and reject partial changes', async t => {
  const { board, home, open } = await bench(t)
  await started(board)
  const file = join(home, 'task-board-v1.json')
  const src = JSON.parse(await readFile(file, 'utf8'))
  const sample = src.cards[0]
  src.cards = Array.from({ length: 1024 }, (_, i) => ({
    ...sample, id: 'item-' + i, inputId: 'message-' + i, notes: 'x'.repeat(1400),
  }))
  const base = JSON.stringify(src)
  await writeFile(file, base)
  const live = open()
  const p = await live.offer({ ...assignment, inputId: 'late-1' })
  await live.act(owner, { id: p.id, action: 'register' })
  await live.admit(owner, { id: p.id, inputId: 'late-1', runId: 'r-1' })
  await live.act(human, { id: 'item-2', action: 'edit', notes: 'replaced' })
  assert.equal((await readFile(file, 'utf8')) === base, true)
  const delta = await readFile(file + '.delta', 'utf8')
  assert.ok(delta.length < base.length / 100)
  const after = open()
  assert.equal((await after.get(human, 'item-2')).notes, 'replaced')
  assert.equal((await after.get(owner, p.id)).status, 'doing')
  await assert.rejects(after.admit(owner, { id: p.id, inputId: 'late-1', runId: 'r-2' }), /replay/i)
  await after.act(human, { id: 'item-3', action: 'edit', notes: 'additional' })
  assert.equal((await open().get(human, 'item-2')).notes, 'replaced')
  await writeFile(file + '.delta', delta.slice(0,-3))
  await assert.rejects(open().list(human))
  const wrong = JSON.parse(delta)
  wrong.base++
  await writeFile(file + '.delta', JSON.stringify(wrong))
  await assert.rejects(open().list(human))
})
test('issuer actions: a closed requirement in a separate room leaks no identity or waiver prompt',async t => {
  const { home } = await bench(t)
  const board = createTaskBoard({ home,bot:id => ({id}),inRoom:() => true })
  const id = await started(board,{...assignment,source:'room',roomId:'parent-room'})
  const child = await board.offer({ title:'Private title', source:'room', roomId:'other-room',
    inputId:'other', botId:'review',issuerId:'lead',parentId:id })
  await board.delivery(child.id,'stopped',{reason:'Private reason'})
  for (const who of [{...human,roomId:'parent-room'},{...owner,roomId:'parent-room'},owner]) {
    const detail = await board.get(who,id)
    const [compact] = await board.list(who,{ compact:true })
    assert.equal(detail.stoppedRequired,undefined)
    assert.equal(compact.stoppedRequired,undefined)
    assert.equal(detail.dependencies[0].id,undefined)
    assert.doesNotMatch(JSON.stringify([detail, compact]),/Private title|Private reason/)
  }
  assert.equal((await board.get(human,id)).stoppedRequired,1)
})

test('issuer actions: a failed delivery stays visible past detail pagination and restart',async t => {
  const { board,open } = await bench(t)
  const id = await started(board)
  const rows = await Promise.all(Array.from({length:25},(_,i) => board.offer({
    title:'Child '+i,botId:'review', issuerId:'lead', source:'bot',parentId:id,inputId:'queued-'+i,delivery:'sending',
  })))
  await board.delivery(rows[0].id,'failed',{reason:'Channel refused'})
  const after = open()
  const page = await after.get(human,id,{})
  assert.equal(page.dependencies.length,24)
  assert.equal(page.history.dependencies.total,25)
  assert.equal(page.stoppedRequired,1)
  const parent = (await after.list(owner,{ compact:true })).find(item => item.id === id)
  assert.equal(parent.stoppedRequired,1)
  assert.equal(parent.status,'doing')
  await assert.rejects(after.act(reviewer,{action:'waive',id:rows[0].id,reason:'No'}))
  await assert.rejects(after.act(human,{action:'waive',id:rows[0].id,reason:'No'}))
  await after.act(owner,{action:'waive',id:rows[0].id,reason:'Superseded'})
  assert.equal((await after.get(human,id,{})).stoppedRequired,undefined)
})

test('issuer actions: cancelled and stopped children need review while a blocked child remains active',async t => {
  const { board } = await bench(t)
  const id = await started(board)
  const child = { botId:'review', issuerId:'lead', source:'bot',title:'Evidence',parentId:id }
  const first = await started(board,{...child,inputId:'first'})
  const second = await started(board,{...child,inputId:'second'})
  const third = await board.offer({...child,inputId:'third'})
  await board.act(reviewer,{action:'block',id:second,reason:'Missing evidence'})
  const control = await board.act(human,{action:'cancel',id:first})
  assert.equal((await board.get(human,id)).stoppedRequired,undefined)
  await board.act(reviewer,{action:'checkpoint',id:first,controlId:control.control.id,reason:'Saved'})
  await board.delivery(third.id,'stopped',{reason:'Request expired'})
  const detail = await board.get(human,id)
  assert.equal(detail.stoppedRequired,2)
  assert.deepEqual(detail.progress,{done:0,total:3})
  assert.equal((await board.get(owner,id)).stoppedRequired,2)
  assert.equal((await board.get(reviewer,id)),undefined)
})

test('a scoped child does not leak ids, history or authors to the other room', async t => {
  const { home } = await bench(t)
  const board = createTaskBoard({ home, bot: id => ({ id }), inRoom: () => true })
  const id = await started(board, { ...assignment, source: 'room', roomId: 'parent-room' })
  const child = await started(board, { title: 'Restricted', source: 'room', inputId: 'other',
    roomId: 'separate', botId: 'review', issuerId: 'lead', parentId: id })
  const submitted = await board.act(reviewer, { id: child, action: 'submit', summary: 'Confidential', evidence: ['message:reply'] })
  await board.act(owner, { id: child, action: 'accept', deliveryId: submitted.deliveries[0].id })
  await board.act(owner, { id, action: 'submit', summary: 'Public', evidence: ['message:public'] })
  const row = await board.get({ ...human, roomId: 'parent-room' }, id)
  assert.equal(row.progress.done, 1)
  assert.equal(JSON.stringify(row).includes(child), false)
  assert.equal(row.events.some(e => e.by === 'review'), false)
  assert.equal((await board.get(human,id)).deliveries[0].dependencies[0], child)
})

test('a secondary host refreshes after another writer and cannot overwrite a newer board on takeover', async t => {
  const { board, open, home } = await bench(t)
  let locked = true, epoch = 1
  const reader = createTaskBoard({ home, bot: id => ({ id }), writable: () => !locked, generation: () => epoch })
  const first = await board.offer(assignment)
  assert.equal((await reader.list(human)).length, 1)
  await board.act(owner, { action:'register', id:first.id })
  assert.equal((await reader.get(human, first.id)).status, 'ready')
  const second = await board.offer({ ...assignment, inputId:'in-2' })
  locked = false
  await reader.act(owner, { action:'start', id:first.id })
  assert.equal((await open().get(human, second.id)).status, 'pending')
  const writer = open()
  const third = await writer.offer({ ...assignment, inputId:'in-3' })
  // 另一宿主在两次读取之间完整持有并释放了锁。
  epoch++
  await reader.act(owner, { action:'register', id:second.id })
  assert.equal((await open().get(human, third.id)).status, 'pending')
  assert.equal((await open().list(human)).length, 3)
})

test('a tool catalog can load without storage but cannot read or write an implicit board', async () => {
  const service = createTaskBoard({ bot: () => true })
  await assert.rejects(service.list(human), /directory unavailable/)
  await assert.rejects(service.offer(assignment), /directory unavailable/)
})

test('uptime: incremental updates follow the same view, including hidden dependencies, and expire safely', async t => {
  const { home } = await bench(t)
  let lock = 0
  const options = { home, bot: id => ({ id }), inRoom: () => true, generation: () => lock }
  const board = createTaskBoard(options)
  const optionsFor = since => ({ since, incremental: true })
  const room = { user: true, roomId: 'room' }
  const parent = await board.offer({ ...assignment, roomId: 'room' })
  const first = await board.workspace(room, {})
  const hidden = await board.workspace(human, { botId: 'third' })
  const global = await board.workspace(human, {})
  const child = await started(board, { botId: 'review', issuerId: 'lead', source: 'bot', inputId: 'private', title: 'Inspect', parentId: parent.id })
  const delivery = await board.act(reviewer, { action: 'submit', id: child, summary: 'OK', evidence: ['message:r'] })
  await board.act(owner, { action: 'accept', id: child, deliveryId: delivery.deliveries[0].id })
  const updated = await board.workspace(room, optionsFor(first.version))
  assert.equal(updated.base, first.version)
  assert.deepEqual(updated.patch.map(c => c.id), [parent.id])
  assert.deepEqual(updated.patch[0].progress, { done: 1, total: 1 })
  assert.equal(JSON.stringify(updated).includes(child), false)
  const peer = await board.workspace(human, { botId: 'third', ...optionsFor(hidden.version) })
  assert.deepEqual(peer.patch, [])
  assert.equal(peer.cards, undefined)
  const all = await board.workspace(human, optionsFor(global.version))
  assert.deepEqual(all.patch, (await board.workspace(human, {})).cards)
  assert.deepEqual(await board.workspace(human, optionsFor(all.version)), { version: all.version, unchanged: true })
  assert.equal((await board.workspace(human, { since: global.version })).cards.length, 2)
  for (const since of [first.version, hidden.version, '[]', 'malformed', '{}']) {
    assert.equal((await board.workspace(human, optionsFor(since))).cards.length, 2)
  }
  await assert.rejects(board.workspace(owner, optionsFor(global.version)))
  lock++
  assert.equal((await board.workspace(human, optionsFor(all.version))).cards.length, 2)
  assert.equal((await createTaskBoard(options).workspace(human, optionsFor(all.version))).cards.length, 2)
})

test('uptime: compaction, missed changes, duplicate offers and failed writes cannot poison a cursor', async t => {
  const { board } = await bench(t)
  const { id } = await board.offer(assignment)
  const first = await board.workspace(human, {})
  const read = since => board.workspace(human, { since, incremental:true })
  await assert.rejects(board.act(reviewer, { id, action:'register' }))
  await board.offer(assignment)
  assert.equal((await read(first.version)).unchanged, true)
  for (let i = 0; i < 130; i++) await board.act(human, { id, action:'edit', notes: String(i) })
  const full = await read(first.version)
  assert.deepEqual(full.cards, (await board.workspace(human, {})).cards)
  await board.offer([{ ...assignment, inputId:'new-1' }, { ...assignment, inputId:'new-2' }])
  await board.act(human, { id, action:'edit', notes: 'last change' })
  const delta = await read(full.version)
  assert.equal(delta.base, full.version)
  assert.equal(delta.cards, undefined)
  assert.deepEqual(delta.patch, (await board.workspace(human, {})).cards)
})

test('uptime: pages never expose hidden children or replace the pending review id with an old one', async t => {
  const { home } = await bench(t)
  const options = { home, bot:id=>({id}), inRoom:()=>true }
  const init = createTaskBoard(options)
  const main = await init.offer({ ...assignment,roomId:'room' })
  const child = await init.offer({ botId:'review', issuerId:'lead', inputId:'other-room', title:'Private', parentId:main.id })
  const file = join(home,'task-board-v1.json')
  const db = JSON.parse(await readFile(file,'utf8'))
  const record = db.cards[0]
  record.status = 'review'
  record.deliveries = Array.from({length:9},(_,i)=>({ id:'v'+i, dependencies:[child.id] }))
  record.additions = Array.from({length:41},(_,i)=>({ inputId:'m'+i,text:'More' }))
  record.runs = Array.from({length:30},(_,i)=>({ turn:i }))
  await writeFile(file,JSON.stringify(db))
  const board = createTaskBoard(options)
  const room = { user:true,roomId:'room' }
  const latest = await board.get(room,main.id,{})
  assert.equal(latest.deliveryId,'v8')
  assert.equal(latest.runs.length,1)
  assert.equal(latest.runs[0].turn,29)
  assert.equal(latest.deliveries.length,4)
  assert.equal(latest.additions.length,20)
  const older = await board.get(room,main.id,{ deliveries:latest.history.deliveries.start,additions:latest.history.additions.start })
  assert.equal(older.deliveryId,'v8')
  assert.equal(older.deliveries.at(-1).id,'v4')
  assert.equal(older.history.additions.end,21)
  assert.equal(JSON.stringify([latest,older]).includes(child.id),false)
  assert.equal(latest.history.events.total,1)
  assert.equal((await board.get(human,main.id)).runs.length,30)
  await assert.rejects(board.act(human,{ action:'accept',id:main.id,deliveryId:older.deliveries.at(-1).id }))
})

test('follow-up: serialization decides whether a new dependency can join a submission', async t => {
  for (const first of ['submit','assign']) {
    const { board, open } = await bench(t)
    const id = await started(board)
    const task = { botId:'review', issuerId:'lead', source:'bot', inputId:'check', title:'Review', inferredParentId:id }
    const submit = () => board.act(owner, { id, action:'submit', summary:'Done', evidence:['message:42'] })
    if (first === 'submit') {
      const [receipt,child] = await Promise.all([submit(),board.offer(task)])
      assert.equal(child.required, false)
      assert.equal(child.parentId, undefined)
      const after = open()
      assert.deepEqual(JSON.parse(JSON.stringify(await after.get(owner,id))), JSON.parse(JSON.stringify(receipt)))
      assert.equal((await after.offer(task)).id, child.id)
      assert.equal((await after.list(human)).length, 2)
    } else {
      const [child] = await Promise.all([board.offer(task),assert.rejects(submit(), /required dependency/)])
      assert.equal(child.required, true)
      assert.equal((await open().get(human, child.id)).parentId, id)
    }
  }
})

test('follow-up: inferred links cannot bypass explicit ownership, stale references or a stopped task', async t => {
  const { board } = await bench(t)
  const id = await started(board)
  const task = { botId:'review', issuerId:'lead', source:'bot', inputId:'check', title:'Review', inferredParentId:id }
  await board.act(owner,{ action:'submit', id, summary:'Delivered', evidence:['message:42'] })
  for (const change of [{ parentId:id }, { parentId:'missing' }, { issuerId:'third' }, { inferredParentId:'missing' }]) {
    await assert.rejects(board.offer({ ...task, ...change }), /Parent unavailable/)
  }
  await board.act(human,{ id, action:'pause' })
  await assert.rejects(board.offer(task), /Parent unavailable/)
  await board.act(human,{ id, action:'cancel' })
  await assert.rejects(board.offer(task), /Parent unavailable/)
  assert.equal((await board.list(human)).length, 1)
})

test('card audit: old runs with neither intake nor closeout proof leave the active lane without writing a new state', async t => {
  const { board, open, home } = await bench(t)
  const put = async (inputId, stamp) => {
    const id = (await board.offer({ ...assignment, inputId })).id
    await board.act(owner,{ action:'register', id })
    const row = { id, inputId, runId:'run-'+inputId, sessionId:assignment.sessionId, turn:3, messageId:'m-'+inputId }
    await board.admit(owner,{ ...row, ...stamp })
    return row
  }
  const old = await put('old')
  const live = await put('live',{ checkedAt:Date.now() })
  const file = join(home,'task-board-v1.json')
  const before = await readFile(file)
  const archived = JSON.parse(before)
  for (const card of archived.cards) if (card.id === old.id) delete card.runs[0].eventIndex
  await writeFile(file,JSON.stringify(archived))
  const prior = await readFile(file)
  const after = open()
  const list = await after.workspace(human,{})
  assert.equal(list.cards[0].status,'doing')
  assert.equal(list.cards[0].needsCloseout,true)
  assert.equal(list.cards[1].id,live.id)
  assert.equal(list.cards[1].needsCloseout,undefined)
  assert.equal((await after.get(human,old.id,{})).needsCloseout,true)
  assert.equal((await after.get(owner,old.id)).needsCloseout,undefined)
  assert.equal(await after.get(reviewer,old.id),undefined)
  assert.deepEqual(await readFile(file),prior)
  await after.closeout(owner,[old])
  const delta = await after.workspace(human,{ incremental:true, since:list.version })
  assert.equal(delta.patch.length,1)
  assert.equal(delta.patch[0].reportDue,'progress')
  assert.equal(delta.patch[0].needsCloseout,undefined)
  assert.equal((await after.get(human,old.id)).needsCloseout,undefined)
})

const deadlineTitle = '【B→A｜交付任务（死线 `2026-12-29 01:45 CST`）：交付核对表】'
const chinaDeadline = Date.UTC(2026,11,28,17,45)
const byPeer = { ...assignment, source:'bot',issuerId:'review',title:deadlineTitle,expiresAt:chinaDeadline-1200000 }

test('task deadline: exact task header and delivery expiry are separate',async t=>{
  const {board,open}=await bench(t)
  const card=await board.offer(byPeer)
  assert.equal(card.dueAt,chinaDeadline)
  assert.equal(card.expiresAt,byPeer.expiresAt)
  assert.equal((await open().list(owner,{compact:true}))[0].dueAt,chinaDeadline)
  assert.equal((await open().get(human,card.id)).dueAt,chinaDeadline)
  assert.equal((await open().workspace(human,{})).cards[0].dueAt,chinaDeadline)
})

test('task deadline: keep explicit edits and explicit clearing across replay and restart',async t=>{
  const {board,open}=await bench(t)
  const {id}=await board.offer(byPeer)
  assert.equal((await board.act(human,{id,action:'edit',priority:'urgent'})).dueAt,chinaDeadline)
  await board.act(human,{id,action:'edit',dueAt:chinaDeadline+60000})
  assert.equal((await board.get(human,id)).dueAt,chinaDeadline+60000)
  await board.act(human,{id,action:'edit',dueAt:null})
  assert.equal((await open().offer(byPeer)).dueAt,null)
  assert.equal((await open().get(owner,id)).dueAt,null)
})

test('task deadline: older cards have consistent detail, list and sidebar without a write on read',async t=>{
  const {board,home}=await bench(t)
  const {id}=await board.offer(byPeer)
  const file=join(home,'task-board-v1.json')
  const db=JSON.parse(await readFile(file,'utf8'))
  db.cards[0].dueAt=null
  await writeFile(file,JSON.stringify(db))
  const original=await readFile(file)
  const load=at=>createTaskBoard({home,bot:id=>({id}),now:()=>at})
  const next=load(chinaDeadline+120000)
  assert.equal((await next.get(human,id)).dueAt,chinaDeadline)
  assert.equal((await next.list(owner,{compact:true}))[0].dueAt,chinaDeadline)
  assert.equal((await next.workspace(human,{})).cards[0].dueAt,chinaDeadline)
  assert.equal((await next.workspace(human,{countsOnly:true})).stats.overdue,1)
  assert.equal((await next.workspace(human,{countsOnly:true})).stats.oldest,120000)
  assert.equal((await load(chinaDeadline-1).workspace(human,{countsOnly:true})).stats.overdue,0)
  assert.deepEqual(await readFile(file),original)
  await next.act(human,{id,action:'edit',notes:'note'})
  assert.equal((await next.get(human,id)).dueAt,chinaDeadline)
  const {version}=await next.workspace(human,{})
  await next.act(human,{id,action:'edit',dueAt:null})
  const delta=await next.workspace(human,{since:version,incremental:true})
  assert.equal(delta.base,version)
  assert.equal(delta.cards,undefined)
  assert.deepEqual(delta.patch.map(x=>[x.id,x.dueAt]),[[id,null]])
  assert.equal((await next.workspace(human,{countsOnly:true})).stats.overdue,0)
})

test('task deadline: exact time zone labels, leap day and user instructions',async t=>{
  const {board}=await bench(t)
  for(const [i,title] of [
    '截止时间：2028-02-29 12:08 北京时间，提交核验报告',
    '交付文档（截止 2028-02-29 12:08 UTC+08:00）',
    '交付期限 2028-02-29 12:08 +08:00｜复查',
  ].entries()){
    const card=await board.offer({...assignment,title,inputId:'due-'+i})
    assert.equal(card.dueAt,Date.UTC(2028,1,29,4,8))
  }
})

test('task deadline: no guess from incidental dates, malformed times, ambiguous zones or conflicting instructions',async t=>{
  const {board}=await bench(t)
  for(const [i,title]of [
    '核查 2026-12-29 01:45 CST 到期的合同',
    '消息有效期（到期时间 2026-12-29 01:45 CST）',
    '截止时间：2026-12-29 01:45',
    '截止时间：2026-12-29 01:45 CSTD',
    '截止 2025-02-29 12:00 北京时间',
    '死线 2026-12-29 24:00 CST',
    '死线 2026-12-29 01:60 CST',
    '死线 2026-12-29 01:45 CST 和 2026-12-29 02:00 CST',
    '（截止 2026-12-29 01:45 CST）改为稍后',
    '旧截止时间：2026-12-29 01:45 CST',
    '不要设置截止时间：2026-12-29 01:45 CST',
    'deadline 2026-12-29 01:45 CST',
    '（死线 2026-12-29 01:45 CST）延期',
    '2026-12-29 01:45 CST',
  ].entries()){
    const c=await board.offer({...byPeer,title,inputId:'skip-'+i})
    assert.equal(c.dueAt,null,title)
    assert.equal(c.expiresAt,byPeer.expiresAt)
  }
})

async function waivedNotice(t, { title='【协同提示｜无需回复】', reason='仅为礼貌通知，免走额外 submit 流程。',
  outcome='已收到本次通知，无需重复提交。', steps=[], leaveOpen=false }={}) {
  const env=await bench(t), {board}=env
  const parentId=await started(board)
  const inputId='handoff'
  const child=await board.offer({ botId:reviewer.botId, issuerId:owner.botId, source:'bot', inputId, sessionId:'s-2', parentId, title })
  const id=child.id
  await board.act(reviewer,{id,action:'register',steps})
  const run={ id,inputId,sessionId:'s-2',messageId:'incoming',turn:5,runId:'review-run',checkedAt:Date.now() }
  await board.admit(reviewer,run)
  if (reason) await board.act(owner,{id,action:'waive',reason})
  if (!leaveOpen) await board.closeout(reviewer,[run])
  const before=await board.workspace(human,{})
  if (outcome) await board.act(reviewer,{id,action:'progress',outcome})
  return { ...env,id,parentId,before }
}

test('notice review: match issuer exemption and owner confirmation without closing, dispatching or rewriting',async t=>{
  const {board,id,parentId,before,home,open}=await waivedNotice(t)
  const prior=before.cards.find(c=>c.id===id)
  assert.equal(prior.reportDue,'progress')
  assert.equal(prior.noticeReview,undefined)
  const delta=await board.workspace(human,{since:before.version,incremental:true})
  const sub=delta.patch.find(c=>c.id===id)
  assert.equal(sub.noticeReview,true)
  assert.equal(sub.status,'doing')
  assert.equal(sub.reportDue,undefined)
  assert.equal(sub.pendingControl,undefined)
  assert.equal(sub.deliveryId,undefined)
  const file=join(home,'task-board-v1.json')
  const saved=await readFile(file)
  assert.equal(JSON.parse(saved).cards.find(c=>c.id===id).noticeReview,undefined)
  const restored=open()
  const detail=await restored.get(human,id,{})
  assert.equal(detail.noticeReview,true)
  assert.equal(detail.deliveries.length,0)
  assert.equal((await restored.get(human,parentId,{})).progress.total,0)
  const scoped=await restored.workspace(human,{botId:'review'})
  assert.equal(scoped.cards.length,1)
  assert.equal(scoped.cards[0].noticeReview,true)
  assert.equal((await restored.workspace(human,{countsOnly:true})).stats.open,2)
  assert.equal((await restored.get(owner,id)).noticeReview,undefined)
  assert.equal((await restored.get(reviewer,id)).noticeReview,undefined)
  assert.equal(await restored.get({botId:'third'},id),undefined)
  await assert.rejects(restored.act(owner,{action:'accept',id,deliveryId:'invented'}))
  assert.deepEqual(await readFile(file),saved)
})

test('notice review: optional work and no-reply instructions do not by themselves withdraw an assignment',async t=>{
  for (const opts of [
    {reason:''},{outcome:''},{reason:'从必需改为可选，仍需提交'},{outcome:'已确认，正在复核'},
    {title:'无需回复，请核对数值'},{title:'预告，请提交测试报告'},
    {reason:'本单不是通知，不能免交。'},{outcome:'不是无需提交，正在复核。'},
    {steps:['确认数据']},{leaveOpen:true},
  ]) {
    const {board,id}=await waivedNotice(t,opts)
    assert.equal((await board.get(human,id,{})).noticeReview,undefined,JSON.stringify(opts))
    assert.equal((await board.workspace(human,{})).cards.find(c=>c.id===id).noticeReview,undefined)
  }
})

test('notice review: renewed work takes precedence and clears the old hint in the next patch',async t=>{
  const {board,id}=await waivedNotice(t)
  const prev=await board.workspace(human,{})
  assert.equal(prev.cards.find(c=>c.id===id).noticeReview,true)
  await board.act(reviewer,{action:'progress',id,outcome:'已重新开始复核。'})
  const next=await board.workspace(human,{incremental:true,since:prev.version})
  assert.equal(next.patch.find(c=>c.id===id).noticeReview,undefined)
  const full=await board.get(human,id,{})
  assert.equal(full.noticeReview,undefined)
  assert.equal(full.status,'doing')
  assert.equal(full.required,false)
})

test('parent progress separates worker steps, child work, review and rejection from activity', async t => {
  const {home}=await bench(t)
  let at=1700000000000
  const open=()=>createTaskBoard({home,bot:id=>({id}),now:()=>at})
  const board=open()
  const id=await started(board,assignment,['Build','Sign off'])
  const direct=++at
  await board.act(owner,{id,action:'step',index:0,outcome:'Built'})
  at+=25*3600000
  const sub=await started(board,{botId:'review',issuerId:'lead',source:'bot',inputId:'sub',title:'Verify',parentId:id})
  const get=()=>board.get(human,id,{events:0,dependencies:0})
  assert.equal((await get()).lastProgressAt,direct)
  const progressTime=++at
  await board.act(reviewer,{id:sub,action:'progress',outcome:'Collected test output'})
  const parent=await get()
  assert.equal(parent.lastProgressAt,direct)
  assert.equal(parent.activity.ownerAt,direct)
  assert.equal(parent.activity.childAt,progressTime)
  assert.equal(parent.activity.remaining,1)
  assert.equal(parent.activity.required,1)
  assert.equal((await board.workspace(human,{countsOnly:true})).stats.stale,1)
  const list=await board.workspace(human,{})
  const summary=list.cards.find(c=>c.id===id)
  assert.equal(summary.lastProgressAt,direct)
  assert.ok(!('activity' in summary))
  const delivered=++at
  const submission={id:sub,action:'submit',summary:'Release check report',evidence:['file:report.txt']}
  const result=await board.act(reviewer,submission)
  assert.equal((await get()).activity.deliveryAt,delivered)
  const failed=++at
  const returned=await board.act(owner,{action:'rework',id:sub,deliveryId:result.deliveries[0].id,reason:'Need signed file'})
  assert.equal((await get()).activity.issueAt,failed)
  assert.equal((await get()).lastProgressAt,direct)
  await board.complete(sub,returned.command.id,{inputId:'repeat'})
  await board.act(reviewer,{id:sub,action:'start'})
  ++at
  const replacement=await board.act(reviewer,{...submission,summary:'Signed report'})
  const accepted=++at
  await board.act(owner,{action:'accept',id:sub,deliveryId:replacement.deliveries.at(-1).id})
  const final=await open().get(human,id)
  assert.equal(final.activity.acceptedAt,accepted)
  assert.equal(final.activity.deliveryAt,accepted-1)
  assert.equal(final.activity.childAt,progressTime)
  assert.equal(final.activity.ownerAt,direct)
  assert.equal(final.activity.issueAt,failed)
  assert.equal(final.activity.remaining,0)
  assert.equal(final.lastProgressAt,accepted)
  assert.equal((await board.workspace(human,{countsOnly:true})).stats.stale,0)
})

test('parent progress ignores optional dependencies and rebuilds from legacy events on disk', async t=>{
  const {home,board}=await bench(t)
  const id=await started(board,assignment,['Start'])
  const sub=await started(board,{botId:'review',issuerId:'lead',inputId:'child',source:'bot',title:'Verify',parentId:id})
  await board.act(owner,{id,action:'progress',outcome:'Verified input file'})
  const raw=join(home,'task-board-v1.json')
  const snapshot=JSON.parse(await readFile(raw,'utf8'))
  const main=snapshot.cards.find(c=>c.id===id)
  const at=main.events.findLast(e=>e.action==='progress').at
  main.lastProgressAt=at+100000
  main.events.push({action:'child-register',by:'review',at:main.lastProgressAt,detail:sub,status:'doing'})
  await writeFile(raw,JSON.stringify(snapshot))
  const replay=createTaskBoard({home,bot:id=>({id}),now:()=>at+100001})
  assert.equal((await replay.get(human,id)).lastProgressAt,at)
  assert.equal(await readFile(raw,'utf8'),JSON.stringify(snapshot))
  await replay.act(owner,{id:sub,action:'waive',reason:'Optional only'})
  const report=await replay.act(reviewer,{id:sub,action:'submit',summary:'Optional report',evidence:['message:report']})
  await replay.act(owner,{id:sub,action:'accept',deliveryId:report.deliveries[0].id})
  const visible=await replay.get(human,id)
  assert.equal(visible.lastProgressAt,at)
  assert.equal(visible.activity.remaining,0)
  assert.equal(visible.activity.required,0)
  assert.equal(visible.activity.acceptedAt,at+100001)
})

test('parent progress summarizes every required child before paging and does not expose hidden activity', async t=>{
  const {home}=await bench(t)
  let at=1700000000000
  const board=createTaskBoard({home,bot:id=>({id}),now:()=>++at})
  const id=await started(board,{...assignment,source:'bot',issuerId:'third'},['Test'])
  for(let i=0;i<26;i++){
    const sub=await started(board,{botId:'review',issuerId:'lead',source:'bot',inputId:'job-'+i,title:'Child '+i,parentId:id})
    if(i===0)await board.act(reviewer,{action:'block',id:sub,reason:'Missing file'})
  }
  const page=await board.get(human,id,{})
  assert.equal(page.dependencies.length,24)
  assert.equal(page.activity.remaining,26)
  assert.equal(page.activity.blocked,1)
  assert.ok(page.activity.issueAt)
  const privateView=await board.get({botId:'third'},id,{})
  assert.ok(!privateView.activity)
  assert.ok(!JSON.stringify(privateView).includes('Missing file'))
})
