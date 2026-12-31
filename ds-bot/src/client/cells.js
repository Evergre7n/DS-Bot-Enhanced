import { followGroup, groupCache, sameGroupPage } from './group-watch.js'
// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createContext, createElement as h, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import * as ui from './dsh-primitives.js'
import { BotMarkdown, IMAGE_FILE_EXT, buildLocalMediaUrl } from './bot-markdown.js'
import { isInsideInactiveDeck } from './ram-deck.js'
import { inkText } from './inks.js'
import { isStandalonePassText } from '../shared/native-human-restart.js'
import { linkMentions, normalizeFileLinks, mentionTarget, dayLabel, contentText, stripHeader, stripToolCallTags, currentPart, isBotOwnChat, isHiddenTurn, isRelayContext, relaysBefore, relayPart, commRunOf, toolName, toolArgs, reminderPrompts, elapsedLabel, clockLabel, messageClock, patrolSeq, patrolInputs, privatePatrol, userReports, contentSourceAudience, privateSourceContent, quietPeerPass, extractPeerReplyRecipient, promoteOwnTurnTexts, splitPreToolStepTexts, HANDOFF_ACK_TEXT } from './text.js'
import { SmileIcon, ReplyIcon, DotsIcon, CheckIcon, DownloadIcon, CopyIcon, GoalIcon, MemoryIcon } from './icons.js'
import { ChangesCard } from './changes-card.js'
import { goalEventText } from './goal.js'
import { colorOf, toolState, BotMark, RoomAvatar } from './mark.js'
import { CellEmpty } from './cell-empty.js'
import { AskUserCell, SettledQuestion } from './questions.js'
import { AnsweredReply, ClosedView, WidgetCell } from './widget-cell.js'
import { SecretToolCell } from './secret-card.js'
import { ConnectorToolCell, MailToolCell } from './connectors.js'
import { HandoffCall } from './handoff-card.js'
import { AppAccessCall, ComputerCallRow, ComputerHandoffCall } from './computer.js'
import { mdLabels, t } from './i18n.js'
import { call } from './api.js'
import { failureLabel, knownFailure } from './diagnostics.js'
import { turnReasoning, thinkingStep, opensReply, stepActivity } from './turn-reasoning.js'
import { compressedRelayPreview, parseReplies, relayRange, stackReplies } from '../shared/group-replies.js'
import { FOLD_AT, FOLD_HUGE, stripLongNote, useFold } from './fold.js'
import { ReplyGuide } from './reading.js'
import { onDeckDeparture } from './ram-deck.js'
import { noHover, useViewport, viewBottom } from './motion.js'
import { BtwCardView } from './btw.js'
import { partIndexOf, withBtwRows } from './btw-model.js'
import { ViaTag } from './via-tag.js'
import { layoutOf, stepsExpanded, thinkingShown } from './themes.js'
import { historyStep, historySteps } from './native-history.js'

export { clockLabel }

// -------------------------------------------------------------------------
// Chat cells


const useNullUi = () => null
const FreezeGateContext = globalThis.__DS_BOT_FREEZE_GATE_CONTEXT__ ??= createContext(null)

// 按 roster 快照引用缓存轻量摘要，避免 1.5s 团队轮询触发非本会话或无关轮次的整表重渲染
const rosterSigCache = new WeakMap()
const identityRoster = value => value

function getRosterSig(roster) {
  if (!roster || typeof roster !== 'object') return null
  let cached = rosterSigCache.get(roster)
  if (cached !== undefined) return cached
  const bots = Array.isArray(roster.bots) ? roster.bots : []
  const rooms = Array.isArray(roster.rooms) ? roster.rooms : []
  let botsSig = ''
  for (let i = 0; i < bots.length; i += 1) {
    const b = bots[i]
    if (!b) continue
    const av = b.avatar
    botsSig += `${b.id ?? ''}\x1f${b.name ?? ''}\x1f${b.color ?? ''}\x1f${av?.shape ?? ''}\x1f${av?.image ?? ''}\x1f${b.sessionId ?? ''}\x1e`
  }
  let roomsSig = ''
  for (let i = 0; i < rooms.length; i += 1) {
    const r = rooms[i]
    if (!r) continue
    roomsSig += `${r.id ?? ''}\x1f${r.name ?? ''}\x1f${r.color ?? ''}\x1f${r.icon ?? ''}\x1f${r.admin ?? ''}\x1f${r.sessionId ?? ''}\x1f${Array.isArray(r.members) ? r.members.join(',') : ''}\x1e`
  }
  const prefs = roster.prefs
  const prefsSig = `${layoutOf(prefs)}|${stepsExpanded(prefs) ? 1 : 0}|${thinkingShown(prefs) ? 1 : 0}|${prefs?.enterToSend === false ? 0 : 1}`
  const teamSig = `${roster.ready ? 1 : 0}|${roster.mainBotId ?? ''}|${botsSig}|${roomsSig}`
  cached = {
    botsSig,
    teamSig,
    prefsSig,
    baseBySession: new Map(),
    cardsBySession: new Map(),
    earlierBySession: new Map(),
    exchangeBySession: new Map(),
    exchangeSetBySession: new Map(),
  }
  rosterSigCache.set(roster, cached)
  return cached
}

function sessionBaseSig(roster, cache, sessionId) {
  let sig = cache.baseBySession.get(sessionId)
  if (sig !== undefined) return sig
  const self = roster.byId?.[sessionId]
  const room = roster.roomsById?.[sessionId]
  const selfParts = Array.isArray(self?.parts) ? self.parts.join(',') : ''
  const roomParts = Array.isArray(room?.ownParts) ? room.ownParts.join(',') : ''
  const own = isBotOwnChat(roster, sessionId) ? 1 : 0
  sig = `${own}|${self?.id ?? ''}|${self?.sessionId ?? ''}|${selfParts}|${room?.id ?? ''}|${room?.sessionId ?? ''}|${roomParts}`
  cache.baseBySession.set(sessionId, sig)
  return sig
}

function sessionExchangeSet(roster, cache, sessionId) {
  let set = cache.exchangeSetBySession.get(sessionId)
  if (set !== undefined) return set
  const list = roster.exchangeTurns?.[sessionId]
  set = Array.isArray(list) && list.length > 0 ? new Set(list) : null
  cache.exchangeSetBySession.set(sessionId, set)
  return set
}

function sessionExchangeFullSig(roster, cache, sessionId) {
  let sig = cache.exchangeBySession.get(sessionId)
  if (sig !== undefined) return sig
  const list = roster.exchangeTurns?.[sessionId]
  sig = Array.isArray(list) && list.length > 0 ? list.join(',') : ''
  cache.exchangeBySession.set(sessionId, sig)
  return sig
}

function sessionEarlierSig(roster, cache, sessionId) {
  let sig = cache.earlierBySession.get(sessionId)
  if (sig !== undefined) return sig
  const parts = roster.byId?.[sessionId]?.parts
  if (!Array.isArray(parts) || parts.length === 0) {
    sig = ''
  } else {
    sig = JSON.stringify(parts.map(part => roster.closedCards?.[part] ?? null))
  }
  cache.earlierBySession.set(sessionId, sig)
  return sig
}

function sessionCardsSig(roster, cache, sessionId) {
  let sig = cache.cardsBySession.get(sessionId)
  if (sig !== undefined) return sig
  const selfId = roster.byId?.[sessionId]?.id ?? sessionId
  const secretReqs = roster.secretRequests?.[selfId]
  const connReqs = roster.connectorRequests?.[selfId]
  const mailReqs = roster.mailRequests?.[selfId]
  sig = JSON.stringify([
    roster.closedCards?.[sessionId] ?? null,
    roster.questions?.[sessionId] ?? null,
    roster.views?.[sessionId] ?? null,
    secretReqs ?? null,
    Array.isArray(secretReqs) && secretReqs.length > 0 ? (roster.secrets ?? []).map(s => [s.name, s.scope]) : null,
    connReqs ?? null,
    mailReqs ?? null,
    Array.isArray(mailReqs) && mailReqs.length > 0 ? (roster.connectors?.mail?.accounts ?? []).map(a => [a.id, a.address, a.label]) : null,
  ])
  cache.cardsBySession.set(sessionId, sig)
  return sig
}

export function sameChatRoster(prev, next, sessionId, opts = null) {
  if (prev === next) return true
  if (!prev || !next) return false
  const pc = getRosterSig(prev)
  const nc = getRosterSig(next)
  if (!pc || !nc) return false
  if (pc.teamSig !== nc.teamSig || pc.prefsSig !== nc.prefsSig) return false
  if (sessionBaseSig(prev, pc, sessionId) !== sessionBaseSig(next, nc, sessionId)) return false
  const own = isBotOwnChat(next, sessionId)
  if (opts?.turn !== undefined && own) {
    const pHidden = sessionExchangeSet(prev, pc, sessionId)?.has(opts.turn) ?? false
    const nHidden = sessionExchangeSet(next, nc, sessionId)?.has(opts.turn) ?? false
    if (pHidden !== nHidden) return false
  } else if (!own || opts?.fullExchange === true) {
    if (sessionExchangeFullSig(prev, pc, sessionId) !== sessionExchangeFullSig(next, nc, sessionId)) return false
  }
  if (opts?.includeCards === true) {
    if (sessionCardsSig(prev, pc, sessionId) !== sessionCardsSig(next, nc, sessionId)) return false
  }
  if (opts?.includeEarlier === true) {
    if (sessionEarlierSig(prev, pc, sessionId) !== sessionEarlierSig(next, nc, sessionId)) return false
  }
  if (opts?.imViaSeq !== undefined) {
    const pv = prev.imVia?.[sessionId]?.[opts.imViaSeq] ?? null
    const nv = next.imVia?.[sessionId]?.[opts.imViaSeq] ?? null
    if (pv !== nv) return false
  }
  return true
}

export function useChatRoster(useRoster, sessionId, opts) {
  const turn = opts?.turn
  const includeCards = opts?.includeCards === true
  const includeEarlier = opts?.includeEarlier === true
  const fullExchange = opts?.fullExchange === true
  const imViaSeq = opts?.imViaSeq
  const eq = useCallback(
    (prev, next) => sameChatRoster(prev, next, sessionId, { turn, includeCards, includeEarlier, fullExchange, imViaSeq }),
    [sessionId, turn, includeCards, includeEarlier, fullExchange, imViaSeq],
  )
  return useRoster(identityRoster, eq)
}

// `lead` (a sender avatar in group chats) sits beside the last bubble, in the same
// row, so it lines up with the bubble whether or not reactions hang below it.
// `fold`: past what a bubble folds (fold.js); `whole`: the last text is only the start
// of its message (see useFold). `time` marks the bubbles' message below them; a caller
// whose own head already shows one (the flat speaker line, the group name row) leaves it unset.
export function Bubbles({ texts, originalTexts, roster, selfId, actions, streaming, sessionId, msgKey, useUi, lead, mentions, fold = FOLD_AT, whole, time, textInteractionSource }) {
  const onClick = (event) => {
    const target = mentionTarget(event)
    if (target === null) return
    event.preventDefault()
    event.stopPropagation()
    actions.openSession(target)
  }
  const cleaned = texts.map(stripToolCallTags).filter(text => text.trim() !== '')
  const useReadUi = useUi ?? useNullUi
  let cursor = 0
  const reactions = useReadUi(state => (msgKey ? state.reactions?.[msgKey] ?? null : null))
  return h('div', { className: 'bt-astack', 'data-lead': lead ? '' : undefined, onClickCapture: onClick },
    cleaned.map((text, position) => {
      const last = position === cleaned.length - 1
      // 表情和引用仍按折叠前的气泡位置寻址。
      const original = originalTexts?.indexOf(text, cursor) ?? -1
      const index = original < 0 ? position : original
      cursor = index + 1
      return h(Bubble, {
        key: index, text, index, roster, selfId, actions, sessionId, msgKey, mentions, fold, textInteractionSource,
        picked: msgKey ? reactions?.[index] ?? [] : [],
        live: streaming && last,
        lead: lead && last ? lead : null,
        whole: last ? whole : undefined,
      })
    }),
    Number.isFinite(time) ? h('div', { className: 'bt-utime', title: clockLabel(time) }, messageClock(time)) : null)
}

// A folded message's last code block shows only its start; DS Bot draws its own
// copy control for it, bound to the whole block. DSH's and the app's copy
// buttons live in the block's banner and their markup differs, so none of
// theirs is intercepted or cloned.
function FoldCodeCopy({ code, actions }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      if (typeof code === 'function' && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        // Safari needs the clipboard write inside the click, before the attachment loads.
        const text = Promise.resolve().then(code).then(value => new Blob([value], { type: 'text/plain' }))
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })])
      } else {
        const text = typeof code === 'function' ? await code() : code
        if (!await ui.writeClipboard(text)) throw new Error('Could not copy the code block')
      }
      setCopied(true); setTimeout(() => setCopied(false), 1000)
    } catch (error) { actions?.reportError?.(error, 'copy') }
  }
  return h('button', { type: 'button', className: 'bt-tool bt-fold-copy', 'aria-label': copied ? t('Copied') : t('Copy'), title: copied ? t('Copied') : t('Copy'), onClick: copy }, copied ? h(CheckIcon) : h(CopyIcon))
}

// A folded message's last code block shows only its start. The start is not
// given to the host's Markdown — its block would carry a copy bound to the
// part shown — so DS Bot draws the part itself, with a copy bound to the
// whole block. `body` renders the markdown before the block.
const foldArea = (body, code, codeHead, actions) => (code === undefined ? body
  : h('div', { className: 'bt-fold-code' },
    body,
    h('pre', { className: 'bt-fold-pre' }, h('code', null, codeHead)),
    h(FoldCodeCopy, { code, actions })))

function Bubble({ text, index, roster, selfId, actions, sessionId, msgKey, mentions, fold, picked, live, lead, whole, textInteractionSource }) {
  const { shown, folded, control, code, codeHead } = useFold(text, { limit: fold, whole, live })
  const key = msgKey ? `${msgKey}:${index}` : undefined
  const botsSig = getRosterSig(roster)?.botsSig ?? ''
  const linkedText = useMemo(
    () => (shown === '' ? '' : linkMentions(normalizeFileLinks(shown), roster?.bots ?? [], selfId)),
    [shown, botsSig, selfId],
  )
  // 只放行确定不含 Markdown 语法的单行短句。流式、提及和复杂内容继续走原渲染器。
  const literal = !live && sessionId && !mentions && linkedText.length <= 512
    && linkedText.trim() === linkedText && /^[\p{L}\p{M}\p{N} ，。！？；：、（）【】“”’·…,!?]+$/u.test(linkedText)
  const body = linkedText === '' ? null : literal ? h('p', { 'data-markdown-variant':'compact' }, linkedText)
    : h(BotMarkdown, { text: linkedText, streaming: live, labels: mdLabels(), variant: 'compact', fileMentions: mentions, actions, sessionId })
  const row = useRef(null)
  // Touch has no hover: a tap on the bubble opens its tools, a tap elsewhere
  // closes them. Interactive targets keep their own meaning.
  const [toolsOpen, setToolsOpen] = useState(false)
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  useDismiss(toolsOpen, () => setToolsOpen(false), [row])
  const tapTools = (event) => {
    if (!noHover() || event.target instanceof Element && event.target.closest('a,button,input,textarea,select,pre,code,[role=button],[role=link]')) return
    setToolsOpen(value => !value)
  }
  const bubble = useRef(null)
  const area = foldArea(body, code, codeHead, actions)
  return h('div', {
    // 纯文本没有可聚焦的子元素，键盘先进入消息再访问按需挂载的操作。
    ref: row, className: 'bt-msg', tabIndex: live ? undefined : 0, onClick: tapTools,
    onPointerEnter: event => { if (event.pointerType !== 'touch') setHover(true) },
    onPointerLeave: () => setHover(false),
    onPointerCancel: () => setHover(false),
    onFocusCapture: () => setFocus(true),
    onBlurCapture: () => setFocus(false),
  },
    h('div', { className: 'bt-msg-line' },
      lead,
      h('div', { ref: bubble, className: 'bt-bubble', 'data-folded': folded || undefined, 'data-text-interaction-source': textInteractionSource ? '' : undefined },
        control ? h('div', { className: 'bt-fold-body' }, area) : area,
        control),
      h(ReplyGuide, { box: bubble, active: !live && !folded }),
      live ? null : h(MessageTools, { text: folded ? text : shown, name: roster.byId[selfId]?.name ?? t('Bot'), sessionId, react: key ? emoji => actions.toggleReaction(msgKey, index, emoji) : undefined, actions, open: toolsOpen, expose: hover || focus })),
    picked.length ? h('div', { className: 'bt-reacts' }, picked.map(emoji => h('button', {
      key: emoji, type: 'button', className: 'bt-react', 'aria-label': t('Remove reaction {emoji}', { emoji }), onClick: () => actions.toggleReaction(msgKey, index, emoji),
    }, emoji))) : null)
}

const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏']
// Half the reaction strip: six 32px buttons at 2px gaps plus its own padding and
// the 8px margin it keeps from the screen edge.
const STRIP_HALF = (REACTIONS.length * 34 + 10) / 2 + 8

// Closes a popover on a press outside the given elements or on Escape.
function useDismiss(open, close, refs) {
  useEffect(() => {
    if (!open) return undefined
    const offDeck = onDeckDeparture(close)
    const onDown = (event) => {
      if (refs.some(ref => ref.current?.contains(event.target))) return
      close()
    }
    const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('touchstart', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { offDeck?.(); window.removeEventListener('mousedown', onDown); window.removeEventListener('touchstart', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [open])
}

// The hover toolbar beside a reply bubble: Add reaction, Reply, More. `open` is
// the touch fallback: a tap on the bubble toggles it (see Bubble).
function MessageTools({ text, name, sessionId, react, actions, open: tapped, expose = true }) {
  // The anchor element is kept, not its rect: the visible viewport can move
  // (on-screen keyboard) while the popover is open.
  const [panel, setPanel] = useState(null)
  const [copied, setCopied] = useState(false)
  const tools = useRef(null)
  const pop = useRef(null)
  const tick = useViewport(panel !== null)
  const close = () => setPanel(null)
  useDismiss(panel !== null, close, [tools, pop])
  const open = (kind, event) => { if (panel?.kind === kind) { close(); return } setPanel({ kind, node: event.currentTarget }) }
  const place = useMemo(() => {
    if (!panel) return null
    const rect = panel.node.getBoundingClientRect()
    const below = rect.bottom + 220 < viewBottom()
    return panel.kind === 'react'
      // The strip hangs off its center anchor: clamp the center so the strip
      // itself stays inside the viewport.
      ? { left: Math.min(Math.max(rect.left + rect.width / 2, STRIP_HALF), window.innerWidth - STRIP_HALF), top: rect.top - 6, '--bt-origin': 'bottom center' }
      : { left: Math.min(rect.left, window.innerWidth - 208), ...(below ? { top: rect.bottom + 4 } : { bottom: viewBottom() - rect.top + 4, '--bt-origin': 'bottom left' }) }
  }, [panel, tick])
  // 保留菜单、触屏和焦点状态。未交互的消息不需要创建一整排隐藏按钮及其图标。
  if (!expose && !tapped && !panel) return null
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1000) })
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }))
    const link = Object.assign(document.createElement('a'), { href: url, download: `${name}-message.md` })
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const item = (label, Icon, run) => h('button', { key: label, type: 'button', role: 'menuitem', onClick: () => { close(); run() } }, h(Icon), label)
  return h('div', { ref: tools, className: 'bt-tools', 'data-open': panel !== null || tapped || undefined },
    react ? h('button', { type: 'button', className: 'bt-tool', 'aria-label': t('Add reaction'), title: t('Add reaction'), 'aria-expanded': panel?.kind === 'react', onClick: event => open('react', event) }, h(SmileIcon)) : null,
    sessionId ? h('button', { type: 'button', className: 'bt-tool', 'aria-label': t('Reply'), title: t('Reply'), onClick: () => actions.quote(sessionId, text) }, h(ReplyIcon)) : null,
    h('button', { type: 'button', className: 'bt-tool', 'aria-label': t('More message actions'), title: t('More'), 'aria-haspopup': 'menu', 'aria-expanded': panel?.kind === 'more', onClick: event => open('more', event) }, copied ? h(CheckIcon) : h(DotsIcon)),
    panel?.kind === 'react' ? createPortal(h('div', { ref: pop, className: 'bt-react-strip', role: 'menu', 'aria-label': t('Reactions'), style: place },
      REACTIONS.map(emoji => h('button', { key: emoji, type: 'button', role: 'menuitem', 'aria-label': emoji, onClick: () => { close(); react(emoji) } }, emoji))), document.body) : null,
    panel?.kind === 'more' ? createPortal(h('div', { ref: pop, className: 'bt-menu', role: 'menu', 'aria-label': t('Message actions'), style: place },
      item(t('Copy'), CopyIcon, copy), item(t('Download'), DownloadIcon, download)), document.body) : null)
}

// A Turn's settled thinking time, fetched per count of settled steps: while a turn
// runs each new settled step refetches; scrolling back to a loaded turn reuses it.
const CAPPED_CELL_MAP_MAX = 512
function setCappedMap(map, key, val) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= CAPPED_CELL_MAP_MAX) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, val)
}

const thinkingTimes = new Map()
function useThinkingMs({ sessionId, turn, settledSteps, skip }) {
  const key = `${sessionId}:${turn}:${settledSteps}`
  const [ms, setMs] = useState(() => thinkingTimes.get(key))
  useEffect(() => {
    if (skip || thinkingTimes.has(key)) { setMs(thinkingTimes.get(key)); return undefined }
    const control = new AbortController()
    call('thinking', { sessionId, turn }, control.signal)
      .then(value => { setCappedMap(thinkingTimes, key, value?.ms); setMs(value?.ms) })
      .catch(() => {})
    return () => control.abort()
  }, [key, skip])
  return ms
}

