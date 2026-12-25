// Newline-delimited JSON-RPC over a child process's stdio: requests we send,
// answers and server-initiated requests we receive. Shared by the ACP and the
// Codex app-server engines.
import { lineSplitter } from './lines.js'

// One wire message is one JSON value on one line.
export class JsonRpcPeer {
  constructor(write) {
    this.write = write
    this.nextId = 0
    this.pending = new Map()
    this.requestHandler = undefined
    this.notificationHandler = undefined
    this.closed = undefined
    this.closeError = undefined
  }

  // The process ended: every request still waiting fails.
  close(error = new Error('the connection closed')) {
    if (this.closeError !== undefined) return
    this.closeError = error
    for (const [, call] of this.pending) call.reject(error)
    this.pending.clear()
    this.closed?.()
  }

  handleLine(line) {
    if (this.closeError !== undefined) return
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message === null || typeof message !== 'object') return
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const call = this.pending.get(message.id)
      if (call === undefined) return
      this.pending.delete(message.id)
      try { call.onReply?.(message.id, message.error === undefined) } catch {}
      if (message.error !== undefined) {
        const { message: detail, code, data } = message.error ?? {}
        call.reject(Object.assign(new Error(rpcErrorText(detail)), { code, data }))
      } else call.resolve(message.result)
      return
    }
    if (typeof message.method !== 'string') return
    if (message.id !== undefined) {
      const send = (payload) => {
        if (this.closeError !== undefined) return
        try {
          this.write({ jsonrpc: '2.0', id: message.id, ...payload })
        } catch (error) {
          this.close(error)
        }
      }
      const respond = (result) => send({ result })
      const refuse = (error) => send({ error: { code: error?.code ?? -32603, message: String(error?.message ?? error) } })
      try {
        const answer = this.requestHandler?.(message.method, message.params, message)
        if (answer === undefined) { refuse({ code: -32601, message: `method not found: ${message.method}` }); return }
        Promise.resolve(answer).then(respond, refuse)
      } catch (error) { refuse(error) }
      return
    }
    try { this.notificationHandler?.(message.method, message.params, message) } catch { /* one bad notice is dropped */ }
  }

  request(method, params, { signal, timeout = 120_000, onWritten, onReply } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    if (this.closeError !== undefined) return Promise.reject(inputClosedBeforeWrite(this.closeError))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      let timer
      const call = {
        onReply,
        resolve: (value) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(value) },
        reject: (error) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(error) },
      }
      const onAbort = () => {
        this.pending.delete(id)
        call.reject(signal.reason ?? new Error('aborted'))
      }
      this.pending.set(id, call)
      if (timeout > 0) timer = setTimeout(() => { if (this.pending.delete(id)) call.reject(new Error(`${method} timed out`)) }, timeout)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      const onWriteComplete = onWritten === undefined ? undefined : (error) => {
        if (error) {
          if (this.pending.delete(id)) call.reject(error)
          return
        }
        try { onWritten(id) } catch {}
      }
      try {
        this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }, onWriteComplete)
      } catch (error) {
        this.pending.delete(id)
        call.reject(error)
      }
    })
  }

  notify(method, params) {
    if (this.closeError !== undefined) throw this.closeError
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }
}

const CLOSED_BEFORE_WRITE = Symbol('closed JSON-RPC input before writing')

export function rpcInputWasClosed(error) { return error?.[CLOSED_BEFORE_WRITE] === true }

function inputClosedBeforeWrite(cause) {
  return Object.assign(new Error('the native input pipe had already closed', { cause }), { [CLOSED_BEFORE_WRITE]: true })
}

export function writeJsonRpcMessage(stream, line, onWriteComplete) {
  if (stream.destroyed || stream.writableEnded || stream.writableFinished || stream.writable === false) {
    throw inputClosedBeforeWrite()
  }
  const data = `${JSON.stringify(line)}\n`
  // The return value indicates backpressure. Only the callback confirms a
  // local write, and neither observation confirms the native peer saw it.
  return onWriteComplete === undefined ? stream.write(data) : stream.write(data, onWriteComplete)
}

// Feeds stdout into a peer line by line.
export function wireProcess(child, peer) {
  // A write that meets a process on its way out fails with EPIPE. Its exit already
  // ends what waits on it; an unheard stream error would take DS Bot down.
  child.stdin.on('error', () => {})
  child.stdout.setEncoding('utf8')
  const onStdout = lineSplitter(line => peer.handleLine(line))
  child.stdout.on('data', onStdout)
  child.stdout.once('end', () => onStdout.flush())
  child.stdout.once('close', () => onStdout.flush())
}

// A waitable event stream attached to one CLI session/thread: the engine pushes
// normalized events, the adapter drains them per stream() call.
export class EventQueue {
  constructor() {
    this.events = []
    this.waiters = []
  }
  push(event) {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter(event)
    else this.events.push(event)
  }
  next() {
    if (this.events.length > 0) return Promise.resolve(this.events.shift())
    return new Promise(resolve => this.waiters.push(resolve))
  }
}

function rpcErrorText(message) {
  if (typeof message === 'string' && message !== '') return message
  if (message === undefined || message === null || message === '') return 'request failed'
  try { return JSON.stringify(message) } catch { return String(message) }
}
