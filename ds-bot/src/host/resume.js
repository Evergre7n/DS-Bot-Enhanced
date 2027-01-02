// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Resume: Bot work that DeepSeek Harness dropped when it closed or restarted. DSH closes
// a turn it never finished as interrupted when the Session next opens, and a clean
// shutdown also cancels the messages still waiting in a Session's inbox; nothing would
// ever run either again, and whoever waited for them was not told. DS Bot notes each
// running Bot turn and each message it delivers until a turn takes it up, in
// inflight.json; what is still noted at the next start is picked up once.
//
// A turn that ends while DS Bot is not watching it (the plugin reloaded, DSH went on)
// is settled from the Session's durable log: an answer that was produced goes to the Bot
// that waits for it, and an outcome that cannot be read is said to be unknown. The
// request itself is never sent again there.
import { privateWorkReceiptStillPending, substantivePeerReply } from './peer-audience.js'
import { finalScheduleReason, inspectScheduleHistory, isScheduleInput, stoppedScheduleReason } from './schedule-lineage.js'
import { scheduleDirectRecoveryIndex, assessScheduleDirectRecovery, missingDirectReplyRequestId, promptContentIdentity } from './dsh-compat.js'
import { installPriorityGuard } from './main-priority.js'
import { onlyRetainedGates } from './board-intake.js'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HISTORY_PAGE, HISTORY_PAGES_MAX, HISTORY_TIMEOUT_MS, MESSAGE_INLINE_MAX, SOURCE_KIND, STEER_CUT } from './constants.js'
import { deliveryTarget, expireUnread, isSyntheticPeerFailure, pruneExpiredUnreadRequests, requestExpired } from './delivery.js'
import { answerSender, cutOffText, failureLine, standalonePeerReceiptSource, turnFailure } from './turns.js'
import { relayToolText, textOf } from './text.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'

// Long enough for DSH to finish opening its workspaces after a start.
export const RESUME_DELAY_MS = 1200
const RESUME_LOG_TIMEOUT_MS = HISTORY_TIMEOUT_MS
const RESUME_HISTORY_PAGES_MAX = Math.max(HISTORY_PAGES_MAX, 250)

export const resumeText = record => [
  'DeepSeek Harness restarted while you were working on this, so your last turn stopped before it finished.',
  record.approval ? `You were waiting for the user's approval to run ${record.approval.tool || 'a tool'}${record.approval.reason ? ` (${record.approval.reason})` : ''}; that request is gone, so ask again if you still need it.` : '',
  'Check what is already done (files, commands, messages) before you repeat anything, then finish the task and give your reply.',
].filter(Boolean).join(' ')

// The turns of a Session's durable log, each with the exchanges it took up, what it
// said and how it ended.
export function turnsOf(events) {
  const turns = []
  let current
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = { turn: event.data?.turn, took: [], messages: {}, texts: [], reason: undefined, end: undefined }
      turns.push(current)
      continue
    }
    if (current === undefined) continue
    if (event.type === 'step/start') {
      current.stepFrom = current.texts.length
      continue
    }
    if (event.type === 'user/message') {
      const incoming = event.data?.source
      const source = incoming?.kind === 'dsbot-continuation' && incoming.version === 1 ? incoming.routing?.info : incoming
      if (source?.exchangeId !== undefined) {
        current.took.push(source)
        // What the message held, for handing it back when its turn completed and no
        // deferred delivery made it: text, and the attachments it carried.
        if (incoming === source) current.messages[source.exchangeId] = { content: event.data?.content }
      }
      // A turn resumed across a part switch carries steered requests in source.joined
      // ({ info, text }[]) instead of separate user/message events.
      const joinedList = incoming?.kind === 'dsbot-continuation' && incoming.version === 1
        ? incoming.routing?.joined
        : source?.joined
      if (Array.isArray(joinedList)) {
        for (const item of joinedList) {
          const info = item?.info
          if (info?.exchangeId === undefined) continue
          current.took.push(info)
          if (current.messages[info.exchangeId] === undefined) {
            current.messages[info.exchangeId] = { text: typeof item.text === 'string' ? item.text : '' }
          }
        }
      }
      continue
    }
    if (event.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content)
      if (text !== '') current.texts.push(relayToolText(text))
      continue
    }
    if (event.type === 'turn/end') {
      current.reason = event.data?.reason
      current.end = event.seq
      current.terminalSeq = event.seq
    }
  }
  return turns
}

// The last turn that took up an exchange: what it said and how it ended. A turn cut
// by a user steer keeps going in the turn that starts right after it, so the reason
// that counts is the continuation's.
export function turnOf(events, exchangeId) {
  const turns = turnsOf(events)
  const steerCut = turn => turn?.reason?.kind === 'aborted'
    && turn.reason.reason?.kind === 'hook'
    && turn.reason.reason?.reason === STEER_CUT
  for (let at = turns.length - 1; at >= 0; at -= 1) {
    if (!turns[at].took.some(source => source.exchangeId === exchangeId)) continue
    let found = turns[at]
    let next = at + 1
    // A steer cut lands inside a step's model call, so the cut turn's last step left
    // an interrupted draft: texts before the last step/start stay, the rest is a
    // fragment the continuation replaces.
    const finished = turn => turn.texts.slice(0, turn.stepFrom ?? turn.texts.length)
    while (steerCut(found) && next < turns.length) {
      const follow = turns[next]
      const kept = finished(found)
      found = { ...follow, took: [...found.took, ...follow.took], messages: { ...found.messages, ...follow.messages }, texts: [...kept, ...follow.texts], stepFrom: kept.length + (follow.stepFrom ?? follow.texts.length) }
      next += 1
    }
    return steerCut(found) ? { ...found, texts: finished(found), reason: undefined } : found
  }
  return undefined
}

// Whether a Session already holds the answer to an exchange.
export function answeredIn(events, exchangeId) {
  return events.some(event => event.type === 'user/message' && event.data?.source?.replyTo === exchangeId)
}

// The trigger fields a resumed turn needs to answer the same sender.
const triggerOf = info => ({
  ...(info.parentExchangeId ? { parentExchangeId: info.parentExchangeId } : {}),
  ...(info.workAlert ? { workAlert: true } : {}),
  role: info.role,
  ...(info.exchangeId ? { exchangeId: info.exchangeId } : {}),
  ...(info.senderSessionId ? { senderSessionId: info.senderSessionId } : {}),
  ...(info.senderPart ? { senderPart: info.senderPart } : {}),
  ...(info.peerRequest === true ? { peerRequest: true, replyOptional: info.replyOptional === true, ...(info.senderChatSessionId ? { senderChatSessionId: info.senderChatSessionId } : {}) } : {}),
  ...(info.roomId ? { roomId: info.roomId } : {}),
  ...(info.work ? { work: info.work } : {}),
  ...(info.replyTo ? { replyTo: info.replyTo } : {}),
  ...(info.peerOrigin ? { peerOrigin: info.peerOrigin } : {}),
  ...(info.abandoned ? { abandoned: true } : {}),
  ...(info.retried ? { retried: true } : {}),
  ...(info.retryReason ? { retryReason: info.retryReason } : {}),
  ...(info.audience ? { audience: info.audience } : {}),
  ...(info.askedBy ? { askedBy: info.askedBy } : {}),
  ...(info.senderRoomId ? { senderRoomId: info.senderRoomId } : {}),
})

const NATIVE_HUMAN_DISPATCH = 'plugin:ds-bot/native-human-dispatch'

const identityHash = identity => identity?.version === 1
  && typeof identity.sha256 === 'string' && /^[0-9a-f]{64}$/.test(identity.sha256) ? identity.sha256 : undefined
const durableAttachment = part => (part?.type === 'image' || part?.type === 'file')
  && /^sha256:[0-9a-f]{64}$/.test(part.attachment?.attachmentId ?? '')

function humanClaim(event, readQueue) {
  const item = event?.data
  const source = item?.source
  const sha256 = identityHash(source?.promptIdentity)
  if (event?.type !== 'user/message' || item?.role !== 'user' || source?.kind !== 'user'
      || typeof item.id !== 'string' || typeof source.rpcId !== 'string' || !source.rpcId
      || !Number.isSafeInteger(event.seq) || !sha256 || !Array.isArray(item.content)) return
  const claim = { version: 1, id: item.id, rpcId: source.rpcId, seq: event.seq, sha256 }
  const durableContentSHA256 = promptContentIdentity(item.content).sha256
  if (!item.content.some(part => part?.type === 'image' || part?.type === 'file'))
    return durableContentSHA256 === sha256 ? claim : undefined
  if (!readQueue) return durableContentSHA256 === sha256 ? claim : undefined
  if (!item.content.every(part => part?.type === 'text' || durableAttachment(part))) return
  const clientIntentSHA256 = identityHash(source.clientIntentIdentity)
  if (source.clientIntentIdentity !== undefined && !clientIntentSHA256) return
  for (const entry of readQueue()) {
    if (entry.seq >= event.seq) break
    if (entry.type !== 'agent/inbox/spliced') continue
    const matching = entry.data?.inserted?.filter(msg =>
      msg?.id === item.id || (msg?.source?.kind === 'user' && msg.source.rpcId === source.rpcId)) ?? []
    if (!matching.length) continue
    const [queued] = matching
    if (matching.length !== 1 || queued.id !== item.id || queued.role !== item.role
        || queued.source?.kind !== source.kind || queued.source.rpcId !== source.rpcId
        || queued.source.audience !== source.audience
        || promptContentIdentity([queued.source.principal ?? null, queued.source.peerReplyIntent ?? null]).sha256
          !== promptContentIdentity([source.principal ?? null, source.peerReplyIntent ?? null]).sha256
        || identityHash(queued.source.promptIdentity) !== sha256
        || identityHash(queued.source.clientIntentIdentity) !== clientIntentSHA256
        || (queued.source.clientIntentIdentity === undefined) !== (source.clientIntentIdentity === undefined)
        || !Array.isArray(queued.content) || promptContentIdentity(queued.content).sha256 !== durableContentSHA256) return
    return { ...claim, durableContentSHA256 }
  }
}

function recoveryLineage(sessionId, record, segment, later) {
  const original = segment.find(event => event.type === 'user/message')?.data
  const root = original?.source?.kind === 'dsbot-continuation' ? original.source.originTurn
    : original?.source?.coldHumanRecovery?.originTurn ?? record.turn
  const linked = new Set([record.turn])
  const controlFor = (message, parent) => {
    const source = message?.source
    return message?.id === 'dsbot-yield:' + sessionId + ':' + parent
      && source?.kind === 'dsbot-continuation' && source.version === 1 && source.sessionId === sessionId
      && source.originTurn === root && source.previousTurn === parent
  }
  const stop = reason => reason?.kind === 'blocked'
    || (reason?.kind === 'aborted' && ['user', 'parent'].includes(reason.reason?.kind))
  let turn, stopped = false
  for (const event of later) {
    if (event.type === 'turn/start') turn = event.data?.turn
    if (event.type === 'user/message' && Number.isSafeInteger(turn)) {
      const source = event.data?.source, recovered = source?.coldHumanRecovery
      const sameHuman = original?.source?.kind === 'user' && source?.kind === 'user'
        && recovered?.version === 1 && recovered.sessionId === sessionId && recovered.originTurn === root
        && event.data.id === original.id && recovered.inputId === original.id
        && source.rpcId === original.source.rpcId && recovered.rpcId === source.rpcId
        && source.promptIdentity?.sha256 === original.source.promptIdentity?.sha256
      if (sameHuman || (linked.has(source?.previousTurn) && controlFor(event.data, source.previousTurn))) linked.add(turn)
    }
    if (event.type === 'turn/end' && linked.has(event.data?.turn) && stop(event.data.reason)) stopped = true
  }
  return { claimed: linked.size > 1, stopped, queued: item => controlFor(item, record.turn) }
}

const readNotes = (file) => {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const object = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
    // 读取时就跳过无法定位的队列项，避免一条空记录阻断其余席位的启动恢复。
    const queued = Object.fromEntries(Object.entries(object(parsed?.queued))
      .filter(([, list]) => Array.isArray(list))
      .map(([id, list]) => [id, list.filter(item => item?.args?.exchangeId !== undefined)]))
    return { turns: object(parsed?.turns), queued, scheduleReviews: object(parsed?.scheduleReviews), scheduleRecoveries: object(parsed?.scheduleRecoveries), recoveryTurns: Array.isArray(parsed?.recoveryTurns) ? parsed.recoveryTurns : [] }
  } catch {
    return { turns: {}, queued: {}, scheduleRecoveries: {}, recoveryTurns: [] }
  }
}

// 只从完整原始日志证明零外部动作的关机中断；缺证时绝不重发原件。
function interruptedSchedule(events, sessionId, authorizedIds, activeTurn, prepared) {
  if (authorizedIds && authorizedIds.size === 0) return { state: 'none' }
  if (events.length && events[0].seq !== 0) return { state: 'unknown', reason: 'missing-prefix' }
  const directIndex = prepared?.index ?? scheduleDirectRecoveryIndex(events, sessionId)
  const lineage = prepared?.lineage ?? inspectScheduleHistory(events, sessionId, directIndex)
  const turns = []; let current
  for (const e of events) {
    if (e.type === 'turn/start') { current = { turn: e.data.turn, events: [] }; turns.push(current) }
    if (current) current.events.push(e)
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]
    const input = t.events.find(e => e.type === 'user/message' && isScheduleInput(e.data, sessionId) &&
      (!authorizedIds || authorizedIds.has(e.data.id) || authorizedIds.has(lineage.claims.get(e.data.id)?.root)))
    if (!input) continue
    if (t.turn === activeTurn && !t.events.some(e => e.type === 'turn/end')) continue
    const root = lineage.claims.get(input.data.id)?.root
    if (authorizedIds && !authorizedIds.has(input.data.id) && !authorizedIds.has(root)) continue
    if (!root) return { state: 'unknown', reason: 'schedule-origin-unverified', turn: t.turn }
    if (lineage.failed?.has(root)) return { state: 'review', turn: t.turn, originMessageId: root }
    if (lineage.held.has(root)) return { state: 'unknown', reason: 'pending-or-ambiguous-continuation', turn: t.turn }
    if (lineage.settled.has(input.data.id) || lineage.roots.get(root)?.followed.has(t.turn)) continue
    const source = input.data.source, end = t.events.find(e => e.type === 'turn/end'), reason = end?.data.reason
    const cid = `dsbot-yield:${sessionId}:${t.turn}`
    const existing = events.some(e => (e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.id === cid)) || (e.type === 'user/message' && e.data.id === cid))
    if (existing) { if (authorizedIds) continue; return { state: 'already-handled', turn: t.turn } }
    if (finalScheduleReason(reason)) {
      if (authorizedIds) continue
      return { state: 'terminal', turn: t.turn }
    }
    if (reason && !['interrupted', 'yielded'].includes(reason.kind) && !(reason.kind === 'aborted' && reason.reason?.kind === 'disposed')) {
      return { state: 'unknown', reason: 'unclassified-turn-end', turn: t.turn }
    }
    if (turns.slice(i + 1).some(x => x.events.some(e => e.type === 'turn/end' && (e.data.reason?.kind === 'blocked' || (e.data.reason?.kind === 'aborted' && ['user', 'parent'].includes(e.data.reason.reason?.kind)))))) return { state: 'stopped', turn: t.turn }
    if (events.filter(e => e.type === 'user/message' && e.data.id === input.data.id).length !== 1) return { state: 'unknown', reason: 'duplicate-origin', turn: t.turn }
    const originals = t.events.filter(e => e.type === 'user/message' &&
      ['user','user-question-reply','schedule','bot','dsbot-continuation','tool-jobs','repeat-tool-reminder'].includes(e.data?.source?.kind))
    if (originals.length !== 1) return { state: 'unknown', reason: 'multiple-originals', turn: t.turn, originMessageId: input.data.id }
    const directRecovery = assessScheduleDirectRecovery(directIndex, input.data)
    if (directRecovery.blocked) return { state: directRecovery.state === 'explicitly-retired' ? 'stopped' : 'unknown', reason: 'direct-' + directRecovery.state, turn: t.turn, originMessageId: directRecovery.originalMessageIds[0] ?? input.data.id, directEvidence: directRecovery }
    const stableOriginMessageId = directRecovery.originalMessageIds.length === 1 ? directRecovery.originalMessageIds[0] : (source.scheduleRecovery?.originMessageId ?? input.data.id)
    const origin = source.originTurn ?? source.routing?.originTurn ?? t.turn
    const historyTurns = new Set([...(source.history?.resumedTurns ?? []), t.turn, origin])
    const segments = turns.filter(x => historyTurns.has(x.turn))
    const calls = segments.flatMap(x => x.events.filter(e => e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start'))
    const hasOutput = segments.some(x => x.events.some(e => e.type === 'assistant/message' && JSON.stringify(e.data.message?.content ?? []).includes('text')))
    if (calls.length || hasOutput) return { state: 'unknown', reason: 'prior-output-or-tool-effects', turn: t.turn, originMessageId: input.data.id }
    const last = t.events.filter(e => e.type !== 'turn/end' && e.type !== 'session/end-seed').at(-1)
    const routing = { ...source.routing, originTurn: origin, patrolQuiet: source.routing?.patrolQuiet ?? source.kind === 'schedule', opened: true, joined: [], later: [], texts: [], shown: 0, answers: false, toolCount: 0 }
    return { state: 'recoverable', turn: t.turn, inputMessageId: input.data.id, originMessageId: stableOriginMessageId, message: { id: cid, role: 'user', source: { kind: 'dsbot-continuation', version: 1, sessionId, originTurn: origin, previousTurn: t.turn, sourceClass: 'schedule', lane: source.lane ?? 'public', routing, history: { prefixEndSeq: source.history?.prefixEndSeq ?? last.seq, resumedTurns: [...(source.history?.resumedTurns ?? []), t.turn] }, scheduleRecovery: { version: 1, originMessageId: stableOriginMessageId, previousInputMessageId: input.data.id } }, content: [{ type: 'text', text: `Resume the interrupted scheduled task from turn ${t.turn}. No external action or assistant output was recorded. Continue only this original occurrence; preserve its audience and do not create or resend a scheduled request.` }] } }
  }
  return { state: 'none' }
}

