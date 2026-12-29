import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createSession } from '../src/host/browser/session.js'
import { gateScope } from '../src/host/browser/gate.js'

const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(import.meta.dirname, '../dev/harness'), 'package.json'))('jsdom')

// 实际派发 DOM 点击和提交事件，不打开浏览器或发出请求。键盘动作由测试适配器驱动。
function fixture(label, method, { buttonType = 'submit', image = false, submitInput = false } = {}) {
  const { window } = new JSDOM('<form action="/send"><input name="message"></form>', {
    url: 'https://example.test/',
  })
  const { document } = window
  const form = document.querySelector('form')
  const input = form.querySelector('input')
  if (method) form.setAttribute('method', method)
  const button = document.createElement(image || submitInput ? 'input' : 'button')
  button.type = image ? 'image' : buttonType
  if (image) {
    button.alt = label
    button.value = 'item'
  } else if (submitInput) button.value = label
  else button.setAttribute('aria-label', label)
  form.append(button)
  button.focus()
  let activated = 0
  let submitted = 0
  button.addEventListener('click', () => { activated++ })
  form.addEventListener('submit', event => {
    event.preventDefault()
    submitted++
  })
  const activate = async () => button.click()
  const page = Object.assign(new EventEmitter(), {
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {},
    isClosed: () => false, url: () => document.URL,
    title: async () => 'Fixture', ariaSnapshot: async () => '- button [ref=e1]\n- textbox [ref=e2]',
    waitForLoadState: async () => {},
    locator(selector) {
      const el = selector === 'aria-ref=e2' ? input : selector === 'body' ? document.body : button
      return {
        count: async () => 1, click: activate, press: activate,
        fill: async text => { el.focus(); el.value = text },
        getAttribute: async name => el.getAttribute(name),
        evaluate: async (fn, args) => {
          const before = globalThis.document
          try {
            globalThis.document = document
            return fn(el, args)
          } finally {
            if (before === undefined) delete globalThis.document
            else globalThis.document = before
          }
        },
      }
    },
    keyboard: { press: activate },
  })
  const context = Object.assign(new EventEmitter(), { pages: () => [page] })
  const session = createSession({ context, page, botId: 'local', downloadGraceMs: 0 })
  return { session, input, button, activations: () => activated, submissions: () => submitted }
}

test('a payment image submitter is recognized by its alternate text', async () => {
  const { session, activations, submissions } = fixture('Pay', 'get', { image: true })
  await assert.rejects(session.click('e1'), /browser_handoff.*payment/)
  await assert.rejects(session.type('e2', 'message', true), /browser_handoff.*payment/)
  assert.equal(activations(), 0)
  assert.equal(submissions(), 0)
})

test('typed submission and keyboard shortcuts cannot replace the checked second click for delete', async () => {
  const { session, activations, submissions } = fixture('Delete', 'get')
  await gateScope.run(() => {}, async () => {
    await assert.rejects(session.press('Control+Enter'), /browser_click to review and confirm a delete/)
    await assert.rejects(session.type('e2', 'message', true), /browser_click to review and confirm a delete/)
    assert.match(await session.click('e1', { confirm: true }), /Nothing was deleted yet/)
  })
  assert.equal(activations(), 0)
  assert.equal(submissions(), 0)
  await gateScope.run(action => assert.equal(action.kind, 'delete'), () => session.click('e1', { confirm: true }))
  assert.equal(activations(), 1)
  assert.equal(submissions(), 1)
})

test('a standalone submit control with a scripted payment handler stays manual', async () => {
  const { session, button, activations } = fixture('Pay', 'get', { submitInput: true })
  button.ownerDocument.body.append(button)
  button.focus()
  assert.equal(button.form, null)
  await assert.rejects(session.click('e1'), /browser_handoff.*payment/)
  await assert.rejects(session.press('Enter'), /browser_handoff.*payment/)
  assert.equal(activations(), 0)
})
