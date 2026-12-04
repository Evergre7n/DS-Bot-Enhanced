import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

async function loadCellsEnv() {
  const cellsBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/cells.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  // Support multiple independent component hook slots so leader & follower can live simultaneously
  const slots = new Map()
  let activeSlot = null
  const getSlot = (id) => {
    if (!slots.has(id)) {
      slots.set(id, { state: [], stateCursor: 0, refs: [], refCursor: 0, layoutEffects: [], passiveEffects: [] })
    }
    return slots.get(id)
  }

  const reactMock = {
    Fragment: 'fragment',
    createContext: (initial) => {
      const c = { value: initial }
      c.Provider = ({ children }) => children
      return c
    },
    useContext: c => c.value,
    useCallback: fn => fn,
    useId: () => 'bg-note-id',
    useSyncExternalStore: (_s, get) => get(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial) => {
      const s = activeSlot
      const idx = s.stateCursor++
      if (!(idx in s.state)) s.state[idx] = typeof initial === 'function' ? initial() : initial
      const val = s.state[idx]
      const setter = (next) => { s.state[idx] = typeof next === 'function' ? next(s.state[idx]) : next }
      return [val, setter]
    },
    useRef: (initial) => {
      const s = activeSlot
      const idx = s.refCursor++
      if (!(idx in s.refs)) s.refs[idx] = { current: initial }
      return s.refs[idx]
    },
    useLayoutEffect: (fn) => { activeSlot.layoutEffects.push(fn) },
    useEffect: (fn) => { activeSlot.passiveEffects.push(fn) },
    useMemo: make => make(),
  }

  const requireFn = (name) => {
    if (name === 'react') return reactMock
    if (name === 'react-dom') return {}
    if (name === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        MarkdownText: ({ text }) => ({ type: 'mock-markdown', props: { text }, children: [text] }),
      }
    }
    throw new Error(`unexpected module ${name}`)
  }

  const mod = { exports: {} }
  runInNewContext(cellsBundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    Intl,
    Date,
    TextEncoder,
    queueMicrotask,
    require: requireFn,
  })

  return {
    cells: mod.exports,
    renderIn(slotId, fn) {
      const s = getSlot(slotId)
      s.stateCursor = 0
      s.refCursor = 0
      s.layoutEffects.length = 0
      s.passiveEffects.length = 0
      activeSlot = s
      const tree = fn()
      activeSlot = null
      return { tree, slot: s }
    },
    runLayoutEffects(slotId) {
      const s = getSlot(slotId)
      const fns = s.layoutEffects.splice(0)
      for (const fn of fns) fn()
    },
  }
}

function expandTree(node, env, slotPrefix = 'sub') {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const { tree } = env.renderIn(`${slotPrefix}:${node.type.name || 'anon'}`, () => node.type({ ...(node.props ?? {}), children: node.children }))
    return expandTree(tree, env, `${slotPrefix}:c`)
  }
  return {
    ...node,
    children: (node.children ?? []).map((ch, idx) => expandTree(ch, env, `${slotPrefix}:${idx}`)),
  }
}

function findAll(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (pred(node)) acc.push(node)
  for (const child of node.children ?? []) findAll(child, pred, acc)
  return acc
}

function mkDomFold({ ownSteps, ownLatest = '', ownNotes = 0, ownNotePreview = '', open = false }) {
  const attrs = new Map([['data-steps-fold', '']])
  const countEl = { textContent: '', hidden: false }
  const badgeEl = { textContent: '', hidden: true }
  const prevEl = { textContent: '', hidden: true }
  return {
    open,
    dataset: {
      ownSteps: String(ownSteps),
      ownLatest,
      ownNotes: String(ownNotes),
      ownNotePreview,
    },
    hasAttribute: k => attrs.has(k),
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
    classList: { contains: () => false },
    closest: () => null,
    querySelector: (sel) => {
      if (sel === '[data-steps-count-label]') return countEl
      if (sel === '[data-steps-note-badge]') return badgeEl
      if (sel === '[data-steps-preview-label]') return prevEl
      return null
    },
    _attrs: attrs,
    _countEl: countEl,
    _badgeEl: badgeEl,
    _prevEl: prevEl,
  }
}

