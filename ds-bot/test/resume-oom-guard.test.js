import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/resume.js'

test('resumeAll never cold-hydrates archived past segments and breaks scheduleRecoveries/scheduleOrigin deadlock', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsb-resume-oom-guard-'))
  const file = join(home, 'inflight.json')
  const archivedSchedSid = 'seg-archived-sched'
  const archivedDoneSid = 'seg-archived-done'
  const activeIdleSid = 'bot-active-idle'

  await writeFile(file, JSON.stringify({
    turns: {},
    recoveryTurns: [
      {
        sessionId: archivedSchedSid,
        record: { botId: 'b1', turn: 10, since: Date.now() - 60_000, scheduleOrigin: { taskId: 'sched-1' } },
      },
      {
        sessionId: archivedDoneSid,
        record: { botId: 'b1', turn: 12, since: Date.now() - 60_000 },
      },
    ],
    queued: {},
    scheduleRecoveries: {
      [archivedSchedSid]: { 'inp-1': { taskId: 'sched-1', at: Date.now() - 60_000 } },
    },
  }))

  // Live agents map is EMPTY at cold boot (mimicking real production host startup!).
  const live = new Map()
  const resolvedIds = []
  const warnings = []
  const done = Promise.withResolvers()
  const ctx = fakeContext({
    services: {
      agents: live,
      sessions: { get: () => undefined },
      sessionQuery: {
        observeSession: async (sid) => {
          if (sid === archivedDoneSid) {
            return {
              events: [
                { seq: 0, type: 'turn/start', data: { turn: 12 } },
                { seq: 1, type: 'turn/end', data: { turn: 12, reason: { kind: 'completed' } } },
              ],
              projections: { values: { inbox: {} } },
              [Symbol.dispose]() {},
            }
          }
          return { events: [], projections: { values: { inbox: {} } }, [Symbol.dispose]() {} }
        },
      },
    },
  })

  const bots = { b1: { id: 'b1', name: 'Bot1', sessionId: activeIdleSid } }
  const rt = {
    ctx,
    home,
    state: { bots, rooms: {} },
    chatOwners: new Map([[activeIdleSid, 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map([
      [archivedSchedSid, { botId: 'b1' }],
      [archivedDoneSid, { botId: 'b1' }],
    ]),
    taskOwners: new Map(),
    live,
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
    noteFailure: () => {},
    isLegacyGroupContext: () => false,
    chatOf: id => bots[id]?.sessionId,
    selfOf: id => (id === activeIdleSid ? 'b1' : 'b1'),
    isMain: () => false,
    isBotSession: id => id === activeIdleSid,
    botOf: id => bots[id],
    resolveAgent: async (id) => {
      resolvedIds.push(id)
      return undefined
    },
    deliver: async () => {},
    reconcileTasksAfterRestart: async () => {},
    settleRoomBatches: async () => {},
    reconcileCanceledDirectWorks: async () => {},
    recoverStagedPrivateReplies: async () => {},
    reconcileLostWorks: () => done.resolve(),
  }

  const timer = setTimeout(() => done.reject(new Error('resumeAll did not finish')), 8000)
  t.after(async () => {
    clearTimeout(timer)
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })

  install(rt)
  await done.promise
  await ctx.dispose()

  // 1) Neither archived segment nor active idle bot was cold-hydrated via resolveAgent!
  assert.deepEqual(resolvedIds, [])
  // 2) Stale archived scheduleRecoveries and scheduleOrigin + completed archived turn were all retired from inflight.json!
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.scheduleRecoveries?.[archivedSchedSid], undefined)
  assert.equal(saved.recoveryTurns.length, 0)
  assert.ok(warnings.some(w => w.includes('retired stale schedule recovery records on archived segment')))
})
