// Shared inbound media helpers for IM platform adapters: strict magic-byte
// detection matching DSH's accepted image types (png/jpeg/gif/webp only),
// size-capped downloads with stream cancellation, HTTP(S) URL checks, and
// crash-safe per-chat ordering queues.

export const IMAGE_LIMIT = 20 * 1024 * 1024
export const FILE_LIMIT = 50 * 1024 * 1024
export const MEDIA_TIMEOUT_MS = 20_000

export function mediaSignal(signal, timeoutMs = MEDIA_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
}

export function isHttpUrl(raw) {
  try {
    const { protocol } = new URL(String(raw ?? ''))
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

// 统一强制执行 SSRF 边界：拒绝非 HTTP(S) 协议、拒绝嵌入 userinfo，允许显式配置的自定义 base 精确同源，否则仅允许官方白名单域名的默认 443 HTTPS。
export function isTrustedUrl(raw, { hosts, customBases = [] } = {}) {
  let parsed
  try {
    parsed = raw instanceof URL ? raw : new URL(String(raw ?? '').trim())
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  for (const base of customBases) {
    if (base === undefined || base === null || base === '') continue
    try {
      const candidate = base instanceof URL ? base : new URL(String(base).trim())
      if ((candidate.protocol === 'http:' || candidate.protocol === 'https:')
        && candidate.username === '' && candidate.password === ''
        && candidate.origin === parsed.origin) {
        return parsed
      }
    } catch { /* ignore malformed configured base */ }
  }
  if (parsed.protocol === 'https:'
    && (parsed.port === '' || parsed.port === '443')
    && hosts?.test(parsed.hostname) === true) {
    return parsed
  }
  return undefined
}

const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])

function stripSensitiveHeaders(headers) {
  if (headers === undefined || headers === null) return undefined
  const cleaned = {}
  const entries = headers instanceof Headers
    ? headers.entries()
    : Array.isArray(headers)
      ? headers
      : Object.entries(headers)
  for (const [key, value] of entries) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(String(key).toLowerCase())) cleaned[key] = value
  }
  return cleaned
}

function resolveTrustedCandidate(candidate, isTrusted) {
  const result = isTrusted?.(candidate)
  if (result instanceof URL) return result
  if (result === true) {
    try { return candidate instanceof URL ? candidate : new URL(String(candidate)) } catch { return undefined }
  }
  return undefined
}

// 逐跳手动校验 3xx 重定向目标，阻断受信任域名经重定向跳转到环回/内网/云元数据/降级地址，跨源时剥离敏感头。
export async function fetchTrustedMedia(rawUrl, {
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
  signal,
  isTrusted,
  maxRedirects = 3,
  headers,
} = {}) {
  let currentUrl = resolveTrustedCandidate(rawUrl, isTrusted)
  if (currentUrl === undefined) return { rejected: 'untrusted' }
  let sameOrigin = true
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (signal?.aborted) throw signal.reason
    const reqHeaders = sameOrigin ? headers : stripSensitiveHeaders(headers)
    const response = await fetchImpl(currentUrl.href, {
      redirect: 'manual',
      ...(reqHeaders !== undefined ? { headers: reqHeaders } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location')
      await discardBody(response)
      if (!location) return { rejected: 'redirect', status: response.status }
      if (hop === maxRedirects) return { rejected: 'too-many-redirects', status: response.status }
      let nextUrl
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        return { rejected: 'untrusted-redirect', status: response.status }
      }
      const trusted = resolveTrustedCandidate(nextUrl, isTrusted)
      if (trusted === undefined) return { rejected: 'untrusted-redirect', status: response.status, url: nextUrl.href }
      if (trusted.origin !== currentUrl.origin) sameOrigin = false
      currentUrl = trusted
      continue
    }
    return { response, url: currentUrl }
  }
  return { rejected: 'too-many-redirects' }
}

// 剥离附件文件名中的路径分隔符、回车换行与空字节，并拒绝 `.`/`..`，防止路径穿越或 multipart 头注入。
export function sanitizeFilename(raw, fallback = 'file') {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replaceAll('\r', '')
    .replaceAll('\n', '')
    .replaceAll('\0', '')
    .replaceAll('/', '')
    .replaceAll('\\', '')
    .trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

export function fileExtension(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name ?? '').trim())
  return match ? match[1].toLowerCase() : ''
}

// Strict magic-byte check returning only the four image types accepted by DSH
// AttachmentStore (`image/png`, `image/jpeg`, `image/gif`, `image/webp`).
// Unknown, empty, or unsupported formats (e.g. BMP/HEIC/SVG) return undefined
// so callers never poison DSH's atomic prompt admission.
export function detectImageMediaType(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  const at = (offset, ...seq) => buf.length >= offset + seq.length && seq.every((b, i) => buf[offset + i] === b)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61)) return 'image/gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  return undefined
}

export async function discardBody(response) {
  await response?.body?.cancel?.().catch(() => {})
}

export async function readCappedBytes(response, limit) {
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await discardBody(response)
    return { overLimit: true }
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer())
    return buf.length > limit ? { overLimit: true } : { bytes: buf }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      total += chunk.length
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return { overLimit: true }
      }
      chunks.push(chunk)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock?.()
  }
  return { bytes: Buffer.concat(chunks, total) }
}

// Serializes async handlers per chat key without creating an orphan `.finally()`
// rejection chain when a task throws.
export function createChatQueue() {
  const queues = new Map()
  return (key, run) => {
    const prev = queues.get(key) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(run)
    queues.set(key, next)
    const cleanup = () => { if (queues.get(key) === next) queues.delete(key) }
    next.then(cleanup, cleanup)
    return next
  }
}
