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
