import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const folder = new URL('../../optional-electron-shell-patches/', import.meta.url)
const source = name => readFileSync(new URL(name, folder), 'utf8')
const asModule = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
const hostModule = asModule(`
  let request
  export const setRequest = next => { request = next }
  export const requestQuietExit = state => request(state)
`)
const noticeModule = asModule('export class BackgroundNotice { dispose() {} }')
const trayModule = asModule(source('tray.mjs'))
const shellModule = asModule(source('shell.mjs')
  .replace('./background-notice.mjs', noticeModule)
  .replace('./host-process.mjs', hostModule)
  .replace('./tray.mjs', trayModule))
const { createShell, SHELL_TEXT } = await import(shellModule)
const { setRequest } = await import(hostModule)

const quietArg = '--ds-bot-quit-when-idle'
const gracefulArg = '--ds-bot-graceful-quit'
const main = source('main.mjs')

function section(start, end) {
  const first = main.indexOf(start)
  const last = main.indexOf(end, first + 1)
  assert(first >= 0 && last > first)
  return main.slice(first, last)
}

// 只执行实际入口的锁与第二实例分支，隔离 Electron、窗口及其他启动代码。
const bootstrap = section('const gracefulQuitArg =', '  logs = new LogFile(') +
  section("  app.on('second-instance'", '  // An error that nothing caught') +
  section("  app.on('before-quit'", '  app.whenReady()') + '}'

function launch({ argv = [], lock = true, canonical, app = new EventEmitter(), shell = {}, startWindow = {} } = {}) {
  const actions = []
  const receipts = []
  const staged = new Map()
  Object.assign(app, {
    isPackaged: canonical !== undefined,
    exit: code => actions.push(['exit', code]),
    relaunch: options => actions.push(['relaunch', options.execPath, ...options.args]),
    requestSingleInstanceLock: () => { actions.push(['lock']); return lock },
    getPath: () => 'app data',
  })
  runInNewContext(bootstrap, {
    app, shell, startWindow,
    process: { argv: ['desktop', ...argv], execPath: 'desktop', pid: 42 },
    join, randomUUID, mkdirSync() {},
    writeFileSync: (path, content) => { staged.set(path, content) },
    renameSync: (old, next) => {
      assert.notEqual(old, next)
      assert.match(next, /quiet-exit-status\.json$/u)
      receipts.push(JSON.parse(staged.get(old)))
      staged.delete(old)
    },
    rmSync: path => { staged.delete(path) },
    copying: undefined, host: undefined, stopped: false,
    console: { warn: assert.fail },
    canonicalExecPath: () => canonical,
  })
  return { app, actions, receipts }
}

function shellFixture({ trayAvailable = true, hostAvailable = true, ready = true, quitFails = false } = {}) {
  const actions = []
  const requests = []
  let menu
  let busy = false
  const fakeTray = class Tray extends EventEmitter {
    constructor() {
      super()
      if (!trayAvailable) throw new Error('Tray unavailable')
    }
    setToolTip() {}
    setContextMenu(template) { menu = template }
    destroy() {}
  }
  setRequest(onState => {
    if (!hostAvailable) throw new Error('Host unavailable')
    const request = {
      state: (state, reason = 'test', remaining = null) => onState({ state, remaining, reason }),
      cancelled: false,
      cancelCount: 0,
    }
    requests.push(request)
    return { cancel() { request.cancelled = true; request.cancelCount++ }, dispose() {} }
  })
  const app = new EventEmitter()
  const shell = createShell({
    electron: { app, Tray: fakeTray, Menu: { buildFromTemplate: template => template } },
    platform: 'win32',
    messages: () => SHELL_TEXT.en,
    trayImage: () => ({}),
    window: () => undefined,
    build: () => { actions.push('build') },
    reveal: () => { actions.push('reveal') },
    quit: () => {
      if (quitFails) throw new Error('synthetic desktop quit failure')
      if (appQuitAllowed()) actions.push('quit')
    },
    ready: () => ready,
    busy: () => busy,
    notice: { marker: () => undefined, show: async () => ({ response: 0 }) },
    log: { warn() {} },
  })
  shell.install()
  const appQuitAllowed = () => {
    let allowed = true
    app.emit('before-quit', { preventDefault() { allowed = false } })
    return allowed
  }
  app.quit = () => { if (appQuitAllowed()) actions.push('legacy quit') }
  const { receipts } = launch({ app, shell, startWindow: { focus: () => { actions.push('focus'); return false } } })
  return {
    actions, requests, receipts, shell,
    second: (...argv) => { app.emit('second-instance', {}, argv) },
    click: label => menu.find(item => item.label === label).click(),
    item: label => menu.find(item => item.label === label),
    setBusy: () => { busy = true },
  }
}

