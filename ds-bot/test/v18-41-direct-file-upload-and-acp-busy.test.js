import test from 'node:test'
import assert from 'node:assert/strict'
import { createDirectUploadTransport, installDirectFileUpload } from '../src/client/direct-file-upload.js'
import { CONVERSATION_CSS } from '../src/client/styles.js'
import { isMiniMaxTransientBusyError } from '../src/host/local-agents/acp.js'

function makeFakeXhr(behavior) {
  return () => {
    const xhr = {
      method: null,
      url: null,
      withCredentials: false,
      timeout: 0,
      headers: {},
      status: 200,
      responseText: '',
      aborted: false,
      upload: { onprogress: null },
      onload: null,
      onerror: null,
      ontimeout: null,
      onabort: null,
      open(method, url) { this.method = method; this.url = url },
      setRequestHeader(k, v) { this.headers[k] = v },
      abort() {
        this.aborted = true
        this.onabort?.()
      },
      send(body) {
        queueMicrotask(() => behavior(xhr, body))
      },
    }
    return xhr
  }
}

test('v18.41 directUploadTransport: Blob uploads via same-origin XHR with progress and credentials (no Blob Worker)', async () => {
  const progressEvents = []
  let capturedXhr = null
  const transport = createDirectUploadTransport({
    baseURI: 'http://127.0.0.1:30800/',
    timeoutMs: 5_000,
    createXhr: makeFakeXhr((xhr, body) => {
      capturedXhr = xhr
      xhr.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size })
      xhr.status = 200
      xhr.responseText = JSON.stringify({ ok: true, value: { receiptId: 'r1' } })
      xhr.onload?.()
    }),
    fetchImpl: async () => { throw new Error('fetch fallback should not run when XHR succeeds') },
  })

  const blob = new Blob([new Uint8Array(1024).fill(7)], { type: 'image/png' })
  const res = await transport.post({
    path: 'api/session/uploadFileBinary?sessionId=s1&mediaType=image%2Fpng',
    body: blob,
    headers: { 'content-type': 'application/octet-stream' },
    onProgress: p => progressEvents.push(p),
  })

  assert.equal(res.status, 200)
  assert.equal(capturedXhr.url, 'http://127.0.0.1:30800/api/session/uploadFileBinary?sessionId=s1&mediaType=image%2Fpng')
  assert.equal(capturedXhr.withCredentials, true)
  assert.equal(capturedXhr.timeout, 5_000)
  assert.deepEqual(progressEvents, [{ loaded: 1024, total: 1024 }])
})

test('v18.41 directUploadTransport: XHR unexpected abort / timeout automatically falls back to direct fetch once', async () => {
  let fetchCalls = 0
  const transport = createDirectUploadTransport({
    baseURI: 'http://127.0.0.1:30800/',
    timeoutMs: 2_000,
    createXhr: makeFakeXhr((xhr) => {
      xhr.ontimeout?.()
    }),
    fetchImpl: async (url, init) => {
      fetchCalls += 1
      assert.equal(url, 'http://127.0.0.1:30800/api/session/uploadFileBinary?sessionId=s2')
      assert.equal(init.credentials, 'include')
      return { status: 200, text: async () => '{"ok":true}' }
    },
  })

  const blob = new Blob([new Uint8Array(64)], { type: 'image/png' })
  const res = await transport.post({
    path: 'api/session/uploadFileBinary?sessionId=s2',
    body: blob,
    headers: { 'content-type': 'application/octet-stream' },
  })

  assert.equal(fetchCalls, 1)
  assert.equal(res.status, 200)
})

test('v18.41 directUploadTransport: caller AbortSignal aborts XHR immediately without triggering fetch fallback', async () => {
  let fetchCalls = 0
  const controller = new AbortController()
  const transport = createDirectUploadTransport({
    baseURI: 'http://127.0.0.1:30800/',
    timeoutMs: 5_000,
    createXhr: makeFakeXhr(() => {
      // 模拟挂起直到调用方取消
      queueMicrotask(() => controller.abort())
    }),
    fetchImpl: async () => {
      fetchCalls += 1
      return { status: 200, text: async () => '{}' }
    },
  })

  await assert.rejects(
    () => transport.post({
      path: 'api/session/uploadFileBinary?sessionId=s3',
      body: new Blob([new Uint8Array(32)], { type: 'image/png' }),
      signal: controller.signal,
    }),
    err => err?.name === 'AbortError',
  )
  assert.equal(fetchCalls, 0)
})

test('v18.41 directUploadTransport: double failure rejects cleanly instead of hanging forever', async () => {
  const transport = createDirectUploadTransport({
    baseURI: 'http://127.0.0.1:30800/',
    timeoutMs: 50,
    createXhr: makeFakeXhr((xhr) => { xhr.onerror?.() }),
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    }),
  })

  await assert.rejects(
    () => transport.post({
      path: 'api/session/uploadFileBinary?sessionId=s4',
      body: new Blob([new Uint8Array(16)], { type: 'image/png' }),
    }),
    /timed out after 50ms/i,
  )
})

test('v18.41 installDirectFileUpload swaps transport, raises concurrency floor to 6, and restores on dispose', () => {
  const origTransport = { post: () => 'orig' }
  const fileUpload = { transport: origTransport }
  const conversation = { maxConcurrentFileUploads: 2 }
  const disposers = []
  const fakeCtx = {
    inject(deps, cb) {
      const scope = {
        fileUpload,
        conversation,
        effect(fn) { disposers.push(fn()) },
      }
      cb(scope)
    },
  }

  installDirectFileUpload(fakeCtx)
  assert.notEqual(fileUpload.transport, origTransport)
  assert.equal(conversation.maxConcurrentFileUploads, 6)

  for (const d of disposers) d()
  assert.equal(fileUpload.transport, origTransport)
  assert.equal(conversation.maxConcurrentFileUploads, 2)
})

test('v18.41 styles.js keeps disabled send button visible when composer has attachments instead of swapping to voice button', () => {
  assert.match(
    CONVERSATION_CSS,
    /\[data-composer-card\]:not\(:has\(> \[data-slot="conversation\.input\.attachments"\] \*\)\) button\[class\*="_primary"\]:disabled\{display:none!important\}/,
  )
  assert.match(
    CONVERSATION_CSS,
    /\[data-composer-card\]:not\(:has\(> \[data-slot="conversation\.input\.attachments"\] \*\)\):has\(button\[class\*="_primary"\]:disabled\) \.bt-voice\{display:inline-grid\}/,
  )
})

test('v18.41 acp.js treats MiniMax/ACP "A prompt is already active for this session" as transient busy while still excluding 2056 quota', () => {
  assert.equal(
    isMiniMaxTransientBusyError({
      code: 'ACP_UPSTREAM_ERROR',
      message: 'Invalid params: A prompt is already active for this session.',
    }),
    true,
  )
  assert.equal(
    isMiniMaxTransientBusyError({
      code: 'ACP_UPSTREAM_ERROR',
      message: 'Invalid params: A prompt is already active for this session. (2056)',
    }),
    false,
  )
})
