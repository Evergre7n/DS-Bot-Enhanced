// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { invalidBackgroundReceipt } from '../../shared/runaway-turn-guard.js'
import { privateReplyAttachmentTarget, privateReplyCanceled, stagedPrivateReplyAttachments, substantivePeerReply } from '../peer-audience.js'
import { stripLegacyUserReportFooter } from '../text.js'
import { createHash } from 'node:crypto'

const digest = value => createHash('sha256').update(value).digest('hex')
const privateRequest = info => info?.kind === 'bot' && info.role === 'request' && info.audience !== 'user' && !info.roomId && !info.senderRoomId
const textOf = blocks => (blocks ?? []).filter(block => block?.type === 'text').map(block => block.text ?? '').join('')
const failedNativeTools = receipt => {
  const outcome = receipt?.nativeToolOutcome
  return outcome?.failedCount > 0 && outcome.failedCount === outcome.attempted && outcome.hostCalls === 0
}

// 只拼接同一原件、同一原生 context 的 drain；别的真人、群或同事输入不能借正文。
export function nativePeerBody(session, receipt, proof, info) {
  if (session.id !== receipt.sessionId || proof.sessionId !== session.id || !privateRequest(info)) throw new Error('native peer owner mismatch')
  const events = session.snapshotEvents().filter(event => event.seq <= proof.seq)
  const final = events.find(event => event.seq === proof.seq && event.type === 'assistant/message' && event.data?.message?.id === proof.messageId)
  const saved = final?.data?.message?.source?.replayState?.dsbotNativeDelivery
  if (saved?.id !== receipt.id || JSON.stringify(saved) !== JSON.stringify(receipt) || digest(textOf(final.data.message.content)) !== receipt.bodySha256) throw new Error('native peer body proof mismatch')
  if (receipt.lane !== `exchange:${info.exchangeId}` && receipt.lane !== `work:${info.work}`) throw new Error('native peer audience mismatch')
  const turns = new Set([receipt.originTurn]), segments = [], seen = new Set()
  let turn, original = false
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data.turn
    if (event.type === 'user/message') {
      const source = event.data.source
      if (turn === receipt.originTurn && privateRequest(source) && source.exchangeId === info.exchangeId && source.senderSessionId === info.senderSessionId) original = true
      if (source?.kind === 'dsbot-continuation' && source.version === 1 && source.sessionId === session.id && source.originTurn === receipt.originTurn
        && source.lane === receipt.lane && source.routing?.nativeContext === receipt.contextKey && turns.has(source.previousTurn)) turns.add(turn)
    }
    if (event.type !== 'assistant/message' || !turns.has(event.data?.turn ?? turn)) continue
    const message = event.data?.message
    if (!message) continue
    const pause = message.source?.replayState?.dsbotSchedulerPause
    if (event !== final && pause?.contextKey !== receipt.contextKey) continue
    if (seen.has(message.id)) throw new Error('duplicate native peer text segment')
    seen.add(message.id)
    segments.push(textOf(message.content))
  }
  if (!original || !turns.has(final.data.turn)) throw new Error('native peer original input is unverified')
  return { text: segments.join(''), turn: final.data.turn, segmentIds: [...seen], bodySha256: digest(segments.join('')) }
}

