import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const src = readFileSync(new URL('../../optional-dsh-runtime-patches/patched-session-controller/client.js', import.meta.url), 'utf8')

function method(name, nextName) {
  const start = src.indexOf(name)
  const end = src.indexOf(nextName, start)
  assert.ok(start >= 0 && end > start)
  return src.slice(start, end).trim()
}

// 使用发行补丁的原始方法，模拟服务按序返回、视图异步接收以及切槽时的并发。
function fixture({ pages = 42, bodyAt = 41, active = true, botMode = true, initialBody = true } = {}) {
  let current = 'a', visibleHead = initialBody ? 'original' : null, calls = 0
  const before = [], updates = [], listeners = new Map()
  const target = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type) },
  }
  const edge = { isConnected: true }
  const node = (key, earlier, visible = true) => ({
    getClientRects: () => visible ? [{}] : [],
    closest: selector => selector === '[data-chat-flow-key]' ? { getAttribute: () => key } : null,
    compareDocumentPosition: () => earlier ? 4 : 2,
  })
  const flow = {
    ...target, scrollHeight: 300,
    querySelector: () => edge,
    querySelectorAll: () => [node('hidden-' + calls, true, false), ...(visibleHead ? [node(visibleHead, visibleHead === 'older')] : [])],
  }
  const slot = { getAttribute: () => active ? current : 'different', querySelector: () => flow }
  const env = {
    ...target, document: { ...target, querySelector: () => slot },
    __DS_BOT_RAM_DECK__: { getSnapshot: () => ({ botMode, activeMainId: current }) },
    SessionLogOffset: n => n,
    _deepseek_ai_dsh_api_gateway_client: { isRemoteFailure: () => true },
    setTimeout: fn => setImmediate(fn),
  }
  const script = method('const HISTORY_PAGE_OPTIONS =', 'const JUMP_PAGE_OPTIONS =') +
    '\n(class Window { ' + method('async loadOlder() {', '/** Jump loader:') +
    '\n' + method('prependWindow(entries, hasMore) {', '/** Append one stream-validated') + ' })'
  const Host = vm.runInNewContext(script, env)
  const host = Object.assign(new Host(), {
    sessionId: 'a', events: {
      async prepend(request) {
        assert.equal(request.maxMessages, 40)
        assert.equal(request.beforeSeq, pages - calls)
        before.push(request.beforeSeq)
        calls++
        await hooks.fetch?.(calls)
        if (hooks.stall === calls) return
        const event = calls === bodyAt ? { type: 'user/message', data: { source: { kind: 'user' } } }
          : { type: 'tool/result', data: {} }
        host.prependWindow([{ event: { ...event, seq: pages - calls } }], calls < pages)
      },
    },
    eventSource: {
      prepend(entries) {
        updates.push(Array.from(entries, x => x.event.seq))
        flow.scrollHeight += 43
        if (entries.some(x => x.event.type === 'user/message')) visibleHead = 'older'
      },
    },
    baseSeq: pages, hasMore: true, openState: 'open', openGeneration: 1,
    pendingHistory: null, loadingOlder: false, jumpPromise: null, notifier: { markDirty() {} },
  })
  const hooks = {
    host, before, updates, listeners,
    switchTo(id) {
      current = id
      listeners.get('dsbot-deck-switch')?.({ detail: { sessionId: id } })
    },
    append() { visibleHead = 'tail' },
    clean() {
      assert.equal(host.loadingOlder, false)
      assert.equal(host.pendingHistory, null)
      assert.equal(listeners.size, 0)
    },
  }
  return hooks
}

test('one earlier click crosses more than five folded pages, ignoring changes in height and hidden rows', async () => {
  const f = fixture()
  await Promise.all([f.host.loadOlder(), f.host.loadOlder()])
  assert.equal(f.before.length, 41)
  assert.equal(f.host.baseSeq, 1)
  assert.equal(f.host.hasMore, true)
  assert.ok(f.updates.length < 15)
  assert.deepEqual(f.updates.reverse().flat(), Array.from({ length: 41 }, (_, i) => i + 1))
  f.clean()
})

