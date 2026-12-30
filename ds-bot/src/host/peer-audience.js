// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { invalidBackgroundReceipt } from '../shared/runaway-turn-guard.js'
import { createHash } from 'node:crypto'
import { scheduleDirectRecoveryIndex } from './dsh-compat.js'
import { canceledSources } from './canceled-direct-work.js'
// Outbound authority belongs to the original call's durable input, never to text
// quoted by a colleague, the current live turn, or a tool's recipient argument.
import { isAttachedToolFeedback, resolveJobNotice } from './dsh-compat/job-audience.js'
import { isProtectedBot } from './privacy.js'
import { stripLegacyUserReportFooter, writtenInvocation, INCOMPLETE_CALL } from './text.js'

const PRIVATE = Object.freeze({ kind: 'private' })
const PUBLIC = Object.freeze({ kind: 'public' })
const string = value => typeof value === 'string' && value !== ''
const contextOnly = source => source?.kind === 'runtime-context' && source.form === 'snapshot'
  || source?.kind === 'skill-catalog' && source.form === 'catalog'
  || source?.kind === 'time-context' && source.form === 'snapshot'
  || source?.kind === 'model-selection' && source.form === 'notice'
  || ['ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall', 'ds-bot-soul-sync'].includes(source?.kind) && source.form === 'snapshot'
  || source?.kind === 'working-directory'
  || source?.kind === 'bot' && (source.role === 'task-handoff' || (source.role === 'update' && source.senderSessionId === undefined))
const same = (a, b) => a.kind === b.kind && a.roomId === b.roomId
const meet = routes => routes.length > 0 && routes.every(route => same(route, routes[0])) ? routes[0] : PRIVATE

export function outboundToolAudience(rt, exec) {
  const session = exec.agent?.session, id = exec.agent?.id
  if (!session?.snapshotEvents || session.id !== id || !string(exec.callId)) return PRIVATE
  const taskOwner = rt.taskOwners?.get(id)
  const group = rt.groupOwners.get(id) ?? (taskOwner?.roomId !== undefined ? taskOwner : undefined)
  if (!group && !taskOwner && !rt.chatOwners.has(id)) return PRIVATE
  const all = session.snapshotEvents()
  const calls = all.filter(event => event.type === 'tool/call' && event.data.callId === exec.callId)
  if (calls.length !== 1) {
    if (calls.length === 0 && taskOwner !== undefined && all.length > 0
      && !all.some(event => event.type === 'turn/start' || event.type === 'tool/call')) {
      const userEvents = all.filter(event => event.type === 'user/message' && !contextOnly(event.data?.source))
      if (userEvents.length > 0 && userEvents.every(event => event.data?.source?.kind === 'bot'
        && (event.data.source.role === 'task' || event.data.source.role === 'task-followup'))) {
        return taskOwner.roomId !== undefined ? { kind: 'group', roomId: taskOwner.roomId } : PUBLIC
      }
    }
    return PRIVATE
  }
  const call = calls[0], inputs = new Map(), byTurn = new Map()
  if (!Number.isSafeInteger(call.seq) || !Number.isSafeInteger(call.data.turn)) return PRIVATE
  let turn
  for (const event of all) {
    if (event.seq >= call.seq) continue
    if (event.type === 'turn/start') turn = event.data.turn
    const at = event.data?.turn ?? turn
    if (event.type === 'turn/end') byTurn.set(at, [...(byTurn.get(at) ?? []), event])
    if (event.type !== 'user/message' || contextOnly(event.data?.source)
      || isAttachedToolFeedback(event, at, session, all)) continue
    const list = inputs.get(at) ?? []
    list.push(event)
    inputs.set(at, list)
  }
  const classify = (at, through, seen = new Set()) => {
    if (!Number.isSafeInteger(at) || at < 1 || seen.has(at) || seen.size >= 32) return PRIVATE
    const path = new Set(seen); path.add(at)
    const rows = (inputs.get(at) ?? []).filter(event => event.seq < through)
    return meet(rows.map(event => {
      const source = event.data?.source
      if (source?.kind === 'user' || source?.kind === 'user-question-reply' || source?.kind === 'schedule') return PUBLIC
      if (source?.kind === 'tool-jobs') {
        const proof = resolveJobNotice(session, event.data, all)
        return proof && proof.originTurn < at ? classify(proof.originTurn, event.seq, path) : PRIVATE
      }
      if (source?.kind === 'dsbot-continuation') {
        const origin = source.originTurn, previous = source.previousTurn ?? origin
        if (source.version !== 1 || source.sessionId !== id || source.routing?.originTurn !== origin
          || !Number.isSafeInteger(origin) || !Number.isSafeInteger(previous) || origin < 1 || origin > previous || previous >= at) return PRIVATE
        // A copied continuation label is insufficient: the real parent yielded
        // to this exact input in this physical session.
        const paired = (byTurn.get(previous) ?? []).filter(row => row.seq < event.seq
          && row.data.reason?.kind === 'yielded' && row.data.reason.continuationId === event.data.id)
        if (paired.length !== 1) return PRIVATE
        const route = meet([classify(origin, event.seq, path), classify(previous, event.seq, path)])
        return source.lane === 'public' ? route : PRIVATE
      }
      if (source?.kind !== 'bot') return PRIVATE
      if (source.role === 'resume' && source.resumed === true) {
        const prefix = 'resume:' + id + ':'
        const raw = typeof source.exchangeId === 'string' && source.exchangeId.startsWith(prefix) ? source.exchangeId.slice(prefix.length) : ''
        const parent = /^\d+$/.test(raw) ? Number(raw) : undefined
        return Number.isSafeInteger(parent) && parent > 0 && parent < at ? classify(parent, event.seq, path) : PRIVATE
      }
      if ((source.role === 'task' || source.role === 'task-followup') && taskOwner !== undefined) {
        return taskOwner.roomId !== undefined ? { kind: 'group', roomId: taskOwner.roomId } : PUBLIC
      }
      if (source.role === 'task-report' && source.work === undefined && source.roomId === undefined) return PUBLIC
      const rooms = [...new Set([source.roomId, source.senderRoomId].filter(string))]
      if (rooms.length) return rooms.length === 1 ? { kind: 'group', roomId: rooms[0] } : PRIVATE
      // This flag is host-owned delivery metadata. Colleague message bodies,
      // peerOrigin context, and ordinary private request/reply labels confer no
      // authority to change it.
      return source.audience === 'user' ? PUBLIC : PRIVATE
    }))
  }
  const audience = classify(call.data.turn, call.seq)
  if (!group) return audience
  return audience.kind === 'public' || audience.kind === 'group' && audience.roomId === group.roomId
    ? { kind: 'group', roomId: group.roomId } : PRIVATE
}

