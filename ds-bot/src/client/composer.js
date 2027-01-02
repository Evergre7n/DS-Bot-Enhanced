import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChatsIcon, ClockIcon, FolderIcon, GoalIcon, MicIcon, PaperclipIcon, PeopleIcon, PlusIcon, WaveIcon } from './icons.js'
import { canSetGoal } from './goal.js'
import { BotMark } from './mark.js'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from './motion.js'
import { t } from './i18n.js'
import { insertComposerNewline, sendsOnEnter } from './enter-key.js'
import { enterSteers, steerable } from './enter-steer.js'
import { chatOfSession, isCurrentInput, isDraftLocked, keepDraft, takeDraft } from './draft-keep.js'
import { onDeckDeparture, queryActiveDeck, whenDeckActive } from './ram-deck.js'

// -------------------------------------------------------------------------
// Composer: dictation mic and the voice-chat button. The shell's send
// button stays the submit path; CSS swaps it with the voice button while the draft is
// empty (the send button is disabled then).

export const speechApi = () => window.SpeechRecognition ?? window.webkitSpeechRecognition
const keepComposerFocus = event => event.preventDefault()

export function useDictation(onText, sessionId) {
  const [listening, setListening] = useState(false)
  const [note, setNote] = useState('')
  const recognition = useRef(null)
  const latest = useRef(null)
  latest.current = { onText, sessionId }
  // 切走或关闭时先撤销回调归属。手动停止听写仍允许浏览器交付最后一句。
  const cancel = () => {
    const engine = recognition.current
    if (!engine) return
    recognition.current = null
    setListening(false)
    try { engine.abort() } catch {
      try { engine.stop() } catch { /* 回调已撤销 */ }
    }
  }
  useEffect(() => () => cancel(), [sessionId])
  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(''), 2600)
    return () => clearTimeout(timer)
  }, [note])
  const start = ({ continuous = true, onEnd, onError } = {}) => {
    if (recognition.current || !isCurrentInput(sessionId)) return false
    const Api = speechApi()
    if (!Api) { setNote(t('Dictation is not available in this browser')); return false }
    const engine = new Api()
    engine.lang = navigator.language || 'zh-CN'
    engine.interimResults = true
    engine.continuous = continuous
    const current = () => recognition.current === engine && latest.current.sessionId === sessionId
    engine.onresult = (event) => {
      let interim = ''
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        if (!current() || !isCurrentInput(sessionId)) return
        const result = event.results[index]
        const text = result[0]?.transcript ?? ''
        if (result.isFinal) { if (text.trim()) latest.current.onText(text, true) } else interim += text
      }
      if (interim && current()) latest.current.onText(interim, false)
    }
    engine.onerror = (event) => {
      if (!current() || event.error === 'aborted' || event.error === 'no-speech') return
      setNote(event.error === 'not-allowed' || event.error === 'service-not-allowed' ? t('Microphone access is blocked') : t("Couldn't hear that"))
      onError?.(event.error)
    }
    engine.onend = () => {
      if (!current()) return
      recognition.current = null
      setListening(false)
      onEnd?.()
    }
    recognition.current = engine
    try { engine.start() } catch {
      if (current()) recognition.current = null
      setNote(t("Couldn't start dictation"))
      return false
    }
    if (!current()) return false
    setListening(true)
    return true
  }
  const stop = () => recognition.current?.stop()
  return { listening, note, start, stop, cancel }
}

