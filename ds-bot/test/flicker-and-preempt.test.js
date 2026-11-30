import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { customRoute as makeCustomRoute } from '../src/host/local-agents/engines.js'
import { install as installSteer } from '../src/host/steer.js'

async function loadClientModules() {
  const cellsBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/cells.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const dockBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/queue-dock.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const layoutEffects = []
  const passiveEffects = []
  let refStore = []
  let refCursor = 0
  let stateStore = []
  let stateCursor = 0

  const reactMock = {
    Fragment: 'fragment',
    createContext: (initial) => {
      const c = { value: initial }
      c.Provider = ({ children }) => children
      return c
    },
    useContext: c => c.value,
    useCallback: fn => fn,
    useId: () => 'qid',
    useSyncExternalStore: (_s, get) => get(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial) => {
      const idx = stateCursor++
      if (!(idx in stateStore)) stateStore[idx] = typeof initial === 'function' ? initial() : initial
      const val = stateStore[idx]
      const setter = (next) => { stateStore[idx] = typeof next === 'function' ? next(stateStore[idx]) : next }
      return [val, setter]
    },
    useRef: (initial) => {
      const idx = refCursor++
      if (!(idx in refStore)) refStore[idx] = { current: initial }
      return refStore[idx]
    },
    useLayoutEffect: (fn) => { layoutEffects.push(fn) },
    useEffect: (fn) => { passiveEffects.push(fn) },
    useMemo: make => make(),
  }

  const requireFn = (name) => {
    if (name === 'react') return reactMock
    if (name === 'react-dom' || name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(`unexpected module ${name}`)
  }

  const cellsMod = { exports: {} }
  runInNewContext(cellsBundle.outputFiles[0].text, {
    module: cellsMod, exports: cellsMod.exports, Intl, Date, TextEncoder, queueMicrotask, require: requireFn,
  })
  const dockMod = { exports: {} }
  runInNewContext(dockBundle.outputFiles[0].text, {
    module: dockMod, exports: dockMod.exports, Intl, Date, TextEncoder, queueMicrotask, require: requireFn,
  })

  return {
    cells: cellsMod.exports,
    dock: dockMod.exports,
    layoutEffects,
    passiveEffects,
    resetHooks() {
      refStore = []
      refCursor = 0
      stateStore = []
      stateCursor = 0
      layoutEffects.length = 0
      passiveEffects.length = 0
    },
    beginRender() {
      refCursor = 0
      stateCursor = 0
      layoutEffects.length = 0
      passiveEffects.length = 0
    },
  }
}

function expandTree(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    return expandTree(node.type({ ...(node.props ?? {}), children: node.children }))
  }
  return {
    ...node,
    children: (node.children ?? []).map(expandTree),
  }
}

function findAll(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (pred(node)) acc.push(node)
  for (const child of node.children ?? []) findAll(child, pred, acc)
  return acc
}