// The row starts closed. Few readers go through a whole chain of thought, so when opened
// it shows the last lines and the box scrolls for the rest. It stays at the end as later
// steps add reasoning, unless the reader has scrolled up. While a step of the turn is
// thinking the row shows immediately and ticks (`at` backs the live clock so it counts
// the settled steps too); settled, it shows the turn's exact thinking time if known.
// A live turn's row moves to the step that reasons now, so whether the reader opened it
// and where they scrolled is kept per turn (`viewKey`), not per row.
const rowViews = new Map()
export function ThinkingRow({ text, live, at, ms, viewKey, textInteractionSource, defaultStepsOpen = false }) {
  const box = useRef(null)
  const view = useRef(rowViews.get(viewKey))
  const atEnd = useRef(view.current?.atEnd ?? true)
  const [open, setOpen] = useState(() => (live || defaultStepsOpen ? (view.current?.open ?? false) : Boolean(view.current?.pinnedSettled && view.current?.open)))
  const [fade, setFade] = useState(undefined)
  const prevThinkDeps = useRef({ live, defaultStepsOpen, viewKey })
  const remember = patch => { if (viewKey !== undefined) setCappedMap(rowViews, viewKey, { ...rowViews.get(viewKey), ...patch }) }
  useEffect(() => {
    const prev = prevThinkDeps.current
    prevThinkDeps.current = { live, defaultStepsOpen, viewKey }
    if (prev.defaultStepsOpen !== defaultStepsOpen && !defaultStepsOpen && !live) {
      remember({ open: false, pinnedSettled: false })
      setOpen(false)
      return
    }
    if (prev.live && !live && !defaultStepsOpen && !rowViews.get(viewKey)?.pinnedSettled) {
      remember({ open: false })
      setOpen(false)
    }
  }, [live, defaultStepsOpen, viewKey])
  const measure = () => {
    const el = box.current
    if (!el) return
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2
    remember({ atEnd: atEnd.current, top: el.scrollTop })
    const above = el.scrollTop > 0
    setFade(above && !atEnd.current ? 'both' : above ? 'top' : !atEnd.current ? 'bottom' : undefined)
  }
  const toggle = event => {
    if (syncingStepFlow || event.currentTarget?.hasAttribute?.('data-step-coalesced-hidden')) return
    const next = Boolean(event.currentTarget?.open)
    if (next) atEnd.current = true
    remember({ open: next, pinnedSettled: !live ? next : Boolean(rowViews.get(viewKey)?.pinnedSettled) })
    setOpen(next)
  }
  useLayoutEffect(() => {
    if (!open) return
    const el = box.current
    const restore = view.current
    view.current = undefined
    if (atEnd.current) el.scrollTop = el.scrollHeight
    else if (restore?.top !== undefined) el.scrollTop = restore.top
    measure()
  }, [text, open])
  const title = live ? t('Thinking') : t('Thought it through')
  return h('details', { className: 'bt-think', 'data-live-think': live ? '' : undefined, open, onToggle: toggle },
    h('summary', null, title,
      live && at !== undefined ? h(Elapsed, { at, className: 'bt-think-time' }) : null,
      !live && ms !== undefined ? h('span', { className: 'bt-think-time' }, `· ${elapsedLabel(Math.max(1000, ms))}`) : null),
    open ? h('div', { ref: box, className: 'bt-think-text', role: 'region', 'aria-label': title, tabIndex: 0, 'data-fade': fade, 'data-text-interaction-source': textInteractionSource && !live ? '' : undefined, onScroll: measure }, text) : null)
}

// The files a finished turn changed or delivered, linked from inline code in its
// reply as in DSH's own chat. DSH resolves them for the step that closes the turn.
function useFileMentions({ node, openFile, fileMentions, useTurnData, getFileTriggerProps }) {
  const tail = useTurnData?.('turn-tail')
  const location = node.location
  const turn = location?.kind === 'turn' || location?.kind === 'step' ? location.turn : undefined
  const seq = node.data.finalNode?.seq
  return useMemo(() => {
    if (typeof fileMentions !== 'function' || turn?.status !== 'closed' || seq === undefined) return undefined
    return tail?.closing?.finalNode.seq === seq ? fileMentions({ turn, seq, openFile }, getFileTriggerProps) : undefined
  }, [fileMentions, getFileTriggerProps, openFile, seq, tail, turn])
}

// 图片正文只用 DSH 的同 Session 授权取图入口和官方原图预览，不解析 Markdown 或路径。
function BotImage({ attachment, sessionId, actions }) {
  const [src, setSrc] = useState(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let stopped = false
    let reference
    setSrc(null); setFailed(false); setOpen(false)
    if (!sessionId || typeof actions?.imageUrl !== 'function' || typeof actions?.retainImageSession !== 'function') {
      setFailed(true)
      return undefined
    }
    Promise.resolve().then(async () => {
      if (stopped) return undefined
      reference = actions.retainImageSession(sessionId)
      await reference.ready
      if (stopped) return undefined
      return actions.imageUrl(sessionId, attachment)
    }).then((url) => {
      if (!stopped) {
        if (typeof url === 'string' && url) setSrc(url)
        else setFailed(true)
      }
    }, () => {
      if (!stopped) setFailed(true)
    })
    return () => { stopped = true; reference?.release() }
  }, [sessionId, attachment.attachmentId, actions])
  const label = attachment.name || 'Image'
  return h('div', { 'data-dsbot-image-id': attachment.attachmentId, 'data-dsbot-image-session': sessionId, className: 'bt-original-image', style: { maxWidth: '100%', margin: '8px 0' } },
    src
      ? h('button', { type: 'button', 'aria-label': `Open original image ${label}`, onClick: () => setOpen(true), style: { display: 'block', padding: 0, border: 0, background: 'transparent', cursor: 'zoom-in', maxWidth: '100%' } },
          h('img', { src, alt: label, onError: () => setFailed(true), style: { display: 'block', maxWidth: '100%', maxHeight: 320, objectFit: 'contain', borderRadius: 12 } }))
      : h('span', { role: 'status' }, failed ? 'Image unavailable' : 'Loading image…'),
    src && open && ui.ImageLightbox
      ? h(ui.ImageLightbox, { src, alt: label, labels: { close: 'Close', zoomIn: 'Zoom in', zoomOut: 'Zoom out', resetZoom: 'Reset zoom', download: 'Download' }, onClose: () => setOpen(false) })
      : null)
}

export function BotImages({ images = [], occurrences, sessionId, actions }) {
  const rows = occurrences ?? images.map(attachment => ({ attachment, sessionId }))
  return rows.length
    ? h('div', { className: 'bt-original-images' }, rows.map((row, index) => (row.attachment?.attachmentId
        ? h(BotImage, { key: `${row.sessionId ?? sessionId}:${row.attachment.attachmentId}:${index}`, attachment: row.attachment, sessionId: row.sessionId ?? sessionId, actions })
        : null)))
    : null
}

function patrolToolStatus(call, settled) {
  if (!settled) return call.phase === 'preparing' ? t('Preparing') : t('No result seen')
  if (call.error?.code === 'interrupted') return t('Interrupted')
  if (call.error?.code === 'ABORTED_BEFORE_DISPATCH') return t('Canceled before dispatch')
  if (call.isError === true || call.error !== undefined) return t('Error recorded')
  return t('Result recorded')
}

function patrolDetail(trigger, steps, tools, inputs, roster, sessionId, turn, actions) {
  const textRows = []
  if (trigger?.source?.kind === 'schedule') textRows.push(contentText(trigger.content))
  for (const step of steps) {
    if (privatePatrol(roster, sessionId, inputs, patrolSeq(step))) {
      const text = (step.blocks ?? []).filter(block => (block.kind === 'text' || block.kind === 'reasoning') && typeof block.text === 'string').map(block => block.text).join('\n\n')
      if (text) textRows.push(text)
    }
  }
  const visibleAt = seq => privatePatrol(roster, sessionId, inputs, seq) && contentSourceAudience(sessionId, inputs, turn, seq, actions) === 'quiet'
  const toolRows = []
  for (const data of tools) {
    for (const call of callTree(data.root ?? data)) {
      if (!visibleAt(patrolSeq(call))) continue
      const callSeq = Number.isSafeInteger(call.callSeq) ? call.callSeq : undefined
      if (callSeq !== undefined && !visibleAt(callSeq)) continue
      const settled = call.kind === 'tool-result'
      const resultSeq = settled && Number.isSafeInteger(call.seq) ? call.seq : undefined
      const callId = typeof call.callId === 'string' && call.callId !== '' ? call.callId : undefined
      const args = call.argsRaw ?? call.call?.argsRaw
      const result = settled
        ? (call.content ?? []).filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text !== '').map(block => block.text)
        : []
      toolRows.push({
        name: toolName(call) || t('Tool'),
        callSeq,
        resultSeq,
        callId,
        args: typeof args === 'string' ? args : '',
        result,
        settled,
        status: patrolToolStatus(call, settled),
      })
    }
  }
  return { text: textRows.filter(Boolean).join('\n\n'), toolRows }
}

export function PatrolDetails({ text, toolRows = [], sessionId, roster, actions, streaming = false }) {
  const selfId = roster.byId[sessionId]?.id
  const bubble = texts => h(Bubbles, { texts, roster, selfId, actions, fold: FOLD_HUGE })
  const copyText = toolRows.length === 0 ? '' : [text, ...toolRows.map(tool => [`[${tool.name}]`, tool.args, tool.result.join('\n')].filter(Boolean).join('\n'))].filter(Boolean).join('\n\n')
  return h('details', { className: 'bt-think bt-patrol-details', 'data-patrol-details': true },
    h('summary', null, t('Patrol details'), streaming ? ` · ${t('In progress')}` : null),
    h('div', { className: 'bt-think-text', role: 'region', 'aria-label': t('Patrol details'), tabIndex: 0 },
      text ? bubble([text]) : toolRows.length === 0 ? t('No body text') : null,
      copyText === '' ? null : h('div', { className: 'bt-patrol-record-actions' },
        t('Patrol record actions'),
        h(MessageTools, { text: copyText, name: roster.byId[selfId]?.name ?? t('Bot'), actions, open: true })),
      toolRows.length === 0 ? null : h('ol', { 'aria-label': t('Patrol tool calls') }, toolRows.map((tool, index) => h('li', { key: `${tool.callId ?? ''}:${tool.callSeq ?? ''}:${tool.resultSeq ?? ''}:${index}`, style: { marginBottom: 12 } },
        h('strong', null, tool.name, ' · ', tool.status),
        tool.callSeq === undefined ? null : h('span', null, ' · ', t('Call #{seq}', { seq: tool.callSeq })),
        tool.resultSeq === undefined ? null : h('span', null, ' · ', t('Result #{seq}', { seq: tool.resultSeq })),
        tool.callId === undefined ? null : h('div', null, t('Call ID '), h('code', { style: { userSelect: 'text', overflowWrap: 'anywhere' } }, tool.callId)),
        tool.args === '' ? null : h('div', null, t('Call arguments'), bubble([tool.args])),
        tool.result.length > 0
          ? h('div', null, t('Visible result text'), bubble(tool.result))
          : tool.settled ? h('div', null, t('No visible result text')) : null)))))
}

export function PatrolContextCell(props) {
  const kind = props.node.data.source?.kind
  return h(kind === 'schedule' || kind === 'dsbot-continuation' ? TriggerCell : CellEmpty, props)
}

function reportBubbles(reports, sessionId, roster, actions, useUi) {
  return reports.map(report => h(Fragment, { key: `report:${report.seq ?? report.callId}` },
    h(Bubbles, { texts: [report.message], roster, selfId: roster.byId[sessionId]?.id, actions, sessionId, msgKey: `${sessionId}:report:${report.seq ?? report.callId}`, useUi, fold: FOLD_HUGE, time: report.time }),
    h(BotImages, { images: report.images, sessionId: report.imageSessionId ?? sessionId, actions })))
}

// A terminal model step can repeat the plain-text answer already shown before
// its last tool call. The journal remains intact, including the terminal step.
export function repeatedToolAnswer(event, history, wasVisible) {
  const { turn, seq } = { turn: event.data?.turn, seq: event.seq }
  const finish = (row) => {
    const stream = row.data?.stream
    return Array.isArray(stream)
      ? stream.findLast(frame => frame?.type === 'chunk' && frame.chunk?.type === 'finish')?.chunk.reason?.kind
      : undefined
  }
  const plainText = (row, withTools) => {
    const blocks = row.data?.message?.content
    if (!Array.isArray(blocks)) return undefined
    const text = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
    if (text.length !== 1) return undefined
    if (withTools) {
      if (!blocks.some(block => block?.type === 'tool-call') || blocks.some(block => block?.type !== 'text' && block?.type !== 'tool-call')) return undefined
    } else if (blocks.some(block => block?.type !== 'text')) return undefined
    return text[0].text.trim()
  }
  if (!Number.isInteger(turn) || !Number.isInteger(seq) || finish(event) !== 'stop') return false
  const source = event.data?.message?.source
  if (source?.kind !== 'model' || typeof source.provider !== 'string' || typeof source.model !== 'string') return false
  const text = plainText(event, false)
  if (text === undefined) return false
  const prior = history.findLast(row => row.seq < seq && ['assistant/message', 'user/message', 'turn/start', 'turn/end'].includes(row.type))
  if (prior?.type !== 'assistant/message' || prior.data?.turn !== turn || finish(prior) !== 'tool-calls') return false
  const earlierSource = prior.data.message?.source
  return earlierSource?.kind === 'model' && earlierSource.provider === source.provider && earlierSource.model === source.model
    && plainText(prior, true) === text && wasVisible(prior)
}

function projectedAssistantMessage(step) {
  const node = step?.finalNode
  const evidence = node?.replyEvidence
  if (!evidence?.end || !Number.isInteger(node.seq)) return undefined
  return {
    type: 'assistant/message',
    seq: node.seq,
    data: {
      turn: step.turn,
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: evidence.end } } }],
      message: { source: evidence, content: step.blocks.map(block => ({ type: block.kind, text: block.text })) },
    },
  }
}

function stepNodeKey(step, fallbackIndex = 0) {
  return `step:${step?.step ?? step?.seq ?? step?.finalNode?.seq ?? fallbackIndex}`
}

function toolRootKey(root, fallbackIndex = 0) {
  return `tool:${root?.callId ?? root?.callSeq ?? root?.seq ?? fallbackIndex}`
}

const EMPTY_TURN_STEPS = []
const coalesceObjIds = new WeakMap()
let nextCoalesceObjId = 1
function getCoalesceObjId(obj) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return 0
  let id = coalesceObjIds.get(obj)
  if (id === undefined) {
    id = nextCoalesceObjId++
    coalesceObjIds.set(obj, id)
  }
  return id
}
// 宿主为同一回合共享不可变快照。按快照而非会话编号缓存，切换、回放和重载都能自然失效。
const stepFacts = new WeakMap()
const turnFacts = new WeakMap()
const reportPresence = new WeakMap()

function describeStep(step) {
  const known = stepFacts.get(step)
  if (known) return known
  let text = false, tool = false, activity = false
  for (const block of step?.blocks ?? []) {
    if (block?.kind === 'text') {
      const value = stripToolCallTags(block.text).trim()
      if (value && value !== HANDOFF_ACK_TEXT) text = true
    }
    if (block?.kind === 'tool_use' || block?.kind === 'tool-call' || block?.type === 'tool-call') tool = true
    if (block?.kind === 'reasoning' && /(?:^|\r?\n)▸\s+\S/u.test(String(block.text ?? ''))) activity = true
  }
  const value = { text, tool, activity }
  if (step && typeof step === 'object') stepFacts.set(step, value)
  return value
}
function hasUserReport(tools) {
  if (!Array.isArray(tools)) return false
  if (reportPresence.has(tools)) return reportPresence.get(tools)
  const found = tools.some(data => {
    const root = data?.root ?? data?.data?.root ?? data
    return root ? userReports(callTree(root)).length > 0 : false
  })
  reportPresence.set(tools, found)
  return found
}

function indexSteps(steps) {
  const cached = turnFacts.get(steps)
  if (cached) return cached
  let running = false, failed = false, settled = 0, lastTime, lastWork = -1
  let lastText, textSeq = -Infinity, seq = -Infinity, ordered = true
  const indices = new Map(), byNumber = new Map(), previous = new Map()
  let prior
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    if (!indices.has(step)) indices.set(step, i)
    if (!byNumber.has(step?.step)) byNumber.set(step?.step, i)
    const status = step?.status
    if (status === 'running') running = true
    else settled++
    if (step?.error !== undefined || status === 'error' || status === 'failed') failed = true
    if (typeof step?.time === 'number') lastTime = step.time
    const id = step?.finalNode?.seq
    if (Number.isInteger(id)) {
      if (id <= seq) ordered = false
      previous.set(id, prior)
      prior = step
      seq = id
    }
    const facts = describeStep(step)
    if (facts.text) {
      lastText = step
      const at = id ?? step?.seq
      if (Number.isInteger(at)) textSeq = Math.max(textSeq, at)
    }
    if (facts.text || facts.tool || facts.activity) lastWork = i
  }
  const result = { running, settled, failed, lastTime, lastWork, indices, byNumber, lastText, textSeq,
    thinking: thinkingStep(steps), previous: id => ordered && previous.has(id) ? previous.get(id)
      : steps.findLast(step => Number.isInteger(step?.finalNode?.seq) && step.finalNode.seq < id) }
  turnFacts.set(steps, result)
  return result
}

// 纯推理流仍可复用前一次合并结果。正文字数相同也要区分实际文本与活动行。
const latestFolds = new WeakMap()
function foldRevision(steps, index) {
  if (index.foldId !== undefined) return index.foldId
  const last = steps.at(-1)
  if (!last || last.status !== 'running' || steps.length < 2) return index.foldId = getCoalesceObjId(steps)
  const first = steps[0]
  if (!first || typeof first !== 'object') return index.foldId = getCoalesceObjId(steps)
  const before = latestFolds.get(first)
  const tail = JSON.stringify([last.step, last.seq, last.time, last.finalNode?.seq,
    (last.blocks ?? []).map(block => block?.kind === 'reasoning'
      ? ['activity', String(block.text ?? '').split('\n').filter(s => s.startsWith('▸ '))]
      : [block?.kind, block?.type, block?.text])])
  if (before && before.tail === tail && before.prefix.length === steps.length - 1
    && before.prefix.every((id, i) => getCoalesceObjId(steps[i]) === id)) {
    index.foldId = before.id
  } else {
    index.foldId = getCoalesceObjId(steps)
    latestFolds.set(first, { id: index.foldId, tail, prefix: steps.slice(0, -1).map(getCoalesceObjId) })
  }
  return index.foldId
}

const turnStepCoalesceCache = new WeakMap()

function getCoalescedTurnStepItems({ steps, tools, ownBotChat, isNonUserOwnTurn, inputs, roster, sessionId, turnClosed = false, turnFailed = false }) {
  if (!ownBotChat || !Array.isArray(tools)) return null
  const safeSteps = Array.isArray(steps) ? steps : EMPTY_TURN_STEPS
  const lastInput = Array.isArray(inputs) ? inputs.at(-1) : undefined
  const id = foldRevision(safeSteps, indexSteps(safeSteps))
  const subKey = [id, isNonUserOwnTurn, turnClosed, turnFailed, sessionId, getCoalesceObjId(roster?.byId),
    getCoalesceObjId(roster?.roomsById), inputs?.length, lastInput?.seq, getCoalesceObjId(lastInput?.source)].join(':')
  let bucket = turnStepCoalesceCache.get(tools)
  if (bucket !== undefined && bucket.has(subKey)) {
    return bucket.get(subKey)
  }
  const computed = coalesceTurnStepItems({ steps: safeSteps, tools, ownBotChat, isNonUserOwnTurn, inputs, roster, sessionId, turnClosed, turnFailed })
  if (bucket === undefined) {
    bucket = new Map()
    turnStepCoalesceCache.set(tools, bucket)
  } else if (bucket.size >= 8) {
    bucket.delete(bucket.keys().next().value)
  }
  bucket.set(subKey, computed)
  return computed
}

function coalesceTurnStepItems({ steps, tools, ownBotChat, isNonUserOwnTurn, inputs, roster, sessionId, turnClosed = false, turnFailed = false }) {
  if (!ownBotChat || !Array.isArray(tools)) return null
  const safeSteps = Array.isArray(steps) ? steps : []
  const turnHasUserReport = hasUserReport(tools)
  const facts = indexSteps(safeSteps)
  const hasCliStepActivity = facts.hasActivity ??= safeSteps.some(step => stepActivity(step).length > 0)
  const items = []

  safeSteps.forEach((step, idx) => {
    const key = stepNodeKey(step, idx)
    const seq = Number.isSafeInteger(step?.seq)
      ? step.seq
      : Number.isSafeInteger(step?.finalNode?.seq)
        ? step.finalNode.seq
        : (Number.MAX_SAFE_INTEGER - 2000 + idx)
    const peerPass = quietPeerPass(inputs, step, roster, sessionId)
    const stepRunning = step?.status === 'running'
    const stepHasToolCall = describeStep(step).tool
    const hasLaterStepWork = stepHasToolCall || idx < facts.lastWork
    const userForegroundStepTexts = !isNonUserOwnTurn
      ? (step?.blocks ?? [])
          .filter(block => block?.kind === 'text')
          .map(block => stripToolCallTags(block.text))
          .filter(text => text.trim() !== '' && text.trim() !== HANDOFF_ACK_TEXT)
      : null
    const { preToolBgTexts, tailTexts: rawStepTexts } = peerPass
      ? { preToolBgTexts: [], tailTexts: [] }
      : (!isNonUserOwnTurn
          ? { preToolBgTexts: [], tailTexts: userForegroundStepTexts }
          : splitPreToolStepTexts(step?.blocks ?? [], {
              stripTags: stripToolCallTags,
              suppressNonUserPass: true,
              hasLaterStepWork,
              preserveLastIfOnlyVisible: false,
              allowImplicitReport: !turnHasUserReport && !stepRunning,
              inputs,
            }))
    // 最后一句文字后仍可能有工具或原生执行记录。折叠行与单步都以最后一次实际工作为准。
    const isDeliveredFinalReply = turnClosed && !turnFailed && !facts.running && idx === facts.lastWork
      && !stepHasToolCall && !peerPass && describeStep(step).text
    let peerSrc
    if (isNonUserOwnTurn && (rawStepTexts.length > 0 || preToolBgTexts.length > 0)) {
      for (let i = inputs.length - 1; i >= 0; i -= 1) {
        const src = inputs[i]?.source
        if (!src) continue
        if (src.kind === 'bot' && typeof src.senderSessionId === 'string' && src.audience !== 'user' && src.roomId === undefined) { peerSrc = src; break }
        if (src.kind === 'dsbot-continuation' && src.routing?.info?.kind === 'bot'
          && typeof src.routing.info.senderSessionId === 'string' && src.routing.info.audience !== 'user'
          && src.routing.info.roomId === undefined) { peerSrc = src.routing.info; break }
      }
    }
    const hasNonPassStepText = rawStepTexts.some(s => String(s ?? '').trim() !== '' && String(s ?? '').trim() !== '[PASS]')
    const resolvedStepRecipient = isDeliveredFinalReply && peerSrc?.role === 'request'
      ? (roster.byId[peerSrc.senderSessionId] ?? { id: peerSrc.senderSessionId, name: peerSrc.senderName ?? t('a Bot'), color: 'gray' })
      : isDeliveredFinalReply && hasNonPassStepText ? extractPeerReplyRecipient(inputs, roster.byId) : undefined
    const replyBot = resolvedStepRecipient
      ? { ...resolvedStepRecipient, name: resolvedStepRecipient.name ?? t('a Bot') }
      : undefined
    const { visibleTexts, bgTexts: promotedBgTexts, progressTexts = [] } = promoteOwnTurnTexts({
      rawTexts: rawStepTexts, blocks:step?.blocks,
      isNonUserOwnTurn,
      ownBotChat,
      inputs,
      sessionId,
      isPeerRequestReply: Boolean(replyBot),
      turnHasUserReport,
      running: stepRunning,
    })
    const activeBgTexts = stepRunning ? [...preToolBgTexts, ...progressTexts] : [...preToolBgTexts, ...progressTexts, ...promotedBgTexts]
    let bgLines = []
    let bgNotes = []
    if ((isNonUserOwnTurn || ownBotChat) && activeBgTexts.length > 0) {
      const fullText = activeBgTexts.join('\n\n').trim()
      const firstLine = fullText.split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? ''
      if (firstLine) {
        const clipped = firstLine.length > 96 ? `${firstLine.slice(0, 93)}…` : firstLine
        if (replyBot) {
          bgLines = [`${t('Replied to')} ${replyBot.name} · ${clipped}`]
        } else {
          const noteTime = Number.isFinite(step?.time) ? step.time : (Number.isFinite(step?.finalNode?.time) ? step.finalNode.time : undefined)
          const roomNote = roomNoteInfoOf(inputs, roster)
          bgNotes = [{ text: fullText, preview: clipped, time: noteTime, ...(progressTexts.length ? { progress: true } : {}), ...(roomNote ?? {}) }]
        }
      }
    }
    const baseAct = stepActivity(step)
    const lines = bgLines.length > 0 ? [...baseAct, ...bgLines] : baseAct
    const hasRelayBefore = relayPart(step, undefined) && relaysBefore([], safeSteps, step).length > 0
    items.push({
      key,
      seq,
      order: idx * 2,
      breaksBefore: hasRelayBefore,
      lines,
      notes: bgNotes,
      breaksAfter: visibleTexts.length > 0,
    })
  })

  tools.forEach((toolData, idx) => {
    const root = toolData?.root ?? toolData?.data?.root ?? toolData
    if (!root) return
    const key = toolRootKey(root, idx)
    const allCalls = callTree(root)
    const firstSeq = root.callSeq ?? root.seq ?? allCalls[0]?.callSeq ?? allCalls[0]?.seq
    const seq = Number.isSafeInteger(firstSeq) ? firstSeq : (Number.MAX_SAFE_INTEGER - 1000 + idx)
    const reports = userReports(allCalls)
    const drawn = allCalls.filter(call => DRAWN.has(toolName(call)) || isComputerCall(toolName(call)))
    const lines = allCalls
      .filter(call => !DRAWN.has(toolName(call)) && !isComputerCall(toolName(call)))
      .filter(call => !(hasCliStepActivity && /^(?:dsbot-|mcp-)/.test(String(call.callId ?? ''))))
      .map(call => toolStepActivityLine(call))
      .filter(Boolean)
    items.push({
      key,
      seq,
      order: idx * 2 + 1,
      breaksBefore: reports.length > 0,
      lines,
      notes: [],
      breaksAfter: drawn.length > 0,
    })
  })

  items.sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.order - b.order))
  const byKey = new Map()
  let runOwnerKey = null
  let runLines = []
  let runNotes = []
  const flush = () => {
    if (runOwnerKey !== null) {
      byKey.set(runOwnerKey, { owner: true, lines: runLines, notes: runNotes })
      runOwnerKey = null
      runLines = []
      runNotes = []
    }
  }
  for (const item of items) {
    if (item.breaksBefore) flush()
    const hasContent = item.lines.length > 0 || (item.notes?.length ?? 0) > 0
    if (hasContent) {
      if (runOwnerKey === null) {
        runOwnerKey = item.key
        runLines = [...item.lines]
        runNotes = [...(item.notes ?? [])]
      } else {
        if (item.lines.length > 0) runLines.push(...item.lines)
        if (item.notes?.length > 0) runNotes.push(...item.notes)
        byKey.set(item.key, { owner: false, lines: [], notes: [] })
      }
    }
    if (item.breaksAfter) flush()
  }
  flush()
  return byKey
}

