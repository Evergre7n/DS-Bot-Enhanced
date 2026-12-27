import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { installRamDeck } from '../src/client/ram-deck.js'
import { createSource, indexRoster } from '../src/client/sources.js'

function setup(t) {
  const bots = Array.from({ length: 30 }, (_, i) => ({ id: 'chat'+i }))
  const input = { bots, rooms: [{ id:'room', members: ['chat0'] }], agents: [{id:'a', sessions:['a0']}] }
  const state = indexRoster(input)
  const current = createSource({ key: 'chat0' })
  const kept = new Map(), loads = []
  const sessions = {
    list: createSource({ byId: { ...state.byId, ...state.roomsById } }),
    binding: id => kept.get(id)?.binding,
    retain(id) {
      const ref = { sessionId: id, binding:{ session:createSource({ openState:'open' }) }, release() {
        if (this.released) throw new Error('Double release')
        this.released = true
        if (kept.get(id) === this) kept.delete(id)
      } }
      loads.push(id)
      kept.set(id,ref)
      return ref
    },
  }
  const ctx = { get: () => ({ adapter: { current } }), sessions }
  const deck = installRamDeck({ ctx, roster:createSource(state), surface:createSource({ mode:'bot' }), currentPart:bot=>bot.id })
  t.after(() => deck.dispose())
  return { deck, load: id => current.set({ key:id }), loads, kept, input, state }
}

test('leaving a row or switching conversations cancels the old dwell without loading that history', async t => {
  const { deck, load, loads } = setup(t)
  deck.hoverPrewarm('chat1')
  deck.cancelHover?.('chat1')
  await delay(200)
  assert.deepEqual(loads, ['chat0'])
  deck.hoverPrewarm('chat2')
  load('chat3')
  await delay(200)
  assert.deepEqual(loads, ['chat0','chat3'])
  deck.hoverPrewarm('chat4')
  deck.cancelHover?.('chat2')
  await delay(200)
  assert.deepEqual(loads, ['chat0','chat3','chat4'])
  assert.equal(deck.getSnapshot().entries.some(([id]) => id === 'chat4'), false)
})

test('rapid switches release evicted references and keep the latest session active', async t => {
  const { deck, load, kept } = setup(t)
  for(let i=0; i<240; i++) load('chat'+(i%30))
  await delay(20)
  assert.equal(deck.getSnapshot().activeMainId,'chat29')
  assert.ok(kept.size <= deck.stats().maxSlots)
  assert.ok(deck.getSnapshot().entries.length <= deck.stats().maxDomSlots)
  assert.ok(deck.getSnapshot().entries.some(([id]) => id === 'chat29'))
  deck.dispose()
  await delay(20)
  assert.equal(kept.size, 0)
})

test('switching retains DOM order and evicts by visit time, independently of mount order', t => {
  const { deck, load } = setup(t)
  const ids = () => deck.getSnapshot().entries.map(([id]) => id)
  for (let i = 1; i < 4; i++) load('chat' + i)
  const order = ids()
  for (const id of ['chat0', 'chat2', 'chat0', 'chat3', 'chat1']) {
    load(id)
    assert.equal(deck.getSnapshot().activeMainId, id)
    assert.deepEqual(ids(), order)
  }
  deck.ensureImmediate('chat4')
  load('chat4')
  assert.deepEqual(ids(), [...order.filter(id => id !== 'chat2'), 'chat4'])
})

test('idle hover data cools without discarding the active session or starting more sessions', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { deck, loads, kept } = setup(t)
  deck.hoverPrewarm('chat1')
  t.mock.timers.tick(200)
  assert.equal(kept.size, 2)
  t.mock.timers.tick(3 * 60_000)
  t.mock.timers.tick(1)
  assert.deepEqual([...kept.keys()], ['chat0'])
  assert.deepEqual(loads, ['chat0','chat1'])
  assert.equal(deck.stats().warmDataCount, 1)
  deck.dispose()
  t.mock.timers.tick(1)
  assert.equal(kept.size, 0)
})

