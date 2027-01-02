// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Local agents: ordinary Bots whose model route is a local agent CLI (Devin
// CLI, Claude Code, Codex, ACP agents). install() scans for the CLIs, registers
// one DSH LLM adapter for the routes it found, keeps the custom agents and the
// Session→CLI-session map in state, and serves the Settings page.
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { approvalSummary } from '../approvals.js'
import { classify, levelAllows, DRIVER_REFUSED, PROVIDERS } from '../computer/catalog.js'
import { serviceOf } from '../services.js'
import { splitRef } from '../text.js'
import { absoluteLinks } from '../links.js'
import { writesToolCall, stripWrittenCalls } from '../turns.js'
import { output } from '../tools.js'
import { NATIVE_SIDE_RECOVERY } from '../native-aside.js'
import { LocalAgentAdapter } from './adapter.js'
import { AcpEngine, nativeHarnessRoot } from './acp.js'
import { AntigravityEngine, antigravityEnv } from './antigravity.js'
import { AgyAccountManager, runAgyCliLogin } from './agy-accounts.js'
import { CodexEngine, checkCodexSignIn, createCodexLoginWatch } from './codex.js'
import { ClaudeEngine } from './claude.js'
import { ENGINES, customRoute, engineOf as engineOfRoute, isLocalAgentRoute, signInFor, validateCustom } from './engines.js'
import { isValidContextWindow, parseContextWindow } from '../../shared/context-window.js'
import { clearDesktopContextWindowCache, readDesktopContextWindow } from './desktop-context-window.js'
import { cleanEnv, findEngineExecutable, findExecutable, probeSignIn, probeVersion, refreshSearchDirs } from './discover.js'
import { installNativePeerFinality } from './peer-finality.js'
import { installNativePeerCancellation } from './peer-cancellation.js'
import { installManagedMiniMaxQA, miniMaxReadbackFor, ordinaryMiniMaxSettings, revokeMiniMaxQuestionReadback } from './native-terminal-review.js'

const SIGNED_IN_TTL_MS = 60_000
const MAIL_TOOL_NAMES = new Set(['mail_search', 'mail_read', 'mail_draft', 'mail_send', 'mail_update'])
const MAIL_WRITE_TOOL_NAMES = new Set(['mail_draft', 'mail_send', 'mail_update'])
// Antigravity CLI v1.5.18+ 同时存在工具数量阈值与全会话工具 Schema 总字节预算上限（超预算时按单个工具 Schema 字节数从大到小剔除最大工具，导致体积第 1 的 message_bot 与第 2 的 show_view 首当其冲被剔除）；
// 配合 mcp.js 紧凑化与 19 KB / 34 KB 字节守卫，放宽槽位上限至 56/64（内置 12 个 browser_* + computer_handoff 全量入席），并按核心发信/排程/浏览器优先级排序确保 message_bot 等核心工具 100% Eager 暴露。
const MAX_ANTIGRAVITY_MCP_TOOLS = 56
const MAX_ANTIGRAVITY_WITH_CAPS_MCP_TOOLS = 64
const MAIN_BOT_ONLY_TOOLS = new Set(['create_bot', 'create_group', 'delete_group', 'delete_capability', 'request_connector'])
const ROOM_ADMIN_ONLY_TOOLS = new Set(['update_group', 'group_goal'])
const PRIORITY_TEAM_TOOLS = [
  'list_bots', 'message_bot', 'task_board', 'post_to_group', 'report_to_user',
  'read_own_chat', 'read_bot_chats', 'read_group_chat', 'get_peer_reply_intent',
  'schedule_list', 'schedule_view', 'schedule_create', 'schedule_edit',
  'bot_recall', 'bot_remember', 'bot_forget',
  'ask_user', 'show_view', 'skill',
  'task_start', 'task_send', 'task_stop', 'task_list', 'task_read',
  'image_attachments', 'attach_peer_reply_images', 'working_directory',
  'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_select', 'browser_press',
  'browser_tabs', 'browser_back', 'browser_screenshot', 'browser_handoff', 'browser_resume', 'browser_upload',
  'computer_handoff',
  'update_bot', 'update_group', 'stop_bot', 'create_bot', 'create_group', 'delete_group',
]
const PRIORITY_TOOL_RANK = new Map(PRIORITY_TEAM_TOOLS.map((name, idx) => [name, idx]))

// The preset a Session runs on: its group's, else its Bot's, else DSH's default — the one
// a Bot without a preset of its own is shown with (permissions.js keeps it applied to the
// Session). A hard-coded workspace-write made a local agent open in a stricter mode than
// the setting the user saw, so its tool calls went through the CLI's permission prompt
// instead of the mode they asked for (#1539).
export function presetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf((rt.activeRoomOf?.(sessionId) ?? rt.groupOwners.get(sessionId))?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)
  return room?.permission ?? bot?.permission ?? rt.permissionCatalog?.()?.defaultPreset ?? 'workspace-write'
}

const spawnEngine = (kind, route, spec, miniMaxReadback, isolateUnifiedLogin) => (kind === 'acp'
  ? new (spec.nativeAntigravity === true ? AntigravityEngine : AcpEngine)(route, spec, {
      findExecutable,
      miniMaxReadback,
      ...(spec.nativeAntigravity === true ? { isolateUnifiedLogin } : {}),
    })
  : kind === 'codex'
    ? new CodexEngine(route, spec, { findExecutable })
    : new ClaudeEngine(route, spec, { findExecutable }))

function safeHarnessRoot() {
  try { return nativeHarnessRoot() } catch { return undefined }
}

function loadOrCreateMcpSecret(home) {
  if (typeof home !== 'string' || home === '') return randomBytes(32).toString('hex')
  const secretPath = join(home, 'mcp-pipe-secret.key')
  try {
    if (existsSync(secretPath)) {
      const existing = readFileSync(secretPath, 'utf8').trim()
      if (/^[0-9a-f]{64}$/i.test(existing)) return existing.toLowerCase()
    }
    mkdirSync(home, { recursive: true })
    const generated = randomBytes(32).toString('hex')
    writeFileSync(secretPath, `${generated}\n`, { mode: 0o600 })
    try { chmodSync(secretPath, 0o600) } catch {}
    return generated
  } catch {
    return randomBytes(32).toString('hex')
  }
}

const DELIVERED_QUEUE_TTL_MS = 24 * 3_600_000
const DELIVERED_QUEUE_MAX = 160

export function pruneDeliveredQueueSessions(sessions, { now = Date.now(), isActiveKey } = {}) {
  if (!sessions || typeof sessions !== 'object') return 0
  const delivered = []
  let removed = 0
  for (const [key, rec] of Object.entries(sessions)) {
    if (!key.includes(':queue:')) continue
    if (key.includes(':queue:peer-receipts-') || key.includes(':queue:peer-requests-') || key.includes(':queue:unified-brain-')) continue
    if (isActiveKey?.(key)) continue
    if (!rec || typeof rec !== 'object') continue
    if (rec.startUncertain === true) continue
    if (Object.keys(rec.nativeOutbox ?? {}).length > 0) continue
    const cp = rec.nativeCheckpoint
    if (cp?.state !== 'delivered') continue
    const stamp = Number(cp.deliveredAt ?? cp.at ?? cp.updatedAt ?? 0)
    if (stamp > 0 && now - stamp > DELIVERED_QUEUE_TTL_MS) {
      delete sessions[key]
      removed += 1
      continue
    }
    delivered.push([key, stamp])
  }
  if (delivered.length > DELIVERED_QUEUE_MAX) {
    delivered.sort((a, b) => a[1] - b[1])
    const overflow = delivered.length - DELIVERED_QUEUE_MAX
    for (let i = 0; i < overflow; i += 1) {
      delete sessions[delivered[i][0]]
      removed += 1
    }
  }
  return removed
}

