// 证据引用只在当前聊天和工作区内核验。既不代用户访问网址，也不把文件内容带出工作区。
import { invalidBackgroundReceipt } from '../shared/runaway-turn-guard.js'
import { writesToolCall } from './text.js'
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
  // 同事派单的完成权在原派单席。先提示如何改正参数，避免反复读取同一批证据。
  if (args.complete === true && card.issuerId && card.submitRule && card.roomId === who.roomId) {
    throw new Error('Only the assigned bot can complete a user task. ' + card.submitRule)
  }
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
      if (!source.available || !source.text || invalidBackgroundReceipt(source.text)) invalid()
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
  return { action: 'submit', id: card.id, summary: args.summary, evidence, files, sessionId,
    ...(args.importance !== undefined || args.urgency !== undefined ? { importance:args.importance, urgency:args.urgency } : {}),
    ...(args.complete === true ? { complete:true } : {}) }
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
  const rows = await store.list(who, { filter: c => !c.isolatedOrder && c.status === 'review' && c.issuerId === issuerId && c.roomId === roomId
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

// 保留完整加粗首行的旧规则。仅此情形允许回放时把紧接正文的下一行视为补充说明。
function boldHeading(original, actual) {
  if (original.length < 8) return false
  const at = original.indexOf('\n')
  if (at < 1 || at > 512 || at + 1 >= original.length) return false
  const heading = original.slice(0, at)
  if (heading !== heading.trim() || heading.includes('*')) return false
  const expected = '**' + heading + '**' + original.slice(at)
  return actual === expected || actual.startsWith(expected + '\n')
}

// 只展开两端有边界的行内标记，不能把算式、路径中的星号或转义符当作装饰。
const boundary = /[\s,;:!?()，。；：！？、（）“”「」]/u
const han = /\p{Script=Han}/u
// 左右两段都是连字符标识，右段还含点分版本和后缀。普通文件名、盘符与 UNC 不参与转义。
const versionedKey = /^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)+\\[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)+\.[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)+$/u
function inlineText(line, literal, firstLine) {
  return line.replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/gu, (span, code, bold, at) => {
    const value = code ?? bold
    const edge = ch => !ch || boundary.test(ch) || (code && han.test(ch))
    const end = at + span.length
    const period = line[end] === '.' && (!line[end+1] || /\s/u.test(line[end+1]))
    if (value !== value.trim() || !edge(line[at-1]) || (!edge(line[end]) && !period) ||
        (bold && (value.includes('`') || value.endsWith('\\')))) return span
    if (bold && firstLine && !at && end < line.length && !/[：:]/u.test(bold.at(-1) + line[end])) return span
    return code ? literal(code) : bold
  })
}

function layout(value, peer, escapeId = false) {
  // 在折叠空白前按顺序核对代码原文，避免合并路径、命令参数或标识中的空格。
  let cursor = 0
  const literal = code => {
    const raw = escapeId && versionedKey.test(code) ? code.replace('\\','\\\\') : code
    if (cursor >= 0) {
      cursor = peer.indexOf(raw,cursor)
      if (cursor >= 0) cursor += raw.length
    }
    return raw
  }
  const lines = value.split('\n').map((line,i,all) => inlineText(line.trim(),literal,!i && all.length > 1))
  if (cursor < 0) return
  const bullet = /^[-*][ \t]+(?=\p{L})/u
  const list = lines.filter(line => bullet.test(line)).length > 1
  const text = (list ? lines.map(line => line.replace(bullet,'')) : lines).join('\n')
  const plainPath = /[\\/]/u.test(text) && !value.includes('`') && !peer.includes('`')
  return text.replace(/[ \t\n]+/gu, (space, at) => {
    const left = text[at-1], right = text[at+space.length]
    if (plainPath && !space.includes('\n')) return space
    if (/[，。；：！？、（）]/u.test(left + right) ||
        (han.test(left) && /[a-zA-Z0-9]/u.test(right)) || (han.test(right) && /[a-zA-Z0-9]/u.test(left))) return ''
    return ' '
  })
}

function formattedConclusion(original, actual) {
  const same = part => {
    if (part.length > 65536) return false
    const expected = layout(original,part)
    return expected && !bareReceipt({}, expected) && (layout(part,original) === expected ||
      (!original.includes('`') && original.includes('\\\\') && layout(part,original,true) === expected))
  }
  if (same(actual)) return true
  // 只认完整首段，不能在引文、否定词之后或一个更长的编号中搜到摘要就算交付。
  const end = actual.search(/\n[ \t]*\n/u)
  return original.length >= 8 && end > 0 && same(actual.slice(0,end))
}

