// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

function makeFakeHeavyLive(contextKey, lastIdleAt, { state = 'idle', cliSessionId = `sid_${contextKey}` } = {}) {
  return {
    sessionId: contextKey,
    contextKey,
    route: 'local-acp-agent-zcode',
    spec: { kind: 'acp', nativeZcode: true },
    state,
    dead: false,
    parked: false,
    pending: new Map(),
    queue: [],
    events: [],
    waiters: [],
    lastIdleAt,
    cliSessionId,
    engineSession: { acpSessionId: cliSessionId, dead: false },
    engine: {
      async forget() {},
      async close() {},
    },
  }
}

test('v18.45.6: enforces MAX_IDLE_HEAVY_ACP LRU cap on pure-idle ZCode workers while sparing running turns and preserving cliSessionId', async () => {
  const closed = []
  const adapter = Object.create(LocalAgentAdapter.prototype)
  Object.assign(adapter, {
    disposed: false,
    maxIdleHeavyAcp: 3,
    heavyAcpIdleCloseMs: 60_000,
    idleCloseMs: 60_000,
    live: new Map(),
    async closeLive(target, opts) {
      closed.push({ key: target.contextKey, idle: opts?.idle === true, preservedCliId: target.cliSessionId })
      clearTimeout(target.idle)
      target.dead = true
      this.live.delete(target.contextKey)
    },
  })

  const l1 = makeFakeHeavyLive('z1-oldest', 1000)
  const l2 = makeFakeHeavyLive('z2-second', 2000)
  const l3Running = makeFakeHeavyLive('z3-running', 500, { state: 'running' })
  const l4 = makeFakeHeavyLive('z4-third', 3000)
  const l5Newest = makeFakeHeavyLive('z5-newest', 4000)

  for (const item of [l1, l2, l3Running, l4, l5Newest]) {
    adapter.live.set(item.contextKey, item)
  }

  // 4 pure-idle heavy lives (z1, z2, z4, z5) + 1 running (z3-running); cap=3 => z1-oldest must be evicted, z3-running must NOT be touched!
  adapter.onLiveTurnSettled(l5Newest)
  await new Promise(r => setTimeout(r, 20))

  assert.equal(closed.length, 1)
  assert.equal(closed[0].key, 'z1-oldest')
  assert.equal(closed[0].idle, true)
  assert.equal(closed[0].preservedCliId, 'sid_z1-oldest')
  assert.equal(adapter.live.has('z3-running'), true)
  assert.equal(adapter.live.has('z2-second'), true)
  assert.equal(adapter.live.has('z4-third'), true)
  assert.equal(adapter.live.has('z5-newest'), true)

  for (const item of adapter.live.values()) clearTimeout(item.idle)
})

test('v18.45.6: armIdleClose re-arms instead of leaking when temporarily busy, then closes once pure-idle', async () => {
  const closed = []
  const adapter = Object.create(LocalAgentAdapter.prototype)
  Object.assign(adapter, {
    disposed: false,
    heavyAcpIdleCloseMs: 25,
    idleRecheckMs: 25,
    live: new Map(),
    async closeLive(target, opts) {
      closed.push({ key: target.contextKey, idle: opts?.idle === true })
      clearTimeout(target.idle)
      target.dead = true
      this.live.delete(target.contextKey)
    },
  })

  const item = makeFakeHeavyLive('z-busy-then-idle', Date.now(), { state: 'running' })
  adapter.live.set(item.contextKey, item)
  adapter.armIdleClose(item)

  await new Promise(r => setTimeout(r, 40))
  // Still running => must NOT have closed, and timer must have re-armed!
  assert.equal(closed.length, 0)

  item.state = 'idle'
  await new Promise(r => setTimeout(r, 60))
  assert.equal(closed.length, 1)
  assert.equal(closed[0].key, 'z-busy-then-idle')
  assert.equal(closed[0].idle, true)
})

