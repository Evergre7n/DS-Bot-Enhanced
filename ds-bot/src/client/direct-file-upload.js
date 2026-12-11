// 直连渲染进程附件上传传输器（v18.41）：
// 绕开上游 dsh-client-file-upload 默认 workerTransport() 每次上传新建 Blob Web Worker
// 并立即同步 URL.revokeObjectURL(workerUrl)、且未处理 xhr.timeout / xhr.onabort /
// worker.onmessageerror 导致的 35% 进度条永久挂死及全局 maxConcurrentFileUploads=2 队列死锁。
// 跨全 8 种 Harness 与全部私聊/群聊生效，且零入侵上游 DSH 包，支持卸载还原。

const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000
const MIN_CONCURRENT_FILE_UPLOADS = 6

function createAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function resolveUploadUrl(path, baseURI) {
  if (/^https?:\/\//i.test(path)) return path
  const base = baseURI ?? (typeof document !== 'undefined' ? document.baseURI : undefined)
    ?? (typeof location !== 'undefined' ? location.href : 'http://127.0.0.1/')
  return new URL(path, base).href
}

async function postViaFetch(url, request, { fetchImpl, timeoutMs }) {
  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => controller.abort()
  if (request.signal?.aborted === true) throw createAbortError()
  request.signal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const isStream = typeof ReadableStream === 'function' && request.body instanceof ReadableStream
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: request.headers ?? {},
      credentials: 'include',
      body: request.body,
      ...(isStream ? { duplex: 'half' } : {}),
      signal: controller.signal,
    })
    return {
      status: response.status,
      body: await response.text(),
    }
  } catch (error) {
    if (request.signal?.aborted === true) throw createAbortError()
    if (timedOut) throw new Error(`file upload timed out after ${timeoutMs}ms`)
    throw error
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', onCallerAbort)
  }
}

function postBlobViaXhr(url, request, { createXhr, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (request.signal?.aborted === true) {
      reject(createAbortError())
      return
    }
    const xhr = createXhr()
    let settled = false
    const cleanup = () => {
      request.signal?.removeEventListener('abort', onCallerAbort)
    }
    const finishResolve = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onCallerAbort = () => {
      try { xhr.abort() } catch {}
      finishReject(createAbortError())
    }
    request.signal?.addEventListener('abort', onCallerAbort, { once: true })

    try {
      xhr.open('POST', url)
      xhr.withCredentials = true
      xhr.timeout = timeoutMs
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        xhr.setRequestHeader(name, value)
      }
      if (xhr.upload) {
        xhr.upload.onprogress = (progress) => {
          if (settled) return
          request.onProgress?.({
            loaded: progress.loaded,
            ...(progress.lengthComputable ? { total: progress.total } : {}),
          })
        }
      }
      xhr.onload = () => {
        finishResolve({
          status: xhr.status,
          body: xhr.responseText,
        })
      }
      xhr.onerror = () => {
        finishReject(new Error('direct upload XHR transport failed'))
      }
      xhr.ontimeout = () => {
        finishReject(new Error(`direct upload XHR timed out after ${timeoutMs}ms`))
      }
      xhr.onabort = () => {
        if (request.signal?.aborted === true) {
          finishReject(createAbortError())
        } else {
          finishReject(new Error('direct upload XHR was aborted unexpectedly'))
        }
      }
      xhr.send(request.body)
    } catch (error) {
      finishReject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/**
 * 构造无 Worker 竞态、带硬超时与自动 fetch 兜底的直连上传传输器。
 * 兼容 dsh-client-file-upload 的 FileUploadRuntime.transport 接口。
 */
export function createDirectUploadTransport({
  timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  createXhr = typeof XMLHttpRequest === 'function' ? () => new XMLHttpRequest() : undefined,
  fetchImpl = typeof fetch === 'function' ? (input, init) => fetch(input, init) : undefined,
  baseURI,
} = {}) {
  return {
    async post(request) {
      const url = resolveUploadUrl(request.path, baseURI)
      const isBlob = typeof Blob === 'function' && request.body instanceof Blob
      if (isBlob && typeof createXhr === 'function') {
        try {
          return await postBlobViaXhr(url, request, { createXhr, timeoutMs })
        } catch (error) {
          if (request.signal?.aborted === true || error?.name === 'AbortError') throw error
          // XHR 偶发瞬态失败/超时且未被调用方取消时，以原生 fetch 自动兜底重试 1 次
          if (typeof fetchImpl === 'function') {
            return await postViaFetch(url, request, { fetchImpl, timeoutMs })
          }
          throw error
        }
      }
      if (typeof fetchImpl === 'function') {
        return await postViaFetch(url, request, { fetchImpl, timeoutMs })
      }
      throw new Error('direct file upload requires XMLHttpRequest or fetch support')
    },
  }
}

/**
 * 将免 Worker 直连传输器挂接到 DSH 的 fileUpload 服务，并放宽 conversation 并发上传槽位，
 * 彻底根治截图/图片粘贴卡死在 35% 进度条并阻塞全站上传队列的问题。
 */
export function installDirectFileUpload(ctx, options = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return
  const minConcurrency = options.minConcurrency ?? MIN_CONCURRENT_FILE_UPLOADS
  ctx.inject(['fileUpload'], (scope) => {
    const svc = scope.fileUpload
    if (!svc || typeof svc !== 'object') return
    const original = svc.transport
    const direct = createDirectUploadTransport(options)
    svc.transport = direct
    scope.effect(() => () => {
      if (svc.transport === direct) svc.transport = original
    }, 'ds-bot: direct file upload transport')
  })
  ctx.inject(['conversation'], (scope) => {
    const conv = scope.conversation
    if (!conv || typeof conv !== 'object') return
    const prevMax = conv.maxConcurrentFileUploads
    if (typeof prevMax === 'number' && prevMax < minConcurrency) {
      conv.maxConcurrentFileUploads = minConcurrency
      scope.effect(() => () => {
        if (conv.maxConcurrentFileUploads === minConcurrency) conv.maxConcurrentFileUploads = prevMax
      }, 'ds-bot: file upload concurrency floor')
    }
  })
}