test('idle eviction respects drafts, pending sends and middle positions; it never remounts a stale conversation', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const old = globalThis.document
  const events = new Map()
  t.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old })
  globalThis.document = {
    addEventListener: (type, callback) => events.set(type, callback),
    removeEventListener(type, callback) { if (events.get(type) === callback) events.delete(type) },
  }
  const { deck, kept, loads, load } = setup(t)
  const scroll = (id, y) => events.get('scroll')?.({ target: {
    hasAttribute: name => name === 'data-conversation-scroll',
    closest: () => ({ getAttribute: name => name === 'data-dsbot-deck-slot' ? id : null }),
    clientHeight: 800, scrollTop: y, scrollHeight: 5000,
  } })
  const wait = () => { t.mock.timers.tick(12 * 60_000); t.mock.timers.tick(1) }
  for (const id of ['chat0','chat1','chat2','chat3','chat4']) {
    load(id)
    scroll(id, id === 'chat2' ? 2100 : 4200)
  }
  deck.keepInput('chat3', true)
  kept.get('chat1').binding.session.set({ openState:'open', pendingSubmissions:[{}] })
  wait()
  assert.deepEqual([...kept.keys()], ['chat1','chat2','chat3','chat4'])
  kept.get('chat1').binding.session.set({ openState:'open' })
  wait()
  assert.deepEqual([...kept.keys()], ['chat2','chat3','chat4'])
  assert.deepEqual(deck.getSnapshot().entries.map(([id]) => id), ['chat2','chat3','chat4'])
  load('chat2')
  scroll('chat2', 4200)
  load('chat4')
  deck.keepInput('chat3', false)
  wait()
  assert.deepEqual([...kept.keys()], ['chat4'])
  assert.equal(loads.length, 5)
  deck.dispose()
  wait()
  assert.equal(kept.size, 0)
  assert.equal(events.size, 0)
})

test('a rotated binding releases the exact previous reference even if its session ID is unchanged', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { deck, kept } = setup(t)
  const old = kept.get('chat0')
  old.binding.disposed = true
  deck.ensureImmediate('chat0')
  const replacement = kept.get('chat0')
  assert.notEqual(old, replacement)
  t.mock.timers.tick(1)
  assert.equal(old.released, true)
  assert.equal(replacement.released, undefined)
  deck.dispose()
  t.mock.timers.tick(1)
  assert.equal(replacement.released, true)
})

test('a report-only change keeps roster indexes while a transferred task gets a new owner index', t => {
  const { input,state } = setup(t)
  const later = indexRoster({ ...input, revision: 42 },state)
  for(const key of ['byId','roomsById','agentsById','agentOf']) assert.equal(later[key], state[key],key)
  const newBot = { ...input.bots[0], tasks:[{ sessionId:'worker' }] }
  const changed = indexRoster({ ...input, bots:[newBot,...input.bots.slice(1)] }, later)
  assert.equal(changed.byId.worker, newBot)
  assert.equal(later.byId.worker, undefined)
  assert.equal(changed.roomsById, later.roomsById)
})

test('keep layout only for a frozen, inert, inaccessible slot, never hide the visible conversation', t => {
  let css
  const old = globalThis.document
  t.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old })
  globalThis.document = {
    getElementById: () => null, createElement: () => ({}),
    head: { appendChild(node) { css = node.textContent } },
  }
  setup(t)
  const rule = css.split('\n').find(line => line.includes('content-visibility:hidden'))
  assert.ok(rule)
  assert.match(rule, /@supports.*\[data-dsbot-deck-inactive="true"\]\[aria-hidden="true"\]\[inert\]\[style\*="content-visibility: hidden"\]/u)
  assert.match(rule, /position:absolute!important/u)
  assert.match(rule, /pointer-events:none!important/u)
  assert.match(rule, /opacity:0!important/u)
  assert.doesNotMatch(rule, /deck-active|content-visibility:auto/u)
})

test('the previous message menu closes on switch but a new menu survives deferred layout notifications', async () => {
  const { onDeckDeparture } = await import('../src/client/ram-deck.js')
  const events = new EventTarget()
  let closed = 0
  const stop = onDeckDeparture(() => { closed++ }, events)
  const fire = phase => events.dispatchEvent(new CustomEvent('dsbot-deck-switch', { detail:{ phase } }))
  fire('sync')
  assert.equal(closed, 1)
  stop()
  const stopNext = onDeckDeparture(() => { closed++ }, events)
  for (const phase of ['raf1', 'raf2', 'settled']) fire(phase)
  assert.equal(closed, 1)
  fire('sync')
  assert.equal(closed, 2)
  stopNext()
})

test('an inactive reply waits for its own input, runs once and cannot steal focus after unmount', async () => {
  const { whenDeckActive } = await import('../src/client/ram-deck.js')
  const listener = new Set()
  const events = { addEventListener: (key, fn) => listener.add(fn), removeEventListener: (key, fn) => listener.delete(fn) }
  let hidden = true, calls = 0
  const node = { isConnected: true, closest: () => hidden ? node : null }
  const switchTo = () => { for (const fn of listener) fn() }
  const cancel = whenDeckActive(node, () => calls++, events)
  switchTo()
  assert.equal(calls, 0)
  hidden = false
  switchTo()
  switchTo()
  cancel()
  assert.equal(calls, 1)
  assert.equal(listener.size, 0)
  hidden = true
  const stop = whenDeckActive(node, () => calls++, events)
  stop()
  hidden = false
  switchTo()
  assert.equal(calls, 1)
  whenDeckActive(node, () => calls++, events)
  assert.equal(calls, 2)
})
