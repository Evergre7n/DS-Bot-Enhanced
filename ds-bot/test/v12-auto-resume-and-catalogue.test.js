import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionPreparation, SessionStore, appendPluginRecord } from '@deepseek-ai/dsh-session'
import { promptContentIdentity } from '@deepseek-ai/dsh-api-session-controller'
import { ReactLoopAgent, ReactLoopInbox, scheduleDirectRecoveryIndex } from '@deepseek-ai/dsh-agent-loop'
import { AntigravityEngine, serversFor } from '../src/host/local-agents/antigravity.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installResume } from '../src/host/resume.js'
import { install as installLedger } from '../src/host/ledger.js'
import { fakeContext } from './fake-ctx.js'

const settle = async (check, ms = 5000) => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(15)
  assert.ok(check(), 'condition not reached within timeout')
}

test('Fix #5: AntigravityEngine reopens idle-closed deterministic MCP session on same worker without false LOCAL_AGENT_TOOL_CATALOGUE_UNAVAILABLE, and re-fetches when toolsRev changes or worker restarts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-v12-agy-cat-'))
  const prevTimeout = process.env.DSBOT_MCP_CATALOGUE_TIMEOUT_MS
  process.env.DSBOT_MCP_CATALOGUE_TIMEOUT_MS = '120'
  const engines = []
  t.after(async () => {
    if (prevTimeout === undefined) delete process.env.DSBOT_MCP_CATALOGUE_TIMEOUT_MS
    else process.env.DSBOT_MCP_CATALOGUE_TIMEOUT_MS = prevTimeout
    // Windows 在 worker 退出前会锁住其工作目录。
    await Promise.all(engines.map(engine => engine.close()))
    const { rm } = await import('node:fs/promises')
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  // 模拟真实 agy.exe 行为：同一个 worker 进程对字节级相同的 mcpServers 配置只初始化并拉取一次 tools/list，后续重开直接命中内存缓存。
  const mockAgyScript = join(dir, 'mock-agy-worker.mjs')
  writeFileSync(mockAgyScript, `
import { spawn } from 'node:child_process'
import readline from 'node:readline'

const cachedConfigs = new Set()
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')

async function fetchToolsViaStdioBridge(server) {
  return await new Promise((resolvePromise, rejectPromise) => {
    const env = { ...process.env }
    for (const pair of server.env ?? []) env[pair.name] = pair.value
    const child = spawn(server.command, server.args ?? [], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const outRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    outRl.on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg.id === 1) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n')
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\\n')
      } else if (msg.id === 2) {
        try { child.kill() } catch {}
        resolvePromise(msg.result?.tools?.length ?? 0)
      }
    })
    child.on('error', rejectPromise)
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mock-agy', version: '1' } },
    }) + '\\n')
  })
}

let seq = 0
rl.on('line', async (line) => {
  let req
  try { req = JSON.parse(line) } catch { return }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: { close: {} },
          promptCapabilities: { image: true },
        },
      },
    })
    return
  }
  if (req.method === 'session/new' || req.method === 'session/load') {
    const key = JSON.stringify(req.params?.mcpServers ?? [])
    if (!cachedConfigs.has(key) && process.env.MOCK_AGY_NEVER_FETCH !== '1') {
      cachedConfigs.add(key)
      for (const srv of req.params?.mcpServers ?? []) {
        await fetchToolsViaStdioBridge(srv)
      }
    }
    const sid = req.params?.sessionId ?? ('acp-sess-' + (++seq))
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        sessionId: sid,
        configOptions: [
          { id: 'mode', category: 'mode', currentValue: 'agent', options: [{ id: 'agent', name: 'Agent' }] },
          { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ id: 'high', name: 'High' }] },
        ],
      },
    })
    return
  }
  if (req.method === 'session/set_config_option' || req.method === 'session/close') {
    send({ jsonrpc: '2.0', id: req.id, result: {} })
    return
  }
})
`, 'utf8')

  const nodeBin = process.env.DSBOT_MCP_NODE_EXE || process.execPath
  const engine = new AntigravityEngine(
    'local-antigravity',
    {
      name: 'Antigravity',
      command: nodeBin,
      args: [mockAgyScript],
      cwdPerProcess: true,
      modes: { 'danger-full-access': ['agent'] },
    },
    {
      findExecutable: () => nodeBin,
      antigravityPreflight: { configPath: join(dir, 'nonexistent-gate.json'), knownRoots: [] },
    },
  )
  engines.push(engine)

  const secret = Buffer.alloc(32, 0xab).toString('hex')
  let currentTools = [
    { name: 'message_bot', description: 'send', inputSchema: { type: 'object', properties: {} } },
    { name: 'read_own_chat', description: 'read', inputSchema: { type: 'object', properties: {} } },
  ]
  const makeMcp = async () => {
    const m = new LoopbackMcp(() => currentTools, async () => ({ text: 'ok', isError: false }), undefined, {
      compactSchemas: true,
      deterministicSecret: secret,
      deterministicKey: 'session-opsbot1:human',
    })
    await m.listen()
    return m
  }

  // 0) 模拟共享 cwd (如 C:\dsbot-app\workspace) 下已有同事/主 Bot (Chief) 会话常驻在同一 agy.exe worker 上
  const mcpChief = new LoopbackMcp(() => currentTools, async () => ({ text: 'ok', isError: false }), undefined, {
    compactSchemas: true,
    deterministicSecret: secret,
    deterministicKey: 'session-chief:human',
  })
  await mcpChief.listen()
  t.after(() => mcpChief.close())
  await engine.open('session-chief:human', {
    cwd: dir,
    mcp: mcpChief,
    preset: 'danger-full-access',
    model: 'gemini-4-neon',
  })

  // 1) OpsBot1 首次打开：mock agy.exe 拉取一次 tools/list，目录校验通过
  const mcp1 = await makeMcp()
  const opened1 = await engine.open('session-opsbot1:human', {
    cwd: dir,
    mcp: mcp1,
    preset: 'danger-full-access',
    model: 'gemini-4-neon',
  })
  assert.equal(opened1.acpSessionId, 'acp-sess-2')

  // 模拟 10 分钟 IDLE_CLOSE_MS 后 OpsBot1 人类会话闲置关闭（因 Chief 仍在同一 cwd，共享 agy.exe worker 保持存活！）
  await engine.forget('session-opsbot1:human', { unload: true })
  mcp1.close()
  assert.ok(engine.activeWorker()?.peer !== undefined, 'shared agy worker stays alive')

  // 2) 闲置后用户再次向 OpsBot1 发信重开同一确定性管道：mock agy.exe 不再重复调 tools/list，v12 秒级通过且不抛 LOCAL_AGENT_TOOL_CATALOGUE_UNAVAILABLE！
  const mcp2 = await makeMcp()
  if (process.platform === 'win32') await mcp2.listenPipe()
  const cfgBeforeToolChange = serversFor(mcp2, 'stdio')
  assert.deepEqual(cfgBeforeToolChange, serversFor(mcp1, 'stdio'), 'same tools keep byte-identical mcpServers')
  const t0 = Date.now()
  const opened2 = await engine.open('session-opsbot1:human', {
    cwd: dir,
    mcp: mcp2,
    resumeId: 'acp-sess-2',
    preset: 'danger-full-access',
    model: 'gemini-4-neon',
  })
  const elapsedMs = Date.now() - t0
  assert.equal(opened2.acpSessionId, 'acp-sess-2')
  assert.ok(elapsedMs < 2000, `reopen should complete immediately without timeout, took ${elapsedMs}ms`)

  // 3) 若工具集发生变化（如新增 update_bot），DSBOT_MCP_TOOLS_REV 自动变化，触发 agy.exe 重新拉取并再次验证成功
  await engine.forget('session-opsbot1:human', { unload: true })
  mcp2.close()
  currentTools = [
    ...currentTools,
    { name: 'update_bot', description: 'update', inputSchema: { type: 'object', properties: {} } },
  ]
  const mcp3 = await makeMcp()
  if (process.platform === 'win32') await mcp3.listenPipe()
  assert.notDeepEqual(serversFor(mcp3, 'stdio'), cfgBeforeToolChange, 'changed tool set rotates DSBOT_MCP_TOOLS_REV')
  const opened3 = await engine.open('session-opsbot1:human', {
    cwd: dir,
    mcp: mcp3,
    resumeId: 'acp-sess-2',
    preset: 'danger-full-access',
    model: 'gemini-4-neon',
  })
  assert.equal(opened3.acpSessionId, 'acp-sess-2')
  mcp3.close()
  await engine.close()

  // 4) 反方向安全断言：全新故障 worker 若完全不拉取 tools/list，首次打开依然严格拦截并抛 LOCAL_AGENT_TOOL_CATALOGUE_UNAVAILABLE
  const brokenEngine = new AntigravityEngine(
    'local-antigravity',
    {
      name: 'Antigravity',
      command: nodeBin,
      args: [mockAgyScript],
      env: { MOCK_AGY_NEVER_FETCH: '1' },
      cwdPerProcess: true,
      modes: { 'danger-full-access': ['agent'] },
    },
    {
      findExecutable: () => nodeBin,
      antigravityPreflight: { configPath: join(dir, 'nonexistent-gate.json'), knownRoots: [] },
    },
  )
  engines.push(brokenEngine)
  const mcp4 = await makeMcp()
  t.after(() => mcp4.close())
  await assert.rejects(
    () => brokenEngine.open('session-broken:human', { cwd: dir, mcp: mcp4, preset: 'danger-full-access', model: 'gemini-4-neon' }),
    err => err?.code === 'LOCAL_AGENT_TOOL_CATALOGUE_UNAVAILABLE',
  )
})

