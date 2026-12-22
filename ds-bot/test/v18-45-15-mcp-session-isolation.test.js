// Regression tests for DS Bot v18.45.15:
// Eliminate cross-session / cross-department MCP identity bleed across Antigravity workers and multi-session seats.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { AntigravityEngine, serversFor, pruneStaleAntigravityMcpDirs } from '../src/host/local-agents/antigravity.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { canonicalTeamToolName } from '../src/host/turns.js'
import { cursorAllowsHostTool } from '../src/host/local-agents/cursor-policy.js'

test('v18.45.15: LoopbackMcp & serversFor assign deterministic session-scoped dsbot_<8hex> server names and NEVER register unsuffixed dsbot', async (t) => {
  const secret = '9'.repeat(64)
  const tools = () => [{ name: 'message_bot', description: 'msg', parameters: { type: 'object', properties: {} } }]
  const mcpChief = new LoopbackMcp(tools, async () => ({ text: 'ok' }), undefined, {
    compactSchemas: true,
    deterministicSecret: secret,
    deterministicKey: 'sess-chief:public',
  })
  const mcpOps1Own = new LoopbackMcp(tools, async () => ({ text: 'ok' }), undefined, {
    compactSchemas: true,
    deterministicSecret: secret,
    deterministicKey: 'sess-ops1:public',
  })
  const mcpOps1PeerQueue = new LoopbackMcp(tools, async () => ({ text: 'ok' }), undefined, {
    compactSchemas: true,
    deterministicSecret: secret,
    deterministicKey: 'sess-ops1:queue:peer-requests-1',
  })
  const mcpOps1OwnReloaded = new LoopbackMcp(tools, async () => ({ text: 'ok' }), undefined, {
    compactSchemas: true,
    deterministicSecret: secret,
    deterministicKey: 'sess-ops1:public',
  })
  t.after(() => {
    mcpChief.close()
    mcpOps1Own.close()
    mcpOps1PeerQueue.close()
    mcpOps1OwnReloaded.close()
  })

  assert.match(mcpChief.scopedServerName, /^dsbot_[0-9a-f]{8}$/)
  assert.match(mcpOps1Own.scopedServerName, /^dsbot_[0-9a-f]{8}$/)
  assert.match(mcpOps1PeerQueue.scopedServerName, /^dsbot_[0-9a-f]{8}$/)
  assert.notEqual(mcpChief.scopedServerName, 'dsbot')
  assert.notEqual(mcpChief.scopedServerName, mcpOps1Own.scopedServerName)
  assert.notEqual(mcpOps1Own.scopedServerName, mcpOps1PeerQueue.scopedServerName)
  assert.equal(mcpOps1Own.scopedServerName, mcpOps1OwnReloaded.scopedServerName, 'same contextKey keeps stable prefix across worker restarts')

  const stdioCfg = serversFor(mcpOps1Own, 'stdio')
  const httpCfg = serversFor(mcpOps1Own, 'http')
  assert.equal(stdioCfg[0].name, mcpOps1Own.scopedServerName)
  assert.equal(httpCfg[0].name, mcpOps1Own.scopedServerName)
})

