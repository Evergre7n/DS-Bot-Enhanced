// 证据引用只在当前聊天和工作区内核验。既不代用户访问网址，也不把文件内容带出工作区。
import { boardFile } from './board-files.js'
import { message } from './board-api.js'
import { approval, verdictText } from './board-intake.js'

const flat = s => String(s ?? '').replace(/\s+/gu, ' ').trim()
const quote = s => {
  const excerpt = flat(s)
  return excerpt.length > 200 ? excerpt.slice(0, 200) + '…' : excerpt
}

export async function submission(rt, store, who, agent, args) {
  const card = await store.get(who, args.id)
  if (!card || card.botId !== who.botId || card.status !== 'doing') throw new Error('Task unavailable')
  const sessionId = agent.id
  const invalid = () => { throw new Error('Task evidence unavailable · 请引用本会话的结论消息、工作区文件或有效网址。') }
  if (!Array.isArray(args.evidence) || !args.evidence.length || args.evidence.length > 32) invalid()
  const evidence = [], files = []
  for (const ref of args.evidence) {
    if (typeof ref !== 'string' || ref.length > 2048 || ref !== ref.trim() || !ref.length) invalid()
    if (ref === 'message:next') {
      if (evidence.includes(ref) || card.roomId !== who.roomId) invalid()
    } else if (ref.startsWith('message:')) {
      const id = ref.slice(8)
      if (!id || !/^\S{1,512}$/u.test(id) || card.roomId !== who.roomId) invalid()
      const source = await message(rt, card, id, false, { sessionId })
      if (!source.available || !source.text) invalid()
    } else if (ref.startsWith('file:')) {
      const file = card.roomId === who.roomId && await boardFile(rt, who, agent.session, ref.slice(5))
      if (!file) invalid()
      files.push({ index:evidence.length, ...file.meta })
    } else if (/^https?:\/\/\S+$/iu.test(ref)) {
      let target
      try { target = new URL(ref) } catch { invalid() }
      if (!target.hostname || target.username || target.password) invalid()
    } else invalid()
    evidence.push(ref)
  }
  return { action: 'submit', id: card.id, summary: args.summary, evidence, files, sessionId }
}

// 原生「回复」保留至多 200 个字符。只有当前会话中恰好一个结论与引文一致，才返回其编号。
async function exactReply(rt, { sessionId, botId, roomId }, excerpt) {
  if (roomId) {
    const lines = await rt.groupLinesAfter(roomId, 0)
    const matches = lines.filter(row => !row.kind && quote(row.text) === excerpt)
    return matches.length === 1 && matches[0].botId && rt.roomOf(roomId)?.members.includes(matches[0].botId)
      ? { id: String(matches[0].seq), botId: matches[0].botId } : undefined
  }
  if (!sessionId || rt.selfOf(sessionId) !== botId || rt.groupOwners?.has(sessionId) || rt.pastOwners?.get(sessionId)?.roomId) return
  const snapshot = await rt.ctx.get('sessionQuery').observeSession(sessionId, { signal: AbortSignal.timeout(5000) })
  try {
    const matches = []
    for (const event of snapshot.events) {
      if (event.type !== 'assistant/message' && event.type !== 'user/message') continue
      const row = event.type === 'assistant/message' ? event.data?.message : event.data
      if (!row?.content?.some(part => part.type === 'text' && quote(part.text) === excerpt)) continue
      if (event.type !== 'assistant/message' || event.data.interrupted || matches.length) return
      matches.push(row.id ?? event.data.id)
    }
    if (matches.length === 1 && matches[0] && rt.selfOf(sessionId) === botId) return { id: matches[0], botId }
  } finally { snapshot[Symbol.dispose]?.() }
}

// 在入队之前固定验收版本。排队失败、迟到回放、换版、他人转述、撤权都不能关闭任务。
export function reviewIntent(raw) {
  if (typeof raw !== 'string' || raw.length > 500) return
  const lines = raw.trim().split(/\r?\n/u)
  const excerpt = lines[0].startsWith('> ') ? lines.shift().slice(2).trim() : ''
  const text = lines.join('\n').trim()
  const verdict = verdictText(text)
  if (!verdict || (!verdict.named && !excerpt)) return
  return { text, excerpt }
}
export async function pinReview(rt, store, input, intent) {
  const { issuerId, roomId, sessionId } = input
  const who = issuerId ? { botId: issuerId, roomId } : { user: true, roomId }
  const reply = intent.excerpt ? await exactReply(rt, input, intent.excerpt) : undefined
  if (intent.excerpt && !reply) return
  const rows = await store.list(who, { filter: c => c.status === 'review' && c.issuerId === issuerId && c.roomId === roomId
    && (!input.botId || c.botId === input.botId) && (!reply || (c.botId === reply.botId
      && (roomId || (c.deliveries.at(-1)?.sessionId ?? c.sessionId) === sessionId))) })
  const choice = approval(rows, intent.text, reply?.id)
  if (!choice) return
  const row = rows.find(card => card.id === choice.id)
  if (reply && row.deliveries.slice(0, -1).some(d => d.evidence.includes('message:' + reply.id))) return
  return async () => {
    const current = await store.get(who, choice.id)
    if (!current || current.status !== 'review' || current.deliveries.at(-1)?.id !== choice.deliveryId) return
    if (reply && !(await message(rt, current, reply.id, false, current.deliveries.at(-1))).available) return
    await store.act(who, choice)
  }
}

export function matchesConclusion(pending, text) {
  const summary = flat(pending?.summary)
  return Boolean(summary && (flat(text) === summary || (summary.length >= 8 && flat(text).includes(summary))))
}
