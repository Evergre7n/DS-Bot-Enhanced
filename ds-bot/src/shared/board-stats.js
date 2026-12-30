// 状态、到期和停滞的计算由宿主侧栏与前端筛选共用。
export const staleAfter = 24 * 60 * 60 * 1000
// 提交摘要与返工说明按 UTF-16 计数，避免界面、工具目录和落盘校验各自设限。
export const REVIEW_TEXT_LIMIT = 6000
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

const presets = { low:[20,15], normal:[50,40], high:[80,70], urgent:[95,95] }
export const validScore = value => Number.isInteger(value) && value >= 0 && value <= 100

// 接单工具用结构化优先级给出起点。正文、链接和待接单过期时间都不能替代任务截止时间。
export function initialRating(priority) {
  const [importance, urgency] = Object.hasOwn(presets,priority) ? presets[priority] : presets.normal
  return { importance, urgency }
}
const urgencyCurve = [[0,100],[1,98],[6,90],[24,75],[72,50],[168,0]]
export function deadlineUrgency(dueAt, now) {
  if (!Number.isSafeInteger(dueAt) || dueAt <= 0 || !Number.isFinite(now)) return 0
  const hours = (dueAt - now) / 3600000
  if (hours <= 0) return 100
  for (let i = 1; i < urgencyCurve.length; i++) {
    const [end, low] = urgencyCurve[i]
    if (hours <= end) {
      const [start, high] = urgencyCurve[i-1]
      return Math.floor(low + (end-hours) * (high-low) / (end-start))
    }
  }
  return 0
}
export function taskScore(card, now = Date.now()) {
  const i = card.scoreOverride?.importance ?? card.rating?.importance ?? card.importance
  const u = card.scoreOverride?.urgency ?? card.rating?.urgency ?? card.urgency
  const preset = Object.hasOwn(presets,card.priority) ? presets[card.priority] : presets.normal
  const importance = validScore(i) ? i : preset[0]
  const baseUrgency = validScore(u) ? u : preset[1]
  const floor = deadlineUrgency(card.dueAt,now)
  const urgency = Math.max(baseUrgency,floor)
  return { importance, baseUrgency, urgency, floor, score:(6 * importance + 4 * urgency) / 10 }
}
// 排序只计算一次分数。编辑备注、补报、重启都不会让同分任务在队首反复跳动。
export function rankTasks(cards, now = Date.now(), reviews = false) {
  return cards.map(card => ({ card, score:taskScore(card,now).score })).sort((a,b) =>
    (reviews && Number(Boolean(a.card.issuerId)) - Number(Boolean(b.card.issuerId))) ||
    b.score - a.score || (a.card.dueAt ?? Infinity) - (b.card.dueAt ?? Infinity) ||
    a.card.createdAt - b.card.createdAt ||
    (Number.isSafeInteger(a.card.createdAt) && Number.isSafeInteger(b.card.createdAt)
      ? (a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0) : 0)).map(row => row.card)
}
export function pickNext(rows, currentId, safe) {
  return (!safe && currentId && rows.find(item => item.id === currentId)) || rows[0]
}
