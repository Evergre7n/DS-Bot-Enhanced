// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): v18.45.7 11h gap consolidated fixes regression suite.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { isRetriableMiniMaxTransportError, isRetriableZcodeTransportError } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { selectTidySlice } from '../src/host/memory-tidy.js'
import { install as installUsage } from '../src/host/usage.js'

test('v18.45.7: MiniMax open platform service unavailable & ZCode [code=upstream_error] HTTP 400 classify as retriable transient errors', () => {
  assert.equal(
    isRetriableMiniMaxTransportError({
      code: 'ACP_UPSTREAM_ERROR',
      message: 'Internal error: MiniMax Code Runtime failed: open platform service unavailable, please retry',
    }),
    true,
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: 400,
      message: 'ZCode turn failed: 400 HTTP 400: {"error":{"message":"[code=upstream_error] The request could not be completed.","type":"upstream_error"}}',
    }),
    true,
  )
  // Auth / quota errors remain strictly non-retriable
  assert.equal(isRetriableMiniMaxTransportError({ message: '401 unauthorized invalid api key' }), false)
  assert.equal(isRetriableZcodeTransportError({ message: '403 forbidden quota exceeded' }), false)
})

test('v18.45.7: thought-only premature end_turn auto-continues cleanly without throwing LOCAL_AGENT_EMPTY_RESPONSE, while pure zero-thought empty shell still throws', async () => {
  const makeDrainHarness = (onSendInput) => {
    const adapter = Object.create(LocalAgentAdapter.prototype)
    adapter.live = new Map()
    adapter.deps = { rt: { noteLocalAgentEvent: () => {}, groupOwners: new Map() } }
    adapter.hasInteractivePending = () => false
    adapter.hasUrgentHumanPreemption = () => false
    adapter.canParkNativeApproval = () => false
    adapter.recordNativeToolOutcome = async () => {}
    adapter.stageNativeDelivery = async () => undefined
    adapter.nextQueueBoundary = async (lv) => lv.events.shift()
    adapter.sendInput = async (lv, text) => {
      lv.inputTurnId = (lv.inputTurnId ?? 1) + 1
      await onSendInput(lv, text)
    }
    const live = {
      sessionId: 'session-chief-test',
      contextKey: 'session-chief-test',
      route: 'local-antigravity',
      spec: { kind: 'acp', nativeAntigravity: true },
      state: 'running',
      dead: false,
      parked: false,
      inputTurnId: 1,
      engineSession: { acpSessionId: 'agy-sess-1' },
      pending: new Map(),
      queue: [],
      events: [],
    }
    return { adapter, live }
  }

  // Case A: Thought emitted + whitespace "\n" + premature done -> auto-continues via sendInput and yields final text!
  const sentNudges = []
  const { adapter: adpA, live: liveA } = makeDrainHarness(async (lv, nudge) => {
    sentNudges.push(nudge)
    lv.events.push(
      { type: 'text', turnId: lv.inputTurnId, text: 'L2 sign-off approved.' },
      { type: 'done', turnId: lv.inputTurnId, reason: 'end_turn' },
    )
  })
  liveA.events.push(
    { type: 'thought', turnId: 1, text: 'Spot-checking manifest hashes before issuing final ruling...' },
    { type: 'text', turnId: 1, text: '\n' },
    { type: 'done', turnId: 1, reason: 'end_turn' },
  )
  const chunksA = []
  for await (const ch of adpA.drain(liveA, { sessionId: 'session-chief-test' })) {
    chunksA.push(ch)
  }
  assert.equal(sentNudges.length, 1)
  assert.match(sentNudges[0], /previous turn ended right after thinking/)
  assert.equal(chunksA.some(c => c.type === 'text-delta' && c.text.includes('L2 sign-off approved.')), true)

  // Case B: Pure dead shell with zero thought and zero text -> immediately throws LOCAL_AGENT_EMPTY_RESPONSE without auto-nudge
  let nudgesB = 0
  const { adapter: adpB, live: liveB } = makeDrainHarness(async () => { nudgesB += 1 })
  liveB.events.push({ type: 'done', turnId: 1, reason: 'end_turn' })
  await assert.rejects(
    async () => {
      for await (const chunk of adpB.drain(liveB, { sessionId: 'session-dead-test' })) { void chunk }
    },
    (err) => err?.code === 'LOCAL_AGENT_EMPTY_RESPONSE',
  )
  assert.equal(nudgesB, 0)
})