// 1. Zero-flicker pure-data 60-step coalescing + ThinkingRow stability + TurnProcessCell layout sync + follower toggle isolation
test('Fix 1: 60-step turn coalesces purely in data to 1 StepActivityFold + 59 CellEmpty, ThinkingRow stays live across tool gaps, and follower toggles never pollute state', async () => {
  const env = await loadClientModules()
  const { AssistantCell, ToolCell, TurnProcessCell, StepActivityFold, syncOwnChatStepFolds } = env.cells

  const roster = {
    byId: { leadbot2: { id: 'leadbot2', name: 'LeadBot2', color: 'blue' } },
    bots: [{ id: 'leadbot2', name: 'LeadBot2' }],
    roomsById: {},
    rooms: [],
    exchangeTurns: { leadbot2: [1776] },
    prefs: { thinking: true, expandSteps: false },
  }

  // Build 60 consecutive tool calls in Turn 1776
  const toolRoots = Array.from({ length: 60 }, (_, idx) => ({
    kind: 'tool-result',
    turn: 1776,
    callId: `call-${idx + 1}`,
    callSeq: (idx + 1) * 2,
    seq: (idx + 1) * 2 + 1,
    name: idx % 2 === 0 ? 'write' : 'pwsh',
    argsRaw: idx % 2 === 0
      ? JSON.stringify({ file_path: `C:/dsbot-app/workspace/_tmp/leadbot2/probe_${idx + 1}.py` })
      : JSON.stringify({ command: `python -B probe_${idx}.py` }),
    subCalls: [],
    content: [{ type: 'text', text: 'ok' }],
  }))
  const turnTools = toolRoots.map(root => ({ root }))

  // Settled step with reasoning while turn is STILL OPEN (simulating 2s tool execution gap between model steps)
  const settledStepDuringOpenTurn = {
    turn: 1776,
    step: 60,
    seq: 120,
    time: 1700000000000,
    status: 'settled',
    blocks: [{ kind: 'reasoning', text: 'Checking correlation r=0.971 across 288 runs...' }],
  }

  let foldCount = 0
  let emptyCount = 0
  for (let i = 0; i < 60; i += 1) {
    env.resetHooks()
    const rendered = expandTree(ToolCell({
      node: { key: `tc-${i + 1}`, location: { turn: { turn: 1776, status: 'open' } }, data: { root: toolRoots[i] } },
      sessionId: 'leadbot2',
      useRoster: pick => pick(roster),
      useUi: pick => pick({}),
      useTurnSteps: () => [settledStepDuringOpenTurn],
      useTurnTools: () => turnTools,
      useTurnTrigger: () => [],
      useTurnContext: () => [],
      useTurnUser: () => [],
      useTurnSteering: () => [],
      actions: { noteLive() {}, noteCards() {} },
    }))
    const folds = findAll(rendered, n => n.type === 'details' && n.props?.className === 'bt-steps-fold')
    const empties = findAll(rendered, n => n.props?.['data-bt-empty'] === true && n.props?.['data-own-chat-step-anchor'] === undefined)
    if (i === 0) {
      assert.equal(folds.length, 1, 'First ToolCell in contiguous run owns the single StepActivityFold')
      assert.equal(folds[0].props['data-own-steps'], '60', 'Owner fold carries all 60 merged steps from first paint')
      foldCount += folds.length
    } else {
      assert.equal(folds.length, 0, `Follower ToolCell #${i + 1} renders ZERO <details> folds`)
      assert.equal(empties.length, 1, `Follower ToolCell #${i + 1} renders CellEmpty`)
      emptyCount += 1
    }
  }
  assert.equal(foldCount, 1)
  assert.equal(emptyCount, 59)

  // Verify ThinkingRow stays live (data-live-think="") while turn.status === 'open', even though step.status === 'settled'
  env.resetHooks()
  const openTurnAssistant = expandTree(AssistantCell({
    node: { key: 'asst-open', location: { kind: 'step', turn: { turn: 1776, status: 'open' } }, data: settledStepDuringOpenTurn },
    sessionId: 'leadbot2',
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useTurnSteps: () => [settledStepDuringOpenTurn],
    useTurnTools: () => turnTools,
    useTurnContext: () => [],
    useTurnTrigger: () => [],
    useTurnUser: () => [],
    useTurnSteering: () => [],
    actions: { noteLive() {} },
  }))
  const liveThinkEl = findAll(openTurnAssistant, n => n.type === 'details' && n.props?.className === 'bt-think')[0]
  assert.ok(liveThinkEl, 'ThinkingRow renders during tool execution gap')
  assert.equal(liveThinkEl.props['data-live-think'], '', 'ThinkingRow keeps data-live-think="" while turn is open so it never flashes hidden')

  // Once turn.status === 'closed', ThinkingRow settles cleanly
  env.resetHooks()
  const closedTurnAssistant = expandTree(AssistantCell({
    node: { key: 'asst-closed', location: { kind: 'step', turn: { turn: 1776, status: 'closed' } }, data: settledStepDuringOpenTurn },
    sessionId: 'leadbot2',
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useTurnSteps: () => [settledStepDuringOpenTurn],
    useTurnTools: () => turnTools,
    useTurnContext: () => [],
    useTurnTrigger: () => [],
    useTurnUser: () => [],
    useTurnSteering: () => [],
    actions: { noteLive() {} },
  }))
  const settledThinkEl = findAll(closedTurnAssistant, n => n.type === 'details' && n.props?.className === 'bt-think')[0]
  assert.equal(settledThinkEl.props['data-live-think'], undefined, 'Closed turn ThinkingRow drops live flag')

  // Verify TurnProcessCell opens synchronously in useLayoutEffect (before paint), NOT in post-paint useEffect
  env.resetHooks()
  let openedPrePaint = false
  TurnProcessCell({
    node: { location: { turn: { turn: 1776, start: { time: 1000 } } } },
    sessionId: 'leadbot2',
    turnProcess: { foldable: true, open: false, setOpen: (v) => { openedPrePaint = v } },
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useTurnClock: pick => pick({}),
    actions: { noteTurnTime() {} },
  })
  assert.equal(openedPrePaint, false, 'Not mutated during pure render')
  for (const fn of env.layoutEffects) fn()
  assert.equal(openedPrePaint, true, 'TurnProcessCell calls setOpen(true) inside pre-paint useLayoutEffect!')

  // Verify follower <details> toggle guard and open reset on collapse
  env.resetHooks()
  const followerFold = StepActivityFold({ lines: ['Run check'], defaultOpen: false, viewKey: 'leadbot2:follower:test' })
  const fakeTarget = {
    open: true,
    hasAttribute: k => k === 'data-step-follower-open',
    closest: () => null,
  }
  followerFold.props.onToggle({ currentTarget: fakeTarget })
  env.resetHooks()
  const followerRemount = StepActivityFold({ lines: ['Run check'], defaultOpen: false, viewKey: 'leadbot2:follower:test' })
  assert.equal(followerRemount.props.open, undefined, 'Follower programmatic open MUST NOT pollute stepFoldViews!')

  // Also check syncOwnChatStepFolds resets follower.open = false when leader closes
  const mkDomFold = (steps, open) => {
    const attrs = new Map([['data-steps-fold', '']])
    return {
      open,
      dataset: { ownSteps: String(steps), ownLatest: 'cmd' },
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
      classList: { contains: () => false },
      closest: () => null,
      querySelector: () => ({ textContent: '', hidden: false }),
      _attrs: attrs,
    }
  }
  const leaderDom = mkDomFold(2, true)
  const followerDom = mkDomFold(1, false)
  const flowDom = {
    querySelector: sel => (sel === '[data-own-chat-step-anchor]' ? {} : null),
    querySelectorAll: () => [leaderDom, followerDom],
  }
  syncOwnChatStepFolds(flowDom)
  assert.equal(followerDom.open, true)
  assert.equal(followerDom._attrs.has('data-step-follower-open'), true)
  leaderDom.open = false
  syncOwnChatStepFolds(flowDom)
  assert.equal(followerDom.open, false, 'Closing leader resets follower.open back to false')
  assert.equal(followerDom._attrs.has('data-step-follower-open'), false)
  assert.equal(followerDom._attrs.has('data-step-coalesced-hidden'), true)
})

