import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// 公共仓库的可选补丁与 npm 测试 Harness 分开存放。使用本仓库两件补丁，
// 其余依赖从各自已安装的 Harness 包解析，以便普通 npm test 也能覆盖候选。
const patches = new URL('../../optional-dsh-runtime-patches/', import.meta.url)
const loopDir = new URL('patched-agent-loop/', patches).href
const controllerDir = new URL('patched-api-session-controller-server/', patches).href
const loopPackage = import.meta.resolve('@deepseek-ai/dsh-agent-loop')
const controllerPackage = import.meta.resolve('@deepseek-ai/dsh-api-session-controller')
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? ''
    if (parent.startsWith(loopDir) && specifier === '@deepseek-ai/dsh-api-session-controller')
      return { shortCircuit: true, url: new URL('index.js', controllerDir).href }
    if (!specifier.startsWith('.') && !specifier.includes(':') && !specifier.startsWith('/')) {
      if (parent.startsWith(loopDir)) return next(specifier, { ...context, parentURL: loopPackage })
      if (parent.startsWith(controllerDir)) return next(specifier, { ...context, parentURL: controllerPackage })
    }
    return next(specifier, context)
  }
})
let AgentLoop
try { ({ AgentLoop } = await import(new URL('index.js', loopDir))) }
finally { hooks.deregister() }

const quiet = Symbol.for('ds-bot.quiet-exit.v1')
const setup = Symbol.for('ds-bot.agent-setup.v1')

function fixture(t, open, initializeAgent) {
  const original = [globalThis[quiet], globalThis[setup]]
  t.after(() => {
    for (const [i, key] of [quiet, setup].entries()) {
      if (original[i] === undefined) delete globalThis[key]
      else globalThis[key] = original[i]
    }
  })
  globalThis[quiet] = { sealed: false }
  globalThis[setup] = 0
  const owner = { effect: () => () => {}, fiber: { assertActive() {} } }
  const loop = {
    runtime: { ctx: { sessions: { prepare: id => ({ id }) } } },
    ownership: {
      signal: new AbortController().signal, isActive: () => true,
      trackWrapper: promise => { loop.tracked = promise }
    },
    appendUnstoredSuffix: async () => {}, initializeAgent
  }
  return signal => {
    loop.tracked = undefined
    const pending = AgentLoop.prototype.resumeWith.call(loop, owner, { open }, { resumeSessionId: 'quiet-test', signal })
    if (!globalThis[quiet]?.sealed) assert.equal(loop.tracked, pending)
    return pending
  }
}

test('quiet exit waits for a cold resume from the first writable open through publication', async t => {
  const opening = Promise.withResolvers()
  const publishing = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const handle = { read: async () => ({ events: [] }), header: {}, close: async () => {} }
  const resume = fixture(t, () => opening.promise, async (_owner, { stored }) => {
    assert.equal(stored.handle, handle)
    entered.resolve()
    return publishing.promise
  })
  const pending = resume()
  assert.equal(globalThis[setup], 1)
  opening.resolve(handle)
  await entered.promise
  assert.equal(globalThis[setup], 1)
  publishing.resolve('published')
  assert.equal(await pending, 'published')
  assert.equal(globalThis[setup], 0)
})

test('sealed resume rejects before opening a writer and can retry after cancellation', async t => {
  let opens = 0
  const resume = fixture(t, async () => { opens++; throw new Error('open failed') })
  globalThis[quiet].sealed = true
  await assert.rejects(resume(), /Host is closing/)
  assert.equal(opens, 0)
  assert.equal(globalThis[setup], 0)
  delete globalThis[quiet]
  await assert.rejects(resume(), /open failed/)
  assert.equal(opens, 1)
  assert.equal(globalThis[setup], 0)
})

test('failed cold reads remain visible until the writable handle finishes closing', async t => {
  const closing = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const resume = fixture(t, async () => ({
    read: async () => { throw new Error('read failed') },
    close: () => { closing.resolve(); return closed.promise }
  }))
  const pending = resume()
  await closing.promise
  assert.equal(globalThis[setup], 1)
  closed.resolve()
  await assert.rejects(pending, /read failed/)
  assert.equal(globalThis[setup], 0)
})

test('aborting resume returns promptly while a late writable open and its close still block exit', async t => {
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  const opening = Promise.withResolvers()
  const closing = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const resume = fixture(t, () => { entered.resolve(); return opening.promise })
  const pending = resume(controller.signal)
  await entered.promise
  controller.abort(new Error('caller stopped'))
  await assert.rejects(pending, /caller stopped/)
  assert.equal(globalThis[setup], 1)
  opening.resolve({ close: () => { closing.resolve(); return closed.promise } })
  await closing.promise
  assert.equal(globalThis[setup], 1)
  closed.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(globalThis[setup], 0)
})
