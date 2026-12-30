// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { peerReplyIntent } from './dsh-compat/peer-reply-intent.js'
import { createRosterDelta } from '../shared/roster-delta.js'
// Client channel: the team view the browser renders, and the POST /api/bot endpoints.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DS_BOT_INTERNAL_PROMPT, PROMPT_INTENT_METADATA, promptContentIdentity, promptRequestMessagesFromEvent, promptRequestVerdict } from './dsh-compat.js'
import { PUBLISH_ISSUE } from './issue-report.js'
import { install as installBtw } from './btw.js'
import { install as installSide } from './side.js'
import { handoffReply, questionReply, viewReply } from './parts.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'
import { validateViewAnswer } from 'deep-view/core'
import { BACKGROUND_AFTER_MAX_SEC, COLORS, EXTRA_COLORS, ROUTE } from './constants.js'
import { splitRef } from './text.js'

const STAGED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const STAGED_MS = 30 * 60_000

const LANGUAGES = {
  zh: 'Chinese (简体中文)',
  'zh-tw': 'Traditional Chinese (繁體中文)',
  'zh-hk': 'Traditional Chinese (繁體中文)',
  'zh-mo': 'Traditional Chinese (繁體中文)',
  'zh-hant': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  de: 'German (Deutsch)',
}
const RUN_STATS = ['sessionStats', 'tokenUsage', 'contextPressure']

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const promptConflict = () => Object.assign(new Error('This request ID already belongs to different content. Use a new request ID for a new message.'), { code: 'bot/request-conflict' })
const promptUnverified = () => Object.assign(new Error('The original request exists, but its attachment identity cannot be verified. Keep it for review; no new input was admitted.'), { code: 'bot/request-unverified' })
const promptHistoryPending = () => Object.assign(new Error('DS Bot is checking earlier sends. Retry this same request when the history check finishes.'), { code: 'bot/request-unverified' })
// Programming and file system errors are DS Bot's own faults, logged with their stack;
// any other error is a refusal whose message is meant for the user.
const isInternal = error => error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
  || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))
const MEMORY_LIMIT_SCOPES = new Set(['group', 'bot', 'team'])
const MEMORY_LIMIT_MIN = 1_000
const MEMORY_LIMIT_MAX = 200_000

export function errorCode(error) {
  if (error?.code === 'session/request-conflict') return 'bot/request-conflict'
  if (error?.code === 'session/request-unverified') return 'bot/request-unverified'
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  return isInternal(error) ? 'bot/internal' : 'bot/refused'
}

const PATROL_REMINDER_HEADER_RE = /^\[SCHEDULE REMINDER\]\r?\nreminder_prompt_json:[ \t]*([^\r\n]+)\r?\n\r?\n/u
const PATROL_CRITICAL_RE = /(?:\bcritical\b|\bP0\b|\[P0\]|\[高优\]|model-all-legs-down|site-down|public-down|probe:(?:alive|healthz|down)(?!-recovered)|security)/iu
const PATROL_MERGED_MAX_CHARS = 16_000
const PATROL_KEEP_RECENT_NON_CRITICAL = 10
const PATROL_SOURCE_ENTRY_CAP = 36
const PATROL_ENTRY_TEXT_CAP = 2_400

export function isCoalesceablePatrolMessage(message) {
  const s = message?.source
  return Boolean(
    s &&
    s.kind === 'schedule' &&
    s.via === 'platform-alert-outbox' &&
    s.noCoalesce !== true &&
    Array.isArray(message?.content) &&
    message.content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== ''),
  )
}

export function stripPatrolReminderEnvelope(rawText) {
  const text = String(rawText ?? '').trim()
  const m = PATROL_REMINDER_HEADER_RE.exec(text)
  return m ? text.slice(m[0].length).trim() : text
}

export function isCriticalPatrolText(text) {
  return PATROL_CRITICAL_RE.test(String(text ?? ''))
}

function firstNonEmptyLine(text, fallback = '0-Token 巡检后台唤醒') {
  return String(text ?? '').split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? fallback
}

function extractSmartHeadline(text) {
  const first = firstNonEmptyLine(text)
  const titleMatch = /(?:^|\r?\n)[ \t]*-[ \t]*标题：([^\r\n]+)/u.exec(String(text ?? ''))
  if (titleMatch && titleMatch[1]?.trim()) {
    const sub = titleMatch[1].trim()
    if (!first.includes(sub)) {
      return truncateChars(`${first} · ${sub}`, 120)
    }
  }
  return truncateChars(first, 120)
}

function truncateChars(text, maxChars) {
  const s = String(text ?? '')
  return s.length > maxChars ? `${s.slice(0, Math.max(0, maxChars - 1))}…` : s
}