test('maintenance commands never initialize a cold desktop process', () => {
  for (const argv of [[quietArg], [gracefulArg]]) {
    const { app, actions } = launch({ argv })
    assert.deepEqual(actions, [['lock'], ['exit', 0]])
    assert.equal(app.listenerCount('second-instance'), 0)
    assert.deepEqual(launch({ argv, lock: false }).actions, [['lock'], ['exit', 0]])
  }
  assert.deepEqual(launch({ argv: [quietArg], canonical: 'canonical desktop' }).actions,
    [['relaunch', 'canonical desktop', quietArg], ['exit', 0]])
})

test('second instance waits once without focusing and quits after approval', () => {
  const f = shellFixture()
  f.second(quietArg, gracefulArg)
  f.second(quietArg)
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].cancelled, false)
  assert.deepEqual(f.actions, [])
  f.requests[0].state('ready', 'persisted', 0)
  assert.deepEqual(f.actions, ['quit'])
})

test('ordinary second instances focus and legacy commands still quit', () => {
  const f = shellFixture()
  f.second('unrelated-argument')
  f.second(gracefulArg)
  assert.deepEqual(f.actions, ['focus', 'build', 'legacy quit'])
  assert.equal(f.requests.length, 0)
})

test('tray reports progress and prevents ordinary quit until the explicit cancellation is confirmed', () => {
  const f = shellFixture()
  f.click('Quit after current turns')
  f.second(quietArg)
  const first = f.requests[0]
  assert.equal(f.requests.length, 1)
  first.state('waiting', 'active', 2)
  assert.equal(f.item('Waiting for current turns (2 remaining)').enabled, false)
  assert.equal(f.item('Quit DS Bot').enabled, false)
  f.click('Quit DS Bot')
  f.second(gracefulArg)
  first.state('saving', 'persistence', 0)
  assert(f.item('Saving sessions and queued work'))
  f.click('Cancel scheduled quit')
  assert.equal(first.cancelled, true)
  assert(f.item('Cancelling scheduled quit'))
  first.state('ready', 'persisted', 0)
  assert.deepEqual(f.actions, [])
  first.state('cancelled', 'user-cancelled')
  assert(f.item('Scheduled quit cancelled'))
  assert.equal(f.item('Quit DS Bot').enabled, true)
  f.second(quietArg)
  assert.equal(f.requests.length, 2)
  f.requests[1].state('ready', 'persisted', 0)
  assert.deepEqual(f.actions, ['quit'])
})

test('blocked drain and a newly busy desktop stay open without releasing the request', () => {
  const f = shellFixture()
  f.second(quietArg)
  f.requests[0].state('blocked', 'session-save')
  assert(f.item('Could not save all work. Scheduled quit is paused'))
  f.second(quietArg)
  f.setBusy()
  f.requests[0].state('ready', 'persisted', 0)
  f.second(gracefulArg)
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].cancelled, false)
  assert.deepEqual(f.actions, [])
})

