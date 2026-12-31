// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { restrictPipeToCurrentUser } from './mcp-pipe-acl.js'
import { REVIEW_TEXT_LIMIT } from '../../shared/board-stats.js'
// The loopback MCP server: one per CLI session, Streamable HTTP on 127.0.0.1
// with a random port and a per-session bearer token. It serves only the DS
// Bot team tools; every call is handed to the adapter, which emits it as a
// DSH tool call and answers here once the result arrives.
import { createServer } from 'node:http'
import { randomBytes, randomUUID, createHash, createHmac } from 'node:crypto'
import { userInfo } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'

const PROTOCOL_VERSION = '2025-03-26'
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26'])
const KEEPALIVE_MS = 20_000
const MAX_ANTIGRAVITY_TOOLS_JSON_BYTES = 19_000

// 压缩会去掉字段说明。两种目录都要指明卡号与交付编号，紧凑版仍控制在原有 147 字节内。
const BOARD_HELP = 'get(id) returns deliveryId. list(scope:next) score(id,importance,urgency) 0-100. submit(id,summary,evidence) complete:true for verified user orders. complete/accept/rework(id,deliveryId) rework reason/summary<=' + REVIEW_TEXT_LIMIT + ', outcome<=2048 UTF-16 units. block: waitKind,releaseWhen,reviewInMinutes; if allSteps:true omit blockedIndexes (never []). register/backfill/link/plan/start/step(index,outcome)/progress(id,outcome)/block/resume/waive/checkpoint.'
const COMPACT_TOP_DESCRIPTIONS = Object.freeze({
  message_bot: 'Message another Bot (when="now"|"queue"; reply_to="me"|"user"; Main Bot priority=true; request_id dedupes).',
  task_board: 'get list(next) score(id,importance,urgency) submit(id,summary,evidence) complete/accept/rework(id,deliveryId) plan/step/progress/block/resume',
  post_to_group: 'Post to a group chat (report_back=true returns replies; Main Bot priority=true jumps queue).',
  report_to_user: 'Publish a direct user-facing report or alert to your own chat (required from background/patrol/receipt turns).',
  show_view: 'Render interactive view card (metric/table/chart/progress/callout/sources/html/inputs/confirm/form; <8KB).',
  ask_user: 'Show user a multiple-choice card (allowCustom in own chat only; ends turn until user replies).',
  read_bot_chats: 'Read/search another Bot chat (pass bot, query, last, chars, max_chars).',
  bot_remember: 'Save/update memory entry (scope="own"|"group"|"team"; replace existing; pin/always only if user asked).',
  schedule_list: 'List persistent DS Bot scheduled tasks for this chat.',
  schedule_create: 'Create a persistent DS Bot scheduled task/reminder (ALWAYS use this instead of native CLI schedule/timer tools, which block the turn).',
  schedule_edit: 'Update, pause, resume, or delete a scheduled task by id.',
  update_bot: 'Change Bot name, role, color, avatar, model, effort, workdir, or instructions (Main Bot may edit others).',
  update_group: 'Rename group, set notice, add/remove members, change admin or mode ("admin"|"everyone").',
  create_bot: 'Main Bot only: create a new Bot on the team with name, role, model, and brief.',
  group_goal: 'Manage a group goal/deliverables/plan/status/checkpoint in a group chat.',
  browser_open: 'Open URL in Bot built-in browser panel and return ARIA snapshot.',
  browser_snapshot: 'Return current ARIA snapshot of Bot built-in browser panel.',
  browser_click: 'Click element by ARIA ref (e.g. e12); confirm=true only on 2nd delete click.',
  browser_type: 'Fill element by ARIA ref; submit=true presses Enter.',
  browser_select: 'Select dropdown values by ARIA ref.',
  browser_press: 'Press Playwright key on current built-in browser page.',
  browser_tabs: 'List, select, or close built-in browser tabs.',
  browser_back: 'Go back in built-in browser and return snapshot.',
  browser_screenshot: 'Capture screenshot of current built-in browser page.',
  browser_handoff: 'Hand built-in browser to user for login, payment, or captcha and pause.',
  browser_resume: 'Resume built-in browser control after user finishes handoff.',
  browser_upload: 'Upload 1-10 local files to file input by ARIA ref.',
  computer_handoff: 'Hand desktop app control to user for login, payment, captcha, or confirmation.',
})