// 只在原属私聊按需展示转录的正文，不执行链接、展开思考或把旧内容送进回复/引用流程。
function ReplayFold({ original, count }) {
  const [open, setOpen] = useState(false)
  const text = useMemo(() => open ? original.blocks.slice(0, count)
    .filter(block => block.kind === 'text')
    .map(block => stripToolCallTags(block.text))
    .filter(line => line.trim() && line.trim() !== HANDOFF_ACK_TEXT && line.trim() !== '[PASS]')
    .join('\n\n') : '', [open, original, count])
  return h('details', { className:'bt-replay', onToggle:e=>setOpen(e.currentTarget.open) },
    h('summary', null, t('Possible history replay · recorded at {time}', { time:messageClock(original.time) })),
    open ? h('pre', { tabIndex:0 }, text) : null)
}

export function AssistantCell({ node, groupPart, sessionId, openFile, fileMentions, useTurnData, useRoster, useUi, useTurnSteps, useTurnTools, useTurnContext, useTurnTrigger, useTurnUser, useTurnSteering, useTurnQuestionReply, actions }) {
  const location = node.location?.turn
  const data = historyStep(node.data, location)
  const roster = useChatRoster(useRoster, sessionId, { turn: data?.turn })
  const steps = historySteps(useTurnSteps(String(data.turn)), location)
  const rawTurnTools = useTurnTools?.(String(data.turn))
  const contexts = useTurnContext(String(data.turn))
  const inputs = patrolInputs(data.turn, useTurnTrigger, contexts, useTurnUser, useTurnSteering, useTurnQuestionReply)
  const hasAudienceSources = typeof useTurnTrigger === 'function'
  const ownBotChat = isBotOwnChat(roster, sessionId)
  const patrolQuiet = hasAudienceSources && privatePatrol(roster, sessionId, inputs, patrolSeq(data)) && contentSourceAudience(sessionId, inputs, data.turn, patrolSeq(data), actions) === 'quiet'
  const patrol = !ownBotChat && patrolQuiet
  const [mentionLightbox, setMentionLightbox] = useState(null)
  useEffect(() => mentionLightbox ? onDeckDeparture(() => setMentionLightbox(null)) : undefined, [mentionLightbox])
  const mentionOpenFile = useCallback((filePath, options) => {
    const clean = String(filePath ?? '').split(/[?#]/u)[0]
    if (IMAGE_FILE_EXT.test(clean)) {
      const src = buildLocalMediaUrl(clean, sessionId, actions)
      if (src) {
        setMentionLightbox({ src, alt: clean.split(/[\\/]/u).pop() || 'Image' })
        return Promise.resolve()
      }
    }
    if (typeof actions?.openLocalFile === 'function') {
      return Promise.resolve(actions.openLocalFile(filePath, options, sessionId))
    }
    return Promise.resolve(openFile?.(filePath, options))
  }, [actions, openFile, sessionId])
  // v18.34：反引号文件提及右键触发本地文件菜单
  const mentionFileTriggerProps = useCallback((rawPath) => {
    if (typeof rawPath !== 'string' || rawPath.trim() === '' || typeof actions?.openMenu !== 'function') return {}
    return {
      onContextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        const clean = rawPath.split(/[?#]/u)[0]
        const resolved = typeof actions?.resolveLocalPath === 'function' ? (actions.resolveLocalPath(clean, sessionId) || clean) : clean
        actions.openMenu({
          kind: 'file',
          path: resolved,
          rawPath,
          sessionId,
          openPreview: () => mentionOpenFile(rawPath),
          x: event.clientX,
          y: event.clientY,
        })
      },
    }
  }, [actions, mentionOpenFile, sessionId])
  const mentions = useFileMentions({ node, openFile: mentionOpenFile, fileMentions, useTurnData, getFileTriggerProps: mentionFileTriggerProps })
  const peerPass = quietPeerPass(inputs, data, roster, sessionId)
  const isNonUserOwnTurn = ownBotChat && (
    patrolQuiet
    || (hasAudienceSources && privateSourceContent(roster, sessionId, inputs, data.turn, patrolSeq(data), actions))
    || isHiddenTurn(roster, sessionId, data.turn)
  )
  const hidden = ownBotChat
    ? false
    : (patrol || (hasAudienceSources && privateSourceContent(roster, sessionId, inputs, data.turn, patrolSeq(data), actions)) || peerPass || Boolean(roster.roomsById[sessionId]) || isHiddenTurn(roster, sessionId, data.turn))
  const members = steps.length ? steps : [data]
  const facts = indexSteps(members)
  const currentMessage = projectedAssistantMessage(data)
  const prior = currentMessage && data.status === 'settled' ? facts.previous(data.finalNode.seq) : undefined
  const priorMessage = projectedAssistantMessage(prior)
  const repeated = !hidden && currentMessage !== undefined && priorMessage !== undefined
    && repeatedToolAnswer(currentMessage, [priorMessage], () => (
      !isNonUserOwnTurn
      && !privatePatrol(roster, sessionId, inputs, patrolSeq(prior))
      && contentSourceAudience(sessionId, inputs, data.turn, patrolSeq(prior), actions) === 'public'
      && !quietPeerPass(inputs, prior, roster, sessionId)
      && !inputs.some(input => patrolSeq(input) > priorMessage.seq && patrolSeq(input) < currentMessage.seq)
    ))
  const running = data.status === 'running'
  const shown = thinkingShown(roster.prefs)
  const reasoning = groupPart === 'response' || !shown ? '' : turnReasoning(steps, data)
  // A live step or still-open Turn keeps the row ticking without disappearing across tool execution gaps.
  const thinking = groupPart === 'response' || !shown ? undefined : facts.thinking
  const turnStillOpen = node.location?.turn?.status !== undefined
    ? node.location.turn.status !== 'closed'
    : facts.running
  const turnEndReason = node.location?.turn?.endReason ?? node.location?.turn?.reason
  const turnFailed = ['error', 'aborted', 'cancelled', 'canceled', 'blocked'].includes(turnEndReason?.kind)
    || facts.failed
  const turnClosed = !turnStillOpen && !running
  const dataHasToolCall = describeStep(data).tool
  const turnHasUserReport = hasUserReport(rawTurnTools)
  const allUnfilteredTexts = groupPart === 'reasoning' || repeated || (ownBotChat && peerPass) ? [] : data.blocks
    .filter(block => block.kind === 'text')
    .map(block => stripToolCallTags(block.text))
    .filter(text => text.trim() !== '' && text.trim() !== HANDOFF_ACK_TEXT && !(isNonUserOwnTurn && text.trim() === '[PASS]'))
  const mySeq = data?.finalNode?.seq ?? data?.seq
  const memberIdx = facts.indices.get(data) ?? facts.byNumber.get(data.step) ?? -1
  const hasLaterMemberWork = dataHasToolCall || (memberIdx >= 0 && memberIdx < facts.lastWork)
  const isFinalTextCell = allUnfilteredTexts.length > 0 && !facts.running && !hasLaterMemberWork
    && (Number.isInteger(mySeq) ? facts.textSeq <= mySeq : !facts.lastText || facts.lastText === data)
  const { preToolBgTexts, tailTexts: rawTexts } = (groupPart === 'reasoning' || repeated || (ownBotChat && peerPass))
    ? { preToolBgTexts: [], tailTexts: [] }
    : (ownBotChat && isNonUserOwnTurn
        ? splitPreToolStepTexts(data.blocks, {
            stripTags: stripToolCallTags,
            suppressNonUserPass: true,
            hasLaterStepWork: hasLaterMemberWork,
            preserveLastIfOnlyVisible: false,
            allowImplicitReport: !turnHasUserReport && !running,
            inputs,
          })
        : { preToolBgTexts: [], tailTexts: allUnfilteredTexts })
  const peerInputSource = isNonUserOwnTurn && (rawTexts.length > 0 || preToolBgTexts.length > 0) ? (() => {
    for (let i = inputs.length - 1; i >= 0; i -= 1) {
      const src = inputs[i]?.source
      if (!src) continue
      if (src.kind === 'bot' && typeof src.senderSessionId === 'string' && src.audience !== 'user' && src.roomId === undefined) return src
      if (src.kind === 'dsbot-continuation' && src.routing?.info?.kind === 'bot'
        && typeof src.routing.info.senderSessionId === 'string' && src.routing.info.audience !== 'user'
        && src.routing.info.roomId === undefined) return src.routing.info
    }
    return undefined
  })() : undefined
  const hasNonPassRawText = rawTexts.some(s => String(s ?? '').trim() !== '' && String(s ?? '').trim() !== '[PASS]')
  const resolvedPeerRecipient = turnClosed && !turnFailed && isFinalTextCell && groupPart !== 'reasoning'
    ? (peerInputSource?.role === 'request'
        ? (roster.byId[peerInputSource.senderSessionId] ?? { id: peerInputSource.senderSessionId, name: peerInputSource.senderName ?? t('a Bot'), color: 'gray' })
        : (hasNonPassRawText ? extractPeerReplyRecipient(inputs, roster.byId) : undefined))
    : undefined
  const peerReplyBot = resolvedPeerRecipient
    ? { ...resolvedPeerRecipient, name: resolvedPeerRecipient.name ?? t('a Bot') }
    : undefined
  const { visibleTexts: texts, bgTexts: promotedBgTexts, progressTexts = [] } = promoteOwnTurnTexts({
    rawTexts, blocks:data.blocks,
    isNonUserOwnTurn,
    ownBotChat,
    inputs,
    sessionId,
    isPeerRequestReply: Boolean(peerReplyBot),
    turnHasUserReport,
    running,
  })
  const allCellBgTexts = running ? [...preToolBgTexts, ...progressTexts] : [...preToolBgTexts, ...progressTexts, ...promotedBgTexts]
  const bgSummaryData = (isNonUserOwnTurn || ownBotChat) && allCellBgTexts.length > 0
    ? (() => {
        const fullText = allCellBgTexts.join('\n\n').trim()
        const firstLine = fullText.split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? ''
        if (!firstLine) return { lines: [], notes: [] }
        const clipped = firstLine.length > 96 ? `${firstLine.slice(0, 93)}…` : firstLine
        if (peerReplyBot) {
          return { lines: [`${t('Replied to')} ${peerReplyBot.name} · ${clipped}`], notes: [] }
        }
        const noteTime = Number.isFinite(data?.time) ? data.time : (Number.isFinite(data?.finalNode?.time) ? data.finalNode.time : undefined)
        const roomNote = roomNoteInfoOf(inputs, roster)
        return { lines: [], notes: [{ text: fullText, preview: clipped, time: noteTime, ...(progressTexts.length ? { progress: true } : {}), ...(roomNote ?? {}) }] }
      })()
    : { lines: [], notes: [] }
  const bgSummaryLines = bgSummaryData.lines
  const rawBgNotes = bgSummaryData.notes
  const textInteractionSource = data.status === 'settled' && data.finalNode?.messageId !== undefined
    && (texts.length > 0 || (turnClosed && !turnFailed && !hidden && reasoning !== '' && !allCellBgTexts.length))
  const liveThink = groupPart !== 'response' && shown && turnStillOpen && texts.length === 0
  const liveAnchorTime = thinking?.time ?? facts.lastTime
  const ms = useThinkingMs({ sessionId, turn: data.turn, settledSteps: facts.settled, skip: hidden || reasoning === '' })
  // A streaming reply stands in for the activity row.
  useLiveNote(actions, sessionId, `text:${node.key ?? data.seq}`, !hidden && running && texts.length > 0 ? { text: true } : null)
  const coalescedMap = getCoalescedTurnStepItems({
    steps: steps.length ? steps : members,
    tools: rawTurnTools,
    ownBotChat,
    isNonUserOwnTurn,
    inputs,
    roster,
    sessionId,
    turnClosed,
    turnFailed,
  })
  const flowProbeRef = useRef(null)
  const hasReasoning = reasoning !== ''
  useLayoutEffect(() => {
    if (!ownBotChat) return undefined
    const flow = resolveRootChatFlow(flowProbeRef.current)
    if (!flow) return undefined
    ensureOwnChatStepObserver(flow)
    scheduleOwnChatStepFolds(flow)
    return undefined
  }, [ownBotChat, texts.length, hasReasoning, liveThink, rawBgNotes.length])
  useLayoutEffect(() => {
    if (!ownBotChat) return undefined
    const el = flowProbeRef.current
    const flow = resolveRootChatFlow(el)
    return () => { if (flow) scheduleOwnChatStepFolds(flow) }
  }, [ownBotChat])
  if (hidden) return h(CellEmpty)
  // A relay spliced mid-turn is a 'context' node, hidden from the chat flow on
  // DSH 0.2; the step that answers it shows the event line where it was read,
  // once, in the step's first cell.
  const relays = relayPart(data, groupPart) ? relaysBefore(contexts, steps, data) : []
  const baseActivity = groupPart === 'response' ? [] : stepActivity(data)
  const rawActivity = bgSummaryLines.length > 0 ? [...baseActivity, ...bgSummaryLines] : baseActivity
  const stepFallbackIdx = data?.step != null || data?.seq != null || data?.finalNode?.seq != null
    ? 0
    : Math.max(0, memberIdx)
  const isStepOwnerPart = relayPart(data, groupPart)
  const stepEntry = coalescedMap === null
    ? null
    : (isStepOwnerPart
        ? coalescedMap.get(stepNodeKey(data, stepFallbackIdx))
        : { owner: false, lines: [], notes: [] })
  const activity = stepEntry ? stepEntry.lines : rawActivity
  const bgNotes = stepEntry ? (stepEntry.notes ?? []) : rawBgNotes
  const replay = ownBotChat && data !== node.data && relayPart(node.data, groupPart) &&
    !quietPeerPass(inputs, node.data, roster, sessionId)
  if (!replay && texts.length === 0 && !reasoning && relays.length === 0 && activity.length === 0 && bgNotes.length === 0 && !peerReplyBot) return h(CellEmpty)
  const selfId = roster.byId[sessionId]?.id ?? sessionId
  // The flat layout heads a reply with who speaks, once per Turn: in the step that opens
  // it, in that step's reasoning part when the reasoning shows there.
  const speaker = layoutOf(roster.prefs) === 'flat' ? roster.byId[sessionId] : undefined
  const head = speaker !== undefined && texts.length > 0 && opensReply(steps, data, shown, isNonUserOwnTurn)
    && (reasoning !== '' || (texts.length > 0 && !(groupPart === 'response' && shown && turnReasoning(steps, data) !== '')))
  return h(Fragment, null,
    ownBotChat ? h('span', { ref: flowProbeRef, 'data-own-chat-step-anchor': '', 'data-bt-empty': true, hidden: true }) : null,
    relays.map(relay => {
      const source = relay.source
      const sender = roster.byId[source.senderSessionId] ?? { id: source.senderSessionId, name: source.senderName ?? t('a Bot'), color: 'gray' }
      return h(EventLine, {
        key: relay.seq,
        prefix: peerEventPrefix(source),
        bots: [sender],
        onOpen: () => { if (sender.id) actions.openExchange(selfId, sender.id) },
        whole: true,
      })
    }),
    replay ? h(ReplayFold, { key:data.finalNode.messageId, original:node.data, count:node.data.blocks.length - data.blocks.length }) : null,
    head ? h(SpeakerHead, { bot: speaker, time: data.time }) : null,
    (activity.length || bgNotes.length) ? h(StepActivityFold, {
      lines: activity,
      notes: bgNotes,
      defaultOpen: stepsExpanded(roster.prefs),
      viewKey: `${sessionId}:act:${data.turn}:${node.key ?? data.seq ?? ''}`,
      roster,
      selfId,
      sessionId,
      actions,
      mentions,
    }) : null,
    peerReplyBot ? h(EventLine, {
      prefix: t('Replied to'),
      bots: [peerReplyBot],
      onOpen: () => { if (peerReplyBot.id) actions.openExchange(selfId, peerReplyBot.id) },
      whole: true,
    }) : null,
    reasoning ? h(ThinkingRow, {
      text: reasoning, live: liveThink, viewKey: `${sessionId}:${data.turn}`, textInteractionSource, defaultStepsOpen: stepsExpanded(roster.prefs),
      // The live clock counts the settled steps too: backing `at` by the settled
      // time makes one Elapsed show settled + running.
      ...(liveThink ? { at: typeof liveAnchorTime === 'number' ? liveAnchorTime - (thinking !== undefined ? (ms ?? 0) : 0) : undefined } : { ms }),
    }) : null,
    texts.length ? h(Bubbles, { texts, originalTexts: ownBotChat && !isNonUserOwnTurn && rawTexts.length !== texts.length ? rawTexts : undefined, roster, selfId, actions, streaming: running, sessionId, msgKey: `${sessionId}:${data.turn}:${node.key ?? data.seq ?? ''}`, useUi, mentions, fold: FOLD_HUGE, time: speaker === undefined ? data.time : undefined, textInteractionSource }) : null,
    mentionLightbox && ui.ImageLightbox ? h(ui.ImageLightbox, {
      src: mentionLightbox.src,
      alt: mentionLightbox.alt,
      labels: { dialog: mentionLightbox.alt, close: 'Close', zoomIn: 'Zoom in', zoomOut: 'Zoom out', resetZoom: 'Reset zoom', download: 'Download' },
      onClose: () => setMentionLightbox(null),
    }) : null)
}

// `code` in an activity line is the command or path the agent works on.
const activityParts = line => line.split('`').map((part, index) => (index % 2 === 1 ? h('code', { key: index }, part) : part))

const STEP_FOLD_VIEWS_MAX = 512
const stepFoldViews = new Map()
function rememberStepFoldView(key, value) {
  if (stepFoldViews.has(key)) stepFoldViews.delete(key)
  else if (stepFoldViews.size >= STEP_FOLD_VIEWS_MAX) stepFoldViews.delete(stepFoldViews.keys().next().value)
  stepFoldViews.set(key, value)
}
const STEP_ANCHOR_SEL = '.bt-astack, .bt-ububble, .bt-urow, [data-chat-flow-kind=user], [data-chat-flow-kind=command-input], .bt-q-inline, .bt-btw, .bt-fail, .bt-new-sep, .bt-part-line'
const STEP_FLOW_SCAN_SEL = `${STEP_ANCHOR_SEL}, details[data-steps-fold], details.bt-think, .bt-event, .bt-time-sep`
const observedStepFlows = new WeakMap()
const pendingStepFlows = new WeakSet()
// 每个会话仅保留最后一次成功同步的标记。后台变更使标记失效，切回时合并处理。
const syncedStepFlows = new WeakSet()
const stepFollowerControllers = new WeakMap()
let syncingStepFlow = false
let deckSwitchStepSyncInstalled = false
let deckActivationObserver = null

export function flushActiveDeckStepFolds({ immediate = true, root = undefined } = {}) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return 0
  const scope = root && typeof root.querySelectorAll === 'function' ? root : document
  // 每个工作步骤也有自己的内层 flow，切换时只访问顶层记录容器。
  const outer = '[data-chat-flow]:not([data-step-process-content])'
  let rawFlows = [...scope.querySelectorAll(scope === document ? '[data-dsbot-deck-active="true"] ' + outer : outer)]
  if (rawFlows.length === 0) {
    if (scope !== document && typeof scope.matches === 'function' && scope.matches('[data-dsbot-deck-active="true"]')) {
      rawFlows = [...scope.querySelectorAll('[data-chat-flow]')]
    } else if (scope === document) {
      rawFlows = [...document.querySelectorAll('[data-chat-flow]')].filter(el => !isInsideInactiveDeck(el))
    }
  }
  const uniqueFlows = new Set()
  for (const raw of rawFlows) {
    const resolved = resolveRootChatFlow(raw) ?? raw
    if (resolved && !isInsideInactiveDeck(resolved)) uniqueFlows.add(resolved)
  }
  for (const flow of uniqueFlows) {
    ensureOwnChatStepObserver(flow)
    if (syncedStepFlows.has(flow)) continue
    if (immediate && !syncingStepFlow) syncOwnChatStepFolds(flow)
    else scheduleOwnChatStepFolds(flow)
  }
  return uniqueFlows.size
}

export function ensureDeckSwitchStepSync() {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !deckSwitchStepSyncInstalled) {
    deckSwitchStepSyncInstalled = true
    window.addEventListener('dsbot-deck-switch', event => {
      // 外部事件可能早于切槽提交。已有激活观察者时由实际属性切换驱动，避免每帧扫整页。
      if (deckActivationObserver && event?.detail?.phase) return
      flushActiveDeckStepFolds({ immediate: true })
    })
  }
  if (!deckActivationObserver && typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    const targetRoot = document.body ?? document.documentElement
    if (targetRoot) {
      deckActivationObserver = new MutationObserver((records) => {
        if (syncingStepFlow) return
        const active = new Set()
        for (const rec of records) {
          const el = rec?.target
          if (!el || el.nodeType !== 1 || typeof el.getAttribute !== 'function') continue
          const isNowActive = el.getAttribute('data-dsbot-deck-active') === 'true'
            || (rec.attributeName === 'data-dsbot-deck-inactive' && el.getAttribute('data-dsbot-deck-inactive') !== 'true')
          if (isNowActive) active.add(el)
        }
        for (const root of active) flushActiveDeckStepFolds({ immediate: true, root })
      })
      try {
        deckActivationObserver.observe(targetRoot, {
          attributes: true,
          subtree: true,
          attributeFilter: ['data-dsbot-deck-active', 'data-dsbot-deck-inactive'],
        })
      } catch {
        deckActivationObserver = null
      }
    }
  }
}

export function resolveRootChatFlow(el) {
  let cur = el?.closest?.('[data-chat-flow]') ?? null
  while (cur) {
    const upper = cur.parentElement?.closest?.('[data-chat-flow]') ?? null
    if (!upper) break
    cur = upper
  }
  return cur
}

function isSelfStepLabelMutation(record) {
  const target = record?.target
  if (!target || typeof target.hasAttribute !== 'function') return false
  return target.hasAttribute('data-steps-count-label')
    || target.hasAttribute('data-steps-preview-label')
    || target.hasAttribute('data-steps-note-badge')
}

function noteBadgeLabel(noteCount) {
  if (noteCount <= 0) return ''
  return noteCount === 1 ? t('Has summary') : t('{count} summaries', { count: noteCount })
}

export function syncOwnChatStepFolds(rawFlow) {
  const flow = resolveRootChatFlow(rawFlow) ?? rawFlow
  if (!flow || syncingStepFlow || isInsideInactiveDeck(flow) || typeof flow.querySelectorAll !== 'function') return
  const isOwnChat = typeof flow.querySelector === 'function' && Boolean(flow.querySelector('[data-own-chat-step-anchor]') || flow.querySelector('details[data-steps-fold]'))
  if (!isOwnChat) return
  if (flow.dataset?.stepsDirty) delete flow.dataset.stepsDirty
  syncingStepFlow = true
  try {
    const hasEarlier = Boolean(flow.querySelector?.('.bt-earlier'))
    const hasPatrolDetails = Boolean(flow.querySelector?.('.bt-patrol-details'))
    const hasBgNotes = Boolean(flow.querySelector?.('.bt-bg-notes'))
    const rawNodes = [...flow.querySelectorAll(STEP_FLOW_SCAN_SEL)]
    const nodes = (!hasEarlier && !hasPatrolDetails && !hasBgNotes)
      ? rawNodes
      : rawNodes.filter((el) => {
          if (hasEarlier && el.closest?.('.bt-earlier')) return false
          if (hasPatrolDetails && el.closest?.('.bt-patrol-details')) return false
          if (hasBgNotes && el.closest?.('.bt-bg-notes')) return false
          return true
        })
    const syncHeader = (leader, totalSteps, totalNotes, previewText) => {
      const countEl = leader.querySelector?.('[data-steps-count-label]')
      const badgeEl = leader.querySelector?.('[data-steps-note-badge]')
      const prevEl = leader.querySelector?.('[data-steps-preview-label]')
      const nextCountText = t('Work steps · {count}', { count: totalSteps })
      if (countEl && countEl.textContent !== nextCountText) countEl.textContent = nextCountText
      if (badgeEl) {
        const nextBadge = noteBadgeLabel(totalNotes)
        if (badgeEl.textContent !== nextBadge) badgeEl.textContent = nextBadge
        const hideBadge = totalNotes <= 0
        if (badgeEl.hidden !== hideBadge) badgeEl.hidden = hideBadge
      }
      if (prevEl) {
        const nextPrev = previewText ? `· ${previewText}` : ''
        if (prevEl.textContent !== nextPrev) prevEl.textContent = nextPrev
        const shouldHide = Boolean(leader.open || !previewText)
        if (prevEl.hidden !== shouldHide) prevEl.hidden = shouldHide
      }
    }
    const flushRun = (run) => {
      if (run.length === 0) return
      const folds = run.filter(el => el.hasAttribute?.('data-steps-fold'))
      if (folds.length === 0) {
        for (const el of run) {
          if (el.hasAttribute?.('data-step-coalesced-hidden')) el.removeAttribute?.('data-step-coalesced-hidden')
        }
        return
      }
      const leader = folds[0]
      if (run.length === 1) {
        if (leader.hasAttribute?.('data-step-coalesced-hidden')) leader.removeAttribute?.('data-step-coalesced-hidden')
        if (leader.hasAttribute?.('data-step-follower-open')) leader.removeAttribute?.('data-step-follower-open')
        stepFollowerControllers.get(leader)?.(false)
        const ownCount = Number(leader.dataset?.ownSteps || 1)
        const ownNotes = Math.max(0, Number(leader.dataset?.ownNotes || 0))
        const ownLatest = leader.dataset?.ownLatest ?? ''
        const ownNotePreview = leader.dataset?.ownNotePreview ?? ''
        syncHeader(leader, ownCount, ownNotes, ownNotePreview || ownLatest)
        return
      }
      let totalSteps = 0
      let totalNotes = 0
      let latestStepPreview = ''
      let latestNotePreview = ''
      for (const el of run) {
        if (el.hasAttribute?.('data-steps-fold')) {
          totalSteps += Math.max(1, Number(el.dataset?.ownSteps || 1))
          totalNotes += Math.max(0, Number(el.dataset?.ownNotes || 0))
          if (el.dataset?.ownLatest) latestStepPreview = el.dataset.ownLatest
          if (el.dataset?.ownNotePreview) latestNotePreview = el.dataset.ownNotePreview
        } else if (el.classList?.contains('bt-event')) {
          totalSteps += 1
          const evText = (el.textContent ?? '').replace(/\s+/gu, ' ').trim()
          if (evText) latestStepPreview = evText
        }
      }
      if (leader.hasAttribute?.('data-step-coalesced-hidden')) leader.removeAttribute?.('data-step-coalesced-hidden')
      if (leader.hasAttribute?.('data-step-follower-open')) leader.removeAttribute?.('data-step-follower-open')
      stepFollowerControllers.get(leader)?.(false)
      syncHeader(leader, totalSteps, totalNotes, latestNotePreview || latestStepPreview)
      const expanded = Boolean(leader.open)
      for (const el of run) {
        if (el === leader) continue
        if (expanded) {
          if (el.hasAttribute?.('data-step-coalesced-hidden')) el.removeAttribute?.('data-step-coalesced-hidden')
          if (el.hasAttribute?.('data-steps-fold')) {
            if (!el.hasAttribute?.('data-step-follower-open')) el.setAttribute?.('data-step-follower-open', '')
            if (!el.open) el.open = true
            stepFollowerControllers.get(el)?.(true)
          }
        } else {
          if (el.hasAttribute?.('data-step-follower-open')) el.removeAttribute?.('data-step-follower-open')
          if (el.hasAttribute?.('data-steps-fold')) {
            if (el.open) el.open = false
            stepFollowerControllers.get(el)?.(false)
          } else if (el.classList?.contains('bt-think')) {
            if (el.open) el.open = false
          }
          if (!el.hasAttribute?.('data-step-coalesced-hidden')) {
            el.setAttribute?.('data-step-coalesced-hidden', '')
          }
        }
      }
    }
    let currentRun = []
    let pendingTimeSeps = []
    const releasePendingTimeSeps = () => {
      for (const sep of pendingTimeSeps) {
        if (sep.hasAttribute?.('data-step-coalesced-hidden')) sep.removeAttribute?.('data-step-coalesced-hidden')
      }
      pendingTimeSeps = []
    }
    const absorbPendingTimeSeps = () => {
      if (pendingTimeSeps.length > 0) {
        currentRun.push(...pendingTimeSeps)
        pendingTimeSeps = []
      }
    }
    for (const el of nodes) {
      const isFold = el.hasAttribute?.('data-steps-fold')
      const isThink = el.classList?.contains('bt-think')
      const isEvent = el.classList?.contains('bt-event')
      const isTimeSep = el.classList?.contains('bt-time-sep')
      if (isTimeSep) {
        if (currentRun.length > 0 && !el.closest?.('.bt-open-new')) {
          pendingTimeSeps.push(el)
        } else if (el.hasAttribute?.('data-step-coalesced-hidden')) {
          el.removeAttribute?.('data-step-coalesced-hidden')
        }
      } else if (isFold) {
        absorbPendingTimeSeps()
        currentRun.push(el)
      } else if (isThink) {
        if (el.hasAttribute?.('data-live-think')) {
          // Keep live ticking thinking visible while running without breaking surrounding step fold
          el.removeAttribute?.('data-step-coalesced-hidden')
        } else {
          absorbPendingTimeSeps()
          currentRun.push(el)
        }
      } else if (isEvent) {
        if (el.hasAttribute?.('data-private-user-stop')) {
          releasePendingTimeSeps()
          flushRun(currentRun)
          currentRun = []
        } else {
          absorbPendingTimeSeps()
          currentRun.push(el)
        }
      } else {
        releasePendingTimeSeps()
        flushRun(currentRun)
        currentRun = []
      }
    }
    releasePendingTimeSeps()
    flushRun(currentRun)
    if (observedStepFlows.has(flow)) syncedStepFlows.add(flow)
  } finally {
    // 同步排空本轮折叠写入自身产生的 MutationRecord，彻底阻止 MutationObserver 微任务自激循环
    try { observedStepFlows.get(flow)?.takeRecords?.() } catch {}
    syncingStepFlow = false
  }
}

function isIrrelevantStreamMutation(record) {
  if (isSelfStepLabelMutation(record)) return true
  const t = record?.target
  const el = t?.nodeType === 1 ? t : t?.parentElement
  if (el && typeof el.closest === 'function') {
    if (el.closest('.bt-astack, .bt-think-text, .bt-think-time, .bt-ububble, .bt-typing-label, .bt-agent-activity, .bt-bg-notes')) return true
  }
  return false
}

const deferStepPass = typeof requestAnimationFrame === 'function'
  ? requestAnimationFrame
  : (typeof queueMicrotask === 'function' ? queueMicrotask : fn => Promise.resolve().then(fn))

export function resyncAllStepFolds(rootDoc = typeof document !== 'undefined' ? document : null) {
  if (!rootDoc || typeof rootDoc.querySelectorAll !== 'function') return
  const seen = new Set()
  for (const fold of rootDoc.querySelectorAll('details[data-steps-fold]')) {
    const flow = resolveRootChatFlow(fold.parentElement) ?? fold.parentElement
    if (!flow || seen.has(flow)) continue
    seen.add(flow)
    scheduleOwnChatStepFolds(flow)
  }
}

let localeStepSyncInstalled = false
function ensureLocaleStepSync() {
  if (localeStepSyncInstalled || typeof globalThis.window?.addEventListener !== 'function') return
  localeStepSyncInstalled = true
  globalThis.window.addEventListener('ds-bot:locale-ready', () => {
    resyncAllStepFolds()
  })
}
ensureLocaleStepSync()

function scheduleOwnChatStepFolds(rawFlow) {
  const flow = resolveRootChatFlow(rawFlow) ?? rawFlow
  if (!flow) return
  syncedStepFlows.delete(flow)
  if (isInsideInactiveDeck(flow)) {
    if (flow.dataset && flow.dataset.stepsDirty !== '1') flow.dataset.stepsDirty = '1'
    return
  }
  if (pendingStepFlows.has(flow)) return
  pendingStepFlows.add(flow)
  deferStepPass(() => {
    pendingStepFlows.delete(flow)
    if (!syncedStepFlows.has(flow) && flow.isConnected !== false && !isInsideInactiveDeck(flow)) syncOwnChatStepFolds(flow)
  })
}

function ensureOwnChatStepObserver(rawFlow) {
  const flow = resolveRootChatFlow(rawFlow) ?? rawFlow
  if (!flow || observedStepFlows.has(flow) || typeof MutationObserver !== 'function') return
  ensureDeckSwitchStepSync()
  const observer = new MutationObserver((records) => {
    if (syncingStepFlow) return
    const hasLiveThinkTransition = Array.isArray(records) && records.some(r => r?.type === 'attributes' && r.attributeName === 'data-live-think')
    if (!hasLiveThinkTransition && Array.isArray(records) && records.length > 0 && records.every(isIrrelevantStreamMutation)) return
    scheduleOwnChatStepFolds(flow)
  })
  try {
    observer.observe(flow, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-live-think'],
    })
    observedStepFlows.set(flow, observer)
  } catch {}
}