test('方案 A: expanding leader mounts follower full Markdown background note card without polluting stepFoldViews', async () => {
  const env = await loadCellsEnv()
  const { StepActivityFold, syncOwnChatStepFolds } = env.cells

  const fullReport = [
    '未竞事务继续逐件落地，向你同步本轮最新进展——**全项目自查第一波修复刚刚通过独立公网实景验收，正式上线闭环**。',
    '',
    '1. 网关双协议图片与思考参数已全绿；',
    '2. 请确认是否直接进入第二波 [PENDING-FOR-USER.md](/workspace/PENDING-FOR-USER.md)；',
    '3. 全组 5 位主力均在无撞车施工中。',
  ].join('\n')
  const clippedPreview = '未竞事务继续逐件落地，向你同步本轮最新进展——**全项目自查第一波修复刚刚通过独立公网实景验收，正式上线闭环**。'
  const roster = { byId: { m1: { id: 'm1', name: 'LeadBot' } }, bots: [{ id: 'm1', name: 'LeadBot' }], roomsById: {}, prefs: {} }
  const actions = { openSession() {}, openLocalFile() {} }

  const followerProps = {
    lines: ['Run bash: verify'],
    notes: [{ text: fullReport, preview: clippedPreview, time: 1733308800000 }],
    defaultOpen: false,
    viewKey: 'm1:follower:bg-note-test',
    roster,
    selfId: 'm1',
    sessionId: 'm1',
    actions,
  }

  // Initial collapsed render of follower
  const r0 = env.renderIn('follower', () => StepActivityFold(followerProps))
  assert.equal(r0.tree.props.open, undefined, 'Follower starts collapsed')
  assert.equal(r0.tree.props['data-own-steps'], '2', 'Counts 1 tool step + 1 background note')
  assert.equal(r0.tree.props['data-own-notes'], '1')
  assert.equal(r0.tree.props['data-own-note-preview'], clippedPreview)
  assert.equal(findAll(r0.tree, n => n.props?.className === 'bt-bg-notes').length, 0, 'Body lazy-unmounted while collapsed')

  // Bind follower DOM ref and register its follower controller via useLayoutEffect
  const leaderDom = mkDomFold({ ownSteps: 12, ownLatest: 'Run read_file', ownNotes: 0, open: false })
  const followerDom = mkDomFold({ ownSteps: 2, ownLatest: 'Run bash: verify', ownNotes: 1, ownNotePreview: clippedPreview, open: false })
  const tailToolDom = mkDomFold({ ownSteps: 3, ownLatest: 'Run ls', ownNotes: 0, open: false })
  r0.tree.props.ref.current = followerDom
  env.runLayoutEffects('follower')

  const flowDom = {
    querySelector: sel => (sel === '[data-own-chat-step-anchor]' ? {} : null),
    querySelectorAll: () => [leaderDom, followerDom, tailToolDom],
  }

  // Collapsed sync: leader pins summary badge + latest note preview even with later tool fold after it
  syncOwnChatStepFolds(flowDom)
  assert.equal(leaderDom._countEl.textContent, 'Work steps · 17')
  assert.equal(leaderDom._badgeEl.hidden, false, 'Leader summary badge visible when any fold in run has notes')
  assert.equal(leaderDom._badgeEl.textContent, 'Has summary')
  assert.equal(leaderDom._prevEl.hidden, false)
  assert.equal(leaderDom._prevEl.textContent, `· ${clippedPreview}`, 'Summary preview pinned over later Run ls')
  assert.equal(followerDom._attrs.has('data-step-coalesced-hidden'), true)

  // Expand leader -> syncOwnChatStepFolds notifies follower controller
  leaderDom.open = true
  syncOwnChatStepFolds(flowDom)
  assert.equal(followerDom.open, true)
  assert.equal(followerDom._attrs.has('data-step-follower-open'), true)
  assert.equal(followerDom._attrs.has('data-step-coalesced-hidden'), false)
  assert.equal(leaderDom._badgeEl.hidden, false, 'Badge stays visible while expanded')
  assert.equal(leaderDom._prevEl.hidden, true, 'Preview hides while expanded')

  // Re-render follower: followerOpen is now true -> BOTH tool steps and full Markdown card mount!
  const r1 = env.renderIn('follower', () => StepActivityFold(followerProps))
  assert.equal(r1.tree.props.open, true, 'Follower renders open via transient followerOpen')
  const expanded = expandTree(r1.tree, env, 'card')
  const noteCards = findAll(expanded, n => n.props?.className === 'bt-bg-note')
  assert.equal(noteCards.length, 1, 'BackgroundNoteCard mounted inside expanded follower!')
  const astacks = findAll(expanded, n => n.props?.className === 'bt-astack')
  assert.equal(astacks.length, 0, 'BackgroundNoteCard MUST NOT use .bt-astack (would break STEP_ANCHOR_SEL)')
  const mdNodes = findAll(expanded, n => n.type === 'mock-markdown')
  assert.equal(mdNodes.length, 1)
  assert.ok(mdNodes[0].props.text.includes('请确认是否直接进入第二波'), 'Full multi-paragraph text preserved without 96-char truncation!')
  assert.ok(mdNodes[0].props.text.includes('全组 5 位主力均在无撞车施工中'), 'End of report preserved!')

  // Collapse leader -> follower resets cleanly AND stepFoldViews remains unpolluted
  leaderDom.open = false
  syncOwnChatStepFolds(flowDom)
  assert.equal(followerDom.open, false)
  assert.equal(followerDom._attrs.has('data-step-coalesced-hidden'), true)
  const r2 = env.renderIn('follower', () => StepActivityFold(followerProps))
  assert.equal(r2.tree.props.open, undefined, 'Follower closes again when leader closes')
  assert.equal(findAll(r2.tree, n => n.props?.className === 'bt-bg-notes').length, 0, 'Body unmounts on collapse')

  // Fresh mount with same viewKey must NOT inherit open=true from follower expansion
  const rFresh = env.renderIn('follower-remount', () => StepActivityFold(followerProps))
  assert.equal(rFresh.tree.props.open, undefined, 'stepFoldViews was NOT polluted by follower expansion')
})

