// 只加载现有的日志类、翻译和指定代码。全程不启动 Electron、Host 或网络监听。
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

// 独立插件测试可指定配套桌面壳源码目录，三个文件均为必需项。
const appSrc = process.env.DS_BOT_TEST_APP_SRC ?? fileURLToPath(new URL('../../app/src/', import.meta.url))
assert.ok(isAbsolute(appSrc))
const { LogFile } = await import(pathToFileURL(join(appSrc, 'logs.mjs')).href)
const origin = 'http://127.0.0.1:33446'
const channel = 'ds-bot:ui-error'
const desktop = readFileSync(join(appSrc, 'preload.cjs'), 'utf8')
const main = readFileSync(join(appSrc, 'main.mjs'), 'utf8')
const diag = readFileSync(new URL('../src/client/diagnostics.js', import.meta.url), 'utf8')
const index = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
assert.match(index, /ctx\.effect\(observeUiErrors,/)

function makeClock() {
  const timers = new Map()
  const clock = {
    ms: 0, now() { return this.ms },
    setTimeout(fn, delay) {
      assert.ok(delay > 0 && delay <= 10_000)
      timers.set(fn, clock.ms + delay)
      return fn
    },
    clearTimeout(fn) { timers.delete(fn) },
    timers,
    advance(ms) {
      clock.ms += ms
      const dueTimers = [...timers]
      for (const [fn, due] of dueTimers) {
        if (due <= clock.ms && timers.delete(fn)) fn()
      }
    },
  }
  return clock
}
const fragment = (text, start, end) => {
  const a = text.indexOf(start)
  const b = text.indexOf(end, a + start.length)
  assert.ok(a >= 0 && b > a)
  return text.slice(a, b)
}

// 复用主进程完整的事件注册函数和来源守卫，将窗口对象、时钟与 IPC 替换成测试依赖。
function host(clock, logs) {
  const handlers = new Map()
  const ipcMain = { on: (name, run) => handlers.set(name, run), handle() {} }
  const webContents = { mainFrame: { url: origin + '/' } }
  const event = { sender: webContents, senderFrame: webContents.mainFrame }
  const body = main
  let quit
  const source = [
    fragment(body, 'const IPC = {', '// A cookie export'),
    fragment(body, 'function handleIpc() {', '// The window that a dialog belongs'),
    fragment(body, 'function assertWindow(event) {', 'function openOutside(url) {'),
    'handleIpc()',
  ].join('\n')
  runInNewContext(source, {
    performance: clock, logs, origin, mainWindow: { webContents }, ipcMain, process: { env: {}, platform: 'win32' },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    app: { on() {}, once(name, fn) { if (name === 'will-quit') quit = fn } }, BrowserWindow: {}, screen: {}, indicatorHtml: '', createComputerIndicator() {},
    createComputerCursor() {}, join, here: '.',
  }, { timeout: 1500 })
  assert.ok(handlers.has(channel))
  assert.equal(typeof quit, 'function')
  return { event, handlers, quit }
}

function setup({ site = origin, throwing = false, start = false } = {}) {
  const lines = []
  const calls = []
  const window = new EventTarget()
  const clock = makeClock()
  let hide
  const listen = window.addEventListener.bind(window)
  window.addEventListener = (name, handler, options) => {
    if (name === 'pagehide') hide = handler
    listen(name, handler, options)
  }
  const logs = { write(source, chunk) { lines.push([source, chunk]) } }
  const { handlers, event, quit } = host(clock, logs)
  const exposed = {}
  const ipcRenderer = {
    on() {},
    send(...args) {
      calls.push(args)
      if (throwing) throw new Error('synthetic closed channel')
      handlers.get(args[0])?.(event, ...args.slice(1))
    },
  }
  const contextBridge = { exposeInMainWorld(name, value) { exposed[name] = value } }
  runInNewContext(desktop, {
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    window, performance: clock, document: { readyState: 'loading' }, location: { origin: site, href: site + '/start' },
    process: { argv: [start ? '--ds-bot-start=' + site + '/start' : '--ds-bot-origin=' + origin] },
    require(name) { assert.equal(name, 'electron'); return { contextBridge, ipcRenderer } },
  }, { timeout: 1500 })
  const code = diag.replace("import { t, language } from './i18n.js'", '').replace(/^export /gm, '')
  const client = runInNewContext(code + '\n;({ noteClientError, quietly, markNoted, clientErrors, clearClientErrors, observe: typeof observeUiErrors === "function" ? observeUiErrors : undefined })',
    { window, ...exposed, Event, performance: clock, Date: { now: () => clock.ms } }, { timeout: 1500 })
  return { window, calls, lines, clock, client, exposed, event, receive: handlers.get(channel), hide, quit }
}

test('保持原有去重、反馈内容、条数和桥权限', () => {
  const draft = setup()
  const feed = ({ client }) => {
    const one = new Error('sample')
    client.noteClientError('private path', one)
    client.noteClientError('other', one)
    client.quietly('private path')(new Error('sample'))
    client.noteClientError('ignored', client.markNoted(new Error('twice')))
    assert.equal(client.clientErrors()[0].text, 'private path: sample (×2)')
    for (let i = 0; i < 45; i++) client.noteClientError('item', new Error(String(i)))
    return client.clientErrors()
  }
  assert.equal(feed(draft)[0].text, 'item: 15')
  assert.equal(draft.client.clientErrors().length, 30)
  assert.deepEqual(Object.keys(draft.exposed.dsBotApp), [
    'ready', 'onHandoff', 'dataLocation', 'moveData', 'teamWorkspaceChanged', 'browser', 'updates',
    'idleSeconds', 'computer', 'computerCursor', 'onComputerAction',
  ])
  assert.deepEqual(draft.lines, [['renderer', 'DS_BOT_UI_ERROR CLIENT\n']])
  draft.client.clearClientErrors()
  assert.equal(draft.client.clientErrors().length, 0)
})

test('四类信号不访问异常、拒绝原因或资源地址，现有反馈原文绝不进入 IPC 或日志', () => {
  const { window, client, calls, lines, clock } = setup()
  const stop = client.observe()
  const sample = Object.assign(new Error('synthetic /personal/secret'), { code: 'custom-code', stack: 'private stack' })
  client.noteClientError('dynamic /local/path', sample)
  let accesses = 0
  for (const [name, target] of [['error', window], ['error', {}], ['unhandledrejection', window]]) {
    const e = new Event(name, { cancelable: true })
    Object.defineProperty(e, 'target', { value: target })
    for (const key of ['error', 'reason', 'message', 'filename', 'detail', 'stack']) {
      Object.defineProperty(e, key, { get() { accesses++; return 'private detail' } })
    }
    assert.equal(window.dispatchEvent(e), true)
    assert.equal(e.defaultPrevented, false)
  }
  assert.equal(accesses, 0)
  const kinds = ['CLIENT', 'WINDOW', 'RESOURCE', 'REJECTION']
  assert.deepEqual(calls, kinds.map(kind => [channel, kind]))
  assert.deepEqual(lines, kinds.map(kind => ['renderer', 'DS_BOT_UI_ERROR ' + kind + '\n']))
  assert.equal(client.clientErrors().length, 1)
  clock.advance(10_000)
  assert.equal(lines.length, 4, '跨隔离世界不能重复计数')
  stop()
})

test('同类一万次突发保留首次与其后的 9999 次，每类只需要一个计时器', () => {
  const { calls, lines, client, clock } = setup()
  for (let i = 0; i < 10000; i++) client.noteClientError('poll', 'synthetic error')
  assert.equal(clock.timers.size, 1)
  assert.equal(calls.length, 1)
  assert.equal(lines.length, 1)
  clock.advance(9999)
  assert.equal(lines.length, 1)
  clock.advance(1)
  assert.deepEqual(calls, [[channel, 'CLIENT'], [channel, 'CLIENT', 9999]])
  assert.deepEqual(lines[1], ['renderer', 'DS_BOT_UI_ERROR CLIENT COUNT=0000009999\n'])
  client.noteClientError('poll', 'synthetic error')
  clock.advance(10_000)
  assert.deepEqual(lines[2], ['renderer', 'DS_BOT_UI_ERROR CLIENT COUNT=0000000001\n'])
  assert.equal(client.clientErrors()[0].count, 10001)
  assert.equal(clock.timers.size, 0)
})

test('仅接受指定事件名，忽略伪造事件的任意字段，首次挂载前的错误也有限流', () => {
  const { calls, lines, window } = setup()
  for (const suffix of ['CLIENT/unknown', 'window', '__proto__', 'REJECTION\n', '']) {
    window.dispatchEvent(new Event('ds-bot:ui-error-' + suffix))
  }
  assert.equal(calls.length, 0)
  const forged = new Event('ds-bot:ui-error-CLIENT')
  let reads = 0
  for (const name of ['message', 'detail', 'error', 'code', 'reason']) {
    Object.defineProperty(forged, name, { get() { reads++; return 'private input' } })
  }
  for (let i = 0; i < 12; i++) {
    window.dispatchEvent(forged)
    window.dispatchEvent(new Event('error'))
  }
  assert.equal(reads, 0)
  assert.deepEqual(calls, [[channel, 'CLIENT'], [channel, 'WINDOW']])
  assert.deepEqual(lines, [['renderer', 'DS_BOT_UI_ERROR CLIENT\n'], ['renderer', 'DS_BOT_UI_ERROR WINDOW\n']])
})

test('本机主窗口与主框架的既有校验、白名单、非桌面页面与启动页隔离', () => {
  const { lines, receive, event } = setup()
  for (const arg of ['__proto__', 'toString', {}, null, 0, -1, ['CLIENT'], 'CLIENT\n', 'WINDOW/private', 'x'.repeat(10000)]) receive(event, arg)
  receive({ ...event, senderFrame: { ...event.senderFrame } }, 'WINDOW')
  receive({ ...event, sender: {} }, 'WINDOW')
  receive({}, 'WINDOW')
  event.senderFrame.url = origin + '.external.invalid/'
  receive(event, 'WINDOW')
  assert.equal(lines.length, 0)
  event.senderFrame.url = origin + '/'
  receive(event, 'WINDOW')
  assert.equal(lines.length, 1)
  for (const config of [{ site: 'https://external.invalid' }, { start: true }]) {
    const other = setup(config)
    assert.equal(other.client.observe(), undefined)
    other.client.noteClientError('local', new Error('local'))
    other.window.dispatchEvent(new Event('error'))
    other.window.dispatchEvent(new Event('ds-bot:ui-error-CLIENT'))
    assert.equal(other.calls.length, 0)
  }
})

test('主世界独立接收 Promise 拒绝，退出时移除监听，宿主失效时不重试', () => {
  const { client, window, clock, calls, lines } = setup({ throwing: true })
  let hits = 0
  window.addEventListener('ds-bot:ui-error-REJECTION', () => hits++)
  const stop = client.observe()
  window.dispatchEvent(new Event('unhandledrejection'))
  assert.equal(hits, 1)
  stop()
  clock.ms = 10000
  window.dispatchEvent(new Event('unhandledrejection'))
  assert.equal(hits, 1)
  assert.equal(calls.length, 2)
  assert.equal(lines.length, 0)
  client.noteClientError('local', new Error('seen'))
  assert.equal(client.clientErrors().length, 1)
  assert.equal(calls.length, 3)
})

test('真实 LogFile 在隔离目录只落四种固定行，不出现原始参数', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-ui-'))
  const logs = new LogFile({ dir, now: () => new Date(0), redact: line => line })
  t.after(() => { logs.close(); rmSync(dir, { recursive: true, force: true }) })
  const { event, handlers } = host(makeClock(), logs)
  const kinds = ['CLIENT', 'WINDOW', 'RESOURCE', 'REJECTION']
  for (const kind of kinds) handlers.get(channel)(event, kind)
  logs.close()
  const body = readFileSync(join(dir, 'main.log'), 'utf8')
  assert.equal(body, kinds.map(kind => '1970-01-01T00:00:00.000Z [renderer] DS_BOT_UI_ERROR ' + kind + '\n').join(''))
})

