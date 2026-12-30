// 看板沿用已认证的用户通道。所有写操作都从当前身份派生，载荷不能冒充其他 Bot。
import { writesToolCall } from './text.js'
import { boardIsolated, canEnforce } from './board-intake.js'
import { resolveLinks } from './board-links.js'
import { checkEvidenceFile } from './board-files.js'

const USER = Object.freeze({ user: true })
const check = (ok, reason) => { if (!ok) throw new Error(reason) }
const clean = (value, limit) => {
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= limit, '请填写内容，最多 ' + limit + ' 字。')
  return value.trim()
}
const allowed = new Set(['edit','accept','rework','remind','pause','unpause','cancel','waive','release'])
const textOf = value => value?.content?.filter(p => p.type === 'text').map(p => p.text).join('\n').trim()
const failure = { available: false }

export async function message(rt, card, id, original, delivery) {
  const { botId, roomId } = card
  const sessionId = original ? card.sessionId : delivery?.sessionId ?? card.sessionId
  const bot = rt.botOf(botId)
  if (!bot) return failure
  try {
    if (roomId) {
      const room = rt.roomOf(roomId)
      if (!room?.members.includes(botId) || !Number.isSafeInteger(Number(id))) return failure
      const line = await rt.groupLine(roomId, Number(id))
      if (!line || line.seq !== Number(id) || !rt.roomOf(roomId)?.members.includes(botId)) return failure
      if (!original && (line.botId !== botId || writesToolCall(line.text))) return failure
      return { available: true, text: String(line.text || '').slice(0, 16000), seq: line.seq, roomId }
    }
    if (!id || !sessionId || rt.selfOf(sessionId) !== botId || rt.groupOwners?.has(sessionId) || rt.pastOwners?.get(sessionId)?.roomId) return failure
    const query = rt.ctx.get('sessionQuery')
    if (!query?.observeSession) return failure
    const snapshot = await query.observeSession(sessionId, { signal: AbortSignal.timeout(5000) })
    try {
      if (rt.selfOf(sessionId) !== botId || !rt.botOf(botId)) return failure
      const event = snapshot.events.find(e => original
        ? e.type === 'user/message' && e.data?.id === id
        : e.type === 'assistant/message' && (e.data?.message?.id === id || e.data?.id === id))
      if (!event) return failure
      // 消息编号与下一条回复使用相同的结论边界。中断输出和工具调用前言不是已交付的答复。
      if (!original && (event.data.interrupted || event.data.message?.content?.some(part => part.type === 'tool-call'))) return failure
      const entry = original ? event.data : event.data.message
      if (original) {
        const source = entry?.source
        if (source?.roomId || (source?.rpcId || source?.exchangeId || entry.id) !== card.inputId) return failure
        if (card.issuerId && source?.senderSessionId !== card.issuerId) return failure
      }
      const text = textOf(entry)
      if (!original && writesToolCall(text)) return failure
      return text ? { available: true, text: text.slice(0, 16000), sessionId, messageId: id } : failure
    } finally { snapshot[Symbol.dispose]?.() }
  } catch { return failure }
}

// 只读当前会话收件箱。持久化副本可能滞后，排队也不代表已获准恢复。
function recoveryQueued(rt, card) {
  const { botId, issuerId, sessionId, inputId } = card
  if (card.status !== 'blocked' || card.source !== 'bot' || card.roomId || card.command || card.control ||
      !issuerId || !sessionId || !inputId || card.delivery !== 'delivered' || !rt.botOf(issuerId) || !rt.botOf(botId) ||
      rt.chatOf(botId) !== sessionId || rt.selfOf(sessionId) !== botId ||
      rt.taskOwners?.has(sessionId) || rt.groupOwners?.has(sessionId) || rt.pastOwners?.has(sessionId) ||
      rt.state.canceledDirectReplies?.[inputId] || boardIsolated(rt,botId) || boardIsolated(rt,issuerId)) return false
  const run = card.runs.at(-1), block = card.events.findLast(e => e.action === 'block')
  if (run?.sessionId !== sessionId || run.inputId !== inputId || run.recovery || block?.by !== 'host' ||
      block.detail !== card.reason || block.at < run.at ||
      (card.history?.events && card.history.events.end !== card.history.events.total)) return false
  const inbox = rt.ctx?.get?.('agents')?.get?.(sessionId)?.inbox
  if (!inbox) return false
  for (const items of [inbox.nextTurn,inbox.nextStep]) {
    for (const item of items ?? []) {
      const src = item?.source
      if (src?.kind === 'bot' && src.form === 'relay' && src.role === 'request' && src.resumed === true &&
          src.exchangeId === inputId && src.senderSessionId === issuerId && !src.roomId && !src.senderRoomId &&
          !src.audience && !src.work && !src.workAlert && !src.handoff && !src.retried && !src.abandoned &&
          !src.deferred && !src.peerRequest) return true
    }
  }
  return false
}

