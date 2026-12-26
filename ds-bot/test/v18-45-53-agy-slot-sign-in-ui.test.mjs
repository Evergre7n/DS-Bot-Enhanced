// v18.45.53 settings UI: in manual-only mode every slot offers Sign in, slots holding unrefreshable desktop
// tokens are flagged, and the explanation replaces the desktop-follow hint.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const page = new URL('../src/client/local-agents-page.js', import.meta.url)
const modules = new Map([
  ['react', `
    const state = []
    let cursor = 0
    export const createElement = (type, props, ...children) => ({ type, props: { ...props, children } })
    export const useEffect = () => {}
    export const useState = initial => { const key = cursor++; if (!(key in state)) state[key] = initial; return [state[key], value => { state[key] = value }] }
    export function reset() { state.length = 0 }
    function expand(node) {
      if (Array.isArray(node)) return node.map(expand)
      if (node === null || typeof node !== 'object') return node
      if (typeof node.type === 'function') return expand(node.type(node.props))
      return { ...node, props: { ...node.props, children: expand(node.props.children) } }
    }
    export function render(component, props) { cursor = 0; return expand(component(props)) }
  `],
  ['./agent-cards.js', "export const AgentLogo = () => null; export const shortVersion = value => value"],
  ['./icons.js', "export const PlusIcon = () => null; export const TrashIcon = () => null"],
  ['./api.js', "export async function call() { return undefined }"],
  ['../shared/context-window.js', "export const formatContextWindow = () => ''"],
])
const prefix = 'agy-v53-test:'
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
const [{ AgentSignInRow }, { render, reset }] = await Promise.all([import(page.href), import(mockUrl('react'))])
hooks.deregister()

const text = node => Array.isArray(node) ? node.map(text).filter(Boolean).join(' ') : typeof node === 'object' ? text(node?.props?.children) : String(node ?? '')
const nodes = (node, testNode) => {
  if (Array.isArray(node)) return node.flatMap(item => nodes(item, testNode))
  if (!node?.props) return []
  return [...(testNode(node) ? [node] : []), ...nodes(node.props.children, testNode)]
}
const byLabel = (node, label) => nodes(node, item => item.type === 'button' && item.props['aria-label'] === label)[0]

test('v18.45.53: manual-only slots offer Sign in, flag desktop tokens and explain the independent switching', () => {
  reset()
  const calls = []
  const agent = {
    route: 'local-antigravity', name: 'Antigravity', signedIn: true,
    agyAccounts: { supported: true, manualOnly: true, signedIn: true, activeSlot: 'A',
      slots: [{ slot: 'A', saved: true, active: true, needsLogin: true, email: 'alpha@example.com' }, { slot: 'B', saved: false }] },
  }
  const row = render(AgentSignInRow, { agent, onAction: (endpoint, body) => { calls.push([endpoint, body]); return Promise.resolve() } })
  assert.match(text(row), /Sign-in needed/)
  assert.match(text(row), /DS Bot switches accounts only when you switch here/)
  assert.doesNotMatch(text(row), /To add an account, run agy acp --login/)
  const signB = byLabel(row, 'Sign in to slot B')
  assert.ok(byLabel(row, 'Sign in to slot A'))
  signB.props.onClick()
  assert.deepEqual(calls, [['local-agent-agy-login-slot', { slot: 'B' }]])
})