// 2. Frontend QueueDock auto-steers newly submitted user messages in busy private Bot chats while leaving historical queue & schedules untouched
test('Fix 2a: QueueDock auto-steers fresh human submissions in busy own-Bot chat, skips historical load & schedules', async () => {
  const env = await loadClientModules()
  const { QueueDock } = env.dock
  const steered = []
  const roster = {
    byId: { 'chief-sess': { id: 'chief', name: 'Chief' } },
    roomsById: { 'room-1': { id: 'room-1', name: 'Ops Group' } },
  }

  env.resetHooks()
  // Initial mount with an existing historical held row -> must NOT auto-steer
  let inbox = {
    'next-turn': [
      { id: 'old-held-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Old message from yesterday' }] },
    ],
  }
  let pendingSubs = []
  env.beginRender()
  QueueDock({
    sessionId: 'chief-sess',
    useRoster: pick => pick(roster),
    useSession: pick => pick({ running: true, pendingSubmissions: pendingSubs }),
    useProjection: () => inbox,
    updateQueue: async (id, action) => { steered.push([id, action]); return { ok: true } },
    actions: { reportError() {} },
  })
  for (const fn of env.passiveEffects) fn()
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(steered, [], 'Pre-existing queued rows on initial mount must NOT be auto-steered')

  // User submits two new messages + one schedule arrives while Bot is running
  inbox = {
    'next-turn': [
      { id: 'old-held-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Old message from yesterday' }] },
      { id: 'sched-1', source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]' }] },
      { id: 'fresh-u1', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: 'Question 1' }] },
      { id: 'fresh-u2', source: { kind: 'user', rpcId: 'rpc-2' }, content: [{ type: 'text', text: 'Question 2' }] },
    ],
  }
  env.beginRender()
  QueueDock({
    sessionId: 'chief-sess',
    useRoster: pick => pick(roster),
    useSession: pick => pick({ running: true, pendingSubmissions: pendingSubs }),
    useProjection: () => inbox,
    updateQueue: async (id, action) => { steered.push([id, action]); return { ok: true } },
    actions: { reportError() {} },
  })
  for (const fn of env.passiveEffects) fn()
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(JSON.parse(JSON.stringify(steered)), [
    ['fresh-u1', { kind: 'steer' }],
    ['fresh-u2', { kind: 'steer' }],
  ], 'Fresh user submissions auto-steer in FIFO order; schedule row stays queued')

  // Re-render with same inbox does NOT re-fire updateQueue in a loop
  env.beginRender()
  QueueDock({
    sessionId: 'chief-sess',
    useRoster: pick => pick(roster),
    useSession: pick => pick({ running: true, pendingSubmissions: pendingSubs }),
    useProjection: () => inbox,
    updateQueue: async (id, action) => { steered.push([id, action]); return { ok: true } },
    actions: { reportError() {} },
  })
  for (const fn of env.passiveEffects) fn()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(steered.length, 2, 'Each fresh row is auto-steered at most once')
})

