import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const canonical = dir => {
  const real = realpathSync.native(dir)
  return process.platform === 'win32' ? real.toLowerCase() : real
}
const safeRm = dir => {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) } catch {}
}

// 构造自包含假 ACP 服务端：严格复现 ZCode/OpenCode 进程级 cwd === session/new.cwd 作用域校验、
// 支持 MiniMax 握手应答与 session/close 留痕，并在日志文件中记录每次启动 PID 与收到的 RPC。
function createFakeHarnessRoot(mode) {
  const root = mkdtempSync(join(tmpdir(), `dsb-v1842-${mode}-`))
  const logFile = join(root, 'events.jsonl')
  const serverFile = join(root, 'fake-acp.mjs')
  mkdirSync(join(root, 'config'), { recursive: true })
  const serverCode = `
import { appendFileSync, realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.env.FAKE_ACP_MODE || 'zcode'
const logFile = process.env.FAKE_ACP_LOG
const canon = p => {
  const r = realpathSync.native(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}
const boundCwd = canon(process.cwd())
const log = entry => appendFileSync(logFile, JSON.stringify({ pid: process.pid, cwd: boundCwd, ...entry }) + '\\n')
log({ event: 'start' })

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')

rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  log({ event: 'rpc', method: msg.method, id: msg.id })
  if (msg.method === 'initialize') {
    const meta = msg.params?._meta?.dsbotNativeProject
    const agentCaps = {
      promptCapabilities: { image: true },
      sessionCapabilities: { close: {} },
      _meta: {},
    }
    if (mode === 'zcode') {
      agentCaps._meta.dsbotZcodeSafety = 1
      agentCaps._meta.dsbotProjectScope = 1
    } else if (mode === 'minimax') {
      agentCaps._meta.dsbotMiniMaxProjectScope = 1
      agentCaps._meta.dsbotMiniMaxProjectPurpose = meta?.purpose ?? 'catalog'
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: mode === 'zcode' ? 'zcode-acp-server' : mode === 'minimax' ? 'minimax-code' : mode, version: '1.0.0' },
        agentCapabilities: agentCaps,
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    const reqCwd = canon(msg.params?.cwd || '')
    // 严格模拟 zcode-project.mjs:69 与 opencode-project-scope：cwd 不一致立即拒绝
    if (reqCwd !== boundCwd) {
      log({ event: 'scope_reject', reqCwd, boundCwd })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message: 'Project scope mismatch',
          data: { code: 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED' },
        },
      })
      return
    }
    const modelOptions = [
      { value: 'tp8-flare\\\\deepseek-v41-flash-1017-unc', name: 'DeepSeek V4.1 Flash TP8' },
      { value: 'provider-a\\\\model-alpha', name: 'Model Alpha' },
    ]
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-' + process.pid,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'provider-a\\\\model-alpha',
            options: modelOptions,
          },
        ],
      },
    })
    return
  }
  if (msg.method === 'session/set_config_option') {
    const selected = msg.params?.value
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: selected,
            _meta: {
              dsbotZcodeThoughtCatalogue: {
                source: 'session/read',
                model: selected,
                levels: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
              },
            },
            options: [
              {
                value: selected,
                name: 'DeepSeek V4.1 Flash TP8',
              },
            ],
          },
        ],
      },
    })
    return
  }
  if (msg.method === 'session/close') {
    log({ event: 'session_close', sessionId: msg.params?.sessionId })
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } })
})
`
  writeFileSync(serverFile, serverCode, 'utf8')
  const env = {
    FAKE_ACP_MODE: mode,
    FAKE_ACP_LOG: logFile,
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  }
  const instanceKey = mode === 'minimax' ? 'minimaxCode' : 'zcode'
  writeFileSync(
    join(root, 'config', 'harnesses.json'),
    JSON.stringify({
      version: 1,
      instances: {
        [instanceKey]: {
          command: process.execPath,
          args: [serverFile],
          environment: env,
        },
      },
    }),
    'utf8',
  )
  return {
    root,
    logFile,
    serverFile,
    env,
    readEvents() {
      if (!existsSync(logFile)) return []
      return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    },
    cleanup() {
      safeRm(root)
    },
  }
}

