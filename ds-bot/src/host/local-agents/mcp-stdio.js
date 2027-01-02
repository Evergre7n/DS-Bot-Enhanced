// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Bridges an ACP agent's or MCP client's stdio MCP transport to DS Bot's loopback
// Streamable HTTP MCP server (and on Windows, optional per-session current-user named
// pipes). Keep zero relative imports so packaged builds can copy this single file out
// of app.asar for native CLIs, while `bin/ds-bot-mcp.mjs` can import it directly.
import { request as httpRequest } from 'node:http'
import { isIP } from 'node:net'
import { existsSync } from 'node:fs'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { userInfo } from 'node:os'

const url = process.env.DSBOT_MCP_URL || process.argv[2]
const token = process.env.DSBOT_MCP_TOKEN || process.argv[3]
const pipe = process.env.DSBOT_MCP_PIPE
const hostPid = Number.parseInt(process.env.DSBOT_MCP_HOST_PID ?? '', 10)
const persistentPipe = process.env.DSBOT_MCP_PERSISTENT_PIPE === '1'

if ((!url && !pipe) || !token) process.exit(1)

// 环回 MCP 地址强制加入 NO_PROXY，防止外部 CLI 开启 NODE_USE_ENV_PROXY=1 + HTTP_PROXY
// 时把 127.0.0.1 / localhost 流量误导至代理导致 fetch failed（upstream #4963）。
if (url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    const isLoopback = host === 'localhost'
      || host === '::1'
      || host === '[::1]'
      || (isIP(host) === 4 && host.startsWith('127.'))
    if (isLoopback) {
      const bypass = host === '::1' || host === '[::1]' ? '::1,[::1]' : host
      process.env.NO_PROXY = bypass
      if (process.platform !== 'win32') process.env.no_proxy = bypass
    }
  } catch {}
}

if (pipe !== undefined) {
  const prefix = String.raw`\\.\pipe\dsbot-mcp-`
  const user = createHash('sha256').update(userInfo().username.toLowerCase()).digest('hex').slice(0, 16)
  let targetOk = !url
  if (url) {
    try {
      const target = new URL(url)
      targetOk = target.protocol === 'http:' && target.hostname === '127.0.0.1'
        && !target.username && !target.password && target.pathname === '/mcp' && !target.search && !target.hash
    } catch {
      targetOk = false
    }
  }
  if (process.platform !== 'win32' || !pipe.startsWith(prefix + user + '-')
      || !/^[a-f0-9]{48}$/.test(pipe.slice((prefix + user + '-').length))
      || !targetOk) {
    process.stderr.write("MCP_LOCAL_PIPE_INVALID: only this user's generated local session pipe is accepted.\n")
    process.exit(1)
  }
}

let sessionId
let transport = pipe === undefined ? 'tcp' : 'pipe'
let controlRecovered = false
let lastActivityAt = Date.now()
let deadPipeChecks = 0
const inFlight = new Set()

