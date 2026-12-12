import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listedOpener } from '../src/client/open-listed.js'
import { bindOpeningWait, openingModel } from '../src/client/opening-state.js'
import { createSource } from '../src/client/sources.js'

test('a list update already in flight cannot reopen a superseded historical Session', () => {
  const list = createSource({ byId: { current: { id: 'current' } } })
  const opened = []
  const finished = []
  const show = listedOpener({ list, open: id => opened.push(id), done: id => finished.push(id) })
  list.subscribe(() => show('current'))
  show('history')

  list.set(state => ({ byId: { ...state.byId, history: { id: 'history' } } }))

  assert.deepEqual(opened, ['current'])
  assert.deepEqual(finished, ['history'])
})

test('a newer wait started by the opening cover keeps its own subscription', () => {
  const list = createSource({ byId: {} })
  const opened = []
  const show = listedOpener({
    list,
    open: id => opened.push(id),
    begin: id => { if (id === 'history') show('latest') },
  })
  show('history')
  list.set({ byId: { history: { id: 'history' } } })
  list.set(state => ({ byId: { ...state.byId, latest: { id: 'latest' } } }))

  assert.deepEqual(opened, ['latest'])
})

test('a list that synchronously reports a newly available Session opens it once', () => {
  const snapshot = { byId: {} }
  const opened = []
  let unsubscribed = 0
  const list = {
    getSnapshot: () => snapshot,
    subscribe(check) {
      snapshot.byId.history = { id: 'history' }
      check()
      check()
      return () => { unsubscribed += 1 }
    },
  }
  const show = listedOpener({ list, open: id => opened.push(id) })
  show('history')
  assert.deepEqual(opened, ['history'])
  assert.equal(unsubscribed, 1)
})

test('disposing navigation cancels the outstanding list subscription and cover', () => {
  const list = createSource({ byId: {} })
  const ui = createSource({ pendingOpen: null })
  const timers = new Set()
  const wait = bindOpeningWait(ui, {
    schedule(fn) {
      timers.add(fn)
      return fn
    },
    clear: fn => timers.delete(fn),
  })
  const opened = []
  const show = listedOpener({
    list, open: id => opened.push(id), begin: target => wait.begin({ target }), done: wait.end,
  })
  show('history')
  assert.equal(timers.size, 1)
  show.cancel()
  list.set({ byId: { history: { id: 'history' } } })

  assert.deepEqual(opened, [])
  assert.equal(ui.getSnapshot().pendingOpen, null)
  assert.equal(timers.size, 0)
})

test('a late timer cannot mark a second opening of the same Session slow', () => {
  const ui = createSource({ pendingOpen: null })
  const timers = []
  const cleared = []
  let slow = 0
  const wait = bindOpeningWait(ui, {
    schedule: fn => timers.push(fn),
    clear: id => cleared.push(id),
    onSlow: () => { slow += 1 },
  })
  wait.begin({ target: 'history' })
  wait.begin({ target: 'history' })
  timers[0]()
  assert.equal(ui.getSnapshot().pendingOpen.slow, undefined)
  assert.equal(slow, 0)
  wait.end()
  assert.deepEqual(cleared, [1, 2])
  timers[1]()
  assert.equal(slow, 0)
})

test('a warmed Session keeps the opening cover until it is the current view', t => {
  const previous = globalThis.__DS_BOT_RAM_DECK__
  globalThis.__DS_BOT_RAM_DECK__ = { isOpen: () => true }
  t.after(() => {
    if (previous === undefined) delete globalThis.__DS_BOT_RAM_DECK__
    else globalThis.__DS_BOT_RAM_DECK__ = previous
  })
  const pending = { target: 'history', id: 'bot', name: 'Reviewer' }
  assert.equal(openingModel({ pending, current: 'other' }).name, 'Reviewer')
  assert.equal(openingModel({ pending, current: 'history' }), null)
})
