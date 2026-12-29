import { t } from './i18n.js'

// Use only the tool identity. The requester's free text is not an impact assessment.
export function approvalToolLabel(tool) {
  if (tool === 'approve_agent_action') return t('Action requested')
  if (tool === 'bash' || tool === 'pwsh') return t('Run command') + ' · ' + tool
  if (tool === 'read') return t('Read file')
  if (tool === 'grep' || tool === 'glob') return t('Search files')
  return tool
}

export function approvalSummaryNotice(approval) {
  const omitted = approval.reasonTruncated === true
    ? t('Some content was omitted from this summary.')
    : approval.reasonTruncated === undefined && approval.reason?.length === 500
      ? t('This summary reached the display limit and may be incomplete.') : ''
  const impact = approval.tool === 'approve_agent_action'
    ? t('The summary alone cannot confirm whether files will change or the network will be used.') : ''
  return [omitted, impact].filter(Boolean).join(' ')
}

// A system notification for each approval that starts waiting while this window is in
// the background or shows another conversation. Only where the platform already allows
// notifications: DS Bot never asks for the permission.
export function noticeApprovals({ work, roster, shownSession, openSession, since = Date.now() }) {
  if (typeof window !== 'undefined' && typeof window.dsBotApp?.notify === 'function') return () => {}
  const told = new Set()
  const notify = () => {
    const approvals = work.getSnapshot().approvals ?? []
    for (const id of told) {
      if (!approvals.some(entry => entry.id === id)) told.delete(id)
    }
    if (typeof Notification !== 'function' || Notification.permission !== 'granted') return
    for (const entry of approvals) {
      if (told.has(entry.id)) continue
      told.add(entry.id)
      // Waiting before this window opened is no news: the sidebar shows it.
      if ((entry.at ?? 0) < since) continue
      const place = entry.roomId ?? entry.sessionId
      if (document.visibilityState === 'visible' && shownSession() === place) continue
      const { byId, roomsById } = roster.getSnapshot()
      const room = entry.roomId ? roomsById[entry.roomId] : undefined
      const note = new Notification(t('{name} is waiting for your approval', { name: byId[entry.botId]?.name ?? t('A Bot') }), {
        body: [room?.name, entry.tool].filter(Boolean).join(' · '),
        tag: `ds-bot-approval-${entry.id}`,
      })
      note.onclick = () => {
        window.focus()
        openSession(entry.roomId ?? entry.botId)
        note.close()
      }
    }
  }
  notify()
  return work.subscribe(notify)
}