export function requireUserReplyAudience(rt, exec) {
  if (outboundToolAudience(rt, exec).kind !== 'public') {
    throw new Error('Not sent: this original tool call belongs to a colleague or group audience. Keep reply_to "me"; reply_to "user" cannot promote it to a user-facing reply. An intentional separate user report uses report_to_user.')
  }
}

function colleagueGroupPostAuthorized(rt, exec, roomId) {
  const session = exec.agent?.session, id = exec.agent?.id
  if (!session?.snapshotEvents || session.id !== id || !string(exec.callId) || !string(roomId)) return false
  if (rt.groupOwners.has(id) || rt.taskOwners?.has(id)) return false
  const self = rt.chatOwners.get(id)
  if (!string(self) || rt.isPrivate?.(self) === true || isProtectedBot(rt.botOf?.(self))) return false
  const room = rt.roomOf?.(roomId)
  if (!room) return false
  const authorizedInRoom = botId => string(botId)
    && rt.botOf?.(botId) !== undefined
    && rt.isPrivate?.(botId) !== true
    && !isProtectedBot(rt.botOf?.(botId))
    && ((room.members ?? []).includes(botId) || rt.isMain?.(botId) === true)
  if (!authorizedInRoom(self)) return false
  const all = session.snapshotEvents()
  const calls = all.filter(event => event.type === 'tool/call' && event.data.callId === exec.callId)
  if (calls.length !== 1) return false
  const call = calls[0], inputs = new Map(), byTurn = new Map()
  if (!Number.isSafeInteger(call.seq) || !Number.isSafeInteger(call.data.turn)) return false
  let turn
  for (const event of all) {
    if (event.seq >= call.seq) continue
    if (event.type === 'turn/start') turn = event.data.turn
    const at = event.data?.turn ?? turn
    if (event.type === 'turn/end') byTurn.set(at, [...(byTurn.get(at) ?? []), event])
    if (event.type !== 'user/message' || contextOnly(event.data?.source)
      || isAttachedToolFeedback(event, at, session, all)) continue
    const list = inputs.get(at) ?? []
    list.push(event)
    inputs.set(at, list)
  }
  const verifyTurn = (at, through, seen = new Set()) => {
    if (!Number.isSafeInteger(at) || at < 1 || seen.has(at) || seen.size >= 32) return false
    const path = new Set(seen); path.add(at)
    const rows = (inputs.get(at) ?? []).filter(event => event.seq < through)
    return rows.length > 0 && rows.every((event) => {
      const source = event.data?.source
      if (source?.kind === 'user' || source?.kind === 'user-question-reply' || source?.kind === 'schedule') return true
      if (source?.kind === 'tool-jobs') {
        const proof = resolveJobNotice(session, event.data, all)
        return Boolean(proof && proof.originTurn < at && verifyTurn(proof.originTurn, event.seq, path))
      }
      if (source?.kind === 'dsbot-continuation') {
        const origin = source.originTurn, previous = source.previousTurn ?? origin
        if (source.version !== 1 || source.sessionId !== id || source.routing?.originTurn !== origin
          || !Number.isSafeInteger(origin) || !Number.isSafeInteger(previous) || origin < 1 || origin > previous || previous >= at) return false
        const paired = (byTurn.get(previous) ?? []).filter(row => row.seq < event.seq
          && row.data.reason?.kind === 'yielded' && row.data.reason.continuationId === event.data.id)
        return paired.length === 1 && verifyTurn(origin, event.seq, path) && verifyTurn(previous, event.seq, path)
      }
      if (source?.kind !== 'bot') return false
      if (source.role === 'resume' && source.resumed === true) {
        const prefix = 'resume:' + id + ':'
        const raw = typeof source.exchangeId === 'string' && source.exchangeId.startsWith(prefix) ? source.exchangeId.slice(prefix.length) : ''
        const parent = /^\d+$/.test(raw) ? Number(raw) : undefined
        return Boolean(Number.isSafeInteger(parent) && parent > 0 && parent < at && verifyTurn(parent, event.seq, path))
      }
      const rooms = [...new Set([source.roomId, source.senderRoomId].filter(string))]
      if (rooms.length > 0) return rooms.length === 1 && rooms[0] === roomId && (source.senderSessionId === undefined || authorizedInRoom(source.senderSessionId))
      if (source.audience === 'user') return true
      return ['request', 'reply', 'continue', 'retry'].includes(source.role) && authorizedInRoom(source.senderSessionId)
    })
  }
  return verifyTurn(call.data.turn, call.seq)
}

