import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { captureStdio } from '../src/logs.mjs'

const pipeError = () => Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
const stream = write => Object.assign(new EventEmitter(), { write })
const bounded = { timeout: 2000 }

test('a late EPIPE cannot feed the exception reporter back into stderr', bounded, async () => {
  const lines = []
  const output = []
  let writes = 0
  let uncaught = 0
  const stderr = stream(() => {
    // Bound even a regression to eight asynchronous error events. Model the
    // main process reporter without touching process.stderr or process listeners.
    if (++writes <= 8) queueMicrotask(() => {
      try {
        stderr.emit('error', pipeError())
      } catch {
        uncaught += 1
        stderr.write('uncaught\n')
      }
    })
    return true
  })
  const stdout = stream(chunk => { output.push(chunk); return false })
  const raw = captureStdio({ write: (...args) => lines.push(args) }, { stderr, stdout })
  raw.stderr('host\n')
  await nextTurn()
  assert.deepEqual({ writes, uncaught }, { writes: 1, uncaught: 0 })
  stderr.emit('error', pipeError()) // Another write already in flight.
  raw.stderr('ignored\n')
  assert.equal(stderr.write(Buffer.from('still logged\n')), true)
  assert.equal(writes, 1)
  assert.equal(stdout.write('healthy\n'), false)
  raw.stdout('raw\n')
  assert.deepEqual(output, ['healthy\n', 'raw\n'])
  assert.deepEqual(lines, [['stdio', 'EPIPE: stopped forwarding stderr\n'], ['main', 'still logged\n'], ['main', 'healthy\n']])
})

test('a failing Writable and both later write overloads call back once, asynchronously', bounded, async () => {
  const error = pipeError()
  const callbacks = []
  const stdout = new Writable({ write(chunk, encoding, done) { setImmediate(done, error) } })
  const reported = new Promise(resolve => stdout.once('error', resolve))
  captureStdio({ write() {} }, { stdout })
  stdout.write('first', err => callbacks.push(err))
  assert.equal(await reported, error)
  stdout.write('second', err => callbacks.push(err))
  stdout.write('third', 'utf8', err => callbacks.push(err))
  assert.deepEqual(callbacks, [error])
  await nextTurn()
  assert.equal(callbacks.length, 3)
  for (const err of callbacks) assert.equal(err, error)
})

test('synchronous throws stay safe and only EPIPE disables forwarding', bounded, async () => {
  let writes = 0
  const error = pipeError()
  const callbacks = []
  const stdout = stream(() => {
    writes += 1
    if (writes <= 2) throw new Error('no console')
    throw error
  })
  const raw = captureStdio({ write() {} }, { stdout })
  assert.equal(stdout.write('first'), true)
  raw.stdout('second')
  assert.equal(stdout.write('third', err => callbacks.push(err)), true)
  raw.stdout('fourth')
  assert.equal(stdout.write('fifth', 'utf8', err => callbacks.push(err)), true)
  assert.equal(writes, 3)
  assert.deepEqual(callbacks, [])
  await nextTurn()
  assert.deepEqual(callbacks, [error, error])
})

test('a synchronous raw EPIPE stops forwarding without changing the other stream', bounded, async () => {
  const calls = []
  const callbacks = []
  const error = pipeError()
  const stderr = stream(() => { calls.push('stderr'); throw error })
  const stdout = stream((chunk, encoding, callback) => {
    calls.push([chunk, encoding])
    process.nextTick(callback)
    return false
  })
  const raw = captureStdio({ write() {} }, { stderr, stdout })
  raw.stderr('host')
  raw.stderr('again')
  assert.equal(stderr.write('app', err => callbacks.push(err)), true)
  assert.equal(stdout.write('healthy', 'utf8', err => callbacks.push(err)), false)
  await nextTurn()
  assert.deepEqual(calls, ['stderr', ['healthy', 'utf8']])
  assert.deepEqual(callbacks, [error, undefined])
})

test('other error events still reach existing listeners or throw if unhandled', bounded, () => {
  const error = Object.assign(new Error('I/O error'), { code: 'EIO' })
  const stderr = stream(() => false)
  const seen = []
  stderr.once('error', err => seen.push(err))
  captureStdio({ write() {} }, { stderr })
  stderr.emit('error', error)
  assert.deepEqual(seen, [error])
  assert.throws(() => stderr.emit('error', error), err => err === error)
  assert.equal(stderr.write('still connected'), false)
})