const isHostDead = () => {
  if (!Number.isInteger(hostPid) || hostPid <= 0) return false
  try {
    process.kill(hostPid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

// 防止长驻 CLI 守护进程（如 agy.exe）下的孤儿 mcp-stdio 累积：
// 1. 若 DS Bot 宿主进程本身已退出（ESRCH），立即安全退出；
// 2. 对于确定性持久化命名管道（DSBOT_MCP_PERSISTENT_PIPE=1，如 local-antigravity 跨闲置复用），
//    绝不因闲置期间临时关管（!existsSync(pipe)）自杀，以免打断 agy.exe 进程内缓存的 MCP 连接导致后续调用 hostCalls=0；
// 3. 仅对一次性随机管道保留双次无管退出机制。
if ((pipe !== undefined || (Number.isInteger(hostPid) && hostPid > 0)) && process.platform === 'win32') {
  const orphanWatch = setInterval(() => {
    if (inFlight.size > 0) {
      deadPipeChecks = 0
      return
    }
    if (isHostDead()) {
      process.exit(0)
    }
    if (persistentPipe || pipe === undefined || Date.now() - lastActivityAt < 30_000) {
      deadPipeChecks = 0
      return
    }
    if (!existsSync(pipe)) {
      deadPipeChecks += 1
      if (deadPipeChecks >= 2) process.exit(0)
    } else {
      deadPipeChecks = 0
    }
  }, 25_000)
  orphanWatch.unref?.()
}

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const sendError = (id, code, message, data) => {
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })
}

const causeCode = error => String(error?.code ?? error?.cause?.code ?? 'MCP_TRANSPORT_ERROR').replace(/[^A-Z0-9_]/g, '').slice(0, 64) || 'MCP_TRANSPORT_ERROR'
const policyDenied = error => ['EACCES', 'EPERM'].includes(causeCode(error))

const PIPE_CONNECT_TIMEOUT_MS = 30_000

// No absolute timeout is imposed on a business stream. Only connecting and
// side-effect-free control handshakes are bounded; tool progress uses its SSE.
function pipeFetch(raw, headers, control) {
  return new Promise((resolve, reject) => {
    let timer
    let socketConnected = false
    const onConnected = () => {
      socketConnected = true
      clearTimeout(timer)
    }
    const req = httpRequest({ socketPath: pipe, path: '/mcp', method: 'POST', headers, agent: false }, (response) => {
      socketConnected = true
      clearTimeout(timer)
      const converted = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) converted.append(name, item)
        else if (value !== undefined) converted.set(name, value)
      }
      const empty = [204, 205, 304].includes(response.statusCode)
      if (empty) response.resume()
      resolve(new Response(empty ? null : Readable.toWeb(response), { status: response.statusCode, headers: converted }))
    })
    timer = setTimeout(() => req.destroy(Object.assign(new Error('MCP local connection timed out'), { code: 'ETIMEDOUT', beforeConnect: !socketConnected })), PIPE_CONNECT_TIMEOUT_MS)
    req.once('socket', (socket) => {
      if (!socket.connecting && !socket.pending) onConnected()
      else socket.once('connect', onConnected)
    })
    if (control) req.setTimeout(PIPE_CONNECT_TIMEOUT_MS, () => req.destroy(Object.assign(new Error('MCP control handshake timed out'), { code: 'ETIMEDOUT' })))
    req.once('error', (error) => {
      clearTimeout(timer)
      if ((!socketConnected || ['ENOENT', 'ECONNREFUSED'].includes(causeCode(error))) && error && typeof error === 'object') {
        error.beforeConnect = true
      }
      reject(error)
    })
    req.end(raw)
  })
}

function parseSseEvent(block, onJson) {
  const dataLines = []
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /u, ''))
  }
  const payload = dataLines.join('\n').trim()
  if (payload === '' || payload === '[DONE]') return
  try { onJson(JSON.parse(payload)) } catch {}
}

async function readSse(body, onJson) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let match
    while ((match = /\r?\n\r?\n/u.exec(buffer)) !== null) {
      parseSseEvent(buffer.slice(0, match.index), onJson)
      buffer = buffer.slice(match.index + match[0].length)
    }
  }
  buffer += decoder.decode()
  if (buffer.trim() !== '') parseSseEvent(buffer, onJson)
}