test('方案 A: multi-note badge aggregates count across coalesced folds', async () => {
  const env = await loadCellsEnv()
  const { syncOwnChatStepFolds } = env.cells

  const f1 = mkDomFold({ ownSteps: 4, ownLatest: 'Run a', ownNotes: 1, ownNotePreview: '第一条后台小结', open: false })
  const f2 = mkDomFold({ ownSteps: 2, ownLatest: 'Run b', ownNotes: 2, ownNotePreview: '第三条最新小结', open: false })
  const flowDom = {
    querySelector: sel => (sel === '[data-own-chat-step-anchor]' ? {} : null),
    querySelectorAll: () => [f1, f2],
  }
  syncOwnChatStepFolds(flowDom)
  assert.equal(f1._countEl.textContent, 'Work steps · 6')
  assert.equal(f1._badgeEl.hidden, false)
  assert.equal(f1._badgeEl.textContent, '3 summaries')
  assert.equal(f1._prevEl.textContent, '· 第三条最新小结')
})

test('方案 A: single non-user colleague-reply turn coalesces tools + full bgNote into ONE StepActivityFold with zero duplicates across reasoning/response cells', async () => {
  const env = await loadCellsEnv()
  const { AssistantCell, ToolCell } = env.cells

  const roster = {
    byId: {
      m1: { id: 'm1', name: 'LeadBot', color: 'orange' },
      m2: { id: 'm2', name: 'PeerBot', color: 'blue' },
    },
    bots: [{ id: 'm1', name: 'LeadBot' }, { id: 'm2', name: 'PeerBot' }],
    roomsById: {},
    exchangeTurns: {},
    prefs: {},
  }
  const longDirectReport = '向你同步本轮完整进度：\n\n' + 'A'.repeat(240) + '\n\n结尾请确认拍板。'
  const toolRoot = {
    kind: 'tool-result',
    callId: 'call-1',
    name: 'read_file',
    argsRaw: JSON.stringify({ path: '/workspace/report.md' }),
    callSeq: 12,
    seq: 13,
    turn: 121,
  }
  const finalStep = {
    turn: 121,
    step: 2,
    seq: 20,
    time: 1733309000000,
    status: 'settled',
    finalNode: { seq: 20, time: 1733309000000 },
    blocks: [
      { kind: 'reasoning', text: '先检查完所有状态再写总结。' },
      { kind: 'text', text: longDirectReport },
    ],
  }
  const trigger = [{ seq: 10, source: { kind: 'bot', role: 'reply', senderSessionId: 'm2', senderName: 'PeerBot' } }]
  const turnLoc = { turn: { turn: 121, status: 'closed' } }
  const commonHooks = {
    sessionId: 'm1',
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useWork: pick => pick({}),
    useTurnSteps: () => [finalStep],
    useTurnTools: () => [{ root: toolRoot }],
    useTurnContext: () => [],
    useTurnTrigger: () => trigger,
    useTurnUser: () => undefined,
    useTurnSteering: () => [],
    actions: { noteLive() {}, openExchange() {}, openSession() {} },
  }

  // 1) ToolCell owns the single coalesced fold carrying BOTH tool line and full bgNote
  const toolRender = env.renderIn('tool-121', () => ToolCell({
    ...commonHooks,
    node: { key: 'tool-1', data: { root: toolRoot }, location: turnLoc },
  }))
  const toolFolds = findAll(toolRender.tree, n => n.type?.name === 'StepActivityFold')
  assert.equal(toolFolds.length, 1, 'ToolCell renders the single coalesced StepActivityFold')
  assert.equal(toolFolds[0].props.lines.length, 1)
  assert.equal(toolFolds[0].props.notes.length, 1, 'ToolCell coalesced fold receives full bgNote')
  assert.equal(toolFolds[0].props.notes[0].text, longDirectReport, 'Full 260+ char multi-paragraph text preserved!')

  // 2) AssistantCell reasoning part -> owned by ToolCell -> ZERO duplicate StepActivityFold
  const reasonRender = env.renderIn('ast-reason-121', () => AssistantCell({
    ...commonHooks,
    groupPart: 'reasoning',
    openFile() {},
    node: { key: 'ast-r', data: finalStep, location: turnLoc },
  }))
  assert.equal(findAll(reasonRender.tree, n => n.type?.name === 'StepActivityFold').length, 0, 'Reasoning part must NOT duplicate fold')

  // 3) AssistantCell response part -> relayPart is false -> ZERO duplicate StepActivityFold and ZERO DM Bubbles
  const respRender = env.renderIn('ast-resp-121', () => AssistantCell({
    ...commonHooks,
    groupPart: 'response',
    openFile() {},
    node: { key: 'ast-t', data: finalStep, location: turnLoc },
  }))
  assert.equal(findAll(respRender.tree, n => n.type?.name === 'StepActivityFold').length, 0, 'Response part must NOT spawn duplicate follower fold')
  assert.equal(findAll(respRender.tree, n => n.type?.name === 'Bubbles').length, 0, 'Non-user turn must NOT render as DM Bubbles')
})

