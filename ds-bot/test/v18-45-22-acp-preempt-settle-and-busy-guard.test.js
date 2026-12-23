// Unit & simulation tests for DS Bot v18.45.22:
// 1. hasUrgentHumanPreemption disables mainBotPriority mid-turn preemption on single-flight native ACP sessions
//    (ZCode / MiniMax / OpenCode / unifiedBrain), while preserving urgent human user / user-question-reply preemption.
// 2. isNativeEngineActive treats an active engineSession.acpPromptWatch as busy so sendInput never forces live.state='idle'.
// 3. preemptNativeTurnForHuman extends ACP settle window, re-issues cancel mid-way, and deterministically calls
//    acpPromptWatch.abortForPreempt() on timeout so no orphan watch lingers to trigger 360s ACP_SESSION_BUSY storms.
// 4. AcpEngine.requestPrompt / runPrompt waits briefly for a recently-cancelled watch to settle and retries zero-progress
//    local ACP_SESSION_BUSY rejections (rejectedByNative === false) safely without replaying after progress.
// 5. acp-effort.mjs normalizeError inspects error.data.details / detail / message and maps ZCode backend-still-busy
//    to ACP_SESSION_BUSY instead of ACP_UPSTREAM_ERROR.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine, isZcodeTransientBusyError } from '../src/host/local-agents/acp.js'

function makeMinimalAdapter(overrides = {}) {
  const rt = {
    mainBotPreemptEnabled: () => true,
    chatOwners: new Map([['sess-ops', 'bot-ops']]),
    groupOwners: new Set(),
    taskOwners: new Set(),
    ctx: new Map([['agents', new Map()]]),
    ...(overrides.rt ?? {}),
  }
  const adapter = new LocalAgentAdapter({
    rt,
    customAgents: () => [],
    spawnEngine: () => { throw new Error('unused') },
    record: () => ({}),
    saveRecord: () => {},
    ...(overrides.deps ?? {}),
  })
  return { adapter, rt }
}

test('v18.45.22 [Single-Flight ACP Preemption]: blocks mainBotPriority preemption on ZCode/MiniMax/unifiedBrain ACP while keeping true human preemption', () => {
  const { adapter, rt } = makeMinimalAdapter()
  const inbox = { nextStep: [], nextTurn: [], reserved: [] }
  rt.ctx.get('agents').set('sess-ops', { inbox })

  const liveZcode = {
    sessionId: 'sess-ops',
    contextKey: 'sess-ops\0lane:schedule',
    route: 'local-acp-agent-zcode1',
    spec: { kind: 'acp', nativeZcode: true },
    unifiedBrain: true,
    schedulerAudience: 'peer',
    schedulerLane: 'schedule',
    activeTurnIsHuman: false,
    isMainBotPriorityTurn: false,
  }

  // Main-bot priority message must NOT preempt a running single-flight ZCode ACP turn
  inbox.nextTurn = [{
    id: 'msg-lead-1',
    source: { kind: 'bot', role: 'request', fromId: 'bot-lead', mainBotPriority: true },
  }]
  assert.equal(adapter.hasUrgentHumanPreemption(liveZcode, { schedulerLane: 'schedule' }), false)

  // Non-ACP (e.g. direct/codex) route still allows mainBotPriority preemption
  const liveCodex = {
    ...liveZcode,
    route: 'local-codex',
    spec: { kind: 'codex' },
    unifiedBrain: false,
  }
  assert.equal(adapter.hasUrgentHumanPreemption(liveCodex, { schedulerLane: 'schedule' }), true)

  // True human message MUST still preempt single-flight ZCode ACP turn
  inbox.nextTurn = [{
    id: 'msg-human-1',
    source: { kind: 'user', rpcId: 'rpc-human-1' },
  }]
  assert.equal(adapter.hasUrgentHumanPreemption(liveZcode, { schedulerLane: 'schedule' }), true)

  // user-question-reply MUST also still preempt single-flight ZCode ACP turn
  inbox.nextTurn = [{
    id: 'msg-human-q',
    source: { kind: 'user-question-reply', rpcId: 'rpc-human-2' },
  }]
  assert.equal(adapter.hasUrgentHumanPreemption(liveZcode, { schedulerLane: 'schedule' }), true)
})