export function ComposerVoice({ sessionId, inputActions, actions, useUi, useRoster }) {
  const enterToSend = useRoster(state => sendsOnEnter(state.prefs))
  const composerRoot = useRef(null)
  useEffect(() => {
    const root = composerRoot.current?.closest('[data-composer-card]')
    if (enterToSend || !inputActions || !root) return undefined
    const onKey = event => insertComposerNewline(event, inputActions)
    root.addEventListener('keydown', onKey, true)
    return () => root.removeEventListener('keydown', onKey, true)
  }, [enterToSend, inputActions])
  const dictation = useDictation((text, final) => {
    if (final && inputActions) inputActions.insertText(text, inputActions.captureInsertion())
  }, sessionId)
  useEffect(() => onDeckDeparture(() => { if (!isCurrentInput(sessionId)) dictation.cancel() }), [sessionId])
  // Reply from a message's hover toolbar quotes it into this composer.
  const quote = useUi(state => (state.quote?.sessionId === sessionId ? state.quote : null))
  useEffect(() => {
    if (!quote || !inputActions) return
    return whenDeckActive(composerRoot.current, () => {
      actions.clearQuote(quote.token)
      const excerpt = quote.text.replace(/\s+/g, ' ').trim()
      const line = `> ${excerpt.length > 200 ? `${excerpt.slice(0, 200)}…` : excerpt}\n\n`
      inputActions.insertText(line, inputActions.captureInsertion())
      const box = composerRoot.current?.closest('[data-composer-card]')?.querySelector('[role=textbox][contenteditable=true]')
        ?? queryActiveDeck('[class*="_centerCol"] [role=textbox][contenteditable=true]')
        ?? queryActiveDeck('[role=textbox][contenteditable=true]')
      if (box instanceof HTMLElement) {
        box.focus({ preventScroll: true })
        const selection = window.getSelection()
        selection?.selectAllChildren(box)
        selection?.collapseToEnd()
      }
    })
  }, [quote?.token])
  if (sessionId === undefined) return null
  // With the Voice Input plugin on, its own microphone sits in this composer.
  const pluginMic = actions.speech() !== undefined
  return h(Fragment, null,
    pluginMic ? null : h('button', {
      type: 'button', className: 'bt-mic', 'aria-label': dictation.listening ? t('Stop dictation') : t('Dictate'),
      'aria-pressed': dictation.listening, title: dictation.listening ? t('Stop dictation') : t('Dictate'),
      onMouseDown: keepComposerFocus, onClick: () => (dictation.listening ? dictation.stop() : dictation.start()),
    }, h(MicIcon)),
    h('button', {
      ref: composerRoot, type: 'button', className: 'bt-voice', 'aria-label': t('Start voice chat'), title: t('Voice chat'),
      onMouseDown: keepComposerFocus, onClick: () => actions.openVoice(sessionId),
    }, h(WaveIcon, { size: 18 })),
    dictation.note ? h('span', { className: 'bt-mic-note', role: 'status' }, dictation.note) : null)
}

// Character marks for the "@" menu rows. Each Bot keeps one component, so the menu
// does not remount its mark on every keystroke.
export function menuIcons(roster) {
  const marks = new Map()
  return (row) => {
    if (!row.bot) return PeopleIcon
    const id = row.bot.id
    if (!marks.has(id)) marks.set(id, ({ size = 14 }) => h(BotMark, { bot: roster.getSnapshot().byId[id] ?? row.bot, size }))
    return marks.get(id)
  }
}

