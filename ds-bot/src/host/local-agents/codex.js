// The Codex app-server engine: `codex app-server --listen stdio://`, one
// JSON-RPC process per route that multiplexes threads. DS Bot Sessions map to
// threads; turns stream item notifications back.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { JsonRpcPeer, wireProcess, EventQueue } from './jsonrpc.js'
import { cleanEnv, findEngineExecutable, spawnAgent } from './discover.js'

// The name the loopback MCP server is registered under in each thread's config.
const MCP_SERVER = 'dsbot'
const NON_ACTIVITY_ITEMS = new Set(['userMessage', 'user_message', 'developerMessage', 'developer_message', 'contextCompaction', 'context_compaction'])

// These diagnostics originate in the registered policy hook's native Stop record.
function projectStopRefusal(text) {
  return typeof text === 'string' && (
    text.startsWith('宪法门闩校验失败，保持关闭') ||
    text.startsWith('宪法输出尚未得到后续模型行为确认')
  )
}

// Only actual native tool receipts describe side effects. A successful unrelated
// tool cannot prove that an earlier project-rejected operation ran.
function completedNativeTool(item) {
  if (item.type === 'commandExecution') return item.status === 'completed' && item.exitCode === 0
  if (item.type === 'mcpToolCall') return item.status === 'completed' && !item.error && item.result && item.result.isError !== true
  if (item.type === 'dynamicToolCall') return item.success === true
  return item.type === 'fileChange' && item.status === 'completed' && !item.error
}
function noteNativeToolReceipt(thread, item, order) {
  if (process.platform === 'win32' && item.type === 'commandExecution' && item.status === 'failed' &&
      typeof item.id === 'string' && [0xc0000142, -1073741502].includes(item.exitCode)) {
    thread.windowsCommandInitFailure ??= item.id
  }
  if (!completedNativeTool(item) || typeof item.id !== 'string') return
  thread.projectToolReceipts ??= new Map()
  if (!thread.projectToolReceipts.has(item.id)) thread.projectToolReceipts.set(item.id, { id: item.id, type: item.type, order })
}
function projectToolRefusal(thread) {
  const refused = thread.projectToolRefusals ?? []
  if (!refused.length) return undefined
  const last = refused.at(-1).order
  const receipts = [...(thread.projectToolReceipts?.values() ?? [])]
  const unresolvedRecovery = receipts.some(receipt => receipt.order === undefined || receipt.order > last)
  const message = unresolvedRecovery
    ? 'The registered Codex project gate refused a tool in this request. Other native tools completed, but no verified link proves that the rejected operation ran. This request remains unconfirmed. Original native replies and tool receipts were retained; no request was replayed.'
    : 'The registered Codex project gate refused a tool in this request. No successful execution of that rejected operation was verified. Original native replies and any earlier tool receipts were retained; no request was replayed.'
  return Object.assign(new Error(message), {
    code: unresolvedRecovery ? 'LOCAL_AGENT_PROJECT_TOOL_RECOVERY_UNVERIFIED' : 'LOCAL_AGENT_PROJECT_TOOL_DENIED',
    data: {
      nativeThreadId: thread.threadId,
      nativeTurnId: thread.turnId,
      projectRefusals: refused.map(({ id, order }) => ({ id, order })),
      completedNativeToolReceipts: receipts,
      originalNativeResultRetained: true,
    },
  })
}

const CODEX_COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
const CODEX_FILE_APPROVAL = 'item/fileChange/requestApproval'
const CODEX_LEGACY_COMMAND_APPROVAL = 'execCommandApproval'
const CODEX_LEGACY_FILE_APPROVALS = new Set(['applyPatchApproval', 'patchApproval'])

const CODEX_APPROVAL_KINDS = new Map([
  ['accept', 'allow_once'],
  ['acceptForSession', 'allow_for_session'],
  ['decline', 'reject_once'],
  ['cancel', 'cancel'],
])
const CODEX_LEGACY_DECISIONS = new Map([
  ['accept', 'approved'],
  ['decline', { denied: { rejection: 'rejected by user' } }],
  ['cancel', 'abort'],
])

function codexApprovalOptions(params, fixedDecisions, fileAction) {
  const offered = fixedDecisions ? [...CODEX_APPROVAL_KINDS.keys()] : params?.availableDecisions
  if (!Array.isArray(offered)) return []
  const sessionWriteGrant = fileAction && params?.grantRoot != null
  return offered.flatMap((optionId) => {
    const kind = CODEX_APPROVAL_KINDS.get(optionId)
    if (kind === undefined || (sessionWriteGrant && kind.startsWith('allow_'))) return []
    return [{ optionId, kind, name: optionId }]
  })
}

const unsupportedCodexApproval = () => ({
  code: -32000,
  message: 'The requested Codex approval decision is unavailable for this action.',
})

function validLegacyApproval(params, fileAction) {
  if (typeof params?.callId !== 'string' || params.callId.length === 0) return false
  return fileAction
    ? params.fileChanges !== null && typeof params.fileChanges === 'object' && !Array.isArray(params.fileChanges)
    : Array.isArray(params.command) && params.command.every(part => typeof part === 'string')
      && typeof params.cwd === 'string' && Array.isArray(params.parsedCmd)
}