// 有的同事先报核验结论，再引用本卡的提交原文。只认带完整卡号和提交回执的单一引用，
// 不能从任意引文、历史对话、其他卡片或被否定的结论中搜索相似文字。
function labelledResult(pending, text, id) {
  if (!id || pending.complete || !pending.evidence?.includes('message:next') ||
      text.length > 65536 || !text.includes('awaitingConclusion')) return false
  const summary = pending.summary.trim()
  if (summary.length < 8 || /[\r\n]/u.test(summary) || text.indexOf(summary) !== text.lastIndexOf(summary)) return false
  const [head, blank, label, gap, quote, next] = text.split('\n',6)
  if (head.length > 512 || blank !== '' || gap !== '' || next ||
      !/^以下为提交给任务板的 summary 原文[：:]$/u.test(label) || quote !== '> ' + summary) return false
  const match = /^\*\*[^*\n]{1,100}\*\* [^\n]*[，,](?:任务)?板 `(T-[a-f0-9]{12})` 已 submit（([1-9]\d*)\/\2 步勾毕，awaitingConclusion）。/u.exec(head)
  return match?.[1] === id && text.match(/T-[a-f0-9]{12}/giu)?.length === 1 &&
    text.match(/^[ \t]*>/gmu)?.length === 1 && !/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/mu.test(text)
}

export function matchesConclusion(pending, text, peerId) {
  if (typeof pending?.summary !== 'string' || typeof text !== 'string' || invalidBackgroundReceipt(text) || writesToolCall(text)) return false
  const original = pending.summary.trim().replace(/\r\n/gu,'\n')
  const actual = text.trim().replace(/\r\n/gu,'\n')
  return Boolean(original && (actual === original || (original.length >= 8 && actual.startsWith(original + '\n')) ||
    boldHeading(original,actual) || labelledResult(pending,actual,peerId) || formattedConclusion(original,actual)))
}

// 旧卡只有一个已确认的原始提交时才能补上同一轮的结论引用。会话缺页或存在歧义仍留待补报。
function originalAnswer(events, start, end, row) {
  const { turn, messageId, id, proposal } = row
  const parse = value => {
    if (typeof value !== 'string') return value
    try { return JSON.parse(value) } catch { return undefined }
  }
  const textOf = m => (m?.content ?? []).filter(p => p.type === 'text').map(p => p.text).join('\n')
  const rejected = new Set()
  let seen = false, call, receipt, answer, peerId
  for (let i = start + 1; i < end; i++) {
    const { type, data, time } = events[i]
    if (type === 'user/message' && !boardContext(data.source) && !['time-context','ds-bot-memory-recall','user-question-reply'].includes(data.source?.kind)) {
      if (seen || data.id !== messageId || !(time >= events[start].time)) return
      if (row.source === 'bot' && (data.source?.kind !== 'bot' || data.source.role !== 'request' ||
          data.source.senderSessionId !== row.issuerId || data.source.exchangeId !== row.inputId ||
          data.source.roomId || data.source.senderRoomId)) return
      if (row.source === 'bot' && row.issuerId && row.inputId && data.source?.form === 'relay' &&
          !data.source.abandoned && !data.source.resumed) peerId = id
      seen = { time }
    }
    if (type === 'tool/call' && data.name === 'task_board') {
      const args = parse(data.arguments ?? data.args)
      if (args?.action !== 'submit') continue
      if (receipt || call || !seen || !data.callId || rejected.has(data.callId) || data.turn !== turn ||
          !(time >= seen.time && time <= proposal.at)) return
      call = { key:data.callId, args, time }
    } else if (type === 'tool/result' && call && (data.callId ?? data.message?.toolCallId) === call.key) {
      if (receipt || data.turn !== turn || data.message?.role !== 'tool' || !(time >= call.time) ||
          (data.message.toolCallId != null && data.message.toolCallId !== call.key) ||
          (data.message.source?.callId != null && data.message.source.callId !== call.key)) return
      // 明确失败的早期尝试没有生成提交意向。未收到结果或存在两次成功时不能推断来源。
      if (data.error || data.message.isError) {
        if (!(time < proposal.at)) return
        rejected.add(call.key)
        seen = { time }
        call = undefined
        continue
      }
      const { args } = call
      const result = parse(textOf(data.message))
      if (!(time >= proposal.at) || result?.id !== id || result.awaitingConclusion !== true ||
          (result.status !== undefined && result.status !== 'doing') ||
          args.id !== id || typeof args.summary !== 'string' || args.summary.trim() !== proposal.summary ||
          !Array.isArray(args.evidence) || args.evidence.length !== proposal.evidence.length ||
          proposal.evidence.some((ref,i) => canonicalEvidence(args.evidence[i]) !== ref)) return
      receipt = { time }
    } else if (type === 'assistant/message' && receipt) {
      const m = data.message
      if (answer || !(time >= receipt.time && time <= events[end].time) || data.turn !== turn || data.interrupted || m?.role !== 'assistant' ||
          m.content?.some(p => p.type === 'tool-call')) return
      // 只有结论正文可比较排版；原提交参数、引用与成功回执仍须逐一核对。
      const actual = textOf(m).trim().replace(/\r\n/gu,'\n')
      if (writesToolCall(actual)) return
      const original = proposal.summary.trim().replace(/\r\n/gu,'\n')
      // 含分隔线的历史多卡回复须由 separatedAnswer 核对两次成功提交，不能只凭首段补交。
      if (actual !== original && (/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/mu.test(actual) ||
          (!boldHeading(original,actual) && !labelledResult(proposal,actual,peerId) && !formattedConclusion(original,actual)))) return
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
      if (writesToolCall(text) || !text.startsWith(cut) || text.indexOf(original,1) >= 0 ||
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