export function requireGroupPostAudience(rt, exec, roomId) {
  const audience = outboundToolAudience(rt, exec)
  if (audience.kind !== 'public' && !(audience.kind === 'group' && audience.roomId === roomId)
    && !colleagueGroupPostAuthorized(rt, exec, roomId)) {
    throw new Error('Not sent: this original tool call does not authorize publishing colleague text into that group. Reply privately or continue in the original group.')
  }
}


// A staged attachment can follow only its owned private request. The peer,
// exchange and original chat are host identities, never tool arguments.
export function privateReplyAttachmentTarget(rt, sessionId, source) {
  if (source?.kind !== 'bot' || source.role !== 'request' || source.audience === 'user'
      || source.roomId !== undefined || source.senderRoomId !== undefined) return
  const requestId = source.exchangeId, sender = source.senderSessionId
  const owner = rt.chatOwners.get(sessionId)
  if (!string(requestId) || !string(sender) || !owner || owner === sender || rt.groupOwners.has(sessionId)) return
  if (rt.readOnly?.() !== undefined || privateReplyCanceled(rt, requestId, sender, owner)) return
  const work = rt.state?.works?.[requestId]
  if (work?.from !== sender || work?.to !== owner || work.room !== undefined || work.fromRoom !== undefined) return
  const original = rt.exchangeOf(requestId, sender, owner)
  if (original?.role !== 'request' || original.from !== sender || original.to !== owner
      || original.audience === 'user' || original.roomId !== undefined) return
  const origin = work.peerOrigin
  const destination = source.senderChatSessionId
    ?? (origin?.ownerBotId === sender ? origin.sessionId : undefined)
    ?? work.privateReplyAttachments?.senderChatSessionId
  if (!destination || rt.chatOwners.get(destination) !== sender || rt.groupOwners.has(destination)) return
  return { work, requestId, owner, sender, destination }
}

export function stagedPrivateReplyAttachments(rt, sessionId, source) {
  const target = privateReplyAttachmentTarget(rt, sessionId, source)
  const entry = target?.work.privateReplyAttachments
  if (entry?.version !== 2 || entry.sessionId !== sessionId || entry.requestId !== target.requestId
      || entry.owner !== target.owner || entry.sender !== target.sender || entry.destination !== target.destination
      || !Array.isArray(entry.images) || entry.images.length === 0) return
  return entry
}