test('CLI receipts are atomically published with an invocation ID and current instance identity', () => {
  const id = randomUUID()
  const arg = `--ds-bot-quit-receipt-id=${id}`
  const cold = launch({ argv: [quietArg, arg] })
  assert.deepEqual(cold.receipts.map(({ requestId, state, instanceId, pid }) =>
    [requestId, state, instanceId, pid]), [[id, 'no-instance', null, null]])
  assert.deepEqual(launch({ argv: [quietArg, arg], lock: false }).receipts, [])
  const f = shellFixture()
  f.second(quietArg, arg)
  f.requests[0].state('waiting', 'active', 3)
  f.requests[0].state('ready', 'persisted', 0)
  f.shell.finishQuiet()
  assert.deepEqual(f.receipts.map(r => [r.state, r.remaining, r.reason]), [
    ['waiting', null, 'startup'],
    ['waiting', 3, 'active'],
    ['committing', 0, 'persisted'],
    ['exiting', 0, 'persisted'],
  ])
  assert(f.receipts.every(r => r.pid === 42 && r.instanceId === f.receipts[0].instanceId && r.requestId === id))
  assert.deepEqual(Object.keys(f.receipts[0]).sort(),
    ['at', 'instanceId', 'pid', 'reason', 'remaining', 'requestId', 'state', 'version'])
})

test('transport retains its subscription for progress, checks freshness, and only cancels explicitly', () => {
  const host = source('host-process.mjs')
  const child = new EventEmitter()
  const sent = []
  const states = []
  Object.assign(child, { connected: true, exitCode: null, send: message => { sent.push(message) } })
  const start = host.indexOf('const progressStates')
  const end = host.indexOf('export class HostProcess', start)
  const request = runInNewContext(host.slice(start, end).replace('export function', 'function') + 'requestQuietExit',
    { quietHost: child, randomUUID })
  const transport = request(next => { states.push(next) })
  const { id } = sent[0]
  const emit = (m) => child.emit('message', { type: 'ds-bot:quiet-state', id, at: Date.now(), ...m })
  emit({ id: 'another request', state: 'ready' })
  emit({ state: 'waiting', remaining: 2, reason: 'active' })
  emit({ state: 'saving', remaining: 0, reason: 'persistence' })
  emit({ state: 'blocked', remaining: -1, reason: '/example/unexpected-path' })
  emit({ state: 'ready', at: Date.now() - 6000 })
  assert.deepEqual(states.map(s => [s.state, s.remaining, s.reason]), [
    ['waiting', 2, 'active'], ['saving', 0, 'persistence'], ['blocked', null, 'unknown'],
    ['blocked', null, 'stale-ready'],
  ])
  assert.deepEqual(sent.map(m => m.action), ['prepare'])
  transport.cancel()
  emit({ state: 'ready' })
  emit({ state: 'cancelled' })
  assert.equal(states.at(-1).state, 'cancelled')
  assert.deepEqual(sent.map(m => m.action), ['prepare', 'cancel'])
  assert.equal(child.listenerCount('message'), 0)
})

test('an unavailable tray or host, or an unready desktop, never focuses or quits', () => {
  for (const options of [{ trayAvailable: false }, { hostAvailable: false }, { ready: false }]) {
    const f = shellFixture(options)
    f.second(quietArg)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.actions, [])
  }
})

const cancelArg = '--ds-bot-cancel-quiet-exit'
const receiptArg = id => `--ds-bot-quit-receipt-id=${id}`
const instanceArg = id => `--ds-bot-quit-instance-id=${id}`
const cancellation = (id, instance) => [cancelArg, receiptArg(id), instanceArg(instance)]

function bound(t, options) {
  const f = shellFixture(options)
  t.after(() => f.shell.dispose())
  const id = randomUUID()
  f.second(quietArg, receiptArg(id))
  const first = f.requests[0]
  assert.equal(f.receipts.at(-1)?.requestId, id)
  const instance = f.receipts.at(-1).instanceId
  return { f, first, id, instance, cancel: () => f.second(...cancellation(id, instance)) }
}