const MAX_INITIAL_EXPANDED_ACT_LINES = 150

// v18.38：识别单大脑主 Session 中已真实发往内部群的群回合，在私聊折叠卡上清晰标为「群发言 · <群名>」，避免误认作未发出的后台小结
function roomNoteInfoOf(inputs, roster) {
  for (let i = (inputs?.length ?? 0) - 1; i >= 0; i -= 1) {
    const raw = inputs[i]?.source
    const src = raw?.kind === 'dsbot-continuation' ? raw.routing?.info : raw
    if (src?.kind === 'bot' && src.role === 'room' && typeof src.roomId === 'string' && src.roomId !== '') {
      const roomName = roster?.roomsById?.[src.roomId]?.name
      if (roomName) return { roomId: src.roomId, roomName }
    }
  }
  return null
}

// 后台小结独立 Markdown 卡片：不使用 .bt-astack，避免被 STEP_ANCHOR_SEL 误识别为正文气泡锚点
function BackgroundNoteCard({ note, roster, selfId, sessionId, actions, mentions }) {
  const [copied, setCopied] = useState(false)
  const text = String(note?.text ?? '').trim()
  const { shown, control, code, codeHead } = useFold(text, { limit: FOLD_HUGE })
  const onClickMention = (event) => {
    const target = mentionTarget(event)
    if (target === null) return
    event.preventDefault()
    event.stopPropagation()
    actions?.openSession?.(target)
  }
  const copy = async (event) => {
    event.stopPropagation()
    try {
      if (!await ui.writeClipboard(text)) throw new Error('Could not copy background note')
      setCopied(true)
      setTimeout(() => setCopied(false), 1000)
    } catch (error) {
      actions?.reportError?.(error, 'copy')
    }
  }
  const botsSig = getRosterSig(roster)?.botsSig ?? ''
  const linkedNote = useMemo(
    () => (shown === '' ? '' : linkMentions(normalizeFileLinks(shown), roster?.bots ?? [], selfId)),
    [shown, botsSig, selfId],
  )
  const mdBody = linkedNote === '' ? null : h(BotMarkdown, {
    text: linkedNote,
    streaming: false,
    labels: mdLabels(),
    variant: 'compact',
    fileMentions: mentions,
    actions,
    sessionId,
  })
  const area = foldArea(mdBody, code, codeHead, actions)
  return h('div', { className: 'bt-bg-note', 'data-bg-note': '', onClickCapture: onClickMention },
    h('div', { className: 'bt-bg-note-head' },
      h('span', { className: 'bt-bg-note-meta' },
        note?.roomName && note?.roomId
          ? h('button', {
              type: 'button',
              className: 'bt-bg-note-tag',
              style: { cursor: 'pointer', border: 'none', background: 'transparent', padding: 0, font: 'inherit' },
              title: t('Open {name}', { name: note.roomName }),
              onClick: (event) => { event.stopPropagation(); actions?.openSession?.(note.roomId) },
            }, t('Group post · {name}', { name: note.roomName }))
          : h('span', { className: 'bt-bg-note-tag' }, t('Background note')),
        Number.isFinite(note?.time) ? h('span', { className: 'bt-bg-note-time', title: clockLabel(note.time) }, messageClock(note.time)) : null),
      h('button', {
        type: 'button',
        className: 'bt-bg-note-copy',
        'aria-label': copied ? t('Copied') : t('Copy'),
        title: copied ? t('Copied') : t('Copy'),
        onClick: copy,
      }, copied ? h(CheckIcon) : h(CopyIcon), h('span', null, copied ? t('Copied') : t('Copy')))),
    h('div', { className: 'bt-bg-note-body' },
      control ? h('div', { className: 'bt-fold-body' }, area) : area,
      control))
}

export function StepActivityFold({ lines = [], notes = [], defaultOpen = false, viewKey, roster, selfId, sessionId, actions, mentions }) {
  const ref = useRef(null)
  const saved = viewKey !== undefined && stepFoldViews.get(viewKey)?.defaultOpen === defaultOpen
    ? stepFoldViews.get(viewKey).open
    : undefined
  const [open, setOpen] = useState(saved ?? defaultOpen)
  // 跟随父折叠栏同步展开的临时态，绝不写入 stepFoldViews，避免污染单条折叠记忆
  const [followerOpen, setFollowerOpen] = useState(false)
  const [showAllLines, setShowAllLines] = useState(false)
  const prevFoldDeps = useRef({ viewKey, defaultOpen })
  useEffect(() => {
    const prev = prevFoldDeps.current
    if (prev.viewKey === viewKey && prev.defaultOpen === defaultOpen) return
    prevFoldDeps.current = { viewKey, defaultOpen }
    setFollowerOpen(false)
    if (prev.defaultOpen !== defaultOpen) {
      if (viewKey !== undefined) stepFoldViews.delete(viewKey)
      setOpen(defaultOpen)
    } else {
      const remembered = viewKey !== undefined && stepFoldViews.get(viewKey)?.defaultOpen === defaultOpen
        ? stepFoldViews.get(viewKey).open
        : undefined
      setOpen(remembered ?? defaultOpen)
    }
  }, [defaultOpen, viewKey])
  const safeLines = Array.isArray(lines) ? lines : []
  const safeNotes = Array.isArray(notes) ? notes.filter(note => typeof note?.text === 'string' && note.text.trim() !== '') : []
  const count = safeLines.length
  const noteCount = safeNotes.length
  const totalCount = count + noteCount
  const latestStep = count > 0 ? String(safeLines.at(-1) ?? '').replace(/`/g, '').trim() : ''
  const latestNote = noteCount > 0 && !safeNotes.at(-1).progress && !isStandalonePassText(safeNotes.at(-1).preview) && !isStandalonePassText(safeNotes.at(-1).text)
    ? String(safeNotes.at(-1)?.preview || safeNotes.at(-1).text.trim().split(/\r?\n/u).find(line => line.trim() !== '') || '').replace(/`/g, '').trim()
    : ''
  const latestPreview = latestNote || latestStep
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return undefined
    stepFollowerControllers.set(el, setFollowerOpen)
    return () => { stepFollowerControllers.delete(el) }
  }, [])
  useLayoutEffect(() => {
    const el = ref.current
    if (el?.closest?.('.bt-earlier')) return undefined
    const flow = resolveRootChatFlow(el)
    if (!flow) return undefined
    ensureOwnChatStepObserver(flow)
    scheduleOwnChatStepFolds(flow)
    return undefined
  }, [totalCount, noteCount, latestStep, latestNote, open])
  useLayoutEffect(() => {
    const el = ref.current
    if (el?.closest?.('.bt-earlier')) return undefined
    const flow = resolveRootChatFlow(el)
    return () => { if (flow) scheduleOwnChatStepFolds(flow) }
  }, [])
  if (totalCount === 0) return null
  const showBody = open || followerOpen
  const onToggle = (event) => {
    const target = event.currentTarget
    if (syncingStepFlow || target?.hasAttribute?.('data-step-follower-open') || target?.hasAttribute?.('data-step-coalesced-hidden')) {
      return
    }
    const next = Boolean(target?.open)
    if (viewKey !== undefined) rememberStepFoldView(viewKey, { defaultOpen, open: next })
    setOpen(next)
    const flow = resolveRootChatFlow(target)
    if (flow) syncOwnChatStepFolds(flow)
  }
  return h('details', {
    ref,
    className: 'bt-steps-fold',
    'data-steps-fold': '',
    'data-own-steps': String(totalCount),
    'data-own-latest': latestStep,
    'data-own-notes': String(noteCount),
    'data-own-note-preview': latestNote,
    open: showBody || undefined,
    onToggle,
  },
    h('summary', { className: 'bt-steps-summary' },
      h('span', { className: 'bt-steps-chevron', 'aria-hidden': true }),
      h('span', { className: 'bt-steps-count', 'data-steps-count-label': '' }, t('Work steps · {count}', { count: totalCount })),
      h('span', {
        className: 'bt-steps-note-badge',
        'data-steps-note-badge': '',
        hidden: noteCount === 0 ? true : undefined,
      }, noteBadgeLabel(noteCount)),
      h('span', {
        className: 'bt-steps-preview',
        'data-steps-preview-label': '',
        hidden: showBody || !latestPreview ? true : undefined,
      }, latestPreview ? `· ${latestPreview}` : '')),
    showBody && count > 0 ? h('div', { className: 'bt-agent-activity' },
      !showAllLines && count > MAX_INITIAL_EXPANDED_ACT_LINES
        ? h('button', {
            type: 'button',
            className: 'bt-earlier-btn',
            style: { marginBottom: 6, fontSize: 12 },
            onClick: (ev) => { ev.stopPropagation(); setShowAllLines(true) },
          }, `显示更早的 ${count - MAX_INITIAL_EXPANDED_ACT_LINES} 步…`)
        : null,
      (!showAllLines && count > MAX_INITIAL_EXPANDED_ACT_LINES ? safeLines.slice(-MAX_INITIAL_EXPANDED_ACT_LINES) : safeLines).map((line, index) => h('div', { key: index, className: 'bt-agent-act', title: line },
        h('span', { className: 'bt-agent-act-mark', 'aria-hidden': true }),
        h('span', { className: 'bt-agent-act-text' }, activityParts(line))))) : null,
    showBody && noteCount > 0 ? h('div', { className: 'bt-bg-notes', 'data-bg-notes': '' },
      safeNotes.map((note, index) => h(BackgroundNoteCard, {
        key: `${note.time ?? index}:${index}`,
        note,
        roster,
        selfId,
        sessionId,
        actions,
        mentions,
      }))) : null)
}

function peerEventPrefix({ role, peerNotice }) {
  if (role === 'stopped') return t('Stopped by')
  return role === 'reply' && peerNotice !== true ? t('Reply from') : t('Message from')
}

function EventLine({ prefix, bots, joiner = t('and'), onOpen, whole = false }) {
  if (whole && bots.length === 1) {
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', className: 'bt-event-whole', title: bots[0].name, onClick: () => onOpen?.(bots[0]) },
        h('span', null, prefix), h(BotMark, { bot: bots[0], size: 16 }), h('span', { className: 'bt-event-name' }, bots[0].name)))
  }
  const parts = []
  parts.push(h('span', { key: 'p' }, prefix))
  bots.forEach((bot, index) => {
    if (index > 0) parts.push(h('span', { key: `j${index}` }, joiner))
    parts.push(h('button', { key: bot.id ?? index, type: 'button', onClick: () => onOpen?.(bot) },
      h(BotMark, { bot, size: 16 }), bot.name))
  })
  return h('div', { className: 'bt-event' }, parts)
}