export function installNativePeerFinality(rt, ctx, store, absoluteLinks, writesToolCall, stripWrittenCalls) {
  const inFlight = new Map()
  const records = () => store().peerFinality ??= {}
  const note = (row, error) => rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'NATIVE_PEER_FINALITY_HELD', sessionId: row.sessionId,
    text: 'Implicit peer reply remains retained until its original terminal and recipient receipt are verified: ' + String(error?.code ?? error?.message ?? error).slice(0, 240) })

  ctx.on('agent/native-delivery-committing', async (payload, next) => {
    const { agent, receipt, proof } = payload, session = agent?.session, sid = session?.id
    if (sid !== receipt?.sessionId) throw new Error('native handoff session mismatch')
    const entry = rt.liveOf?.(sid), info = entry?.info
    if (!privateRequest(info)) return next()
    if (entry.originTurn !== receipt.originTurn) throw new Error('native handoff original turn mismatch')
    const body = nativePeerBody(session, receipt, proof, info)
    const origin = { ...info }; delete origin.nativeDeliveryHandled
    const prior = records()[receipt.id]
    const imageIntent = prior?.record.imageIntent ?? (stagedPrivateReplyAttachments(rt, sid, info) !== undefined)
    const record = { version: 1, ...(imageIntent ? { imageIntent } : {}), sessionId: sid, receipt: structuredClone(receipt), proof: structuredClone(proof), info: origin,
      text: absoluteLinks(body.text, rt.sessionFolder?.(session)), turn: body.turn, segmentIds: body.segmentIds,
      retryExpected: origin.retried !== true && writesToolCall(body.text) }
    if (prior && JSON.stringify(prior.record) !== JSON.stringify(record)) throw new Error('native peer finality record changed')
    if (!prior) records()[receipt.id] = { record, state: 'pending' }
    try { await rt.save(imageIntent ? { required: true } : undefined) } catch (error) { if (!prior) delete records()[receipt.id]; throw error }
    // 正文收据只证明已留存；不证明原件成功，也不在这里给同事发消息。
    entry.info = { ...info, nativeDeliveryHandled: true }
    entry.nativePeerReply = { id: receipt.id, text: record.text }
    return { handoff: { version: 1, kind: 'peer-pending-finality', sourceExchangeId: info.exchangeId, receiptId: receipt.id } }
  })

  async function settle(session, event, id, options = {}) {
    const held = records()[id]
    if (!held || held.state === 'settled') return
    const row = held.record
    if (row.version !== 1 || session.id !== row.sessionId || id !== row.receipt.id) throw new Error('native peer terminal owner mismatch')
    const terminal = session.snapshotEvents().find(item => item.type === 'turn/end' && item.seq === event.seq && item.data.turn === row.turn)
    if (!terminal || terminal.seq <= row.proof.seq || ['yielded', 'paused', 'steered'].includes(terminal.data.reason?.kind)) throw new Error('native peer final terminal is unavailable')
    if (await ctx.get('sessions').flush(session) !== true) throw new Error('native peer terminal journal unacknowledged')
    const original = nativePeerBody(session, row.receipt, row.proof, row.info)
    if (absoluteLinks(original.text, rt.sessionFolder?.(session)) !== row.text) throw new Error('native peer retained text changed')
    const reason = terminal.data.reason, name = rt.botOf(rt.selfOf(session.id))?.name ?? 'The other Bot'
    const wroteCall = writesToolCall(row.text)
    let text = wroteCall ? stripWrittenCalls(row.text) || 'Tried to run a tool but wrote the call as text, so it did not run.' : row.text, disposition = 'completed'
    if (reason?.kind !== 'completed' || failedNativeTools(row.receipt)) {
      disposition = 'failed'
      const code = failedNativeTools(row.receipt) ? 'NATIVE_MCP_ACTION_UNCONFIRMED' : String(reason?.error?.code ?? reason?.kind ?? 'UNKNOWN').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80)
      text = reason?.kind === 'aborted' || reason?.kind === 'cancelled' || reason?.kind === 'canceled'
        ? `${name} was stopped before it completed your message. Its partial output was retained and was not delivered as an answer.`
        : `${name} could not answer your message: its model call failed (${code}). Tell the user if it matters; do not retry right away.`
    } else if (options.retry === true || row.retryExpected === true) disposition = 'retry-deferred'
    else if (invalidBackgroundReceipt(text)) {
      // 已核对原始凭据。异常回执不能交付正文、附带文件或充当静默成功。
      disposition = 'failed'
      text = name + ' returned an invalid acknowledgment. No answer was delivered. The original work remains unfinished.'
    }
    else if (row.info.peerRequest === true && row.info.replyOptional === true && text.trim() === '[PASS]') disposition = 'optional-pass'
    else if (row.info.peerRequest === true && row.info.replyOptional !== true && (text.trim() === '' || text.trim() === '[PASS]')) {
      text = `${name} ended without answering your question. No substantive answer was produced; the original work remains unfinished.`
    } else if (!text.trim()) disposition = 'empty'
    if (['retry-deferred', 'optional-pass', 'empty'].includes(disposition)) {
      if (disposition !== 'retry-deferred') rt.dropWork?.(row.info.exchangeId)
      held.state = 'settled'; held.disposition = disposition; held.terminalSeq = terminal.seq; await rt.save(); return
    }
    const source = row.info, self = rt.selfOf(session.id)
    if (!privateRequest(source) || rt.botOf(source.senderSessionId) === undefined || self === undefined) throw new Error('native peer recipient is no longer owned')
    const canceled = () => privateReplyCanceled(rt, source.exchangeId, source.senderSessionId, self)
      || rt.isNativeOriginalCanceled?.(session, row.receipt.contextKey, row.receipt.originTurn) === true
    const durableEnvelope = () => rt.state?.stagedPrivateReplySettlements?.[source.exchangeId]
    if (canceled() && !durableEnvelope() && (row.imageIntent || row.attachments || rt.state?.abandonedWorks?.[source.exchangeId]?.stagedPrivateReply)) {
      rt.dropWork?.(source.exchangeId)
      held.state = 'settled'; held.disposition = 'canceled'; held.terminalSeq = terminal.seq
      await rt.save({ required: true }); return
    }
    const workId = rt.workOf?.(source)
    if (reason?.kind === 'completed' && invalidBackgroundReceipt(row.text) && !canceled() &&
        !durableEnvelope() && rt.ownsWork?.(self, workId) && rt.waitsWork(workId)) {
      // 物理回合已结束，派单仍未交付。只保存复核状态，不能用诊断通知覆盖子项关系。
      rt.retainInterruptedReply?.(workId)
      held.state = 'settled'
      held.disposition = 'invalid-awaiting-delegated-work'
      held.terminalSeq = terminal.seq
      try { await rt.save({ required: true }) } catch (error) {
        held.state = 'pending'
        delete held.disposition
        delete held.terminalSeq
        throw error
      }
      return
    }
    const substantive = disposition === 'completed' && !wroteCall && substantivePeerReply(row.text)
    if (disposition === 'completed' && rt.ownsWork?.(self, workId)) {
      if (rt.waitsWork(workId)) {
        rt.holdWork(workId, text); held.state = 'settled'; held.disposition = 'waiting-delegated-work'; held.terminalSeq = terminal.seq; await rt.save(); return
      }
      text = rt.answerText(workId, text, name)
    }
    const back = rt.chatOwners.get(source.senderChatSessionId) === source.senderSessionId ? source.senderChatSessionId : rt.chatOf(source.senderSessionId)
    if (rt.chatOwners.get(back) !== source.senderSessionId) throw new Error('native peer recipient session changed')
    if ((row.imageIntent || row.attachments || durableEnvelope()) && substantive) {
      if (!durableEnvelope() && !privateReplyAttachmentTarget(rt, session.id, source)) {
        rt.dropWork?.(source.exchangeId)
        held.state = 'settled'; held.disposition = canceled() ? 'canceled' : 'owner-unavailable'; held.terminalSeq = terminal.seq
        await rt.save({ required: true }); return
      }
      const result = await rt.finishStagedPrivateReply({ sessionId: session.id, source, text, terminalSeq: terminal.seq,
        native: { contextKey: row.receipt.contextKey } })
      held.state = 'settled'; held.disposition = result.disposition; held.terminalSeq = terminal.seq
      if (result.disposition === 'delivered') held.delivered = result
      await rt.save({ required: true })
      await rt.retireStagedPrivateReply?.(source.exchangeId, result)
      return
    }
    const recipient = await rt.resolveAgent(back)
    const h = row.receipt.id, exchangeId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
    const find = () => {
      const messages = new Map()
      for (const event of recipient.session.snapshotEvents()) {
        const candidates = event.type === 'user/message' ? [event.data] : event.type === 'agent/inbox/spliced' ? event.data.inserted ?? [] : []
        for (const message of candidates) {
          const src = message.source
          if (src?.kind !== 'bot' || src.role !== 'reply' || src.senderSessionId !== self || src.replyTo !== source.exchangeId || src.exchangeId !== exchangeId) continue
          const body = textOf(message.content)
          const payload = body.slice(body.indexOf('\n') + 1)
          // 优先按原文精确比对；仅在历史 v18.5–v18.9 信封带旧版末尾 [Host note] 脚注时允许向后兼容剥离
          if (payload !== text && stripLegacyUserReportFooter(payload) !== text) throw new Error('native peer reply identity has different content')
          messages.set(message.id, { message, seq: event.seq })
        }
      }
      if (messages.size > 1) throw new Error('duplicate native peer terminal reply')
      return [...messages.values()][0]
    }
    if (await ctx.get('sessions').flush(recipient.session) !== true) throw new Error('native peer recipient journal unacknowledged')
    let delivered = find()
    if (!delivered && canceled() && (row.imageIntent || row.attachments || rt.state?.abandonedWorks?.[source.exchangeId]?.stagedPrivateReply)) {
      rt.dropWork?.(source.exchangeId)
      held.state = 'settled'; held.disposition = 'canceled'; held.terminalSeq = terminal.seq
      await rt.save({ required: true }); return
    }
    if (!delivered) {
      held.state = 'settling'; held.terminalSeq = terminal.seq; held.disposition = disposition; await rt.save()
      const work = rt.closeWork?.(source.exchangeId, name, text)
      try {
        await rt.deliver({ fromId: self, toId: source.senderSessionId, sessionId: back, text, role: 'reply', replyTo: source.exchangeId, exchangeId, ...(work ? { work } : {}) })
      } catch (error) {
        rt.forgetDelivery?.(exchangeId)
        rt.answerMissed?.(source.exchangeId)
        throw error
      }
      if (await ctx.get('sessions').flush(recipient.session) !== true) throw new Error('native peer reply journal unacknowledged')
      delivered = find(); if (!delivered) throw new Error('native peer terminal reply missing after delivery')
    }
    held.state = 'settled'; held.disposition = disposition; held.terminalSeq = terminal.seq
    held.delivered = { sessionId: back, messageId: delivered.message.id, seq: delivered.seq, exchangeId }
    await rt.save()
  }

  rt.finalizeNativePeerReply = (session, event, id, options) => {
    if (inFlight.has(id)) return inFlight.get(id)
    const promise = settle(session, event, id, options).catch(error => { const row = records()[id]?.record; if (row) note(row, error); throw error })
      .finally(() => inFlight.delete(id))
    inFlight.set(id, promise)
    return promise
  }
  return async function recoverNativePeerFinality() {
    for (const [id, held] of Object.entries(records())) {
      if (held.state === 'settled') continue
      const row = held.record
      try {
        const agent = await rt.resolveAgent(row.sessionId)
        const terminals = agent.session.snapshotEvents().filter(event => event.type === 'turn/end' && event.data.turn === row.turn)
        if (terminals.length !== 1) throw new Error('native peer recovery has no unique final terminal')
        await rt.finalizeNativePeerReply(agent.session, terminals[0], id)
      } catch (error) { note(row, error) }
    }
  }
}
