import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSession, inspectUploadTarget, inspectWriteTarget } from '../src/host/browser/session.js'
import { toolDefs } from '../src/host/browser/refs.js'
import { gateScope } from '../src/host/browser/gate.js'

function mockNode({
  tag = 'div',
  type,
  role,
  attrs = {},
  text = '',
  value,
  isContentEditable = false,
  parent = null,
  form = null,
  control = null,
  children = [],
  labels = [],
} = {}) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    type,
    value,
    innerText: text,
    textContent: text,
    isContentEditable,
    parentElement: parent,
    form,
    control,
    childNodes: children,
    children,
    labels,
    getAttribute(name) {
      if (name === 'type') return type ?? attrs.type ?? null
      if (name === 'role') return role ?? attrs.role ?? null
      return attrs[name] ?? null
    },
    matches(selector) {
      const parts = selector.split(',').map(s => s.trim())
      return parts.some(part => {
        if (part === 'a[href]') return tag === 'a' && Boolean(attrs.href)
        if (part.startsWith('[role="')) return role === part.slice(7, -2)
        return part.toLowerCase() === tag.toLowerCase()
      })
    },
    closest(selector) {
      for (let cur = node; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur
      }
      return null
    },
    getRootNode() { return null },
  }
  for (const ch of children) ch.parentElement = node
  return node
}

function makeFakeSession({
  url = 'https://example.com/upload',
  evalImpl,
  setInputFilesImpl,
  clickImpl,
  uploadRoots,
  actionTimeout = 500,
} = {}) {
  const page = new EventEmitter()
  let currentUrl = url
  let closed = false
  page.url = () => currentUrl
  page.setUrl = next => { currentUrl = next }
  page.isClosed = () => closed
  page.close = async () => { closed = true; page.emit('close') }
  page.title = async () => 'Upload Page'
  page.ariaSnapshot = async () => '- button "Upload" [ref=e1]'
  page.setDefaultTimeout = () => {}
  page.setDefaultNavigationTimeout = () => {}
  page.waitForLoadState = async () => {}
  page.locator = () => ({
    count: async () => 1,
    evaluate: async (fn, arg) => evalImpl(fn, arg),
    setInputFiles: async (files, opts) => setInputFilesImpl(files, opts),
    click: async (opts) => clickImpl(opts),
    getAttribute: async () => null,
  })
  const context = new EventEmitter()
  context.pages = () => (closed ? [] : [page])
  context.cookies = async () => []
  context.close = async () => {}
  const session = createSession({
    context,
    browser: null,
    page,
    botId: 'bot-test',
    userDataDir: tmpdir(),
    cookieFile: join(tmpdir(), 'unused-cookies.json'),
    downloadDir: async () => undefined,
    actionTimeout,
    downloadGraceMs: 20,
    uploadRoots: uploadRoots ?? (async () => []),
  })
  return { session, page }
}

test('browser_upload tool description documents button-triggered file choosers (#4965)', () => {
  const uploadDef = toolDefs.find(d => d.name === 'browser_upload')
  assert.ok(uploadDef)
  assert.match(uploadDef.description, /button that opens a file chooser/i)
})

test('inspectUploadTarget distinguishes direct file inputs, unsupported form controls, and button triggers (#4965)', () => {
  const fileInput = mockNode({ tag: 'input', type: 'file' })
  assert.equal(inspectUploadTarget(fileInput), 'direct')

  const labelForFile = mockNode({ tag: 'label', control: fileInput })
  const spanInLabel = mockNode({ tag: 'span', parent: labelForFile })
  assert.equal(inspectUploadTarget(spanInLabel), 'direct')

  assert.equal(inspectUploadTarget(mockNode({ tag: 'input', type: 'checkbox' })), 'unsupported')
  assert.equal(inspectUploadTarget(mockNode({ tag: 'textarea' })), 'unsupported')
  assert.equal(inspectUploadTarget(mockNode({ tag: 'select' })), 'unsupported')
  assert.equal(inspectUploadTarget(mockNode({ tag: 'button', type: 'reset' })), 'unsupported')
  assert.equal(inspectUploadTarget(mockNode({ tag: 'div', role: 'link' })), 'unsupported')
  assert.equal(inspectUploadTarget(mockNode({ tag: 'div', isContentEditable: true })), 'unsupported')

  assert.equal(inspectUploadTarget(mockNode({ tag: 'button', type: 'button', text: 'Upload' })), 'filechooser')
  assert.equal(inspectUploadTarget(mockNode({ tag: 'div', role: 'button', text: 'Choose files' })), 'filechooser')
})