test('cold cancellation never initializes or replaces a receipt, including mixed command flags', () => {
  const argv = cancellation(randomUUID(), randomUUID())
  for (const lock of [true, false]) {
    const normal = launch({ argv, lock })
    assert.deepEqual(normal.actions, [['lock'], ['exit', 0]])
    assert.deepEqual(normal.receipts, [])
    assert.equal(normal.app.listenerCount('second-instance'), 0)
  }
  const canonical = launch({ argv, canonical: 'canonical desktop' })
  assert.deepEqual(canonical.actions, [['relaunch', 'canonical desktop', ...argv], ['exit', 0]])
  assert.deepEqual(canonical.receipts, [])
  for (const bad of [[cancelArg], [...argv, quietArg], [...argv, gracefulArg]]) {
    const mixed = launch({ argv: bad, canonical: 'canonical desktop' })
    assert.deepEqual(mixed.actions, [['exit', 0]])
    assert.deepEqual(mixed.receipts, [])
  }
})

for (const [state, reason, remaining] of [
  ['waiting', 'active', 2], ['saving', 'persistence', 0], ['blocked', 'state-save', 0],
]) test(`matching instance and request cancel the existing ${state} request through the tray procedure`, t => {
  const { f, first, id, instance, cancel } = bound(t)
  first.state(state, reason, remaining)
  f.second(...cancellation(id.toUpperCase(), instance.toUpperCase()))
  assert.equal(first.cancelCount, 1)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.actions, [])
  assert.equal(f.receipts.at(-1).state, 'cancelling')
  assert.equal(f.item('Quit DS Bot').enabled, false)
  const before = f.receipts.length
  cancel()
  first.state('ready', 'persisted', 0)
  assert.equal(first.cancelCount, 1)
  assert.equal(f.receipts.length, before)
  assert.deepEqual(f.actions, [])
  first.state('cancelled', 'user-cancelled')
  assert.deepEqual([f.receipts.at(-1).requestId, f.receipts.at(-1).instanceId, f.receipts.at(-1).state],
    [id, instance, 'cancelled'])
  assert.equal(f.item('Quit DS Bot').enabled, true)
})

test('invalid, conflicting and wrong identifiers leave the request and receipt untouched', t => {
  const { f, first, id, instance } = bound(t)
  const valid = cancellation(id, instance)
  const before = JSON.stringify(f.receipts)
  for (const argv of [[cancelArg], [cancelArg, receiptArg(id)], [cancelArg, instanceArg(instance)],
    cancellation('invalid', instance), cancellation(id, 'invalid'), cancellation(id + '\n', instance),
    cancellation(id.replace(/-4/, '-3'), instance), cancellation(randomUUID(), instance),
    cancellation(id, randomUUID()), [...valid, receiptArg(id)], [...valid, instanceArg(instance)],
    [...valid, '--ds-bot-quit-instance-id'], [...valid, cancelArg], [...valid, quietArg], [...valid, gracefulArg]]) {
    f.second(...argv)
    assert.equal(JSON.stringify(f.receipts), before)
    assert.equal(f.requests.length, 1)
    assert.deepEqual(f.actions, [])
    assert.equal(first.cancelCount, 0)
  }
})

test('a competing quit command cannot replace the bound observer or acquire cancellation', t => {
  const { f, first, id, instance, cancel } = bound(t)
  first.state('waiting', 'active', 1)
  const contender = randomUUID()
  const before = JSON.stringify(f.receipts)
  f.second(quietArg, receiptArg(contender))
  f.second(...cancellation(contender, instance))
  assert.equal(JSON.stringify(f.receipts), before)
  assert.equal(first.cancelCount, 0)
  f.second(quietArg, receiptArg(id))
  assert.equal(f.requests.length, 1)
  assert.equal(f.receipts.at(-1).requestId, id)
  cancel()
  first.state('cancelled', 'user-cancelled')
  assert.equal(f.receipts.at(-1).requestId, id)
})

test('a command cannot claim a tray-owned request, and the tray still cancels it', t => {
  const { f, first, id, instance, cancel } = bound(t)
  cancel()
  first.state('cancelled', 'user-cancelled')
  f.click('Quit after current turns')
  const tray = f.requests[1]
  const outsider = randomUUID()
  const before = JSON.stringify(f.receipts)
  f.second(quietArg, receiptArg(outsider))
  f.second(...cancellation(outsider, instance))
  f.second(...cancellation(id, instance))
  assert.equal(JSON.stringify(f.receipts), before)
  assert.equal(tray.cancelCount, 0)
  f.click('Cancel scheduled quit')
  assert.equal(tray.cancelCount, 1)
  tray.state('cancelled', 'user-cancelled')
})