export function privateReplyStageSource(session, info, call) {
  let turn
  const matches = []
  for (const event of session.snapshotEvents()) {
    if (event.seq >= call.seq) break
    if (event.type === 'turn/start') turn = event.data.turn
    if (event.type === 'user/message' && event.data.source?.kind === 'bot'
        && event.data.source.role === 'request' && event.data.source.exchangeId === info.exchangeId
        && event.data.source.senderSessionId === info.senderSessionId && event.data.source.audience !== 'user'
        && event.data.source.roomId === undefined && event.data.source.senderRoomId === undefined) {
      matches.push({ originalInputId: event.data.id, originalSeq: event.seq, originTurn: turn })
    }
  }
  if (matches.length === 1 && Number.isSafeInteger(matches[0].originTurn)) return matches[0]
}

export const privateReplyActorFromStage = stage => ({ kind: 'bot', role: 'request',
  exchangeId: stage.requestId, senderSessionId: stage.sender,
  ...(stage.senderChatSessionId ? { senderChatSessionId: stage.senderChatSessionId } : {}) })

export const substantivePeerReply = body => typeof body === 'string' && body.trim() !== '' && body.trim() !== '[PASS]'
  && !invalidBackgroundReceipt(body) && !body.includes(INCOMPLETE_CALL) && writtenInvocation(body) < 0

function privateWorkForSession(rt, sessionId, workId) {
  const work = rt.state?.works?.[workId]
  if (typeof work?.to === 'string' && rt.chatOwners.get(sessionId) === work.to && rt.chatOf(work.to) === sessionId
      && !rt.groupOwners.has(sessionId) && !work.room && !work.fromRoom) return work
}

function privateWorkReceipt(rt, work, workId, receipt) {
  if (!isPrivateWorkReply(receipt) || receipt.work !== workId) return false
  const child = rt.exchangeOf(receipt.replyTo, work.to, receipt.senderSessionId)
  return child?.role === 'request' && child.from === work.to && child.to === receipt.senderSessionId
    && !child.roomId && !child.fromRoomId && child.audience !== 'user'
    && work.results.filter(result => result.id === receipt.replyTo && !result.abandoned).length === 1
}

// A returned child may take a separate turn after its result is durable and
// before its exact pending receipt has been claimed by the owning private seat.
export function privateChildReplyReady(rt, sessionId, source) {
  if (!isPrivateWorkReply(source) || !string(source.work) || rt.state.questions?.[sessionId] || rt.state.views?.[sessionId]) return false
  const work = privateWorkForSession(rt, sessionId, source.work)
  if (!work || work.open?.filter(id => id === source.replyTo).length !== 1
      || !privateWorkReceipt(rt, work, source.work, source)) return false
  const results = work.results.filter(row => row.id === source.replyTo)
  if (results.length !== 1 || results[0].failed === true || results[0].abandoned === true) return false
  const receipt = rt.exchangeOf(source.exchangeId, work.to, source.senderSessionId)
  return receipt?.role === 'reply' && receipt.from === source.senderSessionId && receipt.to === work.to
    && receipt.replyTo === source.replyTo && receipt.audience !== 'user' && !receipt.roomId && !receipt.fromRoomId
}

function samePrivateWorkReceipt(source, receipt, workId) {
  return isPrivateWorkReply(source) && source.work === workId && source.exchangeId === receipt.exchangeId
    && source.replyTo === receipt.replyTo && source.senderSessionId === receipt.senderSessionId
}

// Reading a private child receipt releases the input wait. It does not finish the
// receipt's work if that exact turn yielded to a durable same-work continuation.
export function privateWorkReceiptStillPending(rt, sessionId, workId, events) {
  const work = privateWorkForSession(rt, sessionId, workId)
  if (!work?.results?.length) return false

  const index = scheduleDirectRecoveryIndex(events, sessionId)
  const ends = new Map()
  let active
  for (const { type, data } of events) {
    if (type === 'turn/start') active = data.turn
    if (type === 'turn/end') {
      ends.set(data.turn, data.reason)
      if (active === data.turn) active = undefined
    }
  }
  const candidates = [...index.pending, ...(index.inputs.get(active) ?? [])]
  return candidates.some(message => {
    const next = message.source
    if (next?.kind !== 'dsbot-continuation' || next.version !== 1 || next.sessionId !== sessionId
        || next.lane !== 'work:' + workId || !Number.isSafeInteger(next.originTurn) || next.originTurn < 1
        || !Number.isSafeInteger(next.previousTurn) || next.previousTurn < next.originTurn) return false
    const previous = ends.get(next.previousTurn)
    if (previous?.kind !== 'yielded' || previous.continuationId !== message.id) return false

    const originals = (index.inputs.get(next.originTurn) ?? []).filter(input =>
      isPrivateWorkReply(input.source) && input.source.work === workId)
    if (originals.length !== 1) return false
    const receipt = originals[0].source
    const routed = next.routing?.info
    return samePrivateWorkReceipt(routed, receipt, workId) && privateWorkReceipt(rt, work, workId, receipt)
  })
}