test('v18.42 ZCode: repeated listModels with different probeCwd isolates workers, passes strict scope check, closes session & leaves 0 leaked peer', async () => {
  const fixture = createFakeHarnessRoot('zcode')
  const probe1 = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
  const probe2 = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
  try {
    const engine = new AcpEngine(
      'local-acp-agent-zcode1',
      {
        kind: 'acp',
        name: 'ZCode',
        nativeZcode: true,
        command: process.execPath,
        args: [fixture.serverFile],
        env: fixture.env,
      },
      { findExecutable: cmd => cmd, harnessRoot: fixture.root },
    )
    assert.equal(engine.usesIsolatedCatalogWorker(), true)

    const list1 = await engine.listModels({ cwd: probe1 })
    assert.ok(list1.some(m => m.id === 'tp8-flare\\deepseek-v41-flash-1017-unc'))
    assert.equal(engine.peer, undefined, 'top-level ZCode peer must never stay open after catalog probe')
    assert.equal(engine.probeWorkers.size, 0)
    assert.equal(engine.supportsImages(), true)

    // 模拟设置变动后第二次以全新 probeCwd 重探（修复前必然复现 LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED）
    const list2 = await engine.listModels({ cwd: probe2 })
    assert.ok(list2.some(m => m.id === 'tp8-flare\\deepseek-v41-flash-1017-unc'))
    assert.equal(engine.peer, undefined)
    assert.equal(engine.probeWorkers.size, 0)

    const events = fixture.readEvents()
    const starts = events.filter(e => e.event === 'start')
    const rejects = events.filter(e => e.event === 'scope_reject')
    const closes = events.filter(e => e.event === 'session_close')
    assert.equal(starts.length, 2, 'each catalog probe must spawn its own ephemeral worker')
    assert.notEqual(starts[0].pid, starts[1].pid)
    assert.equal(starts[0].cwd, canonical(probe1))
    assert.equal(starts[1].cwd, canonical(probe2))
    assert.equal(rejects.length, 0)
    assert.equal(closes.length, 2, 'each probe session must send session/close before worker shutdown')
  } finally {
    safeRm(probe1)
    safeRm(probe2)
    fixture.cleanup()
  }
})

test('v18.42 MiniMax & OpenCode: repeated listModels isolate per-probe workers with exact cwd and zero top-level peer leak', async () => {
  for (const mode of ['minimax', 'opencode']) {
    const fixture = createFakeHarnessRoot(mode)
    const probe1 = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
    const probe2 = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
    try {
      const route = mode === 'minimax' ? 'local-acp-agent-minimax1' : 'local-opencode'
      const engine = new AcpEngine(
        route,
        {
          kind: 'acp',
          name: mode,
          ...(mode === 'minimax' ? { nativeMiniMax: true } : {}),
          command: process.execPath,
          args: [fixture.serverFile],
          env: fixture.env,
        },
        { findExecutable: cmd => cmd, harnessRoot: fixture.root },
      )
      assert.equal(engine.usesIsolatedCatalogWorker(), true)
      const r1 = await engine.listModels({ cwd: probe1 })
      const r2 = await engine.listModels({ cwd: probe2 })
      assert.ok(r1.some(m => m.id === 'tp8-flare\\deepseek-v41-flash-1017-unc'))
      assert.ok(r2.some(m => m.id === 'tp8-flare\\deepseek-v41-flash-1017-unc'))
      assert.equal(engine.peer, undefined)
      assert.equal(engine.probeWorkers.size, 0)
      const starts = fixture.readEvents().filter(e => e.event === 'start')
      assert.equal(starts.length, 2)
      assert.equal(starts[0].cwd, canonical(probe1))
      assert.equal(starts[1].cwd, canonical(probe2))
    } finally {
      safeRm(probe1)
      safeRm(probe2)
      fixture.cleanup()
    }
  }
})

