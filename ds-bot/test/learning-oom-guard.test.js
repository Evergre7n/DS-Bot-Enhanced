import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installLearning } from '../src/host/learning.js'

test('learning.run uses sessionPersistence.stat instead of resolveAgent, caps pending backlog, and persists incrementally', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-learning-oom-guard-'))
  const repoDir = join(dir, 'repo')
  mkdirSync(join(repoDir, '.git'), { recursive: true })
  mkdirSync(join(dir, 'learning'), { recursive: true })
  const statePath = join(dir, 'learning', 'state.json')
  // Seed 10 historical segments on b1 (mimicking production 889-session backlog) + 1 active session on b2.
  const b1Sessions = Array.from({ length: 10 }, (_, i) => `seg-old-${i}`)
  b1Sessions.push('b1-active')
  writeFileSync(statePath, JSON.stringify({
    pending: { b1: b1Sessions, b2: ['b2-active'] },
    cursors: {},
    proposals: {},
    settled: {},
    declined: [],
    learned: {},
    agentsPending: {},
  }))

  let resolveAgentCalls = 0
  const statCalls = []
  const partLineCalls = []
  const persistedSnapshots = []
  const bots = {
    b1: { id: 'b1', name: 'Bot1', sessionId: 'b1-active', workDir: repoDir },
    b2: { id: 'b2', name: 'Bot2', sessionId: 'b2-active', workDir: repoDir },
  }
  const ctx = {
    on: () => () => {},
    effect: () => () => {},
    get: (name) => {
      if (name === 'agents') return new Map()
      if (name === 'sessionPersistence') {
        return {
          stat: async (sid) => {
            statCalls.push(sid)
            return { header: { id: sid, cwd: repoDir } }
          },
        }
      }
      return undefined
    },
  }
  const rt = {
    ctx,
    home: dir,
    config: { learningTimes: { idleMs: 0, intervalMs: 0, tickMs: 100_000 } },
    state: { bots, capabilities: { items: {} } },
    readOnly: () => undefined,
    botOf: id => bots[id],
    chatOf: id => bots[id]?.sessionId,
    chatOwners: new Map([['b1-active', 'b1'], ['b2-active', 'b2']]),
    isBotSession: id => id === 'b1-active' || id === 'b2-active',
    workView: () => ({}),
    uiLanguage: () => 'en',
    redactSecrets: v => v,
    sessionFolder: session => session?.header?.cwd,
    real: async p => p,
    workFolder: async p => p,
    warn: () => {},
    resolveAgent: async () => {
      resolveAgentCalls += 1
      throw new Error('resolveAgent must NOT be called when sessionPersistence.stat is available')
    },
    partLines: async function* (sid, _sig, opts) {
      partLineCalls.push({ sid, pages: opts?.pages })
      yield { seq: 5, time: 100, who: 'user', text: 'User: fix the bug' }
      yield { seq: 6, time: 200, who: 'assistant', text: 'Bot: fixed it' }
    },
    botShot: async (bot) => {
      // Simulate b2 failing mid-pass; b1 must already have persisted to disk before b2 runs!
      if (bot.id === 'b2') {
        persistedSnapshots.push(JSON.parse(readFileSync(statePath, 'utf8')))
        throw new Error('simulated timeout on second bot')
      }
      return JSON.stringify({ action: 'none' })
    },
  }

  try {
    installLearning(rt)
    await rt.learningRun()

    // 1) Zero cold resolveAgent calls!
    assert.equal(resolveAgentCalls, 0)
    // 2) Only capped 3 sessions for b1 (2 recent + b1-active), NOT all 11!
    const b1Scanned = partLineCalls.filter(c => c.sid.startsWith('seg-old-') || c.sid === 'b1-active')
    assert.equal(b1Scanned.length, 3)
    assert.ok(b1Scanned.every(c => Number.isFinite(c.pages) && c.pages <= 24))
    assert.ok(statCalls.includes('b1-active'))
    // 3) Incremental persist happened right after b1 completed, before b2 even timed out!
    assert.equal(persistedSnapshots.length, 1)
    assert.equal(persistedSnapshots[0].pending.b1, undefined)
    // 4) Final disk state kept b2 pending for retry while b1 is cleanly cleared.
    const finalState = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.equal(finalState.pending.b1, undefined)
    assert.deepEqual(finalState.pending.b2, ['b2-active'])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})