// The flat layout's head over a Bot's reply in its own chat: avatar, name, time.
function SpeakerHead({ bot, time }) {
  return h('div', { className: 'bt-group-name' },
    h('span', { className: 'bt-lead' }, h(BotMark, { bot, size: 22 })), bot.name,
    Number.isFinite(time) ? h('span', { className: 'bt-group-time', title: clockLabel(time) }, messageClock(time)) : null)
}

const CHAIN_BREAK_SEL = '.bt-group-msg, .bt-umsg, .bt-urow, [data-chat-flow-kind=user], [data-chat-flow-kind=command-input], .bt-q-inline, .bt-event, .bt-time-sep, .bt-new-sep, .bt-part-line, .bt-btw-card, .bt-learn-card'
function chainFlag(node, key, on) {
  if (on) {
    if (node.dataset[key] !== '') node.dataset[key] = ''
  } else if (node.dataset[key] !== undefined) delete node.dataset[key]
}
export function syncGroupChains(flow) {
  const items = [...flow.querySelectorAll(CHAIN_BREAK_SEL)]
  for (let i = 0; i < items.length; i += 1) {
    const curr = items[i]
    if (!curr.classList.contains('bt-group-msg')) continue
    const prev = items[i - 1]
    const next = items[i + 1]
    const botId = curr.dataset.botId
    const chainPrev = Boolean(botId && prev?.classList.contains('bt-group-msg') && prev.dataset.botId === botId)
    const chainNext = Boolean(botId && next?.classList.contains('bt-group-msg') && next.dataset.botId === botId)
    chainFlag(curr, 'chainPrev', chainPrev)
    chainFlag(curr, 'chainNext', chainNext)
    const turn = curr.closest('[data-chat-group-key]')
    if (turn) {
      chainFlag(turn, 'btChainPrev', chainPrev)
      chainFlag(turn, 'btChainNext', chainNext)
    }
  }
}

const pendingFlows = new WeakSet()
function scheduleGroupChains(flow) {
  if (!flow || pendingFlows.has(flow)) return
  pendingFlows.add(flow)
  queueMicrotask(() => {
    pendingFlows.delete(flow)
    if (flow.isConnected !== false) syncGroupChains(flow)
  })
}

// One Bot message inside a group chat: avatar, name (with its group role), when it ran
// and how long it took, bubble. The flat layout moves the avatar from beside the last
// bubble to the head of the name row, so the text below runs the whole width.
// The host's checks on a final reply, as lines under it. A marker only tells the
// reader; it never asks the Bot to do anything again.
export function claimLines(claims) {
  if (claims === undefined || claims === null) return []
  const lines = []
  if (claims.inProgress === true) {
    lines.push({
      kind: 'inProgress',
      text: t('No background work detected'),
      detail: t('DS Bot has no recorded tool call or active background task for this reply.'),
    })
  }
  for (const path of claims.missingFiles ?? []) lines.push({ kind: 'file', text: t('File not found: {path}', { path }) })
  return lines
}

export function GroupMessage({ bot, text, texts = [text], images, imageOccurrences, imageSessionId, room, sessionId, roster, actions, msgKey, useUi, whole, time, duration, claims, changes }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el?.closest) return undefined
    const flow = el.closest('[data-chat-flow]')
    if (!flow) return undefined
    scheduleGroupChains(flow)
    return () => scheduleGroupChains(flow)
  }, [bot.id])
  const lead = h('button', { type: 'button', className: 'bt-lead', 'aria-label': t("Open {name}'s chat", { name: bot.name }), onClick: () => actions.openSession(bot.id) },
    h(BotMark, { bot, size: 22 }))
  const flat = layoutOf(roster.prefs) === 'flat'
  const took = Number.isFinite(duration) && duration >= 1000 ? elapsedLabel(duration) : undefined
  // The Reply tool quotes into the composer of the chat on screen: a group that has split
  // its public chat keeps going in a new Session, while its room id stays the same.
  const quoteSession = sessionId ?? room?.sessionId ?? room?.id
  return h('div', { ref, className: 'bt-group-msg', 'data-bot-id': bot.id },
    h('span', { className: 'bt-group-name', style: flat ? undefined : { color: inkText(colorOf(bot)) } }, flat ? lead : null, bot.name,
      room?.admin === bot.id ? h('span', { className: 'bt-group-role' }, t('Admin')) : null,
      Number.isFinite(time) ? h('span', { className: 'bt-group-time', title: clockLabel(time) }, messageClock(time)) : null,
      took ? h('span', { className: 'bt-group-took', title: t('Ran for {duration}', { duration: took }) }, took) : null),
    h(Bubbles, { texts, roster, selfId: bot.id, actions, sessionId: quoteSession, msgKey, useUi, lead: flat ? null : lead, whole, textInteractionSource: true }),
    h(BotImages, { images, occurrences: imageOccurrences, sessionId: imageSessionId ?? room?.sessionId ?? room?.id, actions }),
    changes === undefined ? null : h(ChangesCard, { changes, actions }),
    claimLines(claims).map(line => h('div', { key: line.kind + line.text, className: `bt-claim bt-claim-${line.kind}`, role: 'status', title: line.detail ?? undefined }, line.text)))
}

// A centered event line that names a group chat and opens it.
function GroupEvent({ prefix, room, name, roster, actions }) {
  return h('div', { className: 'bt-event' },
    h('span', null, prefix),
    room ? h('button', { type: 'button', onClick: () => actions.openSession(room.id) }, h(RoomAvatar, { room, roster, size: 16 }), room.name)
      : name ? h('span', null, name) : null)
}

// The results a memory write answers with when it changed the memory, and the
// one that says the entry was there already.
const MEMORY_SAVED = /^(Saved to|Updated in|Removed from) /
const MEMORY_ALREADY = /^Already in /

// The words the memory tools take for a scope.
const MEMORY_TEAM = /^(team|团队|共享)$/i
const MEMORY_OWN = /^(own|me|mine|self|yours?|自己|我)$/i
const MEMORY_GROUP = /^(group|this group|群|本群|群聊)$/i

// Why a memory write changed nothing, in the interface language. The host's own
// words stay in the tool record: they can name the entries that were asked
// about, and the notice does not repeat them.
function memoryFailure(code) {
  if (!code) return undefined
  switch (code) {
    case 'memory/empty': return t('Write something to save')
    case 'memory/no-match': return t('No saved entry matched')
    case 'memory/refused':
    case 'memory/denied': return t('The memory refused this change')
    // A write that broke, and any failure this interface does not know.
    default: return t('The memory could not be changed')
  }
}

// A change remember or forget made, which opens the memory it changed. A
// refusal and a write that failed changed nothing, and say so, with the way
// into the memory panel.
function MemoryEvent({ sessionId, scope, tool, result, failed, code, roster, actions, findBot }) {
  const self = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const named = String(scope ?? '').trim()
  const team = MEMORY_TEAM.test(named)
  const other = team || named === '' ? undefined : findBot(named)
  const target = other && other.id !== self?.id ? other : self
  // The panel that shows the memory: the Bot's own, the group's in a group chat,
  // or none when the scope names a Bot that is not there.
  const panel = team ? self?.id
    : MEMORY_OWN.test(named) ? self?.id
      : MEMORY_GROUP.test(named) ? room?.id
        : named === '' ? (room?.id ?? self?.id)
          : other?.id
  if (!failed && MEMORY_ALREADY.test(result)) {
    // The entry was there already: a quiet line, and the panel shows it.
    return h('div', { className: 'bt-event' },
      panel === undefined ? h('span', null, h(MemoryIcon), t('Already saved')) : h('button', { type: 'button', onClick: () => actions.openMemory(panel) }, h(MemoryIcon), t('Already saved')))
  }
  if (!failed && MEMORY_SAVED.test(result)) {
    if (!target) return h(CellEmpty)
    const label = team ? t('Team memory updated') : target === self ? t('Memory updated') : t("Updated {name}'s memory", { name: target.name })
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', title: result, onClick: () => actions.openMemory(target.id) }, h(MemoryIcon), label))
  }
  // Nothing was saved. The reason is a short line of our own; what the host
  // said stays in the tool record.
  const reason = memoryFailure(code)
  const label = failed
    ? ((tool === 'forget' || tool === 'bot_forget') ? t("Couldn't remove from memory") : t("Couldn't save to memory"))
    : t('Memory not changed')
  return h('div', { className: 'bt-event bt-event-error', role: 'status', title: code },
    h('span', null, h(MemoryIcon), label),
    reason ? h('span', null, ` · ${reason}`) : null,
    panel === undefined ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openMemory(panel) }, t('Manage')))
}

function PartLine({ time }) {
  return h('div', { className: 'bt-part-line', role: 'separator' }, Number.isFinite(time) ? h('span', null, dayLabel(time)) : null)
}

const scrollParent = (node) => {
  for (let at = node.parentElement; at; at = at.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(at).overflowY)) return at
  }
  return null
}

function EarlierUser({ row, actions }) {
  const { shown, folded, control, code, codeHead } = useFold(row.text ?? '')
  const body = row.text && shown !== '' ? h(BotMarkdown, { text: shown, labels: mdLabels(), variant: 'compact', actions }) : null
  const area = foldArea(body, code, codeHead, actions)
  return h('div', { className: 'bt-urow' }, h('div', { className: 'bt-ububble', 'data-folded': folded || undefined, 'data-text-interaction-source': body || code !== undefined ? '' : undefined },
    control ? h('div', { className: 'bt-fold-body' }, area) : area,
    control,
    row.images && !row.imageAttachments?.length ? h('span', { className: 'bt-uimages', 'data-text-interaction-exclude': '' }, row.images === 1 ? t('1 image') : t("{count} images", { count: row.images })) : null),
    h(BotImages, { images: row.imageAttachments, sessionId: row.imageSessionId, actions }),
    row.via ? h('div', { className: 'bt-utime' }, h(ViaTag, { via: row.via }), Number.isFinite(row.time) ? messageClock(row.time) : null) : null)
}

// 判断当前分段是否存在更早的历史分段（当前主段不在 parts[] 且 parts.length > 0，或本身位于 parts[] 中 idx > 0）
export function hasEarlierParts(roster, sessionId) {
  if (!roster || typeof sessionId !== 'string' || sessionId === '') return false
  const room = roster.roomsById?.[sessionId]
  const owner = roster.byId?.[sessionId] ?? (room === undefined ? undefined : { parts: room.ownParts, sessionId: room.sessionId })
  const parts = owner?.parts
  if (!Array.isArray(parts) || parts.length === 0) return false
  const idx = parts.indexOf(sessionId)
  return idx === -1 || idx > 0
}

// 仅在当前分段的首轮（turnOutline 首项，缺省时退回 turn === 1）允许挂载 <EarlierParts>，严禁迟到交接包在中间轮次插队
export function isFirstSessionTurn(order, turn) {
  const num = Number(turn)
  if (!Number.isFinite(num)) return false
  if (typeof order === 'string' && order.length > 0) {
    const first = Number(order.split(',')[0])
    if (Number.isFinite(first)) return num === first
  }
  return num === 1
}

// The earlier parts of a Bot's own chat, above its current part as one conversation.
// Pages load from the host as the user scrolls up; a thin line marks where each
// part begins, the last one where the current part begins.
export function EarlierParts({ sessionId, roster, actions }) {
  const [view, setView] = useState({ pages: [], cursor: undefined, loading: true, failed: false, startedAt: null })
  const top = useRef(null)
  const busy = useRef(false)
  const generation = useRef(0)
  const restore = useRef(null)
  const load = (cursor) => {
    if (busy.current) return
    const mine = generation.current
    // The host numbers a page by the same part index: cursor.part, or the part
    // before this one. A group's own Session chains `room.ownParts` + `sessionId`.
    const room = roster.roomsById[sessionId]
    const owner = roster.byId[sessionId] ?? (room === undefined ? undefined : { parts: room.ownParts, sessionId: room.sessionId })
    const partIndex = partIndexOf(owner, sessionId, cursor)
    busy.current = true
    setView(current => ({ ...current, loading: true, failed: false }))
    actions.earlier(sessionId, cursor).then((page) => {
      if (mine !== generation.current) return
      busy.current = false
      // The chat's scroller does not anchor content prepended above the viewport,
      // so the page keeps its distance from the end by hand.
      const scroller = top.current && scrollParent(top.current)
      if (scroller) restore.current = { scroller, fromEnd: scroller.scrollHeight - scroller.scrollTop }
      const incoming = Array.isArray(page.items) ? page.items : []
      setView(current => {
        const pages = current.pages.slice()
        const at = pages.findIndex(entry => entry.partIndex === partIndex)
        // The host sends a part's aside cards on every page of that part.
        const btw = Array.isArray(page.btw) ? page.btw : (at >= 0 ? pages[at].btw : [])
        if (at >= 0) pages[at] = { partIndex, items: [...incoming, ...pages[at].items], btw }
        else pages.push({ partIndex, items: incoming, btw })
        pages.sort((a, b) => a.partIndex - b.partIndex)
        return { pages, cursor: page.cursor, loading: false, failed: false, startedAt: page.startedAt ?? current.startedAt }
      })
    }, () => {
      if (mine !== generation.current) return
      busy.current = false
      setView(current => ({ ...current, loading: false, failed: true }))
    })
  }
  const closedEarlier = JSON.stringify((roster.byId[sessionId]?.parts ?? []).map(part => roster.closedCards?.[part] ?? null))
  useEffect(() => {
    generation.current += 1
    busy.current = false
    setView({ pages: [], cursor: undefined, loading: true, failed: false, startedAt: null })
    load(undefined)
    return () => { generation.current += 1 }
  }, [sessionId, closedEarlier])
  useLayoutEffect(() => {
    const pending = restore.current
    restore.current = null
    if (pending) pending.scroller.scrollTop = pending.scroller.scrollHeight - pending.fromEnd
  }, [view.pages])
  useEffect(() => {
    const node = top.current
    if (!node || view.loading || view.failed || !view.cursor || typeof IntersectionObserver !== 'function') return undefined
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) load(view.cursor)
    }, { root: scrollParent(node), rootMargin: '600px 0px 0px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [view.cursor, view.loading, view.failed])
  const removeBtw = cardId => setView(current => ({
    ...current,
    pages: current.pages.map(page => ({ ...page, btw: page.btw.filter(card => card?.id !== cardId) })),
  }))
  const items = []
  for (const page of view.pages) items.push(...withBtwRows(page.items, page.btw))
  return h('div', { className: 'bt-earlier', role: 'feed', 'aria-label': t('Earlier messages'), 'aria-busy': view.loading },
    h('div', { ref: top, className: 'bt-earlier-top' },
      view.loading ? h(Shimmer, null, t('Loading earlier messages…'))
        : view.failed ? h('button', { type: 'button', className: 'bt-soft', onClick: () => load(view.cursor) }, t('Couldn’t load earlier messages · Retry'))
          : view.cursor ? h('button', { type: 'button', className: 'bt-soft', onClick: () => load(view.cursor) }, t('Load earlier')) : null),
    h(ChatRows, { items, sessionId, roster, actions, onBtwDelete: removeBtw }),
    h(PartLine, { time: view.startedAt }))
}

function isDirectProviderFailure(row) {
  return row.kind === 'direct-transport-failure' || row.kind === 'direct-provider-failure'
}

export function LocalAgentFailureNotice({ row }) {
  const direct = isDirectProviderFailure(row)
  const label = direct ? knownFailure(row.failureCode) : row.text
  if (direct && label === undefined) return null
  return h('div', {
    className: 'bt-fail', role: 'status', 'data-settled': '',
    'data-minimax-native-failure': row.kind === 'minimax-native-failure' ? row.failureCode : undefined,
    'data-local-agent-permission-failure': row.kind === 'local-agent-permission-failure' ? row.failureCode : undefined,
    'data-direct-transport-failure': row.kind === 'direct-transport-failure' ? row.failureCode : undefined,
    'data-direct-provider-failure': direct ? row.failureCode : undefined,
    'data-original-input-id': row.originalInputId,
    'data-terminal-seq': row.terminalSeq ?? row.seq,
  }, h('div', { className: 'bt-fail-head' }, h('span', { className: 'bt-fail-text' }, label)))
}

export function InterruptedApprovalNotice({ row }) {
  const anchor = row.originalAnchor
  if (row.disposition === 'cancelled-on-shutdown') {
    return h('div', {
      className: 'bt-fail', role: 'status', 'data-settled': '', 'data-interrupted-approval': row.approvalId,
      'data-original-input-id': row.originalInputId,
    }, h('div', { className: 'bt-fail-head' }, h('span', { className: 'bt-fail-text' },
      t('The app closed while approval for request #{seq} was pending. The approval was cancelled.', { seq: anchor.seq }))))
  }
  return h('div', {
    className: 'bt-event', role: 'status', 'data-interrupted-approval': row.approvalId, 'data-original-input-id': row.originalInputId,
  },
  h('div', null, t('Approval was interrupted; the requested action did not run.')),
  h('details', { className: 'bt-fail-tech' },
    h('summary', null, t('Review original request #{seq}', { seq: anchor.seq })),
    h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, row.inputText),
    h('small', null, row.originalInputId)))
}

function handoffReviewRef(row) {
  const ref = row?.handoffReview
  return row?.platformNotice === 'part-handoff-review' && typeof ref?.partId === 'string' && ref.partId
    && typeof ref.id === 'string' && ref.id ? { partId: ref.partId, id: ref.id } : null
}

function handoffReviewKey(ref) {
  return JSON.stringify([ref.partId, ref.id])
}

export function HandoffReviewCard({ botId, row, actions }) {
  const review = handoffReviewRef(row)
  const scope = review && JSON.stringify([botId, review.partId, review.id])
  const [loaded, setLoaded] = useState(null)
  const pending = useRef(null)
  useEffect(() => () => { pending.current = null }, [scope])
  const status = loaded?.scope === scope ? loaded.status : 'idle'
  const load = () => {
    if (!scope || pending.current || status === 'ready') return
    const ticket = {}
    pending.current = ticket
    setLoaded({ scope, status: 'loading' })
    void actions.partHandoffReview(botId, review).then((detail) => {
      if (pending.current !== ticket) return
      pending.current = null
      const valid = detail?.id === review.id && detail.status === 'held-for-review'
        && Number.isSafeInteger(detail.sourceTurn) && Number.isSafeInteger(detail.sourceSeq)
        && typeof detail.sourceSessionId === 'string' && typeof detail.originalInputId === 'string' && detail.originalInputId
        && typeof detail.originalSchedule === 'string' && Array.isArray(detail.tools)
      setLoaded(valid ? { scope, status: 'ready', detail } : { scope, status: 'failed' })
    }, () => {
      if (pending.current !== ticket) return
      pending.current = null
      setLoaded({ scope, status: 'failed' })
    })
  }
  if (!botId || !review) return null
  const detail = status === 'ready' ? loaded.detail : null
  return h('details', {
    className: 'bt-fail-tech', 'data-part-handoff-review': '', 'data-review-part': review.partId,
    'data-review-id': review.id, onToggle: (event) => { if (event.currentTarget.open && status === 'idle') load() },
  },
  h('summary', null, Number.isSafeInteger(row.seq) ? t('Review scheduled follow-up #{seq}', { seq: row.seq }) : t('Review scheduled follow-up')),
  status === 'loading' ? h('div', { role: 'status' }, t('Loading review…')) : null,
  status === 'failed' ? h('button', { type: 'button', className: 'bt-soft', onClick: load }, t('Couldn’t load review · Retry')) : null,
  detail ? h('div', { 'data-review-detail': '' },
    h('div', null, t('Original request #{seq} · turn {turn}', { seq: detail.sourceSeq, turn: detail.sourceTurn })),
    h('small', null, detail.sourceSessionId),
    h('div', { style: { userSelect: 'text', overflowWrap: 'anywhere' } }, t('Original message ID: {id}', { id: detail.originalInputId })),
    h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, detail.originalSchedule),
    h('div', null, t('Old turn status: {status}', { status: detail.oldTerminal?.kind ?? '—' })),
    detail.tools.length
      ? h('ul', null, detail.tools.map(tool => h('li', { key: tool.callId }, tool.name, ' · ',
          t('Call #{seq}', { seq: tool.callSeq }), ' · ',
          Number.isSafeInteger(tool.resultSeq) ? t(tool.isError ? 'Error result #{seq}' : 'Result #{seq}', { seq: tool.resultSeq }) : t('No result recorded'))))
      : h('div', null, t('No tool calls recorded'))) : null)
}

export function HandoffReviewList({ botId, sessionId, actions }) {
  const [view, setView] = useState({ items: [], next: null, status: 'idle' })
  const pending = useRef(null)
  useEffect(() => () => { pending.current = null }, [botId, sessionId])
  const load = () => {
    if (pending.current) return
    const ticket = {}
    pending.current = ticket
    setView(current => ({ ...current, status: 'loading' }))
    const fail = () => {
      if (pending.current !== ticket) return
      pending.current = null
      setView(current => ({ ...current, status: 'failed' }))
    }
    void actions.partHandoffReviewPage(botId, view.next).then((page) => {
      if (pending.current !== ticket) return
      if (page?.sessionId !== sessionId || !Array.isArray(page.items)) { fail(); return }
      pending.current = null
      setView((current) => {
        const rows = new Map(current.items.map(row => [handoffReviewKey(row.handoffReview), row]))
        for (const row of page.items) {
          const ref = handoffReviewRef(row)
          if (ref && !rows.has(handoffReviewKey(ref))) rows.set(handoffReviewKey(ref), row)
        }
        return { items: [...rows.values()], next: page.cursor ?? null, status: 'ready' }
      })
    }, fail)
  }
  return h('details', {
    className: 'bt-fail-tech', 'data-part-handoff-review-list': '',
    onToggle: (event) => { if (event.currentTarget.open && view.status === 'idle') load() },
  },
  h('summary', null, t('Review scheduled follow-ups')),
  ...view.items.map(row => h(HandoffReviewCard, { key: handoffReviewKey(row.handoffReview), botId, row, actions })),
  view.status === 'loading' ? h('div', { role: 'status' }, t('Loading review…')) : null,
  view.status === 'failed' ? h('button', { type: 'button', className: 'bt-soft', onClick: load }, t('Couldn’t load review · Retry')) : null,
  view.status === 'ready' && view.next !== null ? h('button', { type: 'button', className: 'bt-soft', onClick: load }, t('Load earlier')) : null,
  view.status === 'ready' && !view.items.length && view.next === null ? h('div', null, t('No scheduled follow-ups held for review')) : null)
}

