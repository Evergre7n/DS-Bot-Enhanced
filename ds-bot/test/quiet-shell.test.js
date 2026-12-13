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

function shellFixture({ trayAvailable = true, hostAvailable = true, ready = true } = {}) {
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
    }
    requests.push(request)
    return { cancel() { request.cancelled = true }, dispose() {} }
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
    quit: () => { if (appQuitAllowed()) actions.push('quit') },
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

test('a lost IPC connection cannot produce an exit receipt and remains held until user cancellation', () => {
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
  child.connected = false
  child.emit('disconnect')
  child.emit('message', { type: 'ds-bot:quiet-state', id: sent[0].id, state: 'ready', at: Date.now() })
  assert.deepEqual(sent.map(m => m.action), ['prepare'])
  assert.deepEqual(states.map(s => s.state), ['blocked', 'blocked'])
  assert.equal(states[0].reason, 'host-disconnected')
  transport.cancel()
  assert.equal(states.at(-1).state, 'cancelled')

  const f = shellFixture()
  f.second(quietArg)
  f.requests[0].state('blocked', 'host-disconnected')
  f.second(gracefulArg)
  assert.deepEqual(f.actions, [])
  assert.equal(f.receipts.at(-1).reason, 'host-disconnected')
  assert.equal(f.item('Quit DS Bot').enabled, false)
})

test('an unavailable tray or host, or an unready desktop, never focuses or quits', () => {
  for (const options of [{ trayAvailable: false }, { hostAvailable: false }, { ready: false }]) {
    const f = shellFixture(options)
    f.second(quietArg)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.actions, [])
  }
})
