// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { mainBotPreemptEnabled } from './main-priority.js'
import { absoluteLinks } from './links.js'
import { replacedStopReceipt, privateReplyAttachmentTarget, privateReplyActorFromStage, stagedPrivateReplyAttachments, stagedReplyCanceled, stagedReplyTerminal } from './peer-audience.js'
import { peerOriginContext, peerOriginForReply } from './peer-origin.js'
// Delivery: how one Bot, the user, or DS Bot itself puts a message into a Bot Session.
import { createHash, randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { HISTORY_TIMEOUT_MS, LONG_HEAD, MESSAGE_INLINE_MAX, READ_LINE_MAX, SOURCE_KIND, TEXT_KEPT, TEXT_SHOW_MAX } from './constants.js'
import { headOf, stripLegacyUserReportFooter, textOf } from './text.js'
import { sameConversation, threadCurrentOfPart, threadOfPart } from './threads.js'

// 收件席与收件线程分别核对。群报告的 roomId 标识被讨论的群，不能据此改变回信目的地。
export function deliveryTarget(rt, sid, { toId, role, roomId, taskId, recipientThread }) {
  const bot = rt.botOf(toId)
  if (!sid || !bot || rt.selfOf?.(sid) !== toId) return
  const main = rt.chatOf(toId)
  const direct = rt.groupOwners?.get(sid)
  const task = rt.taskOwners?.get(sid)
  const past = rt.pastOwners?.get(sid)
  let target, key
  const thread = direct || task || sid === main ? undefined : threadOfPart(bot, sid)
  if (direct || (!thread && !task && past?.roomId)) {
    const id = direct?.roomId ?? past.roomId
    const room = rt.roomOf(id)
    target = room?.sessions?.[toId]
    if (!target || !room.members?.includes(toId) || rt.groupOwners?.get(target)?.roomId !== id) return
    key = 'room:' + id
  } else if (task || thread?.thread === 'task') {
    const id = task?.taskId ?? thread.taskId
    const item = bot.tasks?.find(row => row.id === id)
    target = item?.sessionId
    if (!target || rt.taskOwners?.get(target)?.taskId !== id) return
    if (item.roomId && !rt.roomOf(item.roomId)?.members?.includes(toId)) return
    key = 'task:' + id
  } else if (sid === main || thread?.thread === 'current') {
    target = main
    key = 'chat'
  }
  if (!target || !rt.isBotSession(target) || rt.selfOf(target) !== toId
    || (recipientThread !== undefined && key !== recipientThread)) return
  if ((role === 'task' || taskId && role !== 'task-report') && key !== 'task:' + taskId) return
  if (roomId && (role === 'room' || role === 'task-report' || role === 'board' || role === 'report')) {
    const room = rt.roomOf(roomId)
    if (!room?.members?.includes(toId)) return
    if (role !== 'report' && key !== 'room:' + roomId) {
      if (key !== 'chat') return
      const allowed = role === 'task-report' ? rt.canUnifyRoomReport?.(room, bot, taskId) : rt.canUnifyGroupSession?.(room, bot)
      if (allowed !== true) return
    }
  }
  return { sessionId: target, key }
}

const RECEIPT_RESTART = 'Resume handling this same private receipt below. Use the verified assignment and existing tool receipts to identify any unfinished action. Do not resend or redo the closed assignment, replay successful steps, or repeat a user reply already given.'
const RECEIPT_CLOSED = 'This exchange is closed. End this receipt with exactly [PASS].'
const RECEIPT_ROUTING = 'This is the private, one-time routing correction for this same receipt. If no further action remains, return exactly [PASS]. Only use message_bot for a distinct unfinished action and check its actual delivery result. If the user must intervene, use a native ask_user or show_view card. Keep this receipt private. A failed send remains unresolved.'

// 入站、启动恢复与常规清扫共用同一截止条件。已被回合接收的工作及其续跑不在此范围内。
export const requestExpired = (source, now = Date.now()) =>
  (source?.role === 'request' || (source?.role === 'reply' && source.peerNotice === true))
    && !source.deferred && !source.resumed && Number.isFinite(source.expiresAt) && now >= source.expiresAt

export function expireUnread(rt, botId, exchangeId) {
  if (typeof exchangeId !== 'string' || !exchangeId) return
  rt.forgetDelivery?.(exchangeId)
  ;(rt.expireWork ?? rt.dropWork)?.(exchangeId)
  return rt.board?.stopped?.(botId, [exchangeId], 'Request expired')
    .catch(error => rt.warn('Task board: %s', error))
}

export function pruneExpiredUnreadRequests(rt, agent, now = Date.now()) {
  const inbox = agent?.inbox
  if (!inbox?.nextStep?.length && !inbox?.nextTurn?.length) return
  const writes = []
  for (const message of [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])]) {
    const source = message?.source
    if (source?.kind !== SOURCE_KIND || !requestExpired(source, now)) continue
    if (inbox.remove?.(message.id) !== true) continue
    const write = expireUnread(rt, rt.selfOf(agent.id), source.exchangeId)
    if (write) writes.push(write)
  }
  if (writes.length) return Promise.all(writes)
}

// 台账与接收席会话使用同一判定，系统生成的失败通知不代表交付。
const SYNTHETIC_PEER_FAILURE = /^[^\r\n]+ (?:could not answer your message(?: after automatic retries)?:|was stopped before it (?:completed your message|could answer your message)\.|was interrupted by a restart before it could answer your message\.|could not recover the answer to your question because its session log could not be read\.|ended without answering your question\.)/u
export const isSyntheticPeerFailure = (record, mark) => mark?.failureRequestId !== undefined
  || record?.workAlert === true || record?.abandoned === true
  || (typeof record?.text === 'string' && (record.text.trim() === '[PASS]' || SYNTHETIC_PEER_FAILURE.test(record.text)))

// 看板待验收交单插队防饿死上限：连续 3 轮/条后主动让行 1 条最老的常规或定时消息。
const REVIEW_PRIORITY_BURST_LIMIT = 3
function recentReviewBurst(session) {
  if (typeof session?.snapshotEvents !== 'function') return 0
  const events = session.snapshotEvents()
  let count = 0
  let first
  for (let i = events.length - 1; i >= 0 && count < REVIEW_PRIORITY_BURST_LIMIT; i -= 1) {
    const { type, data } = events[i]
    if (type === 'user/message' && data?.source?.kind === SOURCE_KIND && data.source.form === 'relay' && data.source.role !== 'board') {
      first = data.source
    }
    if (type !== 'turn/start') continue
    if (first) {
      if (first.boardReviewPriority !== true) break
      count += 1
      first = undefined
    }
  }
  return count
}