async function forward(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }
  const single = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  const hasId = single && parsed.id !== undefined
  const control = single && ['initialize', 'tools/list', 'ping'].includes(parsed.method)
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (sessionId !== undefined) headers['mcp-session-id'] = sessionId

  let responded = false
  const receive = (message) => {
    if (hasId && message?.id === parsed.id) responded = true
    send(message)
  }

  try {
    let response
    const usedPipe = transport === 'pipe'
    try {
      response = usedPipe
        ? await pipeFetch(raw, headers, control)
        : await fetch(url, { method: 'POST', headers, body: raw })
    } catch (error) {
      // Pre-connect pipe failures transmitted zero bytes, and side-effect-free control
      // calls can safely recover once over the same bearer and loopback TCP endpoint (or retry pipe once if pipe-only).
      const errCode = causeCode(error)
      const zeroBytesSent = error?.beforeConnect === true || ['ENOENT', 'ECONNREFUSED'].includes(errCode)
      if (!url && usedPipe && !policyDenied(error) && zeroBytesSent) {
        let lastErr = error
        for (const delayMs of [100, 250, 500]) {
          await new Promise(resolve => setTimeout(resolve, delayMs))
          try {
            response = await pipeFetch(raw, headers, control)
            lastErr = undefined
            break
          } catch (retryErr) {
            lastErr = retryErr
            const retryCode = causeCode(retryErr)
            if (policyDenied(retryErr) || !(retryErr?.beforeConnect === true || ['ENOENT', 'ECONNREFUSED'].includes(retryCode))) break
          }
        }
        if (lastErr !== undefined) throw lastErr
      } else {
        const canRecover = Boolean(url) && usedPipe && !policyDenied(error) && (zeroBytesSent || (control && !controlRecovered))
        if (!canRecover) throw error
        if (control) controlRecovered = true
        transport = 'tcp'
        response = await fetch(url, { method: 'POST', headers, body: raw })
      }
    }

    const nextSession = response.headers.get('mcp-session-id')
    if (nextSession) sessionId = nextSession

    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {})
      return
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim().slice(0, 1_000)
      const message = detail
        ? `DS Bot MCP HTTP ${response.status}: ${detail}; this request was not replayed.`
        : `DS Bot MCP HTTP ${response.status}; this request was not replayed.`
      sendError(hasId ? parsed.id : undefined, -32603, message, {
        transportCode: response.status === 401 || response.status === 403 ? 'MCP_AUTH_FAILED' : 'MCP_HTTP_ERROR',
        status: response.status,
        requestReplayed: false,
      })
      return
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream') && response.body !== null) {
      await readSse(response.body, receive)
      if (hasId && !responded) {
        sendError(parsed.id, -32603, 'MCP stream ended without a response; this request was not replayed.', {
          transportCode: 'MCP_RESULT_UNKNOWN',
          requestReplayed: false,
        })
      }
      return
    }

    const text = (await response.text()).trim()
    if (text === '') {
      if (hasId) sendError(parsed.id, -32603, 'Empty MCP HTTP response')
      return
    }
    let data
    try {
      data = JSON.parse(text)
    } catch {
      if (hasId) sendError(parsed.id, -32603, 'Invalid MCP JSON response')
      return
    }
    if (Array.isArray(data)) {
      for (const item of data) receive(item)
    } else {
      receive(data)
    }
  } catch (error) {
    if (!responded) {
      const code = causeCode(error)
      const detail = error instanceof Error && error.message ? `: ${error.message}` : ''
      sendError(hasId ? parsed.id : undefined, -32603, `DS Bot MCP transport failed (${code})${detail}; this request was not replayed.`, {
        transportCode: policyDenied(error) ? 'MCP_LOCAL_PIPE_DENIED' : 'MCP_TRANSPORT_UNAVAILABLE',
        causeCode: code,
        requestReplayed: false,
      })
    }
  }
}

// Inline linear line splitter (matching lines.js while keeping zero relative imports)
// so megabyte-scale JSON-RPC frames arriving in 64 KB chunks stay O(N).
function enqueueLine(line) {
  const trimmed = line.trim()
  if (trimmed === '') return
  lastActivityAt = Date.now()
  const task = forward(trimmed).finally(() => {
    lastActivityAt = Date.now()
    inFlight.delete(task)
  })
  inFlight.add(task)
}

let pieces = []
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  let start = 0
  let at
  while ((at = chunk.indexOf('\n', start)) !== -1) {
    pieces.push(chunk.slice(start, at))
    const line = pieces.join('')
    pieces = []
    start = at + 1
    enqueueLine(line)
  }
  if (start < chunk.length) pieces.push(chunk.slice(start))
})
process.stdin.on('end', () => {
  if (pieces.length > 0) {
    const tail = pieces.join('')
    pieces = []
    enqueueLine(tail)
  }
  void Promise.allSettled(inFlight).then(() => {
    process.stdout.write('', () => process.exit(0))
  })
})