export function PatrolHistoryList({ botId, sessionId, roster, actions }) {
  const [view, setView] = useState({ status: 'idle', rows: [], cursor: null, incomplete: false })
  const request = useRef({ generation: 0, busy: false })
  useEffect(() => () => { request.current.generation += 1; request.current.busy = false }, [botId, sessionId])
  const load = (cursor) => {
    if (request.current.busy) return
    const generation = ++request.current.generation
    request.current.busy = true
    setView(current => ({ ...current, status: 'loading' }))
    const fail = () => {
      if (request.current.generation !== generation) return
      request.current.busy = false
      setView(current => ({ ...current, status: 'failed' }))
    }
    void actions.patrolHistoryPage(botId, cursor).then((page) => {
      if (request.current.generation !== generation) return
      if (page?.sessionId !== sessionId || !Array.isArray(page.patrolHistory?.rows)) { fail(); return }
      const incoming = page.patrolHistory.rows.filter(row => row.kind === 'patrol' && typeof row.patrolReview?.originalInputId === 'string'
        && typeof row.patrolReview.partId === 'string' && Array.isArray(row.patrolReview.tools))
      request.current.busy = false
      setView((current) => {
        const rows = new Map(current.rows.map(row => [JSON.stringify([row.patrolReview.partId, row.patrolReview.originalInputId]), row]))
        for (const row of incoming) rows.set(JSON.stringify([row.patrolReview.partId, row.patrolReview.originalInputId]), row)
        return { status: 'loaded', rows: [...rows.values()], cursor: page.cursor ?? null, incomplete: current.incomplete || page.patrolHistory.incomplete === true }
      })
    }, fail)
  }
  const labels = {
    recorded: t('Result recorded'),
    error: t('Error recorded'),
    interrupted: t('Interrupted'),
    'cancelled-before-dispatch': t('Canceled before dispatch'),
  }
  return h('details', {
    'data-patrol-history': true, className: 'bt-fail-tech',
    onToggle: (event) => { if (event.currentTarget.open && view.status === 'idle') load(null) },
  },
  h('summary', null, t('Completed patrols')),
  view.status === 'loading' ? h('div', { role: 'status' }, t('Loading history…')) : null,
  view.status === 'failed' ? h('button', { type: 'button', className: 'bt-soft', onClick: () => load(view.cursor) }, t('Retry')) : null,
  ...view.rows.map((row) => {
    const review = row.patrolReview
    const tools = review.tools.flatMap(call => (call.results.length ? call.results : [null]).map(result => ({
      name: call.name, callId: call.callId, callSeq: call.callSeq, resultSeq: result?.seq,
      status: result ? labels[result.status] ?? t('Result recorded') : t('No result seen'), args: '', result: [], settled: Boolean(result),
    })))
    return h('div', { key: JSON.stringify([review.partId, review.originalInputId]), 'data-patrol-history-origin': review.originalInputId },
      h('div', null, t('Original message ID '), h('code', { style: { userSelect: 'text', overflowWrap: 'anywhere' } }, review.originalInputId)),
      h('div', null, t('Entered #{start} · Ended #{end}', { start: review.sourceSeq, end: review.endSeq })),
      h(PatrolDetails, { text: row.text, toolRows: tools, sessionId, roster, actions }))
  }),
  view.incomplete ? h('div', { role: 'status' }, t('Some patrol history boundaries could not be fully verified')) : null,
  view.status === 'loaded' && !view.incomplete && view.rows.length === 0 && !view.cursor ? h('div', null, t('No completed patrols to review')) : null,
  view.cursor && view.status === 'loaded' ? h('button', { type: 'button', className: 'bt-soft', onClick: () => load(view.cursor) }, t('Load earlier records')) : null)
}

// A Bot chat's entries as the host lists them (the `earlier` and `chat` endpoints): the
// Bot's messages in a row are one block, and a thin line marks where a part begins.
// `clock` adds the time separators: one above the first entry, and one after each pause.
export function ChatRows({ items, sessionId, roster, actions, useUi, clock = false, onBtwDelete }) {
  const selfId = roster.byId[sessionId]?.id
  const rows = []
  const providerNotices = new Set()
  for (const entry of items) {
    let item = entry
    if (entry.kind === 'bot' && isStandalonePassText(entry.text)) {
      if (!(entry.images?.length || entry.imageOccurrences?.length)) continue
      item = { ...entry, text: '' }
    }
    const last = rows.at(-1)
    if (isDirectProviderFailure(item)) {
      if (providerNotices.has(item.originalInputId)) continue
      providerNotices.add(item.originalInputId)
    }
    if (handoffReviewRef(item)) {
      rows.push({ ...item, kind: 'part-handoff-review' })
    } else if (item.kind === 'bot' && typeof item.text === 'string' && item.text.trim() === HANDOFF_ACK_TEXT && !(item.images?.length || item.imageOccurrences?.length)) {
      continue
    } else if (item.kind === 'steps' && last?.kind === 'steps') {
      last.tools.push(...(item.tools ?? []))
      if (Array.isArray(item.notes) && item.notes.length > 0) {
        last.notes = [...(last.notes ?? []), ...item.notes]
      }
      last.end = item.time
    } else if (item.kind === 'event' && last?.kind === 'steps' && selfId && !roster.roomsById?.[sessionId]) {
      const otherName = item.role === 'report'
        ? (roster.roomsById?.[item.roomId]?.name ?? t('a group chat'))
        : (roster.byId?.[item.botId]?.name ?? item.name ?? t('a Bot'))
      const prefix = item.role === 'report'
        ? t('Replies from')
        : peerEventPrefix(item)
      last.tools.push({ name: 'step', line: `${prefix} ${otherName}`.trim() })
      last.end = item.time
    } else if (item.kind === 'bot' && last?.kind === 'bot') {
      last.texts.push(item.text)
      last.imageOccurrences.push(...(item.imageOccurrences ?? (item.images ?? []).map(attachment => ({ attachment, sessionId: item.imageSessionId }))))
      last.end = item.time
    } else {
      rows.push(item.kind === 'bot'
        ? { kind: 'bot', texts: [item.text], imageOccurrences: item.imageOccurrences ?? (item.images ?? []).map(attachment => ({ attachment, sessionId: item.imageSessionId })), time: item.time, end: item.time }
        : item.kind === 'steps'
          ? { ...item, tools: [...(item.tools ?? [])], notes: [...(item.notes ?? [])], end: item.time }
          : item)
    }
  }
  let before
  return rows.flatMap((row, index) => {
    // Pages are prepended, so a row keeps its distance from the end.
    const ref = handoffReviewRef(row)
    const key = ref ? JSON.stringify([sessionId, selfId, ref.partId, ref.id]) : rows.length - index
    const shown = chatRow(row, key, { sessionId, selfId, roster, actions, useUi, onBtwDelete })
    // A part's first entry shows its time under the part's line, as a chat's first one does.
    if (row.kind === 'divider') {
      before = undefined
      return [shown]
    }
    const pause = clock && Number.isFinite(row.time) && (before === undefined || row.time - before >= SEPARATOR_GAP_MS)
    if (Number.isFinite(row.end ?? row.time)) before = row.end ?? row.time
    return pause ? [h('div', { key: `${key}:clock`, className: 'bt-time-sep', role: 'separator' }, clockLabel(row.time)), shown] : [shown]
  })
}

// `useUi` gives a block its reactions and its Reply tool.
function chatRow(row, key, { sessionId, selfId, roster, actions, useUi, onBtwDelete }) {
  switch (row.kind) {
    case 'divider': return h(PartLine, { key, time: row.time })
    case 'user': return h(EarlierUser, { key, row, actions })
    case 'answer': return h(AnsweredReply, { key, node: { data: row } })
    case 'approval-interrupted': return h(InterruptedApprovalNotice, { key, row })
    case 'minimax-native-failure':
    case 'local-agent-permission-failure':
    case 'direct-transport-failure':
    case 'direct-provider-failure':
      return h(LocalAgentFailureNotice, { key, row })
    case 'part-handoff-review':
      return selfId && !roster.roomsById[sessionId] ? h(HandoffReviewCard, { key, botId: selfId, row, actions }) : null
    // A question or view card closed without an answer on it.
    case 'closed': return row.view === undefined
      ? h('div', { key, className: 'bt-q-inline' }, h(SettledQuestion, { question: row.question, closed: row.closed }))
      : h(ClosedView, { key, title: row.title, view: row.view, closed: row.closed })
    // A display-only view replays from the blueprint the host kept on the call.
    case 'view': return h(WidgetCell, { key, sessionId, callId: row.callId, args: { text: name => name === 'title' ? row.title : undefined, value: name => name === 'view' ? row.view : undefined }, done: true, isError: false, roster, actions })
    case 'patrol':
      return h(PatrolDetails, { key, text: row.text ?? row.texts?.join('\n\n') ?? '', sessionId, turn: row.turn, roster, actions })
    case 'steps': {
      const lines = (row.tools ?? []).map(tool => tool?.line ?? (tool?.label ? `${tool.label} · ${tool.name}` : tool?.name ? `Run ${tool.name}` : '')).filter(Boolean)
      const notes = Array.isArray(row.notes) ? row.notes.filter(note => typeof note?.text === 'string' && note.text.trim() !== '') : []
      if (lines.length === 0 && notes.length === 0) return null
      return h(StepActivityFold, { key, lines, notes, defaultOpen: stepsExpanded(roster.prefs), viewKey: `${sessionId}:hist:${key}`, roster, selfId, sessionId, actions })
    }
    case 'bot': {
      const bubbles = h(Bubbles, { key, texts: row.texts, roster, selfId, actions, sessionId: useUi ? sessionId : undefined, msgKey: useUi ? `${sessionId}:${row.time}` : undefined, useUi, fold: FOLD_HUGE, textInteractionSource: true })
      const speaker = layoutOf(roster.prefs) === 'flat' ? roster.byId[selfId] : undefined
      if (!row.imageOccurrences?.length) {
        return speaker ? h(Fragment, { key }, h(SpeakerHead, { bot: speaker, time: row.time }), bubbles) : bubbles
      }
      const images = h(BotImages, { occurrences: row.imageOccurrences, sessionId: row.imageSessionId ?? sessionId, actions })
      return h(Fragment, { key }, speaker ? h(SpeakerHead, { bot: speaker, time: row.time }) : null, bubbles, images)
    }
    case 'btw': return h(BtwCardView, { key, card: row.card, sessionId, actions, onDeleted: onBtwDelete })
    case 'post': {
      // A member's message in a group's earlier part, as the live row shows it.
      const poster = roster.byId[row.botId] ?? { id: row.botId, name: row.name ?? t('a Bot'), color: row.color ?? 'gray' }
      return h(GroupMessage, {
        key, bot: poster, text: row.file ? stripLongNote(row.text) : row.text, texts: row.texts,
        images: row.images, imageOccurrences: row.imageOccurrences, imageSessionId: row.imageSessionId,
        room: roster.roomsById[sessionId], sessionId, roster, actions,
        msgKey: `${sessionId}:post:${row.seq ?? row.time}`, time: row.time, duration: row.duration, claims: row.claims, changes: row.changes, useUi,
        whole: row.file ? { length: row.length, load: () => actions.fileText(row.file) } : undefined,
      })
    }
    case 'relay': {
      // A round notice from a group_relay result on an earlier part, the row the
      // live chat draws for it.
      const reply = row.reply
      const speaker = roster.byId[reply.botId] ?? { id: reply.botId, name: reply.name ?? t('a Bot'), color: reply.color ?? 'gray' }
      return h(RelayEvent, { key, reply, bot: speaker, sessionId, actions })
    }
    case 'event': {
      if (row.role === 'report') return h(GroupEvent, { key, prefix: t('Replies from'), room: roster.roomsById[row.roomId], name: t('a group chat'), roster, actions })
      const other = roster.byId[row.botId] ?? { id: row.botId, name: row.name ?? t('a Bot'), color: 'gray' }
      const prefix = peerEventPrefix(row)
      return h(EventLine, { key, prefix, bots: [other], onOpen: () => { if (selfId && other.id) actions.openExchange(selfId, other.id) }, whole: true })
    }
    default: return null
  }
}

export function TriggerCell({ node, sessionId, useRoster, useSessions, useTurnClock, useUi, useTurnSteps, useTurnTools, useTurnTrigger, useTurnContext, useTurnUser, useTurnSteering, useTurnQuestionReply, actions }) {
  const data = node.data
  const turn = node.location?.turn?.turn ?? data.turn
  const roster = useChatRoster(useRoster, sessionId, { turn, includeEarlier: true })
  const source = data.source !== null && typeof data.source === 'object' ? data.source : {}
  // Team state (exchanges) is keyed by the Bot id; Session state by the part shown.
  const selfId = roster.byId[sessionId]?.id ?? sessionId
  // A resumed handoff keeps the relayed message's source, but it opens a part, not a run.
  // A deferred request was already shown where the Bot read it mid-turn; the turn
  // that answers it adds no second line.
  const deferred = source.kind === 'bot' && source.deferred === true
  const relayed = isRelayContext(data)
  const steps = historySteps(useTurnSteps?.(String(turn)) ?? [], node.location?.turn)
  const tools = useTurnTools?.(String(turn)) ?? []
  const hasAudienceSources = typeof useTurnTrigger === 'function'
  const rawInputs = patrolInputs(turn, useTurnTrigger, useTurnContext?.(String(turn)) ?? [], useTurnUser, useTurnSteering, useTurnQuestionReply)
  const inputs = rawInputs.length > 0 ? rawInputs : (data?.source ? [data] : [])
  // Noted before paint so a folded line never flashes in before its run's first line.
  useLayoutEffect(() => {
    if (relayed) actions.noteTurnPeer(sessionId, turn, source.senderSessionId)
  }, [relayed, sessionId, turn, source.senderSessionId])
  const order = useSessions((list) => {
    const outline = list.projectionsBySession?.[sessionId]?.values?.turnOutline ?? list.byId[sessionId]?.projectionValues?.turnOutline
    return Array.isArray(outline) ? outline.map(entry => entry.turn).join(',') : ''
  })
  const peers = useTurnClock((state) => {
    if (!relayed) return ''
    const turns = state[sessionId] ?? {}
    return Object.keys(turns).filter(key => turns[key].peer !== undefined).map(key => `${key}:${turns[key].peer}`).join(',')
  })
  const endedTurns = useTurnClock((state) => {
    if (!relayed) return ''
    return Object.entries(state[sessionId] ?? {}).filter(([, entry]) => Number.isFinite(entry.end)).map(([key]) => key).join(',')
  })
  // A conversation opened for the first time since it began starts under the
  // unread divider, with its opening time below it.
  const visit = useUi(state => state.visits?.[sessionId])
  const ownBotChat = isBotOwnChat(roster, sessionId)
  const hiddenTurns = ownBotChat ? [] : roster.exchangeTurns[sessionId]
  const unreadOpening = useTurnClock((state) => {
    const first = openingTurn(state[sessionId], order, hiddenTurns)
    return first?.turn === turn && unseenSince(visit, first.start) ? clockLabel(first.start) : ''
  })
  const firstTurn = isFirstSessionTurn(order, turn)
  const isHandoffTrigger = source.kind === 'bot' && source.handoff === true
  const prependEarlier = firstTurn && !isHandoffTrigger && hasEarlierParts(roster, sessionId)
  const body = triggerBody()
  const content = unreadOpening
    ? h(Fragment, null, h('div', { className: 'bt-open-new' }, h(NewDivider), h('div', { className: 'bt-time-sep', role: 'separator' }, unreadOpening)), body)
    : (body ?? h(CellEmpty))
  return prependEarlier
    ? h(Fragment, null, h(EarlierParts, { sessionId, roster, actions }), content)
    : content

  function triggerBody() {
    if (source.kind === 'dsbot-continuation') {
      if (ownBotChat) return null
      if (!privatePatrol(roster, sessionId, [data]) || contentSourceAudience(sessionId, inputs, turn, patrolSeq(data), actions) !== 'quiet') return null
      return h(PatrolDetails, { ...patrolDetail(data, steps, tools, inputs, roster, sessionId, turn, actions), sessionId, roster, actions, streaming: steps.some(step => step.status === 'running') })
    }
    if (source.kind === 'bot') {
      // 仅在首轮交接包位置渲染历史分段；迟到落入 turn > firstTurn 的交接包静默忽略，防止把旧分段插到新对话中间
      if (source.handoff === true) return firstTurn ? h(EarlierParts, { sessionId, roster, actions }) : null
      // Group turns belong to the group chat; the member's own chat stays one-to-one.
      // Background task handoff notices and computer handback notices are model-only context.
      if (source.role === 'kickoff' || source.role === 'room' || source.role === 'goal' || source.role === 'task-handoff' || source.role === 'handback') return null
      // The secret card itself shows what the user did; the note to the Bot stays out.
      if (source.role === 'secret' || deferred) return null
      // A profile notice is the user's edit landing in the Bot's chat, not a peer
      // message: show it as an event, with no exchange to open.
      if (source.role === 'update') return h('div', { className: 'bt-event' }, t('Profile updated'))
      if (source.role === 'post') {
        // A post logged into a running round already shows there, not again as a trigger.
        if (source.logged !== undefined || source.ledgerPost === true) return null
        // A member's late failure, its work picked up after a restart, its work the user
        // stopped, or the end of its work shows as an event of the round it opens.
        if (source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true) return null
        const room = roster.roomsById[sessionId]
        const poster = roster.byId[source.senderSessionId] ?? { id: source.senderSessionId, name: source.senderName ?? t('a Bot'), color: 'gray' }
        // A post past what a message holds came as a file, with its start only.
        const file = source.length === undefined ? undefined : (data.content ?? []).find(block => block?.type === 'file')?.attachment
        const text = stripHeader(contentText(data.content))
        // A trigger's data carries no turn; its event seq is the one durable name of this post.
        return h(GroupMessage, {
          bot: poster, text: file ? stripLongNote(text) : text,
          images: (data.content ?? []).filter(block => block.type === 'image').map(block => block.attachment),
          imageSessionId: sessionId,
          room, sessionId, roster, actions, msgKey: `${sessionId}:post:${data.seq ?? node.key}`, useUi, time: data.time,
          claims: source.claims,
          changes: source.changes,
          whole: file ? { length: source.length, load: () => actions.fileText(file) } : undefined,
        })
      }
      if (source.role === 'report') {
        return h(GroupEvent, { prefix: t('Replies from'), room: roster.roomsById[source.roomId], name: t('a group chat'), roster, actions })
      }
      // A request carried on keeps its role, but its message line was shown already.
      if (source.role === 'resume' || source.resumed === true) {
        const senderBot = source.senderSessionId ? roster.byId[source.senderSessionId] : undefined
        if (ownBotChat && senderBot) {
          return h(EventLine, {
            prefix: `${t('Picked up its work after a restart')} · ${t('Message from')}`,
            bots: [senderBot],
            onOpen: bot => actions.openExchange(selfId, bot.id),
            whole: true,
          })
        }
        return h('div', { className: 'bt-event' }, t('Picked up its work after a restart'))
      }
      if (source.role === 'retry' || source.retried === true) {
        const peerRouting = source.retryReason === 'peer-routing' || (source.retryReason === undefined && contentText(data.content).startsWith('[Internal peer receipt · one-time routing correction]'))
        return h('div', { className: 'bt-event' }, t(peerRouting ? 'Asked to verify peer-message routing' : 'Asked to make the tool call it wrote as text'))
      }
      // The repair card's Retry: the user's message is not sent again, nor is the note to the Bot.
      if (source.role === 'continue') return h('div', { className: 'bt-event' }, t('Went on after the failed turn'))
      const sender = roster.byId[source.senderSessionId] ?? { id: source.senderSessionId, name: source.senderName ?? t('a Bot'), color: 'gray' }
      if (ownBotChat) {
        return h(EventLine, {
          prefix: peerEventPrefix(source),
          bots: [sender],
          onOpen: bot => actions.openExchange(selfId, bot.id),
          whole: true,
        })
      }
      const run = relayed ? commRunOf(
        order.split(',').filter(Boolean).map(Number),
        Object.fromEntries(peers.split(',').filter(Boolean).map(pair => [Number(pair.slice(0, pair.indexOf(':'))), pair.slice(pair.indexOf(':') + 1)])),
        turn,
        hiddenTurns,
      ) : null
      if (run === 'folded') return null
      const count = run?.count ?? 1
      const ended = new Set(endedTurns.split(',').filter(Boolean).map(Number))
      const observedEnds = (run?.turnIds ?? [turn]).filter(id => ended.has(id)).length
      // Peers may be named by any part of their chat, so they are matched by Bot.
      const bots = [sender]
      for (const peer of (run?.peerIds ?? []).map(id => roster.byId[id]).filter(Boolean)) {
        if (!bots.some(bot => bot.id === peer.id)) bots.push(peer)
      }
      const receiptLine = h(EventLine, {
        prefix: source.role === 'stopped' ? t('Stopped by') : relayed ? t('{count} peer receipt turns from', { count }) : t('Message from'),
        bots,
        onOpen: bot => actions.openExchange(selfId, bot.id),
        whole: true,
      })
      if (!relayed || source.role === 'stopped') return receiptLine
      return h('div', { title: t('Each receiving turn counts once. Open a name to see messages sent between these Bots.') },
        receiptLine,
        h('div', { className: 'bt-event' }, observedEnds > 0
          ? t('{count} turns ended · open a name to see the exchange', { count: observedEnds })
          : t('Received · open a name to see the exchange')))
    }
    if (!ownBotChat && source.kind === 'schedule' && privatePatrol(roster, sessionId, [data]) && contentSourceAudience(sessionId, inputs, turn, patrolSeq(data), actions) === 'quiet') {
      return h(PatrolDetails, { ...patrolDetail(data, steps, tools, inputs, roster, sessionId, turn, actions), sessionId, roster, actions, streaming: steps.some(step => step.status === 'running') })
    }
    if (source.kind === 'schedule') {
      const prompts = reminderPrompts(contentText(data.content))
      return h('div', { className: 'bt-event' }, prompts.length > 0 ? t('Scheduled task: {text}', { text: prompts.join(' · ').slice(0, 80) }) : t('Routine started'))
    }
    if (source.kind === 'user-question-reply' || source.kind === 'goal') return null
    if (source.kind === 'tool-jobs') {
      if (!ownBotChat && hasAudienceSources && privateSourceContent(roster, sessionId, inputs, turn, patrolSeq(data), actions)) return null
      const summary = typeof source.summary === 'string' && source.summary.trim() !== '' ? source.summary.trim() : contentText(data.content).split('\n')[0]
      return h('div', { className: 'bt-event' }, (summary || t('Update')).slice(0, 80))
    }
    if (!ownBotChat && hasAudienceSources && privateSourceContent(roster, sessionId, inputs, turn, patrolSeq(data), actions)) return null
    return h('div', { className: 'bt-event' }, contentText(data.content).slice(0, 80) || t('Update'))
  }
}

// The header's new-message pills look for the divider every frame; a query for it
// walks the whole transcript whenever there is none, so the dividers register here.
const newDividers = new Set()

export function newDividerIn(scroller) {
  let first = null
  for (const node of newDividers) {
    if (!scroller.contains(node)) continue
    if (first === null || first.compareDocumentPosition(node) & first.DOCUMENT_POSITION_PRECEDING) first = node
  }
  return first
}

export function NewDivider() {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const node = ref.current
    newDividers.add(node)
    return () => { newDividers.delete(node) }
  }, [])
  return h('div', { ref, className: 'bt-new-sep', role: 'separator', 'aria-label': t('New messages') }, h('span', null, t('New')))
}

