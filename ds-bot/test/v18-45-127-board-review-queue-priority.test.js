// 验证待验收 review 回执在派单人串行队列中优先于定时/汇报/普通消息，严守真人与主席优先级不反转、隔离席零提权、防饿死上限与 inflight 同步。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { fakeContext } from './fake-ctx.js'
import { createTaskBoard } from '../src/host/task-board.js'
import { chooseWork } from '../src/host/board-flow.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installResume } from '../src/host/resume.js'

function makeInbox(ctx, agentRef) {
  const nextTurn = []
  const nextStep = []
  return {
    nextTurn,
    nextStep,
    get hasPending() { return nextTurn.length > 0 || nextStep.length > 0 },
    append(target, msg) { (target === 'next-step' ? nextStep : nextTurn).push(msg) },
    prepend(target, msg) { (target === 'next-step' ? nextStep : nextTurn).unshift(msg) },
    remove(id) {
      for (const list of [nextTurn, nextStep]) {
        const i = list.findIndex(m => m.id === id)
        if (i !== -1) {
          const [removed] = list.splice(i, 1)
          ctx.emit('agent/inbox/discarded', { agent: agentRef.current, message: removed })
          return true
        }
      }
      return false
    },
    splice(target, start, count, items = []) {
      const list = target === 'next-step' ? nextStep : nextTurn
      const removed = list.splice(start, count, ...items)
      for (const msg of removed) ctx.emit('agent/inbox/discarded', { agent: agentRef.current, message: msg })
      return removed
    },
  }
}

async function setupEnv(t, { isolatedIds = [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsbot-review-prio-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }))
  const isoSet = new Set(isolatedIds)
  let nowMs = 1800000000000
  const bots = {
    moss1: { id: 'moss1', name: 'MOSS1', sessionId: 'moss1' },
    moss15: { id: 'moss15', name: 'MOSS15', sessionId: 'moss15' },
    moss12: { id: 'moss12', name: 'MOSS12', sessionId: 'moss12' },
    moss6: { id: 'moss6', name: 'MOSS6', sessionId: 'moss6' },
    chief: { id: 'chief', name: 'Chief', sessionId: 'chief' },
  }
  const boardStore = createTaskBoard({
    home,
    bot: id => bots[id],
    inRoom: () => true,
    isolated: id => isoSet.has(id),
    isolatedOrder: c => c.isolatedOrder === 'direct:moss1:moss6',
    now: () => ++nowMs,
  })
  const events = []
  const session = {
    id: 'moss1',
    get seq() { return events.length },
    snapshotEvents: (after = 0) => events.slice(after),
    append(type, data) {
      const ev = { seq: events.length, time: ++nowMs, type, data }
      events.push(ev)
      return ev
    },
  }
  const agents = new Map()
  const ctx = fakeContext({
    services: {
      agents,
      sessions: { flush: async () => true, get: id => (id === 'moss1' ? session : undefined) },
      sessionController: { resolveAgent: async id => ({ agent: agents.get(id) }) },
    },
  })
  ctx.sessions = { flush: async () => true, get: id => (id === 'moss1' ? session : undefined) }
  ctx.sessionController = { resolveAgent: async id => ({ agent: agents.get(id) }) }
  const agentRef = { current: null }
  const inbox = makeInbox(ctx, agentRef)
  const moss1Agent = {
    id: 'moss1',
    session,
    status: 'running',
    inbox,
    followup(msg) { inbox.append('next-turn', msg) },
    steer(msg) { inbox.append('next-step', msg) },
  }
  agentRef.current = moss1Agent
  agents.set('moss1', moss1Agent)

  const books = new Map()
  const ledger = {
    importer() {},
    records: book => books.get(book) ?? [],
    append(book, rec) {
      const list = books.get(book) ?? []
      list.push(rec)
      books.set(book, list)
    },
    written: async () => {},
  }
  const rt = {
    ctx,
    home,
    state: {
      bots,
      rooms: {},
      exchanges: [],
      prefs: { mainBotPreempt: true },
      works: {},
    },
    ledger,
    warn: () => {},
    save: async () => {},
    changed: () => {},
    ensureCapabilities: async () => {},
    hideBotUnusedTools: () => {},
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => bots[id]?.sessionId ?? id,
    selfOf: id => id,
    isMain: id => id === 'chief',
    isBotSession: id => Boolean(bots[id]),
    readOnly: () => undefined,
    chatOwners: new Map(Object.keys(bots).map(id => [id, id])),
    taskOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    live: new Map(),
    board: {
      store: boardStore,
      hasPendingReviewReply: boardStore.hasPendingReviewReply,
    },
  }
  installResume(rt)
  installDelivery(rt)
  t.after(() => ctx.dispose())

  async function submitCard({ botId, issuerId = 'moss1', inputId, title = 'L4 独立终审', reworkInputId, isolatedOrder } = {}) {
    const who = { botId, sessionId: botId }
    const [card] = await boardStore.offer([{
      botId, issuerId, source: 'bot', sessionId: botId, inputId, title, delivery: 'delivered',
      ...(isolatedOrder ? { isolatedOrder } : {}),
    }])
    await boardStore.act(who, { id: card.id, action: 'register' })
    await boardStore.act(who, { id: card.id, action: 'start' })
    await boardStore.act(who, { id: card.id, action: 'plan', steps: ['独立验证'] })
    await boardStore.act(who, { id: card.id, action: 'step', index: 0, outcome: '实测完成' })
    const submitted = await boardStore.act(who, {
      id: card.id, action: 'submit',
      summary: '验证完成并落盘报告。', evidence: ['file:reports/l4_signoff.md'],
    })
    if (reworkInputId) {
      const deliveryId = submitted.deliveries.at(-1).id
      await boardStore.act({ botId: issuerId, sessionId: issuerId }, {
        id: card.id, action: 'rework', deliveryId, reason: '补充终哨核验',
      })
      const afterRework = await boardStore.get({ user: true }, card.id)
      await boardStore.complete(card.id, afterRework.command.id, { inputId: reworkInputId })
      await boardStore.act(who, { id: card.id, action: 'start', inputId: reworkInputId })
      await boardStore.act(who, {
        id: card.id, action: 'submit',
        summary: '二轮终审 REWORK 落盘。', evidence: ['file:reports/l4_r2.md'],
      })
    }
    return card.id
  }

  return { rt, boardStore, inbox, session, events, submitCard }
}