// The composer's "+" in a Bot's chat or a group chat: add files, reference another
// chat, or set a scheduled task for this chat. It stands in for the shell's command
// menu, whose plan, permission, model and compact rows reach past what DS Bot keeps
// for its Bots; "/" still opens that menu. Files go through the shell's own file
// input beside it.
export function ComposerPlus({ sessionId, inputActions, useInput, useRoster, useWork, actions }) {
  const roster = useRoster(value => value)
  const [peerIntentSnapshot, setPeerIntentSnapshot] = useState(() => ({ sessionId, value: actions.peerReplySelection?.(sessionId) }))
  const peerIntent = peerIntentSnapshot.sessionId === sessionId ? peerIntentSnapshot.value : actions.peerReplySelection?.(sessionId)
  useEffect(() => {
    if (!roster.byId?.[sessionId] || roster.roomsById?.[sessionId] || typeof actions.enablePeerReplySelection !== 'function') return undefined
    actions.enablePeerReplySelection(sessionId)
    const refresh = () => setPeerIntentSnapshot({ sessionId, value: actions.peerReplySelection?.(sessionId) })
    refresh()
    return actions.observePeerReplySelection?.(sessionId, refresh)
  }, [sessionId, actions, Boolean(roster.byId?.[sessionId]), Boolean(roster.roomsById?.[sessionId])])
  const peerReplyLabel = peerIntent?.replyTo === 'user'
    ? t('Direct reply allowed: {name}', { name: roster.bots.find(bot => bot.id === peerIntent.recipients?.[0])?.name ?? peerIntent.recipients?.[0] })
    : t('Colleagues reply privately')
  const switching = useWork?.((work) => {
    const bot = roster.byId?.[sessionId]
    const room = roster.roomsById?.[sessionId]
    const entry = bot ? work.bots?.[bot.id] : room ? work.rooms?.[room.id]?.find(item => item.self === true) : undefined
    return entry?.switching === true && entry.roomId === undefined
  }) === true
  const switchingNow = useRef(switching)
  switchingNow.current = switching
  const [open, setOpen] = useState(null)
  const [shown, leaving] = useLinger(open, 120)
  const button = useRef(null)
  const menu = useRef(null)
  const tick = useViewport()
  // The selector runs on every input change, so inputNow stays live for the key
  // handler while `ready` re-renders only when steerability flips.
  const inputNow = useRef(undefined)
  const ready = useInput?.((state) => { inputNow.current = state; return steerable(state) }) === true
  const heldCount = useInput?.(state => state.heldFileCount) ?? 0
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => { if (![button.current, menu.current].some(node => node?.contains(event.target))) setOpen(null) }
    const onKey = (event) => {
      if (stepMenuFocus(menu.current, event, button.current)) return
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(null) }
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown, true); window.removeEventListener('keydown', onKey, true) }
  }, [open])
  // No deps: the "+" can mount after this effect first ran, and the card swap on a
  // session switch must pick the placeholder up again.
  useEffect(() => {
    const card = button.current?.closest('[data-composer-card]')
    if (!ready || card === null || card === undefined) return undefined
    card.style.setProperty('--bt-placeholder', JSON.stringify(t(switching ? 'Messages queued; they will continue after switching' : 'Press Enter to steer queued messages')))
    return () => card.style.removeProperty('--bt-placeholder')
  })
  useEffect(() => {
    let steering = false
    const onKey = (event) => {
      if (steering || event.defaultPrevented || open) return
      const target = event.target
      if (typeof target?.closest !== 'function') return
      const card = button.current?.closest('[data-composer-card]')
      if (card === null || card === undefined || target.closest('[data-composer-card]') !== card) return
      if (target.closest('[contenteditable=true]') === null) return
      if (target.closest('[data-composer-composing]')) return
      if (target.ownerDocument?.querySelector('[role="listbox"]')) return
      if (!enterSteers(event, inputNow.current)) return
      event.preventDefault()
      event.stopPropagation()
      if (switchingNow.current) return
      steering = true
      void Promise.resolve(actions.steerQueued(sessionId)).finally(() => { steering = false })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, sessionId])
  // Hooks stay above the early return below: the roster may not know the Bot yet, and a
  // render that skips a hook breaks the composer's slot when the roster arrives.
  // Anchored to the "+" each render: the visible viewport can move (on-screen
  // keyboard) while the menu is open.
  const place = useMemo(() => {
    if (!shown || !button.current) return null
    const rect = button.current.getBoundingClientRect()
    return {
      left: rect.left, bottom: viewBottom() - rect.top + 8,
      maxHeight: Math.max(0, rect.top - (window.visualViewport?.offsetTop ?? 0) - 20),
      maxWidth: Math.max(180, window.innerWidth - rect.left - 12),
    }
  }, [shown, open, tick])
  const target = roster.byId?.[sessionId]?.id ?? roster.roomsById?.[sessionId]?.id
  if (sessionId === undefined || target === undefined) return null
  const fileInput = () => button.current?.closest('[data-composer-card]')?.querySelector('input[type=file]')
  const toggle = () => {
    if (open) { setOpen(null); return }
    // Files go through the composer's own file input; a composer without one takes none.
    setOpen({ files: Boolean(fileInput()) })
  }
  const attach = () => {
    setOpen(null)
    fileInput()?.click()
  }
  const schedule = () => {
    setOpen(null)
    actions.openSettings('schedules', target)
  }
  // The chats open in the shell's "@" menu at the caret, so the pick lands where the
  // user was typing.
  const reference = () => {
    setOpen(null)
    actions.referenceChat(sessionId, inputActions?.captureInsertion?.())
  }
  const canReference = typeof inputActions?.captureInsertion === 'function' && actions.canReferenceChat()
  const room = roster.roomsById?.[sessionId]
  const canPeerReply = !room && typeof actions.setPeerReplySelection === 'function'
  const goal = () => {
    setOpen(null)
    actions.composeGoal(room.id)
  }
  return h(Fragment, null,
    h('button', {
      ref: button, type: 'button', className: 'bt-plus', 'aria-label': t('Add'),
      title: canPeerReply ? peerReplyLabel : t('Add'),
      'aria-haspopup': 'menu', 'aria-expanded': Boolean(open), onMouseDown: keepComposerFocus, onClick: toggle,
    }, h(PlusIcon)),
    canPeerReply ? h('button', { type: 'button', className: 'bt-peer-reply-intent', title: peerReplyLabel, onClick: toggle, 'aria-label': t('Colleague reply audience for this message') }, peerReplyLabel) : null,
    shown ? createPortal(h('div', {
      ref: menu, className: 'bt-menu bt-menu-up bt-plus-menu', role: 'menu', 'aria-label': t('Add'),
      style: place ?? {}, 'data-leaving': leaving || undefined,
    },
    canPeerReply ? h('div', { role: 'group', 'aria-label': t('Colleague reply audience for this message') },
      h('span', { className: 'bt-menu-label' }, t('Colleague replies for this message')),
      ...[['me', t('Reply privately to Bot'), null], ...roster.bots.filter(bot => bot.id !== target).map(bot => ['user', t('Allow {name} to reply to me directly', { name: bot.name }), bot.id])].map(([replyTo, label, recipient]) => h('button', {
        key: recipient ?? 'me',
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': peerIntent?.replyTo === replyTo && (replyTo === 'me' || peerIntent.recipients?.[0] === recipient),
        onClick: () => {
          actions.setPeerReplySelection(sessionId, replyTo === 'me' ? { version: 1, replyTo } : { version: 1, replyTo, recipients: [recipient] })
          setOpen(null)
        },
      }, label))) : null,
    shown.files ? h('button', { type: 'button', role: 'menuitem', onClick: attach }, h(PaperclipIcon), h('span', { className: 'bt-menu-label' }, t('Add files'))) : null,
    heldCount > 0 && typeof inputActions?.reviewHeldFiles === 'function'
      ? h('button', { type:'button', role:'menuitem', 'data-bt-held-entry':true, 'aria-haspopup':'dialog', onClick:() => {
        setOpen(null)
        inputActions.reviewHeldFiles(sessionId,button.current)
      } }, h(FolderIcon), h('span',{className:'bt-menu-label'},'暂存附件'), h('span',{className:'bt-menu-hint'},heldCount))
      : null,
    canReference ? h('button', { type: 'button', role: 'menuitem', onMouseDown: keepComposerFocus, onClick: reference }, h(ChatsIcon), h('span', { className: 'bt-menu-label' }, t('Reference a chat'))) : null,
    canSetGoal(room, roster) ? h('button', { type: 'button', role: 'menuitem', onClick: goal }, h(GoalIcon), h('span', { className: 'bt-menu-label' }, t('Set a goal'))) : null,
    h('button', { type: 'button', role: 'menuitem', onClick: schedule }, h(ClockIcon), h('span', { className: 'bt-menu-label' }, t('Scheduled task')))), document.body) : null)
}