test('cancelled IDs are never rebound in the same desktop, even after a later request', t => {
  const { f, first, id, instance, cancel } = bound(t)
  cancel()
  first.state('cancelled', 'user-cancelled')
  const before = JSON.stringify(f.receipts)
  cancel()
  f.second(quietArg, receiptArg(id))
  assert.equal(f.requests.length, 1)
  assert.equal(JSON.stringify(f.receipts), before)
  const newId = randomUUID()
  f.second(quietArg, receiptArg(newId))
  const next = f.requests[1]
  const newer = JSON.stringify(f.receipts)
  cancel()
  assert.equal(next.cancelCount, 0)
  assert.equal(JSON.stringify(f.receipts), newer)
  f.second(...cancellation(newId, instance))
  next.state('cancelled', 'user-cancelled')
  assert.equal(next.cancelCount, 1)
  assert.equal(f.receipts.at(-1).requestId, newId)
})

test('commit start fences later command cancellation, including commit failure and exiting', t => {
  for (const quitFails of [false, true]) {
    const { f, first, cancel } = bound(t, { quitFails })
    first.state('ready', 'persisted', 0)
    assert.equal(f.receipts.at(-1).state, quitFails ? 'blocked' : 'committing')
    const committing = JSON.stringify(f.receipts)
    cancel()
    assert.equal(JSON.stringify(f.receipts), committing)
    f.shell.finishQuiet()
    assert.equal(f.receipts.at(-1).state, quitFails ? 'blocked' : 'exiting')
    const exiting = JSON.stringify(f.receipts)
    cancel()
    assert.equal(JSON.stringify(f.receipts), exiting)
    assert.equal(first.cancelCount, 0)
  }
})

test('a request that could not bind and an idle or disposed desktop cannot be cancelled', t => {
  const idle = shellFixture()
  t.after(() => idle.shell.dispose())
  idle.second(...cancellation(randomUUID(), randomUUID()))
  assert.deepEqual([idle.actions, idle.receipts, idle.requests], [[], [], []])

  const unavailable = shellFixture({ hostAvailable: false })
  t.after(() => unavailable.shell.dispose())
  const id = randomUUID()
  unavailable.second(quietArg, receiptArg(id))
  assert.equal(unavailable.receipts.at(-1).reason, 'host-unavailable')
  const before = JSON.stringify(unavailable.receipts)
  unavailable.second(...cancellation(id, unavailable.receipts.at(-1).instanceId))
  unavailable.second(quietArg, receiptArg(id))
  assert.equal(JSON.stringify(unavailable.receipts), before)
  assert.deepEqual([unavailable.actions, unavailable.requests], [[], []])

  const { f, first, cancel } = bound(t)
  f.shell.dispose()
  const disposed = JSON.stringify(f.receipts)
  cancel()
  assert.equal(first.cancelCount, 0)
  assert.equal(JSON.stringify(f.receipts), disposed)
})

test('an unconfirmed cancellation stays held and a duplicate command does not send it again', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { f, first, cancel } = bound(t)
  cancel()
  t.mock.timers.tick(5000)
  const blocked = JSON.stringify(f.receipts)
  assert.deepEqual([f.receipts.at(-1).state, f.receipts.at(-1).reason], ['blocked', 'cancel-unconfirmed'])
  cancel()
  first.state('ready', 'persisted', 0)
  assert.equal(first.cancelCount, 1)
  assert.equal(JSON.stringify(f.receipts), blocked)
  assert.deepEqual(f.actions, [])
  f.click('Cancel scheduled quit')
  assert.equal(first.cancelCount, 2)
  first.state('cancelled', 'user-cancelled')
  assert.equal(f.receipts.at(-1).state, 'cancelled')
})

