import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeBoard, mergeBoardPage } from '../src/client/board-poll.js'

const first = { version:'1', cards:[{id:'a'},{id:'b'}], warnings:[], unsupported:[] }
const tick = async () => { await new Promise(resolve => setImmediate(resolve)) }

function setup() {
  const requests = [], received = [], errors = []
  const intervals = new Set(), timers = new Set(), events = new Map()
  const listen = (name, f) => { assert.equal(events.has(name),false); events.set(name,f) }
  const remove = (name, f) => { assert.equal(events.get(name),f); events.delete(name) }
  const env = {
    addEventListener: listen, removeEventListener: remove,
    document:{ visibilityState:'visible', addEventListener:listen, removeEventListener:remove },
    setInterval: f => { intervals.add(f); return f }, clearInterval: id => intervals.delete(id),
    setTimeout: f => { timers.add(f); return f }, clearTimeout: id => timers.delete(id),
  }
  const advance = () => { for (const f of intervals) f() }
  const expire = () => { for (const f of timers) { timers.delete(f); f() } }
  const refresh = () => events.get('ds-bot:board-change')()
  const hide = value => { env.document.visibilityState = value ? 'hidden' : 'visible'; events.get('visibilitychange')() }
  const stop = observeBoard({
    every:15000, env,
    request:(since, signal) => new Promise((resolve,reject) => requests.push({ since,signal,resolve,reject })),
    receive:page => received.push(page), fail:error => errors.push(error),
  })
  const dispose = () => { stop(); assert.deepEqual([timers.size,intervals.size,events.size],[0,0,0]) }
  return { requests, received, errors, advance, expire, refresh, hide, dispose, timers }
}

test('uptime: coalesce ticks, discard late refreshes and settle outstanding work on hide or dispose', async () => {
  const s = setup()
  s.advance(); s.advance()
  assert.equal(s.requests.length,1)
  assert.equal(s.requests[0].signal.aborted,false)
  s.requests[0].resolve(first)
  await tick()
  assert.equal(s.received[0].cards.length,2)
  s.advance()
  assert.equal(s.requests[1].since,first.version)
  s.refresh()
  assert.equal(s.requests[1].signal.aborted,true)
  s.requests[2].resolve({ version:'3',base:'1',patch:[{id:'b',title:'latest'}] })
  s.requests[1].resolve({ version:'2',base:'1',patch:[{id:'b',title:'stale'}] })
  await tick()
  const page = s.received.at(-1)
  assert.equal(page.cards[1].title,'latest')
  assert.equal(page.cards[0],first.cards[0])
  s.advance(); s.hide(true)
  assert.equal(s.requests[3].signal.aborted,true)
  for (let i=0;i<40320;i++) { s.advance(); if (i%120 === 0) s.refresh() }
  assert.equal(s.requests.length,4)
  s.hide(false)
  assert.equal(s.requests.at(-1).since,'3')
  s.dispose()
  s.requests.at(-1).resolve(first)
  await tick()
  assert.equal(s.received.length,2)
  assert.deepEqual(s.errors,[])
})

test('uptime: deadline frees the next poll, mismatched bases refetch and no response is applied twice', async () => {
  const s = setup()
  s.expire()
  assert.equal(s.requests[0].signal.aborted,true)
  assert.equal(s.errors.length,1)
  s.advance()
  s.requests[1].resolve(first)
  await tick()
  s.advance()
  s.requests[2].resolve({version:'4',base:'3',patch:[{id:'private'}]})
  await tick()
  assert.equal(s.requests.length,4)
  assert.equal(s.requests[3].since,undefined)
  s.requests[3].resolve({version:'5',cards:[{id:'visible'}]})
  s.requests[0].resolve(first)
  await tick()
  assert.deepEqual(s.received.at(-1).cards,[{id:'visible'}])
  s.advance()
  s.requests[4].reject(new Error('offline'))
  await tick()
  assert.equal(s.errors.length,2)
  assert.equal(s.timers.size,0)
  s.dispose()
})