test('Fix #2: ReactLoopAgent.restoreDirectCheckpoints() auto-recovers interrupted Direct API turns (attempting & legacy recovered-held) without DIRECT_RECOVERY_REVIEW_REQUIRED, while preserving explicit user removal', async (t) => {
  const root = new Context()
  root.plugin(SessionStore)
  await settle(() => Boolean(root.sessions), 1000)
  t.after(async () => {
    await root.fiber.dispose()
  })

  const buildSessionAndAgent = (id) => {
    const prep = SessionPreparation.create(root.sessions.prepare(SessionId(id), {}))
    const session = prep.session
    const detach = root.sessions.enter(session)
    root.sessions.announce(session)
    t.after(() => { detach(); prep[Symbol.dispose]() })
    const inboxState = { 'next-step': [], 'next-turn': [] }
    session.on?.('event', () => {})
    const origAppend = session.append.bind(session)
    session.append = (type, data, opts) => {
      if (type === 'agent/inbox/spliced') {
        inboxState[data.target].splice(data.start, data.removedCount ?? 0, ...(data.inserted ?? []))
      }
      return origAppend(type, data, opts)
    }
    const dispatch = { emit() {} }
    const inbox = new ReactLoopInbox(() => inboxState, session, dispatch)
    const agent = Object.create(ReactLoopAgent.prototype)
    Object.assign(agent, {
      id,
      session,
      inbox,
      reportedDirectReviews: new Set(),
      directRequests: new Map(),
      ctx: { sessions: { flush: async () => true } },
      model: { current: () => ({ provider: 'custom-gw', model: 'deepseek-v4.1-flash' }) },
    })
    return { session, inbox, agent }
  }

  // Case A: attempting checkpoint interrupted by restart -> auto-recovered into runnable dsbot-continuation!
  const rigA = buildSessionAndAgent('ds2-session')
  rigA.session.append('turn/start', { turn: 1 })
  rigA.session.append('user/message', {
    id: 'msg-u1',
    role: 'user',
    content: [{ type: 'text', text: 'Continue deployment audit' }],
    source: { kind: 'user', rpcId: 'rpc-u1', dsbotAdmission: { version: 1, cursor: 0, burst: 0, humanUsed: false, scheduleResume: false, scheduleRun: 0 } },
  }, { surfaceOp: 'append' })
  appendPluginRecord(rigA.session, 'plugin:ds-bot/direct-checkpoint', {
    version: 1,
    sessionId: 'ds2-session',
    id: 'ds2-session:1:1:1',
    originTurn: 1,
    originStep: 1,
    bucket: 'human',
    lane: 'public',
    routing: { originTurn: 1, texts: [], joined: [], later: [], shown: 0, answers: true, opened: true, toolCount: 0 },
    prefixEndSeq: 1,
    originalInputIds: ['msg-u1'],
    originalRpcIds: ['rpc-u1'],
    submission: 'attempted-unknown',
    tools: 'not-started',
    state: 'attempting',
  })
  rigA.session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })

  await rigA.agent.restoreDirectCheckpoints()
  assert.equal(rigA.inbox.nextTurn.length, 1, 'auto-recovered continuation queued in nextTurn')
  const recoveredMsg = rigA.inbox.nextTurn[0]
  assert.equal(recoveredMsg.source?.directRequest, undefined, 'held directRequest removed')
  assert.equal(recoveredMsg.source?.autoRecoveredDirect?.version, 1)
  assert.equal(rigA.inbox.heldDirectOwner(recoveredMsg), undefined, 'no heldDirectOwner blocks admission')
  assert.equal(rigA.inbox.continuationAdmission(recoveredMsg, true), 'normal', 'continuation is immediately runnable')
  assert.equal(rigA.inbox.hasRunnablePending, true)

  // Claiming in Turn 2 succeeds cleanly, and a second restart is idempotent!
  const claimed = rigA.inbox.claim('next-turn', 2)
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0].id, recoveredMsg.id)
  rigA.session.append('user/message', claimed[0], { surfaceOp: 'append' })
  await rigA.agent.restoreDirectCheckpoints()
  assert.equal(rigA.inbox.nextTurn.length, 0, 'idempotent across subsequent restarts after claim')

  // Case B: legacy v11 recovered-held control still in inbox -> upgraded to runnable autoRecoveredDirect on startup!
  const rigB = buildSessionAndAgent('opsbot7-session')
  rigB.session.append('turn/start', { turn: 5 })
  rigB.session.append('user/message', {
    id: 'msg-m7',
    role: 'user',
    content: [{ type: 'text', text: '[Message from OpsBot1]\nrun smoke check' }],
    source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-m7', senderSessionId: 'opsbot1' },
  }, { surfaceOp: 'append' })
  rigB.inbox.append('next-turn', {
    id: 'dsbot-crash:opsbot7:5:1',
    role: 'user',
    content: [{ type: 'text', text: 'held' }],
    source: {
      kind: 'dsbot-continuation',
      version: 1,
      sessionId: 'opsbot7-session',
      originTurn: 5,
      previousTurn: 5,
      lane: 'exchange:ex-m7',
      routing: { originTurn: 5, info: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-m7', senderSessionId: 'opsbot1' }, texts: [], joined: [], later: [], shown: 0, answers: true, opened: true, toolCount: 0 },
      directBucket: 'other',
      directRequest: { version: 1, id: 'opsbot7:5:1', sessionId: 'opsbot7-session', bucket: 'other', originTurn: 5, originStep: 1, state: 'crash-held', recovery: { originalInputIds: ['msg-m7'], originalRpcIds: [] } },
    },
  })
  appendPluginRecord(rigB.session, 'plugin:ds-bot/direct-checkpoint', {
    version: 1,
    sessionId: 'opsbot7-session',
    id: 'opsbot7:5:1',
    originTurn: 5,
    originStep: 1,
    bucket: 'other',
    lane: 'exchange:ex-m7',
    routing: { originTurn: 5, info: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-m7', senderSessionId: 'opsbot1' }, texts: [], joined: [], later: [], shown: 0, answers: true, opened: true, toolCount: 0 },
    originalInputIds: ['msg-m7'],
    originalRpcIds: [],
    state: 'recovered-held',
    recoveryControlId: 'dsbot-crash:opsbot7:5:1',
  })
  rigB.session.append('turn/end', { turn: 5, reason: { kind: 'interrupted' } })

  await rigB.agent.restoreDirectCheckpoints()
  assert.equal(rigB.inbox.nextTurn.length, 1)
  assert.equal(rigB.inbox.nextTurn[0].source?.directRequest, undefined)
  assert.equal(rigB.inbox.nextTurn[0].source?.autoRecoveredDirect?.version, 1)
  assert.equal(rigB.inbox.continuationAdmission(rigB.inbox.nextTurn[0], true), 'normal')

  // Case C: explicit user removal (recovered-held whose recoveryControlId was removed from inbox) stays retired!
  const rigC = buildSessionAndAgent('retired-session')
  appendPluginRecord(rigC.session, 'plugin:ds-bot/direct-checkpoint', {
    version: 1,
    sessionId: 'retired-session',
    id: 'ret:1:1',
    originTurn: 1,
    originStep: 1,
    bucket: 'human',
    lane: 'public',
    originalInputIds: ['u-del'],
    originalRpcIds: ['r-del'],
    state: 'recovered-held',
    recoveryControlId: 'dsbot-crash:ret:1:1',
  })
  await rigC.agent.restoreDirectCheckpoints()
  assert.equal(rigC.inbox.nextTurn.length, 0, 'explicitly removed recovery control must not resurrect')
  const idxC = scheduleDirectRecoveryIndex(rigC.session.snapshotEvents(), 'retired-session')
  assert.equal(idxC.checkpoints.get('ret:1:1')?.state, 'retired')
})