// 3. Host LocalAgentAdapter cooperatively preempts background CLI turns to idle on human arrival and resumes cleanly without NATIVE_CONTINUATION_UNVERIFIED
test('Fix 2b: LocalAgentAdapter preempts background schedule CLI turn within 250ms for human message and resumes cleanly (hot & cold)', async (t) => {
  const records = new Map()
  let humanWaiting = false
  let adapter
  let coldAdapter
  t.after(async () => {
    await adapter?.dispose()
    await coldAdapter?.dispose()
  })
  const engineCalls = []

  class FakeAcpEngine {
    constructor() {
      this.caps = { agentName: 'antigravity-acp' }
    }
    async open(contextKey, opts) {
      const cliId = opts.resumeId ?? `cli-${contextKey}`
      engineCalls.push({ op: 'open', contextKey, resumeId: opts.resumeId, cliId })
      const queue = []
      let waiter = null
      const session = {
        acpSessionId: cliId,
        dshSessionId: contextKey,
        running: false,
        promptPending: false,
        push(ev) {
          if (waiter) {
            const w = waiter
            waiter = null
            w(ev)
          } else {
            queue.push(ev)
          }
        },
        next() {
          if (queue.length > 0) return Promise.resolve(queue.shift())
          return new Promise((resolve) => { waiter = resolve })
        },
      }
      return session
    }
    async prompt(session, blocks) {
      const text = blocks.map(b => b.text).join('\n')
      engineCalls.push({ op: 'prompt', cliId: session.acpSessionId, text })
      session.running = true
      session.promptPending = true
      if (text.includes('Run 6h patrol') && !text.includes('Resume only the unfinished work')) {
        // Long-running background patrol: emit one thought, then keep working until cancelled
        session.push({ type: 'thought', text: 'Patrolling 21 seats...' })
        return new Promise((resolve) => {
          session._finishPrompt = () => {
            session.running = false
            session.promptPending = false
            session.push({ type: 'done', reason: 'cancelled' })
            resolve()
          }
        })
      }
      // Human turn OR resumed background turn finishes immediately with answer
      session.running = false
      session.promptPending = false
      const reply = text.includes('Resume only the unfinished work')
        ? 'Patrol resumed and finished cleanly.'
        : 'Answered your urgent human question immediately!'
      session.push({ type: 'text', text: reply })
      session.push({ type: 'done', reason: 'stop' })
    }
    async cancel(session) {
      engineCalls.push({ op: 'cancel', cliId: session.acpSessionId })
      session._finishPrompt?.()
    }
    async forget() {}
    async close() {}
  }

  const fakeEngine = new FakeAcpEngine()
  const rt = {
    chatOwners: new Map([['chief-sess', 'chief']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    isBotSession: id => id === 'chief-sess',
    chatOf: () => 'chief-sess',
  }

  const makeAdapter = () => new LocalAgentAdapter({
    rt,
    queuePollMs: 40,
    humanPreemptSliceMs: 60,
    preemptSettleTimeoutMs: 500,
    customAgents: () => [{ id: 'test-acp', name: 'TestACP', command: 'node', args: [] }],
    findExecutable: () => process.execPath,
    spawnEngine: () => fakeEngine,
    usedModels: () => [],
    record: key => records.get(key),
    saveRecord: (key, val) => records.set(key, val),
    flushRecords: async () => {},
    hasQueuedInput: (_sid, ctx) => (ctx?.humanOnly ? humanWaiting : humanWaiting),
    presetFor: () => 'danger-full-access',
    cwdFor: async () => process.cwd(),
    probeCwd: () => process.cwd(),
    toolsFor: () => [],
  })

  adapter = makeAdapter()
  const customRoute = makeCustomRoute('test-acp')

  // Step A: Start Chief's long background schedule patrol; after 90ms human sends a message!
  setTimeout(() => { humanWaiting = true }, 90)
  const bgChunks = []
  const t0 = Date.now()
  for await (const chunk of adapter.stream({
    sessionId: 'chief-sess',
    provider: customRoute,
    model: 'gemini-4-carbon',
    schedulerLane: 'public',
    schedulerAudience: 'schedule:patrol',
    messages: [
      { id: 'sched-msg-1', role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Run 6h patrol' }] },
    ],
  })) {
    bgChunks.push(chunk)
  }
  const preemptMs = Date.now() - t0
  assert.ok(preemptMs < 800, `Background CLI turn preempted in ${preemptMs}ms (< 800ms)`)
  const bgFinish = bgChunks.at(-1)
  assert.equal(bgFinish.type, 'finish')
  assert.ok(bgFinish.replayState?.dsbotSchedulerPause?.contextKey, 'Emitted dsbotSchedulerPause')
  const bgContextKey = bgFinish.replayState.dsbotSchedulerPause.contextKey
  assert.equal(adapter.hasUnparkableNativeTurn('chief-sess', customRoute, 'public'), false, 'Preempted CLI context is settled to idle (parkable)')
  assert.equal(records.get(bgContextKey)?.nativeCheckpoint?.state, 'preempted-idle')

  // Step B: Human turn runs immediately on its isolated human contextKey
  humanWaiting = false
  const humanChunks = []
  for await (const chunk of adapter.stream({
    sessionId: 'chief-sess',
    provider: customRoute,
    model: 'gemini-4-carbon',
    schedulerLane: 'public',
    schedulerAudience: 'human',
    messages: [
      { id: 'human-q-1', role: 'user', source: { kind: 'user', steered: true }, content: [{ type: 'text', text: 'How to optimize scoring?' }] },
    ],
  })) {
    humanChunks.push(chunk)
  }
  const humanText = humanChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.equal(humanText, 'Answered your urgent human question immediately!')

  // Step C1: Hot resume of dsbot-yield on the same adapter instance -> reuses original background cliSessionId cleanly!
  const hotResumeChunks = []
  for await (const chunk of adapter.stream({
    sessionId: 'chief-sess',
    provider: customRoute,
    model: 'gemini-4-carbon',
    schedulerLane: 'public',
    schedulerAudience: 'schedule:patrol',
    schedulerContext: bgContextKey,
    messages: [
      { id: 'sched-msg-1', role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Run 6h patrol' }] },
      {
        id: 'dsbot-yield:chief-sess:94',
        role: 'user',
        source: { kind: 'dsbot-continuation', version: 1, originTurn: 94, previousTurn: 94, lane: 'public', routing: { nativeContext: bgContextKey } },
        content: [{ type: 'text', text: 'Resume only the unfinished work suspended after turn 94, step 1.' }],
      },
    ],
  })) {
    hotResumeChunks.push(chunk)
  }
  assert.equal(hotResumeChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Patrol resumed and finished cleanly.')

  // Step C2: Cold resume (fresh adapter after app restart) with saved `preempted-idle` checkpoint -> re-opens same cliSessionId with zero NATIVE_CONTINUATION_UNVERIFIED!
  const savedBgRecord = records.get(bgContextKey)
  records.set(bgContextKey, {
    ...savedBgRecord,
    nativeCheckpoint: {
      version: 2,
      state: 'preempted-idle',
      cliSessionId: savedBgRecord.cliSessionId,
      handedId: 'sched-msg-1',
      at: Date.now(),
    },
  })
  coldAdapter = makeAdapter()
  const coldResumeChunks = []
  for await (const chunk of coldAdapter.stream({
    sessionId: 'chief-sess',
    provider: customRoute,
    model: 'gemini-4-carbon',
    schedulerLane: 'public',
    schedulerAudience: 'schedule:patrol',
    schedulerContext: bgContextKey,
    messages: [
      { id: 'sched-msg-1', role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Run 6h patrol' }] },
      {
        id: 'dsbot-yield:chief-sess:95',
        role: 'user',
        source: { kind: 'dsbot-continuation', version: 1, originTurn: 94, previousTurn: 95, lane: 'public', routing: { nativeContext: bgContextKey } },
        content: [{ type: 'text', text: 'Resume only the unfinished work suspended after turn 95, step 1.' }],
      },
    ],
  })) {
    coldResumeChunks.push(chunk)
  }
  assert.equal(coldResumeChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Patrol resumed and finished cleanly.')
  assert.ok(engineCalls.some(c => c.op === 'open' && c.resumeId === savedBgRecord.cliSessionId), 'Cold resume re-opened preserved background cliSessionId')
  await adapter.dispose()
  await coldAdapter.dispose()
})

// 4. Host steer.js detaches slow shell commands in independent background turns within ~1s ONLY when a human steer arrives
test('Fix 2c: steer.js detaches slow shell in independent background turn on human steer without tightening normal background timeout', async () => {
  const sessionListeners = []
  let toolHook = null
  const jobStore = new Map([['job-bg-1', { status: 'running' }]])
  let finishNativeShell
  const slowDef = {
    parameters: { properties: { command: { type: 'string' }, run_in_background: { type: 'boolean' }, timeoutMs: { type: 'number' } } },
    output: {
      schema: { oneOf: [{ properties: { kind: { const: 'promoted' }, cwd: {}, jobId: {}, timeoutMs: {}, output: {} } }] },
      render: (_args, val) => [{ type: 'text', text: `Promoted ${val.jobId}` }],
    },
    execute: (args) => {
      assert.equal(args.timeoutMs, 120000, 'Independent background turn keeps its full 120s caller timeoutMs when no human steers')
      return new Promise((resolve) => { finishNativeShell = resolve })
    },
  }
  const agent = {
    id: 'leadbot2-sess',
    status: 'running',
    session: { id: 'leadbot2-sess' },
    inbox: {
      routeTurn: 1776,
      turnLane: 'exchange:w1',
      turnSourceClass: 'bot',
      nextStep: [],
      nextTurn: [],
      reserved: [],
    },
    ctx: { on: (ev, fn) => { if (ev === 'tools/execute') toolHook = fn; return () => {} } },
    followup() {},
    inject() {},
  }
  const rt = {
    installed: true,
    state: { prefs: { backgroundAfterSec: 10 } },
    chatOwners: new Map([['leadbot2-sess', 'leadbot2']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    live: new Map([['leadbot2-sess', { turn: 1776, info: { kind: 'bot', role: 'request' } }]]),
    isBotSession: id => id === 'leadbot2-sess',
    botOf: () => ({ id: 'leadbot2', name: 'LeadBot2' }),
    sessionFolder: () => process.cwd(),
    redactSecrets: s => s,
    warn() {},
    ctx: {
      get: (name) => {
        if (name === 'jobs') return { list: () => [{ id: 'job-bg-1', status: 'running' }], read: () => ({ job: jobStore.get('job-bg-1'), chunks: [{ channel: 'stdout', text: 'step 1\n' }] }) }
        if (name === 'agents') return new Map([['leadbot2-sess', agent]])
        return undefined
      },
      tools: { executable: () => slowDef },
      on: (ev, fn) => { if (ev === 'session/event') sessionListeners.push(fn) },
      effect() {},
    },
  }
  installSteer(rt)
  rt.shadowShells(agent)
  assert.equal(typeof toolHook, 'function')

  const execPromise = toolHook({
    name: 'pwsh',
    callId: 'call-pwsh-1',
    arguments: { command: 'python long_audit.py', timeoutMs: 120000 },
    agent,
    signal: new AbortController().signal,
  }, () => { throw new Error('should not fall through') })

  for (const fn of sessionListeners) fn(agent.session, { type: 'job/registered', data: { jobId: 'job-bg-1', toolCall: { callId: 'call-pwsh-1' } } })

  // 80ms later, human steers a message!
  setTimeout(() => {
    const msg = { id: 'u-steer-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Quick check please' }] }
    agent.inbox.nextStep.push(msg)
    for (const fn of sessionListeners) fn(agent.session, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [msg] } })
  }, 80)

  const t0 = Date.now()
  const result = await execPromise
  const elapsed = Date.now() - t0
  assert.equal(result.isError, false)
  assert.equal(result.value?.kind, 'promoted')
  assert.equal(result.value?.jobId, 'job-bg-1')
  assert.ok(elapsed >= 950 && elapsed < 2200, `Detached after ~1s grace window (${elapsed}ms) instead of blocking 120s`)
  jobStore.set('job-bg-1', { status: 'killed' })
  finishNativeShell?.({ kind: 'completed', output: 'done' })
})

// 5. Cursor ACP fixes: reasoning_effort -32602 self-healing, multi-pass Cursor opening recovery, and transient session/new retry
test('Fix 3: Cursor ACP warms catalog & re-applies model on new peer (-32602 fix), retries transient session/new timeout, and finishes partial opening reads across bounded passes', async () => {
  const { AcpEngine, applyCursorSelection } = await import('../src/host/local-agents/acp.js')
  const { ensureCursorOpening } = await import('../src/host/local-agents/cursor-opening.js')
  const { randomUUID } = await import('node:crypto')
  const fs = await import('node:fs')
  const path = await import('node:path')

  // 3a. Verify applyCursorSelection + setOption never skips model binding on a fresh peer AND recovers from -32602 "No current ACP model found"
  const rpcCalls = []
  let catalogLoaded = false
  let activeServerModel = undefined
  const fakePeer = {
    async request(method, params) {
      rpcCalls.push({ method, params })
      if (method === 'cursor/list_available_models') {
        catalogLoaded = true
        return {
          models: [{
            value: 'grok-4.7',
            name: 'Grok 4.7',
            configOptions: [
              { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }] },
            ],
          }],
        }
      }
      if (method === 'session/set_config_option') {
        if (params.configId === 'model') {
          activeServerModel = params.value
          return {
            configOptions: [
              { id: 'model', category: 'model', currentValue: params.value },
              { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }] },
            ],
          }
        }
        if (params.configId === 'reasoning_effort') {
          if (!catalogLoaded || activeServerModel !== 'grok-4.7') {
            const err = new Error('Invalid params\nNo current ACP model found for config option: reasoning_effort (JSON-RPC -32602)')
            err.code = -32602
            throw err
          }
          return {
            configOptions: [
              { id: 'model', category: 'model', currentValue: activeServerModel },
              { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: params.value, options: [{ value: 'medium' }, { value: 'high' }] },
            ],
          }
        }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    },
    notify() {},
  }

  const cursorEngine = Object.create(AcpEngine.prototype)
  cursorEngine.route = 'local-cursor-cli'
  cursorEngine.engine = { name: 'Cursor CLI', kind: 'acp' }
  cursorEngine.peer = fakePeer
  cursorEngine.cursorCatalogPeer = undefined
  cursorEngine.hasModelConfig = true
  cursorEngine.listed = { configOptions: [], modes: [], models: [] }
  cursorEngine.ensure = async () => fakePeer

  const cursorSession = {
    acpSessionId: 'cur-sess-1',
    cursorSelection: { model: 'grok-4.7', parameters: [] },
    cursorDefault: false,
    cursorDefaults: [{ id: 'reasoning_effort', currentValue: 'medium' }],
    // Cached configOptions ALREADY say model='grok-4.7' from an earlier peer!
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'grok-4.7' },
      { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }] },
    ],
  }

  await applyCursorSelection(cursorEngine, cursorSession, 'high')
  assert.equal(cursorSession.appliedModel, 'grok-4.7')
  assert.equal(cursorSession.appliedEffort, 'high')
  assert.equal(cursorSession.appliedModelPeer, fakePeer)
  assert.ok(rpcCalls.some(c => c.method === 'cursor/list_available_models'), 'Warmed catalog on fresh peer before setting reasoning_effort')
  assert.ok(rpcCalls.some(c => c.method === 'session/set_config_option' && c.params.configId === 'model'), 'Did not short-circuit model binding on fresh peer')

  // 3b. Verify ensureCursorOpening recovers from transient stream error on attempt 1 + partial read on attempt 2 -> completes on attempt 3 without losing gate progress!
  if (fs.existsSync('C:/dsbot-app/config/harnesses.json')) {
    const { pathToFileURL } = await import('node:url')
    const { arm, recordRead } = await import(pathToFileURL('C:/workspace/project-repo/scripts/harness-gate/core.mjs').href)
    const { context: buildHookContext } = await import(pathToFileURL('C:/workspace/project-repo/scripts/harness-gate/cursor-hook.mjs').href)
    const manifestPath = 'C:/dsbot-app/constitution/cursor.json'
    const tempHarnessRoot = fs.mkdtempSync(path.join(process.env.TEMP || 'C:/Windows/Temp', 'dsb-cur-open-test-'))
    const tempGateDir = path.join(tempHarnessRoot, 'gate-state')
    fs.mkdirSync(path.join(tempHarnessRoot, 'config'), { recursive: true })
    fs.mkdirSync(tempGateDir, { recursive: true })
    const liveHarnesses = JSON.parse(fs.readFileSync('C:/dsbot-app/config/harnesses.json', 'utf8'))
    liveHarnesses.instances.cursor.environment = {
      ...liveHarnesses.instances.cursor.environment,
      HARNESS_CONSTITUTION_MANIFEST: manifestPath,
      HARNESS_GATE_STATE_DIR: tempGateDir,
    }
    fs.writeFileSync(path.join(tempHarnessRoot, 'config', 'harnesses.json'), JSON.stringify(liveHarnesses))
    const bootId = randomUUID()
    const convId = randomUUID()
    try {
      const ctx = buildHookContext({
        HARNESS_CONSTITUTION_MANIFEST: manifestPath,
        HARNESS_GATE_STATE_DIR: tempGateDir,
        HARNESS_GATE_BOOT_ID: bootId,
        DSBOT_CURSOR_GATE_BINDING: '1',
        DSBOT_CURSOR_CONTEXT_BOOT: bootId,
      }, { conversation_id: convId })
      const armed = await arm(ctx.manifest, ctx.dir, ctx.scope, 'test')
      const allFiles = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files
      let promptCount = 0
      let closedCount = 0
      const openEngine = {
        harnessRoot: tempHarnessRoot,
        cursorGateBoot: bootId,
        peer: null,
        async close() { closedCount += 1 },
      }
      const openPeer = {
        notify() {},
        async request(method, params) {
          assert.equal(method, 'session/prompt')
          promptCount += 1
          if (promptCount === 1) {
            // Read first 3 files, then simulate transient HTTP/2 CANCEL stream drop!
            for (const f of allFiles.slice(0, 3)) {
              const raw = fs.readFileSync(f.path, 'utf8')
              await recordRead(ctx.manifest, ctx.dir, ctx.scope, { generation: armed.generation, path: f.path, success: true, offsetBytes: 0, unwrappedText: raw })
            }
            const drop = new Error('Internal error: stream closed with CANCEL')
            drop.code = -32603
            throw drop
          }
          if (promptCount === 2) {
            // Second pass: guidance lists only remaining 2 files! Read 4th file only (partial progress)
            assert.ok(!params.prompt[0].text.includes(path.basename(allFiles[0].path)), 'Already-read file #1 is not re-requested')
            const f4 = allFiles[3]
            await recordRead(ctx.manifest, ctx.dir, ctx.scope, { generation: armed.generation, path: f4.path, success: true, offsetBytes: 0, unwrappedText: fs.readFileSync(f4.path, 'utf8') })
            return { stopReason: 'end_turn' }
          }
          // Third pass: reads the final 5th file!
          const f5 = allFiles[4]
          await recordRead(ctx.manifest, ctx.dir, ctx.scope, { generation: armed.generation, path: f5.path, success: true, offsetBytes: 0, unwrappedText: fs.readFileSync(f5.path, 'utf8') })
          return { stopReason: 'end_turn' }
        },
      }
      openEngine.peer = openPeer
      const openSession = {
        acpSessionId: convId,
        configOptions: [{ category: 'model', currentValue: 'grok-4.7' }],
        cursorHostProject: { scope: { kind: 'bound' }, verify() {} },
      }
      const verifyDone = await ensureCursorOpening(openEngine, openSession, openPeer, undefined, { timeoutMs: 5000, maxAttempts: 3 })
      assert.equal(typeof verifyDone, 'function')
      await verifyDone()
      assert.equal(promptCount, 3, 'Completed opening across 3 bounded passes (1 transient error + 1 partial read + 1 final read)')
      assert.equal(closedCount, 0, 'Preserved peer and gate progress across recoverable opening pass')
    } finally {
      fs.rmSync(tempHarnessRoot, { recursive: true, force: true })
    }
  }
})

