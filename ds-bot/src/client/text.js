// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// -------------------------------------------------------------------------
// Text helpers
import { dateLocale, t } from './i18n.js'
import { isNativeHumanRestartSource, isStandalonePassText } from '../shared/native-human-restart.js'
import { stripRunawayRoleBoundary, invalidBackgroundReceipt } from '../shared/runaway-turn-guard.js'
import { isImplicitUserFacingReport } from '../shared/user-report-promotion.js'
import { mentionSpans } from '../shared/mentions.js'
import { historySteps } from './native-history.js'

export const MENTION_ORIGIN = 'https://bots.local/'
export const HANDOFF_ACK_TEXT = 'Noted. I have my handoff note and carry on from here.'

// The Bots a text calls, by the rule the group host reads (shared/mentions.js). The
// speaker's own name takes part so that it is never read as a shorter name inside it
// ("@新 Bot" in "@新 Bot 2"); it then stays plain text.
export function linkMentions(text, bots, selfId) {
  if (!text || !text.includes('@')) return text
  let out = ''
  let cursor = 0
  for (const span of mentionSpans(text, bots)) {
    if (!span.bot || span.bot.id === selfId) continue
    out += `${text.slice(cursor, span.start)}[${text.slice(span.start + 1, span.end).replace(/[[\]\\]/g, '\\$&')}](${MENTION_ORIGIN}${span.bot.id})`
    cursor = span.end
  }
  return cursor === 0 ? text : out + text.slice(cursor)
}

const DRIVE_BACKSLASH_PATH = /^[A-Za-z]:\\/
const FILE_URI_ANY = /file:/i
const FILE_URI_PREFIX = /^file:/i
const FILE_URI_WIN_DRIVE = /^file:(?:\/\/(?:localhost)?\/+|\/)([A-Za-z])(?::|\|)([\\/].*)$/i
const FILE_URI_POSIX_LOCAL = /^file:\/\/(?:localhost\/+|\/+)([^/\\].*)$/i

function normalizeLocalDestination(dest) {
  if (DRIVE_BACKSLASH_PATH.test(dest)) return dest.replace(/\\/g, '/')
  const winMatch = FILE_URI_WIN_DRIVE.exec(dest)
  if (winMatch !== null) return `${winMatch[1]}:${winMatch[2].replace(/\\/g, '/')}`
  const posixMatch = FILE_URI_POSIX_LOCAL.exec(dest)
  if (posixMatch !== null) return `/${posixMatch[1].replace(/\\/g, '/')}`
  return null
}
const isEscaped = (text, index) => {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1
  return (slashes & 1) === 1
}
const lineEnd = (text, from) => {
  const nl = text.indexOf('\n', from)
  return nl === -1 ? text.length : nl + 1
}
const isBlankLine = (text, start, end) => /^[ \t]*\r?\n?$/.test(text.slice(start, end))

function fenceOpen(line) {
  const match = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n?$/.exec(line)
  if (!match) return null
  const marker = match[1]
  // CommonMark: backtick fence info strings may not contain backticks.
  if (marker[0] === '`' && match[2].includes('`')) return null
  return { char: marker[0], length: marker.length }
}

function fenceClose(line, fence) {
  const match = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*\r?\n?$/.exec(line)
  return Boolean(match && match[1][0] === fence.char && match[1].length >= fence.length)
}

// Find the closing run of exactly `ticks` backticks for a CommonMark code span.
// Code spans may cross single newlines, not blank lines; unmatched ticks are literal.
function findCodeSpanEnd(text, from, ticks) {
  let i = from
  while (i < text.length) {
    if (text[i] === '\n') {
      const next = i + 1
      const nextEnd = lineEnd(text, next)
      if (next < text.length && isBlankLine(text, next, nextEnd)) return -1
      i = next
      continue
    }
    if (text[i] === '`') {
      let end = i
      while (end < text.length && text[end] === '`') end += 1
      if (end - i === ticks) return end
      i = end
      continue
    }
    i += 1
  }
  return -1
}

// Skip optional CommonMark inline-link whitespace (spaces/tabs and up to one newline).
function skipLinkWs(text, from) {
  let i = from
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1
  if (text[i] === '\r' && text[i + 1] === '\n') i += 2
  else if (text[i] === '\n') i += 1
  else return i
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1
  return i
}

// Scan an optional CommonMark link title ("...", '...', (...)) followed by closing ')'.
function skipOptionalTitleAndClose(text, from) {
  let i = skipLinkWs(text, from)
  if (i >= text.length) return -1
  if (text[i] === ')') return i + 1
  const open = text[i]
  if (open !== '"' && open !== "'" && open !== '(') return -1
  // A title must be separated from the destination by at least one whitespace character.
  if (i === from) return -1
  const close = open === '(' ? ')' : open
  i += 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue }
    if (ch === '\n') {
      const nextEnd = lineEnd(text, i + 1)
      if (i + 1 < text.length && isBlankLine(text, i + 1, nextEnd)) return -1
      i += 1
      continue
    }
    if (open === '(' && ch === '(') return -1
    if (ch === close) {
      const after = skipLinkWs(text, i + 1)
      return text[after] === ')' ? after + 1 : -1
    }
    i += 1
  }
  return -1
}

// CommonMark eats the backslash before ASCII punctuation in a link destination, so a
// Windows path like `[report.md](C:\work\.dsh\bot\report.md)` loses the separator in
// front of `.dsh`. Rewrite drive-letter backslash destinations (`C:\...`) to forward
// slashes before Markdown parses them, while leaving code blocks, code spans, link
// titles, UNC paths (`\\server`), and already-forward-slash destinations (`C:/...`
// that may contain valid Markdown escapes like `\[`) untouched.
export function normalizeFileLinks(text) {
  if (typeof text !== 'string' || !text.includes('](') || (!text.includes('\\') && !FILE_URI_ANY.test(text))) return text
  let out = ''
  let cursor = 0
  let i = 0
  let atLineStart = true
  let canIndentCode = true
  let fence = null

  while (i < text.length) {
    if (atLineStart) {
      const end = lineEnd(text, i)
      const line = text.slice(i, end)
      if (fence !== null) {
        if (fenceClose(line, fence)) fence = null
        i = end
        canIndentCode = false
        continue
      }
      if (isBlankLine(text, i, end)) {
        i = end
        canIndentCode = true
        continue
      }
      const opened = fenceOpen(line)
      if (opened !== null) {
        fence = opened
        i = end
        canIndentCode = false
        continue
      }
      if (canIndentCode && /^(?: {4}|\t)/.test(line)) {
        i = end
        continue
      }
      atLineStart = false
      canIndentCode = false
    }

    const ch = text[i]
    if (ch === '\n') {
      atLineStart = true
      i += 1
      continue
    }

    if (ch === '`' && !isEscaped(text, i)) {
      let ticksEnd = i
      while (ticksEnd < text.length && text[ticksEnd] === '`') ticksEnd += 1
      const spanEnd = findCodeSpanEnd(text, ticksEnd, ticksEnd - i)
      if (spanEnd !== -1) {
        i = spanEnd
        atLineStart = text[i - 1] === '\n'
        continue
      }
      i = ticksEnd
      continue
    }

    if (ch === ']' && text[i + 1] === '(' && !isEscaped(text, i)) {
      const destStart = skipLinkWs(text, i + 2)
      let destInnerStart = destStart
      let destInnerEnd = -1
      let afterDest = -1

      if (text[destStart] === '<') {
        destInnerStart = destStart + 1
        const rawPrefix = text.slice(destInnerStart, destInnerStart + 8)
        const isRawLocal = DRIVE_BACKSLASH_PATH.test(rawPrefix) || FILE_URI_PREFIX.test(rawPrefix)
        let j = destInnerStart
        while (j < text.length && text[j] !== '>' && text[j] !== '\n' && text[j] !== '\r') {
          if (text[j] === '\\' && j + 1 < text.length && !isRawLocal) {
            j += 2
            continue
          }
          j += 1
        }
        if (text[j] === '>') {
          destInnerEnd = j
          afterDest = j + 1
        }
      } else {
        const rawPrefix = text.slice(destStart, destStart + 8)
        const isRawLocal = DRIVE_BACKSLASH_PATH.test(rawPrefix) || FILE_URI_PREFIX.test(rawPrefix)
        let j = destStart
        let depth = 0
        while (j < text.length) {
          const c = text[j]
          if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break
          if (!isRawLocal && c === '\\' && j + 1 < text.length) { j += 2; continue }
          if (c === '(') depth += 1
          else if (c === ')') {
            if (depth === 0) break
            depth -= 1
          }
          j += 1
        }
        if (j > destStart && depth === 0) {
          destInnerEnd = j
          afterDest = j
        }
      }

      if (afterDest !== -1) {
        const linkEnd = skipOptionalTitleAndClose(text, afterDest)
        if (linkEnd !== -1) {
          const dest = text.slice(destInnerStart, destInnerEnd)
          const normalized = normalizeLocalDestination(dest)
          if (normalized !== null && normalized !== dest) {
            out += text.slice(cursor, destInnerStart) + normalized
            cursor = destInnerEnd
          }
          i = linkEnd
          atLineStart = text[i - 1] === '\n'
          continue
        }
      }
    }

    i += 1
  }

  return cursor === 0 ? text : out + text.slice(cursor)
}

