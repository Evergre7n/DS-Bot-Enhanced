import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { DICTIONARY } from '../src/client/i18n.js'

const page = new URL('../src/client/local-agents-page.js', import.meta.url)
const modules = new Map([
  ['react', `
    const state = []
    let cursor = 0
    export const effects = []
    export const createElement = (type, props, ...children) => ({ type, props: { ...props, children } })
    export const useEffect = effect => effects.push(effect)
    export const useState = initial => {
      const key = cursor++
      if (!(key in state)) state[key] = initial
      return [state[key], value => { state[key] = value }]
    }
    export function reset() { state.length = 0 }
    function expand(node) {
      if (Array.isArray(node)) return node.map(expand)
      if (node === null || typeof node !== 'object') return node
      if (typeof node.type === 'function') return expand(node.type(node.props))
      return { ...node, props: { ...node.props, children: expand(node.props.children) } }
    }
    export function render(component, props) {
      cursor = 0
      effects.length = 0
      return expand(component(props))
    }
  `],
  ['./agent-cards.js', "export const AgentLogo = () => null; export const shortVersion = value => value"],
  ['./icons.js', "export const PlusIcon = () => null; export const TrashIcon = () => null"],
  ['./api.js', `
    export const requests = []
    export let response
    export const mockResponse = value => { response = value }
    export async function call(endpoint, payload) { requests.push({ endpoint, payload }); return response }
  `],
  ['../shared/context-window.js', "export const formatContextWindow = () => ''"],
])

const prefix = 'agy-settings-test:'
const mockUrl = name => prefix + encodeURIComponent(name)
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(prefix)) return { url: specifier, shortCircuit: true }
    if (context.parentURL === page.href && modules.has(specifier)) return { url: mockUrl(specifier), shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(prefix)) return { format: 'module', source: modules.get(decodeURIComponent(url.slice(prefix.length))), shortCircuit: true }
    return nextLoad(url, context)
  },
})
const [{ AgentSignInRow, LocalAgentsPage }, { render, reset, effects }, { requests, mockResponse }] = await Promise.all([
  import(page.href), import(mockUrl('react')), import(mockUrl('./api.js')),
])
hooks.deregister()

const emailA = 'a'.repeat(62) + '+alpha@example.com'
const emailB = 'a'.repeat(62) + '+beta@example.com'
const slots = [
  { slot: 'A', saved: true, active: true, email: emailA, mask: 'a***@example.com' },
  { slot: 'B', saved: true, inCooldown: true, email: emailB, mask: 'a***@example.com' },
]
const agent = overrides => ({
  route: 'local-antigravity',
  name: 'Antigravity',
  signedIn: true,
  agyAccounts: { supported: true, slots, signedIn: true, activeSlot: 'A', desktopState: 'matched', desktopSlot: 'B', ...overrides },
})
const text = node => Array.isArray(node)
  ? node.map(text).filter(Boolean).join(' ')
  : typeof node === 'object' ? text(node?.props?.children) : String(node ?? '')
const nodes = (node, testNode) => {
  if (Array.isArray(node)) return node.flatMap(item => nodes(item, testNode))
  if (!node?.props) return []
  return [...(testNode(node) ? [node] : []), ...nodes(node.props.children, testNode)]
}
const byClass = (node, name) => nodes(node, item => item.props.className?.split(' ').includes(name))
const byLabel = (node, label) => nodes(node, item => item.type === 'button' && item.props['aria-label'] === label)[0]

test('shows both full emails and keeps the desktop match separate from the active CLI and cooldown', () => {
  reset()
  const row = render(AgentSignInRow, { agent: agent(), onAction() {} })
  assert.deepEqual(byClass(row, 'bt-la-agy-email').map(text), [emailA, emailB])
  assert.doesNotMatch(text(row), /\*\*\*/)
  const [slotA, slotB] = byClass(row, 'bt-la-agy-slot')
  assert.match(text(slotA), /Account slot A Active slot/)
  assert.match(text(slotB), /Account slot B Desktop account 429 cooldown/)
  assert.equal(byLabel(slotA, 'Switch to slot A'), undefined)
  assert.equal(byLabel(slotB, 'Switch to slot B').props.disabled, false)
})

test('without an email, the slot label identifies a saved account and the empty slot is still usable', () => {
  reset()
  const row = render(AgentSignInRow, {
    agent: agent({ slots: [{ ...slots[0], email: undefined }, { slot: 'B', saved: false }], desktopState: undefined, desktopSlot: null }),
    onAction() {},
  })
  const [slotA, slotB] = byClass(row, 'bt-la-agy-slot')
  assert.match(text(slotA), /Account slot A Active slot/)
  assert.match(text(slotB), /Account slot B Empty slot/)
  assert.doesNotMatch(text(row), /\*\*\*|AGY CLI follows/)
  assert.ok(byLabel(slotB, 'Save current account to slot B'))
})

test('desktop sign-in and follow states have user-facing explanations in every supported locale', () => {
  const statuses = {
    unmatched: 'The desktop account is not authorized in either slot.',
    'signed-out': 'Antigravity Desktop is signed out.',
    unavailable: 'Desktop sign-in status is unavailable.',
    switching: 'Switching AGY CLI to the desktop account…',
    'sign-in-required': 'Run agy acp --login to authorize the desktop account in AGY CLI.',
    deferred: 'The desktop account switch is deferred.',
  }
  for (const [desktopState, expected] of Object.entries(statuses)) {
    reset()
    const row = render(AgentSignInRow, { agent: agent({ desktopState, desktopSlot: null }) })
    const status = nodes(row, node => node.props.role === 'status').map(text)
    assert.deepEqual(status, [expected])
    for (const [language, dictionary] of Object.entries(DICTIONARY)) {
      assert.ok(dictionary[expected], `${language}: ${expected}`)
    }
  }
})

test('settings marks reads and preserves the request scope after refresh, switch and save', async () => {
  reset()
  requests.length = 0
  const run = operation => operation
  const renderPage = () => render(LocalAgentsPage, { run })
  mockResponse({ detected: [agent()], custom: [] })
  assert.equal(renderPage(), null)
  effects[0]()
  await new Promise(setImmediate)
  const refresh = nodes(renderPage(), node => node.type === 'button' && text(node) === 'Refresh')[0]
  await refresh.props.onClick()

  mockResponse({ detected: [agent({ slots: [slots[0], { slot: 'B', saved: false }] })], custom: [] })
  byLabel(renderPage(), 'Switch to slot B').props.onClick()
  await new Promise(setImmediate)
  byLabel(renderPage(), 'Save current account to slot B').props.onClick()
  await new Promise(setImmediate)

  assert.deepEqual(requests, [
    { endpoint: 'local-agents', payload: { settings: true } },
    { endpoint: 'local-agent-refresh', payload: { settings: true } },
    { endpoint: 'local-agent-agy-switch-slot', payload: { slot: 'B', settings: true } },
    { endpoint: 'local-agent-agy-save-slot', payload: { slot: 'B', settings: true } },
  ])
})