const NO_IDS = []

// An unsent draft stays with its chat (draft-keep.js). Sits in the composer of every Bot
// and group Session and renders nothing.
export function DraftKeeper({ sessionId, inputActions, useInput, useRoster, actions }) {
  const chatId = useRoster(roster => chatOfSession(roster, sessionId)?.id)
  const current = useRoster(roster => chatOfSession(roster, sessionId)?.part === sessionId)
  const draft = useInput?.(state => state.draft) ?? ''
  const ids = useInput?.(state => state.attachmentIds) ?? NO_IDS
  const frozen = useInput?.(isDraftLocked) === true
  const restoring = useInput?.(state => state.nativeRestorePending) === true
  const inputBusy = frozen || draft.length > 0 || ids.length > 0
  useEffect(() => {
    const deck = globalThis.__DS_BOT_RAM_DECK__
    deck?.keepInput?.(sessionId, inputBusy)
    return () => deck?.keepInput?.(sessionId, false)
  }, [sessionId, inputBusy])
  const restored = useRef('')
  // What was just put back and has not reached the input state yet.
  const pending = useRef({ text: false, files: false })
  // Take back first, so the empty box of a composer that just opened is not kept over
  // the draft it is about to get. While a send is in flight the shell refuses edits, so
  // wait for the submit plane to settle and leave the kept draft untouched.
  useEffect(() => {
    if (!current || frozen || inputActions === undefined) return
    const key = `${chatId}:${sessionId}`
    if (restored.current === key) return
    const back = takeDraft({ chatId, part: sessionId, text: draft, attached: ids.length })
    let added = []
    let attached = false
    let restoredText = false
    let restoredFiles = false
    let ok = true
    try {
      if (back.text !== '') {
        inputActions.setDraft(back.text)
        restoredText = true
      }
      if (back.files.length > 0) {
        added = actions.restoreDraftFiles(sessionId, back.files.map(item => item.file))
        if (added.length > 0 && inputActions.addAttachments(added) !== false) {
          attached = true
          restoredFiles = true
          actions.reopenPastes(back.from, sessionId)
        } else {
          if (added.length > 0) actions.releaseDraftFiles?.(added)
          ok = false
        }
      }
    } catch (error) {
      if (added.length > 0 && !attached) actions.releaseDraftFiles?.(added)
      ok = false
      console.warn('[ds-bot] could not put the draft back', error)
    }
    // A restore that failed outside a send is not tried again on every later send: the
    // draft is kept from what the box holds now, and the user hears the files are gone.
    pending.current = { text: restoredText, files: restoredFiles }
    restored.current = key
    if (!ok && back.files.length > 0) actions.notice?.(t('The files attached to this draft could not be put back.'))
  }, [current, frozen, chatId, sessionId, inputActions])
  useEffect(() => {
    if (!current || restoring || restored.current !== `${chatId}:${sessionId}`) return
    // A draft on its way out is no longer kept: should the composer close before the
    // Host takes it, the sent images must not come back as a draft. A send that fails
    // returns to the plain phase with its draft, which is then kept again.
    if (frozen) {
      keepDraft({ chatId, part: sessionId, text: '', files: [] })
      return
    }
    // What was put back lands in the input state a render later; keeping the empty box
    // in between would drop it.
    if (pending.current.text && draft === '') return
    if (pending.current.files && ids.length === 0) return
    pending.current = { text: false, files: false }
    keepDraft({ chatId, part: sessionId, text: draft, files: actions.draftFiles(ids) })
  }, [current, frozen, restoring, chatId, sessionId, draft, ids])
  return null
}