test('v18.42 Cursor: top-level listModels delegates to isolated cursor worker and closes it without leaking top-level peer', async () => {
  const engine = new AcpEngine(
    'local-cursor-cli',
    { kind: 'acp', name: 'Cursor', command: process.execPath, args: [] },
    { findExecutable: cmd => cmd, harnessRoot: tmpdir() },
  )
  assert.equal(engine.usesIsolatedCatalogWorker(), true)
  const spawned = []
  engine.spawnCatalogWorker = (cwd) => {
    const worker = {
      cursorIsolated: true,
      caps: { image: true },
      hasModelConfig: true,
      listed: { modes: [], configOptions: [], models: [] },
      defaultEfforts: new Map(),
      closed: false,
      cwd,
      async listModels() {
        return [{ id: 'cursor-pro', name: 'Cursor Pro' }]
      },
      async close() { this.closed = true },
    }
    spawned.push(worker)
    return worker
  }

  const probeDir = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
  try {
    const list = await engine.listModels({ cwd: probeDir })
    assert.deepEqual(list, [{ id: 'cursor-pro', name: 'Cursor Pro' }])
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].closed, true)
    assert.equal(engine.peer, undefined)
    assert.equal(engine.probeWorkers.size, 0)
    // 子隔离实例不应再递归派发
    const childEngine = new AcpEngine(
      'local-cursor-cli',
      { kind: 'acp', name: 'Cursor', command: process.execPath, args: [] },
      { findExecutable: cmd => cmd, harnessRoot: tmpdir() },
    )
    childEngine.cursorIsolated = true
    assert.equal(childEngine.usesIsolatedCatalogWorker(), false)
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
  }
})

test('v18.42 Antigravity: adapter.dropModelCache clears internal 5-minute cachedModels on engine and pool workers', () => {
  const agy = new AntigravityEngine(
    'local-antigravity',
    { kind: 'antigravity', name: 'Antigravity', nativeAntigravity: true, cwdPerProcess: true },
    { findExecutable: cmd => cmd },
  )
  const poolWorker = agy.spawnWorker(tmpdir())
  agy.workers.set(tmpdir(), poolWorker)
  agy.cachedModels = { at: Date.now(), models: [{ id: 'old-model', name: 'Old' }] }
  poolWorker.cachedModels = { at: Date.now(), models: [{ id: 'old-worker-model', name: 'OldW' }] }

  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    spawnEngine: () => agy,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    usedModels: () => [],
  })
  adapter.engines.set('local-antigravity', agy)
  adapter.modelCache.set('local-antigravity', [{ provider: 'local-antigravity', id: 'old-model', name: 'Old' }])

  adapter.dropModelCache('local-antigravity')
  assert.equal(adapter.modelCache.has('local-antigravity'), false)
  assert.equal(agy.cachedModels, undefined)
  assert.equal(poolWorker.cachedModels, undefined)
})

