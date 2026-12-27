import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardStats, filtered, progressText, bucket, staleAfter } from '../src/client/board-view.js'

const now = Date.now()
const roster = {
  byId: { a: { id: 'a', name: 'Alpha', sectionId: 'research' }, b: { id: 'b', name: 'Beta' } },
  roomsById: { r: { id: 'r', name: 'Lab' } },
}
const base = { id: 't1', botId: 'a', roomId: 'r', title: 'Release', priority: 'high', status: 'doing', progress: { done: 2, total: 5 }, lastProgressAt: now }
const cards = [
  { ...base, status: 'review', dueAt: now - 3000 },
  { ...base, id: 't2', title: 'Manual', issuerId: 'b', status: 'review' },
  { ...base, id: 't3', botId: 'b', roomId: undefined, priority: 'low', status: 'blocked', lastProgressAt: now - staleAfter, dueAt: now - 4000 },
  { ...base, id: 't4', status: 'done', archived: true, dueAt: now - 5000 },
]
test('board, compact rows and sidebar use identical filters, archived cards do not inflate alerts', () => {
  assert.deepEqual(boardStats(cards, now), { open: 3, blocked: 1, review: 2, mine: 1, overdue: 2, oldest: 4000, stale: 1 })
  const ids = filters => filtered(cards, filters, roster, now).map(c => c.id)
  assert.deepEqual(ids({ mine: true }), ['t1'])
  assert.deepEqual(ids({ sectionId: 'research', due: 'overdue', roomId: 'r', priority: 'high', botId: 'a', mine: true }), ['t1'])
  assert.deepEqual(ids({ botId: 'b', sectionId: 'research' }), [])
  assert.deepEqual(ids({ query: 'manual' }), ['t2'])
  assert.deepEqual(ids({ query: 't4' }), ['t4'])
  assert.deepEqual(ids({ alert: 'stale' }), ['t3'])
  assert.deepEqual(ids({ due: 'none' }), ['t2'])
  assert.equal(progressText(base), '2/5')
  assert.equal(progressText({ ...base, status: 'pending', delivery: 'sent', progress: { total: 0 } }), 'Sent')
  assert.equal(bucket({ status: 'ready' }), 'doing')
  assert.equal(bucket({ status: 'ended' }), 'archive')
})
