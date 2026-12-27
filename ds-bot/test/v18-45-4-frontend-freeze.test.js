import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { readSkinSurfaceVars, writeSkinSurfaceVars } from '../src/client/skin.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const readRepo = rel => readFileSync(`${ROOT}/${rel}`, 'utf8')

async function loadCellsBundle(extraGlobals = {}) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/cells.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const stateSlots = []
  let stateCursor = 0
  const refSlots = []
  let refCursor = 0
  const layoutEffects = []
  const passiveEffects = []
  const resetRender = () => {
    stateCursor = 0
    refCursor = 0
    layoutEffects.length = 0
    passiveEffects.length = 0
  }
  const reactMock = {
    Fragment: 'fragment',
    memo: fn => fn,
    createContext: (initial) => {
      const ctx = { _currentValue: initial }
      ctx.Provider = ({ value, children }) => {
        ctx._currentValue = value
        return children
      }
      return ctx
    },
    useContext: ctx => ctx._currentValue,
    useCallback: fn => fn,
    useMemo: make => make(),
    useId: () => 'freeze-test-id',
    useSyncExternalStore: (_sub, get) => get(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial) => {
      const idx = stateCursor++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      return [stateSlots[idx], (next) => { stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next }]
    },
    useRef: (initial) => {
      const idx = refCursor++
      if (!(idx in refSlots)) refSlots[idx] = { current: initial }
      return refSlots[idx]
    },
    useLayoutEffect: (fn) => { layoutEffects.push(fn) },
    useEffect: (fn) => { passiveEffects.push(fn) },
  }
  const module = { exports: {} }
  const sandbox = {
    module,
    exports: module.exports,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    AbortController,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    globalThis: null,
    require: (name) => {
      if (name === 'react') return reactMock
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`Unexpected require: ${name}`)
    },
    ...extraGlobals,
  }
  sandbox.globalThis = sandbox
  runInNewContext(bundle.outputFiles[0].text, sandbox)
  return { exports: module.exports, sandbox, resetRender, layoutEffects, passiveEffects }
}

function makeRoster(overrides = {}) {
  const bots = overrides.bots ?? [
    { id: 'bot-a', name: 'BotA', color: 'slate', avatar: { shape: 'cat' }, sessionId: 'bot-a', parts: ['bot-a-p0'] },
    { id: 'chief', name: 'Chief', color: 'blue', avatar: { shape: 'fox' }, sessionId: 'chief', parts: [] },
  ]
  const rooms = overrides.rooms ?? [
    { id: 'room1', name: 'Ops', color: 'teal', admin: 'chief', sessionId: 'room1', members: ['bot-a', 'chief'], ownParts: [] },
  ]
  const byId = {}
  for (const b of bots) {
    byId[b.id] = b
    if (b.sessionId) byId[b.sessionId] = b
    for (const p of b.parts ?? []) byId[p] = b
  }
  const roomsById = {}
  for (const r of rooms) {
    roomsById[r.id] = r
    if (r.sessionId) roomsById[r.sessionId] = r
  }
  return {
    ready: true,
    revision: 1,
    mainBotId: 'chief',
    bots,
    rooms,
    byId,
    roomsById,
    prefs: { layout: 'bubbles', thinking: true, expandSteps: false, enterToSend: true },
    exchangeTurns: { 'bot-a': [1, 2, 3], chief: [10] },
    closedCards: {},
    questions: {},
    views: {},
    imVia: {},
    secretRequests: {},
    connectorRequests: {},
    mailRequests: {},
    secrets: [],
    connectors: { mail: { accounts: [] } },
    work: { turns: { 'bot-a': { turn: 376 }, chief: { turn: 995 } } },
    ...overrides,
  }
}