export function install(rt) {
  const { ctx, state } = rt

  const resolveAgent = async (sessionId) => {
    const resolved = await ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw Object.assign(new Error(resolved.error?.message ?? 'Session unavailable'), { code: resolved.error?.code })
    rt.hideBotUnusedTools(resolved.agent)
    return resolved.agent
  }

  const headerFor = (role, fromName, roomName, audience, note = 'new message', deferred = false, { resumed = false, retried = false, resent = false, abandoned = false, asker, pendingPeers = [] } = {}) => {
    // What came back for work another Bot gave this one says where its answer goes.
    const waitingSuffix = Array.isArray(pendingPeers) && pendingPeers.length > 0
      ? ` (still waiting on: ${pendingPeers.join(', ')}; progress is saved for the final answer. For a blocker or decision, call message_bot to ${asker} with requires_reply=true now. If tools are unavailable, start your update with [BLOCKED] or [DECISION_REQUIRED])`
      : `; your answer goes to ${asker} once everything you handed on is back`
    const goesOn = asker === undefined ? '' : ` · for the work ${asker} asked you for${waitingSuffix}`
    // A wait the user gave up reads as its own thing: the other Bot never answered.
    if (abandoned) return `[Waiting given up · ${fromName} did not hand back this work; go on with the work it was for${goesOn}]`
    if (deferred && role === 'reply') return `[Reply from ${fromName} · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role === 'report') return `[Group chat "${roomName}" · replies to your post · you read them during your last task; go on with the work they are for now${goesOn}]`
    if (deferred && role === 'task-report') return `[Background task report · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role !== 'room') return `[Message from ${fromName} · you read it during your last task; answer it now]`
    if (retried && role !== 'room' && note === 'check earlier results') return '[Only the last written tool request was not executed. Check earlier results.]'
    if (retried && role !== 'room') return '[Your last reply wrote a tool call as text, so nothing ran]'
    if (resumed && role === 'resume') return '[DeepSeek Harness restarted while you were working]'
    if (resumed && role !== 'room') return `[Message from ${fromName} · DeepSeek Harness restarted while you were working on it]`
    if (resent && role === 'reply') return `[Reply from ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (resent && role !== 'room') return `[Message from ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (role === 'reply') return `[Reply from ${fromName}${goesOn}]`
    if (role === 'stopped') return `[Stopped by ${fromName}]`
    if (role === 'room') return `[Group chat "${roomName}" · ${note}]`
    if (role === 'report') return `[Group chat "${roomName}" · replies to your post${goesOn}]`
    if (role === 'kickoff') return '[Bot team setup]'
    if (role === 'continue') return '[Retry after a failed turn]'
    // The editor can be the user or a Bot (its own tool call, or a Main Bot's):
    // the header stays neutral about who changed the profile.
    if (role === 'update') return '[Your profile was updated — follow the latest version]'
    if (role === 'secret') return '[Secret card]'
    if (role === 'task') return `[Background task · ${note}]`
    if (role === 'task-followup') return `[Follow-up from your own chat · ${note}]`
    if (role === 'task-report') return `[Background task report · ${note}${goesOn}]`
    if (audience === 'user') return `[Message from ${fromName} · the user sees your reply here]`
    return `[Message from ${fromName}]`
  }

  // Roles recorded as team exchanges.
  const EXCHANGE_ROLES = new Set(['request', 'reply', 'stopped'])

  // What two Bots say to each other is in the book of the pair (ledger.js), whole, written
  // before the message goes out. A message is shown once a record says it was delivered.
  const pairBook = (a, b) => `pair-${[String(a), String(b)].sort().join('-')}`
  // A pair's book starts from the exchanges a team kept in state.json before the ledger.
  rt.ledger.importer('pair-', book => state.exchanges
    .filter(entry => entry.from !== undefined && entry.to !== undefined && pairBook(entry.from, entry.to) === book)
    .map(entry => ({ ...entry, delivered: true })))
  // A message shows the text its delivery carried: the last record of its id written before
  // a delivery mark. A merged request whose replacement never went out keeps the text that did.
  function pairRecords(a, b) {
    const written = new Map()
    const shown = new Map()
    const marks = []
    for (const record of rt.ledger.records(pairBook(a, b))) {
      if (record.event === 'delivered') {
        if (written.has(record.id)) shown.set(record.id, written.get(record.id))
        marks.push(record)
      } else if (record.event === undefined) {
        written.set(record.id, record)
        if (record.delivered === true) shown.set(record.id, record)
      }
    }
    return { written, shown, marks }
  }
  const pairMessages = (a, b) => [...pairRecords(a, b).shown.values()]

  // 只补证原收件会话已接收的复核提示。不能用待投递副本替代会话写入确认。
  function reviewRoute(from, to, sessionId, parent) {
    const work = state.works?.[parent]
    if (!work || work.from !== to || work.to !== from || work.fromRoom || work.room
      || !rt.botOf(from) || !rt.botOf(to) || rt.selfOf(sessionId) !== to || rt.groupOwners.has(sessionId)
      || state.abandonedWorks?.[parent] || state.canceledDirectReplies?.[parent]) return false
    return sessionId === (work.fromPart ? threadCurrentOfPart(rt.botOf(to), work.fromPart) : rt.chatOf(to))
  }

  async function confirmWorkReview(id, from, to, sid, parent) {
    const book = pairBook(from, to)
    const { written, shown } = pairRecords(from, to)
    const record = written.get(id)
    if (!record) return undefined
    if (record.from !== from || record.to !== to || record.role !== 'reply'
      || record.parentExchangeId !== parent || record.replyTo || !reviewRoute(from, to, sid, parent)) return false
    if (shown.has(id)) return true
    const agent = await resolveAgent(sid)
    const valid = () => agent.session.id === sid && reviewRoute(from, to, sid, parent)
    if (!valid()) return false
    const matches = src => src?.kind === SOURCE_KIND && src.workAlert === true && src.role === 'reply'
      && src.exchangeId === id && src.parentExchangeId === parent && src.senderSessionId === from && !src.replyTo
    const exists = () => [agent.inbox?.nextTurn, agent.inbox?.nextStep].some(list => list?.some(m => matches(m?.source)))
      || agent.session.snapshotEvents().some(ev => ev.type === 'user/message' && matches(ev.data?.source))
    if (!exists()) return undefined
    if (await ctx.sessions.flush(agent.session) !== true || !valid() || !exists()) return false
    if (!pairRecords(from, to).shown.has(id)) {
      rt.ledger.append(book, { event:'delivered', id, sessionId:sid, time:Date.now() })
      await rt.ledger.written(book)
    }
    return true
  }

  function latestSubstantivePairReply(fromId, toId, replyTo) {
    const { shown, marks } = pairRecords(fromId, toId)
    let requestDeliveredAt = -1
    for (let i = 0; i < marks.length; i += 1) {
      if (marks[i].id === replyTo) requestDeliveredAt = i
    }
    if (marks.length > 0) {
      for (let i = marks.length - 1; i > requestDeliveredAt; i -= 1) {
        const mark = marks[i]
        const record = shown.get(mark.id)
        if (record?.from === fromId && record?.to === toId && record.role === 'reply' && record.replyTo === replyTo
          && !isSyntheticPeerFailure(record, mark)) {
          return record
        }
      }
      if (requestDeliveredAt >= 0) return undefined
    }
    return [...shown.values()].findLast(record => record.from === fromId && record.to === toId
      && record.role === 'reply' && record.replyTo === replyTo && !isSyntheticPeerFailure(record, undefined))
  }

  function deliveredReplyOf(fromId, toId, replyTo) {
    if (typeof fromId !== 'string' || fromId === '' || typeof replyTo !== 'string' || replyTo === '') return undefined
    if (typeof toId === 'string' && toId !== '') {
      if (rt.botOf(fromId) === undefined || rt.botOf(toId) === undefined) {
        return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.to === toId && entry.role === 'reply' && entry.replyTo === replyTo && !isSyntheticPeerFailure(entry, entry))
      }
      return latestSubstantivePairReply(fromId, toId, replyTo)
    }
    if (rt.botOf(fromId) !== undefined) {
      for (const otherId of Object.keys(state.bots ?? {})) {
        if (otherId === fromId) continue
        const found = latestSubstantivePairReply(fromId, otherId, replyTo)
        if (found !== undefined) return found
      }
    }
    return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.role === 'reply' && entry.replyTo === replyTo && !isSyntheticPeerFailure(entry, entry))
  }

  const wasReplyDelivered = (fromId, toId, replyTo) => deliveredReplyOf(fromId, toId, replyTo) !== undefined

  function deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork) {
    if (typeof fromId !== 'string' || typeof toId !== 'string' || typeof requestId !== 'string' || requestId === '') return []
    if (rt.botOf(fromId) === undefined || rt.botOf(toId) === undefined) return []
    const wantedWork = typeof parentWork === 'string' && parentWork !== '' ? parentWork : undefined
    const { written, marks } = pairRecords(fromId, toId)
    const matches = []
    for (const mark of marks) {
      if (mark.failureRequestId !== requestId) continue
      const markWork = typeof mark.work === 'string' && mark.work !== '' ? mark.work : undefined
      if (markWork !== wantedWork) continue
      const message = written.get(mark.id)
      if (message?.from === fromId && message?.to === toId && sameConversation(state, toId, mark.sessionId, targetSessionId)) {
        matches.push({ id: mark.id, replyTo: message.replyTo, work: markWork, sessionId: mark.sessionId })
      }
    }
    return matches
  }

  const wasFailureRequestDelivered = (fromId, toId, requestId, targetSessionId, parentWork) =>
    deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork).length > 0

  // A recovery input is a new occurrence of the same immutable private receipt.
  // The pair book supplies its result and the original claim authenticates the
  // physical recipient session, audience, exact text and attachment references.
  async function originalPrivateReceipt(agent, sessionId, { fromId, toId, exchangeId, replyTo }) {
    const unavailable = () => Object.assign(new Error('The original private receipt or its attachments could not be verified in this session.'), {
      code: 'PEER_RECEIPT_PAYLOAD_UNVERIFIED',
    })
    if (agent.session?.id !== sessionId || rt.chatOwners.get(sessionId) !== toId || rt.groupOwners.has(sessionId)) throw unavailable()
    const reply = exchangeOf(exchangeId, toId, fromId)
    if (reply?.role !== 'reply' || reply.from !== fromId || reply.to !== toId
      || reply.replyTo !== replyTo || reply.audience === 'user' || reply.roomId !== undefined
      || (reply.imageSessionId !== undefined && reply.imageSessionId !== sessionId)
      || typeof reply.text !== 'string') throw unavailable()
    const originals = agent.session.snapshotEvents().filter(event => {
      const source = event.data?.source
      return event.type === 'user/message' && source?.kind === SOURCE_KIND && source.form === 'relay'
        && source.role === 'reply' && source.exchangeId === exchangeId && source.replyTo === replyTo
        && source.senderSessionId === fromId && source.audience !== 'user' && source.roomId === undefined
        && source.senderRoomId === undefined && source.abandoned !== true && source.work === undefined
        && source.resumed !== true && source.retried !== true && source.deferred !== true
    })
    if (originals.length !== 1) throw unavailable()
    const original = originals[0].data
    const [heading, ...blocks] = original.content
    const delivered = heading?.type === 'text' ? heading.text : undefined
    const attachments = blocks.filter(block => block.type === 'image' || block.type === 'file')
    const files = attachments.filter(block => block.type === 'file')
    const deliveredWithoutLegacyFooter = stripLegacyUserReportFooter(delivered)
    if (typeof original.id !== 'string' || original.id.length === 0
      || typeof delivered !== 'string'
      || (!delivered.endsWith('\n' + reply.text) && !deliveredWithoutLegacyFooter.endsWith('\n' + reply.text))
      || (reply.length !== undefined && reply.length !== reply.text.length && files.length === 0)
      || files.length < (reply.files?.length ?? 0)
      || attachments.filter(block => block.type === 'image').length < (reply.images?.length ?? 0)) throw unavailable()
    if (attachments.length > 0) {
      const storage = ctx.get?.('attachments')
      if (!storage) throw unavailable()
      try {
        for (const { type, attachment } of attachments) {
          const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
          if (type === 'image') await storage.readImage(attachment, signal)
          else {
            let size = 0
            for await (const chunk of storage.readFileStream(attachment, signal)) size += chunk.byteLength
            if (Number.isSafeInteger(attachment.bytes) && size !== attachment.bytes) throw unavailable()
          }
        }
      } catch { throw unavailable() }
    }
    if ((original.source.peerNotice === true) !== (reply.peerNotice === true)) throw unavailable()
    return { id: original.id, text: reply.text, attachments, length: reply.length, peerNotice: reply.peerNotice === true }
  }

  // `sessionId` defaults to the recipient's own chat; group turns name its group Session.
  // `deferred`: a request the Bot already read mid-turn, handed back to answer in a
  // turn of its own; its exchange was recorded when it first arrived. `resumed` and
  // `retried` carry on a turn that a restart cut off or that wrote its tool call as
  // text (resume.js, turns.js); their exchange is recorded already too. `resent` is
  // a message a shutdown cancelled; its first send may not have been recorded.
  // `askedBy` is the member whose @mention called a group turn (groups.js).
  // `fromRoomId`: the group whose Session the sender wrote from; the reply goes back
  // to that Session (turns.js). `images` and `files` go along as image and file blocks,
  // which DSH projects for the recipient's model and tools. `length`: the whole message's
  // length when it went as a file (attachLong). `work`: the work (handoffs.js) a
  // result that came back goes on with. `merged`: a request that takes in an earlier
  // one its recipient had not read, under that one's exchange. `fromPart`: the Session
  // of the sending Bot, which a reply comes back to when that is a background part.
  async function deliver({ fromId, fromName: senderName, toId, sessionId, text, role, replyTo, roomId, audience, note, exchangeId = randomUUID(), steer = false, priority = false, expiresAt, autoRoutedNote = false, peerNotice = false, workAlert = false, unifiedBrain, deferred = false, resumed = false, resumeAfter, retried = false, parentExchangeId, retryReason, resent = false, merged = false, independentRequest = false, abandoned = false, recordExchange = true, receiptOnly = false, boardAssignment, boardRefs, askedBy, fromRoomId, fromPart, fromSessionId, peerRequest = false, replyOptional = false, images = [], files = [], length, work, taskId, imOrigin, failureRequestId, peerOrigin, verifiedPeerReply, admitQuotaRetry, recipientThread }) {
    const from = rt.botOf(fromId)
    const to = rt.botOf(toId)
    if (to === undefined) throw new Error(`Unknown Bot ${toId}`)
    const fromName = senderName ?? from?.name ?? 'You'
    const room = rt.roomOf(roomId)
    const asker = work === undefined ? undefined : rt.botOf(state.works?.[work]?.from)?.name
    const priorityCaller = fromId ?? (role === 'room' ? askedBy : undefined)
    // 借用已有的私密单向投递通道，保留通知身份；真正回执不提权、不改过期规则。
    const notice = peerNotice === true && role === 'reply' && replyTo === undefined && work === undefined
      && !roomId && !fromRoomId && !parentExchangeId && !workAlert && audience !== 'user' && recordExchange
    const mainBotPriority = priority === true
      && mainBotPreemptEnabled(rt)
      && priorityCaller !== undefined && priorityCaller !== toId && rt.isMain?.(priorityCaller) === true
      && !deferred && !resumed && !retried && !abandoned && (role !== 'reply' || notice)
    const targetSessionId = sessionId ?? rt.chatOf(toId)
    const boardReviewPriority = role === 'reply' && !notice && !roomId && !fromRoomId
      && audience !== 'user' && fromId !== undefined && fromId !== toId
      && targetSessionId === rt.chatOf(toId) && !rt.groupOwners?.has?.(targetSessionId)
      && !deferred && !resumed && !retried && !abandoned && !workAlert && !verifiedPeerReply
      && typeof replyTo === 'string' && replyTo !== ''
      && rt.board?.hasPendingReviewReply?.({ issuerId: toId, botId: fromId, replyTo }) === true
    const spec = { toId, role, roomId, taskId, recipientThread }
    const verifyOwner = agent => {
      if (rt.isBotSession && rt.selfOf) {
        const current = deliveryTarget(rt, targetSessionId, spec)
        if (current?.sessionId === targetSessionId && (!agent || agent.session.id === targetSessionId)) {
          spec.recipientThread = current.key
          return
        }
        throw Object.assign(new Error('Delivery recipient changed'), { code:'QUEUED_RECIPIENT_UNVERIFIED' })
      }
    }
    verifyOwner()
    // v18.43：凡向单大脑主 Session 投递内部非隔离回合（含内部群、同事请求/回执/任务汇报，及 deferred/resumed/retried 重投），
    // 只要未显式指定 unifiedBrain=false 且通过对应隔离闸（严格排除 IsolatedBot6 / 含 IsolatedBot6 外群 / isPrivate Bot），
    // 一律自动补打 unifiedBrain: true，确保同 Bot 全 8 种 Harness 共享唯一连续主大脑，零左右脑分叉失忆。
    const fromRoom = fromRoomId === undefined ? undefined : rt.roomOf(fromRoomId)
    const isOwnMainTarget = targetSessionId === rt.chatOf(toId)
    const effectiveUnifiedBrain = unifiedBrain !== false && isOwnMainTarget && (
      (role === 'room' && room !== undefined && rt.canUnifyGroupSession?.(room, to) === true)
      || (role === 'task-report' && !fromId && !fromRoomId && !audience && !abandoned
        && rt.canUnifyRoomReport?.(room, to, taskId) === true)
      || (roomId === undefined && fromRoomId === undefined && rt.canUnifyPeerBrain?.(to, from) === true)
      || (roomId === undefined && fromRoom !== undefined
        && rt.canUnifyGroupSession?.(fromRoom, to) === true
        && rt.canUnifyPeerBrain?.(to, from) === true)
    )
    // Session events reject `undefined` members, so optional fields are omitted instead.
    const source = {
      kind: SOURCE_KIND,
      form: 'relay',
      role,
      exchangeId,
      ...(role === 'room' && boardRefs?.length ? { boardRefs } : {}),
      ...(mainBotPriority ? { mainBotPriority: true } : {}),
      ...(boardReviewPriority ? { boardReviewPriority: true } : {}),
      ...(Number.isFinite(expiresAt) && expiresAt > 0 ? { expiresAt: Math.trunc(expiresAt) } : {}),
      ...(autoRoutedNote ? { autoRoutedNote: true } : {}),
      ...(notice ? { peerNotice: true } : {}),
      ...(workAlert ? { workAlert: true } : {}),
      ...(effectiveUnifiedBrain ? { unifiedBrain: true } : {}),
      ...(independentRequest ? { independentRequest: true } : {}),
      ...(parentExchangeId ? { parentExchangeId } : {}),
      senderName: fromName,
      ...(work ? { work } : {}),
      ...(taskId ? { taskId } : {}),
      ...(imOrigin ? { imOrigin } : {}),
      ...(peerRequest && role === 'request' ? { peerRequest: true, replyOptional } : {}),
      ...(fromId ? { senderSessionId: fromId } : {}),
      ...(fromPart ? { senderPart: fromPart } : {}),
      ...(fromSessionId && rt.chatOwners.get(fromSessionId) === fromId ? { senderChatSessionId: fromSessionId } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(roomId ? { roomId } : {}),
      ...(audience === 'user' ? { audience } : {}),
      ...(deferred ? { deferred: true } : {}),
      ...(resumed ? { resumed: true } : {}),
      ...(resumed && role === 'request' && Number.isSafeInteger(resumeAfter) ? { resumeAfter } : {}),
      ...(retried ? { retried: true } : {}),
      ...(retried && retryReason === 'peer-routing' ? { retryReason } : {}),
      ...(askedBy ? { askedBy } : {}),
      ...(fromRoomId ? { senderRoomId: fromRoomId } : {}),
      ...(abandoned ? { abandoned: true } : {}),
    }
    const internalReceipt = role === 'reply' && from !== undefined && fromId !== toId
      && targetSessionId === rt.chatOf(toId) && roomId === undefined && fromRoomId === undefined
      && audience !== 'user' && work === undefined && !abandoned && taskId === undefined
    const progressOnAssignment = internalReceipt && !workAlert && parentExchangeId !== undefined && replyTo === undefined
    const heading = workAlert
      ? `[Work alert from ${fromName} · the assignment is still open. Review the blocker now. Do not repeat the failed operation.]`
      : peerRequest && role === 'request'
      ? `[Message from ${fromName} · ${replyOptional ? 'answer the sender if needed; otherwise return exactly [PASS]' : 'your answer is required and returns to the sender'}; this does not finish the original work]`
      : progressOnAssignment
      ? `[Private progress update from ${fromName} on your open assignment · the final reply follows separately; no acknowledgment is needed. End this receipt turn with [PASS].]`
      : internalReceipt
      ? (retried ? '[Internal peer receipt · one-time routing correction]'
        : `[Internal peer receipt from ${fromName} · the original exchange is closed. If nothing else is requested, return only [PASS]. Do not acknowledge the receipt or send a readiness update. Use message_bot only for separate work that actually remains]`)
      : headerFor(role, fromName, room?.name, audience, note, deferred, {
        resumed,
        retried,
        resent,
        abandoned,
        asker,
        pendingPeers: work !== undefined && role === 'reply' ? (rt.pendingPeersOf?.(work, replyTo) ?? []) : [],
      })
    // On disk before it goes out: a message the book could not keep is not sent, so none is
    // delivered with no record of it. A resend keeps the record it has; only a merged request
    // replaces it with its added text.
    const book = fromId !== undefined && from !== undefined && recordExchange && EXCHANGE_ROLES.has(role) && !deferred && !resumed && !retried ? pairBook(fromId, toId) : undefined
    // 明确派单先完成看板校验，再写发件记录。其他私聊仍可从当前记录识别原任务和补充要求。
    const review = workAlert && role === 'reply' && /^dsbot-review-[a-f0-9]{64}$/.test(exchangeId)
    const formalOrder = (role === 'request' || role === 'reply') && fromId && !roomId && !fromRoomId
      && !abandoned && !deferred && !resumed && !retried && !workAlert && !verifiedPeerReply
      && (boardAssignment?.assignment === true || Boolean(boardAssignment?.parentId))
    if (formalOrder && (!rt.board?.transmit || !from)) {
      throw Object.assign(new Error('Task scope unavailable'), { code:'BOARD_DELIVERY_REFUSED' })
    }
    const recordBeforeSend = async () => {
      if (book === undefined || (!merged && rt.ledger.records(book).some(record => record.event === undefined && record.id === exchangeId))) return
      rt.ledger.append(book, { id: exchangeId, from: fromId, to: toId, role, text, time: Date.now(), ...(notice ? { peerNotice: true } : {}), ...(parentExchangeId ? { parentExchangeId } : {}), ...(images.length ? { images, imageSessionId: targetSessionId } : {}), ...(length !== undefined ? { length, files } : {}), ...(replyTo ? { replyTo } : {}), ...(audience === 'user' ? { audience } : {}), ...(roomId ? { roomId } : {}) })
      await rt.ledger.written(book)
    }
    if (!formalOrder) await recordBeforeSend()
    const openingHandoff = rt.waitOpeningHandoff?.(targetSessionId)
    if (openingHandoff) await openingHandoff
    await rt.ensureCapabilities(targetSessionId)
    const agent = await resolveAgent(targetSessionId)
    verifyOwner(agent)
    const routingCorrection = retried && retryReason === 'peer-routing'
    const replayRequested = role === 'reply' && !recordExchange && work === undefined && (resumed || routingCorrection)
    if (replayRequested && !internalReceipt) throw Object.assign(new Error('The original reply does not belong to this private receipt route.'), {
      code: 'PEER_RECEIPT_PAYLOAD_UNVERIFIED',
    })
    const replay = replayRequested
      ? await originalPrivateReceipt(agent, targetSessionId, { fromId, toId, exchangeId, replyTo }) : undefined
    // The routing-correction fallback may continue ordinary receipts but must
    // not enqueue a second copy of an already delivered staged image effect.
    if (routingCorrection && replay && typeof replyTo === 'string' && exchangeId === replyId(replyTo)
        && replay.attachments.some(block => block.type === 'image')) {
      if (agent.session.id !== targetSessionId || rt.chatOwners.get(targetSessionId) !== toId
          || rt.groupOwners.has(targetSessionId)) throw new Error('The original staged image recipient changed')
      const proof = exactReplyBook({ exchangeId, requestId: replyTo, owner: fromId, sender: toId,
        destination: targetSessionId, text: replay.text, length: replay.length,
        stage: { images: replay.attachments.filter(block => block.type === 'image').map(block => block.attachment) },
        files: replay.attachments.filter(block => block.type === 'file').map(block => block.attachment) })
      if (!proof.delivered) throw new Error('The original staged image delivery is unverified; no routing correction was sent')
      return exchangeId
    }
    if (replay) source.receiptOriginalInputId = replay.id
    if (replay?.peerNotice) source.peerNotice = true
    const origin = internalReceipt && peerOrigin ? peerOriginContext(rt, peerOrigin, { fromId, toId, sessionId: targetSessionId, exchangeId, replyTo, agent }) : undefined
    if (origin) source.peerOrigin = origin.origin
    else if (internalReceipt && peerOrigin) rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'PEER_ORIGIN_UNVERIFIED',
      text: 'The receipt retained its result but its exact originating human request could not be verified. No public history was substituted.', sessionId: targetSessionId })
    const originHeading = source.peerNotice ? `[One-way notice from ${fromName} · no reply requested. Return only [PASS] if no action is needed.]`
      : workAlert ? heading
      : replay && routingCorrection ? '[Internal peer receipt · one-time routing correction]'
      : replay ? '[Internal peer receipt · recovery of the same delivered reply]'
      : origin ? `[Internal peer receipt from ${fromName} · this child exchange is closed; continue only unfinished steps of the verified original human request below. If all are complete, return only [PASS].]` : heading
    const control = !replay || workAlert || source.peerNotice ? '' : routingCorrection ? RECEIPT_ROUTING : receiptOnly ? RECEIPT_CLOSED : RECEIPT_RESTART
    const result = replay?.text ?? text
    const resultPrefix = control ? `\n[Host instruction] ${control}\n` : '\n'
    const originPrefix = origin ? `${origin.text}\n` : replay && !source.peerNotice ? '[Original peer result follows.]\n' : ''
    // v18.10：将 [Host note: ...] 改为首行内联附注（位于首个换行符之前，与 independentRequest 保持同一不变量），
    // 确保所有新投递信封均原生满足 delivered.endsWith('\n' + result) 与 body.slice(body.indexOf('\n') + 1) === result。
    const isOwnChatTarget = targetSessionId === rt.chatOf(toId) && !rt.groupOwners.has(targetSessionId)
    const activeTurnEntry = steer ? rt.live?.get?.(targetSessionId) : undefined
    const activeTurnSrc = activeTurnEntry?.info
    const steeringIntoActiveUserTurn = Boolean(
      steer && isOwnChatTarget && (
        activeTurnSrc?.kind === 'user'
        || activeTurnSrc?.kind === 'user-question-reply'
        || activeTurnSrc?.audience === 'user'
        || (activeTurnEntry !== undefined && agent?.inbox?.routeTurn === activeTurnEntry.turn && agent?.inbox?.turnLane === 'public')
      ),
    )
    const userReportFooter = !isOwnChatTarget || replay || progressOnAssignment
      ? ''
      : steeringIntoActiveUserTurn
        ? ' [Host note: This internal receipt arrived during an active foreground user turn whose final reply is already shown directly in the main chat; fold any user-relevant update into your single reply without calling report_to_user plus a separate trailing meta-note.]'
        : internalReceipt
          ? ' [Host note: Plain text in this turn stays in background notes; to report directly to the user or ask for a decision in the main chat, call report_to_user (or ask_user), or start your user-facing message with [TO_USER] if tools are unavailable; return only [PASS] if nothing needs user attention.]'
          : (role === 'report' && work === undefined)
            ? ' [Host note: To send a user-facing update or ask for a decision in the main chat, prefer report_to_user (or ask_user); return [PASS] if nothing needs user attention.]'
            : (role === 'reply' && work === undefined && audience !== 'user')
              ? ' [Host note: Plain text in this turn stays in background notes; call report_to_user (or ask_user) to message the user directly, or prefix with [TO_USER] if tools are unavailable; return only [PASS] if nothing needs user attention.]'
              : ''
    // A steered message cuts into a running turn at its next step; a follow-up
    // queues for the next turn (see turns.js for how each is routed).
    const message = createUserMessage({
      content: [
        { type: 'text', text: `${originHeading}${independentRequest && role === 'request' && audience !== 'user' && roomId === undefined ? ' [Your final response is delivered to the sender on this assignment. Finish by returning the result once in your final response. Use message_bot with requires_reply=true for a decision or a serious blocker. Routine progress is saved for the final answer.]' : ''}${userReportFooter}${resultPrefix}${originPrefix}${result}` },
        ...(replay?.attachments ?? [
          ...images.map(attachment => ({ type: 'image', attachment })),
          ...files.map(attachment => ({ type: 'file', attachment })),
        ]),
      ],
      source,
    })
    if (verifiedPeerReply && !verifiedPeerReply(agent)) throw new Error('Private reply was canceled or its authority changed before admission')
    if (review && (agent.session.id !== targetSessionId || !reviewRoute(fromId, toId, targetSessionId, parentExchangeId))) {
      throw Object.assign(new Error('Review target changed'), { code:'WORK_REVIEW_STALE' })
    }
    // 解析会话和准备工具都有异步间隙。仅在入队前核实本次自动续办，校验函数不进入日志。
    if (admitQuotaRetry) {
      if (role !== 'continue' || !admitQuotaRetry(agent)) {
        throw Object.assign(new Error('Quota recovery target changed'), { code:'QUOTA_RETRY_STALE' })
      }
      const seen = agent.session.snapshotEvents().some(event =>
        event.type === 'user/message' && event.data.source?.exchangeId === exchangeId ||
        event.type === 'agent/inbox/spliced' && event.data.inserted.some(item => item.source?.exchangeId === exchangeId))
      if (seen) throw Object.assign(new Error('Previously admitted quota recovery'), { code:'QUOTA_RETRY_REVIEW' })
    }
    const humanUrgentFollowup = audience === 'user' && (resumed === true || role === 'continue')
    const isHumanTier = item => item?.source?.kind === 'user'
      || item?.source?.kind === 'user-question-reply'
      || (item?.source?.kind === 'bot' && item?.source?.audience === 'user' && (item?.source?.resumed === true || item?.source?.role === 'continue'))
    const promoteToIndex = (msg, idx) => {
      if (idx === 0) {
        if (rt.movePendingToFront) rt.movePendingToFront(targetSessionId, agent.inbox, msg)
        else if (agent.inbox.remove?.(msg.id)) agent.inbox.prepend('next-turn', msg)
      } else if (idx > 0) {
        if (rt.movePendingToIndex) rt.movePendingToIndex(targetSessionId, agent.inbox, msg, idx)
        else if (typeof agent.inbox?.splice === 'function') {
          const rows = agent.inbox.nextTurn ?? []
          const cur = rows.findIndex(row => row.id === msg.id)
          if (cur > idx) agent.inbox.splice('next-turn', idx, cur - idx + 1, [msg, ...rows.slice(idx, cur)])
        }
      }
    }
    const enqueue = () => {
      verifyOwner(agent)
      if (steer) agent.steer(message)
      else if (mainBotPriority && !humanUrgentFollowup && rt.holdMainPriority?.(agent)) {
        agent.followup({ ...message, source: { ...message.source, mainBotPriority:false } })
      } else if ((humanUrgentFollowup || mainBotPriority) && typeof agent.inbox?.prepend === 'function') {
        agent.followup(message)
        const inNextTurn = agent.inbox.nextTurn ?? []
        if (inNextTurn.length > 1 && inNextTurn[0]?.id !== message.id) {
          const afterHigher = inNextTurn.findIndex(item => item.id !== message.id
            && !isHumanTier(item)
            && (humanUrgentFollowup || item?.source?.mainBotPriority !== true))
          if (afterHigher >= 0 && afterHigher < inNextTurn.length - 1) promoteToIndex(message, afterHigher)
        }
      } else if (boardReviewPriority && typeof agent.inbox?.prepend === 'function') {
        const before = agent.inbox.nextTurn ?? []
        const firstLower = before.findIndex(item => !isHumanTier(item)
          && item?.source?.mainBotPriority !== true
          && item?.source?.boardReviewPriority !== true)
        if (firstLower === -1) {
          agent.followup(message)
        } else {
          const queuedReviews = before.slice(0, firstLower).filter(item => item?.source?.boardReviewPriority === true).length
          const hasYielded = before.some(item => item?.source?.boardReviewPriority === false)
          const used = recentReviewBurst(agent.session) + queuedReviews
          if (hasYielded || used >= REVIEW_PRIORITY_BURST_LIMIT) {
            agent.followup({ ...message, source: { ...message.source, boardReviewPriority: false } })
          } else {
            agent.followup(message)
            const inNextTurn = agent.inbox.nextTurn ?? []
            const insertAt = inNextTurn.findIndex(item => item.id !== message.id
              && !isHumanTier(item)
              && item?.source?.mainBotPriority !== true
              && item?.source?.boardReviewPriority !== true)
            if (insertAt >= 0 && insertAt < inNextTurn.length - 1) promoteToIndex(message, insertAt)
          }
        }
      } else agent.followup(message)
      // 与入队处于同一同步调用栈，只对本次派发执行。回放和队列记录不携带回调。
      if (role === 'request' || notice) boardAssignment?.onEnqueued?.()
    }
    if (rt.board && (role === 'request' || (role === 'reply' && boardAssignment)) && fromId && !roomId
        && !fromRoomId && !abandoned && !deferred && !resumed && !retried && (!resent || formalOrder) && !replay && !workAlert && !verifiedPeerReply) {
      await rt.board.transmit({
        source: 'bot', role, botId: toId, issuerId: fromId, inputId: exchangeId, text: boardAssignment?.text ?? text,
        sessionId: targetSessionId, senderSessionId: boardAssignment?.senderSessionId ?? fromSessionId ?? fromPart,
        messageId: message.id, assignment: formalOrder || boardAssignment?.assignment, parentId: boardAssignment?.parentId,
        expiresAt: role === 'request' ? source.expiresAt : undefined,
      }, formalOrder ? async () => {
        await recordBeforeSend()
        if (rt.botOf(toId) !== to || rt.botOf(fromId) !== from || rt.selfOf(targetSessionId) !== toId) {
          throw new Error('Task scope unavailable')
        }
        enqueue()
      } : enqueue)
    } else enqueue()
    const durable = await ctx.sessions.flush(agent.session)
    if (admitQuotaRetry && durable !== true) throw new Error('Quota recovery journal unacknowledged')
    if ((review || verifiedPeerReply) && durable !== true) throw new Error('Private reply recipient journal unacknowledged')
    // The staged-reply owner verifies the exact journal envelope and writes its
    // delivered marker. The ordinary queue must not also replay this reply.
    if (verifiedPeerReply) return exchangeId
    if (book !== undefined) {
      rt.ledger.append(book, {
        event: 'delivered',
        id: exchangeId,
        sessionId: targetSessionId,
        time: Date.now(),
        ...(typeof failureRequestId === 'string' && failureRequestId !== '' ? { failureRequestId } : {}),
        ...(typeof work === 'string' && work !== '' ? { work } : {}),
      })
      // 复核提示保留单独的恢复标记，需要能在重启后验证这次投递。
      if (review) await rt.ledger.written(book)
      else await rt.ledger.written(book).catch(() => {})
    } else if (recordExchange && EXCHANGE_ROLES.has(role) && !deferred && !resumed && !retried) {
      // A message no Bot of the team sent keeps the record it had before the ledger.
      // Recorded once the message is in the Session: an earlier record would show
      // a failed delivery as delivered. The whole text is in its file, or in the
      // Session it goes to; exchangeText reads it back there. Resends keep any
      // existing record; only a merged request replaces it with its added text.
      const kept = headOf(text, TEXT_KEPT)
      const whole = length !== undefined ? { length, files } : kept.length < text.length ? { length: text.length, sessionId: targetSessionId } : {}
      const entry = { id: exchangeId, from: fromId, to: toId, text: kept, ...whole, ...(notice ? { peerNotice: true } : {}), ...(parentExchangeId ? { parentExchangeId } : {}), ...(images.length ? { images, imageSessionId: targetSessionId } : {}), role, time: Date.now(), ...(replyTo ? { replyTo } : {}), ...(audience === 'user' ? { audience } : {}) }
      const earlier = state.exchanges.findIndex(other => other.id === exchangeId)
      if (earlier === -1) state.exchanges.push(entry)
      else if (merged) state.exchanges[earlier] = entry
      void rt.save().catch(() => {})
    }
    return exchangeId
  }

  // A message between Bots, whole, from the Session it was delivered to: the message
  // there is its header line, then the text. `whole` is false when only the start could
  // be read (the Session is gone, or the message is past what the dialog shows).
  async function exchangeText(entry) {
    // A message of the ledger is whole there, or in its file when it went as one.
    if (entry.ledger === true && entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: headOf(entry.text, TEXT_SHOW_MAX), whole: false }
    if (entry.ledger === true) return { text: headOf(entry.text, TEXT_SHOW_MAX), whole: entry.text.length <= TEXT_SHOW_MAX }
    if (entry.length === undefined) return { text: entry.text, whole: true }
    if (entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: entry.text, whole: false }
    try {
      for await (const event of rt.eventsBackwards(entry.sessionId ?? rt.chatOf(entry.to), AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        if (event.type !== 'user/message' || event.data?.source?.exchangeId !== entry.id) continue
        const delivered = textOf(event.data.content)
        const text = stripLegacyUserReportFooter(delivered.slice(delivered.indexOf('\n') + 1))
        return { text: headOf(text, TEXT_SHOW_MAX), whole: text.length <= TEXT_SHOW_MAX }
      }
    } catch (error) {
      rt.warn('ds-bot: message %s not read back: %s', entry.id, error)
    }
    return { text: entry.text, whole: false }
  }

  // A message a Bot sends past MESSAGE_INLINE_MAX goes as a DSH file: it is stored once,
  // not in every Session it reaches, and the model reads it with its file tools when it
  // needs it. Undefined when this DSH cannot store files.
  async function attachLong(text, name) {
    if (text.length <= MESSAGE_INLINE_MAX) return { text, files: [] }
    try {
      const file = await ctx.get?.('attachments')?.saveFile({ data: new TextEncoder().encode(text), name })
      if (file === undefined) return undefined
      // The file stays verbatim, so a line past what the read tool shows needs another way.
      const wide = text.split('\n').some(line => line.length > READ_LINE_MAX)
      const note = `[A long message: ${text.length} characters. Its start is below; all of it is in the attached file. Read the file before you act on it.${wide ? ` Some lines are longer than the ${READ_LINE_MAX} characters the read tool shows of a line; read those with a shell command.` : ''}]`
      return { text: `${note}\n${headOf(text, LONG_HEAD)}…`, files: [file], length: text.length }
    } catch (error) {
      rt.warn('ds-bot: long message not stored as a file: %s', error)
      return undefined
    }
  }

  // The text of a stored file, limited to what the dialogs show by default.
  async function fileText(file, maxLength = TEXT_SHOW_MAX) {
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const decoder = new TextDecoder()
    let text = ''
    try {
      for await (const chunk of attachments.readFileStream(file, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        text += decoder.decode(chunk, { stream: true })
        if (text.length > maxLength) return { text: headOf(text, maxLength), whole: false }
      }
    } catch (error) {
      rt.warn('ds-bot: file %s not read: %s', file?.name, error)
      return undefined
    }
    text += decoder.decode()
    return { text, whole: true }
  }

  // 原通知必须已经投递。回执可先进入本轮会话再落投递标记，核对已写入的同一笔回信，不据此宣布送达。
  function matchesStopReceipt(from, to, noticeId, replyId, sessionId, text) {
    if (!from || !to || from === to) return false
    const pair = pairRecords(from,to)
    if (pair.marks.some(mark => mark.id === replyId && mark.sessionId !== sessionId)) return false
    const notice = pair.shown.get(noticeId)
    const reply = pair.written.get(replyId)
    return notice?.role === 'stopped' && notice.from === to && notice.to === from && !notice.roomId &&
      reply?.role === 'reply' && reply.replyTo === noticeId && reply.from === from && reply.to === to &&
      reply.text === text && !reply.roomId && !reply.audience && !reply.images?.length && !reply.files?.length
  }

  const exchangesOf = (a, b) => pairMessages(a, b).map((record) => {
    const kept = headOf(record.text ?? '', TEXT_KEPT)
    const { delivered: _delivered, ...rest } = record
    return { ...rest, text: kept, ...(record.length === undefined && kept.length < (record.text ?? '').length ? { length: record.text.length } : {}) }
  })
  const exchangeOf = (id, a, b) => {
    const record = pairMessages(a, b).find(item => item.id === id)
    if (record === undefined) return undefined
    // Imported from before the ledger: as whole as it was kept then.
    if (record.sessionId !== undefined || (record.length !== undefined && !(record.files?.length > 0))) return record
    return { ...record, ledger: true }
  }

  // Staged private attachments only use this work's original pinned physical reply route.
  const pendingReplies = () => state.stagedPrivateReplySettlements ??= {}
  const settling = new Map()
  const required = () => rt.save({ required: true })
  const replyId = requestId => 'dsbot-staged-peer-' + createHash('sha256').update(requestId).digest('hex')
  const sameValue = (left, right) => JSON.stringify(left) === JSON.stringify(right)
  const attachmentIds = blocks => blocks.filter(block => block.type === 'image' || block.type === 'file')
    .map(block => [block.type, block.attachment?.attachmentId])

  function fullReplyCut(session) {
    const events = session.snapshotEvents()
    if (!events.length || events.length !== session.seq || events.some((event, index) => event.seq !== index)) {
      throw new Error('Private reply journal is not a complete cut')
    }
    return events
  }

  function replyAuthority(row) {
    const target = privateReplyAttachmentTarget(rt, row.sessionId, row.source)
    return target?.destination === row.destination && target.owner === row.owner
      && target.sender === row.sender && target.requestId === row.requestId
      && (row.parent ? target.work.parent === row.parent && state.works?.[row.parent]?.to === row.sender
        : !state.works?.[target.work.parent])
      && !row.recipientStop && sameValue(target.work.privateReplyAttachments, row.stage)
      && pendingReplies()[row.requestId] === row ? target : undefined
  }

  function findPrivateReply(recipient, row) {
    const messages = new Map(), claims = new Map()
    const queues = { 'next-turn': [], 'next-step': [] }
    let turn, removed, terminal
    const validate = (message, event) => {
      const src = message.source
      if (src?.kind !== SOURCE_KIND || src.form !== 'relay' || src.role !== 'reply'
          || src.senderSessionId !== row.owner || src.replyTo !== row.requestId
          || src.audience === 'user' || src.roomId !== undefined || src.senderRoomId !== undefined) return
      if (src.exchangeId === 'dsbot-canceled-' + row.requestId) return
      if (src.exchangeId !== row.exchangeId) throw new Error('A different reply already owns this original')
      const firstText = message.content?.[0]?.type === 'text' ? message.content[0].text : undefined
      if (!message.id || src.work !== row.parent || src.abandoned || src.resumed || src.retried
          || typeof firstText !== 'string'
          || (!firstText.endsWith('\n' + row.text) && !stripLegacyUserReportFooter(firstText).endsWith('\n' + row.text))
          || !sameValue(attachmentIds(message.content), [
            ...row.stage.images.map(image => ['image', image.attachmentId]),
            ...row.files.map(file => ['file', file.attachmentId]),
          ])) throw new Error('Private reply journal identity differs from the prepared envelope')
      messages.set(message.id, { messageId: message.id, seq: event.seq })
      return message.id
    }
    for (const event of fullReplyCut(recipient)) {
      const data = event.data
      if (event.type === 'turn/start') turn = data.turn
      if (event.type === 'turn/end' && claims.size && [...claims.values()][0].turn === data.turn) {
        terminal = { kind: data.reason?.kind, seq: event.seq }
      }
      if (event.type === 'user/message') {
        const id = validate(data, event)
        if (id) {
          if (claims.has(id)) throw new Error('Duplicate private reply claim')
          claims.set(id, { messageId: id, seq: event.seq, turn })
        }
        for (const key of Object.keys(queues)) queues[key] = queues[key].filter(item => item.id !== data.id)
      } else if (event.type === 'agent/inbox/spliced') {
        const queue = queues[data.target], count = data.removedCount ?? 0
        if (!queue || !Number.isSafeInteger(data.start) || data.start < 0 || data.start > queue.length
            || !Number.isSafeInteger(count) || count < 0 || data.start + count > queue.length || !Array.isArray(data.inserted)) {
          throw new Error('Private reply recipient inbox projection is incomplete')
        }
        for (const message of data.inserted) validate(message, event)
        const retired = queue.splice(data.start, count, ...data.inserted)
        for (const item of retired) {
          if (messages.has(item.id) && !data.inserted.some(other => other.id === item.id)) {
            removed = { messageId: item.id, seq: event.seq, outcome: data.outcome ?? 'unclassified' }
          }
        }
      }
    }
    if (messages.size > 1 || claims.size > 1) throw new Error('Duplicate private reply journal identity')
    const claimed = [...claims.values()][0]
    if (claimed) return { status: 'claimed', ...claimed, ...(terminal ? {terminal} : {}) }
    const waiting = Object.values(queues).flat().filter(item => messages.has(item.id))
    if (waiting.length > 1) throw new Error('Duplicate private reply pending identity')
    if (waiting.length) return { status: 'queued', ...messages.get(waiting[0].id) }
    if (removed) return { status: 'removed', ...removed }
    return { status: 'absent' }
  }

  function exactReplyBook(row) {
    const book = pairBook(row.owner, row.sender)
    const records = rt.ledger.records(book).filter(record => record.id === row.exchangeId)
    const prepared = records.filter(record => record.event === undefined)
    const delivered = records.filter(record => record.event === 'delivered')
    if (prepared.length > 1 || delivered.length > 1 || (delivered.length && !prepared.length)) {
      throw new Error('Private reply ledger is ambiguous')
    }
    const first = prepared[0]
    if (first && (first.from !== row.owner || first.to !== row.sender || first.role !== 'reply'
        || first.replyTo !== row.requestId || first.text !== row.text || first.imageSessionId !== row.destination
        || first.audience !== undefined || first.roomId !== undefined || !sameValue(first.images, row.stage.images)
        || first.length !== row.length || !sameValue(first.files ?? [], row.files))) {
      throw new Error('Private reply ledger identity differs from the prepared envelope')
    }
    if (delivered[0] && delivered[0].sessionId !== row.destination) throw new Error('Private reply ledger recipient changed')
    return { book, prepared: first !== undefined, delivered: delivered.length === 1 }
  }

  async function recoverReply(row, agentSource) {
    if (row?.version !== 2 || row.exchangeId !== replyId(row.requestId) || (row.stage?.images?.length ?? 0) === 0) {
      throw new Error('Private reply envelope version or identity is invalid')
    }
    // Do not route an old envelope to the sender's replacement conversation.
    if (rt.chatOwners.get(row.destination) !== row.sender || rt.groupOwners.has(row.destination)
        || rt.chatOwners.get(row.sessionId) !== row.owner) throw new Error('Private reply physical owner changed')
    const recipient = await resolveAgent(row.destination)
    if (recipient.session.id !== row.destination || await ctx.sessions.flush(recipient.session) !== true) {
      throw new Error('Private reply recipient journal unacknowledged')
    }
    let observed = findPrivateReply(recipient.session, row)
    let mark = exactReplyBook(row)
    if (observed.status === 'removed') {
      if (row.recipientStop?.messageId !== observed.messageId || observed.outcome !== 'canceled') {
        // A removed unclaimed item never proves delivery. A shutdown admitted by
        // current DSH preserves inbox. Legacy or ambiguous removal stays held.
        throw new Error('An unclaimed private reply was removed without matching explicit cancellation proof')
      }
      if (state.works?.[row.requestId]?.privateReplyAttachments?.originalInputId === row.stage.originalInputId) {
        rt.closeWork?.(row.requestId, rt.botOf(row.owner)?.name ?? 'The other Bot',
          'The private reply was canceled before the original sender read it.', { canceled: true })
      }
      delete pendingReplies()[row.requestId]
      try { await required() } catch (error) { pendingReplies()[row.requestId] = row; throw error }
      return { disposition: 'recipient-canceled' }
    }
    if (observed.status === 'absent') {
      if (mark.delivered) throw new Error('Private reply ledger has no corresponding durable journal receipt')
      const authority = replyAuthority(row)
      const source = agentSource ?? (authority && await resolveAgent(row.sessionId))?.session
      if (!authority || !source || stagedReplyCanceled(rt, source, row.stage, row.native)) {
        // A complete cut proves no delivery. An invalid source can never move this reply.
        if (pendingReplies()[row.requestId] === row) {
          delete pendingReplies()[row.requestId]
          try { await required() } catch (error) { pendingReplies()[row.requestId] = row; throw error }
        }
        return { disposition: 'canceled-or-no-longer-owned' }
      }
      // Also verify the same completed terminal after cold restart; partial text or a
      // newer turn with an unrelated owner cannot dispatch this prepared envelope.
      fullReplyCut(source)
      const matchesTerminal = () => {
        const terminal = stagedReplyTerminal(source, row.stage, row.terminalSeq, rt)
        return terminal && terminal.finalSeq === row.finalSeq && terminal.fingerprint === row.finalFingerprint
      }
      if (!matchesTerminal()) throw new Error('Prepared private reply lost its durable original terminal')
      if (await rt.preparePeerReply?.(row.requestId) === false || rt.holdPeerReply?.(row.requestId, true)) {
        throw new Error('Private reply retained pending task board verification')
      }
      const verify = agent => agent === recipient && !!replyAuthority(row) && !rt.holdPeerReply?.(row.requestId, true)
        && !stagedReplyCanceled(rt, source, row.stage, row.native) && matchesTerminal()
      await deliver({ fromId: row.owner, toId: row.sender, sessionId: row.destination,
        text: row.text, role: 'reply', replyTo: row.requestId, exchangeId: row.exchangeId,
        images: row.stage.images, ...(row.files.length ? { files: row.files, length: row.length } : {}),
        ...(row.parent ? { work: row.parent } : {}), ...(row.peerOrigin ? { peerOrigin: row.peerOrigin } : {}), verifiedPeerReply: verify })
      if (await ctx.sessions.flush(recipient.session) !== true) throw new Error('Private reply journal unacknowledged after admission')
      observed = findPrivateReply(recipient.session, row)
      mark = exactReplyBook(row)
    }
    if (!['queued', 'claimed'].includes(observed.status) || !mark.prepared) throw new Error('Private reply has no durable exact receipt')
    if (!mark.delivered) {
      rt.ledger.append(mark.book, { event: 'delivered', id: row.exchangeId, sessionId: row.destination, time: Date.now() })
      await rt.ledger.written(mark.book)
    }
    // Only now remove work or its prepared envelope. The independently keyed
    // envelope outlives normal close/drop/abandon handlers and their async saves.
    if (replyAuthority(row)) rt.closeWork?.(row.requestId, rt.botOf(row.owner)?.name ?? 'The other Bot', row.answer)
    const proof = { disposition: 'delivered', sessionId: row.destination, exchangeId: row.exchangeId, ...observed }
    if (pendingReplies()[row.requestId] === row) {
      // A native finality record has its own durable ACK. Keep this exact receipt
      // through that ACK so a restart cannot turn success into owner-unavailable.
      if (row.native) {
        row.delivered = proof
        await required()
      } else {
        delete pendingReplies()[row.requestId]
        try { await required() } catch (error) { pendingReplies()[row.requestId] = row; throw error }
      }
    }
    return proof
  }

  function hasDeliveredStagedPrivateReply(id, owner, sender) {
    if (!id || !owner || !sender) return false
    const entry = exchangeOf(replyId(id), sender, owner)
    return entry?.replyTo === id && entry.from === owner && entry.to === sender && entry.role === 'reply'
  }

  async function retireStagedPrivateReply(requestId, proof) {
    const row = pendingReplies()[requestId]
    if (!row?.native || proof.disposition !== 'delivered' || !sameValue(row.delivered, proof)) return
    delete pendingReplies()[requestId]
    try { await required() } catch (error) { pendingReplies()[requestId] = row; throw error }
  }

  async function markStagedPrivateReceiptStop(agent) {
    if (!agent?.session || rt.readOnly?.() !== undefined) return
    const matches = Object.values(state.stagedPrivateReplySettlements ?? {}).filter(row =>
      row.destination === agent.session.id && rt.chatOwners.get(row.destination) === row.sender)
    let changed = false
    for (const row of matches) {
      const receipt = findPrivateReply(agent.session, row)
      if (receipt.status !== 'queued') continue
      row.recipientStop = { messageId: receipt.messageId, at: Date.now() }
      changed = true
    }
    if (changed) await required()
  }

  function oneStagedReply(id, fn) {
    if (settling.has(id)) return settling.get(id)
    const pending = Promise.resolve().then(fn).finally(() => settling.delete(id))
    settling.set(id, pending)
    return pending
  }

  function finishStagedPrivateReply({ sessionId, source, text, long, terminalSeq, native }) {
    const requestId = source.exchangeId
    return oneStagedReply(requestId, async () => {
      let row = pendingReplies()[requestId]
      if (!row) {
        const target = privateReplyAttachmentTarget(rt, sessionId, source)
        const stage = stagedPrivateReplyAttachments(rt, sessionId, source)
        if (!target || !stage) return { disposition: 'canceled-or-no-longer-owned' }
        const { session } = await resolveAgent(sessionId)
        if (session.id !== sessionId || await ctx.sessions.flush(session) !== true) throw new Error('Private reply source journal unacknowledged')
        if (stagedReplyCanceled(rt, session, stage, native) || !sameValue(stage, stagedPrivateReplyAttachments(rt, sessionId, source))) {
          return { disposition: 'canceled-or-no-longer-owned' }
        }
        fullReplyCut(session)
        const terminal = stagedReplyTerminal(session, stage, terminalSeq, rt)
        if (!terminal) throw new Error('Only the original completed substantive answer can include the staged images')
        const parent = state.works?.[target.work.parent] ? target.work.parent : undefined
        const peerOrigin = !parent ? peerOriginForReply(rt, requestId, target.owner, target.sender) : undefined
        row = { version: 2, requestId, exchangeId: replyId(requestId), sessionId, owner: target.owner,
          sender: target.sender, destination: target.destination, source: structuredClone(source), stage: structuredClone(stage),
          terminalSeq: terminal.seq, finalSeq: terminal.finalSeq, finalFingerprint: terminal.fingerprint,
          answer: text, text: long?.text ?? text, files: long?.files ?? [],
          ...(long?.length !== undefined ? { length: long.length } : {}),
          ...(parent ? { parent } : {}), ...(peerOrigin ? { peerOrigin } : {}), ...(native ? { native } : {}) }
        pendingReplies()[requestId] = row
        try { await required() }
        catch (error) {
          if (pendingReplies()[requestId] === row) delete pendingReplies()[requestId]
          throw error
        }
      } else if (row.sessionId !== sessionId || row.source.senderSessionId !== source.senderSessionId || row.terminalSeq !== terminalSeq) {
        throw new Error('A different turn cannot take over this private reply envelope')
      }
      return recoverReply(row)
    })
  }

  function heldReplyError(requestId, error) {
    rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'STAGED_PRIVATE_REPLY_HELD',
      text: 'Private reply retained for proof before any retry: ' + String(error?.message ?? error).slice(0, 180) })
  }

  async function recoverStagedPrivateReplies() {
    // Do the durable envelopes before considering stage-only work.
    for (const [id, row] of Object.entries(state.stagedPrivateReplySettlements ?? {})) {
      if (row.native && row.delivered) {
        const settled = Object.values(state.localAgents?.peerFinality ?? {}).some(held => held.state === 'settled'
          && held.delivered?.exchangeId === row.exchangeId && held.delivered?.messageId === row.delivered.messageId)
        if (settled) { await retireStagedPrivateReply(id, row.delivered).catch(error => heldReplyError(id, error)); continue }
      }
      await oneStagedReply(id, () => recoverReply(row)).catch(error => heldReplyError(id, error))
    }
    for (const [id, work] of Object.entries(state.works ?? {})) {
      const stage = work.privateReplyAttachments
      if (stage?.version !== 2 || stage.native || pendingReplies()[id] || rt.waitsWork(id)) continue
      try {
        const { session } = await resolveAgent(stage.sessionId)
        if (session.id !== stage.sessionId || await ctx.sessions.flush(session) !== true) throw new Error('Private reply source history unavailable')
        const terminal = stagedReplyTerminal(session, stage, undefined, rt)
        const source = privateReplyActorFromStage(stage)
        if (!terminal || stagedReplyCanceled(rt, session, stage)) continue
        const name = rt.botOf(stage.owner)?.name ?? 'The other Bot'
        if (await rt.preparePeerReply?.(id) === false || rt.holdPeerReply?.(id, !!terminal.text?.trim())) continue
        const text = rt.answerText(id, absoluteLinks(terminal.text, rt.sessionFolder?.(session)), name)
        const long = text.length > MESSAGE_INLINE_MAX ? await attachLong(text, 'Answer from ' + name + '.txt') : undefined
        if (rt.holdPeerReply?.(id, !!terminal.text?.trim())) continue
        await finishStagedPrivateReply({ sessionId: stage.sessionId, source, text, long, terminalSeq: terminal.seq })
      } catch (error) { heldReplyError(id, error) }
    }
  }
  Object.assign(rt, {
    resolveAgent, deliver, confirmWorkReview, exchangeText, attachLong, fileText, exchangesOf, exchangeOf, matchesStopReceipt,
    deliveredReplyOf, wasReplyDelivered, deliveredFailuresOf, wasFailureRequestDelivered,
    replacedStopReceipt: (session,record) => replacedStopReceipt(rt,session,record,
      rt.ledger.records(pairBook(record.botId,record.trigger.senderSessionId))),
    finishStagedPrivateReply, recoverStagedPrivateReplies, retireStagedPrivateReply, hasDeliveredStagedPrivateReply, markStagedPrivateReceiptStop,
  })
}