test('a live reply arriving at the tail cannot satisfy a request for earlier text', async () => {
  const f = fixture({ initialBody: false, bodyAt: 10 })
  f.fetch = page => { if (page === 1) f.append() }
  await f.host.loadOlder()
  assert.equal(f.before.length, 10)
  f.clean()
})

test('switching away and back cancels the page chain, preserving only its own contiguous prefix', async () => {
  const f = fixture()
  f.fetch = page => { if (page === 2) { f.switchTo('b'); f.switchTo('a') } }
  await f.host.loadOlder()
  assert.equal(f.before.length, 2)
  assert.deepEqual(f.updates, [[40, 41]])
  f.clean()
})

test('errors and an unchanged cursor stop safely and allow another click', async () => {
  const f = fixture({ pages: 9, bodyAt: 7 })
  f.fetch = page => { if (page === 3) throw new Error('offline') }
  await f.host.loadOlder()
  assert.deepEqual(f.updates, [[7, 8]])
  f.clean()
  const g = fixture()
  g.stall = 1
  await g.host.loadOlder()
  assert.equal(g.before.length, 1)
  assert.equal(g.host.baseSeq, 42)
  g.clean()
})

test('plain, inactive and short chats remain single-page, a replaced window never receives stale rows', async () => {
  for (const opts of [{ botMode: false }, { active: false }, { bodyAt: 1 }]) {
    const f = fixture(opts)
    await f.host.loadOlder()
    assert.equal(f.before.length, 1)
    f.clean()
  }
  const f = fixture()
  f.fetch = () => { f.host.openGeneration++ }
  await f.host.loadOlder()
  assert.equal(f.before.length, 1)
  assert.deepEqual(f.updates, [])
  f.clean()
})

test('no earlier body exhausts a finite history once and the reader can cancel early', async () => {
  const f = fixture({ pages: 9 })
  await f.host.loadOlder()
  await f.host.loadOlder()
  assert.equal(f.before.length, 9)
  assert.equal(f.host.hasMore, false)
  assert.equal(f.host.baseSeq, 0)
  f.clean()
  const g = fixture()
  g.fetch = page => g.listeners.get('wheel')?.({ type: 'wheel', deltaY: page === 3 ? 1 : -1 })
  await g.host.loadOlder()
  assert.equal(g.before.length, 3)
  g.clean()
})

// 使用同一补丁中的跳转页常量，确认冷启动小页不受深页策略影响。
test('dense folds graduate to the existing jump budget and release the busy state on the last page', async () => {
  const budgets = []
  const script = method('const HISTORY_PAGE_OPTIONS =', '* Owns a session').split('/**')[0] +
    '\n(class Window { ' + method('async loadOlder() {', '/** Jump loader:') +
    '\n' + method('prependWindow(entries, hasMore) {', '/** Append one stream-validated') + ' })'
  const flow = {
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
  }
  const slot = { getAttribute: () => 'test', querySelector: () => flow }
  const Window = vm.runInNewContext(script, {
    __DS_BOT_RAM_DECK__: { getSnapshot: () => ({ botMode: true, activeMainId: 'test' }) },
    document: { querySelector: () => slot }, setTimeout: fn => setImmediate(fn), SessionLogOffset: Number,
  })
  let rows = 0
  const host = Object.assign(new Window(), {
    sessionId: 'test', openGeneration: 3, openState: 'open', hasMore: true, baseSeq: 3960,
    loadingOlder: false, pendingHistory: null, notifier: { markDirty() {} },
    events: {
      async prepend({ beforeSeq, maxMessages }) {
        budgets.push(maxMessages)
        const count = maxMessages === 40 ? 240 : 3000
        const first = beforeSeq - count
        const entries = Array.from({ length: count }, (_, i) => ({ event: { seq: first + i, type: 'tool/result' } }))
        host.prependWindow(entries, first > 0)
      },
    },
    eventSource: { prepend(entries) { rows += entries.length } },
  })
  await host.loadOlder()
  assert.deepEqual(budgets, [40, 40, 40, 40, 500])
  assert.equal(host.baseSeq, 0)
  assert.equal(rows, 3960)
  assert.equal(host.loadingOlder, false)
})