test('verified review submission reply jumps ahead of queued schedule, report, peerNotice, and ordinary peer traffic while preserving human and mainBot tiers', async t => {
  const { rt, inbox, submitCard } = await setupEnv(t)
  const reqId = 'req-l4-r2'
  await submitCard({ botId: 'moss15', inputId: reqId })

  // 先在 MOSS1 队内塞满：真人消息（0）、主席加急（1）、定时任务（2）、群报告（3）、单向通知（4）、普通同事消息（5）
  const humanMsg = createUserMessage({ content: [{ type: 'text', text: '继续推进' }], source: { kind: 'user', rpcId: 'u1' } })
  const mainMsg = createUserMessage({ content: [{ type: 'text', text: '主席加急令' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'main-1', mainBotPriority: true } })
  const schedMsg = createUserMessage({ content: [{ type: 'text', text: '[SCHEDULE REMINDER] 外客日结' }], source: { kind: 'schedule', scheduleRecovery: { version: 1, originMessageId: 'orig-1' }, sessionId: 'moss1' } })
  const reportMsg = createUserMessage({ content: [{ type: 'text', text: '群汇报' }], source: { kind: 'bot', form: 'relay', role: 'report', exchangeId: 'rep-1' } })
  const noticeMsg = createUserMessage({ content: [{ type: 'text', text: '无需回复' }], source: { kind: 'bot', form: 'relay', role: 'reply', peerNotice: true, exchangeId: 'not-1' } })
  const ordinaryMsg = createUserMessage({ content: [{ type: 'text', text: '常规汇报' }], source: { kind: 'bot', form: 'relay', role: 'reply', exchangeId: 'ord-1' } })
  for (const m of [humanMsg, mainMsg, schedMsg, reportMsg, noticeMsg, ordinaryMsg]) inbox.append('next-turn', m)

  // MOSS15 提交 L4 终审回执 -> 必须精准插到索引 2（严格位于真人与主席加急之后、定时/报告/通知/常规之前！）
  const exId = await rt.deliver({
    fromId: 'moss15', toId: 'moss1', role: 'reply', replyTo: reqId,
    text: 'L4 二轮独立终审 — REWORK',
  })
  assert.deepEqual(
    inbox.nextTurn.map(m => m.source?.exchangeId ?? m.source?.rpcId ?? m.source?.kind),
    ['u1', 'main-1', exId, 'schedule', 'rep-1', 'not-1', 'ord-1'],
  )
  assert.equal(inbox.nextTurn[2].source.boardReviewPriority, true)
})

test('review reply jumps to index 0 when no human or mainBot item is ahead, and supports multi-round rework deliveries', async t => {
  const { rt, inbox, submitCard } = await setupEnv(t)
  await submitCard({ botId: 'moss15', inputId: 'req-r1', reworkInputId: 'req-r2' })
  const schedMsg = createUserMessage({ content: [{ type: 'text', text: '定时巡检' }], source: { kind: 'schedule' } })
  const ordMsg = createUserMessage({ content: [{ type: 'text', text: '普通回复' }], source: { kind: 'bot', form: 'relay', role: 'reply', exchangeId: 'ord-2' } })
  inbox.append('next-turn', schedMsg)
  inbox.append('next-turn', ordMsg)

  // 使用返工二轮 inputId 匹配 review 卡
  const exId = await rt.deliver({
    fromId: 'moss15', toId: 'moss1', role: 'reply', replyTo: 'req-r2',
    text: '二轮返工已交单',
  })
  assert.deepEqual(
    inbox.nextTurn.map(m => m.source?.exchangeId ?? m.source?.kind),
    [exId, 'schedule', 'ord-2'],
  )
  assert.equal(inbox.nextTurn[0].source.boardReviewPriority, true)
})

test('negative controls: accepted/closed card, unrelated reply, peerNotice, and isolated seat (MOSS6) never receive review priority', async t => {
  const { rt, boardStore, inbox, submitCard } = await setupEnv(t, { isolatedIds: ['moss6'] })
  const doneCardId = await submitCard({ botId: 'moss12', inputId: 'req-done' })
  const doneCard = await boardStore.get({ user: true }, doneCardId)
  await boardStore.act({ botId: 'moss1', sessionId: 'moss1' }, {
    id: doneCardId, action: 'accept', deliveryId: doneCard.deliveries.at(-1).id,
  })
  // 即使 MOSS6 有 isolatedOrder review 卡，因隔离标记也绝不提权
  await submitCard({ botId: 'moss6', inputId: 'req-moss6', isolatedOrder: 'direct:moss1:moss6' })

  const sched = createUserMessage({ content: [{ type: 'text', text: '定时' }], source: { kind: 'schedule' } })
  inbox.append('next-turn', sched)

  const exDone = await rt.deliver({ fromId: 'moss12', toId: 'moss1', role: 'reply', replyTo: 'req-done', text: '已结单回执' })
  const exUnrel = await rt.deliver({ fromId: 'moss12', toId: 'moss1', role: 'reply', replyTo: 'req-unrelated', text: '无关回执' })
  const exNotice = await rt.deliver({ fromId: 'moss15', toId: 'moss1', role: 'reply', peerNotice: true, text: '单向知会' })
  const exMoss6 = await rt.deliver({ fromId: 'moss6', toId: 'moss1', role: 'reply', replyTo: 'req-moss6', text: 'MOSS6 回执' })

  assert.deepEqual(
    inbox.nextTurn.map(m => m.source?.exchangeId ?? m.source?.kind),
    ['schedule', exDone, exUnrel, exNotice, exMoss6],
  )
  assert.equal(inbox.nextTurn.some(m => m.source?.boardReviewPriority === true), false)
})

test('anti-starvation cap yields after 3 consecutive review jumps (in-queue and across recent turns)', async t => {
  const { rt, inbox, session, submitCard } = await setupEnv(t)
  for (let i = 1; i <= 4; i++) {
    await submitCard({ botId: 'moss15', inputId: `req-${i}` })
  }
  const sched = createUserMessage({ content: [{ type: 'text', text: '老定时任务' }], source: { kind: 'schedule' } })
  inbox.append('next-turn', sched)

  const ids = []
  for (let i = 1; i <= 4; i++) {
    ids.push(await rt.deliver({ fromId: 'moss15', toId: 'moss1', role: 'reply', replyTo: `req-${i}`, text: `交单 #${i}` }))
  }
  // 前 3 笔插到 schedule 之前，第 4 笔触发防饿死让行（留在 schedule 之后且标记 boardReviewPriority: false）
  assert.deepEqual(
    inbox.nextTurn.map(m => m.source?.exchangeId ?? m.source?.kind),
    [ids[0], ids[1], ids[2], 'schedule', ids[3]],
  )
  assert.equal(inbox.nextTurn[4].source.boardReviewPriority, false)

  // 跨回合历史防饿死：若最近 3 轮已完成回合全部是 boardReviewPriority，新来第 4 笔立即让行给队首常规任务
  inbox.nextTurn.length = 0
  for (let tNum = 1; tNum <= 3; tNum++) {
    session.append('turn/start', { turn: tNum })
    session.append('user/message', {
      id: `hist-${tNum}`,
      source: { kind: 'bot', form: 'relay', role: 'reply', exchangeId: `h-${tNum}`, boardReviewPriority: true },
    })
    session.append('turn/end', { turn: tNum, reason: { kind: 'completed' } })
  }
  const waiting = createUserMessage({ content: [{ type: 'text', text: '常规汇报' }], source: { kind: 'bot', form: 'relay', role: 'reply', exchangeId: 'ord-wait' } })
  inbox.append('next-turn', waiting)
  await submitCard({ botId: 'moss12', inputId: 'req-5' })
  const ex5 = await rt.deliver({ fromId: 'moss12', toId: 'moss1', role: 'reply', replyTo: 'req-5', text: '第 4 连击让行' })
  assert.deepEqual(
    inbox.nextTurn.map(m => m.source?.exchangeId),
    ['ord-wait', ex5],
  )
  assert.equal(inbox.nextTurn[1].source.boardReviewPriority, false)
})

test('chooseWork breaks equal-score and equal-deadline ties in favor of review without overriding higher 60/40 score or earlier deadline', () => {
  const now = 1800000000000
  const oldWork = { id: 'T-old-work', kind: 'work', priority: 'normal', createdAt: now - 86400000 }
  const freshReview = { id: 'T-fresh-review', kind: 'review', priority: 'normal', createdAt: now - 1000 }
  const highWork = { id: 'T-high-work', kind: 'work', priority: 'urgent', createdAt: now - 500 }
  const dueSoonWork = { id: 'T-due-work', kind: 'work', priority: 'normal', dueAt: now + 3600000, createdAt: now }

  // 同分无截止时间：review 优先于 1 天前的常规 work 卡，防止旧总控卡压死下游验收
  assert.deepEqual(chooseWork([oldWork, freshReview], now).map(c => c.id), ['T-fresh-review', 'T-old-work'])
  // 更高 60/40 评分（urgent）与更紧截止时间仍严格排在前面，不违背 60/40 宪法铁律
  assert.deepEqual(chooseWork([oldWork, freshReview, highWork, dueSoonWork], now).map(c => c.id), ['T-high-work', 'T-due-work', 'T-fresh-review', 'T-old-work'])
})

test('movePendingToIndex preserves scheduleRecoveries on spliced schedule items without false discard', async t => {
  const { rt, inbox, submitCard } = await setupEnv(t)
  await submitCard({ botId: 'moss15', inputId: 'req-rec-keep' })
  // 模拟一个带 scheduleRecovery 的定时任务排在真人消息后面
  const human = createUserMessage({ content: [{ type: 'text', text: '真人指令' }], source: { kind: 'user', rpcId: 'u-rec' } })
  const sched = createUserMessage({
    content: [{ type: 'text', text: '恢复的定时任务' }],
    source: { kind: 'schedule', sessionId: 'moss1', scheduleRecovery: { version: 1, originMessageId: 'sched-orig-1' } },
  })
  inbox.append('next-turn', human)
  inbox.append('next-turn', sched)

  const discardedNonMoved = []
  rt.ctx.on('agent/inbox/discarded', ({ message }) => {
    // 队列元素在 splice 时必须仍在 nextTurn，不得丢失原 scheduleRecovery 消息
    if (!inbox.nextTurn.some(m => m.id === message.id)) discardedNonMoved.push(message.id)
  })
  const exId = await rt.deliver({
    fromId: 'moss15', toId: 'moss1', role: 'reply', replyTo: 'req-rec-keep',
    text: 'L4 终审交单',
  })
  assert.deepEqual(discardedNonMoved, [])
  assert.deepEqual(
    inbox.nextTurn.map(m => m.source?.exchangeId ?? m.source?.rpcId ?? m.source?.kind),
    ['u-rec', exId, 'schedule'],
  )
  assert.equal(inbox.nextTurn[2].source.scheduleRecovery.originMessageId, 'sched-orig-1')
})
