// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// 显式取消已让出执行权的推理时，只向原派单方结算。取消没有撤销已经发生的外部动作。
import { threadCurrentOfPart } from './threads.js'
const cancellation = 'The recipient stopped this request before a final answer. Earlier actions, if any, may already have happened. Do not repeat the original work automatically.'
const receiptId = id => 'dsbot-canceled-' + id
export const isCanceledDirectReceipt = source => source?.kind === 'bot' && source.role === 'reply'
  && typeof source.replyTo === 'string' && source.exchangeId === receiptId(source.replyTo)
const privateRequest = info => info?.kind === 'bot' && info.role === 'request' && info.audience !== 'user'
  && typeof info.exchangeId === 'string' && typeof info.senderSessionId === 'string'

export function canceledSources(message, sessionId) {
  const s = message?.source
  if (s?.kind !== 'dsbot-continuation' || s.version !== 1 || s.sessionId !== sessionId
    || s.directRequest?.state !== 'cancelled' || s.directRequest.sessionId !== sessionId
    || !Number.isSafeInteger(s.originTurn) || s.originTurn !== s.directRequest.originTurn) return []
  const routing = s.routing
  return [routing?.info, ...(routing?.joined ?? []).map(item => item?.info), ...(routing?.later ?? []).map(item => item?.info)].filter(privateRequest)
}