test('v18.45.22 [isNativeEngineActive]: treats active acpPromptWatch as busy', () => {
  const { adapter } = makeMinimalAdapter()
  const live = {
    promptInFlight: 0,
    engineSession: {
      running: false,
      promptPending: false,
      acpPromptWatch: { peer: {} },
    },
  }
  assert.equal(adapter.isNativeEngineActive(live), true)
  live.engineSession.acpPromptWatch = undefined
  assert.equal(adapter.isNativeEngineActive(live), false)
})

test('v18.45.22 [Preempt Settle & Orphan Watch Cleanup]: preemptNativeTurnForHuman aborts lingering acpPromptWatch and clears it so next turn succeeds cleanly', async () => {
  const engine = new AcpEngine('local-acp-agent-zcode-test', { name: 'ZCode', nativeZcode: true }, () => undefined)
  engine.openCodeIsolated = true
  engine.openCodeContext = 'sess-ops'
  engine.acpStreamStallTimeoutMs = 5_000
  engine.cancelAckTimeoutMs = 500
  engine.zcodeBusyRetryDelaysMs = [10, 20, 40]

  const session = engine.sessionFor('sess-ops')
  engine.sessions.set('sess-ops', session)
  session.acpSessionId = `sess_${randomUUID().replace(/-/g, '')}`
  session.zcodeCatalogueVerified = true
  session.nativePermission = { preset: 'workspace-write', mode: 'bypassPermissions', verifiedAt: Date.now() }
  session.configOptions = [{ id: 'mode', category: 'mode', currentValue: 'bypassPermissions' }]

  let cancelNotifies = 0
  let promptCalls = 0
  const fakePeer = {
    request: (method, _params, opts) => {
      if (method !== 'session/prompt') return Promise.resolve({})
      promptCalls += 1
      if (promptCalls === 1) {
        // Simulate a slow ZCode turn that ignores session/cancel until its AbortSignal fires
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(opts.signal.reason ?? Object.assign(new Error('aborted'), { code: 'ACP_TURN_PREEMPTED' }))
          }, { once: true })
        })
      }
      opts?.onReply?.(promptCalls, true)
      return Promise.resolve({ stopReason: 'end_turn' })
    },
    notify: (method) => {
      if (method === 'session/cancel') cancelNotifies += 1
    },
  }
  engine.peer = fakePeer
  engine.ensure = async () => fakePeer
  const events = []
  session.push = ev => events.push(ev)

  // Start Turn 1 in background (never resolves on its own until aborted)
  const turn1Promise = engine.prompt(session, [{ type: 'text', text: 'slow patrol turn' }], {})
  await new Promise(r => setTimeout(r, 20))
  assert.ok(session.acpPromptWatch, 'Turn 1 must have registered acpPromptWatch')

  const { adapter } = makeMinimalAdapter({
    deps: { preemptSettleTimeoutMs: 120 },
  })
  const live = {
    sessionId: 'sess-ops',
    contextKey: 'sess-ops\0lane:schedule',
    spec: { kind: 'acp', nativeZcode: true },
    engine,
    engineSession: session,
    pending: new Map(),
    events: [],
    queue: [],
    state: 'running',
    schedulerAudience: 'peer',
    schedulerLane: 'schedule',
    next: (sig) => new Promise((_res, rej) => {
      sig?.addEventListener('abort', () => rej(new Error('slice')), { once: true })
    }),
  }

  await adapter.preemptNativeTurnForHuman(live, { schedulerLane: 'schedule' })
  await turn1Promise

  assert.ok(cancelNotifies >= 2, `Expected initial + mid/abort session/cancel notifications, got ${cancelNotifies}`)
  assert.equal(session.acpPromptWatch, undefined, 'Orphan acpPromptWatch must be cleared before returning to idle')
  assert.equal(live.state, 'idle')

  // Immediately run Turn 2 (urgent human message) -> must succeed without ACP_SESSION_BUSY!
  events.length = 0
  await engine.prompt(session, [{ type: 'text', text: 'urgent human question' }], {})
  assert.equal(promptCalls, 2)
  assert.equal(events.some(e => e.type === 'error'), false)
  assert.equal(events.some(e => e.type === 'done' && e.reason === 'end_turn'), true)
})