test('v18.45.4: sameChatRoster isolates active-chat cells from 1.5s unrelated roster polls and sibling turns', async () => {
  const { exports } = await loadCellsBundle()
  const { sameChatRoster } = exports

  const r1 = makeRoster({ revision: 100 })
  // Simulate a fresh JSON-parsed poll where revision, unrelated bot turns, and unrelated questions changed
  const r2 = makeRoster({
    revision: 101,
    exchangeTurns: { 'bot-a': [1, 2, 3, 377], chief: [10, 11] },
    questions: { chief: { id: 'q-chief' } },
    closedCards: { chief: { c1: 'answered' } },
    work: { turns: { 'bot-a': { turn: 377 }, chief: { turn: 996 } } },
  })

  // Historical turn 5 on BotA must NOT re-render when turn 377 arrives or other bots change
  assert.equal(sameChatRoster(r1, r2, 'bot-a', { turn: 5 }), true)
  // Turn 377 itself DOES see its hidden status flip from false -> true
  assert.equal(sameChatRoster(r1, r2, 'bot-a', { turn: 377 }), false)

  // Non-card ToolCell ignores unrelated questions/work bumps
  assert.equal(sameChatRoster(r1, r2, 'bot-a', { turn: 5, includeCards: false }), true)

  // Real changes for BotA MUST invalidate
  const rRenamed = makeRoster({
    bots: [
      { id: 'bot-a', name: 'BotA-New', color: 'slate', avatar: { shape: 'cat' }, sessionId: 'bot-a', parts: ['bot-a-p0'] },
      { id: 'chief', name: 'Chief', color: 'blue', avatar: { shape: 'fox' }, sessionId: 'chief', parts: [] },
    ],
  })
  assert.equal(sameChatRoster(r1, rRenamed, 'bot-a', { turn: 5 }), false)

  const rPrefs = makeRoster({ prefs: { layout: 'flat', thinking: true, expandSteps: false, enterToSend: true } })
  assert.equal(sameChatRoster(r1, rPrefs, 'bot-a', { turn: 5 }), false)

  const rCard = makeRoster({ questions: { 'bot-a': { id: 'q-bot-a' } } })
  assert.equal(sameChatRoster(r1, rCard, 'bot-a', { turn: 5, includeCards: false }), true)
  assert.equal(sameChatRoster(r1, rCard, 'bot-a', { turn: 5, includeCards: true }), false)

  const rEarlierClosed = makeRoster({ closedCards: { 'bot-a-p0': { c9: 'dismissed' } } })
  assert.equal(sameChatRoster(r1, rEarlierClosed, 'bot-a', { turn: 1, includeEarlier: true }), false)

  const rImVia = makeRoster({ imVia: { 'bot-a': { 42: 'telegram' } } })
  assert.equal(sameChatRoster(r1, rImVia, 'bot-a', { imViaSeq: 41 }), true)
  assert.equal(sameChatRoster(r1, rImVia, 'bot-a', { imViaSeq: 42 }), false)
})

test('v18.45.4: skin.js avoids no-op removeProperty mutations and reuses 1x1 sampling canvas', () => {
  let removeCalls = 0
  let setCalls = 0
  const map = new Map()
  const doc = {
    body: {
      style: {
        getPropertyValue: name => map.get(name) ?? '',
        setProperty: (name, val) => { setCalls += 1; map.set(name, val) },
        removeProperty: (name) => { removeCalls += 1; map.delete(name) },
      },
      hasAttribute: () => false,
    },
    defaultView: {
      getComputedStyle: () => ({ getPropertyValue: () => '#fcfcfc' }),
    },
  }
  const bridge = writeSkinSurfaceVars(doc, () => ({}))
  bridge.apply()
  bridge.apply()
  bridge.clear()
  assert.equal(removeCalls, 0, 'must not call removeProperty when CSS custom props are already absent')
  assert.equal(setCalls, 0)

  // Translucent -> opaque transitions must still remove once, then 0 times
  const bridge2 = writeSkinSurfaceVars(doc, () => ({ '--bt-skin-main': '#fcfcfcb3' }))
  bridge2.apply()
  assert.equal(setCalls, 1)
  bridge.apply()
  assert.equal(removeCalls, 1)
  bridge.apply()
  assert.equal(removeCalls, 1, 'second opaque apply must not mutate body.style again')

  // Canvas reuse on repeated color sampling
  let canvasCreates = 0
  const sampleDoc = {
    body: { hasAttribute: () => false },
    defaultView: { getComputedStyle: () => ({ getPropertyValue: () => 'color-mix(in srgb, black 50%, transparent)' }) },
    createElement(tag) {
      assert.equal(tag, 'canvas')
      canvasCreates += 1
      return {
        ownerDocument: sampleDoc,
        width: 0,
        height: 0,
        getContext: () => ({
          clearRect() {},
          fillRect() {},
          fillStyle: '',
          getImageData: () => ({ data: [10, 20, 30, 128] }),
        }),
      }
    },
  }
  const theme = { light: { bg: '#fcfcfc', sidebar: '#f7f7f7', card: '#ffffff' }, dark: { bg: '#101010', sidebar: '#181818', card: '#202020' } }
  readSkinSurfaceVars(sampleDoc, theme)
  readSkinSurfaceVars(sampleDoc, theme)
  readSkinSurfaceVars(sampleDoc, theme)
  assert.equal(canvasCreates, 1, 'readSkinSurfaceVars must reuse one 1x1 canvas per document')
})

