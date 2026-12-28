// 状态、到期和停滞的计算由宿主侧栏与前端筛选共用。
export const staleAfter = 24 * 60 * 60 * 1000
// 区分流程状态与看板分列。待补报不等于正在执行，待确认也不代表已经暂停或取消。
const pending = card => Boolean(card.control || card.pendingControl)
const report = card => card.status === 'doing' && !pending(card) && Boolean(card.reportDue)
const review = card => card.status === 'review' && !pending(card)
export function bucket(card) {
  if (card.reminderOf || ['done','ended','cancelled'].includes(card.status)) return 'archive'
  if (pending(card)) return 'confirm'
  if (report(card)) return 'report'
  if (card.status === 'doing' && (card.needsCloseout || card.recoveryPending || card.noticeReview)) return 'confirm'
  return card.status
}
export const alerts = {
  report,
  blocked: card => card.status === 'blocked' && !pending(card),
  review,
  mine: card => review(card) && !card.issuerId,
  overdue: (card, now) => Boolean(card.dueAt && card.dueAt < now),
  stale: (card, now) => now - card.lastProgressAt >= staleAfter,
}
const names = Object.keys(alerts)
export function boardStats(cards, now, include) {
  const counts = { open: 0, report: 0, blocked: 0, review: 0, mine: 0, overdue: 0, oldest: 0, stale: 0 }
  for (const card of cards) {
    if (card.foldedInto || bucket(card) === 'archive' || (include && !include(card))) continue
    counts.open++
    for (const k of names) if (alerts[k](card, now)) counts[k]++
    if (card.dueAt) counts.oldest = Math.max(counts.oldest, now - card.dueAt)
  }
  return counts
}