export function TurnProcessCell({ node, sessionId, turnProcess, useRoster, useUi, useTurnClock, actions }) {
  const open = turnProcess === undefined || !turnProcess.foldable || turnProcess.open
  useLayoutEffect(() => {
    if (!open) turnProcess.setOpen(true)
  }, [open, turnProcess])
  const turn = node?.location?.turn?.turn ?? node?.data?.turn
  const start = node?.location?.turn?.start?.time
  const hidden = useRoster(roster => !isBotOwnChat(roster, sessionId) && isHiddenTurn(roster, sessionId, turn))
  // Exchange turns hide their replies but still show their trigger chip, so their start
  // counts for separators too.
  useEffect(() => {
    actions.noteTurnTime(sessionId, turn, 'first', start)
  }, [sessionId, turn, start])
  // The reply to a turn the user saw begin arrived while the user was away.
  const visit = useUi(state => state.visits?.[sessionId])
  const fresh = useTurnClock((state) => {
    const own = state[sessionId]?.[turn]
    return !hidden && typeof visit?.seen === 'number' && own?.first !== undefined && own.first <= visit.seen
      && own.end !== undefined && own.end > visit.seen && own.end <= visit.entered
  })
  return fresh ? h(NewDivider) : h(CellEmpty)
}

export function Nothing() { return null }

export { CellEmpty }

// A pause longer than this splits the transcript with a time separator.
const SEPARATOR_GAP_MS = 30 * 60 * 1000
function nextTurnStart(turns, turn) {
  let next
  for (const key in turns) {
    const candidate = Number(key)
    if (candidate > turn && turns[key].first !== undefined && (next === undefined || candidate < next)) next = candidate
  }
  return next === undefined ? undefined : turns[next].first
}
// The first turn the transcript shows: the earliest rendered start, with only hidden
// exchange turns before it. `firstTurns` lists the outline's first turns.
export function openingTurn(turns, firstTurns, hiddenTurns) {
  if (!turns || !firstTurns) return null
  const start = nextTurnStart(turns, -Infinity)
  if (start === undefined) return null
  const turn = Number(Object.keys(turns).filter(key => turns[key].first === start)[0])
  const listed = firstTurns.split(',').map(Number)
  const earlier = listed.filter(entry => entry < turn)
  return listed.includes(turn) && earlier.every(entry => hiddenTurns?.includes(entry)) ? { turn, start } : null
}
// Began after the user last left the conversation and before this visit opened it.
export const unseenSince = (visit, time) => typeof visit?.seen === 'number' && time > visit.seen && time <= visit.entered

export function privateUserStopAtEnd(roster, sessionId, location, inputs, actions) {
  const { turn, end } = location
  const reason = end?.data?.reason
  if (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(end?.seq)
    || end.data.turn !== turn || reason?.kind !== 'aborted' || reason.reason?.kind !== 'user') return null
  const owner = roster.byId?.[sessionId]
  if (!owner || typeof owner.name !== 'string' || roster.roomsById?.[sessionId]
    || !(currentPart(owner) === sessionId || owner.parts?.includes(sessionId))
    || isHiddenTurn(roster, sessionId, turn)) return null
  const human = inputs.findLast(input => input.source?.kind === 'user'
    && input.source.roomId === undefined && input.source.senderRoomId === undefined
    && Number.isSafeInteger(input.seq) && input.seq < end.seq)
  if (!human || contentSourceAudience(sessionId, inputs, turn, end.seq, actions) !== 'public') return null
  return { name: owner.name, inputSeq: human.seq }
}

// An entry in DSH's own turn tail, after what other plugins put there (the cards of
// the files a turn delivered). The tail sits right before the next turn's first row,
// so the separator for a pause between turns renders here.
export function TurnTailCell({ turn: location, sessionId, useTurnClock, useTurnTools, useUi, actions, useRoster, useTurnTrigger, useTurnContext, useTurnUser, useTurnSteering, useTurnQuestionReply }) {
  const turn = location.turn
  // DSH builds the tail from the turn's end, so it is there.
  const time = location.end.time
  const endSeq = location.end.seq
  const inputs = patrolInputs(turn, useTurnTrigger, useTurnContext?.(String(turn)), useTurnUser, useTurnSteering, useTurnQuestionReply)
  const humanStop = useRoster?.(
    roster => privateUserStopAtEnd(roster, sessionId, location, inputs, actions),
    (a, b) => a === b || (a !== null && b !== null && a.name === b.name && a.inputSeq === b.inputSeq),
  ) ?? null
  const tools = useTurnTools?.(String(turn)) ?? []
  const approval = tools.some(row => row?.root && callTree(row.root).some(call => toolName(call) === 'approve_agent_action'))
  const [loadedNotice, setNotice] = useState(null)
  const notice = loadedNotice?.originalAnchor?.sessionId === sessionId && loadedNotice.turn === turn && loadedNotice.seq === endSeq ? loadedNotice : null
  useEffect(() => {
    setNotice(null)
    if (!approval || !Number.isSafeInteger(endSeq) || typeof actions.interruptedApproval !== 'function') return undefined
    let active = true
    void actions.interruptedApproval(sessionId, turn, endSeq).then((row) => {
      if (active) setNotice(row)
    }, () => {})
    return () => { active = false }
  }, [actions, approval, sessionId, turn, endSeq])
  useEffect(() => { actions.noteTurnTime(sessionId, turn, 'end', time) }, [sessionId, turn, time])
  const label = useTurnClock((state) => {
    const start = nextTurnStart(state[sessionId] ?? {}, turn)
    return start !== undefined && start - time >= SEPARATOR_GAP_MS ? clockLabel(start) : ''
  })
  // The unread divider sits before the first turn that began after the last visit;
  // turns that begin while the conversation is open were watched live.
  const visit = useUi(state => state.visits?.[sessionId])
  const fresh = useTurnClock((state) => {
    if (typeof visit?.seen !== 'number' || time > visit.seen) return false
    const start = nextTurnStart(state[sessionId] ?? {}, turn)
    return start !== undefined && start > visit.seen && start <= visit.entered
  })
  if (!label && !fresh && !notice && !humanStop) return null
  return h(Fragment, null,
    label ? h('div', { className: 'bt-time-sep', role: 'separator' }, label) : null,
    fresh ? h(NewDivider) : null,
    notice ? h(InterruptedApprovalNotice, { row: notice }) : null,
    humanStop ? h('div', {
      className: 'bt-event', role: 'status', 'data-private-user-stop': '',
      'data-user-input-seq': humanStop.inputSeq, 'data-terminal-seq': endSeq,
    }, t("You stopped {name}'s work", { name: humanStop.name })) : null)
}

export function Shimmer({ children }) {
  return h('span', { className: 'bt-shimmer' }, children)
}

// The time since `at`, from 1s. It ticks on its own whole seconds, so its parent does
// not render again each second.
export function Elapsed({ at, className }) {
  const gate = useContext(FreezeGateContext)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let timer = 0
    const tick = () => {
      if (gate?.isFrozen?.()) return
      const time = Date.now()
      setNow(time)
      timer = setTimeout(tick, 1000 - (((time - at) % 1000) + 1000) % 1000)
    }
    const offUnfreeze = gate?.subscribeUnfreeze?.(() => {
      clearTimeout(timer)
      tick()
    })
    tick()
    return () => {
      clearTimeout(timer)
      offUnfreeze?.()
    }
  }, [at, gate])
  return h('span', { className }, `· ${elapsedLabel(Math.max(1000, now - at))}`)
}

// Status phrases. A running tool names what it does; otherwise one
// phrase is drawn from the pool each time the activity changes.
export const PHRASES = {
  thinking: ['Thinking about it', 'Weighing the options', 'Working out a plan', 'Sorting out the details'],
  working: ['On it', 'Busy with it', 'Moving ahead', 'Taking care of it', 'Making headway'],
}
const TOOL_PHRASES = [
  [/^cua(_driver_native__|$)|^computer_/, 'Using the computer'],
  [/web_?search|search_?web/i, 'Searching online'],
  [/fetch|browse|browser|web/i, 'Reading a page'],
  [/shell|bash|pwsh|powershell|exec|command|terminal/i, 'Running shell commands'],
  [/^(read|view|cat)\b|read_/i, 'Opening a file'],
  [/grep|glob|list_dir|^ls$|find|search/i, 'Looking through files'],
  [/write|edit|patch|apply|replace/i, 'Writing changes'],
  [/image|photo|draw/i, 'Working on an image'],
]
const GROUP_PHRASES = { create_group: 'Creating a group', update_group: 'Updating the group', delete_group: 'Deleting the group', post_to_group: 'Posting in the group' }
function toolActivity(name, arg, findBot, self) {
  switch (name) {
    case 'ask_user': return null
    case 'request_secret': return null
    case 'list_secrets': return { label: t('Checking the keys'), state: 'searching' }
    case 'ask_user_question': return { label: t('Waiting for your answer'), state: 'alert' }
    case 'group_relay': return { relay: true, state: 'orbit' }
    case 'message_bot': {
      const target = findBot(arg('to'))
      return { label: target ? t('Asking {name}', { name: target.name }) : t('Asking another Bot'), state: 'sending' }
    }
    case 'stop_bot': {
      const target = findBot(arg('bot'))
      return { label: target ? t('Stopping {name}', { name: target.name }) : t('Stopping another Bot'), state: 'sending' }
    }
    case 'create_bot': return { label: t('Creating {name}', { name: arg('name') ?? t('a Bot') }), state: 'sending' }
    case 'update_bot': {
      const target = findBot(arg('name')) ?? findBot(arg('bot')) ?? (arg('bot') ? undefined : self)
      return { label: t('Updating {name}', { name: target?.name ?? t('a Bot') }), state: 'sending' }
    }
    case 'list_bots': return { label: t('Checking the team'), state: 'searching' }
    case 'read_group_chat': return { label: t('Reading {name}', { name: arg('group') ?? t('a group chat') }), state: 'searching' }
    case 'read_own_chat': return { label: t('Looking back through the chat'), state: 'searching' }
    case 'read_bot_chats': {
      const who = arg('bot') ? (findBot(arg('bot'))?.name ?? arg('bot')) : null
      return { label: who ? t('Reading {name}', { name: who }) : t('Looking back through the chat'), state: 'searching' }
    }
    case 'bot_remember':
    case 'remember': return { label: t('Saving to memory'), state: 'working' }
    case 'bot_forget':
    case 'forget': return { label: t('Updating memory'), state: 'working' }
    case 'bot_recall':
    case 'recall': return { label: t('Checking memory'), state: 'searching' }
    default:
      if (GROUP_PHRASES[name]) return { label: t(GROUP_PHRASES[name]), state: 'sending' }
      const phrase = TOOL_PHRASES.find(([pattern]) => pattern.test(name))?.[1]
      return { label: phrase ? t(phrase) : null, state: toolState(name) }
  }
}

// 长任务后台等待文案：清晰展示「等待后台命令」、可选已运行时长、最近一次有效进展及探针子进程状态。
export function bgWaitLabel(doing, now = Date.now(), { includeElapsed = false } = {}) {
  const parts = [t('Waiting for background command')]
  if (includeElapsed && Number.isFinite(doing?.bgStartedAt)) {
    parts.push(elapsedLabel(Math.max(1000, now - doing.bgStartedAt)))
  }
  const note = String(doing?.lastProgressNote ?? doing?.note ?? '').replace(/[\s.。…]+$/u, '').trim()
  if (Number.isFinite(doing?.lastProgressAt)) {
    const ago = elapsedLabel(Math.max(1000, now - doing.lastProgressAt))
    parts.push(note ? t('Last progress {ago}: {note}', { ago, note }) : t('Last progress {ago}', { ago }))
  } else if (note) {
    parts.push(note)
  }
  if (Array.isArray(doing?.activeChildren) && doing.activeChildren.length > 0) {
    parts.push(t('child active: {names}', { names: doing.activeChildren.slice(0, 3).join(', ') }))
  } else if (doing?.livenessVerdict === 'stalled_suspect') {
    parts.push(t('checking stall (no active child)'))
  }
  return parts.join(' · ')
}

// What a Bot busy elsewhere is doing: what it said in the step it is on, its running
// call's own description, else the kind of tool and what it works on. `doing` is a work
// entry, or just a tool name.
export function workPhrase(doing) {
  if (doing && typeof doing === 'object' && doing.waitingBg === true) {
    return bgWaitLabel(doing, Date.now(), { includeElapsed: true })
  }
  const { tool, said, note, target, switching, folder } = typeof doing === 'string' ? { tool: doing } : doing ?? {}
  if (switching) return folder === true ? t('Switching working folder') : t('Moving to a fresh conversation')
  const own = (said || note)?.replace(/[\s.。…]+$/u, '')
  if (own) return own
  if (!tool) return t('Thinking about it')
  const label = toolActivity(tool, () => undefined, () => undefined)?.label ?? t('On it')
  return target ? `${label} · ${target}` : label
}

// Transcript rows report what is in flight to the one activity row at the tail.
function useLiveNote(actions, sessionId, id, entry) {
  const key = entry ? JSON.stringify(entry) : ''
  useEffect(() => {
    if (!key) return undefined
    actions.noteLive(sessionId, id, JSON.parse(key))
    return () => actions.noteLive(sessionId, id, null)
  }, [sessionId, id, key])
}

function helperFailureReason(reply) {
  let why
  switch (reply.stopReason) {
    case 'max-tokens': why = t('Reached the output limit'); break
    case 'aborted': why = t('Stopped before finishing'); break
    case 'refusal': why = t('Declined the task'); break
    case 'error': why = t('Run failed'); break
    default: why = reply.stopReason ? `${t('Run failed')} (${reply.stopReason})` : (reply.text || t('Run failed')); break
  }
  return reply.helper ? `${reply.helper} (${why})` : why
}

// One non-message row of a group round: the same event line the live view draws
// for a reply that is not a member's message or the user's own line. `bot` is the
// resolved member the reply names.
function RelayEvent({ reply, bot, sessionId, actions }) {
  if (reply.kind === 'failed') {
    return h('div', { className: 'bt-event bt-event-error', role: 'status', title: [reply.code, reply.status, reply.text].filter(Boolean).join(' · ') },
      t('{name} stopped: {reason}. Switch its model or ask it to go on.', { name: bot.name, reason: failureLabel(reply.code, reply.text) }))
  }
  if (reply.kind === 'helper-failed') {
    return h('div', { className: 'bt-event bt-event-error', role: 'status', title: reply.text || undefined },
      t("{name}'s background helper did not finish: {reason}. Ask it to go on if it still matters.", { name: bot.name, reason: helperFailureReason(reply) }))
  }
  if (reply.kind === 'lookup') {
    return h('div', { className: 'bt-event' },
      reply.text ? t('{name} looked up its own chat for “{text}”', { name: bot.name, text: reply.text }) : t('{name} looked up its own chat', { name: bot.name }))
  }
  if (reply.kind === 'missed') {
    return h('div', { className: 'bt-event' }, t("{name} didn't answer in time", { name: bot.name }))
  }
  if (reply.kind === 'admin-passed') {
    return h('div', { className: 'bt-event' },
      t('{name} did not answer or call anyone; call a member with @Name', { name: bot.name }))
  }
  // Bots that went back and forth without progress. LEGACY: rounds from when groups
  // paused at a relay limit.
  if (reply.kind === 'paused') {
    return h('div', { className: 'bt-event' }, reply.idle
      ? t('{names} went back and forth {count} times without progress and paused. Write here to go on', { count: reply.count, names: [bot.name, ...(reply.names ?? [])].join(t(' and ')) })
      : t('Paused after {count} Bot relays. Waiting: {names}', { count: reply.count, names: (reply.names ?? []).join(t(' and ')) }))
  }
  if (reply.kind === 'resumed') {
    return h('div', { className: 'bt-event' }, t('{name} was cut off by a restart and picked its work back up', { name: bot.name }))
  }
  if (reply.kind === 'cut') {
    return h('div', { className: 'bt-event' }, t('{name} was cut off by a restart again and stopped', { name: bot.name }))
  }
  if (reply.kind === 'approval' || reply.kind === 'working') {
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', className: 'bt-event-whole', onClick: () => actions.showDetails(sessionId) },
        h(BotMark, { bot, size: 16 }), h('span', { className: 'bt-event-name' }, t(reply.kind === 'working' ? '{name} started on it' : '{name} paused for your approval', { name: bot.name }))))
  }
  if (reply.kind === 'folder') {
    return h('div', { className: 'bt-event' }, reply.text)
  }
  if (reply.kind === 'schedule') {
    return h('div', { className: 'bt-event' }, reply.text ? t('Scheduled task: {text}', { text: reply.text.slice(0, 80) }) : t('Routine started'))
  }
  if (reply.kind === 'stopped') {
    return h('div', { className: 'bt-event' }, t("You stopped {name}'s work", { name: bot.name }))
  }
  if (reply.kind === 'done') {
    const line = h('div', { className: 'bt-event' }, t('{name} finished its work', { name: bot.name }))
    return reply.changes === undefined ? line : h(Fragment, null, line, h(ChangesCard, { changes: reply.changes, actions }))
  }
  return null
}

// Rows a later call closed do not change: each is read from the group's book once per page.
const settledRows = groupCache()

function GroupReplies({ sessionId, callId, done, content, roster, useRoster = select => select(roster), actions, useUi, useWork }) {
  const gate = useContext(FreezeGateContext)
  const [live, setLive] = useState({ replies: [], speaking: [] })
  useEffect(() => {
    if (done) return undefined
    return followGroup(gate, () => actions.roomProgress(sessionId), result => {
      const entry = result.find(item => item.callId === callId) ?? result[0]
      if (entry) {
        const next = { replies: entry.replies ?? [], speaking: [entry.speaking ?? []].flat() }
        setLive(prev => sameGroupPage(prev, next) ? prev : next)
      }
      return true
    })
  }, [done, sessionId, callId, gate])
  // A settled round names where its rows are in the group's book; one from before
  // the ledger carries them in its result.
  const resultText = done ? contentText(content) : ''
  const range = done ? relayRange(resultText) : undefined
  const preview = compressedRelayPreview(resultText)
  const [recovered, setRecovered] = useState(null)
  useEffect(() => {
    if (preview === undefined) return undefined
    let stop = false
    void actions.groupRelayReplies(sessionId, preview).then(replies => {
      if (!stop) setRecovered({ sessionId, preview, replies })
    })
    return () => { stop = true }
  }, [sessionId, preview])
  const rowsKey = range === undefined ? undefined : `${sessionId}:${range.from}:${range.to ?? ''}:${range.anchor ?? ''}`
  const [page, setPage] = useState(() => ({ key: rowsKey, data: rowsKey === undefined ? null : settledRows.get(rowsKey) }))
  const view = page.key === rowsKey ? page.data : undefined
  // 活动的群定期更新，静默时仅在团队变化后检查，已封账的页不再订阅。
  const needsQuietRevision = view?.open === true && view.active !== true
  const quietKey = useRoster(value => (needsQuietRevision ? value?.revision : undefined))
  const closed = view?.open === false
  useEffect(() => {
    if (rowsKey === undefined || closed) return undefined
    const known = settledRows.get(rowsKey)
    if (known !== undefined) { setPage({ key: rowsKey, data: known }); return undefined }
    return followGroup(gate, () => actions.groupRows(sessionId, range.from, range.to, range.anchor), next => {
      if (!Array.isArray(next.rows)) return true
      if (!next.open) settledRows.set(rowsKey, next)
      setPage(prev => prev.key === rowsKey && sameGroupPage(prev.data, next)
        ? prev : { key: rowsKey, data: next })
      return !!next.open && next.active === true
    })
  }, [rowsKey, quietKey, gate, closed])
  let replies = live.replies
  let broken = false
  if (range !== undefined) {
    replies = view?.rows ?? live.replies
  } else if (done) {
    const restored = recovered?.sessionId === sessionId && recovered.preview === preview ? recovered.replies : null
    if (Array.isArray(restored)) replies = restored
    else {
      const parsed = parseReplies(resultText)
      replies = parsed.replies.length ? parsed.replies : live.replies
      broken = parsed.broken
    }
  }
  // Every member answering in the round is typing; what each is doing comes as text,
  // so the cell redraws only when that changes.
  const pending = range !== undefined ? (view?.open ? view.speaking ?? [] : []) : done ? [] : live.speaking
  const doing = JSON.parse(useWork?.(work => pending.length === 0 ? '[]' : JSON.stringify(pending.map((id) => {
    const tool = work.bots?.[id]?.tool
    return tool ? [tool, workPhrase(work.bots[id])] : []
  }))) ?? '[]')
  if (replies.length === 0 && pending.length === 0) {
    // A pruned tool result left nothing to draw; keep a marker row instead of an
    // empty turn, which reads as a blank gap on a narrow first paint.
    return broken ? h('div', { className: 'bt-group-replies' }, h('div', { className: 'bt-event' }, t('The group replies could not be shown'))) : h(CellEmpty)
  }
  const room = roster.roomsById[sessionId]
  return h('div', { className: 'bt-group-replies' },
    stackReplies(replies).map(({ reply, index, texts, images, time, duration, claims, changes }) => {
      const bot = roster.byId[reply.botId] ?? { id: reply.botId, name: reply.name, color: reply.color ?? 'gray' }
      if (reply.kind === 'user') {
        return h('div', { key: `user-${index}`, className: 'bt-urow' },
          h('div', { className: 'bt-ububble', 'data-text-interaction-source': '' }, h(BotMarkdown, { text: reply.text, labels: mdLabels(), variant: 'compact', actions, sessionId })),
          (reply.via !== undefined || Number.isFinite(time)) ? h('div', { className: 'bt-utime', title: clockLabel(time) }, ...(reply.via !== undefined ? [h(ViaTag, { key: 'via', via: reply.via })] : []), Number.isFinite(time) ? messageClock(time) : null) : null)
      }
      if (reply.kind === 'goal') {
        return h('div', { key: `goal-${index}`, className: 'bt-event', title: reply.text || undefined },
          h('span', { className: 'bt-event-ico', 'aria-hidden': true }, h(GoalIcon)), goalEventText(reply))
      }
      if (reply.kind !== undefined) {
        return h(RelayEvent, { key: `${reply.botId ?? reply.kind}-${index}`, reply, bot, sessionId, actions })
      }
      return h(GroupMessage, {
        key: `${reply.botId}-${index}`, bot, texts, imageOccurrences: images,
        whole: reply.file ? { length: reply.length, load: () => actions.fileText(reply.file) } : undefined,
        room, sessionId, roster, actions, msgKey: callId ? `${sessionId}:${callId}:${index}` : undefined, useUi, time, duration, claims, changes,
      })
    }),
    pending.map((id, at) => {
      const bot = roster.byId[id]
      if (!bot) return null
      const [tool, phrase] = doing[at] ?? []
      return h('div', { key: `pending-${id}`, className: 'bt-activity' },
        h(BotMark, { bot: bot, size: 22, state: tool ? toolState(tool) : 'thinking' }),
        h(Shimmer, null, phrase ? `${bot.name} · ${phrase}…` : t('{name} is typing…', { name: bot.name })))
    }))
}