test('v18.45.22 [Zero-Progress Local ACP_SESSION_BUSY Retry]: retries when local watch briefly blocks requestPrompt before clearing', async () => {
  const engine = new AcpEngine('local-acp-agent-zcode-test', { name: 'ZCode', nativeZcode: true }, () => undefined)
  engine.openCodeIsolated = true
  engine.openCodeContext = 'sess-retry'
  engine.acpStreamStallTimeoutMs = 5_000
  engine.cancelAckTimeoutMs = 20
  engine.zcodeBusyRetryDelaysMs = [30, 50]

  const session = engine.sessionFor('sess-retry')
  engine.sessions.set('sess-retry', session)
  session.acpSessionId = `sess_${randomUUID().replace(/-/g, '')}`
  session.zcodeCatalogueVerified = true
  session.nativePermission = { preset: 'workspace-write', mode: 'bypassPermissions', verifiedAt: Date.now() }
  session.configOptions = [{ id: 'mode', category: 'mode', currentValue: 'bypassPermissions' }]

  // Place a lingering watch that clears 45ms later (longer than cancelAckTimeoutMs=20ms so attempt 0 throws local ACP_SESSION_BUSY with rejectedByNative=false)
  let resolveOld
  const oldSettled = new Promise(r => { resolveOld = r })
  session.acpPromptWatch = { cancelledOrPreempted: true, settledPromise: oldSettled }
  session.lastCancelAt = performance.now()
  setTimeout(() => {
    session.acpPromptWatch = undefined
    resolveOld()
  }, 45)

  let peerCalls = 0
  const fakePeer = {
    request: async (method, _params, opts) => {
      if (method === 'session/prompt') {
        peerCalls += 1
        opts?.onReply?.(peerCalls, true)
        return { stopReason: 'end_turn' }
      }
      return {}
    },
    notify: () => {},
  }
  engine.peer = fakePeer
  engine.ensure = async () => fakePeer
  const events = []
  session.push = ev => events.push(ev)

  await engine.prompt(session, [{ type: 'text', text: 'follow-up turn' }], {})
  assert.equal(peerCalls, 1, 'Retry after local ACP_SESSION_BUSY must dispatch cleanly once old watch clears')
  assert.equal(events.some(e => e.type === 'error'), false)
  assert.equal(events.some(e => e.type === 'done' && e.reason === 'end_turn'), true)
})

test('v18.45.22 [acp-effort.mjs normalizeError]: classifies ZCode backend-still-busy in error.data.details as ACP_SESSION_BUSY', () => {
  const src = readFileSync(new URL('../../optional-bridges/zcode-native-bridge/acp-effort.mjs', import.meta.url), 'utf8')
  const start = src.indexOf('const ERROR_CODES = [')
  const end = src.indexOf('function killChildTree')
  assert.ok(start > 0 && end > start, 'Must locate ERROR_CODES and normalizeError block')
  const snippet = src.slice(start, end) + '\nnormalizeError;\n'
  const normalizeError = vm.runInNewContext(snippet)

  const msg = {
    jsonrpc: '2.0',
    id: 7,
    error: {
      code: -32603,
      message: 'Internal error',
      data: {
        details: 'zcode send failed: backend still busy after 150s (A prompt is already running for this session)',
      },
    },
  }
  normalizeError(msg)
  assert.equal(msg.error.code, 'ACP_SESSION_BUSY')
  assert.equal(msg.error.data.code, 'ACP_SESSION_BUSY')
  assert.equal(msg.error.data.rpc_code, -32603)
  assert.equal(isZcodeTransientBusyError(msg.error), true)

  const msg2 = {
    jsonrpc: '2.0',
    id: 8,
    error: {
      code: -32603,
      message: 'Internal error',
      data: { details: 'zcode send failed: backend auto-compaction in progress' },
    },
  }
  normalizeError(msg2)
  assert.equal(msg2.error.code, 'ACP_SESSION_BUSY')
  assert.equal(isZcodeTransientBusyError(msg2.error), true)
})