// 仅在显式请求时逐条读取当前安装的目录。预热和菜单共用同一在途探测。
export async function prefetchLocalModels(routes, probe, stopped) {
  const results = []
  for (const route of new Set(routes)) {
    if (stopped()) break
    try {
      const { models, warning } = await probe(route)
      results.push({ route, status: warning ? 'failed' : models.length ? 'ready' : 'empty', models })
    } catch {
      results.push({ route, status: 'failed', models: [] })
    }
  }
  return results
}

// 统计属于本机当前注册项。仅记录执行器明确返回的类别，配置替换、席位变更后旧回执失效。
export function createCommandChecks(rt, entries) {
  const results = new WeakMap()
  function scope(route, spec, sessionId) {
    if (!spec || !sessionId) return
    const agent = spec.custom ? entries().find(item => customRoute(item.id) === route) : undefined
    const owner = rt.selfOf?.(sessionId)
    const current = () => {
      const bot = owner && rt.botOf?.(owner)
      return !!bot && rt.selfOf(sessionId) === owner && !rt.isPrivate?.(owner) && !rt.isIsolatedForUnify?.(bot) &&
        !bot.private && !bot.isPrivate && (!spec.custom || entries().includes(agent))
    }
    if (spec.custom && (!agent || agent.command !== spec.command || JSON.stringify(agent.args ?? []) !== JSON.stringify(spec.args ?? []))) return
    if (current()) return { agent, current }
  }
  function bindFailure(route, spec, sessionId) {
    if (spec?.kind !== 'acp' || spec.nativeAntigravity || (!spec.custom && engineOfRoute(route)?.kind !== 'acp') ||
        typeof rt.isPrivate !== 'function' || typeof rt.noteFailure !== 'function') return
    const binding = scope(route, spec, sessionId)
    if (!binding) return
    return code => {
      if (!['ACP_COMMAND_NONZERO','ACP_COMMAND_LAUNCH_FAILED','ACP_TOOL_FAILED'].includes(code) || !binding.current()) return
      rt.noteFailure({ source: 'turn', level: 'error', sessionId, code, text: code })
    }
  }
  function bind(route, spec, sessionId) {
    if (!spec?.custom) return
    const binding = scope(route, spec, sessionId)
    if (!binding) return
    const { agent, current } = binding
    return kind => {
      if (!['core','nonzero','ok'].includes(kind) || !current()) return
      const previous = results.get(agent)
      results.set(agent, { last:kind, coreFailures:(previous?.coreFailures ?? 0) + Number(kind === 'core') })
    }
  }
  return { bind, bindFailure, read(agent, localSettings) {
    const receipt = localSettings === true && results.get(agent)
    return receipt ? { ...receipt } : undefined
  } }
}