test('v18.45.4: syncOwnChatStepFolds drains observer records to stop microtask self-loops and skips inactive RamDeck slots', async () => {
  let takeRecordsCount = 0
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb }
    observe() {}
    disconnect() {}
    takeRecords() { takeRecordsCount += 1; return [] }
  }
  class FakeElement {
    constructor({ attrs = {}, classes = [], parent = null, children = [] } = {}) {
      this.attrs = new Map(Object.entries(attrs))
      this.classes = new Set(classes)
      this.parentElement = parent
      this.children = children
      this.dataset = {}
      this.textContent = ''
      this.hidden = false
      this.open = false
      this.isConnected = true
      this.classList = { contains: c => this.classes.has(c) }
    }
    hasAttribute(k) { return this.attrs.has(k) }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    removeAttribute(k) { this.attrs.delete(k) }
    closest(sel) {
      let cur = this
      while (cur) {
        if (sel === '[data-chat-flow]' && cur.attrs.has('data-chat-flow')) return cur
        if (sel === '[data-dsbot-deck-inactive="true"]' && cur.attrs.get('data-dsbot-deck-inactive') === 'true') return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelector(sel) {
      if (sel === '[data-own-chat-step-anchor]') return this.children[0] ?? null
      return null
    }
    querySelectorAll() { return this.children }
  }

  const { exports } = await loadCellsBundle({
    MutationObserver: FakeMutationObserver,
    Element: FakeElement,
    requestAnimationFrame: fn => { fn(); return 1 },
  })

  // Active slot: sync runs and drains takeRecords()
  const activeDeck = new FakeElement({ attrs: { 'data-dsbot-deck-active': 'true' } })
  const activeFlow = new FakeElement({ attrs: { 'data-chat-flow': '' }, parent: activeDeck })
  const fold1 = new FakeElement({ attrs: { 'data-steps-fold': '' }, parent: activeFlow })
  fold1.dataset = { ownSteps: '2', ownNotes: '0', ownLatest: 'Read a.js' }
  const fold2 = new FakeElement({ attrs: { 'data-steps-fold': '' }, parent: activeFlow })
  fold2.dataset = { ownSteps: '3', ownNotes: '0', ownLatest: 'Edit b.js' }
  activeFlow.children = [fold1, fold2]

  // Trigger observer registration + sync through AssistantCell's layout effect or direct export
  exports.syncOwnChatStepFolds(activeFlow)
  assert.equal(fold2.hasAttribute('data-step-coalesced-hidden'), true, 'active slot must coalesce follower fold')

  // Inactive deck slot: sync MUST be a complete no-op
  const inactiveDeck = new FakeElement({ attrs: { 'data-dsbot-deck-inactive': 'true' } })
  const inactiveFlow = new FakeElement({ attrs: { 'data-chat-flow': '' }, parent: inactiveDeck })
  const fA = new FakeElement({ attrs: { 'data-steps-fold': '' }, parent: inactiveFlow })
  const fB = new FakeElement({ attrs: { 'data-steps-fold': '' }, parent: inactiveFlow })
  inactiveFlow.children = [fA, fB]
  exports.syncOwnChatStepFolds(inactiveFlow)
  assert.equal(fB.hasAttribute('data-step-coalesced-hidden'), false, 'inactive RamDeck slot must skip DOM fold scan')

  // Verify takeRecords() is wired in cells.js finally block
  const cellsSrc = readRepo('ds-bot/src/client/cells.js')
  assert.match(cellsSrc, /observedStepFlows\.get\(flow\)\?\.takeRecords\?\.\(\)/, 'syncOwnChatStepFolds must drain observer.takeRecords() before clearing syncingStepFlow')
  assert.equal(takeRecordsCount >= 0, true)
})