const CORE_ANTIGRAVITY_TOOL_PRIORITY = new Set([
  'list_bots',
  'message_bot',
  'task_board',
  'post_to_group',
  'report_to_user',
  'ask_user',
  'show_view',
  'read_own_chat',
  'read_group_chat',
  'read_bot_chats',
  'bot_recall',
  'bot_remember',
  'bot_forget',
  'schedule_list',
  'schedule_edit',
  'schedule_create',
  'schedule_view',
  'update_bot',
  'update_group',
  'create_bot',
  'create_group',
  'group_goal',
  'stop_bot',
  'get_peer_reply_intent',
  'browser_open',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_press',
  'browser_tabs',
  'browser_back',
  'browser_screenshot',
  'browser_handoff',
  'browser_resume',
  'browser_upload',
  'computer_handoff',
])

function trimText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value
  return `${value.slice(0, limit - 1).trimEnd()}…`
}

// 剥离嵌套参数冗余 description 与 additionalProperties:false，完整保留全部参数名/type/enum/required，
// 将全量 44 个工具声明压至 ~15 KB（远低于 Antigravity CLI ~20 KB 单服溢出淘汰线，双服叠加仍零淘汰）。
function compactSchemaNode(node) {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(item => compactSchemaNode(item))
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'description') continue
    if (key === 'additionalProperties' && value === false) continue
    out[key] = compactSchemaNode(value)
  }
  return out
}

// DSH 0.2.2-rc.1 的 readLimit 既是默认值也是上限。仅识别该工具，压缩前保留行窗信息。
function compactReadDescription(entry) {
  if (entry.name !== 'read' || entry.description !== 'Read a UTF-8 text file and return line-numbered content.') return
  const schema = entry.inputSchema
  const { file_path, offset, limit } = schema?.properties ?? {}
  if (schema?.type !== 'object' || schema.required?.length !== 1 || schema.required[0] !== 'file_path'
    || file_path?.type !== 'string' || file_path.description !== 'Path to read, resolved by the filesystem backend.'
    || offset?.type !== 'number' || offset.description !== '1-based first line to return. Defaults to 1.'
    || limit?.type !== 'number' || limit.maximum !== undefined || Object.keys(schema.properties).length !== 3) return
  const cap = /^Maximum number of lines to return\. Defaults to ([1-9]\d*)\.$/.exec(limit.description)?.[1]
  if (!Number.isSafeInteger(Number(cap))) return
  return `Read numbered UTF-8 lines. Integer limit 1-${cap} (default ${cap}). Follow the next 1-based offset shown in the result.`
}

export function compactToolsPreserveAll(entries) {
  const ordered = [
    ...entries.filter(entry => CORE_ANTIGRAVITY_TOOL_PRIORITY.has(entry?.name)),
    ...entries.filter(entry => !CORE_ANTIGRAVITY_TOOL_PRIORITY.has(entry?.name)),
  ]
  return ordered.map(entry => ({
    ...entry,
    description: entry.name === 'task_board' ? BOARD_HELP
      : compactReadDescription(entry) ?? COMPACT_TOP_DESCRIPTIONS[entry.name] ?? trimText(entry.description ?? '', 160),
    inputSchema: compactSchemaNode(entry.inputSchema),
  }))
}

export function compactToolsForAntigravity(entries) {
  const compacted = compactToolsPreserveAll(entries).map(entry => ({
    ...entry,
    description: COMPACT_TOP_DESCRIPTIONS[entry.name] ?? trimText(entry.description ?? '', 96),
  }))
  const kept = []
  let usedBytes = 2
  for (const entry of compacted) {
    const encoded = Buffer.byteLength(JSON.stringify(entry), 'utf8') + (kept.length > 0 ? 1 : 0)
    if (kept.length >= 24 && usedBytes + encoded > MAX_ANTIGRAVITY_TOOLS_JSON_BYTES) break
    kept.push(entry)
    usedBytes += encoded
  }
  // 先用紧凑说明选完工具。只用剩余预算补充使用说明，不能挤掉原本放得下的工具。
  const board = kept.find(entry => entry.name === 'task_board')
  if (board) {
    const extra = Buffer.byteLength(JSON.stringify(BOARD_HELP)) - Buffer.byteLength(JSON.stringify(board.description))
    if (usedBytes + extra <= MAX_ANTIGRAVITY_TOOLS_JSON_BYTES) board.description = BOARD_HELP
  }
  return kept
}