function isPrivateWorkReply(source) {
  return source?.kind === 'bot' && source.role === 'reply' && source.audience !== 'user'
    && !source.roomId && !source.senderRoomId && !source.abandoned && !source.resumed && !source.retried
    && typeof source.exchangeId === 'string' && typeof source.replyTo === 'string' && typeof source.senderSessionId === 'string'
}

function latestPrivateWorkReview(events, stage, rt) {
  if (stage.native || !rt) return
  const { sessionId, requestId } = stage
  const work = rt.state?.works?.[requestId]
  if (!work?.open?.length && !work?.results?.length) return
  if (privateWorkForSession(rt, sessionId, requestId) !== work || work.open?.length
      || privateWorkReceiptStillPending(rt, sessionId, requestId, events)) return null

  const turns = new Map(), ends = new Map()
  let turn
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data.turn
    if (event.type === 'turn/end') {
      ends.set(event.data.turn, event.data.reason)
      if (turn === event.data.turn) turn = undefined
    }
    if (event.type !== 'user/message' || event.surfaceOp !== 'append' || turn <= stage.originTurn || turn === undefined) continue
    const source = event.data.source
    if (source?.kind === 'working-directory' || contextOnly(source)) continue
    const inputs = turns.get(turn) ?? []
    inputs.push(event.data)
    turns.set(turn, inputs)
  }

  const direct = new Map(), owners = new Map()
  let latest
  for (const [turn, inputs] of turns) {
    const proven = []
    for (const input of inputs) {
      const source = input.source
      if (privateWorkReceipt(rt, work, requestId, source)) {
        proven.push({ source, direct: true })
        continue
      }
      if (source?.kind !== 'dsbot-continuation' || source.version !== 1 || source.sessionId !== sessionId
          || source.lane !== 'work:' + requestId || source.previousTurn >= turn) continue
      const receipt = direct.get(source.originTurn)
      const previous = ends.get(source.previousTurn)
      if (receipt && owners.get(source.previousTurn) === receipt && previous?.kind === 'yielded'
          && previous.continuationId === input.id && samePrivateWorkReceipt(source.routing?.info, receipt, requestId)) {
        proven.push({ source: receipt, direct: false })
      }
    }
    if (!proven.length) continue
    // A real receipt in a mixed turn stops fallback to premature parent text.
    // Its mixed output cannot itself become the private assignment's final reply.
    latest = null
    if (inputs.length === 1 && proven.length === 1) {
      const [bound] = proven
      if (bound.direct) direct.set(turn, bound.source)
      owners.set(turn, bound.source)
      latest = turn
    }
  }
  return latest
}

export function stagedReplyTerminal(session, stage, terminalSeq, rt) {
  if (session.id !== stage.sessionId) return
  const events = session.snapshotEvents(), logicalTurns = new Set()
  const review = latestPrivateWorkReview(events, stage, rt)
  if (review === null) return
  let turn, final, terminal, original = false
  for (const event of events) {
    const d = event.data
    if (event.type === 'turn/start') turn = d.turn
    if (event.type === 'user/message') {
      const source = d.source, owns = s => s?.kind === 'bot' && s.role === 'request'
        && s.exchangeId === stage.requestId && s.senderSessionId === stage.sender && s.audience !== 'user'
        && s.roomId === undefined && s.senderRoomId === undefined
      if (event.seq === stage.originalSeq && d.id === stage.originalInputId && turn === stage.originTurn && owns(source)) {
        logicalTurns.add(turn)
        original = true
      } else if (source?.kind === 'dsbot-continuation' && source.version === 1 && source.sessionId === stage.sessionId
          && source.originTurn === stage.originTurn && logicalTurns.has(source.previousTurn)
          && source.lane === 'exchange:' + stage.requestId && owns(source.routing?.info)) logicalTurns.add(turn)
    }
    const eventTurn = d?.turn ?? turn
    if (review === undefined ? !logicalTurns.has(eventTurn) : eventTurn !== review) continue
    if (event.type === 'assistant/message' && (d.message?.source?.kind === 'model' || d.message?.source?.replayState?.dsbotNativeDelivery)
        && !d.message?.content?.some(block => block.type === 'tool-call')) final = event
    if (event.type === 'turn/end' && !['yielded', 'paused', 'steered'].includes(d.reason?.kind)) {
      if (terminal || d.reason?.kind !== 'completed') return
      terminal = event
    }
  }
  if (!original || !terminal || (terminalSeq !== undefined && terminalSeq !== terminal.seq) || !final
      || final.data.turn !== terminal.data.turn || final.seq >= terminal.seq) return
  const text = final.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
  if (!substantivePeerReply(text)) return
  return { seq: terminal.seq, finalSeq: final.seq, text,
    fingerprint: createHash('sha256').update(JSON.stringify(final.data.message)).digest('hex') }
}