test('v18.45.6: openOpenCode reaps dead exited driver shell without throwing LOCAL_AGENT_BUSY, while blocking live busy driver', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-zcode-reap-'))
  try {
    let closedStale = 0
    const staleDriver = {
      openCodeWorkspace: workDir,
      openCodeMcp: undefined,
      peer: undefined,
      starting: undefined,
      child: { exitCode: 0 },
      async close() { closedStale += 1 },
    }

    const parent = Object.create(AcpEngine.prototype)
    Object.assign(parent, {
      route: 'local-acp-agent-zcode',
      engine: { name: 'ZCode', kind: 'acp', nativeZcode: true },
      projectScopeRoot: workDir,
      openCodeIsolated: false,
      openCodeDrivers: new Map([['ctx-z1', staleDriver]]),
      sessions: new Map([['ctx-z1', { dead: true }]]),
      caps: {},
      findExecutable: () => undefined,
      harnessRoot: workDir,
    })

    // Intercept AcpEngine.prototype.open on the newly created isolated owner so we don't spawn a real binary in unit test
    const origOpen = AcpEngine.prototype.open
    AcpEngine.prototype.open = async function (sid, args) {
      if (this.openCodeIsolated) {
        return { dshSessionId: sid, acpSessionId: args.resumeId ?? 'z_resumed_1', dead: false }
      }
      return origOpen.call(this, sid, args)
    }
    try {
      const resumed = await parent.openOpenCode('ctx-z1', {
        cwd: workDir,
        mcp: undefined,
        resumeId: 'z_persisted_001',
        hostSessionId: 'session-host-001',
      })
      assert.equal(closedStale, 1)
      assert.equal(resumed.acpSessionId, 'z_persisted_001')

      // Simulate active live peer on the new owner => second concurrent openOpenCode MUST still throw LOCAL_AGENT_BUSY
      const liveOwner = parent.openCodeDrivers.get('ctx-z1')
      liveOwner.peer = { alive: true }
      liveOwner.child = { exitCode: null }
      await assert.rejects(
        () => parent.openOpenCode('ctx-z1', {
          cwd: workDir,
          mcp: undefined,
          resumeId: 'z_persisted_001',
          hostSessionId: 'session-host-001',
        }),
        err => err?.code === 'LOCAL_AGENT_BUSY',
      )
    } finally {
      AcpEngine.prototype.open = origOpen
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('v18.45.6: acp-effort.mjs boots cleanly without TDZ ReferenceError, proxies JSON-RPC and exits 0 on bridge idle timeout', async () => {
  const { spawn } = await import('node:child_process')
  const { writeFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-acp-effort-tdz-'))
  try {
    const mockLauncher = join(workDir, 'mock-launcher.mjs')
    writeFileSync(
      mockLauncher,
      'import { createInterface } from "node:readline";\n' +
      'createInterface({ input: process.stdin }).on("line", (l) => {\n' +
      '  if (!l.trim()) return;\n' +
      '  const m = JSON.parse(l);\n' +
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { ok: true } }) + "\\n");\n' +
      '});\n',
      'utf8',
    )
    const bridgePath = fileURLToPath(new URL('../../optional-bridges/zcode-native-bridge/acp-effort.mjs', import.meta.url))
    const child = spawn(process.execPath, [bridgePath, 'zcode'], {
      env: { ...process.env, DSBOT_HARNESS_LAUNCHER: mockLauncher, DSBOT_ACP_BRIDGE_IDLE_MS: '200' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const firstLine = new Promise((resolve) => {
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (stdout.includes('\n')) resolve(stdout.split('\n')[0].trim())
      })
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.stdin.write('{"jsonrpc":"2.0","id":"tdz-check-1","method":"initialize","params":{}}\n')
    const line = await firstLine
    assert.match(line, /"id":"tdz-check-1"/)
    const code = await new Promise((resolve) => child.on('exit', (c) => resolve(c)))
    assert.equal(code, 0, `expected clean idle exit 0, got ${code}, stderr=${stderr}`)
    assert.doesNotMatch(stderr, /ReferenceError/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('v18.45.8: trailing session/update events in live.events do NOT block isPureIdleLive LRU eviction or timer hibernation', async () => {
  const closed = []
  const adapter = Object.create(LocalAgentAdapter.prototype)
  Object.assign(adapter, {
    disposed: false,
    maxIdleHeavyAcp: 2,
    heavyAcpIdleCloseMs: 30,
    live: new Map(),
    async closeLive(target, opts) {
      closed.push(target.contextKey)
      clearTimeout(target.idle)
      target.events.length = 0
      target.dead = true
      this.live.delete(target.contextKey)
    },
  })
  const z1 = makeFakeHeavyLive('z1-trailing', 1000)
  z1.events.push({ type: 'usage', inputTokens: 500 })
  const z2 = makeFakeHeavyLive('z2-trailing', 2000)
  z2.events.push({ type: 'activity', text: 'idle-telemetry' })
  const z3 = makeFakeHeavyLive('z3-trailing', 3000)
  z3.events.push({ type: 'usage', inputTokens: 800 })
  for (const item of [z1, z2, z3]) adapter.live.set(item.contextKey, item)

  assert.equal(adapter.isPureIdleLive(z1), true)
  adapter.onLiveTurnSettled(z3)
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(closed, ['z1-trailing'])
  assert.equal(z1.events.length, 0)
  for (const item of adapter.live.values()) clearTimeout(item.idle)
})
