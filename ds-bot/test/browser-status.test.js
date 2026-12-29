import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRuntime } from '../index.js'
import { BrowserPage } from '../src/client/browser-settings.js'
import { DICTIONARY, installLocale } from '../src/client/i18n.js'
import { browserPlugins } from '../src/host/browser-plugins.js'
import { fakeContext } from './fake-ctx.js'

function start(t, config) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-browser-status-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const bot = { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Chief', createdAt: 1 }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1, mainBotId: bot.id, bots: { b1: bot }, rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, browser: true, ...config })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }),
    }))
    const reply = await response.json()
    assert.equal(reply.ok, true, reply.error?.message)
    return reply.value
  }
  return { rt, call }
}

const panel = { browserShow() {}, browserTakeover() {}, browserGiveBack() {} }
function page(roster, actions = {}) {
  return renderToStaticMarkup(h(BrowserPage, {
    roster, actions,
    Section: ({ title, action, children }) => h('section', null, title, action, children),
    Row: ({ label, hint, children }) => h('div', null, label, hint, children),
  }))
}

test('the state and page follow the mounted browser tools independently of read_browser', async t => {
  for (const mode of ['refs', 'script', 'task']) {
    const { rt, call } = start(t, { browser: false, browserPlugin: mode })
    rt.config.browserPlugin = undefined
    const roster = await call('state', { partsKey: '' })
    assert.equal(roster.browser, false)
    assert.deepEqual(roster.browserStatus, { mode, sharedPanel: false })
    const names = rt.teamTools.map(tool => tool.name)
    for (const spec of browserPlugins[mode].tools) assert.ok(names.includes(spec.name), spec.name)
    assert.ok(!names.includes('read_browser'))
    assert.equal(roster.bots[0].browserGrants, undefined)
    const html = page(roster, panel)
    assert.match(html, /Interactive browsing is on/)
    assert.ok(html.includes('>' + mode + '<'))
    assert.match(html, /open pages, click and fill in forms/)
    assert.match(html, /Posting, uploading, downloading and deleting need approval/)
    assert.match(html, /Only you can make payments/)
    assert.doesNotMatch(html, /take over|browserPlugin|restart DS Bot|cannot click|only after an interactive/)
  }
})

test('off, a read-only panel and an unconfirmed mode have distinct indications', async t => {
  const disabled = start(t, {})
  disabled.rt.config.browserPlugin = 'refs'
  const roster = await disabled.call('state')
  assert.deepEqual(roster.browserStatus, { mode: 'off' })
  assert.match(page(roster, panel), /Interactive browsing is off.*Read only/)
  assert.doesNotMatch(page(roster), /Read only/)
  const injected = start(t, { browserPlugin: 'refs', browserPluginApi: { id: 'refs', tools: [] } })
  const custom = await injected.call('state')
  assert.equal(custom.browserStatus.mode, 'unknown')
  for (const snapshot of [custom, { browser: true }, { browserStatus: { mode: 'invalid' } }]) {
    const html = page(snapshot, panel)
    assert.match(html, /Interactive browsing status unconfirmed/)
    assert.doesNotMatch(html, /Interactive browsing is (on|off)/)
    assert.match(html, /<details[^>]*><summary>How to enable interactive browsing/)
  }
})

test('only the shared app panel with working controls offers takeover and a user hold blocks refs', async t => {
  const prior = process.env.DS_BOT_APP
  const send = process.send
  t.after(() => {
    if (prior === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prior
    if (send === undefined) delete process.send
    else process.send = send
  })
  process.env.DS_BOT_APP = '1'
  process.send = () => assert.fail('rendering or taking over must not open the browser')
  const { rt, call } = start(t, { browserPlugin: 'refs' })
  const roster = await call('state')
  assert.deepEqual(roster.browserStatus, { mode: 'refs', sharedPanel: true })
  assert.match(page(roster, panel), /take over and give control back/)
  assert.doesNotMatch(page(roster, { browserShow() {} }), /take over/)
  assert.doesNotMatch(page({ ...roster, readOnly: 'locked' }, panel), /take over/)
  await call('browser-takeover', { botId: 'b1' })
  const click = rt.teamTools.find(tool => tool.name === 'browser_click')
  await assert.rejects(click.execute({ ref: 'e1' }, { agent: { id: 'b1' } }), /user has taken over/)
  await call('browser-give-back', { botId: 'b1' })
  assert.equal(rt.browserChannel.holdOf('b1'), null)

  t.after(installLocale({ bind: () => key => DICTIONARY.zh[key] ?? key, register() {} }))
  const html = page(roster, panel)
  assert.match(html, /交互式浏览已开启.*打开网页、点击和填写表单.*接管或交还控制权/)
  assert.match(html, /发布、上传、下载和删除需要逐次确认.*付款由你本人完成/)
  assert.doesNotMatch(html, /默认不能|如何开启|重启|browserPlugin/)
})