export function mentionTarget(event) {
  const anchor = event.target instanceof Element ? event.target.closest(`a[href^="${MENTION_ORIGIN}"]`) : null
  return anchor ? anchor.getAttribute('href').slice(MENTION_ORIGIN.length) : null
}

function clock(ms) {
  return new Date(ms).toLocaleTimeString(dateLocale(), { hour: 'numeric', minute: '2-digit' })
}
const midnight = value => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
const daysBefore = (date, now) => Math.round((midnight(new Date(now)) - midnight(date)) / 86400000)
export function dayLabel(ms) {
  const date = new Date(ms)
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  return sameDay ? t('Today {time}', { time: clock(ms) }) : `${date.toLocaleDateString(dateLocale(), { weekday: 'short', month: 'short', day: 'numeric' })} ${clock(ms)}`
}

// The time separator's stamp: "Today 1:12 AM", "Yesterday 9:03 PM", "Thu, Sep 3 4:20 PM".
export function clockLabel(time, now = Date.now()) {
  const date = new Date(time)
  const days = daysBefore(date, now)
  const stamp = clock(time)
  if (days === 0) return t('Today {time}', { time: stamp })
  if (days === 1) return t('Yesterday {time}', { time: stamp })
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return `${date.toLocaleDateString(dateLocale(), { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })} ${stamp}`
}

// A message's own stamp: today only the clock, an earlier day named as a separator does.
export function messageClock(time, now = Date.now()) {
  return daysBefore(new Date(time), now) === 0 ? clock(time) : clockLabel(time, now)
}

// A short relative stamp for list rows: "just now", "5 min", "3 h", "2 d", then a date.
export function relativeShort(ms) {
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 60_000) return t('just now')
  if (diff < 3_600_000) return t('{n} min', { n: Math.floor(diff / 60_000) })
  if (diff < 86_400_000) return t('{n} h', { n: Math.floor(diff / 3_600_000) })
  if (diff < 30 * 86_400_000) return t('{n} d', { n: Math.floor(diff / 86_400_000) })
  return new Date(ms).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })
}

// A running clock: "8s", "1m 8s", "1h 2m 8s", in every language.
export function elapsedLabel(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  return `${hours > 0 ? `${hours}h ` : ''}${total >= 60 ? `${Math.floor(total / 60) % 60}m ` : ''}${total % 60}s`
}