test('合成 pagehide 无法绕过限流，可信页面关闭与进程退出冲刷尚未写入的增量', () => {
  const { client, calls, lines, clock, hide, quit, window } = setup()
  for (let i = 0; i < 7; i++) client.noteClientError('sample', 'repeat')
  window.dispatchEvent(new Event('pagehide'))
  assert.equal(calls.length, 1)
  hide({ isTrusted: true })
  hide({ isTrusted: true })
  assert.deepEqual(calls, [[channel, 'CLIENT'], [channel, 'CLIENT', 6]])
  assert.equal(lines.length, 1)
  quit()
  assert.deepEqual(lines[1], ['renderer', 'DS_BOT_UI_ERROR CLIENT COUNT=0000000006\n'])
  clock.advance(10_000)
  assert.equal(lines.length, 2)
  assert.equal(clock.timers.size, 0)
})

test('主进程拒绝非整数或越界输入，连发消息与重载增量合并，最大值饱和', () => {
  const { receive, lines, clock, event } = setup()
  for (const count of [0, -1, null, NaN, Infinity, '1', [1], {}, 1.1, 10_000_000_000, '1\nprivate']) receive(event, 'CLIENT', count)
  assert.equal(lines.length, 0)
  for (let i = 0; i < 10000; i++) receive(event, 'CLIENT')
  receive(event, 'CLIENT', 2)
  assert.equal(lines.length, 1)
  assert.equal(clock.timers.size, 1)
  clock.advance(10_000)
  assert.deepEqual(lines[1], ['renderer', 'DS_BOT_UI_ERROR CLIENT COUNT=0000010001\n'])
  receive(event, 'CLIENT', 9_999_999_999)
  receive(event, 'CLIENT', 1)
  clock.advance(10_000)
  assert.deepEqual(lines[2], ['renderer', 'DS_BOT_UI_ERROR CLIENT COUNT=9999999999\n'])
})

