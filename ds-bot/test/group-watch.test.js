import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { groupCache, followGroup, sameGroupPage } from '../src/client/group-watch.js'

function gate() {
  const watchers = new Set()
  let frozen = true
  return {
    isFrozen: () => frozen,
    freeze() { frozen = true },
    open() { frozen = false; for (const fn of watchers) fn() },
    subscribeUnfreeze(fn) { watchers.add(fn); return () => watchers.delete(fn) },
    count: () => watchers.size,
  }
}

test('a closed group round never asks for rows or repaints on later deck switches', async () => {
  const focus = gate(), page = { rows: [{ text: 'complete' }], open: false }
  const paint = []
  let fetches = 0
  const close = followGroup(focus, async () => { fetches++; return page }, view => { paint.push(view); return view.open })
  assert.equal(fetches,0)
  for (let i = 0; i < 50; i++) { focus.freeze(); focus.open() }
  await drain()
  assert.equal(focus.count(),0)
  for (let i = 0; i < 50; i++) { focus.freeze(); focus.open() }
  assert.equal(fetches,1)
  assert.deepEqual(paint,[page])
  close()
})

test('group replies pause on background decks and discard a stale response on unmount', async () => {
  const focus = gate()
  let reads = 0
  const deliveries = [], requests = []
  const close = followGroup(focus, () => new Promise(resolve => { reads++; requests.push(resolve) }), next => { deliveries.push(next); return next.open })
  focus.open()
  focus.freeze()
  requests.shift()({ rows: [1], open: true })
  await drain()
  assert.equal(reads,1)
  assert.deepEqual(deliveries,[])
  focus.open()
  assert.equal(reads,2)
  requests.shift()({ rows: [2], open: true })
  await drain()
  focus.freeze()
  focus.open()
  assert.equal(reads,3)
  close()
  requests.shift()({ rows: [3], open: false })
  await drain()
  assert.equal(focus.count(),0)
  assert.deepEqual(deliveries,[{ rows: [2], open: true }])
})

test('group reply cache bounds decoded text, refuses oversize pages and keeps hot items', () => {
  const cache = groupCache(4000, 2000, 10)
  const data = { rows: [{ text: '文'.repeat(500) }] }
  cache.set('hot', data)
  for (let i = 0; i < 50; i++) {
    cache.set(i,{ rows: [{ text: String(i).padEnd(520,'u') }] })
    assert.equal(cache.get('hot'), data)
  }
  assert.equal(cache.get(0),undefined)
  assert.ok(cache.get(49))
  cache.set('large',{ rows: [{ text: 'x'.repeat(1500) }] })
  assert.equal(cache.get('large'),undefined)
  assert.equal(cache.get('hot'),data)
  assert.ok(cache.get(49))
})

test('only changed group replies or activity repaint, including edits of the same length', () => {
  const text = '文'.repeat(70000)
  const first = { rows: [{ text, media: [{ id: 7, path: 'x' }] }], open: true, speaking: ['a'] }
  const next = structuredClone(first)
  assert.ok(sameGroupPage(first,next))
  next.rows[0].media[0].path = 'y'
  assert.ok(!sameGroupPage(first,next))
  assert.ok(!sameGroupPage(first,{ ...first, speaking: ['b'] }))
  assert.ok(!sameGroupPage(first,{ ...first, rows: [{ ...first.rows[0], text: text.slice(1)+'a' }] }))
  assert.ok(!sameGroupPage(first,{ ...first, open: false }))
  assert.ok(!sameGroupPage([1],{ 0: 1 }))
  assert.ok(!sameGroupPage({ a: undefined },{ b: undefined }))
})
