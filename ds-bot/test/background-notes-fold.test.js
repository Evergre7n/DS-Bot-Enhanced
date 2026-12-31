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
  assert.ok(partsSrc.includes('extractExplicitUserReport'), 'parts.js mirrors explicit [TO_USER] promotion')
  assert.ok(partsSrc.includes('isOwnGroupReportInputsHost'), 'parts.js mirrors group-report auto-promotion')
})

test('v18.5: group-report (role=report without work/report_to_user) auto-promotes to foreground Bubbles + sidebar preview, suppresses [PASS] & avoids duplicate when report_to_user ran', async () => {
  const env = await loadCellsEnv()
  const { AssistantCell, ToolCell } = env.cells
  const textBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/text.js', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const textMod = { exports: {} }
  runInNewContext(textBundle.outputFiles[0].text, { module: textMod, exports: textMod.exports, Intl, Date, TextEncoder })
  const { publicTurnContent, extractExplicitUserReport } = textMod.exports

  assert.equal(extractExplicitUserReport('[TO_USER]\n平台异常告警'), '平台异常告警')
  assert.equal(extractExplicitUserReport('【向用户汇报】：请拍板 A 或 B'), '请拍板 A 或 B')
  assert.equal(extractExplicitUserReport('普通文本提及 [TO_USER] 不会触发'), null)
  assert.equal(extractExplicitUserReport('[TO_USER] [PASS]'), null)

  const roster = {
    byId: { m1: { id: 'm1', name: 'LeadBot', color: 'orange' }, m2: { id: 'm2', name: 'PeerBot', color: 'blue' } },
    bots: [{ id: 'm1', name: 'LeadBot' }, { id: 'm2', name: 'PeerBot' }],
    roomsById: { room1: { id: 'room1', name: 'Ops Room' } },
    exchangeTurns: {},
    prefs: {},
  }
  const reportText = '公开价目接口已审完，整理好清理方案请你拍板（直接回 A 或 B）。'
  const toolRoot = {
    kind: 'tool-result', callId: 'c1', name: 'read_file',
    argsRaw: JSON.stringify({ path: '/workspace/audit.md' }), callSeq: 12, seq: 13, turn: 134,
  }
  const finalStep = {
    turn: 134, step: 2, seq: 20, time: 1733311320000, status: 'settled',
    finalNode: { seq: 20, time: 1733311320000 },
    blocks: [{ kind: 'text', text: reportText }],
  }
  const reportTrigger = [{ seq: 10, source: { kind: 'bot', role: 'report', roomId: 'room1', senderName: 'You' } }]
  const turnLoc = { turn: { turn: 134, status: 'closed' } }
  const hooks = {
    sessionId: 'm1',
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useWork: pick => pick({}),
    useTurnSteps: () => [finalStep],
    useTurnTools: () => [{ root: toolRoot }],
    useTurnContext: () => [],
    useTurnTrigger: () => reportTrigger,
    useTurnUser: () => undefined,
    useTurnSteering: () => [],
    actions: { noteLive() {}, openExchange() {}, openSession() {} },
  }

  // 1) Without report_to_user: ToolCell keeps tool steps only (0 bgNotes), AssistantCell renders foreground Bubbles!
  const toolOut = env.renderIn('v185-tool', () => ToolCell({ ...hooks, node: { key: 't1', data: { root: toolRoot }, location: turnLoc } }))
  const tFolds = findAll(toolOut.tree, n => n.type?.name === 'StepActivityFold')
  assert.equal(tFolds.length, 1)
  assert.equal(tFolds[0].props.notes.length, 0, 'Promoted group report must NOT duplicate in bgNotes')

  const astOut = env.renderIn('v185-ast', () => AssistantCell({ ...hooks, openFile() {}, node: { key: 'a1', data: finalStep, location: turnLoc } }))
  const bubbles = findAll(astOut.tree, n => n.type?.name === 'Bubbles')
  assert.equal(bubbles.length, 1, 'Group report without report_to_user promotes directly to foreground Bubbles!')
  assert.deepEqual([...bubbles[0].props.texts], [reportText])

  // Sidebar live preview (publicTurnContent) immediately surfaces the promoted report!
  const fakeChat = {
    nodes: {
      turnDataSource: (_t, kind) => ({
        getSnapshot: () => (kind === 'turn-trigger' ? reportTrigger : kind === 'assistant-step' ? [finalStep] : kind === 'tool-call' ? [{ root: toolRoot }] : []),
      }),
    },
  }
  const pub = publicTurnContent(fakeChat, 134, roster, 'm1')
  assert.equal(pub.response, reportText, 'publicTurnContent surfaces promoted group report to sidebar preview')

  // 2) If report_to_user ALREADY ran in this turn, trailing meta-note stays in bgNotes (zero double bubble)
  const reportToolRoot = {
    kind: 'tool-result', callId: 'rep-1', name: 'report_to_user', callSeq: 15, seq: 16, turn: 134,
    isError: false, meta: { dsbotUserReport: { version: 1, audience: 'user', message: '正式汇报' } },
  }
  const astWithRep = env.renderIn('v185-ast-rep', () => AssistantCell({
    ...hooks,
    useTurnTools: () => [{ root: toolRoot }, { root: reportToolRoot }],
    openFile() {},
    node: { key: 'a2', data: finalStep, location: turnLoc },
  }))
  assert.equal(findAll(astWithRep.tree, n => n.type?.name === 'Bubbles').length, 0, 'Trailing note stays out of foreground when report_to_user already published')

  // 3) Bare [PASS] on group report renders neither foreground bubble nor bgNotes
  const passStep = { ...finalStep, blocks: [{ kind: 'text', text: '[PASS]' }] }
  const astPass = env.renderIn('v185-pass', () => AssistantCell({
    ...hooks,
    useTurnSteps: () => [passStep],
    useTurnTools: () => [],
    openFile() {},
    node: { key: 'a3', data: passStep, location: turnLoc },
  }))
  assert.equal(findAll(astPass.tree, n => n.type?.name === 'Bubbles').length, 0)
  assert.equal(findAll(astPass.tree, n => n.type?.name === 'StepActivityFold').length, 0)
})

