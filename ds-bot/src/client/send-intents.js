const PREFIX = 'dsbot.send-intent.v1.'
const REFUSED = new Set(['bot/refused', 'bot/invalid', 'bot/read-only', 'bot/not-found', 'bot/browser-off', 'bot/request-conflict'])

export const makeRequestId = () => (typeof globalThis.crypto?.randomUUID === 'function'
  ? globalThis.crypto.randomUUID()
  : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`)

export function createSendIntents({ workspace, call, after, refreshFailed }) {
  const flying = new Map()
  const scope = () => {
    const value = workspace()
    if (typeof value !== 'string' || value === '') throw new Error('The team is still loading. Keep this draft and try again.')
    return value
  }
  const prefix = () => `${PREFIX}${encodeURIComponent(scope())}.`
  const key = id => prefix() + id
  const read = (id) => {
    const raw = localStorage.getItem(key(id))
    if (raw === null) return undefined
    const value = JSON.parse(raw)
    if (value?.version !== 1 || value.id !== id || value.workspace !== scope() || value.payload?.requestId !== id
      || typeof value.payload.sessionId !== 'string' || typeof value.payload.text !== 'string' || typeof value.targetId !== 'string') {
      throw new Error('A saved send needs review; its original target was not changed.')
    }
    return value
  }
  const list = () => {
    if (typeof workspace() !== 'string' || workspace() === '') return []
    const own = prefix()
    const values = []
    for (let n = 0; n < localStorage.length; n += 1) {
      const name = localStorage.key(n)
      if (!name?.startsWith(own)) continue
      const id = name.slice(own.length)
      try {
        const entry = read(id)
        if (entry !== undefined) values.push(entry)
      } catch {
        values.push({ id, invalid: true, at: 0 })
      }
    }
    return values.sort((a, b) => a.at - b.at)
  }
  const save = (entry) => {
    localStorage.setItem(key(entry.id), JSON.stringify(entry))
  }
  const remove = id => localStorage.removeItem(key(id))
  const transmit = (entry) => {
    if (flying.has(entry.id)) return flying.get(entry.id)
    const task = (async () => {
      const firstAttempt = !entry.attempts && !entry.uncertain
      entry.attempts = (entry.attempts ?? 0) + 1
      save(entry)
      let value
      try {
        value = await call('send', entry.payload)
      } catch (error) {
        if (firstAttempt && REFUSED.has(error?.code)) remove(entry.id)
        else {
          entry.uncertain = true
          error.sendIntentUncertain = true
          save(entry)
        }
        throw error
      }
      remove(entry.id)
      try {
        return await after(Promise.resolve(value))
      } catch (error) {
        refreshFailed?.(error)
        return value
      }
    })().finally(() => flying.delete(entry.id))
    flying.set(entry.id, task)
    return task
  }
  return {
    list,
    async send(targetId, sessionId, text, { requestId = makeRequestId(), images, peerReplyIntent } = {}) {
      let entry = read(requestId)
      if (entry !== undefined) {
        if (entry.targetId !== targetId || entry.payload.text !== text
          || JSON.stringify(entry.payload.images ?? []) !== JSON.stringify(images ?? [])
          || JSON.stringify(entry.payload.peerReplyIntent) !== JSON.stringify(peerReplyIntent)) {
          throw new Error('This send changed. Start a new message instead of changing its original retry.')
        }
      } else {
        entry = {
          version: 1,
          workspace: scope(),
          id: requestId,
          targetId,
          at: Date.now(),
          uncertain: false,
          payload: {
            sessionId,
            text,
            requestId,
            ...(images?.length ? { images: [...images] } : {}),
            ...(peerReplyIntent === undefined ? {} : { peerReplyIntent: JSON.parse(JSON.stringify(peerReplyIntent)) }),
          },
        }
        save(entry)
      }
      return transmit(entry)
    },
    retry(id) {
      const entry = read(id)
      if (entry === undefined) throw new Error('This send is no longer pending. Check the original conversation.')
      return transmit(entry)
    },
    discard(id) {
      if (flying.has(id)) throw new Error('This send is still awaiting its receipt. Wait before discarding its retry.')
      remove(id)
    },
  }
}