test('v18.45.15: pruneStaleAntigravityMcpDirs immediately purges legacy unsuffixed dsbot cache dir while keeping recent dsbot_<8hex>', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-mcp-prune-'))
  try {
    mkdirSync(join(root, 'dsbot'))
    mkdirSync(join(root, 'dsbot_0ee6c47f'))
    mkdirSync(join(root, 'playwright'))
    const res = pruneStaleAntigravityMcpDirs(root, { maxAgeMs: 86_400_000, now: Date.now() })
    assert.equal(res.removed, 1)
    assert.equal(existsSync(join(root, 'dsbot')), false, 'legacy unsuffixed dsbot cache directory must be purged')
    assert.equal(existsSync(join(root, 'dsbot_0ee6c47f')), true, 'recent scoped directory stays intact')
    assert.equal(existsSync(join(root, 'playwright')), true, 'unrelated MCP directory stays intact')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v18.45.15: AntigravityEngine isolates workers per ownerBotId across seats and preserves ownerBotId on prompt reopen', async () => {
  const engine = new AntigravityEngine(
    'local-antigravity',
    { name: 'Antigravity', kind: 'acp', command: 'agy', args: ['acp'], nativeAntigravity: true, cwdPerProcess: true },
    { findExecutable: () => 'agy.exe' },
  )
  const spawnedWorkers = []
  engine.spawnWorker = (cwd) => {
    const fakeWorker = {
      cwd,
      sessions: new Map(),
      caps: { image: true },
      deadWorker: false,
      openCalls: [],
      promptCalls: [],
      async open(sid, args) {
        this.openCalls.push({ sid, args })
        const s = { dshSessionId: sid, acpSessionId: `acp-${sid}`, openCwd: args.cwd, openMcp: args.mcp }
        this.sessions.set(sid, s)
        return s
      },
      async prompt(session) {
        this.promptCalls.push(session.dshSessionId)
        return { stopReason: 'end_turn' }
      },
      async close() {
        this.deadWorker = true
      },
    }
    spawnedWorkers.push(fakeWorker)
    return fakeWorker
  }

  const sharedCwd = join(tmpdir(), 'dsb-shared-workspace')
  const sChief = await engine.open('sess-chief', { cwd: sharedCwd, ownerBotId: 'bot-chief' })
  const sOps1Own = await engine.open('sess-ops1-own', { cwd: sharedCwd, ownerBotId: 'bot-ops1' })
  const sOps1Queue = await engine.open('sess-ops1-queue', { cwd: sharedCwd, ownerBotId: 'bot-ops1' })
  const sResearch0 = await engine.open('sess-res0', { cwd: sharedCwd, ownerBotId: 'bot-res0' })

  assert.equal(spawnedWorkers.length, 3, '3 distinct ownerBotIds spawn 3 physically isolated workers even in the same workspace cwd')
  assert.notEqual(sChief._worker, sOps1Own._worker)
  assert.notEqual(sOps1Own._worker, sResearch0._worker)
  assert.equal(sOps1Own._worker, sOps1Queue._worker, 'same Bot reuses its own seat worker across own chat & queue lanes')

  // Simulate worker death & prompt() auto-reopen: must reopen into bot-ops1 isolated slot, NEVER bare baseCwd!
  const oldOps1Worker = sOps1Own._worker
  oldOps1Worker.deadWorker = true
  engine.workers.clear()
  engine.sessionWorkers.delete('sess-ops1-own')
  await engine.prompt(sOps1Own, [{ type: 'text', text: 'hello' }], {})
  assert.equal(spawnedWorkers.length, 4)
  assert.equal(spawnedWorkers[3].openCalls[0].args.ownerBotId, 'bot-ops1')
})

test('v18.45.15: LocalAgentAdapter ensureMcp fail-closed active-turn guard blocks out-of-turn / cross-session MCP calls on idle Antigravity sessions', async (t) => {
  const adapter = new LocalAgentAdapter({
    mcpSecret: 'a'.repeat(64),
    customAgents: () => [],
    findExecutable: () => undefined,
    spawnEngine: () => ({}),
    usedModels: () => [],
    record: () => undefined,
    saveRecord: () => {},
    patchRecord: () => {},
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [{ name: 'message_bot', description: 'send', parameters: { type: 'object', properties: {} } }],
  })
  const dispatched = []
  const live = {
    sessionId: 'sess-chief',
    contextKey: 'sess-chief:public',
    spec: { kind: 'acp', nativeAntigravity: true },
    state: 'idle',
    engineSession: { promptPending: false },
    pending: new Map(),
    push: ev => dispatched.push(ev),
  }
  const mcp = await adapter.ensureMcp(live, () => [{ name: 'message_bot', description: 'send', parameters: { type: 'object', properties: {} } }])
  t.after(() => mcp.close())

  // 1) Idle session (promptPending=false, state='idle') MUST reject stray/cross-session call immediately with zero host dispatch
  const denied = await mcp.onCall({ name: 'message_bot', arguments: { bot: 'Ops4', message: 'ping' }, callId: 'c1' })
  assert.equal(denied.isError, true)
  assert.match(denied.text, /Refused out-of-turn or cross-session DS Bot MCP call/)
  assert.equal(dispatched.length, 0)
  assert.equal(live.pending.size, 0)

  // 2) Active turn (promptPending=true) dispatches normally
  live.engineSession.promptPending = true
  live.state = 'running'
  const activePromise = mcp.onCall({ name: 'message_bot', arguments: { bot: 'Ops4', message: 'legit' }, callId: 'c2' })
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].name, 'message_bot')
  live.pending.get('dsbot-c2').resolve({ text: 'delivered', isError: false })
  const allowed = await activePromise
  assert.equal(allowed.isError, false)
  assert.equal(allowed.text, 'delivered')
})

