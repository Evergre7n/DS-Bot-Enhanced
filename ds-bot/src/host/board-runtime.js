// 接单在 Bot 本身的工具作用域内完成。登记前不把业务输入交给本地引擎或 API。
import { createHash, randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { pickNext } from '../shared/board-stats.js'
import { createBoardPump, createRouting, boardMarkerText } from './board-pump.js'
import { createTaskBoard, SUMMARY_LIMIT, OUTCOME_LIMIT } from './task-board.js'
import { resumeText } from './resume.js'
import { STEER_CUT } from './constants.js'
import { canonicalTeamToolName } from './turns.js'
import { createBoardApi, commandText } from './board-api.js'
import { createTaskLinks, resolveLinks } from './board-links.js'
import { boardFile } from './board-files.js'
import { isEnvIsolatedBot } from './privacy.js'
import { matchesConclusion, pinReview, reviewIntent, submission, verifiedHeadings } from './board-evidence.js'
import { boardContext, boardIsolated, canEnforce, continuationSource, decide, potentialContinuation, supplementTarget, priorHandoff, requestText, taskReference, roomAssignments } from './board-intake.js'

// 部分原生工具目录压缩了字段说明，接单和补报时也要给出同一组限制。
const reportLimits = 'Use short sentences. Max outcome ' + OUTCOME_LIMIT + ', summary ' + SUMMARY_LIMIT + ' UTF-16 units. Details in evidence. '

function isHostInterruptedBlocked(card) {
  if (!card || card.status !== 'blocked' || card.blockage || card.control) return false
  const ev = card.events?.findLast?.(e => !['score', 'edit', 'intervene'].includes(e.action))
  return ev?.action === 'block' && ev.by === 'host'
}

export function continuationBlockedHint(cards) {
  if (!Array.isArray(cards) || !cards.length) return ''
  const lines = cards.map(card => {
    const steps = Array.isArray(card.steps) ? card.steps : []
    const doneIdx = steps.flatMap((s, i) => (s?.done ? [i] : []))
    const openIdx = steps.flatMap((s, i) => (s?.done ? [] : [i]))
    const reason = String(card.reason || 'Host interrupted the prior turn.').replace(/\s+/g, ' ').slice(0, 120)
    return `${card.id} (status=blocked by host; reason="${reason}"; doneSteps=[${doneIdx.join(',')}]; openSteps=[${openIdx.join(',')}])`
  })
  return `\n[Task board recovery note] The interrupted turn left ${lines.length} host-blocked task(s): ${lines.join('; ')}. Call task_board get(id) to verify persisted files and prior tool receipts, then call resume(id, outcome) before step/progress/submit. Do not re-run completed steps or unverified side-effectful tools.`
}
const strings = { type: 'array', items: { type: 'string' } }
// 只返回本次写入后的清单快照。子任务计入总进度，但不能用 step 代为勾选。
function checklistReceipt(card, who, args) {
  if (!['plan','step','resume'].includes(args.action) || card.botId !== who.botId ||
      card.roomId !== who.roomId || !card.steps?.length) return
  const describe = index => {
    const text = card.steps[index]?.text
    if (typeof text !== 'string') return
    if (text.length <= 96) return { index, text }
    const preview = Array.from(text).slice(0,96).join('')
    return { index, text:preview, ...(preview.length < text.length ? { truncated:true } : {}) }
  }
  const openIndexes = card.steps.flatMap((item, index) => item.done ? [] : [index])
  return {
    checked: args.action === 'step' ? describe(args.index) : undefined,
    openIndexes,
    firstOpen: openIndexes.length ? describe(openIndexes[0]) : undefined,
    remainingRequired: card.dependencies.filter(item => item.required && !item.done).length,
  }
}
const user = { user: true }
const textOf = message => (message?.content ?? []).filter(p => p.type === 'text').map(p => p.text).join('\n').trim()
const inputOf = m => m.source?.rpcId || m.source?.exchangeId || m.id
const business = m => m?.source?.kind === 'user' || (m?.source?.kind === 'bot' && (['request', 'room', 'board'].includes(m.source.role) ||
  (m.source.role === 'resume' && m.source.resumed === true && m.source.form === 'relay')))
// 模型变更提示不改变本次继续指令的归属。其它工具、审批、群消息仍按原边界处理。
const modelNotice = source => source?.kind === 'model-selection' && source.form === 'notice' &&
  typeof source.summary === 'string' && Object.keys(source).every(k => ['kind','form','summary'].includes(k))
// 仅识别旧版发出的固定拦截回复。普通聊天中的引用或附带结果都不是一次空续接。
const referredHold = '已定位上次中断的任务。协调记录显示依赖仍待核实，原卡保留进度，未重复执行。'
const priorPrompts = new Set([
  referredHold,
  '请提供要继续的任务编号或明确的交付目标。已提交、暂停或取消的任务不会重跑。',
  '你希望继续哪项任务？请提供任务编号或明确的交付目标。',
  '上轮记录无法与本次会话安全匹配。可回复中断前的原消息接续，其他任务没有重跑。',
])
const canResumeSeat = bot => Boolean(bot && !bot.archived && !bot.frozen && !bot.disabled && bot.role !== '已冻结')

// 只认宿主生成、无同事发送方的失败续办。正文里的“重试”和同事发来的内容均不能充当来源。
const retryFields = new Set(['kind','form','role','exchangeId','unifiedBrain','senderName','dsbotAdmission','audience'])
function hostRetry(message) {
  const source = message?.source
  return source?.kind === 'bot' && source.form === 'relay' && source.role === 'continue' &&
    source.senderName === 'You' && source.dsbotAdmission?.version === 1 &&
    typeof source.exchangeId === 'string' && source.exchangeId.length > 0 &&
    (source.audience === undefined || source.audience === 'user') &&
    (source.unifiedBrain === true || source.unifiedBrain === undefined) &&
    Object.keys(source).every(k => retryFields.has(k)) &&
    message.content?.length === 1 && message.content[0]?.type === 'text' &&
    textOf(message).startsWith('[Retry after a failed turn]\n')
}

function continuationPoint(log, turn) {
  let end = log.findLastIndex(e => e.type === 'turn/end')
  let expected = turn - 1
  while (end >= 0) {
    const exit = log[end].data
    if (!Number.isSafeInteger(expected) || exit?.turn !== expected) return { reason:'无法核实上一轮的边界，已保留进度。请回复原消息以接续。' }
    let previous, answer, changed = false, switched = false, i = end - 1
    for (; i >= 0; i--) {
      const { type, data } = log[i]
      if (type === 'turn/start' || type === 'turn/end') break
      if (type === 'user/message') {
        if (modelNotice(data.source)) { switched = true; continue }
        if (boardContext(data.source)) continue
        if (previous) return { reason:'上一轮有多条独立输入，请回复要接着处理的那条原消息。' }
        previous = data
      } else if (type === 'assistant/message') {
        const msg = data.message ?? data
        if (answer || data.interrupted || msg.content?.length !== 1 || msg.content[0].type !== 'text') changed = true
        answer = textOf(msg)
      } else if (type === 'tool/call' || type === 'tool/result') changed = true
    }
    const direct = previous?.source?.kind === 'user' && !previous.source.roomId && previous.source.rpcId
    const retry = direct && previous.content?.length === 1 && decide(textOf(previous),previous.source).continuation
    const rejected = exit.reason?.kind === 'completed' && priorPrompts.has(answer)
    const failed = ['error','aborted','interrupted','disposed'].includes(exit.reason?.kind)
    if (rejected && !retry) return { reason:'上次被拦截的消息包含其他要求，请回复原消息以接续。' }
    // 无业务输出的宿主续办仍指向较早的请求。用户停止、工具执行及未核实的输入均保留边界。
    const idleRetry = !changed && answer === undefined && hostRetry(previous) &&
      (exit.reason?.kind === 'error' || exit.reason?.kind === 'disposed' ||
        exit.reason?.kind === 'aborted' && exit.reason.reason?.kind === 'hook' && switched)
    if (!idleRetry && (!retry || changed || !(rejected || failed && answer === undefined))) {
      return { exit, end, previous, direct, retry, failed }
    }
    // 仅跨过无工具、无业务输出且有连续回合记录的失败或拦截。不得越过已执行的操作。
    if (log[i]?.type !== 'turn/start' || log[i].data.turn !== expected) break
    let earlier = i - 1
    while (earlier >= 0 && log[earlier].type !== 'turn/end') {
      if (['user/message','tool/call','tool/result','turn/start'].includes(log[earlier].type)) break
      earlier--
    }
    if (log[earlier]?.type !== 'turn/end') break
    end = earlier
    expected--
  }
  return end < 0 ? {} : { reason:'没有找到连续的中断记录，已保留进度。请回复原消息以接续。' }
}

const isOpen = card => !['done','ended','cancelled'].includes(card.status)
const refused = error => Object.assign(new Error(String(error?.message ?? error), { cause:error }), { code:'BOARD_DELIVERY_REFUSED' })
const rejected = value => value === false || value?.ok === false || value?.accepted === false
const hold = reason => { throw new Error('Task board · 待登记，未执行。' + reason) }
class Clarify extends Error {}

// 提交成功后、发出回信前也可能退出。只认原回合同一工具调用的结构化成功回执，不能从聊天正文推断。
function submittedBeforeExit(events, input, end, card, prior, proof, resumeAt) {
  if (input < 0 || prior.at > proof.at) return false
  // 先前被工具明确拒绝的提交可以纠正。只认同轮、严格早于交付且调用编号不再复用的失败回执。
  const finishedCalls = new Set()
  let call, started, previousAt, answered = false, resuming = false, resumed = false
  for (let i = input + 1; i < end; i++) {
    const { type, data, time } = events[i]
    if (type === 'tool/call' && (finishedCalls.has(data?.callId) || (call && data?.callId === call))) return false
    if (type === 'tool/call' && data?.name === 'task_board') {
      const raw = data.arguments
      if (typeof raw !== 'string' || raw.length > 65536) return false
      let args
      try { args = JSON.parse(raw) } catch { return false }
      const resume = resumeAt !== undefined && args?.action === 'resume'
      if ((!resume && args?.action !== 'submit') || args.id !== card.id) continue
      if (resume && (resumed || time > resumeAt)) return false
      resuming = resume
      if (call || data.turn !== prior.turn || typeof data.callId !== 'string' || !data.callId ||
          !Number.isSafeInteger(time) || time < (previousAt ?? prior.at) || time > proof.at) return false
      call = data.callId
      started = time
    } else if (type === 'tool/result') {
      const m = data?.message
      if (finishedCalls.has(m?.toolCallId) || finishedCalls.has(m?.source?.callId)) return false
      if (!call || (m?.toolCallId !== call && m?.source?.callId !== call)) continue
      if (answered || data.turn !== prior.turn || data.error || m.role !== 'tool' || typeof m.isError !== 'boolean' ||
          m.toolCallId !== call || m.source?.kind !== 'tool' || m.source.callId !== call ||
          !Number.isSafeInteger(time) || time < started || time > events[end].time ||
          !Array.isArray(m.content) || m.content.length !== 1 || m.content[0]?.type !== 'text') return false
      const text = m.content[0].text
      if (typeof text !== 'string' || !text || text.length > 4096) return false
      if (m.isError || resuming) {
        if (resuming) {
          let result
          try { result = JSON.parse(text) } catch { return false }
          if (m.isError || time < resumeAt || time > proof.at ||
              result?.id !== card.id || result.status !== 'doing') return false
          resumed = true
        } else if (time >= proof.at) return false
        finishedCalls.add(call)
        previousAt = time
        call = undefined
        continue
      }
      if (time < proof.at || (resumeAt !== undefined && !resumed)) return false
      let result
      try { result = JSON.parse(text) } catch { return false }
      if (result?.status !== 'review' || result.id !== card.id || result.deliveryId !== proof.id) return false
      answered = true
    }
  }
  return answered
}

// 只认同一私聊请求。宿主重启信会丢弃部分原始路由字段，签发方与分段仍须一致。
function privateOrder(src) {
  return src?.kind === 'bot' && src.role === 'request' && src.form === 'relay' && !src.rpcId &&
    typeof src.exchangeId === 'string' && src.exchangeId && typeof src.senderSessionId === 'string' &&
    src.senderSessionId && !src.roomId && !src.senderRoomId && !src.audience && !src.work && !src.workAlert &&
    !src.handoff && !src.peerRequest && !src.deferred && !src.retried && !src.abandoned
}

// 返工沿用原卡，但有独立的请求编号。必须从被退回的版本和派单事件核对到本次接单。
function reworkEnvelope(rt, card, message, resumed) {
  const s = message?.source, cmd = card.lastCommand
  if (!cmd?.inputId || !cmd.reason || message?.role !== 'user' || !message.id ||
      s?.kind !== 'bot' || s.form !== 'relay' || s.role !== 'request' || s.peerRequest !== true ||
      s.replyOptional !== true || s.resumed !== (resumed ? true : undefined) ||
      s.senderSessionId !== card.issuerId || s.exchangeId !== cmd.inputId ||
      s.senderName !== rt.botOf(card.issuerId)?.name || !s.senderName ||
      Object.keys(s).some(k => !['kind','form','role','peerRequest','replyOptional','resumed','senderSessionId',
        'exchangeId','senderName','unifiedBrain','mainBotPriority','dsbotAdmission'].includes(k)) ||
      s.dsbotAdmission && s.dsbotAdmission.version !== 1 ||
      message.content?.length !== 1 || message.content[0]?.type !== 'text') return false
  const text = message.content[0].text
  const body = resumed ? resumeText({}) : commandText(card,cmd)
  return text === '[Message from ' + s.senderName + ' · answer the sender if needed; otherwise return exactly [PASS]; this does not finish the original work]\n' + body
}

function reworkInput(rt, card, row, log, complete) {
  const cmd = card.lastCommand, key = cmd?.inputId
  if (cmd?.type !== 'rework' || !key || cmd.id !== key || cmd.error || cmd.by !== card.issuerId ||
      !cmd.reason || !card.issuerId || card.issuerId === card.botId || card.source !== 'bot' ||
      card.roomId || card.isolatedOrder || card.inputId === key || !row?.runId || !row.messageId ||
      row.sessionId !== card.sessionId || row.inputId !== key || card.delivery !== 'delivered' ||
      card.command || card.control || card.additions.length || card.links.length ||
      rt.chatOf(card.botId) !== card.sessionId || boardIsolated(rt,card.botId) || boardIsolated(rt,card.issuerId) ||
      rt.state.canceledDirectReplies?.[key] || rt.state.canceledDirectReplies?.[card.inputId] ||
      card.runs.filter(r => r.inputId === key).length !== 1 || !Array.isArray(log)) return
  const prior = card.deliveries.at(complete ? -2 : -1)
  if (!prior?.id || prior.id !== cmd.deliveryId || prior.reason !== cmd.reason || prior.acceptedAt ||
      prior.inputId !== key || card.deliveries.filter(d=>d.inputId === key).length !== 1 ||
      ![prior.at,cmd.at,prior.returnedAt,row.at,row.turn,row.checkedAt,row.eventIndex].every(Number.isSafeInteger) ||
      prior.at > cmd.at || cmd.at > prior.returnedAt || prior.returnedAt > row.at || row.checkedAt > row.at) return
  const sent = card.events.findIndex(e=>e.action === 'rework-sent' && e.by === card.issuerId &&
    e.detail === key && e.at === prior.returnedAt && e.status === 'ready')
  const start = card.events[row.eventIndex]
  if (sent < 1 || sent >= row.eventIndex || !card.events.slice(0,sent).some(e=>e.action === 'rework' &&
      e.by === card.issuerId && e.detail === cmd.reason && e.at === cmd.at) ||
      start?.action !== 'start' || start.by !== card.botId || start.at !== row.at) return
  const order = rt.exchangeOf?.(key,card.issuerId,card.botId)
  if (order?.id !== key || order.role !== 'request' || order.to !== card.botId || order.from !== card.issuerId ||
      order.roomId || order.audience || order.parentExchangeId || order.replyTo || order.images?.length ||
      order.files?.length || order.text !== commandText(card,cmd)) return
  const begin = log.findLastIndex(e=>e.type === 'turn/start' && e.data.turn === row.turn)
  if (begin < 0 || !Number.isSafeInteger(log[begin].time) || log[begin].time > row.at) return
  for (let i=0; i<begin; i++) {
    const {type,data} = log[i]
    if (type === 'turn/start' && data.turn >= row.turn ||
        type === 'user/message' && (data.id === row.messageId || data.source?.exchangeId === key)) return
  }
  let input
  for (let i=begin+1; i<log.length; i++) {
    const { type, data } = log[i]
    if (type === 'turn/start') return
    if (type === 'turn/end') {
      if (data.turn === row.turn && input !== undefined) return {begin,input,end:i}
      return
    }
    if (type !== 'user/message' || boardContext(data.source) || modelNotice(data.source)) continue
    if (input !== undefined || data.id !== row.messageId || !reworkEnvelope(rt,card,data,false)) return
    input = i
  }
}
// 只核对链上的编号。原轮之前已经消费的消息或签发过的令牌也不可信。
function uniqueYieldInputs(events, boundary, chain, exit, originalId, restartId) {
  const inputs = new Set(), issued = new Set([originalId,exit.attemptMessageId])
  for (let i = 0; i < boundary; i++) {
    const { type, data } = events[i]
    if (type !== 'user/message' && type !== 'turn/end') continue
    const id = type === 'user/message' ? data?.id : data?.reason?.continuationId
    if (id && id === restartId) return false
    if (type === 'user/message' && data?.source?.exchangeId === exit.inputId &&
        id !== originalId && id !== exit.attemptMessageId) return false
    if (!chain.has(id)) continue
    const seen = type === 'user/message' ? inputs : issued
    if (seen.has(id)) return false
    seen.add(id)
  }
  return true
}

// 让出令牌只能被后续一轮的唯一输入消费。其他请求可插队，当前轮开始后不再取证。
function verifiedYieldExit(events, prior, beforeTurn, restartId) {
  const { turn:origin, sessionId, messageId } = prior
  if (!Array.isArray(events) || !sessionId || !messageId || !Number.isSafeInteger(origin) || origin < 1 ||
      !Number.isSafeInteger(beforeTurn) || beforeTurn <= origin) return
  const start = events.findIndex(e => e.type === 'turn/start' && e.data?.turn >= origin)
  if (start < 0 || events[start].data.turn !== origin) return
  const chain = new Set([messageId])
  let seq = -1, time = -1, turn = 0, open, linked, other, output
  let original, previousTurn, expected = messageId, exit
  for (let i = start; i < events.length; i++) {
    const { type, data, seq:next, time:at } = events[i]
    if (!Number.isSafeInteger(next) || next <= seq || !Number.isSafeInteger(at) || at < time) return
    seq = next
    time = at
    if (type !== 'turn/start' && type !== 'user/message' && type !== 'turn/end') {
      if (open && ['tool/call','tool/result','assistant/message'].includes(type)) output = true
      continue
    }
    if (type === 'turn/start') {
      if (open || !Number.isSafeInteger(data?.turn) || data.turn <= turn || data.turn > beforeTurn) return
      if (data.turn === beforeTurn) {
        if (exit && uniqueYieldInputs(events,i,chain,exit,messageId,restartId)) return exit
        return
      }
      turn = data.turn
      open = true
      linked = other = output = false
      continue
    }
    if (!open) return
    if (type === 'user/message') {
      const { id, source } = data ?? {}
      if (typeof id !== 'string' || !id) return
      if (boardContext(source) && id !== expected) continue
      if (id !== expected) {
        if (linked || turn === origin || exit?.attemptTurn === turn || (source?.kind === 'dsbot-continuation' &&
            (source.originTurn === origin || source.routing?.originTurn === origin ||
             source.routing?.info?.exchangeId === original.exchangeId))) return
        if (source?.exchangeId === original.exchangeId) {
          if (!exit || other || exit.attempted || data.role !== 'user' || !privateOrder(source) || source.resumed !== true ||
              source.senderSessionId !== original.senderSessionId || source.senderPart !== original.senderPart ||
              source.senderChatSessionId && source.senderChatSessionId !== original.senderChatSessionId) return
          chain.add(id)
          exit.attempted = true
          exit.attemptTurn = turn
          exit.attemptMessageId = id
        }
        other = true
        continue
      }
      if (other || linked || data.role !== 'user') return
      if (turn === origin) {
        if (!privateOrder(source) || source.resumed) return
        original = source
      } else {
        const info = source?.routing?.info
        if (source?.kind !== 'dsbot-continuation' || source.version !== 1 || source.sessionId !== sessionId ||
            source.originTurn !== origin || source.previousTurn !== previousTurn ||
            source.lane !== 'exchange:' + original.exchangeId || source.routing?.originTurn !== origin ||
            !privateOrder(info) || info.resumed || info.exchangeId !== original.exchangeId ||
            info.senderSessionId !== original.senderSessionId || info.senderPart !== original.senderPart ||
            info.senderChatSessionId !== original.senderChatSessionId) return
      }
      linked = true
      continue
    }
    if (data?.turn !== turn || (!linked && turn === origin)) return
    open = false
    const reason = data.reason
    if (exit?.attemptTurn === turn) {
      exit.attemptRejected = !output && reason?.kind === 'error' && typeof reason.error?.message === 'string' &&
        reason.error.message.endsWith('Task replay prevented')
    }
    if (!linked) continue
    if (reason?.kind === 'yielded') {
      expected = reason.continuationId
      if (typeof expected !== 'string' || !expected || chain.has(expected)) return
      chain.add(expected)
      previousTurn = turn
      continue
    }
    const disposed = reason?.kind === 'aborted' && reason.reason?.kind === 'disposed'
    if (!previousTurn || (!disposed && reason?.kind !== 'interrupted')) return
    expected = undefined
    exit = { turn:origin, since:events[start].time, at, ids:new Set([messageId]), exitTurn:turn,
      inputId:original.exchangeId, issuerId:original.senderSessionId, senderPart:original.senderPart,
      senderChatSessionId:original.senderChatSessionId, disposed, attempted:false, attemptRejected:false }
  }
}

// 只在宿主发来的恢复消息上核对原始会话。普通消息和历史重放都不扫描旧记录。
function recoveryRun(rt, agent, run, message, card, inputId, proof) {
  const src = message.source
  if (src?.kind !== 'bot' || src.form !== 'relay' || !(src.resumed === true || src.deferred === true)) return
  const prior = card.runs.find(row => row.inputId === inputId)
  if (!prior || prior.sessionId !== agent.id || !prior.messageId || prior.messageId === message.id ||
      !Number.isSafeInteger(prior.turn) || !Number.isSafeInteger(run.turn) || prior.turn >= run.turn) return
  const events = agent.session.snapshotEvents?.()
  const start = events?.findLastIndex(e => e.type === 'turn/start' && e.data.turn === prior.turn)
  if (!(start >= 0) || events.findIndex(e => e.type === 'turn/start' && e.data.turn >= prior.turn) !== start) return
  let found = false, input = -1
  for (let i = start + 1; i < events.length; i++) {
    const { type, data, time } = events[i]
    if (type === 'turn/start') break
    if (type === 'user/message' && data.id === prior.messageId) {
      if (proof && input >= 0) return
      input = i
      const from = data.source
      if (src.role === 'request') {
        found = from?.kind === 'bot' && from.role === 'request' && from.exchangeId === inputId &&
          src.exchangeId === inputId && from.senderSessionId === src.senderSessionId && src.senderSessionId === card.issuerId
      } else if (src.role === 'resume') {
        found = from?.kind === 'user' && inputOf(data) === inputId && src.exchangeId === 'resume:' + agent.id + ':' + prior.turn
      } else if (src.role === 'room') {
        found = from?.kind === 'bot' && from.role === 'room' && from.roomId === card.roomId && card.roomId === src.roomId &&
          from.boardRefs?.some(ref => (typeof ref === 'string' ? ref : ref?.id) === card.id)
      }
    }
    if (type !== 'turn/end') continue
    const reason = data.reason
    if (reason?.kind === 'yielded') {
      // 仅给尚未交付的原卡恢复一次执行资格。已交付凭证仍须走原回合的严格核验。
      if (!found || proof || data.turn !== prior.turn || !privateOrder(src) || src.resumed !== true ||
          message.role !== 'user' || !message.id || run.fresh !== message.id || run.pending.size !== 1 ||
          run.recipient?.messageId !== message.id || prior.recovery || prior.closeout || prior.messageId !== card.messageId ||
          card.source !== 'bot' || card.roomId || card.inputId !== inputId || card.sessionId !== agent.id ||
          card.status !== 'doing' || card.deliveries.length || card.control || card.command || card.proposal ||
          card.events.some((event,i) => i >= prior.eventIndex && event.action === 'resume') ||
          agent.session.id !== agent.id || rt.chatOf(card.botId) !== agent.id || rt.taskOwners?.has(agent.id) ||
          rt.groupOwners?.has(agent.id) || rt.pastOwners?.has(agent.id) || rt.state.canceledDirectReplies?.[inputId]) return
      const exit = verifiedYieldExit(events,prior,run.turn,message.id)
      if (exit && !exit.attempted && exit.inputId === inputId && exit.issuerId === src.senderSessionId &&
          exit.senderPart === src.senderPart && (!src.senderChatSessionId || src.senderChatSessionId === exit.senderChatSessionId) &&
          exit.since <= prior.at && prior.at <= time && card.updatedAt <= exit.at) return prior.runId
      return
    }
    const disposed = reason?.kind === 'aborted' && reason.reason?.kind === 'disposed'
    if (!found || data.turn !== prior.turn || (!disposed && reason?.kind !== 'interrupted')) return
    if (proof) {
      if (!Number.isSafeInteger(time) || !Number.isSafeInteger(prior.at) ||
          time < prior.at || time === proof.at) return
      if (time > proof.at && (!disposed || !submittedBeforeExit(events,input,i,card,prior,proof))) return
    }
    return prior.runId
  }
}

// 同一张卡可以连续催办。最近一条操作只能加速常见路径，较早的操作仍以已落盘的发送事件为准。
function operation(card, matches) {
  if (!card) return
  for (const cmd of [card.command, card.lastCommand]) {
    if (cmd && !cmd.error && matches(cmd)) return cmd
  }
  for (let i = card.events.length - 1; i >= 0; i--) {
    const event = card.events[i]
    if (event.action !== 'rework-sent' && event.action !== 'remind-sent') continue
    const cmd = { id:event.detail, type:event.action.slice(0,-5), by:event.by, reason:event.reason }
    if (matches(cmd)) return cmd
  }
}
function reminder(run, card, waiting) {
  if (card.status === 'pending') {
    waiting.add(card.id)
    return
  }
  if (!isOpen(card)) throw new Clarify('原任务已结束，无需再次执行。')
  run.cards.add(card.id)
}
const STOP_RECEIPT = '【平台回执】已记录停止通知。本回合不执行任务。如需接续，请另行明确派单。'
function stopEnvelope(message) {
  const src = message?.source
  if (src?.kind !== 'bot' || src.form !== 'relay' || src.audience || src.work || src.workAlert || src.taskId ||
      ![message.id,src.senderSessionId,src.exchangeId].every(value => typeof value === 'string' && value.length && value.length <= 512)) return
  if (src.role === 'stopped' && !src.replyTo) return { id:message.id, exchange:src.exchangeId, sender:src.senderSessionId }
  if (src.role !== 'reply' || !src.replyTo || src.replyTo === src.exchangeId || src.roomId || src.senderRoomId ||
      src.peerNotice || src.resumed || src.retried || src.abandoned || src.deferred || src.parentExchangeId ||
      message.content?.length !== 1 || message.content[0]?.type !== 'text') return
  const text = message.content[0].text
  if (typeof text === 'string' && text.includes('\n') && text.slice(text.indexOf('\n')+1) === STOP_RECEIPT) {
    return { id:message.id, exchange:src.exchangeId, sender:src.senderSessionId, reply:src.replyTo }
  }
}

// 只把固定的澄清问题交回原会话。不给原生引擎发起业务请求，也不把普通问答登记成任务。
function question(text) {
  return { clarification: [
    { type:'block-start', index:0, blockType:'text' },
    { type:'text-delta', index:0, text },
    { type:'block-end', index:0, block:{ type:'text', text } },
    { type:'finish', reason:{ kind:'stop' } },
  ] }
}

// 重复故障不让窗口常驻每个历史输入编号。详细错误仍走宿主日志。
class RecentWarnings extends Map {
  set(key, value) {
    this.delete(key)
    if (this.size >= 128) this.delete(this.keys().next().value)
    return super.set(key, { ...value, reason:String(value.reason).slice(0,500) })
  }
}

export function install(rt) {
  const { ctx } = rt
  // 这里只核对宿主原通道转来的任务，不发信、不改变消息权限。授权固定到原群，不能换群续权。
  function isolatedOrder({ isolatedOrder:scope, botId, issuerId, roomId, source, inputId, roomSeq, sessionId }, who) {
    const room = rt.roomOf(scope), owner = rt.botOf(botId)
    if (!scope || room?.id !== scope || !issuerId || botId === issuerId || !rt.botOf(issuerId) ||
        boardIsolated(rt,issuerId) || !isEnvIsolatedBot(owner) ||
        !Array.isArray(room.members) || !room.members.includes(botId) || !room.members.includes(issuerId) ||
        !(room.admin === issuerId || rt.isMain?.(issuerId) === true)) return false
    if (who?.sessionId && (rt.taskOwners?.has(who.sessionId) || rt.pastOwners?.has(who.sessionId) ||
        (roomId ? room.sessions?.[who.botId] && room.sessions[who.botId] !== who.sessionId
          : rt.chatOf(who.botId) !== who.sessionId))) return false
    if (source === 'room') return roomId === scope && Number.isSafeInteger(roomSeq) && roomSeq > 0 &&
      inputId === 'room:' + scope + ':' + roomSeq
    return source === 'bot' && !roomId && owner.private !== true && owner.isPrivate !== true &&
      Boolean(sessionId && sessionId === rt.chatOf(botId))
  }
  function directScope(order) {
    return Object.values(rt.state.rooms ?? {}).find(room => isolatedOrder({ ...order, isolatedOrder:room.id }))?.id
  }
  function isolatedRelay(src, issuerId, inputId) {
    return issuerId && src?.kind === 'bot' && src.role === 'request' && src.form === 'relay' &&
      src.senderSessionId === issuerId && src.exchangeId === inputId && !src.roomId && !src.senderRoomId &&
      !src.unifiedBrain && !src.audience && !src.abandoned && !src.handoff && !src.workAlert &&
      (!src.senderChatSessionId || src.senderChatSessionId === rt.chatOf(issuerId))
  }
  // 旧版本可能在建卡前退出。重启提示本身不构成派单，只认本会话唯一、确实中断的原始请求。
  function interruptedOrder(agent, run, message, issuerId, inputId) {
    const events = agent.session.snapshotEvents?.()
    if (!Array.isArray(events) || !Number.isSafeInteger(run.turn)) return
    let turn, original, verified
    for (const { type, data } of events) {
      if (type === 'turn/start') {
        if (original && !verified) return
        turn = data.turn
      } else if (type === 'user/message' && data.id !== message.id && data.source?.exchangeId === inputId) {
        if (original || !data.id || !Number.isSafeInteger(turn) || turn >= run.turn || data.source.resumed ||
            !isolatedRelay(data.source,issuerId,inputId)) return
        original = data
      } else if (type === 'turn/end') {
        if (original && !verified) {
          const reason = data.reason
          if (data.turn !== turn || !(reason?.kind === 'interrupted' ||
              reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')) return
          verified = true
        }
        turn = undefined
      }
    }
    if (verified) return original
  }
  const runs = new Map()
  const generations = new WeakMap()
  const warnings = new RecentWarnings()
  const routing=createRouting(rt)
  let pump
  const store = createTaskBoard({
    routing,
    home: rt.home, bot: id => rt.botOf(id),
    inRoom: (roomId, id) => rt.roomOf(roomId)?.members?.includes(id),
    isolated: id => boardIsolated(rt, id),
    isolatedOrder,
    writable: () => rt.readOnly() === undefined,
    generation: rt.boardGeneration, owns: rt.ownsBoardStorage, previousRequest,
    changed: () => {rt.changed?.();pump?.schedule()},
  })
  const api = createBoardApi(rt, store, warnings)
  const links = createTaskLinks(rt, store)
  const notified = new Set()
  const nextReport = new Map(), nextReview = new Map()
  const conclusions = new Map()
  const ongoing = new Set()
  let operations = 0, failures = 0, closing
  const sequence = () => operations + store.sequence()
  function observe(task) {
    operations++
    ongoing.add(task)
    const remove = () => ongoing.delete(task)
    task.then(remove,remove)
    return task
  }
  const warn = (key, botId, error) => {
    const reason = String(error?.message ?? error)
    warnings.set(key, { botId, at: Date.now(), reason })
    rt.warn?.('ds-bot: task board: %s', reason)
  }
  const trackWrite = (key, botId, task) => {
    observe(task.catch(error => { failures++; warn(key, botId, error) }))
  }
  // 交付完成可继续派生收尾、撤回等写入。直到任务集和写入序号均稳定才允许确认。
  const settled = async (verify = false) => {
    const prior = failures
    let mark
    do {
      mark = sequence()
      await Promise.allSettled(ongoing)
      await store.settled(verify)
    } while (ongoing.size || mark !== sequence())
    if (verify && failures !== prior) throw new Error('Task board write failed')
  }
  pump=createBoardPump(rt,{drive:store.drive,routing,warn,observe,clearWarning:key=>warnings.delete(key)})
  const reviewStop = new AbortController()
  const reviewRetry = new Set()
  const shutdown = () => {
    reviewStop.abort()
    reviewRetry.clear()
    pump.stop()
    return closing ??= settled(true).finally(() => store.shutdown())
  }
  function writing(fn) {
    return (...args) => closing ? Promise.reject(new Error('Task board is closing')) : observe(fn(...args))
  }
  const keyOf = (who, id) => who.roomId ? JSON.stringify([who.roomId, who.botId]) : id
  // 结论只能随当前收件范围的回复交付。一次回合里出现不同收件目标时，不猜测最终回复属于哪一张卡。
  function noteRecipient(run, message) {
    const source = message?.source
    if (!source || boardContext(source) || ['time-context','ds-bot-memory-recall','user-question-reply'].includes(source.kind)) return
    const user = source.kind === 'user' || (source.kind === 'bot' && source.role === 'resume' &&
      source.resumed === true && source.form === 'relay' && source.audience === 'user')
    const room = source.kind === 'bot' && source.role === 'room' && source.roomId
    const request = source.kind === 'bot' && source.role === 'request' && !source.roomId && !source.senderRoomId &&
      source.senderSessionId && source.exchangeId && message.id
    const target = room ? { roomId:room } : user && !source.roomId ? { user:true }
      : request ? { issuerId:source.senderSessionId, inputId:source.exchangeId, messageId:message.id } : null
    if (run.recipient === undefined) run.recipient = target
    else if (run.recipient && (!target || target.user !== run.recipient.user || target.roomId !== run.recipient.roomId ||
      target.issuerId !== run.recipient.issuerId || target.inputId !== run.recipient.inputId ||
      target.messageId !== run.recipient.messageId)) {
      run.recipient.changed = true
      run.recipient = null
    }
  }

  function canUseReply(run, agent, card) {
    const target = run?.recipient
    if (!target || runs.get(agent.id) !== run || generations.get(agent.session) !== run.id ||
        !canEnforce(run.provider) || rt.taskOwners?.has(agent.id) || card.sessionId !== agent.id) return false
    if (card.roomId) return target.roomId === card.roomId && principal(agent).roomId === card.roomId
    if (rt.chatOf(card.botId) !== agent.id || principal(agent).roomId) return false
    if (card.source === 'user' && !card.issuerId) return target.user === true
    const binding = run.binding.get(card.id)
    return card.source === 'bot' && card.issuerId && card.issuerId === target.issuerId &&
      binding?.sessionId === agent.id && binding.messageId === target.messageId && binding.inputId === target.inputId &&
      !rt.state.canceledDirectReplies?.[target.inputId]
  }
  function remember(who, card, sessionId, run) {
    const key = keyOf(who, sessionId)
    const rows = conclusions.get(key) ?? new Map()
    rows.set(card.id, { who, id: card.id, proposal: card.proposal, recipient:run.recipient })
    conclusions.set(key, rows)
  }
  function forget(id) {
    conclusions.delete(id)
    for (const [key,rows] of conclusions) {
      for (const [card,row] of rows) if (row.proposal.sessionId === id) rows.delete(card)
      if (!rows.size) conclusions.delete(key)
    }
  }
  function currentReply(card, who, sessionId, inputId) {
    if (card.sessionId !== sessionId || card.roomId !== who.roomId || rt.selfOf(sessionId) !== who.botId) return false
    if (who.roomId) return true
    return rt.chatOf(who.botId) === sessionId && !rt.taskOwners?.has(sessionId) &&
      !(inputId && rt.state.canceledDirectReplies?.[inputId])
  }
  async function conclude(key, text, messageId) {
    const rows = conclusions.get(key)
    if (!rows || !messageId || !text) return
    const matching = [...rows.values()].filter(row => matchesConclusion(row.proposal, text, row.recipient?.issuerId && row.id))
    if (matching.length !== 1) return
    const { who, id, proposal, recipient } = matching[0]
    if (!recipient || recipient.changed || (recipient.inputId && rt.state.canceledDirectReplies?.[recipient.inputId])) return
    rows.delete(id)
    if (!rows.size) conclusions.delete(key)
    const evidence = proposal.evidence.map(ref => ref === 'message:next' ? 'message:' + messageId : ref)
    await store.act(who, { action: 'submit', id, evidence, pendingId: proposal.id,
      summary: proposal.summary, sessionId: proposal.sessionId },
      card => !recipient.changed && currentReply(card,who,proposal.sessionId,recipient.inputId))
  }
  const principal = agent => {
    const id = agent?.id
    const botId = rt.selfOf?.(id)
    if (!id || id !== agent.session?.id || !botId || !rt.botOf(botId)) throw new Error('Task scope unavailable')
    const current = rt.activeRoomOf?.(id)?.roomId ?? rt.groupOwners?.get(id)?.roomId ?? rt.taskOwners?.get(id)?.roomId
    const ticket = runs.get(id)?.dispatch?.ticket
    if (ticket && (current && current !== ticket.roomId || ticket.actor !== botId || ticket.sessionId !== id ||
        routing.session(botId,ticket.roomId) !== id)) throw new Error('Task scope changed')
    const roomId = ticket?.roomId ?? current
    return { botId, sessionId:id, ...(roomId ? { roomId } : {}) }
  }
  const scoped = (agent, roomId) => {
    const who = principal(agent)
    if (who.roomId && roomId !== who.roomId) throw new Error('Task scope changed')
    return roomId ? { ...who, roomId } : who
  }
  const internal = Symbol('agent intake')
  // 短引用只由本次查卡签发，绑定会话、席位、范围、卡和这一版交付。底层继续逐字核对完整编号。
  const reviews = new WeakMap()
  const reviewKey = (who, id) => JSON.stringify([who.sessionId, who.botId, who.roomId, id])
  function reviewDetail(agent, who, card, detail) {
    if (!agent.session || !card.deliveryId || card.isolatedOrder || (!card.canComplete && card.issuerId !== who.botId) ||
        detail.deliveryId !== card.deliveryId || detail.status !== 'review') return detail
    let saved = reviews.get(agent.session)
    if (!saved) reviews.set(agent.session, saved = new Map())
    const key = reviewKey(who, card.id)
    let slot = saved.get(key)
    if (slot?.id !== card.deliveryId) {
      slot = { id: card.deliveryId, ref: 'R-' + randomUUID().replaceAll('-', '').slice(0, 12) }
    }
    saved.delete(key)
    saved.set(key, slot)
    if (saved.size > 128) saved.delete(saved.keys().next().value)
    return { ...detail, reviewRef: slot.ref }
  }
  // 只压缩执行席在当前范围主动请求的工作视图。验收、返工、暂停及恢复均保留完整记录。
  function compactWork(card, who) {
    if (card.botId !== who.botId || card.roomId !== who.roomId || card.sessionId !== who.sessionId ||
        card.status !== 'doing' || card.control || card.command || card.blockage || card.proposal ||
        card.isolatedOrder || card.reminderOf || card.deliveries?.length || !card.runs?.length ||
        !Array.isArray(card.events) || card.runs.some(r => r.recovery || r.interrupted)) return false
    return !card.reportDue && !card.links?.length && !card.stoppedRequired && !card.reviewFirst
  }
  function workDetail(card, who) {
    if (!compactWork(card, who)) return card
    const { runs, events, ...detail } = card
    const timeline = []
    for (const event of events) {
      // 每条带内容的事件保持原顺序和原文。其他字段留在原结构中，避免丢失未来扩展。
      if (Object.keys(event).some(k => !['at','by','action','status','detail'].includes(k))) return card
      if (['offer','register','start'].includes(event.action) && !event.detail) continue
      timeline.push([event.at,event.by,event.action,event.status,event.detail])
    }
    if (timeline.length) detail.timeline = { columns:['at','by','action','status','detail'], rows:timeline }
    detail.audit = { runs:runs.length, events:events.length, full:'get(id) without scope' }
    return detail
  }
  async function botDetail(card, who, agent) {
    if (card.isolatedOrder) {
      const { id, title, status, deliveryId, steps, progress, reportDue, control } = card
      if (card.botId !== who.botId) return { id, title, status, deliveryId,
        next:status === 'done' ? '已验收，无需重复操作。' : 'Verify the result in the original channel before accepting this delivery. Private evidence stays there.' }
      // 接单工具不转发授权群、签发席、历史事件、会话或任何父卡元数据。
      return { id, title, status, steps, progress, reportDue, control, additions:card.additions.map(({ text }) => ({ text })) }
    }
    if (card.reminderOf) return { id:card.id, reminderOf:card.reminderOf, status:card.status,
      next:'Reminder for an accepted task. Inspect the original card. Do not repeat work or report on this reminder.' }
    if (card.botId === who.botId) {
      if (card.reportDue && card.submitRule) card.submitRule += ' While reportDue is set, omit importance and urgency on submit. Existing ratings are preserved.'
      if (card.stoppedRequired) card.dependencyNote = 'A required child ended or was cancelled. Review dependencies before submission. Only if no longer required, use waive(child id, reason).'
      return resolveLinks(rt, card)
    }
    // 派单席只接收约定目标、进度和交付。执行席的私聊、后台工作与定时任务不随卡传出。
    const { id, botId, issuerId, roomId, title, criteria, status, priority, dueAt, steps, dependencies,
      progress, lastProgressAt, parentId, required, reason, delivery, waiver } = card
    const deliveries = []
    for (const row of card.deliveries) {
      const evidence = []
      for (const [index, ref] of row.evidence.entries()) {
        if (ref.startsWith('file:')) {
          const stamp = row.files?.find(entry => entry.index === index)
          if (!stamp || !rt.allowedBoardFile) continue
          const shared = await boardFile(rt, who, agent.session, ref.slice(5))
          if (shared && shared.meta.location === stamp.location && shared.meta.stamp === stamp.stamp) evidence.push(ref)
        } else if (roomId || !ref.startsWith('message:')) evidence.push(ref)
      }
      deliveries.push({ id:row.id, at:row.at, summary:row.summary, steps:row.steps, evidence,
        restricted:row.evidence.length - evidence.length, reason:row.reason, returnedAt:row.returnedAt, acceptedAt:row.acceptedAt })
    }
    const links = roomId ? card.links.filter(ref => ['group_todo','group_task'].includes(ref.kind)) : []
    return resolveLinks(rt, { id, botId, issuerId, roomId, title, criteria, status, priority, dueAt, steps, dependencies,
      progress, lastProgressAt, parentId, required, reason, delivery, deliveryId:card.deliveryId, waiver, links, deliveries,
      ...(status === 'done' && issuerId === who.botId && deliveries.at(-1)?.acceptedAt ? { next:'已验收，无需重复操作。' } : {}),
      ...(card.command?.type === 'rework' && card.command.by === who.botId
        ? { dispatchWarning:'Rework dispatch unconfirmed. Verify receipt before taking further action. Do not resend.' } : {}),
      ...(card.evidenceWarning ? { evidenceWarning:card.evidenceWarning } : {}),
      ...(status === 'pending' && card.expiresAt ? { expiresAt:card.expiresAt } : {}) })
  }
  const barrier = run => {
    if (run?.cards.size !== 1) return
    const [id] = run.cards
    const state = store.controlState(id)
    if (state?.type) return id + ' 正等待' + (state.type === 'pause' ? '暂停' : '取消') + '确认。请用 task_board checkpoint 保存进度。'
    if (!state || ['paused','ended','cancelled'].includes(state.status)) return id + ' 已暂停或结束。'
  }
  // 模型续步和原生工具回执走同一选择。不挪动收件箱、不扩大收件范围。
  function nextWork(run, agent, preview=false) {
    if (!run?.cards.size || runs.get(agent.id) !== run || generations.get(agent.session) !== run.id ||
        !canEnforce(run.provider) || rt.taskOwners?.has(agent.id)) return
    const who = principal(agent)
    const recipient = !run.dispatch && !run.recipient?.changed && run.fresh &&
      (who.roomId === run.recipient?.roomId) && (who.roomId || agent.id === rt.chatOf(who.botId))
      ? run.recipient : undefined
    const rows = store.executionOrder(who, { sessionId:agent.id, ids:run.cards, recipient })
    const pending = run.tools?.size || run.untrackedTool
    if (pending && run.focus && !rows.some(item => item.id === run.focus)) return
    const next = pickNext(rows,run.focus,!run.stepStarted && !pending)
    if (!preview) {
      run.competing = rows.length > 1
      run.focus = next?.id
    }
    if (!next || (run.dispatch && run.dispatch.ticket.id!==next.id)) return
    return { id:next.id, score:next.score, waiting:rows.length-1, ...(next.id !== rows[0].id ? { switchAfterStep:true } : {}) }
  }
  function orderNotice(run,agent) {
    if (!run?.cards.size) return ''
    const next = nextWork(run,agent)
    if (!next || (!next.waiting && run.cards.has(next.id) && run.cards.size === 1)) return ''
    return '[task_board] Next ' + next.id + ' (' + next.score + '/100). ' +
      'Highest first. Finish and save the current step safely before switching. Reply in the original scope.\n'
  }
  const definition = defineTool({
    name: 'task_board',
    description: 'Rate each task via score(id,importance,urgency) or both scores on first plan/step/progress/block/submit. Follow 60/40 rank at safe boundaries. nextTask() reads this turn only. list(scope), get(id), register(id), decline(id,reason), backlog, backfill(confirmed=true,record_kind,record_id,room_seq or message_id), link(id,record_kind,record_id) for background/group_task/group_todo/schedule. plan(id,steps), start(id), step(id,zero-based index,outcome), progress(id,outcome), block(id,reason,releaseWhen,waitKind,reviewInMinutes,blockedIndexes or allSteps), resume(id) only when cleared, checkpoint(id,controlId,reason). Check checklist.openIndexes and remainingRequired before submit(id,summary,evidence). Verified user tasks only: submit with complete:true or complete(id,deliveryId) if get(id).canComplete. Never self-complete peer work. Issuer: verify get(id) then accept(id,deliveryId) or rework(id,deliveryId,reason) for that submission. Rework sends on the same card. For stoppedRequired, get parent and check dependencies. Only issuer can waive(child id,reason).',
    parameters: {
      action: { type: 'string', required: true },
      decision: { type:'string', description:'intervene with waitKind only as offered this turn. retry requires capacity and no blockage. defer requires reviewInMinutes. refer requests escalation. user is issuer-only with waitKind user/approval, reason, releaseWhen and reviewInMinutes.' },
      scope: { type:'string', description:'get: work for compact current work, omit for full history. list: open (default), next (ranked runnable). In this chat: mine (my unfinished), active (all unfinished), blocked, reviews (my decisions), completions (my submitted user tasks), history (closed), all.' },
      importance: { type:'number', description:'Impact, integer 0-100.' },
      urgency: { type:'number', description:'Time pressure, integer 0-100 before deadline floor.' },
      after: { type:'string', description:'list: copy last row.next in same scope.' },
      id: { type: 'string', description: 'Task ID from list. Omit for list, nextTask, backlog, backfill, intervene.' }, steps: { ...strings, description:'Ordered plain strings, one per step.' }, index: { type: 'number' },
      outcome: { type: 'string', description: 'Match the indexed step or report progress. Max ' + OUTCOME_LIMIT + ' UTF-16 units.' },
      summary: { type: 'string', description: 'Verified result, max ' + SUMMARY_LIMIT + ' UTF-16 units. Details in evidence.' },
      evidence: { ...strings, description:'Proof array for this task only. Use workspace-relative file:<path>, https URL or message:<id> of your own final reply here. For this reply use message:next and repeat the exact summary.' }, reason: { type: 'string', description:'UTF-16 units: rework non-empty <=' + SUMMARY_LIMIT + ', block <=' + OUTCOME_LIMIT + ', issuer decision user <=1000.' },
      waitKind: { type:'string', enum:['external','approval','user','dependency','capacity'], description:'Match block/intervene. Time never releases external holds.' },
      releaseWhen: { type:'string', description:'block or intervene decision user: verifiable resume condition.' },
      blockedIndexes: { type:'array', items:{ type:'number' }, description:'Non-empty blocked step indexes (zero-based). Omit for allSteps:true or no checklist. Continue others.' },
      allSteps: { type:'boolean', description:'True only if no independent work remains.' },
      afterTaskId: { type:'string', description:'dependency block requires exact open required child ID. For verified outside conditions use external.' },
      heldSince: { type:'number', description:'block correction per waitRule only: copy get(id).blockage.at. Never releases holds.' },
      reviewInMinutes: { type:'number', description:'Positive whole minutes until review. Required for block and intervene defer/user.' },
      reviewPassed: { type:'boolean', description:'reviewFirst step 0 only, true after verifying and recording a pass.' },
      complete: { type:'boolean', description:'submit only. True completes verified user tasks once evidence is recorded. Omit for user review.' },
      deliveryId: { type: 'string', description: 'accept/rework/complete: verify get(id), copy short reviewRef if present, else exact deliveryId. Never fix or guess.' },
      controlId: { type: 'string', description: 'checkpoint only. Keep task id in id.' },
      record_kind: { type:'string' }, record_id: { type:'string' }, confirmed: { type:'boolean' },
      room_seq: { type:'number' }, message_id: { type:'string' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const who = exec[internal] ? scoped(exec.agent, exec[internal].roomId) : principal(exec.agent)
      // 只兼容无参数的下一步查询。沿用本轮、原会话和验收限制，不推断任务或执行动作。
      if (args.action === 'next' && Object.keys(args).length === 1) args = { action: 'nextTask' }
      const run = runs.get(exec.agent.id)
      if (run?.stopReceipt) hold('停止通知仅回执，不执行任务。')
      if (!exec[internal] && (run?.dispatch || args.action === 'intervene')) {
        const dispatch = run?.dispatch
        if (!dispatch || generations.get(exec.agent.session) !== run.id ||
            dispatch.ticket.actor !== who.botId || dispatch.ticket.sessionId !== exec.agent.id ||
            dispatch.ticket.roomId !== who.roomId || run.closed || run.pending.size ||
            routing.session(who.botId,who.roomId) !== exec.agent.id) hold('续办范围已变化。')
        if (run.reviewReads && (args.action !== 'get' || args.id !== dispatch.ticket.id)) delete run.reviewReads
        const {ticket,result} = dispatch
        const {kind,id} = result
        if (args.action === 'intervene') {
          if (!['resolve','coordinate'].includes(kind) || args.id !== undefined && args.id !== id) hold('本轮没有对应的协调资格。')
          if(kind==='coordinate' || ticket.verified) await routing.load(true)
          return JSON.stringify(await store.drive.intervene(ticket,who.botId,exec.agent.id,args))
        }
        if (kind === 'coordinate') hold('协调轮仅能提交本次协调决定。')
        const permitted = kind === 'review' ? ['get','accept','rework']
          : kind === 'finish' ? ['get','complete']
          : kind === 'resolve' ? ['get']
          : ['get','score','plan','start','step','block','progress','resume','submit','checkpoint','complete']
        const dependency = kind === 'resolve' && result.children?.includes(args.id) &&
          ['get','waive'].includes(args.action)
        const inspectNext=args.action==='nextTask' && ['work','release'].includes(kind) && id &&
          (args.id===undefined || args.id===id)
        if (!dependency && !inspectNext && (!id || args.id !== id || !permitted.includes(args.action))) {
          if (kind==='review') throw new Error('Task board · 本轮只允许处理已核实的原卡。请在当前验收卡上核对交付，不查父卡或其他卡。')
          hold('本轮只允许处理已核实的原卡。')
        }
      }
      if (args.action === 'closeout') {
        const items = exec[internal]?.items
        if (!items?.length || items.some(item => item.sessionId !== exec.agent.id)) throw new Error('Internal task check only')
        return JSON.stringify(await store.closeout(who, items))
      }
      if (!exec[internal] && run?.closed && run.pending.size && !['list','get','register','decline'].includes(args.action)) hold('未取得登记收据。')
      if (!exec[internal] && !['list','get','checkpoint'].includes(args.action) && barrier(run)) hold(barrier(run))
      if (args.action === 'backlog') return JSON.stringify(await links.backlog(who))
      if (args.action === 'backfill') {
        if (!canEnforce(run?.provider)) hold('接入端尚未通过登记验证。')
        let card = await links.backfill(who, exec.agent, args)
        if (!isOpen(card)) throw new Error('Task already closed')
        const receipt = await checkIn(exec.agent, run, card.id, who.roomId)
        if (card.status === 'pending') {
          const raw = await toolOf(exec.agent).execute({ action:'register', id:card.id, steps:args.steps ?? [] },{ agent:exec.agent, [internal]:who })
          const registration = JSON.parse(raw)
          card = await store.get(who,card.id)
          if (!card || card.status !== 'ready' || registration.id !== card.id || registration.status !== 'ready') hold('补登收据不符。')
        }
        if (card.status === 'ready' && !card.runs.length) card = await store.admit(who, {
          id:card.id, inputId:card.inputId, messageId:card.messageId, sessionId:exec.agent.id, runId:run.id, turn:run.turn, checkedAt:receipt.checkedAt,
        })
        if (card.runs?.some(item => item.runId === run.id)) rememberRun(exec.agent,run,card)
        return JSON.stringify({ id:card.id, status:card.status })
      }
      // 仅查看本次登记和原受众允许的下一步，沿用写入边界。查询不改变焦点、评分或进度。
      if (args.action === 'nextTask') {
        const next = !run?.closed && !run?.pending.size ? nextWork(run,exec.agent,true) : undefined
        return JSON.stringify({ nextTask:next ?? null })
      }
      if (args.action !== 'list' && (typeof args.id !== 'string' || !args.id.trim())) {
        throw new Error('Missing task id. Use list and pass the relevant task id as id, including for get and submit.')
      }
      if (args.action === 'link') {
        const card = await links.link(who, args)
        return JSON.stringify({ id:card.id, status:card.status })
      }
      if (args.action === 'list' || args.action === 'get') {
        if (args.action === 'list') {
          const scope = args.scope ?? 'open'
          if (scope === 'next') {
            if (rt.taskOwners?.has(exec.agent.id)) return '[]'
            const rows = await store.nextPage(who, { sessionId:exec.agent.id, after:args.after, limit:49 })
            if (rows.length > 48) {
              rows.pop()
              rows.at(-1).next = { action:'list',scope,after:rows.at(-1).id }
            }
            return JSON.stringify(rows)
          }
          if (!['open','mine','active','blocked','reviews','completions','history','all'].includes(scope)) throw new Error('Unknown task list scope')
          // 显式查验收和历史只看当前范围。列表不签发验收引用，验收仍按这一版交付核对。
          const filter = scope === 'open' ? isOpen : card => {
            if (card.roomId !== who.roomId) return false
            if (scope === 'all') return true
            if (scope === 'history') return !isOpen(card)
            if (scope === 'mine') return card.botId === who.botId && isOpen(card)
            if (scope === 'active') return isOpen(card)
            if (scope === 'blocked') return card.status === 'blocked'
            return (scope === 'completions'
              ? card.botId === who.botId && !card.issuerId && !card.isolatedOrder && !boardIsolated(rt,who.botId) &&
                (card.roomId ? card.source === 'room' : card.source === 'user')
              : card.issuerId === who.botId) && card.status === 'review' && !card.command &&
              !card.control && Boolean(card.deliveries.at(-1)?.id)
          }
          const rows = await store.list(who, { compact:true, actionable:true, filter, after:args.after, limit:49 })
          const page = rows.slice(0,48).map(({ id, title, status, progress, control, deliveryId, reportDue, expiresAt, stoppedRequired, reviewAt }) =>
            scope !== 'open' && scope !== 'history' ? { id, title, status, progress, reviewAt } :
              { id, title, status, progress, control, deliveryId, reportDue, expiresAt, stoppedRequired })
          if (rows.length > page.length) page.at(-1).next = { action:'list', after:page.at(-1).id,
            ...(scope === 'open' ? {} : {scope}) }
          return JSON.stringify(page)
        }
        if (exec[internal]?.intake) {
          const receipt = await store.readReceipt(who,args.id)
          if (!receipt) hold('读卡范围不符。')
          return JSON.stringify(receipt)
        }
        const version = store.sequence()
        const card = await store.get(who, args.id)
        if (!card) throw new Error('Task unavailable')
        const detail = await botDetail(card, who, exec.agent)
        const result = reviewDetail(exec.agent, who, card, detail)
        const text = JSON.stringify(args.scope === 'work' && !run?.dispatch ? workDetail(result, who) : result)
        if (!exec[internal] && run?.cards.size === 1 && !run.dispatch && run.binding.has(args.id) &&
            compactWork(card, who) && card.submitRule && !card.dueAt && !card.dependencies.length &&
            exec.agent === run.agent && card.sessionId === exec.agent.id && who.botId === card.botId &&
            typeof exec.callId === 'string' && exec.callId && exec.callId.length <= 256 &&
            text.length <= 16384 && store.sequence() === version) {
          run.cardRead = { id:args.id, call:exec.callId, version, provider:run.provider,
            length:text.length, digest:createHash('sha256').update(text).digest('hex') }
        }
        return text
      }
      if (['accept','rework','complete'].includes(args.action) && typeof args.deliveryId === 'string'
          && args.deliveryId.startsWith('R-')) {
        const slot = reviews.get(exec.agent.session)?.get(reviewKey(who, args.id))
        if (!slot || slot.ref !== args.deliveryId) throw new Error('Review reference changed. Use get(id) and verify the exact delivery again.')
        args = { ...args, deliveryId:slot.id }
      }
      const action = args.action === 'submit' ? await submission(rt, store, who, exec.agent, args) : args
      const draft = action.action === 'submit' && action.evidence.includes('message:next')
      const guardReply = draft ? card => canUseReply(run, exec.agent, card) : undefined
      // 手动恢复不新建接单收据，也不把原卡的交付绑定到本轮回复。
      let continuation
      const scoredUpdate = ['block','submit'].includes(action.action) && (action.importance !== undefined || action.urgency !== undefined)
      if (!exec[internal] && run?.fresh && Number.isSafeInteger(run.turn) && canEnforce(run.provider) &&
          generations.get(exec.agent.session) === run.id && !rt.taskOwners?.has(exec.agent.id) &&
          (action.action === 'resume' || run.continuation && (scoredUpdate || ['plan','step','progress','score'].includes(action.action)))) {
        const { id, session } = exec.agent
        continuation = run.continuation ??= { runId:run.id, turn:run.turn, sessionId:id, ids:new Set(),
          current:() => runs.get(id) === run && generations.get(session) === run.id }
      }
      const ticket = !exec[internal] ? run?.dispatch?.ticket : undefined
      const saving = store.act(who, action, guardReply, continuation, ticket)
      const submittedVersion = draft ? store.sequence() : undefined
      let result = await saving
      if (draft && result.proposal) {
        if (!canUseReply(run, exec.agent, result)) throw new Error('message:next reply changed. Leave this result on the original card.')
        remember(who, result, exec.agent.id, run)
        const { id, botId, issuerId, sessionId, roomId, source, inputId } = result
        run.pendingDelivery = { id, botId, issuerId, sessionId, roomId, source, inputId,
          ref:result.proposal.id, version:submittedVersion, provider:run.provider }
      }
      if (args.action === 'rework') {
        // 发出返工和记录回执是两步。回执未落盘时不沿用旧交付编号，不诱导再次派单。
        const command = result.command.id
        result = await api.issue(result, undefined, who.botId)
        const saved = result.lastCommand?.id === command && result.lastCommand.inputId === command &&
          result.lastCommand.deliveryId === args.deliveryId && !result.lastCommand.error
        return JSON.stringify({ id:result.id, status:result.status, progress:result.progress,
          reworkSent:true, receiptSaved:saved, next:saved
            ? 'Rework sent on the same card. Do not repeat the order via message_bot.'
            : 'Rework sent. Receipt not saved. Verify the original card and recipient before taking further action. Do not resend.' })
      }
      const boundary = !draft && !result.stepUnchanged && ['step','block','submit','checkpoint'].includes(args.action)
      let nextTask
      const relevant = !exec[internal] && run && (run.cards.has(result.id) || run.focus === result.id)
      // 其他卡返回结果，不能据此判定这张卡的写入已经结束。
      if (relevant && (!run.focus || run.focus === result.id)) {
        if (['plan','progress','start'].includes(args.action)) run.stepStarted = true
        else if (boundary) run.stepStarted = false
      }
      if (relevant && (boundary || args.action === 'score')) {
        try {
          // 原生接入端可能没有下一次提示。步骤落盘后重查，以便接住中途解除暂停的高分卡。
          const prior = run.competing
          const next = nextWork(run,exec.agent)
          if (next && (prior || next.waiting || next.id !== result.id)) nextTask = next
        } catch (e) { warn('order:' + exec.agent.id,who.botId,e) }
      }
      return JSON.stringify({ ...(args.action === 'score' || args.importance !== undefined ? { ranking:result.ranking } : {}), ...(nextTask ? { nextTask } : {}),
        id: result.id, status: result.status, progress: result.progress, deliveryId: result.status === 'review' ? result.deliveries.at(-1)?.id : undefined,
        checklist: checklistReceipt(result, who, args),
        submitRule: args.action === 'resume' ||
          (args.action === 'step' && result.progress?.done === result.progress?.total && !result.stepUnchanged)
          ? result.submitRule : undefined,
        ...(result.blockage ? { blockage:result.blockage, ...(result.blockage.incomplete ? {
          required:result.waitRule ?? 'Report waitKind, releaseWhen, reviewInMinutes and blockedIndexes or allSteps via block before ending the turn.',
        } : {}) } : {}),
        ...(result.selfCompleted ? { selfCompleted:true } : result.canComplete ? { canComplete:true } : {}),
        ...(draft && result.proposal ? { awaitingConclusion: true, next: 'Repeat the exact summary in the final answer.' } : {}) })
    },
  })
  rt.teamTools.push(definition)

  function toolOf(agent) {
    const tool = agent.ctx?.tools?.get?.('task_board', agent)
    if (!tool || tool !== definition) hold('当前 Bot 的看板工具不可用。')
    return tool
  }
  // 先让本席工具核对原卡。只传递当前执行身份需要的字段，不把其他任务交给接入端。
  async function checkIn(agent, run, id, roomId) {
    const who = scoped(agent, roomId)
    const prior = run.reads.get(id)
    if (prior && prior.botId === who.botId && prior.roomId === roomId) return prior
    const raw = await toolOf(agent).execute({ action:'get', id }, { agent, [internal]:{ roomId, intake:true } })
    const result = JSON.parse(raw)
    if (result?.id !== id || result.botId !== who.botId || result.roomId !== roomId ||
        !Number.isSafeInteger(result.checkedAt) || result.delivery !== 'delivered') hold('未取得本席读卡收据。')
    run.reads.set(id, result)
    return result
  }
  function rememberRun(agent, run, card) {
    run.cards.add(card.id)
    const last = card.runs.at(-1)
    const current = last?.recovery ?? last
    if (current?.runId !== run.id || last.sessionId !== agent.id) return
    run.agent = agent
    run.binding.set(card.id, { id:card.id, roomId:card.roomId, sessionId:agent.id,
      turn:current.turn, runId:run.id, messageId:current.messageId, inputId:last.inputId })
  }
  async function closeRuns(agent, rows) {
    const groups = new Map()
    for (const item of rows) {
      const list = groups.get(item.roomId) ?? []
      list.push(item)
      groups.set(item.roomId, list)
    }
    for (const [roomId, items] of groups) {
      await toolOf(agent).execute({ action:'closeout' }, { agent, [internal]:{ roomId, items } })
    }
  }
  // 旧版本未记收尾或上次落盘失败时，只认同一会话、同一输入、同一轮的正常结束。
  // 不唤醒会话，不查其他群，不使用摘要或相似文字推断任务完成。
  // 只使用宿主已加载的这一轮。原消息和正常退出中断必须在同一段中，不能借旧回合改写新进展。
  function verifiedExit(start, segment) {
    const turn = start?.data?.turn
    if (start?.type !== 'turn/start' || !Number.isSafeInteger(turn) || !Number.isSafeInteger(start.time) ||
        !Number.isSafeInteger(start.seq) || !Array.isArray(segment)) return
    let end, seq = start.seq
    const ids = new Set()
    for (const event of segment) {
      if (event.type === 'turn/start') return
      if (event.type !== 'turn/end' && event.type !== 'user/message') continue
      if (end || !Number.isSafeInteger(event.seq) || event.seq <= seq ||
          !Number.isSafeInteger(event.time) || event.time < start.time) return
      seq = event.seq
      if (event.type === 'user/message') {
        const id = event.data?.id
        if (!id || ids.has(id)) return
        ids.add(id)
      } else {
        const reason = event.data?.reason
        if (event.data?.turn !== turn || reason?.kind !== 'aborted' || reason.reason?.kind !== 'disposed') return
        end = event
      }
    }
    if (end && ids.size) return { turn, since:start.time, at:end.time, ids }
  }
  async function reconcileExit(agent, saved, start, segment) {
    if (!agent?.id || agent.id !== agent.session?.id || !rt.isBotSession?.(agent.id) ||
        rt.taskOwners?.has(agent.id) || !saved || saved.scheduleOrigin || saved.scheduleInputId ||
        saved.startSeq !== start?.seq || saved.since !== start?.time || saved.turn !== start?.data?.turn) return
    const row = verifiedExit(start,segment)
    if (!row || saved.botId !== rt.selfOf(agent.id)) return
    const who = scoped(agent,saved.roomId)
    if (!who.roomId && rt.chatOf(who.botId) !== agent.id) return
    await store.reconcileExits(who,agent.id,[row])
  }
  function verifiedEnds(events, missing, exits, beforeTurn) {
    if (!missing.length || !Array.isArray(events)) return []
    const wanted = new Map(), verified = []
    for (const row of missing) {
      const batch = wanted.get(row.turn) ?? []
      batch.push(row)
      wanted.set(row.turn,batch)
    }
    let end, messages = new Set(), boundary = events.length
    const yielded = new Set(), rejected = new Set()
    let failedResume = false
    for (let i = events.length - 1; i >= 0 && wanted.size; i--) {
      const { type, data } = events[i]
      if (type === 'turn/end') {
        failedResume = data.turn < beforeTurn && data.reason?.kind === 'error' &&
          typeof data.reason.error?.message === 'string' && data.reason.error.message.endsWith('Task replay prevented')
        if (data.reason?.kind === 'yielded' && wanted.has(data.turn)) yielded.add(data.turn)
        end = data.reason?.kind === 'completed' && wanted.has(data.turn) ? data.turn : undefined
        messages.clear()
      } else if (type === 'user/message' && end !== undefined) messages.add(data.id)
      else if (type === 'user/message' && failedResume && data.source?.resumed === true && privateOrder(data.source)) {
        rejected.add(data.source.exchangeId)
      } else if (type === 'turn/start') {
        failedResume = false
        if (end !== undefined && data.turn === end) {
          verified.push(...wanted.get(end).filter(row => messages.has(row.messageId)))
        }
        if (end === undefined && exits && wanted.has(data.turn)) {
          const row = verifiedExit(events[i],events.slice(i+1,boundary))
          if (row) exits.push(row)
          // 只回查确实被旧版拒绝的同一条私聊恢复。其他卡沿用单次逆序遍历。
          else if (yielded.has(data.turn) && rejected.size) {
            for (const item of wanted.get(data.turn)) {
              if (!rejected.has(item.inputId)) continue
              const exit = verifiedYieldExit(events, item, beforeTurn)
              if (exit?.disposed && exit.attemptRejected && exit.inputId === item.inputId) {
                exits.push({ ...exit, rejectedRunId:item.runId })
              }
            }
          }
        }
        boundary = i
        wanted.delete(data.turn)
        end = undefined
      }
    }
    return verified
  }
  async function checkReports(agent, run, hint) {
    if (run.reportsChecked || !canEnforce(run.provider) || rt.taskOwners?.has(agent.id)) return
    const principalScope = principal(agent)
    const who = scoped(agent, hint ?? principalScope.roomId)
    if (!who.roomId && rt.chatOf(who.botId) !== agent.id) return
    if (!who.roomId && reviewRetry.delete(agent.id)) reconcilePriorReviews(agent.id)
    const key = 'closeout:' + agent.id
    const state = await store.checksFor(who,agent.id,run.turn)
    const prior = state.missing.filter(item => item.runId !== run.id && item.turn < run.turn)
    const log = prior.length || state.drafts.length ? agent.session.snapshotEvents?.() : undefined
    const exits = []
    const completed = verifiedEnds(log, prior, exits, run.turn)
    if (exits.length) await store.reconcileExits(who,agent.id,exits)
    if (completed.length) {
      await closeRuns(agent,completed.map(item => ({ ...item, roomId:who.roomId })))
      warnings.delete(key)
    }
    run.reports = [...new Set([...state.due, ...completed.map(item => item.id)])]
    run.reportScope = who
    run.reportsChecked = true
    // 仅在同席正常唤醒时读取已加载事件，不主动唤醒会话或重发。
    const { drafts } = state
    if (drafts.length) {
      const confirmed = verifiedHeadings(log,drafts)
      for (const { id, proposal, messageId, runId, events, inputId, issuerId } of confirmed) {
        if (issuerId && rt.state.canceledDirectReplies?.[inputId]) continue
        const live = principal(agent)
        if (runs.get(agent.id) !== run || live.roomId || live.botId !== who.botId || rt.chatOf(who.botId) !== agent.id) return
        const evidence = proposal.evidence.map(ref => ref === 'message:next' ? 'message:' + messageId : ref)
        await store.act(who, { action:'submit', id, pendingId:proposal.id, summary:proposal.summary,
          evidence, sessionId:agent.id, priorRun:runId, priorEvents:events },
          card => runs.get(agent.id) === run && currentReply(card,who,agent.id,issuerId && inputId))
      }
    }
  }
  function reportNotice(run,agent) {
    if (!run?.reports?.length) return ''
    const who = principal(agent)
    if (who.botId !== run.reportScope.botId || who.roomId !== run.reportScope.roomId ||
        rt.taskOwners?.has(agent.id) || (!who.roomId && rt.chatOf(who.botId) !== agent.id)) return ''
    // 当前回合固定起点。下一次正常唤醒从本次第七张起轮换，避免长期只提示相同的六张。
    const key = JSON.stringify([who.botId,who.roomId])
    const first = run.reportOffset === undefined
    if (first) run.reportOffset = Math.max(0,run.reports.indexOf(nextReport.get(key)))
    const due = []
    let more = 0
    for (let i = 0; i < run.reports.length; i++) {
      const id = run.reports[(i + run.reportOffset) % run.reports.length]
      const report = store.reportState(who,id)
      if (!report) continue
      if (due.length < 6) due.push(id + ' (' + report + ')')
      else if (++more === 1 && first) {
        if (nextReport.size >= 512) nextReport.delete(nextReport.keys().next().value)
        nextReport.set(key,id)
      }
    }
    if (first && !more) nextReport.delete(key)
    if (!due.length) return ''
    return '[task_board follow-up] ' + due.join(', ') +
      (more ? ' and ' + more + ' more (list for reportDue).' : '.') +
      ' This turn: task_board get(id) for each original task (tool_search if hidden). Verify before step(id,index,outcome), progress(id,outcome) or submit(id,summary,evidence). ' +
      'Otherwise block(id,reason). ' + (run.cards.size ? '' : reportLimits) +
      'No reruns, reminders or unrelated disclosures.\n'
  }

  // 只读验收让位给真人时保留同一交付。未知工具、写操作和未配对的回执均不自动接回。
  const reviewReads = () => ({ pending:new Set(), seen:new Set() })
  function recordReviewRead(run, event) {
    const reads = run.reviewReads
    const data = event.data
    if (data?.turn !== run.turn) return false
    if (event.type === 'tool/call') {
      if (canonicalTeamToolName(data.name) !== 'task_board' || typeof data.callId !== 'string' || !data.callId ||
          reads.seen.has(data.callId) || typeof data.arguments !== 'string' || data.arguments.length > 65536) return false
      let args
      try { args = JSON.parse(data.arguments) } catch { return false }
      if (args?.action !== 'get' || args.id !== run.dispatch.ticket.id) return false
      reads.seen.add(data.callId)
      reads.pending.add(data.callId)
      return true
    }
    const message = data.message
    return !data.error && message?.role === 'tool' && message.isError === false &&
      message.source?.kind === 'tool' && message.toolCallId === message.source.callId &&
      reads.pending.delete(message.toolCallId)
  }

  // 只核对原会话日志中的派单标记、完整读卡回执与退出原因。不会把文本回复当作验收。
  function priorReviewExit(events, index, row) {
    let start=index
    while(start>=0 && events[start].type!=='turn/start') start--
    const first=events[start], turn=first?.data?.turn
    if(!Number.isSafeInteger(turn) || turn<0 || !Number.isSafeInteger(first.seq) || first.seq<0 ||
       !Number.isSafeInteger(first.time) || first.time<row.at || first.time>row.started) return
    const run={turn,dispatch:{ticket:row},reviewReads:reviewReads()}
    let verified=false, last=first.time
    for(let i=start+1;i<events.length;i++) {
      const event=events[i], {type,data,time}=event
      if(event.seq!==first.seq+i-start || !Number.isSafeInteger(time) || time<last || type==='turn/start') return
      last=time
      if(type==='user/message') {
        const src=data.source
        if(boardContext(src)) continue
        if(i!==index || time>row.started || !data.id || src?.kind!=='bot' || src.form!=='relay' ||
           src.role!=='board' || src.senderSessionId!=null || src.roomId!=null || src.dsbotAdmission?.version!==1) return
      }
      if(type==='tool/call' || type==='tool/result') {
        if(i<=index || !recordReviewRead(run,event)) return
        if(type==='tool/result') {
          const content=data.message.content
          if(!Array.isArray(content) || content.length!==1 || content[0]?.type!=='text') return
          let receipt
          try { receipt=JSON.parse(content[0].text) } catch { return }
          if(receipt?.id!==row.id || receipt.deliveryId!==row.deliveryId || receipt.status!=='review' ||
             receipt.botId!==row.owner || (row.kind==='review' ? receipt.issuerId!==row.actor : receipt.issuerId!=null)) return
          verified=true
        }
      }
      if(type!=='turn/end') continue
      const reason=data.reason
      if(i<=index || !verified || run.reviewReads.pending.size || data.turn!==turn || time<row.started || reason?.kind!=='aborted') return
      if(reason.reason?.kind==='disposed') return {turn,since:first.time,startSeq:first.seq,at:time,disposed:true}
      if(row.state!=='failed' || time>row.ended || reason.reason?.kind!=='hook' || reason.reason.reason!==STEER_CUT) return
      const next=events[i+1]
      if(next?.type!=='turn/start' || next.seq!==event.seq+1 || next.data?.turn!==turn+1 ||
         !Number.isSafeInteger(next.time) || next.time<time) return
      last=next.time
      for(let j=i+2;j<events.length;j++) {
        const after=events[j]
        if(after.seq!==event.seq+j-i || after.type==='turn/end' || after.type==='turn/start' ||
           !Number.isSafeInteger(after.time) || after.time<last) return
        last=after.time
        if(after.type!=='user/message' || boardContext(after.data?.source)) continue
        const src=after.data?.source
        if(src?.kind==='user' && src.steered===true && typeof src.rpcId==='string' && src.rpcId &&
           typeof after.data.id==='string' && after.data.id) return {turn,at:time}
        return
      }
      return
    }
  }

  // 仅承认相邻的单标记入队和显式撤销。领取、混入其他消息或重复的票据都没有重试资格。
  function unclaimedReview(events,index,row) {
    const put=events[index], cancel=events[index+1], a=put?.data, b=cancel?.data
    if(put?.type!=='agent/inbox/spliced' || cancel?.type!=='agent/inbox/spliced' ||
       !Number.isSafeInteger(put.seq) || put.seq<0 || cancel.seq!==put.seq+1 ||
       !Number.isSafeInteger(put.time) || !Number.isSafeInteger(cancel.time) ||
       put.time<row.at || cancel.time<put.time || cancel.time>row.ended ||
       a?.target!=='next-turn' || a.start!==0 || a.outcome!==undefined || a.removedCount!==undefined ||
       !Array.isArray(a.inserted) || a.inserted.length!==1 || b?.target!=='next-turn' || b.start!==0 ||
       b.removedCount!==1 || b.outcome!=='canceled' || !Array.isArray(b.inserted) || b.inserted.length) return
    const [m]=a.inserted, src=m?.source
    if(m?.role!=='user' || typeof m.id!=='string' || !m.id || Object.keys(m).length!==4 ||
       !Array.isArray(m.content) || m.content.length!==1 ||
       m.content[0]?.type!=='text' || m.content[0].text!==boardMarkerText || Object.keys(m.content[0]).length!==2 ||
       src?.kind!=='bot' ||
       src.form!=='relay' || src.role!=='board' || src.exchangeId!=='board-'+row.token ||
       Object.keys(src).length!==4) return
    return {unclaimed:true,at:cancel.time}
  }

  let reviewStarted=false
  function startDrive() {
    pump.start()
    if(reviewStarted || closing) return
    reviewStarted=true
    reconcilePriorReviews()
  }

  function reconcilePriorReviews(retry) {
    const recovering=store.drive.reconcileReviews(async (sessionId,rows)=>{
      const current=()=>!closing && !reviewStop.signal.aborted && rt.readOnly()===undefined && rt.ownsBoardStorage?.()===true &&
        !rt.taskOwners?.has(sessionId) && rows.every(row=>routing.session(row.actor)===sessionId)
      if(!current()) return
      try {
        const signal=AbortSignal.any([reviewStop.signal,AbortSignal.timeout(10000)])
        const snapshot=await ctx.get('sessionQuery').observeSession(sessionId,{signal,projectionMode:'none'})
        try {
          signal.throwIfAborted()
          if(!current() || snapshot.header?.id!==sessionId || snapshot.header.origin==='subagent') return
          const found=new Map(), wanted=new Map()
          for(const row of rows) {
            const key='board-'+row.token
            wanted.set(key,wanted.has(key)?null:row)
          }
          const events=snapshot.events
          if(!Number.isSafeInteger(snapshot.cursor) || snapshot.cursor<0 || events.at(-1)?.seq!==snapshot.cursor) return
          for(let i=0;i<events.length;i++) {
            const {type,data}=events[i]
            if(type==='user/message') {
              const row=wanted.get(data?.source?.exchangeId)
              if(row) found.set(row,row.unclaimed || found.has(row)?-1:i)
            } else if(type==='agent/inbox/spliced' && Array.isArray(data?.inserted)) {
              for(const m of data.inserted) {
                const row=wanted.get(m?.source?.exchangeId)
                if(row?.unclaimed) found.set(row,found.has(row)?-1:i)
              }
            }
          }
          const confirmed=new Map()
          for(const [row,index] of found) {
            if(index<0) continue
            const proof=row.unclaimed?unclaimedReview(events,index,row):priorReviewExit(events,index,row)
            if(proof) confirmed.set(row.token,proof)
          }
          return confirmed
        } finally { snapshot[Symbol.dispose]() }
      } catch {
        if(!current()) return
        // 读取超时只等同一席位自然收到消息，不轮询日志，也不为重查唤醒模型。
        reviewRetry.add(sessionId)
        warn('review:'+sessionId,rows[0].actor,new Error('中断验收的会话回执暂时无法读取。已保留原卡，待下次正常接收消息时复查。'))
      }
    },retry).then(()=>{
      if(retry && !reviewRetry.has(retry)) warnings.delete('review:'+retry)
    })
    trackWrite('review-recovery',undefined,recovering)
  }

  function finishDispatch(run,reason,retired=false) {
    if (!run?.dispatch) return
    const { ticket } = run.dispatch
    const stopped = reason?.kind==='aborted' && ['user','parent'].includes(reason.reason?.kind)
    const yielded = !retired && reason?.kind === 'aborted' && reason.reason?.kind === 'hook' &&
      reason.reason.reason === STEER_CUT && run.reviewReads?.pending.size === 0 && !run.pending.size
    const outcome = stopped ? 'stopped' : yielded ? 'yielded' : !retired && reason?.kind==='completed' ? 'ok' : 'interrupted'
    trackWrite('auto:'+ticket.sessionId,ticket.actor,pump.settle(ticket,outcome))
  }
  function newRun(id, turn, session) {
    // 旧分段可能在 turn/end 以前就卸载。只归还其本次续办资格，不重发原任务。
    const previous = runs.get(id)
    finishDispatch(previous,undefined,true)
    // 上次群回复可能晚于 turn/end，但绝不能被下一轮的同文误认。
    forget(id)
    const run = { turn, id: randomUUID(), pending: new Map(), consumed: new Set(), cards: new Set(), binding: new Map(), reads: new Map(), closed: true }
    // 宿主也可能先交付消息再开启回合。仅把同一会话中尚未进入任何回合的来源判断交给紧接的首次启动。
    if (session && previous && previous.turn == null && generations.get(session) === previous.id &&
        Number.isSafeInteger(turn) && !previous.preparing && !previous.consumed.size) run.soleStop = previous.soleStop
    if (session) generations.set(session,run.id)
    runs.set(id, run)
    return run
  }
  const track = (run, message) => {
    noteRecipient(run,message)
    if (!business(message) || run.consumed.has(message.id)) return
    run.pending.set(message.id, message)
    run.closed = true
  }
  ctx.on('agent/disposed', ({ agent }) => {
    const session = agent?.session
    const run = runs.get(session?.id)
    if (!run || generations.get(session) !== run.id) return
    finishDispatch(run,undefined,true)
    forget(session.id)
    runs.delete(session.id)
  })
  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (!id) return
    if (!rt.isBotSession?.(id) || !rt.selfOf?.(id)) {
      const prior = runs.get(id)
      if (event.type === 'turn/end' && prior && generations.get(session) === prior.id &&
          (prior.turn == null || prior.turn === event.data?.turn)) {
        finishDispatch(prior,event.data?.reason,true)
        forget(id)
        runs.delete(id)
      }
      return
    }
    if (event.type === 'turn/start') newRun(id, event.data?.turn, session)
    if (event.type === 'tool/call' || event.type === 'tool/result') {
      const current = runs.get(id)
      const data = event.data
      if (!current || generations.get(session) !== current.id ||
          (current.turn != null && data?.turn != null && current.turn !== data.turn)) return
      if (current.reviewReads && !recordReviewRead(current,event)) delete current.reviewReads
      if (!current.focus) return
      // 步骤回执可能早于并行工具。只在本轮所有对应结果返回后放开顺序，不取消任何调用。
      if (event.type === 'tool/call' && data?.name && canonicalTeamToolName(data.name) !== 'task_board') {
        current.stepStarted = true
        if (typeof data.callId === 'string' && data.callId) {
          const active = current.tools ??= new Set()
          if (active.size >= 256 || active.has(data.callId)) current.untrackedTool = true
          else active.add(data.callId)
        }
      } else if (event.type === 'tool/result') {
        current.tools?.delete(data?.callId ?? data?.message?.toolCallId ?? data?.message?.source?.callId)
      }
    }
    if (event.type === 'user/message' && !boardContext(event.data?.source)) {
      const run = runs.get(id) ?? newRun(id,undefined,session)
      // 停止原因仅供留档。只在本轮唯一实际输入是停止通知时用平台回执，时钟快照等已在上方排除。
      run.soleStop = run.soleStop === undefined && generations.get(session) === run.id
        ? stopEnvelope(event.data) ?? null : null
      run.stopReceipt = false
      run.fresh = event.data?.id
      if (!modelNotice(event.data?.source)) run.lastInput = run.fresh
      run.queuedNotice = event.data.source?.peerNotice === true ? event.time : undefined
      const peer = privateReply(event.data)
      run.reply = peer && Number.isSafeInteger(run.turn) && generations.get(session) === run.id
        ? { ...peer, at:event.time } : undefined
      track(run,event.data)
    }
    if (event.type === 'assistant/message' && conclusions.has(id)) {
      const data = event.data
      const run = runs.get(id)
      if (run && !data.interrupted && !data.message?.content?.some(p => p.type === 'tool-call')) {
        run.answer = { text: textOf(data.message), messageId: data.message?.id ?? data.id, turn: data.turn }
      }
    }
    if (event.type === 'turn/end') {
      const run = runs.get(id)
      if (run && (generations.get(session) !== run.id ||
          (run.turn != null && event.data?.turn != null && run.turn !== event.data.turn))) return
      const answer = run?.answer
      const kind = event.data?.reason?.kind
      finishDispatch(run,event.data?.reason)
      pump.schedule()
      if (run && (run.cards.size || run.continuation) && ['aborted','error'].includes(kind)) {
        const resumed = run.turn === event.data?.turn ? run.continuation?.ids : undefined
        trackWrite('interrupted:' + id, rt.selfOf(id), store.interrupted(run.id, [...run.cards], kind, resumed))
      }
      if (kind === 'completed') {
        const conclusion = answer && answer.turn === event.data?.turn
          ? conclude(id, answer.text, answer.messageId) : undefined
        if (run?.binding.size) {
          // 先让已核实的结论入账。无论是否有最终回复，都检查仍在进行的原卡。
          const key = 'closeout:' + id
          const check = async () => {
            try { if (conclusion) await conclusion }
            finally { await closeRuns(run.agent, [...run.binding.values()]) }
          }
          trackWrite(key, rt.selfOf(id), check())
        } else if (conclusion) trackWrite('conclusion:' + id, rt.selfOf(id), conclusion)
      }
      if (kind !== 'completed') forget(id)
      else conclusions.delete(id)
      runs.delete(id)
    }
  })
  const dispose = ctx.tools.guard(exec => {
    const run = runs.get(exec.agent?.id)
    if (run?.stopReceipt) return '停止通知仅回执，不执行任务。'
    if (!run || exec.name === 'task_board') return
    if (run.closed && run.pending.size) return 'Task intake pending · 任务尚未登记，执行已拦截。'
    if (run.unsupported) return '接入端尚未通过登记验证。'
    if (run.dispatch?.result.kind==='coordinate') return '此协调轮仅允许调用任务看板。'
    return barrier(run)
  })
  ctx.effect(() => () => { reviewStop.abort(); reviewRetry.clear(); pump.stop(); dispose?.(); runs.clear(); conclusions.clear(); nextReport.clear(); nextReview.clear(); notified.clear(); warnings.clear() }, 'ds-bot: task intake')

  // 恢复信在队尾等待时，原席可能已经在另一完整回合解阻并交付。
  // 只核销这封旧信。卡上连续事件与同一回合的两份工具回执必须逐一对应。
  function deliveredAfterExit(log, end, card, row, proof, replay, matches=m=>reworkEnvelope(rt,card,m,true)) {
    const tail = card.events.slice(row.eventIndex)
    const [, block, resume, submit] = tail
    if (!replay || tail.length !== (card.status === 'review' ? 4 : 5) ||
        block.action !== 'block' || block.status !== 'blocked' || block.by !== 'host' ||
        !['执行回合中断，请核对已完成的步骤。','宿主退出时执行回合中断。请核对已完成的步骤和续办状态。'].includes(block.detail) ||
        resume.action !== 'resume' || resume.by !== card.botId || resume.status !== 'doing' ||
        submit.action !== 'submit' || !Number.isSafeInteger(block.at) || !Number.isSafeInteger(resume.at) ||
        block.at < log[end].time || resume.at < block.at || resume.at > proof.at) return false
    let begin, submitted = false, lastTurn = row.turn, lastEnd = log[end].time, seq = log[end].seq
    for (let i = end + 1; i < log.length; i++) {
      const { type, data, time, seq: next } = log[i]
      if (!Number.isSafeInteger(next) || next <= seq) return false
      seq = next
      if (type === 'turn/start') {
        if (begin !== undefined || !Number.isSafeInteger(time) || time < lastEnd ||
            !Number.isSafeInteger(data.turn) || data.turn <= lastTurn || data.turn > replay.turn) return false
        begin = i
        lastTurn = data.turn
      } else if (type === 'turn/end') {
        if (begin === undefined || data.turn !== lastTurn || !Number.isSafeInteger(time) || time < log[begin].time) return false
        if (log[begin].time <= resume.at && time >= proof.at) {
          if (submitted || data.reason?.kind !== 'completed' || lastTurn >= replay.turn ||
              !submittedBeforeExit(log,begin,i,card,{at:log[begin].time,turn:lastTurn},proof,resume.at)) return false
          submitted = true
        }
        lastEnd = time
        begin = undefined
      } else if (type === 'user/message' && (data.id === row.messageId || data.id === replay.id ||
                 data.source?.exchangeId === row.inputId)) {
        return submitted && begin !== undefined && lastTurn === replay.turn && data.id === replay.id &&
          data.id !== row.messageId && matches(data)
      }
    }
    return false
  }

  // 只确认原返工的实际交付和验收状态。启动阶段仍要求原回合内有提交回执。
  function submittedRework(agent, card, source, log, saved, replay) {
    const row = card.runs.at(-1), proof = card.deliveries.at(-1)
    const review = card.status === 'review'
    if (card.status !== 'done' && !review || card.control || card.command || card.proposal || card.reportDue ||
        card.blockage || card.waiver || card.sessionId !== agent.id || agent.session.id !== agent.id ||
        !row || row.recovery || !proof?.id || !proof.evidence?.length || proof.evidence.includes('message:next') ||
        proof.sessionId !== agent.id || proof.returnedAt || proof.inputId || !Number.isSafeInteger(proof.at) ||
        (review ? proof.acceptedAt !== undefined : !Number.isSafeInteger(proof.acceptedAt) || proof.acceptedAt < proof.at) ||
        source?.role !== 'request' || source.peerRequest !== true || source.replyOptional !== true ||
        source.senderSessionId !== card.issuerId || source.exchangeId !== row.inputId ||
        rt.state.works?.[row.inputId] || rt.state.stagedPrivateReplySettlements?.[row.inputId] ||
        Object.values(rt.state.works ?? {}).some(w=>w.parent === row.inputId || w.open?.includes(row.inputId)) ||
        rt.taskOwners?.has(agent.id) || rt.groupOwners?.has(agent.id) || rt.pastOwners?.has(agent.id) ||
        rt.selfOf(agent.id) !== card.botId || !canResumeSeat(rt.botOf(card.issuerId)) ||
        !canResumeSeat(rt.botOf(card.botId)) || card.dependencies.some(item=>item.required && !item.done)) return false
    const match = reworkInput(rt,card,row,log,true)
    if (!match) return false
    const { begin,input,end } = match
    const exit = verifiedExit(log[begin],log.slice(begin+1,end+1))
    if (!exit || exit.since > row.at || row.at > proof.at) return false
    if (proof.at > exit.at) {
      if (saved || !deliveredAfterExit(log,end,card,row,proof,replay)) return false
    } else if (!submittedBeforeExit(log,input,end,card,row,proof)) return false
    if (saved && (saved.turn !== exit.turn || saved.botId !== card.botId || saved.startSeq !== log[begin].seq ||
        saved.since !== exit.since || saved.approval !== undefined || saved.roomId || saved.resumed ||
        saved.scheduleOrigin || saved.scheduleInputId || saved.nativeHuman ||
        Object.keys(source).some(k=>!['role','peerRequest','replyOptional','exchangeId','senderSessionId'].includes(k)))) return false
    const tail = card.events.slice(row.eventIndex)
    const submit = tail.findLastIndex(e=>e.action === 'submit')
    const accept = tail.findLastIndex(e=>e.action === 'accept')
    if (submit <= 0 || tail[submit].status !== 'review' || tail[submit].detail !== proof.id ||
        tail[submit].at !== proof.at || tail[submit].by !== card.botId) return false
    if (review) return accept < 0
    return accept > submit && tail[accept].status === 'done' &&
      tail[accept].by === card.issuerId && tail[accept].at === proof.acceptedAt && tail[accept].detail === proof.id
  }

  // 防重以最近一次确证中断的回合为单位。只读原会话中对应的片段，不用标题或别的卡推断来源。
  function restartTrail(agent, card, saved, incoming) {
    const { botId, issuerId, sessionId, inputId } = card
    const bot = rt.botOf(botId), issuer = rt.botOf(issuerId)
    const work = rt.state.works?.[inputId]
    const target = bot?.appliedModel ?? bot?.model
    const owner = rt.chatOf(issuerId)
    if (closing || agent.id !== sessionId || agent.session?.id !== sessionId ||
        rt.readOnly() !== undefined || rt.chatOf(botId) !== sessionId ||
        rt.taskOwners?.has(sessionId) || rt.groupOwners?.has(sessionId) || rt.pastOwners?.has(sessionId) ||
        !canResumeSeat(bot) || !canResumeSeat(issuer) ||
        bot.blocked !== undefined || bot.kickoff || bot.upstreamRetry || rt.isSwitchingPart?.(sessionId) ||
        rt.state.questions?.[sessionId] || rt.state.views?.[sessionId] ||
        !canEnforce(typeof target === 'string' ? target.split('/')[0] : target?.provider) ||
        bot.appliedModel && typeof bot.model === 'string' && bot.appliedModel !== bot.model ||
        rt.state.canceledDirectReplies?.[inputId] || !rt.ownsWork?.(botId,inputId) ||
        !work || work.from !== issuerId || work.to !== botId || work.room || work.fromRoom || work.child ||
        work.open?.length || work.results?.length || !owner || work.fromPart && work.fromPart !== owner ||
        rt.wasReplyDelivered?.(botId,issuerId,inputId)) return false
    const sent = rt.exchangeOf?.(inputId,issuerId,botId)
    if (sent?.id !== inputId || sent.from !== issuerId || sent.to !== botId || sent.role !== 'request' ||
        sent.audience || sent.roomId || sent.fromRoomId || sent.replyTo || sent.parentExchangeId) return false
    const first = card.runs[0], last = first.recovery
    const history = [first,...(first.previousRecoveries ?? []),last]
    const events = agent.session.snapshotEvents()
    const matches = message => {
      const src = message?.source
      if (!privateOrder(src) || src.senderSessionId !== issuerId || src.senderPart !== work.fromPart ||
          src.exchangeId !== inputId || src.senderChatSessionId && src.senderChatSessionId !== owner ||
          src.dsbotAdmission && src.dsbotAdmission.version !== 1 || src.parentExchangeId || src.peerNotice ||
          src.taskId || src.replyTo) return false
      const text = message.content?.[0]?.text
      if (!src.resumed) return typeof text === 'string' && text.indexOf('\n') > 0 &&
        (sent.files?.length || sent.length !== undefined || text.slice(text.indexOf('\n')+1) === sent.text)
      return src.senderName === issuer.name && message.content.length === 1 && message.content[0].type === 'text' &&
        text === '[Message from ' + issuer.name + ' · DeepSeek Harness restarted while you were working on it]\n' + resumeText({})
    }
    if (saved && (saved.turn !== last.turn || saved.botId !== botId || saved.trigger.senderSessionId !== issuerId ||
        saved.trigger.senderPart !== work.fromPart || !saved.resumed)) return false
    if (incoming && (!matches(incoming) || incoming.source.resumed !== true ||
        incoming.source.resumeAfter !== last.turn || !incoming.id)) return false

    let next = 0, current, arrived, received = false, endAt = -1
    const pending = new Set(), messages = new Set(), runs = new Set()
    const start = events.findLastIndex(e => e.type === 'turn/start' && e.data.turn === first.turn)
    if (start < 0 || events.findIndex(e => (e.type === 'turn/start' && e.data.turn >= first.turn) ||
        (e.type === 'user/message' && e.data.source?.exchangeId === inputId)) !== start) return false
    for (let i = start; i < events.length; i++) {
      const {type,data,seq,time} = events[i]
      if (type === 'turn/start') {
        if (current || arrived || !Number.isSafeInteger(time) || time < endAt) return false
        if (next === history.length) {
          if (!incoming || data.turn !== last.turn+1) return false
          arrived = true
          continue
        }
        current = history[next]
        const event = card.events[current.eventIndex - (next ? 1 : 0)]
        if (data.turn !== current.turn || !Number.isSafeInteger(current.turn) ||
            !current.messageId || messages.has(current.messageId) || !current.runId || runs.has(current.runId) ||
            !Number.isSafeInteger(current.at) || !Number.isSafeInteger(current.checkedAt) ||
            current.checkedAt < time || current.at < current.checkedAt || current.closeout ||
            event?.action !== (next ? 'resume' : 'start') || event.by !== botId || event.at !== current.at ||
            next && current.turn !== history[next-1].turn+1 ||
            current === last && saved && (seq !== saved.startSeq || time !== saved.since)) return false
        runs.add(current.runId)
        messages.add(current.messageId)
        received = false
      } else if (type === 'user/message') {
        const src = data.source
        if (boardContext(src) || modelNotice(src)) continue
        if (received || !data.id || data.role !== 'user' || !matches(data)) return false
        if (arrived) {
          if (data.id !== incoming.id || messages.has(data.id) || src.resumeAfter !== last.turn || src.resumed !== true) return false
        } else if (!current || data.id !== current.messageId || src.resumed !== (next ? true : undefined) ||
            src.resumeAfter !== (next > 1 ? history[next-1].turn : undefined)) return false
        received = true
      } else if (type === 'tool/call') {
        if (!current || !received || !data.callId || pending.has(data.callId)) return false
        pending.add(data.callId)
      } else if (type === 'tool/result') {
        if (data.error || !pending.delete(data.message?.toolCallId ?? data.callId)) return false
      } else if (type === 'turn/end') {
        if (!current || !received || pending.size || data.turn !== current.turn ||
            data.reason?.kind !== 'aborted' || data.reason.reason?.kind !== 'disposed' ||
            !Number.isSafeInteger(time) || time < current.at) return false
        endAt = time
        next++
        current = undefined
        received = false
      }
    }
    return next === history.length && !current && (incoming ? arrived && received : !arrived)
  }

  async function restartReceipt(agent, saved, incoming) {
    const input = saved?.trigger?.exchangeId ?? incoming?.source?.exchangeId
    const card = await store.restartAssignment(scoped(agent),agent.id,input)
    if (card && restartTrail(agent,card,saved,incoming)) {
      const run = card.runs[0]
      return { id:card.id, recoveryOf:run.runId, resumeAfter:run.recovery.turn,
        previousRun:run.recovery.runId, previousEvents:card.events.length }
    }
  }

  async function completedRework(agent,saved) {
    const src = saved?.trigger
    if (src?.peerRequest !== true || src.replyOptional !== true || !src.exchangeId || !src.senderSessionId ||
        src.role !== 'request' || !agent?.id || saved.roomId || closing) return false
    const rows = await store.list(scoped(agent),{ownerId:saved.botId,limit:2,filter:c=>
      c.inputId === src.exchangeId || c.runs.some(row => row.inputId === src.exchangeId) })
    return rows.length === 1 && rows[0].status === 'done' &&
      submittedRework(agent,rows[0],src,agent.session.snapshotEvents(),saved)
  }

  // 同事要求回信的原单在另一个正常回合交付。只核对原始私聊、原发件段和已有交付，
  // 不把中途回信当作对此原单的答复，也不让恢复件取得执行权限。
  function answeredDuringRecovery(agent, run, message, card) {
    const {botId,issuerId,sessionId,inputId}=card
    const sender=rt.chatOf(issuerId), name=rt.botOf(issuerId)?.name
    const row=card.runs[0], proof=card.deliveries[0]
    if (!sender || !name || !issuerId || !inputId || issuerId===botId || card.source!=='bot' ||
        agent.id!==sessionId || agent.session.id!==sessionId || rt.selfOf(sessionId)!==botId ||
        rt.chatOwners?.get(sender)!==issuerId || rt.groupOwners?.has(sender) ||
        rt.taskOwners?.has(sender) || rt.pastOwners?.has(sender) ||
        !canResumeSeat(rt.botOf(issuerId)) || !canResumeSeat(rt.botOf(botId)) ||
        boardIsolated(rt,issuerId) || boardIsolated(rt,botId) || card.roomId || card.isolatedOrder ||
        card.control || card.command || card.lastCommand || card.waiver || card.proposal || card.blockage ||
        card.reportDue || card.additions.length || card.links.length || card.dependencies.some(d=>d.required && !d.done) ||
        card.delivery!=='delivered' || card.status!=='review' || card.runs.length!==1 || card.deliveries.length!==1 ||
        !row.runId || row.recovery || row.closeout || row.sessionId!==agent.id || row.inputId!==inputId ||
        !row.messageId || row.messageId!==card.messageId || row.messageId===message.id ||
        !proof.id || proof.sessionId!==agent.id || proof.returnedAt || proof.acceptedAt || proof.inputId ||
        !proof.evidence?.length || proof.evidence.includes('message:next') ||
        ![row.eventIndex,row.turn,run.turn,card.registeredAt,row.checkedAt,row.at,proof.at].every(Number.isSafeInteger) ||
        row.turn>=run.turn || row.eventIndex<0 || row.checkedAt>row.at || card.registeredAt>row.at ||
        rt.state.works?.[inputId] || rt.state.stagedPrivateReplySettlements?.[inputId] ||
        rt.state.abandonedWorks?.[inputId] || rt.cancelledPeerWork?.(inputId) ||
        rt.exchangeOf?.('dsbot-canceled-'+inputId,issuerId,botId) ||
        Object.values(rt.state.works??{}).some(w=>w.parent===inputId || w.open?.includes(inputId)) ||
        rt.wasReplyDelivered?.(botId,issuerId,inputId)!==false) return false
    const sent=rt.exchangeOf?.(inputId,issuerId,botId)
    if (!sent?.text || sent.id!==inputId || sent.from!==issuerId || sent.to!==botId ||
        sent.role!=='request' || sent.replyTo || sent.parentExchangeId || sent.roomId || sent.audience ||
        sent.files?.length || sent.images?.length || sent.length!==undefined) return false
    const matches=(m,restart)=>{
      const s=m?.source
      return m?.role==='user' && m.content?.length===1 && m.content[0]?.type==='text' &&
        s?.kind==='bot' && s.form==='relay' && s.role==='request' && s.peerRequest===true && s.replyOptional===false &&
        s.exchangeId===inputId && s.senderSessionId===issuerId && s.senderPart===sender &&
        s.senderChatSessionId===sender && s.senderName===name && s.resumed===(restart?true:undefined) &&
        (s.dsbotAdmission===undefined || s.dsbotAdmission?.version===1) &&
        Object.keys(s).every(k=>['kind','form','role','peerRequest','replyOptional','exchangeId','senderSessionId',
          'senderPart','senderChatSessionId','senderName','mainBotPriority','unifiedBrain','dsbotAdmission',
          restart?'resumed':'expiresAt'].includes(k)) &&
        m.content[0].text==='[Message from '+name+' · your answer is required and returns to the sender; this does not finish the original work]\n'+
          (restart?resumeText({}):sent.text)
    }
    if (!matches(message,true)) return false
    const log=agent.session.snapshotEvents()
    const begin=log.findIndex(e=>e.type==='turn/start' && e.data.turn>=row.turn)
    const end=log.findIndex((e,i)=>i>begin && e.type==='turn/end')
    if (begin<0 || end<=begin || log[begin].data.turn!==row.turn ||
        log.slice(0,begin).some(e=>e.type==='user/message' && (e.data.id===row.messageId || e.data.source?.exchangeId===inputId))) return false
    const segment=log.slice(begin+1,end+1), exit=verifiedExit(log[begin],segment)
    if (!exit || exit.since>row.at || row.at>exit.at || proof.at<=exit.at ||
        !exit.ids.has(row.messageId) || segment.some(e=>e.type==='user/message' &&
          !boardContext(e.data.source) && !modelNotice(e.data.source) &&
          (e.data.id!==row.messageId || !matches(e.data,false)))) return false
    const first=card.events[row.eventIndex], last=card.events.at(-1)
    return first?.action==='start' && first.by===botId && first.at===row.at &&
      last?.action==='submit' && last.by===botId && last.status==='review' && last.detail===proof.id && last.at===proof.at &&
      deliveredAfterExit(log,end,card,row,proof,{turn:run.turn,id:message.id},m=>matches(m,true))
  }

  // 原单被重启打断后，执行席可能已在另一个正常回合继续并交付。只对唯一且完整匹配的私聊续办
  // 给出状态回执。保留原派单方验收权，不展开结果，不写新登记，不在队列里删除其他输入。
  async function settledRecovery(agent, run, message, who, card, diagnostic) {
    const src = message.source
    // 原群卡恢复提示排队期间，执行席可能已在另一回合交付，派单方也已验收。
    if (src.role === 'room' && card.status === 'done' && who.roomId && card.source === 'room' &&
        !card.isolatedOrder && !card.control && !card.command && card.runs.length === 1 &&
        card.deliveries.length === 1 && !card.additions.length && card.botId === who.botId &&
        card.sessionId === agent.id && card.roomId === who.roomId && Number.isSafeInteger(card.roomSeq) &&
        card.roomSeq > 0 && card.inputId === 'room:' + who.roomId + ':' + card.roomSeq) {
      const matches = (m,restart) => {
        const s = m?.source
        if (s?.kind !== 'bot' || s.role !== 'room' || s.form !== 'relay' || s.unifiedBrain !== true ||
            s.roomId !== who.roomId || !s.askedBy || s.askedBy !== card.issuerId || s.dsbotAdmission?.version !== 1 ||
            !Array.isArray(s.boardRefs) || s.boardRefs.length !== 1 || s.boardRefs[0] !== card.id ||
            typeof s.exchangeId !== 'string' || !s.exchangeId || s.resumed !== (restart ? true : undefined) ||
            Object.keys(s).some(k => !['kind','form','role','exchangeId','boardRefs','unifiedBrain','senderName',
              'roomId','resumed','askedBy','dsbotAdmission'].includes(k))) return false
        if (!restart) return s.exchangeId !== src.exchangeId
        const room = rt.roomOf(who.roomId)
        return room && s.senderName === 'You' && s.exchangeId === src.exchangeId && m.content?.length === 1 &&
          m.content[0].type === 'text' && m.content[0].text ===
            '[Group chat "' + room.name + '" · picking up after a restart]\n' + resumeText({})
      }
      const current = () => {
        const room = rt.roomOf(who.roomId)
        return room?.members?.includes(who.botId) && room.members.includes(src.askedBy) && rt.botOf(src.askedBy) &&
          rt.chatOf(who.botId) === agent.id && rt.canUnifyGroupSession?.(room,rt.botOf(who.botId)) === true &&
          !rt.taskOwners?.has(agent.id) && !rt.groupOwners?.has(agent.id) && !rt.pastOwners?.has(agent.id) &&
          runs.get(agent.id) === run && generations.get(agent.session) === run.id && run.fresh === message.id &&
          run.pending.size === 1 && !run.cards.size && !run.binding.size && !run.consumed.size &&
          diagnostic.only() && !diagnostic.signal?.aborted && matches(message,true)
      }
      const [proof] = card.deliveries, [prior] = card.runs
      const accepted = card.events.at(-1), submitted = card.events.at(-2)
      if (proof.sessionId !== agent.id || !proof.id || !proof.evidence?.length || !Number.isSafeInteger(proof.acceptedAt) ||
          accepted?.action !== 'accept' || accepted.by !== src.askedBy || accepted.at !== proof.acceptedAt ||
          accepted.detail !== proof.id || submitted?.action !== 'submit' || submitted.by !== who.botId ||
          submitted.detail !== proof.id || submitted.at !== proof.at || prior.sessionId !== agent.id ||
          prior.inputId !== card.inputId || prior.turn >= run.turn || !prior.messageId ||
          prior.messageId !== card.messageId || prior.recovery || !current()) return
      const receipt = await checkIn(agent,run,card.id,who.roomId)
      if (receipt.status !== 'done' || !current()) return
      const log = agent.session.snapshotEvents()
      const begin = log.findIndex(e => e.type === 'turn/start' && e.data.turn >= prior.turn)
      const end = log.findIndex((e,i) => i > begin && e.type === 'turn/end')
      if (begin < 0 || end <= begin || log[begin].data.turn !== prior.turn) return
      const segment = log.slice(begin+1,end+1)
      const exit = verifiedExit(log[begin],segment)
      const old = segment.find(e => e.type === 'user/message' && e.data.id === prior.messageId)
      if (exit && exit.since <= prior.at && prior.at <= exit.at && proof.at > exit.at && matches(old?.data,false) &&
          deliveredAfterExit(log,end,card,prior,proof,{turn:run.turn,id:message.id},m => matches(m,true))) {
        throw new Clarify('[PASS]')
      }
      return
    }
    const eligible = () => !who.roomId && !src.senderRoomId && !src.audience && !src.work && !src.workAlert &&
      !src.handoff && !src.retried && !src.deferred && !src.abandoned &&
      !rt.taskOwners?.has(agent.id) && !rt.groupOwners?.has(agent.id) && !rt.pastOwners?.has(agent.id) &&
      !rt.state.canceledDirectReplies?.[src.exchangeId] && !run.cards.size && !run.binding.size &&
      run.pending.size === 1 && run.fresh === message.id && runs.get(agent.id) === run &&
      generations.get(agent.session) === run.id && rt.chatOf(who.botId) === agent.id
    if (src.peerRequest===true && src.replyOptional===false && src.resumed===true &&
        card.status==='review' && card.botId===who.botId && card.issuerId===src.senderSessionId &&
        card.inputId===src.exchangeId && diagnostic.only() && !diagnostic.signal?.aborted &&
        run.recipient?.messageId===message.id && !run.consumed.size && eligible()) {
      const receipt=await checkIn(agent,run,card.id)
      const live=await store.get(scoped(agent),card.id)
      if (receipt.status==='review' && live?.id===card.id && live.botId===who.botId &&
          card.deliveries.at(-1)?.id===live.deliveries.at(-1)?.id && eligible() &&
          diagnostic.only() && !diagnostic.signal?.aborted && !run.consumed.size &&
          answeredDuringRecovery(agent,run,message,live)) {
        warnings.delete('recovery:'+live.id)
        throw new Clarify('【任务看板】原任务 '+live.id+' 已提交，待原派单方验收。本次恢复未重复执行。')
      }
    }
    if (src.peerRequest === true && src.replyOptional === true && ['done','review'].includes(card.status) &&
        diagnostic.only() && !diagnostic.signal?.aborted && run.fresh === message.id &&
        run.recipient?.messageId === message.id && !run.consumed.size &&
        eligible() && reworkEnvelope(rt,card,message,true)) {
      const heard = await checkIn(agent,run,card.id)
      const current = await store.get(scoped(agent),card.id)
      if (heard.id === card.id && current?.id === card.id && heard.status === current.status &&
          eligible() && diagnostic.only() && !diagnostic.signal?.aborted && !run.consumed.size &&
          current.runs.at(-1)?.turn < run.turn && reworkEnvelope(rt,current,message,true) &&
          submittedRework(agent,current,src,agent.session.snapshotEvents(),undefined,{turn:run.turn,id:message.id})) {
        if (current.status === 'review') throw new Clarify('【任务看板】原任务 ' + current.id + ' 已提交，请核对原卡。本次恢复未重复执行。')
        if (rt.noteAcceptedOrder?.(agent.session,run.turn,src,current.runs.at(-1).at)) throw new Clarify('[PASS]')
      }
    }
    if (src.peerRequest || src.kind !== 'bot' || src.role !== 'request' || src.form !== 'relay' || src.resumed !== true ||
        !src.senderSessionId || !src.exchangeId || !['review','done'].includes(card.status) || !eligible()) return
    const receipt = await checkIn(agent,run,card.id)
    const live = await store.get(scoped(agent),card.id)
    if (!live || !eligible() || live.source !== 'bot' || live.botId !== who.botId || live.roomId ||
        live.issuerId !== src.senderSessionId || live.sessionId !== agent.id || live.inputId !== src.exchangeId ||
        live.delivery !== 'delivered' || !['review','done'].includes(live.status) || live.command || live.control ||
        !live.runs.length || live.deliveries.length !== 1 || live.runs[0].recovery) return
    const [row] = live.runs, [proof] = live.deliveries
    if (!row.runId || !Number.isSafeInteger(row.eventIndex) || row.eventIndex < 0 ||
        !Number.isSafeInteger(row.checkedAt) || row.checkedAt > row.at ||
        proof.sessionId !== agent.id || !proof.id || proof.returnedAt || !proof.evidence?.length ||
        !Number.isSafeInteger(proof.at) || (live.status === 'done') !== Boolean(proof.acceptedAt)) return
    const after = live.events.slice(row.eventIndex)
    // 执行席恢复后可能再次报告、补充并解除阻塞。仍须追溯原始宿主中断。
    const block = after.findLastIndex(e => e.action === 'block')
    const resume = after.findLastIndex(e => e.action === 'resume')
    const submit = after.findLastIndex(e => e.action === 'submit')
    if (block >= 0 && after[block].by !== 'host') {
      const host = after.findIndex(e => e.action === 'block')
      const first = after.findIndex(e => e.action === 'resume')
      if (host < 0 || after[host].by !== 'host' || first <= host || first >= block ||
          after.some((e,i) => i > host && (e.action === 'block' || e.action === 'resume') &&
            (e.by !== who.botId || i > resume)) || live.runs.length !== 1 || live.additions.length) return
    }
    if (submit < 0 || after[submit].by !== who.botId || after[submit].detail !== proof.id || after[submit].at !== proof.at) return
    if (live.status === 'done' && !after.slice(submit + 1).some(e => e.action === 'accept' &&
        e.by === live.issuerId && e.detail === proof.id && e.at === proof.acceptedAt)) return
    // 未留下阻塞和恢复记录时，核对原生退出时刻。回合结束前已提交还必须有工具成功回执。
    if (block < 0 ? resume >= 0 : resume <= block ||
        after[resume].by !== who.botId || submit <= resume) return
    if (live.runs.length !== 1 || live.additions.length) {
      // 接单席可能先在并案回合恢复并提交，然后原恢复请求才出队。只认一个已核实的后续回合。
      const extra = live.runs[1], item = live.additions[0]
      if (live.runs.length !== 2 || live.additions.length !== 1 || row.inputId !== src.exchangeId ||
          !extra.runId || extra.runId === row.runId || extra.recovery || extra.sessionId !== agent.id ||
          !Number.isSafeInteger(extra.turn) || extra.turn <= row.turn || extra.turn >= run.turn ||
          !Number.isSafeInteger(extra.checkedAt) || extra.checkedAt > extra.at ||
          !item.inputId || item.inputId === row.inputId || rt.state.canceledDirectReplies?.[item.inputId] ||
          extra.inputId !== item.inputId || !item.messageId || extra.messageId !== item.messageId ||
          item.sessionId !== agent.id || item.awaitingOriginal || supplementTarget(item.text) !== live.id ||
          !Number.isSafeInteger(item.at) || !Number.isSafeInteger(extra.at) || item.at > extra.at ||
          extra.at > proof.at || !Number.isSafeInteger(extra.eventIndex)) return
      const append = after.findIndex(e => e.action === 'append' && e.by === live.issuerId &&
        e.detail === item.inputId && e.at === item.at)
      const admitted = extra.eventIndex - row.eventIndex
      if (block < 0 || block >= append || append >= admitted || admitted > resume ||
          after[block].at > item.at || after[resume].at < extra.at) return
    }
    if (recoveryRun(rt,agent,run,message,live,src.exchangeId,block < 0 ? proof : undefined) !== row.runId) return
    warnings.delete('recovery:' + live.id)
    if (live.status === 'done') acceptedOrder(agent,run,message,who,live,receipt,diagnostic)
    throw new Clarify('【任务看板】原任务 ' + live.id + (live.status === 'done' ? ' 已验收。' : ' 已提交，请核对原卡。') +
      '本次恢复未重复执行。')
  }

  function verifiedManualRework(events, run, message, card, start, proof) {
    // 同一轮须先核对待开工卡，再开工、提交。只接纳原派单席的普通私聊回信。
    if (!Array.isArray(events)) return false
    const id = card.id, key = card.lastCommand.inputId
    const begin = events.findLastIndex(e => e.type === 'turn/start' && e.time <= start && e.data.turn < run.turn)
    if (begin < 0 || !Number.isSafeInteger(events[begin].time)) return false
    const turn = events[begin].data.turn
    let reply, pending, ready, opened, finished, current, original
    const seen = new Set()
    for (let i=0; i<events.length; i++) {
      const {type,data,time} = events[i]
      if (type === 'user/message' && (data.id === message.id || data.source?.exchangeId === key)) {
        if (!finished || !current || original || data.id !== message.id || !reworkEnvelope(rt,card,data,false)) return false
        original = true
      }
      if (i <= begin) continue
      if (finished) {
        if (type === 'turn/start' && data.turn === run.turn) current = true
        if (current && (type === 'turn/end' || type === 'tool/call')) return false
        continue
      }
      if (type === 'turn/start') return false
      if (type === 'user/message') {
        const s = data.source
        if (boardContext(s) || modelNotice(s)) continue
        if (reply || s?.kind !== 'bot' || s.role !== 'reply' || s.form !== 'relay' ||
            s.senderSessionId !== card.issuerId || s.senderPart !== rt.chatOf(card.issuerId) ||
            (s.senderChatSessionId && s.senderChatSessionId !== s.senderPart) ||
            s.senderName !== rt.botOf(card.issuerId)?.name || !s.exchangeId || s.replyTo === key ||
            s.roomId || s.senderRoomId || s.audience || s.peerNotice || s.resumed) return false
        reply = true
      } else if (type === 'tool/call' && !opened && data.name === 'task_board') {
        if (!reply || !data.callId || pending || seen.has(data.callId) || data.turn !== turn ||
            typeof data.arguments !== 'string' || data.arguments.length > 65536) return false
        let args
        try { args = JSON.parse(data.arguments) } catch { return false }
        if (args?.id !== id || !['get','start'].includes(args?.action)) continue
        if (args.action === 'start' && !ready) return false
        seen.add(data.callId)
        pending = { id:data.callId, action:args.action, time }
      } else if (type === 'tool/result' && pending) {
        const m = data.message
        if (m?.toolCallId !== pending.id || m.source?.kind !== 'tool' || m.source.callId !== pending.id ||
            data.turn !== turn || data.error || m.isError !== false || m.role !== 'tool' ||
            m.content?.length !== 1 || m.content[0]?.type !== 'text' ||
            !Number.isSafeInteger(time) || !Number.isSafeInteger(pending.time) || time < pending.time) return false
        let result
        try { result = JSON.parse(m.content[0].text) } catch { return false }
        if (result?.id !== id) return false
        if (pending.action === 'get') {
          if (result.status !== 'ready' || time > start) return false
          ready = time
        } else {
          if (result.status !== 'doing' || pending.time < ready || pending.time > start || time < start || time > proof.at) return false
          opened = i
        }
        pending = undefined
      } else if (type === 'turn/end') {
        if (!opened || data.turn !== turn || data.reason?.kind !== 'completed' ||
            !Number.isSafeInteger(time) || time < proof.at ||
            !submittedBeforeExit(events,opened,i,card,{turn,at:start},proof)) return false
        finished = true
      }
    }
    return original === true
  }

  // 返工原件排队时，同一执行席可能已在先到的回信中手动开工、交付并获验收。
  // 此时不会有返工原件的准入行，只认原派单人对最新版本的明确验收。
  function acceptedManualRework(agent, run, message, card, receipt) {
    const src = message.source, cmd = card.lastCommand
    const { botId, issuerId, sessionId } = card
    if (cmd?.type !== 'rework' || !cmd.inputId || cmd.inputId !== cmd.id || cmd.by !== issuerId || cmd.error ||
        !issuerId || issuerId === botId || card.isolatedOrder || card.waiver || card.additions.length ||
        card.inputId === cmd.id || card.runs.some(row => row.inputId === cmd.id) ||
        !canResumeSeat(rt.botOf(botId)) || !canResumeSeat(rt.botOf(issuerId)) ||
        rt.selfOf(sessionId) !== botId || agent.session.id !== sessionId ||
        !reworkEnvelope(rt,card,message,false) || rt.state.canceledDirectReplies?.[card.inputId] ||
        rt.state.canceledDirectReplies?.[cmd.id] || rt.state.abandonedWorks?.[cmd.id]) return
    const previous = card.deliveries.at(-2), proof = card.deliveries.at(-1)
    if (!previous?.id || previous.id !== cmd.deliveryId || previous.inputId !== cmd.id ||
        previous.reason !== cmd.reason || previous.acceptedAt || previous.sessionId !== sessionId ||
        !proof?.id || proof.id === previous.id || proof.sessionId !== sessionId || proof.returnedAt ||
        proof.inputId || !proof.evidence?.length || proof.evidence.includes('message:next') ||
        card.deliveries.filter(d => d.inputId === cmd.id).length !== 1) return
    const tail = card.events.slice(-6)
    if (tail.length !== 6 || card.events.filter(e => e.action === 'rework-sent' && e.detail === cmd.id).length !== 1) return
    const start = tail[3].at
    const expected = [
      ['submit','review',botId,previous.at,previous.id],
      ['rework','review',issuerId,cmd.at,cmd.reason],
      ['rework-sent','ready',issuerId,previous.returnedAt,cmd.id],
      ['start','doing',botId,start,''],
      ['submit','review',botId,proof.at,proof.id],
      ['accept','done',issuerId,proof.acceptedAt,proof.id],
    ]
    if (tail.some(({action,status,by,at,detail},i) => {
      const e = expected[i]
      return action !== e[0] || status !== e[1] || by !== e[2] || at !== e[3] || detail !== e[4] ||
        !Number.isSafeInteger(at) || (i && at < tail[i-1].at)
    }) || proof.acceptedAt > receipt.checkedAt) return
    const sent = rt.exchangeOf?.(cmd.id,issuerId,botId)
    if (sent?.id !== cmd.id || sent.from !== issuerId || sent.to !== botId || sent.role !== 'request' ||
        sent.roomId || sent.parentExchangeId || sent.replyTo || sent.audience || sent.files?.length ||
        sent.images?.length || sent.length !== undefined || sent.text !== commandText(card,cmd)) return
    if (!verifiedManualRework(agent.session.snapshotEvents(),run,message,card,start,proof)) return
    if (rt.noteAcceptedOrder?.(agent.session,run.turn,src,start)) throw new Clarify('[PASS]')
  }

  // 仅对发单席已验收的私聊原件静默收尾。重启件须先通过原有中断和交付核验。
  function acceptedOrder(agent, run, message, who, card, receipt, diagnostic) {
    const src = message.source, input = src.exchangeId, issuer = src.senderSessionId
    const restart = src.resumed === true
    if (!input || !message.id || !Number.isSafeInteger(run.turn) || diagnostic.signal?.aborted || !diagnostic.only() ||
        runs.get(agent.id) !== run || generations.get(agent.session) !== run.id || run.pending.size !== 1 ||
        run.cards.size || run.binding.size || run.consumed.size || run.fresh !== message.id ||
        run.recipient?.messageId !== message.id || who.roomId || rt.taskOwners?.has(agent.id) ||
        rt.groupOwners?.has(agent.id) || rt.pastOwners?.has(agent.id) || rt.chatOf(who.botId) !== agent.id ||
        !rt.botOf(issuer) || boardIsolated(rt,issuer) || boardIsolated(rt,who.botId)) return
    if (receipt.status !== 'done' || card?.id !== receipt.id || card.status !== 'done' || card.source !== 'bot' ||
        card.botId !== who.botId || card.issuerId !== issuer || card.roomId || card.sessionId !== agent.id ||
        card.delivery !== 'delivered' || card.control || card.command || card.proposal || card.reportDue ||
        card.links.length || card.dependencies.some(item => item.required && !item.done)) return
    if (!restart && card.lastCommand?.inputId === input && src.peerRequest && src.replyOptional) {
      return acceptedManualRework(agent,run,message,card,receipt)
    }
    const rows = card.runs.filter(row => row.inputId === input)
    const [row] = rows, proof = card.deliveries.at(-1)
    const added = card.additions.filter(item => item.inputId === input)
    const original = card.inputId === input ? card : added[0]
    if (rows.length !== 1 || !row.runId || !row.messageId || row.sessionId !== agent.id ||
        original?.messageId !== row.messageId || original.sessionId !== agent.id || original.awaitingOriginal ||
        added.length !== (original === card ? 0 : 1) || (!restart && src.deferred !== true && message.id !== row.messageId) ||
        !proof?.id || proof.sessionId !== agent.id || proof.returnedAt || !Array.isArray(proof.evidence) || !proof.evidence.length ||
        proof.evidence.includes('message:next') || ![row.turn,row.checkedAt,row.at,card.registeredAt,proof.at,proof.acceptedAt]
          .every(Number.isSafeInteger) || row.turn >= run.turn || row.checkedAt > row.at ||
        card.registeredAt > row.at || row.at > proof.at || proof.at > proof.acceptedAt) return
    const registration = card.events.findIndex(e => e.action === 'register' && e.by === who.botId && e.at === card.registeredAt)
    const submit = card.events.findLastIndex(e => e.action === 'submit')
    const accept = card.events.findLastIndex(e => e.action === 'accept')
    if (registration < 0 || !Number.isSafeInteger(row.eventIndex) || row.eventIndex <= registration ||
        submit < row.eventIndex || accept <= submit || card.events[submit].by !== who.botId ||
        card.events[submit].status !== 'review' || card.events[accept].status !== 'done' ||
        card.events[submit].detail !== proof.id || card.events[submit].at !== proof.at ||
        card.events[accept].by !== issuer || card.events[accept].detail !== proof.id ||
        card.events[accept].at !== proof.acceptedAt) return
    const sent = rt.exchangeOf?.(input,issuer,who.botId)
    if (sent?.id !== input || sent.role !== 'request' || sent.from !== issuer || sent.to !== who.botId ||
        sent.roomId || sent.audience || sent.parentExchangeId || sent.replyTo || sent.images?.length ||
        sent.files?.length || sent.length !== undefined || !sent.text ||
        (original !== card && original.text !== sent.text)) return
    // 不以卡片标题或文本相似度推断同一投递。即便账本更新了同编号文字，原回合也必须逐字相同。
    const matches = (m, recovery = false) => {
      const s = m?.source, text = m?.content?.[0]?.text
      if (s?.dsbotAdmission !== undefined && (s.dsbotAdmission?.version !== 1 || Object.keys(s.dsbotAdmission).some(k =>
        !['version','cursor','burst','humanUsed','scheduleResume','scheduleRun'].includes(k)))) return false
      if (recovery && (!s.senderPart || s.deferred || s.senderName !== rt.botOf(issuer).name ||
          text !== '[Message from ' + s.senderName + ' · DeepSeek Harness restarted while you were working on it]\n' + resumeText({}))) return false
      return s?.kind === 'bot' && s.form === 'relay' && s.role === 'request' && s.exchangeId === input &&
        s.senderSessionId === issuer && (!s.senderChatSessionId || s.senderChatSessionId === rt.chatOf(issuer)) &&
        s.senderPart === src.senderPart && (!s.senderPart || s.senderPart === rt.chatOf(issuer)) &&
        Object.keys(s).every(k => ['kind','form','role','exchangeId','senderSessionId','senderChatSessionId',
          'senderName','senderPart','unifiedBrain','mainBotPriority','independentRequest','expiresAt','deferred',
          'resumed','dsbotAdmission'].includes(k)) && (recovery ? s.resumed === true : s.resumed === undefined) &&
        m.content?.length === 1 && m.content[0].type === 'text' && typeof text === 'string' &&
        (recovery || (text.indexOf('\n') > 0 && text.slice(text.indexOf('\n') + 1) === sent.text))
    }
    const events = agent.session.snapshotEvents?.()
    const start = events?.findLastIndex(e => e.type === 'turn/start' && e.data.turn === row.turn)
    if (!(start >= 0) || !matches(message,restart)) return
    let found = false
    for (let i = start + 1; i < events.length; i++) {
      const {type,data} = events[i]
      if (type === 'turn/start') return
      if (type === 'user/message' && (data.id === row.messageId || data.source?.exchangeId === input)) {
        if (found || data.id !== row.messageId || !matches(data)) return
        found = true
      }
      if (type !== 'turn/end') continue
      if (!found || data.turn !== row.turn) return
      if (restart) {
        if (!Number.isSafeInteger(events[i].time) || events[i].time < row.at || events[i].time >= proof.at) return
      } else if (data.reason?.kind !== 'completed') return
      if (rt.noteAcceptedOrder?.(agent.session,run.turn,src,row.at)) throw new Clarify('[PASS]')
      return
    }
  }

  // 续办的会话里只提供本次任务。没有原消息受众，禁止借用聊天正文提交或转发。
  async function acceptDrive(agent,run,message,provider,single) {
    const work=await pump.receive(agent,message,single && !run.dispatch && !run.cards.size,provider)
    if(!work) {
      // 已撤销或上一进程的标记没有业务正文，不重放，也不把失效标记变成接入端报错。
      if(single) throw new Clarify('[PASS]')
      return []
    }
    const {ticket,result}=work
    if (runs.get(agent.id)!==run || generations.get(agent.session)!==run.id ||
        !rt.isBotSession?.(agent.id) || rt.selfOf(agent.id)!==ticket.actor ||
        routing.session(ticket.actor,ticket.roomId)!==agent.id || rt.readOnly?.()!==undefined) {
      await pump.settle(ticket,'interrupted')
      throw new Clarify('[PASS]')
    }
    run.dispatch=work
    const {id,kind}=result
    if(kind==='coordinate') return []
    const who=scoped(agent,ticket.roomId)
    if(['work','release','finish'].includes(kind)) {
      await checkIn(agent,run,id,ticket.roomId)
      run.cards.add(id)
    } else {
      const card=JSON.parse(await toolOf(agent).execute({action:'get',id},{agent,[internal]:who}))
      if(card.id!==id || (result.deliveryId && result.deliveryId!==card.deliveryId)) hold('待核验版本已变化。')
    }
    if ((kind === 'review' || kind === 'finish') && result.deliveryId && !ticket.roomId) run.reviewReads = reviewReads()
    return []
  }

  function driveNotice(run) {
    const {result:r,ticket}=run.dispatch
    const hint=store.drive.decisionHint(ticket)
    const intro='[task_board] 本轮仅处理已获授权的原卡。没有新授权。不要代发消息、重跑已完成步骤或把本轮回复作为交付证据。'
    const decide='task_board intervene 只记一次，传 action="intervene"，省略 id。'+
      (hint?.waitKind?'原等待条件仍在，填 waitKind='+hint.waitKind+'。复查到期不解除等待。':'waitKind 选 capacity、external、dependency、approval 或 user。')+
      'decision 可选 '+
      (hint?.canRetry?'retry（只重排已有权限的独立工作，waitKind 为 capacity）、':'')+
      'defer（填正整数 reviewInMinutes）或 refer（请求转交核实）。'
    if(r.kind==='coordinate') return intro+'受托的归口协调。完成 '+r.done+'/'+r.total+'，问题类别 '+r.reason+
      '。仅按现有分工处理协调，不查阅原卡或私聊，不代替执行或审批。'+decide
    const read='用 task_board get(id="'+r.id+'") 核对原指令、补充要求和当前版本。'
    if(r.kind==='review') return intro+read+'作为原派单方，只用此卡及其证据核实交付和依赖，不查父卡或其他卡。依据充分才对原 deliveryId 验收，需返工则在原卡 rework。reason 简述问题和改正要求，最多 '+SUMMARY_LIMIT+' 个 UTF-16 单位。不得代做。'
    if(r.kind==='finish') return intro+read+'只核对已交付的这一版。确实满足本人交办及交付条件才可 complete(id, deliveryId)。不得重做。'
    if(r.kind==='resolve' && r.reason==='missing-progress') return intro+read+'执行回合已经结束，原卡没有清单，也没有进度或交付凭据。核对原要求、已有回传和待做工作。只有确认仍有获准且可执行的剩余工作才能 retry。已交付或证据不足时不得重做。'+decide
    if(r.kind==='resolve' && r.reason==='failed-run') return intro+read+'原执行回合异常结束，收尾未确认。核对已做的步骤、回传与解除条件。只用 task_board intervene（传 action="intervene"，不填 id）选择 defer（填 waitKind 和 reviewInMinutes）或 refer（填 waitKind）。不重派、不重试、不代签。'
    if(r.kind==='resolve') {
      // 只有本轮返回的已终止子卡可以解除依赖。逾期复查不授予父卡或列表访问权。
      const scope=r.children?.length
        ? '仅对本次指定的子卡核对依赖，不查父卡或列表。原要求确已取消才可对相应子卡用 waive(id,reason)。未豁免时，'
        : '仅查本卡，不查父卡、其他卡或列表。核对阻塞范围，不得更改依赖。'
      return intro+read+scope+decide+
        (hint?.canRequestUser?'原派单方确实需用户决定时才可选 user，waitKind 为 user 或 approval，并填 reason、releaseWhen、reviewInMinutes。':'')
    }
    return intro+read+'卡内其他编号仅供参考，不查其他卡或列表。先核对结果，只做未交付且可做的步骤。'+
      (r.reviewFirst?'先核实审核内容。仅通过后用 step(index:0,reviewPassed:true,outcome) 记录，还须核对外部条件。':'')+
      (r.indexes?.length?'可执行清单序号 '+r.indexes.join(',')+'。':'如有交付结果直接核验，禁止按标题重新执行。')+
      '安全步骤结束后用 step 记录。等待时用 block 报 reason、waitKind、releaseWhen、reviewInMinutes、blockedIndexes 或 allSteps。等待必需子卡用 dependency 并传 afterTaskId，等外部条件用 external。'+
      'submit 证据数组用工作区文件、网址或本席结论消息编号。核验用户任务后可传 complete:true。'
  }

  // 只接同一私聊的原单，不把用户改成派单方，不把用户回复当作同事收件凭证。
  function previousPeer(agent, run, card, log, end, referred) {
    const last = card.runs.at(-1)
    const row = last?.recovery ?? last
    const exit = log[end]
    const saved = exit?.data.reason?.kind === 'completed' && card.status === 'doing' &&
      row?.turn === exit.data.turn && row.closeout && card.steps.some(step => !step.done)
    let block = card.events.findLast(e => !['score','edit'].includes(e.action))
    const order = card.drive
    // 转交协调只解释中断后的等待状态，绝不据此放行执行。原始派单和中断仍须经过下方校验。
    const referral = block?.action === 'intervene' && block.status === 'blocked' &&
      card.status === 'blocked' && exit?.data.reason?.kind === 'error' && row?.turn === exit.data.turn &&
      order?.kind === 'coordinate' && order.state === 'stalled' && order.escalated === 'coordinate' &&
      order.actor && order.actor !== card.issuerId && order.actor !== card.botId && block.by === order.actor &&
      order.decision?.decision === 'refer' && order.decision.kind === 'dependency' &&
      block.detail === 'refer/dependency' && block.at === order.decision.at &&
      [order.started,block.at,order.ended].every(Number.isSafeInteger) &&
      order.started <= block.at && block.at <= order.ended
    if (referral) {
      block = card.events.findLast(e => !['score','edit','intervene'].includes(e.action))
      if (!block || !Number.isSafeInteger(block.at) || block.at > order.started) return false
    } else if (block?.action === 'intervene') {
      // 派单方已约定复查的场景，不把到期的复查事件误认作新任务或取消。
      const decision = order?.decision
      if (order?.kind !== 'resolve' || order.state !== 'stalled' || order.actor !== card.issuerId ||
          block.by !== card.issuerId || decision?.decision !== 'defer' || decision.at !== block.at ||
          !['external','capacity'].includes(decision.kind) || block.detail !== 'defer/' + decision.kind ||
          order.sessionId !== rt.chatOf(card.issuerId) || !Number.isSafeInteger(decision.reviewAt) ||
          order.notBefore !== decision.reviewAt || decision.reviewAt <= decision.at || decision.reviewAt > Date.now()) return false
      block = card.events.findLast(e => !['score','edit','intervene'].includes(e.action))
    }
    const rework = card.lastCommand?.type === 'rework' && last?.inputId === card.lastCommand.inputId
    if (rework && (row?.turn > exit.data.turn || rt.boardRecoveryConflict?.(card) || !reworkInput(rt,card,last,log,false))) return false
    if (card.source !== 'bot' || !card.issuerId || !canResumeSeat(rt.botOf(card.issuerId)) || card.roomId ||
        card.sessionId !== agent.id || last?.sessionId !== agent.id ||
        !saved && (card.status !== 'blocked' || block?.action !== 'block' || block.by !== 'host' || block.detail !== card.reason) ||
        card.isolatedOrder || card.blockage || card.waiver || card.links.length ||
        card.additions.length || card.proposal || card.control || card.command ||
        !rework && (card.lastCommand || card.deliveries.length || last.inputId !== card.inputId) ||
        card.delivery !== 'delivered' || !Number.isSafeInteger(card.registeredAt) ||
        !Number.isSafeInteger(row.turn) || !Number.isSafeInteger(row.checkedAt) ||
        !Number.isSafeInteger(run.turn) || row.turn >= run.turn ||
        rt.state.canceledDirectReplies?.[card.inputId]) return false
    const disposed = exit?.data.reason?.kind === 'aborted' && exit.data.reason.reason?.kind === 'disposed'
    if (disposed && !rework && (row.turn !== exit.data.turn ||
        !rt.ownsWork?.(card.botId,card.inputId) || rt.wasReplyDelivered?.(card.botId,card.issuerId,card.inputId))) return false
    if (!saved && (!disposed && !['error','interrupted','disposed'].includes(exit?.data.reason?.kind) ||
        exit.data.turn < row.turn || !Number.isFinite(exit.time) || exit.time > block.at)) return false
    let original = false, resumed = false
    const receipts = new Set()
    for (let i = end - 1; i >= 0; i--) {
      const { type, data } = log[i]
      if (type === 'turn/start') {
        if (data.turn < row.turn) break
        if (data.turn === row.turn) {
          if (!original || (row.turn !== exit.data.turn && !resumed)) return false
          if (referral) referred.add(card.id)
          return true
        }
        continue
      }
      if (type === 'user/message' && data.id === row.messageId) {
        if (original || (rework ? !reworkEnvelope(rt,card,data,Boolean(last.recovery)) :
            !privateOrder(data.source) || data.source.exchangeId !== card.inputId) ||
            data.source.senderSessionId !== card.issuerId || data.source.senderChatSessionId &&
            data.source.senderChatSessionId !== rt.chatOf(card.issuerId)) return false
        original = true
      }
      if (data?.turn !== exit.data.turn) continue
      if (type === 'tool/result') {
        const r = data.message
        if (data.error || !r?.toolCallId || r.isError !== false || r.role !== 'tool' ||
            r.source?.kind !== 'tool' || r.source.callId !== r.toolCallId || r.content?.length !== 1) continue
        const part = r.content[0]
        if (part?.type !== 'text' || typeof part.text !== 'string' || part.text.length > 4096) continue
        let result
        try { result = JSON.parse(part.text) } catch { continue }
        if (result?.id === card.id && result.status === 'doing') receipts.add(r.toolCallId)
      } else if (type === 'tool/call' && receipts.delete(data.callId) && data.name === 'task_board') {
        let args = data.arguments
        if (typeof args === 'string') {
          if (args.length > 65536) return false
          try { args = JSON.parse(args) } catch { return false }
        }
        if (args?.action === 'resume' && args.id === card.id) resumed = true
      }
    }
    return false
  }

  async function receive(agent, run, message, provider, waiting, single, diagnostic) {
    if(pump.isCandidate(message.source)) return acceptDrive(agent,run,message,provider,single && diagnostic.only())
    const source = message.source
    const inputId = inputOf(message)
    const roomId = source.roomId
    const who = scoped(agent, roomId)
    const { botId } = who
    const issuerId = source.kind === 'bot' ? source.senderSessionId : undefined
    const raw = textOf(message)
    // 私聊转发首行是宿主的路由和回执提示，不能用来推断业务目标。
    let text = source.kind === 'bot' && source.form === 'relay' && source.role === 'request'
      ? raw.slice(raw.indexOf('\n') + 1).trim() : raw
    const origin = { botId, sessionId: agent.id, inputId, messageId: message.id, source: source.kind, roomId, issuerId }
    if (source.resumeAfter !== undefined) {
      if (!single || !diagnostic.only() || !canEnforce(provider) || roomId || !privateOrder(source) ||
          source.resumed !== true || run.fresh !== message.id || run.pending.size !== 1 ||
          run.cards.size || run.binding.size) hold('请核对原会话的中断记录。')
      const receipt = await restartReceipt(agent,undefined,message)
      if (!receipt) hold('原任务或中断记录已变化，请核对原卡。')
      return [{...origin,...receipt,runId:run.id,turn:run.turn}]
    }
    const bind = (card, key) => ({
      ...origin, id:card.id, messageId:message.id, inputId:key, runId:run.id, turn:run.turn, recoveryOf:recoveryRun(rt, agent, run, message, card, key),
    })
    if (source.kind === 'bot' && source.role === 'resume') {
      // 真人任务恢复指令的编号由宿主生成。不能把内部提示再当作独立交办。
      const rows = await store.list(who, { filter: card => card.botId === botId && !card.roomId &&
        !card.issuerId && card.source === 'user' && card.runs.some(row => row.sessionId === agent.id &&
          inputId === 'resume:' + agent.id + ':' + row.turn) })
      if (rows.length && !canEnforce(provider)) hold('接入端尚未通过登记验证。')
      return rows.map(card => {
        const row = card.runs.find(r => r.sessionId === agent.id && inputId === 'resume:' + agent.id + ':' + r.turn)
        return bind(card, row.inputId)
      })
    }
    const groupInput = source.kind === 'bot' && source.role === 'room'
    const refs = Array.isArray(source.boardRefs) ? source.boardRefs : []
    if (groupInput && refs.includes('clarify')) throw new Clarify('请明确这项任务由谁牵头、各自负责什么，或提供要补充的任务编号。')
    if (groupInput && refs.includes('unassigned')) throw new Clarify('[PASS]')
    if (groupInput && !refs.length) return []
    const refMap = new Map()
    for (const ref of refs) {
      const [id, entry] = typeof ref === 'string' ? [ref, {}] : [ref?.id, ref]
      // 同卡可能有多个未读补充。保留所有编号，催办不占用原派单的执行资格。
      if (!refMap.has(id)) refMap.set(id, [])
      refMap.get(id).push(entry)
    }
    let plan = groupInput ? { kind: 'chat' } : decide(text, source)
    const named = !groupInput && taskReference(text.split('\n',1)[0])
    // 补充落盘与首次放行之间可能重启。只认本席已保存的原文和来源，不再依赖旧私聊账本。
    const relay = issuerId && source.role === 'request' && !roomId && !source.senderRoomId && source.form === 'relay'
    const addition = c => relay && c.additions.find(item => item.inputId === inputId)
    const mine = await store.list(who, { ownerId:botId, intake:{ inputId, refMap }, filter: c => c.roomId === roomId &&
      (groupInput ? refMap.has(c.id) : c.inputId === inputId || c.command?.id === inputId
        || c.lastCommand?.inputId === inputId || named === c.id || addition(c)
        || (source.resumed && c.runs.some(r => r.inputId === inputId))) })
    if (source.kind === 'bot' && source.role === 'request' && mine.some(c =>
      (c.inputId === inputId || addition(c) || c.runs.some(r => r.inputId === inputId)) && c.issuerId !== issuerId)) hold('派单身份不符。')
    let follow, cmd
    if (!groupInput) for (const card of mine) {
      if (card.id !== named && card.command?.id !== inputId && card.lastCommand?.inputId !== inputId) continue
      cmd = operation(card, op => (op.inputId ?? op.id) === inputId)
      if (cmd) { follow = card; break }
    }
    if (follow && (cmd.by !== (issuerId ?? 'user') || (issuerId && follow.issuerId !== issuerId))) hold('派单身份不符。')
    if (follow?.command?.id === inputId) follow = await store.complete(follow.id, inputId, { inputId })
    if (cmd?.type === 'remind') {
      reminder(run, follow, waiting)
      return []
    }
    const known = groupInput
      ? mine.filter(c => c.source === 'room' && refMap.has(c.id))
      : follow ? [follow] : mine.filter(c => c.issuerId === issuerId && (c.inputId === inputId ||
        (source.resumed && c.runs.some(r => r.inputId === inputId))))
    if (groupInput && known.some(card => card.isolatedOrder) &&
        (source.form !== 'relay' || source.unifiedBrain || issuerId || source.senderRoomId ||
          principal(agent).roomId !== roomId)) hold('派单身份不符。')
    if (source.kind === 'bot' && source.role === 'request' &&
        (source.resumed || plan.kind === 'assign' || plan.kind === 'append' || known.length) &&
        (boardIsolated(rt,botId) || issuerId && boardIsolated(rt,issuerId))) {
      if (!isolatedRelay(source,issuerId,inputId)) hold('派单身份不符。')
      origin.isolatedOrder = known[0]?.isolatedOrder ?? directScope(origin)
      if (!origin.isolatedOrder || !isolatedOrder(origin)) hold('派单身份不符。')
      if (source.resumed && !known.length && !mine.some(addition)) {
        const original = interruptedOrder(agent,run,message,issuerId,inputId)
        if (!original) hold('无法核对原始派单。')
        const body = textOf(original)
        text = body.slice(body.indexOf('\n') + 1).trim()
        origin.messageId = original.id
        plan = decide(text,original.source)
      }
    }
    if (groupInput && (!roomId || !known.length)) {
      if (refs.length) hold('未找到本群派发记录。')
      return []
    }
    if (single && relay && !follow && !source.resumed && !source.retried && canEnforce(provider) &&
        mine.some(card => card.status === 'done')) {
      const orders = mine.filter(card => card.inputId === inputId || addition(card))
      if (orders.length === 1 && orders[0].status === 'done') {
        const receipt = await checkIn(agent,run,orders[0].id)
        acceptedOrder(agent,run,message,who,await store.get(scoped(agent),receipt.id),receipt,diagnostic)
      }
    }
    function settled(id) {
      // 同一批中仍可能有独立交办，已交付的续接不占用它的执行资格。
      if (!single) {
        run.settledContinuations ??= new Set()
        run.settledContinuations.add(id)
        return []
      }
      throw new Clarify('【任务看板】原任务 ' + id + ' 已提交或结束，请核对原卡。本次续接未重复执行。')
    }
    if (relay && known.length === 1 && known[0].inputId === inputId && known[0].reportDue === 'progress' &&
        potentialContinuation(known[0].title)) {
      const history = await store.get(who,known[0].id)
      if (history?.reminderOf) return settled(history.reminderOf)
    }
    if (!known.length && relay) {
      const saved = mine.filter(addition)
      if (saved.length) {
        const [card] = saved, item = addition(card)
        if (saved.length !== 1 || card.source !== 'bot' || card.sessionId !== agent.id ||
            item.sessionId !== agent.id || item.text !== text) hold('无法核对原始补充消息。')
        if (!isOpen(card) || card.status === 'review') throw new Clarify('原任务已提交或结束，无需再次执行。')
        known.push(card)
      }
    }
    if (!known.length && plan.laterCondition && source.kind === 'user' && !roomId && !issuerId &&
        single && diagnostic.only() && run.fresh === message.id && source.rpcId && !source.resumed &&
        !source.deferred && !source.retried && message.content.length === 1 && !rt.taskOwners?.has(agent.id) &&
        rt.chatOf(botId) === agent.id && !boardIsolated(rt,botId)) {
      // 时间限制只允许关联紧邻的本人交办。不能按标题、最后活跃时间或唯一未结卡猜目标。
      const entries = agent.session.snapshotEvents?.()
      const current = entries?.findLastIndex(e => e.type === 'user/message' && e.data?.id === message.id)
      let original
      for (let i = current - 1; i >= 0; i--) {
        const e = entries[i]
        if (e.type !== 'user/message' || !['user','user-question-reply'].includes(e.data?.source?.kind)) continue
        if (e.data.source.kind === 'user' && !e.data.source.roomId && e.data.source.rpcId) original = e.data
        break
      }
      if (original && original.id !== message.id && inputOf(original) !== inputId) {
        const targets = await store.list(who,{ ownerId:botId, limit:2, filter:c=>c.reviewFirst &&
          !c.roomId && c.source === 'user' && !c.issuerId && c.sessionId === agent.id &&
          c.messageId===original.id && c.inputId===inputOf(original) })
        if (targets.length) {
          const [target] = targets
          if (targets.length !== 1 || target.control || target.command || target.proposal || target.blockage ||
              target.additions.length || target.deliveries.length || target.steps[1]?.done ||
              !['doing','ready'].includes(target.status)) throw new Clarify('上一项任务状态已变化，请确认需要增加时间限制的卡号。')
          if (!canEnforce(provider)) hold('接入端尚未通过登记验证。')
          const linked = await store.extend(who,{ ...origin, text, reference:target.id, afterInput:target.inputId })
          if (linked?.id !== target.id) hold('未能核实原始条件。')
          known.push(linked)
        }
      }
    }
    if (!known.length && plan.kind === 'chat') return []
    if (!known.length && plan.kind === 'clarify') throw new Clarify(/[一-鿿]/u.test(text)
      ? '你希望我解释一下现象、调查后给出结论，还是直接修复并验证？请明确期望的交付结果。'
      : 'Would you like an explanation, an investigation with findings, or a fix with verification?')
    if (!known.length && plan.kind === 'assign' && !plan.goals && source.form === 'relay' &&
        source.role === 'request' && !source.resumed && !source.deferred && !source.retried &&
        !source.senderRoomId && !source.work && !source.audience && !source.assignment) {
      const original = await continuing(origin,text,source.senderChatSessionId)
      if (original) {
        if (!canEnforce(provider)) hold('接入端尚未通过登记验证。')
        if (original.status !== 'pending' && original.delivery === 'delivered') await checkIn(agent,run,original.id)
        if (!isOpen(original) || original.status === 'review') {
          return settled(original.id)
        }
        if (original.control || original.command || original.status === 'paused' || original.proposal) {
          throw new Clarify('【任务看板】请先核对原任务 ' + original.id + ' 的当前状态。本次续接未执行。')
        }
        const same = await store.extend(who,{...origin,text,reference:original.id,continuing:original.inputId,
          supplement:supplementTarget(text)})
        if (same?.id !== original.id) hold('无法确认原任务编号，请核对后继续。')
        known.push(same)
      }
    }
    if (!known.length && plan.continuation) {
      // 继续是对当前对话的操作，不是新的交办。先定位中断轮次，再看卡片。
      // 其它未结卡的多少、分数和更新时间都不能决定这条消息接到哪里。
      const stopped = (reason = '上轮记录无法与本次会话安全匹配。可回复中断前的原消息接续，其他任务没有重跑。') => { throw new Clarify(reason) }
      if (!canResumeSeat(rt.botOf(botId))) stopped('当前席位已冻结或停用，原有进度已保留。')
      if (!single || !diagnostic.only(true) || run.cards.size || run.lastInput !== message.id || message.content.length !== 1 ||
          source.resumed || source.retried || source.deferred || !source.rpcId || source.roomId ||
          rt.chatOf(botId) !== agent.id || rt.taskOwners?.has(agent.id) || boardIsolated(rt,botId)) stopped()
      const snapshot = agent.session.snapshotEvents?.()
      const log = Array.isArray(snapshot) ? snapshot : []
      const { end, exit, previous, direct, retry, failed, reason } = continuationPoint(log,run.turn)
      if (reason) stopped(reason)
      const referred = new Set()
      const rows = await store.list(who, { ownerId:botId, limit:2, filter:card => {
        if (card.roomId || card.sessionId !== agent.id) return false
        const last = card.runs.at(-1), row = last?.recovery ?? last
        if (!exit) return card.source === 'user' && !card.issuerId && last?.sessionId === agent.id &&
          Number.isSafeInteger(row.turn) && row.turn + 1 === run.turn && row.checkedAt != null
        if (card.source === 'bot') return (card.status === 'blocked' || card.status === 'doing') &&
          (!direct || retry) && previousPeer(agent,run,card,log,end,referred)
        return direct && card.source === 'user' && !card.issuerId && last?.sessionId === agent.id &&
          row.turn === exit.turn && row.messageId === previous.id && last.inputId === inputOf(previous)
      } })
      if (!rows.length && direct && !retry && decide(textOf(previous),previous.source).kind === 'chat') return []
      if (!rows.length && failed && previous?.source && !previous.source.roomId &&
          (previous.source.kind === 'schedule' || previous.source.kind === 'bot' && previous.source.role === 'reply')) {
        // 定时运行和同事回执本身不建卡。交还原会话处理，不借其他卡的身份继续。
        run.followUp = '[task_board] Resume only the interrupted session context. Check existing results. Do not create a new schedule, disclose private content or repeat completed actions.\n'
        return []
      }
      if (!rows.length && !exit) {
        const history = await store.list(who,{ownerId:botId,compact:true,limit:1,
          filter:c=>!c.roomId && c.sessionId===agent.id})
        if (!history.length) return []
      }
      const [card] = rows
      if (rows.length > 1) stopped('上一轮关联多项工作，请回复要继续的那条原消息。')
      if (!card) stopped()
      if (referred.has(card.id)) stopped(referredHold)
      if (card.status === 'review' || card.status === 'done') stopped('上一项已经提交或验收，未重复执行。')
      if (card.control || card.command || ['paused','cancelled','ended'].includes(card.status)) {
        stopped('上一项已暂停、终止或有待处理的控制操作，保留原进度。')
      }
      if (card.blockage || card.waiver) stopped('原任务仍有等待条件或已被替换，没有自动解除。')
      if (card.proposal || !['ready','doing','blocked'].includes(card.status) || card.links.length ||
          card.delivery !== 'delivered' || !Number.isSafeInteger(card.registeredAt)) stopped()
      if (!canEnforce(provider)) hold('接入端尚未通过登记验证。')
      const receipt = await checkIn(agent,run,card.id)
      const current = store.controlState(card.id)
      if (current?.type || current?.status !== card.status || receipt.status !== card.status ||
          rt.chatOf(botId) !== agent.id || rt.state.canceledDirectReplies?.[card.inputId]) stopped()
      run.cards.add(card.id)
      run.followUp = '[task_board] Continue exactly the prior work on '+card.id+
        '. Use get to verify saved steps, external state and current authorization. Only use resume if blocked and the condition has cleared. Continue unfinished work without re-registering, repeating writes, disclosing peer content or changing the issuer. Keep delivery on the original card.\n'
      return []
    }
    if (!known.length && plan.kind === 'append') {
      const ref = plan.reference ?? taskReference(requestText(text))?.toLowerCase()
      const card = await store.extend(who, { ...origin, reference: ref, text })
      if (card?.id) known.push(card)
      else if (ref) hold('请明确补充要求对应的任务编号。')
      else if (card?.ambiguous) throw new Clarify('这条补充可能对应多项任务。请在补充里注明要修改的那张卡，其他任务保持原样。')
      else if (!plan.deliverable) throw new Clarify('当前会话没有能对应这条补充的任务。请把原要求和补充内容一起发来。')
    }
    if (!known.length) known.push(...await store.offer((plan.goals ?? [plan]).map(goal => ({
      ...origin, title:goal.title, steps:goal.steps, goalKey:goal.goalKey, reviewFirst:goal.reviewFirst,
      // 旧队列首次在收件端补卡时，保留原请求的投递期限。任务截止日另行设置。
      expiresAt: source.kind === 'bot' && source.role === 'request' && !roomId &&
        !source.resumed && !source.deferred ? source.expiresAt : undefined,
    }))))
    if (!canEnforce(provider)) {
      await store.delivery(known.map(card => card.id), 'unsupported', { reason:'接入端尚未通过登记验证' })
      hold('接入端尚未通过登记验证。')
    }
    if (single && relay && !source.resumed && !source.retried && known.length === 1 &&
        follow?.status === 'done' && cmd?.type === 'rework' && follow.lastCommand?.inputId === inputId) {
      const receipt = await checkIn(agent,run,follow.id)
      const current = await store.get(scoped(agent),follow.id)
      if (current?.lastCommand?.inputId === inputId && follow.deliveries.at(-1)?.id === current.deliveries.at(-1)?.id) {
        acceptedOrder(agent,run,message,who,current,receipt,diagnostic)
      }
    }
    if (single && known.length === 1 && source.resumed) {
      const [card] = known
      await settledRecovery(agent,run,message,who,card,diagnostic)
      if (!roomId && !source.senderRoomId && source.role === 'request' && card.status === 'review' &&
          card.source === 'bot' && card.inputId === inputId && card.issuerId === issuerId) diagnostic.submitted = card.id
    }
    const batch = []
    for (let card of known) {
      const actions = groupInput && refMap.get(card.id).filter(entry => !entry.remind)
      if (groupInput && !actions.length) {
        reminder(run, card, waiting)
        continue
      }
      if (!isOpen(card)) hold('任务已结束，未重复执行。')
      const inputs = groupInput ? new Set(actions.map(entry => entry.inputId ?? card.inputId)) : new Set([origin.inputId])
      if (card.status === 'pending' && !inputs.has(card.inputId)) {
        waiting.add(card.id)
        continue
      }
      if (card.status === 'pending') {
        await store.delivery(card.id, 'delivered', origin)
        await checkIn(agent,run,card.id,roomId)
        const tool = toolOf(agent)
        const steps = card.steps.length ? card.steps.map(step => step.text)
          : groupInput ? [] : plan.goals?.find(g => g.goalKey === card.goalKey)?.steps ?? plan.steps ?? []
        const raw = await tool.execute({ action: 'register', id: card.id, steps },
          { agent, [internal]: origin })
        const receipt = JSON.parse(raw)
        if (receipt.id !== card.id || receipt.status !== 'ready') hold('未收到持久化登记收据。')
      }
      if (inputs.delete(card.inputId)) batch.push(bind(card, card.inputId))
      for (const id of inputs) batch.push(bind(card, id))
    }
    return batch
  }

  // 本席已经在准入时读取并登记。只在首次、单一的私聊书面交付且无其他约束时缩短提示。
  function simpleResponse(card, input) {
    return card?.status === 'doing' && card.source === 'user' && !card.roomId && !card.issuerId &&
      input?.source?.kind === 'user' && input.id === card.messageId && !input.source.resumed &&
      !card.criteria && !card.additions.length && !card.steps.length && !card.dependencies.length &&
      !card.links.length && !card.control && !card.command && !card.proposal &&
      card.runs.length === 1 && !card.deliveries.length && !card.parentId && !card.runs[0].recovery &&
      /^(?:可以|好的?|行|嗯)?[，, ]*(?:请)?(?:把|将)[^。；;，,！？?!\n]{0,70}(?:清单|建议|结论|报告|明细|结果|方案|摘要|进度|问题)(?:发给我|发我|列出来|告诉我|给我)[。！! ]*$/u.test(card.title)
  }
  // 只在本次请求仍带同一读卡结果时省略重复读卡指引。切段、压缩或内容变化立即回到完整说明。
  function visibleRead(run, agent, messages) {
    const read = run.cardRead
    if (!read || !messages || run.focus !== read.id || read.provider !== run.provider || read.version !== store.sequence() ||
        run.cards.size !== 1 || !run.cards.has(read.id) || run.binding.get(read.id)?.messageId !== run.fresh ||
        generations.get(agent.session) !== run.id || agent !== run.agent) return
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 12); i--) {
      const msg = messages[i]
      if (msg.role === 'user') break
      if (msg.role !== 'tool' || msg.toolCallId !== read.call) continue
      if (msg.source?.kind !== 'tool' || msg.source.callId !== read.call || msg.isError !== false ||
          msg.content?.length !== 1 || msg.content[0]?.type !== 'text') return
      const text = msg.content[0].text
      if (typeof text === 'string' && text.length === read.length &&
          createHash('sha256').update(text).digest('hex') === read.digest) return read.id
      return
    }
  }
  function context(run,agent,first,messages) {
    let notice = (run?.followUp ?? '') + reportNotice(run,agent) + (run?.notice ?? '')
    if (run?.reviewFirst) notice += '[task_board] 先审核。仅在核实通过后用 step(index:0,reviewPassed:true,outcome) 记录，再核对执行条件。未通过不运行后续步骤。\n'
    if (run?.timing) notice += '[task_board] 已将用户补充的等待条件放在第 2 步。先用 get 核对后用 block 记录原 releaseWhen、复核时间与等待范围，不得因时间到自动开始。\n'
    if (run?.settledContinuations?.size) notice += '[task_board] Do not repeat the continuation for ' +
      [...run.settledContinuations].join(', ') + '. Already submitted or closed. Handle other assigned tasks only.\n'
    // 只在接单席原本就要收到消息时带上暂停或取消请求。卡片状态变化后旧编号立即失效。
    const waiting = []
    for (const id of new Set([...(run?.controls ?? []), ...(run?.cards ?? [])])) {
      const control = store.controlState(id)
      if (control?.type) waiting.push([id, control.type, control.controlId].join(' '))
    }
    if (waiting.length) notice += '[task_board checkpoint] ' + waiting.slice(0,12).join('; ')
      + '. Save progress and confirm via task_board checkpoint(id,controlId,reason) only once the named work is safely stopped. Leave all other tasks and queues alone. Use list for more.\n'
    if (!run?.cards.size) return notice
    notice += orderNotice(run,agent)
    const pending = run.pendingDelivery
    if (!notice && pending && rt.selfOf(agent.id) === pending.botId && !boardIsolated(rt,pending.botId) &&
        (!pending.roomId || rt.roomOf(pending.roomId)?.members?.includes(pending.botId)) &&
        pending.provider === run.provider && pending.version === store.sequence() &&
        run.cards.size === 1 && run.cards.has(pending.id) && run.agent === agent &&
        run.binding.get(pending.id)?.messageId === run.fresh && generations.get(agent.session) === run.id) {
      const item = conclusions.get(keyOf(principal(agent),agent.id))?.get(pending.id)
      if (item?.proposal?.id === pending.ref && item.recipient === run.recipient && !item.recipient?.changed &&
          canUseReply(run,agent,pending)) {
        return '[task_board] ' + pending.id + ' already awaits this reply. Do not resubmit or rerun. ' +
          'Verify the pending summary via get(id) if needed. Include it verbatim only in the matching final answer.'
      }
    }
    const current = !notice && visibleRead(run,agent,messages)
    if (current) return '[task_board] Read ' + current + '. Use this id. Rate importance/urgency 0-100 with first update. ' +
      'Plan missing steps. Track step(id,index,outcome) from 0 or progress(id,outcome). Follow nextTask.id after safe steps. ' +
      'If stuck block(id,reason). Resume only when cleared (external: verified outcome, user/approval: user release). Before claiming completion submit(id,summary,evidence) per submitRule, directly for one result without steps. ' +
      'Proof array of workspace file:<path>, https URL or message:<id> of your own final reply here. ["message:next"] needs exact summary. ' + reportLimits +
      'Do not mix tasks or repeat work.'
    if (first && !notice && run.cards.size === 1 && run.cards.has(first)) {
      return '[DS Bot task_board] Already read and registered ' + first + '. No checklist or extra criteria. ' +
        'Single reply: submit(id, summary, evidence) with ["message:next"], importance and urgency (0-100). Start reply with exact summary. No extra get, plan or step needed. ' +
        'Multiple steps or changed scope: get(id), plan and track progress. Stuck: block(id,reason). ' +
        reportLimits + 'Verified user work: complete:true. Peer work: issuer accepts.'
    }
    // 每张卡给出可直接调用的真实参数，避免执行席把控制编号当作卡号，或只在聊天里提交。
    const selected = run.focus && run.cards.has(run.focus) ? [run.focus,...[...run.cards].filter(id => id !== run.focus)] : [...run.cards]
    const reads = selected.map(id => JSON.stringify({ action:'get', id }))
    return notice + '[DS Bot task_board] Registered. If hidden use tool_search. Check criteria and additions: ' +
      reads.join(', ') + '. Add scope:"work" for compact details. Keep each id. ' +
      'Rate 0-100: ' + (selected.length > 1
        ? 'score(id,importance,urgency) before selecting. '
        : 'include importance and urgency in first plan/step/progress/block/submit. ') +
      'After saving a step follow nextTask.id or nextTask(). Multi-step: plan(id,steps) if missing, then step(id, index, outcome) per item from 0. ' +
      'Off-list: progress(id,outcome). Blocked: block(id, reason), then resume(id) only when cleared (external: verified outcome, user/approval: user release). ' +
      'Before claiming completion submit(id, summary, evidence), directly for one result. Proof array of workspace file:<path>, https URL or message:<id> of your own final reply here. ' +
      'Only for this reply and task: ["message:next"] and repeat exact summary. ' + reportLimits +
      'Verified user work: complete:true. Peer work: original issuer accepts. Never mix replies or redo finished work.'
  }
  // 回执本身不建卡。只根据本轮实际入场的私聊回执，在原派单方这次已有的请求里给出读卡入口。
  function privateReply(message) {
    const src = message?.source
    if (src?.kind !== 'bot' || src.form !== 'relay' || src.role !== 'reply' ||
        src.roomId !== undefined || src.senderRoomId !== undefined || src.audience !== undefined ||
        src.resumed || src.retried || src.deferred || src.abandoned || src.work || src.workAlert ||
        src.exchangeId === src.replyTo || ![message.id,src.exchangeId,src.replyTo,src.senderSessionId]
          .every(value => typeof value === 'string' && value.length > 0 && value.length <= 512)) return
    return { id:message.id, sender:src.senderSessionId, session:src.senderChatSessionId,
      exchange:src.exchangeId, input:src.replyTo }
  }
  // 原派单方的单向通知可能在交付前排队、交付后才入场。只提示已发生的提交，不消费通知。
  function noticeHint(run,agent,last) {
    const s = last?.source
    if (!run.queuedNotice || !Number.isSafeInteger(run.turn) || run.fresh !== last?.id ||
        run.cards.size || run.pending.size || run.consumed.size || run.dispatch || run.binding.size ||
        !canEnforce(run.provider) || runs.get(agent.id) !== run || generations.get(agent.session) !== run.id ||
        rt.taskOwners?.has(agent.id) || rt.groupOwners?.has(agent.id) || rt.pastOwners?.has(agent.id) ||
        last.role !== 'user' || s?.kind !== 'bot' || s.role !== 'reply' || s.form !== 'relay' ||
        s.peerNotice !== true || !s.exchangeId || s.replyTo || s.parentExchangeId || s.work || s.workAlert ||
        s.roomId || s.senderRoomId || s.audience || s.abandoned || s.resumed || s.retried || s.deferred ||
        last.content?.length !== 1 || last.content[0].type !== 'text') return ''
    const issuer = s.senderSessionId, who = principal(agent)
    const text = last.content[0].text
    if (!issuer || !rt.botOf(issuer) || issuer === who.botId || who.roomId ||
        rt.chatOf(who.botId) !== agent.id || !s.senderPart || rt.chatOf(issuer) !== s.senderPart ||
        s.senderChatSessionId && s.senderChatSessionId !== s.senderPart ||
        boardIsolated(rt,issuer) || boardIsolated(rt,who.botId) ||
        typeof text !== 'string' || text.indexOf('\n') < 1) return ''
    const body = text.slice(text.indexOf('\n') + 1)
    const id = taskReference(body)
    if (!id || rt.state.canceledDirectReplies?.[s.exchangeId]) return ''
    const note = rt.exchangeOf?.(s.exchangeId,issuer,who.botId)
    if (note?.peerNotice !== true || note.role !== 'reply' || note.from !== issuer || note.to !== who.botId ||
        note.roomId || note.replyTo || note.audience || note.text !== body) return ''
    const status = store.deliveryAfterNotice(who,agent.id,issuer,id,note.time,run.queuedNotice)
    if (!status) return ''
    run.queuedNotice = undefined
    return '[task_board] ' + id + ' 在通知排队后已提交' + (status === 'done' ? '并已验收' : '') +
      '。勿重复执行或提交。若有新要求，先用 get 核对原卡。\n'
  }
  function reviewContext(run,agent,last) {
    const receipt = run.reply
    if (!receipt || !canEnforce(run.provider) || rt.taskOwners?.has(agent.id) ||
        runs.get(agent.id) !== run || generations.get(agent.session) !== run.id) return ''
    const peer = privateReply(last)
    if (!peer || receipt.id !== peer.id || receipt.exchange !== peer.exchange || receipt.input !== peer.input ||
        receipt.sender !== peer.sender || receipt.session !== peer.session || rt.state.canceledDirectReplies?.[peer.input]) return ''
    const who = principal(agent)
    if (who.roomId || rt.chatOf(who.botId) !== agent.id || !rt.botOf(peer.sender)) return ''
    const session = rt.chatOf(peer.sender)
    if (peer.session !== undefined && peer.session !== session) return ''
    const id = store.reviewForReply(who,peer.sender,session,peer.input,receipt.at)
    if (!id) return ''
    return '[task_board issuer review] This reply links to your assignment. Use task_board ' +
      JSON.stringify({ action:'get', id }) + ' to check criteria and evidence. Receipt alone is not approval. ' +
      'Only decide after verification, using the deliveryId from get. Leave pending if uncertain.\n'
  }
  // 旧派单的回复可能早于交付，或根本没有回传。只在本席自然收到新的私聊任务时轮换提醒。
  // 不参与接单拦截，不派生消息或模型回合。提示只带原卡号，与本次交付及关联回执分开。
  function reviewBacklog(run,agent,last) {
    if (!run?.binding.size || run.reviewHint || !run.fresh || run.fresh !== last?.id ||
        !canEnforce(run.provider) || runs.get(agent.id) !== run || generations.get(agent.session) !== run.id ||
        rt.taskOwners?.has(agent.id) || last.source?.roomId || last.source?.senderRoomId ||
        last.source?.resumed || last.source?.deferred || last.source?.retried || last.source?.abandoned ||
        !(last.source?.kind === 'user' || (last.source?.kind === 'bot' && last.source.role === 'request'))) return ''
    const who = principal(agent)
    if (who.roomId || rt.chatOf(who.botId) !== agent.id ||
        ![...run.binding.values()].some(v => !v.roomId && v.messageId === last.id)) return ''
    run.reviewHint = true
    // 每个派单席共用冷却时间。超过一天的积压仅提示查询入口，不把旧卡内容或编号带进无关上下文。
    const at = Date.now(), prior = nextReview.get(who.botId)
    if (prior && prior.until > at && prior.session === agent.id) return ''
    let older = false
    const page = store.reviewPage(who,at,prior?.after,(owner,session,card) => {
      if (rt.chatOf(owner) !== session || run.cards.has(card.id) || rt.state.canceledDirectReplies?.[card.inputId]) return false
      if (card.deliveries.at(-1).at > at - 24 * 3600000) return true
      older = true
      return false
    })
    if (!page && !older) return ''
    nextReview.delete(who.botId)
    if (nextReview.size >= 512) nextReview.delete(nextReview.keys().next().value)
    nextReview.set(who.botId,{ after:page?.after ?? prior?.after, session:agent.id, until:at + 6 * 3600000 })
    return '[task_board issuer backlog] Prioritize the current task. ' +
      (page ? 'Separate assignments you issued: ' + page.ids.join(', ') + '. ' : '') +
      'Pending decisions remain searchable with task_board list(scope:"reviews"). ' +
      'Only if safe in this turn, use task_board get(id) to verify the specific assignment, criteria and latest evidence. ' +
      'Use accept(id,deliveryId) only after independent verification of that exact delivery. Never infer approval from a receipt, age or a similar task. ' +
      'If uncertain leave it open. Do not send messages, rerun work or mention these cards in unrelated replies.\n'
  }
  // 仅利用本次送给原席的私聊上下文，不回扫会话、不写旧卡、不增加唤醒。
  async function earlierOrders(run, agent, who, messages, last, signal) {
    const key = 'handoff:' + who.botId
    const direct = m => m?.role === 'user' && m.source?.kind === 'user' && m.source.rpcId &&
      !m.source.roomId && !m.source.senderRoomId && !m.source.handoff && !m.source.workAlert &&
      !m.source.resumed && !m.source.deferred && !m.source.retried && !m.source.abandoned
    // 派单席可能连续处理交付回执。只有本轮已核对原派单与交付的私聊回复才可提示。
    const assignment = direct(last) && [...run.binding.values()].some(v => !v.roomId && v.messageId === last.id)
    const reviewing = () => run.reply && !run.cards.size && !run.consumed.size && !run.pending.size &&
      reviewContext(run,agent,last)
    const eligible = () => !signal?.aborted && !notified.has(key) && !who.roomId && !boardIsolated(rt,who.botId) &&
      rt.chatOf(who.botId) === agent.id && rt.selfOf(agent.id) === who.botId &&
      !rt.taskOwners?.has(agent.id) && !rt.groupOwners?.has(agent.id) && !rt.pastOwners?.has(agent.id) &&
      runs.get(agent.id) === run && generations.get(agent.session) === run.id && run.fresh === last.id &&
      (assignment || reviewing())
    if (!eligible()) return ''
    const found = new Map()
    let count = 0
    const end = messages.lastIndexOf(last)
    for (let i = end - 1; i >= Math.max(0,end - 512) && count < 16; i--) {
      const m = messages[i]
      if (!direct(m)) continue
      count++
      if (m.id === last.id || typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(m.id) ||
          run.consumed.has(m.id) || !Array.isArray(m.content) || m.content.length > 32) continue
      const text = textOf(m)
      if (text.length <= 1200 && priorHandoff(text,m.source)) found.set(m.source.rpcId,m.id)
    }
    if (!found.size) return ''
    const used = await store.linked(who)
    if (!eligible()) return ''
    const ids = new Set()
    for (const [rpc,id] of found) {
      if (!used.has('assignment:' + rpc) && !used.has('assignment:' + id) && !rt.state.canceledDirectReplies?.[rpc]) ids.add(id)
      if (ids.size === 3) break
    }
    if (!ids.size) return ''
    if (notified.size >= 512) notified.delete(notified.keys().next().value)
    notified.add(key)
    return '[task_board prior handoff] Earlier user message ids: ' + [...ids].join(', ') +
      '. After handling the current task or review, check the original context privately. Only for a distinct, confirmed still-open task without a card, use task_board backfill (confirmed=true, record_kind=message, record_id=original message id). Skip finished, superseded, cancelled or uncertain work. Do not repeat work, share these details, send or wake anyone.\n'
  }
  // 仅随本人的正常输入提示一次查询入口，不把旧任务写进新对话，不单独唤醒。
  function completionHint(run,agent,last) {
    const src = last?.source
    if (run.completionHint || !run.fresh || run.fresh !== last?.id || last.role !== 'user' ||
        src?.kind !== 'user' || !src.rpcId || src.resumed || src.retried || src.deferred || src.abandoned ||
        src.senderRoomId || src.handoff || src.workAlert || !canEnforce(run.provider) ||
        rt.taskOwners?.has(agent.id) || runs.get(agent.id) !== run || generations.get(agent.session) !== run.id) return ''
    const who = principal(agent)
    if (who.roomId !== src.roomId || (!who.roomId && rt.chatOf(who.botId) !== agent.id)) return ''
    const key = JSON.stringify(['completions',who.botId,who.roomId])
    const at = Date.now()
    if ((nextReview.get(key)?.until ?? 0) > at || !store.hasCompletions(who)) return ''
    run.completionHint = true
    if (nextReview.size >= 512) nextReview.delete(nextReview.keys().next().value)
    nextReview.set(key,{ until:at + 6 * 3600000 })
    return '[task_board] After the current request, privately check list(scope:"completions") and get(id). ' +
      'Only if verified, use complete(id,deliveryId) for your finished user orders. ' +
      'Keep uncertain work open. Do not resend, rerun or quote unrelated results.\n'
  }
  function allowed(run, provider, agent, last, first, messages) {
    run.unsupported = run.cards.size > 0 && !canEnforce(provider)
    if (run.unsupported) hold('接入端尚未通过登记验证。')
    const reason = barrier(run)
    if (reason) hold(reason)
    if(run.dispatch) return driveNotice(run)
    let backlog = ''
    try { backlog = reviewBacklog(run,agent,last) } catch (e) { warn('review:' + agent.id,rt.selfOf(agent.id),e) }
    try { backlog += completionHint(run, agent, last) } catch (e) { warn('completions:' + agent.id,rt.selfOf(agent.id),e) }
    return reviewContext(run,agent,last) + context(run,agent,first,messages) + backlog
  }
  async function beforeModel(agent, options) {
    const id = options.sessionId
    if (!rt.isBotSession?.(id) || !rt.selfOf?.(id)) return ''
    if (!agent || agent.id !== id || agent.session?.id !== id) hold('无法核实当前接单 Bot。')
    const run = runs.get(id) ?? newRun(id,undefined,agent.session)
    run.provider = options.provider
    const task = rt.taskOwners?.get(id)
    if (task && !run.boundTask) {
      const who = principal(agent)
      const owners = await store.list(who, { compact: true, filter: card => card.botId === task.botId && card.roomId === task.roomId
        && card.links.some(ref => ref.kind === 'background' && ref.id === task.taskId) })
      if (owners.length > 1) hold('后台任务对应多张卡，请核对。')
      if (owners.length && owners[0].status !== 'pending') run.cards.add(owners[0].id)
      run.boundTask = true
    }
    const messages = options.messages ?? []
    const ids = options.nativeDelivery?.admittedIds
    const admitted = Array.isArray(ids) && ids.length ? new Set(ids) : undefined
    const last = messages.findLast(m => (!admitted || admitted.has(m.id)) && (m.role === 'assistant' ||
      ['user','bot','schedule','user-question-reply','dsbot-continuation'].includes(m.source?.kind)))
    if (admitted) {
      const found = []
      for (let n = messages.length - 1; n >= 0 && admitted.size; n--) {
        if (admitted.delete(messages[n].id)) found.push(messages[n])
      }
      if (run.soleStop && (admitted.size || found.some(m => m.id !== run.soleStop.id && !boardContext(m.source)))) run.soleStop = null
      for (const item of found.reverse()) track(run, item)
    } else if (!run.pending.size && !run.consumed.size && business(last)) track(run, last)
    const stop = run.soleStop
    const current = stop && Number.isSafeInteger(run.turn) && stopEnvelope(last)
    if (current && current.id === stop.id && current.exchange === stop.exchange && current.sender === stop.sender &&
        current.reply === stop.reply && generations.get(agent.session) === run.id && !task && !run.dispatch &&
        !options.signal?.aborted && !run.pending.size && !run.consumed.size && !run.cards.size && !run.binding.size) {
      const self = rt.selfOf(id)
      const group = rt.groupOwners?.get(id)
      const recipient = group ? rt.roomOf(group.roomId)?.sessions?.[self] === id : rt.chatOf(self) === id
      if (!stop.reply || (recipient && rt.matchesStopReceipt?.(stop.sender,self,stop.reply,stop.exchange,id,STOP_RECEIPT))) {
        run.stopReceipt = true
        return question(stop.reply ? '[PASS]' : STOP_RECEIPT)
      }
    }
    if (last?.source?.kind === 'dsbot-continuation' && last.source.version === 1 &&
        Number.isSafeInteger(last.source.originTurn) && !run.consumed.has(last.id)) {
      const who = principal(agent)
      const rows = await store.list(who, { compact: true, filter: card => card.botId === who.botId &&
        card.runs.some(item => item.sessionId === id && (item.turn === last.source.originTurn || item.recovery?.turn === last.source.originTurn)) })
      const hostBlocked = []
      for (const row of rows) {
        run.cards.add(row.id)
        if (row.status === 'blocked' && !row.control) {
          const full = await store.get(who, row.id, true).catch(() => undefined)
          if (isHostInterruptedBlocked(full)) hostBlocked.push(full)
        }
      }
      if (hostBlocked.length) run.continuationBlocked = hostBlocked
      run.consumed.add(last.id)
    }
    if (!run.pending.size) {
      let prior = ''
      if (canEnforce(options.provider)) {
        if (run.cards.size) {
          const who = principal(agent)
          for (const cardId of run.cards) if (!run.reads.has(cardId)) await checkIn(agent,run,cardId,who.roomId)
        }
        if (run.continuationBlocked?.length && last?.source?.kind === 'dsbot-continuation') {
          prior = continuationBlockedHint(run.continuationBlocked)
        }
        if (run.queuedNotice && !options.signal?.aborted && last?.source?.peerNotice) {
          try { prior = noticeHint(run,agent,last) } catch (e) { warn('notice:' + id,rt.selfOf(id),e) }
        }
        if (last && ['bot','user','user-question-reply'].includes(last.source?.kind)) {
          await checkReports(agent,run,last.source?.roomId).catch(e => warn('closeout:' + id,rt.selfOf(id),e))
          if (run.reply && last.id === run.fresh && last.source.kind === 'bot') {
            try { prior = await earlierOrders(run,agent,principal(agent),messages,last,options.signal) }
            catch (e) { warn('handoff:' + id,rt.selfOf(id),e) }
          }
        }
      }
      return allowed(run, options.provider, agent, last, undefined, messages) + prior
    }
    if (run.preparing) return run.preparing
    run.preparing = (async () => {
      const diagnostic = { signal:options.signal, only:(continuing = false) => !ids?.length ||
        (ids.includes(last?.id) && ids.every(mid => mid === last.id ||
          messages.some(m => m.id === mid && (boardContext(m.source) || continuing && modelNotice(m.source))))) }
      try {
        const batch = []
        const inputs = [...run.pending.values()]
        // 催办可能先于原派单进入同一批次。只有当接单工具已为对应卡写入收据，才放行原派单一次。
        const waiting = new Set()
        const single = inputs.length === 1 && inputs[0].id === last?.id && !options.signal?.aborted
        for (const message of inputs) batch.push(...await receive(agent, run, message, options.provider, waiting, single, diagnostic))
        for (const item of batch) waiting.delete(item.id)
        if (waiting.size) throw new Clarify('原任务尚未登记。已记录操作，等原派单到达后再执行。')
        if (runs.get(id) !== run || options.signal?.aborted) hold('接单轮次已变更。')
        for (const row of batch) row.checkedAt = (await checkIn(agent,run,row.id,row.roomId)).checkedAt
        if (canEnforce(options.provider)) {
          for (const cardId of run.cards) if (!run.reads.has(cardId)) {
            await checkIn(agent,run,cardId,principal(agent).roomId ?? last?.source?.roomId)
          }
        }
        if (runs.get(id) !== run || options.signal?.aborted) hold('接单轮次已变更。')
        const cards = batch.length ? await store.admit(principal(agent), batch) : []
        for (const card of cards) {
          rememberRun(agent,run,card)
          if (card.reviewFirst) run.reviewFirst = true
          if (card.blockage?.needsReviewTime) run.timing = true
          warnings.delete('recovery:' + card.id)
        }
        for (const message of inputs) {
          run.consumed.add(message.id)
          run.pending.delete(message.id)
        }
        let prior = ''
        if (canEnforce(options.provider) && !run.dispatch) {
          const who = principal(agent)
          await checkReports(agent,run,last?.source?.roomId).catch(e => warn('closeout:' + id,who.botId,e))
          const key = JSON.stringify([who.botId, who.roomId])
          if (!rt.taskOwners?.has(id) && (who.roomId || rt.chatOf(who.botId) === id)) {
            const pending = await store.list(who, { compact:true, ownerId:who.botId, filter:card =>
              Boolean(card.control) && card.botId === who.botId && card.roomId === who.roomId })
            run.controls = pending.map(card => card.id)
          }
          if (!notified.has(key)) {
            const rows = await links.backlog(who)
            if (rows.length) run.notice = '[task_board backlog] Check your existing records. Only backfill confirmed, still-open explicit work (confirmed=true, record_kind, record_id, original room_seq or message_id). Link matching cards. Do not restart work.\n'
            if (notified.size >= 512) notified.delete(notified.keys().next().value)
            notified.add(key)
          }
          if (single && !options.signal?.aborted) {
            try { prior = await earlierOrders(run,agent,who,messages,last,options.signal) } catch (e) { warn('handoff:' + id,who.botId,e) }
          }
        }
        warnings.delete(id)
        run.closed = run.pending.size > 0
        if (run.closed || runs.get(id) !== run) hold('接单轮次已变更。')
        const first = single && cards.length === 1 && simpleResponse(cards[0],last) ? cards[0].id : undefined
        // 旧恢复包排队期间，原席可能在别的回合恢复并推进过同一卡。
        // 不吞掉唯一的续办入口。只在这次已核实的恢复入场时附上最新完成项，不回放消息或工具参数。
        const card = single && cards.length === 1 ? cards[0] : undefined
        const binding = card?.runs.at(-1)
        let saved = ''
        if (card?.status === 'doing' && card.source === 'bot' && !card.roomId && !run.dispatch &&
            last.source?.role === 'request' && last.source.resumed === true && !last.source.senderRoomId &&
            card.inputId === last.source.exchangeId && card.issuerId === last.source.senderSessionId &&
            binding?.sessionId === agent.id && binding.recovery?.runId === run.id && binding.recovery.messageId === last.id) {
          const done = card.steps.flatMap((step, index) => step.done ? [index] : [])
          if (done.length) saved = '\n[task_board late recovery] ' + card.id + ' done indexes ' + done.join(',') +
            '. Verify the live card first. Continue only remaining work. Do not replay completed actions or submissions.'
        }
        return allowed(run, options.provider, agent, last, first) + prior + saved
      } catch (error) {
        if (error instanceof Clarify) return question(error.message)
        const reason = String(error?.message ?? error)
        // 已提交卡的续办核对不能覆盖同席的登记错误，也不能被无关问答清除。
        if (diagnostic.submitted && reason === 'A registration receipt is required') {
          warnings.set('recovery:' + diagnostic.submitted, { botId:rt.selfOf(id), at:Date.now(),
            reason:'Recovery could not be verified for a submitted task. Check the original delivery.' })
        } else warnings.set(id, { botId: rt.selfOf(id), at: Date.now(), reason })
        if (reason.startsWith('Task board')) throw error
        hold('登记失败。' + reason)
      } finally { delete run.preparing }
    })()
    return run.preparing
  }
  // 仅将父卡当作本次通知的归属提示。补核须由相同派单双方在同一父卡下唯一定位，
  // 并回查投递原文。无法确认时走原登记路径，不把相似标题当成放行依据。
  async function canNotifyParent(input, notice) {
    const { issuerId, botId, parentId, senderSessionId } = input
    if (!notice || !parentId || !senderSessionId || rt.chatOf(issuerId) !== senderSessionId ||
        boardIsolated(rt,issuerId) || boardIsolated(rt,botId)) return false
    const sid = rt.chatOf(botId)
    if (!sid || !notice.report && !notice.label) return false
    const card = await store.noticeTarget({ ...input, sessionId:sid },notice.label)
    if (!card || rt.chatOf(issuerId) !== senderSessionId || rt.chatOf(botId) !== sid ||
        boardIsolated(rt,issuerId) || boardIsolated(rt,botId)) return false
    if (notice.report) return card === true
    const original = originalRequest({ botId, issuerId, sessionId:sid }, '', card.inputId)
    if (!original?.text.startsWith(card.title)) return false
    const head = /^【([^】\r\n]{1,380})】/u.exec(original.text)?.[1]?.split('｜req=')[0]
    const codes = head?.match(/\b[A-Z][A-Z0-9]{1,15}-[A-Z0-9-]{1,40}\b/gu)
    return codes?.length === 1 && codes[0] === notice.label
  }

  // 只核对两名实际参与者的投递记录。旧标题曾在第 120 个字符处截断，不能靠它匹配编号。
  function originalRequest({ botId, issuerId, sessionId, inputId }, text, namedInput) {
    if (!issuerId || issuerId === botId || !sessionId || rt.chatOf(botId) !== sessionId ||
        !rt.botOf(issuerId) || boardIsolated(rt,issuerId) || boardIsolated(rt,botId)) return
    const delivered = () => (rt.exchangesOf?.(issuerId,botId) ?? [])
      .filter(item => item.from === issuerId && item.to === botId && item.id !== inputId)
    if (namedInput) {
      if (rt.state.canceledDirectReplies?.[namedInput] || rt.state.canceledDirectReplies?.[inputId]) return
      const rows = delivered().filter(item => item.id === namedInput)
      if (rows.length === 1 && rows[0].role === 'request' && typeof rows[0].text === 'string') return rows[0]
      return
    }
    const prior = continuationSource(text, delivered)
    if (prior && !rt.state.canceledDirectReplies?.[prior.id]) return prior
  }
  // 旧记录没有单独保存催办、并案的身份。只信原发送席的一份已投递回执，
  // 并用原请求工具核验接收席、完整正文、优先级、无需回复且没有另派目标。
  function verifiedReminder(card, text, prior, retain) {
    if (!rt.requestIdentity || !rt.state.requests || card.sessionId !== rt.chatOf(card.botId)) return false
    const caller = card.issuerId
    const { key, print } = rt.requestIdentity({ caller, context:'chat', name:'', payload:{
      to:card.botId, message:text, reply_to:'me', when:'now', priority:true, requires_reply:false,
    } })
    let found = 0, valid, first, second
    for (const [name,row] of Object.entries(rt.state.requests)) {
      if (!name.startsWith(key) || name.length === key.length || row?.fingerprint !== print) continue
      if (++found > 1 && !retain) return false
      if (row.outcome !== 'delivered') continue
      if (!first) first = name
      else second ??= name
      if (row.at >= card.createdAt && row.at <= card.registeredAt) valid ??= name
    }
    // 同一正文的两份投递仍然有歧义。不能因另一份先被清理，把旧记录变成唯一证明。
    if (valid && retain) retain(prior, valid, first === valid ? second : first)
    return found === 1 && Boolean(valid)
  }
  let warnedHistory = false
  function previousRequest(card, lookup, retain) {
    const { issuerId, botId, inputId } = card
    if (!potentialContinuation(card.title) || !issuerId || issuerId === botId ||
        !rt.botOf(issuerId) || !rt.botOf(botId) || boardIsolated(rt,issuerId) || boardIsolated(rt,botId)) return
    let rows
    try {
      rows = rt.exchangesOf?.(issuerId,botId)?.filter(r => r.from === issuerId && r.to === botId && r.role === 'request')
    } catch {
      if (!warnedHistory) rt.warn?.('ds-bot: task board: 历史续接未核实，保留独立记录。')
      warnedHistory = true
      if (retain) throw new Error('Task board history unavailable')
      return
    }
    if (!rows && retain) throw new Error('Task board history unavailable')
    if (!rows) return
    const matches = rows.filter(r => r.id === inputId)
    if (matches.length !== 1 || !matches[0].text?.startsWith(card.title) || matches[0].files?.length ||
        rt.state.canceledDirectReplies?.[inputId]) return
    const priorId = supplementTarget(matches[0].text)
    if (priorId) {
      const original = lookup(priorId)
      if (!original || original.issuerId !== issuerId || original.botId !== botId || original.sessionId !== card.sessionId ||
          original.roomId || original.source !== 'bot' || rt.state.canceledDirectReplies?.[original.inputId]) return
      const earlier = rows.filter(item => item.id === original.inputId)
      if (earlier.length !== 1 || !earlier[0].text?.startsWith(original.title)) return
      const prior = { ...earlier[0], supplement:priorId }
      if (verifiedReminder(card,matches[0].text,prior,retain)) return prior
      return
    }
    const prior = continuationSource(matches[0].text, () => rows.filter(item => item.id !== inputId))
    if (!prior || rt.state.canceledDirectReplies?.[prior.id]) return
    if (!prior.queuedReminder) retain?.(prior)
    if (!prior.queuedReminder || verifiedReminder(card,matches[0].text,prior,retain)) return prior
  }
  async function continuing(input, text, senderSessionId) {
    if (input.source !== 'bot' || input.roomId || !input.issuerId || !potentialContinuation(text) ||
        !senderSessionId || senderSessionId !== rt.chatOf(input.issuerId) ||
        rt.taskOwners?.has(senderSessionId) || rt.groupOwners?.has(senderSessionId) ||
        rt.taskOwners?.has(input.sessionId) || rt.groupOwners?.has(input.sessionId)) return
    const target = supplementTarget(text)
    let prior
    try {
      let named
      if (target) {
        if (rt.pastOwners?.has(senderSessionId) || rt.pastOwners?.has(input.sessionId)) return
        named = await store.get({botId:input.botId},target)
        if (!named || named.botId !== input.botId || named.issuerId !== input.issuerId ||
            named.roomId || named.source !== 'bot' || named.sessionId !== input.sessionId) return
      }
      prior = originalRequest(input,text,named?.inputId)
    } catch { throw refused('无法核对原派单，请检查私聊投递记录。') }
    if (!prior) return
    const cards = await store.list({botId:input.botId}, { ownerId:input.botId, limit:2,
      filter:card => !card.roomId && card.source === 'bot' && card.inputId === prior.id &&
        card.issuerId === input.issuerId })
    if (cards.length !== 1) return
    const [card] = cards
    if (target && (rt.chatOf(input.issuerId) !== senderSessionId || rt.chatOf(input.botId) !== input.sessionId ||
        rt.state.canceledDirectReplies?.[prior.id] || rt.state.canceledDirectReplies?.[input.inputId])) return
    if (card.sessionId === input.sessionId && card.goalKey === 'primary' && !card.links.length &&
        (target ? card.id === target : !card.parentId) && prior.text.startsWith(card.title)) return card
  }

  // 传输仍由原通道完成。此处只为目标保留待接单记录，不发重试，不冒充收件人登记。
  async function transmit(input, send) {
    const { source, role, botId, issuerId, sessionId, inputId, criteria } = input
    const sending = api.active.get(inputId)
    if (sending && sending.botId === botId && sending.issuerId === issuerId) return send()
    const isolated = source === 'bot' && (boardIsolated(rt, botId) || issuerId && boardIsolated(rt, issuerId))
    const intent = !isolated && !input.assignment && reviewIntent(input.text)
    if (intent) {
      const key = 'approval:' + sessionId
      const choice = await pinReview(rt, store, input, intent).catch(error => { warn(key, botId, error) })
      const value = await send()
      if (choice && !rejected(value)) await choice().catch(error => warn(key, botId, error))
      return value
    }
    const plan = decide(input.text, { kind: source, role, assignment: input.assignment || isolated && input.parentId })
    if (plan.kind !== 'assign') return send()
    const scope = isolated && role === 'request' && directScope(input)
    if (isolated && (!inputId || !scope || input.senderSessionId && input.senderSessionId !== rt.chatOf(issuerId))) {
      throw refused('Cannot link an assignment across isolated seats')
    }
    if (!botId || !inputId || (issuerId && (!rt.botOf(issuerId) || issuerId === botId))) return send()
    // 先发后接。未成功投递的续接不改原卡，收件端再核实当前状态并记录原文。
    if (!isolated && role === 'request' && !plan.goals && !input.assignment && !input.parentId && potentialContinuation(input.text)) {
      try {
        if (await continuing(input,input.text,input.senderSessionId)) return await send()
      } catch (error) { throw refused(error) }
    }
    const current = runs.get(input.senderSessionId)
    const inferredParentId = input.parentId == null && issuerId && current?.cards.size === 1 ? [...current.cards][0] : undefined
    const owner = rt.taskOwners?.get(sessionId)
    const background = owner && owner.botId === botId && rt.botOf(botId)?.tasks?.find(t =>
      t.id === owner.taskId && t.exchangeId === inputId && t.sessionId === sessionId && !t.roomId)
    const reservation = 'reserve:' + sessionId
    const offers = (plan.goals ?? [plan]).map((goal, i) => ({
      botId, issuerId, sessionId, inputId, source,
      ...(scope ? { isolatedOrder:scope } : { parentId:input.parentId, inferredParentId, criteria }),
      ...(!scope && background && !i ? { links:[{ kind:'background', id:background.id }] } : {}),
      title: !scope && !i && input.title || goal.title, steps:goal.steps, goalKey:goal.goalKey,
      delivery:'sending', messageId:input.messageId, expiresAt:input.expiresAt,
    }))
    let cards
    try {
      cards = await store.offer(offers)
      warnings.delete(reservation)
    } catch (error) {
      // 在入队前失败时清理恢复记录，重启不得绕过登记重放这封派单。
      warn(reservation, botId, '任务尚未登记，未投递。' + String(error?.message ?? error))
      throw refused(error)
    }
    if (cards.some(card => !isOpen(card))) throw refused('Task already stopped or closed')
    const ids = cards.map(card => card.id)
    // 一旦发送已发生，记录故障只能提示。保留传输层的原始结果，不能让上游误判并重发。
    const receipt = async (state, meta) => {
      try { await store.delivery(ids, state, meta) }
      catch (failure) { warn('delivery:' + sessionId, botId, failure) }
    }
    let value
    try {
      if (scope && !isolatedOrder(offers[0])) throw new Error('Invalid issuer')
      value = await send()
    } catch (error) {
      await receipt('failed', { reason: String(error?.message ?? error).slice(0, 500) })
      throw refused(error)
    }
    if (rejected(value)) await receipt('failed', { reason: String(value?.error?.message || '投递被拒绝').slice(0, 500) })
    else await receipt('sent')
    return value
  }
  function withdrawn(botId, inputId) {
    // 先让明确停止、超时等路径记录具体原因，再兜底处理队列单条撤回。
    const after = new Promise(resolve => setImmediate(resolve))
    trackWrite('withdraw:' + inputId, botId, after.then(() => stopped(botId, [inputId], 'Withdrawn before registration')))
  }
  const withdrawals = new Map()
  async function stopped(botId, inputIds, reason) {
    if (!botId || !inputIds.some(Boolean)) return
    // 同轮清扫只合并同一接收席、同一原因。落盘前仍会复核待登记状态。
    const key = JSON.stringify([botId,reason])
    let batch = withdrawals.get(key)
    if (!batch) {
      const ids = new Set()
      const done = Promise.resolve().then(async () => {
        withdrawals.delete(key)
        const cards = await store.list(user, { compact:true, ownerId:botId, filter: c =>
          c.status === 'pending' && (ids.has(c.inputId) || ids.has(c.messageId)) })
        if (cards.length) await store.delivery(cards.map(c => c.id), 'stopped', { reason })
      })
      withdrawals.set(key, batch = { ids, done })
    }
    for (const id of inputIds) if (id) batch.ids.add(id)
    return batch.done
  }
  // 群分工只看该轮未读的原始发言，不用随提示重放的上下文创建卡。
  // 只处理本次群派单生成的卡号。补充、催办和命令引用均为对象，不能据此终止原卡。
  async function stopRoomOffers(roomId, botId, refs, from, to) {
    const ids = [...new Set(refs.filter(value => typeof value === 'string'))]
    if (!ids.length || !roomId || !botId || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to) return
    await store.delivery(ids,'stopped',{ roomStop:{ roomId, botId, from, to }, reason:'群轮次在投递给成员前已停止。' })
  }
  async function roomInputs(room, recipient, lines) {
    const refs = []
    for (const { record, mentioned } of lines) {
      if (record.kind || (!record.botId && record.who !== 'User') || !record.seq) continue
      const targets = mentioned.filter(member => member.id !== record.botId && room.members.includes(member.id))
      if (recipient && !targets.some(m => m.id === recipient)) continue
      const text = record.displayText ?? record.text
      const head = text.split('\n',1)[0]
      const actionRef = / · #[a-f0-9-]{12}(?:\s|$)/u.test(head) && taskReference(head)
      if (actionRef) {
        if (!recipient) continue
        const card = await store.get({ user:true, roomId:room.id }, actionRef)
        if (card?.botId !== recipient) continue
        const cmd = operation(card, op => op.by === (record.botId ?? 'user') &&
          text.trim() === '@' + rt.botOf(recipient).name + ' ' + commandText(card,op))
        if (!cmd) continue
        if (card.command?.id === cmd.id) await store.complete(card.id,cmd.id,{ inputId:cmd.id })
        refs.push({ id: card.id, inputId: cmd.id, remind: cmd.type === 'remind' })
        continue
      }
      const refId = taskReference(requestText(text))
      const assignments = roomAssignments(text, targets, record.botId ? { kind:'bot', role:'room' } : undefined)
      let main
      for (const item of assignments) {
        if (item.kind === 'clarify') {
          if (item.botId === recipient) refs.push(item === assignments[0] ? 'clarify' : 'unassigned')
          continue
        }
        if (item.kind === 'append' && item.botId === recipient) {
          const who = { botId:recipient, roomId:room.id }
          const inputId = 'room:' + room.id + ':' + record.seq
          const card = await store.extend(who, { reference:refId, issuerId:record.botId, text, inputId })
          if (!card?.id) { refs.push('clarify'); continue }
          refs.push({ id:card.id, inputId })
          continue
        }
        if (item.kind !== 'assign') continue
        // 跨隔离的群分工各自成单，按发言记录保留真正的派单方，不能由子项推导出跨区签发权。
        const isolated = boardIsolated(rt,item.botId)
        const parent = !isolated && item.parentBotId && !boardIsolated(rt,item.parentBotId) ? item.parentBotId : undefined
        const card = await store.offer({
          botId: item.botId, issuerId: parent ?? record.botId, source: 'room',
          ...(isolated && record.botId ? { isolatedOrder:room.id } : {}),
          inputId: 'room:' + room.id + ':' + record.seq, roomId: room.id, roomSeq: record.seq,
          goalKey: item.goalKey, steps:item.steps,
          title: item.title.slice(0, 120), parentId: parent ? main : undefined, delivery: 'sent',
        })
        if (!item.parentBotId) main = card.id
        if (item.botId === recipient) refs.push(card.id)
      }
    }
    return refs
  }
  async function attach(sessionId, kind, recordId) {
    const run = runs.get(sessionId)
    if (run?.cards.size !== 1) return
    const [id] = run.cards
    const botId = rt.selfOf(sessionId)
    const roomId = rt.activeRoomOf?.(sessionId)?.roomId ?? rt.groupOwners?.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId
    try {
      await links.link({ botId, roomId }, { id, record_kind:kind, record_id:recordId })
    } catch (error) { warn('link:' + id, botId, error) }
  }
  function roomLine(room, record, mentioned = []) {
    if (record.kind || record.via || (!record.botId && record.who !== 'User')) return
    const key = keyOf({ roomId: room.id, botId: record.botId })
    if (mentioned.length) trackWrite(key, record.botId, roomInputs(room, undefined, [{ record, mentioned }]))
    if (conclusions.has(key)) trackWrite(key, record.botId, conclude(key, record.text, record.seq))
    const intent = reviewIntent(record.text)
    if (intent) trackWrite(key, record.botId,
      pinReview(rt, store, { roomId: room.id, issuerId: record.botId }, intent).then(commit => commit?.()))
  }
  const beforeLocal = options => {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
    return beforeModel(agents?.get?.(options.sessionId), options)
  }
  const change = writing(api.handle)
  rt.board = { store, beforeModel, beforeLocal, warnings, canNotifyParent, hasPendingReviewReply: store.hasPendingReviewReply, isPeerWorkTerminal: store.isPeerWorkTerminal, transmit:writing(transmit), stopped:writing(stopped), withdrawn,
    roomInputs:writing(roomInputs), stopRoomOffers:writing(stopRoomOffers), roomLine, settled, shutdown, sequence, attach:writing(attach),
    reconcileExit:writing(reconcileExit), completedRework, restartReceipt, startDrive, pollDrive:pump.poll,
    ownsRoomContinuation(id,info) {
      const dispatch=runs.get(id)?.dispatch
      const ticket=dispatch?.ticket
      return Boolean(ticket?.roomId && ticket.sessionId===id && ticket.actor===rt.selfOf(id) &&
        ticket.roomId===info.roomId && info.exchangeId==='board-'+ticket.token &&
        routing.session(ticket.actor,ticket.roomId)===id)
    },
    handle: (name, ...args) => ['board-dispatch','board-action'].includes(name)
      ? change(name,...args) : api.handle(name,...args) }
}
