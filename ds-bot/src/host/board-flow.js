import { taskScore } from '../shared/board-stats.js'

export const FAILED_RUN_REASON = '执行回合异常结束，请核对失败原因和已完成的步骤。'
const text = value => typeof value === 'string' && Boolean(value.trim())
const openSteps = card => card.steps.flatMap((step, index) => step.done ? [] : [index])
const waiting = new Set(['external','approval','user','dependency','capacity'])
const invalid = message => { throw new Error(message) }

// 接单、排序、清单写入和自动续办共用这个约束。
export function stepAvailable(card,index) {
  return !card.blockage?.indexes.includes(index) &&
    (!card.reviewFirst || index !== 1 || card.steps[0]?.done && card.steps[0].reviewPassed === true)
}

// 连旧客户端只给原因的报阻也先保留。缺少范围或解除依据时，不让计时器代替负责人作决定。
export function blockingPlan(card,args,now,children = []) {
  if (!text(args.reason)) invalid('请写明阻塞原因。')
  const indexes = args.blockedIndexes
  const remaining = openSteps(card)
  if (indexes !== undefined && (!Array.isArray(indexes) || !indexes.length ||
      new Set(indexes).size !== indexes.length ||
      indexes.some(index => !Number.isInteger(index) || !remaining.includes(index)))) {
    invalid('blockedIndexes 只能列本卡未完成的清单序号，从 0 开始，不可重复。')
  }
  if (indexes && args.allSteps === true) invalid('请选择具体受阻步骤，或明确整卡等待。')
  if (args.waitKind !== undefined && !waiting.has(args.waitKind)) invalid('请说明在等外部条件、授权、用户、子卡还是空闲席位。')
  if (args.releaseWhen !== undefined && (typeof args.releaseWhen !== 'string' || args.releaseWhen.length > 1000)) invalid('请简述解除条件。')
  if (args.reviewAt != null && args.reviewInMinutes != null) invalid('复查时间只需指定一次。')
  const at = args.reviewInMinutes == null ? args.reviewAt : now + 60000 * args.reviewInMinutes
  if ((args.reviewInMinutes != null && !Number.isInteger(args.reviewInMinutes)) ||
      (at !== undefined && (!Number.isSafeInteger(at) || at <= now || at > 8640000000000000))) {
    invalid('复查时间应为未来的毫秒时间戳，或用 reviewInMinutes 指定正整数分钟。')
  }
  if (args.afterTaskId !== undefined && (args.waitKind !== 'dependency' ||
      !children.some(child => child.id === args.afterTaskId && child.required && child.status !== 'done'))) {
    invalid('只能等待尚未通过的必需子卡。')
  }
  const incomplete = !text(args.releaseWhen) || at === undefined || !args.waitKind ||
    args.waitKind === 'dependency' && !args.afterTaskId ||
    remaining.length > 1 && !indexes && args.allSteps !== true
  return {
    at:now, reason:args.reason.trim(), kind:args.waitKind, releaseWhen:args.releaseWhen?.trim(),
    reviewAt:at, afterTaskId:args.afterTaskId, incomplete,
    indexes:indexes ? [...indexes].sort((a,b) => a-b) : remaining,
    all:!indexes || remaining.length === indexes.length,
  }
}

export function chooseWork(rows,now) {
  const ranked = rows.map(card => ({ card, score:taskScore(card,now).score }))
  ranked.sort((a,b) =>
    b.score - a.score
    || (a.card.dueAt ?? Infinity) - (b.card.dueAt ?? Infinity)
    || Number(b.card.kind === 'review') - Number(a.card.kind === 'review')
    || a.card.createdAt - b.card.createdAt
    || (Number.isSafeInteger(a.card.createdAt) && Number.isSafeInteger(b.card.createdAt)
      ? (a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0) : 0))
  return ranked.map(row => ({ ...row.card, score:row.score }))
}

// 在真正的派发点再校验归属、会话、控制请求与收据。此处只判断卡上仍有哪些实际工作。
export function nextAction(card,children,now) {
  if (card.control || card.command || card.proposal || card.isolatedOrder || card.needsCloseout ||
      card.recoveryPending || card.noticeReview || card.foldedInto || card.reminderOf ||
      card.delivery !== 'delivered' || !Number.isSafeInteger(card.registeredAt) ||
      !card.sessionId || !card.botId || !card.inputId || !card.runs?.length ||
      card.links?.some(r => r.kind === 'background' || r.kind === 'schedule')) return
  const actor = card.botId
  const peer = card.issuerId && card.issuerId !== actor
  const own = !card.issuerId && (card.source === 'user' && !card.roomId || card.source === 'room' && card.roomId)
  if (!peer && !own) return
  if (card.status === 'review') {
    const last = card.deliveries.at(-1)
    if (!last?.id || !last.at || !last.summary || !last.evidence?.length || last.returnedAt ||
        last.acceptedAt || last.completedAt || children.some(c => c.required && c.status !== 'done')) return
    return {kind:peer ? 'review' : 'finish',actor:peer ? card.issuerId : actor,deliveryId:last.id}
  }
  if (!['doing','ready','blocked'].includes(card.status)) return
  const pending = children.filter(c => c.required && c.status !== 'done')
  const stopped = pending.filter(c => ['ended','cancelled'].includes(c.status) && c.issuerId === actor)
  const b = card.blockage
  if (b?.incomplete) return
  const conditionMet = b && ((b.kind === 'dependency' &&
      children.some(c => c.id === b.afterTaskId && (c.status === 'done' || !c.required && c.waiver))) ||
    (b.kind === 'capacity' && b.reviewAt <= now))
  if (conditionMet) {
    const next = nextAction({...card, status:'doing', blockage:undefined},children,now)
    if (next?.kind === 'work') return {...next,kind:'release'}
    return next
  }
  if (card.status === 'blocked' && !b) return
  const indexes = openSteps(card).filter(i => stepAvailable(card,i))
  if (stopped.length && (!b || b.kind === 'dependency') && !indexes.length) {
    return {kind:'resolve',actor,children:stopped.map(c=>c.id),indexes}
  }
  if (card.status === 'blocked' || b && !indexes.length) return
  // 子任务未通过时不抢做合并和提交。已有其他可独立执行的清单项则维持推进。
  if (!indexes.length && pending.length) return
  if (card.reportDue && !indexes.length && !card.steps.length) return
  return {kind:'work',actor,indexes}
}