test('启动、挂载、卸载和重新挂载期间，窗口异常与拒绝分别只计一次', () => {
  const { client, lines, window, clock } = setup()
  const trigger = () => {
    window.dispatchEvent(new Event('error'))
    window.dispatchEvent(new Event('unhandledrejection'))
  }
  trigger()
  const stop = client.observe()
  trigger()
  stop()
  trigger()
  const again = client.observe()
  trigger()
  again()
  clock.advance(10_000)
  assert.deepEqual(lines.slice(2), [
    ['renderer', 'DS_BOT_UI_ERROR WINDOW COUNT=0000000003\n'],
    ['renderer', 'DS_BOT_UI_ERROR REJECTION COUNT=0000000003\n'],
  ])
})

test('异常退出时通道关闭不抛出或自动重试，已收到的主进程计数仍可冲刷', () => {
  const { client, lines, calls, receive, event, hide, quit, clock } = setup({ throwing: true })
  for (let i = 0; i < 3; i++) client.noteClientError('test', 'seen')
  receive(event, 'WINDOW')
  receive(event, 'WINDOW', 3)
  assert.doesNotThrow(() => hide({ isTrusted: true }))
  assert.doesNotThrow(quit)
  clock.advance(30_000)
  assert.deepEqual(calls, [[channel, 'CLIENT'], [channel, 'CLIENT', 2]])
  assert.deepEqual(lines, [
    ['renderer', 'DS_BOT_UI_ERROR WINDOW\n'],
    ['renderer', 'DS_BOT_UI_ERROR WINDOW COUNT=0000000003\n'],
  ])
  assert.equal(clock.timers.size, 0)
})