test('uptime: a rapid burst of writes preempts once and queues only the newest refresh', async () => {
  const s = setup()
  s.requests[0].resolve(first)
  await tick()
  s.refresh(); s.refresh()
  for (let i = 0; i < 500; i++) s.refresh()
  assert.equal(s.requests[1].signal.aborted, true)
  assert.equal(s.requests.length, 3)
  assert.equal(s.requests[2].signal.aborted, false)
  s.requests[2].resolve({ version:'3',base:'1',patch:[] })
  await tick()
  assert.equal(s.requests.length, 4)
  assert.equal(s.requests[3].since, '3')
  s.requests[3].resolve({ version:'4',base:'3',patch:[] })
  await tick()
  assert.equal(s.timers.size, 0)
  s.dispose()
})

test('uptime: a week of polls retains only the current version and one interval', async () => {
  const s = setup()
  s.requests[0].resolve(first)
  await tick()
  let changes = 0
  for (let i=1;i<=40320;i++) {
    s.advance()
    const { resolve,since } = s.requests.at(-1)
    assert.equal(s.timers.size,1)
    if (i%10 === 0) {
      changes++
      resolve({version:String(i),base:since,patch:[{id:'a',n:i}]})
    } else resolve({version:since,unchanged:true})
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(s.timers.size,0)
    assert.equal(s.received.at(-1).cards.length,2)
    assert.equal(s.received.at(-1).patch,undefined)
    s.requests.length = 0
    s.received.splice(0,s.received.length-1)
  }
  assert.equal(changes,4032)
  assert.equal(s.received.at(-1).cards[0].n,40320)
  assert.deepEqual(s.errors,[])
  s.dispose()
})

test('uptime: patches never mutate previous cards or lose notices and cannot replace a different scope', () => {
  assert.equal(mergeBoardPage(undefined,{version:'x',unchanged:true}),undefined)
  assert.equal(mergeBoardPage(first,{version:'y',base:'x',patch:[]}),undefined)
  const same = mergeBoardPage(first,{version:'1',unchanged:true,warnings:[{botId:'a'}]})
  assert.equal(same.cards,first.cards)
  assert.equal(same.warnings.length,1)
  const empty = mergeBoardPage(first,{version:'2',base:'1',patch:[]})
  assert.equal(empty.cards,first.cards)
  const next = mergeBoardPage(first,{version:'2',base:'1',patch:[{id:'a',n:2},{id:'c'}]})
  assert.deepEqual(next.cards,[{id:'a',n:2},{id:'b'},{id:'c'}])
  assert.equal(first.cards[0].n,undefined)
  assert.equal(mergeBoardPage(first,{version:'2',base:'1',patch:[{id:'c'},{id:'c'}]}),undefined)
})

test('a refresh just before a poll reuses that read and hidden windows release the timer', async () => {
  const listeners = new Map(), polls = new Map()
  let now = 0, count = 0
  const events = {
    addEventListener: (k, f) => listeners.set(k, f),
    removeEventListener: k => listeners.delete(k),
  }
  const env = {
    ...events, document: { ...events, visibilityState: 'visible' },
    setInterval(f, ms) { polls.set(f, now + ms); return f },
    clearInterval: id => polls.delete(id),
    setTimeout, clearTimeout,
  }
  const stop = observeBoard({ every: 15000, env,
    request: async () => { count++; return first },
    receive: () => {}, fail: assert.fail })
  try {
    await tick()
    now = 14990
    listeners.get('ds-bot:board-change')()
    await tick()
    assert.equal(count, 2)
    assert.deepEqual([...polls.values()], [29990])
    env.document.visibilityState = 'hidden'
    listeners.get('visibilitychange')()
    assert.equal(polls.size, 0)
    now = 30000
    env.document.visibilityState = 'visible'
    listeners.get('visibilitychange')()
    await tick()
    assert.equal(count, 3)
    assert.deepEqual([...polls.values()], [45000])
  } finally { stop() }
  assert.equal(listeners.size + polls.size, 0)
})