test('v18.5: explicit [TO_USER] promotes colleague-reply outage alert to foreground while normal ledger notes stay in bgNotes and colleague requests stay isolated', async () => {
  const env = await loadCellsEnv()
  const { AssistantCell } = env.cells

  const roster = {
    byId: { m1: { id: 'm1', name: 'Chief', color: 'blue' }, m2: { id: 'm2', name: 'PeerBot', color: 'orange' } },
    bots: [{ id: 'm1', name: 'Chief' }, { id: 'm2', name: 'PeerBot' }],
    roomsById: {},
    exchangeTurns: {},
    prefs: {},
  }
  const replyTrigger = [{ seq: 10, source: { kind: 'bot', role: 'reply', senderSessionId: 'm2', senderName: 'PeerBot' } }]
  const requestTrigger = [{ seq: 10, source: { kind: 'bot', role: 'request', senderSessionId: 'm2', senderName: 'PeerBot' } }]
  const mkStep = (text) => ({
    turn: 111, step: 1, seq: 20, time: 1733312000000, status: 'settled',
    finalNode: { seq: 20, time: 1733312000000 },
    blocks: [{ kind: 'text', text }],
  })
  const baseHooks = {
    sessionId: 'm1',
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useTurnTools: () => [],
    useTurnContext: () => [],
    useTurnUser: () => undefined,
    useTurnSteering: () => [],
    openFile() {},
    actions: { noteLive() {}, openExchange() {}, openSession() {} },
  }

  // 1) [TO_USER] on colleague-reply turn -> stripped & promoted to foreground Bubbles!
  const alertStep = mkStep('[TO_USER]\n**平台异常告警**：MCP 工具桥断连，请核查。')
  const rAlert = env.renderIn('v185-alert', () => AssistantCell({
    ...baseHooks,
    useTurnSteps: () => [alertStep],
    useTurnTrigger: () => replyTrigger,
    node: { key: 'al', data: alertStep, location: { turn: { turn: 111, status: 'closed' } } },
  }))
  const alertBubbles = findAll(rAlert.tree, n => n.type?.name === 'Bubbles')
  assert.equal(alertBubbles.length, 1, '[TO_USER] promotes colleague-reply alert directly to foreground')
  assert.deepEqual([...alertBubbles[0].props.texts], ['**平台异常告警**：MCP 工具桥断连，请核查。'])

  // 2) Normal internal ledger note on colleague-reply turn -> stays in bgNotes, ZERO foreground Bubbles!
  const ledgerStep = mkStep('已收讫 PeerBot 对常规巡检的执行回执，台账已记。')
  const rLedger = env.renderIn('v185-ledger', () => AssistantCell({
    ...baseHooks,
    useTurnSteps: () => [ledgerStep],
    useTurnTrigger: () => replyTrigger,
    node: { key: 'lg', data: ledgerStep, location: { turn: { turn: 111, status: 'closed' } } },
  }))
  assert.equal(findAll(rLedger.tree, n => n.type?.name === 'Bubbles').length, 0, 'Internal ledger note must NOT spam foreground')
  const ledgerFolds = findAll(rLedger.tree, n => n.type?.name === 'StepActivityFold')
  assert.equal(ledgerFolds.length, 1)
  assert.equal(ledgerFolds[0].props.notes.length, 1)

  // 3) Colleague request turn MUST NEVER promote even if text begins with [TO_USER]
  const rReq = env.renderIn('v185-req', () => AssistantCell({
    ...baseHooks,
    useTurnSteps: () => [alertStep],
    useTurnTrigger: () => requestTrigger,
    node: { key: 'rq', data: alertStep, location: { turn: { turn: 111, status: 'closed' } } },
  }))
  assert.equal(findAll(rReq.tree, n => n.type?.name === 'Bubbles').length, 0, 'Colleague request reply MUST stay isolated')

  // 4) delivery.js & prompt.js envelopes verified
  const deliverySrc = readFileSync(fileURLToPath(new URL('../src/host/delivery.js', import.meta.url)), 'utf8')
  assert.ok(deliverySrc.includes('userReportFooter'), 'delivery.js injects own-chat userReportFooter')
  assert.ok(deliverySrc.includes('prefer report_to_user (or ask_user)'), 'group-report footer guides report_to_user')
  const promptSrc = readFileSync(fileURLToPath(new URL('../src/host/prompt.js', import.meta.url)), 'utf8')
  assert.ok(promptSrc.includes('[TO_USER]'), 'prompt.js documents [TO_USER] outage fallback')
})