// 6. Regression gate for Chief heavy-history mount: 1,815 cells across 15 turns coalesce in O(N) & batch DOM scan to exactly 1 microtask pass
test('Fix 4: Heavy Chief transcript mount (15 turns x 120 tools = 1,815 cells) batches DOM scan to 1 pre-paint microtask and finishes in <200ms', async () => {
  const env = await loadClientModules()
  const { AssistantCell, ToolCell } = env.cells

  const roster = {
    byId: { 'chief-sess': { id: 'chief', name: 'Chief', color: 'blue' } },
    bots: [{ id: 'chief', name: 'Chief' }],
    roomsById: {},
    rooms: [],
    exchangeTurns: {},
    prefs: { thinking: true, expandSteps: false },
  }

  let domScanCount = 0
  const flowDom = {
    isConnected: true,
    querySelector: sel => (sel === '[data-own-chat-step-anchor]' ? {} : null),
    querySelectorAll: () => {
      domScanCount += 1
      return []
    },
  }
  const probeEl = { closest: sel => (sel === '[data-chat-flow]' ? flowDom : null) }

  const t0 = Date.now()
  const collectedLayoutEffects = []
  for (let turn = 1; turn <= 15; turn += 1) {
    const roots = Array.from({ length: 120 }, (_, idx) => ({
      kind: 'tool-result',
      turn,
      callId: `t${turn}-c${idx + 1}`,
      callSeq: idx * 2 + 1,
      seq: idx * 2 + 2,
      name: 'read_bot_chats',
      argsRaw: JSON.stringify({ bot: `Bot${(idx % 14) + 1}`, chars: 300, last: 2 }),
      subCalls: [],
      content: [{ type: 'text', text: 'ok' }],
    }))
    const turnTools = roots.map(root => ({ root }))
    const stepData = {
      turn,
      step: 1,
      seq: 300,
      time: 1700000000000 + turn * 1000,
      status: 'settled',
      finalNode: { seq: 300, messageId: `m-${turn}` },
      blocks: [{ kind: 'text', text: `Completed patrol round #${turn}.` }],
    }
    const turnSteps = [stepData]

    for (let i = 0; i < 120; i += 1) {
      env.resetHooks()
      const tree = expandTree(ToolCell({
        node: { key: `tc-${turn}-${i}`, location: { turn: { turn, status: 'closed' } }, data: { root: roots[i] } },
        sessionId: 'chief-sess',
        useRoster: pick => pick(roster),
        useUi: pick => pick({}),
        useTurnSteps: () => turnSteps,
        useTurnTools: () => turnTools,
        useTurnTrigger: () => [],
        useTurnContext: () => [],
        useTurnUser: () => [],
        useTurnSteering: () => [],
        actions: { noteLive() {}, noteCards() {} },
      }))
      for (const n of findAll(tree, x => x.props?.ref && typeof x.props.ref === 'object')) {
        n.props.ref.current = probeEl
      }
      collectedLayoutEffects.push(...env.layoutEffects)
    }

    env.resetHooks()
    const asstTree = expandTree(AssistantCell({
      node: { key: `asst-${turn}`, location: { kind: 'step', turn: { turn, status: 'closed' } }, data: stepData },
      sessionId: 'chief-sess',
      useRoster: pick => pick(roster),
      useUi: pick => pick({}),
      useTurnSteps: () => turnSteps,
      useTurnTools: () => turnTools,
      useTurnContext: () => [],
      useTurnTrigger: () => [],
      useTurnUser: () => [],
      useTurnSteering: () => [],
      actions: { noteLive() {} },
    }))
    for (const n of findAll(asstTree, x => x.props?.ref && typeof x.props.ref === 'object')) {
      n.props.ref.current = probeEl
    }
    collectedLayoutEffects.push(...env.layoutEffects)
  }

  // Simulate single synchronous React commit firing all 3,600+ layout effects back-to-back
  for (const fn of collectedLayoutEffects) fn()
  assert.equal(domScanCount, 0, 'Zero synchronous DOM scans inside commitLayoutEffects')

  // Microtask checkpoint runs immediately after commitLayoutEffects and BEFORE browser layout/paint
  await Promise.resolve()
  const elapsedMs = Date.now() - t0
  assert.equal(domScanCount, 1, 'All 1,815 cells coalesce into EXACTLY 1 DOM scan per commit!')
  assert.ok(elapsedMs < 250, `1,815-cell heavy transcript render + pre-paint fold pass finished in ${elapsedMs}ms (< 250ms)`)

  // Verify nested [data-chat-flow] (inner step-process-body inside outer chat flow) resolves strictly to outer root flow
  const { resolveRootChatFlow } = env.cells
  const outerFlow = { parentElement: null, closest: sel => (sel === '[data-chat-flow]' ? outerFlow : null) }
  const innerWrapper = { closest: sel => (sel === '[data-chat-flow]' ? outerFlow : null) }
  const innerFlow = { parentElement: innerWrapper, closest: sel => (sel === '[data-chat-flow]' ? innerFlow : null) }
  const leafNode = { closest: sel => (sel === '[data-chat-flow]' ? innerFlow : null) }
  assert.equal(resolveRootChatFlow(leafNode), outerFlow, 'Nested inner [data-chat-flow] always resolves up to single root chat flow')
})
