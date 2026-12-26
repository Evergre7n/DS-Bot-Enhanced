// Regression tests for DS Bot Enhanced v18.45.44:
// playwright-core Host guard. A duplicate child Page.frameAttached CDP event used to assert inside
// FrameManager.frameAttached; the error escaped CRSession event dispatch as an unhandled rejection and the
// Host's fail-loud handler exited the whole process (every Bot restarted). The pinned text patch makes the
// attach idempotent and keeps CDP listener failures inside Playwright.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PATCH = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-playwright-core/coreBundle.host-guard.patch.json'), 'utf8'))
const [FRAME_REP, DISPATCH_REP] = PATCH.replacements

// Minimal stand-ins that embed the exact upstream anchors, so the test exercises the shipped replacements.
function frameManagerSource(body) {
  return [
    'class FrameManager {',
    '      constructor() { this._frames = new Map(); this._mainFrame = undefined; this._page = {} }',
    '      frameAttached(frameId, parentFrameId) {',
    '        const parentFrame = parentFrameId ? this._frames.get(parentFrameId) : null;',
    '        if (!parentFrame) {',
    '          if (this._mainFrame) {',
    '            this._frames.delete(this._mainFrame._id);',
    '            this._mainFrame._id = frameId;',
    '          } else {',
    '            assert(!this._frames.has(frameId));',
    '            this._mainFrame = new Frame(this._page, frameId, parentFrame);',
    '          }',
    '          this._frames.set(frameId, this._mainFrame);',
    '          return this._mainFrame;',
    body.replace(/\n$/, ''),
    '          this._frames.set(frameId, frame);',
    '          return frame;',
    '        }',
    '      }',
    '}',
    'return FrameManager;',
  ].join('\n')
}

function sessionSource(body) {
  return [
    'class Session extends EventEmitter {',
    '      _onMessage(object) {',
    '        {',
    body.replace(/\n$/, ''),
    '        }',
    '      }',
    '}',
    'return Session;',
  ].join('\n')
}

const assertFn = (value) => { if (!value) throw new Error('Assertion error') }
class Frame { constructor(page, id, parent) { this._page = page; this._id = id; this._parent = parent } }
const build = (src, extra = {}) => new Function('assert', 'Frame', 'EventEmitter', 'console', src)(assertFn, Frame, EventEmitter, extra.console ?? console)

test('v18.45.44: patch is pinned to playwright-core 1.64.1 coreBundle with exact hashes', () => {
  assert.equal(PATCH.target, 'node_modules/playwright-core/lib/coreBundle.js')
  assert.equal(PATCH.version, '1.64.1')
  assert.match(PATCH.baseSHA256, /^[0-9a-f]{64}$/)
  assert.match(PATCH.patchedSHA256, /^[0-9a-f]{64}$/)
  assert.equal(PATCH.replacements.length, 2)
  assert.ok(!FRAME_REP.new.includes('assert(!this._frames.has(frameId))'))
})

test('v18.45.44: duplicate child frameAttached asserts before the patch and is idempotent after it', () => {
  const Before = build(frameManagerSource(FRAME_REP.old))
  const before = new Before()
  before.frameAttached('main', undefined)
  before.frameAttached('child', 'main')
  assert.throws(() => before.frameAttached('child', 'main'), /Assertion error/)

  const After = build(frameManagerSource(FRAME_REP.new))
  const after = new After()
  after.frameAttached('main', undefined)
  const first = after.frameAttached('child', 'main')
  const again = after.frameAttached('child', 'main')
  assert.equal(again, first)
  assert.equal(after._frames.size, 2)
  const other = after.frameAttached('child-2', 'main')
  assert.notEqual(other, first)
  assert.equal(after._frames.size, 3)
})

async function dispatchWithThrowingListener(body, logs) {
  const Session = build(sessionSource(body), { console: { error: (...args) => logs.push(args) } })
  const session = new Session()
  session.on('Page.frameAttached', () => { throw new Error('Assertion error') })
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  // The test runner reports unhandled rejections itself; park its listeners so this probe can observe them.
  const parked = process.listeners('unhandledRejection')
  process.removeAllListeners('unhandledRejection')
  process.on('unhandledRejection', onUnhandled)
  try {
    session._onMessage({ method: 'Page.frameAttached', params: { frameId: 'child' } })
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    process.off('unhandledRejection', onUnhandled)
    for (const listener of parked) process.on('unhandledRejection', listener)
  }
  return unhandled
}

test('v18.45.44: a throwing CDP listener becomes an unhandled rejection before the patch and a log line after it', async () => {
  const beforeLogs = []
  const before = await dispatchWithThrowingListener(DISPATCH_REP.old, beforeLogs)
  assert.equal(before.length, 1)
  assert.match(String(before[0]?.message), /Assertion error/)

  const afterLogs = []
  const after = await dispatchWithThrowingListener(DISPATCH_REP.new, afterLogs)
  assert.equal(after.length, 0)
  assert.equal(afterLogs.length, 1)
  assert.match(String(afterLogs[0][0]), /\[playwright-guard\] CDP event Page\.frameAttached listener failed/)
})