export function privateReplyCanceled(rt, requestId, sender, owner) {
  return !!(rt.state?.abandonedWorks?.[requestId] || rt.state?.canceledDirectReplies?.[requestId]
    || (sender && owner && rt.exchangeOf?.('dsbot-canceled-' + requestId, sender, owner)))
}

export function stagedReplyCanceled(rt, session, stage, native) {
  if (privateReplyCanceled(rt, stage.requestId, stage.sender, stage.owner)) return true
  const knownNative = native ?? stage.native
  if (knownNative?.contextKey && rt.isNativeOriginalCanceled?.(session, knownNative.contextKey, stage.originTurn)) return true
  return session.snapshotEvents().some(event => {
    if (event.seq <= stage.originalSeq) return false
    const d = event.data
    if (event.type === 'plugin:ds-bot/native-peer-canceled') {
      return d?.localState === 'canceled' && d.original?.sessionId === stage.sessionId && d.original?.originalInputId === stage.originalInputId
        && d.original?.info?.exchangeId === stage.requestId && d.original.info.senderSessionId === stage.sender
    }
    return event.type === 'agent/inbox/spliced' && (d?.inserted ?? []).some(message =>
      canceledSources(message, stage.sessionId).some(info => info.exchangeId === stage.requestId && info.senderSessionId === stage.sender))
  })
}

const deferredPeerDispatch = 'plugin:ds-bot/native-deferred-peer-receipt'
const privatePeerReply = info => info?.kind === 'bot' && info.form === 'relay' && info.role === 'reply'
  && string(info.exchangeId) && string(info.replyTo) && string(info.senderSessionId)
  && info.roomId === undefined && info.senderRoomId === undefined && info.audience === undefined
  && !info.abandoned && !info.resumed && !info.retried && !info.work

// A shutdown may park the already-admitted peer result before the first native
// prompt. The continuation itself does not carry authority or new work.
export function unstartedPrivatePeerReceipt(rt, session, control, controlId, expectedDispatch) {
  const info = control?.routing?.info
  const turn = control?.originTurn
  if (!privatePeerReply(info) || control.kind !== 'dsbot-continuation' || control.version !== 1
      || control.sessionId !== session.id || control.previousTurn !== turn
      || !Number.isSafeInteger(turn) || turn < 1 || control.routing.originTurn !== turn
      || control.lane !== 'exchange:' + info.exchangeId || control.routing.peerReceiptQuiet !== true
      || control.nativeDelivery !== undefined || controlId !== 'dsbot-yield:' + session.id + ':' + turn) return
  const owner = rt.chatOwners.get(session.id)
  if (!string(owner) || rt.groupOwners.has(session.id) || owner === info.senderSessionId
      || !rt.botOf(info.senderSessionId) || rt.state.canceledDirectReplies?.[info.replyTo]
      || rt.exchangeOf('dsbot-canceled-' + info.replyTo, info.senderSessionId, owner)) return

  const events = session.snapshotEvents()
  if (events.length !== session.seq || events.some((event, i) => event.seq !== i)) return
  const dispatch = events.filter(event => event.type === deferredPeerDispatch && event.data?.exchangeId === info.exchangeId)
  if (expectedDispatch === undefined ? dispatch.length !== 0
      : dispatch.length !== 1 || JSON.stringify(dispatch[0].data) !== JSON.stringify(expectedDispatch)) return
  const start = events.findIndex(event => event.type === 'turn/start' && event.data.turn === turn)
  const end = events.findIndex(event => event.type === 'turn/end' && event.data.turn === turn)
  if (start < 0 || end <= start || events[end].data.reason?.kind !== 'yielded'
      || events[end].data.reason.continuationId !== controlId) return
  const body = events.slice(start + 1, end)
  if (body.some(event => ['assistant/message', 'assistant/attempt', 'tool/call', 'tool/result'].includes(event.type))) return
  const messages = body.filter(event => event.type === 'user/message' && !contextOnly(event.data.source))
  if (messages.length !== 1) return
  const claim = messages[0], source = claim.data.source
  if (!privatePeerReply(source) || source.exchangeId !== info.exchangeId || source.replyTo !== info.replyTo
      || source.senderSessionId !== info.senderSessionId || !string(claim.data.id)) return
  if (events.filter(event => event.type === 'user/message' && event.data.id === claim.data.id).length !== 1) return
  // A native worker can flush its own receipt before the host writes a tool or assistant event.
  // Preserve work recorded against this exact original input or its one continuation.
  const alreadyHandled = events.some(({ type, data }) =>
    (type === 'plugin:ds-bot/native-tool-outcome' || type === 'plugin:ds-bot/native-terminal-review' && data?.doNotReplay === true)
    && data?.sessionId === session.id && (data.originalInputId === claim.data.id || data.originalInputId === controlId))
  if (alreadyHandled) return
  const resumes = events.filter(event => event.type === 'user/message' && event.data.id === controlId)
  if (resumes.length !== 1 || resumes[0].seq <= end || resumes[0].data.source?.lane !== control.lane
      || resumes[0].data.source?.routing?.nativeContext !== control.routing.nativeContext
      || !unstartedResume(events, resumes[0])) return

  const delivered = rt.exchangeOf(info.exchangeId, info.senderSessionId, owner)
  const claimedText = textOfPeerInput(claim.data)
  if (delivered?.role !== 'reply' || delivered.from !== info.senderSessionId || delivered.to !== owner
      || delivered.replyTo !== info.replyTo || delivered.roomId !== undefined || delivered.audience !== undefined
      || !string(delivered.text)
      || (!claimedText.endsWith('\n' + delivered.text) && !stripLegacyUserReportFooter(claimedText).endsWith('\n' + delivered.text))) return
  const receipts = claim.data.content.filter(block => block.type === 'image' || block.type === 'file')
    .map(block => block.attachment?.attachmentId)
  const assets = [...(delivered.images ?? []), ...(delivered.files ?? [])].map(file => file.attachmentId)
  if (JSON.stringify(receipts) !== JSON.stringify(assets)) return

  return { owner, claimedSeq: claim.seq, inputId: claim.data.id, exchangeId: info.exchangeId,
    lane: control.lane, eventType: deferredPeerDispatch,
    original: { role: 'user', id: claim.data.id, source: structuredClone(source), content: structuredClone(claim.data.content) } }
}