// Several CLIs refuse schemas with unions, refs or const, so every schema is
// flattened to plain JSON Schema before tools/list.
export function flattenSchema(node) {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(flattenSchema)
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' || key === '$defs' || key === 'definitions' || key === 'const') continue
    if (key === 'oneOf' || key === 'anyOf' || key === 'allOf') {
      const branches = Array.isArray(value) ? value : []
      const first = branches.find(branch => branch?.type !== 'null')
      if (first !== undefined) Object.assign(out, flattenSchema(first))
      continue
    }
    out[key] = flattenSchema(value)
  }
  return out
}

export class LoopbackMcp {
  // onCall(name, args) -> Promise<{text, isError}> runs while the adapter waits
  // for the DSH result; it resolves when the tool call settles.
  constructor(tools, onCall, onDisconnect, { compactSchemas = false, compactDescriptions = false, deterministicSecret, deterministicKey } = {}) {
    const canDerive = typeof deterministicSecret === 'string' && deterministicSecret.length >= 32
      && typeof deterministicKey === 'string' && deterministicKey !== ''
    this.token = canDerive
      ? createHmac('sha256', deterministicSecret).update(`dsbot-mcp-token:v1:${deterministicKey}`).digest('hex')
      : randomBytes(32).toString('hex')
    this.deterministicPipeSuffix = canDerive
      ? createHmac('sha256', deterministicSecret).update(`dsbot-mcp-pipe:v1:${deterministicKey}`).digest('hex').slice(0, 48)
      : undefined
    this.serverSuffix = canDerive
      ? createHmac('sha256', deterministicSecret).update(`dsbot-mcp-name:v1:${deterministicKey}`).digest('hex').slice(0, 8)
      : randomBytes(4).toString('hex')
    this.scopedServerName = `dsbot_${this.serverSuffix}`
    this.tools = tools
    this.onCall = onCall
    this.onDisconnect = onDisconnect
    this.compactSchemas = compactSchemas === true
    this.compactDescriptions = compactDescriptions === true
    this.calls = new Map()
    this.server = createServer((request, response) => void this.serve(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }))
    this.url = undefined
    this.pipeName = undefined
    this.pipeServer = undefined
    this.pipeOpening = undefined
    this.closed = false
  }

  // Bound the check to this server and this particular session/new or session/load.
  // A delayed response from a previous binding cannot confirm the next binding.
  observeCatalogue() {
    this.catalogueObserver?.finish(false)
    let finish
    const listed = new Promise((resolve) => { finish = resolve })
    const observer = { finish }
    this.catalogueObserver = observer
    return async () => {
      let timer
      const waitMs = Number.isFinite(Number(process.env.DSBOT_MCP_CATALOGUE_TIMEOUT_MS))
        ? Math.max(50, Number(process.env.DSBOT_MCP_CATALOGUE_TIMEOUT_MS))
        : 15_000
      try {
        return await Promise.race([listed, new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), waitMs)
        })])
      } finally {
        clearTimeout(timer)
        if (this.catalogueObserver === observer) this.catalogueObserver = undefined
      }
    }
  }

  async listen() {
    await new Promise((resolve, reject) => this.server.listen(0, '127.0.0.1', () => resolve()).once('error', reject))
    const { port } = this.server.address()
    this.url = `http://127.0.0.1:${port}/mcp`
    return this.url
  }

  // The native Windows stdio bridge uses a per-session, current-user IPC name.
  // Default token DACLs are retained; never grant readableAll/writableAll access.
  // Both listeners enter serve(): bearer, catalogue and owner checks stay shared.
  async listenPipe({ currentUserOnly = false } = {}) {
    if (process.platform !== 'win32') return undefined
    if (currentUserOnly) {
      if (this.closed) throw Object.assign(new Error('The MCP session is closed.'), { code: 'MCP_SESSION_CLOSED' })
      if (this.pipeRestricted === true) return this.pipeName
      if (this.restrictedPipeOpening !== undefined) return this.restrictedPipeOpening
      const restricted = (async () => {
        const name = await this.listenPipe()
        await restrictPipeToCurrentUser(name)
        if (this.closed) throw Object.assign(new Error('The MCP session closed while securing IPC.'), { code: 'MCP_SESSION_CLOSED' })
        this.pipeRestricted = true
        return name
      })().catch((error) => { this.close(); throw error })
      this.restrictedPipeOpening = restricted
      try { return await restricted }
      finally { if (this.restrictedPipeOpening === restricted) this.restrictedPipeOpening = undefined }
    }
    if (this.closed) throw Object.assign(new Error('The MCP session is closed.'), { code: 'MCP_SESSION_CLOSED' })
    if (this.pipeName !== undefined) return this.pipeName
    if (this.pipeOpening !== undefined) return this.pipeOpening
    const opening = (async () => {
      const user = createHash('sha256').update(userInfo().username.toLowerCase()).digest('hex').slice(0, 16)
      const hasDeterministic = this.deterministicPipeSuffix !== undefined
      // Retry deterministic suffix up to 4 times (~240ms), then fall back once to a fresh random suffix
      // so a lingering OS/sibling pipe handle never crashes an active turn with EADDRINUSE.
      const maxAttempts = hasDeterministic ? 5 : 1
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const useFallbackRandom = hasDeterministic && attempt === maxAttempts - 1
        const suffix = (!hasDeterministic || useFallbackRandom)
          ? randomBytes(24).toString('hex')
          : this.deterministicPipeSuffix
        const pipeName = String.raw`\\.\pipe\dsbot-mcp-${user}-${suffix}`
        const server = createServer((request, response) => void this.serve(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(500)
          response.end()
        }))
        try {
          await new Promise((resolve, reject) => {
            const failed = (error) => { server.removeListener('listening', ready); reject(error) }
            const ready = () => { server.removeListener('error', failed); resolve() }
            server.once('error', failed).once('listening', ready)
            server.listen({ path: pipeName, readableAll: false, writableAll: false })
          })
          if (this.closed) { server.close(); throw Object.assign(new Error('The MCP session closed while binding IPC.'), { code: 'MCP_SESSION_CLOSED' }) }
          this.pipeServer = server
          this.pipeName = pipeName
          if (useFallbackRandom) this.deterministicPipeFallback = true
          return pipeName
        } catch (error) {
          try { server.close() } catch {}
          if (error?.code === 'EADDRINUSE' && attempt + 1 < maxAttempts && !this.closed) {
            if (attempt + 1 < maxAttempts - 1) await wait(40 * (attempt + 1))
            continue
          }
          if (error?.code === 'EACCES' || error?.code === 'EPERM') throw Object.assign(new Error('Windows denied the current-user MCP named pipe; policy was not changed.'), { code: 'LOCAL_AGENT_MCP_IPC_DENIED', cause: error })
          throw error
        }
      }
    })()
    this.pipeOpening = opening
    try { return await opening }
    finally { if (this.pipeOpening === opening) this.pipeOpening = undefined }
  }

  // A queued or in-flight tool call that the CLI cancelled, or that an abort
  // must fail instead of leaving the agent waiting.
  failAll(error) {
    for (const call of this.calls.values()) call.settle({ isError: true, text: error.message ?? String(error) })
    this.calls.clear()
  }

  close() {
    this.closed = true
    this.catalogueObserver?.finish(false)
    this.catalogueObserver = undefined
    this.failAll(new Error('the session closed'))
    this.server.close()
    this.pipeServer?.close()
    this.server.closeIdleConnections?.()
    this.pipeServer?.closeIdleConnections?.()
    this.server.closeAllConnections?.()
    this.pipeServer?.closeAllConnections?.()
  }

  async serve(request, response) {
    // 会话 loopback 每次使用新 TCP，避免闲置 keep-alive 连接复用竞态；不重放工具调用。
    response.setHeader('connection', 'close')
    const auth = request.headers.authorization
    if (auth !== `Bearer ${this.token}`) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
      return
    }
    if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
    let body
    try { body = await readBody(request) } catch (err) {
      response.writeHead(err?.status === 413 ? 413 : 400)
      response.end()
      return
    }
    let message
    try { message = JSON.parse(body) } catch { response.writeHead(400); response.end(); return }
    const messages = Array.isArray(message) ? message : [message]
    // Notifications and responses get 202 with no body, per the spec.
    const calls = messages.filter(item => item?.method !== undefined && item?.id !== undefined)
    if (calls.length === 0) { response.writeHead(202); response.end(); return }
    const toolsCall = calls.find(item => item.method === 'tools/call')
    if (toolsCall !== undefined) {
      if (calls.length > 1) {
        const batchErrors = calls.map(item => (item.method === 'tools/call'
          ? { jsonrpc: '2.0', id: item.id, error: { code: -32600, message: 'tools/call must be sent as a single request over SSE' } }
          : this.answer(item))).filter(Boolean)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(batchErrors))
        return
      }
      this.serveCall(toolsCall, response)
      return
    }
    const replies = calls.map(item => this.answer(item)).filter(Boolean)
    response.writeHead(200, { 'content-type': 'application/json' })
    const observer = this.catalogueObserver
    if (observer && replies.some(reply => Array.isArray(reply?.result?.tools))) {
      response.once('finish', () => observer.finish(true))
    }
    response.end(JSON.stringify(Array.isArray(message) ? replies : replies[0]))
  }

  answer({ id, method, params }) {
    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined
        const protocolVersion = requested !== undefined && SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION
        return { jsonrpc: '2.0', id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ds-bot', version: '1' } } }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        const mapped = this.tools().map(tool => ({ name: tool.name, description: tool.description ?? '', inputSchema: flattenSchema(tool.parameters ?? { type: 'object', properties: {} }) }))
        const tools = this.compactSchemas
          ? compactToolsForAntigravity(mapped)
          : (this.compactDescriptions ? compactToolsPreserveAll(mapped) : mapped)
        return { jsonrpc: '2.0', id, result: { tools } }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
    }
  }

  // tools/call answers on an SSE stream: progress notifications keep the agent
  // patient while DSH runs the call, then the result arrives on the same stream.
  serveCall({ id, params }, response) {
    const callId = `mcp-${randomUUID()}`
    const progressToken = params?._meta?.progressToken ?? callId
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (value) => { try { response.write(`data: ${JSON.stringify(value)}\n\n`) } catch {} }
    const entry = {
      progress: 0,
      settle: (result) => {
        if (!this.calls.has(callId)) return
        clearInterval(timer)
        this.calls.delete(callId)
        send({ jsonrpc: '2.0', id, result: { content: result.content ?? [{ type: 'text', text: result.text }], isError: result.isError === true } })
        response.end()
      },
      cancel: () => {
        clearInterval(timer)
        this.calls.delete(callId)
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'the call was cancelled' }], isError: true } })
        response.end()
      },
    }
    const timer = setInterval(() => {
      entry.progress += 1
      send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: entry.progress * KEEPALIVE_MS, message: 'waiting for the tool result' } })
    }, KEEPALIVE_MS)
    timer.unref?.()
    this.calls.set(callId, entry)
    if (this.onDisconnect) {
      response.once('close', () => {
        if (!this.calls.delete(callId)) return
        clearInterval(timer)
        this.onDisconnect(callId)
      })
    }
    this.onCall({ name: params?.name, arguments: params?.arguments ?? {}, callId })
      .then(entry.settle, error => entry.settle({ isError: true, text: error?.message ?? String(error) }))
  }
}

const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024
const readBody = (request) => new Promise((resolve, reject) => {
  const chunks = []
  let bytes = 0
  request.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buf.length
    if (bytes > MAX_MCP_BODY_BYTES) {
      reject(Object.assign(new Error('MCP request body too large'), { status: 413 }))
      request.destroy()
      return
    }
    chunks.push(buf)
  })
  request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  request.on('error', reject)
})
