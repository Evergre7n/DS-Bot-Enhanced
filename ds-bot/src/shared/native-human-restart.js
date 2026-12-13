// A user-facing restart can finish silently without changing the audience of the next reply.
export function isNativeHumanRestartSource(source, sessionId, turn) {
  if (!sessionId) return false
  if (source?.kind === 'dsbot-continuation') {
    if (source.version !== 1 || source.sessionId !== sessionId) return false
    source = source.routing?.info
  }
  if (source?.kind !== 'bot' || source.role !== 'resume' || source.resumed !== true || source.audience !== 'user') return false
  const prefix = 'resume:' + sessionId + ':'
  if (typeof source.exchangeId !== 'string' || !source.exchangeId.startsWith(prefix)) return false
  const suffix = source.exchangeId.slice(prefix.length)
  const origin = Number(suffix)
  return Number.isSafeInteger(origin) && origin > 0 && String(origin) === suffix && (turn == null || origin < turn)
}

export const isStandalonePassText = text => typeof text === 'string' && text.trim() === '[PASS]'