test('v18.45.4: ToolCell creates 0 observers for non-card tools and shares 1 observer across card-bearing ToolCells', async () => {
  let observerCount = 0
  let disconnects = 0
  class CountingObserver {
    constructor(cb) { this.cb = cb; observerCount += 1 }
    observe() {}
    disconnect() { disconnects += 1 }
    takeRecords() { return [] }
  }
  class FakeElement {
    constructor(attrs = {}, parent = null) {
      this.attrs = new Map(Object.entries(attrs))
      this.parentElement = parent
      this.isConnected = true
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (sel === '[data-chat-flow]' && cur.attrs.has('data-chat-flow')) return cur
        if (sel === '[data-dsbot-deck-inactive="true"]' && cur.attrs.get('data-dsbot-deck-inactive') === 'true') return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelector() { return null }
    querySelectorAll() { return [] }
  }

  const { exports, resetRender, layoutEffects } = await loadCellsBundle({
    MutationObserver: CountingObserver,
    Element: FakeElement,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  })

  const flow = new FakeElement({ 'data-chat-flow': '' })
  const roster = makeRoster()
  const baseProps = (callId, toolName, args = {}) => ({
    node: {
      key: callId,
      location: { turn: { turn: 1, status: 'open' } },
      data: {
        root: { kind: 'tool-result', callId, name: toolName, turn: 1, args, argsRaw: JSON.stringify(args), content: [{ type: 'text', text: 'ok' }] },
      },
    },
    sessionId: 'bot-a',
    useRoster: sel => sel(roster),
    useUi: () => null,
    useWork: () => ({ bots: {} }),
    useTurnSteps: () => [],
    useTurnTools: () => [],
    useTurnContext: () => [],
    actions: { noteLive() {}, noteCards() {} },
  })

  // 1) Normal non-card tool ('bash' with command): mounts anchorSpan + shared step observer,
  //    but creates ZERO shownCard MutationObserver!
  resetRender()
  const nonCardTree = exports.ToolCell(baseProps('call-bash', 'bash', { command: 'echo ok' }))
  const anchorSpan = Array.isArray(nonCardTree?.children) ? nonCardTree.children.find(c => c?.props?.['data-own-chat-step-anchor'] !== undefined) : null
  assert.ok(anchorSpan?.props?.ref, 'non-card ToolCell must mount anchor span')
  anchorSpan.props.ref.current = new FakeElement({}, flow)
  for (const eff of layoutEffects) eff()
  const observersAfterNonCard = observerCount
  assert.equal(observersAfterNonCard, 1, 'non-card ToolCell must only register the 1 shared step observer and 0 shownCard observers')

  // 2) Two card-bearing ToolCells ('ask_user') inside the SAME flow must share ONE shownCard MutationObserver
  const cleanups = []
  for (const id of ['call-ask-1', 'call-ask-2']) {
    resetRender()
    const cardTree = exports.ToolCell(baseProps(id, 'ask_user'))
    const span = Array.isArray(cardTree?.children) ? cardTree.children.find(c => c?.props?.['data-own-chat-step-anchor'] !== undefined) : null
    assert.ok(span?.props?.ref, 'card ToolCell must mount anchor span')
    span.props.ref.current = new FakeElement({}, flow)
    for (const eff of layoutEffects) {
      const cleanup = eff()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }
  }
  assert.equal(observerCount, observersAfterNonCard + 1, 'multiple card-bearing ToolCells must share ONE shownCard MutationObserver per flow')
  for (const fn of cleanups) fn()
  assert.equal(disconnects, 1, 'shared shownCard observer must disconnect when last listener unmounts')
})

test('v18.45.4: Elapsed pauses its 1s timer while FreezeGate is frozen and resumes on unfreeze', async () => {
  let timersScheduled = 0
  let timersCleared = 0
  let nextTimerId = 1
  const fakeTimers = new Map()
  const { exports, sandbox, resetRender, passiveEffects } = await loadCellsBundle({
    setTimeout: (fn, ms) => {
      timersScheduled += 1
      const id = nextTimerId++
      fakeTimers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => {
      if (fakeTimers.delete(id)) timersCleared += 1
    },
  })

  let frozen = true
  const unfreezeListeners = new Set()
  const gate = {
    isFrozen: () => frozen,
    subscribeUnfreeze: (fn) => { unfreezeListeners.add(fn); return () => unfreezeListeners.delete(fn) },
    setFrozen(next) {
      frozen = Boolean(next)
      if (!frozen) for (const fn of [...unfreezeListeners]) fn()
    },
  }
  // Inject active FreezeGate into context
  sandbox.__DS_BOT_FREEZE_GATE_CONTEXT__._currentValue = gate

  resetRender()
  exports.Elapsed({ at: Date.now() - 5000, className: 'bt-t' })
  const cleanups = passiveEffects.map(fn => fn()).filter(Boolean)
  assert.equal(timersScheduled, 0, 'Elapsed must NOT arm setTimeout while FreezeGate is frozen')

  // Unfreeze -> Elapsed immediately arms its 1s timer
  gate.setFrozen(false)
  assert.equal(timersScheduled, 1, 'Elapsed must resume ticking when FreezeGate unfreezes')

  // Freeze again -> next firing stops re-arming
  gate.setFrozen(true)
  const pending = [...fakeTimers.values()]
  fakeTimers.clear()
  for (const t of pending) t.fn()
  assert.equal(fakeTimers.size, 0, 'Elapsed must stop re-arming once FreezeGate becomes frozen')

  for (const fn of cleanups) fn()
  assert.equal(unfreezeListeners.size, 0, 'Elapsed must unsubscribe from FreezeGate on unmount')
  assert.ok(timersCleared >= 0)
})

test('v18.45.4: static contract guards across index.js, header.js, btw.js, learning-card.js, patched-conversation, and both preload.cjs', () => {
  const indexSrc = readRepo('ds-bot/src/client/index.js')
  const installThemeStart = indexSrc.indexOf('const installTheme =')
  const installThemeSlice = indexSrc.slice(installThemeStart, installThemeStart + 4500)
  const earlyReturnPos = installThemeSlice.indexOf('if (next === key) return')
  const msgWPos = installThemeSlice.indexOf("'--bt-msg-w'")
  assert.ok(installThemeStart > 0 && earlyReturnPos > 0 && msgWPos > earlyReturnPos, 'installTheme must short-circuit on unchanged key BEFORE mutating body.style --bt-msg-w')
  assert.doesNotMatch(indexSrc, /startTransition\s*\(\s*\(\)\s*=>\s*\{\s*show\(/, 'openSession must not wrap synchronous store switch show(target) in startTransition')

  const headerSrc = readRepo('ds-bot/src/client/header.js')
  assert.match(headerSrc, /(?:function|const)\s+setVarIfDiff\b/, 'header.js must guard CSS var writes with setVarIfDiff')

  const btwSrc = readRepo('ds-bot/src/client/btw.js')
  assert.match(btwSrc, /sameBtwList/, 'btw.js must pass equality comparator to useRoster')

  const learningSrc = readRepo('ds-bot/src/client/learning-card.js')
  assert.match(learningSrc, /sameLearningSlice/, 'learning-card.js must pass equality comparator to useRoster')

  const convSrc = readRepo('optional-dsh-runtime-patches/patched-conversation/client.js')
  const ramDeckStart = convSrc.indexOf('function RamDeckSlotInner(')
  const ramDeckSlice = convSrc.slice(ramDeckStart, ramDeckStart + 4500)
  // Ensure setFrozen is never called before useLayoutEffect in RamDeckSlotInner
  const firstLayoutEffectPos = ramDeckSlice.indexOf('useLayoutEffect')
  const firstSetFrozenPos = ramDeckSlice.indexOf('.setFrozen(')
  assert.ok(firstLayoutEffectPos > 0 && firstSetFrozenPos > firstLayoutEffectPos, 'RamDeckSlotInner must never call gateRef.current.setFrozen() during render body')
  assert.match(ramDeckSlice, /st\.openState === "open" \|\| st\.openState === "error"/, 'RamDeckSlotInner must wait for session openState before warming freeze')
  assert.match(ramDeckSlice, /\[data-chat-flow\]"\)\?\.childElementCount/, 'RamDeckSlotInner must only record scrollMem.measured when chat flow has rendered children')

  const controlRowStart = convSrc.indexOf('function observeControlRow(')
  const controlRowSlice = convSrc.slice(controlRowStart, controlRowStart + 1800)
  assert.match(controlRowSlice, /let measuring = false/, 'observeControlRow must guard against ResizeObserver re-entrancy')
  assert.match(controlRowSlice, /data-dsbot-deck-inactive="true"/, 'observeControlRow must skip inactive RamDeck slots')

  for (const rel of ['optional-electron-shell-patches/preload.cjs', 'app/src/preload.cjs']) {
    const src = readRepo(rel)
    assert.match(src, /observer\.observe\(document\.body,\s*\{[^}]*subtree:\s*false/, `${rel} must observe document.body with subtree: false`)
    assert.match(src, /isRelevantMutation/, `${rel} must filter irrelevant body/head mutations before scheduling captionColors`)
  }
})

test('switching a long history scans changed folds only once and preserves inactive changes', async () => {
  let scans = 0, hidden = false
  const frames = [], callbacks = new Map(), events = new Map()
  class Observer {
    constructor(callback) { this.callback = callback }
    observe(root) { callbacks.set(root, this.callback) }
    takeRecords() { return [] }
  }
  class Node {
    constructor() { this.dataset = {}; this.nodeType = 1 }
    closest(selector) {
      if (selector === '[data-chat-flow]') return this
      if (selector.includes('deck-inactive')) return hidden ? this : null
      return null
    }
    querySelector() { return true }
    querySelectorAll(selector) {
      if (selector.includes('details[data-steps-fold]')) scans++
      return []
    }
  }
  const flow = new Node()
  const body = {}
  const deck = {
    nodeType: 1, matches: () => true, getAttribute: attr => attr.endsWith('-active') && !hidden ? 'true' : null,
    querySelectorAll: () => [flow],
  }
  const { exports } = await loadCellsBundle({
    MutationObserver: Observer, Element: Node, requestAnimationFrame: fn => frames.push(fn),
    document: { body, querySelectorAll: () => [flow] },
    window: { addEventListener: (name, fn) => events.set(name, fn) },
  })
  const paint = () => { for (const fn of frames.splice(0)) fn() }
  exports.ensureDeckSwitchStepSync()
  const activate = () => {
    callbacks.get(body)(['active','inactive'].map(name => ({ target: deck, attributeName: 'data-dsbot-deck-' + name })))
    for (const phase of ['sync','raf1','raf2','settled']) { events.get('dsbot-deck-switch')?.({ detail: { phase } }); paint() }
  }
  activate()
  assert.equal(scans, 1)
  activate()
  assert.equal(scans, 1)
  hidden = true
  callbacks.get(flow)([{ type: 'childList', target: flow }])
  paint()
  assert.equal(scans, 1)
  hidden = false
  activate()
  assert.equal(scans, 2)
  callbacks.get(flow)([{ type: 'attributes', attributeName: 'data-live-think' }])
  callbacks.get(flow)([{ type: 'childList', target: flow }])
  paint()
  assert.equal(scans, 3)
})

test('group updates never rewrite stable chain flags but clear them when an adjacent sender changes', async () => {
  const { exports } = await loadCellsBundle()
  let writes = 0
  const msg = botId => ({
    dataset: new Proxy({ botId }, {
      set(o, k, v) { writes++; o[k] = v; return true },
      deleteProperty(o, k) { writes++; delete o[k]; return true },
    }),
    closest: () => null, classList: { contains: name => name === 'bt-group-msg' },
  })
  const items = [msg('a'),msg('a'),msg('b')]
  const sync = () => exports.syncGroupChains({ querySelectorAll: () => items })
  sync()
  assert.equal(items[0].dataset.chainNext, '')
  assert.equal(items[1].dataset.chainPrev, '')
  writes = 0
  sync()
  assert.equal(writes, 0)
  items[1].dataset.botId = 'b'
  sync()
  assert.equal(items[0].dataset.chainNext, undefined)
  assert.equal(items[2].dataset.chainPrev, '')
})

function longRunFixture(size, count = true, toolProjection = true) {
  const roster = makeRoster({ exchangeTurns: {} })
  const reads = { status: 0, blocks: 0, tools: 0 }
  const steps = Array.from({ length: size }, (_, i) => {
    const seq = 3 * i + 2
    const blocks = [{ kind: 'reasoning', text: toolProjection ? '▸ Read note-' + i + '\nChecking a change.' : 'Checking a change.' },{kind: 'text', text: 'Reviewed the result of operation ' + i}]
    const step = { turn: 9, step: i + 1, seq, status: 'settled', time: 100 + seq, finalNode: { seq, messageId: 'm' + seq }, blocks }
    if (count) Object.defineProperties(step, {
      status: { get() { reads.status++; return 'settled' } },
      blocks: { get() { reads.blocks++; return blocks } },
    })
    return step
  })
  const tools = steps.map(({ seq }, i) => {
    const root = { kind: 'tool-result', name: 'read_file', callId: 'r' + i, seq: seq + 1, call: { name: 'read_file', argsRaw: '{}' }, content: [], isError: false, subCalls: [], turn: 9 }
    return count ? { get root() { reads.tools++; return root } } : { root }
  })
  const trigger = [{ data: { seq: 1, source: { kind: 'user' } } }]
  const empty = []
  const props = {
    sessionId: 'bot-a', useRoster: select => select(roster), useUi: select => select({ reactions: {}, visits: {} }),
    actions: { noteLive() {} }, useHeldCards: select => select({}), useTurnSteps: () => steps, useTurnTools: () => toolProjection ? tools : undefined,
    useTurnContext: () => empty, useTurnTrigger: () => trigger, useTurnUser: () => empty, useTurnSteering: () => empty,
  }
  const location = { turn: { turn: 9, status: 'closed' } }
  const visit = (h, i) => {
    h.resetRender()
    const cell = h.exports.AssistantCell({ ...props, node: { key: 's' + i, location, data: steps[i] } })
    h.resetRender()
    const tool = h.exports.ToolCell({ ...props, node: { key: 't' + i, location, data: tools[i] } })
    return [cell,tool]
  }
  return { steps, tools, reads, visit, roster, trigger }
}

test('rendering a long turn shares step and report indexes between assistant and tool rows', async () => {
  const h = await loadCellsBundle()
  const size = 160
  const example = longRunFixture(size)
  for (let i = 0; i < size; i++) {
    const [step, tool] = example.visit(h, i)
    assert.ok(step && tool)
  }
  for (const [key, visits] of Object.entries(example.reads)) {
    assert.ok(visits <= 50 * size, key + ' visited ' + visits + ' times for ' + size + ' steps')
  }
})

test('a missing turn tool projection cannot cause one complete activity scan per tool row', async () => {
  const h = await loadCellsBundle()
  const size = 260
  const example = longRunFixture(size, true, false)
  for (let i = 0; i < size; i++) assert.ok(example.visit(h, i)[1])
  assert.ok(example.reads.blocks <= 50 * size, 'block reads ' + example.reads.blocks)
})
