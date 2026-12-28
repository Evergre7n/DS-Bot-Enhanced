// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Approvals. A member's group Session is hidden, so DSH's approval card never shows
// there and the turn would wait forever: DS Bot answers those requests itself, from
// the group chat. A Bot's own chat keeps DSH's card, but DS Bot can answer those too
// (IM chats, the phone app): the request is raced — whichever side answers first wins,
// and the other card withdraws.
import { randomUUID } from 'node:crypto'
import { cleanText } from './diagnostics.js'

const OUTCOMES = { allow: 'allowed-once', reject: 'rejected' }

const REASON_LIMIT = 500
export function approvalSummary(value, redact) {
  const source = String(value ?? '')
  const clean = text => cleanText(text, { redact, home: '', max: REASON_LIMIT + 2 })
  const text = clean(source)
  let end = Math.min(REASON_LIMIT, text.length)
  if (source.length > REASON_LIMIT) {
    // Only show text common to both redacted views. A secret can span the cut,
    // and shortening one earlier in the text must not reveal the hidden tail.
    const visible = clean(source.slice(0, REASON_LIMIT))
    let shared = 0
    while (shared < end && visible[shared] === text[shared]) shared += 1
    end = shared
  }
  if (end < text.length) end = new Intl.Segmenter().segment(text).containing(end).index
  return { reason: text.slice(0, end), reasonTruncated: source.length > REASON_LIMIT || end < text.length }
}