export function install(rt) {
  const { ctx, state } = rt
  const root = safeHarnessRoot()
  const miniMaxSettings = ordinaryMiniMaxSettings(rt, root)
  try {
    const removeMiniMaxReader = root ? installManagedMiniMaxQA(rt, root) : undefined
    if (removeMiniMaxReader) ctx.effect(() => removeMiniMaxReader)
  } catch { /* no scoped installation */ }

  const hostHome = rt.home ?? (root ? join(root, 'data', 'bot') : undefined)
  let bootstrapStateCache
  let bootstrapSettled = false
  function peekDiskBootstrapState() {
    if (bootstrapSettled) return null
    if (bootstrapStateCache !== undefined) return bootstrapStateCache
    if (typeof hostHome !== 'string' || hostHome === '') return (bootstrapStateCache = null)
    try {
      const diskPath = join(hostHome, 'state.json')
      if (!existsSync(diskPath)) return (bootstrapStateCache = null)
      const parsed = JSON.parse(readFileSync(diskPath, 'utf8'))
      bootstrapStateCache = parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      bootstrapStateCache = null
    }
    return bootstrapStateCache
  }

  // state.localAgents is replaced by the state load after install; read it
  // each time instead of holding the pre-load object.
  const store = () => {
    const live = state.localAgents ??= { custom: [], sessions: {} }
    live.custom ??= []
    live.sessions ??= {}
    return live
  }

  const customAgents = () => {
    const liveCustom = store().custom
    if (liveCustom.length > 0 || bootstrapSettled) return liveCustom
    const diskCustom = peekDiskBootstrapState()?.localAgents?.custom
    return Array.isArray(diskCustom) ? diskCustom : liveCustom
  }
  const commandChecks = createCommandChecks(rt, customAgents)
  const customRouteId = () => customAgents().map(agent => customRoute(agent.id))
  const allRoutes = () => [...Object.keys(ENGINES), ...customRouteId()]

  // Only CLIs found on this machine get a route; the scan result feeds the page.
  const found = new Map()
  let disposed = false
  async function scan() {
    await refreshSearchDirs()
    if (disposed) return []
    for (const route of Object.keys(ENGINES)) {
      const spec = ENGINES[route]
      const path = findEngineExecutable(spec, findExecutable)
      if (path === undefined) found.delete(route)
      else if (found.get(route)?.path !== path) found.set(route, { route, name: spec.name, path, version: undefined, signIn: signInFor(spec, path) })
    }
    applyRoutes()
    return [...found.values()]
  }
  async function probeVersions() {
    await Promise.all([...found.values()].map(async (entry) => {
      if (entry.version !== undefined) return
      const spec = ENGINES[entry.route]
      const result = await probeVersion(entry.path, spec.version ?? ['--version'], cleanEnv(spec.env ?? {})).catch(() => undefined)
      entry.version = result?.version
    }))
  }
  // Asked only when the list of CLIs is about to show, never at start or for a menu.
  async function probeSignIns() {
    await Promise.all([...found.values()].map(async (entry) => {
      if (entry.signedIn !== undefined && Date.now() - entry.signedInAt < SIGNED_IN_TTL_MS) return
      entry.signedIn = await probeSignIn(entry.path, ENGINES[entry.route].signedIn)
      entry.signedInAt = Date.now()
    }))
  }
  // A signed-out CLI or a slow one never holds back the list for long: each check is bounded.
  async function freshList(showAccounts) {
    await Promise.all([
      probeVersions(),
      probeSignIns(),
      agyAccounts.syncFromSystem({ notify: true }).catch(() => undefined),
    ])
    const accounts = showAccounts ? await agyAccounts.settingsView() : undefined
    return { available: supported(), detected: detected(accounts), custom: customView(showAccounts) }
  }

  let adapter
  // 不监听凭据内容。仅有未解除的旧登录阻塞时才调用本地登录状态命令。
  const codexLogin = createCodexLoginWatch(rt)
  let loginCheck, loginTimer, rejectedRevision, after = 0
  const checkLogin = () => {
    if (disposed || process.env.DS_BOT_CHECK || process.env.DS_BOT_NO_SYSTEM_ACCOUNTS === '1' || process.env.NODE_TEST_CONTEXT) return
    const entry = found.get('local-codex-cli')
    if (!entry || loginCheck || Date.now() < after) return loginCheck
    loginCheck = checkCodexSignIn(rt, {
      staleLogin:codexLogin.staleLogin,
      active:() => !disposed && entry === found.get(entry.route) && !globalThis[Symbol.for('ds-bot.quiet-exit.v1')],
      probe:async revision => {
        if (revision === rejectedRevision) return false
        const signedIn = await probeSignIn(entry.path, ENGINES[entry.route].signedIn)
        if (signedIn === false) rejectedRevision = revision
        if (signedIn == null) after = Date.now() + 120_000
        if (!disposed && signedIn === true) {
          entry.signedIn = true
          entry.signedInAt = Date.now()
        }
        return signedIn
      },
    }).catch(() => rt.warn?.('ds-bot: Codex sign-in check unavailable')).finally(() => { loginCheck = undefined })
    return loginCheck
  }
  let lastQueuePruneAt = 0
  const mcpSecret = loadOrCreateMcpSecret(hostHome)
  const agyAccounts = new AgyAccountManager({
    // Windows 凭据管理器按登录用户共享。临时 HOME 无法隔离系统账号，测试进程必须显式禁用。
    backend: process.env.NODE_TEST_CONTEXT || process.env.DS_BOT_NO_SYSTEM_ACCOUNTS === '1' ? null : undefined,
    // v18.45.53: the account follows only the Settings choice and quota failover, never Antigravity Desktop.
    followDesktop: false,
    loginRunner: () => {
      const agySpec = engineOfRoute('local-antigravity', customAgents())
      const bin = agySpec ? findEngineExecutable(agySpec, name => findExecutable(name)) : undefined
      const cwd = mkdtempSync(join(tmpdir(), 'dsb-agy-login-'))
      return runAgyCliLogin({ bin, cwd, env: antigravityEnv({ ...agySpec?.env, AGY_UNIFIED_LOGIN: '0' }) })
        .finally(() => { try { rmSync(cwd, { recursive: true, force: true }) } catch {} })
    },
    // v18.45.49: onAgyAccountChanged already marks busy native Antigravity workers with
    // closeAfterTurnForAccountSwap=true so in-flight turns finish on their in-memory token.
    // Blocking desktop account follow until every seat is idle stalled the entire team behind
    // one long-running seat and forced new turns onto an expired legacy slot.
    canFollow: () => Boolean(adapter && !disposed && !globalThis[Symbol.for('ds-bot.quiet-exit.v1')]),
    home: hostHome,
    onError: (op, error) => {
      rt.warn?.('ds-bot: agy account vault %s failed: %s', op, String(error?.message ?? error).slice(0, 200))
    },
    onAccountChanged: async (info) => {
      if (disposed) return
      const agyFound = found.get('local-antigravity')
      if (agyFound) {
        agyFound.signedIn = true
        agyFound.signedInAt = Date.now()
      }
      await adapter?.onAgyAccountChanged?.(info?.accountId)
      void rt.catalog?.({ fresh: true }).catch(() => {})
      const swapReason = String(info?.reason ?? '')
      rt.unblockBots?.({
        localAgentRoute: 'local-antigravity',
        autoResume: ['manual-switch', 'external-login', 'desktop-login'].includes(swapReason) || swapReason.startsWith('auto-failover:'),
      })
    },
  })
  agyAccounts.startWatching()
  ctx?.effect?.(() => {
    const timer = setTimeout(() => {
      void Promise.resolve(rt.load?.()).then(() => {
        if (disposed) return
        const pruned = pruneDeliveredQueueSessions(store().sessions, {
          isActiveKey: key => adapter?.live?.has(key) === true,
        })
        if (pruned > 0) void rt.save().catch(() => {})
      }).catch(() => {})
    }, 5_000)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'ds-bot: prune delivered queue sessions')

  adapter = new LocalAgentAdapter({
    rt,
    trackCodexAttempt:codexLogin.attempt,
    mcpSecret,
    customAgents,
    commandCheck: commandChecks.bind,
    acpFailure: commandChecks.bindFailure,
    findExecutable,
    agyAccountId: () => agyAccounts.cachedAccountId(),
    agyLoginInProgress: () => agyAccounts.isLoginInProgress(),
    ensureAgyAccountId: () => agyAccounts.ensureCurrentAccountId(),
    failoverAgyAccount: (failedId, reasonCode, detail) => agyAccounts.failoverFromAccount(failedId, reasonCode, detail),
    spawnEngine: (kind, route, spec) => spawnEngine(
      kind,
      route,
      spec,
      spec.nativeMiniMax === true ? miniMaxReadbackFor(rt, route) : undefined,
      spec.nativeAntigravity === true
        ? () => agyAccounts.supported() && Boolean(agyAccounts.cachedAccountId())
          && (typeof agyAccounts.shouldIsolateUnifiedLogin !== 'function' || agyAccounts.shouldIsolateUnifiedLogin())
        : undefined,
    ),
    usedModels: route => usedRefs().map(ref => splitRef(ref)).filter(used => used?.provider === route).map(used => used.model),
    record: sessionId => store().sessions[sessionId],
    flushRecords: () => rt.save(),
    hasQueuedInput: (sessionId, context) => hasQueuedNativeInput(ctx.get?.('agents')?.get(sessionId)?.inbox, context),
    saveRecord: (sessionId, record) => {
      const sessions = store().sessions
      sessions[sessionId] = record
      const now = Date.now()
      if (now - lastQueuePruneAt > 10 * 60_000) {
        lastQueuePruneAt = now
        pruneDeliveredQueueSessions(sessions, {
          now,
          isActiveKey: key => key === sessionId || adapter?.live?.has(key) === true,
        })
      }
      void rt.save().catch(() => {})
    },
    recordUsage: entry => rt.recordUsage?.(entry),
    patchRecord: (sessionId, patch) => {
      const record = store().sessions[sessionId]
      if (record !== undefined) Object.assign(record, patch)
    },
    codexPermissionFor: sessionId => codexPermissionFor(ctx, rt, sessionId),
    agyQuestionPolicy: sessionId => codexPermissionFor(ctx, rt, sessionId),
    cursorOwnerFor: sessionId => (rt.isBotSession(sessionId) ? rt.selfOf(sessionId) : undefined),
    cursorPresetFor: sessionId => cursorPresetFor(ctx, rt, sessionId),
    cursorPresetReader: (sessionId, aside) => cursorPresetReader(ctx, sessionId, aside),
    presetFor: sessionId => presetOf(rt, sessionId),
    cwdFor: async (sessionId) => {
      try {
        const agent = await rt.resolveAgent(sessionId)
        return agent.session.header?.cwd ?? rt.workDirOf?.({ botId: rt.selfOf(sessionId), roomId: (rt.activeRoomOf?.(sessionId) ?? rt.groupOwners.get(sessionId))?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId }) ?? rt.teamFolder?.() ?? tmpdir()
      } catch {
        return rt.teamFolder?.() ?? tmpdir()
      }
    },
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: (options) => {
      // Codex 使用宿主要求的只读文件工具；复用已按会话权限筛选的原工具。
      const names = new Set([...rt.teamTools.map(def => def.name), 'approve_agent_action'])
      if (ENGINES[options.provider]?.kind === 'codex') {
        for (const name of ['skill', 'read', 'glob', 'grep']) names.add(name)
      }
      // 调度工具沿用宿主的会话作用域与归属校验，所有原生本地后端使用同一目录。
      if (isLocalAgentRoute(options.provider)) {
        names.add('skill')
        for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']) names.add(name)
      }
      // 只桥接当前会话已获授权的连接器工具；不把凭据加入 CLI 环境。
      const botId = rt.selfOf(options.sessionId)
      const bot = botId === undefined ? undefined : rt.botOf(botId)
      const hasConnectorScope = bot != null && typeof rt.connectorOffFor === 'function'
      const deniedPrefixes = hasConnectorScope ? rt.connectorOffFor(botId) ?? [] : undefined
      const capabilityMcpNames = bot != null
        ? rt.capabilityMcpNamesForSession?.(options.sessionId) ?? new Set()
        : new Set()
      const mcpServerId = (name) => {
        if (!name.startsWith('mcp__')) return undefined
        const boundary = name.indexOf('__', 5)
        if (boundary <= 5) return undefined
        const id = name.slice(5, boundary)
        return id.length <= 32 && /^[A-Za-z0-9_-]+$/.test(id) ? id : undefined
      }
      const connectorReady = (id) => {
        if (!hasConnectorScope) return false
        const mount = rt.connectorsInternals?.mounts?.get(id)
        const status = rt.connectorsInternals?.statuses?.get(id)
        return mount?.fiber !== undefined && status === undefined
      }
      const spec = engineOfRoute(options.provider, customAgents())
      const nativeAntigravity = spec?.nativeAntigravity === true
      const isRoomCoordinator = rt.roomOf?.(options.sessionId) !== undefined
      const isMainBot = botId !== undefined && rt.isMain?.(botId) === true
      const isAnyRoomAdmin = botId !== undefined && Object.values(state.rooms ?? {}).some(room => room?.admin === botId)
      const hasPackItems = Object.values(state.capabilities?.items ?? {}).some(item => item?.kind === 'pack')
      const mailReady = hasConnectorScope && Object.keys(state.connectors?.mail?.accounts ?? {}).length > 0
      const isReadOnlyBot = options.sessionId !== undefined && presetOf(rt, options.sessionId) === 'read-only'
      const botComputerLevel = bot == null ? 'off' : (rt.computerLevelOf?.(bot) ?? bot?.computer?.level ?? 'off')
      const computerActiveForBot = !isReadOnlyBot && isLocalAgentRoute(options.provider) && bot != null && rt.isBotSession(options.sessionId)
        && rt.computerEnabled?.() === true && rt.computerStatus?.()?.state === 'ready'
        && botComputerLevel !== 'off'
      const filtered = (options.tools ?? []).filter((tool) => {
        const name = tool.name
        if (deniedPrefixes !== undefined && deniedPrefixes.some(prefix => name.startsWith(prefix))) return false
        // 只读隔离席位（如 IsolatedBot6）严禁暴露宿主浏览器与桌面操控工具。
        if (isReadOnlyBot && (name === 'read_browser' || name.startsWith('browser_') || name === 'computer_handoff')) return false
        if (nativeAntigravity) {
          // ACP 会话走原生 session/request_permission，不经模型自调 approve_agent_action；按席位角色裁剪无权限管理槽位，确保 Schema 远离预算线。
          if (!isRoomCoordinator && name === 'group_relay') return false
          if (!isMainBot && MAIN_BOT_ONLY_TOOLS.has(name)) return false
          if (!isMainBot && !isAnyRoomAdmin && !isRoomCoordinator && ROOM_ADMIN_ONLY_TOOLS.has(name)) return false
          if (name === 'approve_agent_action' || name === 'prepare_ds_bot_issue') return false
          if ((name === 'use_pack' || name === 'drop_pack') && !hasPackItems) return false
          if (name === 'read_browser' && (bot == null || !rt.isBotSession(options.sessionId))) return false
          if (MAIL_WRITE_TOOL_NAMES.has(name)) return false
        }
        // computer_handoff 由 computer/index.js 动态挂载在 agent.ctx.tools 上，不在 rt.teamTools，须为所有本地 CLI Harness 同步桥接。
        if (name === 'computer_handoff') return computerActiveForBot
        const computer = classify(name)
        if (computer?.provider === PROVIDERS.driver) {
          return computerActiveForBot
            && !DRIVER_REFUSED.has(computer.method)
            && levelAllows(botComputerLevel, computer.kind)
        }
        const mcpId = mcpServerId(name)
        if (mcpId !== undefined) {
          if (nativeAntigravity) {
            if (capabilityMcpNames.has(mcpId)) return true
            if (mcpId === 'playwright' && !isReadOnlyBot && connectorReady('playwright')) return true
            return false
          }
          if (capabilityMcpNames.has(mcpId)) return true
          if (!connectorReady(mcpId)) return false
          if (isReadOnlyBot && rt.connectorIsReadOnly?.(mcpId) !== true) {
            const bare = name.slice(name.indexOf('__', 5) + 2)
            if (!/^(?:get|list|read|search|find|fetch|view|query|inspect|describe|check|count|status|whois|ping)(?:_|$)/i.test(bare)) return false
          }
          return true
        }
        if (MAIL_TOOL_NAMES.has(name)) {
          if (isReadOnlyBot && MAIL_WRITE_TOOL_NAMES.has(name)) return false
          return names.has(name) && mailReady
        }
        return names.has(name)
      })
      if (!nativeAntigravity) return filtered
      const coreTools = []
      const extraTools = []
      for (const tool of filtered) {
        if (names.has(tool.name) || tool.name === 'computer_handoff') coreTools.push(tool)
        else extraTools.push(tool)
      }
      coreTools.sort((a, b) => (PRIORITY_TOOL_RANK.get(a.name) ?? 999) - (PRIORITY_TOOL_RANK.get(b.name) ?? 999))
      const cap = extraTools.length > 0 ? MAX_ANTIGRAVITY_WITH_CAPS_MCP_TOOLS : MAX_ANTIGRAVITY_MCP_TOOLS
      return [...coreTools, ...extraTools].slice(0, cap)
    },
  })

  // Only pending native outboxes resolve an Agent; idle sessions are never woken.
  async function recoverNativeOutboxes() {
    let examined = 0
    const reviews = store().deliveryRecovery ??= {}
    for (const [key, record] of Object.entries(store().sessions)) for (const checkpoint of Object.values(record.nativeOutbox ?? {})) {
      if (++examined > 128) { reviews.limit = { code: 'NATIVE_OUTBOX_RECOVERY_LIMIT', at: Date.now() }; await rt.save(); return }
      const receipt = checkpoint?.receipt, sid = record.hostSessionId, recovery = checkpoint?.recovery
      try {
        if (receipt?.kind === 'side') {
          if (typeof rt[NATIVE_SIDE_RECOVERY] !== 'function') throw new Error('Side native recovery service is unavailable')
          const proof = await rt[NATIVE_SIDE_RECOVERY](checkpoint)
          await adapter.ackNativeAsideDelivery(key, checkpoint, proof)
          reviews[receipt.id] = { code: 'NATIVE_SIDE_OUTBOX_RECOVERED', sessionId: sid, contextKey: key, chatId: receipt.side.chatId, entryId: receipt.side.entryId, at: Date.now() }
          await rt.save()
          continue
        }
        if (typeof sid !== 'string' || receipt?.sessionId !== sid || receipt.contextKey !== key || recovery?.id !== 'dsbot-native-delivery:' + sid + ':' + receipt.id
          || recovery.source?.sessionId !== sid || recovery.source?.routing?.nativeContext !== key) throw new Error('original native delivery recovery pointer is missing or mismatched')
        adapter.validateNativeDelivery({ sessionId: sid, contextKey: key }, { schedulerLane: receipt.lane, nativeDelivery: { control: recovery.source } }, checkpoint)
        const agent = await rt.resolveAgent(sid), events = agent.session.snapshotEvents()
        if (rt.isNativeOriginalCanceled?.(agent.session, key, receipt.originTurn)) {
          reviews[receipt.id] = {
            code: 'NATIVE_OUTBOX_LOCALLY_CANCELED', sessionId: sid, contextKey: key,
            originTurn: receipt.originTurn, nativeOutcome: 'unverified', at: Date.now(),
          }
          continue
        }
        const legacyGuard = agent.inbox.legacyScheduleNotices
        const legacy = legacyGuard?.classify({ ...recovery, source: { ...recovery.source, nativeDelivery: checkpoint } })
        if (legacy) {
          legacyGuard.retain(legacy)
          if (legacyGuard.dirty) {
            const revision = legacyGuard.revision
            if (await ctx.get('sessions').flush(agent.session) !== true) throw new Error('legacy native archive receipt persistence was not acknowledged')
            legacyGuard.markDurable(revision)
          }
          const current = store().sessions[key], active = current?.nativeOutbox?.[receipt.id]
          if (active) {
            if (JSON.stringify(active) !== JSON.stringify(checkpoint)) throw new Error('legacy native outbox changed during archival; retained for review')
            const previous = current.nativeLegacyNoticeHold?.[receipt.id]
            if (previous && JSON.stringify(previous.checkpoint) !== JSON.stringify(checkpoint)) throw new Error('legacy native archive identity conflict')
            const outbox = { ...current.nativeOutbox }; delete outbox[receipt.id]
            const disposition = legacyGuard.pure(legacy) ? 'archived-management-notice' : 'mixed-or-conflicting-review'
            store().sessions[key] = {
              ...current,
              nativeOutbox: outbox,
              nativeLegacyNoticeHold: {
                ...current.nativeLegacyNoticeHold,
                [receipt.id]: {
                  version: 1, disposition, checkpoint: structuredClone(checkpoint),
                  messageId: recovery.id, originalMessageIds: legacy.originalMessageIds,
                  businessOriginalIds: legacy.businessOriginalIds, unresolvedIds: legacy.unresolvedIds,
                  recoveryBreakpoints: legacy.recoveryBreakpoints,
                },
              },
            }
            reviews[receipt.id] = {
              code: legacyGuard.pure(legacy) ? 'NATIVE_OUTBOX_LEGACY_NOTICE_ARCHIVED' : 'NATIVE_OUTBOX_LEGACY_NOTICE_REVIEW',
              sessionId: sid, contextKey: key, messageId: recovery.id, originTurn: receipt.originTurn,
              originalMessageIds: legacy.originalMessageIds, businessOriginalIds: legacy.businessOriginalIds, disposition,
            }
            await rt.save()
          }
          continue
        }
        const known = events.some(event => event.type === 'user/message' && event.data.id === recovery.id
          || event.type === 'agent/inbox/spliced' && event.data.inserted?.some(message => message.id === recovery.id))
        let lastInput
        for (let index = events.length - 1, scanned = 0; index >= 0 && scanned < 4096; index--, scanned++) {
          if (events[index].type === 'user/message' && ['user', 'user-question-reply', 'schedule', 'bot', 'dsbot-continuation'].includes(events[index].data?.source?.kind)) {
            lastInput = events[index].data
            break
          }
        }
        const active = agent.status !== 'idle' && lastInput?.id === recovery.id
        let inserted = false
        if (!active) {
          if (!agent.inbox.locate(recovery.id)) {
            agent.inbox.append('next-turn', { ...recovery, source: { ...recovery.source, nativeDelivery: checkpoint } })
            inserted = true
          }
          if (await ctx.get('sessions').flush(agent.session) !== true) throw new Error('recovered native outbox control persistence was not acknowledged')
          agent.wakeDriver(true)
        }
        reviews[receipt.id] = { code: inserted ? 'NATIVE_OUTBOX_CONTROL_RECOVERED' : 'NATIVE_OUTBOX_CONTROL_ALREADY_OWNED', sessionId: sid, contextKey: key, messageId: recovery.id, originTurn: receipt.originTurn, journalKnown: known, at: Date.now() }
      } catch (error) {
        reviews[receipt?.id ?? key] = { code: 'NATIVE_OUTBOX_RECOVERY_REVIEW', sessionId: sid, contextKey: key, messageId: recovery?.id, originTurn: receipt?.originTurn, reason: String(error?.message ?? error), at: Date.now() }
      }
    }
    if (examined) await rt.save()
  }

  let registration
  let registeredRoutes = new Set()

  rt.nativeQueueContext = (sessionId, provider, lane) => adapter.queueContextOf(sessionId, provider, lane)
  rt.manualNativeCompact = (agent, signal, commandId) => {
    const id = agent?.session?.id
    const botId = rt.chatOwners.get(id)
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    const expectedModel = bot?.model
    const selected = bot && splitRef(expectedModel)
    const applied = agent?.session?.requestHeader()?.config
    if (!bot || rt.chatOf(botId) !== id || rt.groupOwners.has(id) || !selected?.provider) return undefined
    const provider = adapter.manualCompactionProvider(id, selected.provider)
    if (!provider) return undefined
    const fail = text => ({ nativeCommand: { kind: 'error', text } })
    if (applied?.provider !== selected.provider || applied.model !== selected.model) {
      return Promise.resolve(fail('Complete one normal turn on the selected ' + provider + ' model before compacting this conversation.'))
    }
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        return adapter.manualCompactConversation(agent.session, selected, provider, operationSignal, commandId, () =>
          rt.chatOwners.get(id) === botId && rt.chatOf(botId) === id && !rt.groupOwners.has(id) &&
          rt.botOf(botId)?.model === expectedModel)
      })
    } catch {
      return Promise.resolve(fail(provider + ' compaction requires an idle private conversation with no queued work.'))
    }
  }
  rt.bindNativeApprovalStop = (sessionId, callId) => adapter.bindApprovalStop(sessionId, callId)
  const disposeCancelled = ctx.on('agent/cancelled', payload => adapter.stopHostSession(payload.agent?.session?.id, 'the host session was stopped'))
  const recoverNativePeerFinality = installNativePeerFinality(rt, ctx, store, absoluteLinks, writesToolCall, stripWrittenCalls)
  const recoverNativePeerCancellation = installNativePeerCancellation(rt, ctx, store, adapter)

  const llm = () => serviceOf(ctx, 'llm')
  const supported = () => typeof llm()?.registerAdapter === 'function'
  const usedRefs = () => {
    const liveBots = Object.values(state.bots ?? {})
    const sourceBots = (liveBots.length > 0 || bootstrapSettled)
      ? liveBots
      : Object.values(peekDiskBootstrapState()?.bots ?? {})
    return [...new Set(sourceBots.flatMap(bot => [bot?.model, bot?.appliedModel]).filter(Boolean))]
  }
  const servedRoutes = () => [...new Set([...found.keys(), ...customRouteId(), ...usedRefs().map(ref => splitRef(ref)?.provider).filter(isLocalAgentRoute)])]

  function applyRoutes() {
    if (!supported()) return
    const candidates = servedRoutes()
    if (registration === undefined && candidates.length === 0) return
    const existingProviders = llm().listProviders?.() ?? []
    const taken = new Set(existingProviders.map(provider => provider.id).filter(route => !registeredRoutes.has(route)))
    const routes = candidates.filter((route) => {
      if (!taken.has(route)) return true
      rt.warn?.('ds-bot: skipping local agent route "%s": another adapter is registered', route)
      return false
    })
    if (registration === undefined) {
      if (routes.length === 0) return
      registration = llm().registerAdapter(routes, adapter)
    } else registration.replace(routes)
    registeredRoutes = new Set(routes)
  }

  try { applyRoutes() } catch (error) { rt.warn?.('ds-bot: initial local agent registration failed: %s', error) }
  const initialScan = scan().catch(error => rt.warn?.('ds-bot: initial local agent scan failed: %s', error))
  void rt.load?.().then(async () => {
    bootstrapSettled = true
    bootstrapStateCache = null
    if (disposed) return
    applyRoutes()
    await recoverNativePeerCancellation()
    await recoverNativePeerFinality()
    await recoverNativeOutboxes()
    if (!disposed && !process.env.DS_BOT_CHECK && process.env.DS_BOT_NO_SYSTEM_ACCOUNTS !== '1' && !process.env.NODE_TEST_CONTEXT) {
      loginTimer = setInterval(checkLogin, 30_000)
      loginTimer.unref?.()
      void initialScan.then(checkLogin)
    }
    if (process.env.DS_BOT_PREFETCH_LOCAL_MODELS === '1' && !process.env.DS_BOT_CHECK) {
      void warmCatalog().catch(error => rt.warn?.('ds-bot: local model catalog refresh failed (%s)', error.code ?? error.name))
    }
  }).catch((error) => {
    store().deliveryRecovery ??= {}
    store().deliveryRecovery.startup = { code: 'NATIVE_OUTBOX_RECOVERY_REVIEW', reason: String(error?.message ?? error), at: Date.now() }
    void rt.save().catch(() => {})
  })

  ctx.effect(() => async () => {
    disposed = true
    clearInterval(loginTimer)
    agyAccounts.dispose()
    disposeCancelled?.()
    miniMaxSettings.dispose()
    registration?.()
    await Promise.all([initialScan, loginCheck, adapter.dispose()])
  }, 'ds-bot: local agents')

  // ---------------------------------------------------------------------------
  // Helpers the rest of the host asks.

  const isLocalAgentRef = ref => isLocalAgentRoute(splitRef(ref)?.provider ?? '')
  const engineOf = (ref) => {
    if (!ref) return undefined
    return isLocalAgentRef(ref) ? splitRef(ref).provider : 'model'
  }
  const engineOfBot = bot => engineOf(bot?.model ?? bot?.appliedModel)
  const localAgentOf = (bot) => {
    const ref = bot?.model ?? bot?.appliedModel
    return ref !== undefined && isLocalAgentRef(ref) ? ref : undefined
  }
  const isLocalAgentSession = (sessionId) => {
    const bot = rt.botOf(rt.selfOf(sessionId))
    return bot !== undefined && localAgentOf(bot) !== undefined
  }

  // ---------------------------------------------------------------------------
  // approve_agent_action

  rt.localAgentTools = [defineTool({
    name: 'approve_agent_action',
    description: 'Ask the user to approve an action you want to take: running a command, changing files, or reaching the network. The agent runtime asks this on your behalf when its own permission system wants a decision.',
    parameters: {
      action: { type: 'string', required: true, description: 'What the action does, in one line' },
      detail: { type: 'string', description: 'The exact command, paths, or arguments, when it helps the decision' },
    },
    output,
    localAgentOnly: true,
    async execute(args, exec) {
      const approval = ctx.get?.('approval')
      if (approval === undefined || exec.agent?.session === undefined) return 'denied: approvals are not available here'
      const text = `${args.action}${args.detail ? `\n${args.detail}` : ''}`
      const summary = approvalSummary(text, rt.redactSecrets)
      const request = signal => approval.request({
        agent: exec.agent,
        toolName: exec.name,
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        ...summary,
        displayReason: {
          en: summary.reason + (summary.reasonTruncated ? '\nSome content was omitted.' : ''),
          zh: '请求执行操作\n' + summary.reason + (summary.reasonTruncated ? '\n部分内容已省略。' : ''),
        },
        ...(signal ? { signal } : {}),
      })
      const parked = await adapter.beginNativeApprovalParking(exec.agent.session.id, exec.callId, request)
      if (parked !== undefined) return JSON.stringify(parked)
      const nativeSignal = adapter.nativeApprovalSignal(exec.agent.session.id, exec.callId)
      const signal = nativeSignal && exec.signal ? AbortSignal.any([exec.signal, nativeSignal]) : nativeSignal ?? exec.signal
      const outcome = await request(signal)
      const decision = outcome === 'allowed-once' ? 'allow' : outcome === 'rejected' ? 'deny'
        : outcome === 'cancelled' ? 'cancel' : 'unavailable'
      return JSON.stringify({ decision })
    },
  })]

  // ---------------------------------------------------------------------------
  // The Settings page's endpoints.

  const desktopTierForRoute = (route, spec) => {
    const usedModel = Object.values(state.bots ?? {})
      .map(bot => splitRef(bot?.model ?? bot?.appliedModel))
      .find(ref => ref?.provider === route)?.model
    return readDesktopContextWindow({ route, spec, model: usedModel })?.contextWindow
  }

  const detected = (settingsAccounts) => [...found.values()].filter(entry => registeredRoutes.has(entry.route)).map((entry) => {
    const agyStatus = entry.route === 'local-antigravity' ? settingsAccounts ?? agyAccounts.statusView() : undefined
    const signedIn = agyStatus?.supported ? (agyStatus.signedIn ?? entry.signedIn ?? null) : (entry.signedIn ?? null)
    const customWin = rt.customContextWindowOf?.({ provider: entry.route })
    const reportedWin = adapter?.reportedWindowFor?.(entry.route) ?? desktopTierForRoute(entry.route, ENGINES[entry.route])
    return {
      route: entry.route,
      name: entry.name,
      path: entry.path,
      version: entry.version ?? null,
      signIn: entry.signIn,
      signedIn,
      contextWindow: customWin ?? null,
      detectedContextWindow: reportedWin ?? null,
      ...(agyStatus?.supported ? { agyAccounts: agyStatus } : {}),
    }
  })
  const customView = (settings = false) => store().custom.map((agent) => {
    const route = customRoute(agent.id)
    const spec = engineOfRoute(route, store().custom)
    const customWin = isValidContextWindow(agent.contextWindow)
      ? agent.contextWindow
      : rt.customContextWindowOf?.({ provider: route })
    const reportedWin = adapter?.reportedWindowFor?.(route) ?? desktopTierForRoute(route, spec)
    return {
      ...agent,
      route,
      available: registeredRoutes.has(route),
      ...(settings === true ? {
        modelListSeen: Boolean(adapter?.modelCache?.get(route)?.length),
        commandCheck: commandChecks.read(agent, settings),
      } : {}),
      contextWindow: customWin ?? null,
      detectedContextWindow: reportedWin ?? null,
    }
  })

  let registrationWrites = Promise.resolve()
  function writeRegistration(change) {
    const result = registrationWrites.then(change)
    registrationWrites = result.catch(() => {})
    return result
  }

  const localAgentModels = async (route, includeDiscoveryStatus = false) => {
    if (!registeredRoutes.has(route)) return includeDiscoveryStatus ? { models: [] } : []
    const prevCached = adapter.modelCache.get(route)
    const result = includeDiscoveryStatus
      ? await adapter.probeModelDirectory(route) : await adapter.probeModels(route)
    if (adapter.modelCache.has(route) && adapter.modelCache.get(route) !== prevCached) {
      rt.invalidateLocalModelCapabilities?.(route)
    }
    return result
  }

  async function warmCatalog({ rescan = false } = {}) {
    await initialScan
    if (!disposed && !rescan) {
      await agyAccounts.syncFromSystem({ notify: false }).catch(() => undefined)
    }
    if (rescan && !disposed) {
      clearDesktopContextWindowCache()
      adapter.dropModelCache()
      for (const entry of found.values()) delete entry.signedIn
      await agyAccounts.syncFromSystem({ notify: true }).catch(() => undefined)
      await scan()
    }
    const routes = [...found.keys(), ...customRouteId()].filter(route => registeredRoutes.has(route))
    const stopped = () => disposed || Boolean(globalThis[Symbol.for('ds-bot.quiet-exit.v1')])
    const results = await prefetchLocalModels(routes, async route => {
      const { warning } = await localAgentModels(route, true)
      // 只记引擎原生返回的模型，排除 CLI 默认项及旧会话引用。
      const models = (adapter.modelCache.get(route) ?? []).map(({ id, name, reasoning }) => ({
        id,
        ...(name && name !== id ? { name } : {}),
        ...(reasoning?.efforts ? { efforts: reasoning.efforts.map(effort => effort.id) } : {}),
      }))
      return { models, warning }
    }, stopped)
    if (!stopped()) await rt.catalog?.({ fresh: true })
    const snapshot = { at: Date.now(), pid: process.pid, results }
    if (hostHome && !disposed) {
      const currentName = 'local-model-catalog-' + process.pid + '.json'
      const payloadJson = JSON.stringify(snapshot)
      writeFileSync(join(hostHome, currentName), payloadJson, { mode: 0o600 })
      writeFileSync(join(hostHome, 'local-model-catalog-latest.json'), payloadJson, { mode: 0o600 })
      try {
        for (const fname of readdirSync(hostHome)) {
          if (fname.startsWith('local-model-catalog-') && fname.endsWith('.json')
              && fname !== currentName && fname !== 'local-model-catalog-latest.json') {
            try { rmSync(join(hostHome, fname), { force: true }) } catch {}
          }
        }
      } catch {}
    }
    return snapshot
  }

  async function commitCustomRegistration(previous, next) {
    await rt.save({ required: true, registration: { previous, next } })
    if (store().custom === previous) store().custom = next
  }

  async function localAgentsEndpoint(endpoint, body, localSettings = false) {
    switch (endpoint) {
      case 'local-agent-minimax-readback': {
        if (engineOfRoute(body.route, customAgents())?.nativeMiniMax !== true) {
          return { supported: false, available: false, enabled: false }
        }
        return { supported: true, ...miniMaxSettings.endpoint(body) }
      }
      case 'local-agents': {
        await scan()
        return freshList(localSettings === true && body?.settings === true)
      }
      case 'local-agent-refresh': {
        clearDesktopContextWindowCache()
        adapter.dropModelCache()
        for (const entry of found.values()) delete entry.signedIn
        await agyAccounts.syncFromSystem({ notify: true }).catch(() => undefined)
        await scan()
        await rt.catalog?.({ fresh: true })
        return freshList(localSettings === true && body?.settings === true)
      }
      case 'local-agent-agy-save-slot': {
        await agyAccounts.saveCurrentToSlot(String(body?.slot ?? '').toUpperCase())
        return freshList(localSettings === true && body?.settings === true)
      }
      case 'local-agent-agy-switch-slot': {
        await agyAccounts.switchToSlot(String(body?.slot ?? '').toUpperCase(), { reason: 'manual-switch' })
        await rt.catalog?.({ fresh: true }).catch(() => {})
        return freshList(localSettings === true && body?.settings === true)
      }
      case 'local-agent-agy-login-slot': {
        await agyAccounts.loginSlot(String(body?.slot ?? '').toUpperCase())
        await rt.catalog?.({ fresh: true }).catch(() => {})
        return freshList(localSettings === true && body?.settings === true)
      }
      case 'local-agent-agy-clear-slot': {
        await agyAccounts.clearSlot(String(body?.slot ?? '').toUpperCase())
        return freshList(localSettings === true && body?.settings === true)
      }
      case 'local-agent-models': {
        const route = String(body.route ?? '')
        const prevCached = adapter.modelCache.get(route)
        const models = await localAgentModels(route, body.includeDiscoveryStatus === true)
        if (adapter.modelCache.has(route) && adapter.modelCache.get(route) !== prevCached) await rt.catalog?.({ fresh: true })
        else await rt.catalog?.()
        return models
      }
      case 'local-agent-add': return writeRegistration(async () => {
        const clean = validateCustom(body)
        await refreshSearchDirs()
        if (findExecutable(clean.command) === undefined && !clean.command.includes('/') && !clean.command.includes('\\')) {
          throw new Error(`No program named ${clean.command} was found`)
        }
        const registered = store().custom
        const entry = { id: `agent-${randomUUID()}`, ...clean }
        await commitCustomRegistration(registered, [...registered, entry])
        applyRoutes()
        return { ...entry, route: customRoute(entry.id) }
      })
      case 'local-agent-context-window': return writeRegistration(async () => {
        const route = String(body?.route ?? '').trim()
        if (!isLocalAgentRoute(route)) throw Object.assign(new Error(`Unknown local agent ${route}`), { code: 'bot/invalid' })
        const parsed = parseContextWindow(body?.contextWindow)
        const registered = store().custom
        const customEntry = registered.find(agent => customRoute(agent.id) === route)
        if (customEntry !== undefined) {
          const updated = { ...customEntry }
          if (parsed === undefined) delete updated.contextWindow
          else updated.contextWindow = parsed
          const next = registered.map(agent => (agent === customEntry ? updated : agent))
          await commitCustomRegistration(registered, next)
          await rt.setContextWindowOverride?.(route, null, { save: false })
          await rt.save()
        } else {
          await rt.setContextWindowOverride?.(route, parsed)
        }
        adapter.codexContexts?.clear?.()
        rt.dropCatalog?.()
        return freshList(localSettings === true && body?.settings === true)
      })
      case 'local-agent-update': return writeRegistration(async () => {
        const registered = store().custom
        const entry = registered.find(agent => agent.id === body.id)
        if (entry === undefined) throw new Error('Unknown agent')
        const clean = validateCustom({
          name: body.name ?? entry.name,
          command: body.command ?? entry.command,
          args: body.args ?? entry.args,
          contextWindow: Object.hasOwn(body, 'contextWindow') ? body.contextWindow : entry.contextWindow,
        })
        const route = customRoute(entry.id)
        const oldArgs = entry.args ?? []
        const changed = entry.name !== clean.name || entry.command !== clean.command
          || oldArgs.length !== clean.args.length || oldArgs.some((arg, i) => arg !== clean.args[i])
        if (changed) {
          miniMaxSettings.invalidateRoute(route)
          await revokeMiniMaxQuestionReadback(rt, route)
        }
        const updated = { ...entry, ...clean }
        if (clean.contextWindow === undefined) delete updated.contextWindow
        const next = registered.map(agent => (agent === entry ? updated : agent))
        await commitCustomRegistration(registered, next)
        adapter.dropModelCache(route)
        return { ...updated, route }
      })
      case 'local-agent-remove': return writeRegistration(async () => {
        const registered = store().custom
        const at = registered.findIndex(agent => agent.id === body.id)
        if (at === -1) throw new Error('Unknown agent')
        const entry = registered[at]
        miniMaxSettings.invalidateRoute(customRoute(entry.id))
        await revokeMiniMaxQuestionReadback(rt, customRoute(entry.id))
        const next = registered.filter(agent => agent !== entry)
        await commitCustomRegistration(registered, next)
        applyRoutes()
        return customView()
      })
      default:
        throw new Error(`Unknown endpoint ${endpoint}`)
    }
  }

  Object.assign(rt, {
    noteCodexSignInBlock:codexLogin.block,
    isLocalAgentRoute, isLocalAgentRef, engineOf, engineOfBot, localAgentOf, isLocalAgentSession,
    localAgentRoutes: allRoutes, localAgentsEndpoint, localAgentModels, refreshAllLocalAgentModels: () => warmCatalog({ rescan: true }),
    isLocalAgentAvailable: route => registeredRoutes.has(route),
    isManagedZcode: route => engineOfRoute(route, customAgents())?.nativeZcode === true,
    zcodeModelReasoning: (route, model) => adapter.probeZcodeReasoning(route, model),
    engineNameOf: ref => (isLocalAgentRef(ref) ? adapter.providerInfo(splitRef(ref).provider).name : `the model ${ref}`),
    closeLocalAgentSession: (sessionId, reason) => adapter.closeSession(sessionId, reason),
    markShutdownYieldCheckpoint: (sessionId, contextKey, originTurn, lane) => adapter.markShutdownYieldCheckpoint(sessionId, contextKey, originTurn, lane),
    hasUnparkableNativeTurn: (sessionId, provider, lane) => adapter.hasUnparkableNativeTurn(sessionId, provider, lane),
    localAgentContext: sessionId => adapter.contextOf(String(sessionId)),
    localAgentCompact: (sessionId, signal) => adapter.compact(String(sessionId), signal),
    localAgentNote: (sessionId, text, signal) => adapter.note(String(sessionId), text, signal),
    localAgentAsk: (sessionId, request) => adapter.ask(String(sessionId), request),
    hasActiveLocalAgent: sessionId => adapter.hasActiveLive(sessionId),
    bindAgyQuestionCard: (sessionId, card) => adapter.bindAgyQuestionCard(sessionId, card),
    rejectAgyQuestionCard: (sessionId, card) => adapter.rejectAgyQuestionCard(sessionId, card),
    commitAgyQuestionCard: (sessionId, card, result) => adapter.commitAgyQuestionCard(sessionId, card, result),
    localAgentBadge: (ref) => {
      const provider = splitRef(ref)?.provider
      return provider !== undefined && isLocalAgentRoute(provider) ? provider : undefined
    },
    desktopContextWindowOf: ({ provider, model } = {}) => {
      if (typeof provider !== 'string' || !isLocalAgentRoute(provider)) return undefined
      const spec = engineOfRoute(provider, customAgents())
      return readDesktopContextWindow({ route: provider, spec, model })
    },
  })
}