test('v18.45.7: usage scan falls back to raw page reading when cold session projections() throws Session projection read failed', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-usage-fallback-'))
  const warnings = []
  const disposers = []
  try {
    const rt = {
      home: workDir,
      state: { bots: {}, rooms: {}, agents: {} },
      load: async () => {},
      warn: (...args) => warnings.push(args.join(' ')),
      chatOf: (id) => id,
      sessionOfRoom: (r) => r.sessionId,
      botOf: () => undefined,
      cachedCatalog: () => [],
      ctx: {
        on: () => () => {},
        effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        sessionController: {
          list: async () => ({
            items: [{ sessionId: 'session-809a9736-broken', origin: 'main', blank: false }],
          }),
          projections: async () => {
            throw new Error('RemoteError: Session projection read failed')
          },
          page: async () => ({
            hasMore: false,
            records: [
              { event: { seq: 0, type: 'request/context', data: { provider: 'custom-gw', model: 'claude-4' } } },
              { event: { seq: 1, type: 'assistant/message', time: 1797500000000, data: { turn: 1, step: 1, usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 } } } },
              { event: { seq: 2, type: 'tool/call', time: 1797500001000, data: { turn: 1, step: 1, callId: '', name: '', arguments: '{}' } } },
            ],
          }),
        },
      },
    }
    installUsage(rt)
    const view = await rt.usageView({ timeZone: 'Asia/Shanghai' })
    assert.equal(warnings.some(w => w.includes('usage could not read')), false, `Unexpected warnings: ${warnings}`)
    assert.ok(view)
  } finally {
    for (const d of disposers) { try { d() } catch {} }
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('v18.45.7: selectTidySlice preserves default 80/32KB signature and supports 48/18KB local-agent slice', () => {
  const entries = Array.from({ length: 70 }, (_, i) => ({ text: `item-${i}-${'x'.repeat(350)}` }))
  assert.equal(selectTidySlice(entries).length, 70)
  const localSlice = selectTidySlice(entries, 48, 18_000)
  assert.ok(localSlice.length <= 48)
  const totalBytes = localSlice.reduce((acc, e) => acc + Buffer.byteLength(e.text, 'utf8') + 24, 0)
  assert.ok(totalBytes <= 18_400)
})

test('v18.45.7: portable harness-launch.mjs creates managed runtime tmp directory while preserving outer os.tmpdir() for catalog probes', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-hl-tmp-'))
  try {
    const cfgPath = join(workDir, 'harnesses.json')
    const dumpScript = join(workDir, 'dump-env.mjs')
    const outJson = join(workDir, 'env-out.json')
    writeFileSync(
      dumpScript,
      `import { readFileSync, writeFileSync } from 'node:fs';\nimport os from 'node:os';\nwriteFileSync(${JSON.stringify(outJson)}, JSON.stringify({ managed: process.env.DSBOT_MANAGED_HARNESS_TMP, outerTmp: os.tmpdir() }));\n`,
      'utf8',
    )
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        instances: {
          minimaxCode: {
            command: process.execPath,
            args: [dumpScript],
            environment: {},
          },
        },
      }),
      'utf8',
    )
    const hlPath = fileURLToPath(new URL('../../optional-bridges/zcode-native-bridge/harness-launch.mjs', import.meta.url))
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [hlPath, 'minimaxCode'], {
        env: { ...process.env, DSBOT_HARNESSES_CONFIG: cfgPath, DSBOT_HOME: workDir },
        stdio: 'ignore',
        windowsHide: true,
      })
      child.on('exit', c => resolve(c))
    })
    assert.equal(code, 0)
    const expectedTmp = `${workDir}/runtime/tmp/minimaxCode`
    assert.equal(existsSync(expectedTmp), true)
    const dumped = JSON.parse(writeFileSync ? (await import('node:fs')).readFileSync(outJson, 'utf8') : '{}')
    assert.equal(dumped.managed, expectedTmp)
    assert.equal(dumped.outerTmp, tmpdir())
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('v18.45.9: platform-alert-outbox schedule turn after compaction/prune & model switch dispatches cleanly without Patrol follow-up NATIVE_CONTINUATION_UNVERIFIED', async () => {
  const sentPrompts = []
  let fakeLive
  const adapter = Object.create(LocalAgentAdapter.prototype)
  Object.assign(adapter, {
    disposed: false,
    approvalParking: new Map(),
    engines: new Map(),
    live: new Map(),
    openCodePublicRecoveries: new Map(),
    deps: {
      customAgents: () => [],
      rt: {
        // Even if a legacy callers passed followup:true after compaction/prune tool/result replacement, adapter ignores fragile patrol gate
        planPatrolDispatch: () => ({ followup: true }),
      },
      record: () => ({}),
      saveRecord: () => {},
      flushRecords: async () => {},
      toolsFor: () => [],
      cwdFor: async () => process.cwd(),
      presetFor: () => 'danger-full-access',
    },
    deferredPeerReceipt: () => undefined,
    captureApprovalOriginals: () => {},
    ensureMcp: async () => ({ url: 'http://127.0.0.1:0/mcp', close() {}, failAll() {} }),
    handedMessage: (msgs) => [...msgs].reverse().find(m => m.role === 'user'),
    persistNativeCheckpoint: () => {},
    onLiveTurnSettled: () => {},
    trackNativeWork: (fn) => fn(),
    async liveFor(opts) {
      fakeLive = {
        sessionId: opts.sessionId,
        contextKey: opts.sessionId,
        route: 'local-codex-cli',
        spec: { kind: 'codex' },
        state: 'idle',
        dead: false,
        parked: false,
        pending: new Map(),
        queue: [],
        events: [],
        waiters: [],
        engineSession: { threadId: 'th_1', turnId: 1, dead: false },
        cliSessionId: 'th_1',
        engine: { canSteer: () => true },
        push(ev) { this.events.push(ev) },
        async shift() { return this.events.shift() },
      }
      return fakeLive
    },
    async sendInput(live, payload) {
      sentPrompts.push(payload)
      live.inputTurnId = 1
      live.push({ type: 'text', text: '[PASS]', turnId: 1 })
      live.push({ type: 'done', turnId: 1, reason: 'end_turn' })
      return false
    },
  })

  const chunks = []
  for await (const ch of adapter.stream({
    sessionId: 'session-9d103e4c-sitebot',
    provider: 'local-codex-cli',
    model: 'gpt-6.3-astra',
    nativeDelivery: { admittedIds: ['sched-sitebot-2350'] },
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are SiteBot.' }] },
      {
        id: 'sched-sitebot-2350',
        role: 'user',
        source: { kind: 'schedule', via: 'platform-alert-outbox', alertId: 'alert-2350' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER] 0-Token patrol wake-up' }],
      },
    ],
  })) {
    chunks.push(ch)
  }
  assert.equal(sentPrompts.length, 1)
  assert.equal(chunks.some(c => c.type === 'finish' && c.reason?.kind !== 'error'), true)
})