test('slow foreground mount stops paging without losing an earlier page or the reader cancellation', async () => {
  const script = method('const HISTORY_PAGE_OPTIONS =', '* Owns a session').split('/**')[0] +
    '\n(class Window { ' + method('async loadOlder() {', '/** Jump loader:') +
    '\n' + method('prependWindow(entries, hasMore) {', '/** Append one stream-validated') + ' })'
  for (const mode of ['mount', 'leave', 'no-body']) {
    let loaded = false, watching = 0, reads = 0, waits = 0
    const listeners = new Map(), timers = new Set()
    const flow = {
      querySelector: () => null,
      querySelectorAll: () => loaded ? [{ closest: () => null, getClientRects: () => [{}] }] : [],
      addEventListener: (k, f) => listeners.set(k, f),
      removeEventListener: k => listeners.delete(k),
    }
    const slot = { getAttribute: () => 'a', querySelector: () => flow }
    const Window = vm.runInNewContext(script, {
      document: { querySelector: () => slot }, SessionLogOffset: Number,
      __DS_BOT_RAM_DECK__: { getSnapshot: () => ({ botMode: true, activeMainId: 'a' }) },
      setTimeout(fn, ms) {
        const id = { fn }
        timers.add(id)
        if (ms < 60 || mode === 'no-body') setImmediate(() => { if (timers.delete(id)) fn() })
        return id
      },
      clearTimeout: id => timers.delete(id),
      MutationObserver: class {
        constructor(notify) { this.notify = notify }
        observe(target) {
          assert.equal(target, flow)
          waits++
          watching++
          if (mode === 'no-body') return
          setImmediate(() => {
            if (mode === 'leave') listeners.get('wheel')({ type: 'wheel', deltaY: 12 })
            else { loaded = true; this.notify() }
          })
        }
        disconnect() { watching-- }
      },
    })
    const host = Object.assign(new Window(), {
      sessionId: 'a', openGeneration: 3, openState: 'open', hasMore: true, baseSeq: 2,
      loadingOlder: false, pendingHistory: null, notifier: { markDirty() {} },
      events: { async prepend() {
        reads++
        host.prependWindow([{ event: { seq: 2 - reads, type: 'user/message', data: { source: { kind: 'user' } } } }], reads < 2)
      } },
      eventSource: { prepend() {} },
    })
    await host.loadOlder()
    assert.equal(reads, mode === 'no-body' ? 2 : 1)
    assert.equal(waits, 1)
    assert.equal(watching + timers.size + listeners.size, 0)
    assert.equal(host.loadingOlder, false)
    assert.equal(host.baseSeq, 2 - reads)
    assert.equal(host.pendingHistory, null)
  }
})

test('expanded work lists allow vertical scroll chaining only at their edge', () => {
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  const rule = css.match(/\.bt-steps-fold>\.bt-agent-activity\{([^}]+)\}/)?.[1]
  assert.match(rule, /overflow-y:auto\b/)
  assert.match(rule, /overscroll-behavior-x:contain\b/)
  assert.match(rule, /overscroll-behavior-y:auto\b/)
})

test('cached chat rows do not inherit composer size changes from the navigation area', () => {
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  const reset = css.split(/\r?\n/).filter(line => line.includes('--dsh-composer-height:initial'))
  assert.deepEqual(reset, ['[data-dsbot-deck-slot] [data-conversation-scroll] [data-chat-flow]:not([data-step-process-content]){--dsh-composer-height:initial;--dsh-conversation-viewport-height:initial}'])
  assert.ok(css.includes('[data-conversation-scroll] [class*="_toBottomSlot"]{bottom:calc(var(--dsh-composer-height,152px) + 8px)!important}'))
})