test('v18.6: syncOwnChatStepFolds collapses orphan .bt-time-sep between coalesced folds while preserving leading/trailing separators and styles.js zero-gap rule', async () => {
  const env = await loadCellsEnv()
  const { syncOwnChatStepFolds } = env.cells

  const mkSimpleEl = (cls, extraAttrs = []) => {
    const attrs = new Map(extraAttrs)
    return {
      classList: { contains: c => c === cls },
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
      closest: () => null,
      textContent: cls,
      _attrs: attrs,
    }
  }

  const sepBeforeRun = mkSimpleEl('bt-time-sep')     // e.g. 今天 4:32 (before leader) -> MUST STAY VISIBLE
  const leader = mkDomFold({ ownSteps: 50, ownLatest: 'Read a.md', open: false })
  const sepBetween1 = mkSimpleEl('bt-time-sep')      // e.g. 今天 7:45 (inside collapsed run) -> MUST HIDE WHEN COLLAPSED
  const follower1 = mkDomFold({ ownSteps: 120, ownLatest: 'Read b.md', open: false })
  const sepBetween2 = mkSimpleEl('bt-time-sep')      // e.g. 今天 9:21 (inside collapsed run) -> MUST HIDE WHEN COLLAPSED
  const follower2 = mkDomFold({ ownSteps: 80, ownLatest: 'Read c.md', open: false })
  const sepBeforeAnchor = mkSimpleEl('bt-time-sep')  // e.g. 今天 20:12 (before error card) -> MUST STAY VISIBLE
  const anchorFail = mkSimpleEl('bt-fail')

  const nodes = [sepBeforeRun, leader, sepBetween1, follower1, sepBetween2, follower2, sepBeforeAnchor, anchorFail]
  const flow = {
    closest: () => null,
    querySelector: sel => (sel === '[data-own-chat-step-anchor]' ? {} : null),
    querySelectorAll: () => nodes,
  }

  // 1) Collapsed state: inner time separators hide alongside followers, outer separators remain visible, step count unaffected
  syncOwnChatStepFolds(flow)
  assert.equal(sepBeforeRun.hasAttribute('data-step-coalesced-hidden'), false, 'Leading time separator stays visible')
  assert.equal(leader.hasAttribute('data-step-coalesced-hidden'), false)
  assert.equal(sepBetween1.hasAttribute('data-step-coalesced-hidden'), true, 'Inner orphan time separator #1 collapses')
  assert.equal(follower1.hasAttribute('data-step-coalesced-hidden'), true)
  assert.equal(sepBetween2.hasAttribute('data-step-coalesced-hidden'), true, 'Inner orphan time separator #2 collapses')
  assert.equal(follower2.hasAttribute('data-step-coalesced-hidden'), true)
  assert.equal(sepBeforeAnchor.hasAttribute('data-step-coalesced-hidden'), false, 'Trailing time separator before visible card stays visible')
  assert.equal(leader._countEl.textContent, 'Work steps · 250', 'Time separators must NOT inflate step count')

  // 2) Expanded state: inner time separators reappear cleanly alongside followers
  leader.open = true
  syncOwnChatStepFolds(flow)
  assert.equal(sepBetween1.hasAttribute('data-step-coalesced-hidden'), false, 'Inner time separator #1 reappears on expand')
  assert.equal(sepBetween2.hasAttribute('data-step-coalesced-hidden'), false, 'Inner time separator #2 reappears on expand')
  assert.equal(follower1.hasAttribute('data-step-coalesced-hidden'), false)
  assert.equal(follower2.hasAttribute('data-step-coalesced-hidden'), false)

  // 3) styles.js hides empty group wrappers containing coalesced-hidden nodes (eliminating flex gap void)
  const stylesSrc = readFileSync(fileURLToPath(new URL('../src/client/styles.js', import.meta.url)), 'utf8')
  assert.ok(stylesSrc.includes('.bt-time-sep:not([data-step-coalesced-hidden])'))
  assert.ok(stylesSrc.includes('[data-chat-group-key]:has([data-step-coalesced-hidden]):not(:has('))
})

