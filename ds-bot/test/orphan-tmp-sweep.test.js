import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { matchOrphanTempName, sweepOrphanTempFiles } from '../src/host/orphan-tmp-sweep.js'

test('matchOrphanTempName matches only known atomic-write orphan .tmp patterns', () => {
  assert.deepEqual(matchOrphanTempName('state.json.40372.d9dcf775-e575-43a4-869a-3df46ec22162.tmp'), { pid: 40372 })
  assert.deepEqual(matchOrphanTempName('task-board-v1.json.delta.4dacdf88-0d8b-4391-84e7-776862bbe340.tmp'), { pid: undefined })
  assert.deepEqual(matchOrphanTempName('inflight.json.99999.abcdef123456.tmp'), { pid: 99999 })
  assert.equal(matchOrphanTempName('state.json'), null)
  assert.equal(matchOrphanTempName('task-board-v1.json.delta'), null)
  assert.equal(matchOrphanTempName('random-user-note.tmp'), null)
  assert.equal(matchOrphanTempName('verify_release_admission.py.bak-pre-20261223'), null)
})

test('sweepOrphanTempFiles removes only aged dead-pid/allowlisted orphans and protects fresh, live, and unrelated files', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsb-orphan-tmp-'))
  const learning = join(home, 'learning')
  await mkdir(learning, { recursive: true })
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))

  const now = Date.now()
  const oldDate = new Date(now - 30 * 60_000)
  const freshDate = new Date(now - 60_000)

  const files = {
    deadState: join(home, 'state.json.40372.d9dcf775-e575-43a4-869a-3df46ec22162.tmp'),
    oldDelta: join(home, 'task-board-v1.json.delta.4dacdf88-0d8b-4391-84e7-776862bbe340.tmp'),
    deadLearning: join(learning, 'state.json.97896.2a1e0aae-e11a-4ed1-94bd-f081c9041cc4.tmp'),
    liveState: join(home, 'state.json.88888.11111111-2222-3333-4444-555555555555.tmp'),
    freshDelta: join(home, 'task-board-v1.json.delta.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp'),
    realState: join(home, 'state.json'),
    unrelatedTmp: join(home, 'user-custom.tmp'),
  }

  for (const [k, p] of Object.entries(files)) {
    await writeFile(p, 'x'.repeat(128))
    const ts = k === 'freshDelta' ? freshDate : oldDate
    await utimes(p, ts, ts)
  }

  const stats = await sweepOrphanTempFiles(home, {
    now,
    minAgeMs: 10 * 60_000,
    isPidDead: pid => pid !== 88888,
  })

  assert.equal(stats.removed, 3)
  assert.equal(stats.bytesReclaimed, 3 * 128)
  assert.equal(stats.skippedLive, 1)
  assert.equal(stats.skippedFresh, 1)

  assert.equal(existsSync(files.deadState), false)
  assert.equal(existsSync(files.oldDelta), false)
  assert.equal(existsSync(files.deadLearning), false)
  assert.equal(existsSync(files.liveState), true)
  assert.equal(existsSync(files.freshDelta), true)
  assert.equal(existsSync(files.realState), true)
  assert.equal(existsSync(files.unrelatedTmp), true)
})
