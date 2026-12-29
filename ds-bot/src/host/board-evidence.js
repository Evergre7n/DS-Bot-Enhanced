// 证据引用只在当前聊天和工作区内核验。既不代用户访问网址，也不把文件内容带出工作区。
import { fileURLToPath } from 'node:url'
import { boardFile } from './board-files.js'
import { checkWorkState, healthCheckOnly, checkSummary, bareReceipt, RECEIPT_ERROR } from './task-board.js'
import { message } from './board-api.js'
import { approval, boardContext, verdictText } from './board-intake.js'

const flat = s => String(s ?? '').replace(/\s+/gu, ' ').trim()
const quote = s => {
  const excerpt = flat(s)
  return excerpt.length > 200 ? excerpt.slice(0, 200) + '…' : excerpt
}

// 只统一引用写法。目录边界、真实路径、文件归属及元数据仍由 boardFile 逐项复核。
function canonicalEvidence(raw) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || raw.length > 2048 || raw.includes('\0') || /[\r\n]/u.test(raw)) return
  if (raw.startsWith('file://')) {
    if (!/^file:\/\/\/[^/]/u.test(raw) || /[\\?#]/u.test(raw)) return
    try { return 'file:' + fileURLToPath(raw) } catch { return }
  }
  if (/^(?:file:|message:|https?:\/\/)/iu.test(raw)) return raw
  if (/^[a-z][\w+.-]*:/iu.test(raw) && !/^[a-z]:[\\/]/iu.test(raw)) return
  if (/[\\/]/u.test(raw) || /\.[^.\s]+$/u.test(raw)) return 'file:' + raw
}

export async function submission(rt, store, who, agent, args) {
  const card = await store.get(who, args.id)
  if (!card || card.botId !== who.botId) throw new Error('Task unavailable')
  if (card.roomId === who.roomId && !card.control && card.status === 'blocked') {
    throw new Error('Task blocked. Use get(id) to check the reason and progress. Only if the blocker is resolved, resume(id) before submitting on this same card.')
  }
  if (card.roomId === who.roomId) checkWorkState(card)
  if (card.status !== 'doing') throw new Error('Task unavailable')
  const sessionId = agent.id
  const invalid = () => { throw new Error('Task evidence unavailable · 请引用本会话的结论消息、工作区文件或有效网址。') }
  if (!Array.isArray(args.evidence) || !args.evidence.length || args.evidence.length > 32) invalid()
  if (card.roomId === who.roomId) checkSummary(args.summary)
  const evidence = [], files = []
  let receipts = 0
  for (const raw of args.evidence) {
    const ref = canonicalEvidence(raw)
    if (!ref || ref.length > 2048) invalid()
    if (ref === 'message:next') {
      if (evidence.includes(ref) || card.roomId !== who.roomId) invalid()
    } else if (ref.startsWith('message:')) {
      const id = ref.slice(8)
      if (!id || !/^\S{1,512}$/u.test(id) || card.roomId !== who.roomId) invalid()
      const source = await message(rt, card, id, false, { sessionId })
      if (!source.available || !source.text) invalid()
      if (bareReceipt(card,source.text)) receipts++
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
  if (receipts === evidence.length) throw new Error(RECEIPT_ERROR)
  if (healthCheckOnly(card,evidence)) {
    throw new Error('A health endpoint alone is insufficient evidence for this task. Use file:<workspace-relative path> or message:next with the actual conclusion.')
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

// Markdown 只允许给完整首行加一对加粗标记。正文逐字比较，追加的说明必须另起一行。
// 不删除数字、否定词、运算符或正文标点，也不把一个数的前缀当作结论。
function boldHeading(summary, text) {
  if (typeof summary !== 'string' || typeof text !== 'string' || summary.length < 8) return false
  const original = summary.trim().replace(/\r\n/gu, '\n')
  const at = original.indexOf('\n')
  if (at < 1 || at > 512 || at + 1 >= original.length) return false
  const heading = original.slice(0, at)
  if (heading !== heading.trim() || heading.includes('*')) return false
  const expected = '**' + heading + '**' + original.slice(at)
  const actual = text.trim().replace(/\r\n/gu, '\n')
  return actual === expected || actual.startsWith(expected + '\n')
}

export function matchesConclusion(pending, text) {
  const summary = flat(pending?.summary)
  const answer = flat(text)
  return Boolean(summary && (answer === summary || (summary.length >= 8 && answer.includes(summary)) ||
    boldHeading(pending.summary, text)))
}

// 旧卡只有一个已确认的原始提交时才能补上同一轮的结论引用。会话缺页或存在歧义仍留待补报。
function originalAnswer(events, start, end, row) {
  const { turn, messageId, id, proposal } = row
  const parse = value => {
    if (typeof value !== 'string') return value
    try { return JSON.parse(value) } catch { return undefined }
  }
  const textOf = m => (m?.content ?? []).filter(p => p.type === 'text').map(p => p.text).join('\n')
  let seen = false, call, receipt, answer
  for (let i = start + 1; i < end; i++) {
    const { type, data, time } = events[i]
    if (type === 'user/message' && !boardContext(data.source) && !['time-context','ds-bot-memory-recall','user-question-reply'].includes(data.source?.kind)) {
      if (seen || data.id !== messageId) return
      if (row.source === 'bot' && (data.source?.kind !== 'bot' || data.source.role !== 'request' ||
          data.source.senderSessionId !== row.issuerId || data.source.exchangeId !== row.inputId ||
          data.source.roomId || data.source.senderRoomId)) return
      seen = true
    }
    if (type === 'tool/call' && data.name === 'task_board') {
      const args = parse(data.arguments ?? data.args)
      if (args?.action !== 'submit') continue
      if (receipt || call || !seen || !data.callId || data.turn !== turn || !(time <= proposal.at)) return
      call = { key:data.callId, args, time }
    } else if (type === 'tool/result' && call && (data.callId ?? data.message?.toolCallId) === call.key) {
      if (receipt || data.turn !== turn || data.message?.role !== 'tool' || !(time >= call.time)) return
      // 明确失败的早期尝试没有生成提交意向。未收到结果或存在两次成功时不能推断来源。
      if (data.error || data.message.isError) {
        if (!(time < proposal.at)) return
        call = undefined
        continue
      }
      const { args } = call
      const result = parse(textOf(data.message))
      if (!(time >= proposal.at) || result?.id !== id || result.awaitingConclusion !== true ||
          args.id !== id || typeof args.summary !== 'string' || args.summary.trim() !== proposal.summary ||
          !Array.isArray(args.evidence) || args.evidence.length !== proposal.evidence.length ||
          proposal.evidence.some((ref,i) => canonicalEvidence(args.evidence[i]) !== ref)) return
      receipt = true
    } else if (type === 'assistant/message' && receipt) {
      const m = data.message
      if (answer || data.turn !== turn || data.interrupted || m?.role !== 'assistant' ||
          m.content?.some(p => p.type === 'tool-call')) return
      // 回放时只认原样结论或完整加粗标题。引用、否定和另加结语均不能替原轮提交。
      const actual = textOf(m).trim().replace(/\r\n/gu,'\n')
      if (actual !== proposal.summary.trim().replace(/\r\n/gu,'\n') && !boldHeading(proposal.summary,actual)) return
      answer = m.id ?? data.id
      if (typeof answer !== 'string' || !/^\S{1,512}$/u.test(answer) || answer === 'next') return
    }
  }
  return answer
}

// 旧版可能在别人的回合同时缓存了另一张卡的结论。只给本轮唯一收件人核对首段。
// 两份提交均须有原生成功回执，第二段不得用于补交，也不复制到别的会话。
function separatedAnswer(events, start, end, row) {
  const { id, issuerId, inputId, turn, proposal } = row
  if (row.source !== 'bot' || !issuerId || !inputId || end-start > 4096 ||
      proposal.evidence.length !== 1 || proposal.evidence[0] !== 'message:next') return
  let incoming, pending, other, own, answer, calls = 0
  const keys = new Set()
  const parse = text => {
    if (typeof text !== 'string' || text.length > 65536) return
    try { return JSON.parse(text) } catch { return undefined }
  }
  for (let i=start+1; i<end; i++) {
    const { type, data, time } = events[i]
    if (type === 'user/message') {
      const s = data.source
      if (boardContext(s) || ['time-context','ds-bot-memory-recall'].includes(s?.kind)) continue
      if (incoming || data.id !== row.messageId || s?.kind !== 'bot' || s.role !== 'request' ||
          s.form !== 'relay' || s.roomId || s.senderRoomId || s.resumed || s.abandoned ||
          s.exchangeId !== inputId || s.senderSessionId !== issuerId) return
      incoming = true
    } else if (type === 'tool/call' && data.name === 'task_board') {
      const args = parse(data.arguments)
      if (!args) return
      if (args.action !== 'submit') continue
      if (++calls > 8 || own || pending || !incoming || data.turn !== turn || typeof data.callId !== 'string' ||
          !data.callId || keys.has(data.callId) || !Number.isSafeInteger(time) || time > proposal.at) return
      keys.add(data.callId)
      pending = { call:data.callId, args, time }
    } else if (type === 'tool/result' && pending) {
      const m = data.message
      if (m?.toolCallId !== pending.call && m?.source?.callId !== pending.call) continue
      if (data.turn !== turn || m?.role !== 'tool' || m.toolCallId !== pending.call || m.source?.kind !== 'tool' ||
          m.source.callId !== pending.call || !Number.isSafeInteger(time) || time < pending.time || data.error) return
      const { args } = pending
      pending = undefined
      if (m.isError === true && time < proposal.at) continue
      if (m.isError !== false || m.content?.length !== 1 || m.content[0]?.type !== 'text') return
      const proof = parse(m.content[0].text)
      if (!proof || proof.id !== args.id || proof.status !== 'doing' || proof.awaitingConclusion !== true ||
          !Array.isArray(args.evidence) || args.evidence.length !== 1 || args.evidence[0] !== 'message:next' ||
          typeof args.summary !== 'string' || args.summary.trim().length < 8) return
      if (args.id === id) {
        if (!other || time < proposal.at || args.summary.trim() !== proposal.summary) return
        own = true
      } else {
        if (other || !/^T-[0-9a-f]{12}$/u.test(args.id) || time >= proposal.at) return
        other = args.summary.trim()
      }
    } else if (type === 'assistant/message' && own) {
      const m = data.message
      if (answer || data.turn !== turn || data.interrupted || m?.role !== 'assistant' ||
          !Array.isArray(m.content) || m.content.some(p => p?.type !== 'text' && p?.type !== 'reasoning')) return
      const parts = m.content.filter(p => p.type === 'text')
      if (parts.length !== 1 || typeof parts[0].text !== 'string') return
      const text = parts[0].text.trim().replace(/\r\n/gu,'\n')
      const original = proposal.summary.replace(/\r\n/gu,'\n'), extra = other.replace(/\r\n/gu,'\n')
      const cut = original + '\n\n---\n'
      if (!text.startsWith(cut) || text.indexOf(original,1) >= 0 ||
          !('\n'+text.slice(cut.length)+'\n').includes('\n'+extra+'\n') ||
          text.indexOf(extra) !== text.lastIndexOf(extra)) return
      answer = m.id ?? data.id
      if (typeof answer !== 'string' || !/^\S{1,512}$/u.test(answer) || answer === 'next') return
    }
  }
  return answer
}

export function verifiedHeadings(events, rows) {
  if (!Array.isArray(events) || !rows.length) return []
  const wanted = new Map(), verified = []
  for (const row of rows) wanted.set(row.turn, wanted.has(row.turn) ? null : row)
  let end
  for (let i = events.length - 1; i >= 0 && wanted.size && i >= events.length - 65536; i--) {
    const { type, data } = events[i]
    if (type === 'turn/end') {
      end = data.reason?.kind === 'completed' && wanted.get(data.turn) ? i : undefined
    } else if (type === 'turn/start') {
      if (end !== undefined && data.turn === events[end].data.turn) {
        const row = wanted.get(data.turn)
        const messageId = originalAnswer(events, i, end, row) ?? separatedAnswer(events, i, end, row)
        if (messageId) verified.push({ ...row, messageId })
      }
      wanted.delete(data.turn)
      end = undefined
    }
  }
  return verified
}
