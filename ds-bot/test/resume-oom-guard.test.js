import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/resume.js'

test('resumeAll never cold-hydrates archived past segments (including disposed resumed turns and orphan scheduleRecoveries)', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsb-resume-oom-guard-'))
  const file = join(home, 'inflight.json')
  const archivedSchedSid = 'seg-archived-sched'
  const archivedOrphanSchedSid = 'seg-archived-orphan-sched'
  const archivedDoneSid = 'seg-archived-done'
  const archivedDisposedResumedSid = 'seg-archived-disposed-resumed'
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
      {
        sessionId: archivedDisposedResumedSid,
        record: {
          botId: 'b1',
          turn: 767,
          since: Date.now() - 86_400_000,
          resumed: true,
          trigger: { role: 'request', exchangeId: 'ex-old-1', senderSessionId: 'b2' },
        },
      },
    ],
    queued: {},
    scheduleRecoveries: {
      [archivedSchedSid]: { 'inp-1': { taskId: 'sched-1', at: Date.now() - 60_000 } },
      [archivedOrphanSchedSid]: { 'inp-2': { taskId: 'sched-2', at: Date.now() - 86_400_000 } },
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
          if (sid === archivedDisposedResumedSid) {
            return {
              events: [
                { seq: 0, type: 'turn/start', data: { turn: 767 } },
                { seq: 1, type: 'turn/end', data: { turn: 767, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } },
                { seq: 2, type: 'turn/start', data: { turn: 768 } },
                { seq: 3, type: 'turn/end', data: { turn: 768, reason: { kind: 'completed' } } },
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

  const bots = {
    b1: { id: 'b1', name: 'Bot1', sessionId: activeIdleSid },
    b2: { id: 'b2', name: 'Bot2', sessionId: 'b2-chat' },
  }
  const rt = {
    ctx,
    home,
    state: { bots, rooms: {} },
    chatOwners: new Map([[activeIdleSid, 'b1'], ['b2-chat', 'b2']]),
    groupOwners: new Map(),
    pastOwners: new Map([
      [archivedSchedSid, { botId: 'b1' }],
      [archivedOrphanSchedSid, { botId: 'b1' }],
      [archivedDoneSid, { botId: 'b1' }],
      [archivedDisposedResumedSid, { botId: 'b1' }],
    ]),
    taskOwners: new Map(),
    live,
    board: { restartReceipt: async () => undefined },
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
    noteFailure: () => {},
    isLegacyGroupContext: () => false,
    chatOf: id => bots[id]?.sessionId,
    selfOf: id => (id === 'b2-chat' ? 'b2' : 'b1'),
    isMain: () => false,
    isBotSession: id => id === activeIdleSid || id === 'b2-chat',
    botOf: id => bots[id],
    workOf: () => undefined,
    ownsWork: () => false,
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

  // 1) Neither archived segment (including disposed+resumed with subsequent turns) nor active idle bot was cold-hydrated!
  assert.deepEqual(resolvedIds, [])
  // 2) Both archived scheduleRecoveries (incl. orphan one without recoveryTurns) were retired silently without warn spam!
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.scheduleRecoveries?.[archivedSchedSid], undefined)
  assert.equal(saved.scheduleRecoveries?.[archivedOrphanSchedSid], undefined)
  // 3) Completed & scheduleOrigin turns were retired; disposed resumed historical record is retained safely without hydrating!
  assert.equal(saved.recoveryTurns.length, 1)
  assert.equal(saved.recoveryTurns[0].sessionId, archivedDisposedResumedSid)
  assert.equal(warnings.filter(w => w.includes('retired stale schedule recovery')).length, 0)
})