const interrupted = { state: 'interrupted', remaining: null, reason: 'host-disconnected' }

function transportFixture() {
  const sourceText = source('host-process.mjs')
  const start = sourceText.indexOf('const progressStates')
  const end = sourceText.indexOf('export class HostProcess', start)
  const child = Object.assign(new EventEmitter(), { connected: true, exitCode: null })
  const states = [], sent = [], callbacks = []
  child.send = (message, callback) => { sent.push(message); callbacks.push(callback) }
  const scope = { quietHost: child, randomUUID }
  const f = runInNewContext(sourceText.slice(start, end).replace('export function', 'function') + 'requestQuietExit', scope)
  const transport = f(value => states.push({ ...value }))
  const respond = fields => child.emit('message', { type: 'ds-bot:quiet-state', id: sent[0].id, at: Date.now(), ...fields })
  return { child, scope, states, sent, callbacks, transport, respond }
}

test('closing or disconnecting disposes the transport before reporting exactly one interruption', () => {
  for (const event of ['close', 'disconnect']) {
    const { child, states, sent, callbacks, transport, respond } = transportFixture()
    child.connected = false
    child.emit(event)
    for (const name of ['message', 'disconnect', 'close']) assert.equal(child.listenerCount(name), 0)
    respond({ state: 'ready' })
    respond({ state: 'waiting', reason: 'active', remaining: 1 })
    respond({ state: 'cancelled' })
    callbacks[0](new Error('late send error'))
    transport.cancel()
    child.emit('disconnect')
    child.emit('close')
    assert.deepEqual(states, [interrupted])
    assert.deepEqual(sent.map(message => message.action), ['prepare'])
  }
})

test('a send failure reports a live transport error and a subsequent disconnect terminates it', () => {
  const { child, states, sent, callbacks, transport, respond } = transportFixture()
  callbacks[0](new Error('transient write failure'))
  assert.deepEqual(states, [{ state: 'blocked', remaining: null, reason: 'ipc-send' }])
  transport.cancel()
  child.connected = false
  callbacks[1](new Error('broken pipe'))
  respond({ state: 'cancelled' })
  assert.deepEqual(sent.map(message => message.action), ['prepare', 'cancel'])
  assert.deepEqual(states, [{ state: 'blocked', remaining: null, reason: 'ipc-send' }, interrupted])
})

test('queued messages from a disconnected or replaced Host cannot certify a receipt', () => {
  for (const fault of ['disconnected', 'replaced', 'exited']) {
    const { child, scope, states, respond, transport } = transportFixture()
    if (fault === 'disconnected') child.connected = false
    if (fault === 'replaced') scope.quietHost = new EventEmitter()
    if (fault === 'exited') child.exitCode = 0
    respond({ state: 'ready' })
    transport.cancel()
    assert.deepEqual(states, [interrupted])
  }
})

test('an interrupted request leaves an unverified receipt and restores ordinary quit', t => {
  for (const state of ['waiting', 'saving', 'blocked', 'cancelling']) {
    const { f, first, id, instance, cancel } = bound(t)
    if (state === 'cancelling') cancel()
    else first.state(state, state === 'blocked' ? 'session-save' : 'active', 1)
    first.state('interrupted', 'host-disconnected')
    const last = f.receipts.at(-1)
    assert.equal(last.requestId, id)
    assert.equal(last.instanceId, instance)
    assert.deepEqual([last.state, last.reason, last.remaining], ['interrupted', 'host-disconnected', null])
    assert.equal(f.shell.isQuietHeld(), false)
    assert.equal(f.item('Quit DS Bot').enabled, true)
    assert.deepEqual(f.actions, [])
    first.state('ready', 'persisted', 0)
    first.state('cancelled', 'user-cancelled')
    f.second(...cancellation(id, instance))
    assert.equal(f.receipts.at(-1), last)
    f.second(gracefulArg)
    assert.deepEqual(f.actions, ['legacy quit'])
    assert.equal(f.receipts.at(-1), last)
  }
})