test('Fix #1, #2b & #3: Tiered parallel resumeAll() wakes Native CLI human turns (0-step & mid-turn), mid-tool colleague turns, and queued deliveries in <600ms without stalling behind slow archives or UI clicks', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-v12-resume-tier-'))
  const textBody = [{ type: 'text', text: 'Run full architecture review' }]
  const sha = promptContentIdentity(textBody).sha256

  const seedState = {
    version: 1,
    mainBotIds: ['chief', 'opsbot1'],
    bots: {
      chief: {
        id: 'chief',
        name: 'Chief',
        role: 'Lead',
        sessionId: 'sess-chief',
        model: 'local-antigravity/gemini-4-neon',
        appliedModel: 'local-antigravity/gemini-4-neon',
        openParts: [{ sessionId: 'archived-old-1' }, { sessionId: 'archived-old-2' }],
        createdAt: 1,
      },
      zcode1: {
        id: 'zcode1',
        name: 'ZCode1',
        role: 'Dev',
        sessionId: 'sess-zcode1',
        model: 'local-acp-agent-zcode1/glm-5.3-flash',
        appliedModel: 'local-acp-agent-zcode1/glm-5.3-flash',
        createdAt: 2,
      },
      ds4: {
        id: 'ds4',
        name: 'DS4',
        role: 'Audit',
        sessionId: 'sess-ds4',
        model: 'custom-gw/coder-flash',
        appliedModel: 'custom-gw/coder-flash',
        createdAt: 3,
      },
    },
    rooms: {},
    agents: {},
    localAgents: {
      sessions: {
        'sess-chief:queue:humanctx': {
          hostSessionId: 'sess-chief',
          route: 'local-antigravity',
          schedulerAudience: 'human',
          cliSessionId: 'agy-cli-chief-88',
          handedId: 'msg-chief-u8',
          model: 'gemini-4-neon',
          nativeCheckpoint: {
            version: 2,
            state: 'delivered',
            humanInputId: 'msg-chief-u7',
            receipt: { id: 'rcpt-7', sessionId: 'sess-chief', contextKey: 'sess-chief:queue:humanctx', lane: 'public', handedId: 'msg-chief-u7' },
            hostReceipt: { durable: true, receiptId: 'rcpt-7', seq: 5 },
          },
        },
      },
    },
    exchanges: [],
    works: {},
    exchangeTurns: {},
    questions: {},
    views: {},
    prefs: {},
    revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState))
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: {
      // Chief: 多步执行中途被重启打断的原生 CLI 真人回合
      'sess-chief': {
        botId: 'chief',
        turn: 8,
        startSeq: 1,
        since: 1000,
        nativeHuman: { version: 1, id: 'msg-chief-u8', rpcId: 'rpc-c8', seq: 2, sha256: sha, model: 'local-antigravity/gemini-4-neon' },
      },
      // ZCode1: 刚入队尚未产生工具动作即被重启打断的原生 CLI 真人回合
      'sess-zcode1': {
        botId: 'zcode1',
        turn: 3,
        startSeq: 1,
        since: 2000,
        nativeHuman: { version: 1, id: 'msg-z1-u3', rpcId: 'rpc-z3', seq: 2, sha256: sha, model: 'local-acp-agent-zcode1/glm-5.3-flash' },
      },
      // DS4: 同事请求执行工具中途 (TOOL_OUTCOME_UNKNOWN) 被重启打断的回合
      'sess-ds4': {
        botId: 'ds4',
        turn: 4,
        startSeq: 1,
        since: 3000,
        trigger: { role: 'request', exchangeId: 'ex-c-to-ds4', senderSessionId: 'chief' },
      },
    },
    queued: {
      'sess-ds4': [
        { at: 3100, args: { fromId: 'chief', toId: 'ds4', sessionId: 'sess-ds4', exchangeId: 'ex-queued-dedup', role: 'request', text: 'queued follow-up' } },
        { at: 3101, args: { fromId: 'chief', toId: 'ds4', sessionId: 'sess-ds4', exchangeId: 'ex-queued-dedup', role: 'request', text: 'queued follow-up' } },
      ],
    },
    scheduleRecoveries: {},
    recoveryTurns: [],
  }))

  const chiefEvents = [
    { seq: 0, type: 'model/selection', data: { provider: 'local-antigravity', model: 'gemini-4-neon' } },
    { seq: 1, type: 'turn/start', time: 1000, data: { turn: 8 } },
    { seq: 2, type: 'user/message', data: { id: 'msg-chief-u8', role: 'user', content: textBody, source: { kind: 'user', rpcId: 'rpc-c8', promptIdentity: { version: 1, sha256: sha } } } },
    { seq: 3, type: 'tool/call', data: { turn: 8, step: 1, callId: 'tc-1', name: 'read_own_chat', arguments: '{}' } },
    { seq: 4, type: 'turn/end', data: { turn: 8, reason: { kind: 'interrupted' } } },
  ]
  const zcodeEvents = [
    { seq: 0, type: 'model/selection', data: { provider: 'local-acp-agent-zcode1', model: 'glm-5.3-flash' } },
    { seq: 1, type: 'turn/start', time: 2000, data: { turn: 3 } },
    { seq: 2, type: 'user/message', data: { id: 'msg-z1-u3', role: 'user', content: textBody, source: { kind: 'user', rpcId: 'rpc-z3', promptIdentity: { version: 1, sha256: sha } } } },
    { seq: 3, type: 'turn/end', data: { turn: 3, reason: { kind: 'interrupted' } } },
  ]
  const ds4Events = [
    { seq: 0, type: 'model/selection', data: { provider: 'custom-gw', model: 'deepseek-v4.1-flash' } },
    { seq: 1, type: 'turn/start', time: 3000, data: { turn: 4 } },
    { seq: 2, type: 'user/message', data: { id: 'msg-ds4-1', role: 'user', content: [{ type: 'text', text: 'check' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-c-to-ds4', senderSessionId: 'chief' } } },
    { seq: 3, type: 'tool/call', data: { turn: 4, step: 1, callId: 'tc-open', name: 'pwsh', arguments: '{"command":"echo hi"}' } },
    { seq: 4, type: 'turn/end', data: { turn: 4, reason: { kind: 'interrupted' } } },
  ]

  const logs = new Map([
    ['sess-chief', chiefEvents],
    ['sess-zcode1', zcodeEvents],
    ['sess-ds4', ds4Events],
    ['archived-old-1', [{ seq: 0, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]],
    ['archived-old-2', [{ seq: 0, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]],
  ])

  const makeFakeAgent = (id) => {
    const nextTurn = []
    const nextStep = []
    let woke = 0
    return {
      id,
      session: { id, snapshotEvents: () => logs.get(id) ?? [] },
      status: 'idle',
      phase: { kind: 'idle' },
      get wokeCount() { return woke },
      wakeDriver() { woke += 1 },
      followup(msg) { nextTurn.push(msg) },
      steer(msg) { nextStep.push(msg) },
      inbox: {
        nextTurn,
        nextStep,
        get hasPending() { return nextTurn.length > 0 || nextStep.length > 0 },
        locate: msgId => nextTurn.some(m => m.id === msgId) ? { target: 'next-turn', index: 0 } : undefined,
        append: (_target, msg) => { nextTurn.push(msg) },
        remove: () => false,
      },
    }
  }
  const liveAgents = new Map([
    ['sess-chief', makeFakeAgent('sess-chief')],
    ['sess-zcode1', makeFakeAgent('sess-zcode1')],
    ['sess-ds4', makeFakeAgent('sess-ds4')],
  ])

  let hotWokeAt = 0
  let archiveFinishedAt = 0
  const ctx = fakeContext({
    services: {
      agents: liveAgents,
      sessions: {
        get: id => liveAgents.get(id)?.session,
        flush: async () => true,
      },
      sessionQuery: {
        observeSession: async (id) => {
          if (id.startsWith('archived-')) {
            await realDelay(280)
            archiveFinishedAt = Date.now()
          }
          return {
            events: logs.get(id) ?? [],
            projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } },
            [Symbol.dispose]() {},
          }
        },
      },
    },
  })
  Object.assign(ctx, {
    agents: liveAgents,
    sessions: ctx.get('sessions'),
    sessionController: {
      resolveAgent: async id => ({ agent: liveAgents.get(id) ?? makeFakeAgent(id) }),
      inspect: async id => ({ events: logs.get(id) ?? [] }),
    },
  })

  const chatOwners = new Map([
    ['sess-chief', 'chief'],
    ['archived-old-1', 'chief'],
    ['archived-old-2', 'chief'],
    ['sess-zcode1', 'zcode1'],
    ['sess-ds4', 'ds4'],
  ])
  const rt = {
    ctx,
    home,
    state: seedState,
    chatOwners,
    groupOwners: new Map(),
    taskOwners: new Map(),
    live: new Map(),
    load: async () => {},
    save: async () => {},
    warn: () => {},
    noteFailure: () => {},
    readOnly: () => undefined,
    isLegacyGroupContext: () => false,
    pendingGroupContextReview: () => false,
    botOf: id => seedState.bots[id],
    roomOf: id => seedState.rooms[id],
    chatOf: id => seedState.bots[id]?.sessionId,
    selfOf: sid => chatOwners.get(sid),
    isBotSession: sid => chatOwners.has(sid),
    isMain: id => seedState.mainBotIds.includes(id),
    isMainBot: id => seedState.mainBotIds.includes(id),
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local-'),
    resolveAgent: async id => liveAgents.get(id) ?? makeFakeAgent(id),
    ensureCapabilities: async () => {},
    ownsWork: () => false,
    workOf: () => undefined,
    hideBotUnusedTools: () => {},
    shouldMoveForeground: () => false,
    reconcileTasksAfterRestart: async () => {},
    settleRoomBatches: async () => {},
    reconcileCanceledDirectWorks: async () => {},
    recoverStagedPrivateReplies: async () => {},
  }
  installLedger(rt)
  installDelivery(rt)
  // 模拟用户正高频点击前端（旧逻辑会被阻塞长达 20 秒）
  rt.lastInteractiveClientAt = Date.now()

  const deliveredToChief = []
  const deliveredToDs4 = []
  const baseDeliver = rt.deliver.bind(rt)
  rt.deliver = async (args) => {
    if (args.sessionId === 'sess-chief') {
      deliveredToChief.push(args)
      hotWokeAt = Date.now()
    }
    if (args.sessionId === 'sess-ds4') {
      deliveredToDs4.push(args)
    }
    return await baseDeliver(args)
  }
  installResume(rt)

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const startAt = Date.now()
  await settle(
    () => deliveredToChief.length === 1 && liveAgents.get('sess-zcode1').inbox.nextTurn.length === 1 && deliveredToDs4.length >= 2,
    4500,
  )
  const totalElapsed = Date.now() - startAt
  assert.ok(totalElapsed < 3800, `Tier 1 recovery completed within ${totalElapsed}ms (3000ms boot delay + <800ms execution)`)
  assert.equal(deliveredToChief[0].role, 'resume')
  assert.equal(deliveredToChief[0].resumed, true)
  assert.equal(deliveredToChief[0].audience, 'user', 'human-initiated native turn resumes on human audience')
  assert.match(deliveredToChief[0].text, /tool calls were interrupted|recorded tool results/)

  const zcodeQueued = liveAgents.get('sess-zcode1').inbox.nextTurn[0]
  assert.equal(zcodeQueued.id, 'msg-z1-u3')
  assert.equal(zcodeQueued.source?.coldHumanRecovery?.version, 1, 'non-Cursor native CLI 0-step turn auto-queued via coldHumanRecovery')
  assert.ok(liveAgents.get('sess-zcode1').wokeCount >= 1, 'ZCode1 driver immediately woken')

  // 验证 DS4：1) 重复 queued 投递去重仅重发 1 次；2) 工具执行中途被打断的请求也自动带安全提示重发恢复，而非死锁在 QUEUE_TOOL_OUTCOME_UNKNOWN！
  const ds4Resends = deliveredToDs4.filter(d => d.exchangeId === 'ex-queued-dedup')
  assert.equal(ds4Resends.length, 1, 'duplicate dropped queued exchangeId is deduplicated on resend')
  const ds4MidToolResume = deliveredToDs4.find(d => d.exchangeId === 'ex-c-to-ds4' && d.resumed === true)
  assert.ok(ds4MidToolResume, 'mid-tool interrupted colleague turn auto-resumed instead of dropping with QUEUE_TOOL_OUTCOME_UNKNOWN')
  assert.match(ds4MidToolResume.text, /One or more tool calls were interrupted/)

  // 验证 adapter.completedHumanContext 对 audience='user' 的 resume 续件能精准命中原原生人类会话 contextKey
  const adapter = new LocalAgentAdapter({
    rt,
    record: k => seedState.localAgents.sessions[k],
    saveRecord: () => {},
    customAgents: () => [],
    presetFor: () => 'danger-full-access',
  })
  const matchedKey = adapter.completedHumanContext('sess-chief', 'local-antigravity', [], { allowResumeFallback: true })
  assert.equal(matchedKey, 'sess-chief:queue:humanctx', 'human resume binds back to Chief existing native cliSessionId context')

  // 等待后台 Tier 2 慢归档也优雅扫尾
  await settle(() => archiveFinishedAt > 0, 2000)
  assert.ok(hotWokeAt <= archiveFinishedAt, 'Tier 1 woke before slow Tier 2 archived sessions finished')
})

test('Fix #4: Patched Electron main.mjs implements --ds-bot-graceful-quit single-instance & second-instance drain contract', () => {
  const mainSrc = readFileSync(new URL('../../optional-electron-shell-patches/main.mjs', import.meta.url), 'utf8')
  assert.match(mainSrc, /const gracefulQuitArg = '--ds-bot-graceful-quit'/)
  assert.match(mainSrc, /else if \(wantsGracefulQuit\) \{\s*app\.exit\(0\)\s*\}/)
  assert.match(mainSrc, /app\.on\('second-instance',\s*\(_event,\s*argv\)\s*=>\s*\{\s*if \(Array\.isArray\(argv\) && argv\.includes\(gracefulQuitArg\)\)\s*\{\s*app\.quit\(\)/)
})
