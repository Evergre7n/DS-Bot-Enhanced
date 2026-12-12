// Shared Sessions can hold Direct requests from several chats. Even keepInbox
// cancels retained requests in this runtime, so check their owners first.
export function cancelRoomAgent(agent, cause, shared, roomId, exchangeId) {
  if (!shared) return agent.cancel(cause)
  const belongs = info => info?.role === 'room' && info.roomId === roomId
    && (exchangeId === undefined || info.exchangeId === exchangeId)
  const otherRequest = [...(agent.directRequests?.values() ?? [])].some(record => !belongs(record.routing?.info))
  const otherControl = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(message =>
    message.source?.directRequest?.version === 1 && !belongs(message.source.routing?.info))
  if (otherRequest || otherControl) throw new Error('This group turn shares a Session with another retained request. Its Agent cannot cancel only the group turn yet.')
  return agent.cancel(cause, { keepInbox: true })
}