// The calls ToolCell draws. A PTC program (`run_code`) dispatches the real tools as
// its sub-calls, so a call draws by its own name wherever it sits in the tree.
const isComputerCall = name => name === 'cua' || name?.startsWith('cua_driver_native__') === true
const DRAWN = new Set(['message_bot', 'stop_bot', 'create_bot', 'update_bot', 'group_relay', 'create_group', 'update_group', 'delete_group', 'post_to_group', 'ask_user', 'request_secret', 'request_connector', 'mail_send', 'ask_user_question', 'show_view', 'browser_handoff', 'read_group_chat', 'bot_remember', 'bot_forget', 'remember', 'forget'])
// Calls whose card a dock above the composer carries when the call is not drawn.
const CARDS = new Set(['ask_user', 'request_secret', 'request_connector', 'mail_send', 'show_view', 'browser_handoff', 'computer_handoff'])

// The root and its sub-calls in dispatch order, each call once.
export function callTree(root) {
  const calls = []
  const seen = new Set()
  const visit = (call) => {
    const id = call.callId ?? call
    if (seen.has(id)) return
    seen.add(id)
    calls.push(call)
    for (const child of call.subCalls ?? []) visit(child)
  }
  visit(root)
  return calls
}

// 每个 [data-chat-flow] 共享单个 rAF 合并的 MutationObserver，避免每个 ToolCell 各建一份造成 O(N²) 回调风暴
const shownCardFlows = new WeakMap()
function subscribeShownCardFlow(root, listener) {
  let entry = shownCardFlows.get(root)
  if (!entry) {
    const listeners = new Set()
    let frame = 0
    const flush = () => {
      frame = 0
      if (isInsideInactiveDeck(root)) return
      for (const fn of [...listeners]) {
        try { fn() } catch {}
      }
    }
    const schedule = () => {
      if (frame !== 0 || isInsideInactiveDeck(root)) return
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(flush)
      else { frame = 1; queueMicrotask(flush) }
    }
    const observer = new MutationObserver(schedule)
    try {
      observer.observe(root, { attributes: true, subtree: true, attributeFilter: ['hidden', 'data-turn-process-hidden', 'data-step-coalesced-hidden'] })
    } catch {}
    entry = {
      observer,
      listeners,
      cancel: () => {
        if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        frame = 0
      },
    }
    shownCardFlows.set(root, entry)
  }
  entry.listeners.add(listener)
  return () => {
    entry.listeners.delete(listener)
    if (entry.listeners.size === 0) {
      entry.cancel()
      try { entry.observer.disconnect() } catch {}
      if (shownCardFlows.get(root) === entry) shownCardFlows.delete(root)
    }
  }
}

// Tells the docks which card calls the transcript draws, so a card shows in one place.
// A layout effect: an untouched dock drops its copy before the first paint.
function useShownCards(actions, sessionId, callIds, probeRef, suppressed = false) {
  const key = suppressed ? '[]' : JSON.stringify(callIds)
  const [hiddenAncestor, setHiddenAncestor] = useState(false)
  useLayoutEffect(() => {
    if (key === '[]') {
      if (hiddenAncestor) setHiddenAncestor(false)
      return undefined
    }
    const el = probeRef?.current
    if (!el || typeof el.closest !== 'function') {
      if (hiddenAncestor) setHiddenAncestor(false)
      return undefined
    }
    const check = () => {
      const hidden = Boolean(el.closest('[hidden],[data-turn-process-hidden],[data-step-coalesced-hidden]'))
      setHiddenAncestor(prev => (prev === hidden ? prev : hidden))
    }
    check()
    const root = resolveRootChatFlow(el)
    if (!root || typeof MutationObserver !== 'function') return undefined
    return subscribeShownCardFlow(root, check)
  }, [sessionId, key])
  useLayoutEffect(() => {
    if (hiddenAncestor) return undefined
    const ids = JSON.parse(key)
    if (ids.length === 0 || !actions.noteCards) return undefined
    actions.noteCards(sessionId, ids, 1)
    return () => actions.noteCards(sessionId, ids, -1)
  }, [sessionId, key, hiddenAncestor])
  return hiddenAncestor || suppressed
}

function renderCall(call, { sessionId, roster, useRoster, actions, useUi, useWork, findBot, heldCards, inlineSuppressed = false, hooks }) {
  const tool = toolName(call)
  const done = call.kind === 'tool-result'
  const { text: arg, value: argValue } = toolArgs(call)
  const self = roster.byId[sessionId]
  switch (tool) {
    case 'message_bot': {
      const target = findBot(arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
      const receipt = done ? contentText(call.content).trim() : ''
      const names = [target.name, arg('to')].filter(Boolean)
      let prefix
      if (!done) {
        prefix = 'Messaging'
      } else if (receipt.startsWith('Not sent again: the outcome of request_id')) {
        prefix = 'Message status unknown for'
      } else if (call.isError) {
        return h('div', { className: 'bt-event' }, t("Couldn't message {name}", { name: target.name }))
      } else if (names.some(name => (receipt.startsWith(`Delivered to ${name}.`) && /^\s|^$/.test(receipt.slice(`Delivered to ${name}.`.length))) || receipt.startsWith(`Delivered to ${name} while it is working:`))) {
        prefix = 'Messaged'
      } else if (names.some(name => receipt.startsWith(`Queued for ${name}:`))) {
        prefix = 'Queued for'
      } else if (names.some(name => receipt.startsWith(`Called ${name} in "`)) && receipt.includes('" with your message, as writing "')) {
        prefix = 'Called in group'
      } else if (receipt.startsWith('Nothing was sent again:')) {
        prefix = 'Not sent again to'
      } else if (receipt.startsWith('Not sent:') || receipt.startsWith('No Bot named ')
        || receipt === 'Only Bots on the team can use message_bot.' || receipt === 'You cannot message yourself.'
        || receipt === 'Write a message to send.' || receipt.startsWith('The request_id is ')) {
        prefix = 'Not sent to'
      } else {
        prefix = 'Message status unknown for'
      }
      return h(EventLine, { prefix: t(prefix), bots: [target], onOpen: bot => bot.id && actions.openExchange(self?.id ?? sessionId, bot.id), whole: true })
    }
    case 'stop_bot': {
      const target = findBot(arg('bot')) ?? { name: arg('bot') ?? '…', color: 'gray' }
      if (done && call.isError) return h('div', { className: 'bt-event' }, t("Couldn't stop {name}", { name: target.name }))
      return h(EventLine, { prefix: t('Stopped'), bots: [target], onOpen: bot => bot.id && actions.openExchange(self?.id ?? sessionId, bot.id), whole: true })
    }
    case 'create_bot': {
      const created = findBot(arg('name'))
      if (!done || created === undefined) return h(CellEmpty)
      return h(EventLine, { prefix: t('Created'), bots: [created], onOpen: bot => actions.openSession(bot.id) })
    }
    case 'update_bot': {
      const target = findBot(arg('name')) ?? findBot(arg('bot')) ?? (arg('bot') ? undefined : self)
      return done && target ? h(EventLine, { prefix: t('Updated'), bots: [target], onOpen: bot => actions.openSession(bot.id) }) : h(CellEmpty)
    }
    case 'group_relay':
      return h(GroupReplies, { key: useRoster ? 'live' : 'snapshot', sessionId, callId: call.callId, done, content: call.content, roster, useRoster, actions, useUi, useWork })
    case 'create_group':
    case 'update_group':
    case 'delete_group':
    case 'post_to_group': {
      const verbs = {
        create_group: ['Created group', "Couldn't create the group"],
        update_group: ['Updated group', "Couldn't update the group"],
        delete_group: ['Deleted group', "Couldn't delete the group"],
        post_to_group: ['Posted in', "Couldn't post in the group"],
      }[tool]
      if (!done) return h(CellEmpty)
      // Tool results quote the group's name; anything else is a refusal.
      const result = contentText(call.content)
      const named = /^(Created group|Updated|Nothing changed in|Deleted|Posted in) "([^"]+)"/.exec(result)
      if (call.isError || !named) return h('div', { className: 'bt-event', title: result }, t(verbs[1]))
      const name = named[2]
      const room = roster.rooms.find(entry => entry.name === name)
      return h(GroupEvent, { prefix: t(verbs[0]), room: tool === 'delete_group' ? undefined : room, name, roster, actions })
    }
    case 'ask_user':
      return h(AskUserCell, { sessionId, callId: call.callId, arg, argValue, roster, actions, heldCards, inlineSuppressed })
    case 'show_view':
      return h(WidgetCell, { sessionId, callId: call.callId, args: { text: arg, value: argValue }, done, isError: call.isError, roster, actions, heldCards })
    case 'request_secret':
      return h(SecretToolCell, { sessionId, callId: call.callId, name: arg('name'), done, content: call.content, roster, actions, heldCards })
    case 'request_connector':
      return h(ConnectorToolCell, { sessionId, callId: call.callId, done, content: call.content, roster, actions, heldCards })
    case 'mail_send':
      return h(MailToolCell, { sessionId, callId: call.callId, done, content: call.content, roster, actions, heldCards })
    case 'browser_handoff':
      return h(HandoffCall, { sessionId, callId: call.callId, roster, actions, heldCards, hooks })
    case 'computer_handoff':
      return h(ComputerHandoffCall, { sessionId, callId: call.callId, roster, actions, heldCards, hooks })
    case 'ask_user_question': {
      if (!done) return h(CellEmpty)
      let parsed = null
      try { parsed = JSON.parse(contentText(call.content)) } catch { parsed = null }
      const answer = parsed?.answers?.[0]
      const question = argValue('questions')?.[0]
      if (!answer) return h(CellEmpty)
      return h('div', { className: 'bt-q-inline' }, h(SettledQuestion, { question, answer }))
    }
    case 'read_group_chat': {
      if (!done) return h(CellEmpty)
      const room = roster.rooms.find(entry => entry.name === arg('group'))
      return room ? h(GroupEvent, { prefix: t('Read'), room, roster, actions }) : h(CellEmpty)
    }
    case 'bot_remember':
    case 'remember':
    case 'bot_forget':
    case 'forget':
      return done ? h(MemoryEvent, { sessionId, scope: arg('scope'), tool, result: contentText(call.content), failed: call.isError === true, code: call.error?.code, roster, actions, findBot }) : h(CellEmpty)
    default:
      if (isComputerCall(tool)) {
        return h(Fragment, null,
          h(ComputerCallRow, { sessionId, call, roster, actions, hooks }),
          h(AppAccessCall, { sessionId, callId: call.callId, roster, actions, heldCards, hooks }))
      }
      return h(CellEmpty)
  }
}

const ALWAYS_VISIBLE_TEAM_TOOLS = new Set([
  'list_bots', 'read_own_chat', 'read_bot_chats', 'bot_recall', 'recall', 'list_secrets',
  'schedule_list', 'schedule_create', 'schedule_update', 'schedule_delete',
  'task_list', 'task_create', 'task_send', 'task_stop', 'task_read',
  'list_bot_models', 'list_capabilities', 'attach_capability', 'detach_capability', 'report_to_user',
])

function toolStepActivityLine(call) {
  const tool = toolName(call)
  if (!tool) return null
  const { text: arg } = toolArgs(call)
  const clip = (val, max = 140) => String(val ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  if (tool === 'run_code') {
    if ((call.subCalls?.length ?? 0) > 0) return null
    const code = clip(arg('code'), 100)
    return code ? `Run code \`${code}\`` : null
  }
  if (/^(read|read_file|view|cat|read_image)$/i.test(tool)) {
    const p = clip(arg('file_path') ?? arg('path') ?? arg('file'))
    return p ? `Read ${p}` : null
  }
  if (/^(write|write_file)$/i.test(tool)) {
    const p = clip(arg('file_path') ?? arg('path') ?? arg('file'))
    return p ? `Write ${p}` : null
  }
  if (/^(edit|edit_file|patch|apply_patch|str_replace_editor|multi_edit|replace)$/i.test(tool)) {
    const p = clip(arg('file_path') ?? arg('path') ?? arg('file'))
    return p ? `Edit ${p}` : null
  }
  if (/^(bash|pwsh|powershell|shell|exec|run_command|terminal)$/i.test(tool)) {
    const cmd = clip(arg('command') ?? arg('cmd') ?? arg('CommandLine'))
    return cmd ? `Run \`${cmd}\`` : null
  }
  if (/^(grep|search)$/i.test(tool)) {
    const pat = clip(arg('pattern') ?? arg('query'), 80)
    const p = clip(arg('path') ?? arg('dir'), 80)
    return pat ? `Grep \`${pat}\`${p ? ` in ${p}` : ''}` : null
  }
  if (/^(glob|list_dir|ls|find)$/i.test(tool)) {
    const pat = clip(arg('pattern') ?? arg('path') ?? arg('dir'))
    return pat ? `Search ${pat}` : null
  }
  if (/^(web_search|search_web)$/i.test(tool)) {
    const q = clip(arg('query'), 100)
    return q ? `Search \`${q}\`` : null
  }
  if (/^(web_fetch|fetch|browse|read_browser)$/i.test(tool)) {
    const u = clip(arg('url') ?? arg('tabId'), 120)
    return u ? `Fetch ${u}` : (tool === 'read_browser' ? 'Run read_browser' : null)
  }
  if (tool === 'subagent' || tool === 'subagent_fork') {
    const desc = clip(arg('description') ?? arg('label') ?? arg('prompt') ?? arg('task'), 100)
    return desc ? `Subagent · ${desc}` : `Run ${tool}`
  }
  const detail = clip(arg('bot') ?? arg('group') ?? arg('query') ?? arg('scope') ?? arg('name') ?? arg('id') ?? arg('path') ?? arg('url'), 90)
  if (ALWAYS_VISIBLE_TEAM_TOOLS.has(tool)) {
    return detail ? `Run ${tool}: ${detail}` : `Run ${tool}`
  }
  const raw = (call.argsRaw ?? call.call?.argsRaw ?? '').trim()
  if (raw === '' || raw === '{}') return null
  return detail ? `Run ${tool}: ${detail}` : `Run ${tool}`
}

// Normalize only the audience lookup for a completed group ledger row.
// Never rewrite stored events or change the audience of other cells in the turn.
function roomLedgerInputs(roster, sessionId, inputs, calls) {
  if (!roster?.ready || !sessionId || calls.length !== 1 || !Array.isArray(inputs) || inputs.some(item => !item?.source)) return inputs
  const room = roster.roomsById?.[sessionId]
  if (!room?.id || room.id === sessionId || room.sessionId !== sessionId ||
      roster.roomsById[room.id] !== room || roster.byId?.[sessionId] || roster.agentOf?.[sessionId]) return inputs
  const call = calls[0]
  if (toolName(call) !== 'group_relay' || call.kind !== 'tool-result' || call.isError || call.error ||
      call.content?.length !== 1 || call.content[0]?.type !== 'text') return inputs
  let range
  try { range = JSON.parse(call.content[0].text) } catch { return inputs }
  if (!Number.isSafeInteger(range?.from) || range.from < 1 || typeof range.anchor !== 'string' ||
      !range.anchor.trim() || Object.keys(range).some(key => !['from', 'anchor'].includes(key))) return inputs
  const other = inputs.filter(({ source }) => !(source.form === 'snapshot'
    && ['time-context', 'runtime-context', 'ds-bot-group-memory'].includes(source.kind)
    && source.lane == null && source.audience == null))
  if (other.length !== 1) return inputs
  const post = other[0].source
  if (post?.kind !== 'bot' || post.role !== 'post' || post.form !== 'relay' || post.ledgerPost !== true ||
      post.roomId !== room.id || !post.senderSessionId || !Array.isArray(room.members) || !room.members.includes(post.senderSessionId) ||
      post.lane != null || post.audience != null || post.logged != null || post.work != null ||
      post.failed != null || post.resumed === true || post.stopped === true || post.done === true) return inputs
  return inputs.map(item => item === other[0] ? { ...item, source: { ...post, roomId: sessionId } } : item)
}

export function ToolCell({ node, sessionId, useRoster, useUi, useWork, useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer, useTurnSteps, useTurnTools, useTurnTrigger, useTurnContext, useTurnUser, useTurnSteering, useTurnQuestionReply, actions }) {
  const root = node.data.root
  const turn = node.location?.turn?.turn ?? root.turn
  const allCalls = callTree(root)
  const hasCardTool = allCalls.some(call => CARDS.has(toolName(call)) || isComputerCall(toolName(call)))
  const roster = useChatRoster(useRoster, sessionId, { turn, includeCards: hasCardTool })
  const heldCards = useHeldCards?.(state => state[sessionId])
  // Keep both subscriptions stable while the roster loads.
  const rawTurnSteps = historySteps(useTurnSteps?.(String(turn)) ?? [], node.location?.turn)
  const rawTurnTools = useTurnTools?.(String(turn))
  const inputs = patrolInputs(turn, useTurnTrigger, useTurnContext?.(String(turn)) ?? [], useTurnUser, useTurnSteering, useTurnQuestionReply)
  const hasAudienceSources = typeof useTurnTrigger === 'function'
  const ownBotChat = isBotOwnChat(roster, sessionId)
  const patrolQuiet = hasAudienceSources && privatePatrol(roster, sessionId, inputs, patrolSeq(root)) && contentSourceAudience(sessionId, inputs, turn, patrolSeq(root), actions) === 'quiet'
  const patrol = !ownBotChat && patrolQuiet
  const isNonUserOwnTurn = ownBotChat && (
    patrolQuiet
    || (hasAudienceSources && privateSourceContent(roster, sessionId, inputs, turn, patrolSeq(root), actions))
    || isHiddenTurn(roster, sessionId, turn)
  )
  const hidden = ownBotChat
    ? false
    : (patrol || (hasAudienceSources && privateSourceContent(roster, sessionId, roomLedgerInputs(roster, sessionId, inputs, allCalls), turn, patrolSeq(root), actions)) || isHiddenTurn(roster, sessionId, turn))
  const reports = userReports(allCalls)
  const findBot = nameOrId => roster.byId[nameOrId] ?? roster.bots.find(bot => bot.name.toLowerCase() === String(nameOrId ?? '').toLowerCase())
  const closed = roster.closedCards?.[sessionId]
  // Hidden non-own-chat turns keep their own calls out of the chat, except settled cards;
  // in a Bot's own private chat every turn's calls render by default.
  const calls = hidden
    ? (patrol
        ? allCalls.filter(call => CARDS.has(toolName(call)))
        : allCalls.filter(call => (toolName(call) === 'ask_user' || toolName(call) === 'show_view') && call.callId && closed?.[call.callId] !== undefined))
    : allCalls
  const steps = ownBotChat ? (rawTurnSteps ?? EMPTY_TURN_STEPS) : EMPTY_TURN_STEPS
  const facts = indexSteps(steps)
  const drawn = calls.filter(call => DRAWN.has(toolName(call)) || isComputerCall(toolName(call)))
  const turnStillOpen = node.location?.turn?.status !== undefined
    ? node.location.turn.status !== 'closed'
    : facts.running
  const turnEndReason = node.location?.turn?.endReason ?? node.location?.turn?.reason
  const turnFailed = ['error', 'aborted', 'cancelled', 'canceled', 'blocked'].includes(turnEndReason?.kind)
    || facts.failed
  const turnClosed = !turnStillOpen
  const coalescedMap = getCoalescedTurnStepItems({ steps, tools: rawTurnTools, ownBotChat, isNonUserOwnTurn, inputs, roster, sessionId, turnClosed, turnFailed })
  const toolFallbackIdx = root?.callId != null || root?.callSeq != null || root?.seq != null
    ? 0
    : (Array.isArray(rawTurnTools)
        ? Math.max(0, rawTurnTools.findIndex(item => (item?.root ?? item?.data?.root ?? item) === root))
        : 0)
  const coalescedEntry = coalescedMap === null
    ? null
    : coalescedMap.get(toolRootKey(root, toolFallbackIdx))
  let stepLines
  const stepNotes = coalescedEntry?.notes ?? []
  if (coalescedEntry) {
    stepLines = coalescedEntry.lines.map((line, index) => ({ key: `${root.callId ?? 'run'}:${index}`, line }))
  } else if (ownBotChat) {
    // 工具列表仍在加载时，各行也要共享同一回合的活动判定。
    const hasCliStepActivity = facts.hasActivity ??= steps.some(step => stepActivity(step).length > 0)
    stepLines = calls
      .filter(call => !DRAWN.has(toolName(call)) && !isComputerCall(toolName(call)))
      .filter(call => !(hasCliStepActivity && /^(?:dsbot-|mcp-)/.test(String(call.callId ?? ''))))
      .map(call => ({ key: call.callId ?? toolName(call), line: toolStepActivityLine(call) }))
      .filter(entry => Boolean(entry.line))
  } else {
    stepLines = []
  }
  // The newest call still running names the work, so a program reads as the tool it is in.
  const running = root.kind === 'tool-result' ? undefined : calls.findLast(call => call.kind !== 'tool-result')
  const note = running ? toolActivity(toolName(running), toolArgs(running).text, findBot, roster.byId[sessionId]) : null
  // A running tool shows only as the activity row's phrase.
  useLiveNote(actions, sessionId, `tool:${root.callId ?? node.key}`, note)
  const toolFlowRef = useRef(null)
  const cardCallIds = drawn.filter(call => (CARDS.has(toolName(call)) || isComputerCall(toolName(call))) && call.callId).map(call => call.callId)
  // If later colleague/background turns have already started after this turn, pin pending question cards
  // to QuestionDock above the composer so incoming colleague traffic can never push or fold the user's card away!
  const turnMovedOffBottom = useRoster(value => (
    cardCallIds.length > 0
    && node.location?.turn?.status === 'closed'
    && Boolean(value?.work?.turns?.[sessionId] && Number.isInteger(turn) && Number(value.work.turns[sessionId]?.turn) > turn)
  ))
  const inlineSuppressed = useShownCards(actions, sessionId, cardCallIds, toolFlowRef, turnMovedOffBottom)
  useLayoutEffect(() => {
    if (!ownBotChat) return undefined
    const flow = resolveRootChatFlow(toolFlowRef.current)
    if (!flow) return undefined
    ensureOwnChatStepObserver(flow)
    scheduleOwnChatStepFolds(flow)
    return undefined
  }, [ownBotChat, stepLines.length, stepNotes.length, drawn.length, reports.length])
  useLayoutEffect(() => {
    if (!ownBotChat) return undefined
    const el = toolFlowRef.current
    const flow = resolveRootChatFlow(el)
    return () => { if (flow) scheduleOwnChatStepFolds(flow) }
  }, [ownBotChat])
  if (drawn.length === 0 && stepLines.length === 0 && stepNotes.length === 0 && reports.length === 0) return h(CellEmpty)
  const selfId = roster.byId[sessionId]?.id ?? sessionId
  const env = { sessionId, roster, useRoster, actions, useUi, useWork, findBot, heldCards, inlineSuppressed, hooks: { useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer } }
  return h(Fragment, null,
    ownBotChat ? h('span', { ref: toolFlowRef, 'data-own-chat-step-anchor': '', 'data-bt-empty': true, hidden: true }) : null,
    reportBubbles(reports, sessionId, roster, actions, useUi),
    (stepLines.length > 0 || stepNotes.length > 0) ? h(StepActivityFold, {
      lines: stepLines.map(entry => entry.line),
      notes: stepNotes,
      defaultOpen: stepsExpanded(roster.prefs),
      viewKey: `${sessionId}:tool:${root.callId ?? node.key ?? ''}`,
      roster,
      selfId,
      sessionId,
      actions,
    }) : null,
    drawn.map((call, index) => h(Fragment, { key: call.callId ?? index }, renderCall(call, env))))
}