test('方案 A: ChatRows merges earlier-part steps + full notes and passes them to StepActivityFold', async () => {
  const env = await loadCellsEnv()
  const { ChatRows } = env.cells

  const roster = {
    byId: { m1: { id: 'm1', name: 'LeadBot', color: 'orange' } },
    bots: [{ id: 'm1', name: 'LeadBot' }],
    roomsById: {},
    prefs: {},
  }
  const fullEarlierNote = '历史分段里的完整后台汇报：\n\n- 第 1 项已完成\n- 第 2 项待您拍板确认'
  const { tree: rows } = env.renderIn('chat-rows', () => ChatRows({
    items: [
      { kind: 'user', text: '旧消息', time: 1000 },
      { kind: 'steps', tools: [{ name: 'step', line: 'Read status.md' }], time: 2000 },
      { kind: 'steps', tools: [], notes: [{ text: fullEarlierNote, preview: '历史分段里的完整后台汇报：', time: 2500 }], time: 2500 },
      { kind: 'bot', text: '后续正式回复', time: 3000 },
    ],
    sessionId: 'm1',
    roster,
    actions: {},
  }))

  assert.equal(rows.length, 3, 'user + 1 merged StepActivityFold + bot')
  assert.equal(rows[1].type.name, 'StepActivityFold')
  assert.equal(rows[1].props.lines.length, 1)
  assert.equal(rows[1].props.notes.length, 1)
  assert.equal(rows[1].props.notes[0].text, fullEarlierNote)
})

test('方案 A: styles.js & parts.js preserve CSS hidden override, card rules, and full history notes', () => {
  const stylesSrc = readFileSync(fileURLToPath(new URL('../src/client/styles.js', import.meta.url)), 'utf8')
  assert.ok(stylesSrc.includes('.bt-steps-note-badge[hidden]{display:none!important}'))
  assert.ok(stylesSrc.includes('.bt-steps-fold>.bt-bg-notes{'))
  assert.ok(stylesSrc.includes('.bt-bg-note{'))

  const partsSrc = readFileSync(fileURLToPath(new URL('../src/host/parts.js', import.meta.url)), 'utf8')
  assert.ok(partsSrc.includes("notes: [{ text: fullText, preview, time: event.time }]"), 'parts.js keeps full background note text for earlier history')
  assert.ok(partsSrc.includes("const PREVIEWABLE = new Set(['bot', 'user', 'answer', 'post', 'view'])"), 'steps/notes remain excluded from sidebar preview')
})