function unstartedResume(events, claim) {
  const start = events.findLastIndex(event => event.seq < claim.seq && event.type === 'turn/start')
  if (start < 0) return false
  const turn = events[start].data.turn
  const end = events.find(event => event.seq > claim.seq && event.type === 'turn/end' && event.data.turn === turn)
  const body = events.slice(start + 1, end?.seq ?? events.length)
  if (body.some(event => ['assistant/message', 'tool/call', 'tool/result'].includes(event.type)
      || event.type === 'user/message' && event.seq !== claim.seq && !contextOnly(event.data.source))) return false
  const attempts = body.filter(event => event.type === 'assistant/attempt')
  if (end === undefined) return attempts.length === 0
  // The legacy mismatch occurred before selecting or prompting a native client.
  // Do not infer that other errors or interrupted attempts had no effects.
  const stream = attempts[0]?.data.stream
  return end.data.reason?.kind === 'error' && end.data.reason.error?.code === 'NATIVE_CONTEXT_MISMATCH'
    && attempts.length === 1 && Array.isArray(stream) && stream.length === 1
    && stream[0]?.type === 'chunk' && stream[0].chunk?.type === 'finish'
    && stream[0].chunk.reason?.kind === 'error'
    && stream[0].chunk.reason.failure?.code === 'NATIVE_CONTEXT_MISMATCH'
}