test('v18.8 #9 (Late-handoff EarlierParts dislocation fix): locks EarlierParts strictly to Turn 1 across TriggerCell and UserMessageCell and suppresses late turn>1 handoffs', async () => {
  const { cells, renderIn } = await loadCellsEnv()
  const { hasEarlierParts, isFirstSessionTurn, EarlierParts, TriggerCell } = cells

  const userMsgBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/user-message.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const reactStub = {
    Fragment: 'fragment',
    createContext: (initial) => ({ value: initial, Provider: ({ children }) => children }),
    useContext: c => c.value,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: init => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    memo: c => c,
  }
  const umMod = { exports: {} }
  runInNewContext(userMsgBundle.outputFiles[0].text, {
    module: umMod,
    exports: umMod.exports,
    require: (id) => {
      if (id === 'react') return reactStub
      if (id === 'react-dom') return { createPortal: x => x }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`Unexpected require: ${id}`)
    },
    console,
    window: { addEventListener() {}, removeEventListener() {} },
    document: {},
    setTimeout,
    clearTimeout,
    navigator: {},
    Element: class {},
  })
  const { UserMessageCell } = umMod.exports

  const roster = {
    byId: {
      'sess-cur': { id: 'opsbot1', name: 'OpsBot1', sessionId: 'sess-cur', parts: ['sess-p1', 'sess-p2'] },
      'sess-fresh': { id: 'newbot', name: 'NewBot', sessionId: 'sess-fresh', parts: [] },
      'sess-p1': { id: 'opsbot1', name: 'OpsBot1', sessionId: 'sess-cur', parts: ['sess-p1', 'sess-p2'] },
      'sess-p2': { id: 'opsbot1', name: 'OpsBot1', sessionId: 'sess-cur', parts: ['sess-p1', 'sess-p2'] },
    },
    roomsById: {
      'room-cur': { id: 'room-1', sessionId: 'room-cur', ownParts: ['room-p1'] },
    },
    exchangeTurns: {},
    bots: [],
  }

  assert.equal(hasEarlierParts(roster, 'sess-cur'), true)
  assert.equal(hasEarlierParts(roster, 'sess-fresh'), false)
  assert.equal(hasEarlierParts(roster, 'sess-p1'), false)
  assert.equal(hasEarlierParts(roster, 'sess-p2'), true)
  assert.equal(hasEarlierParts(roster, 'room-cur'), true)

  assert.equal(isFirstSessionTurn('1,2,3,4,5,6,7', 1), true)
  assert.equal(isFirstSessionTurn('1,2,3,4,5,6,7', 6), false)
  assert.equal(isFirstSessionTurn('3,4,5', 3), true)
  assert.equal(isFirstSessionTurn('3,4,5', 4), false)
  assert.equal(isFirstSessionTurn('', 1), true)
  assert.equal(isFirstSessionTurn('', 2), false)

  const containsEarlierParts = (vnode) => {
    if (!vnode || typeof vnode !== 'object') return false
    if (vnode.type === EarlierParts || vnode.type?.name === 'EarlierParts') return true
    if (Array.isArray(vnode.children)) return vnode.children.some(containsEarlierParts)
    if (Array.isArray(vnode.props?.children)) return vnode.props.children.some(containsEarlierParts)
    return containsEarlierParts(vnode.props?.children)
  }
  const makeUseSessions = outlineTurns => sel => sel({
    projectionsBySession: {
      'sess-cur': { values: { turnOutline: outlineTurns.map(t => ({ turn: t })) } },
    },
    byId: {},
  })
  const triggerProps = (turn, source, outlineTurns = [1, 2, 3, 4, 5, 6, 7]) => ({
    node: { key: `t-${turn}`, location: { turn: { turn } }, data: { seq: turn * 10, turn, source, content: [{ type: 'text', text: '[Handoff]' }] } },
    sessionId: 'sess-cur',
    useRoster: sel => sel(roster),
    useSessions: makeUseSessions(outlineTurns),
    useTurnClock: sel => sel({}),
    useUi: sel => sel({ visits: {} }),
    useTurnSteps: () => [],
    useTurnTools: () => [],
    actions: { noteTurnPeer: () => {}, openExchange: () => {}, earlier: async () => ({ items: [] }) },
  })

  // Exact OpsBot1 session-9eae7e16 repro: late Turn 6 handoff MUST NOT mount EarlierParts mid-chat!
  const lateTree = renderIn('late-handoff-t6', () => TriggerCell(triggerProps(6, { kind: 'bot', role: 'handoff', handoff: true }))).tree
  assert.equal(containsEarlierParts(lateTree), false, 'Late turn>1 handoff must NEVER insert EarlierParts mid-transcript')

  // Normal Turn 1 handoff mounts EarlierParts once
  const normalTree = renderIn('normal-handoff-t1', () => TriggerCell(triggerProps(1, { kind: 'bot', role: 'handoff', handoff: true }, [1, 2]))).tree
  assert.equal(containsEarlierParts(normalTree), true, 'Normal Turn 1 handoff must mount EarlierParts')

  // Turn 1 non-handoff peer receipt when earlier segments exist prepends EarlierParts at Turn 1!
  const peerT1Tree = renderIn('peer-t1', () => TriggerCell(triggerProps(1, { kind: 'bot', role: 'reply', senderSessionId: 'opsbot5', senderName: 'OpsBot5' }))).tree
  assert.equal(containsEarlierParts(peerT1Tree), true, 'Turn 1 non-handoff trigger must prepend EarlierParts when earlier segments exist')

  // Direct human UserMessageCell: Turn 1 user mounts EarlierParts; Turn 2 user & steering do NOT!
  const umProps = (turn, kind = 'user') => ({
    node: { kind, location: { turn: { turn } }, data: { seq: turn * 10, turn, time: Date.now(), content: [{ type: 'text', text: 'hello' }] } },
    sessionId: 'sess-cur',
    useRoster: sel => sel(roster),
    useSessions: makeUseSessions([1, 2]),
    actions: { earlier: async () => ({ items: [] }) },
    renderFactorySlot: () => ({ type: 'span', props: {}, children: ['hello'] }),
  })
  assert.equal(containsEarlierParts(UserMessageCell(umProps(1, 'user'))), true, 'Turn 1 direct user message must prepend EarlierParts')
  assert.equal(containsEarlierParts(UserMessageCell(umProps(2, 'user'))), false, 'Turn 2 user message must NOT mount EarlierParts')
  assert.equal(containsEarlierParts(UserMessageCell(umProps(1, 'steering'))), false, 'Steering message must NOT mount EarlierParts')
})