test('v18.45.15: canonicalTeamToolName and cursorAllowsHostTool normalize dsbot_<8hex> scoped tool names cleanly', () => {
  assert.equal(canonicalTeamToolName('mcp_dsbot_0ee6c47f_report_to_user'), 'report_to_user')
  assert.equal(canonicalTeamToolName('mcp_dsbot_7dd03a24_message_bot'), 'message_bot')
  assert.equal(canonicalTeamToolName('mcp__dsbot_0ee6c47f__post_to_group'), 'post_to_group')
  assert.equal(canonicalTeamToolName('dsbot_0ee6c47f:read_own_chat'), 'read_own_chat')
  assert.equal(canonicalTeamToolName('mcp_dsbot_report_to_user'), 'report_to_user')
  assert.equal(cursorAllowsHostTool('read-only', 'mcp_dsbot_0ee6c47f_read_own_chat'), true)
  assert.equal(cursorAllowsHostTool('read-only', 'mcp_dsbot_0ee6c47f_browser_click'), false)
})

test('v18.45.15: onLiveTurnSettled evicts oldest pure-idle Antigravity seat workers above MAX_IDLE_AGY_WORKERS while sparing busy seats', () => {
  const adapter = new LocalAgentAdapter({
    mcpSecret: 'b'.repeat(64),
    customAgents: () => [],
    findExecutable: () => undefined,
    spawnEngine: () => ({}),
    usedModels: () => [],
    record: () => undefined,
    saveRecord: () => {},
    patchRecord: () => {},
    cursorOwnerFor: sid => `owner-of-${sid}`,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  adapter.maxIdleAgyWorkers = 2
  const closedKeys = []
  adapter.closeLive = async (victim) => {
    victim.dead = true
    closedKeys.push(victim.contextKey)
  }

  const makeAgyLive = (sid, state, lastIdleAt) => ({
    sessionId: sid,
    contextKey: `${sid}:public`,
    cwd: '/workspace/project',
    spec: { kind: 'acp', nativeAntigravity: true },
    state,
    dead: false,
    parked: false,
    pending: new Map(),
    queue: [],
    waiters: [],
    lastIdleAt,
    engineSession: { dead: false, promptPending: state === 'running' },
  })

  const s1 = makeAgyLive('seat1', 'idle', 1000)
  const s2 = makeAgyLive('seat2', 'idle', 2000)
  const sBusy = makeAgyLive('seatBusy', 'running', 500)
  const s3 = makeAgyLive('seat3', 'idle', 3000)
  for (const item of [s1, s2, sBusy, s3]) adapter.live.set(item.contextKey, item)

  adapter.onLiveTurnSettled(s3)
  for (const item of [s1, s2, sBusy, s3]) clearTimeout(item.idle)

  assert.deepEqual(closedKeys, ['seat1:public'], 'oldest pure-idle seat worker evicted while busy seat and 2 newest idle seats remain')
  assert.equal(sBusy.dead, false)
})
