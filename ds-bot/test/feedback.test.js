import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/feedback.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const ISSUES = 'https://github.com/Fei2411/DS-Bot/issues/new'

// Settings → Feedback: Enhanced 保存本地脱敏诊断报告并关闭外发公开 GitHub 提单。
function page(window, { clipboardOk = true } = {}) {
  const notes = []
  const copied = []
  const downloads = []
  const blobs = []
  const react = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value,
    useMemo: make => make(),
    useCallback: fn => fn,
    useId: () => 'dv-id',
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useState: initial => [initial, (next) => { if (typeof next === 'string') notes.push(next) }],
    useEffect: () => {},
    useRef: current => ({ current }),
    useLayoutEffect: () => {},
  }
  const fakeUrl = Object.assign(function FakeURL(...args) { return new URL(...args) }, {
    createObjectURL: (blob) => { blobs.push(blob); return `blob:local-${blobs.length}` },
    revokeObjectURL: () => {},
  })
  const document = {
    createElement: (tag) => {
      const el = { tag, href: '', download: '', click() { downloads.push({ href: this.href, download: this.download }) } }
      return el
    },
  }
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, window, document, Blob, URL: fakeUrl, URLSearchParams, setTimeout, clearTimeout,
    navigator: clipboardOk
      ? { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve() } } }
      : { clipboard: { writeText: () => Promise.reject(new Error('denied')) } },
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom' || name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`no platform module ${name}`)
    },
  })
  const actions = { diagnostics: async () => ({ markdown: '| DS Bot | 18.45.127 |', issuesUrl: ISSUES, entries: [], total: 0 }) }
  let pending
  const run = (promise) => { pending = promise; return promise }
  const tree = module.exports.FeedbackPage({ actions, run, Section: 'section', Row: 'row' })
  const find = node => (Array.isArray(node) ? node.flatMap(find) : node && typeof node === 'object' ? [...(node.props?.className === 'bt-fb-primary' ? [node] : []), ...find(node.children)] : [])
  return {
    notes,
    copied,
    downloads,
    blobs,
    report: async () => {
      find(tree)[0].props.onClick()
      await pending
    },
  }
}

test('Enhanced primary feedback button saves local report & copies without opening GitHub', async () => {
  const opened = []
  const window = { dshDesktop: { protocolVersion: 1 }, open: (url = '') => { opened.push(String(url)); return null } }
  const { notes, copied, downloads, blobs, report } = page(window, { clipboardOk: true })
  await report()
  assert.equal(opened.length, 0)
  assert.equal(downloads.length, 1)
  assert.match(downloads[0].download, /^ds-bot-local-report-.*\.md$/)
  assert.equal(copied.length, 1)
  assert.match(copied[0], /\| DS Bot \| 18\.45\.127 \|/)
  assert.match(await blobs[0].text(), /### Diagnostics/)
  assert.ok(notes.some(n => n.includes('已保存本地诊断报告并复制到剪贴板（公开 GitHub 提单已关闭）')))
})

test('Enhanced local report still downloads when clipboard write is unavailable', async () => {
  const opened = []
  const window = { open: (url = '') => { opened.push(String(url)); return {} } }
  const { notes, copied, downloads, report } = page(window, { clipboardOk: false })
  await report()
  assert.equal(opened.length, 0)
  assert.equal(copied.length, 0)
  assert.equal(downloads.length, 1)
  assert.match(downloads[0].download, /^ds-bot-local-report-.*\.md$/)
  assert.ok(notes.some(n => n.includes('已保存本地诊断报告（公开 GitHub 提单已关闭）')))
})