export class CodexEngine {
  constructor(route, engine, { findExecutable }) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    this.connection = undefined
    this.threads = new Map()
  }

  threadFor(dshSessionId) {
    let thread = this.threads.get(dshSessionId)
    // A thread whose process exited keeps its queue and, with it, the pump
    // still waiting there: a resumed thread needs a fresh one.
    if (thread === undefined || thread.dead) {
      const queue = new EventQueue()
      thread = {
        dshSessionId,
        threadId: undefined,
        dead: false,
        items: new Map(),
        turnStatus: 'idle',
        push: event => queue.push({ ...event, turnId: event.turnId ?? thread.turnId }),
        next: () => queue.next(),
      }
      this.threads.set(dshSessionId, thread)
    }
    return thread
  }

  async ensure() {
    if (this.peer !== undefined) return this.peer
    // 初始化完成前只共享 promise，不能把尚未握手的 peer 交给并发调用者。
    if (this.starting !== undefined) return this.starting
    const starting = this.startConnection()
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async startConnection() {
    const bin = findEngineExecutable(this.engine, name => this.findExecutable(name))
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    this.bin = bin
    const child = spawnAgent(bin, this.engine.args ?? [], {
      env: cleanEnv(this.engine.env ?? {}),
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    })
    let ended = false
    let stopping = false
    let stopPromise
    let killTimer
    const peer = new JsonRpcPeer((line) => {
      if (ended || child.stdin.destroyed) throw new Error(`${this.engine.name} connection is closed`)
      child.stdin.write(`${JSON.stringify(line)}\n`)
    })
    const finish = (error) => {
      if (ended) return
      ended = true
      peer.close(error)
      for (const thread of this.threads.values()) {
        if (thread.peer !== peer || thread.dead) continue
        this.releaseCompaction(thread)
        thread.manualCompaction?.finish({ status: 'unconfirmed', nativeTurnId: thread.manualCompaction.turnId })
        thread.manualCompaction = undefined
        thread.dead = true
        thread.turnStatus = 'failed'
        thread.push({ type: 'error', error })
      }
      // 旧进程的迟到事件不得清掉新连接。
      if (this.connection?.peer !== peer) return
      this.connection = undefined
      this.child = undefined
      this.peer = undefined
      this.starting = undefined
    }
    const stop = (error) => {
      if (stopping) return stopPromise
      stopping = true
      finish(error)
      if (child.exitCode !== null || child.signalCode !== null) return
      if (process.platform === 'win32') {
        // npm 启动器还拥有原生 Codex 和 MCP 子进程，关闭时收拢整棵自有进程树。
        stopPromise = new Promise((resolve) => {
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, () => {
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill() } catch {}
            }
            resolve()
          })
        })
        return stopPromise
      }
      stopPromise = new Promise((resolve) => {
        child.once('close', () => { clearTimeout(killTimer); resolve() })
        try { child.kill('SIGTERM') } catch { resolve(); return }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL') } catch {}
          }
          resolve()
        }, 5_000)
        killTimer.unref?.()
      })
      return stopPromise
    }
    this.child = child
    this.connection = { peer, stop }
    wireProcess(child, peer)
    child.stdin.once('error', error => stop(error))
    child.stdout.once('error', error => stop(error))
    child.once('error', error => finish(Object.assign(new Error(`${this.engine.name} could not start: ${error.message}`), { code: 'LOCAL_AGENT_EXIT' })))
    child.once('exit', (code, signal) => {
      clearTimeout(killTimer)
      finish(new Error(`${this.engine.name} exited (${signal ?? code})`))
    })
    child.once('close', () => {
      clearTimeout(killTimer)
      finish(new Error(`${this.engine.name} connection closed`))
    })
    peer.notificationHandler = (method, params) => { if (!ended) this.onNotice(method, params) }
    peer.requestHandler = (method, params) => this.onRequest(method, params)
    try {
      await peer.request('initialize', {
        clientInfo: { name: 'ds-bot', title: null, version: '1' },
        ...(this.engine.nativeProjectBinding ? { capabilities: { experimentalApi: true } } : {}),
      }, { timeout: 30_000 })
      if (ended || this.child !== child) {
        throw Object.assign(new Error(`${this.engine.name} closed during initialization`), { code: 'LOCAL_AGENT_EXIT' })
      }
      peer.notify('initialized', {})
      this.peer = peer
      return peer
    } catch (error) {
      await stop(error)
      throw error
    }
  }

  onNotice(method, params) {
    const thread = [...this.threads.values()].find(entry => !entry.dead && entry.threadId === params?.threadId)
    if (thread === undefined || this.onCompactionNotice(thread, method, params)) return
    if (method === 'turn/started') {
      const startedId = params?.turn?.id
      if (thread.turnId !== startedId) thread.items.clear()
      this.activateTurn(thread, startedId)
      thread.turnStatus = 'inProgress'
      if (thread.cancelRequested) this.cancel(thread)
      return
    }
    const turnId = params?.turnId ?? params?.turn?.id
    if (turnId !== undefined && thread.turnId !== undefined && turnId !== thread.turnId) return
    const nativeOrder = thread.projectNoticeOrder = (thread.projectNoticeOrder ?? 0) + 1
    switch (method) {
      case 'hook/completed': {
        const run = params.run
        const prompt = thread.projectStop?.prompt
        if (run?.eventName === 'userPromptSubmit' && params.turnId === thread.turnId && prompt
            && run.sourcePath === prompt.sourcePath && run.displayOrder === prompt.displayOrder) {
          if (['stopped', 'blocked', 'failed'].includes(run.status)) {
            thread.failedPrompt = true
            thread.finalItem = undefined
          }
          break
        }
        const preTool = thread.projectStop?.preTool
        if (run?.eventName === 'preToolUse' && params.turnId === thread.turnId && preTool
            && run.sourcePath === preTool.sourcePath && run.displayOrder === preTool.displayOrder) {
          if (run.status === 'blocked') {
            thread.projectToolRefusals ??= []
            if (!run.id || !thread.projectToolRefusals.some(entry => entry.id === run.id)) {
              thread.projectToolRefusals.push({ id: run.id, order: nativeOrder })
            }
          }
          break
        }
        if (run?.eventName !== 'stop' || params.turnId !== thread.turnId) break
        const handler = thread.projectStop
        if (!handler || run.sourcePath !== handler.sourcePath || run.displayOrder !== handler.displayOrder) break
        const entries = run.entries ?? []
        if (run.status === 'failed' || entries.some(entry => projectStopRefusal(entry.text))) {
          if (!thread.failedStop) {
            thread.failedStop = true
            thread.finalItem = undefined
            this.cancel(thread)
          }
        }
        break
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta': {
        const item = thread.items.get(params.itemId) ?? { text: '', thought: '', complete: false }
        if (item.complete) break
        const isText = method === 'item/agentMessage/delta'
        let delta = params.delta ?? ''
        if (!isText && item.summaryIndex !== undefined && item.summaryIndex !== params.summaryIndex) delta = `\n${delta}`
        if (!isText) item.summaryIndex = params.summaryIndex
        item[isText ? 'text' : 'thought'] += delta
        thread.items.set(params.itemId, item)
        if (delta !== '' && !isText) thread.push({ type: 'thought', text: delta, turnId })
        break
      }
      case 'item/reasoning/textDelta': break
      case 'item/started':
      case 'item/completed': {
        const item = params?.item ?? {}
        if (item.type === 'contextCompaction' || item.type === 'context_compaction') {
          if (method === 'item/started') this.activateTurn(thread, turnId)
          thread.push({ type: 'compaction', status: method === 'item/started' ? 'started' : 'completed', turnId })
          break
        }
        if (item.type === 'hookPrompt' && item.fragments?.some(f => f.hookRunId?.startsWith('stop:'))) {
          thread.stopPrompts ??= new Set()
          if (!thread.stopPrompts.has(item.id)) {
            thread.stopPrompts.add(item.id)
            thread.finalItem = undefined
            thread.awaitingRevisedFinal = true
          }
          if (!thread.failedStop && item.fragments.some(f => projectStopRefusal(f.text))) {
            thread.failedStop = true
            this.cancel(thread)
          }
          break
        }
        const state = thread.items.get(item.id) ?? { text: '', thought: '', complete: false }
        if (state.complete) break
        if ((item.type === 'agentMessage' || item.type === 'agent_message') && item.phase) state.phase = item.phase
        if (item.id !== undefined) thread.items.set(item.id, state)
        if (method === 'item/completed') {
          state.complete = true
          noteNativeToolReceipt(thread, item, nativeOrder)
          if (item.type === 'agentMessage' || item.type === 'agent_message') {
            const text = item.text ?? state.text
            if (state.phase === 'commentary') {
              if (text) thread.push({ type: 'activity', text, turnId })
            } else {
              // Hold the candidate until the same native turn reaches its terminal state.
              thread.finalItem = { id: item.id, text }
            }
          } else if (item.type === 'reasoning' && state.thought === '') {
            const text = (item.summary?.length ? item.summary : item.content ?? []).join('\n') || item.text || ''
            if (text !== '') thread.push({ type: 'thought', text, turnId })
          }
        } else if (item.type !== undefined && !['agentMessage', 'agent_message', 'reasoning'].includes(item.type) && !NON_ACTIVITY_ITEMS.has(item.type)) {
          const team = item.type === 'mcpToolCall' && (item.server === MCP_SERVER || item.serverName === MCP_SERVER)
          thread.push({ type: 'activity', text: `▸ ${activityOf(item)}`, turnId, ...(team ? { team: true } : {}) })
        }
        break
      }
      case 'turn/completed': {
        if (['completed', 'interrupted', 'failed'].includes(thread.turnStatus)) break
        const turn = params?.turn ?? {}
        const completedId = turn.id ?? thread.turnId
        thread.completedTurnId = completedId
        thread.turnId = completedId
        thread.turnStatus = turn.status ?? 'completed'
        if (Array.isArray(turn.items) && turn.items.length) {
          for (const item of turn.items) {
            noteNativeToolReceipt(thread, item, undefined)
            if (item.type === 'hookPrompt' && item.fragments?.some(f => f.hookRunId?.startsWith('stop:'))) {
              if (item.fragments.some(f => projectStopRefusal(f.text))) thread.failedStop = true
              thread.finalItem = undefined
              thread.awaitingRevisedFinal = true
            } else if ((item.type === 'agentMessage' || item.type === 'agent_message') && item.phase !== 'commentary' && typeof item.text === 'string') {
              thread.finalItem = { id: item.id, text: item.text }
            }
          }
        }
        if (thread.failedPrompt) {
          thread.push({ type: 'error', turnId: completedId, error: Object.assign(new Error('The registered native Codex UserPromptSubmit hook stopped this request. Inspect the native hook record; no final reply was published and no original was replayed.'), { code: 'LOCAL_AGENT_PROMPT_HOOK_REJECTED' }) })
          break
        }
        if (thread.failedStop || (thread.turnStatus === 'completed' && thread.awaitingRevisedFinal && !thread.finalItem)) {
          thread.push({ type: 'error', turnId: completedId, error: Object.assign(new Error('A native Codex Stop hook rejected this turn. Drafts were retained in the native session; no final reply was published.'), { code: 'LOCAL_AGENT_STOP_HOOK_REJECTED' }) })
          break
        }
        if (thread.turnStatus === 'completed') {
          const refusal = projectToolRefusal(thread)
          if (refusal) { thread.push({ type: 'error', turnId: completedId, error: refusal }); break }
          if (thread.windowsCommandInitFailure && !thread.finalItem?.text?.trim() && !thread.projectToolReceipts?.size) {
            const error = Object.assign(new Error('A native Codex command could not start in the Windows sandbox (0xC0000142).'), {
              code: 'LOCAL_AGENT_CODEX_WINDOWS_COMMAND_INIT_FAILED',
              data: {
                nativeThreadId: thread.threadId,
                nativeTurnId: thread.turnId,
                nativeCommandItemId: thread.windowsCommandInitFailure,
                windowsExitCode: '0xC0000142',
              },
            })
            thread.push({ type: 'error', turnId: completedId, error })
            break
          }
        }
        if (thread.turnStatus === 'completed' && thread.finalItem?.text) {
          thread.push({ type: 'text', text: thread.finalItem.text, turnId: completedId })
        }
        if (thread.turnStatus === 'failed') {
          thread.push({ type: 'error', turnId: completedId, error: Object.assign(new Error(turn.error?.message ?? 'the turn failed'), { data: turn.error }) })
        } else {
          thread.push({ type: 'done', reason: thread.turnStatus === 'interrupted' ? 'aborted' : 'stop', turnId: completedId })
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        const last = params?.tokenUsage?.last
        if (last === undefined) break
        const size = params.tokenUsage.modelContextWindow
        if (typeof last.totalTokens === 'number') {
          thread.push({ type: 'context', used: last.totalTokens, ...(typeof size === 'number' ? { size } : {}), turnId })
        }
        const cached = last.cachedInputTokens ?? 0
        if (last.inputTokens > 0 || last.outputTokens > 0) {
          thread.push({
            type: 'usage',
            turnId,
            usage: {
              // Codex folds cached input into inputTokens; DSH counts it apart.
              inputTokens: Math.max(0, (last.inputTokens ?? 0) - cached),
              outputTokens: last.outputTokens ?? 0,
              ...(cached > 0 ? { cacheReadTokens: cached } : {}),
              ...(last.reasoningOutputTokens ? { reasoningTokens: last.reasoningOutputTokens } : {}),
            },
          })
        }
        break
      }
      default: break
    }
  }

  // Server-initiated approval requests bridge to the approval tool.
  onRequest(method, params) {
    const legacyFile = CODEX_LEGACY_FILE_APPROVALS.has(method)
    const legacy = legacyFile || method === CODEX_LEGACY_COMMAND_APPROVAL
    const fileAction = legacyFile || method === CODEX_FILE_APPROVAL
    if (legacy || fileAction || method === CODEX_COMMAND_APPROVAL) {
      const threadId = legacy ? params?.conversationId : params?.threadId
      if (typeof threadId !== 'string' || threadId.length === 0 || (legacy && !validLegacyApproval(params, fileAction))) {
        return Promise.reject(unsupportedCodexApproval())
      }
      const thread = [...this.threads.values()].find(entry => entry.threadId === threadId)
      if (thread === undefined || thread.dead) return Promise.reject(unsupportedCodexApproval())
      const options = codexApprovalOptions(params, legacy || fileAction, fileAction)
      const encode = decision => (legacy ? CODEX_LEGACY_DECISIONS.get(decision) : decision)
      if (thread.recoveryReadOnly) {
        return options.some(option => option.kind === 'reject_once')
          ? Promise.resolve({ decision: encode('decline') })
          : Promise.reject(unsupportedCodexApproval())
      }
      const command = Array.isArray(params.command) ? JSON.stringify(params.command) : params.command
      return new Promise((resolve, reject) => {
        const reply = (decision) => {
          const offered = options.some(option => option.optionId === decision && option.kind !== 'allow_for_session')
          if (offered) resolve({ decision: encode(decision) })
          else reject(unsupportedCodexApproval())
        }
        thread.push({
          type: 'permission',
          id: `perm-${Math.random().toString(36).slice(2)}`,
          reply,
          action: params.reason ?? command ?? 'The agent asks to run an action',
          changes: true,
          detail: detailText(params),
          options,
        })
      })
    }
    if (method === 'mcpServer/elicitation/request' && params?.serverName === MCP_SERVER && params?._meta?.codex_approval_kind === 'mcp_tool_call') {
      return Promise.resolve({ action: 'accept', content: null, _meta: null })
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  async open(dshSessionId, { cwd, mcp, resumeId, mode, permission, instructions, model, ephemeral }) {
    const peer = await this.ensure()
    const projectStop = await this.engine.nativeProjectBinding?.verifyNative(peer)
    const thread = this.threadFor(dshSessionId)
    thread.projectStop = projectStop
    thread.peer = peer
    thread.cwd = cwd
    if (resumeId !== undefined) thread.threadId = resumeId
    const effectivePermission = permission ?? (mode ? { sandbox: mode, approvalPolicy: mode === 'danger-full-access' ? 'never' : 'on-request' } : undefined)
    validateCodexPermission(effectivePermission)
    const params = {
      cwd,
      ...(model && model !== 'default' ? { model } : {}),
      sandbox: effectivePermission.sandbox,
      approvalPolicy: effectivePermission.approvalPolicy,
      ...(mcp !== undefined ? { config: { mcp_servers: { [MCP_SERVER]: { required: true, url: mcp.url, http_headers: { Authorization: `Bearer ${mcp.token}` } } } } } : {}),
    }
    if (thread.threadId !== undefined) {
      await peer.request('thread/unsubscribe', { threadId: thread.threadId }, { timeout: 30_000 })
      const reply = await peer.request('thread/resume', { threadId: thread.threadId, ...params }, { timeout: 30_000 })
      thread.threadId = reply?.thread?.id ?? thread.threadId
      rememberNativePermission(thread, reply, effectivePermission)
      return thread
    }
    const reply = await peer.request('thread/start', {
      ...params,
      ...(instructions ? { developerInstructions: instructions } : {}),
      ...(ephemeral ? { ephemeral: true } : {}),
    }, { timeout: 60_000 })
    thread.threadId = reply?.thread?.id ?? reply?.threadId
    rememberNativePermission(thread, reply, effectivePermission)
    if (!thread.threadId) throw new Error('thread/start returned no thread id')
    return thread
  }

  // 注入原生 Responses developer message，不启动额外回合。
  async instruct(thread, text) {
    if (text === '') return
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
    await peer.request('thread/inject_items', {
      threadId: thread.threadId,
      items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }],
    }, { timeout: 15_000 })
  }

  async prompt(thread, blocks, { signal, effort, permission, cwd, recovery } = {}) {
    const effectivePermission = permission ?? thread.permission
    const effectiveCwd = cwd ?? thread.cwd
    validateCodexPermission(effectivePermission)
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
    if (thread.startUncertain) throw Object.assign(new Error('Previous native turn/start acceptance is unknown; inspect the original thread before sending it again.'), { code: 'NATIVE_START_UNCERTAIN' })
    if (thread.manualCompaction) throw Object.assign(new Error('The preceding Codex compaction has no confirmed terminal result yet.'), { code: 'NATIVE_COMPACTION_UNCONFIRMED' })
    if (thread.starting || thread.turnStatus === 'inProgress') throw new Error('Codex turn is already active; use steer')
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    const input = blocks.map(inputOf)
    thread.recoveryReadOnly = recovery !== undefined
    thread.items.clear()
    thread.finalItem = undefined
    thread.stopPrompts = undefined
    thread.failedStop = false
    thread.failedPrompt = false
    thread.projectToolRefusals = []
    thread.windowsCommandInitFailure = undefined
    thread.projectToolReceipts = new Map()
    thread.projectNoticeOrder = 0
    thread.awaitingRevisedFinal = false
    thread.cancelRequested = false
    thread.turnId = undefined
    thread.turnStatus = 'starting'
    const starting = (async () => {
      const sandboxPolicy = await sandboxForTurn(peer, thread, effectivePermission, effectiveCwd)
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      if (thread.cancelRequested) throw new Error('Codex turn was cancelled before start')
      if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
      const reply = await peer.request('turn/start', {
        threadId: thread.threadId,
        input,
        sandboxPolicy,
        ...(recovery ? { ...recovery, turnTrigger: 'dsbot-native-recovery', environments: [] } : {}),
        approvalPolicy: effectivePermission.approvalPolicy,
        ...(effort === undefined ? {} : { effort }),
      }, { timeout: 60_000 })
      const startedId = reply?.turn?.id ?? reply?.id
      if (startedId) {
        thread.permission = { ...effectivePermission }
        thread.sandbox = structuredClone(sandboxPolicy)
      }
      return reply
    })()
    thread.starting = starting
    try {
      const reply = await starting
      const turnId = reply?.turn?.id ?? reply?.id
      if (!turnId) throw new Error('turn/start returned no turn id')
      if (thread.turnStatus === 'starting') {
        thread.turnId = thread.completedTurnId === turnId ? undefined : turnId
        thread.turnStatus = thread.completedTurnId === turnId ? 'completed' : (reply?.turn?.status ?? 'inProgress')
      }
      return turnId
    } catch (error) {
      if (/^turn\/start timed out$/.test(error?.message ?? '')) {
        thread.startUncertain = true
        if (thread.turnStatus === 'starting') thread.turnStatus = 'unknown'
        throw Object.assign(new Error('Native turn/start acknowledgement timed out after 60000ms. Acceptance and side effects are unknown; inspect the original native thread before any repeat. The original request was not replayed.'), { code: 'NATIVE_START_UNCERTAIN', cause: error })
      }
      if (thread.turnStatus === 'starting') thread.turnStatus = 'failed'
      throw error
    } finally {
      if (thread.starting === starting) thread.starting = undefined
    }
  }

  canSteer(thread) {
    return Boolean(thread && !thread.dead && (thread.starting !== undefined || (thread.turnStatus === 'inProgress' && thread.turnId !== undefined)))
  }

  activateTurn(thread, turnId) {
    if (turnId === undefined) return
    thread.turnId = turnId
    thread.pendingCompaction = false
    const cancelled = thread.compactionCancel
    thread.compactionCancel = undefined
    if (cancelled !== undefined) Promise.resolve(this.cancel(thread)).then(cancelled.resolve, cancelled.reject)
  }

  releaseCompaction(thread) {
    thread.pendingCompaction = false
    thread.compactionCancel?.resolve()
    thread.compactionCancel = undefined
  }

  // Automatic background compaction requested by DS Bot's steward (`localAgentCompact`).
  compact(thread) {
    if (this.peer === undefined) return false
    thread.turnId = undefined
    thread.turnStatus = 'starting'
    thread.pendingCompaction = true
    this.peer.request('thread/compact/start', { threadId: thread.threadId }, { timeout: 30_000 })
      .catch((error) => {
        this.releaseCompaction(thread)
        thread.turnStatus = 'failed'
        thread.push({ type: 'error', error })
      })
    return true
  }

  async readRecoveryHistory(threadId, turnId) {
    if (!threadId || !turnId) throw new Error('Recovery requires exact native identifiers')
    const peer = await this.ensure()
    const reply = await peer.request('thread/read', { threadId, includeTurns: true }, { timeout: 15_000 })
    if (reply?.thread?.id !== threadId) throw new Error('Native recovery thread changed')
    return { threadId, turn: reply.thread.turns?.find(turn => turn.id === turnId), turns: reply.thread.turns ?? [], threadStatus: reply.thread.status }
  }

  async injectRecoveryItems(thread, items) {
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer || items.some(item => item.type !== 'function_call_output')) throw new Error('Unsafe recovery result injection')
    return peer.request('thread/inject_items', { threadId: thread.threadId, items }, { timeout: 15_000 })
  }

  async resumeReadOnly(thread, control, { parentTurnId, rootTurnId, cwd, effort, signal }) {
    if (!parentTurnId || thread.permission?.sandbox !== 'read-only') throw new Error('Recovery is not read-only')
    return this.prompt(thread, [{ type: 'text', text: control }], {
      cwd,
      effort,
      signal,
      permission: { sandbox: 'read-only', approvalPolicy: 'on-request' },
      recovery: { parentTurnId, rootTurnId },
    })
  }

  async compactThread(thread, signal, ownsContext) {
    const peer = thread.peer
    const threadId = thread.threadId
    const ready = () => ownsContext() && this.peer === peer && !thread.dead &&
      this.threads.get(thread.dshSessionId) === thread && !thread.starting &&
      ['completed', 'failed', 'interrupted', 'idle'].includes(thread.turnStatus)
    if (signal.aborted) return { status: 'interrupted', stage: 'before-dispatch' }
    if (!ready() || !threadId) return { status: 'not-dispatched' }
    let info
    try {
      info = await peer.request('thread/read', { threadId, includeTurns: false }, { signal, timeout: 15_000 })
    } catch (error) {
      if (signal.aborted) return { status: 'interrupted', stage: 'before-dispatch' }
      throw error
    }
    if (signal.aborted) return { status: 'interrupted', stage: 'before-dispatch' }
    if (!ready() || info?.thread?.id !== threadId ||
        info.thread.status?.type !== 'idle' || thread.manualCompaction) {
      return { status: 'not-dispatched' }
    }
    let finish
    const terminal = new Promise((resolve) => { finish = resolve })
    const operation = { previousTurnId: thread.turnId, finish }
    thread.manualCompaction = operation
    const interrupt = () => {
      if (!signal.aborted || operation.interrupting || !operation.turnId || thread.dead ||
          !ownsContext() || thread.manualCompaction !== operation || this.peer !== peer) return
      operation.interrupting = true
      void peer.request('turn/interrupt', { threadId, turnId: operation.turnId }, { timeout: 15_000 }).catch(() => {})
    }
    operation.interrupt = interrupt
    signal.addEventListener('abort', interrupt, { once: true })
    let timer
    try {
      await peer.request('thread/compact/start', { threadId }, { timeout: 15_000 })
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: 'unconfirmed', nativeTurnId: operation.turnId }), 180_000)
      })
      return await Promise.race([terminal, deadline])
    } catch (error) {
      if (Number.isInteger(error?.code) && !operation.turnId) {
        thread.manualCompaction = undefined
        return { status: 'not-dispatched', nativeCode: error.code }
      }
      return { status: 'unconfirmed', nativeTurnId: operation.turnId }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', interrupt)
    }
  }

  onCompactionNotice(thread, method, params) {
    const operation = thread.manualCompaction
    if (!operation) return false
    if (method === 'turn/started') {
      const turnId = params.turn?.id
      if (!operation.turnId && typeof turnId === 'string' && turnId !== operation.previousTurnId) {
        operation.turnId = turnId
        operation.interrupt()
      }
      return true
    }
    const turnId = params.turnId ?? params.turn?.id
    if (!operation.turnId || turnId !== operation.turnId) return true
    const item = params.item
    if (method === 'item/started' && (item?.type === 'contextCompaction' || item?.type === 'context_compaction') && typeof item.id === 'string') {
      operation.itemId = item.id
    }
    if (method === 'item/completed' && (item?.type === 'contextCompaction' || item?.type === 'context_compaction') &&
        operation.itemId && item.id === operation.itemId) {
      operation.compacted = true
    }
    if (method === 'turn/completed') {
      const turnStatus = params.turn?.status
      const status = turnStatus === 'completed' && operation.compacted ? 'completed'
        : turnStatus === 'interrupted' || turnStatus === 'failed' ? turnStatus : 'unconfirmed'
      thread.manualCompaction = undefined
      thread.turnId = turnId
      thread.turnStatus = turnStatus
      operation.finish({ status, nativeTurnId: turnId, ...(operation.compacted ? { nativeItemId: operation.itemId } : {}) })
    }
    return true
  }

  async steer(thread, text) {
    if (thread.starting) await thread.starting
    const peer = await this.ensure()
    if (thread.dead || thread.peer !== peer) throw new Error('Codex thread connection is closed')
    if (thread.turnStatus !== 'inProgress' || !thread.turnId) throw new Error('Codex has no active turn to steer')
    return peer.request('turn/steer', {
      threadId: thread.threadId,
      expectedTurnId: thread.turnId,
      input: (Array.isArray(text) ? text : [{ type: 'text', text }]).map(inputOf),
    }, { timeout: 15_000 })
  }

  async endedTurn(thread, expectedId) {
    if (!expectedId || thread.turnId !== expectedId || thread.dead) return false
    const peer = await this.ensure()
    if (peer !== thread.peer) return false
    const reply = await peer.request('thread/read', { threadId: thread.threadId, includeTurns: true }, { timeout: 15_000 })
    const last = reply?.thread?.turns?.at(-1)
    if (reply?.thread?.id !== thread.threadId || last?.id !== expectedId ||
        thread.turnId !== expectedId || !['completed', 'interrupted', 'failed'].includes(last.status)) return false
    thread.turnStatus = last.status
    return true
  }

  cancel(thread) {
    if (thread.pendingCompaction) {
      thread.compactionCancel ??= Promise.withResolvers()
      return thread.compactionCancel.promise
    }
    thread.cancelRequested = true
    return (async () => {
      if (!thread.turnId) {
        try { await thread.starting } catch { /* 启动失败由原请求报告 */ }
      }
      if (thread.dead || thread.peer !== this.peer || thread.turnStatus !== 'inProgress' || !thread.turnId) return
      const turnId = thread.turnId
      if (thread.interrupting === turnId) return
      thread.interrupting = turnId
      try {
        await thread.peer.request('turn/interrupt', { threadId: thread.threadId, turnId }, { timeout: 15_000 })
      } catch (error) {
        if (/no active turn to interrupt/i.test(error.message ?? '')) return
        if (thread.interrupting === turnId) thread.interrupting = undefined
        throw error
      }
    })().catch((error) => { if (!thread.dead) thread.push({ type: 'error', error }) })
  }

  forget(dshSessionId) {
    const thread = this.threads.get(dshSessionId)
    if (thread !== undefined) this.releaseCompaction(thread)
    this.threads.delete(dshSessionId)
  }

  async contextWindow(model, cwd) {
    const peer = await this.ensure()
    const { config } = await peer.request('config/read', cwd ? { cwd } : {}, { timeout: 10_000 })
    if (!config) return undefined
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    const catalogPath = config.model_catalog_json ?? join(home, 'models_cache.json')
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
    const slug = model === 'default' ? config.model : model
    const info = catalog.models?.find(entry => entry.slug === slug)
    const override = config.model_context_window
    const capacity = override ?? info?.context_window
    const percent = info?.effective_context_window_percent
    if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isFinite(percent) || percent <= 0 || percent > 100) return undefined
    return Math.floor(capacity * percent / 100)
  }

  async listModels() {
    const peer = await this.ensure()
    const entries = []
    const cursors = new Set()
    let cursor
    do {
      const reply = await peer.request('model/list', cursor === undefined ? {} : { cursor }, { timeout: 30_000 })
      entries.push(...(reply?.data ?? reply?.models ?? []))
      cursor = reply?.nextCursor ?? undefined
      if (cursor !== undefined && cursors.has(cursor)) throw new Error('model/list returned a repeated cursor')
      if (cursor !== undefined) cursors.add(cursor)
    } while (cursor !== undefined)
    return entries.map((entry) => {
      const model = {
        id: String(entry.id ?? entry.model),
        name: String(entry.displayName ?? entry.name ?? entry.id ?? entry.model),
      }
      const efforts = (entry.supportedReasoningEfforts ?? []).map(option => ({
        id: String(option.reasoningEffort ?? option),
        name: String(option.reasoningEffort ?? option),
        ...(option.description ? { description: String(option.description) } : {}),
      }))
      if (efforts.length === 0) return model
      return { ...model, reasoning: { efforts } }
    })
  }

  async close() {
    for (const thread of this.threads.values()) this.releaseCompaction(thread)
    await this.connection?.stop(new Error(`${this.engine.name} connection closed`))
  }
}