export function commandText(card, cmd) {
  const prefix = cmd.type === 'rework' ? '请在原任务上返工' : '请更新这项任务的进展'
  // 群收件回合由独立的 exchangeId 表示。附上操作短号，防止同文催办串到后来的另一版。
  const marker = card.roomId ? ' · #' + cmd.id.slice(0, 12) : ''
  return prefix + ' [' + card.id + ']' + marker + (cmd.reason ? '\n' + cmd.reason : '')
}

export function createBoardApi(rt, store, warnings) {
  const busy = new Map()
  const active = new Map()
  // 传输和写回执是两件事。发送成功后的写盘故障不能返回“发送失败”，也不能诱导用户再次派发。
  async function acknowledge(card, write) {
    const key = 'receipt:' + card.id
    try {
      const saved = await write()
      warnings.delete(key)
      return saved
    } catch (error) {
      const reason = '任务 ' + card.id + ' 的投递回执未保存，请核对收件状态。' + String(error?.message ?? error).slice(0, 240)
      warnings.set(key, { botId:card.botId, at:Date.now(), reason })
      rt.warn?.('ds-bot: task board: %s', reason)
      return card
    }
  }
  const ownerScope = body => body.roomId ? { user: true, roomId: String(body.roomId) } : USER
  const matches = (card, body) => !body.botId || card.botId === body.botId || card.issuerId === body.botId
  async function cardOf(body, history) {
    const card = await store.get(ownerScope(body), body.id, history)
    check(card && matches(card, body), '任务不可用。')
    return card
  }
  const route = bot => (bot?.appliedModel || bot?.model || '').split('/')[0]
  async function sendUser(send, input) {
    const result = await send(input)
    if (result?.ok !== true) throw new Error(result?.error?.message || '派发未确认。')
  }
  async function dispatch(body, send) {
    const bot = rt.botOf(body.botId)
    check(bot && body.confirmed === true, '请核对接单 Bot 并确认派发。')
    const title = clean(body.title, 200)
    const criteria = clean(body.criteria, 4000)
    const inputId = clean(body.requestId, 128)
    const sessionId = rt.chatOf(bot.id)
    const key = JSON.stringify([bot.id, title, criteria])
    if (busy.has(inputId)) {
      const prior = busy.get(inputId)
      check(prior.key === key, '请求编号已用于其他交付目标。')
      return prior.result
    }
    const result = (async () => {
      const [prior] = await store.list(USER, { filter: c => c.source === 'user' && c.inputId === inputId })
      if (prior) {
        check(prior.title === title && prior.criteria === criteria && prior.botId === bot.id, '请求编号已用于其他交付目标。')
        return prior
      }
      const ticket = await store.offer({ title, criteria, source: 'user', botId: bot.id, sessionId, inputId, delivery: 'sending' })
      const text = '任务 ' + ticket.id + '\n' + title + '\n\n验收条件\n' + criteria
      active.set(inputId, { botId:bot.id })
      try { await sendUser(send, { sessionId, requestId: inputId, text }) }
      catch (error) {
        await acknowledge(ticket, () => store.delivery(ticket.id, 'failed', { reason: String(error?.message ?? error).slice(0, 500) }))
        throw error
      } finally { active.delete(inputId) }
      return acknowledge(ticket, () => store.delivery(ticket.id, 'sent'))
    })()
    busy.set(inputId, { key, result })
    try { return await result }
    finally { busy.delete(inputId) }
  }
  // 操作编号写盘后才调用现有消息通道。重复点击与崩溃恢复均不会自行重发。
  async function issue(card, send, byBot) {
    const { command: cmd, botId, roomId } = card
    const bot = rt.botOf(botId)
    const text = commandText(card,cmd)
    const target = roomId ? rt.roomOf(roomId) : undefined
    active.set(cmd.id, { botId, issuerId:byBot })
    try {
      check(bot && (!roomId || target?.members.includes(botId)), '负责人或来源群已失效。')
      if (!byBot) {
        await sendUser(send, { sessionId: target?.id ?? rt.chatOf(botId), requestId: cmd.id,
          text: target ? '@' + bot.name + ' ' + text : text })
      } else {
        const issuer = rt.botOf(byBot)
        check(card.issuerId === byBot && issuer && !boardIsolated(rt, botId) && !boardIsolated(rt, byBot), '派单方不可用。')
        if (target) {
          check(target.members.includes(byBot), '群权限已变更。')
          await rt.postToRoom(target, issuer, '@' + bot.name + ' ' + text)
        } else {
          await rt.deliver({ fromId: byBot, toId: botId, role: 'request', peerRequest: true,
            exchangeId: cmd.id, text, steer: false, replyOptional: true, boardCommand: true })
        }
      }
    } catch (error) {
      await acknowledge(card, () => store.complete(card.id, cmd.id, { error: String(error?.message || '派发失败').slice(0, 500) }))
      throw error
    } finally { active.delete(cmd.id) }
    return acknowledge(card, () => store.complete(card.id, cmd.id, { inputId: cmd.id }))
  }
  async function handle(endpoint, body, send) {
    switch (endpoint) {
      case 'board-list': {
        const page = await store.workspace(ownerScope(body), body)
        if (body.countsOnly === true) return page
        const warningsHere = body.roomId ? [] : [...warnings.values()].filter(item => !body.botId || item.botId === body.botId)
        return {
          ...page,
          unsupported: Object.values(rt.state.bots).filter(b => route(b) && !canEnforce(route(b)) && (!body.roomId
            || rt.roomOf(body.roomId)?.members.includes(b.id)) && (!body.botId || body.botId === b.id)).map(b => b.id),
          warnings: warningsHere,
        }
      }
      case 'board-detail': {
        const card = await cardOf(body, body.history)
        const origin = await message(rt, card, card.roomId ? card.roomSeq : card.messageId, true)
        const detail = await resolveLinks(rt, card)
        if (recoveryQueued(rt, detail)) detail.recoveryQueued = true
        return { card: detail, origin }
      }
      case 'board-evidence': {
        const card = await cardOf(body)
        if (body.kind === 'file') {
          const ref = clean(body.ref, 2048)
          const delivery = card.deliveries.find(row => row.id === body.deliveryId && row.evidence.includes('file:' + ref))
          check(delivery, '未找到交付证据。')
          return checkEvidenceFile(rt, card, delivery, ref)
        }
        const ref = clean(body.ref, 512)
        const delivery = card.deliveries.find(row => row.evidence.includes('message:' + ref) && (!body.deliveryId || row.id === body.deliveryId))
        check(delivery, '未找到交付证据。')
        return message(rt, card, ref, false, delivery)
      }
      case 'board-dispatch': return dispatch(body, send)
      case 'board-action': {
        check(allowed.has(body.action), '看板操作不允许。')
        if (body.action !== 'edit') check(body.confirmed === true, '请确认本次操作。')
        await cardOf(body)
        const card = await store.act(USER, body)
        return ['rework','remind'].includes(body.action) ? issue(card, send) : card
      }
      default: throw new Error('未知任务操作。')
    }
  }
  return { handle, issue, active, message: (card, id) => message(rt, card, id, false) }
}
