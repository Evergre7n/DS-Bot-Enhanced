// Regression tests for DS Bot Enhanced v18.45.32–v18.45.35:
// - Graceful-shutdown post-cancel settle phase & mid-step interruptedBlocks durability
// - Parallel LocalAgentAdapter.dispose() teardown
// - Steer preemption race fix (drain finally stopTurn + case 'error' steeredPreempt queue resume)
// - Terminal ACP_SESSION_BUSY live recycling & markShutdownYieldCheckpoint()
// - Antigravity 5h Individual quota reached banner detection (clean + after-steps + quoted anti-false-positive)
// - Group memory tidy keeper session binding & resume.js aborted(disposed)/dedup/logOf cut retry
// - acp-effort.mjs 503 no healthy upstream transport normalization & maximumAcpContext()
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { maximumAcpContext, selectMaximumAcpContext } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { beginNativeStatusWitness, createAntigravityPromptOutput } from '../src/host/local-agents/antigravity-status.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('v18.45.35: shutdown-drain awaits post-cancel settle to flush mid-step interruptedBlocks before dispose', async () => {
  const { createShutdownDrain, shutdownBudgets } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-dsh-shutdown-drain/shutdown-drain.js')).href
  )

  const def = shutdownBudgets({})
  assert.equal(def.drainMs, 8000)
  assert.equal(def.disposeMs, 9000)
  assert.equal(def.totalMs, 17000)

  const assembler = new BlockAssembler()
  assembler.push({ type: 'block-start', index: 0, blockType: 'text' })
  assembler.push({ type: 'text-delta', index: 0, text: 'Milestone progress update streamed mid-step.' })
  assembler.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'Milestone progress update streamed mid-step.' } })
  assembler.push({ type: 'block-start', index: 1, blockType: 'reasoning' })
  assembler.push({ type: 'reasoning-delta', index: 1, text: 'Waiting on background timer...\n' })

  const abortCtrl = new AbortController()
  const journal = []
  let flushed = false
  const activityDone = new Promise(resolve => {
    abortCtrl.signal.addEventListener('abort', () => {
      setTimeout(() => {
        journal.push({ type: 'assistant/message', interrupted: true, content: assembler.interruptedBlocks() })
        journal.push({ type: 'step/end' })
        journal.push({ type: 'turn/end', reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
        resolve()
      }, 25)
    }, { once: true })
  })

  const reports = []
  const drain = createShutdownDrain({
    environment: { DSH_NORMAL_DRAIN_MS: '50' },
    report: v => reports.push(v),
  })
  drain.register({
    begin: () => journal.push({ type: 'shutdown-drain', phase: 'begin' }),
    drain: () => new Promise(() => {}),
    cancel: () => abortCtrl.abort({ kind: 'disposed' }),
    settle: async () => {
      await activityDone
      await new Promise(r => setTimeout(r, 15))
      flushed = journal.some(e => e.type === 'assistant/message' && e.interrupted === true)
    },
  })

  await drain.stop()
  assert.equal(reports.length, 1)
  assert.equal(reports[0].reason, 'deadline')
  assert.equal(flushed, true)
  const msg = journal.find(e => e.type === 'assistant/message')
  assert.ok(msg?.content?.some(b => b.type === 'text' && b.text.includes('Milestone progress update')))
})

test('v18.45.35: freeze mode caps stalled settle hooks within bounded timeout and patched-agent-loop wires settleShutdownCancel', async () => {
  const { createShutdownDrain } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-dsh-shutdown-drain/shutdown-drain.js')).href
  )
  const drain = createShutdownDrain({ environment: {}, report: () => {} })
  let cancelled = false
  drain.register({
    begin: () => {},
    cancel: () => { cancelled = true },
    settle: () => new Promise(() => {}),
  })
  const t0 = Date.now()
  await drain.stop({ mode: 'freeze' })
  const elapsed = Date.now() - t0
  assert.equal(cancelled, true)
  assert.ok(elapsed >= 1050 && elapsed < 2500, `expected bounded ~1.2s freeze settle, got ${elapsed}ms`)

  const loopSrc = fs.readFileSync(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-agent-loop/index.js'), 'utf8')
  assert.ok(loopSrc.includes('settle: () => this.settleShutdownCancel()'))
  const idx = loopSrc.indexOf('async settleShutdownCancel()')
  assert.ok(idx > 0)
  const body = loopSrc.slice(idx, idx + 240)
  assert.ok(body.indexOf('await this.whenIdle()') > 0 && body.indexOf('await this.ctx.sessions.flush(this.session)') > body.indexOf('await this.whenIdle()'))
})

