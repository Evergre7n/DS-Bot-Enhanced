// Regression tests for DS Bot Enhanced v18.45.37:
// - 30s bounded sendNativeIntent prompt timeout prevents permanent composer `sending` lockup
// - Cycle guards in parts.js rootOf() and patched-agent-loop replacements walk
// - Unref'd Worker event-loop freeze watchdog in optional-electron-shell-patches/host.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('v18.45.37: patched-conversation sendNativeIntent bounds session.prompt to 30s to prevent permanent sending lockup', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-conversation/client.js'), 'utf8')
  assert.ok(src.includes('const promptWithTimeout = async (payload) => {'))
  assert.ok(src.includes('const timeoutMs = 30_000;'))
  assert.ok(src.includes('Send timed out after 30s without host acknowledgement'))

  let childAborted = false
  const runBounded = async (timeoutMs, parentSignal) => {
    const timerCtrl = new AbortController()
    let timedOut = false
    const onParentAbort = () => timerCtrl.abort(parentSignal?.reason)
    if (parentSignal?.aborted) timerCtrl.abort(parentSignal.reason)
    else parentSignal?.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      timerCtrl.abort(new Error('Send timed out after 30s without host acknowledgement; your draft and request ID are preserved for retry.'))
    }, timeoutMs)
    try {
      const hang = sig => new Promise(() => {
        sig.addEventListener('abort', () => { childAborted = true }, { once: true })
      })
      return await Promise.race([
        hang(timerCtrl.signal),
        new Promise((_, reject) => {
          timerCtrl.signal.addEventListener('abort', () => {
            reject(timedOut ? timerCtrl.signal.reason : (parentSignal?.reason ?? new Error('aborted')))
          }, { once: true })
        }),
      ])
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onParentAbort)
    }
  }

  await assert.rejects(() => runBounded(40, new AbortController().signal), /Send timed out after 30s/)
  assert.equal(childAborted, true)
})

test('v18.45.37: parts.js rootOf() and patched-agent-loop replacements guard against infinite cycles', () => {
  const partsSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/parts.js'), 'utf8')
  const idx = partsSrc.indexOf('function rootOf(turn) {')
  assert.ok(idx > 0)
  const fnBody = partsSrc.slice(idx, partsSrc.indexOf('\n    }', idx) + 6)
  const makeRootOf = new Function('parents', `${fnBody}\nreturn rootOf;`)
  const rootOf = makeRootOf(new Map([[22, 22], [10, 11], [11, 10], [5, 4], [4, 1]]))
  assert.equal(rootOf(5), 1)
  assert.equal(rootOf(22), 22)
  assert.equal(rootOf(10), 10)

  const loopSrc = fs.readFileSync(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-agent-loop/index.js'), 'utf8')
  assert.ok(loopSrc.includes('const seenSeq = new Set();'))
  assert.ok(loopSrc.includes('!seenSeq.has(event.seq)'))
})

test('v18.45.37: host.mjs installs an unref Worker event-loop freeze watchdog', () => {
  const hostSrc = fs.readFileSync(path.join(REPO_ROOT, 'optional-electron-shell-patches/host.mjs'), 'utf8')
  assert.ok(hostSrc.includes("import { Worker } from 'node:worker_threads'"))
  assert.ok(hostSrc.includes('function installEventLoopWatchdog()'))
  assert.ok(hostSrc.includes('HOST_EVENT_LOOP_FROZEN'))
  assert.ok(hostSrc.includes('installEventLoopWatchdog()'))
  assert.ok(hostSrc.includes('worker.unref?.()'))
})