export function install(rt) {
  const { ctx } = rt
  /** @type {Map<string, {id:string, sessionId:string, botId:string, roomId?:string, tool:string, reason:string, detail:{text?:string, code?:string}, at:number, answer?:(outcome:string)=>void}>} */
  const pending = new Map()
  const stopping = new WeakSet()
  const nativeStops = new WeakMap()
  const approvalListeners = new Set()
  const onApproval = (listener) => {
    approvalListeners.add(listener)
    return () => approvalListeners.delete(listener)
  }
  // Drain notifications in publication order when a listener answers an opening card.
  const publicEntry = (source) => {
    const { answer, ...entry } = source
    const liveTask = entry.taskId === undefined ? rt.taskOwners?.get(entry.sessionId) : undefined
    const liveTitle = entry.taskTitle ?? (liveTask === undefined ? undefined : rt.taskBySession?.(entry.sessionId)?.task?.title)
    return {
      ...entry,
      ...(liveTask ? { taskId: liveTask.taskId, ...(liveTitle ? { taskTitle: liveTitle } : {}) } : {}),
      answerable: answer !== undefined && !stopping.has(source),
    }
  }
  const announcements = []
  let announcing = false
  const emit = (kind, data) => {
    announcements.push({ kind, data })
    if (announcing) return
    announcing = true
    try {
      while (announcements.length) {
        const event = announcements.shift()
        for (const listener of approvalListeners) {
          try { listener(event.kind, event.data) } catch (error) { rt.warn('ds-bot: approval listener failed: %s', error) }
        }
      }
    } finally {
      announcing = false
    }
  }

  // Ahead of DSH's own answerer, which would hold a hidden Session's request unseen.
  ctx.on('approval/request', (request, next) => {
    const sessionId = request.agent?.session?.id ?? request.agent?.id
    const owner = sessionId === undefined ? undefined : (rt.activeRoomOf?.(sessionId) ?? rt.groupOwners.get(sessionId))
    const taskOwner = sessionId === undefined ? undefined : rt.taskOwners?.get(sessionId)
    const botId = owner?.botId ?? taskOwner?.botId ?? (sessionId === undefined ? undefined : rt.chatOwners.get(sessionId))
    if (botId === undefined) return next()
    const original = request.signal
    if (original?.aborted) return Promise.resolve('cancelled')
    const taskTitle = taskOwner === undefined ? undefined : rt.taskBySession?.(sessionId)?.task?.title
    const id = randomUUID()
    const roomId = owner?.roomId ?? taskOwner?.roomId
    const isOwnChat = owner === undefined && taskOwner === undefined
    const turn = isOwnChat ? rt.live?.get(sessionId)?.turn : undefined
    const summary = approvalSummary(request.reason, rt.redactSecrets)
    const entry = {
      id,
      sessionId,
      botId,
      ...(roomId ? { roomId } : {}),
      ...(taskOwner ? { taskId: taskOwner.taskId, ...(taskTitle ? { taskTitle } : {}) } : {}),
      ...(Number.isSafeInteger(turn) && turn > 0 ? { turn } : {}),
      tool: String(request.toolName ?? ''),
      ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
      reason: summary.reason,
      ...(summary.reasonTruncated || request.reasonTruncated === true ? { reasonTruncated: true }
        : request.reasonTruncated === false ? { reasonTruncated: false } : {}),
      detail: rt.callDetail?.(sessionId, request.callId) ?? {},
      at: Date.now(),
    }
    if (isOwnChat && entry.tool === 'approve_agent_action' && entry.turn !== undefined) {
      const stopNative = rt.bindNativeApprovalStop?.(sessionId, entry.callId)
      if (stopNative !== undefined) nativeStops.set(entry, stopNative)
    }
    const linked = isOwnChat ? new AbortController() : undefined
    if (linked) request.signal = linked.signal
    return new Promise((resolve, reject) => {
      const cancel = () => entry.answer('cancelled')
      const close = (outcome) => {
        if (!pending.delete(id)) return false
        original?.removeEventListener('abort', cancel)
        const remaining = Array.from(pending.values()).findLast(other => other.sessionId === sessionId)
        rt.noteApproval?.(sessionId, remaining ? { tool: remaining.tool, reason: remaining.reason.slice(0, 200) } : undefined)
        const settledTaskId = entry.taskId ?? rt.taskOwners?.get(sessionId)?.taskId
        emit('settled', { id, outcome, ...(settledTaskId ? { taskId: settledTaskId } : {}) })
        if (linked) {
          linked.abort()
          if (request.signal === linked.signal) request.signal = original
        }
        return true
      }
      const fail = error => { if (close('cancelled')) reject(error) }
      entry.answer = outcome => {
        if (stopping.has(entry) && outcome !== 'cancelled') return
        if (close(outcome)) resolve(outcome)
      }
      pending.set(id, entry)
      original?.addEventListener('abort', cancel, { once: true })
      rt.noteApproval?.(sessionId, { tool: entry.tool, reason: entry.reason.slice(0, 200) })
      if (!pending.has(id)) return
      rt.approvalWaiting?.(entry)
      if (!pending.has(id)) return
      emit('open', publicEntry(entry))
      if (!pending.has(id)) return
      try {
        if (owner !== undefined) rt.yieldRoomTurn?.(sessionId)
        else if (taskOwner?.roomId !== undefined) {
          const groupSid = rt.roomOf(taskOwner.roomId)?.sessions?.[botId]
          if (groupSid !== undefined) rt.yieldRoomTurn?.(groupSid)
        } else if (isOwnChat) {
          Promise.resolve(next()).then(entry.answer, fail)
        }
      } catch (error) {
        fail(error)
      }
    })
  }, { prepend: true })

  const approvalsView = () => [...pending.values()].map(publicEntry)
  const waitsForApproval = sessionId => [...pending.values()].some(entry => entry.sessionId === sessionId)

  function claimApprovalStop(botId, { id, sessionId, callId, turn }) {
    const entry = pending.get(id)
    if (entry?.answer === undefined || stopping.has(entry) || entry.roomId !== undefined || entry.taskId !== undefined
      || entry.botId !== botId || entry.sessionId !== sessionId || entry.callId !== callId || entry.turn !== turn) return undefined
    const stopNative = nativeStops.get(entry)
    if (stopNative === null) return undefined
    stopping.add(entry)
    return { release: () => stopping.delete(entry), stopNative }
  }

  function answerApproval(id, choice) {
    const entry = pending.get(String(id ?? ''))
    if (entry?.answer === undefined || stopping.has(entry)) throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
    const outcome = OUTCOMES[choice]
    if (outcome === undefined) throw Object.assign(new Error('Choose allow or reject'), { code: 'bot/invalid' })
    entry.answer(outcome)
  }

  // A group Session that leaves its group has no card left to answer from.
  const cancelApprovals = (sessionId) => {
    for (const entry of pending.values()) {
      if (entry.sessionId === sessionId) entry.answer?.('cancelled')
    }
  }

  Object.assign(rt, { approvalsView, waitsForApproval, answerApproval, cancelApprovals, claimApprovalStop, onApproval })
}