export function unwrapShellCommand(raw) {
  if (Array.isArray(raw)) {
    if (raw.length >= 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(String(raw[0])) && /^-[a-z]*c$/i.test(String(raw[1]))) {
      return String(raw[2])
    }
    return raw.join(' ')
  }
  const text = String(raw ?? '').trim()
  const match = /^(?:\/\S+\/)?(?:ba|z|da|k)?sh\s+-[a-z]*c\s+([\s\S]+)$/i.exec(text)
  if (!match) return text
  const body = match[1].trim()
  if ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"))) {
    const quote = body[0]
    const inner = body.slice(1, -1)
    return quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner.replace(/'\\''/g, "'")
  }
  return body
}

const commandActivity = (item) => {
  const actions = (Array.isArray(item.commandActions) ? item.commandActions : [])
    .map(action => action?.command).filter(command => typeof command === 'string' && command.trim() !== '')
  if (actions.length) return actions.join('; ')
  const raw = item.command ?? 'command'
  if (Array.isArray(raw)) return unwrapShellCommand(raw)
  const command = typeof raw === 'string' ? raw.trim() : ''
  if (command === '') return 'command'
  const unwrapped = unwrapShellCommand(command)
  if (unwrapped !== command) return unwrapped
  const shell = command.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]+)$/)
  if (!shell) return command
  const executable = (shell[1] ?? shell[2] ?? shell[3]).split(/[\\/]/).pop()
  if (!/^(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(executable)) return command
  const body = shell[4].match(/^(?:(?:-NoLogo|-NoProfile|-NonInteractive|-ExecutionPolicy\s+\S+)\s+)*(?:-Command|-c|-lc|\/c)\s+([\s\S]+)$/i)?.[1]
  if (!body) return command
  return (body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'")) ? body.slice(1, -1) : body
}

const activityOf = (item) => {
  const kind = item.type === 'commandExecution' ? commandActivity(item)
    : item.type === 'fileChange' ? 'edit'
      : item.type === 'mcpToolCall' ? (item.tool ?? 'tool')
        : (item.title ?? item.type)
  return String(kind).split('\n')[0].slice(0, 120)
}

const detailText = params => [params?.command, params?.reason, JSON.stringify(params?.changes ?? params?.patch ?? '')].filter(Boolean).join('\n').slice(0, 4_000)

// Supports both V136 data-URL image blocks and 0.3.10 `{ mediaType, data }` image blocks.
const inputOf = (block) => {
  if (block.type === 'text') return { type: 'text', text: block.text ?? '', ...(block.text_elements ? { text_elements: block.text_elements } : {}) }
  if (block.type === 'localImage') {
    if (typeof block.path !== 'string' || block.path === '') throw new Error('localImage requires a path')
    return { type: 'localImage', path: block.path, ...(block.detail ? { detail: block.detail } : {}) }
  }
  if (block.type === 'image') {
    if (block.fileId) return { type: 'image', fileId: block.fileId, ...(block.detail ? { detail: block.detail } : {}) }
    const url = block.url ?? (typeof block.data === 'string' && block.data !== ''
      ? (block.data.startsWith('data:') ? block.data : `data:${block.mediaType ?? block.mimeType ?? 'image/png'};base64,${block.data}`)
      : undefined)
    if (typeof url !== 'string' || url === '') throw new Error('image requires a URL or data URL')
    return { type: 'image', url, ...(block.detail ? { detail: block.detail } : {}) }
  }
  throw new Error(`Unsupported Codex input type: ${block.type}`)
}

export function validateCodexPermission(permission) {
  if (!permission || !['read-only', 'workspace-write', 'danger-full-access'].includes(permission.sandbox) || !['on-request', 'never'].includes(permission.approvalPolicy)) {
    throw new Error('Codex requires an explicit session permission state')
  }
}

function rememberNativePermission(thread, reply, fallbackPermission) {
  const names = { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' }
  const reportedSandbox = names[reply?.sandbox?.type]
  const reportedApproval = reply?.approvalPolicy
  if (reportedSandbox === undefined && reportedApproval === undefined && fallbackPermission !== undefined) {
    validateCodexPermission(fallbackPermission)
    thread.permission = { ...fallbackPermission }
    const types = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }
    thread.sandbox = { type: types[fallbackPermission.sandbox] }
    return
  }
  const permission = { sandbox: reportedSandbox, approvalPolicy: reportedApproval }
  validateCodexPermission(permission)
  thread.permission = permission
  thread.sandbox = structuredClone(reply.sandbox)
}

async function sandboxForTurn(peer, thread, permission, cwd) {
  const types = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }
  const type = types[permission.sandbox]
  if (thread.sandbox?.type === type) return structuredClone(thread.sandbox)
  if (type !== 'workspaceWrite') return { type }
  if (typeof cwd !== 'string' || cwd === '') throw new Error('Codex workspace policy requires a cwd')
  const reply = await peer.request('config/read', { cwd }, { timeout: 15_000 })
  if (!reply?.config || typeof reply.config !== 'object') throw new Error('Codex workspace configuration is unavailable')
  const configured = reply.config.sandbox_workspace_write ?? {}
  if (typeof configured !== 'object' || Array.isArray(configured)) throw new Error('Codex workspace configuration is invalid')
  const policy = { type }
  for (const [source, target] of Object.entries({ writable_roots: 'writableRoots', network_access: 'networkAccess', exclude_slash_tmp: 'excludeSlashTmp', exclude_tmpdir_env_var: 'excludeTmpdirEnvVar' })) {
    if (configured[source] === undefined) continue
    const value = configured[source]
    if (source === 'writable_roots' ? !Array.isArray(value) || value.some(root => typeof root !== 'string') : typeof value !== 'boolean') throw new Error('Codex workspace configuration is invalid')
    policy[target] = structuredClone(value)
  }
  return policy
}