export function extractPatrolEntriesFromMessage(message) {
  const src = message?.source ?? {}
  if (Array.isArray(src.coalescedEntries) && src.coalescedEntries.length > 0) {
    return src.coalescedEntries
      .filter(item => item && typeof item.text === 'string' && item.text.trim() !== '')
      .map(item => ({
        text: item.text.trim(),
        headline: typeof item.headline === 'string' && item.headline.trim() !== ''
          ? item.headline.trim()
          : extractSmartHeadline(item.text),
        critical: item.critical === true || isCriticalPatrolText(item.text),
        count: Number.isInteger(item.count) && item.count >= 1 ? item.count : 1,
        firstAt: Number.isFinite(item.firstAt) ? item.firstAt : Date.now(),
        lastAt: Number.isFinite(item.lastAt) ? item.lastAt : Date.now(),
        alertIds: Array.isArray(item.alertIds) ? item.alertIds.filter(x => typeof x === 'string' && x) : [],
      }))
  }
  const joinedText = (message?.content ?? [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
  const clean = stripPatrolReminderEnvelope(joinedText)
  if (!clean) return []
  const now = Date.now()
  return [{
    text: clean,
    headline: extractSmartHeadline(clean),
    critical: isCriticalPatrolText(clean),
    count: Number.isInteger(src.coalescedCount) && src.coalescedCount >= 1 ? src.coalescedCount : 1,
    firstAt: now,
    lastAt: now,
    alertIds: typeof src.alertId === 'string' && src.alertId ? [src.alertId] : [],
  }]
}

export function mergePatrolEntries(entries) {
  const byKey = new Map()
  const orderedKeys = []
  let totalRawCount = 0
  for (const raw of entries) {
    const clean = String(raw?.text ?? '').trim()
    if (!clean) continue
    const inc = Number.isInteger(raw?.count) && raw.count >= 1 ? raw.count : 1
    totalRawCount += inc
    const key = clean
    const firstAt = Number.isFinite(raw?.firstAt) ? raw.firstAt : Date.now()
    const lastAt = Number.isFinite(raw?.lastAt) ? raw.lastAt : firstAt
    const incomingIds = Array.isArray(raw?.alertIds) ? raw.alertIds : (raw?.alertId ? [String(raw.alertId)] : [])
    const existing = byKey.get(key)
    if (existing) {
      existing.count += inc
      existing.firstAt = Math.min(existing.firstAt, firstAt)
      existing.lastAt = Math.max(existing.lastAt, lastAt)
      existing.critical = existing.critical || raw?.critical === true || isCriticalPatrolText(clean)
      const prevIdx = orderedKeys.indexOf(key)
      if (prevIdx >= 0) orderedKeys.splice(prevIdx, 1)
      orderedKeys.push(key)
      for (const aid of incomingIds) {
        if (typeof aid === 'string' && aid && !existing.alertIds.includes(aid) && existing.alertIds.length < 24) {
          existing.alertIds.push(aid)
        }
      }
    } else {
      orderedKeys.push(key)
      byKey.set(key, {
        text: truncateChars(clean, PATROL_ENTRY_TEXT_CAP),
        headline: extractSmartHeadline(clean),
        critical: raw?.critical === true || isCriticalPatrolText(clean),
        count: inc,
        firstAt,
        lastAt,
        alertIds: incomingIds.filter(aid => typeof aid === 'string' && aid).slice(0, 24),
      })
    }
  }
  const unique = orderedKeys.map(k => byKey.get(k))
  return { unique, totalRawCount }
}

export function renderPatrolReminderPayload(entries) {
  const { unique, totalRawCount } = mergePatrolEntries(entries)
  if (unique.length === 0) {
    throw new Error('Empty internal patrol alert entries')
  }
  if (unique.length === 1 && totalRawCount === 1) {
    const only = unique[0]
    const summaryTitle = truncateChars(only.headline, 120)
    const framedText = `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(summaryTitle)}\n\n${only.text}`
    return {
      summaryTitle,
      framedText,
      totalRawCount: 1,
      uniqueCount: 1,
      criticalCount: only.critical ? 1 : 0,
      storedEntries: unique,
    }
  }

  const criticalItems = unique.filter(item => item.critical)
  const normalItems = unique.filter(item => !item.critical)
  const repeatedNormals = normalItems.filter(item => item.count > 1)
  const singleNormals = normalItems.filter(item => item.count <= 1)
  const prioritizedNormals = [...singleNormals, ...repeatedNormals]
  const keptNormals = prioritizedNormals.length > PATROL_KEEP_RECENT_NON_CRITICAL
    ? prioritizedNormals.slice(-PATROL_KEEP_RECENT_NON_CRITICAL)
    : prioritizedNormals
  const foldedNormals = prioritizedNormals.length > PATROL_KEEP_RECENT_NON_CRITICAL
    ? prioritizedNormals.slice(0, -PATROL_KEEP_RECENT_NON_CRITICAL)
    : []

  const critTotal = criticalItems.reduce((acc, it) => acc + it.count, 0)
  const latestHeadline = (criticalItems.at(-1) ?? unique.at(-1))?.headline ?? '后台巡检接警'
  const headPrefix = `【实时接警自动合并 · 共 ${totalRawCount} 条（${unique.length} 类${critTotal > 0 ? `，高优 ${critTotal} 条` : ''}）】`
  const summaryTitle = truncateChars(`${headPrefix} ${latestHeadline}`, 120)

  const lines = [
    `${headPrefix}`,
    `- 排队收敛说明：本席位繁忙期间到达的 ${totalRawCount} 条后台告警已原位合并为单次待办（保留首条排队位点，不重复开轮）。`,
  ]
  if (foldedNormals.length > 0) {
    const foldedCount = foldedNormals.reduce((acc, it) => acc + it.count, 0)
    const digestPreview = foldedNormals
      .slice(-6)
      .map(it => `${truncateChars(it.headline, 48)}${it.count > 1 ? `×${it.count}` : ''}`)
      .join('；')
    lines.push(`- 早前非高优折叠（${foldedCount} 条 / ${foldedNormals.length} 类）：${digestPreview}${foldedNormals.length > 6 ? ' 等' : ''}`)
  }

  const detailItems = [...criticalItems, ...keptNormals]
  lines.push(`- 待核查告警明细（高优置顶，共展示 ${detailItems.length} 类）：`)
  for (let i = 0; i < detailItems.length; i += 1) {
    const it = detailItems[i]
    const badge = `${it.critical ? '[高优置顶] ' : ''}${it.count > 1 ? `[重复 ×${it.count}] ` : ''}`
    lines.push(`\n--- [合并项 ${i + 1}/${detailItems.length}] ${badge}${it.headline} ---`)
    lines.push(it.text)
  }

  let cleanBody = lines.join('\n')
  if (cleanBody.length > PATROL_MERGED_MAX_CHARS - 260) {
    cleanBody = `${cleanBody.slice(0, PATROL_MERGED_MAX_CHARS - 340)}\n\n…（合并告警正文已达 16KB 保护上限，完整流水请核读对应巡检状态文件或 VPS alerts.jsonl）`
  }
  const framedText = `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(summaryTitle)}\n\n${cleanBody}`
  const storedNormals = normalItems.slice(-Math.max(PATROL_KEEP_RECENT_NON_CRITICAL, PATROL_SOURCE_ENTRY_CAP - criticalItems.length))
  const storedEntries = [...criticalItems.slice(-PATROL_SOURCE_ENTRY_CAP), ...storedNormals].slice(-PATROL_SOURCE_ENTRY_CAP)
  return {
    summaryTitle,
    framedText,
    totalRawCount,
    uniqueCount: unique.length,
    criticalCount: critTotal,
    storedEntries,
  }
}

export function coalesceOrEnqueuePatrolWake(agent, incoming) {
  const pendingNextTurn = Array.isArray(agent?.inbox?.nextTurn) ? [...agent.inbox.nextTurn] : []
  const existingPatrols = pendingNextTurn.filter(isCoalesceablePatrolMessage)
  const hasIncoming = incoming !== null && incoming !== undefined

  if (!hasIncoming) {
    if (existingPatrols.length <= 1) {
      return { coalesced: false, mutated: false, count: existingPatrols.length }
    }
    const primary = existingPatrols[0]
    const allEntries = existingPatrols.flatMap(extractPatrolEntriesFromMessage)
    const rendered = renderPatrolReminderPayload(allEntries)
    const allAlertIds = [...new Set(allEntries.flatMap(e => e.alertIds))].slice(0, 32)
    const mergedMsg = {
      ...primary,
      id: primary.id,
      content: [{ type: 'text', text: rendered.framedText }],
      source: {
        ...primary.source,
        kind: 'schedule',
        via: 'platform-alert-outbox',
        coalescedCount: rendered.totalRawCount,
        coalescedUniqueCount: rendered.uniqueCount,
        coalescedEntries: rendered.storedEntries,
        ...(allAlertIds.length > 0 ? { coalescedAlertIds: allAlertIds } : {}),
      },
    }
    const replaced = agent.inbox.replace(primary.id, mergedMsg)
    if (!replaced) return { coalesced: false, mutated: false, count: existingPatrols.length }
    for (let i = 1; i < existingPatrols.length; i += 1) {
      agent.inbox.remove(existingPatrols[i].id)
    }
    return {
      coalesced: true,
      mutated: true,
      messageId: primary.id,
      totalRawCount: rendered.totalRawCount,
      removedDuplicates: existingPatrols.length - 1,
    }
  }

  const cleanText = String(incoming.text ?? '').trim()
  if (!cleanText) throw new Error('Empty internal patrol alert text')
  const now = Date.now()
  const incomingEntry = {
    text: cleanText,
    headline: extractSmartHeadline(cleanText),
    critical: isCriticalPatrolText(cleanText),
    count: 1,
    firstAt: now,
    lastAt: now,
    alertIds: incoming.alertId ? [String(incoming.alertId)] : [],
  }

  if (incoming.noCoalesce === true || existingPatrols.length === 0) {
    const rendered = renderPatrolReminderPayload([incomingEntry])
    const freshMsg = createUserMessage({
      content: [{ type: 'text', text: rendered.framedText }],
      source: {
        kind: 'schedule',
        via: 'platform-alert-outbox',
        ...(incoming.unifySchedule ? { unifiedBrain: true } : {}),
        ...(incoming.alertId ? { alertId: String(incoming.alertId) } : {}),
        ...(incoming.noCoalesce === true ? { noCoalesce: true } : {
          coalescedCount: 1,
          coalescedUniqueCount: 1,
          coalescedEntries: rendered.storedEntries,
        }),
      },
    })
    agent.followup(freshMsg)
    return {
      coalesced: false,
      mutated: true,
      messageId: freshMsg.id,
      totalRawCount: 1,
      removedDuplicates: 0,
    }
  }

  const primary = existingPatrols[0]
  const allEntries = [...existingPatrols.flatMap(extractPatrolEntriesFromMessage), incomingEntry]
  const rendered = renderPatrolReminderPayload(allEntries)
  const allAlertIds = [...new Set(allEntries.flatMap(e => e.alertIds))].slice(0, 32)
  const mergedMsg = {
    ...primary,
    id: primary.id,
    content: [{ type: 'text', text: rendered.framedText }],
    source: {
      ...primary.source,
      kind: 'schedule',
      via: 'platform-alert-outbox',
      ...(incoming.unifySchedule || primary.source?.unifiedBrain ? { unifiedBrain: true } : {}),
      ...(incoming.alertId ? { alertId: String(incoming.alertId) } : {}),
      coalescedCount: rendered.totalRawCount,
      coalescedUniqueCount: rendered.uniqueCount,
      coalescedEntries: rendered.storedEntries,
      ...(allAlertIds.length > 0 ? { coalescedAlertIds: allAlertIds } : {}),
    },
  }
  const replaced = agent.inbox.replace(primary.id, mergedMsg)
  if (!replaced) {
    // Race guard: primary was just claimed while we were merging; enqueue incoming normally
    const fallbackRendered = renderPatrolReminderPayload([incomingEntry])
    const fallbackMsg = createUserMessage({
      content: [{ type: 'text', text: fallbackRendered.framedText }],
      source: {
        kind: 'schedule',
        via: 'platform-alert-outbox',
        ...(incoming.unifySchedule ? { unifiedBrain: true } : {}),
        ...(incoming.alertId ? { alertId: String(incoming.alertId) } : {}),
        coalescedCount: 1,
        coalescedUniqueCount: 1,
        coalescedEntries: fallbackRendered.storedEntries,
      },
    })
    agent.followup(fallbackMsg)
    return { coalesced: false, mutated: true, messageId: fallbackMsg.id, totalRawCount: 1, removedDuplicates: 0 }
  }
  for (let i = 1; i < existingPatrols.length; i += 1) {
    agent.inbox.remove(existingPatrols[i].id)
  }
  // agent.inbox.replace() mutates the queue in place without driving the scheduler;
  // wake an idle agent immediately when a live incoming patrol alert coalesces into a sitting item.
  const isIdle = agent?.phase?.kind === 'idle' || (agent?.phase === undefined && agent?.status === 'idle')
  if (isIdle && typeof agent?.wakeDriver === 'function') {
    agent.wakeDriver()
  }
  return {
    coalesced: true,
    mutated: true,
    messageId: primary.id,
    totalRawCount: rendered.totalRawCount,
    removedDuplicates: existingPatrols.length - 1,
  }
}


// Unlike ask_user, a native form belongs to an open RPC. Keep its callback
// and the temporary card together in memory. A cold restart cannot answer it.
export function createMiniMaxQuestionCards(rt) {
  const cards = new Map()
  function visible(questions) {
    if (!cards.size) return questions
    const projected = { ...questions }
    for (const [sessionId, entry] of cards) {
      if (!Object.hasOwn(projected, sessionId) && entry.current()) projected[sessionId] = entry.card
    }
    return projected
  }
  function open(sessionId, botId, question, signal, owns) {
    const current = () => !signal.aborted && owns() && rt.chatOwners.get(sessionId) === botId
      && rt.chatOf(botId) === sessionId && !rt.groupOwners.has(sessionId) && !rt.taskOwners?.has(sessionId)
      && rt.own(rt.state.questions, sessionId) === undefined
    if (!current() || cards.has(sessionId)) return Promise.reject(new Error('The active MiniMax chat cannot open a question.'))
    const detail = [question.detail, question.other?.title, question.other?.description].filter(Boolean).join(' · ')
    const card = {
      id: randomUUID(), question: question.title, ...(detail ? { detail } : {}),
      ...(question.other ? { allowCustom: true } : {}),
      options: Array.from(question.options.keys(), label => {
        const description = question.descriptions.get(label)
        return description === undefined ? { label } : { label, description }
      }),
      multiSelect: false, askedAt: Date.now(),
    }
    return new Promise((resolve, reject) => {
      const entry = { card, current, settle }
      function settle(value, error) {
        if (cards.get(sessionId) !== entry) return
        cards.delete(sessionId)
        signal.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(value)
        Promise.resolve().then(() => rt.save()).catch(() => {})
      }
      const abort = () => settle(undefined, new Error('The native question closed.'))
      cards.set(sessionId, entry)
      signal.addEventListener('abort', abort, { once: true })
      Promise.resolve().then(() => rt.save()).catch(abort)
    })
  }
  function respond(sessionId, questionId, answer) {
    const entry = cards.get(sessionId)
    if (!entry || entry.card.id !== questionId || !entry.current())
      throw Object.assign(new Error('This MiniMax question is no longer open.'), { code: 'bot/stale' })
    if (answer === null) { entry.settle(null); return true }
    const selected = answer?.selected
    const custom = answer?.custom
    if (Array.isArray(selected) && selected.length === 1 && (custom === undefined || custom === '')
        && entry.card.options.some(option => option.label === selected[0])) entry.settle(selected[0])
    else if (Array.isArray(selected) && selected.length === 0 && entry.card.allowCustom === true
        && typeof custom === 'string' && custom.trim() !== '') entry.settle({ custom })
    else throw invalid(entry.card.allowCustom ? 'Choose one option or enter an answer on the MiniMax question.'
      : 'Choose one option on the MiniMax question.')
    return true
  }
  return { visible, open, respond, has: sessionId => cards.has(sessionId) }
}

// 只读核对本席的原始请求。通用历史接口只传输已声明的分页字段，不可用来确认落盘。
export async function promptReceipts(rt, body, signal, userChannel) {
  const refused = () => Object.assign(new Error('Cannot verify this conversation receipt.'), { code: 'bot/refused' })
  const { sessionId, requestIds } = body ?? {}
  if (!userChannel || typeof sessionId !== 'string' || !sessionId ||
      !Array.isArray(requestIds) || !requestIds.length || requestIds.length > 64 ||
      !requestIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256)) throw refused()
  const managed = () => rt.chatOwners.has(sessionId) || rt.roomOwners.has(sessionId) ||
    rt.taskOwners?.has(sessionId) || rt.groupOwners.has(sessionId) || rt.pastOwners.has(sessionId)
  if (!managed()) throw refused()
  const { ctx } = rt
  const watch = AbortSignal.timeout(10000)
  const stop = signal ? AbortSignal.any([signal, watch]) : watch
  const expected = ctx.sessions.get(sessionId)
  const current = () => {
    stop.throwIfAborted()
    if (!managed() || ctx.sessions.get(sessionId) !== expected) throw refused()
  }
  current()
  const snapshot = await ctx.get('sessionQuery').observeSession(sessionId, { signal: stop, projectionMode: 'none' })
  try {
    current()
    if (snapshot.header.id !== sessionId || snapshot.header.origin === 'subagent' ||
        (snapshot.source === 'live') !== (expected !== undefined)) throw refused()
    const wanted = new Set(requestIds)
    const hits = new Map()
    const messageIds = new Map()
    for (const event of snapshot.events) {
      const { type, data, seq } = event
      if (type !== 'user/message' && type !== 'agent/inbox/spliced') continue
      for (const message of type === 'user/message' ? [data] : data.inserted) {
        const source = message?.source
        if (source?.kind !== 'user' || !wanted.has(source.rpcId)) continue
        const requestId = source.rpcId
        if (typeof message.id !== 'string' || !message.id || !Number.isSafeInteger(seq) ||
            seq < 0 || seq > snapshot.cursor || snapshot.events[seq] !== event ||
            messageIds.has(requestId) && messageIds.get(requestId) !== message.id) throw refused()
        messageIds.set(requestId, message.id)
        if (type === 'user/message' || !hits.has(requestId)) hits.set(requestId, { requestId, type, seq })
      }
    }
    const matches = [...hits.values()]
    if (!matches.length) return { sessionId, matches, throughSeq: -1 }
    if (expected !== undefined && await ctx.sessions.flush(expected) !== true) throw refused()
    current()
    const first = Math.min(...matches.map(row => row.seq))
    const last = Math.max(...matches.map(row => row.seq))
    const handle = await ctx.get('sessionPersistence').open(sessionId, 'read', { signal: stop })
    try {
      const { events } = await handle.read(first, last - first + 1, { signal: stop })
      current()
      // 日志将未设置的根会话深度写为 0。只按持久化约定处理这一字段。
      const header = value => ({ ...value, delegationDepth: value.delegationDepth ?? 0 })
      if (!isDeepStrictEqual(header(handle.header), header(snapshot.header)) ||
          matches.some(row => !isDeepStrictEqual(events[row.seq - first], snapshot.events[row.seq]))) throw refused()
    } finally {
      await handle.close()
    }
    current()
    return { sessionId, matches, throughSeq: last }
  } finally {
    snapshot[Symbol.dispose]()
  }
}

export function install(rt) {
  const bootNow = Date.now()
  globalThis.__dsbotBootAt ??= bootNow
  globalThis.__dsbotLastInteractiveAt = bootNow
  rt.lastInteractiveClientAt = bootNow
  installBtw(rt)
  installSide(rt)
  const { ctx, state } = rt
  const miniMaxQuestions = createMiniMaxQuestionCards(rt)
  rt.openMiniMaxQuestion = miniMaxQuestions.open
  let clientPromptRecovery
  const clientPromptRecoveryStop = new AbortController()
  const clientPromptWrites = new Map()

  // The DSH interface language of the last browser that asked for the team.
  let uiLocale
  rt.uiLanguage = () => {
    if (uiLocale === undefined) return undefined
    const lower = uiLocale.toLowerCase()
    return LANGUAGES[lower] ?? LANGUAGES[lower.split('-')[0]] ?? uiLocale
  }

  // Photos staged by `stage-image`, kept until the message that names them is sent.
  const staged = new Map()
  const ok = value => ({ ok: true, value })
  const fail = (message, code = 'bot/error') => ({ ok: false, error: { code, message, details: {} } })
  // Models come from DSH, not state.json, so a provider added on the Models pages of Settings
  // changes the view without a new revision.
  const modelsKey = () => `${rt.cachedCatalog().map(entry => `${entry.ref}${entry.needsKey ? '!' : ''}${entry.reasoning ? `:${JSON.stringify(entry.reasoning)}` : ''}`).join(',')}|${rt.cachedDefault() ?? ''}`
  const publicCards = cards => Object.fromEntries(Object.entries(cards ?? {}).map(([sessionId, { imOrigin, ...card }]) => [sessionId, card]))
  const view = () => ({
    revision: state.revision,
    workspaceId: state.workspaceId ?? null,
    // `mainBotId` is the first Main Bot, which the sidebar shows as its tile.
    mainBotId: state.mainBotIds[0] ?? null,
    mainBotIds: state.mainBotIds,
    // `sessionId` is the Bot's current own-chat part; `parts` its earlier ones.
    // `waiting`: the Bot holds its greeting until the user picks its model or fixes
    // what failed it. `blocked`: the facts of a failure only the user can fix (turns.js).
    bots: Object.values(state.bots).map(({ segments, kickoff, tasks: _rawTasks, ...bot }) => {
      const tail = rt.chatTail(rt.chatOf(bot.id))
      const botTasks = rt.taskViewOf?.(state.bots[bot.id]) ?? []
      return {
        ...bot, sessionId: rt.chatOf(bot.id), parts: (segments ?? []).map(segment => segment.sessionId),
        ...(botTasks.length > 0 ? { tasks: botTasks } : {}),
        ...(kickoff ? { waiting: true } : {}),
        // `engine` is the Bot's local-agent route, present only on abots.
        ...(rt.localAgentBadge?.(bot.model ?? bot.appliedModel) !== undefined ? { engine: rt.localAgentBadge(bot.model ?? bot.appliedModel) } : {}),
        ...(tail ? { lastAt: tail.lastAt, preview: tail.preview } : {}),
      }
    }),
    // `sessionId` is the group's own Session's current part, `ownParts` its earlier
    // ones; `parts` the members' hidden group Sessions and their earlier segments,
    // for usage.
    rooms: Object.values(state.rooms).map(({ log, seen, paused, sessions, segments, parts: ownParts, ...room }) => {
      const parts = [...Object.values(sessions ?? {}), ...Object.values(segments ?? {}).flat().map(segment => segment.sessionId), ...(ownParts ?? []).map(segment => segment.sessionId)]
      const last = (log ?? []).filter(line => line.kind === undefined).at(-1)
      return { ...room, sessionId: rt.sessionOfRoom(room), ownParts: (ownParts ?? []).map(segment => segment.sessionId), parts, ...(last ? { lastAt: last.time, preview: last.who === 'User' ? last.text : `${last.who}：${last.text}` } : {}) }
    }),
    // Deleted private Bots whose folder, memory and chats stay closed to the others.
    privateArchives: rt.archivesView(),
    exchangeTurns: state.exchangeTurns,
    userReportsBySession: state.userReportsBySession ?? {},
    userReportIndexCoverageBySession: state.userReportIndexCoverageBySession ?? {},
    questions: miniMaxQuestions.visible(publicCards(state.questions)),
    views: publicCards(state.views),
    closedCards: state.closedCards ?? {},
    // Aside answers of each Bot's current part, newest first. Not part of the
    // model-visible history; earlier parts send their cards on their own pages.
    btwCards: rt.btwView?.() ?? {},
    // Each Bot's side chats, in creation order. The answers never join the
    // model-visible history; the side panel reads them here.
    sideChats: rt.sideView?.() ?? {},
    // The team's DSH Agent (at most one): plain dsh Sessions, not Bots.
    agents: Object.values(state.agents),
    // Sidebar sections that group Bots, group chats and the DSH Agent by workflow.
    sections: state.sections ?? [],
    // Key names and who may use them; values never leave the host.
    secrets: rt.secretsView(),
    // How the secrets file is stored and whether this process can read it now.
    secretStore: rt.secretStoreStatus(),
    capabilities: rt.capabilityLibraryView(),
    secretRequests: state.secretRequests ?? {},
    connectorRequests: state.connectorRequests ?? {},
    mailRequests: state.mailRequests ?? {},
    colors: [...COLORS, ...EXTRA_COLORS],
    models: rt.cachedCatalog(),
    defaultModel: rt.cachedDefault() ?? null,
    profileDefaultModel: rt.defaultRef() ?? null,
    permissions: rt.permissionCatalog?.() ?? null,
    modelsKey: modelsKey(),
    prefs: state.prefs,
    // Whether a Desktop window should serve Bot browser reads (see browser.js).
    browser: rt.browserEnabled,
    browserStatus: rt.browserStatus,
    // False when config.memory turns memory off: no Memory row or panel.
    memory: rt.memoryEnabled !== false,
    // Set while another dsh host holds the team (store.js): why this one cannot change it.
    readOnly: rt.readOnly() ?? null,
    // IM connections (settings → IM): one per chat-app bot the user added.
    im: rt.imView?.() ?? { connections: [], platforms: [] },
    // The computer-use switch, the provider it mounts, and each Bot's level and app grants.
    computer: rt.computerView?.() ?? { enabled: false },
  })
  // What changes without a new revision, sent with every state answer. `learning`:
  // each Bot's pending skill proposals; `learningSettled`: the answered ones of its
  // current chat part. `memoryNews`:
  // per Bot or group chat, its latest memory change; `memoryReviews`: memory reviews waiting or
  // running; `work`: per Bot, the turn it runs and its tool; per group, the members whose
  // turn there runs; the approvals waiting; per Bot, who it waits for to hand back work;
  // and per Session, when its running turn began.
  const live = () => ({
    secretStore: rt.secretStoreStatus(),
    secrets: rt.secretsView(),
    activity: rt.activityView(),
    work: { bots: rt.workView(), agents: rt.agentWorkView?.() ?? {}, rooms: rt.roomWorkView(), approvals: rt.approvalsView(), waiting: rt.waitingView?.() ?? {}, turns: rt.turnsView?.() ?? {}, steered: rt.steeredView?.() ?? {} },
    memoryNews: rt.memoryNews(),
    memoryReviews: rt.memoryReviews(),
    learning: rt.learningView(),
    learningSettled: rt.learningSettledView(),
    connectors: rt.connectorsView(),
    capabilityStatuses: rt.capabilityStatusesView(),
    phone: rt.phoneView(),
    mcp: rt.mcpView(),
    imStatus: rt.imStatusView?.() ?? {},
    imVia: rt.imViaView?.() ?? {},
    // Why this host cannot write the team, or null. It changes without a save — the
    // other dsh can quit while this window stays open and this host takes the lock
    // over — so a window learns that it may write again without a reload.
    readOnly: rt.readOnly() ?? null,
    // Computer use live state: per-Bot control, leases, pending app cards and holds.
    // Named apart from the state view's `computer`: the live answer merges into the
    // same object and would wipe its `enabled` and `provider` fields.
    computerLive: rt.computerLive?.() ?? {},
    // Browser holds (handoffs and takeovers) change without bumping state.revision,
    // so they ride on live() to reconcile unchanged-revision polls.
    browserHolds: rt.browserChannel?.holdSnapshot?.() ?? {},
  })
  // The live fields' sources are spread across the host with no single change
  // counter, so the serialized answer itself is the detector: a poll whose `live`
  // still names it gets only the key back, not the fields again. The key carries
  // a per-run prefix: a window can outlive the host, and a counter that restarts
  // at 1 would let its stale key name a different answer.
  const liveRun = randomUUID()
  const rosterDelta = createRosterDelta(liveRun)
  let liveSeq = 0
  let liveCache = null
  let liveCacheAt = 0
  let lastReportRefreshAt = 0
  const liveAnswer = () => {
    const now = Date.now()
    if (process.env.DS_BOT_APP === '1' && liveCache !== null && now - liveCacheAt < 200) return liveCache
    const value = live()
    const json = JSON.stringify(value)
    liveCacheAt = now
    if (liveCache?.json === json) return liveCache
    return liveCache = { key: `${liveRun}:${++liveSeq}`, value, json }
  }
  // What a host that only reads the team may still answer.
  // Updates change the dsh profile, not the team, so a reading host may run them too.
  const READS = new Set(['prompt-receipts', 'board-list', 'board-detail', 'board-evidence', 'secret-store', 'secret-unlock', 'state', 'constitution-status', 'interrupted-approval', 'direct-empty-reply-notice', 'schedule-history', 'local-agent-minimax-readback', 'models', 'refresh-all-models', 'efforts', 'providers', 'provider-models', 'earlier', 'chat', 'agent-chat', 'bot-task-read', 'run-stats', 'room-progress', 'group-rows', 'group-relay-replies', 'exchange', 'exchange-text', 'file-text', 'usage', 'schedules', 'memory-view', 'browser-wait', 'browser-result', 'diagnostics', 'diagnostics-log', 'diagnostics-clear', 'update-check', 'update-install', 'dsh-update-install', 'repo-stars', 'approval-answer', 'thinking', 'avatar-library', 'computer-system-status', 'computer-shot', 'local-agents', 'local-agent-models', 'browser-frame', 'hello', 'notices', 'avatar', 'room-chat', 'usage-summary', 'image', 'markdown-image', 'file-download', 'changes-check', 'deepseek-services', 'deepseek-synthesize'])

  async function setPrefs(body) {
    if (body.theme !== undefined) {
      if (typeof body.theme !== 'string' || !/^[a-z][\w-]{0,31}$/.test(body.theme)) throw invalid('Unknown theme')
      state.prefs.theme = body.theme
    }
    if (body.accent !== undefined) {
      if (body.accent === null || body.accent === '') delete state.prefs.accent
      else if (/^#[0-9a-f]{6}$/i.test(body.accent)) state.prefs.accent = body.accent
      else throw invalid('Accent must be a #rrggbb color')
    }
    if (body.motion !== undefined) {
      if (body.motion === null || body.motion === 'normal') delete state.prefs.motion
      else if (body.motion === 'quiet' || body.motion === 'lively') state.prefs.motion = body.motion
      else throw invalid('Motion must be quiet, normal or lively')
    }
    if (body.effects !== undefined) {
      if (body.effects === null || body.effects === 'full') delete state.prefs.effects
      else if (body.effects === 'reduced' || body.effects === 'off') state.prefs.effects = body.effects
      else throw invalid('Effects must be full, reduced or off')
    }
    if (body.layout !== undefined) {
      if (body.layout === null || body.layout === 'bubble') delete state.prefs.layout
      else if (body.layout === 'flat') state.prefs.layout = body.layout
      else throw invalid('Layout must be bubble or flat')
    }
    if (body.width !== undefined) {
      if (body.width === null || body.width === 80) delete state.prefs.width
      else if (Number.isInteger(body.width) && body.width >= 50 && body.width <= 100) state.prefs.width = body.width
      else throw invalid('Width must be a whole percent from 50 to 100')
    }
    if (body.flatWidth !== undefined) {
      if (body.flatWidth === null || body.flatWidth === 100) delete state.prefs.flatWidth
      else if (Number.isInteger(body.flatWidth) && body.flatWidth >= 50 && body.flatWidth <= 100) state.prefs.flatWidth = body.flatWidth
      else throw invalid('Flat text width must be a whole percent from 50 to 100')
    }
    if (body.defaultBotModel !== undefined) {
      // The model new Bots start on when a create names none. It resolves now, so the
      // saved ref is one the catalog served at save time; a create still re-checks it.
      if (body.defaultBotModel === null || body.defaultBotModel === '') delete state.prefs.defaultBotModel
      else if (rt.isLocalAgentRef?.(body.defaultBotModel) === true) throw invalid('A local agent cannot be the default model: a new Bot chooses to run on one when it is created')
      else state.prefs.defaultBotModel = await rt.resolveModel(body.defaultBotModel)
    }
    if (body.thinking !== undefined) {
      // A value this version does not know is ignored, not refused: the toggle
      // may grow more states later.
      if (body.thinking === true) state.prefs.thinking = true
      else if (body.thinking === false || body.thinking === null) delete state.prefs.thinking
    }
    if (body.expandSteps !== undefined) {
      if (body.expandSteps === true) state.prefs.expandSteps = true
      else if (body.expandSteps === false || body.expandSteps === null) delete state.prefs.expandSteps
    }
    if (body.enterToSend !== undefined) {
      if (body.enterToSend === false) state.prefs.enterToSend = false
      else if (body.enterToSend === true || body.enterToSend === null) delete state.prefs.enterToSend
    }
    if (body.backgroundAfterSec !== undefined) {
      const seconds = body.backgroundAfterSec
      if (seconds === null) delete state.prefs.backgroundAfterSec
      else if (Number.isInteger(seconds) && seconds >= 0 && seconds <= BACKGROUND_AFTER_MAX_SEC) state.prefs.backgroundAfterSec = seconds
      else throw invalid(`The background wait is 0 to ${BACKGROUND_AFTER_MAX_SEC} seconds`)
    }
    if (body.memoryAutoRecall !== undefined) {
      if (body.memoryAutoRecall === false) state.prefs.memoryAutoRecall = false
      else delete state.prefs.memoryAutoRecall
    }
    if (body.mainBotPreempt !== undefined) {
      if (body.mainBotPreempt === true) state.prefs.mainBotPreempt = true
      else if (body.mainBotPreempt === false || body.mainBotPreempt === null) delete state.prefs.mainBotPreempt
    }
    if (body.memoryLimits !== undefined) {
      const sizes = Object.entries(body.memoryLimits ?? {}).filter(([scope, size]) => MEMORY_LIMIT_SCOPES.has(scope) && Number.isInteger(size) && size >= MEMORY_LIMIT_MIN && size <= MEMORY_LIMIT_MAX)
      if (sizes.length === 0) delete state.prefs.memoryLimits
      else state.prefs.memoryLimits = { ...state.prefs.memoryLimits, ...Object.fromEntries(sizes) }
    }
    await rt.save()
    if (body.defaultBotModel !== undefined) await rt.syncRoomSessions?.()
  }

  const handle = async (endpoint, payload, signal, localSettings = false, userChannel = false) => {
    try {
      if (endpoint !== 'prompt-receipts' && endpoint !== 'board-list' && (endpoint !== 'state' || !payload?.since)) {
        const now = Date.now()
        rt.lastInteractiveClientAt = now
        globalThis.__dsbotLastInteractiveAt = now
      }
      rt.lastClientRequestAt = Date.now()
      const body = payload ?? {}
      await rt.refresh()
      const readOnly = rt.readOnly()
      if (readOnly !== undefined && !READS.has(endpoint)) return fail(readOnly, 'bot/read-only')
      switch (endpoint) {
        case 'prompt-receipts':
          if (!userChannel) return fail('Prompt receipts require the authenticated user channel.', 'bot/refused')
          await rt.load()
          try { return ok(await promptReceipts(rt, body, signal, userChannel)) }
          catch { return fail('Cannot verify this conversation receipt.', 'bot/refused') }
        case 'board-list':
        case 'board-detail':
        case 'board-evidence':
        case 'board-dispatch':
        case 'board-action': {
          if (!userChannel) return fail('Task board requires the authenticated user channel.', 'bot/refused')
          await rt.load()
          try { return ok(await rt.board.handle(endpoint, body, clientPrompt)) }
          catch (error) { return fail(String(error?.message || 'Task board unavailable'), 'bot/refused') }
        }
        case 'state': {
          const nowMs = Date.now()
          if (process.env.DS_BOT_APP !== '1' || nowMs - lastReportRefreshAt >= 8_000) {
            lastReportRefreshAt = nowMs
            Promise.resolve(rt.refreshUserReportIndex?.()).catch(error => rt.warn?.('ds-bot: recent report index refresh failed: %s', error))
          }
          if (typeof body.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)) uiLocale = body.locale
          if (readOnly === undefined) await rt.bootstrap()
          if (rt.cachedCatalog().length > 0) void rt.catalog().catch(() => {})
          else if (typeof body.locale === 'string' && (!body.since || body.since < 0)) {
            await Promise.race([
              rt.catalog().catch(() => {}),
              new Promise((resolve) => { const timer = setTimeout(resolve, 350); timer.unref?.() }),
            ])
          } else await rt.catalog()
          await rt.loadSecrets()
          const answer = liveAnswer()
          const incremental = userChannel && typeof body.partsKey === 'string' && body.avatars !== 'ref'
          if ((!incremental || rosterDelta.matches(body.partsKey)) && body.since === state.revision
            && (body.models === undefined || body.models === modelsKey())) {
            if (body.live === answer.key) return ok({ revision: state.revision, unchanged: true, liveKey: answer.key })
            return ok({ revision: state.revision, unchanged: true, liveKey: answer.key, ...answer.value })
          }
          // A phone asks for photos by reference and fetches each once (`avatar`).
          const out = { ...view(), liveKey: answer.key, ...answer.value }
          if (incremental) return ok(rosterDelta.encode(out, body.partsKey))
          return ok(body.avatars === 'ref' ? rt.slimAvatars(out) : out)
        }
        case 'models':
          await rt.catalog({ fresh: true })
          return ok({ modelsKey: modelsKey() })
        case 'refresh-all-models':
          return ok(await refreshAllModelCatalogs())
        case 'efforts':
          return ok(await rt.reasoningOf(String(body.ref ?? '')) ?? { efforts: [] })
        // A Turn's exact thinking time, from the timed stream in its events; `ms`
        // omitted when the stream carries no reasoning records.
        case 'thinking': {
          const sessionId = String(body.sessionId ?? '')
          const turn = Number(body.turn)
          if (!Number.isFinite(turn) || rt.selfOf(sessionId) === undefined) return ok(null)
          await rt.load()
          const ms = await rt.thinkingOf(sessionId, turn)
          return ok(ms === undefined ? {} : { ms })
        }
        case 'constitution-status': {
          await rt.load()
          const ids = typeof body.sessionId === 'string'
            ? [body.sessionId]
            : (ctx.get?.('agents')?.list?.() ?? []).map(agent => agent.session?.id).filter(id => typeof id === 'string' && rt.isBotSession(id))
          return ok({ sessions: ids.map(sessionId => ({ sessionId, botId: rt.selfOf(sessionId), ...(rt.constitutionGateStatus?.(sessionId) ?? { active: false, ready: false, reason: 'not_installed' }) })) })
        }
        // Model providers and their keys, for a window without DSH's own Models page.
        case 'providers':
          return ok(await rt.providersView())
        case 'provider-key':
          if (body.value === null) await rt.clearProviderKey(String(body.provider ?? ''))
          else await rt.setProviderKey(String(body.provider ?? ''), body.value)
          return ok(await rt.providersView())
        case 'provider-add':
          return ok(await rt.addProvider(body))
        case 'provider-models':
          return ok(await rt.discoverModels(body))
        case 'provider-models-save':
          return ok(await rt.saveProviderModels(body))
        case 'provider-context-window':
          await rt.load()
          return ok(await rt.setProviderContextWindow(body))
        case 'provider-remove':
          return ok(await rt.removeProvider(String(body.provider ?? '')))
        case 'duplicate-bot':
          await rt.load()
          return ok(await rt.duplicateBot(body.id))
        case 'set-prefs':
          await rt.load()
          await setPrefs(body)
          return ok(state.prefs)
        case 'exchange': {
          await rt.load()
          return ok(rt.exchangesOf(body.a, body.b))
        }
        case 'exchange-text': {
          await rt.load()
          const entry = (body.a !== undefined && body.b !== undefined ? rt.exchangeOf(body.id, body.a, body.b) : undefined)
            ?? state.exchanges.find(item => item.id === body.id)
          if (entry === undefined) return fail('This message is no longer kept', 'bot/stale')
          return ok(await rt.exchangeText(entry))
        }
        // A long Bot post's file (attachLong), for the group chat's "Show all".
        case 'file-text': {
          if (typeof body.file?.attachmentId !== 'string') return fail('No file named', 'bot/invalid')
          const read = await rt.fileText(body.file)
          return read === undefined ? fail('This file cannot be read here', 'bot/unavailable') : ok(read)
        }
        case 'earlier':
          await rt.load()
          return ok(await rt.earlierPage(String(body.sessionId ?? ''), body.cursor ?? undefined))
        case 'chat':
          await rt.load()
          if (body.handoffReview !== undefined) {
            const detail = await rt.readPartHandoffReview(String(body.botId ?? ''), body.handoffReview ?? {})
            return detail === undefined ? fail('No review in this private chat', 'bot/not-found') : ok(detail)
          }
          return ok(await rt.chatPage(String(body.botId ?? ''), body.cursor ?? undefined, body.steps === true, body.patrolReview === true))
        case 'interrupted-approval':
          await rt.load()
          return ok(await rt.interruptedApprovalOf(String(body.sessionId ?? ''), body.turn, body.endSeq))
        case 'direct-empty-reply-notice':
          await rt.load()
          return ok(await rt.directReplyNoticeOf(String(body.sessionId ?? ''), body.turn))
        // DSH's own whole-log figures for the current part of a Bot's chat, the ones its
        // status bar shows; a window without that bar shows them in the Bot's details.
        case 'run-stats': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          const projections = ctx.get?.('sessionProjections')
          if (projections === undefined) return ok(null)
          const sid = rt.chatOf(bot.id)
          const applyCustomPressure = (values) => {
            if (!values || typeof values !== 'object') return values
            const route = splitRef(bot.appliedModel ?? bot.model)
            const customWin = rt.customContextWindowOf?.({ botId: bot.id, sessionId: sid, provider: route?.provider, model: route?.model })
            const isLocal = rt.isLocalAgentRoute?.(route?.provider) === true || String(route?.provider ?? '').startsWith('local-')
            if (isLocal) {
              const localCtx = rt.localAgentContext?.(sid)
              const desktopWin = rt.desktopContextWindowOf?.({ provider: route?.provider, model: route?.model })?.contextWindow
              const effectiveWin = customWin ?? localCtx?.size ?? desktopWin ?? values.contextPressure?.contextWindow
              if (Number.isFinite(localCtx?.used) && Number.isFinite(effectiveWin) && effectiveWin > 0) {
                return {
                  ...values,
                  contextPressure: {
                    pressureTokens: localCtx.used,
                    projectedTokens: localCtx.used,
                    contextWindow: effectiveWin,
                  },
                }
              }
              // 本地 CLI 会话刚压缩或尚未上报首次真实上下文时，不展示 Direct API 全日志累加出的假 100%
              const next = { ...values }
              delete next.contextPressure
              return next
            }
            if (customWin === undefined) return values
            if (values.contextPressure && typeof values.contextPressure === 'object') {
              return { ...values, contextPressure: { ...values.contextPressure, contextWindow: customWin } }
            }
            return values
          }
          const warmAgent = ctx.get?.('agents')?.get?.(sid)
          if (warmAgent?.session) return ok(applyCustomPressure(projections.snapshot(warmAgent.session, RUN_STATS).values))
          const projCache = ctx.get?.('sessionProjectionCache')
          const persistence = ctx.get?.('sessionPersistence')
          if (projCache?.cachedSnapshot && typeof persistence?.stat === 'function') {
            try {
              const statRec = await persistence.stat(sid)
              if (statRec?.header) {
                const cached = projCache.cachedSnapshot(statRec.header, RUN_STATS)
                if (cached?.values) return ok(applyCustomPressure(cached.values))
              }
            } catch {}
          } else if (projCache?.cachedSnapshot && typeof ctx.get?.('sessionQuery')?.listSessions === 'function') {
            try {
              const rec = (await ctx.get('sessionQuery').listSessions()).find(r => r.header?.id === sid)
              if (rec?.persisted) {
                const cached = projCache.cachedSnapshot(rec.header, RUN_STATS)
                if (cached?.values) return ok(applyCustomPressure(cached.values))
              }
            } catch {}
          }
          const agent = await rt.resolveAgent(sid)
          return ok(applyCustomPressure(projections.snapshot(agent.session, RUN_STATS).values))
        }
        case 'usage':
          await rt.load()
          return ok(await rt.usageView({ timeZone: typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined }))
        case 'room-progress': {
          // Any part id of the group's own Session means the group itself.
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          return ok([...rt.roomProgress.entries()].filter(([, entry]) => entry.roomId === (room?.id ?? body.roomId)).map(([callId, entry]) => ({ callId, replies: rt.groupRows(entry.roomId, entry.from), speaking: entry.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id) })))
        }
        // Search a group's messages, newest first, each hit with its neighbours.
        // `before` (a seq) or `offset` continues into older hits.
        case 'group-search': {
          await rt.load()
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          if (room === undefined) return fail('Unknown group chat', 'bot/not-found')
          return ok(rt.groupSearch(room.id, body.query, { before: body.before, offset: body.offset }))
        }
        // Whether a turn's change review can still be opened: the Host serves a turn's
        // summary until its Session is disposed.
        case 'changes-check':
          return ok(rt.changesAvailable?.(String(body.sessionId ?? ''), Number(body.seq)) === true)
        // The rows a settled round of a group chat shows, from its book.
        case 'group-rows': {
          await rt.load()
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          const from = Number(body.from)
          const to = body.to === undefined ? undefined : Number(body.to)
          if (room === undefined || !Number.isInteger(from) || (to !== undefined && !Number.isInteger(to))) return ok({ rows: [], open: false, speaking: [] })
          const view = rt.groupRowsView(room.id, from, to, typeof body.anchor === 'string' ? body.anchor : undefined)
          // The newest call's rows grow while the group works; who is answering shows under them.
          const active = view.open && rt.roomActive(room.id)
          const speaking = active ? [...rt.roomProgress.values()].filter(round => round.roomId === room.id).flatMap(round => round.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id)) : []
          return ok({ ...view, active, speaking })
        }
        case 'group-relay-replies':
          await rt.load()
          return ok(rt.groupRelayReplies(body.sessionId, body.preview))
        case 'create-bot': {
          await rt.bootstrap()
          const bot = await rt.createBot({ name: body.name, role: body.role, color: body.color, instructions: body.instructions, brief: body.brief, avatar: body.avatar, model: body.model, effort: body.effort, contextWindow: body.contextWindow, workDir: body.workDir, permission: body.permission, section: body.section, sectionId: body.sectionId })
          return ok(bot)
        }
        case 'update-bot':
          await rt.load()
          return ok(await rt.updateBot(body.id, body))
        // Give up one wait for a hand-off that will not come back: only that sub-work
        // closes, with an explicit result for the work above it.
        case 'abandon-work':
          await rt.load()
          if (rt.abandonWork?.(String(body.id ?? '')) !== true) return fail('That wait is no longer open', 'bot/stale')
          return ok(true)
        // The repair card's Retry, once the user fixed what failed the Bot's turn.
        case 'resume': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          await rt.resumeBot(bot)
          return ok(true)
        }
        // The avatar library: photos the user imported once, kept beside the team.
        case 'avatar-library':
          await rt.load()
          return ok(await rt.avatarLibraryView({ offset: body.offset, limit: body.limit }))
        case 'avatar-import':
          await rt.load()
          return ok(await rt.avatarLibraryImport(Array.isArray(body.items) ? body.items : []))
        case 'avatar-delete':
          await rt.load()
          return ok(await rt.avatarLibraryDelete(String(body.id ?? '')))
        case 'delete-bot':
          await rt.load()
          await rt.deleteBot(body.id)
          return ok(view())
        case 'private-release':
          await rt.load()
          await rt.releaseArchive(String(body.id ?? ''))
          return ok(view())
        case 'set-main':
          await rt.load()
          await rt.setMain(body.id, body.main !== false, {
            primary: body.primary === true,
            replace: typeof body.replace === 'string' ? body.replace : undefined,
          })
          return ok(view())
        case 'create-room': {
          await rt.load()
          const room = await rt.createRoom({ members: Array.isArray(body.members) ? body.members : [], name: body.name, permission: body.permission, section: body.section, sectionId: body.sectionId, ...(typeof body.admin === 'string' ? { admin: body.admin } : {}) })
          if (body.greet === true) await rt.greetRoom(room.id).catch(error => rt.warn('ds-bot: greeting in %s failed: %s', room.name, error))
          return ok(room)
        }
        case 'update-room': {
          await rt.load()
          const { room, changes } = await rt.updateRoom(body.id, {
            name: body.name,
            notice: body.notice,
            mode: body.mode,
            admin: body.admin,
            members: Array.isArray(body.members) ? body.members : undefined,
            add: Array.isArray(body.add) ? body.add : undefined,
            remove: Array.isArray(body.remove) ? body.remove : undefined,
            workDir: body.workDir,
            permission: body.permission,
            section: body.section,
            sectionId: body.sectionId,
          })
          return ok({ room: view().rooms.find(entry => entry.id === room.id), changes })
        }
        // The user ticks, removes, or clears completed shared to-dos in the group's
        // details; members read and change the same list with the group_todo tool.
        case 'room-todo': {
          await rt.load()
          const room = rt.roomOf(String(body.roomId ?? ''))
          if (room === undefined) return fail('Unknown group chat', 'room/not-found')
          if (body.action === 'clear') {
            const removed = await rt.clearDoneRoomTodos(room.id)
            return ok({ removed: removed.length, todos: room.todos ?? [] })
          }
          if (body.action === 'remove') {
            const item = await rt.removeRoomTodo(room.id, String(body.id ?? ''))
            return ok({ item, todos: room.todos ?? [] })
          }
          const item = await rt.setRoomTodoDone(room.id, String(body.id ?? ''), typeof body.done === 'boolean' ? body.done : undefined)
          return ok({ item, todos: room.todos ?? [] })
        }
        case 'folders':
        case 'folder-pick':
        case 'folder-list':
          await rt.load()
          return ok(await rt.folderEndpoint(endpoint, body, signal))
        case 'team-workspace':
          await rt.load()
          return ok({ team: await rt.setTeamWorkspace(String(body.path ?? '')) })
        case 'add-agent':
          await rt.load()
          return ok(await rt.addAgent())
        case 'agent-chat':
          await rt.load()
          return ok(await rt.agentPage(String(body.agentId ?? ''), body.cursor ?? undefined, body.steps === true))
        case 'agent-session':
          await rt.load()
          return ok({ sessionId: await rt.createAgentSession(body.agentId, body.workspaceId) })
        case 'agent-adopt':
          await rt.load()
          return ok({ sessionId: await rt.adoptAgentSession(body.agentId, body.sessionId) })
        case 'agent-archive':
          await rt.load()
          await rt.archiveAgentSession(body.agentId, body.sessionId)
          return ok(true)
        case 'agent-rename':
          await rt.load()
          await rt.renameAgentSession(body.agentId, body.sessionId, body.title)
          return ok(true)
        case 'remove-agent':
          await rt.load()
          await rt.removeAgent(body.agentId)
          return ok(view())
        case 'set-flags':
          await rt.load()
          return ok(await rt.setFlags(body.id, body))
        case 'section-save':
          await rt.load()
          return ok(await rt.saveSection(body))
        case 'section-order':
          await rt.load()
          await rt.reorderSections(body.ids)
          return ok(view())
        case 'section-delete':
          await rt.load()
          await rt.deleteSection(body.id)
          return ok(view())
        case 'delete-room':
          await rt.load()
          await rt.deleteRoom(body.id)
          return ok(view())
        case 'approval-answer':
          rt.answerApproval(body.id, body.choice)
          return ok(true)
        // A stop that fails partway still parks the goal, or it wakes the admin again.
        case 'stop-member-work':
          try {
            return ok(await rt.stopMemberWork(String(body.roomId ?? ''), String(body.botId ?? '')))
          } finally {
            rt.goalUserStopped?.(String(body.roomId ?? ''))
          }
        case 'stop-room-work':
          try {
            return ok(await rt.stopRoomWork(String(body.roomId ?? '')))
          } finally {
            rt.goalUserStopped?.(String(body.roomId ?? ''))
          }
        case 'goal-draft': {
          await rt.load()
          const result = await rt.goalDraft(String(body.roomId ?? ''), body.text)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(view())
        }
        case 'goal-control': {
          await rt.load()
          const result = await rt.goalControl(String(body.roomId ?? ''), body)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(view())
        }
        // The task board's two panel actions. A note the user adds is kept on the task
        // and posted into the group as the user's own message that calls its owner, so
        // the Bot acts on it where the work runs, as if the user had typed it there.
        case 'task-note': {
          await rt.load()
          const roomId = String(body.roomId ?? '')
          const result = rt.taskNote(roomId, String(body.id ?? ''), body.text)
          if (result.error !== undefined) return fail(result.error, 'bot/refused')
          const bot = rt.botOf(result.task.botId)
          await rt.save()
          if (bot !== undefined) {
            await rt.sendUser({
              sessionId: roomId,
              content: [{ type: 'text', text: `@${bot.name} ${result.task.notes.at(-1).text}` }],
            })
          }
          return ok(view())
        }
        case 'task-cancel': {
          await rt.load()
          const result = rt.taskCancel(String(body.roomId ?? ''), String(body.id ?? ''))
          if (result.error !== undefined) return fail(result.error, 'bot/refused')
          await rt.save()
          return ok(view())
        }
        case 'stop-chat':
          return ok(await rt.stopChat(String(body.botId ?? ''), { reviewTurn: body.reviewTurn, reviewSessionId: body.reviewSessionId, reviewQuery: body.reviewQuery === true, reviewOriginalId: body.reviewOriginalId, reviewRequestId: body.reviewRequestId, approval: body.approval }))
        case 'stop-agent':
          return ok(await rt.stopAgent(String(body.agentId ?? '')))
        case 'dismiss-question': {
          const { sessionId, questionId } = body
          if (typeof sessionId !== 'string' || sessionId === ''
              || (questionId !== undefined && (typeof questionId !== 'string' || questionId === '')))
            return fail('Nothing to dismiss', 'bot/invalid')
          await rt.load()
          const question = rt.own(state.questions, sessionId)
          if (question === undefined) {
            if (miniMaxQuestions.has(sessionId)) return ok(miniMaxQuestions.respond(sessionId, questionId, null))
            return questionId === undefined ? ok(true) : fail('This question is no longer open', 'bot/stale')
          }
          if (questionId !== undefined) {
            if (question.id !== questionId) return fail('This question is no longer open', 'bot/stale')
          } else {
            // Older clients can dismiss the ordinary card in the current private part.
            const botId = rt.chatOwners.get(sessionId)
            if (botId === undefined || rt.chatOf(botId) !== sessionId || rt.groupOwners.has(sessionId))
              return fail('This question is no longer open', 'bot/stale')
          }
          rt.closeCard(sessionId, question, 'dismissed')
          delete state.questions[sessionId]
          await rt.save()
          return ok(true)
        }
        case 'dismiss-view':
          await rt.load()
          if (rt.own(state.views, body.sessionId) !== undefined) {
            rt.closeCard(body.sessionId, state.views[body.sessionId], 'dismissed')
            delete state.views[body.sessionId]
            await rt.save()
          }
          return ok(true)
        case 'secret-set':
        case 'secret-allow':
        case 'secret-cancel':
        case 'secret-update':
        case 'secret-delete':
        case 'secret-store':
        case 'secret-unlock':
        case 'secret-encrypt':
        case 'secret-decrypt':
          await rt.load()
          return ok(await rt.secretEndpoint(endpoint, body))
        case 'connector-connect':
        case 'connector-disconnect':
        case 'connector-retry':
        case 'connector-sign-in-code':
        case 'connector-cancel':
        case 'connector-client':
        case 'connector-set':
        case 'connector-add':
        case 'connector-remove':
        case 'connector-import-scan':
        case 'connector-import':
        case 'connector-request-cancel':
        case 'mail-account-add':
        case 'mail-account-remove':
        case 'mail-rule-set':
        case 'mail-send-answer':
        case 'mail-sign-in-code':
          await rt.load()
          return ok(await rt.connectorEndpoint(endpoint, body))
        case 'phone-set':
        case 'phone-pair':
        case 'phone-pair-cancel':
        case 'phone-remove':
          return ok(await rt.phoneEndpoint(endpoint, body))
        case 'mcp-set':
        case 'mcp-client-add':
        case 'mcp-client-update':
        case 'mcp-client-remove':
          await rt.load()
          return ok(await rt.mcpEndpoint(endpoint, body))
        case 'capability-save':
        case 'capability-delete':
        case 'capability-approve':
        case 'bot-capability':
          await rt.load()
          return ok(await rt.capabilityEndpoint(endpoint, body))
        case 'schedules':
        case 'schedule-create':
        case 'schedule-delete':
        case 'schedule-pause':
        case 'schedule-history':
          await rt.load()
          return ok(await rt.scheduleEndpoint(endpoint, body))
        case 'memory-view':
        case 'memory-ask':
        case 'memory-pin':
        case 'memory-tidy-undo':
        case 'memory-layer':
        case 'memory-move':
        case 'memory-forget':
        case 'memory-history':
        case 'memory-restore':
          await rt.load()
          return ok(await rt.memoryEndpoint(endpoint, body))
        case 'learning-answer':
          await rt.load()
          return ok(await rt.learningEndpoint(endpoint, body, userChannel))
        // The mobile API (mobile.js).
        case 'hello':
        case 'notices':
        case 'avatar':
        case 'room-chat':
        case 'image':
        case 'file-download':
        case 'markdown-image':
        case 'usage-summary':
        case 'memory-edit':
        case 'memory-add':
          await rt.load()
          return ok(await rt.mobileEndpoint(endpoint, body))
        case 'answer-question': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          if (miniMaxQuestions.has(body.sessionId) && rt.own(state.questions, body.sessionId) === undefined) {
            if (body.answer === null) return fail('Choose one option on the MiniMax question.', 'bot/invalid')
            return ok(miniMaxQuestions.respond(body.sessionId, body.questionId, body.answer))
          }
          return ok(await rt.answerQuestion(body.sessionId, body.questionId, body.answer))
        }
        case 'view-reply': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          return ok(await rt.answerView(body.sessionId, body.viewId, body.action, body.values))
        }
        // A photo for the next `send`, one per call: a phone's link carries a few MB per
        // message, so photos travel one by one and the message names them.
        case 'stage-image': {
          const mediaType = String(body.mediaType ?? '')
          const data = typeof body.data === 'string' ? body.data : ''
          if (!STAGED_TYPES.has(mediaType) || data === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return fail('This is not a photo DS Bot can send', 'bot/invalid')
          const now = Date.now()
          for (const [id, entry] of staged) if (entry.at < now - STAGED_MS) staged.delete(id)
          const id = randomUUID()
          staged.set(id, { mediaType, data, at: now })
          return ok({ id })
        }
        case 'send':
          return await clientPrompt(body)
        case 'btw-delete': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '' || typeof body.cardId !== 'string' || body.cardId === '') return fail('Nothing to delete', 'bot/invalid')
          await rt.load()
          return ok(await rt.btwDelete({ sessionId: body.sessionId, cardId: body.cardId }))
        }
        // Side chats in the Bot's panel: each question is an aside on a fresh
        // snapshot of this Bot's private chat; the earlier finished pairs of
        // that chat ride along. Nothing is written into the Session.
        case 'side-new': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to open', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideNew({ sessionId: body.sessionId }))
        }
        case 'side-ask': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to ask', 'bot/invalid')
          if (body.chatId !== undefined && typeof body.chatId !== 'string') return fail('Nothing to ask', 'bot/invalid')
          if (String(body.text ?? '').trim() === '') return fail('Write a question.', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideAsk({ sessionId: body.sessionId, chatId: body.chatId, recent: body.recent === true, text: String(body.text) }))
        }
        case 'side-cancel': {
          if (typeof body.chatId !== 'string' || body.chatId === '' || typeof body.entryId !== 'string' || body.entryId === '') return fail('Nothing to cancel', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideCancel({ chatId: body.chatId, entryId: body.entryId }))
        }
        case 'side-close': {
          if (typeof body.chatId !== 'string' || body.chatId === '') return fail('Nothing to close', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideClose({ chatId: body.chatId }))
        }
        case 'update-check': {
          const fresh = body.fresh === true
          return ok({ ...(await rt.updateCheck({ fresh })), dsh: (await rt.dshUpdateCheck?.({ fresh })) ?? null })
        }
        case 'update-install':
          return ok(rt.updateStart())
        case 'dsh-update-install':
          return ok(rt.dshUpdateStart?.())
        case 'repo-stars':
          return ok(await rt.repoStars())
        case 'browser-frame': {
          if (rt.browserFrame === undefined && rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          const frame = typeof rt.browserFrame === 'function' ? await rt.browserFrame(String(body.botId ?? '')) : undefined
          if (frame === undefined) return fail('This Bot has no open browser', 'bot/not-found')
          return ok(frame)
        }
        // The Desktop window's long poll for read_browser, and its answers.
        case 'browser-wait': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : ''
          if (clientId === '') return fail('A browser poll needs a clientId', 'bot/invalid')
          await rt.load()
          const requests = await rt.browserChannel.wait(clientId, rt.browserOpen(body.open))
          return ok({ requests, holds: rt.browserChannel.holdSnapshot() })
        }
        case 'browser-result':
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          return ok(rt.browserChannel.result(body))
        case 'browser-takeover': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          // Taking over a handoff keeps its reason, note, and call, so its card stays up.
          const asked = rt.browserChannel.holdOf(botId)
          rt.browserChannel.setHold(botId, asked?.callId !== undefined
            ? { by: 'user', reason: asked.reason, note: asked.note, callId: asked.callId, ...(asked.sessionId !== undefined ? { sessionId: asked.sessionId } : {}) }
            : { by: 'user', reason: 'takeover', note: 'The user is controlling this browser.' })
          return ok(true)
        }
        // A card's 'done' or 'skip' says how the handoff went. The panel's Give back
        // sends no outcome, so its reply only says that control returned to the Bot.
        case 'browser-give-back': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          if (body.outcome !== undefined && !['done', 'skip', 'returned'].includes(body.outcome)) return fail('Nothing to send', 'bot/invalid')
          const hold = rt.browserChannel.holdOf(botId)
          if (hold === null) return fail('This browser is not held', 'bot/forbidden')
          if (body.callId !== undefined && body.callId !== hold.callId) return fail('This handoff is no longer open', 'bot/stale')
          // Claim the hold before queueing so a second answer is refused.
          rt.browserChannel.setHold(botId, null)
          if (hold.callId === undefined) return ok(true)
          try {
            // The answer goes back to the thread that raised the handoff: a background
            // part the user was not reading must not be answered in the foreground chat.
            const sessionId = threadCurrentOfPart(rt.botOf(botId), hold.sessionId) ?? rt.chatOf(botId)
            const reply = handoffReply(hold, body.outcome)
            await rt.ensureCapabilities(sessionId)
            const agent = await rt.resolveAgent(sessionId)
            agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: reply.source }))
            await ctx.sessions.flush(agent.session)
          } catch (error) {
            if (rt.browserChannel.holdOf(botId) === null) rt.browserChannel.setHold(botId, hold)
            throw error
          }
          return ok(true)
        }
        case 'browser-stop': {
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          const sessionId = rt.chatOf(botId)
          if (sessionId && rt.live.get(sessionId)?.turn !== undefined) {
            const agent = await rt.resolveAgent(sessionId)
            agent.cancel({ kind: 'user' })
          }
          for (const room of Object.values(rt.state.rooms ?? {})) {
            if (room.members?.includes(botId)) await rt.stopMemberWork?.(room.id, botId)
          }
          rt.browserChannel?.setHold(botId, { by: 'user', reason: 'stopped', note: 'The user is controlling this browser.' })
          return ok(true)
        }
        case 'im-add':
        case 'im-update':
        case 'im-remove':
        case 'im-pair':
        case 'im-unpair':
        case 'im-chat':
        case 'im-retry':
        case 'im-login-start':
        case 'im-login-wait':
          await rt.load()
          return ok(await rt.imEndpoint(endpoint, body))
        case 'local-agent-minimax-readback':
        case 'local-agents':
        case 'local-agent-models':
        case 'local-agent-refresh':
        case 'local-agent-add':
        case 'local-agent-update':
        case 'local-agent-remove':
        case 'local-agent-context-window':
        case 'local-agent-agy-save-slot':
        case 'local-agent-agy-switch-slot':
        case 'local-agent-agy-login-slot':
        case 'local-agent-agy-clear-slot':
          await rt.load()
          return ok(await rt.localAgentsEndpoint(endpoint, body, localSettings))
        case 'bot-new-part': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.newPart(rt.chatOf(bot.id)))
        }
        case 'bot-open-part': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.switchPart(bot.id, String(body.sessionId ?? '')))
        }
        case 'bot-stop-task': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.stopTask(bot.id, String(body.taskId ?? '')))
        }
        case 'bot-task-send': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          const taskId = String(body.taskId ?? '')
          const task = (bot.tasks ?? []).find(item => item?.id === taskId)
          if (task === undefined) return fail('Unknown task', 'bot/not-found')
          const text = String(body.text ?? '').trim()
          if (text === '') return fail('Message text is required', 'bot/invalid')
          return ok(await rt.deliverToTask(taskId, { text, role: 'task-followup', note: 'User follow-up' }))
        }
        case 'bot-task-read': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.taskPage(bot.id, String(body.taskId ?? ''), body.cursor, body.steps === true))
        }
        case 'deepseek-services':
        case 'deepseek-services-config':
        case 'deepseek-synthesize':
          return ok(await rt.deepseekEndpoint(endpoint, body, signal))
        case 'diagnostics':
          await rt.load()
          return ok(await rt.diagnostics.report(body))
        case 'diagnostics-log':
          return ok(await rt.diagnostics.logText())
        case 'diagnostics-clear':
          await rt.diagnostics.clear()
          return ok(true)
        default:
          if (endpoint.startsWith('computer-')) {
            await rt.load()
            return ok(await rt.computerEndpoint(endpoint.slice('computer-'.length), body))
          }
          return fail(`Unknown endpoint ${endpoint}`, 'bot/not-found')
      }
    } catch (error) {
      const code = errorCode(error)
      const message = error?.message ?? String(error)
      if (code === 'bot/internal') rt.noteFailure({ source: 'api', text: `${endpoint}: ${message}`, code: error?.code ?? error?.name, stack: error?.stack })
      return fail(message, code)
    }
  }

  rt.channelCall = handle
  rt.phoneServe(handle)

  // How a user message reaches a Session: a Bot id, a group chat's id, or an earlier
  // part of either resolves to its current part. `content` is the prompt blocks DSH
  // takes (text, image, file receipts); `requestId` lands on the message's source.
  function ownThreadTarget(ref, past = rt.pastOwners.get(ref)) {
    if (rt.botOf(ref)) return rt.chatOf(ref)
    const taskOwner = rt.taskOwners?.get(ref)
    if (taskOwner !== undefined) {
      if (taskOwner.roomId !== undefined) {
        const room = rt.roomOf(taskOwner.roomId)
        return room === undefined ? undefined : rt.sessionOfRoom(room)
      }
      return rt.chatOf(taskOwner.botId)
    }
    if (past !== undefined && past.roomId === undefined) {
      const bot = rt.botOf(past.botId)
      if (threadOfPart(bot, ref)?.thread === 'task') return rt.chatOf(past.botId)
      return threadCurrentOfPart(bot, ref) ?? rt.chatOf(past.botId)
    }
    return undefined
  }

  const sendTarget = ref => {
    const past = rt.pastOwners.get(ref)
    const room = rt.roomOf(ref)
    return ownThreadTarget(ref, past)
      ?? (room !== undefined ? rt.sessionOfRoom(room)
        : past !== undefined ? rt.sessionOfRoom(rt.roomOf(past.roomId)) : ref)
  }

  // Owner-authenticated browser, phone, and native prompts into this DS Bot
  // team share one workspace ledger. Other native principals and IM/schedule
  // deliveries keep their own ingress scopes.
  const clientPromptKey = id => promptContentIdentity({ channel: 'ds-bot/client-send', id }).sha256
  const promptOwner = ref => {
    const taskOwner = rt.taskOwners?.get(ref)
    if (taskOwner !== undefined) return taskOwner.roomId ?? taskOwner.botId
    const past = rt.pastOwners.get(ref) ?? rt.groupOwners.get(ref)
    if (past?.botId && past?.roomId && rt.groupOwners.has(ref)) return `group-member:${past.roomId}:${past.botId}`
    if (past?.botId && past?.roomId) {
      const room = rt.roomOf(past.roomId)
      if ((room?.segments?.[past.botId] ?? []).some(seg => seg?.sessionId === ref)) return `group-member:${past.roomId}:${past.botId}`
      return past.roomId
    }
    return rt.botOf(ref)?.id ?? rt.roomOf(ref)?.id ?? rt.chatOwners.get(ref) ??
      rt.roomOwners.get(ref) ?? past?.roomId ?? past?.botId ?? ref
  }
  const legacyPromptOwner = ref => rt.botOf(ref)?.id ?? rt.pastOwners.get(ref)?.botId ?? rt.roomOf(ref)?.id ?? ref

  function savedClientPrompts() {
    const ledger = state.clientPromptClaims
    if (ledger === undefined) return undefined
    if (ledger?.version !== 1 || !ledger.claims || typeof ledger.claims !== 'object' || Array.isArray(ledger.claims)) throw promptUnverified()
    return ledger
  }

  async function recoverClientPrompts() {
    const ledger = savedClientPrompts() ?? { version: 1, claims: Object.create(null), scanned: Object.create(null), complete: false }
    const { claims } = ledger
    const scanned = ledger.scanned ??= Object.create(null)
    const sessions = new Map([
      ...rt.chatOwners,
      ...rt.roomOwners,
      ...[...rt.taskOwners].map(([id]) => [id, promptOwner(id)]),
      ...[...rt.pastOwners].map(([id]) => [id, promptOwner(id)]),
      ...[...rt.groupOwners].map(([id]) => [id, promptOwner(id)]),
    ])
    for (const bot of state.privateArchives ?? []) {
      sessions.set(bot.sessionId ?? bot.id, bot.id)
      for (const part of bot.segments ?? []) sessions.set(part.sessionId, bot.id)
    }
    const query = ctx.get('sessionQuery')
    const stop = clientPromptRecoveryStop.signal
    const errors = []
    try {
      const pending = []
      for (const [sessionId, owner] of sessions) {
        if (!sessionId || !owner) continue
        const was = scanned[sessionId]
        if (was && was.owner !== owner) throw promptUnverified()
        if (was?.done) continue
        pending.push([sessionId, was ?? { owner, floor: -1 }])
      }
      // One exact passive snapshot per session. A timeout applies to one
      // journal read; the number of unrelated chats cannot exhaust it.
      const readSession = async ([sessionId, scan]) => {
        const timeout = AbortSignal.timeout(30_000)
        const signal = AbortSignal.any([stop, timeout])
        try {
          return await query.observeSession(sessionId, { signal, projectionMode: 'none' })
        } catch (error) {
          if (stop.aborted) stop.throwIfAborted()
          if (timeout.aborted) throw promptHistoryPending()
          if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND' && scan.floor < 0 && scan.throughSeq === undefined) return undefined
          throw error
        }
      }
      // Keep deterministic ownership fold order, release every observation,
      // and limit the number of cold log snapshots retained simultaneously.
      for (let i = 0; i < pending.length; i += 4) {
        stop.throwIfAborted()
        const batch = pending.slice(i, i + 4)
        const reads = await Promise.allSettled(batch.map(readSession))
        try {
          for (const [offset, [sessionId, scan]] of batch.entries()) {
            stop.throwIfAborted()
            const result = reads[offset]
            if (result.status === 'rejected') throw result.reason
            const observation = result.value
            if (!observation || observation.header.cwd === undefined) {
              if (scan.floor >= 0 || scan.throughSeq !== undefined) throw promptUnverified()
            } else {
              if (observation.header.origin === 'subagent') throw promptUnverified()
              const through = scan.throughSeq ?? observation.cursor
              if (through > observation.cursor || through < scan.floor) throw promptUnverified()
              const before = scan.beforeSeq ?? through + 1
              for (let seq = Math.min(through + 1, before) - 1; seq > scan.floor; seq--) {
                const event = observation.events[seq]
                const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted
                  : event.type === 'user/message' ? [event.data.message ?? event.data] : []
                for (const message of messages) {
                  const source = message.source
                  if (source?.kind !== 'user' || typeof source.rpcId !== 'string' || source.principal !== undefined) continue
                  const saved = source.clientIntentIdentity
                  const key = clientPromptKey(source.rpcId)
                  const old = claims[key]
                  if (saved?.version !== 1 || !/^[0-9a-f]{64}$/.test(saved.sha256)) {
                    if (!old) claims[key] = { owner: scan.owner, sessionId, messageId: message.id, unattributed: true }
                    else if (old.unattributed && (old.sessionId !== sessionId || old.messageId !== message.id)) old.ambiguous = true
                    continue
                  }
                  if (old && !old.unattributed && (old.owner !== scan.owner || old.sha256 !== saved.sha256 || old.messageId !== message.id)) {
                    claims[key] = { conflict: true }
                  } else if (!old || old.unattributed) {
                    claims[key] = { owner: scan.owner, sessionId, sha256: saved.sha256, messageId: message.id, admitted: true, historical: true }
                  }
                }
              }
              scan.throughSeq = through
            }
            scan.done = true
            scanned[sessionId] = scan
          }
        } finally {
          for (const read of reads) if (read.status === 'fulfilled') read.value?.[Symbol.dispose]()
        }
      }
    } catch (error) {
      errors.push(error)
    }
    ledger.complete = errors.length === 0
    state.clientPromptClaims = ledger
    try {
      await rt.save({ required: true })
      if (state.clientPromptClaims !== ledger) throw promptUnverified()
    } catch (error) {
      ledger.complete = false
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Could not recover or save prompt history')
    return ledger
  }

  const readClientPromptLedger = () => clientPromptRecovery ??
    (savedClientPrompts()?.complete ? savedClientPrompts() : (clientPromptRecovery = recoverClientPrompts()
      .finally(() => { clientPromptRecovery = undefined })))

  async function guardOwnerPrompt({ ref, resolveTarget, requestId, identityFor, legacy, prepare, admit, acknowledged }) {
    const key = clientPromptKey(requestId)
    const execute = async () => {
      const ledger = await readClientPromptLedger()
      clientPromptRecoveryStop.signal.throwIfAborted()
      if (rt.readOnly() !== undefined) throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
      const owner = promptOwner(ref)
      const sessionId = resolveTarget()
      const intentIdentity = identityFor(owner)
      const prior = ledger.claims[key]
      if (prior?.unattributed) {
        // The old raw RID locates review evidence inside this local owner scope;
        // it does not identify a new owner or prove a replay is the same input.
        if (prior.ambiguous || prior.owner !== owner || !legacy?.content.every(part => part?.type === 'text')) throw promptUnverified()
        if (await acknowledgeSentUser(prior.sessionId, requestId, undefined, true, legacy)) return acknowledged()
        throw promptUnverified()
      }
      if (prior?.conflict || prior && prior.owner !== owner) throw promptConflict()
      const aliases = prior?.historical ? [owner, prior.sessionId, legacyPromptOwner(ref)] : [owner]
      if (prior && !aliases.some(alias => identityFor(alias).sha256 === prior.sha256)) throw promptConflict()
      if (prior?.admitted) return acknowledged()
      // A reservation may predate a crash or failed persistence. Never route it
      // to a different part while its original enqueue outcome is unknown.
      const receipt = prior && await acknowledgeSentUser(prior.sessionId, requestId, intentIdentity, true)
      if (receipt) {
        if (state.clientPromptClaims !== ledger || ledger.claims[key] !== prior) throw promptUnverified()
        if (receipt.pending) {
          const agent = ctx.get('agents')?.get(prior.sessionId)
          if (typeof agent?.retryUnclaimedPersistenceFailure !== 'function') {
            throw Object.assign(new Error('The original prompt is saved, but its pending turn cannot be resumed now. Keep the same request ID.'), { code: 'bot/persistence-unconfirmed' })
          }
          // Release only the matching still-unclaimed pre-step persistence hold.
          agent.retryUnclaimedPersistenceFailure(requestId)
        }
        prior.admitted = true
        return acknowledged()
      }
      if (prior && prior.sessionId !== sessionId) throw promptUnverified()
      const prepared = await prepare?.(intentIdentity)
      if (prepared?.skip !== undefined) return prepared.skip
      const claim = prior ?? { owner, sessionId, sha256: intentIdentity.sha256, admitted: false }
      if (!prior || prior.persisted !== true) {
        ledger.claims[key] = claim
        try { await rt.save({ required: true }) } catch (error) {
          if (ledger.claims[key] === claim) delete ledger.claims[key]
          throw error
        }
        claim.persisted = true
      }
      if (state.clientPromptClaims !== ledger || ledger.claims[key] !== claim) throw promptUnverified()
      const result = await admit(intentIdentity, prepared?.content, sessionId, claim)
      claim.admitted = true
      if (state.clientPromptClaims !== ledger || ledger.claims[key] !== claim) throw promptUnverified()
      return result
    }
    const previous = clientPromptWrites.get(key)
    const result = (previous ?? Promise.resolve()).catch(() => {}).then(execute)
    clientPromptWrites.set(key, result)
    try { return await result } finally {
      if (clientPromptWrites.get(key) === result) clientPromptWrites.delete(key)
    }
  }

  async function clientPrompt(body) {
    const text = String(body.text ?? '').trim()
    const ids = Array.isArray(body.images) ? body.images.map(String) : []
    const ref = body.sessionId
    if ((text === '' && ids.length === 0) || typeof ref !== 'string') return fail('Nothing to send', 'bot/invalid')
    await rt.load()
    const requestId = typeof body.requestId === 'string' && body.requestId.length > 0 ? body.requestId : randomUUID()
    const replyIntent = peerReplyIntent(body.peerReplyIntent)
    if (replyIntent !== undefined && rt.roomOf(ref) !== undefined) throw invalid('Peer reply audience is for a Bot own chat; group replies stay in their group.')
    return guardOwnerPrompt({
      ref, resolveTarget: () => sendTarget(ref), requestId, acknowledged: () => ok(true),
      legacy: ids.length === 0 ? { content: [{ type: 'text', text }], replyIntent } : undefined,
      identityFor: target => promptContentIdentity({ target, text, images: ids, ...(replyIntent === undefined ? {} : { peerReplyIntent: replyIntent }) }),
      prepare: async intentIdentity => {
        const images = ids.map(id => staged.get(id))
        if (images.some(entry => entry === undefined)) {
          if (await acknowledgeSentUser(ref, requestId, intentIdentity)) return { skip: ok(true) }
          return { skip: fail('A photo did not arrive. Send it again.', 'bot/stale') }
        }
        return { content: [
          ...(text === '' ? [] : [{ type: 'text', text }]),
          ...images.map(({ mediaType, data }) => ({ type: 'image', mediaType, data })),
        ] }
      },
      admit: async (intentIdentity, content, sessionId, claim) => {
        const actualSessionId = await rt.sendUser({ sessionId: ref, admissionSessionId: sessionId, requestId, intentIdentity,
          peerReplyIntent: replyIntent, content })
        if (typeof actualSessionId === 'string' && actualSessionId.length > 0 && claim) claim.sessionId = actualSessionId
        for (const id of ids) staged.delete(id)
        return ok(true)
      },
    })
  }

  ctx.on('session/ds-bot-owner-prompt', async (request, next) => {
    await rt.refresh()
    const ref = request.sessionId
    const managed = rt.chatOwners.has(ref) || rt.roomOwners.has(ref) ||
      rt.taskOwners?.has(ref) || rt.groupOwners.has(ref) || rt.pastOwners.has(ref)
    if (!managed) return undefined
    if (rt.readOnly() !== undefined) throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    return guardOwnerPrompt({
      ref, resolveTarget: () => ref, requestId: request.requestId, acknowledged: () => ({ accepted: true }),
      legacy: { content: request.content, replyIntent: request.peerReplyIntent },
      identityFor: target => promptContentIdentity({
        target, nativeContent: request.content, mode: request.mode,
        clientTimeZone: request.clientTimeZone, peerReplyIntent: request.peerReplyIntent,
      }),
      admit: intentIdentity => {
        const forward = () => next({ ...request, [PROMPT_INTENT_METADATA]: intentIdentity })
        const botId = rt.chatOwners.get(ref)
        if (!rt.board || !botId || rt.groupOwners.has(ref) || rt.taskOwners?.has(ref)) return forward()
        return rt.board.transmit({ source: 'user', inputId: request.requestId, botId, sessionId: ref,
          text: request.content.filter(block => block.type === 'text').map(block => block.text).join('\n') }, forward)
      },
    })
  })

  // 只查请求明确指向的会话。旧 part/Bot 别名另查同一个 own-chat 的登记 parts；
  // 显式新 session 不继承其他 session 的 RID，群成员私聊也不会混入群本体。
  const receiptTargets = ref => {
    const current = sendTarget(ref)
    const ids = new Set([current])
    if (ref === current) return [...ids]
    const past = rt.pastOwners.get(ref)
    const taskOwner = rt.taskOwners?.get(ref)
    const bot = rt.botOf(ref) ?? (taskOwner?.roomId === undefined && taskOwner?.botId !== undefined ? rt.botOf(taskOwner.botId) : undefined)
      ?? (past?.roomId === undefined && past?.botId !== undefined ? rt.botOf(past.botId) : undefined)
    if (bot !== undefined) {
      ids.add(ref)
      for (const part of bot.segments ?? []) ids.add(part.sessionId)
      for (const task of bot.tasks ?? []) {
        if (task?.roomId === undefined) {
          if (task?.sessionId) ids.add(task.sessionId)
          for (const seg of task?.segments ?? []) if (seg?.sessionId) ids.add(seg.sessionId)
        }
      }
    } else {
      const room = rt.roomOf(ref) ?? (taskOwner?.roomId !== undefined ? rt.roomOf(taskOwner.roomId) : undefined)
        ?? (past?.roomId !== undefined ? rt.roomOf(past.roomId) : undefined)
      if (room !== undefined) for (const part of room.parts ?? []) ids.add(part.sessionId)
    }
    const ordered = bot !== undefined || (past?.roomId !== undefined && past?.botId === undefined) || taskOwner !== undefined
      ? [ref, ...ids] : [...ids]
    return [...new Set(ordered)].filter(id => typeof id === 'string' && id.length > 0)
  }

  async function acknowledgeSentUser(ref, requestId, intentIdentity, exactSession = false, legacy) {
    const signal = AbortSignal.timeout(30_000)
    for (const sessionId of exactSession ? [ref] : receiptTargets(ref)) {
      signal.throwIfAborted()
      const session = exactSession ? undefined : ctx.sessions.get(sessionId)
      let observed = session?.snapshotEvents() ?? []
      if (session === undefined) {
        let beforeSeq
        let throughSeq
        const pages = []
        while (true) {
          const page = await ctx.sessionController.events({
            address: { kind: 'session', sessionId }, maxMessages: 256,
            ...(throughSeq === undefined ? {} : { throughSeq }),
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
          }, signal)
          throughSeq ??= page.cursor
          const events = page.records.filter(record => record.type === 'event').map(record => record.event)
          pages.unshift(events)
          if (!page.hasMore) break
          const next = events[0]?.seq
          if (!Number.isSafeInteger(next) || beforeSeq !== undefined && next >= beforeSeq) throw new Error('Prompt receipt history did not advance')
          beforeSeq = next
        }
        observed = pages.flat()
      }
      let matching = observed.flatMap(event => promptRequestMessagesFromEvent(event, requestId))
      if (legacy) matching = matching.filter(message => message.source?.principal === undefined && message.source?.clientIntentIdentity === undefined)
      const verdict = legacy
        ? promptRequestVerdict(matching, requestId, promptContentIdentity(legacy.content), 'promptIdentity', legacy.content)
        : promptRequestVerdict(matching.filter(message => message.source?.clientIntentIdentity !== undefined), requestId, intentIdentity, 'clientIntentIdentity')
      if (verdict === 'absent') continue
      if (verdict === 'conflict') throw Object.assign(new Error('This request ID already belongs to different content. Use a new request ID for a new message.'), { code: 'bot/request-conflict' })
      if (verdict !== 'same') throw Object.assign(new Error('The original request exists, but its attachment identity cannot be verified. Keep it for review; no new input was admitted.'), { code: 'bot/request-unverified' })
      if (legacy && matching.some(message => promptContentIdentity(peerReplyIntent(message.source?.peerReplyIntent) ?? null).sha256 !==
        promptContentIdentity(peerReplyIntent(legacy.replyIntent) ?? null).sha256)) throw promptConflict()
      const attached = ctx.sessions.get(sessionId) ?? session
      if (attached !== undefined && await ctx.sessions.flush(attached) !== true) throw Object.assign(new Error('Prompt persistence was not acknowledged; check the same original request.'), { code: 'bot/persistence-unconfirmed' })
      if (exactSession && intentIdentity !== undefined) {
        const original = matching.find(message => message.source?.clientIntentIdentity?.sha256 === intentIdentity.sha256)
        const event = original && observed.find(entry => promptRequestMessagesFromEvent(entry, requestId).some(message => message.id === original.id))
        const persistence = ctx.get('sessionPersistence')
        if (!event || persistence === undefined) throw promptUnverified()
        const handle = await persistence.open(sessionId, 'read', { signal })
        try {
          const { events: [stored] } = await handle.read(event.seq, 1, { signal })
          if (stored?.seq !== event.seq || stored.type !== event.type) throw promptUnverified()
          const receipt = promptRequestMessagesFromEvent(stored, requestId).find(message => message.id === original.id)
          if (!receipt || receipt.source?.clientIntentIdentity?.sha256 !== intentIdentity.sha256 ||
              receipt.source?.promptIdentity?.sha256 !== original.source?.promptIdentity?.sha256 ||
              promptContentIdentity(receipt.content).sha256 !== promptContentIdentity(original.content).sha256 ||
              promptContentIdentity(peerReplyIntent(receipt.source?.peerReplyIntent) ?? null).sha256 !==
                promptContentIdentity(peerReplyIntent(original.source?.peerReplyIntent) ?? null).sha256) throw promptUnverified()
        } finally {
          await handle.close()
        }
        // Apply the standard inbox splice records to the observed session cut.
        // An already claimed or removed request keeps its ordinary acknowledgement.
        const pending = { 'next-turn': [], 'next-step': [] }
        let claimed = false
        for (const entry of observed) {
          if (entry.type === 'user/message' && promptRequestMessagesFromEvent(entry, requestId).some(message => message.id === original.id)) claimed = true
          if (entry.type !== 'agent/inbox/spliced') continue
          const { target, start, removedCount, inserted } = entry.data
          if (target === 'next-turn' || target === 'next-step') pending[target].splice(start, removedCount, ...inserted.map(message => message.id))
        }
        return { pending: !claimed && (pending['next-turn'].includes(original.id) || pending['next-step'].includes(original.id)) }
      }
      return true
    }
    return false
  }

  async function sendUser({ sessionId: ref, admissionSessionId, content, requestId = randomUUID(), intentIdentity, peerReplyIntent: replyIntent }) {
    let sessionId = admissionSessionId ?? sendTarget(ref)
    const ownerBotId = rt.chatOwners.get(sessionId)
    if (ownerBotId !== undefined && !rt.groupOwners.has(sessionId) && !rt.taskOwners?.has(sessionId)) {
      const bot = rt.botOf(ownerBotId)
      if (rt.shouldMoveForeground?.(bot, sessionId)) {
        sessionId = await rt.handoffForeground(bot, sessionId)
      }
    }
    await rt.ensureCapabilities(sessionId)
    const enqueue = () => ctx.sessionController.prompt({
      requestId,
      [DS_BOT_INTERNAL_PROMPT]: true,
      ...(replyIntent === undefined ? {} : { peerReplyIntent: replyIntent }),
      ...(intentIdentity === undefined ? {} : { [PROMPT_INTENT_METADATA]: intentIdentity }),
      sessionId,
      mode: 'queue',
      content,
    }, AbortSignal.timeout(30_000))
    if (rt.board && ownerBotId && !rt.groupOwners.has(sessionId) && !rt.taskOwners?.has(sessionId)) {
      await rt.board.transmit({ source: 'user', inputId: requestId, botId: ownerBotId, sessionId,
        text: content.filter(block => block.type === 'text').map(block => block.text).join('\n') }, enqueue)
    } else await enqueue()
    return sessionId
  }

  // The user's answer to an ask_user card, from the web or an IM chat. A Bot id or an
  // earlier part of its own chat means the current one.
  async function answerQuestion(sessionRef, questionId, answer, requestId) {
    const sessionId = ownThreadTarget(sessionRef) ?? sessionRef
    const question = rt.own(state.questions, sessionId)
    if (question === undefined || question.id !== questionId) throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })
    const reply = questionReply(question, answer)
    if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
    // Claim the question before queueing so a second answer is refused.
    delete state.questions[sessionId]
    try {
      await rt.ensureCapabilities(sessionId)
      const agent = await rt.resolveAgent(sessionId)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: { ...reply.source, ...(requestId === undefined ? {} : { rpcId: requestId }) } }))
      await ctx.sessions.flush(agent.session)
    } catch (error) {
      state.questions[sessionId] ??= question
      throw error
    }
    await rt.save()
    return true
  }

  async function answerView(sessionRef, viewId, action, values, requestId) {
    const sessionId = ownThreadTarget(sessionRef) ?? sessionRef
    const pending = rt.own(state.views, sessionId)
    if (pending === undefined || pending.id !== viewId) throw Object.assign(new Error('This view is no longer open'), { code: 'bot/stale' })
    const checked = validateViewAnswer(pending.view, action, values)
    if (checked.error !== undefined) throw Object.assign(new Error(checked.error), { code: 'bot/invalid' })
    const reply = viewReply(pending, action, values)
    if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
    // Claim the view before queueing so a second answer is refused.
    delete state.views[sessionId]
    let consumed = false
    let issueReportResult
    try {
      await rt.ensureCapabilities(sessionId)
      const agent = await rt.resolveAgent(sessionId)
      if (pending.issueDraft !== undefined && action === PUBLISH_ISSUE && checked.confirmed === true) {
        // Persist the claim before sending a write that cannot be safely retried.
        await rt.save({ required: true })
        consumed = true
        issueReportResult = await rt.settleIssueReport(sessionId, pending.issueDraft)
        reply.text = JSON.stringify({ ...JSON.parse(reply.text), issueReportResult })
      }
      agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: { ...reply.source, ...(requestId === undefined ? {} : { rpcId: requestId }) } }))
      await ctx.sessions.flush(agent.session)
    } catch (error) {
      if (!consumed) state.views[sessionId] ??= pending
      throw error
    }
    await rt.save()
    return issueReportResult === undefined ? true : { issueReportResult }
  }

  Object.assign(rt, { sendUser, answerQuestion, answerView })

  // Phone bridge uses a separate handle() call. Full account addresses are returned only to the
  // authenticated local loopback Settings page; dsh-client-connection resolves local HTTP requests
  // against http://dsh.internal while preserving the real loopback authority in the Host header.
  const isLoopbackHost = host => ['127.0.0.1', '[::1]', '::1', 'localhost'].includes(String(host ?? '').toLowerCase())
  function isLocalAccountSettings(request) {
    if (process.env.DS_BOT_APP !== '1') return false
    let url
    try { url = new URL(request.url) } catch { return false }
    const directLoopback = isLoopbackHost(url.hostname)
    const dshLocalBridge = url.hostname === 'dsh.internal'
    if (!directLoopback && !dshLocalBridge) return false
    let effectiveOrigin = url.origin
    if (dshLocalBridge) {
      const hostHeader = request.headers.get('host')
      if (!hostHeader) return false
      let hostUrl
      try { hostUrl = new URL(`http://${hostHeader}`) } catch { return false }
      if (!isLoopbackHost(hostUrl.hostname)) return false
      effectiveOrigin = hostUrl.origin
    }
    const origin = request.headers.get('origin')
    if (origin === null) return true
    if (origin === effectiveOrigin) return true
    try {
      const originUrl = new URL(origin)
      const expectedUrl = new URL(effectiveOrigin)
      return originUrl.protocol === expectedUrl.protocol
        && originUrl.port === expectedUrl.port
        && isLoopbackHost(originUrl.hostname)
    } catch {
      return false
    }
  }

  // An exact Fetch route on the shared /api channel; the browser authenticates with its session cookie.
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body
      try { body = await request.json() } catch { body = {} }
      const localSettings = body?.payload?.settings === true && isLocalAccountSettings(request)
      const result = await handle(String(body?.endpoint ?? ''), body?.payload, request.signal, localSettings, true)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }), 'ds-bot: api route')

  const isolatedSeatIds = () => new Set((process.env.DSBOT_ISOLATED_SEAT_IDS || '').split(',').map(s => s.trim()).filter(Boolean))
  const isolatedSeatNames = () => new Set((process.env.DSBOT_ISOLATED_SEAT_NAMES || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean))
  const isPhysicallyIsolatedBot = bot => !bot || bot.private === true || bot.isPrivate === true || isolatedSeatIds().has(String(bot.id ?? '')) || isolatedSeatNames().has(String(bot.name ?? '').trim().toUpperCase())

  // 严禁任何后台告警/巡检/自动唤醒占用用户的 sendUser 对话发送通道；
  // 统一走 DS Bot 原生后台定时静默通道（source.kind === 'schedule' -> patrolQuiet），
  // 绝不以用户蓝泡出现，普通结单正文自动收进后台巡检抽屉，仅 Bot 显式调 report_to_user 时才上主聊天流。
  async function sendInternalPatrolWake({ botId, text, alertId, noCoalesce = false }) {
    const sessionId = rt.chatOf(botId)
    if (!sessionId || rt.groupOwners?.has(sessionId) || rt.taskOwners?.has(sessionId)) {
      throw new Error(`No own-chat target session for Bot ${botId}`)
    }
    const cleanText = String(text ?? '').trim()
    if (!cleanText) throw new Error('Empty internal patrol alert text')
    await rt.ensureCapabilities(sessionId)
    const agent = await rt.resolveAgent(sessionId)
    const unifySchedule = rt.canUnifyScheduleBrain?.(rt.botOf(botId)) === true
    coalesceOrEnqueuePatrolWake(agent, {
      text: cleanText,
      alertId,
      unifySchedule,
      noCoalesce: noCoalesce === true,
    })
    await ctx.sessions.flush(agent.session)
    return sessionId
  }

  async function consumeOutboxSpecFile(outboxPath, { isAlertDir = false } = {}) {
    if (rt.readOnly() !== undefined || !existsSync(outboxPath)) return
    let spec
    try {
      spec = JSON.parse(readFileSync(outboxPath, 'utf8'))
    } catch (error) {
      rt.warn?.('ds-bot: failed to parse outbox %s: %s', outboxPath, error)
      return
    }
    const broadcastId = typeof spec?.id === 'string' && spec.id.trim() !== ''
      ? spec.id.trim().replace(/[^A-Za-z0-9._-]/g, '_')
      : String(Date.now())
    const claimedPath = join(rt.home, `platform-broadcast-claimed-${broadcastId}.json`)
    try {
      renameSync(outboxPath, claimedPath)
    } catch {
      return
    }
    await rt.bootstrap()
    const exclude = new Set([...isolatedSeatIds(), ...(Array.isArray(spec?.excludeBotIds) ? spec.excludeBotIds : [])])
    const perBot = spec?.perBotMessages && typeof spec.perBotMessages === 'object' && !Array.isArray(spec.perBotMessages)
      ? spec.perBotMessages
      : {}
    const defaultMsg = typeof spec?.defaultMessage === 'string' ? spec.defaultMessage.trim() : ''
    const staggerMs = Number.isFinite(spec?.staggerMs) && spec.staggerMs >= 0 ? Math.min(spec.staggerMs, 10_000) : 850
    const results = []
    const applyBotModels = Array.isArray(spec?.applyBotModels) ? spec.applyBotModels : []
    for (const rawBotId of applyBotModels) {
      if (typeof rawBotId !== 'string' || rawBotId.trim() === '') continue
      const botId = rawBotId.trim()
      const bot = rt.botOf(botId)
      if (!bot || isPhysicallyIsolatedBot(bot) || exclude.has(botId)) continue
      try {
        await rt.applyModel(bot, { force: true, requireDurability: true })
        results.push({ kind: 'apply-model', botId, name: bot.name, model: bot.model, ok: true, at: Date.now() })
      } catch (error) {
        results.push({ kind: 'apply-model', botId, name: bot.name, model: bot.model, ok: false, error: error?.message ?? String(error), at: Date.now() })
      }
    }
    const resumeBotIds = Array.isArray(spec?.resumeBotIds) ? spec.resumeBotIds : []
    for (const rawBotId of resumeBotIds) {
      if (typeof rawBotId !== 'string' || rawBotId.trim() === '') continue
      const botId = rawBotId.trim()
      const bot = rt.botOf(botId)
      if (!bot || isPhysicallyIsolatedBot(bot) || exclude.has(botId)) continue
      try {
        await rt.resumeBot(bot)
        results.push({ kind: 'resume-bot', botId, name: bot.name, ok: true, at: Date.now() })
      } catch (error) {
        results.push({ kind: 'resume-bot', botId, name: bot.name, ok: false, error: error?.message ?? String(error), at: Date.now() })
      }
      if (staggerMs > 0) {
        await new Promise((resolve) => { const t = setTimeout(resolve, staggerMs); t.unref?.() })
      }
    }
    const peerDeliveries = Array.isArray(spec?.peerDeliveries) ? spec.peerDeliveries : []
    for (const item of peerDeliveries) {
      if (!item || typeof item !== 'object') continue
      const { fromId, toId, text, role = 'reply', parentExchangeId, audience } = item
      if (typeof fromId !== 'string' || typeof toId !== 'string' || typeof text !== 'string' || !text.trim()) continue
      const fromBot = rt.botOf(fromId)
      const toBot = rt.botOf(toId)
      if (!fromBot || !toBot || isPhysicallyIsolatedBot(fromBot) || isPhysicallyIsolatedBot(toBot) || exclude.has(fromId) || exclude.has(toId)) continue
      try {
        const exId = await rt.deliver({
          fromId,
          toId,
          role,
          ...(parentExchangeId ? { parentExchangeId } : {}),
          ...(audience ? { audience } : {}),
          exchangeId: randomUUID(),
          text: text.trim(),
        })
        results.push({ kind: 'peer', fromId, toId, exchangeId: exId, ok: true, at: Date.now() })
      } catch (error) {
        results.push({ kind: 'peer', fromId, toId, ok: false, error: error?.message ?? String(error), at: Date.now() })
      }
      if (staggerMs > 0) {
        await new Promise((resolve) => { const t = setTimeout(resolve, staggerMs); t.unref?.() })
      }
    }
    for (const bot of Object.values(state.bots)) {
      if (!bot || typeof bot.id !== 'string' || bot.kickoff || isPhysicallyIsolatedBot(bot) || exclude.has(bot.id)) continue
      const custom = Object.hasOwn(perBot, bot.id) ? String(perBot[bot.id] ?? '').trim() : undefined
      const text = custom !== undefined ? custom : defaultMsg
      if (!text) continue
      try {
        const noCoalesce = isAlertDir ? spec?.noCoalesce === true : spec?.coalesce !== true
        const sid = await sendInternalPatrolWake({
          botId: bot.id,
          text,
          alertId: broadcastId,
          noCoalesce,
        })
        results.push({ botId: bot.id, name: bot.name, sessionId: sid, channel: 'schedule-quiet', ok: true, at: Date.now() })
      } catch (error) {
        results.push({ botId: bot.id, name: bot.name, channel: 'schedule-quiet', ok: false, error: error?.message ?? String(error), at: Date.now() })
      }
      if (staggerMs > 0) {
        await new Promise((resolve) => { const t = setTimeout(resolve, staggerMs); t.unref?.() })
      }
    }
    try {
      writeFileSync(
        join(rt.home, `platform-broadcast-receipt-${broadcastId}.json`),
        JSON.stringify({ id: broadcastId, finishedAt: Date.now(), count: results.length, results }, null, 2),
        'utf8',
      )
    } catch {}
  }

  async function refreshAllModelCatalogs() {
    const providersReport = (await rt.refreshAllProvidersModels?.()) ?? { available: false, results: [] }
    const localAgentsReport = (await rt.refreshAllLocalAgentModels?.()) ?? { results: [] }
    const catalog = await rt.catalog({ fresh: true })
    const byChannel = {}
    for (const entry of catalog) {
      const ch = entry.provider ?? 'unknown'
      byChannel[ch] ??= { provider: ch, providerName: entry.providerName ?? ch, needsKey: entry.needsKey === true, count: 0, models: [] }
      byChannel[ch].count += 1
      byChannel[ch].models.push(entry.id)
    }
    return {
      refreshedAt: Date.now(),
      totalCatalogModels: catalog.length,
      modelsKey: modelsKey(),
      providers: providersReport.results ?? [],
      providersView: providersReport.view ?? null,
      localAgents: localAgentsReport.results ?? [],
      byChannel,
    }
  }

  async function consumeRefreshModelsOutboxFile(outboxPath) {
    if (rt.readOnly() !== undefined || !existsSync(outboxPath)) return
    let spec
    try { spec = JSON.parse(readFileSync(outboxPath, 'utf8')) } catch { spec = {} }
    const reqId = typeof spec?.id === 'string' && spec.id.trim() !== ''
      ? spec.id.trim().replace(/[^A-Za-z0-9._-]/g, '_')
      : String(Date.now())
    const claimedPath = join(rt.home, `platform-refresh-models-claimed-${reqId}.json`)
    try { renameSync(outboxPath, claimedPath) } catch { return }
    try {
      const report = await refreshAllModelCatalogs()
      const receipt = { id: reqId, ok: true, ...report }
      writeFileSync(join(rt.home, `platform-refresh-models-receipt-${reqId}.json`), JSON.stringify(receipt, null, 2), 'utf8')
      writeFileSync(join(rt.home, 'platform-refresh-models-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8')
    } catch (error) {
      const failReceipt = { id: reqId, ok: false, finishedAt: Date.now(), error: String(error?.message ?? error) }
      writeFileSync(join(rt.home, `platform-refresh-models-receipt-${reqId}.json`), JSON.stringify(failReceipt, null, 2), 'utf8')
      writeFileSync(join(rt.home, 'platform-refresh-models-receipt.json'), JSON.stringify(failReceipt, null, 2), 'utf8')
    }
  }

  let outboxBusy = false
  async function consumePlatformBroadcastOutbox() {
    if (outboxBusy || rt.readOnly() !== undefined) return
    outboxBusy = true
    try {
      await consumeRefreshModelsOutboxFile(join(rt.home, 'platform-refresh-models-outbox.json'))
      await consumeOutboxSpecFile(join(rt.home, 'platform-broadcast-outbox.json'), { isAlertDir: false })
      const alertDir = join(rt.home, 'platform-alert-outbox')
      if (existsSync(alertDir)) {
        const files = readdirSync(alertDir).filter(f => f.endsWith('.json') && !f.endsWith('.tmp.json')).sort()
        for (const fname of files) {
          await consumeOutboxSpecFile(join(alertDir, fname), { isAlertDir: true })
        }
      }
    } finally {
      outboxBusy = false
    }
  }

  ctx.on('agent/created', async function foldPendingPatrolAlertsOnOpen({ agent } = {}) {
    try {
      if (rt.readOnly() !== undefined || !agent?.inbox || !agent?.session) return
      await rt.load()
      const bot = rt.botOf(agent.session.id)
      if (!bot || isPhysicallyIsolatedBot(bot)) return
      const res = coalesceOrEnqueuePatrolWake(agent, null)
      if (res.coalesced && res.mutated) {
        await ctx.sessions.flush(agent.session)
      }
    } catch (error) {
      rt.warn?.('ds-bot: failed to fold patrol alert backlog on agent open: %s', error)
    }
  })

  ctx.effect(() => {
    void rt.load()
    const broadcastTimer = setTimeout(() => {
      void consumePlatformBroadcastOutbox().catch(error => rt.warn?.('ds-bot: broadcast outbox failed: %s', error))
    }, 5_000)
    broadcastTimer.unref?.()
    // 15s live watcher for 0-Token Python pre-checkers to wake Bots on red-light alerts only
    // (disabled inside node:test workers unless DS_BOT_APP=1, matching state-gc.js)
    const liveAlertPollEnabled = process.env.NODE_TEST_CONTEXT
      ? process.env.DS_BOT_APP === '1'
      : true
    const alertPollTimer = liveAlertPollEnabled
      ? setInterval(() => {
          void consumePlatformBroadcastOutbox().catch(error => rt.warn?.('ds-bot: alert outbox poll failed: %s', error))
        }, 15_000)
      : undefined
    alertPollTimer?.unref?.()
    // Registered last, so this disposer runs before the state lock is released.
    // In-flight side questions abort here; their entries stay answering for the
    // next owner.
    return () => {
      clearTimeout(broadcastTimer)
      if (alertPollTimer !== undefined) clearInterval(alertPollTimer)
      clientPromptRecoveryStop.abort()
      return Promise.all([rt.btwDispose?.(), rt.sideDispose?.(), clientPromptRecovery?.catch(() => {})])
    }
  }, 'ds-bot: load state')
}
