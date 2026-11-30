import { createElement as h } from 'react'
import { currentPart } from './text.js'

export function privateApprovalTarget(approval, sessionId, roster, work) {
  if (approval.sessionId !== sessionId || typeof approval.callId !== 'string' || approval.callId === '') return undefined
  const bot = roster.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return undefined
  const matches = work.approvals?.filter(card => card.answerable === true && card.roomId === undefined
    && card.botId === bot.id && card.sessionId === sessionId && card.callId === approval.callId
    && Number.isSafeInteger(card.turn) && card.turn > 0) ?? []
  return matches.length === 1 ? matches[0] : undefined
}

export function StopPrivateApproval({ approval, disabled, start, Button, label, sessionId, useRoster, useWork, actions }) {
  const roster = useRoster(value => value)
  const card = useWork(value => privateApprovalTarget(approval, sessionId, roster, value))
  if (card === undefined) return null
  const onClick = (event) => {
    const button = event.currentTarget
    if (!button.isConnected || button.closest('[inert], [hidden]') !== null) return
    if (button.closest('[data-conversation-session]')?.dataset.conversationSession !== sessionId) return
    if (button.closest('[data-approval-key]')?.dataset.approvalKey !== approval.key) return
    start(() => actions.stopPrivateApproval(approval, sessionId, card))
  }
  return h(Button, {
    type: 'button', variant: 'outline', disabled, 'data-approval-stop': '', onClick, children: label,
  })
}