test('v18.45.35: LocalAgentAdapter.dispose() closes lives and engines concurrently', async () => {
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    record: () => ({}),
    saveRecord: () => {},
    flushRecords: async () => {},
    presetFor: () => 'default',
    rt: {},
  })
  let closedLives = 0
  let closedEngines = 0
  adapter.live = new Map(Array.from({ length: 6 }, (_, i) => [`k${i}`, { id: i }]))
  adapter.closeLive = async () => { await new Promise(r => setTimeout(r, 120)); closedLives += 1 }
  adapter.engines = new Map(Array.from({ length: 6 }, (_, i) => [`e${i}`, { close: async () => { await new Promise(r => setTimeout(r, 120)); closedEngines += 1 } }]))

  const t0 = Date.now()
  await adapter.dispose()
  const elapsed = Date.now() - t0
  assert.equal(closedLives, 6)
  assert.equal(closedEngines, 6)
  assert.equal(adapter.engines.size, 0)
  assert.ok(elapsed < 600, `expected parallel dispose <600ms, got ${elapsed}ms`)
})

test('v18.45.34: drain() finally fallback stopTurn, steeredPreempt error queue resume, ACP_SESSION_BUSY recycle & shutdown yield checkpoint', async () => {
  const saved = new Map()
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    record: k => saved.get(k),
    saveRecord: (k, v) => saved.set(k, v),
    flushRecords: async () => {},
    presetFor: () => 'default',
    rt: { noteLocalAgentEvent: () => {} },
  })
  adapter.recordNativeToolOutcome = async () => {}
  adapter.stageNativeDelivery = async () => undefined

  // 1. Consumer abort via generator.return() triggers finally stopTurn
  let stopTurnCalled = 0
  const origStopTurn = adapter.stopTurn.bind(adapter)
  adapter.stopTurn = (l, r) => { stopTurnCalled += 1; return origStopTurn(l, r) }
  const ac1 = new AbortController()
  const live1 = {
    sessionId: 'sess-steer-1',
    contextKey: 'sess-steer-1:queue:main',
    route: 'local-antigravity',
    spec: { kind: 'acp', nativeAntigravity: true },
    cliSessionId: 'cli-steer-1',
    inputTurnId: 10,
    state: 'running',
    parked: false,
    dead: false,
    events: [{ type: 'text', text: 'partial', turnId: 10 }],
    queue: [],
    pending: new Map(),
    engine: { cancel: () => {} },
    engineSession: { acpSessionId: 'cli-steer-1' },
    next: () => new Promise(resolve => {
      const ev = live1.events.shift()
      if (ev) resolve(ev)
    }),
  }
  const gen1 = adapter.drain(live1, { signal: ac1.signal })
  const firstChunk = await gen1.next()
  assert.equal(firstChunk.done, false)
  ac1.abort(new Error('steer'))
  await gen1.return()
  assert.equal(stopTurnCalled, 1)
  assert.equal(live1.state, 'stopping')

  // 2. case 'error' with steeredPreempt + queued turn consumes queue instead of throwing TURN_ABORTED_BY_USER
  let dispatchedNext = null
  adapter.sendInput = async (l, text) => {
    dispatchedNext = text
    l.inputTurnId = 12
    l.state = 'running'
    l.events.push({ type: 'text', text: 'new turn reply', turnId: 12 }, { type: 'done', stopReason: 'end_turn', turnId: 12 })
  }
  const live2 = {
    sessionId: 'sess-steer-2',
    contextKey: 'sess-steer-2:queue:main',
    route: 'local-antigravity',
    spec: { kind: 'acp', nativeAntigravity: true },
    cliSessionId: 'cli-steer-2',
    inputTurnId: 11,
    state: 'running',
    steeredPreempt: true,
    parked: false,
    dead: false,
    events: [{ type: 'error', error: Object.assign(new Error('aborted'), { code: 'TURN_ABORTED_BY_USER' }), turnId: 11 }],
    queue: [{ nativeQueuedInput: true, text: 'follow-up user prompt', originalInputId: 'in-2' }],
    pending: new Map(),
    engine: { cancel: () => {} },
    engineSession: { acpSessionId: 'cli-steer-2' },
    next: async () => live2.events.shift(),
  }
  const out2 = []
  for await (const ck of adapter.drain(live2, { signal: new AbortController().signal })) out2.push(ck)
  assert.equal(dispatchedNext, 'follow-up user prompt')
  assert.ok(out2.some(c => c.type === 'text-delta' && c.text === 'new turn reply'))

  // 3. Terminal ACP_SESSION_BUSY recycles deadlocked live with idle: true
  let recycledOpts = null
  adapter.closeLive = async (_l, opts) => { recycledOpts = opts }
  const live3 = {
    sessionId: 'sess-busy-3',
    contextKey: 'sess-busy-3:queue:main',
    route: 'local-acp-agent-zcode1',
    spec: { kind: 'acp', nativeZcode: true },
    cliSessionId: 'cli-busy-3',
    inputTurnId: 1,
    state: 'running',
    parked: false,
    dead: false,
    events: [{ type: 'error', error: Object.assign(new Error('backend still busy'), { code: 'ACP_SESSION_BUSY' }) }],
    queue: [],
    pending: new Map(),
    engine: {},
    next: async () => live3.events.shift(),
  }
  await assert.rejects(async () => {
    for await (const chunk of adapter.drain(live3, { signal: new AbortController().signal })) { void chunk }
  }, err => err?.code === 'ACP_SESSION_BUSY')
  assert.deepEqual(recycledOpts, { idle: true })

  // 4. markShutdownYieldCheckpoint persists preempted-idle without overwriting completed checkpoint
  adapter.live.set('sess-cp:queue:main', {
    sessionId: 'sess-cp',
    contextKey: 'sess-cp:queue:main',
    route: 'local-antigravity',
    cliSessionId: 'cli-cp-1',
    handed: 'h-1',
    inputTurnId: 4,
    schedulerAudience: 'human',
    schedulerLane: 'public',
    dead: false,
  })
  saved.set('sess-cp:queue:main', { nativeCheckpoint: { state: 'completed' } })
  const ok = adapter.markShutdownYieldCheckpoint('sess-cp', 'sess-cp:queue:main', 42, 'public')
  assert.equal(ok, true)
  const rec = saved.get('sess-cp:queue:main')
  assert.equal(rec.nativeCheckpoint.state, 'completed')
  assert.equal(rec.preemptedContinuations['42'].state, 'preempted-idle')
  assert.equal(rec.preemptedContinuations['42'].shutdownYield, true)
})