import { splitPreToolStepTexts as splitReceipt, promoteOwnTurnTexts as projectReceipt } from '../src/client/text.js'

test('malformed background receipts stay out of summaries while real text and tools remain', () => {
  const artifact = '[PASS]qc synthetic noise [PASS]'
  const valid = 'Verified output'
  const blocks = [{ kind: 'text', text: artifact }, { kind: 'tool-call' }, { kind: 'text', text: valid }]
  const opts = { suppressNonUserPass: true }
  const expected = splitReceipt(blocks.slice(1), opts)
  assert.deepEqual(splitReceipt(blocks, opts), expected)
  assert.deepEqual(splitReceipt([{ kind: 'text', text: '[PA' }, { kind: 'text', text: artifact.slice(3) }], opts), { preToolBgTexts: [], tailTexts: [] })
  assert.deepEqual(projectReceipt({ rawTexts:[artifact, valid], isNonUserOwnTurn:true, ownBotChat:true, isPeerRequestReply:true }), { visibleTexts:[], bgTexts:[valid] })
  assert.deepEqual(projectReceipt({ rawTexts:[artifact], isNonUserOwnTurn:false, ownBotChat:true }), { visibleTexts:[artifact], bgTexts:[] })
  assert.deepEqual(splitReceipt([{ kind:'text', text:artifact }]).tailTexts, [artifact])
})