test('v18.42 LocalAgentAdapter: transient discovery failure after config change preserves fallback cache, logs warning, cleans probe dir, and recovers on retry', async () => {
  const warnings = []
  const createdProbeDirs = []
  const configDir = mkdtempSync(join(tmpdir(), 'dsb-v1842-zcfg-'))
  const zcodeSettings = join(configDir, 'provider_config.json')
  writeFileSync(zcodeSettings, '{"v":1}', 'utf8')

  let attempt = 0
  const fakeEngine = {
    usesIsolatedCatalogWorker: () => true,
    supportsImages: () => true,
    clearModelCacheCalled: 0,
    clearModelCache() { this.clearModelCacheCalled += 1 },
    async listModels({ cwd }) {
      attempt += 1
      assert.ok(existsSync(cwd), 'probeDir must exist during listModels')
      if (attempt === 1) {
        return [{ id: 'provider-a\\model-alpha', name: 'Model Alpha' }]
      }
      if (attempt === 2) {
        throw Object.assign(new Error('transient scope or spawn failure'), { code: 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED' })
      }
      return [
        { id: 'provider-a\\model-alpha', name: 'Model Alpha' },
        { id: 'tp8-flare\\deepseek-v41-flash-1017-unc', name: 'TP8 V4.1' },
      ]
    },
    async close() {},
  }

    const adapter = new LocalAgentAdapter({
    rt: { warn: (...args) => warnings.push(args) },
    customAgents: () => [{
      id: 'agent-zcode-test',
      name: 'ZCode Test',
      command: process.execPath,
      args: [],
    }],
    spawnEngine: () => fakeEngine,
    probeCwd: () => {
      const d = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
      createdProbeDirs.push(d)
      return d
    },
    usedModels: () => [],
  })

  try {
    const route = 'local-acp-agent-zcode-test'
    // 1. 首次冷探测成功
    const first = await adapter.probeModelDirectory(route)
    assert.equal(first.warning, undefined)
    assert.ok(first.models.some(m => m.id === 'provider-a\\model-alpha'))
    assert.equal(existsSync(createdProbeDirs[0]), false, 'temporary dsb-probe-* directory must be cleaned up')

    // 模拟配置戳变动：使 externalHarnessConfigStamp 读到不同的真实值或对 local-opencode / ZCode 触发重探；
    // 此处通过真实 ZCode 路由或直接调 askModels({ stampChanged: true }) 验证失败保底与成功覆写两条语义。
    const errWarning = await adapter.askModels(route, { stampChanged: true })
    assert.equal(errWarning?.kind, 'native-model-discovery-failed')
    const afterErr = await adapter.listModels(route)
    assert.ok(afterErr.some(m => m.id === 'provider-a\\model-alpha'), 'fallback models must be preserved on transient error')
    assert.equal(warnings.length, 1, 'failure must be logged to host diagnostics via rt.warn')
    assert.match(String(warnings[0][0]), /model discovery failed/)
    assert.equal(existsSync(createdProbeDirs[1]), false, 'failed probe directory must still be cleaned up')

    // 3. 下一次探测成功刷出新模型
    const okWarning = await adapter.askModels(route, { stampChanged: true })
    assert.equal(okWarning, undefined)
    const afterOk = await adapter.listModels(route)
    assert.ok(afterOk.some(m => m.id === 'tp8-flare\\deepseek-v41-flash-1017-unc'))
    assert.equal(existsSync(createdProbeDirs[2]), false)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
    for (const d of createdProbeDirs) rmSync(d, { recursive: true, force: true })
  }
})

test('v18.42 ZCode exact selectedModel capability probe also closes probe session and worker cleanly', async () => {
  const fixture = createFakeHarnessRoot('zcode')
  const probe = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
  try {
    const engine = new AcpEngine(
      'local-acp-agent-zcode1',
      {
        kind: 'acp',
        name: 'ZCode',
        nativeZcode: true,
        command: process.execPath,
        args: [fixture.serverFile],
        env: fixture.env,
      },
      { findExecutable: cmd => cmd, harnessRoot: fixture.root },
    )
    const exact = await engine.listModels({ cwd: probe, selectedModel: 'tp8-flare\\deepseek-v41-flash-1017-unc' })
    const hit = exact.find(m => m.id === 'tp8-flare\\deepseek-v41-flash-1017-unc')
    assert.ok(hit)
    assert.equal(hit.nativeZcodeExactModel, true)
    assert.deepEqual(hit.reasoning?.efforts?.map(e => e.id), ['medium', 'high'])
    assert.equal(engine.peer, undefined)
    assert.equal(engine.probeWorkers.size, 0)
    const closes = fixture.readEvents().filter(e => e.event === 'session_close')
    assert.equal(closes.length, 1)
  } finally {
    safeRm(probe)
    fixture.cleanup()
  }
})