function settledDirectRecord(events, sessionId, record, requestId) {
  if (events[0]?.seq !== 0 || !Number.isSafeInteger(record.turn) ||
      !Number.isSafeInteger(record.startSeq) || record.trigger !== undefined || record.approval !== undefined ||
      record.scheduleOrigin !== undefined || record.scheduleInputId !== undefined) return false
  const starts = events.filter(event => event.type === 'turn/start' &&
    (event.seq === record.startSeq || event.data?.turn === record.turn))
  const [start] = starts
  if (starts.length !== 1 || start.seq !== record.startSeq || start.data?.turn !== record.turn ||
      start.time !== record.since) return false
  const next = events.find(event => event.type === 'turn/start' && event.seq > start.seq)
  const segment = events.filter(event => event.seq > start.seq && (!next || event.seq < next.seq))
  const inputs = segment.filter(event => event.type === 'user/message')
  const ends = segment.filter(event => event.type === 'turn/end')
  if (inputs.length !== 1 || ends.length !== 1 || ends[0].data?.turn !== record.turn) return false
  const { id, source } = inputs[0].data ?? {}
  const rpcId = source?.rpcId
  if (source?.kind !== 'user' || typeof id !== 'string' || !id || typeof rpcId !== 'string' || !rpcId) return false
  const linked = cp => cp?.originTurn === record.turn ||
    (Array.isArray(cp?.originalInputIds) && cp.originalInputIds.includes(id)) ||
    (Array.isArray(cp?.originalRpcIds) && cp.originalRpcIds.includes(rpcId))
  if (events.some(event => event.type === 'plugin:ds-bot/direct-checkpoint' && linked(event.data) &&
    (event.data.version !== 1 || event.data.sessionId !== sessionId ||
      typeof event.data.id !== 'string' || !event.data.id))) return false
  const index = scheduleDirectRecoveryIndex(events, sessionId)
  const checkpoints = [...index.checkpoints.values()].filter(linked)
  if (checkpoints.length === 0 || checkpoints.some(cp => cp.originTurn !== record.turn || cp.bucket !== 'human' ||
      !Number.isSafeInteger(cp.originStep) || cp.originStep < 1 ||
      !Array.isArray(cp.originalInputIds) || cp.originalInputIds.length !== 1 || cp.originalInputIds[0] !== id ||
      !Array.isArray(cp.originalRpcIds) || cp.originalRpcIds.length !== 1 || cp.originalRpcIds[0] !== rpcId)) return false
  const ids = new Set(checkpoints.map(cp => cp.id))
  const associated = message => message?.id === id || message?.source?.rpcId === rpcId ||
    (message?.source?.sessionId === sessionId && (
      ids.has(message.source.directRequest?.id) || ids.has(message.source.completedDirectStep?.requestId) ||
      message.source.originTurn === record.turn || message.source.previousTurn === record.turn ||
      message.source.routing?.originTurn === record.turn))
  if (index.pending.some(associated) || events.some(event =>
    event.seq > ends[0].seq && event.type === 'user/message' && associated(event.data))) return false

  const end = ends[0]
  const reason = end.data.reason
  if (requestId === undefined && checkpoints.length === 1 && reason?.kind === 'error' &&
      reason.error?.code === 'DIRECT_VISIBLE_REPLY_MISSING' && reason.error.requestId === rpcId &&
      missingDirectReplyRequestId(segment.filter(event => event.seq < end.seq), sessionId, record.turn) === rpcId) return true
  const disposed = reason?.kind === 'interrupted' ||
    (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')
  let closed = false
  for (const cp of checkpoints) {
    if (cp.state === 'settled' && cp.submission === 'assistant-committed' && cp.tools === 'settled') continue
    if (cp.state === 'cancelled' && disposed && cp.cancellation?.kind === 'user' &&
        typeof cp.recoveryControlId === 'string' && cp.recoveryControlId === cp.cancelledControlId) {
      const latest = events.findLast(event => event.type === 'plugin:ds-bot/direct-checkpoint' && event.data === cp)
      const predecessor = events.findLast(event => event.type === 'plugin:ds-bot/direct-checkpoint' &&
        event.seq < latest.seq && event.data?.sessionId === sessionId && event.data.id === cp.id)
      const held = predecessor?.data
      if (predecessor?.seq > end.seq && held?.state === 'recovered-held' && held.originTurn === record.turn &&
          held.originStep === cp.originStep && held.recoveryControlId === cp.cancelledControlId &&
          held.originalInputIds?.length === 1 && held.originalInputIds[0] === id &&
          held.originalRpcIds?.length === 1 && held.originalRpcIds[0] === rpcId) {
        if (!requestId || cp.id === requestId) closed = true
        continue
      }
    }
    const proof = cp.terminalAttempt
    if (cp.state === 'retired' && cp.evidence === 'terminal-provider-attempt' &&
        reason?.kind === 'error' && ['TIMEOUT', 'TRANSPORT'].includes(reason.error?.code) &&
        proof?.turnEndSeq === end.seq && proof.code === reason.error.code &&
        proof.turn === record.turn && proof.step === cp.originStep &&
        segment.some(event => event.seq === proof.attemptSeq && event.type === 'plugin:ds-bot/direct-checkpoint' &&
          event.data?.state === 'attempting' && event.data.sessionId === sessionId && event.data.id === cp.id)) {
      if (!requestId || cp.id === requestId) closed = true
      continue
    }
    return false
  }
  if (closed) return true
  if (requestId !== undefined || reason?.kind !== 'completed') return false
  const calls = new Set()
  for (const event of segment) {
    if (event.type === 'tool/call') {
      const callId = event.data?.callId
      if (typeof callId !== 'string' || !callId || calls.has(callId)) return false
      calls.add(callId)
    }
    if (event.type === 'tool/result') {
      if (event.data?.error?.code === 'TOOL_OUTCOME_UNKNOWN' ||
          event.data?.error?.name === 'ToolOutcomeUnknownError' ||
          event.data?.meta?.dsbotEffectRecovery?.kind === 'effect-unconfirmed' ||
          !calls.delete(event.data?.message?.toolCallId ?? event.data?.callId)) return false
    }
  }
  return calls.size === 0
}

function closedMissingReplyNote(events, sessionId, args) {
  if (args?.role !== 'resume' || args.resumed !== true || args.sessionId !== sessionId ||
      args.text !== resumeText({}) ||
      Object.keys(args).some(key => !['toId', 'sessionId', 'exchangeId', 'role', 'resumed', 'text'].includes(key))) return false
  const prefix = 'resume:' + sessionId + ':'
  const turn = typeof args.exchangeId === 'string' && args.exchangeId.startsWith(prefix)
    ? Number(args.exchangeId.slice(prefix.length)) : undefined
  if (!Number.isSafeInteger(turn) || turn < 1 || args.exchangeId !== prefix + turn) return false
  const start = events.find(event => event.type === 'turn/start' && event.data.turn === turn)
  if (!start || !events.some(event => event.type === 'turn/end' && event.data.turn === turn &&
      event.data.reason?.error?.code === 'DIRECT_VISIBLE_REPLY_MISSING')) return false
  return settledDirectRecord(events, sessionId, { turn, startSeq: start.seq, since: start.time })
}

// 仅由本桌面实例的托盘 IPC 授权。准备期间保持普通模型与工具调用开放。
// 阻塞的是下一回合的领取，不向引擎广播 shutdown，也不提前消耗关机预算。
function installQuietExit({ channel, ctx, rt, snapshot, flushNotes, retainedOnly, intervalMs = 500, retryMs = 2000, saveWarnMs = 30000 }) {
  const key = Symbol.for('ds-bot.quiet-exit.v1')
  let attempt
  const notify = (id, state, progress) => {
    if (!channel.connected) return
    try { channel.send({ type: 'ds-bot:quiet-state', id, state, at: Date.now(), ...progress }, () => {}) } catch { /* 断线由宿主退出流程接管 */ }
  }
  const current = a => a === attempt && globalThis[key] === a
  const progress = (a, state, reason, remaining, blockers) => {
    if (a.status?.state === state && a.status.reason === reason && a.status.remaining === remaining) return
    a.status = { state, reason, remaining }
    if ((state === 'waiting' || state === 'blocked') && Array.isArray(blockers) && blockers.length > 0 && typeof rt.botOf === 'function') {
      const names = blockers.slice(0, 6).map(id => {
        const botId = rt.selfOf?.(id)
        return rt.botOf?.(botId)?.name || id
      })
      console.info(`ds-bot: quiet-exit ${state} (${reason}, remaining=${remaining}): ${names.join(', ')}${blockers.length > 6 ? '…' : ''}`)
    }
    notify(a.id, state, { remaining, reason })
  }
  const humanWaiting = agent => [agent.inbox?.nextTurn, agent.inbox?.nextStep].some(queue =>
    queue?.some(item => item?.source?.kind === 'user' || item?.source?.kind === 'user-question-reply'))
  const release = (a, reason, reopen = true, detail) => {
    if (!current(a)) return
    clearTimeout(a.timer)
    clearTimeout(a.saveWarning)
    delete globalThis[key]
    attempt = undefined
    if (reopen) {
      for (const [agent, retry] of a.deferred) {
        try {
          if (ctx.get('agents').get(agent.id) !== agent || agent.shutdownState) continue
          const preserveFailed = retry || a.failedSessions.has(agent.session?.id)
          if (preserveFailed ? agent.inbox.hasRunnablePending : agent.inbox.hasPending && !retainedOnly?.(agent.inbox)) {
            agent.wakeDriver(false, preserveFailed)
          }
        } catch { rt.warn('ds-bot: deferred wake failed at maintenance cancellation') }
      }
    }
    notify(a.id, reason, detail ? { reason: detail } : undefined)
  }
  // 只排除请求开始时已结段且没有在办义务的历史。当前会话、活动任务和群优先。
  const historical = id => rt.pastOwners?.has(id) === true &&
    rt.isBotSession?.(id) === false && rt.roomOwners?.has(id) === false
  function needsDrain(a, s, id, inbox) {
    const history = a.history.has(id) && historical(id) && !rt.state.questions?.[id] &&
      !rt.state.views?.[id] && s.retained?.(id) === false
    const blocks = ({ source } = {}) => {
      if (source?.kind !== 'dsbot-continuation') return false
      if (!history || source.version !== 1 || source.sessionId !== id || source.directRequest || source.approval) return true
      const open = info => [info?.work, info?.exchangeId, info?.replyTo].some(key => key && rt.state.works?.[key]?.open)
      return open(source) || open(source.routing?.info) ||
        [source.routing?.joined, source.routing?.later].some(rows => rows?.some(row => open(row.info)))
    }
    return inbox.nextTurn.some(blocks) || inbox.nextStep.some(blocks)
  }
  function inspect(a) {
    if (rt.readOnly() !== undefined) return { state: 'blocked', reason: 'readonly', remaining: 0 }
    const s = snapshot()
    const active = Object.entries(s.turns)
    const remaining = new Set([...active.map(([id]) => id), ...s.sending, ...a.failedSessions])
    const status = (state, reason) => ({ state, reason, remaining: remaining.size, blockers: [...remaining] })
    if (!s.ready) return status('waiting', 'startup')
    const agents = ctx.get('agents').list()
    // 用户输入优先。活跃回合直接收进下一步时可能没有触发 defer。
    if (agents.some(humanWaiting)) return { userInput: true }
    let unavailable = false, continuation = false, direct = false
    for (const agent of agents) {
      const id = agent.session?.id ?? agent.id
      if (!agent.quietExitCapable || agent.shutdownState || !agent.session?.id || !(agent.directRequests instanceof Map)) {
        unavailable = true
        remaining.add(id)
        continue
      }
      if (agent.directRequests.size) direct = true
      if (agent.phase?.kind !== 'idle' || agent.legacyNoticeArchival || agent.directRequests.size) remaining.add(id)
      // 历史原件仍参与两轮保存。开始收尾后再次活动的会话不再享有历史豁免。
      if (remaining.has(id) || !historical(id)) a.history.delete(id)
      if (needsDrain(a, s, id, agent.inbox)) {
        continuation = true
        remaining.add(id)
      }
    }
    if (a.failedSessions.size) return status('blocked', 'turn-not-completed')
    // 已发布的 DSH 补丁也用 failed 标记未确认关闭的日志写句柄。
    if (a.failed) return status('blocked', 'check-failed')
    if (active.some(([, row]) => row?.approval)) return status('blocked', 'approval')
    if (continuation) return status('blocked', 'continuation')
    if (direct) return status('blocked', 'direct-request')
    if (unavailable) return status('blocked', 'agent-unavailable')
    if (remaining.size || globalThis[Symbol.for('ds-bot.agent-setup.v1')] > 0) return status('waiting', 'active')
    const nativeBusy = rt.quietNativeBusy?.()
    if (nativeBusy !== false) return status(nativeBusy === true ? 'waiting' : 'blocked', nativeBusy === true ? 'native' : 'check-failed')
    return { agents, sessions: agents.map(agent => agent.session), generation: s.generation, revision: rt.state.revision,
      boardRevision: rt.board?.sequence?.() }
  }
  function same(before, after) {
    return !!after.agents && before.generation === after.generation && before.revision === after.revision &&
      before.boardRevision === after.boardRevision &&
      before.agents.length === after.agents.length &&
      before.agents.every((agent, i) => agent === after.agents[i] && before.sessions[i] === after.sessions[i])
  }
  async function check(a) {
    if (!current(a) || !channel.connected) return
    let reason = 'check-failed', delay = intervalMs
    try {
      const before = inspect(a)
      if (before.userInput) return release(a, 'cancelled', true, 'user-input')
      if (!before.agents) {
        progress(a, before.state, before.reason, before.remaining, before.blockers)
        a.stable = undefined
        a.saveFailed = false
        return
      }
      if (!a.saveFailed) progress(a, 'saving', 'persistence', 0)
      a.saveWarning = setTimeout(() => progress(a, 'blocked', reason, 0), saveWarnMs)
      reason = 'session-save'
      for (const session of before.sessions) {
        if (!current(a) || !channel.connected) return
        if (await ctx.sessions.flush(session) !== true) throw new Error('Session write was not confirmed')
      }
      if (!current(a) || !channel.connected) return
      reason = 'queue-save'
      await flushNotes()
      if (!current(a) || !channel.connected) return
      const wasStable = a.stable && same(a.stable, before)
      reason = 'state-save'
      // 消息本身已保存不等于任务卡已收尾，连续两次观察都需包含看板。
      if (rt.board?.settled) {
        await rt.board.settled(true)
        if (!current(a) || !channel.connected) return
      }
      await rt.save({ required: true })
      if (!current(a) || !channel.connected) return
      reason = 'check-failed'
      const after = inspect(a)
      if (after.userInput) return release(a, 'cancelled', true, 'user-input')
      a.saveFailed = false
      // store.save 成功时本身会推进一代。额外变化说明中途还有写入。
      if (same({ ...before, revision: before.revision + 1 }, after)) {
        if (wasStable) {
          a.sealed = true
          notify(a.id, 'ready')
          return
        }
        a.stable = after
      } else {
        a.stable = undefined
      }
      if (after.agents) progress(a, 'saving', 'persistence', 0)
      else progress(a, after.state, after.reason, after.remaining, after.blockers)
    } catch {
      if (!current(a) || !channel.connected) return
      a.stable = undefined
      a.saveFailed = true
      progress(a, 'blocked', reason, 0)
      delay = retryMs
    } finally {
      clearTimeout(a.saveWarning)
      if (current(a) && channel.connected && !a.sealed) a.timer = setTimeout(() => void check(a), delay)
    }
  }
  const receive = m => {
    if (m?.type !== 'ds-bot:quiet-exit' || typeof m.id !== 'string' || !/^[a-f0-9-]{36}$/.test(m.id)) return
    if (m.action === 'cancel') {
      if (attempt?.id === m.id) release(attempt, 'cancelled')
      else notify(m.id, 'cancelled')
      return
    }
    if (m.action !== 'prepare' || attempt?.id === m.id || !channel.connected) return
    if (globalThis[key]) { notify(m.id, 'busy'); return }
    const history = new Set(Array.from(rt.pastOwners?.keys() ?? []).filter(historical))
    const a = { id: m.id, history, deferred: new Map(), failedSessions: new Set(), failed: false,
      defer(agent, retry) {
        // 失败过的原件仅在真正有新唤醒时才允许按正常规则重试。
        this.deferred.set(agent, (this.deferred.get(agent) ?? true) && retry)
        // 避免在驱动调用栈内重入。已封存、已取消或已断线的实例均不得重新唤醒。
        if (!this.sealed && humanWaiting(agent)) queueMicrotask(() => {
          if (current(this) && !this.sealed && channel.connected && humanWaiting(agent)) {
            release(this, 'cancelled', true, 'user-input')
          }
        })
      } }
    globalThis[key] = attempt = a
    void check(a)
  }
  const disconnected = () => { if (attempt) release(attempt, 'disposed', false) }
  channel.on('message', receive)
  channel.on('disconnect', disconnected)
  return () => {
    channel.off('message', receive)
    channel.off('disconnect', disconnected)
    disconnected()
  }
}

export function install(rt) {
  const { ctx, home, state } = rt
  const file = join(home, 'inflight.json')

  // What the last run left; read before this run notes anything.
  let interrupted = readNotes(file)
  // 原运行记录在得到终态或持久交接证明前独立保留；同会话的新真人回合不能覆盖它。
  // recoveryTurns 同时保留跨第二次退出的旧义务，原 record/trigger 不改写。
  const pendingRecoveryTurns = new Map()
  const unknownRecoveryTurns = []
  for (const row of [...(interrupted.recoveryTurns ?? []), ...Object.entries(interrupted.turns).map(([sessionId, record]) => ({ sessionId, record }))]) {
    if (typeof row?.sessionId !== 'string' || !row.sessionId || !row.record || typeof row.record !== 'object' || Array.isArray(row.record)) {
      unknownRecoveryTurns.push(row)
      continue
    }
    pendingRecoveryTurns.set(JSON.stringify([row.sessionId, row.record]), row)
  }
  rt.board?.store?.noteInterrupted?.(pendingRecoveryTurns.values())
  const scheduleRecoveries = interrupted.scheduleRecoveries ?? {}
  const scheduleReviews = interrupted.scheduleReviews ?? {}
  let confirmedInterrupted = {}
  try {
    const migration = JSON.parse(readFileSync(join(home, 'schedule-recovery-once-v1.json'), 'utf8'))
    if (migration.version === 1 && migration.sessions && typeof migration.sessions === 'object') {
      for (const [id, ids] of Object.entries(migration.sessions)) if (Array.isArray(ids) && ids.every(x => typeof x === 'string')) confirmedInterrupted[id] = ids
    }
  } catch (error) { if (error.code !== 'ENOENT') rt.warn('ds-bot: invalid schedule recovery migration: %s', error) }
  const recoveryIds = id => new Set([...(confirmedInterrupted[id] ?? []), ...Object.keys(scheduleRecoveries[id] ?? {})])

  /** @type {Record<string, {botId:string, roomId?:string, since:number, trigger?:any, approval?:{tool:string, reason:string}, resumed?:boolean}>} */
  let turns = {}
  // A new delivery can persist before recovery runs; it must keep the old queue.
  /** @type {Record<string, {at:number, args:any}[]>} deliveries no turn has taken up, by Session */
  let queued = interrupted.queued
  let writing = Promise.resolve()
  let stopped = false
  let latest
  let due = false
  let retryTimer
  let quietVersion = 0, writeOK = true, quietSaving = false
  const persist = () => {
    // Only the host that saves the team runs its work again.
    if (stopped || rt.readOnly() !== undefined) return
    if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
    if (globalThis[Symbol.for('ds-bot.quiet-exit.v1')] && !quietSaving) quietVersion++
    latest = JSON.stringify({ turns, queued, scheduleRecoveries, ...(Object.keys(scheduleReviews).length ? { scheduleReviews } : {}), recoveryTurns: [...pendingRecoveryTurns.values(), ...unknownRecoveryTurns] })
    // One write waits at a time and takes the latest notes, so a busy round does not
    // write the file once per change.
    if (due) return
    due = true
    // 在同目录发布完整快照。退出时即使临时文件只写了一半，上一版仍能恢复。
    writing = writing.then(async () => {
      due = false
      const snapshot = latest
      await mkdir(home, { recursive: true })
      const pending = file + '.pending'
      await writeFile(pending, snapshot, { encoding: 'utf8', mode: 0o600 })
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(pending, file)
          writeOK = true
          break
        } catch (error) {
          if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt === 6) throw error
          await new Promise(resolve => setTimeout(resolve, Math.min(400, 25 * (2 ** attempt))))
        }
      }
    }).catch(error => {
      writeOK = false
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error?.code) && !stopped && retryTimer === undefined) {
        retryTimer = setTimeout(() => { retryTimer = undefined; persist() }, 600)
        retryTimer.unref?.()
      }
      rt.warn('ds-bot: noting running turns failed: %s', error)
    })
  }
  const update = (id, change) => {
    const next = change(turns[id])
    if (next === turns[id]) return
    turns = { ...turns }
    if (next === undefined) delete turns[id]
    else turns[id] = next
    persist()
  }
  const forgetQueued = (exchangeId) => {
    if (!exchangeId) return
    let changed = false
    const next = {}
    for (const [sessionId, list] of Object.entries(queued)) {
      if (!Array.isArray(list)) continue
      const rest = list.filter(item => item?.args?.exchangeId !== exchangeId)
      if (rest.length !== list.length) changed = true
      if (rest.length > 0) next[sessionId] = rest
    }
    if (changed) {
      queued = next
      persist()
    }
  }

  const deliver = rt.deliver
  // Deliveries on their way right now, by Session and exchangeId. A deferred delivery is
  // one request handed back for a turn of its own; the normal path and a restart
  // recovery can both reach it, and the later caller waits for the one already going.
  // A failed delivery leaves the note (the next start sends it again) but not this
  // entry, so a retry in this run really sends it.
  const sending = new Map()
  const inProgressDeliveries = new Map()
  rt.deliver = async (args) => {
    const noted = { ...args, exchangeId: args.exchangeId ?? randomUUID() }
    const sessionId = noted.sessionId ?? rt.chatOf(noted.toId)
    // 只在宿主恢复队列保存线程归属，私聊正文和模型输入均不需要这份元数据。
    const destination = deliveryTarget(rt, sessionId, noted)
    if (destination) noted.recipientThread = destination.key
    // 配额重试由原阻塞记录驱动。不能把临时触发器另存为重启后可无条件执行的普通消息。
    // 跟踪至写入返回，保证退出和其他派单仍能看见这次在途操作。
    if (typeof noted.admitQuotaRetry === 'function' && noted.role === 'continue' && !noted.fromId) {
      inProgressDeliveries.set(noted.admitQuotaRetry, sessionId)
      try { return await deliver(noted) }
      finally { inProgressDeliveries.delete(noted.admitQuotaRetry) }
    }
    const repeat = noted.deferred === true && noted.resent !== true
    const key = `${sessionId}\u0000${noted.exchangeId}`
    if (repeat) {
      const running = sending.get(key)
      if (running !== undefined) return running
    }
    // Noted before it is sent: a turn may take it up before the send returns. Notes
    // are kept whole; nothing waits out a delivery silently. A retry replaces its own
    // note instead of stacking a second one, including across historical segment buckets.
    const nextQueued = {}
    for (const [bucketId, list] of Object.entries(queued)) {
      if (bucketId === sessionId) continue
      const filtered = list.filter(item => item.args?.exchangeId !== noted.exchangeId)
      if (filtered.length > 0) nextQueued[bucketId] = filtered
    }
    const waiting = queued[sessionId] ?? []
    const at = waiting.findIndex(item => item.args?.exchangeId === noted.exchangeId)
    const note = { at: Date.now(), args: noted }
    nextQueued[sessionId] = at === -1 ? [...waiting, note] : waiting.with(at, note)
    queued = nextQueued
    persist()
    const run = (async () => {
      try {
        return await deliver(noted)
      } catch (error) {
        // A delivery that never reached the inbox stays noted: the next start sends
        // it again. One whose Bot is gone or whose private receipt payload is permanently
        // unrecoverable is dropped so it cannot loop across restarts.
        if (rt.botOf(noted.toId) === undefined || error?.code === 'PEER_RECEIPT_PAYLOAD_UNVERIFIED'
            || error?.code === 'BOARD_DELIVERY_REFUSED' || error?.code === 'WORK_REVIEW_STALE' || noted.boardCommand === true) {
          forgetQueued(noted.exchangeId)
        }
        throw error
      }
    })()
    inProgressDeliveries.set(run, sessionId)
    if (repeat) sending.set(key, run)
    const done = () => {
      inProgressDeliveries.delete(run)
      if (sending.get(key) === run) sending.delete(key)
    }
    run.then(done, done)
    return run
  }

  const recordsOf = id => [...pendingRecoveryTurns].filter(([, row]) => row.sessionId === id)
  function retireSettledDirectRecovery(id, events, requestId) {
    if (stopped || rt.readOnly() !== undefined) return
    const liveAgent = ctx.get('agents')?.get(id)
    const liveEvents = liveAgent?.session?.snapshotEvents()
    let changed = false
    for (const [key, { record }] of recordsOf(id)) {
      if (!settledDirectRecord(events, id, record, requestId) ||
          (liveEvents && !settledDirectRecord(liveEvents, id, record, requestId))) continue
      pendingRecoveryTurns.delete(key)
      changed = true
    }
    if (changed) persist()
  }
  rt.retireSettledDirectRecovery = (agent, requestId) => {
    try {
      retireSettledDirectRecovery(agent.session.id, agent.session.snapshotEvents(), requestId)
    } catch (error) {
      rt.warn('ds-bot: could not retire the cancelled restart note: %s', error)
    }
  }

  // 同一续办只能在原席、原会话、原发送人和原请求相符时计入未读。
  const sameResume = (args, source) => args.resumed === true && source?.kind === SOURCE_KIND
    && source.resumed === true && source.resumeAfter === args.resumeAfter && source.exchangeId === args.exchangeId && args.fromId
    && source.senderSessionId === args.fromId && source.role === args.role
    && source.roomId === args.roomId && source.senderRoomId === args.fromRoomId

  rt.unreadOf = (sessionId) => {
    const result = (queued[sessionId] ?? []).map(item => item.args)
    // 旧版可能在上次启动时清掉了队列副本。以实际收件箱和恢复记录双向核验，只补显示，不生成可重发条目。
    if (!pendingRecoveryTurns.size) return result
    const inbox = ctx.get('agents')?.get(sessionId)?.inbox
    if (!inbox) return result
    for (const items of [inbox.nextStep, inbox.nextTurn]) {
      for (const msg of items ?? []) {
        const src = msg?.source
        if (!src?.resumed || src.role !== 'request' || !src.exchangeId || result.some(v => v.exchangeId === src.exchangeId)) continue
        for (const [, { record }] of recordsOf(sessionId)) {
          const trigger = record?.trigger
          if (!trigger || trigger.exchangeId !== src.exchangeId || record.botId !== rt.selfOf(sessionId)) continue
          const args = { sessionId, toId: record.botId, fromId: trigger.senderSessionId, exchangeId: trigger.exchangeId,
            role: trigger.role, resumed: true, roomId: trigger.roomId, fromRoomId: trigger.senderRoomId }
          if (!sameResume(args, src)) continue
          result.push(args)
          break
        }
      }
    }
    return result
  }
  rt.forgetDelivery = forgetQueued
  // 已送达的优先消息在内存中换位时，DSH 会同步发出 discarded。
  // 只忽略本次 remove 的精确消息。换位后真正的撤回仍按原流程清理。
  const moving = new Map()
  function syncPriority(sessionId,rows) {
    const notes = queued[sessionId]
    if (!notes?.length || !rows?.length) return
    const byId = new Map(notes.map(entry => [entry.args.exchangeId,entry]))
    if (byId.size !== notes.length) return
    const selected = new Set()
    for (const {source} of rows) {
      const item = byId.get(source?.exchangeId)
      if (source?.kind !== SOURCE_KIND || !item || item.args.toId !== rt.selfOf(sessionId)) continue
      if (selected.has(item)) return
      selected.add(item)
    }
    if (selected.size < 2) return
    const order = selected.values()
    const next = notes.map(item => selected.has(item) ? order.next().value : item)
    if (next.some((item,i) => item !== notes[i])) {
      queued = { ...queued, [sessionId]:next }
      persist()
    }
  }
  installPriorityGuard(rt,moving,() => !stopped && rt.readOnly() === undefined,syncPriority)
  rt.movePendingToFront = (sessionId, inbox, message) => {
    const exchangeId = message.source?.exchangeId
    try {
      moving.set(message.id, exchangeId)
      try {
        if (!inbox.remove(message.id)) return
      } finally {
        moving.delete(message.id)
      }
      inbox.prepend('next-turn', message)
    } catch (error) {
      // 插入已写入会话后，事件监听器仍可能抛错。先核对实际队列，禁止重复入队。
      const pending = () => [inbox.nextTurn, inbox.nextStep].some(items => items?.some(row => row.id === message.id))
      rt.warn('ds-bot: priority move interrupted: %s', error)
      if (!pending()) {
        if (!inbox.append) throw error
        try { inbox.append('next-turn', message) }
        catch (failure) { if (!pending()) throw failure }
      }
      if (inbox.nextTurn?.[0]?.id !== message.id) return
    }
    // 持久化记录按实际队首排列，不重写原始时间或新建投递。
    const notes = queued[sessionId]
    const at = notes?.findIndex(row => row.args?.exchangeId === exchangeId)
    if (at > 0) {
      queued = { ...queued, [sessionId]: [notes[at], ...notes.slice(0, at), ...notes.slice(at + 1)] }
      persist()
    }
  }
  rt.movePendingToIndex = (sessionId, inbox, message, targetIndex = 0) => {
    const idx = Math.max(0, Math.trunc(targetIndex))
    if (idx === 0) return rt.movePendingToFront(sessionId, inbox, message)
    const rows = inbox?.nextTurn
    if (!Array.isArray(rows) || rows.length <= 1 || typeof inbox.splice !== 'function') return
    const cur = rows.findIndex(row => row.id === message.id)
    if (cur <= idx) return
    // 原子区间替换 [idx .. cur]，把优先消息移至 idx 并保持同层及低层相对顺序；
    // 每条被移消息按其自身 exchangeId 登记 moving，避免误触发 scheduleRecoveries / 撤回清理。
    const slice = [message, ...rows.slice(idx, cur)]
    for (const m of slice) moving.set(m.id, { inbox, exchangeId: m.source?.exchangeId })
    try {
      inbox.splice('next-turn', idx, cur - idx + 1, slice)
    } catch (error) {
      rt.warn('ds-bot: priority index move interrupted: %s', error)
      return
    } finally {
      for (const m of slice) moving.delete(m.id)
    }
    syncPriority(sessionId, inbox.nextTurn)
  }
  let cutoverCache = { stamp: '', sessions: null, error: false }
  const readCutoverSessions = () => {
    const fp = join(home, 'queue-cutover-v1.json')
    let st
    try { st = statSync(fp, { throwIfNoEntry: false }) } catch { return { error: true } }
    if (!st) {
      cutoverCache = { stamp: 'ENOENT', sessions: null, error: false }
      return cutoverCache
    }
    const stamp = `${st.size}:${st.mtimeMs}`
    if (cutoverCache.stamp === stamp) return cutoverCache
    try {
      const parsed = JSON.parse(readFileSync(fp, 'utf8'))
      cutoverCache = { stamp, sessions: parsed?.sessions ?? null, error: false }
    } catch {
      cutoverCache = { stamp, sessions: null, error: true }
    }
    return cutoverCache
  }
  rt.pendingGroupContextReview = sessionId => {
    if (rt.state.switching?.[sessionId] || rt.state.questions?.[sessionId] || rt.state.views?.[sessionId] ||
        turns[sessionId] || queued[sessionId]?.length || interrupted.queued[sessionId]?.length ||
        Object.keys(scheduleRecoveries[sessionId] ?? {}).length ||
        [...pendingRecoveryTurns.values(), ...unknownRecoveryTurns].some(row => row.sessionId === sessionId)) return true
    const cached = readCutoverSessions()
    if (cached.error) return true
    return Boolean(cached.sessions?.[sessionId]?.length)
  }

  let migrationWriting = Promise.resolve()
  const persistConfirmedInterrupted = () => {
    if (stopped || rt.readOnly() !== undefined) return
    const payload = JSON.stringify({ version: 1, sessions: confirmedInterrupted })
    migrationWriting = migrationWriting.then(async () => {
      await mkdir(home, { recursive: true })
      const target = join(home, 'schedule-recovery-once-v1.json')
      const tmp = target + '.pending'
      await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, target)
    }).catch(() => {})
  }

  // 已尝试但失败的续件单独保存。它不再是待投递消息，也不是完成凭证。
  function recordScheduleReview(id, root, failure) {
    const key = JSON.stringify([id, root])
    if (Object.hasOwn(scheduleReviews, key)) return
    scheduleReviews[key] = { sessionId: id, rootMessageId: root, ...failure }
    persist()
    rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'SCHEDULE_CONTINUATION_REVIEW', sessionId: id,
      text: 'Scheduled turn ' + failure.originTurn + ' could not resume in turn ' + failure.turn +
        ' (' + failure.code + '). Kept for review without resending.' })
  }
  function reconcileScheduleOutcomes(id, lineage) {
    const retired = new Set(lineage.settled)
    const tracked = recoveryIds(id)
    for (const [root, failure] of lineage.failed) {
      const ids = lineage.roots.get(root).rows.map(row => row.id)
      if (!ids.some(key => tracked.has(key))) continue
      recordScheduleReview(id, root, failure)
      for (const key of ids) retired.add(key)
    }
    clearSettledSchedules(id, retired)
  }

  // Deduplicate SCHEDULE_RECOVERY_UNKNOWN diagnostics per boot while preserving all retained review records.
  const notifiedUnverifiedSchedules = new Set()
  function retainUnverifiedSchedule(id, inputId, recovery, lineage) {
    const claim = lineage.claims.get(inputId)
    if (claim?.root && ['prior-output-or-tool-effects', 'multiple-originals'].includes(recovery.reason)) {
      recordScheduleReview(id, claim.root, { originTurn: claim.originTurn, turn: recovery.turn, inputId,
        code: recovery.reason === 'multiple-originals' ? 'MULTIPLE_ORIGINALS' : 'PRIOR_OUTPUT_OR_TOOL_EFFECTS' })
      clearSettledSchedules(id, new Set([inputId]))
      return
    }
    // 不相关回合结束不能证明本任务已完结，缺证时保留原始恢复索引。
    const notifyKey = `${id}:${inputId}:${recovery.reason}`
    if (recovery.reason !== 'pending-or-ambiguous-continuation' && !notifiedUnverifiedSchedules.has(notifyKey)) {
      notifiedUnverifiedSchedules.add(notifyKey)
      rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'SCHEDULE_RECOVERY_UNKNOWN', sessionId: id,
        text: 'Interrupted schedule retained for review: ' + inputId + ' ' + recovery.reason })
    }
  }
  function clearSettledSchedules(id, settled) {
    let changed = false
    let migrationChanged = false
    for (const key of Object.keys(scheduleRecoveries[id] ?? {})) {
      if (!settled.has(key)) continue
      delete scheduleRecoveries[id][key]
      changed = true
    }
    if (scheduleRecoveries[id] && !Object.keys(scheduleRecoveries[id]).length) delete scheduleRecoveries[id]
    if (confirmedInterrupted[id]) {
      const beforeLen = confirmedInterrupted[id].length
      confirmedInterrupted[id] = confirmedInterrupted[id].filter(key => !settled.has(key))
      if (confirmedInterrupted[id].length !== beforeLen) {
        if (!confirmedInterrupted[id].length) delete confirmedInterrupted[id]
        migrationChanged = true
      }
    }
    if (changed) persist()
    if (migrationChanged) persistConfirmedInterrupted()
  }

  function privateNativeModel(sessionId, record) {
    if (!record || record.roomId !== undefined || rt.chatOwners.get(sessionId) !== record.botId
        || rt.groupOwners.has(sessionId) || rt.taskOwners?.has(sessionId)) return
    const bot = rt.botOf(record.botId)
    const model = bot?.model ?? bot?.appliedModel
    if (rt.isLocalAgentRef?.(model) === true) return model
  }

  // 旧巡检旁路已停用，所有调度均走标准输入与续接机制。
  rt.planPatrolDispatch = () => undefined

  // An actual Cursor prompt may cause effects even if the process stops before
  // its handedId is saved. Commit the exact human claim before native dispatch.
  rt.fenceCursorHumanDispatch = async (sessionId, control, signal) => {
    const record = turns[sessionId]
    const owner = record?.nativeHuman
    const cursorHuman = control?.source?.kind === 'user' && typeof control.source.rpcId === 'string'
      && privateNativeModel(sessionId, { botId: rt.chatOwners.get(sessionId) })?.startsWith('local-cursor-cli/')
    if (owner === undefined) return !cursorHuman
    if (signal?.aborted || stopped || rt.readOnly() !== undefined || privateNativeModel(sessionId, record) !== owner.model
        || !owner.model.startsWith('local-cursor-cli/')) return false
    const session = ctx.get('agents').get(sessionId)?.session
    if (!session) return false
    const events = session.snapshotEvents(record.startSeq)
    const start = events[0]
    if (start?.type !== 'turn/start' || start.seq !== record.startSeq || start.data?.turn !== record.turn
        || events.slice(1).some(event => event.type === 'turn/start' || event.type === 'turn/end')) return false
    const claims = events.map(event => humanClaim(event, () => session.snapshotEvents())).filter(Boolean)
    if (!claims.some(claim => Object.keys(claim).every(key => claim[key] === owner[key]))
        || (cursorHuman && !claims.some(claim => claim.id === control.id && claim.rpcId === control.source.rpcId
          && claim.sha256 === control.source.promptIdentity?.sha256))) return false
    const recorded = events.some(event => event.type === NATIVE_HUMAN_DISPATCH
      && event.data?.turn === record.turn && event.data?.id === owner.id && event.data?.rpcId === owner.rpcId)
    if (!recorded) appendPluginRecord(session, NATIVE_HUMAN_DISPATCH, { ...owner, turn: record.turn, sessionId })
    return await ctx.get('sessions').flush(session) === true
      && turns[sessionId] === record && !signal?.aborted && !stopped
  }

  // A message is done with once a turn takes it up, or once it leaves the inbox untaken
  // while DS Bot runs: the user stopped the Bot, or DS Bot moved or withdrew it.
  ctx.on('agent/inbox/discarded', ({ message } = {}) => {
    if (message?.id && moving.has(message.id)) {
      const hold = moving.get(message.id)
      if (hold === message.source?.exchangeId) return
      // 同编号替换时仅忽略仍在收件箱的消息。订阅者同步撤回时原件已不在队内。
      if (hold?.exchangeId === message.source?.exchangeId && hold?.inbox?.nextTurn?.some(m =>
        m.id === message.id && m.source?.exchangeId === hold.exchangeId)) return
    }
    const recovery = message?.source?.scheduleRecovery, sid = message?.source?.sessionId
    if (recovery?.version === 1 && sid && scheduleRecoveries[sid]?.[recovery.originMessageId]) {
      delete scheduleRecoveries[sid][recovery.originMessageId]
      if (!Object.keys(scheduleRecoveries[sid]).length) delete scheduleRecoveries[sid]
      persist()
    }
    if (message?.source?.kind === SOURCE_KIND && message.source.exchangeId) {
      const { exchangeId, role, independentRequest } = message.source
      if (role === 'request' && independentRequest && rt.board?.withdrawn) {
        for (const list of Object.values(queued)) {
          const note = list.find(row => row.args?.exchangeId === exchangeId)
          if (note?.args?.toId) { rt.board.withdrawn(note.args.toId, exchangeId); break }
        }
      }
      forgetQueued(exchangeId)
    }
  })
  // Exchanges a turn took up since this start, until the resends are done, so a resend
  // never repeats one.
  let taken = Object.keys(interrupted.queued).length > 0 ? new Set() : undefined
  // The first turn event of each Session since this start, until the noted turns are
  // picked up. A turn that ends, or still runs, before one starts here outlived the
  // last run: only DS Bot restarted (the plugin reloaded) and DSH went on.
  let firstTurn = pendingRecoveryTurns.size > 0 ? new Map() : undefined
  let startupResumeSettled = false

  const collectRefIds = (out, obj) => {
    if (!obj || typeof obj !== 'object') return
    for (const key of ['exchangeId', 'work', 'replyTo']) {
      const val = obj[key]
      if (typeof val === 'string' && val !== '') out.add(val)
    }
  }

  const isActiveRecoverySession = (sid, botId) => {
    if (typeof sid !== 'string' || sid === '') return false
    if (turns[sid] !== undefined || (queued[sid]?.length ?? 0) > 0) return true
    if (rt.groupOwners.has(sid) || rt.taskOwners?.has(sid)) return true
    if (botId !== undefined && rt.chatOf?.(botId) === sid) return true
    const liveAgent = ctx?.get?.('agents')?.get?.(sid)
    if (liveAgent && (liveAgent.status === 'running' || liveAgent.inbox?.hasPending === true)) return true
    return false
  }

  rt.referencedInflightWorkIds = () => {
    if (!startupResumeSettled) return null
    const ids = new Set()
    for (const rec of Object.values(turns)) collectRefIds(ids, rec?.trigger)
    for (const list of Object.values(queued)) {
      if (!Array.isArray(list)) continue
      for (const item of list) collectRefIds(ids, item?.args)
    }
    let prunedSuperseded = false
    const nowMs = Date.now()
    const ANCIENT_RESUMED_RECOVERY_TTL_MS = 72 * 60 * 60_000
    for (const [key, row] of pendingRecoveryTurns) {
      const sid = row?.sessionId
      const botId = row?.record?.botId
      const trig = row?.record?.trigger
      if (trig?.role === 'request' && typeof trig.exchangeId === 'string' && trig.exchangeId
          && trig.senderSessionId && botId
          && rt.board?.isPeerWorkTerminal?.(trig.exchangeId, trig.senderSessionId, botId)) {
        // 原派单在看板上已全部终态（done/cancelled/ended），不再把僵尸 recoveryTurns 永久保活进 protectedIds。
        pendingRecoveryTurns.delete(key)
        prunedSuperseded = true
        continue
      }
      if (!isActiveRecoverySession(sid, botId)) {
        // A superseded historical part with no running turn, no queued delivery, and no inbox
        // items must never keep stale work IDs immortal in `protectedIds` (e.g. ZCode1 part 103).
        const noSched = Object.keys(scheduleRecoveries[sid] ?? {}).length === 0
        const noLiveWork = !trig?.exchangeId || !rt.ownsWork?.(botId, trig.exchangeId)
        if (noSched && (row?.record?.scheduleOrigin || noLiveWork)) {
          pendingRecoveryTurns.delete(key)
          prunedSuperseded = true
        }
        continue
      }
      const noSched = Object.keys(scheduleRecoveries[sid] ?? {}).length === 0
      const noLiveWork = (!trig?.exchangeId || !rt.ownsWork?.(botId, trig.exchangeId))
        && (!trig?.work || !rt.ownsWork?.(botId, trig.work))
      const runningSameTurn = turns[sid] !== undefined && turns[sid]?.turn === row?.record?.turn
      const boardState = trig?.role === 'request' && typeof trig.exchangeId === 'string' && trig.exchangeId && trig.senderSessionId && botId
        ? rt.board?.store?.peerReplyState?.(trig.exchangeId, trig.senderSessionId, botId)
        : undefined
      const boardOpen = boardState === 'open' || boardState === 'partial' || boardState === 'restricted' || boardState === 'unavailable'
      if (noSched && noLiveWork && !runningSameTurn && !boardOpen && row?.record?.resumed === true
          && typeof row?.record?.since === 'number' && nowMs - row.record.since >= ANCIENT_RESUMED_RECOVERY_TTL_MS) {
        // 超过 72h、已标记 resumed 且无活跃 state.works / 看板未结卡 / scheduleRecoveries 归属的远古孤儿恢复记录安全退役。
        pendingRecoveryTurns.delete(key)
        prunedSuperseded = true
        continue
      }
      collectRefIds(ids, trig)
    }
    if (prunedSuperseded) persist()
    for (const row of unknownRecoveryTurns) collectRefIds(ids, row?.record?.trigger)
    for (const key of sending.keys()) {
      const idx = key.indexOf('\u0000')
      if (idx >= 0 && idx + 1 < key.length) ids.add(key.slice(idx + 1))
    }
    const agents = ctx?.get?.('agents')
    if (agents && typeof agents.values === 'function') {
      for (const agent of agents.values()) {
        for (const msg of [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])]) {
          const src = msg?.source
          collectRefIds(ids, src)
          collectRefIds(ids, src?.routing?.info)
          for (const joined of src?.routing?.joined ?? []) collectRefIds(ids, joined?.info)
          for (const later of src?.routing?.later ?? []) collectRefIds(ids, later?.info)
        }
      }
    }
    return ids
  }
  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined) return
    const quiet = globalThis[Symbol.for('ds-bot.quiet-exit.v1')]
    if (quiet) {
      quietVersion++
      if (event.type === 'turn/start' || (event.type === 'agent/inbox/spliced' &&
        event.data?.inserted?.some(m => m.source?.kind === 'dsbot-continuation'))) quiet.history.delete(id)
      if (event.type === 'turn/end' && event.data?.reason?.kind !== 'completed') quiet.failedSessions.add(id)
    }
    if ((event.type === 'turn/start' || event.type === 'turn/end') && firstTurn?.has(id) === false) {
      firstTurn.set(id, { type: event.type, turn: event.data?.turn, reason: event.data?.reason })
    }
    if (event.type === 'user/message' && event.data?.source?.kind === SOURCE_KIND && event.data.source.exchangeId) {
      const consumedExId = event.data.source.exchangeId
      taken?.add(consumedExId)
      forgetQueued(consumedExId)
      if (event.data.source.resumed === true) {
        let retiredConsumed = false
        for (const [key, row] of pendingRecoveryTurns) {
          const rec = row?.record
          const recoveryId = `resume:${row?.sessionId}:${rec?.turn ?? rec?.since}`
          if (rec?.trigger?.exchangeId === consumedExId || recoveryId === consumedExId) {
            pendingRecoveryTurns.delete(key)
            retiredConsumed = true
          }
        }
        if (retiredConsumed) persist()
      }
    }
    if (!rt.isBotSession(id)) {
      // v18.45.45: a stopped or settled background task leaves chatOwners before its final turn/end lands.
      // Still drop that turn's running note, so inflight.json never keeps a ghost turn that later reads as a
      // stall or is offered to restart recovery. Shutdown disposals and interrupted schedule turns stay noted.
      if (event.type === 'turn/end' && turns[id] !== undefined && turns[id].turn === event.data?.turn
          && !(event.data?.reason?.kind === 'aborted' && event.data.reason.reason?.kind === 'disposed')
          && !(event.data?.reason?.kind === 'interrupted' && turns[id].scheduleOrigin)) update(id, () => undefined)
      return
    }
    const retained = scheduleRecoveries[id]
    if (retained && event.type === 'turn/end' &&
        (finalScheduleReason(event.data?.reason) || stoppedScheduleReason(event.data?.reason)) &&
        Object.values(retained).some(row => row.turn === event.data.turn)) {
      const offsets = Object.values(retained).map(row => row.startSeq)
      const from = offsets.every(Number.isSafeInteger) ? offsets.reduce((min, seq) => Math.min(min, seq)) : 0
      // 原始输入可能已被移出队列。失败时按完整日志核对关联，不能把续件的错误当作任务完成。
      const events = session.snapshotEvents(event.data.reason.kind === 'error' ? 0 : from)
      const index = scheduleDirectRecoveryIndex(events, id)
      reconcileScheduleOutcomes(id, inspectScheduleHistory(events, id, index))
    }
    switch (event.type) {
      case 'turn/start': {
        const owner = rt.activeRoomOf?.(id) ?? rt.groupOwners.get(id)
        const taskOwner = rt.taskOwners?.get(id)
        const botId = owner?.botId ?? taskOwner?.botId ?? rt.chatOwners.get(id)
        const roomId = owner?.roomId
        // turns.js runs first and has already claimed or restored the trigger.
        const info = rt.live.get(id)?.info
        update(id, () => ({ botId, ...(roomId ? { roomId } : {}), turn: event.data.turn, startSeq: event.seq, since: event.time ?? Date.now(), ...(info !== undefined ? { trigger: triggerOf(info) } : {}) }))
        break
      }
      case 'user/message': {
        const source = event.data?.source
        if (source?.kind === 'user') {
          const record = turns[id], model = privateNativeModel(id, record)
          const original = model ? humanClaim(event, () => session.snapshotEvents()) : undefined
          if (original) update(id, current => current?.nativeHuman ? current : { ...current, nativeHuman: { ...original, model } })
        }
        if (isScheduleInput(event.data, id)) {
          const entry = rt.live.get(id)
          const record = turns[id]
          const turn = record?.turn ?? entry?.turn
          const previous = Object.values(scheduleRecoveries[id] ?? {}).filter(row => row.turn === source.previousTurn)
          const roots = new Set(previous.map(row => row.rootMessageId).filter(Boolean))
          const originId = source.kind === 'schedule' ? event.data.id :
            source.scheduleRecovery?.originMessageId ?? (roots.size === 1 ? [...roots][0] : undefined)
          ;(scheduleRecoveries[id] ??= {})[event.data.id] = {
            rootMessageId: originId, turn, startSeq: record?.startSeq, at: event.time ?? Date.now()
          }
          update(id, current => ({ ...current, scheduleInputId: event.data.id, scheduleOrigin: {
            messageId: originId ?? event.data.id, turn, source, routing: {
              originTurn: source.originTurn ?? entry?.originTurn ?? turn, patrolQuiet: entry?.patrolQuiet === true
            }
          } }))
          break
        }
        if (source?.kind !== SOURCE_KIND && !(source?.kind === 'dsbot-continuation' && source.version === 1 && source.sessionId === id)) break
        // turns.js, installed earlier, has already claimed the turn's trigger.
        const info = rt.live.get(id)?.info
        update(id, record => (record === undefined || record.trigger !== undefined || info === undefined ? record
          : {
              ...record,
              ...(record.roomId === undefined && info.role === 'room' && info.roomId ? { roomId: info.roomId } : {}),
              trigger: triggerOf(info),
              ...(info.resumed ? { resumed: true } : {}),
            }))
        break
      }
      case 'turn/end': {
        // DSH stops every turn as it shuts down; that one is picked up at the next start.
        const reason = event.data?.reason
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') break
        if (reason?.kind === 'interrupted' && turns[id]?.scheduleOrigin) break
        update(id, () => undefined)
        break
      }
    }
  })

  // An approval the restart drops is named when the turn is picked up.
  rt.noteApproval = (sessionId, approval) => update(sessionId, record => (record === undefined ? record
    : approval === undefined ? (({ approval: _, ...rest }) => rest)(record) : { ...record, approval }))

  function disposedNativeRead(events, start, segment, sessionId, nativeSessions, resumeId) {
    const ofType = type => segment.filter(event => event.type === type)
    const [end] = ofType('turn/end')
    const [call] = ofType('tool/call')
    const [asked] = ofType('approval/asked')
    const [denied] = ofType('plugin:ds-bot/native-permission-denied')
    const [decided] = ofType('approval/decided')
    const [result] = ofType('tool/result')
    if (![end, call, asked, denied, decided, result].every(Boolean)
        || end.data?.reason?.kind !== 'aborted' || end.data.reason.reason?.kind !== 'disposed'
        || end.data.turn !== start.data.turn) return false

    const types = new Set(['step/start', 'step/end', 'user/message', 'assistant/message', 'tool/call', 'tool/result',
      'approval/asked', 'approval/decided', 'turn/end', 'plugin:ds-bot/shutdown-drain', 'plugin:ds-bot/native-permission-denied'])
    const splices = ofType('agent/inbox/spliced')
    if (resumeId === undefined ? splices.length !== 0 : splices.length !== 1) return false
    if (segment.some(event => event.seq <= end.seq ? !types.has(event.type)
      : event.type !== 'session/end-seed' && event.type !== 'plugin:ds-bot/shutdown-drain'
        && !(resumeId && event.type === 'agent/inbox/spliced' && event.data?.target === 'next-turn'
          && event.data.inserted?.length === 1 && event.data.inserted[0].id === resumeId
          && !(event.data.removed?.length)))) return false
    for (const event of [end, call, asked, denied, decided, result]) if (ofType(event.type).length !== 1) return false
    const [input] = ofType('user/message')
    const [reply] = ofType('assistant/message')
    const data = call.data
    const card = asked.data
    const failure = result.data
    const receipt = denied.data
    if (ofType('user/message').length !== 1 || ofType('assistant/message').length !== 1
        || !reply?.data?.message?.content?.every(part => part.type === 'reasoning'
          || (part.type === 'tool-call' && part.id === data?.callId && part.name === 'approve_agent_action'))) return false
    if (!data?.callId || data.name !== 'approve_agent_action' || data.turn !== start.data.turn
        || !card?.id || card.callId !== data.callId || card.toolName !== data.name || !card.reason?.startsWith('Read ')
        || decided.data?.id !== card.id || decided.data.outcome !== 'cancelled'
        || failure?.turn !== data.turn || failure.message?.toolCallId !== data.callId
        || failure.message.source?.callId !== data.callId || failure.message.isError !== true
        || failure.error?.code !== 'ABORTED' || failure.error.name !== 'AbortError'
        || !(start.seq < input.seq && input.seq < call.seq && call.seq < asked.seq && asked.seq < denied.seq
          && denied.seq < decided.seq && decided.seq < result.seq && result.seq < end.seq)) return false

    let action
    try { action = JSON.parse(data.arguments)?.action } catch { return false }
    if (action !== card.reason || events.filter(event =>
      (event.type === 'tool/call' && event.data?.callId === data.callId)
      || (event.type === 'tool/result' && event.data?.message?.toolCallId === data.callId)
      || ((event.type === 'approval/asked' || event.type === 'approval/decided') && event.data?.id === card.id)).length !== 4) return false

    if (receipt?.source !== 'approval' || receipt.decision !== 'deny' || receipt.sessionId !== sessionId
        || !receipt.nativeSessionId || !receipt.originalInputId || !receipt.nativeToolCallId
        || receipt.deniedCount !== 1 || receipt.actionKind !== 'native-action' || receipt.preset !== 'read-only'
        || !receipt.permissionIdSHA256 || input.data?.source?.routing?.nativeContext !== receipt.contextKey) return false
    const native = nativeSessions?.[receipt.contextKey]
    const proof = native?.nativePermissionResult
    const checkpoint = native?.nativeCheckpoint
    return native?.hostSessionId === sessionId && native.route === receipt.route && native.cliSessionId === receipt.nativeSessionId
      && Object.values(nativeSessions).filter(row => row.hostSessionId === sessionId && row.cliSessionId === receipt.nativeSessionId).length === 1
      && proof?.version === 1 && proof.sessionId === sessionId && proof.contextKey === receipt.contextKey
      && proof.inputTurnId === receipt.inputTurnId && proof.originalInputId === receipt.originalInputId
      && proof.deniedCount === 1 && proof.denialIds?.length === 1 && proof.denialIds[0] === receipt.permissionIdSHA256
      && proof.afterDeniedText === false && proof.afterDeniedHostSuccess === false
      && checkpoint?.version === 2 && checkpoint.state === 'unverified' && checkpoint.inputTurnId === receipt.inputTurnId
      && checkpoint.events?.length === 0 && checkpoint.pendingCalls?.length === 0 && checkpoint.queuedInputs === 0
  }

  function retiredNativeApproval(sessionId, record, events, start, segment, nativeSessions) {
    const trigger = record.trigger
    const first = events[start]
    const prefix = 'resume:' + sessionId + ':'
    if (record.resumed !== true || record.botId !== sessionId || !Number.isSafeInteger(record.turn)
        || !Number.isSafeInteger(record.startSeq) || record.startSeq !== first.seq || record.since !== first.time
        || Object.keys(record).length !== 6 || trigger?.role !== 'resume' || Object.keys(trigger).length !== 2
        || typeof trigger.exchangeId !== 'string' || !trigger.exchangeId.startsWith(prefix)
        || events.filter(event => event.type === 'turn/start'
          && (event.seq === record.startSeq || event.data?.turn === record.turn)).length !== 1
        || Object.values(nativeSessions ?? {}).some(row => row.hostSessionId === sessionId
          && Object.keys(row.nativeOutbox ?? {}).length !== 0)) return false
    const original = Number(trigger.exchangeId.slice(prefix.length))
    if (!Number.isSafeInteger(original) || original >= record.turn || trigger.exchangeId !== prefix + original) return false
    const [origin] = events.filter(event => event.type === 'turn/start' && event.data?.turn === original)
    if (!origin || events.filter(event => event.type === 'turn/start' && event.data?.turn === original).length !== 1) return false
    const from = events.indexOf(origin)
    const to = events.findIndex((event, index) => index > from && event.type === 'turn/start')
    if (to < 0 || to > start) return false
    const resume = segment.find(event => event.type === 'user/message')?.data?.source
    const link = resume?.routing?.info
    if (resume?.kind !== 'dsbot-continuation' || resume.sessionId !== sessionId || link?.kind !== 'bot'
        || link.role !== 'resume' || link.resumed !== true || link.exchangeId !== trigger.exchangeId
        || resume.routing.joined?.length !== 0 || resume.routing.later?.length !== 0) return false
    const resumeId = segment.find(event => event.type === 'plugin:ds-bot/native-permission-denied')?.data?.originalInputId
    if (!resumeId) return false
    const inputs = events.filter(event => event.type === 'user/message' && event.data?.id === resumeId)
    const [consumed] = inputs
    if (inputs.length !== 1 || !(events[to].seq < consumed.seq && consumed.seq < first.seq)
        || consumed.data.source?.role !== 'resume' || consumed.data.source.resumed !== true
        || consumed.data.source.exchangeId !== trigger.exchangeId) return false
    return disposedNativeRead(events, origin, events.slice(from + 1, to), sessionId, nativeSessions, resumeId)
      && disposedNativeRead(events, first, segment, sessionId, nativeSessions)
  }

  function directReviewOwnsTurn(agent, sessionId, turn) {
    return agent.session.id === sessionId && Number.isSafeInteger(turn) && turn > 0 &&
      !!agent.inbox.heldDirectOwner?.({
        source: { kind: 'dsbot-continuation', version: 1, sessionId, originTurn: turn },
      })
  }

  async function closedStandaloneReceipt(sessionId, agent, record, trigger, events) {
    const owner = rt.selfOf(sessionId)
    const sender = trigger.senderSessionId
    const isIdle = () => agent.status !== 'running' && !agent.inbox.hasPending && !turns[sessionId]
      && !queued[sessionId]?.length && !state.questions?.[sessionId] && !state.views?.[sessionId]
      && !Object.values(state.works ?? {}).some(work => work.from === owner || work.to === owner)
    if (!isIdle() || record.approval !== undefined || record.roomId !== undefined
      || trigger.peerOrigin !== undefined || trigger.work !== undefined || trigger.retried === true
      || typeof trigger.replyTo !== 'string' || !trigger.replyTo || trigger.replyTo === trigger.exchangeId) return false
    const start = events.findIndex(event => event.type === 'turn/start' && event.seq === record.startSeq
      && event.data.turn === record.turn)
    if (start < 0) return false
    const after = events.slice(start + 1)
    const stop = after.findIndex(event => event.type === 'turn/end' && event.data.turn === record.turn)
    if (stop < 0 || after.slice(0, stop).some(event => event.type === 'turn/start')) return false
    const segment = after.slice(0, stop)
    const consumed = segment.filter(event => event.type === 'user/message')
    if (consumed.length !== 1 || after.slice(stop + 1).some(event => event.type === 'user/message')
      || segment.some(event => ['tool/call', 'tool/result', 'plugin:ds-bot/native-tool-outcome'].includes(event.type))) return false
    const source = consumed[0].data.source
    if (!standalonePeerReceiptSource(rt, sessionId, source) || source.peerOrigin !== undefined
      || source.resumed === true || source.retried === true || source.exchangeId !== trigger.exchangeId
      || source.senderSessionId !== sender || source.replyTo !== trigger.replyTo) return false
    const reason = after[stop].data.reason
    if (reason?.kind !== 'interrupted' && !(reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')) return false
    const request = rt.exchangeOf?.(trigger.replyTo, owner, sender)
    const reply = rt.exchangeOf?.(trigger.exchangeId, owner, sender)
    if (request?.role !== 'request' || request.from !== owner || request.to !== sender
      || reply?.role !== 'reply' || reply.from !== sender || reply.to !== owner || reply.replyTo !== request.id
      || request.roomId !== undefined || reply.roomId !== undefined
      || request.audience === 'user' || reply.audience === 'user') return false
    const sourceLog = await logOf(rt.chatOf?.(sender) ?? sender, { exchangeId: request.id })
    if (sourceLog === undefined) return false
    const originating = turnOf(sourceLog, request.id)
    return originating?.reason?.kind === 'completed' && originating.took.some(info =>
      info.kind === SOURCE_KIND && info.role === 'request' && info.exchangeId === request.id
      && info.senderSessionId === owner && info.audience !== 'user'
      && info.roomId === undefined && info.senderRoomId === undefined) && isIdle()
  }

  async function recoverPrivateNativeHuman(sessionId, record, agent, turnStart, segment, later) {
    const model = privateNativeModel(sessionId, record)
    const stop = segment.findIndex(event => event.type === 'turn/end' && event.data?.turn === record.turn)
    const activity = stop < 0 ? segment : segment.slice(0, stop)
    const human = activity.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    const saved = record.nativeHuman
    if (!saved && (!model || !human.length)) return undefined
    const hold = () => {
      rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'NATIVE_HUMAN_RECOVERY_UNKNOWN', sessionId,
        text: 'The original human request is retained for review. Its native outcome or safe continuation could not be proved.' })
      return false
    }
    const end = stop < 0 ? undefined : segment[stop].data?.reason
    if (end && end.kind !== 'interrupted' && !(end.kind === 'aborted' && end.reason?.kind === 'disposed')) return true
    if (stopped || rt.readOnly() !== undefined || state.questions?.[sessionId] || state.views?.[sessionId]) return hold()
    const hasUncertainStart = Object.values(state.localAgents?.sessions ?? {}).some(
      row => row?.hostSessionId === sessionId && row.schedulerAudience === 'human' && row.startUncertain === true,
    )
    if (hasUncertainStart) return hold()
    const [claim] = human
    const original = claim ? humanClaim(claim, () => agent.session.snapshotEvents()) : undefined
    const inert = new Set(['step/start', 'step/end', 'plugin:ds-bot/shutdown-drain', 'turn/end', 'request/header', 'request/context', 'system/message', 'developer/message'])
    const hasPriorActivity = activity.some(event => event !== claim && !inert.has(event.type)
      && !(event.type === 'assistant/attempt' && Array.isArray(event.data?.stream) && !event.data.stream.length))
    const alreadyDispatchedToNative = Boolean(original?.id && Object.values(state.localAgents?.sessions ?? {}).some(
      row => row?.hostSessionId === sessionId && row.schedulerAudience === 'human' && row.cliSessionId && row.handedId === original.id,
    ))
    // 若该原生 CLI 真人回合已进入多步执行或已送达原生会话（如 Chief / OpsBot1 / ZCode 执行中途被重启），
    // 以 audience='user' 投递 resume 续跑指令，自动通过 session/load 接续同一原生会话，无需人工手发“已重启”。
    if (hasPriorActivity || alreadyDispatchedToNative) {
      if (!model || record.trigger !== undefined || record.approval !== undefined) return hold()
      const bot = rt.botOf(record.botId)
      if (!bot) return true
      const recoveryId = 'resume:' + sessionId + ':' + (record.turn ?? record.since)
      const matches = src => src?.role === 'resume' && src.exchangeId === recoveryId
      if (agent.session.snapshotEvents().some(ev => ev.type === 'user/message' && matches(ev.data?.source))
          || [...(agent.inbox.nextTurn ?? []), ...(agent.inbox.nextStep ?? [])].some(msg => matches(msg.source))) {
        return true
      }
      const extraToolNote = activity.some(ev => ev.type === 'tool/call')
        ? ' Inspect your recorded tool results and on-disk workspace files before repeating any side-effecting command.'
        : ''
      await rt.deliver({
        toId: bot.id,
        sessionId,
        exchangeId: recoveryId,
        role: 'resume',
        resumed: true,
        audience: 'user',
        text: resumeText(record) + extraToolNote,
      })
      return true
    }
    if (!model || !saved || saved.model !== model
        || !original || human.length !== 1 || record.trigger !== undefined || record.approval !== undefined
        || !Number.isSafeInteger(record.startSeq) || record.startSeq !== turnStart.seq || !Number.isSafeInteger(record.turn)
        || !end || Object.keys(original).some(key => original[key] !== saved[key])) return hold()
    const message = claim.data
    const previous = message.source.coldHumanRecovery
    const origin = previous ?? { version: 1, sessionId, originTurn: record.turn, originalSeq: claim.seq, inputId: original.id, rpcId: original.rpcId }
    if (previous) {
      const history = agent.session.snapshotEvents()
      const seed = humanClaim(history.find(event => event.seq === origin.originalSeq), () => history)
      const seedTurn = history.findLast(event => event.type === 'turn/start' && event.seq < origin.originalSeq)?.data.turn
      if (seed?.id !== original.id || seed.rpcId !== original.rpcId || seed.sha256 !== original.sha256
          || seed.durableContentSHA256 !== original.durableContentSHA256
          || origin.version !== 1 || origin.sessionId !== sessionId || origin.originTurn !== seedTurn
          || origin.inputId !== original.id || origin.rpcId !== original.rpcId || origin.originalSeq >= claim.seq) return hold()
    }
    const same = candidate => candidate?.id === original.id && candidate.source?.kind === 'user'
      && candidate.source.rpcId === original.rpcId && candidate.source.promptIdentity?.sha256 === original.sha256
      && (original.durableContentSHA256 === undefined || promptContentIdentity(candidate.content).sha256 === original.durableContentSHA256)
      && candidate.source.coldHumanRecovery?.version === 1 && candidate.source.coldHumanRecovery?.inputId === original.id
      && candidate.source.coldHumanRecovery?.rpcId === original.rpcId
      && candidate.source.coldHumanRecovery?.originTurn === origin.originTurn
      && candidate.source.coldHumanRecovery?.originalSeq === origin.originalSeq
      && candidate.source.coldHumanRecovery?.sessionId === sessionId
    const existing = [...(agent.inbox.nextTurn ?? []), ...(agent.inbox.nextStep ?? [])]
    if (later.some(event => event.type === 'user/message' && event.seq > claim.seq && same(event.data))
        || existing.some(same)) return await ctx.get('sessions').flush(agent.session) === true
    if (message.source.principal !== undefined
      || (message.source.peerReplyIntent !== undefined && message.source.peerReplyIntent?.replyTo !== 'me')
      || agent.inbox.locate(message.id) || state.questions?.[sessionId] || state.views?.[sessionId]
      || stopped || rt.readOnly() !== undefined) return hold()
    agent.inbox.append('next-turn', { role: 'user', id: message.id,
      content: message.content, source: { ...message.source, coldHumanRecovery: origin } })
    return await ctx.get('sessions').flush(agent.session) === true
  }

  function peerReceiptOwner(sessionId, record, agent, events, segment) {
    const trigger = record.trigger
    if (trigger?.role !== 'reply' || !trigger.exchangeId || !trigger.replyTo || !trigger.senderSessionId ||
        trigger.work || trigger.abandoned || trigger.audience === 'user' || trigger.senderRoomId || record.roomId ||
        rt.chatOwners.get(sessionId) !== record.botId || agent.session.id !== sessionId) return
    const same = info => info?.role === 'reply' && info.exchangeId === trigger.exchangeId &&
      info.replyTo === trigger.replyTo && info.senderSessionId === trigger.senderSessionId &&
      !info.work && !info.abandoned && !info.senderRoomId && info.audience !== 'user' &&
      (info.retried === true) === (trigger.retried === true) && info.retryReason === trigger.retryReason
    const route = message => {
      const s = message?.source
      if (s?.kind === SOURCE_KIND) return s
      if (s?.kind === 'dsbot-continuation' && s.version === 1 && s.sessionId === sessionId)
        return s.routing?.info
    }
    const input = segment.find(e => e.type === 'user/message' && same(route(e.data)))?.data
    if (!input) return
    const request = rt.exchangeOf?.(trigger.replyTo, record.botId, trigger.senderSessionId)
    const reply = rt.exchangeOf?.(trigger.exchangeId, record.botId, trigger.senderSessionId)
    // 原停止提示确已进入本会话，却未写下投递位。后续正式回复须另有完整收件和结束证据。
    if (!reply && request && ![...agent.inbox.nextTurn,...agent.inbox.nextStep].some(m=>
        m.source?.exchangeId===trigger.exchangeId || m.source?.replyTo===trigger.replyTo ||
        m.source?.routing?.info?.exchangeId===trigger.exchangeId) &&
        !queued[sessionId]?.some(m=>m.args?.exchangeId===trigger.exchangeId || m.args?.replyTo===trigger.replyTo) &&
        rt.replacedStopReceipt?.(agent.session,record)) return 'superseded'
    if (request?.role !== 'request' || request.from !== record.botId || request.to !== trigger.senderSessionId ||
        reply?.role !== 'reply' || reply.from !== request.to || reply.to !== request.from || reply.replyTo !== request.id ||
        request.roomId || reply.roomId || request.audience === 'user' || reply.audience === 'user') return 'uncertain'
    const index = scheduleDirectRecoveryIndex(events, sessionId)
    const controls = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
    const claims = [...index.messages.values()].filter(entry => entry.claimed &&
      entry.message.source?.kind === SOURCE_KIND && same(entry.message.source))
    const originals = claims.filter(entry => entry.message.source.resumed !== true)
    if (events[0]?.seq !== 0 || originals.length !== 1) return 'uncertain'
    const lane = 'exchange:' + trigger.exchangeId
    const hasPendingOwner = index.pending.some(item => {
      const s = item.source, direct = s?.directRequest
      if (s?.kind !== 'dsbot-continuation' || s.version !== 1 || s.sessionId !== sessionId ||
          s.lane !== lane || !same(s.routing?.info) || direct?.version !== 1 || direct.sessionId !== sessionId) return false
      const cp = index.checkpoints.get(direct.id)
      if (!cp || cp.originTurn !== direct.originTurn || cp.originStep !== direct.originStep || cp.lane !== lane ||
          !same(cp.routing?.info) || !['attempting', 'recovered-held', 'response-ready', 'response-tool-review', 'response-commit-review'].includes(cp.state)) return false
      const anchor = input.source.kind === 'dsbot-continuation' && claims.find(entry => entry.turn === input.source.originTurn)
      const holdsInput = cp.originalInputIds?.includes(input.id) || (anchor && cp.originTurn === record.turn &&
        cp.originalInputIds?.includes(anchor.message.id)) || (input.source.kind === 'dsbot-continuation' &&
        input.source.directRequest?.id === cp.id && input.source.directRequest.sessionId === sessionId)
      return holdsInput && controls.some(live => live.id === item.id && live.source?.directRequest?.id === cp.id &&
        same(live.source.routing?.info))
    }) || controls.some(live => live.source?.kind === 'dsbot-continuation' && live.source.version === 1 &&
      live.source.sessionId === sessionId && live.source.lane === lane && same(live.source.routing?.info) &&
      live.source.autoRecoveredDirect?.version === 1)
    if (hasPendingOwner && record.approval === undefined) return 'owned'
    if (claims.some(entry => entry.message.source.resumed === true) ||
        [...index.checkpoints.values()].some(cp => cp.lane === lane && same(cp.routing?.info) &&
          ['attempting', 'recovered-held', 'response-ready', 'response-tool-review', 'response-commit-review', 'cancelled', 'retired'].includes(cp.state)))
      return 'uncertain'
  }

  function retainedPrivateAssignmentRecovery(sessionId, record, agent, events, segment) {
    const trigger = record.trigger
    if (trigger?.role !== 'request' || typeof trigger.exchangeId !== 'string' || typeof trigger.senderSessionId !== 'string'
        || trigger.audience === 'user' || trigger.roomId || trigger.senderRoomId || trigger.abandoned
        || record.roomId || record.approval !== undefined || agent.session.id !== sessionId
        || rt.chatOwners.get(sessionId) !== record.botId || rt.chatOf(record.botId) !== sessionId
        || rt.groupOwners.has(sessionId) || events[0]?.seq !== 0) return

    const sameAssignment = info => info?.kind === SOURCE_KIND && info.role === 'request'
      && info.exchangeId === trigger.exchangeId && info.senderSessionId === trigger.senderSessionId
      && info.audience !== 'user' && !info.work && !info.roomId && !info.senderRoomId && !info.abandoned
    const work = state.works?.[trigger.exchangeId]
    const exchange = rt.exchangeOf?.(trigger.exchangeId, trigger.senderSessionId, record.botId)
    if (!work || work.to !== record.botId || work.from !== trigger.senderSessionId || work.room || work.fromRoom
        || exchange?.role !== 'request' || exchange.from !== work.from || exchange.to !== work.to
        || exchange.audience === 'user' || exchange.roomId || exchange.fromRoomId) return

    const inputs = segment.filter(event => event.type === 'user/message' && !isRecoveryAuxiliary(event.data.source))
    if (inputs.length !== 1) return
    const [input] = inputs
    const source = input.data.source
    if (source?.kind !== 'dsbot-continuation' || source.version !== 1 || source.sessionId !== sessionId
        || source.lane !== 'exchange:' + trigger.exchangeId || !sameAssignment(source.routing?.info)
        || !Number.isSafeInteger(source.originTurn) || source.originTurn < 1
        || !Number.isSafeInteger(source.previousTurn) || source.previousTurn < source.originTurn
        || source.previousTurn >= record.turn) return
    const originalEnd = events.filter(event => event.type === 'turn/end' && event.data.turn === source.previousTurn
        && event.seq < input.seq)
    if (originalEnd.length !== 1 || originalEnd[0].data.reason?.kind !== 'yielded'
        || originalEnd[0].data.reason.continuationId !== input.data.id) return

    const index = scheduleDirectRecoveryIndex(events, sessionId)
    const originals = (index.inputs.get(source.originTurn) ?? []).filter(message => !isRecoveryAuxiliary(message.source))
    if (originals.length !== 1 || !sameAssignment(originals[0].source) || originals[0].source.resumed || originals[0].source.retried) return
    const active = agent.inbox.heldDirectOwner?.(input.data)?.source?.directRequest
    const checkpoint = index.checkpoints.get(active?.id)
    if (checkpoint?.lane === source.lane && checkpoint.sessionId === sessionId
        && (checkpoint.originTurn === source.originTurn || checkpoint.routing?.originTurn === source.originTurn)
        && sameAssignment(checkpoint.routing?.info)
        && checkpoint.originalInputIds?.includes(originals[0].id)
        && ['recovered-held', 'response-ready', 'response-tool-review', 'response-commit-review', 'cancelled', 'retired'].includes(checkpoint.state)) {
      return 'original-direct-review'
    }
    if (privateWorkReceiptStillPending(rt, sessionId, trigger.exchangeId, events)) return 'owned-child-receipt'
  }

  function isRecoveryAuxiliary(source) {
    return source?.kind === 'working-directory' || (source?.kind === 'runtime-context' && source.form === 'snapshot')
      || (source?.kind === 'time-context' && source.form === 'snapshot') || (source?.kind === 'skill-catalog' && source.form === 'catalog')
      || (source?.kind === SOURCE_KIND && source.role === 'task-handoff')
  }

  async function resumeTurn(sessionId, record) {
    if (record.trigger?.role === 'board' && record.trigger.exchangeId?.startsWith('board-')) return true
    if (record.scheduleOrigin) return false
    // 已归档的历史旧分段若当前不在内存，先用只读冷观察判断终态、已续接或不可续跑的历史留审记录，
    // 避免把已切段归档的历史大段永久挂入 ctx.get('agents') 驻留 V8 堆。
    const isColdArchivedSegment = !ctx.get('agents')?.get?.(sessionId)
      && !rt.isBotSession(sessionId)
      && Boolean(rt.pastOwners?.has?.(sessionId))
      && !rt.taskOwners?.has?.(sessionId)
    if (isColdArchivedSegment && typeof ctx.get('sessionQuery')?.observeSession === 'function') {
      try {
        const snapshot = await ctx.get('sessionQuery').observeSession(sessionId, { signal: AbortSignal.timeout(RESUME_LOG_TIMEOUT_MS) })
        try {
          const coldEvents = snapshot.events ?? []
          if (settledDirectRecord(coldEvents, sessionId, record)) return true
          const coldStart = coldEvents.findLastIndex(ev => ev.type === 'turn/start' &&
            (Number.isSafeInteger(record.turn) ? ev.data.turn === record.turn : ev.time === record.since))
          if (coldStart < 0) {
            rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUE_TURN_HISTORY_UNKNOWN',
              text: 'Interrupted turn retained because its original start could not be proven; no work was repeated.', sessionId })
            return false
          }
          const coldNum = coldEvents[coldStart].data.turn
          const coldLater = coldEvents.slice(coldStart + 1)
          const coldBoundary = coldLater.findIndex(ev => ev.type === 'turn/start')
          const coldSeg = coldBoundary < 0 ? coldLater : coldLater.slice(0, coldBoundary)
          const coldEnd = coldSeg.find(ev => ev.type === 'turn/end')?.data?.reason
          if (coldEnd?.kind === 'yielded') {
            rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUE_YIELDED_CONTINUATION_UNKNOWN', sessionId,
              text: 'The original yielded turn has no confirmed continuation. It is retained for review.' })
            return false
          }
          // 归档旧段已自然终态且非异常退出，不再冷唤醒驻留内存。
          if (coldEnd && !(coldEnd.kind === 'aborted' && coldEnd.reason?.kind === 'disposed')) return true
          const coldLineage = recoveryLineage(sessionId, { ...record, turn: coldNum }, coldSeg, coldLater)
          if (coldLineage.stopped || coldLineage.claimed) return true
          // 已切段归档旧段上的历史 resumed 记录：不满足 restartReceipt 门槛或后续已开过新回合（restartTrail 必返 false），
          // 原逻辑水合 Agent 后同样无条件 return false；在此直接保留记录并跳过 resolveAgent，杜绝 GB 级僵尸驻留。
          if (record.resumed) {
            const src = record.trigger
            const ineligibleBoardRestart = src?.role !== 'request' || !src.senderSessionId || !src.exchangeId
              || src.peerRequest || src.senderRoomId || src.abandoned || src.work || src.audience || src.retried
              || record.approval !== undefined || record.scheduleInputId || !rt.board?.restartReceipt
            if (ineligibleBoardRestart || coldBoundary >= 0) return false
          }
        } finally {
          snapshot[Symbol.dispose]?.()
        }
      } catch {
        // 冷读失败则回退到原路径
      }
    }
    const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
    if (!agent) return false
    const events = agent.session.snapshotEvents()
    if (agent.session.id === sessionId && settledDirectRecord(events, sessionId, record)) {
      if (!await ctx.get('sessions').flush(agent.session)) return false
      return !stopped && rt.readOnly() === undefined &&
        settledDirectRecord(agent.session.snapshotEvents(), sessionId, record)
    }
    const start = events.findLastIndex(ev => ev.type === 'turn/start' &&
      (Number.isSafeInteger(record.turn) ? ev.data.turn === record.turn : ev.time === record.since))
    if (start < 0) {
      rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUE_TURN_HISTORY_UNKNOWN',
        text: 'Interrupted turn retained because its original start could not be proven; no work was repeated.', sessionId })
      return false
    }
    if (start >= 0) {
      const num = events[start].data.turn
      const later = events.slice(start + 1)
      const boundary = later.findIndex(ev => ev.type === 'turn/start')
      const segment = boundary < 0 ? later : later.slice(0, boundary)
      const end = segment.find(ev => ev.type === 'turn/end')?.data?.reason
      // 上次退出可能先关闭了看板，导致最后一个中断事件没有写回。只核对原记录，不触发新的投递。
      if (end?.kind === 'aborted' && end.reason?.kind === 'disposed' && agent.session.id === sessionId && rt.board?.reconcileExit) {
        try { await rt.board.reconcileExit(agent,record,events[start],segment) }
        catch (error) { rt.warn?.('ds-bot: unable to reconcile interrupted tasks: %s',error?.message) }
        if (stopped || rt.readOnly() !== undefined) return false
      }
      if (end?.kind === 'aborted' && end.reason?.kind === 'disposed' && record.trigger?.peerRequest === true &&
          record.trigger.replyOptional === true && rt.board?.completedRework && agent.session.id === sessionId) {
        const board = rt.board
        const key = record.trigger.exchangeId
        const pending = () => queued[sessionId]?.some(m=>m.args?.exchangeId === key) ||
          [...agent.inbox.nextTurn,...agent.inbox.nextStep].some(m=>m.source?.exchangeId === key)
        if (!pending() && await board.completedRework(agent,record)) {
          if (!await ctx.get('sessions').flush(agent.session) || stopped || rt.readOnly() !== undefined) return false
          return rt.board === board && await board.completedRework(agent,record) && !pending() &&
            !stopped && rt.readOnly() === undefined
        }
      }
      if (agent.status !== 'running' && !turns[sessionId] && !agent.inbox.hasPending && !queued[sessionId]?.length
          && !Object.keys(scheduleRecoveries[sessionId] ?? {}).length
          && !state.questions?.[sessionId] && !state.views?.[sessionId]
          && retiredNativeApproval(sessionId, record, events, start, segment, state.localAgents?.sessions)) return true
      const peerOwner = peerReceiptOwner(sessionId, record, agent, events, segment)
      if (peerOwner) {
        if (peerOwner === 'owned' || peerOwner === 'superseded') {
          if (!await ctx.get('sessions').flush(agent.session) || stopped || rt.readOnly() !== undefined) return false
          return peerReceiptOwner(sessionId, record, agent, agent.session.snapshotEvents(), segment) === peerOwner
        }
        rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'PEER_RECEIPT_RECOVERY_REVIEW', sessionId,
          text: 'The private reply retained its original checkpoint. Verify its interrupted work before retrying.' })
        return false
      }
      const pending = [...(agent.inbox.nextTurn ?? []), ...(agent.inbox.nextStep ?? [])]
      const lineage = recoveryLineage(sessionId, { ...record, turn: num }, segment, later)
      const nativeInput = segment.find(event => event.type === 'user/message' && event.data.source?.nativeDelivery)?.data.source.nativeDelivery
      const nativeOrigin = nativeInput?.receipt?.originTurn ?? num
      const nativeOwner = item => item?.source?.kind === 'dsbot-continuation' && item.source.sessionId === sessionId && item.source.nativeDelivery?.receipt?.sessionId === sessionId && item.source.nativeDelivery.receipt.originTurn === nativeOrigin
      const retainedNative = Object.values(state.localAgents?.sessions ?? {}).some(rec => rec.hostSessionId === sessionId && Object.values(rec.nativeOutbox ?? {}).some(cp => cp.version === 3 && cp.receipt?.sessionId === sessionId && cp.receipt.originTurn === nativeOrigin))
      if (retainedNative || pending.some(nativeOwner)
          || later.some(event => event.type === 'user/message' && nativeOwner(event.data))) return true
      const recoveredStepControls = new Set(later.filter(event =>
        event.type === 'plugin:ds-bot/direct-step-recovery' &&
        event.data.sessionId === sessionId && event.data.state === 'continue' &&
        events.some(checkpoint => checkpoint.type === 'plugin:ds-bot/direct-checkpoint' &&
          checkpoint.data.id === event.data.requestId && checkpoint.data.sessionId === sessionId &&
          checkpoint.data.originTurn === num && checkpoint.data.state === 'settled'))
        .map(event => event.data.controlId))
      if ([...(agent.inbox.nextTurn ?? []), ...(agent.inbox.nextStep ?? [])].some(message =>
          (recoveredStepControls.has(message.id) && message.source?.completedDirectStep?.version === 1) ||
          (message.source?.sessionId === sessionId && message.source?.autoRecoveredDirect?.version === 1 &&
            (message.source.autoRecoveredDirect.originTurn === num || message.source.originTurn === num))) ||
          later.some(event => event.type === 'user/message' && (
            recoveredStepControls.has(event.data.id) ||
            (event.data?.source?.sessionId === sessionId && event.data?.source?.autoRecoveredDirect?.version === 1 &&
              (event.data.source.autoRecoveredDirect.originTurn === num || event.data.source.originTurn === num))
          ))) return true

      if (lineage.stopped || lineage.claimed || pending.some(lineage.queued)) return true
      const retainedAssignment = retainedPrivateAssignmentRecovery(sessionId, record, agent, events, segment)
      if (retainedAssignment) {
        if (retainedAssignment === 'original-direct-review') {
          rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'PRIVATE_ASSIGNMENT_RECOVERY_REVIEW', sessionId,
            text: 'The original private assignment has a retained model checkpoint. Review that checkpoint; no replacement request was sent.' })
        }
        return false
      }

      if (end?.kind === 'yielded') {
        rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUE_YIELDED_CONTINUATION_UNKNOWN', sessionId,
          text: 'The original yielded turn has no confirmed continuation. It is retained for review.' })
        return false
      }
      if (end?.kind === 'completed' && !record.trigger) return true
      // 只有旧门闩说明不能证明中断前的请求仍在队列。保留原记录，不补发未知输入。
      if (!segment.some(ev => ev.type === 'user/message') && agent.inbox.hasPending) return !onlyRetainedGates(agent.inbox)
      const open = new Set()
      for (const ev of segment) {
        if (ev.type === 'tool/call') open.add(ev.data.callId)
        if (ev.type === 'tool/result') {
          const call = ev.data.callId ?? ev.data.message?.toolCallId ?? ev.data.message?.source?.callId
          if (ev.data.error?.name === 'ToolOutcomeUnknownError' || ev.data.error?.code === 'TOOL_OUTCOME_UNKNOWN') open.add(call)
          else open.delete(call)
        }
      }
      var midToolNote = open.size > 0
        ? ' One or more tool calls were interrupted before recording a final result; verify on-disk files and team state before re-running any side-effecting tool.'
        : ''
      // v18.40：在 segment 作用域内提取 role==='room' 源消息（与 var midToolNote 同步提升，杜绝 ReferenceError: segment is not defined）
      var segmentRoomSource = segment.find(ev => ev.type === 'user/message' && ev.data?.source?.kind === SOURCE_KIND && ev.data.source.role === 'room' && typeof ev.data.source.roomId === 'string')?.data?.source
      const human = await recoverPrivateNativeHuman(sessionId, record, agent, events[start], segment, later)
      if (human !== undefined) return human
    }
    const pendingExchange = record.trigger?.exchangeId
    if (pendingExchange && [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])]
      .some(message => message.source?.kind === SOURCE_KIND && message.source.resumed === true && message.source.exchangeId === pendingExchange)) return false
    const peer = await restorePeerTrigger(sessionId, record)
    record = peer.record
    if (record.trigger?.peerRequest === true && record.trigger.role === 'request' && record.trigger.work === undefined) {
      const evs = peer.events ?? await logOf(sessionId, { exchangeId: record.trigger.exchangeId })
      const turn = evs === undefined ? undefined : turnOf(evs, record.trigger.exchangeId)
      if (turn?.reason !== undefined && turn.reason.kind !== 'interrupted' && !(turn.reason.kind === 'aborted' && turn.reason.reason?.kind === 'disposed')) {
        return await reconcilePeerEnded(sessionId, record, { reason: turn.reason })
      }
    }
    const bot = rt.botOf(record.botId)
    if (bot === undefined) return true
    const text = resumeText(record) + (typeof midToolNote === 'string' ? midToolNote : '')
    // v18.39/v18.40：物理单大脑在主 Session 执行内部群回合被重启打断时，turn/start 阶段 record.roomId 尚未落盘，
    // 需兜底读取 record.trigger.roomId 或中断段内首条 role==='room' 源消息的 roomId，避免退化为无归属 DM resume 黑洞。
    const effectiveRoomId = record.roomId ?? (record.trigger?.role === 'room' ? record.trigger.roomId : undefined) ?? segmentRoomSource?.roomId
    if (effectiveRoomId !== undefined) {
      const room = rt.roomOf(effectiveRoomId)
      if (room === undefined || !room.members.includes(bot.id)) return true
      await rt.postToRoom(room, bot, '', { resumed: true, quiet: true, ...(record.resumed ? { again: true } : {}) })
      if (record.resumed) return false
      const unified = rt.canUnifyGroupSession?.(room, bot) === true
      const targetSid = unified ? rt.chatOf(bot.id) : (room.sessions?.[bot.id] ?? sessionId)
      const askedBy = record.trigger?.askedBy ?? segmentRoomSource?.askedBy
      await rt.deliver({ toId: bot.id, sessionId: targetSid, role: 'room', roomId: room.id, note: 'picking up after a restart', resumed: true,
        ...(targetSid === sessionId && segmentRoomSource?.roomId === room.id && segmentRoomSource.boardRefs?.length
          ? { boardRefs:segmentRoomSource.boardRefs } : {}),
        ...(unified ? { unifiedBrain: true } : {}), text, ...(askedBy ? { askedBy } : {}) })
      return true
    }
    let resumeAfter
    if (record.resumed) {
      const source = record.trigger
      if (source?.role !== 'request' || !source.senderSessionId || !source.exchangeId || source.peerRequest ||
          source.senderRoomId || source.abandoned || source.work || source.audience || source.retried ||
          record.approval !== undefined || record.scheduleInputId || !rt.board?.restartReceipt) return false
      // 原输入仍由恢复记录持有，直到同一会话实际读走。不能借早先的续接编号再次放行。
      const board = rt.board
      const clear = () => !stopped && rt.readOnly() === undefined && rt.board === board &&
        agent.status !== 'running' && !turns[sessionId] && !queued[sessionId]?.length &&
        ![...inProgressDeliveries.values()].includes(sessionId) && !recoveryApprovalSessions.has(sessionId) &&
        (!agent.inbox.hasPending || onlyRetainedGates(agent.inbox)) &&
        recordsOf(sessionId).filter(([,r]) => r.record.trigger?.exchangeId === source.exchangeId).length === 1
      if (!clear()) return false
      const receipt = await board.restartReceipt(agent,record)
      if (!receipt || !clear() || !await ctx.get('sessions').flush(agent.session) || !clear()) return false
      const check = await board.restartReceipt(agent,record)
      if (!clear() || !check || check.id !== receipt.id || check.previousRun !== receipt.previousRun ||
          check.previousEvents !== receipt.previousEvents || check.resumeAfter !== record.turn) return false
      resumeAfter = record.turn
    }
    const ownPart = rt.selfOf(sessionId) === bot.id && rt.isBotSession(sessionId) ? { sessionId } : {}
    let trigger = record.trigger
    if (trigger?.role === 'reply' && trigger.replyTo === undefined && trigger.exchangeId) {
      const evs = await logOf(sessionId, { exchangeId: trigger.exchangeId })
      const source = evs?.findLast(event => event.type === 'user/message'
        && event.data?.source?.exchangeId === trigger.exchangeId && event.data.source.role === 'reply')?.data.source
      // 从日志补齐旧版记录缺失的字段，不能改变已经持久化的负责人或上游任务。
      if (source && ((trigger.work && source.work !== trigger.work) ||
          (trigger.senderSessionId && source.senderSessionId !== trigger.senderSessionId))) {
        rt.noteFailure?.({ level:'warn', source:'turn', code:'PEER_WORK_RECOVERY_REVIEW', sessionId,
          text:'The original reply conflicts with the saved work or sender. Recovery retained for review.' })
        return false
      }
      if (source) trigger = { ...trigger, ...triggerOf(source) }
    }
    const resumeWork = async () => {
      const recoveryId = 'resume:' + sessionId + ':' + (record.turn ?? record.since)
      const matches = source => source?.role === 'resume' && source.exchangeId === recoveryId
      if (agent.session.snapshotEvents().some(ev => ev.type === 'user/message' && matches(ev.data.source)) ||
          [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(msg => matches(msg.source))) return true
      await rt.deliver({ toId: bot.id, ...ownPart, sessionId: ownPart.sessionId ?? sessionId, exchangeId: recoveryId, role: 'resume', resumed: true, text, ...(trigger?.work ? { work: trigger.work } : {}) })
      return true
    }
    if (trigger?.role === 'reply' && trigger.exchangeId && trigger.audience !== 'user'
      && !trigger.abandoned && !trigger.senderRoomId && rt.botOf(trigger.senderSessionId)) {
      const evs = await logOf(sessionId, { exchangeId: trigger.exchangeId })
      if (evs === undefined) {
        update(sessionId, () => record)
        return false
      }
      const receiptTurn = turnOf(evs, trigger.exchangeId)
      if (receiptTurn === undefined) {
        update(sessionId, () => record)
        rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'PEER_RECEIPT_RECOVERY_UNKNOWN',
          text: 'Receipt recovery retained its inflight record because no matching consumed exchange was found; no work was repeated.', sessionId })
        return false
      }
      const ended = receiptTurn.reason
      if (ended !== undefined && ended.kind !== 'interrupted'
        && !(ended.kind === 'aborted' && ended.reason?.kind === 'disposed')) return true
      if (trigger.work && !trigger.workAlert) {
        // 子回复已经入轮，当前欠的是上游任务。只复用本会话已核实的工作，不能再制造一条同事回复。
        const original = receiptTurn.took.some(src => src.role === 'reply' && src.exchangeId === trigger.exchangeId &&
          src.work === trigger.work && src.senderSessionId === trigger.senderSessionId && src.replyTo === trigger.replyTo)
        if (!original || receiptTurn.turn !== events[start].data.turn || !rt.ownsWork(bot.id, trigger.work)) {
          rt.noteFailure?.({ level:'warn', source:'turn', code:'PEER_WORK_RECOVERY_REVIEW', sessionId,
            text:'The upstream work or original reply could not be verified. Recovery retained for review.' })
          return false
        }
        return resumeWork()
      }
      const receiptOnly = await closedStandaloneReceipt(sessionId, agent, record, trigger, evs)
      try {
        await rt.deliver({ fromId: trigger.senderSessionId, toId: bot.id, sessionId, role: 'reply',
          exchangeId: trigger.exchangeId, replyTo: trigger.replyTo, work: trigger.work,
          parentExchangeId: trigger.parentExchangeId, workAlert: trigger.workAlert, ...(trigger.peerOrigin ? { peerOrigin: trigger.peerOrigin } : {}),
          retried: trigger.retried === true, retryReason: trigger.retryReason, resumed: true,
          recordExchange: false, receiptOnly, text })
      } catch (error) {
        if (error?.code !== 'PEER_RECEIPT_PAYLOAD_UNVERIFIED') throw error
        const retiredSegment = rt.chatOf(bot.id) !== undefined && rt.chatOf(bot.id) !== sessionId
        if (retiredSegment) {
          rt.warn('ds-bot: retiring unverified private receipt recovery on superseded part %s (%s)', sessionId, trigger.exchangeId)
          return true
        }
        rt.noteFailure?.({ level: 'warn', source: 'turn', code: error.code, sessionId,
          text: 'The original private receipt could not be verified. Recovery was retained for review.' })
      }
      return false
    }
    if (directReviewOwnsTurn(agent, sessionId, events[start].data.turn)) return false
    if ((trigger?.role === 'request' || trigger?.role === 'stopped') && trigger.senderSessionId && trigger.audience !== 'user' && rt.botOf(trigger.senderSessionId)) {
      await rt.deliver({
        fromId: trigger.senderSessionId,
        toId: bot.id,
        ...ownPart,
        ...(trigger.senderPart ? { fromPart: trigger.senderPart } : {}),
        ...(trigger.peerRequest === true ? { fromSessionId: trigger.senderChatSessionId, peerRequest: true, replyOptional: trigger.replyOptional === true } : {}),
        role: trigger.role,
        ...(resumeAfter !== undefined ? { resumeAfter } : {}),
        ...(trigger.exchangeId ? { exchangeId: trigger.exchangeId } : {}),
        ...(trigger.senderRoomId ? { fromRoomId: trigger.senderRoomId } : {}),
        resumed: true,
        text,
      })
      return false
    }
    return resumeWork()
  }

  const recoveredQueueWakes = new Set()
  const recoveryTargets = new Map()
  const warnedInboxes = new WeakSet()
  // DSH 可能也已保存了旧会话中的副本。启动时既核对待重发队列，也核对会被唤醒的收件箱。
  function inboxMatches(sessionId, agent) {
    if (!agent?.inbox) return true
    for (const list of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
      for (const message of list ?? []) {
        const source = message?.source
        if (source?.kind !== SOURCE_KIND) continue
        const saved = recoveryTargets.get(source.exchangeId)
        if (saved) {
          if (sessionFor(saved.sessionId, saved.args) === sessionId) continue
        } else {
          if (!source.taskId && !(source.role === 'room' && source.roomId)) continue
          const toId = rt.selfOf(sessionId)
          if (deliveryTarget(rt, sessionId, { ...source, toId })?.sessionId === sessionId) continue
        }
        if (!warnedInboxes.has(message)) {
          warnedInboxes.add(message)
          rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'INBOX_RECIPIENT_UNVERIFIED',
            text: 'A saved inbox item requires recipient verification before recovery.', sessionId })
        }
        return false
      }
    }
    return true
  }
  const recoveryStoppedSessions = new Set()
  // 先让启动恢复、在途投递、旧队列及人工问题完成。后台续办只接空闲席位。
  // 启动核对后可能还有历史回合留待人工核实。保留旧记录，只拦截它所指的原消息、补充或回合。
  // 不另存含原消息的恢复记录，结清后立即生效。
  rt.boardRecoveryConflict = card => {
    for (const {sessionId,record:past} of pendingRecoveryTurns.values()) {
      if (sessionId !== card.sessionId) continue
      if (!Number.isSafeInteger(past.turn) || past.approval !== undefined || past.botId !== card.botId) return true
      if (card.runs.some(row => row.sessionId === card.sessionId &&
          (row.turn === past.turn || row.recovery?.turn === past.turn))) return true
      const input = past.trigger?.exchangeId
      const msg = past.nativeHuman?.messageId
      if (input && (card.inputId === input || card.lastCommand?.inputId === input) ||
          msg && card.messageId === msg) return true
      if ((input || msg) && [card.runs,card.additions].some(list => list.some(row =>
          (input && row.inputId === input) || (msg && (row.messageId === msg || row.recovery?.messageId === msg))))) return true
    }
    return false
  }
  rt.boardQueueClear = (id, checking) => {
    if (!startupResumeSettled || stopped || rt.readOnly() !== undefined) return false
    if (!id) return true
    return !turns[id] && !queued[id]?.length && inboxMatches(id, ctx.get('agents')?.get(id)) &&
      ![...inProgressDeliveries].some(([key, sid]) => sid === id && key !== checking) && !recoveryApprovalSessions.has(id) &&
      !state.questions?.[id] && !state.views?.[id]
  }
  const recoveryApprovalSessions = new Set([...pendingRecoveryTurns.values()].filter(row => row.record?.approval !== undefined).map(row => row.sessionId))
  ctx.on('session/event', (session, event) => {
    const reason = event.type === 'turn/end' ? event.data?.reason : undefined
    if (reason?.kind === 'blocked' || (reason?.kind === 'aborted' && ['user', 'parent'].includes(reason.reason?.kind))) recoveryStoppedSessions.add(session?.id)
  })
  // 队列旧条目若无法精确移除，先保留本次唤醒，等待常规清扫，避免带入过期请求。
  const hasExpiredInput = agent => [agent.inbox?.nextStep, agent.inbox?.nextTurn]
    .some(batch => batch?.some(m => m.source?.kind === SOURCE_KIND && requestExpired(m.source)))
  async function wakeRecoveredQueue(sessionId, agent, exchanges) {
    const ready = () => !stopped && rt.readOnly() === undefined && !recoveredQueueWakes.has(sessionId)
      && !recoveryStoppedSessions.has(sessionId) && !recoveryApprovalSessions.has(sessionId)
      && agent?.status === 'idle' && agent.phase?.kind === 'idle' && typeof agent.wakeDriver === 'function'
      && agent.inbox?.hasPending === true && inboxMatches(sessionId, agent)
      && [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])]
        .some(message => message.source?.kind === SOURCE_KIND && exchanges.has(message.source.exchangeId))
      && rt.state?.questions?.[sessionId] === undefined && rt.state?.views?.[sessionId] === undefined
    if (stopped || rt.readOnly() !== undefined) return
    await pruneExpiredUnreadRequests(rt, agent)
    if (!ready()) return
    const events = await logOf(sessionId, { latestStop: true })
    if (events === undefined) {
      rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUED_WAKE_UNKNOWN',
        text: 'A recovered inbox remains pending because its durable stop state could not be read.', sessionId })
      return
    }
    const ending = events.findLast(event => event.type === 'turn/end')?.data?.reason
    const cause = ending?.kind === 'aborted' ? ending.reason?.kind : undefined
    if (cause === 'user' || cause === 'parent' || ending?.kind === 'blocked') return
    if (stopped || rt.readOnly() !== undefined) return
    await pruneExpiredUnreadRequests(rt, agent)
    if (!ready() || hasExpiredInput(agent)) return
    rt.balancePriority(agent)
    recoveredQueueWakes.add(sessionId)
    agent.wakeDriver()
  }

  function sessionFor(sessionId, args) {
    const destination = deliveryTarget(rt, sessionId, args)
    if (!destination) return
    // 老版本会把队列移到前台或错误的群。核对原件与现存队列两端，无法证明同一线程则留审。
    if (args.sessionId && args.sessionId !== sessionId) {
      const original = deliveryTarget(rt, args.sessionId, args)
      if (original?.key !== destination.key || original.sessionId !== destination.sessionId) return
    }
    return destination.sessionId
  }

  async function resendQueued(sessionId, list) {
    const active = new Set()
    const seenBatch = new Set()
    const fresh = list.filter((item) => {
      const exId = item?.args?.exchangeId
      if (!exId || seenBatch.has(exId)) return false
      seenBatch.add(exId)
      return rt.botOf(item.args?.toId) !== undefined
        && sessionFor(sessionId, item.args) !== undefined && taken?.has(exId) !== true
    })
    if (fresh.length === 0) return active
    const target = sessionFor(sessionId, fresh[0].args)
    const agent = await rt.resolveAgent(target)
    const received = new Set()
    const resumedRead = new Set()
    const resumeKey = src => JSON.stringify([src.exchangeId,src.resumeAfter])
    const noteReceived = (session) => {
      for (const ev of session.snapshotEvents()) {
        if (ev.type !== 'user/message') continue
        const source = ev.data?.source
        if (source?.kind !== SOURCE_KIND || !source.exchangeId) continue
        received.add(source.exchangeId)
        if (source.resumed === true) resumedRead.add(resumeKey(source))
      }
    }
    noteReceived(agent.session)
    const waiting = new Set()
    const resumedHere = new Map()
    for (const msg of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      const source = msg?.source
      if (!source?.exchangeId) continue
      waiting.add(source.exchangeId)
      if (source.kind === SOURCE_KIND && source.resumed === true) resumedHere.set(source.exchangeId, source)
    }
    const checkedPrimary = new Set([target])
    for (const item of fresh) {
      const primary = item.args?.roomId === undefined ? rt.chatOf(item.args?.toId) : undefined
      if (!primary || checkedPrimary.has(primary)) continue
      checkedPrimary.add(primary)
      const primaryAgent = await rt.resolveAgent(primary).catch(() => undefined)
      if (!primaryAgent) continue
      noteReceived(primaryAgent.session)
      for (const msg of [...(primaryAgent.inbox?.nextStep ?? []), ...(primaryAgent.inbox?.nextTurn ?? [])]) {
        if (msg?.source?.exchangeId) waiting.add(msg.source.exchangeId)
      }
    }
    const existing = new Set(fresh.filter(item => waiting.has(item.args.exchangeId)).map(item => item.args.exchangeId))
    for (const item of fresh) {
      const { args } = item
      const dest = sessionFor(sessionId, args)
      if (dest === undefined || dest !== target) continue
      if (received.has(args.exchangeId)) {
        // 中断的旧回合和续办共用编号。只保留本会话收件箱中同一发件人的未读续办，绝不另行重投。
        const pending = resumedHere.get(args.exchangeId)
        if (dest === target && target === sessionId && rt.selfOf(target) === args.toId
            && sameResume(args, pending)
            && !resumedRead.has(resumeKey(args)) && !taken?.has(args.exchangeId)) {
          active.add(target)
          continue
        }
        forgetQueued(args.exchangeId)
        continue
      }
      const primary = args?.roomId === undefined ? rt.chatOf(args?.toId) : undefined
      const retiredHistoricalSegment = args?.resumed === true
        && dest === primary && primary !== undefined && args?.sessionId !== undefined && args.sessionId !== primary
        && rt.selfOf(args.sessionId) === args.toId && !rt.groupOwners.has(args.sessionId) && !(rt.taskOwners?.has(args.sessionId))
        && recordsOf(args.sessionId).length === 0
      if (retiredHistoricalSegment) {
        forgetQueued(args.exchangeId)
        continue
      }
      if (waiting.has(args.exchangeId)) {
        if (dest !== undefined) active.add(dest)
        continue
      }
      if (taken?.has(args.exchangeId) === true) {
        forgetQueued(args.exchangeId)
        continue
      }
      // 已消费或仍在收件箱的投递由上面的分支负责。仅剩恢复记录时，不能先补发再等清扫。
      if (requestExpired(args)) {
        if (stopped || rt.readOnly() !== undefined) return active
        await expireUnread(rt, args.toId, args.exchangeId)
        continue
      }
      if (args.role === 'resume' && args.resumed === true && dest === target) {
        if (agent.session.id === target && sessionId === target && rt.chatOf(args.toId) === target &&
            closedMissingReplyNote(agent.session.snapshotEvents(), target, args)) {
          if (!await ctx.get('sessions').flush(agent.session) || stopped || rt.readOnly() !== undefined ||
              !closedMissingReplyNote(agent.session.snapshotEvents(), target, args)) continue
          const notes = queued[target]
          if (notes?.includes(item)) {
            const remaining = notes.filter(note => note !== item)
            queued = { ...queued }
            if (remaining.length) queued[target] = remaining
            else delete queued[target]
            persist()
          }
          continue
        }
        const prefix = 'resume:' + target + ':'
        const origin = typeof args.exchangeId === 'string' && args.exchangeId.startsWith(prefix)
          ? Number(args.exchangeId.slice(prefix.length)) : undefined
        if (args.exchangeId === prefix + origin && directReviewOwnsTurn(agent, target, origin)) {
          rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'LEGACY_DIRECT_RESUME_HELD', sessionId: target,
            text: 'Legacy recovery remains in the durable queue under its existing Direct review; no new work was delivered.' })
          continue
        }
      }
      if (args.role === 'request' || args.role === 'stopped') rt.lateWork?.(args.exchangeId)
      const ok = await deliver({ ...args, sessionId: dest, steer: false, resent: true })
        .then(() => true, (error) => {
          if (error?.code === 'BOARD_DELIVERY_REFUSED' && !args.resumed && !args.retried && !args.deferred
              && (args.boardAssignment?.assignment === true || args.boardAssignment?.parentId)
              && ['Parent unavailable','Task already stopped or closed','Cannot link an assignment across isolated seats','Invalid issuer'].includes(error.message)) {
            // 已确认的归属错误或终止状态不得重发。短暂的存储和通信错误仍留在恢复队列。
            rt.noteFailure?.({ source:'turn', level:'warn', code:'BOARD_DELIVERY_REFUSED', sessionId,
              text:'恢复派单时父卡、归属或开放状态未通过核对。未投递，请原派单方核对。' })
            forgetQueued(args.exchangeId)
          } else if (error?.code === 'WORK_REVIEW_STALE' && args.workAlert && args.role === 'reply') {
            rt.noteFailure?.({ source:'turn', level:'warn', code:'WORK_REVIEW_STALE', sessionId,
              text:'原派单或收件会话已变化，旧复核提示未转投，原任务保留现状。' })
            forgetQueued(args.exchangeId)
          } else if (error?.code === 'PEER_RECEIPT_PAYLOAD_UNVERIFIED' || String(error?.message ?? '').startsWith('Unknown Bot ')) {
            rt.warn('ds-bot: retiring unrecoverable queued delivery for %s (%s): %s', sessionId, args.exchangeId, error?.message ?? error)
            if (args.exchangeId) forgetQueued(args.exchangeId)
          } else {
            rt.warn('ds-bot: sending again what %s was sent failed: %s', sessionId, error)
          }
          return false
        })
      if (ok && dest !== undefined) active.add(dest)
    }
    if (existing.size > 0) await wakeRecoveredQueue(target, agent, existing)
    return active
  }

  async function logOf(sessionId, { latestStop = false, exchangeId, replyTo, visit, quietMissing = false, maxPages = RESUME_HISTORY_PAGES_MAX } = {}) {
    const liveSession = ctx.get('sessions')?.get?.(sessionId) ?? ctx.get('agents')?.get?.(sessionId)?.session
    if (typeof liveSession?.snapshotEvents === 'function') {
      const memEvents = liveSession.snapshotEvents()
      if (Array.isArray(memEvents) && memEvents.length > 0 && memEvents[0]?.seq === 0) {
        const newestMem = []
        let foundMemExchange = false
        const finishMem = outcome => {
          const chronological = newestMem.toReversed()
          Object.defineProperty(chronological, 'historyOutcome', { value: outcome })
          return chronological
        }
        for (let i = memEvents.length - 1; i >= 0; i -= 1) {
          const event = memEvents[i]
          if (visit) {
            if (visit(event)) return finishMem('found')
            continue
          }
          newestMem.push(event)
          if (latestStop && event.type === 'turn/end') return finishMem('found')
          if (replyTo !== undefined && event.type === 'user/message' && event.data?.source?.replyTo === replyTo) return finishMem('found')
          if (exchangeId !== undefined && event.type === 'user/message' && event.data?.source?.exchangeId === exchangeId) foundMemExchange = true
          if (foundMemExchange && event.type === 'turn/start') return finishMem('found')
        }
        return finishMem('exhausted')
      }
    }
    const controller = ctx.sessionController
    const read = controller?.events ?? controller?.page
    if (typeof read !== 'function') {
      const inspect = controller?.inspect
      if (typeof inspect !== 'function') return undefined
      const seen = await inspect(sessionId, AbortSignal.timeout(RESUME_LOG_TIMEOUT_MS)).catch(() => undefined)
      return Array.isArray(seen?.events) ? seen.events : undefined
    }
    const signal = AbortSignal.timeout(RESUME_LOG_TIMEOUT_MS)
    const maxCutAttempts = visit ? 1 : 2
    try {
      for (let cutAttempt = 0; cutAttempt < maxCutAttempts; cutAttempt += 1) {
        const newest = []
        let throughSeq, beforeSeq, foundExchange = false, cutChanged = false
        const finish = outcome => {
          const chronological = newest.toReversed()
          Object.defineProperty(chronological, 'historyOutcome', { value: outcome })
          return chronological
        }
        for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
          signal.throwIfAborted()
          const page = await read.call(controller, {
            address: { kind: 'session', sessionId }, maxMessages: latestStop ? 4 : HISTORY_PAGE,
            ...(throughSeq === undefined ? {} : { throughSeq }),
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
          }, signal)
          if (!Number.isSafeInteger(page?.cursor) || page.cursor < -1 || !Array.isArray(page.records)
            || typeof page.hasMore !== 'boolean') throw new Error('invalid Session history page')
          if (throughSeq === undefined) throughSeq = page.cursor
          else if (page.cursor !== throughSeq) {
            if (cutAttempt + 1 < maxCutAttempts) { cutChanged = true; break }
            throw new Error('Session history cut changed')
          }
          const events = page.records.map(record => record?.event)
          let previous = -1
          for (const event of events) {
            if (!Number.isSafeInteger(event?.seq) || event.seq < 0 || event.seq > throughSeq
              || event.seq <= previous || (beforeSeq !== undefined && event.seq >= beforeSeq)
              || typeof event.type !== 'string') throw new Error('invalid Session history event order')
            previous = event.seq
          }
          for (const event of events.toReversed()) {
            if (visit) {
              if (visit(event)) return finish('found')
              continue
            }
            newest.push(event)
            if (newest.length > 200_000) return finish('budget_exhausted')
            if (latestStop && event.type === 'turn/end') return finish('found')
            if (replyTo !== undefined && event.type === 'user/message' && event.data?.source?.replyTo === replyTo) return finish('found')
            if (exchangeId !== undefined && event.type === 'user/message' && event.data?.source?.exchangeId === exchangeId) foundExchange = true
            if (foundExchange && event.type === 'turn/start') return finish('found')
          }
          if (!page.hasMore) return finish('exhausted')
          if (events.length === 0) throw new Error('empty unfinished Session history page')
          beforeSeq = events[0].seq
        }
        if (cutChanged) continue
        return finish('budget_exhausted')
      }
      throw new Error('Session history cut changed')
    } catch (error) {
      if (quietMissing && (error?.name === 'SessionPersistenceNotFoundError' || /not found|ENOENT/i.test(String(error?.message ?? error)))) {
        return undefined
      }
      rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'RESUME_HISTORY_UNKNOWN',
        text: 'Session history recovery stopped before finding its target or exhausting the frozen history cut.', sessionId })
      return undefined
    }
  }

  // 同一次核对复用当前交换的日志。跨回合或切换收发方时重新读取。
  async function restorePeerTrigger(sessionId, record, prefetchedEvents) {
    const trigger = record.trigger
    if (trigger?.role !== 'request' || trigger.work !== undefined || trigger.peerRequest === true || !trigger.exchangeId) {
      return { record, events: prefetchedEvents }
    }
    const events = prefetchedEvents ?? await logOf(sessionId, { exchangeId: trigger.exchangeId })
    const source = events?.findLast(event => event.type === 'user/message'
      && event.data?.source?.exchangeId === trigger.exchangeId && event.data.source.peerRequest === true)?.data.source
    return { record: source === undefined ? record : { ...record, trigger: { ...trigger, ...triggerOf(source) } }, events }
  }

  async function reconcilePeerEnded(sessionId, record, ended) {
    const asker = record.trigger
    const exchangeId = asker.exchangeId
    const sender = asker.senderSessionId
    if (!exchangeId || !sender || !rt.botOf(sender)) return true
    if (ended.reason?.kind === 'aborted' && ended.reason.reason?.kind === 'disposed') {
      update(sessionId, () => record)
      return false
    }
    const back = rt.chatOwners.get(asker.senderChatSessionId) === sender
      ? asker.senderChatSessionId
      : (asker.senderPart === undefined ? undefined : threadCurrentOfPart(rt.botOf(sender), asker.senderPart)) ?? rt.chatOf(sender)
    const sameReply = args => args?.role === 'reply' && args.replyTo === exchangeId && args.toId === sender
    if (Object.values(queued).some(list => list.some(item => sameReply(item.args)))) return true
    const agent = await rt.resolveAgent(back).catch(() => undefined)
    if ([...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
      .some(message => message.source?.replyTo === exchangeId)) return false
    const prior = await alreadyAnswered(record.botId, sender, back, undefined, undefined, exchangeId)
    if (prior.unknown || prior.answered) return prior.answered
    const name = rt.botOf(record.botId)?.name ?? 'The other Bot'
    const events = await logOf(sessionId, { exchangeId })
    if (events === undefined) {
      answerSender(rt, sessionId, asker, `${name} could not recover the answer to your question because its session log could not be read. The outcome is unknown; do not repeat completed work.`)
      return false
    }
    const turn = turnOf(events, exchangeId)
    if (turn === undefined) return false
    const reason = turn.reason
    if (reason?.kind === 'blocked') return true
    if (reason === undefined || reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason?.kind === 'disposed')) {
      return await resumeTurn(sessionId, record)
    }
    let answer = turn.texts.join('\n\n')
    if (reason.kind === 'error') answer = `${name} could not answer your message: its model call failed (${failureLine(turnFailure(reason.error))}). Do not retry right away.`
    else if (reason.kind === 'aborted') answer = `${name} was stopped before it could answer your message.`
    else if (reason.kind === 'max-tokens') answer = cutOffText(answer)
    else if (reason.kind === 'completed') {
      if (privateWorkReceiptStillPending(rt, sessionId, exchangeId, events)) return true
      const empty = answer.trim() === '' || answer.trim() === '[PASS]'
      if (empty && asker.replyOptional === true) return true
      if (empty) answer = `${name} ended without answering your question. No substantive answer was produced; the original work remains unfinished.`
    } else return false
    const long = answer.length > MESSAGE_INLINE_MAX ? await rt.attachLong(answer, `Answer from ${name}.txt`) : undefined
    await answerSender(rt, sessionId, asker, answer, long,
      reason.kind === 'completed' && substantivePeerReply(turn.texts.join('\n\n')) ? turn.terminalSeq : undefined)
    return Object.values(queued).some(list => list.some(item => sameReply(item.args)))
  }

  const isTerminalReason = reason => reason !== undefined && reason.kind !== 'interrupted'
    && !(reason.kind === 'aborted' && reason.reason?.kind === 'disposed')

  const whereFor = (asker) => {
    const sender = asker?.senderSessionId
    if (sender === undefined) return { sender: undefined, back: undefined, where: undefined }
    const back = rt.roomOf(asker.senderRoomId)?.sessions?.[sender]
    const senderChat = back === undefined && rt.chatOwners.get(asker.senderChatSessionId) === sender
      ? asker.senderChatSessionId
      : undefined
    // The answer would have gone to the part of the asking Bot's chat the request came
    // from, which is not its foreground chat when that part is a background one.
    const where = back ?? senderChat ?? (asker.senderPart === undefined ? undefined : threadCurrentOfPart(rt.botOf(sender), asker.senderPart)) ?? rt.chatOf(sender)
    return { sender, back, where }
  }

  async function deliveredAnswer(botId, sender, workId) {
    const delivered = rt.deliveredReplyOf?.(botId, sender, workId)
    if (delivered === undefined) {
      return { answered: rt.deliveredReplyOf === undefined && sender !== undefined && rt.wasReplyDelivered?.(botId, sender, workId) === true }
    }
    const file = delivered.files?.[0]
    const stored = file === undefined ? undefined : await rt.fileText(file, delivered.length)
    if (stored?.whole !== true) return { answered: true, text: delivered.text }
    // Delivery warnings are prepended to the preview and included in its declared length.
    const prefixLength = (delivered.length ?? stored.text.length) - stored.text.length
    const prefix = prefixLength > 0 ? delivered.text.slice(0, prefixLength) : ''
    return { answered: true, text: prefix + stored.text }
  }

  // 仅并发中的核对共用同一份只读快照。归还租约后不缓存会话正文或“未找到”的旧结论。
  const readingReplies = new Map()
  function replyIndex(events, cursor) {
    if (!Array.isArray(events) || (cursor !== undefined && cursor !== events.length-1)) return
    const entries = new Map()
    for (let i = 0; i < events.length; i++) {
      const e = events[i]
      if (e?.seq !== i || typeof e.type !== 'string') return
      if (e.type !== 'user/message') continue
      if (!e.data || typeof e.data !== 'object' || !Array.isArray(e.data.content)) return
      const s = e.data.source
      if (!s?.replyTo) continue
      const raw = textOf(e.data?.content)
      const body = raw.replace(/^\[(?:Reply from |Message from |Internal peer receipt)[^\r\n]*\]\r?\n/u,'')
        .replace(/^\[Host instruction\] [^\r\n]*\r?\n\[Original peer result follows\.\]\r?\n/u,'').trim()
      const sender = s.kind === SOURCE_KIND && s.role === 'reply' && !s.abandoned && s.audience !== 'user'
        && !s.peerNotice && !s.workAlert && typeof s.exchangeId === 'string' && s.exchangeId !== ''
        && substantivePeerReply(body) && !isSyntheticPeerFailure({ text:body },s)
        ? s.senderSessionId : undefined
      if (!sender || entries.has(s.replyTo) && entries.get(s.replyTo) !== sender) entries.set(s.replyTo,null)
      else entries.set(s.replyTo,sender)
    }
    return entries
  }
  async function readReplies(id) {
    const live = ctx.get('sessions')?.get?.(id) ?? ctx.get('agents')?.get?.(id)?.session
    if (live?.id === id && typeof live.snapshotEvents === 'function') {
      const found = replyIndex(live.snapshotEvents(),Number.isSafeInteger(live.seq) ? live.seq-1 : undefined)
      if (found) return found
    }
    const query = ctx.get('sessionQuery')
    if (typeof query?.observeSession !== 'function') return
    // 同一个在途核对最多补读一次。只重试观察超时，不把残缺快照、归属冲突或普通取消当作超时。
    for (let attempt = 0; attempt < 2; attempt++) {
      if (stopped || rt.readOnly() !== undefined) return
      const signal = AbortSignal.timeout(RESUME_LOG_TIMEOUT_MS)
      let cut, timedOut = false
      try {
        cut = await query.observeSession(id,{ signal,projectionMode:'none' })
      } catch (error) {
        if (!signal.aborted && error?.name !== 'TimeoutError' && error?.code !== 'ETIMEDOUT') throw error
        timedOut = true
      }
      try {
        if (!timedOut && !signal.aborted) {
          if (stopped || rt.readOnly() !== undefined || cut?.header?.id !== id || !Number.isSafeInteger(cut.cursor)) return
          return replyIndex(cut.events,cut.cursor)
        }
      } finally { cut?.[Symbol.dispose]?.() }
      if (attempt || stopped || rt.readOnly() !== undefined) return
      rt.noteFailure?.({ level:'warn', source:'turn', code:'PEER_RECOVERY_READ_TIMEOUT',
        text:'Peer recovery history read timed out. Retrying once.' })
    }
  }
  async function hasReply(id,exchangeId,owner) {
    let rows
    try {
      if (!readingReplies.has(id)) {
        readingReplies.set(id,readReplies(id).finally(()=>readingReplies.delete(id)))
      }
      rows = await readingReplies.get(id)
    } catch { /* 下方保留原有恢复记录。 */ }
    if (rows) {
      if (!rows.has(exchangeId)) return false
      if (rows.get(exchangeId) === owner) return true
    }
    rt.noteFailure?.({ level:'warn', source:'turn', code:'PEER_RECOVERY_UNCERTAIN', sessionId:id,
      text:'The original recipient history was incomplete or ambiguous. The checkpoint was retained without resending.' })
    return undefined
  }
  async function alreadyAnswered(botId, sender, where, back, roomId, workId) {
    const delivered = await deliveredAnswer(botId, sender, workId)
    if (delivered.answered) return delivered
    if (where === undefined) return { answered:false, unknown:true }
    let uncertain = false
    const segments = back === undefined
      ? (threadOfPart(rt.botOf(sender), where)?.segments ?? [])
      : (rt.roomOf(roomId)?.segments?.[sender] ?? [])
    const targets = new Set([where, ...segments.map(entry=>entry.sessionId).reverse()])
    for (const id of targets) {
      if (!id) { uncertain=true; continue }
      const found = await hasReply(id,workId,botId)
      if (found) return {answered:true}
      if (found === undefined) uncertain=true
      if (stopped || rt.readOnly() !== undefined) return {answered:false,unknown:true}
    }
    // 查旧段期间正常路径可能已追加真实回执，提交前再查一次。
    const updated = await deliveredAnswer(botId,sender,workId)
    return updated.answered ? updated : {answered:false,unknown:uncertain}
  }

  // A turn that ended while DS Bot was not watching it: its answer may exist and never
  // have gone to the Bot that waits for it. The Session's durable log says what it did;
  // the work it was for is settled once, the way a finished turn settles it.
  async function reconcileEnded(sessionId, record, ended, prefetchedEvents) {
    if (ended.reason?.kind === 'yielded') return false
    const peer = await restorePeerTrigger(sessionId, record, prefetchedEvents)
    record = peer.record
    const trigger = record.trigger
    if (trigger === undefined) return true
    if (trigger.role === 'request' && trigger.peerRequest === true && trigger.work === undefined && trigger.audience !== 'user') {
      return await reconcilePeerEnded(sessionId, record, ended)
    }
    const workId = rt.workOf(trigger)
    const ownsPrimary = rt.ownsWork(record.botId, workId)
    const hasOwnedWork = ownsPrimary || Object.values(rt.state?.works ?? {}).some(work => work.to === record.botId)
    if (!hasOwnedWork) return true
    const exchangeId = trigger.exchangeId
    if (exchangeId === undefined) return true
    const primaryAsker = ownsPrimary ? rt.workAsker(workId) : undefined
    const primarySender = primaryAsker?.senderSessionId
    const canSettlePrimary = ownsPrimary && primarySender !== undefined && rt.botOf(primarySender) !== undefined
    const name = rt.botOf(rt.selfOf(sessionId))?.name ?? rt.botOf(record.botId)?.name ?? 'The other Bot'
    // DSH stopped that turn as it shut down: it is picked up at the next start.
    if (ended.reason?.kind === 'aborted' && ended.reason.reason?.kind === 'disposed') {
      update(sessionId, () => record)
      return false
    }
    const events = peer.events ?? await logOf(sessionId, { exchangeId })
    if (events === undefined) {
      if (!canSettlePrimary) return
      const delivered = await deliveredAnswer(record.botId, primarySender, workId)
      if (delivered.answered) {
        rt.closeWork?.(workId, name, delivered.text || rt.answerText(workId, '', name))
        return
      }
      // The record of that work cannot be read: whether it answered cannot be
      // established. The sender is told that, and the work is not run again.
      const why = 'the record of that work could not be read'
      const text = `${name} could not answer your message: ${why}, so what it did is unknown (its session is ${sessionId}). It may have done part of the work. Tell the user if it matters; do not run the work again without asking.`
      const room = rt.roomOf((rt.activeRoomOf?.(sessionId) ?? rt.groupOwners.get(sessionId))?.roomId)
      rt.noteFailure?.({
        level: 'warn',
        source: 'turn',
        text: `the result of the work ${name} was given is unknown`,
        bot: name,
        where: room === undefined ? 'own chat' : `group "${room.name}"`,
        sessionId,
      })
      answerSender(rt, sessionId, primaryAsker, text)
      return
    }
    const turn = turnOf(events, exchangeId)
    // The request was never taken up: it is still waiting, and the delivery that is
    // waiting for it keeps what it had.
    if (turn === undefined) return
    const said = turn.texts.join('\n\n')
    let primarySettled = !canSettlePrimary
    if (canSettlePrimary) {
      // The answer went up in another run (even before a part switch): the work closes
      // with what it said, and nothing is sent twice.
      const { sender, back, where } = whereFor(primaryAsker)
      const answered = await alreadyAnswered(record.botId, sender, where, back, primaryAsker.senderRoomId, workId)
      if (answered.unknown) return false
      if (answered.answered) {
        rt.closeWork?.(workId, name, answered.text || rt.answerText(workId, said, name))
        primarySettled = true
      }
    }
    const reason = turn.reason
    // A turn that went on to a fresh part goes on there; it is not settled here.
    if (reason?.kind === 'blocked') return true
    // The turn was cut off before it finished: the work is picked up again, as after
    // a restart that cut it off.
    if (reason === undefined || reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason?.kind === 'disposed')) {
      if (!primarySettled) return await resumeTurn(sessionId, record)
      return true
    }
    const failure = reason.kind === 'error' ? turnFailure(reason.error) : undefined
    const dedupKey = failure !== undefined
      ? `reconcile:${sessionId}:${turn.turn ?? ''}:error:${failure.requestId ?? failure.code}`
      : reason.kind === 'aborted'
        ? `reconcile:${sessionId}:${turn.turn ?? ''}:aborted`
        : undefined
    const settleFailureOrAbort = (asker) => {
      if (failure !== undefined) {
        answerSender(rt, sessionId, asker, `${name} could not answer your message: its model call failed (${failureLine(failure)}). Tell the user if it matters; do not retry right away.`, undefined, { failure, dedupKey })
      } else {
        // The turn was stopped before it could answer: the sender is told, as it is told
        // when DS Bot watches the turn end.
        answerSender(rt, sessionId, asker, `${name} was stopped before it could answer your message.`, undefined, { dedupKey })
      }
    }
    if (reason.kind === 'error' || reason.kind === 'aborted') {
      if (!primarySettled) settleFailureOrAbort(primaryAsker)
      const seen = new Set([workId, exchangeId])
      let unsettled = false
      for (const took of turn.took) {
        if (took?.kind !== SOURCE_KIND || (took.role !== 'request' && took.role !== 'stopped') || took.audience === 'user') continue
        const joinedId = took.exchangeId
        if (typeof joinedId !== 'string' || joinedId === '' || seen.has(joinedId)) continue
        seen.add(joinedId)
        if (!rt.ownsWork(record.botId, joinedId)) continue
        const joinedAsker = rt.workAsker(joinedId)
        const { sender, back, where } = whereFor(joinedAsker)
        if (sender === undefined || rt.botOf(sender) === undefined) continue
        const answered = await alreadyAnswered(record.botId, sender, where, back, joinedAsker.senderRoomId, joinedId)
        if (answered.unknown) { unsettled=true; continue }
        if (answered.answered) {
          rt.closeWork?.(joinedId, name, answered.text || rt.answerText(joinedId, '', name))
          continue
        }
        settleFailureOrAbort(joinedAsker)
      }
      return !unsettled
    }
    if (!primarySettled) {
      const cutOff = reason?.kind === 'max-tokens'
      const withoutText = cutOff && turn.texts.length === 0
      if (cutOff) {
        rt.noteCutOffTurn?.(sessionId, { withoutText })
        const context = events.findLast(event => event?.type === 'request/context')?.data
        const ref = context?.provider && context?.model ? `${context.provider}/${context.model}` : undefined
        const room = rt.roomOf((rt.activeRoomOf?.(sessionId) ?? rt.groupOwners.get(sessionId))?.roomId)
        rt.noteFailure?.({
          level: 'warn',
          source: 'turn',
          code: 'MAX_TOKENS',
          text: `${withoutText
            ? 'the turn was cut off at the output limit before it wrote anything'
            : 'the turn was cut off at the output limit, so its answer is not complete'}${ref ? ` (${ref})` : ''}`,
          bot: name,
          where: room === undefined ? 'own chat' : `group "${room.name}"`,
          sessionId,
        })
      }
      const answer = cutOff ? cutOffText(said) : said
      if (reason.kind === 'completed' && privateWorkReceiptStillPending(rt, sessionId, workId, events)) return true
      if (rt.waitsWork(workId)) rt.holdWork(workId, answer, reason.kind === 'completed' ? trigger : undefined)
      else if (await rt.preparePeerReply?.(workId) === false) return false
      else if (!rt.holdPeerReply?.(workId, substantivePeerReply(said))) {
        const text = rt.answerText(workId, answer, name)
        const long = text.length > MESSAGE_INLINE_MAX ? await rt.attachLong(text, `Answer from ${name}.txt`) : undefined
        if (!rt.holdPeerReply?.(workId, substantivePeerReply(said))) await answerSender(rt, sessionId, primaryAsker, text, long,
          reason.kind === 'completed' && substantivePeerReply(said) ? turn.terminalSeq : undefined)
      }
    }
    // A request that steered into this turn is answered in a turn of its own; a crash
    // after the completed turn/end but before that delivery left it open.
    return await recoverJoinedRequests(sessionId, record, turn, events, name)
  }

  // Requests the turn read as steering are handed back to the Bot in a turn of their
  // own when the turn ends. A crash between a successful turn/end reaching disk and
  // that delivery leaves them open, and the caller or parent waits forever. The durable
  // log still holds them, so each is delivered again in the same conversation — with
  // the attachments and the work it came with — unless it was already handed back, taken
  // up, or answered before the crash.
  async function recoverJoinedRequests(sessionId, record, turn, events, name) {
    const bot = rt.botOf(record.botId)
    if (bot === undefined) return
    let unsettled = false
    const seen = new Set([rt.workOf?.(record.trigger), record.trigger?.exchangeId])
    for (const source of turn.took) {
      if (source?.kind !== SOURCE_KIND) continue
      if (source.role !== 'request' && source.role !== 'stopped') continue
      if (source.audience === 'user') continue
      const exchangeId = source.exchangeId
      if (typeof exchangeId !== 'string' || exchangeId === '' || seen.has(exchangeId)) continue
      seen.add(exchangeId)
      // A request whose work is gone was closed, or answered, in another run.
      if (source.role === 'request' && !rt.ownsWork(record.botId, exchangeId)) continue
      const sender = source.senderSessionId
      if (sender === undefined || rt.botOf(sender) === undefined) continue
      // Handed back after this turn ended: it is already in the Session's log, and the
      // restart resend or its own inbox moves it; an earlier or later turn took it up.
      if (turn.end !== undefined && events.some(event => event.seq !== undefined && event.seq > turn.end
        && event.type === 'user/message'
        && (event.data?.source?.exchangeId === exchangeId
          || event.data?.source?.joined?.some(item => item?.info?.exchangeId === exchangeId)))) continue
      if (rt.unreadOf?.(sessionId)?.some(args => args.exchangeId === exchangeId)) continue
      // The reply went out in another run: the work closes with what it said, and the
      // Bot is not asked again.
      if (source.role === 'request') {
        const asker = rt.workAsker(exchangeId)
        if (asker !== undefined) {
          const { back, where } = whereFor(asker)
          const answered = await alreadyAnswered(record.botId, sender, where, back, asker.senderRoomId, exchangeId)
          if (answered.unknown) { unsettled=true; continue }
          if (answered.answered) {
            rt.closeWork?.(exchangeId, name, answered.text || rt.answerText(exchangeId, '', name))
            continue
          }
        }
      }
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      const saved = turn.messages?.[exchangeId]
      const content = Array.isArray(saved?.content) ? saved.content : []
      const text = typeof saved?.text === 'string'
        ? saved.text
        : textOf(content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
      const images = content.filter(block => block?.type === 'image' && block.attachment !== undefined).map(block => block.attachment)
      const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
      // The checks above awaited, so the normal path may have committed this exchange,
      // started a live turn for it, or closed its work in the meantime. Check once more
      // with nothing awaited between here and the delivery: a queued note, an inbox
      // entry, or a live turn holding the same exchange means it was already handed back,
      // and a closed work has nothing left to answer.
      const liveEntry = rt.live?.get(sessionId)
      const liveHeld = [
        liveEntry?.info,
        liveEntry?.pending,
        liveEntry?.carry?.info,
        ...(liveEntry?.joined ?? []).map(joined => joined?.info),
        ...(liveEntry?.pending?.joined ?? []).map(joined => joined?.info),
        ...(liveEntry?.carry?.joined ?? []).map(joined => joined?.info),
      ]
      const alreadyHandedBack = rt.unreadOf?.(sessionId)?.some(args => args.exchangeId === exchangeId) === true
        || [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
          .some(message => message?.source?.exchangeId === exchangeId
            || message?.source?.joined?.some(item => item?.info?.exchangeId === exchangeId))
        || liveHeld.some(item => item?.exchangeId === exchangeId)
      const workOpen = source.role !== 'request'
        || (rt.ownsWork(record.botId, exchangeId) && rt.workAsker(exchangeId) !== undefined)
      if (alreadyHandedBack || !workOpen) continue
      try {
        await rt.deliver({
          fromId: sender,
          toId: record.botId,
          sessionId,
          text,
          role: source.role,
          exchangeId,
          deferred: true,
          ...(source.senderPart ? { fromPart: source.senderPart } : {}),
          ...(source.senderRoomId ? { fromRoomId: source.senderRoomId } : {}),
          ...(source.roomId ? { roomId: source.roomId } : {}),
          ...(source.askedBy ? { askedBy: source.askedBy } : {}),
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
        })
      } catch (error) {
        unsettled=true
        rt.warn('ds-bot: handing a steered request back to %s failed: %s', name, error)
      }
    }
    return !unsettled
  }

  // Checks whether the work or reply-expecting trigger a stale inflight turn names has
  // already been answered in the pair ledger or the asker's session log. For a
  // continuation turn (`role: 'reply' | 'report' | 'resume'`), the owed answer is the
  // upstream work and its asker, never the child reply that triggered the turn.
  async function settleDeliveredTrigger(record, trigger) {
    const workId = rt.workOf(trigger)
    if (workId !== undefined) {
      const owns = rt.ownsWork(record.botId, workId)
      const asker = owns ? rt.workAsker(workId) : undefined
      const sender = asker?.senderSessionId
        ?? (trigger.role === 'request' && trigger.audience !== 'user' ? trigger.senderSessionId : undefined)
      const name = rt.botOf(record.botId)?.name ?? 'The other Bot'
      if (owns && asker !== undefined && sender !== undefined && rt.botOf(sender) !== undefined) {
        const { back, where } = whereFor(asker)
        const answered = await alreadyAnswered(record.botId, sender, where, back, asker.senderRoomId, workId)
        if (answered.unknown) return 'unknown'
        if (answered.answered) {
          rt.closeWork?.(workId, name, answered.text || rt.answerText(workId, '', name))
          return true
        }
        return false
      }
      const delivered = await deliveredAnswer(record.botId, sender, workId)
      if (delivered.answered) {
        if (owns) rt.closeWork?.(workId, name, delivered.text || rt.answerText(workId, '', name))
        return true
      }
      if (sender && record.botId && rt.board?.isPeerWorkTerminal?.(workId, sender, record.botId)) {
        return true
      }
      return false
    }
    if (trigger.role === 'stopped' && trigger.exchangeId !== undefined && trigger.senderSessionId !== undefined) {
      return rt.wasReplyDelivered?.(record.botId, trigger.senderSessionId, trigger.exchangeId) === true
    }
    return false
  }

  async function settleEnded(sessionId, record, ended, events) {
    if (record.trigger?.role === 'board' && record.trigger.exchangeId?.startsWith('board-')) return true
    const task = rt.taskOwners?.has(sessionId)
    let reconciled = false
    if (!task || isTerminalReason(ended.reason)) {
      reconciled = await reconcileEnded(sessionId, record, ended, events).catch((error) => {
        rt.warn('ds-bot: settling the work of %s failed: %s', sessionId, error)
        return false
      }) === true
    }
    if (task) {
      // 只确认了执行结束。派单方的收件状态尚不明时，保留原检查点和任务所有权。
      if (!reconciled && (record.trigger?.role === 'request' || record.trigger?.work)) return false
      await rt.reconcileEndedTask?.(sessionId, ended).catch(error => rt.warn('ds-bot: settling task %s failed: %s', sessionId, error))
      if (isTerminalReason(ended.reason) && ended.reason?.kind !== 'yielded') return true
    }
    return reconciled
  }

  function cutoverItems(events, entries) {
    if (!entries?.length) return []
    const outstanding = new Map(entries.map(row => [row.id, row]))
    const originals = new Map()
    const queues = { 'next-turn': [], 'next-step': [] }
    for (const ev of events) {
      if (ev.type === 'user/message') outstanding.delete(ev.data.id)
      if (ev.type !== 'agent/inbox/spliced') continue
      const queue = queues[ev.data.target]
      const removed = queue?.splice(ev.data.start, ev.data.removedCount ?? 0, ...ev.data.inserted) ?? []
      for (const item of removed) {
        const row = outstanding.get(item.id)
        if (row && ev.seq > row.cutSeq) outstanding.delete(item.id)
      }
      for (const item of ev.data.inserted) {
        const row = outstanding.get(item.id)
        if (!row) continue
        if (ev.seq < row.cutSeq) originals.set(item.id, item)
        else if (ev.seq > row.cutSeq) outstanding.delete(item.id)
      }
    }
    return [...outstanding.values()].filter(row => originals.has(row.id)).map(row => ({ ...row, message: originals.get(row.id) }))
  }

  const recoveryFlushedIds = new Set()
  let cachedSessionListAt = 0
  let cachedSessionRecords
  let cachedSessionListPromise = null
  async function coldInboxKnownEmpty(id) {
    try {
      if (ctx.get('sessions')?.get?.(id) !== undefined || ctx.get('agents')?.get?.(id) !== undefined) return false
      const cache = ctx.get('sessionProjectionCache')
      const query = ctx.get('sessionQuery')
      if (cache?.cachedSnapshot === undefined || typeof query?.listSessions !== 'function') return false
      if (cachedSessionRecords === undefined || Date.now() - cachedSessionListAt > 10_000) {
        if (cachedSessionListPromise === null) {
          cachedSessionListPromise = (async () => {
            const map = new Map()
            for (const rec of await query.listSessions()) map.set(rec.header.id, rec)
            cachedSessionRecords = map
            cachedSessionListAt = Date.now()
            return map
          })().finally(() => { cachedSessionListPromise = null })
        }
        await cachedSessionListPromise
      }
      const record = cachedSessionRecords.get(id)
      if (record === undefined || !record.persisted || record.live) return false
      const snap = cache.cachedSnapshot(record.header, ['inbox'])
      if (snap?.values === undefined || !Object.hasOwn(snap.values, 'inbox')) return false
      const pending = snap.values.inbox
      return !(pending?.['next-turn']?.length > 0) && !(pending?.['next-step']?.length > 0)
    } catch {
      return false
    }
  }
  const coldEmptyVerified = new Set()
  async function recoverMemberInbox(id, upgrade, prepareOnly = false, { activeRecovery = false } = {}) {
    if (stopped || rt.readOnly() !== undefined || !rt.isBotSession(id)) return
    const recIds = recoveryIds(id)
    if (prepareOnly && recIds.size === 0) return true
    try {
      let agent = ctx.get('agents').get(id)
      if (!agent && !upgrade[id]?.length) {
        // 已暂停/已中断的后台任务线程若无待恢复项或队列升级项，冷启动绝不整本解压其 .zstd 日志并常驻内存。
        if (!activeRecovery && recIds.size === 0 && rt.taskOwners?.has(id)) {
          const ownerInfo = rt.taskOwners.get(id)
          const taskRow = rt.botOf(ownerInfo?.botId)?.tasks?.find(task => task?.sessionId === id)
          if (taskRow && taskRow.status !== 'running') {
            coldEmptyVerified.add(id)
            return true
          }
        }
        if (recIds.size === 0 && (coldEmptyVerified.has(id) || await coldInboxKnownEmpty(id))) {
          coldEmptyVerified.add(id)
          return true
        }
        const snapshot = await ctx.get('sessionQuery').observeSession(id, { signal: AbortSignal.timeout(RESUME_LOG_TIMEOUT_MS) })
        try {
          const pending = snapshot.projections?.values?.inbox
          if (!pending?.['next-turn']?.length && !pending?.['next-step']?.length) {
            const index = scheduleDirectRecoveryIndex(snapshot.events, id)
            const lineage = inspectScheduleHistory(snapshot.events, id, index)
            reconcileScheduleOutcomes(id, lineage)
            let actionable = false
            for (const inputId of recoveryIds(id)) {
              const result = interruptedSchedule(snapshot.events, id, new Set([inputId]), undefined, { index, lineage })
              if (result.state === 'recoverable') actionable = true
              else if (result.state === 'unknown') retainUnverifiedSchedule(id, inputId, result, lineage)
            }
            if (!actionable) {
              coldEmptyVerified.add(id)
              return
            }
          }
        } finally { snapshot[Symbol.dispose]() }
      }
      agent ??= await rt.resolveAgent(id)
      if (stopped || !rt.isBotSession(id)) return
      if (!rt.state.questions?.[id] && !rt.state.views?.[id] && !recoveryApprovalSessions.has(id)) {
        const journal = agent.session.snapshotEvents()
        const index = scheduleDirectRecoveryIndex(journal, id)
        const lineage = inspectScheduleHistory(journal, id, index)
        reconcileScheduleOutcomes(id, lineage)
        let appended = 0
        const planned = new Set()
        const activeTurn = agent.status === 'running' ? journal.findLast(e => e.type === 'turn/start')?.data.turn : undefined
        const autoRecoveredTurns = new Set(
          [...(agent.inbox.nextTurn ?? []), ...(agent.inbox.nextStep ?? [])]
            .filter(m => m.source?.autoRecoveredDirect?.version === 1)
            .flatMap(m => [m.source.originTurn, m.source.previousTurn, m.source.autoRecoveredDirect.originTurn].filter(Number.isSafeInteger)),
        )
        for (const inputId of recoveryIds(id)) {
          const recovery = interruptedSchedule(journal, id, new Set([inputId]), activeTurn, { index, lineage })
          if (recovery.state === 'recoverable' && !planned.has(recovery.message.id)) {
            planned.add(recovery.message.id)
            if (!agent.inbox.locate(recovery.message.id)) { agent.inbox.append('next-turn', recovery.message); appended++ }
          } else if (recovery.state === 'unknown' && !autoRecoveredTurns.has(recovery.turn)) {
            retainUnverifiedSchedule(id, inputId, recovery, lineage)
          }
        }
        const pendingRecoveries = [...(agent.inbox.nextTurn ?? []), ...(agent.inbox.nextStep ?? [])].filter(m => m.source?.scheduleRecovery?.version === 1)
        if (appended || pendingRecoveries.some(m => !recoveryFlushedIds.has(m.id))) {
          if (!await ctx.get('sessions').flush(agent.session)) throw new Error('interrupted schedule continuation persistence unacknowledged')
          for (const message of pendingRecoveries) recoveryFlushedIds.add(message.id)
        }
      }
      if (prepareOnly) return true
      if (!upgrade[id]?.length && !agent.inbox.hasPending) return
      for (const { target, message } of (upgrade[id]?.length ? cutoverItems(agent.session.snapshotEvents(), upgrade[id]) : [])) {
        if (!agent.inbox.locate(message.id)) agent.inbox.append(target, message)
      }
      if (upgrade[id]?.length && !await ctx.get('sessions').flush(agent.session)) throw new Error('upgrade queue persistence unacknowledged')
      if (stopped || rt.readOnly() !== undefined) return
      await pruneExpiredUnreadRequests(rt, agent)
      if (hasExpiredInput(agent) || !agent.inbox.hasPending || agent.status !== 'idle' || rt.state.questions?.[id] || rt.state.views?.[id] || recoveryApprovalSessions.has(id)) return
      const journal = agent.session.snapshotEvents()
      const end = journal.findLast(ev => ev.type === 'turn/end')
      const reason = end?.data.reason
      if (reason?.kind === 'blocked' || (reason?.kind === 'aborted' && ['user', 'parent'].includes(reason.reason?.kind))) {
        const newInput = journal.findLast(ev => ev.type === 'agent/inbox/spliced' && ev.data.inserted.some(msg => msg.source?.kind === 'user'))
        if ((newInput?.seq ?? -1) <= end.seq) return
      }
      if (!stopped && !recoveredQueueWakes.has(id) && agent.inbox.hasPending && inboxMatches(id, agent) &&
          !onlyRetainedGates(agent.inbox) && agent.phase.kind === 'idle') {
        rt.balancePriority(agent)
        recoveredQueueWakes.add(id)
        agent.wakeDriver()
      }
    } catch (error) {
      rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUE_RECOVERY_CHECK_FAILED',
        text: 'Could not reconcile this session inbox at startup: ' + String(error?.message ?? error), sessionId: id })
      return false
    }
    return true
  }

  let startupRecoveryStarted = false
  async function resumeAll() {
    if (startupRecoveryStarted) return true
    if (stopped || rt.readOnly() !== undefined) return false
    if (!ctx.get('agents') || !ctx.get('sessions') || !ctx.get('sessionQuery')) return false
    await rt.load()
    if (!ctx.get('agents') || !ctx.get('sessions') || !ctx.get('sessionQuery')) return false
    if (stopped || rt.readOnly() !== undefined) return false
    if (startupRecoveryStarted) return true
    // 生产桌面启动时优先让前台主会话完成首屏打开，再恢复后台多席长日志（无头模式 12s 自动放行，单测零等待）。
    const isProdBoot = !process.env.NODE_TEST_CONTEXT && !process.env.DS_BOT_CHECK
    if (isProdBoot) {
      const bootOrigin = Number.isFinite(globalThis.__dsbotBootAt) ? globalThis.__dsbotBootAt : Date.now()
      const uiGateDeadline = bootOrigin + 12_000
      while (!stopped && rt.readOnly() === undefined) {
        const now = Date.now()
        const openedAt = globalThis.__dsbotUiMainOpenedAt
        if ((Number.isFinite(openedAt) && now - openedAt >= 1_500) || now >= uiGateDeadline) break
        await new Promise((resolve) => {
          const waitTimer = setTimeout(resolve, 150)
          waitTimer.unref?.()
        })
      }
      if (stopped || rt.readOnly() !== undefined) return false
      if (startupRecoveryStarted) return true
    }
    startupRecoveryStarted = true
    // 区分上次退出时仍在执行的回合与更早保留的恢复记录。两者都要核对。
    const justInterrupted = new Set(Object.keys(interrupted.turns))
    const { queued: dropped } = interrupted
    interrupted = { turns: {}, queued: {}, scheduleRecoveries: {}, recoveryTurns: [] }
    const pending = queued
    queued = {}
    const seenPendingExchanges = new Set()
    for (const [oldId, list] of Object.entries(pending)) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const exId = item?.args?.exchangeId
        if (exId === undefined || seenPendingExchanges.has(exId) || taken?.has(exId) === true || rt.botOf(item.args.toId) === undefined) continue
        seenPendingExchanges.add(exId)
        const key = sessionFor(oldId, item.args) ?? oldId
        queued = { ...queued, [key]: [...(queued[key] ?? []), item] }
      }
    }
    persist()
    let upgrade = {}
    try { upgrade = JSON.parse(readFileSync(join(home, 'queue-cutover-v1.json'), 'utf8')).sessions ?? {} }
    catch (error) { if (error.code !== 'ENOENT') rt.warn('ds-bot: invalid queue upgrade record: %s', error.message) }
    const deliveries = new Map()
    const keepTaskSessions = new Set()
    const seenDroppedExchanges = new Set()
    for (const [oldId, list] of Object.entries(dropped)) for (const item of Array.isArray(list) ? list : []) {
      const exId = item?.args?.exchangeId
      if (!exId || seenDroppedExchanges.has(exId) || taken?.has(exId) || rt.botOf(item.args.toId) === undefined) continue
      seenDroppedExchanges.add(exId)
      recoveryTargets.set(exId, { sessionId:oldId, args:item.args })
      const target = sessionFor(oldId, item.args)
      if (target === undefined) {
        const { toId, taskId, role } = item.args
        if (taskId && role !== 'task-report') {
          const task = rt.botOf(toId)?.tasks?.find(t => t.id === taskId)
          if (task && rt.taskOwners?.get(task.sessionId)?.taskId === taskId) keepTaskSessions.add(task.sessionId)
        }
        rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUED_RECIPIENT_UNVERIFIED',
          text: 'Cannot verify the original recipient. Delivery remains queued for review.' })
        continue
      }
      const group = deliveries.get(target) ?? []
      group.push(item); deliveries.set(target, group)
    }
    const ids = [...new Set([
      ...[...pendingRecoveryTurns.values()].map(row => row.sessionId),
      ...Object.keys(scheduleRecoveries),
      ...deliveries.keys(),
      ...Object.keys(upgrade),
      ...rt.chatOwners.keys(),
      ...rt.groupOwners.keys(),
      ...(rt.taskOwners ? rt.taskOwners.keys() : []),
    ])]
    // 先处理现役会话和未决恢复项，再核对其余会话。生产桌面分别使用 2 路和 1 路。
    const hotSessionIds = new Set()
    for (const row of pendingRecoveryTurns.values()) if (row?.sessionId) hotSessionIds.add(row.sessionId)
    for (const key of deliveries.keys()) hotSessionIds.add(key)
    for (const key of Object.keys(upgrade)) if (upgrade[key]?.length) hotSessionIds.add(key)
    const currentBotChats = new Set()
    for (const botId of Object.keys(state.bots ?? {})) {
      const currentChat = rt.chatOf?.(botId)
      if (currentChat) {
        hotSessionIds.add(currentChat)
        currentBotChats.add(currentChat)
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      for (const sid of Object.values(room?.sessions ?? {})) {
        if (typeof sid === 'string' && sid) hotSessionIds.add(sid)
      }
    }
    const isHot = id => !rt.isLegacyGroupContext(id) && (
      Boolean(ctx.get('agents').get(id)) || hotSessionIds.has(id) || recoveryIds(id).size > 0
    )
    const isHumanRecoveryRecord = rec => Boolean(rec?.nativeHuman || (rec?.trigger === undefined && !rec?.scheduleOrigin && rec?.roomId === undefined))
    const hasHumanRecovery = sid => recordsOf(sid).some(([, row]) => isHumanRecoveryRecord(row?.record))
    const hasCurrentWork = id => justInterrupted.has(id) || deliveries.has(id)
    const tier1 = ids.filter(isHot)
    tier1.sort((a, b) => {
      const aHum = Number(hasHumanRecovery(a))
      const bHum = Number(hasHumanRecovery(b))
      if (bHum !== aHum) return bHum - aHum
      const aMain = Number((rt.isMain?.(rt.selfOf?.(a)) ?? rt.isMainBot?.(rt.selfOf?.(a))) === true)
      const bMain = Number((rt.isMain?.(rt.selfOf?.(b)) ?? rt.isMainBot?.(rt.selfOf?.(b))) === true)
      if (bMain !== aMain) return bMain - aMain
      // Prioritize active bot own-chat sessions ahead of archived segments and room sessions on startup recovery.
      const aCur = Number(currentBotChats.has(a))
      const bCur = Number(currentBotChats.has(b))
      if (bCur !== aCur) return bCur - aCur
      // 同一优先级下，旧记录多的会话不应挡住刚中断的工作或未收取的派单。
      const work = Number(hasCurrentWork(b)) - Number(hasCurrentWork(a))
      if (work) return work
      const aLive = Number(Boolean(ctx.get('agents').get(a)))
      const bLive = Number(Boolean(ctx.get('agents').get(b)))
      if (bLive !== aLive) return bLive - aLive
      const aRec = recordsOf(a).length + (deliveries.get(a)?.length ?? 0)
      const bRec = recordsOf(b).length + (deliveries.get(b)?.length ?? 0)
      return bRec - aRec
    })
    const tier2 = ids.filter(id => !isHot(id))
    tier2.sort((a, b) => Number(rt.isLegacyGroupContext(a)) - Number(rt.isLegacyGroupContext(b)))
    const firstObserved = firstTurn
    const processOne = async (sessionId) => {
      try {
        if (rt.isLegacyGroupContext(sessionId)) {
          if (recordsOf(sessionId).some(([, { record }]) => Number.isSafeInteger(record.startSeq) &&
              record.trigger === undefined && record.approval === undefined &&
              record.scheduleOrigin === undefined && record.scheduleInputId === undefined)) {
            const snapshot = await ctx.get('sessionQuery').observeSession(sessionId, { signal: AbortSignal.timeout(RESUME_LOG_TIMEOUT_MS) })
            try { retireSettledDirectRecovery(sessionId, snapshot.events) }
            finally { snapshot[Symbol.dispose]() }
          }
          if (stopped || rt.readOnly() !== undefined) return
          if (rt.pendingGroupContextReview(sessionId)) rt.noteFailure?.({ level: 'warn', source: 'turn',
            code: 'GROUP_CONTEXT_REVIEW', sessionId, text: 'An earlier group turn was retained for context review.' })
          return
        }
        const records = [...recordsOf(sessionId)].sort(([, a], [, b]) =>
          Number(isHumanRecoveryRecord(b?.record)) - Number(isHumanRecoveryRecord(a?.record)),
        )
        const resume = []
        for (const [key, { record }] of records) {
          const first = firstObserved?.get(sessionId)
          if (first?.type === 'turn/end' && (record.turn === undefined || first.turn === record.turn)) {
            if (await settleEnded(sessionId, record, first) === true) { pendingRecoveryTurns.delete(key); persist() }
          } else if (first === undefined && ctx.get('agents')?.get?.(sessionId) !== undefined && (await rt.resolveAgent(sessionId).catch(() => undefined))?.status === 'running') {
            keepTaskSessions.add(sessionId)
            continue
          } else if (first === undefined && record.roomId === undefined && record.trigger !== undefined) {
            const { record: restored, events: peerEvents } = await restorePeerTrigger(sessionId, record)
            const trigger = restored.trigger
            const events = peerEvents ?? (trigger.exchangeId !== undefined ? await logOf(sessionId, { exchangeId: trigger.exchangeId }) : undefined)
            const turn = events === undefined ? undefined : turnOf(events, trigger.exchangeId)
            if (isTerminalReason(turn?.reason) && turn.reason?.kind !== 'yielded') {
              if (await settleEnded(sessionId, restored, { reason: turn.reason }, events) === true) {
                pendingRecoveryTurns.delete(key)
                persist()
              }
              continue
            }
            const settlement = await settleDeliveredTrigger(restored, trigger)
            if (settlement === 'unknown') continue
            if (settlement === true) {
              pendingRecoveryTurns.delete(key)
              persist()
              continue
            }
            resume.push([key, restored])
          } else {
            resume.push([key, record])
          }
        }
        if (stopped) return
        const hasActiveRecovery = records.length > 0 || (deliveries.get(sessionId)?.length ?? 0) > 0
        const prepared = await recoverMemberInbox(sessionId, upgrade, true, { activeRecovery: hasActiveRecovery })
        if (stopped || prepared === false) return
        const list = deliveries.get(sessionId)
        if (list?.length) {
          const active = await resendQueued(sessionId, list)
          for (const dest of active ?? []) keepTaskSessions.add(dest)
        }
        if (stopped) return
        for (const [key, record] of resume) {
          if (await resumeTurn(sessionId, record) === true) {
            keepTaskSessions.add(sessionId)
            pendingRecoveryTurns.delete(key)
            persist()
          }
        }
        if (stopped) return
        const inboxRecovered = await recoverMemberInbox(sessionId, upgrade, false, { activeRecovery: hasActiveRecovery })
        // 已切段归档的历史旧分段不会被 recoverMemberInbox 投递，打破其 scheduleRecoveries / scheduleOrigin 永久残留死锁。
        const isArchivedPast = !rt.isBotSession(sessionId) && Boolean(rt.pastOwners?.has?.(sessionId)) && !rt.taskOwners?.has?.(sessionId)
        if (isArchivedPast) {
          let retiredArchived = false
          if (scheduleRecoveries[sessionId] && Object.keys(scheduleRecoveries[sessionId]).length > 0) {
            delete scheduleRecoveries[sessionId]
            retiredArchived = true
          }
          for (const [key, { record }] of recordsOf(sessionId)) {
            if (record?.scheduleOrigin) {
              pendingRecoveryTurns.delete(key)
              retiredArchived = true
            }
          }
          if (retiredArchived) {
            persist()
          }
        } else if (inboxRecovered !== false && Object.keys(scheduleRecoveries[sessionId] ?? {}).length === 0) {
          let retiredSched = false
          for (const [key, { record }] of recordsOf(sessionId)) {
            if (record?.scheduleOrigin) {
              pendingRecoveryTurns.delete(key)
              retiredSched = true
            }
          }
          if (retiredSched) persist()
        }
      } catch (error) {
        rt.noteFailure?.({ level: 'warn', source: 'turn', code: 'QUEUE_RECOVERY_CHECK_FAILED', sessionId,
          text: 'Could not reconcile this session at startup: ' + String(error?.message ?? error) })
      }
    }
    const runTier = async (bucket, concurrency) => {
      if (bucket.length === 0) return
      let idx = 0
      const poolWorker = async () => {
        while (idx < bucket.length && !stopped && rt.readOnly() === undefined) {
          if (isProdBoot && Date.now() - (globalThis.__dsbotLastInteractiveAt ?? rt.lastInteractiveClientAt ?? 0) < 8_000) {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, 40)
              t.unref?.()
            })
          } else {
            await new Promise(resolve => setImmediate(resolve))
          }
          // 让出事件循环期间，其他执行者可能已取走最后一项。
          if (idx >= bucket.length || stopped || rt.readOnly() !== undefined) break
          const sid = bucket[idx++]
          await processOne(sid)
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, bucket.length) }, poolWorker))
    }
    await runTier(tier1, isProdBoot ? 2 : 4)
    await runTier(tier2, isProdBoot ? 1 : 2)
    recoveryTargets.clear()
    firstTurn = undefined
    taken = undefined
    if (!stopped && rt.readOnly() === undefined) {
      for (const { sessionId, record } of pendingRecoveryTurns.values()) {
        if (rt.taskOwners?.has(sessionId) && (record.trigger?.role === 'request' || record.trigger?.work)) {
          keepTaskSessions.add(sessionId)
        }
      }
      await rt.reconcileTasksAfterRestart?.(keepTaskSessions).catch(error => rt.warn('ds-bot: reconciling background tasks failed: %s', error))
      await rt.settleRoomBatches?.()
      void Promise.resolve(rt.reconcileCanceledDirectWorks?.(logOf)).catch(error => rt.warn('ds-bot: canceled request recovery failed: %s', error))
        .then(() => rt.recoverStagedPrivateReplies?.()).catch(error => rt.warn('ds-bot: staged image reply recovery failed: %s', error))
        .then(() => stopped || rt.readOnly() !== undefined ? undefined : rt.board?.store?.preparePeerWork?.())
        .catch(error => rt.warn('ds-bot: task references unavailable for cleanup: %s', error))
        .finally(() => {
          if (stopped || rt.readOnly() !== undefined) return
          startupResumeSettled = true
          rt.recoverBoardNotices?.(logOf)
          rt.board?.startDrive?.()
          try { rt.reconcileLostWorks?.() } catch (error) { rt.warn('ds-bot: post-resume work reconcile failed: %s', error) }
        })
    } else {
      startupResumeSettled = true
    }
    return true
  }

  ctx.effect(() => {
    const stopQuiet = process.send && !process.env.DS_BOT_CHECK ? installQuietExit({
      channel: process, ctx, rt, retainedOnly: onlyRetainedGates,
      snapshot: () => ({ turns, sending: inProgressDeliveries.values(), generation: quietVersion,
        retained: id => Boolean(queued[id]?.length || Object.keys(scheduleRecoveries[id] ?? {}).length ||
          Object.keys(scheduleReviews[id] ?? {}).length || unknownRecoveryTurns.length ||
          Array.from(pendingRecoveryTurns.values()).some(row => row.sessionId === id)),
        ready: startupResumeSettled && !stopped && rt.readOnly() === undefined }),
      flushNotes: async () => {
        quietSaving = true
        try { persist() } finally { quietSaving = false }
        const last = writing
        await last
        if (!writeOK || writing !== last || due) throw new Error('Queue write was not confirmed')
      }
    }) : undefined
    let timer
    const attempt = async () => {
      if (stopped) return
      try {
        if (await resumeAll() === false && !stopped) { timer = setTimeout(attempt, 1000); timer?.unref?.() }
      } catch (error) { rt.warn('ds-bot: picking up interrupted work failed: %s', error) }
    }
    const pending = pendingRecoveryTurns.size > 0 || Object.keys(interrupted.queued).length > 0
    timer = setTimeout(attempt, pending ? RESUME_DELAY_MS : 0)
    timer?.unref?.()
    return () => {
      stopped = true
      stopQuiet?.()
      clearTimeout(timer)
      clearTimeout(retryTimer)
      retryTimer = undefined
      return writing
    }
  }, 'ds-bot: resume interrupted turns')
}