test('one question reply shares its step grouping key only while the same answer is current', async () => {
  const { patrolInputs } = await import('../src/client/text.js')
  const answer = { seq: 8, callId: 'ask1', outcome: 'answered' }
  const key = data => patrolInputs(3, undefined, [], undefined, undefined, () => [{ data }])[0].source
  const initial = key(answer)
  assert.equal(initial.kind, 'user-question-reply')
  assert.equal(new Set(Array.from({ length: 2930 }, () => key(answer))).size, 1)
  assert.equal(key(answer), initial)
  assert.notEqual(key({ ...answer }), initial)
  answer.outcome = 'cancelled'
  assert.notEqual(key(answer), initial)
  assert.equal(initial.outcome, 'answered')
  const changed = key(answer)
  answer.callId = 'ask2'
  assert.notEqual(key(answer), changed)
  answer.source = { kind: 'user' }
  assert.equal(key(answer), answer.source)
})

test('真人私聊的独立 [PASS] 归入工作步骤，保留正文、引用和侧栏预览', async () => {
  const { cells, renderIn } = await loadCellsEnv()
  const { publicTurnContent, previewOf } = await import('../src/client/text.js')
  const bot = { id: 'b', name: 'Bot' }
  const roster = { bots: [bot], byId: { b: bot }, roomsById: {}, exchangeTurns: {}, prefs: {} }
  const text = value => ({ kind: 'text', text: value })
  const user = [{ seq: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '请核对' }] }]
  const body = '核'.repeat(374)
  const prior = { turn: 1, step: 6, status: 'settled', finalNode: { seq: 6 }, blocks: [text(body), { kind: 'tool-call', name: 'read_file' }] }
  const tool = { root: { turn: 1, kind: 'tool-result', callId: 'c', name: 'read_file', argsRaw: '{}', callSeq: 7, seq: 8 } }
  const literal = 'Delivery notes in Example.js\n\n引用 [PASS]。\n\n~~~txt\n[PASS]\n~~~'
  for (const [status, previous, tail, visible, count] of [
    ['running', true, ['[PA'], [body], 0],
    ['running', true, [' [PASS]\n'], [body], 0],
    ['settled', true, [' [PASS]\n'], [body], 1],
    ['settled', false, ['[PASS]'], [], 1],
    ['settled', false, [literal, '[PASS]'], [literal], 1],
    ['running', false, ['[PASS] is quoted'], ['[PASS] is quoted'], 0],
  ]) {
    const last = { turn: 1, step: 9, status, blocks: [{ kind: 'reasoning', text: '核对' }, ...tail.map(text)] }
    if (status === 'settled') last.finalNode = { seq: 9 }
    const steps = previous ? [prior, last] : [last], tools = previous ? [tool] : []
    const location = { turn: { turn: 1, status: status === 'running' ? 'open' : 'closed' } }
    const hooks = { sessionId: 'b', useRoster: pick => pick(roster), useUi: pick => pick({}), useTurnContext: () => [],
      useTurnTrigger: () => [], useTurnUser: () => user, useTurnSteps: () => steps, useTurnTools: () => tools, actions: { noteLive() {} } }
    const trees = [...steps, ...tools].map(data => {
      const key = String(data.step ?? 'tool')
      return renderIn(key, () => (data.root ? cells.ToolCell : cells.AssistantCell)({ ...hooks, node: { key, data, location } })).tree
    })
    const nodes = name => trees.flatMap(tree => findAll(tree, n => n.type?.name === name))
    assert.deepEqual(nodes('Bubbles').flatMap(n => [...n.props.texts]), visible)
    const folds = nodes('StepActivityFold')
    assert.deepEqual(folds.flatMap(n => n.props.notes.map(note => note.text)), count ? ['[PASS]'] : [])
    if (count) assert.equal(renderIn('fold', () => cells.StepActivityFold(folds[0].props)).tree.props['data-own-note-preview'], '')
    const data = { user, 'assistant-step': steps, 'tool-call': tools }
    const chat = { nodes: { turnDataSource: (_, kind) => ({ getSnapshot: () => data[kind] ?? [] }) } }
    const result = publicTurnContent(chat, 1, roster, 'b')
    assert.equal(result.response, visible.at(-1) ?? '')
    const list = { byId: { b: { projectionValues: { turnOutline: [{ turn: 1, response: '[PASS]' }] } } } }
    assert.equal(previewOf(list, 'b', [], [], () => result), (visible.at(-1) ?? '请核对').replace(/\s+/g, ' '))
  }
})