// A model that writes its tool call in DSML form can leave the closing tags in
// the text block DSH hands the chat. They are wire syntax, not part of the reply.
const DSML_CLOSING_TAG = /<\/DSML\s+(?:invoke|calls)\s*>/i
const DSML_EDGE_TOP = /^(?:[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*(?:\r?\n|$))+/i
const DSML_EDGE_END = /(?:\r?\n[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*)+$/i
const DSML_TAG_LINE = /\r?\n[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*(?=\r?\n)/gi
const DSML_TAG_INLINE = /[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*/gi
const WIRE_TAIL_LEAK = /(?:[ \t]*<\|START_OF_JSON_ARGUMENTS\|>[\s\S]*$|[ \t]*<<｜place▁holder▁no▁\d+｜>[\s\S]*$)/
export const stripToolCallTags = (text) => {
  let value = stripRunawayRoleBoundary(String(text ?? ''))
  if (WIRE_TAIL_LEAK.test(value)) value = value.replace(WIRE_TAIL_LEAK, '').trimEnd()
  if (!DSML_CLOSING_TAG.test(value)) return value
  return value
    .replace(DSML_EDGE_TOP, '')
    .replace(DSML_EDGE_END, '')
    .replace(DSML_TAG_LINE, '')
    .replace(DSML_TAG_INLINE, (match, offset, whole) => {
      const before = offset > 0 ? whole[offset - 1] : ''
      const after = whole[offset + match.length] ?? ''
      return before && after && !/\s/.test(before) && !/\s/.test(after) ? ' ' : ''
    })
}
export const contentText = content => (content ?? [])
  .filter(block => block?.type === 'text')
  .map(block => (typeof block.text === 'string' ? stripToolCallTags(block.text) : ''))
  .join('\n')
// A name can contain brackets. Generated headers end at the newline; without a
// newline, a legacy inline header still stops at its first closing bracket.
export const HEADER = /^\[(Message from|Reply from|Group chat|Group post from|Bot team setup|Handoff · part|Secret card)(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/
export const currentPart = bot => bot.sessionId ?? bot.id
// The prompts in a due scheduled task's message. DSH frames it for the model: one
// task as `reminder_prompt_json: "…"`, several as `reminders_json: [{reminder_prompt}]`.
export function reminderPrompts(text) {
  const one = /^reminder_prompt_json: (.*)$/m.exec(text)
  const batch = /^reminders_json: (.*)$/m.exec(text)
  try {
    const prompts = [...(one ? [JSON.parse(one[1])] : []), ...(batch ? JSON.parse(batch[1]).map(entry => entry.reminder_prompt) : [])]
    return prompts.filter(prompt => typeof prompt === 'string' && prompt.trim() !== '')
  } catch {
    // An unreadable framing shows as the plain "Routine started" line.
    return []
  }
}
export const stripHeader = text => text.replace(HEADER, '')

// Of the Bots in a conversation, the one whose memory changed last, by the host's
// clock: changes reaching one window in the same poll share a `seen` time.
export function latestMemoryChange(news, ids) {
  const at = id => (news?.[id]?.seen ? news[id].at ?? 0 : 0)
  return ids.reduce((best, id) => (at(id) > at(best) ? id : best), ids[0] ?? null)
}

// A memory summary is "## Heading" lines, each over one paragraph; stray Markdown
// marks and list bullets are dropped.
export function summaryBlocks(text) {
  const blocks = []
  let paragraph = []
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'p', text: paragraph.join(' ') })
    paragraph = []
  }
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim().replace(/\*\*|__/g, '')
    const heading = /^#{1,6}\s+(.+)$/.exec(line)
    if (heading) {
      flush()
      blocks.push({ kind: 'h', text: heading[1].trim() })
    } else if (line === '') {
      flush()
    } else {
      paragraph.push(line.replace(/^[-*•]\s+/, ''))
    }
  }
  flush()
  return blocks
}

const DSH_INTERNAL_CONTEXT_KINDS = new Set([
  'tool-registry',
  'action-cards',
  'working-directory',
  'ptc-mode',
  'plan-mode',
  'cordis-host-runner',
  'compact-checkpoint',
  'user-approval',
])

// 只从同一会话的原生输入及其祖先回合证明公开；派生索引缺失不会解除私密。
export function audienceContextSource(source) {
  return DSH_INTERNAL_CONTEXT_KINDS.has(source?.kind)
    || (source?.kind === 'runtime-context' && source.form === 'snapshot')
    || (source?.kind === 'skill-catalog' && source.form === 'catalog')
    || (source?.kind === 'time-context' && source.form === 'snapshot')
    // 官方换模提示不改变同回合的真人或私聊受众；提示本身也不证明公开。
    || source?.kind === 'model-selection'
    || (['ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall', 'ds-bot-soul-sync'].includes(source?.kind) && source.form === 'snapshot')
}

export function sourceAudienceForTurn(turn, readInputs, sessionId, through = Infinity, seen = new Set(), memo = new Map()) {
  if (!Number.isSafeInteger(turn) || turn < 1 || seen.has(turn) || seen.size >= 32) return 'private'
  const memoKey = through === Infinity ? `${turn}:${seen.size}` : null
  if (memoKey !== null && memo.has(memoKey)) return memo.get(memoKey)
  const path = new Set(seen)
  path.add(turn)
  const inputs = (readInputs(turn) ?? []).filter(input => !Number.isFinite(input.seq) || input.seq <= through)
  const states = []
  for (const input of inputs) {
    const source = input?.source
    if (audienceContextSource(source)) continue
    if (source?.kind === 'user' || source?.kind === 'user-question-reply'
      || (source?.kind === 'bot' && (source.audience === 'user' || source.role === 'handback' || (source.role === 'task-report' && !source.work && !source.roomId)))) {
      states.push('public')
      continue
    }
    if (source?.kind === 'bot' && source.roomId === sessionId && ['post', 'kickoff', 'goal'].includes(source.role)) {
      states.push('public')
      continue
    }
    if (source?.kind === 'bot' && source.role === 'resume' && source.resumed === true) {
      const prefix = `resume:${sessionId}:`
      const suffix = typeof source.exchangeId === 'string' && source.exchangeId.startsWith(prefix) ? source.exchangeId.slice(prefix.length) : ''
      const parent = /^\d+$/.test(suffix) ? Number(suffix) : undefined
      const parentAud = Number.isSafeInteger(parent) && parent > 0 && parent < turn ? sourceAudienceForTurn(parent, readInputs, sessionId, Infinity, path, memo) : 'private'
      // v18.39：兼容主 Session 中已生成的孤儿 own-chat resume 回合（无 work/roomId/senderSessionId，父回合为 unifiedBrain 内部群），
      // 其在私聊已挂出「重启后接着做之前的工作」分隔条且未回群，须按 public 展示给用户，不再落入后台小结黑洞。
      const orphanUnifiedResume = parentAud !== 'public' && !source.work && !source.roomId && !source.senderSessionId
        && Number.isSafeInteger(parent) && parent > 0 && parent < turn
        && (readInputs(parent) ?? []).some(row => row?.source?.kind === 'bot' && row.source.role === 'room' && row.source.unifiedBrain === true)
      states.push(parentAud === 'public' || orphanUnifiedResume ? 'public' : 'private')
      continue
    }
    if (source?.kind === 'schedule') {
      states.push('quiet')
      continue
    }
    if (source?.kind === 'dsbot-continuation') {
      if (source.version !== 1 || source.sessionId !== sessionId) {
        states.push('private')
        continue
      }
      const info = source.routing?.info
      const resumePrefix = `resume:${sessionId}:`
      const resumed = info?.kind === 'bot' && info.role === 'resume' && info.resumed === true && typeof info.exchangeId === 'string' && info.exchangeId.startsWith(resumePrefix)
        ? info.exchangeId.slice(resumePrefix.length) : ''
      const resumeParent = /^\d+$/.test(resumed) ? Number(resumed) : undefined
      const publicResume = Number.isSafeInteger(resumeParent) && resumeParent > 0 && resumeParent < turn && sourceAudienceForTurn(resumeParent, readInputs, sessionId, Infinity, path, memo) === 'public'
      if (info && !(info.kind === 'user' || info.kind === 'user-question-reply' || (info.kind === 'bot' && (info.audience === 'user' || info.role === 'handback' || (info.role === 'task-report' && !info.work && !info.roomId))) || publicResume)) {
        states.push('private')
        continue
      }
      const refs = [...new Set([
        source.originTurn,
        source.previousTurn,
        source.routing?.originTurn,
        ...(Array.isArray(source.history?.resumedTurns) ? source.history.resumedTurns : []),
        source.nativeDelivery?.receipt?.originTurn,
      ].filter(value => value !== undefined))]
      if (source.sourceClass === 'schedule' || source.routing?.patrolQuiet === true) {
        const quietOrigin = source.lane === 'public' && refs.length > 0 && refs.every(ref => Number.isSafeInteger(ref) && ref > 0 && ref < turn && sourceAudienceForTurn(ref, readInputs, sessionId, Infinity, path, memo) !== 'private')
        states.push(quietOrigin ? 'quiet' : 'private')
        continue
      }
      const publicOrigin = source.lane === 'public' && refs.length > 0 && refs.every(ref => Number.isSafeInteger(ref) && ref > 0 && ref < turn && sourceAudienceForTurn(ref, readInputs, sessionId, Infinity, path, memo) === 'public')
      states.push(publicOrigin ? 'public' : 'private')
      continue
    }
    if (source?.kind === 'tool-jobs') {
      const proof = source.dsbotJobNotice
      const parent = proof?.originTurn
      const publicOrigin = source.form === 'notice' && proof?.version === 1 && proof.owner === sessionId && proof.lane === 'public'
        && Number.isSafeInteger(parent) && parent > 0 && parent < turn && sourceAudienceForTurn(parent, readInputs, sessionId, Infinity, path, memo) === 'public'
      states.push(publicOrigin ? 'public' : 'private')
      continue
    }
    // 同事 request/reply/report、群成员会话、陌生来源均不自行升级到真人受众。
    states.push('private')
  }
  const result = (!states.length || states.includes('private')) ? 'private' : states.at(-1)
  if (memoKey !== null) memo.set(memoKey, result)
  return result
}

export function patrolSeq(value) {
  const seq = value?.finalNode?.seq ?? value?.seq
  return Number.isSafeInteger(seq) ? seq : Infinity
}

// DSH 将 user-question-reply（含 browser_handoff/computer_handoff/ask_user 卡片应答）
// 独占投影到独立节点桶且节点 data 不保留 .source；此处显式补齐其真实来源，防止误判为后台非用户回合。
// 同一个卡片应答同时供本轮所有单元使用。按原节点复用来源，避免每个单元重新合并整轮步骤。
const replySources = new WeakMap()
function normalizePatrolInputNode(raw, defaultKind = undefined) {
  const value = raw?.data ?? raw
  if (!value || typeof value !== 'object') return null
  if (value.source) return value
  if (defaultKind === 'user-question-reply' || (typeof value.callId === 'string' && typeof value.outcome === 'string')) {
    let source = replySources.get(value)
    if (!source || source.callId !== value.callId || source.outcome !== value.outcome) {
      source = { kind: 'user-question-reply', callId: value.callId, outcome: value.outcome }
      replySources.set(value, source)
    }
    return { ...value, source }
  }
  return null
}

export function patrolInputs(turn, trigger, context, user, steering, questionReply) {
  const key = String(turn)
  const generic = [...(trigger?.(key) ?? []), ...(context ?? []), ...(user?.(key) ?? []), ...(steering?.(key) ?? [])]
    .map(value => normalizePatrolInputNode(value))
  const replies = (questionReply?.(key) ?? [])
    .map(value => normalizePatrolInputNode(value, 'user-question-reply'))
  return [...generic, ...replies]
    .filter(Boolean)
    .sort((a, b) => patrolSeq(a) - patrolSeq(b))
}

export function patrolQuietAt(inputs, through = Infinity) {
  let quiet = false
  for (const input of inputs) {
    if (patrolSeq(input) > through) continue
    const source = input.source ?? {}
    if (source.kind === 'schedule') quiet = true
    else if (source.kind === 'dsbot-continuation' && source.version === 1) quiet = source.routing?.patrolQuiet === true
    else if (source.kind === 'user' || source.kind === 'user-question-reply' || source.audience === 'user') quiet = false
  }
  return quiet
}

export function privatePatrol(roster, sessionId, inputs, through = Infinity) {
  return !roster.roomsById?.[sessionId]
    && !inputs.some(input => input.source?.roomId !== undefined || input.source?.senderRoomId !== undefined)
    && patrolQuietAt(inputs, through)
}

export function userReports(calls) {
  const seen = new Set()
  return calls.filter((call) => {
    const report = call.meta?.dsbotUserReport
    const key = call.callId ?? call.seq
    if (call.kind !== 'tool-result' || call.isError === true || call.error !== undefined || report?.version !== 1 || report.audience !== 'user'
      || typeof report.message !== 'string' || report.message.trim() === '' || seen.has(key)) return false
    seen.add(key)
    return true
  }).map(call => ({ seq: call.seq, callId: call.callId, time: call.time, message: call.meta.dsbotUserReport.message, images: call.meta.dsbotUserReport.images }))
}

export function indexedUserReports(reports) {
  const seen = new Set()
  return (Array.isArray(reports) ? reports : []).filter(report => Number.isSafeInteger(report.seq)
    && typeof report.message === 'string' && report.message.trim() !== ''
    && !seen.has(report.seq) && seen.add(report.seq)).sort((a, b) => a.seq - b.seq)
}

export function chatTurnData(chat, turn, kind) {
  try { return chat?.nodes?.turnDataSource(turn, kind)?.getSnapshot?.() ?? [] } catch { return [] }
}

const chatAudienceCaches = new WeakMap()

export function getChatAudienceCache(chat) {
  const nodes = chat?.nodes
  if (!nodes || typeof nodes !== 'object') return undefined
  let cache = chatAudienceCaches.get(nodes)
  if (!cache) {
    cache = { inputsByTurn: new Map(), audienceMemo: new Map() }
    chatAudienceCaches.set(nodes, cache)
  }
  return cache
}

export function cachedChatPatrolInputs(chat, turn, cache = getChatAudienceCache(chat)) {
  if (!cache) return chatPatrolInputs(chat, turn)
  const s0 = chatTurnData(chat, turn, 'turn-trigger')
  const s1 = chatTurnData(chat, turn, 'context')
  const s2 = chatTurnData(chat, turn, 'user')
  const s3 = chatTurnData(chat, turn, 'steering')
  const s4 = chatTurnData(chat, turn, 'user-question-reply')
  const hit = cache.inputsByTurn.get(turn)
  if (hit !== undefined
      && hit.s0 === s0 && hit.l0 === s0.length
      && hit.s1 === s1 && hit.l1 === s1.length
      && hit.s2 === s2 && hit.l2 === s2.length
      && hit.s3 === s3 && hit.l3 === s3.length
      && hit.s4 === s4 && hit.l4 === s4.length) return hit.inputs
  const inputs = patrolInputs(turn, () => s0, s1, () => s2, () => s3, () => s4)
  cache.inputsByTurn.set(turn, { s0, l0: s0.length, s1, l1: s1.length, s2, l2: s2.length, s3, l3: s3.length, s4, l4: s4.length, inputs })
  cache.audienceMemo.clear()
  return inputs
}

export function chatPatrolInputs(chat, turn) {
  return patrolInputs(
    turn,
    () => chatTurnData(chat, turn, 'turn-trigger'),
    chatTurnData(chat, turn, 'context'),
    () => chatTurnData(chat, turn, 'user'),
    () => chatTurnData(chat, turn, 'steering'),
    () => chatTurnData(chat, turn, 'user-question-reply'),
  )
}

export function contentSourceAudience(sessionId, inputs, turn, through, actions) {
  return actions?.historyAudience?.(sessionId, turn, inputs, through)
    ?? sourceAudienceForTurn(turn, n => (n === turn ? inputs : []), sessionId, through)
}

export function privateSourceContent(roster, sessionId, inputs, turn, through, actions) {
  return contentSourceAudience(sessionId, inputs, turn, through, actions) !== 'public'
}

export function quietPeerPass(inputs, data, roster, sessionId) {
  if (roster.roomsById?.[sessionId]) return false
  let quiet = false
  for (const input of inputs) {
    if (patrolSeq(input) > patrolSeq(data)) continue
    const source = input.source ?? {}
    if (isNativeHumanRestartSource(source, sessionId, data.turn)) quiet = true
    else if (source.kind === 'user' || source.kind === 'user-question-reply' || source.audience === 'user') quiet = false
    else if (source.kind === 'dsbot-continuation' && source.version === 1) {
      const info = source.routing?.info
      quiet = info?.kind === 'bot' && info.audience !== 'user' && typeof info.senderSessionId === 'string' && info.roomId === undefined && info.senderRoomId === undefined
    } else if (source.kind === 'bot' && typeof source.senderSessionId === 'string' && source.roomId === undefined && source.senderRoomId === undefined
      && ['request', 'reply', 'stopped'].includes(source.role)) {
      quiet = true
    }
  }
  if (!quiet) return false
  const text = stripRunawayRoleBoundary((data.blocks ?? []).filter(block => block.kind === 'text').map(block => block.text ?? '').join('')).trim()
  return passMarker(text, data.status)
}

function passMarker(text, status) {
  return isStandalonePassText(text) || invalidBackgroundReceipt(text) || (status === 'running' && '[PASS]'.startsWith(text.trim()))
}

// Unloaded outlines lack input provenance. Only the response may be a control token.
export function visibleOutline(entry, resolved) {
  if (resolved) return resolved
  return entry.response && passMarker(stripHeader(entry.response), entry.status) ? null : entry
}

export function isBotOwnChat(roster, sessionId) {
  return Boolean(sessionId && roster?.byId?.[sessionId] && !roster?.roomsById?.[sessionId])
}

// 显式直通前台正文的纯文本前缀标记（兼容 [TO_USER] / 【向用户汇报】 / **给用户**： / 给用户： / 【给用户】 / 【致用户】 等）
const EXPLICIT_USER_REPORT_RE = /^\s*(?:#{1,3}\s*)?(?:\*{1,2}|_{1,2})?(?:\[TO_USER\]|【(?:向用户汇报|给用户|致用户|回复用户|向老板汇报|给老板)】|(?:给用户|向用户汇报|致用户|回复用户|向老板汇报|给老板|To\s+user|For\s+the\s+user))(?:\*{1,2}|_{1,2})?(?:\s*[:：—–-]\s*(?:\*{1,2}|_{1,2})?|\s*\r?\n|\s+)/iu
const EXPLICIT_USER_SPLIT_RE = /\r?\n[ \t]*(?:---+|\*\*\*+|===+)[ \t]*\r?\n|\r?\n[ \t]*\r?\n(?=[ \t]*(?:#{1,3}[ \t]*)?(?:\*{1,2}|_{1,2})?(?:【|\[)(?!向用户汇报|给用户|致用户|回复用户|向老板汇报|给老板|TO_USER))/u

export function splitExplicitUserReport(text) {
  if (typeof text !== 'string') return null
  const match = EXPLICIT_USER_REPORT_RE.exec(text)
  if (!match) return null
  const rest = text.slice(match[0].length).trim()
  if (rest === '' || rest === '[PASS]') return null
  const split = EXPLICIT_USER_SPLIT_RE.exec(rest)
  if (split) {
    const userPart = rest.slice(0, split.index).trim()
    const remainder = rest.slice(split.index + split[0].length).trim()
    if (userPart === '' || userPart === '[PASS]') return null
    return { userPart, remainder }
  }
  return { userPart: rest, remainder: '' }
}

export function extractExplicitUserReport(text) {
  return splitExplicitUserReport(text)?.userPart ?? null
}

// Match multi-hop parent-handoff headers where a child reply/report causes this turn's substantive
// answer to be automatically delivered by the host to the upstream asking Bot (`asker`).
const UPSTREAM_PEER_REPLY_TARGET_RE = /(?:;\s*your answer goes to\s+([^\];(\r\n]+?)\s+once\b|;\s*substantive text you write now is sent to\s+([^\];(\r\n]+?)\s+as\s+an\s+interim\b)/u

export function extractPeerReplyRecipient(inputs, rosterById = {}) {
  const list = Array.isArray(inputs) ? inputs : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const inp = list[i]
    let src = inp?.source
    if (!src) continue
    if (src.kind === 'dsbot-continuation' && src.routing?.info?.kind === 'bot') src = src.routing.info
    if (src.kind !== 'bot' || src.audience === 'user' || src.roomId !== undefined) continue
    if (src.role === 'request' && typeof src.senderSessionId === 'string') {
      return rosterById[src.senderSessionId] ?? { id: src.senderSessionId, name: src.senderName, color: 'gray' }
    }
    if (typeof src.askerSessionId === 'string' && src.askerSessionId !== '') {
      return rosterById[src.askerSessionId] ?? { id: src.askerSessionId, name: src.askerName, color: 'gray' }
    }
    const rawText = typeof inp?.text === 'string'
      ? inp.text
      : Array.isArray(inp?.content)
        ? inp.content.map(c => (c?.type === 'text' ? c.text : '')).join('\n')
        : ''
    const match = UPSTREAM_PEER_REPLY_TARGET_RE.exec(rawText)
    const targetName = (match?.[1] ?? match?.[2] ?? '').trim()
    if (targetName !== '') {
      const matchedBot = Object.values(rosterById).find(b => b && typeof b.name === 'string' && b.name.trim() === targetName)
      return matchedBot ?? { id: undefined, name: targetName, color: 'gray' }
    }
  }
  return undefined
}

export function isPeerRequestInputs(inputs) {
  return extractPeerReplyRecipient(inputs) !== undefined
}

// 群回执回合（Bot 在私聊向群发帖后收回的群汇总，且未绑定其他同事委托 work、未混入同事请求/巡检）
export function isOwnGroupReportInputs(inputs, sessionId) {
  let hasReport = false
  for (const input of inputs ?? []) {
    const src = input?.source
    if (!src || audienceContextSource(src)) continue
    if (src.kind === 'bot' && src.role === 'report' && src.work === undefined && src.roomId !== sessionId) {
      hasReport = true
      continue
    }
    if (src.kind === 'schedule') return false
    if (src.kind === 'bot' && ['request', 'reply', 'stopped'].includes(src.role)) return false
  }
  return hasReport
}

// 前台回合内已调用 `report_to_user` 后紧跟的归档元回执尾注，或历史已落盘的 CLI `⚠ agent executor error: ...` 裸文本块，自动折入步骤笔记
const TRAILING_REPORT_TO_USER_META_RE = /(?:已(?:经)?(?:通过|调用|使用|经由)\s*`?report_to_user`?|\b(?:reported|notified|sent)\b[^\n]{0,80}\b(?:via|through|using|with)\s+`?report_to_user`?)/iu
export const RAW_EXECUTOR_WARNING_BUBBLE_RE = /^⚠\uFE0F?\s+agent executor error:\s+[\s\S]+$/iu
const LOCAL_AGENT_ACTIVITY_LINE_RE = /(?:^|\r?\n)▸\s+\S/u

function isToolActionBlock(block) {
  if (!block || typeof block !== 'object') return false
  if (block.kind === 'tool_use' || block.kind === 'tool-call' || block.type === 'tool-call') return true
  return block.kind === 'reasoning' && LOCAL_AGENT_ACTIVITY_LINE_RE.test(String(block.text ?? ''))
}

// 在 ownBotChat 多步工具回合中，将后面紧跟工具执行（▸ ... 或 tool-call）或间隔思考后又有新回复的前序过渡独白拆入 preToolBgTexts（折叠进工作步骤），
// 仅把末尾真正的最终结论保留在 tailTexts。
export function splitPreToolStepTexts(
  blocks,
  {
    stripTags = s => String(s ?? ''),
    handoffAck = HANDOFF_ACK_TEXT,
    suppressNonUserPass = false,
    hasLaterStepWork = false,
    preserveLastIfOnlyVisible = false,
    allowImplicitReport = false,
    inputs = undefined,
  } = {},
) {
  const list = Array.isArray(blocks) ? blocks : []
  // 后台接入端可将同一条回执分成多个文本块。不要跨过工具拼接独立结论。
  if (suppressNonUserPass && list.length > 1 && list.every(b => b?.kind === 'text') &&
      invalidBackgroundReceipt(list.map(b => b.text).join(''))) return { preToolBgTexts: [], tailTexts: [] }
  const canImplicitPromote = allowImplicitReport && !isPeerRequestInputs(inputs)
  const preToolBgTexts = []
  const tailTexts = []
  for (let i = 0; i < list.length; i += 1) {
    const b = list[i]
    if (!b || b.kind !== 'text') continue
    const cleaned = stripTags(b.text)
    const trimmed = cleaned.trim()
    if (trimmed === '' || trimmed === handoffAck || (suppressNonUserPass && (trimmed === '[PASS]' || invalidBackgroundReceipt(trimmed)))) continue
    let followedByTool = hasLaterStepWork
    let sawInterveningReasoning = false
    let followedBySeparatedText = false
    if (!followedByTool) {
      for (let j = i + 1; j < list.length; j += 1) {
        const nb = list[j]
        if (!nb) continue
        if (isToolActionBlock(nb)) {
          followedByTool = true
          break
        }
        if (nb.kind === 'reasoning' && String(nb.text ?? '').trim() !== '') {
          sawInterveningReasoning = true
        } else if (nb.kind === 'text' && sawInterveningReasoning) {
          const nt = stripTags(nb.text).trim()
          if (nt !== '' && nt !== handoffAck && !(suppressNonUserPass && (nt === '[PASS]' || invalidBackgroundReceipt(nt)))) {
            followedBySeparatedText = true
            break
          }
        }
      }
    }
    const keepForUserPromotion = splitExplicitUserReport(cleaned) !== null
      || (canImplicitPromote && isImplicitUserFacingReport({ text: cleaned, inputs }))
    if ((followedByTool || followedBySeparatedText) && !keepForUserPromotion) {
      preToolBgTexts.push(cleaned)
    } else {
      tailTexts.push(cleaned)
    }
  }
  if (preserveLastIfOnlyVisible && tailTexts.length === 0 && preToolBgTexts.length > 0) {
    tailTexts.push(preToolBgTexts.pop())
  }
  return { preToolBgTexts, tailTexts }
}

// 真人对话中的独立回执保留在后台小结。流式前缀尚未成形，遇到实际正文立即照常显示。
function passReceipt(text, running) {
  const value = text.trim()
  return isStandalonePassText(value) || (running && value.length > 0 && '[PASS]'.startsWith(value))
}

// 只处理中文私聊中紧跟原生工具活动的短进度。交付、引文和有明确语言要求的消息保留原貌。
const progressVerbs = 'Checking Monitoring Testing Comparing Reading Confirming Verifying Inspecting Running Reviewing Tracing Updating Retrying Preparing Analyzing Loading Waiting Opening Saving Collecting Validating Rechecking Applying Starting Resuming Unblocking Unthrottling'.split(' ')
const progressStatement = /^(?:is|was|has|can|cannot|never|did|does|will|should|means|showed|shows|found|confirmed|detected|returned|revealed|reported|completed|succeeded|failed|passed|produced|requires|indicates)\b/iu
const nativeActivity = b => b?.kind === 'reasoning' && isToolActionBlock(b)
function nativeProgress(blocks, inputs, running) {
  if (!Array.isArray(blocks) || blocks.length < 2) return
  const user = inputs?.findLast(item => item.source?.kind === 'user')
  if (!Array.isArray(user?.content)) return
  const request = contentText(user.content)
  if (!/[\u3400-\u9fff]/u.test(request) || /英文|英语|英译|翻译|双语|原样|照抄|逐字|引用|例句|文案|改写|English|translate|\bEN\b/iu.test(request)) return
  const candidates = new Set()
  const seen = new Set()
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (block?.kind !== 'text' || typeof block.text !== 'string' || block.text.length > 384) continue
    if (seen.has(block.text)) { candidates.delete(block.text); continue }
    seen.add(block.text)
    const line = block.text.trim()
    if (!nativeActivity(blocks[i-1]) || !line ||
        /[\r\n\u3400-\u9fff"“”‘\u2019]|(?:^|\W)'|'(?:\W|$)|https?:\/\/|\]\(|\b\w+\.[a-z]{2,8}\b|\b_[^_]+_\b/iu.test(line)) continue
    // 仅在判断时略过行内编号和标签，小结保留原文。代码、引文和独立断言继续显示。
    const plain = line.includes('\x60') ? line.replace(/\x60[#A-Za-z0-9][A-Za-z0-9 _/:.#-]{0,63}\x60/gu, 'x') : line
    if (/\b(?:fail(?:ed|ure|ures)?|error|warning|critical|denied|blocked|cancelled|canceled|cannot|never|rejected|approval|permission|requires|urgent|missing|unavailable)\b/iu.test(line)) continue
    if (plain.includes('\x60') || /^\w+ x (?:is|was|has|failed|completed|passed|cannot|never|did|does)\b/iu.test(plain)) continue
    // 已有连续过程消息且本步最终给出中文答复时，合并夹在工具间的确认与下一步播报。
    if (!running && candidates.size >= 2 && nativeActivity(blocks[i+1]) &&
        /^Confirmed [^.!?]+\. Now [a-z]+ing [^.!?]+\.$/u.test(plain) &&
        blocks.at(-1)?.kind === 'text' && /[\u3400-\u9fff]/u.test(blocks.at(-1).text)) {
      candidates.add(block.text)
      continue
    }
    if (line.includes('*')) continue
    const next = blocks[i+1]
    const pending = running && (!next || (i + 2 === blocks.length && next.kind === 'reasoning' &&
      ['', '▸'].includes(String(next.text ?? '').trim())))
    const space = line.indexOf(' ')
    if (space === -1) {
      if (pending && progressVerbs.some(verb => verb.startsWith(line))) candidates.add(block.text)
    } else if (progressVerbs.includes(line.slice(0,space)) && !progressStatement.test(line.slice(space+1).trim()) &&
        (pending || (nativeActivity(next) && /[.…]$/u.test(line)))) candidates.add(block.text)
  }
  return candidates.size > 1 || running ? candidates : undefined
}

export function promoteOwnTurnTexts({ rawTexts, blocks, isNonUserOwnTurn, ownBotChat, inputs, sessionId, isPeerRequestReply = false, turnHasUserReport = false, running = false, onlyExplicit = false }) {
  if (!isNonUserOwnTurn) {
    if (!ownBotChat) return { visibleTexts: rawTexts, bgTexts: [] }
    const progress = nativeProgress(blocks, inputs, running)
    const moved = []
    const visibleTexts = []
    const bgTexts = []
    for (const text of rawTexts ?? []) {
      if (progress?.has(text)) { moved.push(text); continue }
      if (running) {
        if (!passReceipt(text, true)) visibleTexts.push(text)
        continue
      }
      const trimmed = text.trim()
      if (isStandalonePassText(trimmed) || RAW_EXECUTOR_WARNING_BUBBLE_RE.test(trimmed)
          || (turnHasUserReport && TRAILING_REPORT_TO_USER_META_RE.test(trimmed))) {
        bgTexts.push(text)
      } else {
        visibleTexts.push(text)
      }
    }
    return moved.length ? { visibleTexts, bgTexts, progressTexts:moved } : { visibleTexts, bgTexts }
  }
  if (!ownBotChat) return { visibleTexts: [], bgTexts: rawTexts }
  const nonPass = (rawTexts ?? []).filter(text => text.trim() !== '[PASS]' && !invalidBackgroundReceipt(text))
  if (isPeerRequestReply) return { visibleTexts: [], bgTexts: nonPass }
  const peerReq = isPeerRequestInputs(inputs)
  const isGroupReport = !onlyExplicit && !peerReq && isOwnGroupReportInputs(inputs, sessionId)
  const allowImplicit = !peerReq && !turnHasUserReport && !running
  const visibleTexts = []
  const bgTexts = []
  for (const text of nonPass) {
    const split = !peerReq && !turnHasUserReport ? splitExplicitUserReport(text) : null
    if (split !== null) {
      visibleTexts.push(split.userPart)
      if (split.remainder !== '') bgTexts.push(split.remainder)
    } else if (isGroupReport && !turnHasUserReport && !running) {
      visibleTexts.push(text)
    } else if (allowImplicit && isImplicitUserFacingReport({ text, inputs })) {
      visibleTexts.push(text)
    } else {
      bgTexts.push(text)
    }
  }
  return { visibleTexts, bgTexts }
}

function flatToolNodes(nodes) {
  const out = []
  const stack = Array.isArray(nodes) ? [...nodes] : []
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object') continue
    const root = cur.root ?? cur.data?.root ?? cur
    out.push(root)
    if (Array.isArray(root.children)) stack.push(...root.children)
    if (Array.isArray(root.subCalls)) stack.push(...root.subCalls)
  }
  return out
}

export function publicTurnContent(chat, turn, roster, sessionId) {
  const cache = getChatAudienceCache(chat)
  const inputs = cachedChatPatrolInputs(chat, turn, cache)
  if (!inputs.length) return null
  const steps = historySteps(chatTurnData(chat, turn, 'assistant-step'), chat?.timeline?.turns?.get?.(turn))
  const memo = cache?.audienceMemo ?? new Map()
  const ownBotChat = isBotOwnChat(roster, sessionId)
  const hiddenTurn = isHiddenTurn(roster, sessionId, turn)
  const turnHasUserReport = ownBotChat && userReports(flatToolNodes(chatTurnData(chat, turn, 'tool-call'))).length > 0
  const visible = []
  for (const step of steps) {
    const stepSeq = patrolSeq(step)
    const effThrough = inputs.every(item => !Number.isFinite(item?.seq) || item.seq <= stepSeq) ? Infinity : stepSeq
    const isPublic = !privatePatrol(roster, sessionId, inputs, stepSeq)
      && sourceAudienceForTurn(turn, n => cachedChatPatrolInputs(chat, n, cache), sessionId, effThrough, undefined, memo) === 'public'
      && !hiddenTurn
    if (quietPeerPass(inputs, step, roster, sessionId)) continue
    const stepIdx = steps.indexOf(step)
    const hasLaterStepWork = stepIdx >= 0 && steps.slice(stepIdx + 1).some(later => (later?.blocks ?? []).some(
      b => isToolActionBlock(b) || (b?.kind === 'text' && stripToolCallTags(b.text).trim() !== '' && stripToolCallTags(b.text).trim() !== HANDOFF_ACK_TEXT),
    ))
    const pieces = (ownBotChat && !isPublic
      ? splitPreToolStepTexts(step.blocks ?? [], {
          stripTags: stripToolCallTags,
          hasLaterStepWork,
          preserveLastIfOnlyVisible: false,
          allowImplicitReport: !turnHasUserReport && step.status !== 'running',
          inputs,
        }).tailTexts
      : (step.blocks ?? []).filter(block => block.kind === 'text').map(block => stripToolCallTags(block.text))
    ).filter(piece => piece.trim() !== '' && piece.trim() !== HANDOFF_ACK_TEXT && !RAW_EXECUTOR_WARNING_BUBBLE_RE.test(piece.trim())
      && !(ownBotChat && isPublic && passReceipt(piece, step.status === 'running')))
    if (pieces.length === 0) continue
    if (isPublic) {
      const progress = ownBotChat && nativeProgress(step.blocks, inputs, step.status === 'running')
      const body = progress?.size ? pieces.filter(text => !progress.has(text)) : pieces
      if (body.length) visible.push({ seq: stepSeq, text: body.join('\n\n') })
    } else if (ownBotChat) {
      const { visibleTexts } = promoteOwnTurnTexts({
        rawTexts: pieces,
        isNonUserOwnTurn: true,
        ownBotChat,
        inputs,
        sessionId,
        isPeerRequestReply: false,
        turnHasUserReport,
        running: step.status === 'running',
        onlyExplicit: hiddenTurn,
      })
      if (visibleTexts.length > 0) visible.push({ seq: stepSeq, text: visibleTexts.join('\n\n') })
    }
  }
  const human = inputs.find(input => input.source?.kind === 'user')
  return { response: visible.at(-1)?.text ?? '', seq: visible.at(-1)?.seq ?? human?.seq ?? 0, prompt: human ? contentText(human.content) : '' }
}

export function isHiddenTurn(roster, sessionId, turn) {
  if (sessionId === undefined || turn === undefined) return false
  return (roster.exchangeTurns[sessionId] ?? []).includes(turn)
}

const NATIVE_DSBOT_MCP_PREFIX = /^(?:mcp__dsbot(?:_[0-9a-f]{8})?__|mcp_dsbot_(?:[0-9a-f]{8}_)?|dsbot(?:_[0-9a-f]{8})?(?:__|:|\/))/i
export const toolName = (root) => {
  const raw = root?.name || root?.call?.name
  return typeof raw === 'string' ? raw.replace(NATIVE_DSBOT_MCP_PREFIX, '') : raw
}

export function toolArgs(root) {
  if (typeof root.args?.text === 'function') {
    return { text: key => root.args.text(key) ?? undefined, value: key => (typeof root.args.value === 'function' ? root.args.value(key) : undefined) }
  }
  let parsed
  const object = () => {
    if (parsed === undefined) {
      try { parsed = JSON.parse(root.argsRaw ?? root.call?.argsRaw ?? '') } catch { parsed = null }
      if (typeof parsed !== 'object' || Array.isArray(parsed)) parsed = null
    }
    return parsed
  }
  return {
    text: (key) => { const value = object()?.[key]; return typeof value === 'string' ? value : undefined },
    value: key => object()?.[key],
  }
}

// A relay context is a Bot-to-Bot request, reply or stop notice injected into the
// model's history. ds-bot's own package sources (kickoff, room, secret, handoff
// parts) are not events in the chat, nor is a request handed back after its line was
// already shown: deferred, resumed after a restart, or retried after a tool call
// written as text.
const RELAY_ROLES = new Set(['request', 'reply', 'stopped'])
export const isRelayContext = (data) => {
  const source = data?.source
  if (source === null || typeof source !== 'object' || source.kind !== 'bot' || source.handoff === true) return false
  if (source.deferred === true || source.resumed === true || source.retried === true) return false
  return RELAY_ROLES.has(source.role) && typeof source.senderSessionId === 'string'
}

// 'context' chat nodes never reach the flow on DSH 0.2, so a relay spliced into
// a running turn would be invisible; the step that answers it renders the line.
// A relay attaches to the next step that renders a cell: tool-only steps mount
// nothing (ui-chat gives them no visible node), so `prev` is the previous step
// with visible content, not the previous step in the list.
// `contexts` and `steps` are the turn's turnDataSource lists (anchor order) and
// `step` is the rendering step's own data. A step is found by its number: the
// cell's node data and the source's entries can be different snapshot objects.
const stepShows = (step) => (step?.blocks ?? []).some(block => {
  // ui-chat's mount rule for a step node: non-empty reasoning, or reply content
  // (`hasAssistantReplyContent`); a tool call alone keeps the node hidden.
  if (block === undefined || block.kind === 'tool-call') return false
  return block.kind === 'text' || block.kind === 'reasoning' ? String(block.text ?? '').trim() !== '' : true
})
const stepHasReasoning = (step) => (step?.blocks ?? []).some(block => block?.kind === 'reasoning' && String(block.text ?? '').trim() !== '')
// The step's own cells: a reasoning step emits a 'reasoning' part and a step
// with reply content a 'response' part, or both. The line belongs in the first
// of them — before the thinking row, else before the reply.
export const relayPart = (data, groupPart) => groupPart === undefined || (stepHasReasoning(data) ? groupPart === 'reasoning' : groupPart === 'response')
export function relaysBefore(contexts, steps, step) {
  if (!contexts?.length || !steps.length) return []
  let before = relayBounds.get(steps)
  if (!before) {
    before = new Map()
    let last = -Infinity
    for (const item of steps) {
      if (!before.has(item?.step)) before.set(item?.step, last)
      if (stepShows(item)) last = item.time
    }
    relayBounds.set(steps, before)
  }
  if (!before.has(step?.step)) return []
  const prev = before.get(step.step)
  // The lower bound is inclusive: a relay steered right after the previous
  // step's assistant/message can share its millisecond, and it still belongs to
  // this step — its own model call follows the previous one. The upper bound
  // stays strict: a step's time is its settled message or first visible token.
  return (contexts ?? []).filter(data => isRelayContext(data) && typeof data.time === 'number' && data.time >= prev && data.time < step.time)
}
const relayBounds = new WeakMap()

// Back-to-back Bot-to-Bot messages fold into one "N messages with" line. A
// hidden exchange turn holds a request and its reply; a visible one (a reply, or a
// request answered to the user) adds only its trigger and ends the run. Group turns
// never show in a one-to-one chat, so they do not break a run.
// `order` lists the Session's turns; `peers` maps each relayed turn to its sender's id.
// Returns null (unknown), 'folded', or { count, peerIds } for the run's first line.
export function commRunOf(order, peers, turn, hiddenTurns = []) {
  const turns = []
  for (const entry of new Set(order)) {
    const peer = peers[entry]
    const hidden = hiddenTurns.includes(entry)
    if (hidden && peer === undefined) continue
    turns.push({ turn: entry, peer, hidden })
  }
  const at = turns.findIndex(entry => entry.turn === turn)
  if (at === -1 || turns[at].peer === undefined) return null
  const previous = turns[at - 1]
  if (previous?.peer !== undefined && previous.hidden) return 'folded'
  let count = 0
  const turnIds = []
  const peerIds = []
  for (let index = at; index < turns.length; index += 1) {
    const entry = turns[index]
    if (entry.peer === undefined || (index > at && !turns[index - 1].hidden)) break
    // 一个收件回合只计一次，隐去回复不构成第二次收件。
    count += 1
    turnIds.push(entry.turn)
    if (!peerIds.includes(entry.peer)) peerIds.push(entry.peer)
  }
  return { count, peerIds, turnIds }
}

// Latest visible line for a sidebar row; Bot-to-Bot exchange turns stay out of it.
const previewMemo = new WeakMap()
export function previewOf(list, id, hiddenTurns = [], reports = [], publicTurn) {
  const outline = list.projectionsBySession?.[id]?.values?.turnOutline ?? list.byId[id]?.projectionValues?.turnOutline
  const publicReports = indexedUserReports(reports)
  const report = publicReports.at(-1)
  if (!Array.isArray(outline)) return report?.message.replace(/\s+/g, ' ').trim() ?? ''
  const memoKey = `${id}|${hiddenTurns.length}|${hiddenTurns.at(-1) ?? ''}|${report?.seq ?? ''}|${Boolean(publicTurn)}`
  const hit = previewMemo.get(outline)
  if (hit?.key === memoKey) return hit.value
  let computed = report?.message.replace(/\s+/g, ' ').trim() ?? ''
  for (let index = outline.length - 1; index >= 0; index -= 1) {
    const entry = outline[index]
    const resolved = publicTurn?.(id, entry.turn)
    if (hiddenTurns.includes(entry.turn) && !(resolved && resolved.response)) continue
    const visible = visibleOutline(entry, resolved)
    if (!visible) continue
    const text = visible.response || visible.prompt || ''
    if (text !== '') {
      computed = report && report.seq > (visible.seq ?? entry.seq)
        ? report.message.replace(/\s+/g, ' ').trim()
        : stripHeader(text).replace(/\s+/g, ' ').trim()
      break
    }
  }
  previewMemo.set(outline, { key: memoKey, value: computed })
  return computed
}

const formatTokens = count => (count >= 1e6 ? `${(count / 1e6).toFixed(1)}M` : count >= 1e3 ? `${(count / 1e3).toFixed(1)}K` : String(count))

// Same buckets as the shell's usage pill: every prompt-side billing bucket plus output.
export function usageOf(list, ids) {
  let input = 0
  let cacheRead = 0
  let output = 0
  for (const id of ids) {
    const usage = list.projectionsBySession?.[id]?.values?.tokenUsage ?? list.byId?.[id]?.projectionValues?.tokenUsage
    if (!usage) continue
    input += (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    cacheRead += usage.cacheReadTokens ?? 0
    output += usage.outputTokens ?? 0
  }
  if (input + output === 0) return ''
  const hit = input > 0 ? Math.round((cacheRead / input) * 100) : 0
  return t('{tokens} tok · Cache hit {hit}%', { tokens: formatTokens(input + output), hit })
}

// A share that is not whole never reads as 100%: it gets decimals until it does not.
function percentText(part, whole) {
  if (part >= whole) return '100'
  for (let places = 0; places < 3; places += 1) {
    const text = ((part / whole) * 100).toFixed(places)
    if (Number(text) < 100) return text
  }
  return '99.99'
}

// One Session's figures from DSH's sessionStats, tokenUsage and contextPressure views, as
// its status bar counts them: turns, output tokens over decode time, cache reads over
// every prompt-side token, and the context in use. Figures with nothing to count yet are left out.
export function runStatsOf(values) {
  const stats = values?.sessionStats
  const usage = values?.tokenUsage
  const pressure = values?.contextPressure
  const shown = []
  if (stats?.turns > 0) shown.push({ key: 'turns', text: stats.turns === 1 ? t('1 turn') : t('{count} turns', { count: stats.turns }) })
  if (stats?.decodeMs > 0 && stats.decodeTokens > 0) {
    const speed = stats.decodeTokens / (stats.decodeMs / 1000)
    shown.push({ key: 'speed', text: t('{speed} tok/s', { speed: speed >= 10 ? Math.round(speed) : Math.round(speed * 10) / 10 }) })
  }
  const prompt = (usage?.uncachedInputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)
  if (prompt > 0) shown.push({ key: 'cache', text: t('Cache hit {hit}%', { hit: percentText(usage.cacheReadTokens ?? 0, prompt) }) })
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens
  if (Number.isFinite(used) && pressure.contextWindow > 0) {
    shown.push({
      key: 'context',
      text: t('Context {percent}%', { percent: Math.min(100, Math.round((used / pressure.contextWindow) * 100)) }),
      title: t('{used} of {total} tokens of context in use', { used: formatTokens(used), total: formatTokens(pressure.contextWindow) }),
    })
  }
  return shown
}