test('inspectWriteTarget(uploadTrigger: true) rejects payment, delete, form submit, and navigation links while allowing benign upload buttons (#4965)', () => {
  const url = 'https://shop.example.com/cart'
  const benign = mockNode({ tag: 'button', type: 'button', text: 'Upload avatar' })
  assert.equal(inspectWriteTarget(benign, { url, mode: 'click', uploadTrigger: true }), null)

  const payBtn = mockNode({ tag: 'button', type: 'button', text: 'Pay now' })
  assert.equal(inspectWriteTarget(payBtn, { url, mode: 'click', uploadTrigger: true })?.kind, 'payment')

  const delBtn = mockNode({ tag: 'button', type: 'button', text: 'Delete file' })
  assert.equal(inspectWriteTarget(delBtn, { url, mode: 'click', uploadTrigger: true })?.kind, 'delete')

  const form = mockNode({ tag: 'form' })
  const formSubmit = mockNode({ tag: 'button', text: 'Upload', form, parent: form })
  assert.equal(inspectWriteTarget(formSubmit, { url, mode: 'click', uploadTrigger: true })?.kind, 'post')

  const navLink = mockNode({ tag: 'a', attrs: { href: '/checkout' }, text: 'Upload' })
  assert.equal(inspectWriteTarget(navLink, { url, mode: 'click', uploadTrigger: true })?.kind, 'link')

  const hashLink = mockNode({ tag: 'a', attrs: { href: '#' }, text: 'Upload' })
  assert.equal(inspectWriteTarget(hashLink, { url, mode: 'click', uploadTrigger: true }), null)

  const extLabel = mockNode({ tag: 'label', text: 'Pay $10' })
  const emptyBtn = mockNode({ tag: 'button', type: 'button', text: '', labels: [extLabel] })
  assert.equal(inspectWriteTarget(emptyBtn, { url, mode: 'click', uploadTrigger: true })?.kind, 'payment')
})

test('browser_upload succeeds via button click + filechooser and handles single-file refusal (#4965)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-upload-4965-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f1 = join(dir, 'a.txt')
  const f2 = join(dir, 'b.txt')
  writeFileSync(f1, 'alpha')
  writeFileSync(f2, 'beta')

  const chosen = []
  let multi = true
  const { session, page } = makeFakeSession({
    uploadRoots: async () => [dir],
    evalImpl: (fn) => (fn === inspectUploadTarget ? 'filechooser' : null),
    setInputFilesImpl: async () => { throw new Error('direct setInputFiles should not be called for button') },
    clickImpl: async () => {
      setTimeout(() => {
        page.emit('filechooser', {
          isMultiple: () => multi,
          setFiles: async (files) => { chosen.push(files) },
        })
      }, 15)
    },
  })

  const snap = await session.upload('e1', [f1, f2])
  assert.match(snap, /Upload Page/)
  assert.equal(chosen.length, 1)
  assert.equal(chosen[0].length, 2)

  // Single-file chooser rejects 2 files and locks origin as unknown since click happened
  multi = false
  await assert.rejects(() => session.upload('e1', [f1, f2]), /only accepts a single file/i)
  await assert.rejects(() => session.upload('e1', [f1]), /unknown result.*browser_snapshot/i)
  await session.snapshotText()
  const okSingle = await session.upload('e1', [f1])
  assert.match(okSingle, /Upload Page/)
})

test('browser_upload falls back from Node is not an HTMLInputElement to safe filechooser and cancels unexpected download on failure (#4965)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-upload-fb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f1 = join(dir, 'doc.pdf')
  writeFileSync(f1, '%PDF')

  let evalCalls = 0
  const chosen = []
  const { session, page } = makeFakeSession({
    uploadRoots: async () => [dir],
    evalImpl: (fn) => {
      if (fn === inspectUploadTarget) {
        evalCalls += 1
        return evalCalls <= 2 ? null : 'filechooser'
      }
      return null
    },
    setInputFilesImpl: async () => {
      throw new Error('locator.setInputFiles: Error: Node is not an HTMLInputElement')
    },
    clickImpl: async () => {
      page.emit('filechooser', {
        isMultiple: () => true,
        setFiles: async (files) => { chosen.push(files) },
      })
    },
  })

  const out = await session.upload('e1', [f1])
  assert.match(out, /Upload Page/)
  assert.equal(chosen.length, 1)

  // Unexpected download during failed upload click is canceled instead of saved
  let dlCanceled = false
  let dlDeleted = false
  const { session: s2, page: p2 } = makeFakeSession({
    uploadRoots: async () => [dir],
    actionTimeout: 120,
    evalImpl: (fn) => (fn === inspectUploadTarget ? 'filechooser' : null),
    setInputFilesImpl: async () => {},
    clickImpl: async () => {
      p2.emit('download', {
        suggestedFilename: () => 'surprise.exe',
        url: () => 'https://example.com/surprise.exe',
        cancel: async () => { dlCanceled = true },
        delete: async () => { dlDeleted = true },
      })
    },
  })
  await assert.rejects(() => s2.upload('e1', [f1]), /did not open a file chooser.*surprise\.exe.*canceled/is)
  assert.equal(dlCanceled, true)
  assert.equal(dlDeleted, true)
})

test('browser_upload rejects pre-click payment/unsupported triggers and post-approval origin mutation (#4965)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-upload-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f1 = join(dir, 'pic.png')
  writeFileSync(f1, 'png')

  let clicked = false
  const { session, page } = makeFakeSession({
    uploadRoots: async () => [dir],
    evalImpl: (fn) => (fn === inspectUploadTarget ? 'filechooser' : { kind: 'payment', label: 'Pay now', origin: 'https://example.com', host: 'example.com' }),
    clickImpl: async () => { clicked = true },
  })
  await assert.rejects(() => session.upload('e1', [f1]), /looks like a payment/i)
  assert.equal(clicked, false)

  // Origin changes while approval gate is pending
  const { session: s2, page: p2 } = makeFakeSession({
    uploadRoots: async () => [dir],
    evalImpl: (fn) => (fn === inspectUploadTarget ? 'filechooser' : null),
    clickImpl: async () => { clicked = true },
  })
  await assert.rejects(() => gateScope.run(async () => {
    p2.setUrl('https://evil.example.org/phish')
  }, () => s2.upload('e1', [f1])), /changed while approval was pending/i)
  assert.equal(clicked, false)
  void page
})
