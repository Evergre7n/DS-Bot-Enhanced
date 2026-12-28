// 状态、到期和停滞的计算由宿主侧栏与前端筛选共用。
export const staleAfter = 24 * 60 * 60 * 1000
export const bucket = card => ['done','ended','cancelled'].includes(card.status)
  ? 'archive' : card.status === 'ready' ? 'doing' : card.status
export const alerts = {
  report: card => Boolean(card.status === 'doing' && !card.control && !card.pendingControl && card.reportDue),
  blocked: card => card.status === 'blocked',
  review: card => card.status === 'review',
  mine: card => card.status === 'review' && !card.issuerId,
  overdue: (card, now) => Boolean(card.dueAt && card.dueAt < now),
  stale: (card, now) => now - card.lastProgressAt >= staleAfter,
}
const names = Object.keys(alerts)
export function boardStats(cards, now, include) {
  const counts = { open: 0, report: 0, blocked: 0, review: 0, mine: 0, overdue: 0, oldest: 0, stale: 0 }
  for (const card of cards) {
    if (bucket(card) === 'archive' || (include && !include(card))) continue
    counts.open++
    for (const k of names) if (alerts[k](card, now)) counts[k]++
    if (card.dueAt) counts.oldest = Math.max(counts.oldest, now - card.dueAt)
  }
  return counts
}
