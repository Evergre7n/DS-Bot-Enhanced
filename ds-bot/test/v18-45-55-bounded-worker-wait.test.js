import assert from 'node:assert/strict'
import test from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'

const flush = () => new Promise(resolve => setImmediate(resolve))
const child = { verdict: 'normal_wait', childCount: 1, activeChildNames: ['reader'], cpuDeltaSec: 0 }
const busy = { ...child, childCount: 0, activeChildNames: [], cpuDeltaSec: 0.1 }

// 只推进宿主心跳和两个时钟，原生会话、子进程、探针均不出测试进程。
async function fixture(t, route, sample = () => child) {
  let now = 1000
  let pulse
  let finish
  let calls = 0
  let cancels = 0
  let error
  const events = []
  t.mock.method(performance, 'now', () => now)
  t.mock.method(Date, 'now', () => now + 10000)
  const interval = globalThis.setInterval
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms !== 25) return interval(fn, ms, ...args)
    pulse = fn
    return { unref() {} }
  })
  const agy = route === 'agy'
  const engine = agy ? new AntigravityEngine('local-antigravity', {}, {}) : new AcpEngine('local-acp-test', {})
  const session = engine.sessionFor('host-test')
  session.acpSessionId = 'fake-child'
  session.configOptions = []
  session.push = ev => {
    events.push(ev)
    if (ev.type === 'error') error = ev.error
  }
  engine[route + 'StreamStallTimeoutMs'] = 100
  engine[route + 'ActiveToolStallTimeoutMs'] = 175
  engine[route + 'VerifiedBgHardCapMs'] = 300
  engine[route + 'LongWaitProbeAfterMs'] = 50
  engine[route + 'LongWaitProbeIntervalMs'] = 50
  engine[route + 'BgToolShowAfterMs'] = 25
  engine.probeLivenessFn = async () => sample()
  const peer = {
    notify(method) { if (method === 'session/cancel') cancels++ },
    request(method, _params, { signal }) {
      assert.equal(method, 'session/prompt')
      calls++
      return new Promise((_resolve, reject) => {
        finish = () => reject(Object.assign(new Error('fixture completed'), { code: 'TEST_END' }))
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  }
  engine.ensure = async () => peer
  engine.peer = peer
  const prompt = [{ type: 'text', text: 'fixture' }]
  const result = (agy ? engine.prompt(session, prompt, { turnId: 'local' })
    : engine.requestPrompt(peer, session, prompt)).catch(err => { error = err })
  await flush()
  assert.equal(calls, 1)
  assert.equal(typeof pulse, 'function')
  const watch = session[route + 'PromptWatch']
  const end = async () => { finish(); await result }
  t.after(end)
  return {
    watch, events, end,
    get cancels() { return cancels },
    async advance(ms) {
      assert.equal(ms % 25, 0)
      for (let elapsed = 0; elapsed < ms; elapsed += 25) {
        now += 25
        if (session[route + 'PromptWatch'] === watch) pulse()
        await flush()
      }
    },
    async timedOut() {
      assert.equal(cancels, 1, 'the original prompt must respect its wait cap')
      await result
      assert.equal(error?.code, 'ACP_PROGRESS_TIMEOUT')
      assert.equal(calls, 1)
      assert.equal(session[route + 'PromptWatch'], undefined)
      assert.equal(events.filter(e => e.type === 'status').at(-1)?.waitingBg, false)
    },
  }
}

for (const route of ['acp', 'agy']) {
  test(route + ' idle child gives bounded grace without updating last progress', async t => {
    const f = await fixture(t, route)
    await f.advance(275)
    assert.equal(f.cancels, 0)
    const status = f.events.filter(e => e.waitingBg)
    assert.ok(status.length >= 2)
    assert.ok(status.every(e => e.lastProgressAt === 11000))
    assert.deepEqual(status.at(-1).activeChildren, ['reader'])
    await f.advance(50)
    await f.timedOut()
  })

  test(route + ' persistent CPU activity cannot renew an idle prompt indefinitely', async t => {
    const f = await fixture(t, route, () => busy)
    await f.advance(275)
    assert.equal(f.cancels, 0)
    await f.advance(50)
    await f.timedOut()
  })

  test(route + ' real prompt progress just before the cap keeps its own idle allowance', async t => {
    const f = await fixture(t, route)
    await f.advance(275)
    f.watch.progress('result chunk')
    await f.advance(75)
    assert.equal(f.cancels, 0)
    await f.advance(50)
    await f.timedOut()
  })

  test(route + ' new active tool and approvals retain their own allowance', async t => {
    const f = await fixture(t, route)
    f.watch.approvals.add('consent')
    await f.advance(325)
    assert.equal(f.cancels, 0)
    f.watch.approvals.clear()
    f.watch.toolStates.set('tool', 'in_progress')
    f.watch.progress('accepted')
    await f.advance(150)
    assert.equal(f.cancels, 0)
    await f.advance(50)
    await f.timedOut()
  })

  for (const tool of [false, true]) {
    test(route + ' delayed probe cannot hold ' + (tool ? 'a tool' : 'an idle prompt') + ' past the cap', async t => {
      let release
      const f = await fixture(t, route, () => new Promise(resolve => { release = resolve }))
      if (tool) f.watch.toolStates.set('tool', 'pending')
      await f.advance(275)
      assert.equal(f.cancels, 0)
      assert.equal(typeof release, 'function')
      await f.advance(50)
      assert.equal(f.cancels, 1)
      release(child)
      await flush()
      assert.equal(f.cancels, 1)
      assert.equal(f.events.filter(ev => ev.waitingBg && ev.livenessVerdict === 'normal_wait').length, 0)
    })
  }

  test(route + ' late probe cannot resurrect a finished turn in the sidebar', async t => {
    let done
    const f = await fixture(t, route, () => new Promise(resolve => { done = resolve }))
    await f.advance(50)
    await f.end()
    const count = f.events.length
    done(child)
    await flush()
    assert.equal(f.events.length, count)
    assert.equal(f.cancels, 0)
  })
}
