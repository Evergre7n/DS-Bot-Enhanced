import { language, t } from './i18n.js'
import { alerts, bucket } from '../shared/board-stats.js'
export { boardStats, bucket, staleAfter } from '../shared/board-stats.js'

export const phaseNames = {
  pending: 'Awaiting pickup', ready: 'Registered', doing: 'In progress', blocked: 'Blocked',
  review: 'Awaiting acceptance', paused: 'Paused', done: 'Accepted', cancelled: 'Cancelled',
  ended: 'Stopped before pickup', archive: 'Closed tasks', report:'Report needed', confirm:'Awaiting confirmation',
}
export const deliveryNames = {
  sending: 'Sending', sent: 'Sent', failed: 'Send failed', stopped: 'Stopped',
  delivered: 'Delivered', unsupported: 'Unsupported', unverified: 'Unconfirmed',
}
export const priorityNames = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' }
export const dueNames = { overdue: 'Overdue', today: 'Today', week: 'Next 7 days', set: 'Has a due date', none: 'No due date' }
// 仅翻译平台固定提示。沿用看板的语言回退，保留其他错误和用户输入的原文。
export function boardWarning(reason) {
  if (reason === 'A registration receipt is required' ||
      reason === 'Recovery could not be verified for a submitted task. Check the original delivery.') return t(reason)
  return reason
}
export function phase(card) {
  if (card.reminderOf) return t('Reminder for an accepted task')
  const lane = bucket(card)
  if (lane === 'confirm') return t(card.control || card.pendingControl ? phaseNames.confirm :
    card.recoveryPending ? 'Recovery unverified' : card.noticeReview ? 'Verify notice' : 'Closeout unverified')
  if (lane === 'report') return t(card.reportDue === 'delivery' ? 'Delivery needed' : 'Progress needed')
  if (card.status === 'pending') return t(deliveryNames[card.delivery] ?? phaseNames.pending)
  if (card.status === 'done' && card.selfCompleted) return t('Completed by the bot')
  return t(phaseNames[card.status] ?? card.status)
}
export const progressText = card => card.progress?.total ? card.progress.done + '/' + card.progress.total : phase(card)
export const dateLabel = ms => ms ? new Date(ms).toLocaleString(language(), { dateStyle: 'medium', timeStyle: 'short' }) : '—'
export const dateTimeLocal = ms => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
export function duration(ms) {
  const m = Math.max(1, Math.floor(ms / 60000))
  return m < 60 ? t('{n} min', { n: m }) : m < 1440 ? t('{n} hr', { n: Math.floor(m / 60) }) : t('{n} days', { n: Math.floor(m / 1440) })
}
export function filtered(cards, filter, roster, now) {
  const query = filter.query?.trim().toLocaleLowerCase()
  const end = new Date(now)
  end.setHours(23,59,59,999)
  const start = new Date(now)
  start.setHours(0,0,0,0)
  const week = new Date(end)
  week.setDate(week.getDate() + 6)
  const matches = cards.filter(card => {
    if (card.foldedInto && !query) return false
    const bot = roster.byId[card.botId]
    if (filter.botId && filter.botId !== card.botId) return false
    if (filter.roomId && filter.roomId !== card.roomId) return false
    if (filter.sectionId && bot?.sectionId !== filter.sectionId) return false
    if (filter.priority && card.priority !== filter.priority) return false
    if (filter.mine && !alerts.mine(card)) return false
    if (filter.alert && (bucket(card) === 'archive' || !alerts[filter.alert](card, now))) return false
    if (query && ![card.title,card.id,bot?.name,roster.roomsById[card.roomId]?.name].some(s => s?.toLocaleLowerCase().includes(query))) return false
    if (filter.due === 'overdue') return bucket(card) !== 'archive' && alerts.overdue(card, now)
    if (filter.due === 'none') return !card.dueAt
    if (filter.due === 'set') return Boolean(card.dueAt)
    if (filter.due) return card.dueAt >= +start && card.dueAt <= +(filter.due === 'today' ? end : week)
    return true
  })
  if (!query || !matches.some(card => card.foldedInto)) return matches
  const ids = new Set(matches.map(card => card.id))
  return matches.filter(card => !card.foldedInto || !ids.has(card.foldedInto))
}
