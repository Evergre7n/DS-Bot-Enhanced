import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createSession } from '../src/host/browser/session.js'
import { gateScope } from '../src/host/browser/gate.js'

function fixture(label, method) {
  let activated = 0
  const activate = async () => { activated++ }
  const form = { getAttribute: key => key === 'method' ? method : null }
  const button = {
    form, tagName: 'BUTTON', innerText: label, matches: selector => selector.startsWith('button'),
    getAttribute: name => name === 'type' ? 'submit' : null,
    hasAttribute: () => false,
  }
  form.elements = [button]
  const page = Object.assign(new EventEmitter(), {
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {},
    isClosed: () => false, url: () => 'https://example.test/',
    title: async () => 'Fixture', ariaSnapshot: async () => '- button [ref=e1]',
    waitForLoadState: async () => {},
    locator: () => ({
      count: async () => 1, click: activate,
      evaluate: async (fn, args) => {
        const before = globalThis.document
        try {
          globalThis.document = { activeElement: button }
          return fn(button, args)
        } finally {
          if (before === undefined) delete globalThis.document
          else globalThis.document = before
        }
      },
    }),
    keyboard: { press: activate },
  })
  const context = Object.assign(new EventEmitter(), { pages: () => [page] })
  const session = createSession({ context, page, botId: 'local', downloadGraceMs: 0 })
  return { session, activations: () => activated }
}

for (const [method, label] of [[undefined, 'Publish'], ['get', '发布'], ['dialog', 'Send'], ['post', 'Reply']]) {
  test('browser checks a labelled ' + label + ' action before ' + (method ?? 'default') + ' submission', async () => {
    const { session, activations } = fixture(label, method)
    const asked = []
    await gateScope.run(async action => { asked.push(action.kind); throw new Error('approval declined') }, async () => {
      await assert.rejects(session.click('e1'), /approval declined/)
      for (const key of ['Enter', 'Space', 'Control+Enter']) {
        await assert.rejects(session.press(key), /approval declined/)
      }
    })
    assert.deepEqual(asked, ['post', 'post', 'post', 'post'])
    assert.equal(activations(), 0)
  })
}

test('browser leaves payment to the user even when a form omits its method', async () => {
  const { session, activations } = fixture('Pay', undefined)
  await assert.rejects(session.press('Enter'), /pay/i)
  await assert.rejects(session.click('e1'), /pay/i)
  assert.equal(activations(), 0)
})

test('browser allows normal search navigation without a write grant', async () => {
  const { session, activations } = fixture('Search', 'get')
  await gateScope.run(async () => { throw new Error('unexpected approval') }, () => session.click('e1'))
  assert.equal(activations(), 1)
})
