import assert from 'node:assert/strict'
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
  export const requestQuietExit = done => request(done)
`)
const noticeModule = asModule('export class BackgroundNotice { dispose() {} }')
const trayModule = asModule(source('tray.mjs').replace('./host-process.mjs', hostModule))
const shellModule = asModule(source('shell.mjs')
  .replace('./background-notice.mjs', noticeModule)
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
  section("  app.on('second-instance'", '  // An error that nothing caught') + '}'

function launch({ argv = [], lock = true, canonical, app = new EventEmitter(), shell = {}, startWindow = {} } = {}) {
  const actions = []
  Object.assign(app, {
    isPackaged: canonical !== undefined,
    exit: code => actions.push(['exit', code]),
    relaunch: options => actions.push(['relaunch', options.execPath, ...options.args]),
    requestSingleInstanceLock: () => { actions.push(['lock']); return lock },
  })
  runInNewContext(bootstrap, {
    app, shell, startWindow,
    process: { argv: ['desktop', ...argv], execPath: 'desktop' },
    canonicalExecPath: () => canonical,
  })
  return { app, actions }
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
  setRequest(done => {
    if (!hostAvailable) throw new Error('Host unavailable')
    const request = { done, canceled: false }
    requests.push(request)
    return () => { request.canceled = true; done(false) }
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
    quit: () => { actions.push('quit') },
    ready: () => ready,
    busy: () => busy,
    notice: { marker: () => undefined, show: async () => ({ response: 0 }) },
    log: { warn() {} },
  })
  shell.install()
  app.quit = () => { actions.push('legacy quit') }
  launch({ app, shell, startWindow: { focus: () => { actions.push('focus'); return false } } })
  return {
    actions, requests, shell,
    second: (...argv) => { app.emit('second-instance', {}, argv) },
    click: label => menu.find(item => item.label === label).click(),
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
  assert.equal(f.requests[0].canceled, false)
  assert.deepEqual(f.actions, [])
  assert.equal(f.requests[0].done(true), true)
  assert.deepEqual(f.actions, ['quit'])
})

test('ordinary second instances focus and legacy commands still quit', () => {
  const f = shellFixture()
  f.second('unrelated-argument')
  f.second(gracefulArg)
  assert.deepEqual(f.actions, ['focus', 'build', 'legacy quit'])
  assert.equal(f.requests.length, 0)
})

test('tray and command share the same pending request and the tray can cancel', () => {
  const f = shellFixture()
  f.click('Quit after current turns')
  f.second(quietArg)
  assert.equal(f.requests.length, 1)
  f.click('Waiting for current turns — cancel')
  assert.equal(f.requests[0].canceled, true)
  f.requests[0].done(true)
  assert.deepEqual(f.actions, [])
  f.second(quietArg)
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests[1].done(true), true)
  assert.deepEqual(f.actions, ['quit'])
})

test('a failed drain or newly busy desktop stays open', () => {
  const f = shellFixture()
  f.second(quietArg)
  assert.equal(f.requests[0].done(false), false)
  f.click('Could not quit safely — retry')
  f.setBusy()
  assert.equal(f.requests[1].done(true), false)
  f.second(quietArg)
  assert.equal(f.requests.length, 2)
  assert.deepEqual(f.actions, [])
})

test('an unavailable tray or host, or an unready desktop, never focuses or quits', () => {
  for (const options of [{ trayAvailable: false }, { hostAvailable: false }, { ready: false }]) {
    const f = shellFixture(options)
    f.second(quietArg)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.actions, [])
  }
})