test('an old interrupted request cannot affect a newer request after the Host recovers', t => {
  const { f, first } = bound(t)
  first.state('interrupted', 'host-disconnected')
  const newId = randomUUID()
  f.second(quietArg, receiptArg(newId))
  const replacement = f.requests[1]
  assert.ok(replacement)
  first.state('interrupted', 'host-disconnected')
  first.state('ready', 'persisted')
  assert.equal(f.shell.isQuietHeld(), true)
  assert.deepEqual(f.actions, [])
  assert.equal(f.receipts.at(-1).requestId, newId)
  replacement.state('ready', 'persisted', 0)
  assert.deepEqual(f.actions, ['quit'])
  f.shell.finishQuiet()
  assert.deepEqual([f.receipts.at(-1).state, f.receipts.at(-1).reason], ['exiting', 'persisted'])
})

test('expected disconnect after save commitment preserves the real persisted receipt', t => {
  const { f, first } = bound(t)
  first.state('ready', 'persisted', 0)
  assert.deepEqual(f.actions, ['quit'])
  const last = f.receipts.at(-1)
  assert.equal(last.state, 'committing')
  first.state('interrupted', 'host-disconnected')
  assert.equal(f.receipts.at(-1), last)
  f.shell.finishQuiet()
  assert.deepEqual([f.receipts.at(-1).state, f.receipts.at(-1).reason], ['exiting', 'persisted'])
})

test('the official recovery callback releases the current deferred failure once and ignores old attempts', async () => {
  const option = section('  onQuietReleased: () => {', '  // Before the first run')
  const failure = section('function handleHostFailure(error, mine) {', '// The start window shows the failure page')
  let held = true
  const jobs = [], actions = []
  const scope = {
    heldHostFailure: undefined, stopping: false, attempt: 1,
    shell: { isQuietHeld: () => held }, runtimeEverReady: true, restarting: false,
    copying: undefined, mainWindow: undefined, autoRecoverTimes: [],
    AUTO_RECOVER_WINDOW_MS: 60000, AUTO_RECOVER_MAX: 3, AUTO_RECOVER_DELAY_MS: 100,
    startWindow: { enableBackgroundRecovery: () => actions.push('recovery') },
    console: { error() {} }, setTimeout: callback => jobs.push(callback),
    retry: async () => { actions.push('retry') }, fail: () => assert.fail('unexpected fallback'),
  }
  const result = runInNewContext(failure + `\n({ handleHostFailure, ${option} })`, scope)
  result.handleHostFailure(new Error('current host failed'), 1)
  assert.equal(jobs.length, 0)
  assert.ok(scope.heldHostFailure)
  held = false
  result.onQuietReleased()
  result.onQuietReleased()
  assert.equal(scope.heldHostFailure, undefined)
  assert.equal(jobs.length, 1)
  jobs.shift()()
  assert.deepEqual(actions, ['recovery', 'retry'])

  held = true
  result.handleHostFailure(new Error('host retired'), 1)
  scope.attempt++
  held = false
  result.onQuietReleased()
  assert.equal(jobs.length, 0)
  assert.deepEqual(actions, ['recovery', 'retry'])
})

test('official retry resumes its existing stop, prepare and boot path after the hold releases', async () => {
  const implementation = section('async function retry() {', '// The handshake of the Host that goes')
  let held = true
  const calls = []
  const scope = { shell: { isQuietHeld: () => held }, attempt: 4, copying: undefined,
    failed: true, proposed: {}, restarting: false, stopping: false, copyAbort: new AbortController(),
    forgetHost: () => calls.push('forget'), stopOld: async () => calls.push('stop-old'),
    prepare: async () => calls.push('prepare'), run: () => calls.push('boot') }
  const retry = runInNewContext(implementation + '\nretry', scope)
  await retry()
  assert.deepEqual(calls, [])
  assert.equal(scope.attempt, 4)
  held = false
  await retry()
  assert.deepEqual(calls, ['forget', 'stop-old', 'prepare', 'boot'])
  assert.equal(scope.attempt, 5)
  assert.equal(scope.restarting, false)
})