export async function codexPermissionFor(ctx, rt, sessionId) {
  const agent = await rt.resolveAgent(sessionId)
  const session = agent?.session
  const presets = ctx.get?.('permissionPresets')
  const approval = ctx.get?.('approval')
  if (!session || !presets?.permissionState || !approval?.effectivePolicy) throw new Error('Codex session permission services are unavailable')
  const state = presets.permissionState(session)
  if (state.preset === 'auto') throw new Error('Codex Auto permission requires a dedicated reviewer adapter')
  const sandbox = state.sandbox ?? ctx.shell?.sandboxMode
  const policy = approval.effectivePolicy(session)
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox) || !['ask', 'never'].includes(policy)) {
    throw new Error('Codex session permission state is unsupported')
  }
  return { sandbox, approvalPolicy: policy === 'ask' ? 'on-request' : 'never' }
}

export async function cursorPresetFor(ctx, rt, sessionId) {
  const agent = await rt.resolveAgent(sessionId)
  const service = ctx.get?.('permissionPresets')
  if (!agent?.session || !service?.current) throw new Error('Cursor session permission services are unavailable')
  const preset = service.current(agent.session)
  return ['read-only', 'workspace-write', 'danger-full-access'].includes(preset) ? preset : undefined
}

function hasQueuedNativeInput(inbox, context) {
  if (!inbox) return false
  const reserved = Array.isArray(inbox.reserved) && inbox.reserved.length > 0
    ? new Set(inbox.reserved.map(message => message?.id).filter(Boolean))
    : undefined
  if (context?.humanOnly === true) {
    return [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])].some((message) => {
      if (!message || reserved?.has(message.id)) return false
      if (inbox.failedIds?.has(message.id) || inbox.blockedByContinuation?.(message)) return false
      const kind = message.source?.kind
      if (kind === 'user' || kind === 'user-question-reply') return true
      return context.allowMainBot === true && message.source?.mainBotPriority === true
    })
  }
  const autonomous = new Set(context?.autonomousContexts ?? [])
  const cursorPatrol = context?.route === 'local-cursor-cli' && context?.audience?.startsWith('schedule:')
  const competing = [...inbox.nextStep, ...inbox.nextTurn].some((message) => {
    if (inbox.failedIds?.has(message.id) || inbox.blockedByContinuation?.(message)) return false
    if (cursorPatrol && inbox.sourceClass(message) === 'schedule') return false
    const source = message.source
    if (source?.kind !== 'dsbot-continuation' || source.version !== 1) return true
    const key = source.routing?.nativeContext
    return key !== context?.contextKey && !autonomous.has(key)
  })
  return competing && (inbox.shouldYieldNative?.() ?? true)
}

function cursorPresetReader(ctx, sessionId, aside) {
  const agent = ctx.get?.('agents')?.get(sessionId)
  const session = agent?.session
  return () => {
    if (!session || ctx.get?.('agents')?.get(sessionId) !== agent || agent.session !== session
        || ctx.sessions.get(sessionId) !== session) throw new Error('Cursor session permission binding has expired')
    if (aside) return 'read-only'
    const service = ctx.get?.('permissionPresets')
    if (!service?.current) throw new Error('Cursor session permission services are unavailable')
    const preset = service.current(session)
    return ['read-only', 'workspace-write', 'danger-full-access'].includes(preset) ? preset : undefined
  }
}