export function installCanceledDirectWorks(rt) {
  const active = new Map()
  let readHistory
  const writable = () => rt.readOnly?.() === undefined
  const targetOf = (from, info) => rt.roomOf(info.senderRoomId)?.sessions?.[from]
    ?? (rt.chatOwners.get(info.senderChatSessionId) === from
      ? info.senderChatSessionId
      : (info.senderPart ? threadCurrentOfPart(rt.botOf(from), info.senderPart) : undefined) ?? rt.chatOf(from))
  function once(id, run) {
    if (active.has(id)) return active.get(id)
    const running = Promise.resolve().then(run).finally(() => active.delete(id))
    active.set(id, running)
    return running
  }
  async function sendReceipt(id, note) {
    if (!writable() || !note || typeof note !== 'object') return
    const { from, to, target, parent } = note
    if (!rt.botOf(from) || !rt.botOf(to) || rt.selfOf(target) !== to) return
    const rid = receiptId(id)
    const book = 'pair-' + [from, to].sort().join('-')
    const rows = rt.ledger.records(book)
    const prepared = rows.some(r => r.id === rid && r.role === 'reply' && r.replyTo === id && r.from === from && r.to === to)
    if (!prepared || !rows.some(r => r.id === rid && r.event === 'delivered')) {
      let accepted = false
      if (prepared) {
        const agent = await rt.resolveAgent(target)
        const ours = s => s?.exchangeId === rid && s.replyTo === id && s.senderSessionId === from
        accepted = [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].some(item => ours(item.source))
        if (!accepted) {
          const history = await readHistory?.(target, {replyTo:id})
          if (!history) return
          accepted = history.some(e => e.type === 'user/message' && ours(e.data?.source))
          if (!accepted && history.historyOutcome !== 'exhausted') return
        }
        if (accepted) {
          await rt.ctx.sessions.flush(agent.session)
          rt.ledger.append(book, {event:'delivered', id:rid, sessionId:target, time:Date.now()})
          await rt.ledger.written(book)
        }
      }
      if (!accepted && writable()) await rt.deliver({fromId:from, toId:to, sessionId:target, role:'reply', replyTo:id,
        exchangeId:rid, text:cancellation, ...(parent ? {work:parent} : {})})
    }
    if (!writable()) return
    if (rt.state.canceledDirectReplies?.[id] === note) {
      delete rt.state.canceledDirectReplies[id]
      await rt.save()
    }
  }
  function settle(sessionId, info) {
    const id = info.exchangeId
    return once(id, async () => {
      if (!writable()) return
      const state = rt.state
      let note = state.canceledDirectReplies?.[id]
      if (!note) {
        const work = state.works?.[id]
        const from = rt.selfOf(sessionId), to = info.senderSessionId
        if (!work || work.from !== to || work.to !== from) return
        const original = rt.exchangeOf(id, to, from)
        if (original?.role !== 'request' || original.from !== to || original.to !== from || original.audience === 'user') return
        const name = rt.botOf(from)?.name
        if (!name) return
        const old = rt.exchangesOf(to, from).find(row => row.role === 'reply' && row.replyTo === id && row.from === from && row.to === to)
        if (old) {
          rt.closeWork(id, name, rt.exchangeOf(old.id, from, to)?.text ?? old.text)
          await rt.save()
          return
        }
        const target = targetOf(to, info)
        if (!target || rt.selfOf(target) !== to) return
        note = {from, to, target, ...(state.works?.[work.parent] ? {parent:work.parent} : {})}
        ;(state.canceledDirectReplies ??= {})[id] = note
        rt.closeWork(id, name, cancellation)
        await rt.save()
      }
      await sendReceipt(id, note)
    })
  }
  function noteError(error) { rt.warn('ds-bot: could not settle a canceled direct request: %s', error) }
  // 原生取消必须带真实 journal 证明；复用相同的派单方校验、一次性通知及恢复规则。
  rt.settleCanceledNativeWork = async (session, event) => {
    const saved = session.snapshotEvents().find(item => item.seq === event?.seq && item.type === 'plugin:ds-bot/native-peer-canceled')
    const original = saved?.data.original, info = original?.info
    if (saved?.data.id !== original?.id || original?.sessionId !== session.id || !privateRequest(info)
      || saved.data.localState !== 'canceled' || saved.data.cause !== 'user-stop-chat'
      || saved.data.nativeOutcome !== 'unverified' || JSON.stringify(saved) !== JSON.stringify(event)) return false
    if (await rt.ctx.sessions.flush(session) !== true) throw new Error('native cancellation journal unacknowledged')
    await settle(session.id, info)
    const from = rt.selfOf(session.id), to = info.senderSessionId
    const rows = rt.ledger.records('pair-' + [from, to].sort().join('-'))
    const replies = rows.filter(row => row.role === 'reply' && row.replyTo === info.exchangeId && row.from === from && row.to === to)
    return replies.some(reply => rows.some(row => row.event === 'delivered' && row.id === reply.id))
  }
  rt.noteCanceledDirectWork = (sessionId, message) => {
    for (const info of canceledSources(message, sessionId)) void settle(sessionId, info).catch(noteError)
  }
  rt.reconcileCanceledDirectWorks = async logOf => {
    readHistory = logOf
    if (!writable()) return
    for (const [id, note] of Object.entries(rt.state.canceledDirectReplies ?? {})) {
      await once(id, () => sendReceipt(id, note)).catch(noteError)
    }
    // 同一个会话历史只扫描一遍。只有同一冻结切面内的原请求及随后的取消均被看到才结算。
    const byOwner = new Map()
    for (const [id, work] of Object.entries(rt.state.works ?? {})) {
      if (!work?.to || !work.from) continue
      if (!byOwner.has(work.to)) byOwner.set(work.to, new Map())
      byOwner.get(work.to).set(id, work.from)
    }
    const sessions = [...rt.chatOwners, ...[...rt.groupOwners].map(([id, owner]) => [id, owner.botId])]
    for (const [sessionId, owner] of sessions) {
      if (!writable()) return
      const expected = byOwner.get(owner)
      if (!expected?.size) continue
      const unseen = new Set(expected.keys()), canceled = new Map(), witnessed = []
      const isActiveOwnerSession = rt.chatOf?.(owner) === sessionId || rt.groupOwners.has(sessionId)
      await logOf(sessionId, { quietMissing: !isActiveOwnerSession, visit(event) {
        if (event.type === 'agent/inbox/spliced') {
          for (const message of event.data?.inserted ?? []) {
            for (const info of canceledSources(message, sessionId)) {
              if (expected.get(info.exchangeId) === info.senderSessionId) canceled.set(info.exchangeId, info)
            }
          }
        } else if (event.type === 'user/message') {
          const source = event.data?.source
          if (privateRequest(source) && expected.get(source.exchangeId) === source.senderSessionId && unseen.delete(source.exchangeId)) {
            if (canceled.has(source.exchangeId)) witnessed.push(canceled.get(source.exchangeId))
          }
        }
        return unseen.size === 0
      } })
      for (const info of witnessed) {
        if (!writable()) return
        await settle(sessionId, info).catch(noteError)
      }
    }
  }
}