// 轮询的调用方可能吞掉错误。直接串联实际请求函数、客户端诊断、预加载桥和主进程记录。
function withResponse(fetch) {
  const ui = setup()
  const api = readFileSync(new URL('../src/client/api.js', import.meta.url), 'utf8')
  const code = api.replace(/^import .*$/gm, '').replace(/^export /gm, '')
  const call = runInNewContext(code + '\n;call', { fetch, ...ui.client, t: x => x, hostText: x => x }, { timeout: 1500 })
  return { ...ui, call }
}

for (const [index, body] of ['<html>secret_content', '{"ok":true,"value":"private', 'null', '{}', '{"ok":"false","value":"private"}'].entries()) {
  test('响应体损坏或协议异常只报告一次，保留失败 ' + index, async () => {
    const { call, lines, calls, client } = withResponse(async () => new Response(body))
    const err = await call('poll').then(() => undefined, error => error)
    assert.equal(err?.code, 'INVALID_RESPONSE')
    assert.equal(client.clientErrors().length, 1)
    client.quietly('outer')(err)
    assert.equal(client.clientErrors()[0].text, 'poll: Request failed')
    assert.deepEqual(lines, [['renderer', 'DS_BOT_UI_ERROR CLIENT\n']])
    assert.doesNotMatch(JSON.stringify([calls, lines, err, client.clientErrors()]), /private|secret_content/)
  })
}

test('响应体中断不漏报，主动取消不算故障，成功仍只交付一次', async () => {
  const abort = Object.assign(new Error('cancel'), { name: 'AbortError' })
  const signal = { aborted: true, reason: new Error('superseded') }
  for (const error of [abort, signal.reason]) {
    const { call, lines } = withResponse(async () => ({ ok: true, json: async () => { throw error } }))
    await assert.rejects(call('poll', {}, error === abort ? undefined : signal), e => e === error)
    assert.deepEqual(lines, [])
  }
  const ok = withResponse(async () => new Response('{"ok":true,"value":0}'))
  assert.equal(await ok.call('poll'), 0)
  assert.deepEqual(ok.lines, [])
  const bad = withResponse(async () => ({ ok: true, json: async () => { throw new TypeError('private') } }))
  await assert.rejects(bad.call('poll'), { code: 'INVALID_RESPONSE' })
  assert.equal(bad.lines.length, 1)
})

test('服务器正常拒绝仍交给当前界面，HTTP 和内部错误各保留原码', async () => {
  for (const [response, code, count] of [
    [new Response('{"ok":false,"error":{"code":"bot/refused"}}'), 'bot/refused', 0],
    [new Response('{"ok":false,"error":{"code":"bot/internal"}}'), 'bot/internal', 1],
    [new Response('', { status: 502 }), 'HTTP_502', 1],
  ]) {
    const { call, lines } = withResponse(async () => response)
    await assert.rejects(call('poll'), { code })
    assert.equal(lines.length, count)
  }
})