test('v18.45.34: antigravity-status intercepts 5h Individual quota reached on clean & post-tool turns without misclassifying quoted text', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-agy-quota-'))
  try {
    const sid = '11111111-2222-3333-4444-555555555555'
    const logDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    const logFile = path.join(logDir, 'transcript_full.jsonl')
    const writeRows = rows => fs.writeFileSync(logFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    const env = { USERPROFILE: tmpHome, HOME: tmpHome }
    const quotaBanner = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h 15m.\n'
    const nowIso = () => new Date().toISOString()

    // Case A: Clean zero-tool 5h quota hit
    writeRows([{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: 'old' }])
    const w1 = beginNativeStatusWitness({ nativeSessionId: sid, turnId: 1, blocks: [{ type: 'text', text: 'hello' }], env })
    writeRows([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: 'old' },
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: '<USER_REQUEST>\nhello\n</USER_REQUEST>' },
    ])
    const pushed1 = []
    const out1 = createAntigravityPromptOutput({ witness: w1, push: e => pushed1.push(e), turnId: 1, effort: 'high' })
    out1.write(quotaBanner)
    const err1 = await out1.finish({ stopReason: 'end_turn', noTools: true, completedReads: [] })
    assert.equal(err1?.code, 'LOCAL_AGENT_QUOTA')
    assert.equal(pushed1.filter(e => e.type === 'text').length, 0)

    // Case B: Post-tool 5h quota hit (tail row is GENERIC tool output, no assistant reply text)
    const w2 = beginNativeStatusWitness({ nativeSessionId: sid, turnId: 2, blocks: [{ type: 'text', text: 'dispatch' }], env })
    writeRows([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: 'old' },
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: '<USER_REQUEST>\nhello\n</USER_REQUEST>' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: '<USER_REQUEST>\ndispatch\n</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso(), content: '', tool_calls: [{ name: 'message_bot', args: '{}' }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: nowIso(), content: 'Delivered to PeerBot' },
    ])
    const pushed2 = []
    const out2 = createAntigravityPromptOutput({ witness: w2, push: e => pushed2.push(e), turnId: 2, effort: 'high' })
    out2.ordinary()
    out2.write(quotaBanner)
    const err2 = await out2.finish({ stopReason: 'end_turn', noTools: false, completedReads: [] })
    assert.equal(err2?.code, 'LOCAL_AGENT_QUOTA')
    assert.equal(pushed2.filter(e => e.type === 'text').length, 0)

    // Case C: Quoted banner inside a normal assistant reply must NOT trigger LOCAL_AGENT_QUOTA
    const w3 = beginNativeStatusWitness({ nativeSessionId: sid, turnId: 3, blocks: [{ type: 'text', text: 'quote' }], env })
    writeRows([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: 'old' },
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: '<USER_REQUEST>\nhello\n</USER_REQUEST>' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: '<USER_REQUEST>\ndispatch\n</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso(), content: '', tool_calls: [{ name: 'message_bot', args: '{}' }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: nowIso(), content: 'Delivered to PeerBot' },
      { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso(), content: '<USER_REQUEST>\nquote\n</USER_REQUEST>' },
      { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso(), content: quotaBanner.trim() },
    ])
    const pushed3 = []
    const out3 = createAntigravityPromptOutput({ witness: w3, push: e => pushed3.push(e), turnId: 3, effort: 'high' })
    out3.write(quotaBanner)
    const err3 = await out3.finish({ stopReason: 'end_turn', noTools: false, completedReads: [] })
    assert.equal(err3, undefined)
    assert.equal(pushed3.filter(e => e.type === 'text').map(e => e.text).join(''), quotaBanner)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v18.45.32–v18.45.35: maximumAcpContext, acp-effort 503 transport normalization, memory keeper remap & resume aborted(disposed) symmetry', async () => {
  // 1. maximumAcpContext selects highest numeric context window option and confirms setOption
  const opts = [
    { id: 'mode', currentValue: 'agent', options: [{ value: 'agent' }] },
    { id: 'context_window', currentValue: '200k', options: [{ value: '200k' }, { value: '1m' }, { value: '400k' }] },
  ]
  const best = maximumAcpContext(opts)
  assert.deepEqual(best, { id: 'context_window', tokens: 1_000_000, value: '1m' })
  const session = { configOptions: structuredClone(opts) }
  const setCalls = []
  const engine = {
    setOption: async (s, id, val) => {
      setCalls.push([id, val])
      s.configOptions.find(o => o.id === id).currentValue = val
    },
  }
  const confirmed = await selectMaximumAcpContext(engine, session)
  assert.equal(confirmed, 1_000_000)
  assert.deepEqual(setCalls, [['context_window', '1m']])

  // 2. acp-effort.mjs classifies 503 no healthy upstream as ACP_UPSTREAM_TRANSPORT
  const bridgeSrc = fs.readFileSync(path.join(REPO_ROOT, 'optional-bridges/zcode-native-bridge/acp-effort.mjs'), 'utf8')
  assert.match(bridgeSrc, /no healthy upstream/)
  assert.match(bridgeSrc, /\\b50\[0234\]\\b/)

  // 3. memory.js remaps roomId -> keeper chat session ID
  const memSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/memory.js'), 'utf8')
  assert.ok(memSrc.includes("const askSessionId = rawSid !== undefined && rt.roomOf?.(rawSid) === undefined ? rawSid : (rt.chatOf?.(bot.id) ?? bot.id)"))

  // 4. resume.js dedup + logOf cut retry + aborted(disposed) symmetry
  const resSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/resume.js'), 'utf8')
  assert.ok(resSrc.includes('const notifiedUnverifiedSchedules = new Set()'))
  assert.ok(resSrc.includes('const maxCutAttempts = visit ? 1 : 2'))
  assert.ok(resSrc.includes("turn.reason.kind !== 'interrupted' && !(turn.reason.kind === 'aborted' && turn.reason.reason?.kind === 'disposed')"))
  assert.ok(resSrc.includes("reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason?.kind === 'disposed')"))
})