function textOfPeerInput(message) {
  return (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
}


// 只撤下被正式回执替代的旧版停止通知。不补发消息、补写投递位或变更业务状态。
export const stoppedPeerNotice = name => name + ' was stopped before it completed your message. Its partial output was retained and was not delivered as an answer.'

export function replacedStopReceipt(rt,session,record,book) {
  const { botId:owner, trigger:t }=record
  const from=t?.senderSessionId, request=t?.replyTo, old=t?.exchangeId
  if (!string(from) || from===owner || !string(request) || !string(old) ||
      t.role!=='reply' || t.work || t.abandoned || t.resumed || t.retried || t.deferred || t.audience || t.senderRoomId ||
      record.approval || record.roomId || !Number.isSafeInteger(record.turn) || !Number.isSafeInteger(record.startSeq) ||
      rt.chatOwners.get(session.id)!==owner || rt.chatOf(owner)!==session.id ||
      rt.groupOwners.has(session.id) || rt.taskOwners?.has(session.id) ||
      [owner,from].some(key=>!rt.botOf(key) || rt.isPrivate?.(key) || isProtectedBot(rt.botOf(key))) ||
      rt.state.canceledDirectReplies?.[request] || rt.state.stagedPrivateReplySettlements?.[request] ||
      rt.state.questions?.[session.id] || rt.state.views?.[session.id] || rt.state.works?.[request] ||
      Object.values(rt.state.works??{}).some(w=>w.parent===request||w.open?.includes(request))) return false
  const sender=rt.botOf(from).name
  const deliveries=book.filter(m=>m.event===undefined && m.replyTo===request)
  const [stop,reply]=deliveries
  if (deliveries.length!==2 || stop.id!==old || stop.text!==stoppedPeerNotice(sender) || stop.delivered ||
      !string(reply.id) || new Set([old,reply.id,request]).size!==3 || !substantivePeerReply(reply.text) ||
      deliveries.some(m=>m.from!==from || m.to!==owner || m.role!=='reply' || m.roomId || m.audience ||
        m.parentExchangeId || m.work || m.images?.length || m.files?.length || m.length || m.peerNotice) ||
      book.some(m=>m.id===old && m.event!==undefined)) return false
  const ask=rt.exchangeOf(request,owner,from)
  const delivered=rt.deliveredReplyOf(from,owner,request)
  const marks=book.filter(m=>m.event==='delivered' && m.id===reply.id)
  if (ask?.id!==request || ask.role!=='request' || ask.from!==owner || ask.to!==from || ask.roomId || ask.audience ||
      delivered?.id!==reply.id || delivered.text!==reply.text || marks.length!==1 || marks[0].sessionId!==session.id ||
      marks[0].failureRequestId || marks[0].work || book.indexOf(marks[0])<=book.indexOf(reply)) return false

  const events=session.snapshotEvents()
  if (events.length!==session.seq || events.some((e,i)=>e.seq!==i)) return false
  const belongs=s=>s?.exchangeId===old || s?.exchangeId===reply.id || s?.replyTo===request
  if (events.some(({type,data})=>(type==='user/message' || type.startsWith('plugin:ds-bot/')) &&
      (belongs(data?.source?.routing?.info) || belongs(data?.routing?.info) ||
       data?.lane==='exchange:'+old || data?.source?.lane==='exchange:'+old))) return false
  const inputs=events.filter(({type,data})=>type==='user/message' &&
    (data.source?.replyTo===request || data.source?.exchangeId===old || data.source?.exchangeId===reply.id))
  if (inputs.length!==2 || !inputs[0].data.id || !inputs[1].data.id || inputs[0].data.id===inputs[1].data.id) return false
  let prefix
  for (const [i,item] of inputs.entries()) {
    const source=item.data.source, entry=deliveries[i], block=item.data.content?.[0]
    if (!privatePeerReply(source) || source.exchangeId!==entry.id || source.senderSessionId!==from ||
        source.senderName!==sender || source.replyTo!==request || source.deferred || source.peerNotice ||
        source.parentExchangeId || item.data.content.length!==1 || block?.type!=='text' ||
        !string(block.text) || !block.text.endsWith('\n'+entry.text)) return false
    const heading=block.text.slice(0,-entry.text.length-1)
    if (i===0) prefix=heading
    if (heading!==prefix || !heading.startsWith('[Internal peer receipt from '+sender+' · ') ||
        /[\r\n]/.test(heading)) return false
    const start=events.findLast(e=>e.seq<item.seq && e.type==='turn/start')
    const end=events.find(e=>e.seq>item.seq && (e.type==='turn/start'||e.type==='turn/end'))
    if (!start || end?.type!=='turn/end' || start.data.turn!==end.data.turn) return false
    const span=events.slice(start.seq+1,end.seq)
    if (span.filter(e=>e.type==='user/message').length!==1) return false
    if (!i) {
      if (start.seq!==record.startSeq || start.data.turn!==record.turn ||
          end.data.reason?.kind!=='aborted' || end.data.reason.reason?.kind!=='disposed' ||
          span.some(e=>e.type==='tool/call'||e.type==='tool/result'||e.type==='assistant/message'||
            e.type.startsWith('plugin:')&&e.type!=='plugin:ds-bot/shutdown-drain')) return false
    } else {
      const final=span.findLast(e=>e.type==='assistant/message')?.data?.message
      const last=final?.content?.at(-1)
      if (start.data.turn<=record.turn || end.data.reason?.kind!=='completed' || final?.interrupted ||
          last?.type!=='text' || last.text?.trim()!=='[PASS]' ||
          final.content.slice(0,-1).some(b=>b.type!=='reasoning')) return false
    }
  }
  return true
}
