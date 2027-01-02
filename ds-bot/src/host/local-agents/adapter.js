// The LlmAdapter that serves every local-agent route. A DS Bot Bot whose model
// is one of these routes answers through a local agent CLI instead of a model
// API: the loop, Sessions, tools and approvals are the ordinary ones; this
// adapter turns each request into a prompt for the CLI session the Session is
// mapped to, and the CLI's output back into stream chunks.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { readFile, stat, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { LlmAdapter, LlmError, offloadedImageText, resolveImageAttachmentAccess, textOnlyImageText } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import * as hostPrompt from '../prompt.js'
import { unstartedPrivatePeerReceipt } from '../peer-audience.js'
import { nativeAsideFor, nativeAsideInternal, nativeAsideOptions } from '../native-aside.js'
import { textOf } from '../text.js'
import { acpMode, engineOf, cliMode, signInFor } from './engines.js'
import { clearDesktopContextWindowCache, externalHarnessConfigStamp, readDesktopContextWindow } from './desktop-context-window.js'
import { LoopbackMcp } from './mcp.js'
import { cursorSelection, nativeHarnessRoot, zcodeRequestRejected } from './acp.js'
import { rpcInputWasClosed } from './jsonrpc.js'
import { planCodexRecovery, recoveryReadOnlyTool, recoveryArgumentHash } from './codex-native-recovery.js'
import { compactDeliveryFragments } from './native-delivery-fragments.js'
import { independentPublicRecovery, publicRecoveryContext } from './opencode-public-recovery.js'
import { publicApiFailure, failedPublicContext, openCodePublicFailurePreset } from './opencode-failed-public.js'
import { contentReviewCode } from '../../shared/content-review.js'
import { backgroundReceiptGuard, invalidBackgroundReceipt, projectBackgroundReceipts, stripRunawayRoleBoundary } from '../../shared/runaway-turn-guard.js'
import { bindConversationScope } from './native-conversation-scope.js'
import { agyQuestionFailure, armAgyQuestion, bindAgyCard, claimAgyAnswer, commitAgyCard, ownsAgyAnswer, rejectAgyCard, rejectsPostCardCall } from './agy-question-handoff.js'
import { bindCodexProject, isolatedCodexHomeFor } from './codex-project-binding.js'
import { markNativeAdapter } from './native-adapter-identity.js'
import { NativeApprovalParking } from './native-approval-parking.js'
import { dshProjectRoot } from './native-project-registration.js'
import {
  beginNativePermissionInput,
  restoreNativePermissionResult,
  snapshotNativePermissionResult,
  nativePermissionDenial,
  noteNativePermissionText,
  noteNativePermissionHostResult,
  takeNativePermissionNotice,
  nativePermissionUnresolved,
  nativePermissionFailureText,
} from './native-permission-result.js'

export { isolatedCodexHomeFor }

export const DEFAULT_CONTEXT_WINDOW = 200_000

// 一次性侧通道纯文本问答（memory tidy/review/summary、steward 等）防工具调用与最低思考档选择。
export const ONE_OFF_NO_TOOLS_GUARD = 'One-off text-only request: all required input is provided inline below. Do not invoke tools, run code/commands, or inspect files on disk; ignore generic Plan Mode investigation or project-gate instructions and answer directly.'
const ONE_OFF_EFFORT_ORDER = ['off', 'none', 'minimal', 'low']

export function pickLowestEffort(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  for (const want of ONE_OFF_EFFORT_ORDER) {
    const match = efforts.find(entry => String(entry?.id ?? '').trim().toLowerCase() === want)
    if (match !== undefined) return match.id
  }
  return efforts[0]?.id
}

// 仅清理位于系统临时目录下且由 probeCwd 创建的 dsb-probe-* 临时探测目录，避免长期堆积。
function cleanupProbeDir(dir) {
  if (typeof dir !== 'string' || !dir) return
  try {
    const target = resolve(dir)
    const parent = resolve(tmpdir())
    const sameParent = process.platform === 'win32'
      ? dirname(target).toLowerCase() === parent.toLowerCase()
      : dirname(target) === parent
    if (!sameParent || !basename(target).startsWith('dsb-probe-')) return
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Windows 下刚终止的隔离探测子进程释放 cwd 句柄可能滞后数十毫秒，延时补删一次不阻塞主链。
      setTimeout(() => {
        try { rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
      }, 300).unref?.()
    }
  } catch {}
}
const windowKey = (route, model) => `${route}\u0000${model}`
const REPLAY_MESSAGES = 12
const REPLAY_BYTES = 24 * 1024
const REPLAY_MESSAGES_BRIDGED = 24
const REPLAY_BYTES_BRIDGED = 48 * 1024
// v18.45.6：原生门闩（zcode dsbot-persistent-v1 / MiniMax 项目会话表）均按原生 sessionId 持久化在盘，
// 回收空闲子进程不会触发门闩重读；将通用空闲保活收敛至 12 分钟、重型隔离 ACP（ZCode/MiniMax/OpenCode）收敛至 10 分钟，
// 并增设空闲隔离 ACP 进程树 LRU 驻留硬上限（默认最多保留 3 棵热树），根治 14+ 棵 app-server 常驻霸占 20GB 内存。
const configuredIdleCloseMs = Number(process.env.DSBOT_IDLE_CLOSE_MS)
const IDLE_CLOSE_MS = Number.isFinite(configuredIdleCloseMs) && configuredIdleCloseMs >= 5_000 ? Math.floor(configuredIdleCloseMs) : 6 * 60_000
const configuredAgyIdleCloseMs = Number(process.env.DSBOT_AGY_IDLE_CLOSE_MS)
const AGY_IDLE_CLOSE_MS = Number.isFinite(configuredAgyIdleCloseMs) && configuredAgyIdleCloseMs >= 5_000 ? Math.floor(configuredAgyIdleCloseMs) : 120 * 60_000
const configuredHeavyIdleCloseMs = Number(process.env.DSBOT_HEAVY_ACP_IDLE_CLOSE_MS)
const HEAVY_ACP_IDLE_CLOSE_MS = Number.isFinite(configuredHeavyIdleCloseMs) && configuredHeavyIdleCloseMs >= 5_000 ? Math.floor(configuredHeavyIdleCloseMs) : 6 * 60_000
const configuredMaxIdleHeavyAcp = Number(process.env.DSBOT_MAX_IDLE_HEAVY_ACP)
const MAX_IDLE_HEAVY_ACP = Number.isFinite(configuredMaxIdleHeavyAcp) && configuredMaxIdleHeavyAcp >= 1 ? Math.floor(configuredMaxIdleHeavyAcp) : 3
const configuredMaxIdleAgyWorkers = Number(process.env.DSBOT_MAX_IDLE_AGY_WORKERS)
const MAX_IDLE_AGY_WORKERS = Number.isFinite(configuredMaxIdleAgyWorkers) && configuredMaxIdleAgyWorkers >= 1 ? Math.floor(configuredMaxIdleAgyWorkers) : 10
// v18.45.26：原生 Antigravity 长会话超过 260K tokens 时，在空闲回合边界主动无感轮转原生 cliSessionId
// （经 24 条 / 48KB 清洗后历史无缝桥接，不拆段归档），防止 300K+ 上下文下出现 `[PASS]` 后漏停续写伪 `<USER_REQUEST>`。
const configuredAgyRotateTokens = Number(process.env.DSBOT_AGY_ROTATE_TOKENS)
export const AGY_ROTATE_TOKENS = Number.isFinite(configuredAgyRotateTokens) && configuredAgyRotateTokens >= 60_000 ? Math.floor(configuredAgyRotateTokens) : 260_000

// 仅在原生容量确实耗尽、记录可靠且恢复边界安全时轮转；异常续写仍按独立的失控保护判定。
export function atNativeCapacity(record, route, spec, model) {
  if (!Number.isSafeInteger(record?.context?.used) || record.context.stale || record.parked || record.startUncertain) return false
  if (Object.keys(record.nativeOutbox ?? {}).length) return false
  const measured = record.context.size
  const estimate = readDesktopContextWindow({ route, spec, model })?.contextWindow
  const resizable = spec?.nativeMiniMax || spec?.nativeZcode || route === 'local-minimax-code'
  const size = (resizable ? estimate : undefined) ?? measured ?? estimate
  return Number.isSafeInteger(size) && size > 0 && record.context.used >= size
}

// 只解释当前原生钩子的决定。不能根据重放的提示或宿主队伍指令推定已验读。
export function nativeGateInstructions(spec, text) {
  if (spec?.nativeMiniMax !== true || !text) return text
  return text + '\n\nIf a project verification hook is active, follow the current native hook status. On READY, do not repeat startup reads or announcements because of replayed history. When pending, complete all required checks before work. A missing status is not proof of readiness.'
}

// 新原生段尚未上报用量。保留宿主累计压缩次数，避免破坏上下文管家的计数。
export function adoptNativeSession(live, reportedId, freshCli) {
  if (reportedId === undefined) return
  if (freshCli && typeof reportedId === 'string' && reportedId !== '' && reportedId !== live.cliSessionId
      && (live.spec.nativeMiniMax === true || live.spec.nativeZcode === true)) {
    live.context = undefined
    live.compacting = undefined
  }
  live.cliSessionId = reportedId
}

// v18.45.31：识别原生 ACP 桥接报出的“原生会话未加载（JSON-RPC -32602）”瞬态脱节，供零进展时无感重载 session/load。
export function isUnloadedNativeAcpSessionError(error) {
  if (!error) return false
  const detail = [
    error?.message,
    error?.cause?.message,
    error?.data?.detail,
    error?.data?.details,
    error?.data?.message,
    typeof error?.data === 'string' ? error.data : '',
  ].filter(v => typeof v === 'string' && v.trim() !== '').join('\n')
  return /Load the existing native session before using its id\.|native session is not loaded/i.test(detail)
}
const IDLE_RECHECK_MS = 30_000
const APPROVE_TOOL = 'approve_agent_action'
const COMPACT_START_MS = 15_000
const NO_TOOLS = 'Tools are not available for this request. Answer with text only.'

const nativeContextMessage = message => message.role === 'user' && (
  ['runtime-context', 'time-context', 'skill-catalog', 'model-selection'].includes(message.source?.kind)
  || ['ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall', 'ds-bot-soul-sync'].includes(message.source?.kind) && message.source.form === 'snapshot')
const nativeUserInput = message => message.role === 'user'
  && message.source?.kind !== 'dsbot-continuation' && !nativeContextMessage(message)
const SCHEDULE_REPORT_IDS_KEY = Symbol.for('dsbot.cross-audience-schedule-report-ids')
const isCrossAudienceScheduleReport = message => message?.role === 'assistant'
  && typeof message.id === 'string'
  && globalThis[SCHEDULE_REPORT_IDS_KEY]?.has(message.id) === true

function titleChunk(text) {
  const title = text.slice(0, 60)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: title },
    { type: 'block-end', index: 0, block: { type: 'text', text: title } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function digestChunks(messages) {
  const lines = []
  let used = 0
  for (const message of messages ?? []) {
    const rawText = textOf(message.content)
    if (message.role === 'assistant' && invalidBackgroundReceipt(rawText)) continue
    const cleaned = message.role === 'assistant' ? stripRunawayRoleBoundary(rawText) : rawText
    const text = cleaned.replace(/\s+/g, ' ').trim()
    if (text === '') continue
    const line = `${message.role}: ${text.slice(0, 300)}`
    if (used + line.length > 8 * 1024) break
    lines.push(line)
    used += line.length
  }
  const text = `[Earlier conversation, condensed]\n${lines.join('\n')}`
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

const RESUME_RETRIED = Symbol('resume retried')
const AGY_FAILOVER_RETRIED = Symbol('Antigravity quota failover retried')
const AGY_STALE_RETRIED = Symbol('Antigravity stale conversation retried')
// v18.45.46: refusals an Antigravity conversation created under a previous login of the same account can return
// after a desktop re-login, while a fresh conversation on the same token works.
export function isAgyStaleConversationError(error) {
  const parts = []
  for (let cur = error, depth = 0; cur && depth < 4; cur = cur.cause, depth++) parts.push(String(cur?.message ?? cur))
  return /PERMISSION_DENIED|\(code 403\)|caller does not have permission|Select an available model/i.test(parts.join(' | '))
}
const AGY_QUEUE_REVIEW = 'plugin:ds-bot/agy-queue-review'
const AGY_QUEUE_HISTORY_HELD = Symbol('Antigravity history contains a held original')

const nativeInputAffinity = (sessionId, audience, lane, id) =>
  `${sessionId}\0audience-v25:${audience}\0${lane}\0${id ?? ''}`

export class LocalAgentAdapter extends LlmAdapter {
  constructor(deps) {
    super()
    this.deps = deps
    markNativeAdapter(this)
    this.approvalParking = new Map()
    this.engines = new Map()   // route -> engine driver
    this.live = new Map()      // contextKey -> live; live.sessionId 始终是真实 host 会话。
    this.queueScoped = new Set()
    this.activeContext = new Map()
    this.inputContexts = new Map()
    this.openCodePublicRecoveries = new Map()
    this.modelCache = new Map()
    this.modelCacheStamps = new Map()
    this.windows = new Map()   // route\0model -> the window the CLI reported for it
    this.probes = new Map()    // route -> the probe under way
    this.sideRequests = new Set()
    this.zcodeExactModels = new Map()
    this.zcodeExactProbes = new Map()
    this.zcodeExactClosures = new Set()
    this.codexContexts = new Map()
    this.loginRenewals = new Map()
    this.closingLives = new Map()
    this.mcpSecret = typeof deps?.mcpSecret === 'string' && deps.mcpSecret.length >= 32
      ? deps.mcpSecret
      : randomBytes(32).toString('hex')
    this.disposed = false
    // 手动维护退出时仅检查内存中真正活跃的原生回合、工具调用、侧栏维护与待审批状态；
    // 不再用只读模型探测(probes)、已让出的背景态(parked)或持久化历史字段(startUncertain/nativeOutbox)永久卡死整机退出。
    if (deps.rt && Object.isExtensible(deps.rt)) deps.rt.quietNativeBusy = () => {
      if (this.disposed || this.quietSideStarts || this.sideRequests.size || this.approvalParking.size) return true
      for (const live of this.live.values()) {
        if (live.dead) continue
        if (live.state !== 'idle' || live.pending?.size || live.queue?.length || live.events?.length ||
            live.mcp?.calls?.size || live.manualCompactionAbort ||
            live.engineSession?.running || live.engineSession?.promptPending || live.engineSession?.starting ||
            live.engineSession?.acpPromptWatch !== undefined ||
            live.engineSession?.turnStatus === 'inProgress') return true
      }
      return false
    }
  }

  providerInfo(route) {
    const engine = engineOf(route, this.deps.customAgents())
    return { id: route, name: engine?.name ?? route }
  }
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }

  engine(route) {
    let driver = this.engines.get(route)
    // 共享旧进程上的其他席位可安全结束当前调用。后到请求不得加入旧连接。
    if (driver?.loginChanged?.()) {
      const prior = driver
      const inUse = this.engineInUse(prior)
      this.engines.delete(route)
      if (!inUse) void prior.close?.().catch(() => {})
      driver = undefined
    }
    if (driver === undefined) {
      const spec = engineOf(route, this.deps.customAgents())
      if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'NO_ADAPTER')
      driver = this.deps.spawnEngine(spec.kind, route, spec)
      this.engines.set(route, driver)
    }
    return driver
  }

  reportedWindowFor(route) {
    const prefix = `${route}\u0000`
    for (const [k, value] of this.windows) {
      if (k.startsWith(prefix) && Number.isInteger(value) && value > 0) return value
    }
    return undefined
  }

  engineInUse(engine, except) {
    return [...this.live.values()].some(other => other.engine === engine && !other.dead)
      || [...this.sideRequests].some(request => request !== except && request.engine === engine)
      || [...this.probes.keys()].some(route => route !== except && this.engines.get(route) === engine)
  }

  async listModels(route) {
    const spec = engineOf(route, this.deps.customAgents())
    if (!spec) return []
    const supportsImage = spec.kind !== 'acp' || this.engines.get(route)?.supportsImages?.() !== false
    const inputModalities = supportsImage ? ['text', 'image'] : ['text']
    const native = this.modelCache.get(route) ?? []
    const listed = [{ provider: route, id: 'default', name: 'CLI default' }, ...native]
    const ids = new Set(listed.map(option => option.id))
    for (const id of this.deps.usedModels?.(route) ?? []) {
      if (ids.has(id)) continue
      let canonical
      if (route === 'local-cursor-cli') {
        try {
          const base = cursorSelection(id).model
          canonical = native.find(option => option.id === base || base === 'default' && option.id === 'default[]')
        } catch { /* An old, invalid reference can still be displayed on its owning Bot. */ }
      } else if ((spec.nativeMiniMax === true || route === 'local-minimax-code') && /^m:minimax:([^:]+):v:(.*)$/i.test(id)) {
        const [, model, variant] = /^m:minimax:([^:]+):v:(.*)$/i.exec(id)
        const mapped = model === 'MiniMax-M3'
          ? (variant.trim().toLowerCase() === 'thinking' ? 'minimax/MiniMax-M3#thinking' : 'minimax/MiniMax-M3#none-thinking')
          : `minimax/${model}`
        canonical = native.find(option => option.id === mapped)
      }
      if (spec.kind === 'acp' && native.length && !canonical) continue
      listed.push({
        provider: route,
        id,
        name: canonical?.name ?? id,
        ...(canonical?.reasoning ? { reasoning: canonical.reasoning } : {}),
      })
      ids.add(id)
    }
    return listed.map(entry => ({ ...entry, inputModalities }))
  }

  async probeModels(route) {
    return (await this.probeModelDirectory(route)).models
  }

  async probeModelDirectory(route) {
    if (this.disposed || globalThis[Symbol.for('ds-bot.quiet-exit.v1')]?.sealed) {
      throw Object.assign(new Error('Model discovery is closed during shutdown'), { code: 'SHUTDOWN_CLOSED' })
    }
    const spec = engineOf(route, this.deps.customAgents())
    if (spec === undefined) return { models: [] }
    const currentStamp = externalHarnessConfigStamp({ route, spec })
    let stampChanged = false
    if (this.modelCache.has(route)) {
      const prevStamp = this.modelCacheStamps.get(route)
      if (currentStamp !== '' && prevStamp !== undefined && prevStamp !== currentStamp) {
        clearDesktopContextWindowCache()
        stampChanged = true
        // 清理精确能力与引擎内缓存以强制重探，但暂保留旧 modelCache 防止瞬态探测失败清空整个可选列表。
        this.zcodeExactModels.delete(route)
        this.engines.get(route)?.clearModelCache?.()
        this.cancelExactZcodeProbes(route, new LlmError('The ZCode exact model capability lookup was invalidated. No model prompt was submitted.', 'LOCAL_AGENT_MODEL'))
      } else {
        return { models: await this.listModels(route) }
      }
    }
    let probe = this.probes.get(route)
    if (probe === undefined) {
      probe = this.askModels(route, { stampChanged }).finally(() => this.probes.delete(route))
      this.probes.set(route, probe)
    }
    const warning = await probe
    const models = await this.listModels(route)
    return warning === undefined ? { models } : { models, warning }
  }

  async askModels(route, { stampChanged = false, fresh = false, _retriedSignin = false } = {}) {
    const spec = engineOf(route, this.deps.customAgents())
    // Antigravity 槽位登录期间 CredMan 处于临时清空调测窗口，跳过本次模型发现以避免误报 -32000 认证告警。
    if (spec?.nativeAntigravity === true && this.deps.agyLoginInProgress?.() === true) {
      return this.modelCache.get(route)?.length
        ? undefined
        : { kind: 'native-model-discovery-deferred', reason: 'sign-in-in-progress' }
    }
    const engine = this.engine(route)
    const probeDir = this.deps.probeCwd()
    let warning
    let retryAfterFailover = false
    try {
      const models = await engine.listModels({ cwd: probeDir, mcp: undefined, ...(fresh ? { fresh: true } : {}) })
      if (models?.some(model => model.id !== 'default')) {
        this.lastModelDiscoveryError?.delete?.(route)
        this.modelCacheStamps.set(route, externalHarnessConfigStamp({ route, spec }))
        this.modelCache.set(route, models.filter(model => model.id !== 'default')
          .map(model => ({
            provider: route,
            id: model.id,
            name: model.name ?? model.id,
            ...(model.reasoning ? { reasoning: model.reasoning } : {}),
            ...(route === 'local-cursor-cli' && model.cursorConfigOptions ? { cursorConfigOptions: model.cursorConfigOptions } : {}),
          })))
      } else if (stampChanged) {
        // 配置戳已变且引擎明确返回空列表，撤除过期目录缓存并清理旧戳。
        this.modelCache.delete(route)
        this.modelCacheStamps.delete(route)
      }
    } catch (error) {
      const mapped = spec?.nativeAntigravity === true ? toLlmError(error, { spec, engine }) : undefined
      if (spec?.nativeAntigravity === true && this.deps.agyLoginInProgress?.() === true && mapped?.code === 'LOCAL_AGENT_SIGNIN') {
        warning = this.modelCache.get(route)?.length
          ? undefined
          : { kind: 'native-model-discovery-deferred', reason: 'sign-in-in-progress' }
      } else if (!_retriedSignin && spec?.nativeAntigravity === true && mapped?.code === 'LOCAL_AGENT_SIGNIN') {
        const prevId = this.deps.agyAccountId?.()
        let nextId = await this.deps.ensureAgyAccountId?.().catch(() => undefined)
        if (!nextId || nextId === prevId) {
          const lastFailoverAt = this.agySigninFailoverAt?.get(route) ?? 0
          if (Date.now() - lastFailoverAt > 60_000 && typeof this.deps.failoverAgyAccount === 'function') {
            ;(this.agySigninFailoverAt ??= new Map()).set(route, Date.now())
            await this.deps.failoverAgyAccount(prevId, 'LOCAL_AGENT_SIGNIN', mapped.message).catch(() => undefined)
            nextId = this.deps.agyAccountId?.()
          }
        }
        if (nextId && nextId !== prevId) {
          this.modelCache.delete(route)
          engine?.clearModelCache?.()
          retryAfterFailover = true
        }
      }
      if (!retryAfterFailover && warning === undefined) {
        ;(this.lastModelDiscoveryError ??= new Map()).set(route, error)
        const code = error?.code
        this.deps.rt?.warn?.(
          'ds-bot: local agent %s model discovery failed (%s): %s',
          route,
          String(code ?? error?.name ?? 'error'),
          String(error?.message ?? error).slice(0, 240),
        )
        warning = {
          kind: 'native-model-discovery-failed',
          ...(Number.isInteger(code) && code >= -32768 && code <= -32000 ? { nativeCode: code } : {}),
        }
      }
    }
    const engineKeptAlive = this.engineInUse(engine, route)
    if (!engineKeptAlive) await engine.close?.().catch(() => {})
    if (engine.usesIsolatedCatalogWorker?.() === true || spec?.cwdPerProcess === true || !engineKeptAlive) {
      cleanupProbeDir(probeDir)
    }
    if (retryAfterFailover) {
      return this.askModels(route, { stampChanged, fresh: true, _retriedSignin: true })
    }
    return warning
  }

  dropModelCache(route) {
    if (route === undefined) {
      this.modelCache.clear()
      this.modelCacheStamps.clear()
      this.zcodeExactModels.clear()
      for (const driver of this.engines.values()) driver?.clearModelCache?.()
    } else {
      this.modelCache.delete(route)
      this.modelCacheStamps.delete(route)
      this.zcodeExactModels.delete(route)
      this.engines.get(route)?.clearModelCache?.()
    }
    this.cancelExactZcodeProbes(route, new LlmError('The ZCode exact model capability lookup was invalidated. No model prompt was submitted.', 'LOCAL_AGENT_MODEL'))
  }

  async onAgyAccountChanged(accountId) {
    this.dropModelCache('local-antigravity')
    const driver = this.engines.get('local-antigravity')
    if (driver !== undefined) {
      await driver.rotateAccount?.().catch(() => {})
    }
    for (const entry of [...this.live.values()]) {
      if (entry.dead || entry.spec?.nativeAntigravity !== true) continue
      if (accountId && entry.agyAccountId === accountId) continue
      const idle = entry.state === 'idle' && !entry.parked
        && entry.pending.size === 0 && entry.queue.length === 0 && entry.events.length === 0
      if (idle) {
        await this.closeLive(entry, { idle: true }).catch(() => {})
      } else {
        entry.closeAfterTurnForAccountSwap = true
      }
    }
  }

  async resolveModel(route, model, signal, requestedReasoningEffort) {
    const spec = engineOf(route, this.deps.customAgents())
    const savedNativeEffort = !spec?.nativeZcode && (spec?.kind === 'codex' || spec?.kind === 'acp') && model !== 'default' && model !== 'default[]' &&
      Object.values(this.deps.rt?.state?.bots ?? {}).some(bot =>
        bot.model === `${route}/${model}` && typeof bot.effort === 'string' && bot.effort !== '' ||
        bot.appliedModel === `${route}/${model}` && typeof bot.appliedEffort === 'string' && bot.appliedEffort !== '')
    if (savedNativeEffort && !this.modelCache.has(route)) {
      let timer
      try {
        await Promise.race([
          this.probeModels(route),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new LlmError('Native saved thinking-level capability lookup timed out; the original input is retained for recovery.', 'LOCAL_AGENT_MODEL')), 30_000)
          }),
        ])
      } finally { clearTimeout(timer) }
      if (!this.modelCache.get(route)?.length) {
        if (spec?.nativeAntigravity === true) {
          const rawErr = this.lastModelDiscoveryError?.get(route)
          const mappedErr = rawErr ? toLlmError(rawErr, { spec, engine: this.engines.get(route) }) : undefined
          if (mappedErr?.code === 'LOCAL_AGENT_SIGNIN') {
            const prevId = this.deps.agyAccountId?.()
            const nextId = await this.deps.ensureAgyAccountId?.().catch(() => undefined)
            if (nextId && nextId !== prevId) {
              this.modelCache.delete(route)
              this.engines.get(route)?.clearModelCache?.()
              let retryTimer
              try {
                await Promise.race([
                  this.askModels(route, { fresh: true }),
                  new Promise((_, reject) => { retryTimer = setTimeout(() => reject(new LlmError('Native saved thinking-level capability lookup timed out; the original input is retained for recovery.', 'LOCAL_AGENT_MODEL')), 30_000) }),
                ])
              } finally { clearTimeout(retryTimer) }
            }
            if (!this.modelCache.get(route)?.length) {
              const finalRaw = this.lastModelDiscoveryError?.get(route) ?? rawErr
              const finalMapped = finalRaw ? toLlmError(finalRaw, { spec, engine: this.engines.get(route) }) : mappedErr
              if (finalMapped?.code === 'LOCAL_AGENT_SIGNIN') {
                // v18.45.52: a sign-in failure during capability lookup happens before stream(), so tryAgyFailover
                // never ran. Hand it to the account manager (throttled per route) so an unrefreshable slot is retired
                // and the authenticated slot restored, instead of failing every turn forever.
                const lastFailoverAt = this.agySigninFailoverAt?.get(route) ?? 0
                if (Date.now() - lastFailoverAt > 60_000 && typeof this.deps.failoverAgyAccount === 'function') {
                  ;(this.agySigninFailoverAt ??= new Map()).set(route, Date.now())
                  const failedId = this.deps.agyAccountId?.()
                  await this.deps.failoverAgyAccount(failedId, 'LOCAL_AGENT_SIGNIN', finalMapped.message).catch(() => undefined)
                  const afterId = this.deps.agyAccountId?.()
                  if (afterId && afterId !== failedId) {
                    this.modelCache.delete(route)
                    this.engines.get(route)?.clearModelCache?.()
                    let signinTimer
                    try {
                      await Promise.race([
                        this.askModels(route, { fresh: true }),
                        new Promise((_, reject) => { signinTimer = setTimeout(() => reject(new LlmError('Native saved thinking-level capability lookup timed out; the original input is retained for recovery.', 'LOCAL_AGENT_MODEL')), 30_000) }),
                      ])
                    } catch { /* fall through to the strict check */ } finally { clearTimeout(signinTimer) }
                  }
                }
                if (!this.modelCache.get(route)?.length) throw finalMapped
              }
            }
          }
        }
        if (!this.modelCache.get(route)?.length) throw new LlmError('Native saved thinking-level capability lookup failed; the original input is retained for recovery.', 'LOCAL_AGENT_MODEL')
      }
    }
    let listed = (await this.listModels(route).catch(() => [])).find(entry => entry.id === model)
    // v18.45.46: an Antigravity re-login can change the served catalogue. When the saved effort is missing from the
    // cached entry, re-probe once (at most every 60 s per route, 30 s bound) instead of failing every turn on a stale
    // catalogue. The effort itself is never clamped or aliased.
    if (spec?.nativeAntigravity === true && requestedReasoningEffort !== undefined && model !== 'default'
        && !(listed?.reasoning?.efforts ?? []).some(effort => effort?.id === requestedReasoningEffort)
        && Date.now() - (this.agyCatalogRefreshAt?.get(route) ?? 0) > 60_000) {
      ;(this.agyCatalogRefreshAt ??= new Map()).set(route, Date.now())
      this.modelCache.delete(route)
      this.engines.get(route)?.clearModelCache?.()
      let refreshTimer
      try {
        await Promise.race([
          this.askModels(route, { fresh: true }),
          new Promise((_, reject) => { refreshTimer = setTimeout(() => reject(new LlmError('Antigravity catalogue refresh timed out; the original input is retained for recovery.', 'LOCAL_AGENT_MODEL')), 30_000) }),
        ])
      } catch { /* keep the strict check below */ } finally { clearTimeout(refreshTimer) }
      listed = (await this.listModels(route).catch(() => [])).find(entry => entry.id === model)
    }
    const cached = this.zcodeExactModels.get(route)?.get(model)
    let reasoning = spec?.nativeZcode ? cached?.reasoning : listed?.reasoning
    if (spec?.nativeZcode && requestedReasoningEffort !== undefined && model !== 'default') {
      const exact = cached ?? await this.exactZcodeCapabilities(route, model, spec, signal)
      if (!exact) throw new LlmError('ZCode did not confirm the exact model’s thinking-level catalogue. The original input is retained; no model prompt was submitted.', 'LOCAL_AGENT_MODEL')
      reasoning = exact.reasoning
    }
    const overrideWindow = this.deps.rt?.customContextWindowOf?.({ provider: route, model })
    const reportedWindow = this.windows.get(windowKey(route, model))
    const desktopTier = readDesktopContextWindow({ route, spec, model })
    let contextWindow = overrideWindow ?? spec?.contextWindow ?? reportedWindow
      ?? (route === 'local-codex-cli' ? undefined : desktopTier?.contextWindow)
      ?? DEFAULT_CONTEXT_WINDOW
    if (route === 'local-codex-cli' && overrideWindow === undefined && reportedWindow === undefined && spec?.contextWindow === undefined) {
      const cwd = this.deps.rt?.teamFolder?.()
      const cacheKey = JSON.stringify([model, cwd])
      let cachedWin = this.codexContexts.get(cacheKey)
      if (!cachedWin || cachedWin.until <= Date.now()) {
        const engine = this.engine(route)
        const value = engine.contextWindow(model, cwd)
          .catch(() => undefined)
          .finally(async () => {
            if (!this.engineInUse(engine, route)) await engine.close?.().catch(() => {})
          })
        cachedWin = { until: Date.now() + 60_000, value }
        this.codexContexts.set(cacheKey, cachedWin)
      }
      contextWindow = (await cachedWin.value) ?? desktopTier?.contextWindow ?? contextWindow
    }
    const supportsImage = spec?.kind !== 'acp' || this.engines.get(route)?.supportsImages?.() !== false
    return {
      provider: route,
      id: model,
      name: listed?.name ?? model,
      inputModalities: supportsImage ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      ...(reasoning?.efforts?.length ? { reasoning } : {}),
    }
  }

  async probeZcodeReasoning(route, model) {
    const spec = engineOf(route, this.deps.customAgents())
    if (!spec?.nativeZcode || model === 'default') return undefined
    const known = this.zcodeExactModels.get(route)?.get(model)
    return (known ?? await this.exactZcodeCapabilities(route, model, spec))?.reasoning
  }

  async exactZcodeCapabilities(route, model, spec, signal) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    signal?.throwIfAborted()
    const probes = this.zcodeExactProbes.get(route) ?? new Map()
    let probe = probes.get(model)
    if (!probe) {
      probe = { engine: this.deps.spawnEngine(spec.kind, route, spec), controller: new AbortController(), waiters: 0 }
      probe.releaseIfIdle = () => {
        if (!probe.finished || probe.waiters || this.zcodeExactProbes.get(route) !== probes) return
        probes.delete(model)
        if (!probes.size) this.zcodeExactProbes.delete(route)
      }
      probes.set(model, probe)
      this.zcodeExactProbes.set(route, probes)
      probe.pending = this.readExactZcodeCapabilities(route, model, probe)
      const release = async () => {
        await this.closeExactZcodeProbe(probe)
        probe.finished = true
        probe.releaseIfIdle()
      }
      void probe.pending.then(release, release)
    }
    const lifetime = probe.controller.signal
    const waitingSignal = signal ? AbortSignal.any([signal, lifetime]) : lifetime
    probe.waiters++
    try {
      const exact = await this.waitForExactZcodeProbe(probe.pending, waitingSignal)
      waitingSignal.throwIfAborted()
      return exact
    } finally {
      probe.waiters--
      probe.releaseIfIdle()
    }
  }

  async waitForExactZcodeProbe(operation, signal) {
    let cancel
    const cancelled = new Promise((_, reject) => {
      cancel = () => reject(signal.reason)
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([operation, cancelled])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  closeExactZcodeProbe(probe) {
    if (!probe.closing) {
      probe.closing = Promise.resolve().then(() => probe.engine.close?.()).catch(() => {
        console.error('ZCode exact model capability probe cleanup failed.')
      })
      this.zcodeExactClosures.add(probe.closing)
      void probe.closing.then(() => this.zcodeExactClosures.delete(probe.closing))
    }
    return probe.closing
  }

  cancelExactZcodeProbes(route, reason) {
    const current = this.zcodeExactProbes.get(route)
    const groups = route === undefined ? [...this.zcodeExactProbes.values()] : current ? [current] : []
    if (route === undefined) this.zcodeExactProbes.clear()
    else this.zcodeExactProbes.delete(route)
    for (const probes of groups) {
      for (const probe of probes.values()) {
        probe.controller.abort(reason)
        this.closeExactZcodeProbe(probe)
      }
    }
  }

  async readExactZcodeCapabilities(route, model, probe) {
    const { controller, engine } = probe
    const signal = controller.signal
    const probeDir = this.deps.probeCwd()
    const timer = setTimeout(() => {
      controller.abort(new LlmError('ZCode exact thinking-level capability lookup timed out. The original input is retained; no model prompt was submitted.', 'LOCAL_AGENT_MODEL'))
    }, 90_000)
    try {
      const catalog = await this.waitForExactZcodeProbe(
        engine.listModels({ cwd: probeDir, selectedModel: model, signal }),
        signal,
      )
      await this.waitForExactZcodeProbe(this.closeExactZcodeProbe(probe), signal)
      signal.throwIfAborted()
      const exact = catalog.find(choice => choice.id === model && choice.nativeZcodeExactModel === true)
      if (exact) {
        if (!this.zcodeExactModels.has(route)) this.zcodeExactModels.set(route, new Map())
        this.zcodeExactModels.get(route).set(model, exact)
      }
      return exact
    } finally {
      clearTimeout(timer)
      cleanupProbeDir(probeDir)
    }
  }

  // ---------------------------------------------------------------------------
  // Record & Context tracking (0.3.10 context steward + V136 checkpoints)

  recordOf(live, extra = {}) {
    const key = live.contextKey ?? live.sessionId
    const existing = this.deps.record(key) ?? {}
    const out = {
      ...existing,
      hostSessionId: live.sessionId,
      route: live.route,
      schedulerAudience: live.schedulerAudience,
      cliSessionId: live.cliSessionId,
      cwd: live.cwd,
      handedId: live.handed,
      promptHash: live.promptHash,
      model: live.model,
      ...(live.spec.nativeAntigravity === true ? {
        nativeConfig: live.nativeConfig,
        ...(live.agyAccountId ? {
          agyAccountId: live.agyAccountId,
          agySessionsByAccount: {
            ...existing.agySessionsByAccount,
            ...(live.cliSessionId ? {
              [live.agyAccountId]: {
                cliSessionId: live.cliSessionId,
                handedId: live.handed,
                promptHash: live.promptHash,
                model: live.model,
                nativeConfig: live.nativeConfig,
                defaultEffort: live.defaultEffort,
                effort: live.effort,
                updatedAt: Date.now(),
              },
            } : {}),
          },
        } : {}),
        ...(live.nativeQuestionOutcome ? { nativeQuestionOutcome: live.nativeQuestionOutcome } : {}),
      } : {}),
      ...(live.openCodeRecoveryDispatch ? { openCodeRecoveryDispatch: live.openCodeRecoveryDispatch } : {}),
      ...(live.dshRecoveryDispatch ? { dshRecoveryDispatch: live.dshRecoveryDispatch } : {}),
      ...(live.pooledPeerReceipts === true ? { pooledPeerReceipts: true } : {}),
      ...(live.unifiedBrain === true ? { unifiedBrain: true } : {}),
      ...(live.preemptedContinuations && Object.keys(live.preemptedContinuations).length > 0
        ? { preemptedContinuations: structuredClone(live.preemptedContinuations) }
        : {}),
      ...extra,
    }
    if (!live.preemptedContinuations || Object.keys(live.preemptedContinuations).length === 0) {
      delete out.preemptedContinuations
    }
    // 每个原生会话至多保留最近一次拒绝的原件编号。换件、换路或换会话即失效。
    if (!live.spec.nativeZcode || existing.cliSessionId !== live.cliSessionId || existing.route !== live.route ||
        existing.hostSessionId !== live.sessionId || out.zcodeRejectedInput !== out.handedId) delete out.zcodeRejectedInput
    if (live.defaultEffort !== undefined) out.defaultEffort = live.defaultEffort
    else delete out.defaultEffort
    if (live.effort !== undefined) out.effort = live.effort
    else delete out.effort
    if (live.context !== undefined) out.context = live.context
    else delete out.context
    if (live.compactions > 0) out.compactions = live.compactions
    else delete out.compactions
    if (live.runawayPoisonedCliSessionId && live.runawayPoisonedCliSessionId === live.cliSessionId) {
      out.runawayPoisonedCliSessionId = live.runawayPoisonedCliSessionId
    } else {
      delete out.runawayPoisonedCliSessionId
    }
    if (live.resetAgySavedSession === true && !live.cliSessionId && live.agyAccountId && out.agySessionsByAccount) {
      delete out.agySessionsByAccount[live.agyAccountId]
    }
    return out
  }

  observe(live, event) {
    const key = live.contextKey ?? live.sessionId
    if (event?.type === 'effort') {
      if (event.defaultEffort !== undefined) live.defaultEffort = event.defaultEffort
      live.effort = event.effort
      if (live.spec.nativeAntigravity === true) {
        live.nativeConfig = { defaultEffort: event.defaultEffort, effort: event.effort }
      }
      this.deps.saveRecord(key, this.recordOf(live))
      return
    }
    if (event?.type === 'context') {
      const reported = Number.isFinite(event.size) && event.size > 0 ? event.size : undefined
      const size = reported ?? live.context?.size
      live.context = Number.isFinite(event.used)
        ? { used: event.used, ...(size === undefined ? {} : { size }) }
        : { ...live.context, ...(size === undefined ? {} : { size }) }
      if (reported !== undefined) this.windows.set(windowKey(live.route, live.model), reported)
      if (this.deps.patchRecord) this.deps.patchRecord(key, { context: live.context })
      else this.deps.saveRecord(key, this.recordOf(live))
      return
    }
    if (event?.type === 'usage' && event.usage && (live.context?.used === undefined || live.context?.stale === true)) {
      const promptUsed = (event.usage.inputTokens ?? 0) + (event.usage.cacheReadTokens ?? 0) + (event.usage.cacheWriteTokens ?? 0)
      if (Number.isFinite(promptUsed) && promptUsed > 0) {
        const size = live.context?.size
        live.context = { used: promptUsed, ...(size === undefined ? {} : { size }) }
        if (this.deps.patchRecord) this.deps.patchRecord(key, { context: live.context })
        else this.deps.saveRecord(key, this.recordOf(live))
      }
      return
    }
    if (event?.type !== 'compaction') return
    if (event.status === 'started') {
      live.compacting = { before: live.context }
      live.context = { ...live.context, stale: true }
      return
    }
    const during = live.compacting
    live.compacting = undefined
    if (event.status !== 'completed') {
      if (during !== undefined && live.context?.stale === true) live.context = during.before
      return
    }
    live.compactions = (live.compactions ?? 0) + 1
    if (during === undefined) live.context = { ...live.context, stale: true }
    if (live.spec.kind === 'acp') live.promptHash = undefined
    this.deps.saveRecord(key, this.recordOf(live))
  }

  bestPersistedContextRecord(id) {
    const records = this.deps.rt?.state?.localAgents?.sessions ?? {}
    let bestHuman, bestAny
    for (const [rKey, rec] of Object.entries(records)) {
      if (!rec || rec.hostSessionId !== id) continue
      const stamp = Number(rec.nativeCheckpoint?.deliveredAt ?? rec.nativeCheckpoint?.updatedAt ?? rec.nativeCheckpoint?.at ?? 0) * 2 + (rec.context?.used !== undefined ? 1 : 0)
      if (rec.schedulerAudience === 'human' || rec.schedulerAudience === 'public' || rec.schedulerAudience === undefined) {
        if (!bestHuman || stamp >= bestHuman.stamp) bestHuman = { key: rKey, rec, stamp }
      }
      if (!bestAny || stamp >= bestAny.stamp) bestAny = { key: rKey, rec, stamp }
    }
    return { bestHuman, bestAny }
  }

  resolveContextEntry(sessionId) {
    const id = String(sessionId)
    const activeKey = this.activeContext.get(id)
    const activeLive = activeKey !== undefined ? this.live.get(activeKey) : undefined
    const runningLive = activeLive !== undefined && !activeLive.dead && activeLive.state !== 'idle'
      ? activeLive
      : [...this.live.values()].find(entry => entry.sessionId === id && !entry.dead && entry.state !== 'idle')
    const humanLive = [...this.live.values()].find(entry => entry.sessionId === id && !entry.dead && entry.schedulerAudience === 'human')
    const live = runningLive
      ?? humanLive
      ?? (activeLive !== undefined && !activeLive.dead ? activeLive : undefined)
      ?? this.live.get(id)
      ?? [...this.live.values()].find(entry => entry.sessionId === id && !entry.dead)
    let key = live?.contextKey ?? id
    let record = live === undefined ? this.deps.record(id) : undefined
    if (live === undefined && record === undefined) {
      const { bestHuman, bestAny } = this.bestPersistedContextRecord(id)
      const activeRec = activeKey !== undefined ? this.deps.record(activeKey) : undefined
      if (bestHuman) {
        key = bestHuman.key
        record = bestHuman.rec
      } else if (activeRec) {
        key = activeKey
        record = activeRec
      } else if (bestAny) {
        key = bestAny.key
        record = bestAny.rec
      }
    }
    return { id, key, live, record }
  }

  contextOf(sessionId) {
    let { id, live, record } = this.resolveContextEntry(sessionId)
    // 若当前仅剩空闲的后台同事队列 live，而持久化记录里已有用户主对话 human 上下文，优先展示主对话上下文避免面板百分比乱跳
    if (live !== undefined && live.state === 'idle' && live.schedulerAudience !== undefined && live.schedulerAudience !== 'human') {
      const { bestHuman } = this.bestPersistedContextRecord(id)
      if (bestHuman?.rec?.context?.used !== undefined) {
        live = undefined
        record = bestHuman.rec
      }
    }
    const context = live?.context ?? record?.context
    const compactions = live?.compactions ?? record?.compactions ?? 0
    const route = live?.route ?? record?.route
    const model = live?.model ?? record?.model
    const override = this.deps.rt?.customContextWindowOf?.({ sessionId: id, provider: route, model })
    const specForCtx = live?.spec ?? (route ? engineOf(route, this.deps.customAgents()) : undefined)
    const desktopWin = route ? readDesktopContextWindow({ route, spec: specForCtx, model })?.contextWindow : undefined
    const isMiniMaxCtx = specForCtx?.nativeMiniMax === true || route === 'local-minimax-code'
    const reportedSize = isMiniMaxCtx && desktopWin !== undefined && context?.size !== undefined && context.size < desktopWin
      ? desktopWin
      : context?.size
    const effectiveSize = override ?? reportedSize ?? desktopWin
    if (context === undefined && compactions === 0 && override === undefined && desktopWin === undefined) return undefined
    return {
      ...(context?.stale === true || context?.used === undefined ? {} : { used: context.used }),
      ...(effectiveSize === undefined ? {} : { size: effectiveSize }),
      compactions,
    }
  }

  // 在同会话、同后端、同受众下复用干净的持久化原生会话，避免空闲关闭后反复新开 :queue: 会话引发门闩重锁。
  resumableAudienceContext(sessionId, route, audience) {
    const records = this.deps.rt?.state?.localAgents?.sessions ?? {}
    let best
    for (const [key, record] of Object.entries(records)) {
      if (!record || record.hostSessionId !== sessionId || record.route !== route || !record.cliSessionId) continue
      if (record.schedulerAudience !== audience) continue
      if (record.startUncertain === true || Object.keys(record.nativeOutbox ?? {}).length > 0) continue
      if (record.failedPublicApi || record.dshPublicFailure) continue
      const current = this.live.get(key)
      if (current) {
        if (current.drainingCancelled && current.state === 'idle' && current.waiters.length === 0) {
          current.events.length = 0
          current.drainingCancelled = false
        }
        if (current.parked || (current.state !== 'idle' && current.state !== 'stopping') || current.pending.size || current.queue.length || (current.state === 'idle' && current.events.length) || current.agyQuestion?.receipt.cardId) continue
      }
      const stamp = Number(record.nativeCheckpoint?.deliveredAt ?? record.nativeCheckpoint?.updatedAt ?? record.nativeCheckpoint?.at ?? 0)
      if (!best || stamp >= best.stamp) best = { key, stamp }
    }
    return best?.key
  }

  // ---------------------------------------------------------------------------
  // The live bridge for one DS Bot Session.

  cursorToolNames(options) {
    return JSON.stringify(this.deps.toolsFor(options).map(tool => tool.name).sort())
  }

  handedMessage(messages) {
    return [...messages].reverse().find(message => message.role === 'tool'
      || message.role === 'user' && ['user', 'user-question-reply', 'schedule', 'bot', 'tool-jobs', 'repeat-tool-reminder'].includes(message.source?.kind))
  }

  completedHumanContext(sessionId, route, messages, { allowResumeFallback = false } = {}) {
    const records = this.deps.rt?.state?.localAgents?.sessions ?? {}
    let latest
    for (const [key, record] of Object.entries(records)) {
      if (record.hostSessionId !== sessionId || record.route !== route || !record.cliSessionId || record.schedulerAudience !== 'human') continue
      const checkpoint = record.nativeCheckpoint
      const receipt = checkpoint?.receipt
      const proof = checkpoint?.hostReceipt
      const isUnifiedReceiptLane = receipt?.lane === 'public'
        || record.unifiedBrain === true
        || (typeof receipt?.lane === 'string' && (receipt.lane.startsWith('exchange:') || receipt.lane.startsWith('work:') || receipt.lane.startsWith('relay:')))
      if (checkpoint?.state !== 'delivered' || receipt?.sessionId !== sessionId || receipt.contextKey !== key
          || !isUnifiedReceiptLane || proof?.durable !== true || proof.receiptId !== receipt.id
          || !Number.isSafeInteger(proof.seq)) continue
      const owner = checkpoint.nativePermissionResult
      const ownerBound = owner?.version === 1 && owner.sessionId === sessionId && owner.contextKey === key
        && owner.inputTurnId === checkpoint.inputTurnId
      if (record.handedId !== receipt.handedId && !(ownerBound && record.handedId === owner.originalInputId)) continue
      const humanInputId = checkpoint.humanInputId ?? (ownerBound ? owner.originalInputId : undefined)
      const human = allowResumeFallback || record.unifiedBrain === true || checkpoint.humanInputId === receipt.handedId || messages.some(message =>
        (message.id === receipt.handedId || typeof humanInputId === 'string' && message.id === humanInputId)
          && message.role === 'user' && (
            ['user', 'user-question-reply', 'schedule'].includes(message.source?.kind)
            || (message.source?.kind === 'bot' && message.source.unifiedBrain === true)
          ))
      if (human && (!latest || proof.seq > latest.seq)) latest = { key, seq: proof.seq, record }
    }
    if (!latest && allowResumeFallback) {
      for (const [key, record] of Object.entries(records)) {
        if (record.hostSessionId !== sessionId || record.route !== route || !record.cliSessionId || record.schedulerAudience !== 'human') continue
        if (record.startUncertain || Object.keys(record.nativeOutbox ?? {}).length) continue
        const updatedAt = Number.isFinite(record.nativeCheckpoint?.updatedAt) ? record.nativeCheckpoint.updatedAt : 0
        if (!latest || updatedAt >= latest.seq) latest = { key, seq: updatedAt, record }
      }
    }
    if (!latest) return undefined
    const current = this.live.get(latest.key)
    if (latest.record.startUncertain || Object.keys(latest.record.nativeOutbox ?? {}).length
        || current && (current.parked || current.state !== 'idle' || current.pending.size || current.queue.length || current.events.length)) return undefined
    return latest.key
  }

  async openCodeHumanContext(sessionId, options, admitted, completedKey) {
    if (options.provider !== 'local-opencode' || !this.deps.rt?.isBotSession?.(sessionId)
        || this.deps.rt.groupOwners.get(sessionId)) return completedKey
    const preset = this.deps.presetFor(sessionId)
    if (!openCodePublicFailurePreset(preset)) return completedKey
    const agent = await this.deps.rt.resolveAgent(sessionId)
    const events = agent.session.snapshotEvents()
    const records = this.deps.rt.state.localAgents.sessions
    const owner = this.deps.rt.selfOf(sessionId)
    const result = failedPublicContext({ events, records, sessionId, owner, inputId: admitted?.id, completedKey })
    if (result.key) return result.key
    if (result.alreadyFailed) throw new LlmError('This OpenCode original already ended with a native API error. Its native record and any tool effects remain available for review.', 'NATIVE_PUBLIC_ORIGINAL_ALREADY_FAILED')
    if (result.failed || (preset === 'read-only' && result.unverifiedPriorContext)) {
      const recovery = !options.signal?.aborted && options.schedulerContext === undefined && !options.nativeDelivery?.control
        ? independentPublicRecovery({
          events, records, sessionId, owner, model: options.model,
          cwd: await realpath(await this.deps.cwdFor(sessionId)), inputId: admitted?.id,
          admittedIds: options.nativeDelivery?.admittedIds, lane: options.schedulerLane ?? 'public',
          audience: options.schedulerAudience, provedFailure: result.failed,
        })
        : undefined
      if (recovery) { this.openCodePublicRecoveries.set(recovery.key, recovery); return recovery.key }
      const old = result.previousPublicCompletion
      const reference = old ? ' Previous completed public record #' + old.seq + ', time ' + old.time + ', SHA256 ' + old.bodySHA256 + '.' : ''
      throw new LlmError('The earlier OpenCode native context requires review. Retained public history remains available; no original or tool was replayed.' + reference, 'NATIVE_PUBLIC_CONTEXT_CHANGED')
    }
    return undefined
  }

  async retainOpenCodePublicFailure(live, options, error, publicError) {
    if (live.route !== 'local-opencode' || options.signal?.aborted || this.deps.rt?.groupOwners?.get(live.sessionId)) return
    let owner
    try { owner = live.engine.openCodeOwnerOf(live.engineSession); owner.openCodeProject.check() } catch { return }
    const input = (options.messages ?? []).find(message => message.id === live.humanInputId)
    const receipt = publicApiFailure({
      live, input, error, publicError, owner: this.deps.rt.selfOf(live.sessionId), caps: owner.caps,
      preset: this.deps.presetFor(live.sessionId), aborted: options.signal?.aborted,
    })
    if (!receipt) return
    const key = live.contextKey ?? live.sessionId, record = this.deps.record(key)
    if (record?.cliSessionId !== receipt.nativeSessionId || record.handedId !== receipt.handedId) return
    this.deps.saveRecord(key, { ...record, failedPublicApi: receipt })
    await this.deps.flushRecords?.()
  }

  async managedDshRecovery(sessionId, options, input, completedKey) {
    if (input?.source?.kind !== 'user' || options.signal?.aborted || options.schedulerContext !== undefined
        || options.nativeDelivery?.control !== undefined || options.nativeDelivery?.admittedIds?.length !== 1
        || options.nativeDelivery.admittedIds[0] !== input.id || !this.deps.rt?.isBotSession?.(sessionId)
        || this.deps.rt.groupOwners.get(sessionId)) return undefined
    const records = this.deps.rt.state.localAgents.sessions
    const matched = Object.entries(records).filter(([, record]) => record.hostSessionId === sessionId
      && record.route === options.provider && record.schedulerAudience === 'human' && record.cliSessionId
      && (record.handedId || record.dshPublicFailure || record.dshRecoveryDispatch))
    if (matched.length === 0) return undefined
    let hasDshRoot = false
    try { hasDshRoot = Boolean(dshProjectRoot(engineOf(options.provider, this.deps.customAgents()), nativeHarnessRoot(), this.deps.findExecutable)) } catch { return undefined }
    if (!hasDshRoot) return undefined
    const agent = await this.deps.rt.resolveAgent(sessionId)
    const events = agent.session.snapshotEvents()
    const owner = this.deps.rt.selfOf(sessionId)
    const current = dshOriginalTurn(events, input.id)
    const unsettled = () => new LlmError('An earlier DSH original could not be verified as settled. Its original history is retained for review.', 'NATIVE_DSH_UNSETTLED_CONTEXT')
    const duplicate = () => new LlmError('This DSH original already has a retained native dispatch. View its original result before starting independent work.', 'NATIVE_DSH_ORIGINAL_ALREADY_HANDED')
    const retained = matched.some(([, record]) => record.dshPublicFailure || record.dshRecoveryDispatch)
    if (!current || !owner) {
      if (retained) throw unsettled()
      return undefined
    }
    let latest
    for (const [key, record] of matched) {
      const marker = record.dshPublicFailure
      const dispatch = record.dshRecoveryDispatch
      if (marker?.inputId === input.id || dispatch?.inputId === input.id) throw duplicate()
      const earlier = marker ? dshOriginalTurn(events, marker.inputId)
        : dispatch ? dshOriginalTurn(events, dispatch.inputId)
          : dshOriginalTurn(events, record.handedId, { acceptToolHandoff: true })
      if (!earlier) {
        if (marker || dispatch) throw unsettled()
        continue
      }
      const result = earlier.end?.data?.reason
      const legacyFailure = !marker && !dispatch && result?.kind === 'error'
        && result.error?.code === 'LOCAL_AGENT_ERROR' && /^Internal error: turn failed: .+ \(JSON-RPC -32603\)$/s.test(result.error.message)
      if (!legacyFailure && !marker && !dispatch) continue
      if (earlier.claim.seq === current.claim.seq) throw duplicate()
      if (earlier.claim.seq > current.claim.seq || !earlier.end || earlier.end.seq >= current.claim.seq
          || record.startUncertain || Object.keys(record.nativeOutbox ?? {}).length || record.nativeCheckpoint?.pendingCalls?.length
          || record.nativeCheckpoint?.queuedInputs) throw unsettled()
      if (dispatch && (dispatch.version !== 1 || dispatch.nativeId !== record.cliSessionId)) throw unsettled()
      if (marker) {
        if (marker.version !== 1 || marker.contextKey !== key || marker.owner !== owner
            || marker.nativeId !== record.cliSessionId || marker.handedId !== record.handedId
            || result?.kind !== 'error' || result.error?.code !== marker.hostCode
            || dshFailureHash(result.error?.message) !== marker.hostErrorSHA256) throw unsettled()
      } else if (legacyFailure) {
        const cwd = await realpath(await this.deps.cwdFor(sessionId))
        if (record.cwd !== cwd || !bindConversationScope(this.deps.rt, { sessionId, contextKey: key, cliSessionId: record.cliSessionId }, cwd, 'dsh')) throw unsettled()
      } else {
        if (result?.kind !== 'completed') throw unsettled()
        continue
      }
      if (!latest || latest.seq < earlier.end.seq) latest = { key, seq: earlier.end.seq, nativeId: record.cliSessionId }
    }
    if (!latest) return undefined
    if (current.end) throw duplicate()
    const completed = records[completedKey]
    if (completed?.nativeCheckpoint?.hostReceipt?.seq > latest.seq && completed.cliSessionId !== latest.nativeId) return { key: completedKey }
    const key = `${sessionId}:queue:${createHash('sha256').update(JSON.stringify(['dsh-after-settled-error-v1', sessionId, owner, input.id])).digest('hex').slice(0, 24)}`
    if (records[key]) throw new LlmError('The independent DSH context already has a retained record.', 'NATIVE_DSH_ORIGINAL_ALREADY_HANDED')
    return { key, independent: { inputId: input.id, oldNativeId: latest.nativeId, failedEndSeq: latest.seq } }
  }

  async retainManagedDshFailure(live, options, event, failure) {
    const nativeId = event.dshSettledError?.nativeId
    const session = live.engineSession
    const inputId = live.humanInputId
    const input = (options.messages ?? []).find(message => message.id === inputId)
    if (!nativeId || !live.dshProject || nativeId !== session?.acpSessionId || nativeId !== live.cliSessionId
        || live.schedulerAudience !== 'human' || live.schedulerLane !== 'public' || input?.source?.kind !== 'user'
        || live.nativePermissionResult?.originalInputId !== inputId || options.signal?.aborted
        || live.pending.size || live.queue.length || live.events.length || session.nativePermissions?.size
        || [...session.toolCalls.values()].some(call => !['completed', 'failed', 'cancelled'].includes(call.status))
        || this.deps.rt?.groupOwners?.get(live.sessionId)) return
    const key = live.contextKey
    const owner = this.deps.rt.selfOf(live.sessionId)
    const record = this.deps.record(key)
    if (!owner || record?.cliSessionId !== nativeId || record.handedId !== live.handed) return
    live.dshFailedPublic = true
    const failureReceipt = {
      version: 1, contextKey: key, owner, inputId, nativeId, handedId: live.handed,
      hostCode: failure.code, hostErrorSHA256: dshFailureHash(failure.message),
    }
    this.deps.saveRecord(key, { ...record, dshPublicFailure: failureReceipt })
    await this.deps.flushRecords?.()
  }

  agyQuestionOwner(sessionId) {
    const rt = this.deps.rt
    const owner = rt?.chatOwners?.get(sessionId)
    return owner && !rt.groupOwners.has(sessionId) && rt.chatOf(owner) === sessionId ? owner : undefined
  }

  agyQuestionCall(sessionId, callId) {
    if (typeof callId !== 'string') return
    const matches = [...this.live.values()].filter(value => value.sessionId === sessionId
      && value.spec.nativeAntigravity === true && value.agyQuestion?.receipt.callId === callId)
    if (matches.length === 1) return matches[0]
  }

  bindAgyQuestionCard(sessionId, card) {
    const live = this.agyQuestionCall(sessionId, card.callId)
    return live && bindAgyCard(live, this.agyQuestionOwner(sessionId), card)
  }

  rejectAgyQuestionCard(sessionId, card) {
    const live = this.agyQuestionCall(sessionId, card.callId)
    if (live) rejectAgyCard(live, card)
  }

  commitAgyQuestionCard(sessionId, card, result) {
    const live = this.agyQuestionCall(sessionId, card.callId)
    if (!live) return
    commitAgyCard(live, this.agyQuestionOwner(sessionId), card, result, (outcome) => {
      const record = this.deps.record(live.contextKey)
      if (record?.hostSessionId !== sessionId || record.cliSessionId !== outcome.nativeSessionId) return
      live.nativeQuestionOutcome = outcome
      this.deps.saveRecord(live.contextKey, { ...record, nativeQuestionOutcome: outcome })
    })
  }

  async liveFor(options, explicitPreset) {
    const sessionId = String(options.sessionId)
    if (options.schedulerQueued || options.schedulerContext) this.queueScoped.add(sessionId)
    if (this.deps.record(sessionId)?.startUncertain === true) this.queueScoped.add(sessionId)
    const aside = nativeAsideFor(options)
    const explicit = options.schedulerContext
    if (explicit !== undefined && explicit !== sessionId && !String(explicit).startsWith(`${sessionId}:queue:`) && explicit !== aside?.contextKey) {
      throw new LlmError('native continuation belongs to another session', 'INVALID_REQUEST')
    }
    const admitted = [...(options.messages ?? [])].reverse().find(message => message.role === 'user'
      && ['user', 'user-question-reply', 'schedule', 'bot', 'tool-jobs', 'repeat-tool-reminder'].includes(message.source?.kind))
    const audience = options.schedulerAudience ?? options.schedulerLane ?? 'public'
    const scoped = this.queueScoped.has(sessionId) || options.schedulerAudience !== undefined
    const affinity = nativeInputAffinity(sessionId, audience, options.schedulerLane ?? 'public', admitted?.id)
    let contextKey = explicit ?? this.inputContexts.get(affinity)
    const cardOrigin = admitted?.source?.nativeAgyQuestion
    if (cardOrigin !== undefined) {
      const questionLive = this.live.get(cardOrigin?.contextKey)
      const claimed = questionLive?.spec.nativeAntigravity === true && await claimAgyAnswer(
        questionLive, options, admitted, () => this.agyQuestionOwner(sessionId),
        () => this.deps.agyQuestionPolicy(sessionId), () => this.deps.presetFor(sessionId))
      if (!claimed) throw new LlmError(agyQuestionFailure, 'NATIVE_QUESTION_CONTEXT_UNVERIFIED')
      contextKey = questionLive.contextKey
      this.inputContexts.set(affinity, contextKey)
    }
    let dshIndependent
    const providerPoolHash = createHash('sha256').update(String(options.provider ?? '')).digest('hex').slice(0, 8)
    const isPeerAudience = typeof audience === 'string' && (audience.startsWith('exchange:') || audience.startsWith('work:') || audience.startsWith('relay:'))
    const isPooledPeerReceipt = !aside && explicit === undefined && options.nativeDelivery?.control === undefined
      && admitted?.source?.kind === 'bot' && ['reply', 'report', 'stopped'].includes(admitted.source.role)
      && isPeerAudience
    const hasExactPeerAudience = !isPooledPeerReceipt && !aside && explicit === undefined
      && isPeerAudience
      && (
        [...this.live.values()].some(value => !value.dead && !value.pooledPeerReceipts && value.sessionId === sessionId && value.schedulerAudience === audience && value.route === options.provider)
        || (options.provider !== 'local-opencode' && this.resumableAudienceContext(sessionId, options.provider, audience) !== undefined)
      )
    const isPooledPeerRequest = !isPooledPeerReceipt && !hasExactPeerAudience
      && !aside && explicit === undefined && options.nativeDelivery?.control === undefined
      && admitted?.source?.kind === 'bot' && admitted.source.role === 'request'
      && isPeerAudience
    const peerPoolBase = isPooledPeerReceipt
      ? `${sessionId}:queue:peer-receipts-${providerPoolHash}`
      : isPooledPeerRequest
        ? `${sessionId}:queue:peer-requests-${providerPoolHash}`
        : undefined
    const peerPoolCandidates = peerPoolBase !== undefined
      ? [peerPoolBase, `${peerPoolBase}-s2`, `${peerPoolBase}-s3`]
      : []
    let pooledPeerReceipts = false
    if (contextKey === undefined) {
      const isolateForApproval = audience === 'human' && this.hasParkedKickoffApproval(sessionId)
      for (const candidatePoolKey of peerPoolCandidates) {
        const poolLive = this.live.get(candidatePoolKey)
        if (poolLive?.drainingCancelled && poolLive.state === 'idle' && poolLive.waiters.length === 0) {
          poolLive.events.length = 0
          poolLive.drainingCancelled = false
        }
        const poolRec = this.deps.record(candidatePoolKey)
        const poolLiveReady = !poolLive || (!poolLive.dead && poolLive.route === options.provider && poolLive.state === 'idle'
          && !poolLive.parked && poolLive.pending.size === 0 && poolLive.queue.length === 0 && poolLive.events.length === 0
          && !poolLive.agyQuestion?.receipt.cardId)
        const poolRecReady = !poolRec || (poolRec.route === options.provider && !poolRec.startUncertain
          && poolRec.nativeCheckpoint?.state !== 'preempted-idle'
          && Object.keys(poolRec.nativeOutbox ?? {}).length === 0)
        if (poolLiveReady && poolRecReady) {
          contextKey = candidatePoolKey
          pooledPeerReceipts = true
          if (poolLive) {
            poolLive.schedulerAudience = audience
            poolLive.schedulerLane = options.schedulerLane ?? 'public'
            poolLive.pooledPeerReceipts = true
          }
          break
        }
      }
      if (contextKey === undefined) {
        const reusable = !isolateForApproval && scoped && [...this.live.values()].find((value) => {
          if (value.drainingCancelled && value.state === 'idle' && value.waiters.length === 0) {
            value.events.length = 0
            value.drainingCancelled = false
          }
          const laneMatch = audience === 'human' ? true : value.schedulerLane === (options.schedulerLane ?? 'public')
          return value.sessionId === sessionId && value.schedulerAudience === audience && laneMatch
            && value.route === options.provider && !value.dead && (value.state === 'idle' || value.state === 'stopping')
            && !value.parked && !value.dshFailedPublic
            && value.pending.size === 0 && value.queue.length === 0
            && (value.state === 'stopping' || value.events.length === 0)
            && !value.agyQuestion?.receipt.cardId
        })
        const isHumanResume = admitted?.source?.kind === 'bot'
          && admitted.source.role === 'resume'
          && admitted.source.resumed === true
          && admitted.source.audience === 'user'
        const isUnifiedRoomTurn = admitted?.source?.kind === 'bot'
          && admitted.source.role === 'room'
          && admitted.source.unifiedBrain === true
        const isUnifiedPeerOrScheduleTurn = audience === 'human' && (
          (admitted?.source?.kind === 'bot' && admitted.source.unifiedBrain === true)
          || admitted?.source?.kind === 'schedule'
        )
        const publicHuman = !aside && !isolateForApproval && audience === 'human' && (options.schedulerLane ?? 'public') === 'public'
          && (['user', 'user-question-reply'].includes(admitted?.source?.kind) || isHumanResume)
        // v18.43：跨 7 种本地 CLI/ACP Harness（Antigravity/Codex/ZCode/MiniMax/Cursor/OpenCode/DSH）全通道物理单大脑复用：
        // 内部群、同事请求/回执与定时任务（unifiedBrain）全部接续该主 Session 唯一的 human 主上下文，
        // 零新建 peer-requests/peer-receipts 裂解脑、零左右脑互搏失忆、零二次过门闩。
        const publicHumanOrUnified = publicHuman || (!aside && !isolateForApproval && audience === 'human' && (isUnifiedRoomTurn || isUnifiedPeerOrScheduleTurn))
        const completedKey = publicHumanOrUnified ? this.completedHumanContext(sessionId, options.provider, options.messages ?? [], { allowResumeFallback: isHumanResume || isUnifiedRoomTurn || isUnifiedPeerOrScheduleTurn }) : undefined
        const humanKey = publicHuman ? await this.openCodeHumanContext(sessionId, options, admitted, completedKey) : (publicHumanOrUnified ? completedKey : undefined)
        const dshRecovery = publicHuman && options.provider?.startsWith('local-acp-')
          ? await this.managedDshRecovery(sessionId, options, admitted, completedKey)
          : undefined
        dshIndependent = dshRecovery?.independent
        const persistedKey = !aside && !isolateForApproval && scoped && !dshRecovery && !humanKey && !reusable && options.provider !== 'local-opencode'
          ? this.resumableAudienceContext(sessionId, options.provider, audience)
          : undefined
        const defaultUnifiedKey = publicHumanOrUnified && scoped && options.provider !== 'local-opencode'
          ? `${sessionId}:queue:unified-brain-${providerPoolHash}`
          : undefined
        contextKey = dshRecovery?.key ?? humanKey ?? reusable?.contextKey ?? persistedKey ?? defaultUnifiedKey ?? (scoped
          ? `${sessionId}:queue:${createHash('sha256').update(affinity).digest('hex').slice(0, 24)}` : sessionId)
      }
      this.inputContexts.set(affinity, contextKey)
      if (isolateForApproval) {
        options = { ...options, approvalIsolation: { forInput: admitted?.id, reason: 'An earlier kickoff is awaiting its own approval; this is an independent read-only request.' } }
      }
    }
    if (!aside) this.activeContext.set(sessionId, contextKey)
    // 同一会话并发到达的维护和业务请求共用一次换号。等待后重取当前连接与持久化收据。
    const renewal = this.loginRenewals.get(contextKey) ?? this.closingLives.get(contextKey)
    if (renewal) {
      await renewal
      if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
      return this.liveFor(options, explicitPreset)
    }
    let live = this.live.get(contextKey)
    const record = this.deps.record(contextKey)
    const originalAlone = explicit === undefined && options.nativeDelivery?.control === undefined && admitted?.id !== undefined
      && options.nativeDelivery?.admittedIds?.length === 1 && options.nativeDelivery.admittedIds[0] === admitted.id
    if (options.provider === 'local-opencode' && originalAlone && record?.route === 'local-opencode'
        && (record.failedPublicApi?.originalInputId === admitted.id || record.openCodeRecoveryDispatch?.inputId === admitted.id)) {
      throw new LlmError('This OpenCode original already has a native handoff record. Review its original evidence before deciding on any next action.', 'NATIVE_PUBLIC_ORIGINAL_ALREADY_HANDED')
    }
    if (originalAlone && record?.dshPublicFailure?.inputId === admitted.id) {
      throw new LlmError('This DSH original already ended in its native session. The original history is retained.', 'NATIVE_DSH_ORIGINAL_ALREADY_HANDED')
    }
    if (originalAlone && record?.dshRecoveryDispatch?.inputId === admitted.id && (!live || live.state === 'idle')) {
      throw new LlmError('This independent DSH original already has a native handoff. Review its original result.', 'NATIVE_DSH_ORIGINAL_ALREADY_HANDED')
    }
    if (record?.startUncertain === true) throw new LlmError('The previous native turn/start acceptance is unknown. Inspect that native thread; the original request was not replayed.', 'NATIVE_START_UNCERTAIN')
    const route = options.provider
    const routeSwitched = record?.route !== undefined && record.route !== route
    const isSharedPeerPoolKey = typeof contextKey === 'string'
      && (contextKey.includes(':queue:peer-requests-') || contextKey.includes(':queue:peer-receipts-'))
      && isPeerAudience
    const pooledReuse = pooledPeerReceipts || isSharedPeerPoolKey || ((isPooledPeerReceipt || isPooledPeerRequest) && (record?.pooledPeerReceipts === true || live?.pooledPeerReceipts === true))
    if (!routeSwitched && !pooledReuse && options.schedulerAudience !== undefined && (record?.schedulerAudience !== undefined && record.schedulerAudience !== audience
        || live?.schedulerAudience !== undefined && live.schedulerAudience !== audience)) {
      throw new LlmError('Native session belongs to another audience', 'NATIVE_CONTEXT_MISMATCH')
    }
    if (explicit !== undefined && record?.cliSessionId && record.schedulerAudience === undefined
        && options.schedulerAudience !== undefined && record.nativeCheckpoint?.state !== 'completed'
        && !Object.keys(record.nativeOutbox ?? {}).length && !options.nativeDelivery?.control?.source?.nativeDelivery) {
      throw new LlmError('Legacy native session has no verified audience; preserve the original for recovery', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    const desiredPreset = explicitPreset ?? (aside ? 'read-only' : route === 'local-cursor-cli' ? undefined : this.deps.presetFor?.(sessionId))
    const specPreview = engineOf(route, this.deps.customAgents())
    const currentAgyAccountId = specPreview?.nativeAntigravity === true
      ? (await this.deps.ensureAgyAccountId?.().catch(() => undefined) ?? this.deps.agyAccountId?.() ?? undefined)
      : undefined
    // 选账号可能跨过另一次开关会话。重新按当前归属核对，不能覆盖已经创建的连接。
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (live !== this.live.get(contextKey) || this.closingLives.has(contextKey)) return this.liveFor(options, explicitPreset)
    let forceResetFromLive = false
    if (live !== undefined && !live.dead && live.route === route) {
      if (live.engineSession?.dead === true) {
        this.rollbackUnread(live, sessionId)
        live.engineSession = undefined
        live.pumpToken = {}
        live.events.length = 0
        if (live.spec.kind === 'codex' || live.route === 'local-cursor-cli' || live.spec.nativeAntigravity === true) live.state = 'idle'
      }
      if (live.drainingCancelled && live.state === 'idle') {
        // ACP 在 waitForPrompt 内等本次取消收据并隔离迟到通知。入口再轮询会耗尽下一条输入的时限。
        live.events.length = 0
        live.drainingCancelled = false
      }
      // 若上一原生回合在非交互式宿主工具挂起（suspended）期间被 steer/cancel 外部中止（drain 已退出未调 stopTurn），
      // 须清理其孤儿非停放 pending 并切入 stopping 排干旧回合延迟吐出的 TURN_ABORTED_BY_USER，
      // 严禁新回合带着旧 pending / 旧 inputTurnId 撞上旧取消错误而直接吞掉用户消息。
      if (live.state === 'suspended' && (live.spec.nativeAntigravity === true || live.route === 'local-cursor-cli' || live.spec.kind === 'acp')) {
        const hasAbortedEvent = live.events.some(ev => (ev?.turnId === undefined || ev.turnId === live.inputTurnId)
          && ev.type === 'error' && (ev.error?.code === 'TURN_ABORTED_BY_USER' || ev.error?.code === 'ABORTED'))
        const onlyNonInteractivePending = [...live.pending.values()].every(entry => !entry?.nativeParking
          && !entry?.nativePermissionRequest
          && ![APPROVE_TOOL, 'ask_user', 'show_view', 'browser_handoff', 'computer_handoff'].includes(entry?.name))
        const suspendedTurnAborted = live.engineSession?.activeToolAudit?.stopped === true
          || hasAbortedEvent
          || (live.pending.size > 0 && onlyNonInteractivePending && !this.isNativeEngineActive(live))
        if (suspendedTurnAborted && onlyNonInteractivePending) {
          const orphanReason = 'The previous suspended native turn was cancelled before its host tool calls completed.'
          for (const [id, pending] of live.pending.entries()) {
            if (pending?.nativeParking) continue
            live.pending.delete(id)
            pending.resolve?.({ text: orphanReason, isError: true })
          }
          if (live.spec.nativeAntigravity === true || live.route === 'local-cursor-cli') {
            live.state = 'stopping'
            live.stopped = true
            live.queue.length = 0
          } else if (!this.isNativeEngineActive(live)) {
            live.events = live.events.filter(ev => !(ev?.type === 'error' && (ev.error?.code === 'TURN_ABORTED_BY_USER' || ev.error?.code === 'ABORTED')))
            live.state = 'idle'
            live.stopped = true
            live.steeredPreempt = false
            live.queue.length = 0
          }
        }
      }
      if ((live.spec.kind === 'codex' || live.route === 'local-cursor-cli' || live.spec.nativeAntigravity === true) && live.state === 'stopping') {
        // Avoid hanging forever in stopping when the engine is already idle, and prune stale events from the stopped turnId.
        const stoppingTurnId = live.inputTurnId
        for (;;) {
          if (live.events.length === 0 && !this.isNativeEngineActive(live)) {
            live.state = 'idle'
            break
          }
          const event = await live.next(options.signal)
          if ((live.route === 'local-cursor-cli' || live.spec.nativeAntigravity === true) && event.turnId !== undefined && event.turnId !== stoppingTurnId) continue
          if (event.type === 'error') {
            if (live.spec.kind === 'codex' && event.turnId && event.turnId !== live.engineSession?.turnId) continue
            if (live.spec.kind === 'codex' && live.engineSession?.turnStatus === 'inProgress') throw toLlmError(event.error, live)
            live.state = 'idle'
            break
          }
          if (event.type === 'done' && (live.route === 'local-cursor-cli' || live.spec.nativeAntigravity === true ? event.turnId === undefined || event.turnId === stoppingTurnId : !event.turnId || event.turnId === live.engineSession?.turnId)) {
            live.state = 'idle'
            break
          }
        }
        if (live.spec.nativeAntigravity === true && stoppingTurnId !== undefined && live.events.length > 0) {
          live.events = live.events.filter(ev => ev?.turnId === undefined || ev.turnId !== stoppingTurnId || ev.type === 'permission' || ev.type === 'call')
        }
      }
      if (live.spec.kind === 'codex' && live.engineSession && !live.engineSession.starting &&
          ['completed', 'interrupted', 'failed'].includes(live.engineSession.turnStatus)) live.state = 'idle'
      if (live.state !== 'idle') return live
      const catalogChanged = (route === 'local-cursor-cli' || live.spec.nativeMiniMax === true || live.spec.kind === 'acp') && live.engineSession !== undefined &&
        live.cursorToolNames !== this.cursorToolNames(options)
      const presetChanged = desiredPreset !== undefined && live.preset !== undefined && live.preset !== desiredPreset
        && live.spec.kind !== 'codex'
      const codexLoginChanged = live.spec.kind === 'codex' && live.engine?.loginChanged?.() === true
        && this.canDetachEngine(live)
      const agyAccountChanged = live.spec.nativeAntigravity === true && (
        live.closeAfterTurnForAccountSwap === true
        || Boolean(currentAgyAccountId && live.agyAccountId && live.agyAccountId !== currentAgyAccountId)
      )
      const pooledOverBudget = isSharedPeerPoolKey
        && live.pending.size === 0
        && Number.isInteger(live.context?.used)
        && live.context.used >= Math.max(Math.floor((live.context?.size || DEFAULT_CONTEXT_WINDOW) * 0.85), 160_000)
      const runawayPoisonedLive = live.pending.size === 0 && !live.parked && (
        live.poisonedByRunaway === true
        || Boolean(live.cliSessionId && live.runawayPoisonedCliSessionId === live.cliSessionId)
      )
      const agyOverBudgetLive = live.spec.nativeAntigravity === true
        && live.pending.size === 0
        && !live.parked
        && Number.isInteger(live.context?.used)
        && live.context.used >= AGY_ROTATE_TOKENS
      const currentTurnIsHuman = ['user', 'user-question-reply'].includes(admitted?.source?.kind)
        || (admitted?.source?.kind === 'bot' && admitted.source.role === 'resume' && admitted.source.resumed === true && admitted.source.audience === 'user')
      const currentTurnIsUnified = audience === 'human' && (
        admitted?.source?.unifiedBrain === true
        || (options.schedulerLane ?? 'public') !== 'public'
        || admitted?.source?.kind === 'schedule'
      )
      if (live.model === options.model && !catalogChanged && !presetChanged && !codexLoginChanged && !agyAccountChanged && !pooledOverBudget && !runawayPoisonedLive && !agyOverBudgetLive) {
        if (pooledReuse && live.state === 'idle') {
          live.schedulerAudience = audience
          live.schedulerLane = options.schedulerLane ?? 'public'
          live.pooledPeerReceipts = true
        } else if (audience === 'human' && live.schedulerAudience === 'human' && live.state === 'idle') {
          live.schedulerLane = options.schedulerLane ?? 'public'
          if (currentTurnIsUnified) live.unifiedBrain = true
          live.activeTurnIsHuman = currentTurnIsHuman
        }
        return live
      }
      if (pooledOverBudget || runawayPoisonedLive || agyOverBudgetLive) forceResetFromLive = true
      if (codexLoginChanged) {
        if (this.engines.get(route) === live.engine) this.engines.delete(route)
        const closing = this.closeLive(live, { idle:true })
        this.loginRenewals.set(contextKey, closing)
        try { await closing }
        finally { this.loginRenewals.delete(contextKey) }
        if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
      } else await this.closeLive(live, { idle: true })
    } else if (live !== undefined) await this.closeLive(live)
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (this.live.has(contextKey) && this.live.get(contextKey) !== live) return this.liveFor(options, explicitPreset)
    const spec = specPreview
    if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'LOCAL_AGENT_MISSING')
    const engine = this.engine(route)
    const latestRecord = this.deps.record(contextKey) ?? record
    const effectiveRecord = routeSwitched ? undefined : latestRecord
    const isMiniMaxRoute = spec.nativeMiniMax === true || route === 'local-minimax-code'
    const miniMaxDesktopTier = isMiniMaxRoute ? readDesktopContextWindow({ route, spec, model: options.model }) : undefined
    const safeToResetRecord = effectiveRecord?.startUncertain !== true
      && Object.keys(effectiveRecord?.nativeOutbox ?? {}).length === 0
    const frozenSmallerWindow = Boolean(
      isMiniMaxRoute
      && effectiveRecord?.cliSessionId
      && Number.isInteger(effectiveRecord?.context?.size)
      && Number.isInteger(miniMaxDesktopTier?.contextWindow)
      && effectiveRecord.context.size < miniMaxDesktopTier.contextWindow
      && safeToResetRecord,
    )
    const pooledRecordOverBudget = Boolean(
      isSharedPeerPoolKey
      && effectiveRecord?.cliSessionId
      && Number.isInteger(effectiveRecord?.context?.used)
      && effectiveRecord.context.used >= Math.max(Math.floor((effectiveRecord?.context?.size || DEFAULT_CONTEXT_WINDOW) * 0.85), 160_000)
      && safeToResetRecord,
    )
    const runawayPoisonedRecord = Boolean(
      effectiveRecord?.cliSessionId
      && effectiveRecord.runawayPoisonedCliSessionId === effectiveRecord.cliSessionId
      && safeToResetRecord,
    )
    const agyRecordOverBudget = Boolean(
      spec.nativeAntigravity === true
      && effectiveRecord?.cliSessionId
      && Number.isInteger(effectiveRecord?.context?.used)
      && effectiveRecord.context.used >= AGY_ROTATE_TOKENS
      && safeToResetRecord,
    )
    const resetCliForWindow = (forceResetFromLive && safeToResetRecord)
      || frozenSmallerWindow
      || pooledRecordOverBudget
      || runawayPoisonedRecord
      || agyRecordOverBudget
    const priorAgyAccountId = spec.nativeAntigravity === true ? effectiveRecord?.agyAccountId : undefined
    const agyAccountSwitched = Boolean(
      spec.nativeAntigravity === true && currentAgyAccountId && priorAgyAccountId && priorAgyAccountId !== currentAgyAccountId,
    )
    const savedAgyForCurrent = agyAccountSwitched && currentAgyAccountId
      ? effectiveRecord?.agySessionsByAccount?.[currentAgyAccountId]
      : undefined
    const canReuseSavedAgySession = Boolean(
      savedAgyForCurrent?.cliSessionId
      && savedAgyForCurrent.handedId !== undefined
      && savedAgyForCurrent.handedId === effectiveRecord?.handedId
      && savedAgyForCurrent.model === options.model,
    )
    const effectiveCliSessionId = resetCliForWindow
      ? undefined
      : agyAccountSwitched
        ? (canReuseSavedAgySession ? savedAgyForCurrent.cliSessionId : undefined)
        : effectiveRecord?.cliSessionId
    const effectiveHanded = resetCliForWindow
      ? undefined
      : agyAccountSwitched
        ? (canReuseSavedAgySession ? savedAgyForCurrent.handedId : undefined)
        : effectiveRecord?.handedId
    const effectivePromptHash = resetCliForWindow
      ? undefined
      : agyAccountSwitched
        ? (canReuseSavedAgySession ? savedAgyForCurrent.promptHash : undefined)
        : effectiveRecord?.promptHash
    const effectiveNativeConfig = spec.nativeAntigravity === true
      ? (agyAccountSwitched
        ? (canReuseSavedAgySession ? savedAgyForCurrent.nativeConfig : undefined)
        : (effectiveRecord?.model === options.model ? effectiveRecord?.nativeConfig : undefined))
      : undefined
    // 单段会话跨引擎无缝桥接：当同一 DSH sessionId 切换了底层引擎（API→CLI 或 CLI-A→CLI-B）或升级了被冻结的 MiniMax 旧窗口且尚未建新原生线程时，
    // 保留最近 24 条（48KB）上下文历史注入新引擎首轮，绝不拆段归档。
    const hasPriorSessionHistory = (options.messages ?? []).filter(message => message.role === 'user' || message.role === 'assistant').length > 1
    const engineBridged = effectiveCliSessionId === undefined && (routeSwitched || resetCliForWindow || (hasPriorSessionHistory && !aside && (audience === 'human' || audience === 'public')))
    const initialTurnIsHuman = ['user', 'user-question-reply'].includes(admitted?.source?.kind)
      || (admitted?.source?.kind === 'bot' && admitted.source.role === 'resume' && admitted.source.resumed === true && admitted.source.audience === 'user')
    const initialUnifiedBrain = effectiveRecord?.unifiedBrain === true || (audience === 'human' && (
      admitted?.source?.unifiedBrain === true
      || (options.schedulerLane ?? 'public') !== 'public'
      || admitted?.source?.kind === 'schedule'
    ))
    live = {
      sessionId, contextKey, route, spec, engine, dead: false,
      schedulerAudience: audience,
      pooledPeerReceipts: pooledReuse,
      unifiedBrain: initialUnifiedBrain,
      activeTurnIsHuman: initialTurnIsHuman,
      preemptedContinuations: effectiveRecord?.preemptedContinuations ? structuredClone(effectiveRecord.preemptedContinuations) : {},
      engineBridged,
      approvalIsolation: options.approvalIsolation,
      dshIndependent,
      dshRecoveryDispatch: effectiveRecord?.dshRecoveryDispatch,
      openCodePublicRecovery: this.openCodePublicRecoveries.get(contextKey),
      openCodeRecoveryDispatch: effectiveRecord?.openCodeRecoveryDispatch,
      schedulerLane: options.schedulerLane ?? 'public',
      record: effectiveRecord,
      cliSessionId: effectiveCliSessionId,
      handed: effectiveHanded,
      admittedInputId: effectiveRecord?.admittedInputId ?? admitted?.id,
      promptHash: effectivePromptHash,
      defaultEffort: agyAccountSwitched
        ? (canReuseSavedAgySession ? savedAgyForCurrent.defaultEffort : undefined)
        : (effectiveRecord?.model === options.model ? (effectiveRecord?.defaultEffort ?? effectiveRecord?.nativeConfig?.defaultEffort) : undefined),
      effort: agyAccountSwitched
        ? (canReuseSavedAgySession ? savedAgyForCurrent.effort : effectiveRecord?.effort)
        : (effectiveRecord?.effort ?? effectiveRecord?.nativeConfig?.effort),
      engineSession: undefined,
      mcp: undefined,
      events: [],
      waiters: [],
      pending: new Map(),
      started: false,
      state: 'idle',
      queue: [],
      idle: undefined,
      cwd: effectiveRecord?.cwd,
      model: options.model,
      preset: desiredPreset,
      context: resetCliForWindow ? undefined : effectiveRecord?.context,
      resetAgySavedSession: resetCliForWindow,
      compactions: effectiveRecord?.compactions ?? 0,
      mute: false,
      ...(spec.nativeAntigravity === true ? {
        nativeConfig: effectiveNativeConfig,
        agyAccountId: currentAgyAccountId ?? priorAgyAccountId,
        agyAccountSwitched,
      } : {}),
    }
    live.push = (event) => {
      this.observe(live, event)
      if (event?.type === 'effort') return
      if (live.state === 'idle' && live.drainingCancelled && live.waiters.length === 0) {
        if (event?.type === 'done' || event?.type === 'error') live.drainingCancelled = false
        return
      }
      if (live.mute && live.state === 'idle' && (event?.type === 'text' || event?.type === 'thought' || event?.type === 'activity' || event?.type === 'status')) return
      live.lastIdleAt = Date.now()
      this.armIdleClose(live)
      const waiter = live.waiters.shift()
      if (waiter !== undefined) waiter(event)
      else live.events.push(event)
      if (live.parked && ['done', 'error', 'call', 'permission'].includes(event?.type)) this.persistNativeCheckpoint(live)
    }
    live.next = (signal) => {
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
      if (live.events.length > 0) return Promise.resolve(live.events.shift())
      return new Promise((resolve, reject) => {
        const waiter = (event) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(event)
        }
        const onAbort = () => {
          const at = live.waiters.indexOf(waiter)
          if (at !== -1) live.waiters.splice(at, 1)
          signal?.removeEventListener('abort', onAbort)
          reject(signal.reason ?? new Error('aborted'))
        }
        live.waiters.push(waiter)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    this.live.set(contextKey, live)
    this.openCodePublicRecoveries.delete(contextKey)
    return live
  }

  isHeavyIsolatedAcpLive(live) {
    return Boolean(live && (live.spec?.nativeZcode === true || live.spec?.nativeMiniMax === true || live.route === 'local-opencode'))
  }

  // v18.45.8：ZCode / MiniMax 每轮 end_turn 后会异步推送尾随 session/update (usage/title 等) 留在 live.events 中，
  // 严禁把 live.events.length === 0 作为空闲前置条件，否则 isPureIdleLive 永远为 false 导致 12+ 棵进程树常驻不退！
  isPureIdleLive(live) {
    return Boolean(
      live && !live.dead && !this.disposed && !live.parked
      && live.state === 'idle'
      && (live.pending?.size ?? 0) === 0
      && (live.queue?.length ?? 0) === 0
      && (live.waiters?.length ?? 0) === 0
      && !live.manualCompactionAbort
      && live.engineSession !== undefined
      && !live.engineSession.dead
    )
  }

  canDetachEngine(live) {
    const session = live?.engineSession
    return this.isPureIdleLive(live) && !session.starting && !session.startUncertain &&
      !session.manualCompaction && !session.running && !session.promptPending &&
      session.acpPromptWatch === undefined && session.turnStatus !== 'inProgress' &&
      ![...this.approvalParking.values()].some(hold => hold.owner.contextKey === live.contextKey)
  }

  armIdleClose(live, customDelayMs) {
    if (!live || live.dead || this.disposed) return
    clearTimeout(live.idle)
    const baseDelay = live.spec?.nativeAntigravity === true
      ? (Number.isFinite(this.agyIdleCloseMs) ? this.agyIdleCloseMs : AGY_IDLE_CLOSE_MS)
      : (this.isHeavyIsolatedAcpLive(live)
          ? (Number.isFinite(this.heavyAcpIdleCloseMs) ? this.heavyAcpIdleCloseMs : HEAVY_ACP_IDLE_CLOSE_MS)
          : (Number.isFinite(this.idleCloseMs) ? this.idleCloseMs : IDLE_CLOSE_MS))
    const delayMs = Number.isFinite(customDelayMs) && customDelayMs > 0 ? customDelayMs : baseDelay
    const recheckMs = Number.isFinite(this.idleRecheckMs) && this.idleRecheckMs > 0 ? this.idleRecheckMs : IDLE_RECHECK_MS
    live.idle = setTimeout(() => {
      if (!live || live.dead || this.disposed) return
      if (live.closing) return
      const session = live.engineSession
      if (!session || session.dead) {
        // 进程已退出或未开成时，保留原生收据、未读位置和本地会话，仅释放空闲工具服务。
        if (!live.mcp) return
        if (live.state === 'idle' && !live.openStreams && !live.mcpOpening && !live.parked &&
            !live.manualCompactionAbort && !live.waiters.length && !live.queue.length &&
            !live.pending.size && !live.mcp.calls.size && !session?.starting && !session?.startUncertain &&
            !session?.manualCompaction && !session?.running && !session?.promptPending &&
            !session?.acpPromptWatch && session?.turnStatus !== 'inProgress' &&
            ![...this.approvalParking.values()].some(hold => hold.owner.contextKey === live.contextKey)) {
          live.mcp.close()
          live.mcp = undefined
          live.tools = undefined
        } else this.armIdleClose(live, recheckMs)
        return
      }
      if (live.openStreams || !this.canDetachEngine(live)) {
        this.armIdleClose(live, recheckMs)
        return
      }
      void this.closeLive(live, { idle: true }).catch(() => {})
    }, delayMs)
    live.idle.unref?.()
  }

  resolveOwnerBotId(sessionId) {
    const owner = this.deps.cursorOwnerFor?.(sessionId) ?? this.deps.rt?.selfOf?.(sessionId)
    if (typeof owner === 'string' && owner.trim() !== '') return owner.trim()
    if (this.deps.rt?.roomOf?.(sessionId)) return `room:${sessionId}`
    return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : undefined
  }

  onLiveTurnSettled(live) {
    if (!live || live.dead || this.disposed) return
    live.lastIdleAt = Date.now()
    this.armIdleClose(live)
    const cap = Number.isFinite(this.maxIdleHeavyAcp) && this.maxIdleHeavyAcp >= 1 ? Math.floor(this.maxIdleHeavyAcp) : MAX_IDLE_HEAVY_ACP
    const idleHeavy = []
    for (const entry of this.live.values()) {
      if (this.isHeavyIsolatedAcpLive(entry) && this.isPureIdleLive(entry)) {
        idleHeavy.push(entry)
      }
    }
    if (idleHeavy.length > cap) {
      idleHeavy.sort((a, b) => (a.lastIdleAt ?? 0) - (b.lastIdleAt ?? 0))
      const excess = idleHeavy.length - cap
      for (let i = 0; i < excess; i += 1) {
        const victim = idleHeavy[i]
        if (victim && !victim.dead) {
          void this.closeLive(victim, { idle: true }).catch(() => {})
        }
      }
    }
    if (live.spec?.nativeAntigravity === true) {
      const agyCap = Number.isFinite(this.maxIdleAgyWorkers) && this.maxIdleAgyWorkers >= 1 ? Math.floor(this.maxIdleAgyWorkers) : MAX_IDLE_AGY_WORKERS
      const agyBySeat = new Map()
      for (const entry of this.live.values()) {
        if (!entry || entry.dead || entry.spec?.nativeAntigravity !== true || entry.engineSession === undefined || entry.engineSession.dead) continue
        const seatKey = `${entry.cwd ?? ''}\0${this.resolveOwnerBotId(entry.sessionId) ?? entry.sessionId}`
        let bucket = agyBySeat.get(seatKey)
        if (!bucket) {
          bucket = { entries: [], allIdle: true, lastIdleAt: 0 }
          agyBySeat.set(seatKey, bucket)
        }
        bucket.entries.push(entry)
        if (!this.isPureIdleLive(entry)) bucket.allIdle = false
        bucket.lastIdleAt = Math.max(bucket.lastIdleAt, entry.lastIdleAt ?? 0)
      }
      const pureIdleBuckets = [...agyBySeat.values()].filter(b => b.allIdle && b.entries.length > 0)
      if (pureIdleBuckets.length > agyCap) {
        pureIdleBuckets.sort((a, b) => a.lastIdleAt - b.lastIdleAt)
        const excessSeats = pureIdleBuckets.length - agyCap
        for (let i = 0; i < excessSeats; i += 1) {
          for (const victim of pureIdleBuckets[i].entries) {
            if (victim && !victim.dead) {
              void this.closeLive(victim, { idle: true }).catch(() => {})
            }
          }
        }
      }
    }
  }

  async closeLive(live, options) {
    if (live.closing) return live.closing
    if (live.dead) return
    // 同席的换号、清退和宿主退出可能同时到达。直到卸载完成前不能让同名新连接接管。
    const closing = this.trackNativeWork(() => this.closeTracked(live, options))
    const key = live.contextKey ?? live.sessionId
    live.closing = closing
    this.closingLives.set(key, closing)
    try { await closing }
    finally {
      if (this.closingLives.get(key) === closing) this.closingLives.delete(key)
      if (live.closing === closing) live.closing = undefined
    }
  }

  async closeTracked(live, { idle = false } = {}) {
    const approvalStops = [...this.approvalParking.values()].filter(hold => hold.owner.contextKey === live.contextKey)
      .map(hold => hold.interrupt('The original native session closed'))
    await Promise.allSettled(approvalStops)
    live.dead = true
    live.codexProject?.close()
    clearTimeout(live.idle)
    const key = live.contextKey ?? live.sessionId
    if (this.live.get(key) === live) this.live.delete(key)
    try {
      await live.engine.forget?.(live.contextKey ?? live.sessionId, { unload: !this.disposed })
    } finally {
      if (live.mcpOpening) await live.mcpOpening.catch(() => {})
      live.mcp?.close()
      if (live.spec.kind === 'codex') {
        for (const pending of live.pending.values()) pending.resolve({ text: 'The Codex session closed.', isError: true })
        live.pending.clear()
      }
      if (idle) {
        live.events.length = 0
        live.engineSession = undefined
        live.started = false
      }
      for (const waiter of live.waiters.splice(0)) waiter({ type: 'done', reason: 'stop' })
      const stillUsed = this.engineInUse(live.engine)
      if (!stillUsed) await live.engine.close?.().catch(() => {})
    }
  }

  stopTurn(live, reason) {
    if (live.manualCompactionAbort) {
      live.manualCompactionAbort.abort(new Error(reason))
      return
    }
    live.state = live.spec.kind === 'codex' || live.route === 'local-cursor-cli' || live.spec.nativeAntigravity === true ? 'stopping' : 'idle'
    live.stopped = true
    live.drainingCancelled = live.state === 'idle'
    if (live.state === 'idle') live.events.length = 0
    if (live.spec.nativeAntigravity === true) live.hydrogenQueueGeneration = (live.hydrogenQueueGeneration ?? 0) + 1
    live.queue.length = 0
    const boundStop = live.boundApprovalStop
    let stopped
    if (live.engineSession !== undefined && !(boundStop?.session === live.engineSession
      && boundStop.input === live.nativePermissionResult && boundStop.nativeId === live.cliSessionId)) {
      stopped = live.engine.cancel?.(live.engineSession)
    }
    live.mcp?.failAll(new Error(reason))
    for (const pending of live.pending.values()) {
      if (pending.nativeParking) void pending.nativeParking.interrupt(reason)
      else pending.resolve({
        text: reason,
        isError: true,
        ...(live.spec.kind === 'codex' && pending.nativePermissionRequest ? { nativeApprovalCancellation: true } : {}),
      })
    }
    live.pending.clear()
    return stopped
  }

  async closeSession(sessionId, reason = 'the conversation moved on') {
    for (const live of [...this.live.values()].filter(entry => entry.sessionId === String(sessionId))) {
      // 选用新后端只影响之后的工作。原生回合、工具、待批与让出中的任务沿用原绑定至安全点。
      if (reason === 'engine-changed') {
        if (!this.canDetachEngine(live)) continue
        const owner = this.deps.rt?.selfOf?.(live.sessionId)
        const ref = owner && this.deps.rt?.botOf?.(owner)?.appliedModel
        if (ref?.startsWith(live.route + '/') || this.deps.rt?.live?.get(live.sessionId)?.turn != null) continue
      } else this.stopTurn(live, reason)
      await this.closeLive(live, { idle: true })
    }
  }

  rollbackUnread(live, sessionId) {
    if (live.spec.kind !== 'claude') return
    const session = live.engineSession
    if (session?.dead !== true || session.cliSessionId !== undefined || session.rolledBack === true) return
    session.rolledBack = true
    if (session.resumeMissing === true) {
      live.cliSessionId = undefined
      live.handed = undefined
      live.resumeLost = true
    } else live.handed = live.handedBefore
    this.deps.saveRecord(live.contextKey ?? sessionId, this.recordOf(live))
  }

  async ensureMcp(live, tools) {
    if (live.dead || live.closing || this.disposed) throw new LlmError('The MCP session is closed.', 'MCP_SESSION_CLOSED')
    live.tools = tools
    if (live.mcp !== undefined) return live.mcp
    if (live.mcpOpening) return live.mcpOpening
    const opening = this.openMcp(live)
    live.mcpOpening = opening
    try { return await opening }
    finally { if (live.mcpOpening === opening) live.mcpOpening = undefined }
  }

  async openMcp(live) {
    const codex = live.spec.kind === 'codex'
    const mcp = new LoopbackMcp(() => live.tools(), ({ name, arguments: args, callId }) => {
      if (rejectsPostCardCall(live)) {
        return Promise.resolve({ text: 'This native turn has handed off a question. No additional tool was dispatched.', isError: true })
      }
      const dshCallId = `dsbot-${callId}`
      const turnId = codex ? live.engineSession?.turnId : undefined
      if (codex && (!turnId || live.engineSession.turnStatus !== 'inProgress')) {
        return Promise.resolve({ text: 'This native turn has ended. The call was not dispatched.', isError: true })
      }
      if (live.spec.nativeAntigravity === true && live.engineSession?.promptPending !== true && live.state !== 'running') {
        const expectedPrefix = live.mcp?.scopedServerName ? `mcp_${live.mcp.scopedServerName}_*` : 'your active session MCP tools'
        return Promise.resolve({
          text: `Refused out-of-turn or cross-session DS Bot MCP call: target session is idle (no active prompt). Call ONLY ${expectedPrefix} declared in your active tool list.`,
          isError: true,
        })
      }
      if (!live.tools().some(tool => tool.name === name)) {
        return Promise.resolve({ text: 'This tool is unavailable in the current DS Bot session.', isError: true })
      }
      return new Promise((resolve) => {
        const audit = live.engineSession?.activeToolAudit
        if (audit) {
          audit.hostCalls++
          live.engineSession?.nativePromptProgress?.()
        }
        const acpProgress = live.engineSession?.acpAttemptProgress
        if (acpProgress) {
          acpProgress.acceptanceUncertain = true
          acpProgress.hostToolCalls = (acpProgress.hostToolCalls ?? 0) + 1
        }
        live.pending.set(dshCallId, { name, mcpCallId: callId, resolve, turnId, argumentsHash: recoveryArgumentHash(args) })
        live.push({ type: 'call', name, args, dshCallId, turnId })
      })
    }, codex ? (callId) => {
      const id = `dsbot-${callId}`
      const pending = live.pending.get(id)
      live.pending.delete(id)
      pending?.resolve({ text: 'The Codex caller stopped waiting. Check the delivery record before retrying.', isError: true })
    } : undefined, {
      compactSchemas: live.spec.nativeAntigravity === true,
      compactDescriptions: live.spec.nativeAntigravity !== true,
      ...(live.spec.nativeAntigravity === true ? {
        deterministicSecret: this.mcpSecret,
        deterministicKey: live.contextKey ?? `${live.sessionId}:${live.schedulerAudience ?? 'public'}`,
      } : {}),
    })
    try {
      await mcp.listen()
      if (live.dead || live.closing || this.disposed) throw new LlmError('The MCP session is closed.', 'MCP_SESSION_CLOSED')
      live.mcp = mcp
      return mcp
    } catch (error) {
      mcp.close()
      throw error
    }
  }

  deferredPeerReceipt(options) {
    const id = String(options.sessionId)
    const rt = this.deps.rt
    const session = rt?.ctx?.get?.('agents')?.get(id)?.session
    const native = options.nativeDelivery
    const control = native?.control
    const lane = options.schedulerLane
    if (session?.id !== id || typeof lane !== 'string' || lane !== options.schedulerAudience
        || lane !== control?.lane || options.signal?.aborted || native?.admittedIds?.length !== 1) return
    const old = this.deps.record(options.schedulerContext)
    if (options.schedulerContext !== undefined && (!old || old.hostSessionId !== id || old.route !== options.provider
        || old.schedulerAudience === lane || old.startUncertain)) return
    const sessions = Object.values(rt.state.localAgents?.sessions ?? {})
    if (sessions.some(record => record.hostSessionId === id && record.schedulerAudience === lane)
        || [...this.live.values()].some(live => live.sessionId === id && live.schedulerAudience === lane)) return
    const proof = unstartedPrivatePeerReceipt(rt, session, control, native.admittedIds[0])
    if (proof === undefined) return
    const original = (options.messages ?? []).find(message => message.id === proof.inputId)
    if (original?.source?.exchangeId !== proof.exchangeId || original.source.role !== 'reply') return
    return { proof, session, control, controlId: native.admittedIds[0], original: proof.original }
  }

  async bindDeferredPeerReceipt(live, options, deferred, freshCli) {
    const { proof, session, control, controlId } = deferred
    const rt = this.deps.rt
    const current = unstartedPrivatePeerReceipt(rt, session, control, controlId)
    if (!freshCli || !live.cliSessionId || !current || current.inputId !== proof.inputId
        || live.schedulerLane !== proof.lane || live.schedulerAudience !== proof.lane
        || rt.chatOwners.get(live.sessionId) !== proof.owner || options.signal?.aborted) {
      throw new LlmError('The private receipt could not be bound to an independent native session.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    const dispatch = {
      version: 1, sessionId: live.sessionId, owner: proof.owner,
      inputId: proof.inputId, exchangeId: proof.exchangeId, lane: proof.lane, controlId,
      contextKey: live.contextKey, nativeSessionId: live.cliSessionId,
    }
    appendPluginRecord(session, proof.eventType, dispatch)
    if (await rt.ctx.sessions.flush(session) !== true) {
      throw new LlmError('The private receipt handoff was not durable.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    options.signal?.throwIfAborted()
    const confirmed = unstartedPrivatePeerReceipt(rt, session, control, controlId, dispatch)
    if (!confirmed || confirmed.inputId !== proof.inputId || confirmed.owner !== proof.owner
        || live.cliSessionId !== dispatch.nativeSessionId || this.live.get(live.contextKey) !== live) {
      throw new LlmError('The private receipt lost its original owner or was canceled before handoff.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
  }

  // ---------------------------------------------------------------------------
  async *stream(options) {
    const projected = projectBackgroundReceipts(options.messages)
    if (projected !== options.messages) options = { ...options, messages: projected }
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (typeof this.deps.rt?.load === 'function' && Object.keys(this.deps.rt?.state?.bots ?? {}).length === 0) {
      await this.deps.rt.load().catch(() => {})
    }
    if (options.purpose === 'session-title') {
      const first = (options.messages ?? []).find(message => message.role === 'user')
      const title = (textOf(first?.content).split('\n').find(line => line.trim() !== '') ?? 'Chat').trim()
      yield* titleChunk(title === '' ? 'Chat' : title)
      return
    }
    if (options.purpose === 'compaction') {
      yield* digestChunks(options.messages)
      return
    }
    const aside = nativeAsideFor(options)
    if (aside && !nativeAsideInternal(options)) {
      try { yield* this.stream(nativeAsideOptions(options, aside)) }
      finally {
        const owned = this.live.get(aside.contextKey)
        if (owned) {
          if (owned.state !== 'idle') this.stopTurn(owned, 'the independent side question ended')
          await this.closeLive(owned)
        }
      }
      return
    }
    const sessionId = options.sessionId
    if (sessionId === undefined) throw new LlmError('a local agent request needs a session', 'INVALID_REQUEST')
    this.deps.rt?.insistSavedHydrogenExtra?.(sessionId, options)
    if (engineOf(options.provider, this.deps.customAgents?.())?.nativeAntigravity === true) {
      options = this.withoutHeldHydrogenInputs(sessionId, options)
    }
    const deferred = aside ? undefined : this.deferredPeerReceipt(options)
    if (deferred) {
      options = {
        ...options,
        schedulerContext: undefined,
        messages: [...options.messages.filter(message => message.role === 'system'), deferred.original],
        nativeDelivery: { ...options.nativeDelivery, admittedIds: [deferred.proof.inputId] },
      }
    }
    let control = [...(options.messages ?? [])].reverse().find(message => message.role === 'user' && (['dsbot-continuation', 'user', 'user-question-reply', 'schedule', 'bot'].includes(message.source?.kind) || message.source?.audience === 'user'))
    // v18.45.9：统一使用标准 admittedIds + live.handed + 同脑抢占续跑通道处理定时巡检，不再启用易与 compaction/prune 死锁的 patrol 旁路限制。
    const patrol = undefined
    if (patrol?.hold && control.source.kind === 'schedule') {
      throw new LlmError('Direct patrol input already in progress or unverifiable. No input was sent.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    if (patrol?.original) {
      // 经完整日志证明尚未交给原生模型，沿用原输入及受众。保留控制消息绑定的回执链。
      control = patrol.original
      options = { ...options, messages: [...options.messages.filter(m => m.role === 'system'), control],
        nativeDelivery: { ...options.nativeDelivery, admittedIds: [control.id] } }
    }
    const schedulerResume = control?.source?.kind === 'dsbot-continuation' && control.source.version === 1
    // 登记失败时不打开原生引擎，也不发起同一会话的 steer。任务提示不参与规则代际或系统指令哈希。
    const taskReceipt = await this.deps.rt?.board?.beforeLocal(options)
    if (taskReceipt?.clarification) return yield* taskReceipt.clarification
    const live = await this.liveFor(options)
    live.openStreams = (live.openStreams ?? 0) + 1
    try {
      return yield* this.streamOnLive(live, options, { aside, deferred, control, patrol, schedulerResume, taskReceipt })
    } finally {
      live.openStreams--
      if (!live.openStreams && live.mcp && !live.closing && (!live.engineSession || live.engineSession.dead)) this.armIdleClose(live)
    }
  }

  async *streamOnLive(live, options, { aside, deferred, control, patrol, schedulerResume, taskReceipt }) {
    const sessionId = options.sessionId
    if (!aside && live.route === 'local-codex-cli' && live.spec.kind === 'codex') this.deps.trackCodexAttempt?.(sessionId, live.engine)
    if (!schedulerResume) {
      live.isMainBotPriorityTurn = control?.source?.mainBotPriority === true
      // v18.43.3：新的非续件回合（如主 Bot 优先插队或无缝接续）通过显式 schedulerContext 接管该会话时，
      // 清除上一个让出回合遗留的 parked 标记，确保活动状态与当前回合一致，且不影响后续续件的同脑恢复。
      if (live.state === 'idle' && live.pending.size === 0 && live.events.length === 0) live.parked = false
    }
    const patrolRecord = patrol?.original ? this.deps.record(live.contextKey ?? sessionId) : undefined
    if (patrol?.original && (live.pending.size || live.events.length || live.queue.length ||
        patrolRecord?.handedId === control.id || patrolRecord?.nativeCheckpoint?.handedId === control.id ||
        patrolRecord?.nativeCheckpoint?.nativePermissionResult?.originalInputId === control.id ||
        live.state !== 'idle' || live.handed === control.id || live.dead ||
        Object.keys(patrolRecord?.nativeOutbox ?? {}).length)) {
      throw new LlmError('Patrol delivery state is not idle. No original was repeated.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    this.captureApprovalOriginals(live, options)
    const journalDelivery = options.nativeDelivery?.resume
    const savedDeliveries = Object.values(this.deps.record(live.contextKey ?? sessionId)?.nativeOutbox ?? {})
    const pendingDelivery = journalDelivery ?? (schedulerResume ? savedDeliveries.find(entry => entry.receipt?.originTurn === control.source.originTurn && entry.receipt?.lane === control.source.lane) : undefined)
    if (schedulerResume && pendingDelivery !== undefined) {
      this.validateNativeDelivery(live, options, pendingDelivery)
      const receipt = pendingDelivery.receipt
      const evidence = await options.nativeDelivery?.find(receipt)
      if (evidence !== undefined) {
        await options.nativeDelivery.confirm(receipt, proof => this.ackNativeDelivery(live, pendingDelivery, proof))
        yield { type: 'finish', reason: { kind: 'stop' }, replayState: { dsbotNativeAlreadyDelivered: receipt } }
        return
      }
      live.events = structuredClone(pendingDelivery.events)
      live.inputTurnId = pendingDelivery.inputTurnId
      live.cursorVisibleTurn = pendingDelivery.cursorVisibleTurn
      live.nativeProgress = pendingDelivery.nativeProgress === true
      this.restorePermissionResult(live, pendingDelivery.nativePermissionResult)
      live.handed = pendingDelivery.handedId
      live.replayReceipt = receipt
      yield* this.drain(live, options)
      return
    }
    if (!schedulerResume && savedDeliveries.length >= 64) throw new LlmError('Native delivery outbox is full; verify its original journal receipts before starting more work.', 'NATIVE_OUTBOX_FULL')
    if (schedulerResume && (
      (typeof control?.id === 'string' && control.id.includes(':direct:'))
      || control?.source?.autoRecoveredDirect !== undefined
      || (this.deps.record(live.contextKey ?? sessionId)?.cliSessionId === undefined
          && live.cliSessionId === undefined && live.handed === undefined
          && typeof control?.id === 'string' && control.id.startsWith('dsbot-yield:'))
    )) {
      if (control.source.sourceClass === 'schedule' && !control.source.directRequest && !control.source.autoRecoveredDirect &&
          !control.id.includes(':direct:')) throw new LlmError('Patrol has no verifiable native session. No original was repeated.', 'NATIVE_CONTINUATION_UNVERIFIED')
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const findPreemptedContinuation = (targetLive, targetRecord, ctrl) => {
      if (!ctrl?.source || ctrl.source.kind !== 'dsbot-continuation') return undefined
      const maps = [targetLive?.preemptedContinuations, targetRecord?.preemptedContinuations].filter(Boolean)
      const originKey = Number.isSafeInteger(ctrl.source.originTurn) ? String(ctrl.source.originTurn) : undefined
      const laneKey = typeof ctrl.source.lane === 'string' && ctrl.source.lane !== '' ? `lane:${ctrl.source.lane}` : undefined
      for (const map of maps) {
        if (originKey !== undefined && map[originKey]?.state === 'preempted-idle') {
          return { key: originKey, checkpoint: map[originKey] }
        }
      }
      for (const map of maps) {
        if (laneKey !== undefined && map[laneKey]?.state === 'preempted-idle') {
          return { key: laneKey, checkpoint: map[laneKey] }
        }
      }
      return undefined
    }
    const clearPreemptedContinuation = (targetLive, matched) => {
      if (!matched) return
      const ctxKey = targetLive.contextKey ?? sessionId
      if (targetLive.preemptedContinuations) {
        delete targetLive.preemptedContinuations[matched.key]
        if (matched.checkpoint?.lane) delete targetLive.preemptedContinuations[`lane:${matched.checkpoint.lane}`]
        if (Number.isSafeInteger(matched.checkpoint?.originTurn)) delete targetLive.preemptedContinuations[String(matched.checkpoint.originTurn)]
      }
      const curRec = this.deps.record(ctxKey)
      if (curRec?.preemptedContinuations) {
        const nextMap = { ...curRec.preemptedContinuations }
        delete nextMap[matched.key]
        if (matched.checkpoint?.lane) delete nextMap[`lane:${matched.checkpoint.lane}`]
        if (Number.isSafeInteger(matched.checkpoint?.originTurn)) delete nextMap[String(matched.checkpoint.originTurn)]
        const updated = { ...curRec }
        if (Object.keys(nextMap).length > 0) updated.preemptedContinuations = nextMap
        else delete updated.preemptedContinuations
        this.deps.saveRecord(ctxKey, updated)
      }
    }
    // 同一公开会话会处理多条后台输入。仅凭会话或受众相同不能接管另一任务。
    const ownsPatrolCheckpoint = cp => {
      if (!patrol?.hold) return true
      const origin = control.source.scheduleRecovery?.originMessageId
      if (!origin || !cp || (cp.handedId !== origin && cp.nativePermissionResult?.originalInputId !== origin)) return false
      return cp.state !== 'preempted-idle' ||
        (cp.originTurn === control.source.originTurn && cp.lane === control.source.lane)
    }
    let preemptedColdResume = false
    let matchedPreemptedContinuation
    if (schedulerResume && live.engineSession === undefined) {
      const record = this.deps.record(live.contextKey ?? sessionId)
      const checkpoint = record?.nativeCheckpoint
      matchedPreemptedContinuation = findPreemptedContinuation(live, record, control)
      const effectivePreempt = matchedPreemptedContinuation?.checkpoint
        ?? (checkpoint?.version === 2 && checkpoint.state === 'preempted-idle' ? checkpoint : undefined)
      if (ownsPatrolCheckpoint(checkpoint) && checkpoint?.version === 2 && checkpoint.state === 'completed' && Array.isArray(checkpoint.events) && checkpoint.events.some(event => event.type === 'done' && !['aborted', 'cancelled'].includes(event.reason)) && (options.messages ?? []).some(message => message.id === checkpoint.handedId)) {
        live.events = structuredClone(checkpoint.events)
        live.inputTurnId = checkpoint.inputTurnId
        live.cursorVisibleTurn = checkpoint.cursorVisibleTurn
        live.nativeProgress = checkpoint.nativeProgress === true
        this.restorePermissionResult(live, checkpoint.nativePermissionResult)
        yield* this.drain(live, options)
        return
      }
      if (ownsPatrolCheckpoint(effectivePreempt) && effectivePreempt?.version === 2 && effectivePreempt.state === 'preempted-idle'
        && typeof record?.cliSessionId === 'string' && record.cliSessionId !== ''
        && record.cliSessionId === effectivePreempt.cliSessionId
        && record.hostSessionId === String(sessionId) && record.route === live.route) {
        live.cliSessionId = record.cliSessionId
        live.handed = effectivePreempt.handedId
        live.inputTurnId = effectivePreempt.inputTurnId
        if (effectivePreempt.nativePermissionResult) this.restorePermissionResult(live, effectivePreempt.nativePermissionResult)
        live.preemptedForHuman = effectivePreempt
        preemptedColdResume = true
      } else {
        const recovered = ownsPatrolCheckpoint(checkpoint) ? await this.recoverCodexContinuation(live, options, control, checkpoint) : undefined
        if (recovered === 'already') { yield { type: 'finish', reason: { kind: 'stop' }, replayState: { dsbotNativeAlreadyDelivered: live.replayReceipt } }; return }
        if (recovered === 'drain') { yield* this.drain(live, options); return }
        if (recovered === 'waiting') { yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { dsbotSchedulerPause: { contextKey: live.contextKey ?? sessionId } } }; return }
        if (typeof control?.id === 'string' && control.id.includes(':direct:') || control?.source?.autoRecoveredDirect !== undefined) {
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        const key = live.contextKey ?? sessionId
        const latestRecord = this.deps.record(key)
        const priorReview = latestRecord?.continuationReview
        const currentReview = typeof control.id === 'string' && priorReview?.messageId === control.id ? priorReview : undefined
        const reason = currentReview?.reason ?? `Native continuation ${control.id} has no verified recoverable native history. No original or tool was replayed.`
        this.deps.saveRecord(key, {
          ...latestRecord,
          continuationReview: {
            ...currentReview,
            messageId: control.id,
            originTurn: control.source.originTurn,
            previousTurn: control.source.previousTurn,
            code: 'NATIVE_CONTINUATION_UNVERIFIED',
            reason,
            at: Date.now(),
          },
        })
        throw new LlmError(reason, 'NATIVE_CONTINUATION_UNVERIFIED')
      }
    }

    let messages = options.messages ?? []
    const agyAnswer = control?.source?.nativeAgyQuestion === undefined ? undefined : control
    if (agyAnswer) {
      if (live.agyQuestion?.claimed !== agyAnswer.id || live.cliSessionId === undefined) {
        throw new LlmError(agyQuestionFailure, 'NATIVE_QUESTION_CONTEXT_UNVERIFIED')
      }
      messages = messages.filter(item => item.role === 'system' || item === agyAnswer)
    }
    const independentDsh = live.dshIndependent !== undefined && control?.id !== undefined && live.dshIndependent.inputId === control.id
      ? live.dshIndependent
      : undefined
    if (independentDsh) messages = messages.filter(message => message.role === 'system' || message === control)
    if (control?.source?.kind === 'user' && control.source.coldHumanRecovery?.inputId === control.id) {
      messages = messages.filter(message => message.id !== control.id || message === control)
    }
    const originalIds = options.nativeDelivery?.admittedIds
    const admittedHere = Array.isArray(originalIds) ? new Set(originalIds) : undefined
    const businessInput = message => message.role === 'user' &&
      ['user', 'user-question-reply', 'schedule', 'bot', 'tool-jobs', 'repeat-tool-reminder'].includes(message.source?.kind)
    if (!schedulerResume && options.schedulerContext === undefined && live.contextKey !== String(sessionId)
      && !(live.engineBridged === true && live.cliSessionId === undefined)) {
      const admitted = [...messages].reverse().find(message => message.role === 'user'
        && ['user', 'user-question-reply', 'schedule', 'bot', 'tool-jobs', 'repeat-tool-reminder'].includes(message.source?.kind))
      if (admitted !== undefined && (live.engineSession === undefined && live.cliSessionId === undefined
        || live.admittedInputId !== admitted.id)) {
        const earliest = admittedHere ? messages.findIndex(message => admittedHere.has(message.id)) : -1
        const start = earliest >= 0 ? earliest : messages.lastIndexOf(admitted)
        const handedIdx = live.handed === undefined ? -1 : messages.findIndex(message => message.id === live.handed)
        // A steer can arrive while a card is open. Keep the delivery cursor and
        // its pending results together so the next step consumes only new input.
        const resumingApproval = handedIdx >= 0 && live.state === 'suspended'
          && [...live.pending.values()].some(entry => entry.nativePermissionRequest === true)
        const reportWindowStart = handedIdx >= 0 ? handedIdx + 1 : 0
        const keepRecentScheduleReports = new Set(
          live.schedulerAudience === 'human' && start > reportWindowStart
            ? messages.slice(reportWindowStart, start)
              .filter(message => isCrossAudienceScheduleReport(message) && !live.seenScheduleReportIds?.has(message.id))
              .slice(-4)
            : [],
        )
        // 保留本轮前置注入在 admitted 输入之前的跨端同步与记忆快照（如 soul-sync 在 start - 1 注入的 ds-bot-soul-sync）
        const isTurnPrefixSnapshot = (message, index) => index >= reportWindowStart && index < start
          && message.role === 'user'
          && ['ds-bot-soul-sync', 'ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall'].includes(message.source?.kind)
          && message.source.form === 'snapshot'
        messages = messages.filter((message, index) => message.role === 'system'
          || resumingApproval && (index === handedIdx || index > handedIdx
            && message.role === 'tool' && live.pending.get(message.toolCallId)?.nativePermissionRequest === true)
          || keepRecentScheduleReports.has(message)
          || isTurnPrefixSnapshot(message, index)
          || index >= start && (message === admitted || admittedHere?.has(message.id) || nativeContextMessage(message)))
      }
    }
    const at = live.handed === undefined ? -1 : messages.findIndex(message => message.id === live.handed)
    const resumeControlIdx = schedulerResume && at === -1 && control?.id !== undefined
      && live.engineSession !== undefined && live.pending.size > 0
      ? messages.findIndex(message => message.id === control.id)
      : -1
    const effectiveAt = at !== -1 ? at : resumeControlIdx
    const pooledWarmReuse = live.pooledPeerReceipts === true && live.cliSessionId !== undefined && !schedulerResume && control !== undefined && businessInput(control)
    const unifiedWarmReuse = live.schedulerAudience === 'human' && live.cliSessionId !== undefined && !schedulerResume && control !== undefined && businessInput(control)
    const hasNativeHistory = live.cliSessionId !== undefined && !schedulerResume && (admittedHere?.size > 0 || pooledWarmReuse || unifiedWarmReuse)
    const fresh = !hasNativeHistory && (live.handed === undefined || effectiveAt === -1)
    if (fresh && options[AGY_QUEUE_HISTORY_HELD]) {
      messages = messages.filter(message => message.role === 'system'
        || nativeUserInput(message) && (admittedHere?.has(message.id) ?? message === control))
    }
    let delta = fresh ? [] : messages.slice(effectiveAt + 1)
    if (hasNativeHistory) {
      const firstOriginal = admittedHere?.size > 0
        ? messages.findIndex(message => admittedHere.has(message.id))
        : messages.lastIndexOf(control)
      if (at === -1 && firstOriginal >= 0) {
        const prefixReports = live.schedulerAudience === 'human' && firstOriginal > 0
          ? messages.slice(0, firstOriginal)
            .filter(message => isCrossAudienceScheduleReport(message) && !live.seenScheduleReportIds?.has(message.id))
            .slice(-4)
          : []
        const prefixSnapshots = firstOriginal > 0
          ? messages.slice(0, firstOriginal)
            .filter(message => message.role === 'user'
              && ['ds-bot-soul-sync', 'ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall'].includes(message.source?.kind)
              && message.source.form === 'snapshot')
            .slice(-4)
          : []
        delta = [...prefixReports, ...prefixSnapshots, ...messages.slice(firstOriginal)]
      }
      delta = delta.filter(message => !businessInput(message) || (admittedHere ? admittedHere.has(message.id) : message === control))
    }

    const handedOffResults = []
    const settled = []
    let resolvedToolMessage
    // 只在重新消费原生流时交付工具结果，避免在另一队列运行期间唤醒 CLI。
    for (const message of delta) {
      if (message.role !== 'tool') continue
      const pending = live.pending.get(message.toolCallId)
      const parked = this.approvalParking.get(`${live.sessionId}\0${message.toolCallId}`)
      if (pending === undefined && parked === undefined) continue
      let result
      try { result = await this.toolResult(live, message) } catch (error) {
        result = { text: `Tool result attachments could not be loaded: ${error?.message ?? error}\n${textOf(message.content)}`, isError: true }
      }
      if (await this.consumeNativeApprovalRegistration(live, message, result)) { resolvedToolMessage = message; continue }
      live.pending.delete(message.toolCallId)
      if (pending.handedOff) handedOffResults.push(`Host ${pending.name} result${result.isError ? ' (failed)' : ''}: ${result.text}`)
      else settled.push({ name: pending.name, text: result.text, isError: result.isError === true })
      noteNativePermissionHostResult(live, pending, result, APPROVE_TOOL)
      if (!pending.resolvedEarly) await pending.resolve(result)
      resolvedToolMessage = message
    }
    const users = delta.filter(nativeUserInput)
    // 只有真正等待用户文本回复的交互式工具（ask_user / show_view / browser_handoff / computer_handoff）
    // 才能将用户下一条消息作为回答消费；普通宿主 MCP 工具（如 task_board / read_own_chat）严禁吞掉新消息。
    const openCall = [...live.pending.entries()].find(([, entry]) =>
      live.spec.kind === 'codex'
        ? entry.exposed && entry.turnId === live.engineSession?.turnId && (entry.name === 'ask_user' || entry.name === 'show_view')
        : ['ask_user', 'show_view', 'browser_handoff', 'computer_handoff'].includes(entry?.name))
    const remaining = []
    let answered = openCall === undefined
    for (const message of users) {
      if (!answered && openCall !== undefined) {
        const [id, pending] = openCall
        live.pending.delete(id)
        const answer = textOf(message.content)
        if (pending.handedOff) handedOffResults.push(`Host ${pending.name} user answer: ${answer}`)
        else settled.push({ name: pending.name, text: answer, isError: false })
        pending.resolve({ text: answer })
        if (Array.isArray(message.content) && message.content.some(block => ['image', 'localImage', 'file'].includes(block.type))) {
          remaining.push({ ...message, content: message.content.filter(block => block.type !== 'text') })
        }
        answered = true
      } else {
        remaining.push(message)
      }
    }

    if (live.deferredDone !== undefined && live.pending.size === 0) {
      live.push(live.deferredDone)
      live.deferredDone = undefined
    }
    const unseenScheduleReportMsgs = live.schedulerAudience === 'human' && !fresh
      ? delta.filter(message => isCrossAudienceScheduleReport(message) && !live.seenScheduleReportIds?.has(message.id))
      : []
    const unseenScheduleReports = unseenScheduleReportMsgs
      .map(message => textOf(message.content).trim())
      .filter(text => text !== '')
      .map(text => `[Scheduled report shown earlier in this chat]\n${text}`)
    const contextText = [...handedOffResults, ...unseenScheduleReports, ...delta.filter(nativeContextMessage)
      .map(message => textOf(message.content))].filter(text => text !== '').join('\n')

    const hotPreemptMatch = schedulerResume
      ? (matchedPreemptedContinuation ?? findPreemptedContinuation(live, this.deps.record(live.contextKey ?? sessionId), control))
      : undefined
    const preemptedCheckpoint = hotPreemptMatch?.checkpoint
      ?? live.preemptedForHuman
      ?? (this.deps.record(live.contextKey ?? sessionId)?.nativeCheckpoint?.state === 'preempted-idle'
        ? this.deps.record(live.contextKey ?? sessionId).nativeCheckpoint
        : undefined)
    if (schedulerResume && patrol?.hold && preemptedCheckpoint && !ownsPatrolCheckpoint(preemptedCheckpoint)) {
      throw new LlmError('Patrol checkpoint belongs to a different input.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    if (schedulerResume && !preemptedColdResume && preemptedCheckpoint === undefined) {
      if (patrol?.hold && !resolvedToolMessage) {
        throw new LlmError('Patrol continuation lacks a verified dispatch state. No input was sent.', 'NATIVE_CONTINUATION_UNVERIFIED')
      }
      if (fresh) {
        // v18.43.2：同一原生会话在本续件让出后又处理了其他回合，原交接标记已被覆盖。
        // 原生会话本身仍完整保留这段工作的上下文：会话空闲、无挂起调用、无缓冲事件时，
        // 改为在同一会话里发续跑指令，而不是直接放弃这段后台工作。
        const canResumeOnSameBrain = !patrol?.hold && !patrol?.followup && !aside && !live.dead && live.engineSession !== undefined
          && typeof live.cliSessionId === 'string' && live.cliSessionId !== ''
          && live.state === 'idle'
          && live.pending.size === 0 && live.events.length === 0 && live.queue.length === 0
          && Number.isSafeInteger(control?.source?.originTurn)
        if (canResumeOnSameBrain) {
          live.parked = false
          const originTurn = control.source.originTurn
          const laneText = typeof control.source.lane === 'string' && control.source.lane !== '' ? `（${control.source.lane}）` : ''
          const resumeText = [
            contextText,
            `[Host note] 这是第 ${originTurn} 回合${laneText}让出后的续跑。之后这个会话处理过其他消息，但那段工作的完整过程仍在你当前的上下文里。`
              + '请先核对哪些步骤已经完成（尤其已发出的消息和已写入的文件），只继续未完成的部分，不要重复已完成的动作。若已全部完成，直接给出结果；无需再做事时只回复 [PASS]。',
            textOf(control.content),
          ].filter(Boolean).join('\n\n')
          const priorHanded = live.handed
          this.deps.saveRecord(live.contextKey ?? sessionId, {
            ...this.deps.record(live.contextKey ?? sessionId),
            continuationReview: { messageId: control.id, originTurn, previousTurn: control.source.previousTurn, contextKey: live.contextKey, handedId: priorHanded, code: 'NATIVE_CONTINUATION_RESUMED_SAME_SESSION', at: Date.now() },
          })
          live.schedulerLane = options.schedulerLane ?? control.source.lane ?? live.schedulerLane ?? 'public'
          live.activeTurnIsHuman = false
          live.activeSliceStart = Date.now()
          // v18.43.4：发送续跑指令前必须将 live.handed 推进至 control.id（或已结算工具消息），
          // 否则本轮 Step 1 发起工具调用后，Step 2 携带 tool/result 返回时 messages 中查不到旧 handedId，
          // 会误判 fresh=true 导致 delta 为空、工具结果无法回填并抛出 NATIVE_CONTINUATION_UNVERIFIED。
          live.handed = resolvedToolMessage?.id ?? control?.id ?? priorHanded
          await this.sendInput(live, resumeText, options.signal, options.reasoningEffort, live.nativePermissionResult?.originalInputId ?? priorHanded, live.promptHash)
          live.checkpointState = undefined
          this.persistNativeCheckpoint(live)
          yield* this.drain(live, options)
          return
        }
        const reason = `Native continuation ${control.id} lost its handed input marker; verify the original native turn. No business was replayed.`
        this.deps.saveRecord(live.contextKey ?? sessionId, {
          ...this.deps.record(live.contextKey ?? sessionId),
          continuationReview: { messageId: control.id, originTurn: control.source.originTurn, previousTurn: control.source.previousTurn, contextKey: live.contextKey, handedId: live.handed, code: 'NATIVE_CONTINUATION_UNVERIFIED', reason, at: Date.now() },
        })
        throw new LlmError(reason, 'NATIVE_CONTINUATION_UNVERIFIED')
      }
      if (resolvedToolMessage !== undefined) live.handed = resolvedToolMessage.id
      yield* this.drain(live, options)
      return
    }
    if (schedulerResume && preemptedCheckpoint !== undefined && live.engineSession !== undefined) {
      const resumeText = [
        contextText,
        textOf(control.content) || 'The foreground user message has been handled. Resume only the unfinished background work from where it paused without repeating completed steps.',
      ].filter(Boolean).join('\n\n')
      const originalOwnerId = preemptedCheckpoint.nativePermissionResult?.originalInputId
        ?? live.nativePermissionResult?.originalInputId
        ?? preemptedCheckpoint.handedId
        ?? live.handed
      clearPreemptedContinuation(live, hotPreemptMatch)
      live.preemptedForHuman = undefined
      live.parked = false
      live.schedulerLane = options.schedulerLane ?? preemptedCheckpoint.lane ?? live.schedulerLane ?? 'public'
      live.activeTurnIsHuman = false
      live.activeSliceStart = Date.now()
      // v18.43.4：同步推进 live.handed 至 control.id，确保抢占续跑后的 Step 2+ 工具调用结果可精准定位 delta。
      live.handed = resolvedToolMessage?.id ?? control?.id ?? live.handed
      await this.sendInput(live, resumeText, options.signal, options.reasoningEffort, originalOwnerId, live.promptHash)
      live.checkpointState = undefined
      this.persistNativeCheckpoint(live)
      yield* this.drain(live, options)
      return
    }

    const lateSettled = live.spec.kind !== 'acp' && settled.length > 0 && live.engineSession !== undefined && live.engine.canSteer?.(live.engineSession) === false
    const settledText = settled.length > 0
      ? `The calls that were waiting on the user are settled:\n\n${settled.map(entry => `${entry.name} → ${entry.text === '' ? (entry.isError ? 'failed' : 'no result') : entry.text}`).join('\n')}\n\nContinue from where the turn stopped.`
      : ''

    const lastNonContext = [...messages].reverse().find(message => !nativeContextMessage(message) && message.role !== 'system')
    const tailHasUnansweredUser = lastNonContext !== undefined && nativeUserInput(lastNonContext)
    const hasBusinessInput = preemptedColdResume || handedOffResults.length > 0 || lateSettled || (fresh
      ? (admittedHere ? messages.some(message => nativeUserInput(message) && admittedHere.has(message.id)) : tailHasUnansweredUser)
      : remaining.length > 0)
    if (patrol?.followup && hasBusinessInput && !resolvedToolMessage) {
      throw new LlmError('Patrol follow-up has no matching tool result. No input was sent.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    if (patrol?.original && !hasBusinessInput) {
      throw new LlmError('The patrol input cannot be safely admitted.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    if (!hasBusinessInput && resolvedToolMessage === undefined && settled.length === 0 && !schedulerResume) {
      // 已交接不代表服务端已接收。相同原件重入时保留失败，不能伪装成成功去重或重发原文。
      if (live.spec.nativeZcode && live.handed && control?.id === live.handed && at >= 0) {
        const record = this.deps.record(live.contextKey ?? sessionId)
        if (record?.zcodeRejectedInput === live.handed && record.handedId === live.handed &&
            record.hostSessionId === sessionId && record.route === live.route && record.cliSessionId === live.cliSessionId) {
          throw new LlmError('Provider rejected the model request.', 'invalid_model_request')
        }
      }
      if (live.state === 'suspended' && live.pending.size === 0 && !this.isNativeEngineActive(live)) {
        live.state = 'idle'
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const hostInstructions = messages.filter(message => message.role === 'system').map(message => textOf(message.content)).join('\n').trim()
    const system = live.spec.kind === 'codex' && hostInstructions !== ''
      ? hostInstructions + '\n\nDS Bot native tool names in code mode are qualified. For host read, use tools.mcp__dsbot__read({file_path, offset, limit}); tools.read is not its JavaScript name. Use the exact names in ALL_TOOLS. For required full reads, return one file or page per output and keep reading from the last visible line until its end. If code mode truncates output, use smaller line ranges. If a read-only call to the local DS Bot MCP fails specifically with a transport send error, retry the same read once. Report a persistent failure with the affected file and last verified line. This retry applies only to reads. Treat account memory and historical conversation as context. Use the current request for the task and verify any current result afresh.'
      : nativeGateInstructions(live.spec, hostInstructions)
    const promptHash = system === '' ? undefined : createHash('sha256').update(system).digest('hex')
    const mcp = await this.ensureMcp(live, () => this.deps.toolsFor(options))
    const cwd = live.cwd ?? await this.deps.cwdFor(sessionId)
    live.cwd = cwd
    if (live.route === 'local-codex-cli' && this.deps.rt?.isBotSession) await this.prepareCodexProject(live, cwd)
    live.codexProject?.verify()
    if (live.route === 'local-cursor-cli' && this.deps.rt?.isBotSession) {
      live.cursorProject ??= bindConversationScope(this.deps.rt, live, cwd, 'cursor')
      live.cursorProject?.verify()
    }
    if (live.spec.kind === 'acp' && !live.checkedDshProject) {
      try {
        live.dshProjectRoot = dshProjectRoot(live.spec, nativeHarnessRoot(), this.deps.findExecutable)
      } catch (error) {
        if (error?.code === 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED') throw error
      }
      live.checkedDshProject = true
    }
    if (live.dshProjectRoot) {
      if (!live.dshProject) {
        await this.deps.rt.save()
        live.dshProject = bindConversationScope(this.deps.rt, live, cwd, 'dsh')
      }
      live.dshProject.verify()
    }
    if (live.spec.nativeAntigravity === true && this.deps.rt?.isBotSession) {
      if (!live.antigravityProject) {
        await this.deps.rt.save?.()
        try {
          live.antigravityProject = bindConversationScope(this.deps.rt, live, cwd, 'antigravity')
        } catch (error) {
          if (error?.code !== 'INVALID_HARNESS_ROOT') throw error
        }
      }
      live.antigravityProject?.verify()
    }

    const preset = aside ? 'read-only' : live.route === 'local-cursor-cli' && this.deps.cursorPresetFor
      ? await this.deps.cursorPresetFor(sessionId)
      : this.deps.presetFor(sessionId)
    live.preset = preset
    const mode = cliMode(live.spec.kind, preset)
    if (live.spec.kind === 'codex') {
      live.nativePermission = aside
        ? { sandbox: 'read-only', approvalPolicy: 'on-request' }
        : (this.deps.codexPermissionFor
          ? await this.deps.codexPermissionFor(sessionId)
          : { sandbox: mode ?? 'workspace-write', approvalPolicy: mode === 'danger-full-access' ? 'never' : 'on-request' })
    }
    const firstHydrogenExtra = live.spec.nativeAntigravity === true && options.model === 'gemini-4-hydrogen'
      && options.reasoningEffort === 'xhigh' && live.cliSessionId === undefined && live.engineSession === undefined
      && !aside && !schedulerResume && options.schedulerAudience === 'human' && (options.schedulerLane ?? 'public') === 'public'
      && !this.deps.rt?.groupOwners?.get(sessionId)
    const nativeSystem = system !== '' && live.spec.nativeAntigravity === true && typeof hostPrompt.antigravityStartupContext === 'function'
      ? hostPrompt.antigravityStartupContext(system, this.deps.rt, sessionId, firstHydrogenExtra)
      : system
    const instructions = nativeSystem === '' ? undefined : nativeSystem

    let freshCli = live.cliSessionId === undefined
    let miniMaxReplacement = false
    const codexContextWindow = live.spec.kind === 'codex'
      ? this.deps.rt?.customContextWindowOf?.({ sessionId, provider: live.route, model: options.model })
      : undefined
    // 若用户在空闲期间调整了 Codex 自定义上下文窗口，则温和重开线程使 thread/resume 携带新的 model_context_window。
    if (live.spec.kind === 'codex' && live.engineSession !== undefined && live.state === 'idle'
      && live.appliedContextWindow !== codexContextWindow) {
      live.engine?.forget?.(live.contextKey ?? sessionId)
      live.engineSession = undefined
    }
    if (live.engineSession === undefined) {
      // 仅在可靠的当前容量确实耗尽时轮转，不因累计压缩次数或固定令牌阈值丢弃会话。
      if ((live.spec.nativeMiniMax === true || live.spec.nativeZcode === true) && !aside && !schedulerResume && typeof live.cliSessionId === 'string'
          && live.pending.size === 0 && !this.deps.record(live.contextKey)?.startUncertain
          && !Object.keys(this.deps.record(live.contextKey)?.nativeOutbox ?? {}).length
          && atNativeCapacity(live, live.route, live.spec, live.model)) {
        live.cliSessionId = undefined
        live.handed = undefined
        live.promptHash = undefined
        live.engineBridged = true
        freshCli = true
      }
      if (live.route === 'local-cursor-cli' || live.spec.nativeMiniMax === true || live.spec.kind === 'acp') live.cursorToolNames = this.cursorToolNames(options)
      const openArgs = {
        cwd,
        mcp,
        resumeId: live.cliSessionId,
        ...((live.spec.nativeMiniMax === true || live.spec.nativeZcode === true) && !aside && !schedulerResume
          && typeof live.cliSessionId === 'string' && typeof control?.id === 'string' && control.id !== ''
          && ['user', 'user-question-reply', 'bot', 'schedule'].includes(control?.source?.kind)
          && (admittedHere === undefined || (admittedHere.size >= 1 && admittedHere.has(control.id)))
          && !options.signal?.aborted && live.handed !== control.id
          && live.pending.size === 0 && !this.deps.record(live.contextKey)?.startUncertain
          && !Object.keys(this.deps.record(live.contextKey)?.nativeOutbox ?? {}).length ? {
            onMiniMaxMissingResume: status => this.persistMiniMaxResumeStatus(live, control.id, status, options.signal),
          } : {}),
        ...(live.route === 'local-opencode' && !aside && admittedHere?.has(control?.id) ? {
          onResumeStatus: status => this.persistNativeResumeStatus(live, control.id, status),
        } : {}),
        mode,
        ...(live.spec.kind === 'codex' ? { permission: live.nativePermission } : {}),
        ...(live.spec.kind === 'codex' && codexContextWindow !== undefined ? { contextWindow: codexContextWindow } : {}),
        preset,
        ...(live.dshProject ? { verifyDshPermission: true } : {}),
        ...(live.route === 'local-opencode' || live.spec.nativeZcode === true || live.spec.nativeMiniMax === true ? { hostSessionId: sessionId } : {}),
        ...(live.route === 'local-cursor-cli' ? {
          hostSessionId: sessionId,
          currentOwner: () => { live.cursorProject?.verify(); return this.deps.cursorOwnerFor?.(sessionId) },
          currentPreset: this.deps.cursorPresetReader?.(sessionId, aside) ?? (() => preset),
        } : {}),
        model: options.model,
        ...(live.spec.nativeAntigravity === true ? {
          ownerBotId: this.resolveOwnerBotId(sessionId),
          hostContextKey: live.contextKey ?? sessionId,
        } : {}),
        defaultEffort: live.spec.nativeAntigravity === true ? live.nativeConfig?.defaultEffort : live.defaultEffort,
        effort: live.spec.nativeAntigravity === true ? live.nativeConfig?.effort : live.effort,
        ...(live.spec.nativeAntigravity === true && live.agyAccountSwitched ? { accountSwitched: true, allowFreshFallback: true } : {}),
        instructions: live.spec.kind === 'codex' && freshCli ? instructions : undefined,
        system: live.spec.kind === 'claude' ? instructions : undefined,
      }
      if (live.route === 'local-opencode' || live.spec.nativeMiniMax === true) await this.deps.flushRecords?.()
      const recordFailure = live.spec.kind === 'acp' && !live.spec.nativeAntigravity && !aside
        ? this.deps.acpFailure?.(live.route, live.spec, sessionId) : undefined
      const recordCommand = live.spec.kind === 'acp' && live.spec.custom && !aside
        ? this.deps.commandCheck?.(live.route, live.spec, sessionId) : undefined
      try {
        live.engineSession = await live.engine.open(live.contextKey ?? sessionId, openArgs)
          .catch((error) => { throw toLlmError(error, live) })
        if (live.spec.kind === 'acp' && !live.spec.nativeAntigravity) {
          const session = live.engineSession
          session.onAcpFailure = recordFailure && (code => {
            if (!live.dead && !live.closing && !this.disposed && session === live.engineSession) recordFailure(code)
          })
        }
        if (recordCommand) {
          const session = live.engineSession
          session.onCommandReceipt = outcome => {
            if (!live.dead && !live.closing && !this.disposed && session === live.engineSession) recordCommand(outcome)
          }
        }
      } catch (openError) {
        if (await this.tryAgyFailover(live, options, openError)) {
          yield* this.stream({ ...options, [AGY_FAILOVER_RETRIED]: true })
          return
        }
        if (live.engineSession === undefined && !live.started) {
          await this.closeLive(live, { idle: true }).catch(() => {})
        }
        throw openError
      }
      if (live.engineSession?.replacedSessionOfOtherAccount === true) {
        live.cliSessionId = undefined
        live.agyAccountSwitched = true
      }
      live.codexProject?.confirm(live.engineSession.threadId)
      if (live.spec.kind === 'codex') live.appliedContextWindow = codexContextWindow
      live.cursorProject?.confirm(live.engineSession.acpSessionId)
      if (live.cursorProject) live.engineSession.cursorHostProject = live.cursorProject
      live.antigravityProject?.confirm(live.engineSession.acpSessionId)
      live.dshProject?.confirm(live.engineSession.acpSessionId)
      if (aside) {
        if (live.spec.kind === 'codex') {
          if (live.engineSession.permission?.sandbox !== 'read-only') throw new LlmError('The native provider did not confirm an independent read-only side context. No side prompt was sent.', 'NATIVE_SIDE_READONLY_UNVERIFIED')
        } else if (live.spec.kind === 'acp') {
          const appliedMode = acpMode('read-only', live.engineSession.modes, live.spec.modes)
          const applied = (live.engineSession.configOptions ?? []).find(x => (x.category ?? x.id) === 'mode')?.currentValue
          if (!appliedMode || applied !== appliedMode) throw new LlmError('This native provider cannot confirm a read-only side context. No side prompt was sent.', 'NATIVE_SIDE_READONLY_UNVERIFIED')
        } else throw new LlmError('This native route has no verified read-only side capability. No side prompt was sent.', 'NATIVE_SIDE_READONLY_UNVERIFIED')
      }
      const reportedId = live.engineSession.acpSessionId ?? live.engineSession.threadId ?? live.engineSession.cliSessionId
      if (live.engineSession.miniMaxReplacementFor !== undefined || live.engineSession.replacedSessionOfOtherAccount === true) {
        if (live.engineSession.miniMaxReplacementFor !== undefined) miniMaxReplacement = true
        freshCli = true
        live.promptHash = undefined
        live.handed = undefined
      }
      adoptNativeSession(live, reportedId, freshCli)
      if (live.spec.kind === 'acp') {
        if (live.engineSession.defaultEffort !== undefined) live.defaultEffort = live.engineSession.defaultEffort
        live.effort = live.engineSession.effort
        if (live.spec.nativeAntigravity === true) {
          live.nativeConfig = { defaultEffort: live.engineSession.defaultEffort, effort: live.engineSession.effort }
        }
      }
      live.started = true
      const session = live.engineSession
      const token = live.pumpToken = {}
      void (async () => {
        try {
          while (live.pumpToken === token && !live.dead) {
            const event = await session.next()
            if (live.pumpToken === token && !live.dead) live.push(event)
          }
        } catch (error) {
          if (live.pumpToken === token && !live.dead) live.push({ type: 'error', error })
        }
      })()
      if (live.spec.kind !== 'acp' && (live.spec.kind !== 'codex' || freshCli) && instructions !== undefined) live.promptHash = promptHash
      this.deps.saveRecord(live.contextKey ?? sessionId, this.recordOf(live, { cwd, promptHash: live.promptHash ?? promptHash, model: options.model }))
      const pendingId = session.whenSessionId?.()
      if (pendingId !== undefined) {
        void pendingId.then((id) => {
          if (id === undefined || live.dead) return
          live.cliSessionId = id
          this.deps.saveRecord(live.contextKey ?? sessionId, this.recordOf(live, { cliSessionId: id, cwd, promptHash: live.promptHash ?? promptHash, model: options.model }))
        })
      }
    }

    if (preemptedColdResume) {
      const resumeText = [
        contextText,
        textOf(control.content) || 'The foreground user message has been handled. Resume only the unfinished background work from where it paused without repeating completed steps.',
      ].filter(Boolean).join('\n\n')
      const originalOwnerId = preemptedCheckpoint?.nativePermissionResult?.originalInputId
        ?? live.nativePermissionResult?.originalInputId
        ?? preemptedCheckpoint?.handedId
        ?? live.handed
      live.preemptedForHuman = undefined
      live.parked = false
      live.activeSliceStart = Date.now()
      await this.sendInput(live, resumeText, options.signal, options.reasoningEffort, originalOwnerId, live.promptHash ?? promptHash)
      live.checkpointState = undefined
      this.persistNativeCheckpoint(live)
      yield* this.drain(live, options)
      return
    }

    const replayed = []
    const replayInputIds = new Set(admittedHere ?? [])
    if (replayInputIds.size === 0) {
      const lastInputId = this.handedMessage(messages)?.id
      if (lastInputId !== undefined) replayInputIds.add(lastInputId)
    }
    const replaySystem = live.spec.kind === 'codex' ? '' : nativeSystem
    const recoveryContext = independentDsh && hasBusinessInput ? DSH_INDEPENDENT_CONTEXT
      : (live.openCodePublicRecovery !== undefined && control?.id !== undefined && live.openCodePublicRecovery.inputId === control.id && hasBusinessInput)
        ? publicRecoveryContext(live.openCodePublicRecovery)
        : ''
    let promptText = fresh ? renderReplayText(messages, replaySystem, replayed, replayInputIds, { bridged: live.agyAccountSwitched === true || live.engineBridged === true })
      : [contextText, ...remaining.map(message => textOf(message.content))].filter(text => text !== '').join('\n\n')
    if (live.engineBridged === true && fresh) live.engineBridged = false
    if (miniMaxReplacement) {
      const priorMessages = messages.filter(m => m.role !== 'system' && m.id !== control?.id)
      const bridgedDigest = priorMessages.length > 0
        ? renderReplayText(priorMessages, '', [], new Set(), { bridged: true }).trim()
        : ''
      promptText = [
        instructions,
        'The earlier native conversation is unavailable. Handle only the current request and do not repeat earlier work.',
        ...(bridgedDigest ? [`[Recent DS Bot transcript context for continuity]\n${bridgedDigest}`] : []),
        textOf(control.content),
      ].filter(Boolean).join('\n\n')
    }
    if (recoveryContext) promptText = recoveryContext + promptText
    if (live.approvalIsolation !== undefined && control?.id !== undefined && live.approvalIsolation.forInput === control.id) {
      promptText = `${live.approvalIsolation.reason} No earlier approval or action is inherited. Use read_own_chat if past facts are required.\n\n${promptText}`
    }
    let sentInstructions = live.spec.kind !== 'acp' && freshCli && instructions !== undefined
    if (instructions !== undefined && !freshCli && live.promptHash !== promptHash) {
      const updated = `Updated team instructions (replace earlier ones):\n\n${instructions}`
      if (live.spec.kind === 'codex') {
        if (live.state === 'idle' || promptText !== '') {
          await live.engine.instruct?.(live.engineSession, updated)
          sentInstructions = true
        }
      } else if (promptText !== '' || ((live.spec.kind === 'acp' || live.spec.kind === 'claude') && live.state === 'idle')) {
        promptText = promptText === '' ? updated : `${updated}\n\n${promptText}`
        sentInstructions = true
      }
    }
    if (lateSettled) {
      promptText = promptText === '' ? settledText : `${settledText}\n\n${promptText}`
      this.discardTurnOutput(live)
      live.state = 'idle'
    } else if (settledText !== '' && live.spec.kind === 'claude') {
      live.continuation = settledText
    }
    const taskContext = taskReceipt && hasBusinessInput ? taskReceipt + '\n\n' : ''
    if (taskContext && promptText) promptText = taskContext + promptText
    const imageContext = taskContext + recoveryContext + (fresh
      ? [sentInstructions && !freshCli && live.spec.kind !== 'codex' ? `Updated team instructions (replace earlier ones):\n\n${instructions}` : '', replaySystem === '' ? '' : `The team instructions for this conversation:\n${replaySystem}\n\n`].filter(Boolean).join('\n\n')
      : [sentInstructions && !freshCli && live.spec.kind !== 'codex' ? `Updated team instructions (replace earlier ones):\n\n${instructions}` : '', lateSettled ? settledText : '', contextText].filter(Boolean).join('\n\n'))
    const replacementContext = [instructions, 'The earlier native conversation is unavailable. Handle only the current request and do not repeat earlier work.'].filter(Boolean).join('\n\n')
    const codexInput = hasBusinessInput ? await this.agentInput(
      live,
      miniMaxReplacement ? [control] : fresh ? replayed : remaining,
      miniMaxReplacement ? taskContext + replacementContext : imageContext,
      !miniMaxReplacement && fresh,
      replayInputIds,
      options.signal,
    ) : undefined
    if (miniMaxReplacement) await this.deps.flushRecords?.()
    if (live.dshProject) {
      live.dshProject.verify()
      if (hasBusinessInput) await live.engine.confirmDshPermission(live.engineSession, preset, live.engineSession.configOptions)
      await this.deps.flushRecords?.()
    }
    if (!aside && live.route === 'local-cursor-cli' && hasBusinessInput
        && await this.deps.rt?.fenceCursorHumanDispatch?.(sessionId, control, options.signal) === false) {
      throw new LlmError('The original Cursor request could not be durably bound before dispatch.', 'NATIVE_HUMAN_DISPATCH_UNCONFIRMED')
    }
    if (patrol?.commit && hasBusinessInput && !await patrol.commit()) {
      throw new LlmError('Patrol dispatch could not be persisted. No input was sent.', 'NATIVE_DISPATCH_UNCONFIRMED')
    }
    if (patrol?.original && (!hasBusinessInput || !promptText && !codexInput?.length)) {
      throw new LlmError('No eligible patrol input was found.', 'NATIVE_CONTINUATION_UNVERIFIED')
    }
    let queuedHydrogen
    const last = this.handedMessage(messages)
    if (hasBusinessInput && (promptText !== '' || codexInput?.length)) {
      const recovery = live.openCodePublicRecovery
      if (recovery?.failedApi && recovery.inputId === control?.id && !schedulerResume) {
        const key = live.contextKey, record = this.deps.record(key)
        if (!freshCli || options.signal?.aborted || typeof live.cliSessionId !== 'string' || live.cliSessionId === recovery.prior.nativeSessionId
            || record?.openCodeRecoveryDispatch || record?.cliSessionId !== live.cliSessionId
            || typeof this.deps.flushRecords !== 'function') {
          throw new LlmError('OpenCode could not confirm a fresh native context for this original. No prompt was sent.', 'NATIVE_PUBLIC_CONTEXT_UNVERIFIED')
        }
        live.openCodeRecoveryDispatch = {
          version: 1, inputId: control.id, nativeSessionId: live.cliSessionId,
          failedContextKey: recovery.prior.contextKey, failedNativeSessionId: recovery.prior.nativeSessionId, at: Date.now(),
        }
        this.deps.saveRecord(key, { ...record, openCodeRecoveryDispatch: live.openCodeRecoveryDispatch })
        await this.deps.flushRecords()
        if (options.signal?.aborted || this.deps.record(key)?.openCodeRecoveryDispatch?.inputId !== control.id) {
          throw new LlmError('OpenCode independent input lost its committed handoff. No prompt was sent.', 'NATIVE_PUBLIC_CONTEXT_UNVERIFIED')
        }
      }
      if (independentDsh) {
        const key = live.contextKey
        const record = this.deps.record(key)
        if (!live.dshProject || !freshCli || !live.cliSessionId || live.cliSessionId === independentDsh.oldNativeId
            || record?.cliSessionId !== live.cliSessionId || record.dshRecoveryDispatch || options.signal?.aborted
            || typeof this.deps.flushRecords !== 'function') {
          throw new LlmError('The independent DSH original could not be bound to a fresh native session.', 'NATIVE_DSH_UNSETTLED_CONTEXT')
        }
        live.dshRecoveryDispatch = { version: 1, inputId: independentDsh.inputId, nativeId: live.cliSessionId, failedEndSeq: independentDsh.failedEndSeq }
        this.deps.saveRecord(key, { ...record, dshRecoveryDispatch: live.dshRecoveryDispatch })
        await this.deps.flushRecords()
        options.signal?.throwIfAborted()
        live.dshProject.verify()
        live.dshIndependent = undefined
      }
      if (agyAnswer) {
        options.signal?.throwIfAborted()
        const policy = await this.deps.agyQuestionPolicy(live.sessionId).catch(() => undefined)
        options.signal?.throwIfAborted()
        if (!ownsAgyAnswer(live, agyAnswer.id, this.agyQuestionOwner(live.sessionId), policy, this.deps.presetFor(live.sessionId))) {
          throw new LlmError(agyQuestionFailure, 'NATIVE_QUESTION_CONTEXT_UNVERIFIED')
        }
        live.agyQuestion = undefined
      }
      if (deferred) await this.bindDeferredPeerReceipt(live, options, deferred, freshCli)
      queuedHydrogen = await this.sendInput(
        live,
        codexInput ?? promptText,
        options.signal,
        options.reasoningEffort,
        miniMaxReplacement ? control.id : last?.id ?? live.handed,
        sentInstructions || live.spec.kind === 'acp' && freshCli ? promptHash : live.promptHash,
        undefined,
        live.spec.nativeMiniMax === true && !aside && !schedulerResume
          && options.schedulerAudience === 'human' && (options.schedulerLane ?? 'public') === 'public'
          && options.schedulerContext === undefined && control?.source?.kind === 'user'
          && admittedHere?.size === 1 && admittedHere.has(control.id) ? control.id : undefined,
        settledText,
      )
      if (queuedHydrogen !== true) {
        if (sentInstructions) live.promptHash = promptHash
        if (live.spec.kind === 'acp' && (freshCli || sentInstructions)) live.promptHash = promptHash
      }
    }
    if (hasBusinessInput && live.spec.kind === 'acp' && freshCli && promptText === '' && !codexInput?.length && instructions !== undefined) {
      queuedHydrogen = await this.sendInput(live, `Follow these instructions from the user's team for everything you do here. They sit on top of your own; when they conflict, these win.\n\n${instructions}`, options.signal, options.reasoningEffort, last?.id ?? live.handed, promptHash)
      if (queuedHydrogen !== true) live.promptHash = promptHash
    }

    live.hasHandedBefore = false
    if (last !== undefined && queuedHydrogen !== true) {
      if (unseenScheduleReportMsgs.length > 0) {
        live.seenScheduleReportIds ??= new Set()
        for (const msg of unseenScheduleReportMsgs) {
          if (typeof msg.id === 'string') live.seenScheduleReportIds.add(msg.id)
        }
      }
      live.handedBefore = live.handed
      live.hasHandedBefore = true
      live.handed = last.id
      if (last.role === 'user') live.admittedInputId = last.id
      if (last.role === 'user' && ['user', 'user-question-reply'].includes(last.source?.kind)) live.humanInputId = last.id
      this.deps.saveRecord(live.contextKey ?? sessionId, this.recordOf(live, { cwd, promptHash: live.promptHash ?? promptHash, model: options.model }))
      if (live.route === 'local-opencode' && !aside && live.schedulerAudience === 'human' && live.schedulerLane === 'public'
          && last.role === 'user' && ['user', 'user-question-reply'].includes(last.source?.kind)
          && live.nativePermissionResult?.originalInputId === last.id) {
        live.checkpointState = undefined
        live.checkpointPendingKey = undefined
        this.persistNativeCheckpoint(live)
        await this.deps.flushRecords?.()
      }
    }

    try {
      yield* this.drain(live, options)
    } catch (error) {
      this.rollbackUnread(live, sessionId)
      if (live.spec.nativeZcode && error?.code === 'invalid_model_request' && !aside && !schedulerResume &&
          last?.role === 'user' && last.id && last.id === live.handed && control?.id === last.id) {
        const key = live.contextKey ?? sessionId
        const record = this.deps.record(key)
        if (record?.handedId === last.id && record.cliSessionId === live.cliSessionId &&
            record.hostSessionId === sessionId && record.route === live.route) {
          this.deps.saveRecord(key, { ...record, zcodeRejectedInput: last.id })
        }
      }
      const zeroProgressBeforeFailure = live.nativeProgress !== true && live.pending.size === 0
      if ((!patrol?.commit || zeroProgressBeforeFailure) && live.resumeLost === true && options[RESUME_RETRIED] !== true) {
        live.resumeLost = false
        yield* this.stream({ ...options, [RESUME_RETRIED]: true })
        return
      }
      if ((!patrol?.commit || zeroProgressBeforeFailure) && await this.tryAgyStaleConversationReset(live, options, error)) {
        yield* this.stream({ ...options, [AGY_STALE_RETRIED]: true })
        return
      }
      const canReplayAgy = (!patrol?.commit || zeroProgressBeforeFailure)
        && options?.[AGY_FAILOVER_RETRIED] !== true
        && live.nativeProgress !== true
        && live.pending.size === 0
      if (await this.tryAgyFailover(live, options, error, { allowReplay: canReplayAgy })) {
        yield* this.stream({ ...options, [AGY_FAILOVER_RETRIED]: true })
        return
      }
      if (patrol?.commit && hasBusinessInput) {
        const causeCode = error?.code ? String(error.code) : 'ERROR'
        const causeMsg = String(error?.message ?? error ?? '').trim().slice(0, 220)
        const detail = causeMsg ? ` (${causeCode}: ${causeMsg})` : ` (${causeCode})`
        throw new LlmError(`Patrol did not confirm completion after dispatch${detail}. No automatic resend.`, 'NATIVE_DISPATCH_UNCONFIRMED', { cause: error })
      }
      throw error
    }
  }

  // v18.45.46: after the same Antigravity account logs in again, resuming a conversation created under the previous
  // login can be refused (403 PERMISSION_DENIED / "Select an available model"). With no side effects yet, retire that
  // native conversation once, drop the cached catalogue and replay the turn on a fresh conversation.
  async tryAgyStaleConversationReset(live, options, error) {
    if (live?.spec?.nativeAntigravity !== true) return false
    if (options?.signal?.aborted || options?.[AGY_STALE_RETRIED] === true) return false
    if (live.nativeProgress === true || (live.pending?.size ?? 0) !== 0) return false
    if (typeof live.cliSessionId !== 'string' || live.cliSessionId === '') return false
    if (!isAgyStaleConversationError(error)) return false
    live.runawayPoisonedCliSessionId = live.cliSessionId
    live.poisonedByRunaway = true
    this.modelCache?.delete?.(live.route)
    this.engines?.get?.(live.route)?.clearModelCache?.()
    if (live.hasHandedBefore === true) live.handed = live.handedBefore
    const recordKey = live.contextKey ?? options?.sessionId ?? live.sessionId
    if (recordKey && typeof this.deps?.saveRecord === 'function' && typeof this.deps?.record === 'function') {
      this.deps.saveRecord(recordKey, this.recordOf(live, { cwd: live.cwd, promptHash: live.promptHash, model: options?.model }))
    }
    this.deps?.rt?.warn?.('ds-bot: Antigravity refused a resumed conversation (%s); retrying once on a fresh conversation', String(error?.message ?? error).slice(0, 160))
    await this.closeLive(live, { idle: true }).catch(() => {})
    return true
  }

  // Proactively switch accounts and record real quota cooldown even on mid-turn (nativeProgress=true)
  // or post-failover quota errors while strictly refusing to replay turns that already produced side effects.
  async tryAgyFailover(live, options, error, { allowReplay = true } = {}) {
    if (live?.spec?.nativeAntigravity !== true) return false
    if (options?.signal?.aborted) return false
    if (typeof this.deps.failoverAgyAccount !== 'function') return false
    const mapped = toLlmError(error, live)
    if (mapped.code !== 'LOCAL_AGENT_QUOTA' && mapped.code !== 'LOCAL_AGENT_SIGNIN') return false
    const canReplay = allowReplay === true
      && options?.[AGY_FAILOVER_RETRIED] !== true
      && live.nativeProgress !== true
      && (live.pending?.size ?? 0) === 0
    const outcome = await this.deps.failoverAgyAccount(live.agyAccountId, mapped.code, mapped.message).catch(() => undefined)
    if (outcome?.switched !== true) return false
    if (canReplay) {
      if (live.hasHandedBefore === true) {
        live.handed = live.handedBefore
        const recordKey = live.contextKey ?? options?.sessionId ?? live.sessionId
        if (recordKey && typeof this.deps.saveRecord === 'function' && typeof this.deps.record === 'function') {
          this.deps.saveRecord(recordKey, this.recordOf(live, { cwd: live.cwd, promptHash: live.promptHash, model: options?.model }))
        }
      }
      await this.closeLive(live, { idle: true }).catch(() => {})
      return true
    }
    if ((live.pending?.size ?? 0) === 0 && !live.dead) {
      await this.closeLive(live, { idle: true }).catch(() => {})
    }
    return false
  }

  isNativeEngineActive(live) {
    return Boolean(
      (live?.promptInFlight ?? 0) > 0
      || live?.engineSession?.running === true
      || live?.engineSession?.promptPending === true
      || live?.engineSession?.activePrompt !== undefined
      || live?.engineSession?.acpPromptWatch !== undefined
      || live?.engineSession?.starting !== undefined
      || live?.engineSession?.turnStatus === 'inProgress'
    )
  }

  discardTurnOutput(live) {
    live.events = live.events.filter(event => event.type === 'permission' || event.type === 'call')
  }

  sendInput(live, text, signal, effort, originalInputId, promptHash, queuedEntry, miniMaxHumanInputId, settled) {
    this.deps.rt?.insistSavedHydrogenExtra?.(live.sessionId, {
      provider: live.route, model: live.model, reasoningEffort: effort,
    })
    live.mute = false
    if (live.stopped) {
      this.discardTurnOutput(live)
      live.stopped = false
    }
    // 若上一 ACP 回合在非交互式工具挂起（suspended）期间被更新的业务/真人输入抢占，
    // 先结清归属旧输入的非停放非交互式 pending，避免挡住 canPreemptAcp 或导致新输入以 steeredPreempt=false 撞上旧取消错。
    if (live.state === 'suspended' && (live.spec.kind === 'acp' || live.spec.nativeAntigravity === true)
        && originalInputId !== undefined
        && live.pending.size > 0
        && (live.engineSession?.activeToolAudit?.stopped === true
          || !this.isNativeEngineActive(live)
          || live.nativePermissionResult?.originalInputId !== originalInputId)
        && [...live.pending.values()].every(entry => !entry?.nativeParking && !entry?.nativePermissionRequest
          && ![APPROVE_TOOL, 'ask_user', 'show_view', 'browser_handoff', 'computer_handoff'].includes(entry?.name))) {
      for (const [id, pending] of live.pending.entries()) {
        live.pending.delete(id)
        pending.resolve?.({ text: 'The previous suspended native turn was preempted by a newer input.', isError: true })
      }
    }
    // 若残留了非空闲幽灵状态（如孤儿后台工具调用提前终止后漏复位 suspended），但底层引擎实际已完全空闲，
    // 必须直接复位为 idle 正常发送 prompt，严禁将新消息推入队列死等一个永远不会到来的 done。
    if (live.state !== 'idle' && (live.spec.kind === 'acp' || live.spec.nativeAntigravity === true)
        && live.pending.size === 0 && !this.isNativeEngineActive(live)) {
      live.state = 'idle'
      live.steeredPreempt = false
    }
    if (live.spec.nativeAntigravity === true && live.model === 'gemini-4-hydrogen' && queuedEntry === undefined) {
      if (live.state !== 'idle') {
        return this.queueHydrogenInput(live, { nativeQueuedInput: true, hydrogen: true, text, effort, originalInputId, promptHash }, signal)
      }
      const session = this.hydrogenQueueSession(live.sessionId)
      if (originalInputId && session && this.hydrogenQueueReviews(session).has(originalInputId)) {
        throw this.hydrogenQueueReviewError()
      }
    }
    live.codexProject?.verify()
    live.cursorProject?.verify()
    live.replayReceipt = undefined
    if (live.spec.kind === 'codex') return this.sendCodexInput(live, text, signal, effort, originalInputId)
    if (live.state !== 'idle') {
      if (live.spec.kind === 'acp') {
        const queuedItem = {
          nativeQueuedInput: true,
          text,
          originalInputId,
          ...(miniMaxHumanInputId === undefined ? {} : { miniMaxHumanInputId }),
        }
        const canPreemptAcp = originalInputId !== undefined
          && live.pending.size === 0
          && !live.engineSession?.nativePermissions?.size
          && typeof live.engine?.cancel === 'function'
        if (canPreemptAcp) {
          live.queue.unshift(queuedItem)
          live.steeredPreempt = true
          try { live.engine.cancel(live.engineSession) } catch {}
        } else {
          live.queue.push(queuedItem)
        }
        return
      }
      const blocks = Array.isArray(text) ? text : [{ type: 'text', text }]
      const body = settled ? mergeTextBlocks([{ type: 'text', text: settled }, ...blocks]) : blocks
      const recover = () => {
        this.discardTurnOutput(live)
        live.continuation = undefined
        live.state = 'idle'
        return this.sendInput(live, body, signal, effort, originalInputId, promptHash)
      }
      if (live.engine.canSteer?.(live.engineSession) === false) return recover()
      try {
        return Promise.resolve(live.engine.steer(live.engineSession, blocks)).then(() => {}, recover)
      } catch {
        return recover()
      }
    }
    // 启动全新 ACP/Antigravity prompt 前清理空闲期间外部后台任务遗留在缓冲里的孤儿 MCP 调用/尾帧，防毒害本轮回合。
    if ((live.spec.kind === 'acp' || live.spec.nativeAntigravity === true) && ((live.events?.length ?? 0) > 0 || (live.pending?.size ?? 0) > 0)) {
      if (live.pending) {
        for (const pending of live.pending.values()) {
          pending.resolve?.({ text: 'Stale native MCP call from an idle background task was discarded before the next turn.', isError: true })
        }
        live.pending.clear()
      }
      if (Array.isArray(live.events)) live.events.length = 0
    }
    live.state = 'running'
    live.nativeProgress = false
    const turnId = live.route === 'local-cursor-cli' || live.spec.nativeAntigravity === true ? (live.inputTurnId = (live.inputTurnId ?? 0) + 1) : undefined
    if (turnId !== undefined) live.cursorVisibleTurn = undefined
    beginNativePermissionInput(live, originalInputId)
    const observe = queuedEntry === undefined ? undefined : this.observeHydrogenPrompt(live, queuedEntry, turnId)
    let miniMaxQuestion
    if (live.spec.nativeMiniMax === true) {
      const { rt } = this.deps
      const botId = rt?.chatOwners?.get(live.sessionId)
      const engineSession = live.engineSession
      const inputOwner = live.nativePermissionResult
      const preset = this.deps.presetFor(live.sessionId)
      const owns = () => !signal?.aborted && live.dead !== true && engineSession === live.engineSession
        && this.live.get(live.contextKey) === live && this.activeContext.get(live.sessionId) === live.contextKey
        && live.nativePermissionResult === inputOwner && rt.chatOwners.get(live.sessionId) === botId
        && rt.chatOf(botId) === live.sessionId && !rt.groupOwners.has(live.sessionId)
        && this.deps.presetFor(live.sessionId) === preset
      miniMaxQuestion = {
        readOnly: preset === 'read-only',
        ...(botId && miniMaxHumanInputId === originalInputId && typeof miniMaxHumanInputId === 'string'
            && typeof rt?.openMiniMaxQuestion === 'function' ? {
            ask: (question, abort) => rt.openMiniMaxQuestion(live.sessionId, botId, question, abort, owns),
            completionOwner: {
              botId, hostPart: live.sessionId, originalId: originalInputId,
              current: () => owns() && inputOwner?.originalInputId === originalInputId,
            },
          } : {}),
      }
    }
    live.promptInFlight = (live.promptInFlight ?? 0) + 1
    try {
      const completion = Promise.resolve(live.engine.prompt(
        live.engineSession,
        Array.isArray(text) ? text : [{ type: 'text', text }],
        {
          signal,
          effort,
          ...observe,
          ...(miniMaxQuestion ? { miniMaxQuestion } : {}),
          ...(turnId === undefined ? {} : { turnId }),
          ...(live.spec.kind === 'acp' || live.spec.nativeAntigravity === true ? {
            acpHostBusy: () => live.pending.size > 0,
          } : {}),
          ...(live.route === 'local-opencode' ? {
            terminalOwner: {
              version: 1,
              sessionId: live.sessionId,
              contextKey: live.contextKey,
              originalInputId: live.nativePermissionResult?.originalInputId,
              inputTurnId: live.nativePermissionResult?.inputTurnId,
              textReadback: live.schedulerAudience === 'human' && (live.schedulerLane ?? 'public') === 'public'
                && this.deps.presetFor(live.sessionId) === 'read-only' && !this.deps.rt?.groupOwners?.get(live.sessionId),
            },
            terminalBusy: () => live.pending.size > 0 || live.queue.length > 0 || live.events.some(event => ['call', 'permission', 'done', 'error'].includes(event.type)),
          } : {}),
          ...(live.spec.kind === 'codex' ? { permission: live.nativePermission, cwd: live.cwd } : {}),
        },
      )).then(() => {
        const reloadedId = live.engineSession?.reloadedAcpSessionId
        if (reloadedId !== undefined && reloadedId !== live.cliSessionId && !live.dead) {
          live.engineSession.reloadedAcpSessionId = undefined
          live.cliSessionId = reloadedId
          live.antigravityProject?.confirm(reloadedId)
          this.deps.saveRecord(live.contextKey ?? live.sessionId, this.recordOf(live, { cliSessionId: reloadedId, cwd: live.cwd, promptHash: live.promptHash, model: live.model }))
        }
      }).catch((error) => { if (!signal?.aborted) live.push({ type: 'error', turnId, error }) })
        .finally(() => { live.promptInFlight = Math.max(0, (live.promptInFlight ?? 1) - 1) })
      if (live.spec.nativeAntigravity === true) live.promptCompletion = { turnId, finished: completion }
    } catch (error) {
      live.promptInFlight = Math.max(0, (live.promptInFlight ?? 1) - 1)
      live.push({ type: 'error', turnId, error })
    }
  }

  hydrogenQueueSession(sessionId) {
    const session = this.deps.rt?.ctx?.get?.('agents')?.get(sessionId)?.session
    return session?.id === sessionId ? session : undefined
  }

  hydrogenQueueReviews(session) {
    const reviews = new Map()
    for (const event of session.snapshotEvents()) {
      const review = event.data
      if (event.type === AGY_QUEUE_REVIEW && event.ignorable === true && review?.version === 1
          && review.sessionId === session.id && typeof review.originalInputId === 'string'
          && ['waiting', 'attempting', 'refused', 'pretransport-failed'].includes(review.state)) reviews.set(review.originalInputId, review)
    }
    return reviews
  }

  withoutHeldHydrogenInputs(sessionId, options) {
    const session = this.hydrogenQueueSession(sessionId)
    if (session === undefined) return options
    const held = this.hydrogenQueueReviews(session)
    if (held.size === 0) return options
    const lane = options.schedulerLane ?? 'public'
    const audience = options.schedulerAudience ?? lane
    const admitted = options.nativeDelivery?.admittedIds ?? []
    const raw = options.messages ?? []
    const control = [...raw].reverse().find(message => message.role === 'user'
      && ['dsbot-continuation', 'user', 'user-question-reply', 'schedule', 'bot'].includes(message.source?.kind))
    const continued = control?.source?.kind === 'dsbot-continuation' && control.source.version === 1
    const settled = new Set()
    for (const [id, proof] of held) {
      if (proof.state !== 'attempting') continue
      const live = this.live.get(proof.contextKey)
      const attempt = live?.hydrogenPromptAttempt
      const record = this.deps.record(proof.contextKey)
      const checkpoint = record?.nativeCheckpoint
      const receipt = checkpoint?.receipt
      const host = checkpoint?.hostReceipt
      const affinity = nativeInputAffinity(sessionId, audience, lane, id)
      const context = options.schedulerContext ?? this.inputContexts.get(affinity)
        ?? (options.schedulerAudience === undefined && !this.queueScoped.has(sessionId) ? sessionId : undefined)
      const ownsStep = continued || (admitted.length > 0 ? admitted.includes(id) : control?.id === id)
      const active = attempt?.nativeProven === true && ownsStep && context === proof.contextKey
        && attempt.entry.originalInputId === id && attempt.entry.nativeSessionId === proof.nativeSessionId
        && live.sessionId === sessionId && live.route === options.provider && live.model === options.model
        && live.schedulerLane === lane && live.schedulerAudience === audience
        && live.inputTurnId === attempt.turnId && this.sameHydrogenQueue(live, attempt.entry)
        && live.state !== 'idle'
      const delivered = checkpoint?.state === 'delivered' && record.hostSessionId === sessionId
        && record.cliSessionId === proof.nativeSessionId && receipt?.sessionId === sessionId
        && receipt.contextKey === proof.contextKey && checkpoint.nativePermissionResult?.originalInputId === id
        && host?.durable === true && host.sessionId === sessionId && host.receiptId === receipt.id
        && host.bodySha256 === receipt.bodySha256
      const resume = options.nativeDelivery?.resume?.receipt
      const staged = record?.nativeOutbox?.[resume?.id]
      const retained = staged?.receipt ?? (delivered ? receipt : undefined)
      const exactReceipt = continued && options.schedulerContext === proof.contextKey
        && resume?.contextKey === proof.contextKey && resume.sessionId === sessionId
        && resume.lane === lane && control.source.lane === lane
        && resume.originTurn === control.source.originTurn
        && options.nativeDelivery?.control?.originTurn === resume.originTurn
        && record?.cliSessionId === proof.nativeSessionId && record.hostSessionId === sessionId
        && record.route === options.provider
        && (staged?.nativePermissionResult?.originalInputId === id || delivered)
        && retained?.id === resume.id && retained.bodySha256 === resume.bodySha256
        && retained.handedId === resume.handedId && retained.lane === resume.lane
        && retained.sessionId === resume.sessionId && retained.contextKey === resume.contextKey
        && retained.originTurn === resume.originTurn
      if (active || exactReceipt) held.delete(id)
      else if (delivered) settled.add(id)
    }
    if (held.size === 0) return options
    const latest = [...raw].reverse().find(nativeUserInput)
    const owner = admitted.length > 0 ? admitted.find(id => held.has(id))
      : latest && held.has(latest.id) ? latest.id : undefined
    if (owner !== undefined) {
      if (settled.has(owner)) throw new LlmError('Antigravity 的这个原件已有持久回执。原聊天保留结果，未再次送出。', 'NATIVE_CONTINUATION_UNVERIFIED')
      if (held.get(owner).state === 'refused') throw new LlmError('Antigravity 的这条排队输入因 Extra 未获确认被拒绝，原记录已保留。', 'LOCAL_AGENT_MODEL')
      if (held.get(owner).state === 'pretransport-failed') throw new LlmError('Antigravity 的这条排队输入在送往原生之前失败，原记录已保留。', 'NATIVE_CONTINUATION_UNVERIFIED')
      throw this.hydrogenQueueReviewError()
    }
    return {
      ...options,
      [AGY_QUEUE_HISTORY_HELD]: true,
      messages: (options.messages ?? []).filter(message => !held.has(message.id)),
    }
  }

  hydrogenQueueReviewError() {
    return new LlmError('Antigravity 的原排队输入需核对其提交状态，原记录已保留。', 'NATIVE_CONTINUATION_UNVERIFIED')
  }

  sameHydrogenQueue(live, entry) {
    return !live.dead && this.live.get(entry.contextKey) === live
      && live.cliSessionId === entry.nativeSessionId && live.engineSession === entry.engineSession
      && (live.hydrogenQueueGeneration ?? 0) === entry.generation
  }

  async recordHydrogenQueue(entry, state) {
    appendPluginRecord(entry.session, AGY_QUEUE_REVIEW, {
      version: 1, sessionId: entry.session.id, contextKey: entry.contextKey, nativeSessionId: entry.nativeSessionId,
      originalInputId: entry.originalInputId, previousNativeTurn: entry.previousNativeTurn, state, at: Date.now(),
    })
    if (await this.deps.rt.ctx.sessions.flush(entry.session) !== true) throw this.hydrogenQueueReviewError()
  }

  async queueHydrogenInput(live, entry, signal) {
    const id = entry.originalInputId
    const session = this.hydrogenQueueSession(live.sessionId)
    const key = live.contextKey ?? live.sessionId
    const record = this.deps.record(key)
    const journal = session?.snapshotEvents() ?? []
    const originals = journal.filter(event => event.type === 'user/message' && event.data?.id === id)
    const nativeAlreadyObserved = journal.some(event => event.type === 'plugin:ds-bot/native-status' && event.ignorable === true
      && event.data?.sessionId === live.sessionId && event.data?.originalInputId === id)
    if (typeof id !== 'string' || !id || originals.length !== 1 || nativeAlreadyObserved
        || live.handed === id || record?.handedId === id
        || live.nativePermissionResult?.originalInputId === id
        || record?.nativeCheckpoint?.nativePermissionResult?.originalInputId === id
        || record?.hostSessionId !== live.sessionId || record.cliSessionId !== live.cliSessionId
        || !live.cliSessionId || this.hydrogenQueueReviews(session).has(id)) throw this.hydrogenQueueReviewError()
    Object.assign(entry, {
      session, role: originals[0].data.source?.kind, contextKey: key, nativeSessionId: live.cliSessionId,
      engineSession: live.engineSession, previousNativeTurn: live.inputTurnId, generation: live.hydrogenQueueGeneration ?? 0,
    })
    if (!this.sameHydrogenQueue(live, entry)) throw this.hydrogenQueueReviewError()
    await this.recordHydrogenQueue(entry, 'waiting')
    signal?.throwIfAborted()
    if (!this.sameHydrogenQueue(live, entry) || live.inputTurnId !== entry.previousNativeTurn || live.state === 'idle') throw this.hydrogenQueueReviewError()
    live.queue.push(entry)
    return true
  }

  async dispatchHydrogenQueue(live, entry, options, drainTurn) {
    const current = () => this.sameHydrogenQueue(live, entry) && live.inputTurnId === drainTurn
      && live.state === 'idle' && live.queue[0] === entry
    const validate = () => {
      options.signal?.throwIfAborted()
      if (!current()) throw this.hydrogenQueueReviewError()
      if (entry.refusal !== undefined) throw entry.refusal
      this.deps.rt?.insistSavedHydrogenExtra?.(live.sessionId, { provider: live.route, model: live.model, reasoningEffort: entry.effort })
    }
    try {
      validate()
      await this.recordHydrogenQueue(entry, 'attempting')
      validate()
    } catch (error) {
      if (error?.code !== 'LOCAL_AGENT_MODEL') throw error
      entry.refusal = error
      await this.recordHydrogenQueue(entry, 'refused')
      if (current()) live.queue.shift()
      throw error
    }
    const record = this.deps.record(entry.contextKey)
    if (record?.cliSessionId !== entry.nativeSessionId || record.hostSessionId !== live.sessionId) {
      throw this.hydrogenQueueReviewError()
    }
    this.sendInput(live, entry.text, options.signal, entry.effort, entry.originalInputId, undefined, entry)
    live.queue.shift()
  }

  observeHydrogenPrompt(live, entry, turnId) {
    const attempt = { entry, turnId, wireReady: false }
    live.hydrogenPromptAttempt = attempt
    const current = () => this.sameHydrogenQueue(live, entry) && live.inputTurnId === turnId
      && live.hydrogenPromptAttempt === attempt
    const markHanded = () => {
      if (!current() || !attempt.wireReady || attempt.nativeProven === true
          || (attempt.replyId === undefined && !attempt.progress)) return
      const record = this.deps.record(entry.contextKey)
      if (record?.hostSessionId !== live.sessionId || record.cliSessionId !== entry.nativeSessionId) return
      attempt.nativeProven = true
      live.handedBefore = live.handed
      live.handed = live.admittedInputId = entry.originalInputId
      if (['user', 'user-question-reply'].includes(entry.role)) live.humanInputId = entry.originalInputId
      live.promptHash = entry.promptHash
      this.deps.saveRecord(entry.contextKey, { ...record, handedId: live.handed, promptHash: live.promptHash })
    }
    return {
      beforePrompt: () => {
        if (!current()) throw this.hydrogenQueueReviewError()
        this.deps.rt?.insistSavedHydrogenExtra?.(live.sessionId, { provider: live.route, model: live.model, reasoningEffort: entry.effort })
        attempt.wireReady = true
      },
      onPromptWritten: (id) => {
        if (!current() || !attempt.wireReady) return
        attempt.writtenId = id
        markHanded()
      },
      onPromptProgress: () => {
        if (!current() || !attempt.wireReady) return
        attempt.progress = true
        markHanded()
      },
      onPromptReply: (id, ok) => {
        if (!current() || !attempt.wireReady || attempt.writtenId !== undefined && attempt.writtenId !== id) return
        attempt.replyId = id
        attempt.reply = ok ? 'result' : 'error'
        markHanded()
      },
    }
  }

  async resolveImageBlock(block, { supportsImages, signal }) {
    const ref = block?.attachment
    if (ref === undefined) return { type: 'text', text: '[image unavailable]' }
    const attachments = this.deps.attachments ?? this.deps.rt?.ctx?.get?.('attachments')
    const fsService = this.deps.fs ?? this.deps.rt?.ctx?.get?.('fs')
    let access
    if (attachments !== undefined) {
      try {
        const mapHostPath = path => (fsService?.processPathFromHostPath ? fsService.processPathFromHostPath(path) : path)
        access = resolveImageAttachmentAccess(attachments, mapHostPath, ref)
      } catch {}
    }
    if (block.offloaded === true) return { type: 'text', text: offloadedImageText(ref, access) }
    if (!supportsImages) {
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
    if (attachments === undefined || typeof attachments.readImage !== 'function') {
      this.deps.rt?.warn?.('local-agents: attachments service unavailable; cannot forward image')
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
    try {
      const got = await attachments.readImage(ref, signal)
      const mediaType = got.ref?.mediaType ?? ref.mediaType ?? 'image/png'
      const b64 = Buffer.from(got.data).toString('base64')
      return { type: 'image', mediaType, data: b64, url: `data:${mediaType};base64,${b64}`, ...(block.detail ? { detail: block.detail } : {}) }
    } catch (error) {
      if (signal?.aborted) throw error
      this.deps.rt?.warn?.(`local-agents: failed to read image ${ref.attachmentId ?? ''}: ${error?.message ?? error}`)
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
  }

  async toolResult(live, message) {
    const result = { text: textOf(message.content) || (message.isError ? 'the call failed' : ''), isError: message.isError === true }
    if (message.isError === true || !message.content?.some(block => ['image', 'localImage'].includes(block.type))) return result
    const blocks = await this.agentInput(live, [message], '', false)
    result.content = blocks.map((block) => {
      if (block.type === 'text') return { type: 'text', text: block.text }
      const match = block.type === 'image' && /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(block.url ?? block.data ?? '')
      if (!match || Buffer.from(match[2], 'base64').toString('base64') !== match[2]) throw new LlmError('MCP tool image requires resolved inline bytes', 'INVALID_REQUEST')
      return { type: 'image', mimeType: match[1], data: match[2] }
    })
    return result
  }

  async agentInput(live, messages, context, replay, replayInputIds, signal) {
    if (!messages.some(message => message.content?.some(block => ['image', 'localImage', 'file'].includes(block.type)))) return undefined
    messages = messages.map(message => ({
      ...message,
      content: (message.content ?? []).map(block => (block.type === 'image' && block.offloaded === true
        ? { type: 'text', text: offloadedImageText(block.attachment) }
        : block)),
    }))
    let supportsImages = true
    if (live.spec.kind === 'acp' && messages.some(message => message.content?.some(block => block.type === 'image' || block.type === 'localImage'))) {
      const imageEngine = live.engineSession?._worker ?? live.engineSession?.cursorOwner ?? live.engineSession?.openCodeOwner ?? live.engine
      await imageEngine.ensure()
      if (imageEngine.caps.image !== true) {
        if (typeof this.deps.rt?.imagesAsText === 'function') {
          messages = await this.deps.rt.imagesAsText(messages, live.sessionId)
          if (messages.some(message => message.content?.some(block => block.type === 'image' || block.type === 'localImage'))) {
            throw new LlmError('ACP image reader returned unresolved image content', 'INVALID_REQUEST')
          }
        } else {
          supportsImages = false
        }
      }
    }
    const blocks = []
    let encodedImageBytes = 0
    if (context !== '') blocks.push({ type: 'text', text: context })
    if (replay) blocks.push({ type: 'text', text: 'The conversation so far (oldest first):' })
    const latest = messages.at(-1)
    const attachments = this.deps.attachments ?? this.deps.rt?.ctx?.get?.('attachments')
    for (const message of messages) {
      if (replay) blocks.push({ type: 'text', text: `${message.role === 'assistant' ? 'You' : message.role === 'tool' ? `Tool result (${message.toolCallId ?? 'call'})` : 'User'}:` })
      let remaining = !replay || wholeReplayInput(message, latest, replayInputIds) ? Infinity : 2_000
      for (const block of message.content ?? []) {
        if (block.type === 'text') {
          const value = (block.text ?? '').slice(0, remaining)
          remaining -= value.length
          if (value !== '') blocks.push({ type: 'text', text: value })
        } else if (block.type === 'image' && block.attachment) {
          const ref = block.attachment
          if (!supportsImages || typeof attachments?.imageHostPath !== 'function') {
            blocks.push(await this.resolveImageBlock(block, { supportsImages, signal }))
            continue
          }
          if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ref.mediaType) || !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0) {
            throw new LlmError('Invalid local agent image attachment metadata', 'INVALID_REQUEST')
          }
          encodedImageBytes += Math.ceil(ref.bytes / 3) * 4 + ref.mediaType.length + 13
          if (encodedImageBytes > 128 * 1024 * 1024) throw new LlmError('Local agent image attachments exceed the 128 MiB request budget', 'INVALID_REQUEST')
          const path = attachments.imageHostPath(ref)
          if (typeof path !== 'string' || path === '') throw new LlmError('Local agent image attachment is unavailable', 'INVALID_REQUEST')
          if ((await stat(path)).size !== ref.bytes) throw new LlmError('Local agent image attachment size changed', 'INVALID_REQUEST')
          const bytes = await readFile(path)
          if (bytes.length !== ref.bytes) throw new LlmError('Local agent image attachment read was incomplete', 'INVALID_REQUEST')
          const b64 = bytes.toString('base64')
          blocks.push({ type: 'image', mediaType: ref.mediaType, data: b64, url: `data:${ref.mediaType};base64,${b64}`, ...(block.detail ? { detail: block.detail } : {}) })
        } else if (block.type === 'image' || block.type === 'localImage') {
          blocks.push(block)
        } else if (block.type === 'file') {
          const render = this.deps.rt?.ctx?.llm?.fileRequestText
          if (typeof render !== 'function' || !block.attachment) throw new LlmError('Local agent file attachment must be projected to a readable file handle', 'INVALID_REQUEST')
          blocks.push({ type: 'text', text: render.call(this.deps.rt.ctx.llm, block.attachment) })
        }
      }
    }
    return blocks
  }

  async sendCodexInput(live, text, signal, effort, originalInputId) {
    const session = live.engineSession
    try {
      if (session.starting || session.turnStatus === 'inProgress') {
        const expectedId = session.turnId
        try {
          await live.engine.steer(session, text)
          live.inputTurnId = session.turnId
          return
        } catch (error) {
          if (!/no (?:active|live) turn|already ended/i.test(error.message ?? '') || !await live.engine.endedTurn(session, expectedId)) throw error
        }
      }
      for (const [id, pending] of live.pending) {
        live.pending.delete(id)
        pending.resolve({ text: 'The previous Codex turn ended. Check the delivery record before retrying.', isError: true })
      }
      live.state = 'running'
      live.nativeProgress = false
      live.inputTurnId = await live.engine.prompt(session, Array.isArray(text) ? text : [{ type: 'text', text }], { signal, effort, permission: live.nativePermission, cwd: live.cwd })
      beginNativePermissionInput(live, originalInputId)
    } catch (error) {
      if (error?.code === 'NATIVE_START_UNCERTAIN') {
        live.startUncertain = true
        live.parked = true
        this.queueScoped.add(live.sessionId)
        this.deps.saveRecord(live.contextKey ?? live.sessionId, {
          ...this.deps.record(live.contextKey ?? live.sessionId),
          hostSessionId: live.sessionId,
          route: live.route,
          cliSessionId: live.cliSessionId,
          startUncertain: true,
        })
      }
      live.state = session.starting || session.turnStatus === 'inProgress' ? 'running' : 'idle'
      throw toLlmError(error, live)
    }
  }

  manualCompactionProvider(sessionId, route) {
    if (route === 'local-codex-cli') return 'Codex'
    const live = this.live.get(this.activeContext.get(sessionId))
    if (live?.sessionId !== sessionId || live.route !== route || live.spec.nativeZcode !== true) return undefined
    return live.engine.zcodeCompactionOwner(live.engineSession) ? 'ZCode' : undefined
  }

  async manualCompactConversation(session, selected, provider, signal, commandId, ownsSeat) {
    const unready = text => ({ nativeCommand: { kind: 'error', text } })
    if (globalThis[Symbol.for('ds-bot.quiet-exit.v1')]?.sealed) return unready('Host is closing')
    const sessionId = session.id
    const contextKey = this.activeContext.get(sessionId)
    const live = this.live.get(contextKey)
    const record = this.deps.record(contextKey)
    const { receipt, hostReceipt, humanInputId } = record?.nativeCheckpoint ?? {}
    const isZcode = provider === 'ZCode'
    const bound = isZcode ? live?.spec.nativeZcode === true : live?.codexProject !== undefined
    const compactReceiptLaneOk = receipt?.lane === 'public'
      || live?.unifiedBrain === true
      || record?.unifiedBrain === true
      || (typeof receipt?.lane === 'string' && (receipt.lane.startsWith('exchange:') || receipt.lane.startsWith('work:') || receipt.lane.startsWith('relay:')))
    if (!live || !bound || !live.engineSession || !humanInputId ||
        live.sessionId !== sessionId || live.route !== selected.provider || live.model !== selected.model ||
        live.schedulerAudience !== 'human' ||
        record?.hostSessionId !== sessionId || record.cliSessionId !== live.cliSessionId ||
        record.nativeCheckpoint?.state !== 'delivered' || receipt?.sessionId !== sessionId ||
        receipt.contextKey !== contextKey || !compactReceiptLaneOk ||
        hostReceipt?.receiptId !== receipt.id || hostReceipt.durable !== true ||
        !Number.isSafeInteger(hostReceipt.seq) || record.startUncertain ||
        Object.keys(record.nativeOutbox ?? {}).length !== 0) {
      return unready('Complete one normal turn in this ' + provider + ' conversation before using /compact.')
    }
    const ownsContext = () => ownsSeat() && !this.disposed && !live.dead &&
      this.activeContext.get(sessionId) === contextKey && this.live.get(contextKey) === live &&
      this.deps.record(contextKey)?.cliSessionId === (isZcode ? live.engineSession.acpSessionId : live.engineSession.threadId)
    if (!ownsContext() || live.parked || live.state !== 'idle' || live.pending.size ||
        live.queue.length || live.events.length) {
      return unready('Wait until this ' + provider + ' conversation finishes its current work.')
    }
    if (signal.aborted) return unready(provider + ' compaction was cancelled before dispatch.')
    const maintenanceAbort = new AbortController()
    live.manualCompactionAbort = maintenanceAbort
    const commandSignal = AbortSignal.any([signal, maintenanceAbort.signal])
    live.state = 'maintenance'
    try {
      live.codexProject?.verify()
      const result = isZcode
        ? await live.engine.compactZcode(live.engineSession, commandSignal, ownsContext, commandId)
        : await live.engine.compactThread(live.engineSession, commandSignal, ownsContext)
      if (!ownsContext()) return unready('The original ' + provider + ' context changed during compaction. Review the original conversation before repeating the command.')
      appendPluginRecord(session, 'plugin:ds-bot/native-compaction', {
        version: 1, commandId, hostSessionId: sessionId, contextKey,
        ...(isZcode ? { nativeAcpSessionId: live.cliSessionId, provider } : { nativeSessionId: live.cliSessionId }),
        originalInputId: humanInputId, ...result,
      })
      if (await this.deps.rt.ctx.sessions.flush(session) !== true) {
        return unready(provider + ' compaction status could not be saved. Review the conversation before repeating the command.')
      }
      if (result.status === 'completed') return { nativeCommand: { kind: 'success', text: provider + ' compacted this conversation in place.' } }
      if (result.status === 'interrupted') return unready(result.stage === 'before-dispatch' ? provider + ' compaction was cancelled before dispatch.' : provider + ' confirmed that compaction was cancelled.')
      if (result.status === 'failed') return unready(provider + ' reported that compaction failed.')
      if (result.status === 'not-dispatched') return unready(provider + ' compaction was unavailable for the current session.')
      return unready(provider + ' compaction did not produce a confirmed result. Check the conversation before trying again.')
    } catch {
      return unready(provider + ' compaction could not be checked. Review the original conversation before repeating the command.')
    } finally {
      if (live.manualCompactionAbort === maintenanceAbort) {
        live.manualCompactionAbort = undefined
        if (live.state === 'maintenance') live.state = 'idle'
      }
    }
  }

  isUnparkableLive(live) {
    if (!live || live.dead || live.engineSession === undefined) return false
    if (this.canParkNativeApproval(live)) return false
    const unsettledEvents = live.events.length > 0 && !live.events.some(ev => ev?.type === 'done' || ev?.type === 'error')
    return live.state === 'suspended'
      || live.state === 'running'
      || live.state === 'stopping'
      || live.engineSession.running === true
      || live.engineSession.promptPending === true
      || live.engineSession.starting === true
      || live.engineSession.turnStatus === 'inProgress'
      || live.pending.size > 0
      || (live.mcp?.calls?.size ?? 0) > 0
      || unsettledEvents
  }

  hasUnparkableNativeTurn(sessionId, provider) {
    const sid = String(sessionId)
    for (const live of this.live.values()) {
      if (live.sessionId === sid && (provider === undefined || live.route === provider) && this.isUnparkableLive(live)) return true
    }
    return false
  }

  queueContextOf(sessionId, provider, lane) {
    const sid = String(sessionId)
    const key = this.activeContext.get(sid)
    if (key === undefined) return undefined
    const live = this.live.get(key)
    if (!live || live.sessionId !== sid || (provider !== undefined && live.route !== provider)) return undefined
    const audienceMatchesLane = live.schedulerAudience === lane || (live.schedulerAudience === 'human' && live.schedulerLane === lane)
    if (lane !== undefined && (live.schedulerLane !== lane || (lane !== 'public' && !audienceMatchesLane))) return undefined
    this.queueScoped.add(sid)
    // 原生回合仍在运行时可能持有工具回执，不能停放。
    if (!this.isUnparkableLive(live) && (live.state !== 'idle' || live.pending.size || live.queue.length || live.events.length)) {
      live.parked = true
    }
    return key
  }

  stopHostSession(sessionId, reason) {
    for (const live of this.live.values()) if (live.sessionId === String(sessionId)) this.stopTurn(live, reason)
  }

  async nextQueueBoundary(live, options) {
    const wake = new AbortController()
    const tick = { schedulerTick: true }
    const timer = setTimeout(() => wake.abort(tick), this.deps.queuePollMs ?? 250)
    timer.unref?.()
    const signal = options.signal ? AbortSignal.any([options.signal, wake.signal]) : wake.signal
    try { return await live.next(signal) }
    catch (error) { if (error === tick && !options.signal?.aborted) return { type: 'scheduler-tick' }; throw error }
    finally { clearTimeout(timer) }
  }

  async prepareCodexProject(live, cwd) {
    if (live.checkedProjectBinding) return
    if (live.codexProjectOpening !== undefined) return live.codexProjectOpening
    const opening = this.openCodexProject(live, cwd)
    live.codexProjectOpening = opening
    try {
      await opening
      live.checkedProjectBinding = true
    } finally {
      live.codexProjectOpening = undefined
    }
  }

  async openCodexProject(live, cwd) {
    const binding = await bindCodexProject(this.deps.rt, live, cwd)
    if (live.dead || this.disposed) {
      binding?.close()
      throw new LlmError('The local agent context closed while binding its project.', 'LOCAL_AGENT_EXIT')
    }
    const isolatedHome = binding ? undefined : isolatedCodexHomeFor(cwd)
    if (!binding && !isolatedHome) return
    const previous = live.engine
    try {
      live.engine = this.deps.spawnEngine(live.spec.kind, live.route, {
        ...live.spec,
        env: { ...live.spec.env, ...(binding ? binding.env : { CODEX_HOME: isolatedHome }) },
        ...(binding ? { nativeProjectBinding: binding } : {}),
      })
    } catch (error) {
      binding?.close()
      throw error
    }
    live.codexProject = binding
    live.isolatedCodexHome = isolatedHome
    if (previous && previous !== live.engine && !this.engineInUse(previous)) {
      try {
        await previous.close?.()
      } catch (error) {
        this.deps.rt?.warn?.('Codex engine close failed (%s)', error?.code ?? error?.name)
      }
    }
  }

  async recoverCodexContinuation(live, options, control, checkpoint) {
    if (live.route !== 'local-codex-cli' || live.spec.kind !== 'codex' || !checkpoint) return undefined
    const key = live.contextKey ?? live.sessionId, record = this.deps.record(key)
    const reviewControl = { messageId: control.id, originTurn: control.source.originTurn, previousTurn: control.source.previousTurn }
    const owner = checkpoint.nativePermissionResult
    const original = (options.messages ?? []).find(message => message.id === owner?.originalInputId)
    let history
    try { history = await live.engine.readRecoveryHistory(record?.cliSessionId, checkpoint.inputTurnId) }
    catch {
      this.deps.saveRecord(key, { ...record, continuationReview: { ...reviewControl, code: 'NATIVE_HISTORY_UNAVAILABLE', reason: 'The exact native history could not be read. No original or tool was replayed.', at: Date.now() } })
      return undefined
    }
    const plan = planCodexRecovery({
      sessionId: live.sessionId, contextKey: key, record, checkpoint, original, history,
      hostResults: (options.messages ?? []).filter(message => message.role === 'tool'),
    })
    const audit = { version: 1, branch: plan.kind, proof: plan.proof, reason: plan.reason, doNotReplay: true, at: Date.now() }
    this.deps.saveRecord(key, { ...record, continuationReview: { ...audit, ...reviewControl } })
    await this.deps.flushRecords?.()
    if (plan.kind === 'manual') return undefined
    if (plan.kind === 'wait-result') {
      live.parked = true; live.state = 'suspended'; this.queueScoped.add(live.sessionId)
      this.deps.saveRecord(key, { ...this.deps.record(key), nativeHistoryRecovery: { ...audit, state: 'waiting-result', waiting: plan.waiting } })
      await this.deps.flushRecords?.()
      await new Promise(resolve => setTimeout(resolve, this.deps.queuePollMs ?? 250))
      return 'waiting'
    }
    live.handed = checkpoint.handedId; live.humanInputId = original.id; live.inputTurnId = checkpoint.inputTurnId
    live.nativeProgress = checkpoint.nativeProgress === true
    this.restorePermissionResult(live, checkpoint.nativePermissionResult)
    if (plan.kind === 'deliver') {
      live.events = structuredClone(plan.events); live.state = 'idle'; live.checkpointState = undefined
      const bodySha256 = this.nativeBodyHash(plan.events)
      const originTurn = options.nativeDelivery?.control?.originTurn ?? control.source.originTurn
      const receipt = {
        version: 1,
        id: createHash('sha256').update(JSON.stringify([live.sessionId, key, originTurn, live.handed, live.inputTurnId, bodySha256])).digest('hex'),
        sessionId: live.sessionId, contextKey: key, originTurn, lane: options.schedulerLane ?? 'public', handedId: live.handed, bodySha256,
      }
      live.replayReceipt = receipt
      const committed = await options.nativeDelivery?.find?.(receipt)
      if (committed !== undefined) {
        const retained = { ...checkpoint, version: 3, receipt, events: structuredClone(plan.events), pendingCalls: [], queuedInputs: 0 }
        await options.nativeDelivery.confirm(receipt, proof => this.ackNativeDelivery(live, retained, proof))
        live.events = []
        return 'already'
      }
      this.persistNativeCheckpoint(live)
      this.deps.saveRecord(key, { ...this.deps.record(key), nativeHistoryRecovery: { ...audit, state: 'retained-output' } })
      await this.deps.flushRecords?.()
      return 'drain'
    }
    const permission = await this.deps.codexPermissionFor(live.sessionId)
    if (permission?.sandbox !== 'read-only') {
      this.deps.saveRecord(key, { ...this.deps.record(key), continuationReview: { ...audit, ...reviewControl, branch: 'manual', reason: 'Automatic continuation requires the actual session to remain read-only.' } })
      return undefined
    }
    const cwd = live.cwd ?? record.cwd ?? await this.deps.cwdFor(live.sessionId)
    live.cwd = cwd
    const mcp = await this.ensureMcp(live, () => this.deps.toolsFor(options).filter(tool => recoveryReadOnlyTool(tool.name)))
    await this.prepareCodexProject(live, cwd)
    live.codexProject?.verify()
    live.nativePermission = { sandbox: 'read-only', approvalPolicy: 'on-request' }
    const codexRecWindow = this.deps.rt?.customContextWindowOf?.({ sessionId: live.sessionId, provider: live.route, model: options.model })
    live.engineSession = await live.engine.open(key, {
      cwd, mcp, resumeId: record.cliSessionId, permission: live.nativePermission, model: options.model,
      ...(codexRecWindow !== undefined ? { contextWindow: codexRecWindow } : {}),
    })
    if (live.engineSession.threadId !== record.cliSessionId || live.engineSession.permission?.sandbox !== 'read-only') {
      throw new LlmError('Recovered native thread or permission changed; nothing was resumed.', 'NATIVE_RECOVERY_OWNER_CHANGED')
    }
    live.codexProject?.confirm(live.engineSession.threadId)
    live.cliSessionId = record.cliSessionId; live.started = true
    const session = live.engineSession, token = live.pumpToken = {}
    void (async () => {
      try {
        while (live.pumpToken === token && !live.dead) {
          const event = await session.next()
          if (live.pumpToken === token && !live.dead) live.push(event)
        }
      } catch (error) {
        if (live.pumpToken === token && !live.dead) live.push({ type: 'error', error })
      }
    })()
    if (plan.kind === 'follow') {
      session.turnId = checkpoint.inputTurnId; session.turnStatus = 'inProgress'; session.recoveryReadOnly = true
      live.state = 'running'; return 'drain'
    }
    const recovery = { ...audit, state: 'starting', originalNativeTurnId: plan.proof.originalNativeTurnId, previousNativeTurnId: checkpoint.inputTurnId, originalInputId: original.id }
    this.deps.saveRecord(key, { ...this.deps.record(key), nativeHistoryRecovery: recovery })
    await this.deps.flushRecords?.()
    if (plan.injectItems?.length) await live.engine.injectRecoveryItems(session, plan.injectItems)
    live.inputTurnId = await live.engine.resumeReadOnly(session, plan.control, {
      parentTurnId: checkpoint.inputTurnId,
      rootTurnId: plan.proof.originalNativeTurnId,
      cwd,
      effort: options.reasoningEffort,
      signal: options.signal,
    })
    beginNativePermissionInput(live, original.id)
    live.state = 'running'; live.nativeProgress = false; live.parked = false; live.checkpointState = undefined
    this.persistNativeCheckpoint(live)
    this.deps.saveRecord(key, { ...this.deps.record(key), nativeHistoryRecovery: { ...recovery, state: 'accepted', acceptedTurnId: live.inputTurnId } })
    await this.deps.flushRecords?.()
    return 'drain'
  }

  // Persist a preempted-idle checkpoint when shutdown-drain yields a continuation at a tool boundary,
  // allowing clean post-restart resumption by cliSessionId and originTurn without NATIVE_CONTINUATION_UNVERIFIED.
  markShutdownYieldCheckpoint(sessionId, contextKey, originTurn, lane) {
    const key = contextKey || this.activeContext.get(String(sessionId))
    if (!key) return false
    const live = this.live.get(key)
    if (!live || live.dead || live.sessionId !== String(sessionId)) return false
    if (typeof live.cliSessionId !== 'string' || live.cliSessionId === '') return false
    const cpLane = typeof lane === 'string' && lane !== '' ? lane : (live.schedulerLane ?? 'public')
    const checkpoint = {
      version: 2,
      state: 'preempted-idle',
      cliSessionId: live.cliSessionId,
      handedId: live.handed,
      inputTurnId: live.inputTurnId,
      cursorVisibleTurn: live.cursorVisibleTurn,
      nativeProgress: live.nativeProgress === true,
      nativePermissionResult: snapshotNativePermissionResult(live),
      ...(Number.isSafeInteger(originTurn) ? { originTurn } : {}),
      lane: cpLane,
      events: [],
      pendingCalls: [],
      queuedInputs: 0,
      shutdownYield: true,
      at: Date.now(),
    }
    live.preemptedContinuations ??= {}
    if (Number.isSafeInteger(originTurn)) {
      live.preemptedContinuations[String(originTurn)] = checkpoint
    }
    live.preemptedContinuations[`lane:${cpLane}`] = checkpoint
    const preemptKeys = Object.keys(live.preemptedContinuations)
    if (preemptKeys.length > 32) {
      const oldest = preemptKeys
        .sort((a, b) => (live.preemptedContinuations[a]?.at ?? 0) - (live.preemptedContinuations[b]?.at ?? 0))
        .slice(0, preemptKeys.length - 32)
      for (const oldKey of oldest) delete live.preemptedContinuations[oldKey]
    }
    const existing = this.deps.record(key) ?? {}
    const keepExistingCp = existing.nativeCheckpoint?.state === 'completed' || existing.nativeCheckpoint?.state === 'delivered'
    const mergedPreempt = { ...existing.preemptedContinuations, ...live.preemptedContinuations }
    this.deps.saveRecord(key, {
      ...existing,
      hostSessionId: live.sessionId,
      route: live.route,
      cliSessionId: live.cliSessionId,
      handedId: live.handed,
      schedulerAudience: live.schedulerAudience,
      schedulerLane: live.schedulerLane,
      ...(keepExistingCp ? {} : { nativeCheckpoint: checkpoint }),
      preemptedContinuations: mergedPreempt,
    })
    return true
  }

  persistNativeCheckpoint(live) {
    const events = compactDeliveryFragments(live.events ?? [])
    const safe = events.every(event => ['text', 'thought', 'activity', 'usage', 'done'].includes(event.type))
    const withinLimit = events.length <= 4096 && events.reduce((n, event) => n + (event.text?.length ?? 0), 0) <= 1048576
    const complete = safe && withinLimit && live.pending.size === 0 && live.queue.length === 0 && events.some(event => event.type === 'done')
    const checkpoint = {
      version: 2,
      state: complete ? 'completed' : 'unverified',
      handedId: live.handed,
      inputTurnId: live.inputTurnId,
      cursorVisibleTurn: live.cursorVisibleTurn,
      nativeProgress: live.nativeProgress === true,
      nativePermissionResult: snapshotNativePermissionResult(live),
      events: complete ? structuredClone(events) : [],
      pendingCalls: [...live.pending].map(([id, entry]) => ({ id, name: entry.name, turnId: entry.turnId, argumentsHash: entry.argumentsHash })),
      queuedInputs: live.queue.length,
      at: Date.now(),
    }
    const pendingKey = JSON.stringify([checkpoint.pendingCalls, checkpoint.queuedInputs])
    if (live.checkpointState === checkpoint.state && live.checkpointPendingKey === pendingKey && !complete) return
    live.checkpointState = checkpoint.state
    live.checkpointPendingKey = pendingKey
    const key = live.contextKey ?? live.sessionId
    this.deps.saveRecord(key, { ...this.deps.record(key), nativeCheckpoint: checkpoint })
  }

  nativeBodyHash(events) {
    return createHash('sha256').update(events.filter(event => event.type === 'text').map(event => event.text ?? '').join('')).digest('hex')
  }

  validateNativeDelivery(live, options, checkpoint) {
    const receipt = checkpoint?.receipt
    const control = options.nativeDelivery?.control
    const events = checkpoint?.events
    const safe = Array.isArray(events) && events.length <= 4096 && events.every(event => ['text', 'thought', 'activity', 'usage', 'done'].includes(event.type))
      && events.reduce((n, event) => n + (event.text?.length ?? 0), 0) <= 1048576 && events.some(event => event.type === 'done')
    if (!safe || checkpoint.version !== 3 || receipt?.version !== 1 || receipt.sessionId !== live.sessionId
      || receipt.contextKey !== (live.contextKey ?? live.sessionId) || receipt.lane !== options.schedulerLane
      || receipt.originTurn !== control?.originTurn || receipt.bodySha256 !== this.nativeBodyHash(events)
      || JSON.stringify(receipt.nativeToolOutcome) !== JSON.stringify(events.at(-1)?.nativeToolOutcome)
      || !/^[a-f0-9]{64}$/.test(receipt.id ?? '') || checkpoint.pendingCalls?.length || checkpoint.queuedInputs) {
      throw new LlmError('Native delivery receipt is missing or belongs to another task; no model or tool was replayed.', 'NATIVE_DELIVERY_RECEIPT_INVALID')
    }
  }

  async ackNativeDelivery(live, checkpoint, evidence) {
    const receipt = checkpoint.receipt
    if (evidence?.durable !== true || evidence.receiptId !== receipt.id || evidence.sessionId !== live.sessionId
      || evidence.bodySha256 !== receipt.bodySha256 || !Number.isSafeInteger(evidence.seq) || evidence.seq < 1
      || typeof evidence.messageId !== 'string') {
      throw new LlmError('Host journal did not prove native delivery; original output remains retained.', 'NATIVE_HOST_RECEIPT_INVALID')
    }
    const key = live.contextKey ?? live.sessionId, record = this.deps.record(key) ?? {}, outbox = { ...record.nativeOutbox }
    delete outbox[receipt.id]
    const prior = record.nativeCheckpoint
    const owns = prior?.receipt?.id === receipt.id || prior?.handedId === checkpoint.handedId
    if (owns && live.handed === receipt.handedId && live.inputTurnId === checkpoint.inputTurnId
        && live.state === 'idle' && !live.pending.size && !live.queue.length && !live.events.length) live.parked = false
    this.deps.saveRecord(key, {
      ...record,
      nativeOutbox: outbox,
      ...(owns ? { nativeCheckpoint: { ...checkpoint, state: 'delivered', events: [], hostReceipt: evidence, deliveredAt: Date.now() } } : {}),
    })
    await this.deps.flushRecords?.()
  }

  async stageNativeDelivery(live, options, streamedEvents) {
    const events = compactDeliveryFragments(streamedEvents)
    const aside = nativeAsideFor(options)
    if (aside) return this.stageNativeAside(live, aside, events)
    // Standard 0.3.10 callers / tests that do not supply a `nativeDelivery` envelope
    // settle the stream directly without requiring the journaled outbox bridge.
    if (options.nativeDelivery === undefined && live.replayReceipt === undefined) return undefined
    const key = live.contextKey ?? live.sessionId, control = options.nativeDelivery?.control
    const bodySha256 = this.nativeBodyHash(events)
    const originTurn = control?.originTurn ?? options.nativeDelivery?.turn
    const outcome = events.at(-1)?.type === 'done' ? events.at(-1).nativeToolOutcome : undefined
    const identity = [live.sessionId, key, originTurn, live.handed, live.inputTurnId, bodySha256]
    if (outcome) identity.push(outcome)
    const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    const receipt = live.replayReceipt ?? {
      version: 1, id, sessionId: live.sessionId, contextKey: key, originTurn,
      lane: options.schedulerLane ?? 'public', handedId: live.handed, bodySha256,
      ...(outcome ? { nativeToolOutcome: outcome } : {}),
    }
    if (receipt.bodySha256 !== bodySha256) throw new LlmError('Retained native output changed; delivery remains unverified.', 'NATIVE_DELIVERY_BODY_CHANGED')
    const safe = events.length <= 4096 && events.every(event => ['text', 'thought', 'activity', 'usage', 'done'].includes(event.type)) && events.reduce((n, event) => n + (event.text?.length ?? 0), 0) <= 1048576
    if (!safe || live.pending.size || live.queue.length) throw new LlmError('Native output cannot be safely staged; no tools were replayed.', 'NATIVE_DELIVERY_NOT_STAGEABLE')
    const checkpoint = JSON.parse(JSON.stringify({
      version: 3, state: 'awaiting-host-receipt', receipt, handedId: live.handed, humanInputId: live.humanInputId,
      inputTurnId: live.inputTurnId, cursorVisibleTurn: live.cursorVisibleTurn, nativeProgress: live.nativeProgress === true,
      nativePermissionResult: snapshotNativePermissionResult(live), events: structuredClone(events),
      pendingCalls: [], queuedInputs: 0, at: Date.now(),
    }))
    if (typeof options.nativeDelivery?.stage !== 'function') {
      this.deps.saveRecord(key, { ...this.deps.record(key), nativeCheckpoint: checkpoint, nativeOutbox: { ...this.deps.record(key)?.nativeOutbox, [receipt.id]: checkpoint } })
      await this.deps.flushRecords?.()
      throw new LlmError('Host has no durable native delivery bridge; original output is retained for review.', 'NATIVE_HOST_RECEIPT_UNAVAILABLE')
    }
    checkpoint.recovery = JSON.parse(JSON.stringify(await options.nativeDelivery.prepare(receipt)))
    this.deps.saveRecord(key, { ...this.deps.record(key), nativeCheckpoint: checkpoint, nativeOutbox: { ...this.deps.record(key)?.nativeOutbox, [receipt.id]: checkpoint } })
    await this.deps.flushRecords?.()
    await options.nativeDelivery.stage(checkpoint, proof => this.ackNativeDelivery(live, checkpoint, proof))
    return receipt
  }

  async stageNativeAside(live, aside, events) {
    if (live.contextKey !== aside.contextKey || live.sessionId !== aside.identity.sessionId || live.pending.size || live.queue.length) {
      throw new LlmError('Side native owner or completion changed.', 'NATIVE_SIDE_RECEIPT_INVALID')
    }
    const bodySha256 = this.nativeBodyHash(events)
    const side = { botId: aside.identity.botId, chatId: aside.identity.chatId, entryId: aside.identity.entryId, attempt: aside.identity.attempt, createdAt: aside.identity.createdAt }
    const id = createHash('sha256').update(JSON.stringify([live.sessionId, live.contextKey, side, live.cliSessionId, live.inputTurnId, bodySha256])).digest('hex')
    const receipt = { version: 1, kind: 'side', id, sessionId: live.sessionId, contextKey: live.contextKey, lane: 'side', side, nativeSessionId: live.cliSessionId, inputTurnId: live.inputTurnId, bodySha256 }
    const checkpoint = { version: 3, state: 'awaiting-side-receipt', receipt, handedId: live.handed, inputTurnId: live.inputTurnId, events: structuredClone(events), pendingCalls: [], queuedInputs: 0, at: Date.now() }
    const key = live.contextKey
    this.deps.saveRecord(key, { ...this.deps.record(key), nativeCheckpoint: checkpoint, nativeOutbox: { ...this.deps.record(key)?.nativeOutbox, [id]: checkpoint } })
    await this.deps.flushRecords?.()
    const proof = await aside.stage(checkpoint)
    await this.ackNativeAsideDelivery(key, checkpoint, proof)
    return receipt
  }

  async ackNativeAsideDelivery(key, checkpoint, proof) {
    const receipt = checkpoint?.receipt, record = this.deps.record(key) ?? {}
    if (receipt?.kind !== 'side' || receipt.contextKey !== key || receipt.sessionId !== record.hostSessionId
        || receipt.nativeSessionId !== record.cliSessionId || proof?.durable !== true || proof.kind !== 'side'
        || proof.receiptId !== receipt.id || proof.sessionId !== receipt.sessionId || proof.contextKey !== key
        || proof.bodySha256 !== receipt.bodySha256 || proof.nativeSessionId !== receipt.nativeSessionId
        || proof.inputTurnId !== receipt.inputTurnId || JSON.stringify(proof.side) !== JSON.stringify(receipt.side)
        || proof.seq !== undefined || this.nativeBodyHash(checkpoint.events ?? []) !== receipt.bodySha256) {
      throw new LlmError('Side storage did not prove this native answer; original output remains retained.', 'NATIVE_SIDE_RECEIPT_INVALID')
    }
    const active = record.nativeOutbox?.[receipt.id]
    if (active === undefined && record.nativeCheckpoint?.state === 'delivered' && record.nativeCheckpoint?.sideReceipt?.receiptId === receipt.id) return
    if (active?.receipt?.id !== receipt.id || JSON.stringify(active.receipt) !== JSON.stringify(receipt)
        || this.nativeBodyHash(active.events ?? []) !== receipt.bodySha256) throw new LlmError('Side outbox changed before acknowledgement.', 'NATIVE_SIDE_RECEIPT_INVALID')
    const outbox = { ...record.nativeOutbox }; delete outbox[receipt.id]
    const owns = record.nativeCheckpoint?.receipt?.id === receipt.id
    this.deps.saveRecord(key, { ...record, nativeOutbox: outbox, ...(owns ? { nativeCheckpoint: { ...checkpoint, state: 'delivered', events: [], sideReceipt: proof, deliveredAt: Date.now() } } : {}) })
    await this.deps.flushRecords?.()
  }

  restorePermissionResult(live, saved) {
    try { restoreNativePermissionResult(live, saved) }
    catch { throw new LlmError('Retained native permission result has invalid ownership; no input or action was replayed.', 'NATIVE_PERMISSION_STATE_INVALID') }
  }

  async recordNativeStatus(live, event) {
    const proof = event.nativeStatus, owner = live.nativePermissionResult
    const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    if (live.spec.nativeAntigravity !== true || !owner?.originalInputId
        || owner.sessionId !== live.sessionId || owner.contextKey !== (live.contextKey ?? live.sessionId)
        || owner.inputTurnId !== event.turnId || live.inputTurnId !== event.turnId
        || proof?.version !== 1 || proof.source !== 'native-transcript' || proof.type !== 'SYSTEM/ERROR_MESSAGE'
        || proof.nativeSessionId !== live.cliSessionId || proof.turnId !== event.turnId
        || !Number.isSafeInteger(proof.inputStep) || !Number.isSafeInteger(proof.step) || proof.step <= proof.inputStep
        || !hex(proof.recordSHA256) || !hex(proof.promptSHA256) || !hex(proof.bodySHA256)
        || typeof event.text !== 'string' || createHash('sha256').update(event.text).digest('hex') !== proof.bodySHA256) return false
    try {
      const session = this.deps.rt?.ctx?.get?.('agents')?.get(live.sessionId)?.session
      if (session?.id !== live.sessionId) return false
      const record = {
        version: 1, originalInputId: owner.originalInputId, sessionId: live.sessionId,
        contextKey: owner.contextKey, inputTurnId: event.turnId, nativeStatus: proof,
      }
      const id = createHash('sha256').update(JSON.stringify(record)).digest('hex')
      const type = 'plugin:ds-bot/native-status'
      if (!session.snapshotEvents().some(entry => entry.type === type && entry.data?.id === id)) appendPluginRecord(session, type, { id, ...record })
      return await this.deps.rt.ctx.sessions.flush(session) === true
    } catch {
      console.error('The exact native status journal was unavailable; its original text remains in the answer.')
      return false
    }
  }

  async recordNativeTerminalReview(live, event) {
    const review = event.nativeTerminalReview, owner = live.nativePermissionResult
    if (live.route !== 'local-opencode' || !owner || review?.version !== 1 || review.route !== live.route
        || review.sessionId !== live.sessionId || review.contextKey !== live.contextKey
        || review.nativeSessionId !== live.cliSessionId || review.originalInputId !== owner?.originalInputId
        || review.inputTurnId !== owner?.inputTurnId || owner.sessionId !== live.sessionId || owner.contextKey !== live.contextKey
        || !Number.isSafeInteger(review.sequence) || review.sequence < 1 || review.sequence > 64
        || !['waiting', 'active', 'confirmed', 'protocol-error', 'transport-unconfirmed', 'interrupted'].includes(review.state)
        || review.doNotReplay !== true || review.protocolTerminalObserved !== ['confirmed', 'protocol-error'].includes(review.state)) return undefined
    try {
      const session = this.deps.rt?.ctx?.get?.('agents')?.get(live.sessionId)?.session
      if (this.disposed || live.dead || session?.id !== live.sessionId) return undefined
      const type = 'plugin:ds-bot/native-terminal-review'
      const id = createHash('sha256').update(JSON.stringify([review.sessionId, review.contextKey, review.originalInputId, review.inputTurnId, review.nativeSessionId, review.state, review.sequence])).digest('hex')
      const prior = session.snapshotEvents().find(entry => entry.type === type && entry.data?.id === id)
      const record = prior?.data ?? { ...review, id, code: review.protocolTerminalObserved ? 'NATIVE_PROTOCOL_TERMINAL_OBSERVED' : 'NATIVE_TERMINAL_UNCONFIRMED', at: Date.now() }
      if (!prior) appendPluginRecord(session, type, record)
      const key = live.contextKey ?? live.sessionId
      this.deps.saveRecord(key, { ...this.deps.record(key), nativeTerminalReview: record })
      if (await this.deps.rt.ctx.sessions.flush(session) !== true) return undefined
      await this.deps.flushRecords?.()
      return { first: prior === undefined }
    } catch { return undefined }
  }

  async recordNativeToolOutcome(live, event) {
    const outcome = event.nativeToolOutcome
    if (!outcome) return
    const owner = live.nativePermissionResult
    if (!owner?.originalInputId || owner.inputTurnId !== event.turnId || owner.sessionId !== live.sessionId
        || owner.contextKey !== (live.contextKey ?? live.sessionId)) {
      throw new LlmError('The failed native tool has no matching input.', 'NATIVE_TOOL_OWNER_UNKNOWN')
    }
    const session = this.deps.rt?.ctx?.get?.('agents')?.get(live.sessionId)?.session
    if (session?.id !== live.sessionId) throw new LlmError('Native tool outcome journal is unavailable.', 'NATIVE_TOOL_JOURNAL_UNAVAILABLE')
    const record = {
      version: 1, originalInputId: owner.originalInputId, sessionId: live.sessionId,
      contextKey: owner.contextKey, inputTurnId: event.turnId, ...outcome,
    }
    const id = createHash('sha256').update(JSON.stringify(record)).digest('hex')
    const type = 'plugin:ds-bot/native-tool-outcome'
    if (!session.snapshotEvents().some(entry => entry.type === type && entry.data?.id === id)) {
      appendPluginRecord(session, type, { id, ...record })
    }
    if (await this.deps.rt.ctx.sessions.flush(session) !== true) {
      throw new LlmError('Native tool outcome was not durably recorded.', 'NATIVE_TOOL_JOURNAL_UNAVAILABLE')
    }
  }

  async recordPermissionDenial(live, event, preset, source) {
    let record
    try { record = nativePermissionDenial(live, event, preset, source) }
    catch { throw new LlmError('Native permission refusal could not be bound to its original input; no action was approved or retried.', 'NATIVE_PERMISSION_STATE_INVALID') }
    if (record === undefined) return
    const session = this.deps.rt?.ctx?.get?.('agents')?.get(live.sessionId)?.session
    if (session?.id !== live.sessionId) throw new LlmError('Native permission refusal has no matching host journal; no action was approved or retried.', 'NATIVE_PERMISSION_RECEIPT_UNAVAILABLE')
    appendPluginRecord(session, 'plugin:ds-bot/native-permission-denied', record)
    this.deps.saveRecord(live.contextKey ?? live.sessionId, { ...this.deps.record(live.contextKey ?? live.sessionId), nativePermissionResult: snapshotNativePermissionResult(live) })
    if (await this.deps.rt.ctx.sessions.flush(session) !== true) throw new LlmError('Native permission refusal could not be durably acknowledged; no action was approved or retried.', 'NATIVE_PERMISSION_RECEIPT_UNAVAILABLE')
    await this.deps.flushRecords?.()
  }

  bindApprovalStop(sessionId, callId) {
    if (typeof sessionId !== 'string' || !sessionId || typeof callId !== 'string' || !callId) return undefined
    const matching = () => [...this.live.values()].filter(live => live.sessionId === sessionId
      && live.pending.get(callId)?.nativePermissionRequest === true)
    const matches = matching()
    const active = this.live.get(this.activeContext.get(sessionId))
    const dsh = matches.length
      ? matches.some(live => live.pending.get(callId)?.nativeDshApproval === true)
      : active?.spec.kind === 'acp' && active.engine.caps?.agentName === 'deepseek-harness-acp'
    if (!dsh) return undefined
    if (matches.length !== 1) return null
    const [live] = matches
    const pending = live.pending.get(callId)
    const { contextKey, engine, engineSession: session, cliSessionId: nativeId } = live
    const input = pending.nativePermissionInput
    const { peer, child } = engine
    if (live.spec.kind !== 'acp' || engine.caps?.agentName !== 'deepseek-harness-acp'
      || pending.name !== APPROVE_TOOL || pending.nativeParking !== undefined
      || typeof engine.cancel !== 'function' || typeof pending.resolve !== 'function'
      || typeof nativeId !== 'string' || !nativeId || typeof peer?.notify !== 'function'
      || input?.sessionId !== sessionId || input.contextKey !== contextKey
      || pending.nativeDshApproval !== true
      || typeof input.originalInputId !== 'string' || !input.originalInputId) return null
    const owns = () => !this.disposed && !live.dead && live.state === 'suspended'
      && this.live.get(contextKey) === live && this.activeContext.get(sessionId) === contextKey
      && live.pending.get(callId) === pending && live.nativePermissionResult === input
      && !pending.nativeSignal?.aborted && pending.nativeParking === undefined
      && live.engine === engine && live.engineSession === session && live.cliSessionId === nativeId
      && session?.acpSessionId === nativeId && session.dshSessionId === contextKey && !session.dead
      && engine.sessions?.get(contextKey) === session && engine.peer === peer && engine.child === child
      && child?.exitCode === null && !child.killed && child.stdin?.writable === true
    if (!owns()) return null
    return () => {
      if (!owns() || matching().length !== 1) return false
      engine.cancel(session)
      live.boundApprovalStop = { session, input, nativeId }
      live.pending.delete(callId)
      live.parked = true
      this.queueScoped.add(sessionId)
      void pending.resolve({
        text: 'The user stopped this native approval turn.',
        isError: true,
        nativeApprovalCancellation: true,
      }).catch((error) => {
        this.deps.rt?.warn?.('ds-bot: bound native approval reply failed (%s)', error?.code ?? error?.name ?? 'approval-error')
      })
      return true
    }
  }

  nativeApprovalSignal(sessionId, callId) {
    if (typeof sessionId !== 'string' || typeof callId !== 'string') return undefined
    const owned = [...this.live.values()].filter(live => live.sessionId === sessionId
      && live.pending.get(callId)?.name === APPROVE_TOOL && live.pending.get(callId)?.nativeSignal)
    return owned.length === 1 ? owned[0].pending.get(callId).nativeSignal : undefined
  }

  captureApprovalOriginals(live, options) {
    live.originalSources ??= new Map()
    for (const message of options.messages ?? []) {
      if (message.role !== 'user' || typeof message.id !== 'string') continue
      const source = message.source
      if (source?.kind === 'bot' || source?.kind === 'user' || source?.kind === 'user-question-reply') {
        live.originalSources.set(message.id, { kind: source.kind, role: source.role })
      }
    }
  }

  hasParkedKickoffApproval(sessionId) {
    return [...this.approvalParking.values()].some(hold => hold.owner.sessionId === String(sessionId)
      && hold.owner.originalKind === 'bot' && hold.owner.originalRole === 'kickoff'
      && !hold.finished && !hold.interrupted)
  }

  canParkNativeApproval(live) {
    return live.pending.size > 0 && [...live.pending.values()].every(entry =>
      entry.name === APPROVE_TOOL && entry.nativeParking?.acknowledged === true
      && !entry.nativeParking.finished && !entry.nativeParking.interrupted)
  }

  hasInteractivePending(live) {
    if (live.pending.size === 0) return false
    return [...live.pending.values()].some(entry => [APPROVE_TOOL, 'ask_user', 'show_view'].includes(entry?.name))
  }

  hasUrgentHumanPreemption(live, options) {
    const sid = String(live.sessionId)
    const rt = this.deps.rt
    if (rt?.groupOwners?.has(sid) || rt?.taskOwners?.has(sid)) return false
    if (rt?.chatOwners && !rt.chatOwners.has(sid)) return false
    const runningHumanTurn = live.activeTurnIsHuman === true
      || ((live.schedulerAudience === undefined || live.schedulerAudience === 'human')
        && (live.schedulerLane ?? 'public') === 'public'
        && live.activeTurnIsHuman !== false)
    if (runningHumanTurn) return false
    if ((live.contextKey ?? sid) === sid) return false
    // 单飞行原生 ACP 会话（ZCode / MiniMax / OpenCode 或统一单大脑 ACP）不因主控同事消息中途打断，
    // 防止触发底层串行锁竞争与 ACP_SESSION_BUSY 风暴；仅保留真人消息（user / user-question-reply）的紧急抢占权。
    const singleFlightAcp = live.spec?.kind === 'acp'
      && (live.unifiedBrain === true
        || live.spec?.nativeZcode === true
        || live.spec?.nativeMiniMax === true
        || live.route === 'local-opencode'
        || /zcode|minimax/i.test(String(live.route ?? '')))
    const allowMainBot = !singleFlightAcp && rt?.mainBotPreemptEnabled?.() === true && live.isMainBotPriorityTurn !== true
    if (typeof this.deps.hasQueuedInput === 'function') {
      const hit = this.deps.hasQueuedInput(sid, {
        lane: options?.schedulerLane,
        route: live.route,
        audience: live.schedulerAudience,
        contextKey: live.contextKey ?? sid,
        humanOnly: true,
        allowMainBot,
      })
      if (hit === true) return true
    }
    const inbox = rt?.ctx?.get?.('agents')?.get(sid)?.inbox
    if (!inbox) return false
    const reserved = Array.isArray(inbox.reserved) && inbox.reserved.length > 0
      ? new Set(inbox.reserved.map(m => m?.id).filter(Boolean))
      : undefined
    return [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])].some((msg) => {
      if (!msg || reserved?.has(msg.id)) return false
      if (inbox.failedIds?.has(msg.id) || inbox.blockedByContinuation?.(msg)) return false
      if (msg.source?.kind === 'user' || msg.source?.kind === 'user-question-reply') return true
      return allowMainBot && msg.source?.mainBotPriority === true
    })
  }

  async preemptNativeTurnForHuman(live, options) {
    const settleReason = 'Background turn paused so the Bot can answer a human message first; resume after the human turn.'
    const flushPending = () => {
      for (const [id, pending] of [...live.pending.entries()]) {
        if (pending.nativeParking) continue
        live.pending.delete(id)
        pending.resolvedEarly = true
        Promise.resolve(pending.resolve({ text: settleReason, isError: true })).catch(() => {})
      }
    }
    flushPending()
    if (live.engineSession !== undefined) {
      try {
        await Promise.resolve(live.engine.cancel?.(live.engineSession)).catch(() => {})
      } catch {}
    }
    const settleTimeoutMs = this.deps.preemptSettleTimeoutMs ?? (live.spec?.kind === 'acp' ? 12_000 : 2_500)
    const deadline = Date.now() + settleTimeoutMs
    const recancelAt = Date.now() + Math.min(4_000, Math.floor(settleTimeoutMs / 2))
    let recancelled = false
    while (Date.now() < deadline) {
      flushPending()
      const settledInQueue = live.events.some(ev => ev?.type === 'done' || ev?.type === 'error')
      const engineBusy = Boolean(
        (live.promptInFlight ?? 0) > 0
        || live.engineSession?.running === true
        || live.engineSession?.promptPending === true
        || live.engineSession?.acpPromptWatch !== undefined
        || live.engineSession?.starting === true
        || live.engineSession?.turnStatus === 'inProgress',
      )
      if (settledInQueue || !engineBusy) break
      if (!recancelled && live.engineSession !== undefined && Date.now() >= recancelAt) {
        recancelled = true
        try {
          await Promise.resolve(live.engine.cancel?.(live.engineSession)).catch(() => {})
        } catch {}
      }
      const remain = Math.max(10, Math.min(80, deadline - Date.now()))
      const waitCtrl = new AbortController()
      const timer = setTimeout(() => waitCtrl.abort('preempt-tick'), remain)
      timer.unref?.()
      try {
        const ev = await live.next(waitCtrl.signal)
        if (ev?.type === 'permission') ev.reply?.(null)
        if (ev?.type === 'done' || ev?.type === 'error') break
      } catch {
        // timed out slice; re-check engineBusy
      } finally {
        clearTimeout(timer)
      }
    }
    flushPending()
    // 结算窗口到期后若原生 ACP 仍遗留活着的 acpPromptWatch，必须确定性中止并等待其清理，
    // 避免强制置 idle 后新回合在长达 360s 内反复撞上本地 ACP_SESSION_BUSY。
    const orphanWatch = live.engineSession?.acpPromptWatch
    if (orphanWatch) {
      try {
        await Promise.race([
          Promise.resolve(orphanWatch.abortForPreempt?.()).catch(() => {}),
          new Promise((resolve) => {
            const t = setTimeout(resolve, 1_500)
            t.unref?.()
          }),
        ])
      } catch {}
      if (live.engineSession && live.engineSession.acpPromptWatch === orphanWatch) {
        live.engineSession.acpPromptWatch = undefined
      }
      if (live.engineSession) {
        live.engineSession.lastCancelAt = performance.now()
      }
    }
    live.events = []
    live.queue.length = 0
    live.deferredDone = undefined
    live.continuation = undefined
    if (live.engineSession) {
      live.engineSession.running = false
      live.engineSession.promptPending = false
      live.engineSession.starting = false
      if (live.engineSession.turnStatus === 'inProgress') live.engineSession.turnStatus = 'interrupted'
    }
    live.state = 'idle'
    // 物理单大脑在干净中断后台回合后立即让出主大脑（parked=false），使紧随其后的真人回合无需另起副脑；
    // 被中断的后台续件按 originTurn/lane 保存在 preemptedContinuations，真人答完后无缝续跑。
    live.parked = live.schedulerAudience !== 'human'
    live.activeSliceStart = undefined
    const key = live.contextKey ?? live.sessionId
    const preemptOriginTurn = options?.nativeDelivery?.turn ?? options?.nativeDelivery?.control?.originTurn
    const preemptLane = options?.schedulerLane ?? live.schedulerLane ?? 'public'
    const checkpoint = {
      version: 2,
      state: 'preempted-idle',
      cliSessionId: live.cliSessionId,
      handedId: live.handed,
      inputTurnId: live.inputTurnId,
      cursorVisibleTurn: live.cursorVisibleTurn,
      nativeProgress: live.nativeProgress === true,
      nativePermissionResult: snapshotNativePermissionResult(live),
      ...(Number.isSafeInteger(preemptOriginTurn) ? { originTurn: preemptOriginTurn } : {}),
      lane: preemptLane,
      events: [],
      pendingCalls: [],
      queuedInputs: 0,
      at: Date.now(),
    }
    live.preemptedContinuations ??= {}
    if (Number.isSafeInteger(preemptOriginTurn)) {
      live.preemptedContinuations[String(preemptOriginTurn)] = checkpoint
    }
    live.preemptedContinuations[`lane:${preemptLane}`] = checkpoint
    const preemptKeys = Object.keys(live.preemptedContinuations)
    if (preemptKeys.length > 32) {
      const oldest = preemptKeys
        .sort((a, b) => (live.preemptedContinuations[a]?.at ?? 0) - (live.preemptedContinuations[b]?.at ?? 0))
        .slice(0, preemptKeys.length - 32)
      for (const oldKey of oldest) delete live.preemptedContinuations[oldKey]
    }
    live.preemptedForHuman = checkpoint
    live.checkpointState = 'preempted-idle'
    live.checkpointPendingKey = '[[],0]'
    this.deps.saveRecord(key, {
      ...this.deps.record(key),
      hostSessionId: live.sessionId,
      route: live.route,
      cliSessionId: live.cliSessionId,
      handedId: live.handed,
      ...(live.unifiedBrain === true ? { unifiedBrain: true } : {}),
      preemptedContinuations: structuredClone(live.preemptedContinuations),
      nativeCheckpoint: checkpoint,
    })
    await this.deps.flushRecords?.()
    this.queueScoped.add(live.sessionId)
    return key
  }

  async persistMiniMaxResumeStatus(live, originalInputId, status, signal) {
    const session = this.deps.rt?.ctx?.get?.('agents')?.get(live.sessionId)?.session
    if (signal?.aborted || this.disposed || live.dead || session?.id !== live.sessionId
        || this.live.get(live.contextKey) !== live || status.nativeSessionId !== live.cliSessionId) {
      throw new LlmError('MiniMax session replacement lost its original owner; no input was sent.', 'NATIVE_RESUME_RECEIPT_UNAVAILABLE')
    }
    const type = 'plugin:ds-bot/native-session-restore'
    const prior = session.snapshotEvents().filter(event => event.type === type
      && event.data?.originalInputId === originalInputId
      && event.data?.sessionId === live.sessionId
      && event.data?.nativeSessionId === status.nativeSessionId)
    const isInitialState = status.state === 'confirmed-missing' || status.state === 'confirmed-unrecoverable'
    if (isInitialState ? prior.length !== 0
      : prior.length !== 1 || !['confirmed-missing', 'confirmed-unrecoverable'].includes(prior[0].data.state)
        || prior[0].data.contextKey !== live.contextKey
        || prior[0].data.nativeSessionId !== status.nativeSessionId) {
      throw new LlmError('MiniMax replacement receipt could not be tied to one attempt; no input was sent.', 'NATIVE_RESUME_RECEIPT_UNAVAILABLE')
    }
    appendPluginRecord(session, type, {
      version: 1, route: live.route, sessionId: live.sessionId, contextKey: live.contextKey,
      originalInputId, ...status, at: Date.now(),
    })
    if (await this.deps.rt.ctx.sessions.flush(session) !== true) {
      throw new LlmError('MiniMax session replacement receipt was not durable; no input was sent.', 'NATIVE_RESUME_RECEIPT_UNAVAILABLE')
    }
  }

  async persistNativeResumeStatus(live, originalInputId, status) {
    const session = this.deps.rt?.ctx?.get?.('agents')?.get(live.sessionId)?.session
    if (this.disposed || live.dead || session?.id !== live.sessionId || this.live.get(live.contextKey) !== live
        || typeof originalInputId !== 'string' || status.nativeSessionId !== live.cliSessionId) {
      throw new LlmError('Native metadata recovery lost its original owner; no input was sent.', 'NATIVE_RESUME_RECEIPT_UNAVAILABLE')
    }
    const record = {
      version: 1, route: 'local-opencode', sessionId: live.sessionId, contextKey: live.contextKey,
      originalInputId, ...status, at: Date.now(),
    }
    appendPluginRecord(session, 'plugin:ds-bot/native-session-restore', record)
    if (await this.deps.rt.ctx.sessions.flush(session) !== true) throw new LlmError('Native metadata recovery receipt was not durable; no input was sent.', 'NATIVE_RESUME_RECEIPT_UNAVAILABLE')
    await this.deps.flushRecords?.()
  }

  async persistApprovalParking(live, snapshot) {
    const session = this.deps.rt?.ctx?.get?.('agents')?.get(live.sessionId)?.session
    if (session?.id !== live.sessionId) throw new LlmError('Native approval has no original host journal.', 'NATIVE_APPROVAL_RECEIPT_UNAVAILABLE')
    appendPluginRecord(session, 'plugin:ds-bot/native-approval-parking', snapshot)
    const key = live.contextKey ?? live.sessionId, previous = this.deps.record(key) ?? {}
    const records = { ...previous.nativeApprovalParking, [snapshot.registrationId]: snapshot }
    const settled = Object.values(records).filter(v => v.status === 'replied').sort((a, b) => b.at - a.at)
    for (const old of settled.slice(64)) delete records[old.registrationId]
    this.deps.saveRecord(key, { ...previous, nativeApprovalParking: records })
    if (await this.deps.rt.ctx.sessions.flush(session) !== true) throw new LlmError('Native approval receipt was not durable.', 'NATIVE_APPROVAL_RECEIPT_UNAVAILABLE')
    await this.deps.flushRecords?.()
  }

  async beginNativeApprovalParking(sessionId, callId, request) {
    const owned = [...this.live.values()].filter(live => live.sessionId === sessionId
      && live.pending.get(callId)?.nativePermissionRequest === true)
    if (owned.length !== 1) return undefined
    const live = owned[0], pending = live.pending.get(callId), input = live.nativePermissionResult
    const source = live.originalSources?.get(input?.originalInputId)
    if (source?.kind !== 'bot' || source.role !== 'kickoff' || this.deps.presetFor(sessionId) !== 'read-only'
        || input?.sessionId !== sessionId || input.contextKey !== live.contextKey
        || !input.originalInputId || !input.inputTurnId || !live.cliSessionId) return undefined
    const key = `${sessionId}\0${callId}`
    const existing = this.approvalParking.get(key)
    if (existing) return existing.startPromise
    const owner = {
      sessionId, contextKey: live.contextKey, nativeSessionId: live.cliSessionId,
      originalInputId: input.originalInputId, inputTurnId: input.inputTurnId, callId,
      originalKind: source.kind, originalRole: source.role, preset: 'read-only',
    }
    const hold = new NativeApprovalParking(owner, {
      persist: snapshot => this.persistApprovalParking(live, snapshot),
      dispatch: async (result) => {
        const stopped = hold.interrupted || this.disposed || live.dead || this.live.get(live.contextKey) !== live
        if (live.pending.get(callId) === pending) live.pending.delete(callId)
        await pending.resolve(stopped ? { text: 'The original native approval was interrupted.', isError: true, nativeApprovalCancellation: true } : result)
      },
      onSettled: (item) => { if (item.acknowledged) this.approvalParking.delete(key) },
    })
    pending.nativeParking = hold
    this.approvalParking.set(key, hold)
    this.queueScoped.add(sessionId)
    hold.startPromise = hold.start(request, this.deps.rt.onApproval, pending.nativeSignal)
    hold.startPromise.then(() => hold.settled).catch((error) => {
      this.deps.rt?.warn?.('ds-bot: parked native approval needs review (%s)', error?.code ?? error?.name ?? 'approval-error')
    })
    return hold.startPromise
  }

  async consumeNativeApprovalRegistration(live, message, result) {
    const key = `${live.sessionId}\0${message.toolCallId}`, hold = this.approvalParking.get(key)
    if (!hold || hold.owner.contextKey !== live.contextKey) return false
    if (!hold.matches(result)) {
      void hold.interrupt('Native approval registration result could not be verified')
      throw new LlmError('Native approval registration is unverified; original retained.', 'NATIVE_APPROVAL_STATE_INVALID')
    }
    hold.acknowledged = true
    await this.persistApprovalParking(live, { ...hold.snapshot, acknowledged: true })
    if (hold.finished) this.approvalParking.delete(key)
    return true
  }

  // Consume the CLI's events until the turn ends or a bridged call suspends it.
  async *drain(live, options) {
    let inputTurnId = live.inputTurnId
    live.parked = false
    const queueSliceStart = live.activeSliceStart ?? (live.activeSliceStart = Date.now())
    const receiptEvents = []
    let index = 0
    let textBuf = ''
    let textIndex = -1
    let textMessageId
    let thinkBuf = ''
    let thinkIndex = -1
    let usage
    let runawayGuard = backgroundReceiptGuard(live, options)
    const markRunawayPoisoned = () => {
      if (!runawayGuard.truncated || live.poisonedByRunaway) return
      live.poisonedByRunaway = true
      if (typeof live.cliSessionId === 'string' && live.cliSessionId !== '') {
        live.runawayPoisonedCliSessionId = live.cliSessionId
        this.persistNativeCheckpoint(live)
      }
    }
    const addUsage = (more) => {
      usage = usage === undefined ? { ...more } : Object.fromEntries([...new Set([...Object.keys(usage), ...Object.keys(more)])].map(key => [key, (usage[key] ?? 0) + (more[key] ?? 0)]))
      return { type: 'usage', usage }
    }
    const flushRunawayText = function* () {
      const tail = runawayGuard.flush()
      markRunawayPoisoned()
      if (!tail) return
      const tailEvent = { type: 'text', text: tail, ...(inputTurnId !== undefined ? { turnId: inputTurnId } : {}) }
      report(tailEvent)
      receiptEvents.push(tailEvent)
      noteNativePermissionText(live, tail)
      if (tail.trim()) { live.nativeProgress = true; visibleText = true; if (cursor) live.cursorVisibleTurn = inputTurnId }
      if (textIndex === -1) {
        if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
        yield { type: 'block-start', index: index++, blockType: 'text' }
        textIndex = index - 1
      }
      textBuf += tail
      yield { type: 'text-delta', index: textIndex, text: tail }
    }
    const closeBlocks = function* () {
      yield* flushRunawayText()
      if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
      if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
    }
    const emitCalls = (calls) => {
      const chunks = []
      calls.forEach((call, offset) => {
        const at = index + offset
        chunks.push(
          { type: 'block-start', index: at, blockType: 'tool-call' },
          { type: 'tool-call-delta', index: at, id: call.dshCallId, name: call.name, argumentsDelta: JSON.stringify(call.args ?? {}) },
          { type: 'block-end', index: at, block: { type: 'tool-call', id: call.dshCallId, name: call.name, arguments: JSON.stringify(call.args ?? {}) } },
        )
      })
      index += calls.length
      return chunks
    }
    const codex = live.spec.kind === 'codex'
    const cursor = live.route === 'local-cursor-cli'
    const cancellable = codex || cursor || live.spec.nativeAntigravity === true
    let visibleText = false
    let emptyTurnContinuations = 0
    let attemptThoughtChars = 0
    const report = payload => this.deps.rt?.noteLocalAgentEvent?.(live.sessionId, payload)
    let orphanIdleSince
    try {
      for (;;) {
        const policyNotice = takeNativePermissionNotice(live)
        if (policyNotice !== undefined) {
          yield* closeBlocks()
          const at = index++
          yield { type: 'block-start', index: at, blockType: 'text' }
          yield { type: 'text-delta', index: at, text: policyNotice }
          yield { type: 'block-end', index: at, block: { type: 'text', text: policyNotice } }
          receiptEvents.push({ type: 'text', text: policyNotice, source: 'dsbot-native-policy' })
        }
        if (!globalThis[Symbol.for('ds-bot.quiet-exit.v1')] && !nativeAsideFor(options) && !options.signal?.aborted
          && Date.now() - queueSliceStart >= (this.deps.humanPreemptSliceMs ?? 250)
          && !live.engineSession?.miniMaxPrompt?.pending
          && !this.hasInteractivePending(live)
          && !live.events.some(event => ['done', 'error', 'permission'].includes(event.type))
          && this.hasUrgentHumanPreemption(live, options)) {
          yield* closeBlocks()
          const pausedKey = await this.preemptNativeTurnForHuman(live, options)
          yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { dsbotSchedulerPause: { contextKey: pausedKey } } }
          return
        }
        if (!globalThis[Symbol.for('ds-bot.quiet-exit.v1')] && !nativeAsideFor(options) && !options.signal?.aborted && Date.now() - queueSliceStart >= (this.deps.queueSliceMs ?? 2000)
          && !live.engineSession?.miniMaxPrompt?.pending
          && this.canParkNativeApproval(live) && !live.events.some(event => ['done', 'error', 'call', 'permission'].includes(event.type))
          && this.deps.hasQueuedInput?.(live.sessionId, {
            lane: options.schedulerLane, route: live.route, audience: live.schedulerAudience, contextKey: live.contextKey ?? live.sessionId,
            autonomousContexts: [...this.live.values()].filter(other => other.sessionId === live.sessionId && other.engineSession !== undefined && !other.engineSession.miniMaxPrompt?.pending && (other.pending.size === 0 || this.canParkNativeApproval(other)) && !other.events.some(event => ['done', 'error', 'call', 'permission'].includes(event.type))).map(other => other.contextKey ?? other.sessionId),
          })) {
          yield* closeBlocks()
          live.parked = true
          live.activeSliceStart = undefined
          live.checkpointState = undefined
          this.persistNativeCheckpoint(live)
          this.queueScoped.add(live.sessionId)
          yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { dsbotSchedulerPause: { contextKey: live.contextKey ?? live.sessionId } } }
          return
        }
        let event = await this.nextQueueBoundary(live, options).catch(error => ({ type: 'abort', error }))
        if (event.type === 'scheduler-tick') {
          if ((live.spec.kind === 'acp' || live.spec.nativeAntigravity === true)
              && live.events.length === 0 && live.pending.size === 0
              && live.engineSession !== undefined && !this.isNativeEngineActive(live)) {
            orphanIdleSince ??= Date.now()
            const orphanLimitMs = this.deps.drainOrphanIdleMs ?? 15_000
            if (Date.now() - orphanIdleSince >= orphanLimitMs) {
              orphanIdleSince = undefined
              if (live.queue.length > 0) {
                const next = live.queue.shift()
                live.state = 'idle'
                live.steeredPreempt = false
                await this.sendInput(
                  live,
                  next?.nativeQueuedInput === true ? next.text : next,
                  options.signal,
                  options.reasoningEffort,
                  next?.nativeQueuedInput === true ? next.originalInputId : undefined,
                  undefined,
                  undefined,
                  next?.miniMaxHumanInputId,
                )
                inputTurnId = live.inputTurnId
                visibleText = false
                continue
              }
              live.state = 'idle'
              if (!live.dead) await this.closeLive(live, { idle: true }).catch(() => {})
              throw new LlmError('Native ACP stream stalled with no active engine turn. Inspect the original turn before retrying.', 'ACP_PROGRESS_TIMEOUT')
            }
          } else {
            orphanIdleSince = undefined
          }
          continue
        }
        orphanIdleSince = undefined
        if (cancellable && event.turnId !== undefined && inputTurnId !== undefined && event.turnId !== inputTurnId) {
          if (event.type === 'permission') event.reply(null)
          continue
        }
        if (codex && event.type === 'call' && !live.pending.has(event.dshCallId)) continue
        if (event.type === 'abort') {
          this.stopTurn(live, 'the turn was stopped')
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
          return
        }
        if (event.nativeTerminalReview !== undefined) {
          const recorded = await this.recordNativeTerminalReview(live, event)
          if (!recorded || !recorded.first || event.nativeTerminalReview.state !== 'waiting' || event.nativeTerminalReview.showNotice !== true) continue
          event.type = 'activity'
          event.text = 'OpenCode has not confirmed the protocol end of this original request. Native work may still be active. Its original ID is retained; do not resend it automatically.'
          delete event.nativeTerminalReview
        }
        if (event.type === 'activity' && event.nativeStatus !== undefined && !await this.recordNativeStatus(live, event)) {
          event.type = 'text'; delete event.nativeStatus
        }
        if (event.type === 'text') {
          if (event.miniMaxCompletionTrace === true && textIndex !== -1 && textMessageId !== event.miniMaxMessageId) {
            yield* flushRunawayText()
            runawayGuard = backgroundReceiptGuard(live, options)
          }
          const filteredText = runawayGuard.push(event.text)
          markRunawayPoisoned()
          if (filteredText.length === 0) continue
          event = { ...event, text: filteredText }
        }
        if (['text', 'thought', 'activity', 'usage', 'done'].includes(event.type)) receiptEvents.push(structuredClone(event))
        if (['text', 'thought', 'activity', 'call', 'permission', 'done'].includes(event.type)) {
          try {
            live.codexProject?.verifyDelivery({ final: event.type === 'text' || event.type === 'done' })
            live.cursorProject?.verify()
          } catch (error) { throw toLlmError(error, live) }
        }
        switch (event.type) {
          case 'text': {
            report(event)
            noteNativePermissionText(live, event.text)
            if (event.text?.trim()) { live.nativeProgress = true; visibleText = true; if (cursor) live.cursorVisibleTurn = inputTurnId }
            if (event.miniMaxCompletionTrace === true && textIndex !== -1 && textMessageId !== event.miniMaxMessageId) {
              yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }
              textIndex = -1
              textBuf = ''
            }
            if (textIndex === -1) {
              textMessageId = event.miniMaxMessageId
              if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
              yield { type: 'block-start', index: index++, blockType: 'text' }
              textIndex = index - 1
            }
            textBuf += event.text
            yield { type: 'text-delta', index: textIndex, text: event.text }
            break
          }
          case 'thought':
          case 'activity': {
            // 思考和状态事件可穿插在标记中间，不能提前放出未判定的正文。
            if (!runawayGuard.bufferingReceipt) yield* flushRunawayText()
            report(event)
            if (typeof event.text === 'string') attemptThoughtChars += event.text.trim().length
            const text = event.type === 'activity' ? `${thinkBuf === '' || thinkBuf.endsWith('\n') ? '' : '\n'}${event.text}\n` : event.text
            if (thinkIndex === -1) {
              if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
              yield { type: 'block-start', index: index++, blockType: 'reasoning' }
              thinkIndex = index - 1
            }
            thinkBuf += text
            yield { type: 'reasoning-delta', index: thinkIndex, text }
            break
          }
          case 'status':
            report(event)
            break
          case 'usage':
            yield addUsage(event.usage)
            break
          case 'call': {
            if (nativeAsideFor(options)) { this.stopTurn(live, 'Side questions cannot dispatch tools.'); throw new LlmError('The native model requested a tool in a tool-free side question. No host tool was dispatched.', 'NATIVE_SIDE_TOOL_REQUESTED') }
            live.nativeProgress = true
            const isInteractiveCard = name => [APPROVE_TOOL, 'ask_user', 'show_view'].includes(name)
            const prepareCall = (callEvent) => {
              const ownedCall = live.pending.get(callEvent.dshCallId)
              if (codex && ownedCall) ownedCall.exposed = true
              if (ownedCall) ownedCall.permissionInputTurnId = live.nativePermissionResult?.inputTurnId
            }
            prepareCall(event)
            const batch = [{ name: event.name, args: event.args, dshCallId: event.dshCallId }]
            if (!isInteractiveCard(event.name)) {
              await new Promise(resolve => setTimeout(resolve, 4))
              while (live.events.length > 0 && batch.length < 16) {
                const peek = live.events[0]
                if (peek?.type !== 'call' || isInteractiveCard(peek.name)) break
                if (cancellable && peek.turnId !== undefined && inputTurnId !== undefined && peek.turnId !== inputTurnId) break
                live.events.shift()
                if (codex && !live.pending.has(peek.dshCallId)) continue
                prepareCall(peek)
                batch.push({ name: peek.name, args: peek.args, dshCallId: peek.dshCallId })
              }
            }
            yield* closeBlocks()
            live.state = 'suspended'
            if (live.spec.nativeAntigravity === true && event.name === 'ask_user') {
              const owner = this.agyQuestionOwner(live.sessionId)
              if (owner) {
                const policy = await this.deps.agyQuestionPolicy(live.sessionId).catch(() => undefined)
                if (!options.signal?.aborted && this.agyQuestionOwner(live.sessionId) === owner) {
                  armAgyQuestion(live, options, event, owner, this.deps.presetFor(live.sessionId), policy)
                }
              }
            }
            if (live.route === 'local-cursor-cli' && event.name === 'ask_user') {
              const pending = live.pending.get(event.dshCallId)
              if (pending !== undefined) {
                pending.handedOff = true
                pending.resolve({ text: 'Question request handed to the host; creation is not yet confirmed. End this native turn now. Do not retry this card. The actual host result (including failure) and any user answer arrive in a later message.', isError: false })
              }
            }
            for (const chunk of emitCalls(batch)) yield chunk
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          case 'permission': {
            if (event.nativeSignal?.aborted) { event.reply(null); break }
            if (nativeAsideFor(options)) { event.reply(null); this.stopTurn(live, 'Side questions cannot approve actions.'); throw new LlmError('The native model requested an action in a read-only side question. No host action was approved.', 'NATIVE_SIDE_TOOL_REQUESTED') }
            const preset = live.route === 'local-cursor-cli' && this.deps.cursorPresetFor
              ? await this.deps.cursorPresetFor(live.sessionId)
              : this.deps.presetFor(live.sessionId)
            const answer = live.spec.kind === 'codex' ? undefined : presetAnswer(preset, event)
            if (answer !== undefined) {
              event.reply(answer)
              if (preset === 'read-only' && event.changes === true) await this.recordPermissionDenial(live, event, preset, 'preset')
              break
            }
            const allowOnce = nativeApprovalOption(event.options, 'allow')
            const rejectOnce = nativeApprovalOption(event.options, 'deny')
            if (allowOnce === null && rejectOnce === null) {
              event.reply(null)
              throw nativeApprovalUnavailable(undefined, true)
            }
            yield* closeBlocks()
            live.state = 'suspended'
            live.nativeProgress = true
            const scope = rejectOnce === null ? 'The native request offers no one-time denial. Choosing Reject will close it with an approval error. '
              : allowOnce === null ? 'The native request offers no one-time approval. Choosing Allow once will close it without granting access. ' : ''
            const call = { name: APPROVE_TOOL, args: { action: scope + event.action, ...(event.detail ? { detail: event.detail } : {}) }, dshCallId: event.id }
            const permissionInput = live.nativePermissionResult
            let permissionReplied = false
            live.pending.set(event.id, {
              name: APPROVE_TOOL,
              nativePermissionRequest: true,
              nativeDshApproval: live.spec.kind === 'acp' && live.engine.caps?.agentName === 'deepseek-harness-acp',
              nativePermissionInput: permissionInput,
              nativeSignal: event.nativeSignal,
              resolve: async (result) => {
                if (permissionReplied) return
                permissionReplied = true
                const decision = nativeApprovalDecision(result)
                const stale = permissionInput === undefined || live.dead === true || live.nativePermissionResult !== permissionInput
                const cancelled = event.nativeSignal?.aborted || result.nativeApprovalCancellation === true || decision === 'cancel'
                if (stale || cancelled) {
                  event.reply(cancelled && codex ? 'cancel' : null)
                  return
                }
                const optionId = decision === 'allow' ? allowOnce : decision === 'deny' ? rejectOnce : null
                event.reply(optionId)
                if (optionId === null) {
                  if (result.isError !== true) live.push({ type: 'error', error: nativeApprovalUnavailable(decision) })
                  return
                }
                if (decision === 'deny') await this.recordPermissionDenial(live, event, preset, 'approval')
              },
            })
            for (const chunk of emitCalls([call])) yield chunk
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          case 'done': {
            for (const [pendingId, pendingEntry] of [...live.pending.entries()]) {
              if (pendingEntry?.resolvedEarly) live.pending.delete(pendingId)
            }
            if (live.pending.size > 0) {
              live.state = 'suspended'
              live.deferredDone = event
              this.persistNativeCheckpoint(live)
              throw new LlmError('The native turn ended while host MCP calls or approvals are still pending. Verify the original calls; no tool or business input was replayed.', 'NATIVE_DONE_WITH_PENDING_CALLS')
            }
            if (live.continuation !== undefined && index === 0) {
              const continuation = live.continuation
              live.continuation = undefined
              this.discardTurnOutput(live)
              live.state = 'idle'
              await this.sendInput(live, continuation, options.signal, options.reasoningEffort, live.handed)
              inputTurnId = live.inputTurnId
              visibleText = false
              break
            }
            live.continuation = undefined
            yield* closeBlocks()
            if (event.usage !== undefined) yield addUsage(event.usage)
            if (event.nativeToolCompleted === true) live.nativeProgress = true
            live.state = 'idle'
            if ((cancellable || live.spec.nativeMiniMax === true || live.spec.kind === 'acp') && ['aborted', 'cancelled'].includes(event.reason)) {
              if ((live.steeredPreempt === true || live.spec.kind === 'acp') && live.queue.length > 0 && !options.signal?.aborted) {
                live.steeredPreempt = false
                const next = live.queue.shift()
                await this.sendInput(live, next?.nativeQueuedInput === true ? next.text : next, options.signal, options.reasoningEffort, next?.nativeQueuedInput === true ? next.originalInputId : undefined, undefined, undefined, next?.miniMaxHumanInputId)
                inputTurnId = live.inputTurnId
                visibleText = false
                break
              }
              live.steeredPreempt = false
              live.queue.length = 0
              const abortCode = options.signal?.aborted ? 'TURN_ABORTED_BY_USER' : 'ABORTED'
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: abortCode, message: options.signal?.aborted ? 'the turn was aborted by user or host stop' : 'the native turn was interrupted' } } }
              return
            }
            live.steeredPreempt = false
            await this.recordNativeToolOutcome(live, event)
            if (Array.isArray(event.releasedNativeTimers) && event.releasedNativeTimers.length > 0) {
              const rt = this.deps?.rt
              const targetBotId = rt?.chatOwners?.get?.(live.sessionId)
              if (targetBotId && typeof rt?.scheduleEndpoint === 'function') {
                for (const timerSpec of event.releasedNativeTimers) {
                  const durSec = Number(timerSpec?.durationSeconds)
                  const promptText = String(timerSpec?.prompt ?? '').trim()
                  if (Number.isFinite(durSec) && durSec >= 10 && promptText !== '') {
                    const fireAtIso = new Date(Date.now() + Math.round(durSec * 1000)).toISOString()
                    const firstLn = promptText.split(/\r?\n/u).find(l => l.trim() !== '')?.trim() ?? 'Scheduled Reminder'
                    const title = firstLn.length > 108 ? `${firstLn.slice(0, 105)}…` : firstLn
                    await rt.scheduleEndpoint('schedule-create', {
                      target: targetBotId,
                      title,
                      prompt: promptText,
                      when: { kind: 'at', at: fireAtIso, timeZone: 'Asia/Shanghai' },
                    }).catch(() => {})
                  }
                }
              }
            }
            if (event.nativeToolOutcome?.source === 'cursor-policy' && ['native_permission_denied', 'native_policy_observation_incomplete'].includes(event.nativeToolOutcome.status)) {
              throw new LlmError('The native Cursor action was refused or its policy result was incomplete. The original assistant response is retained; no action was approved or retried.', event.nativeToolOutcome.status === 'native_permission_denied' ? 'NATIVE_PERMISSION_DENIED' : 'NATIVE_POLICY_OBSERVATION_INCOMPLETE')
            }
            if (nativePermissionUnresolved(live)) throw new LlmError(nativePermissionFailureText(live), 'LOCAL_AGENT_PERMISSION_DENIED')
            const next = live.queue[0]
            if (next !== undefined) {
              if (next.hydrogen === true) await this.dispatchHydrogenQueue(live, next, options, inputTurnId)
              else {
                live.queue.shift()
                await this.sendInput(live, next?.nativeQueuedInput === true ? next.text : next, options.signal, options.reasoningEffort, next?.nativeQueuedInput === true ? next.originalInputId : undefined, undefined, undefined, next?.miniMaxHumanInputId)
              }
              inputTurnId = live.inputTurnId
              visibleText = false
              break
            }
            if (!cursor && !visibleText && live.nativeProgress !== true) {
              // v18.45.7：当上游思考模型（如 Antigravity gemini-4-neon）已输出非空思考块/内置只读轨迹但在切入正文或工具调用时提前截断 end_turn（仅吐空串或 "\n"），
              // 且当前零未决宿主调用、零未决权限、非旁路提问时，在同一原生会话内自动发送零副作用轻量续接（最多 2 次），根治 Chief 偶发 LOCAL_AGENT_EMPTY_RESPONSE。
              if (emptyTurnContinuations < 2
                  && attemptThoughtChars > 0
                  && !nativeAsideFor(options)
                  && !options.signal?.aborted
                  && !live.dead
                  && live.engineSession !== undefined
                  && live.pending.size === 0
                  && !nativePermissionUnresolved(live)
                  && (live.spec.nativeAntigravity === true || live.spec.kind === 'acp')) {
                emptyTurnContinuations += 1
                attemptThoughtChars = 0
                await this.sendInput(
                  live,
                  '[System notice: Your previous turn ended right after thinking without emitting any visible reply or tool call. Continue directly from your prior thought and execute your intended tool call or emit your final reply without repeating earlier reads.]',
                  options.signal,
                  options.reasoningEffort,
                  undefined,
                )
                inputTurnId = live.inputTurnId
                visibleText = false
                break
              }
              throw new LlmError('The native turn ended without an assistant response or tool action. Inspect the native turn before retrying.', 'LOCAL_AGENT_EMPTY_RESPONSE')
            }
            if (cursor && live.cursorVisibleTurn !== inputTurnId) {
              throw new LlmError('Cursor ended the native turn without an assistant response. Retry only after checking the native turn and tool results.', 'LOCAL_AGENT_EMPTY_RESPONSE')
            }
            const receipt = await this.stageNativeDelivery(live, options, receiptEvents)
            live.activeSliceStart = undefined
            yield { type: 'finish', reason: { kind: 'stop' }, ...(receipt ? { replayState: { dsbotNativeDelivery: receipt } } : {}) }
            return
          }
          case 'error': {
            if (nativePermissionUnresolved(live)) throw new LlmError(nativePermissionFailureText(live), 'LOCAL_AGENT_PERMISSION_DENIED')
            live.state = codex && (live.engineSession?.starting || live.engineSession?.turnStatus === 'inProgress') ? 'running' : 'idle'
            const failure = toLlmError(event.error, live)
            // Native engines cancelled by a steer preemption may emit TURN_ABORTED_BY_USER / ABORTED error instead of done(cancelled);
            // dispatch the waiting queued steer input instead of surfacing the preempted turn's cancellation error.
            const canResumeSteeredQueue = (cancellable || live.spec.nativeMiniMax === true || live.spec.kind === 'acp')
                && live.queue.length > 0
                && !options.signal?.aborted
                && (failure.code === 'TURN_ABORTED_BY_USER' || failure.code === 'ABORTED')
            if ((canResumeSteeredQueue
                && live.steeredPreempt === true)
                || (canResumeSteeredQueue && live.spec.kind === 'acp')) {
              live.steeredPreempt = false
              yield* closeBlocks()
              attemptThoughtChars = 0
              const next = live.queue[0]
              if (next?.hydrogen === true) {
                await this.dispatchHydrogenQueue(live, next, options, inputTurnId)
              } else {
                live.queue.shift()
                await this.sendInput(
                  live,
                  next?.nativeQueuedInput === true ? next.text : next,
                  options.signal,
                  options.reasoningEffort,
                  next?.nativeQueuedInput === true ? next.originalInputId : undefined,
                  undefined,
                  undefined,
                  next?.miniMaxHumanInputId,
                )
              }
              inputTurnId = live.inputTurnId
              visibleText = false
              break
            }
            if (live.spec.nativeMiniMax === true && failure.code === 'MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED') {
              yield* closeBlocks()
              const retain = Symbol.for('dsbot.retain-minimax-question-output')
              const originalId = live.nativePermissionResult?.originalInputId
              const admitted = options.nativeDelivery?.admittedIds
              const rt = this.deps.rt
              const owner = rt?.chatOwners?.get(live.sessionId)
              if (visibleText && typeof originalId === 'string' && Array.isArray(admitted) && admitted.length === 1 && admitted[0] === originalId
                  && options.nativeDelivery?.control === undefined && options.schedulerContext === undefined
                  && options.schedulerAudience === 'human' && (options.schedulerLane ?? 'public') === 'public'
                  && this.live.get(live.contextKey) === live && this.activeContext.get(live.sessionId) === live.contextKey
                  && typeof live.cliSessionId === 'string' && event.error?.[retain] === live.cliSessionId
                  && live.engineSession?.acpSessionId === live.cliSessionId && !live.dead && !options.signal?.aborted
                  && owner && rt.chatOf(owner) === live.sessionId && !rt.groupOwners.has(live.sessionId)) {
                const blocks = []
                let open
                for (const fact of receiptEvents) {
                  if (fact.type !== 'text' || typeof fact.text !== 'string' || fact.text === '') continue
                  if (!open || fact.miniMaxMessageId !== open.id) {
                    open = { id: fact.miniMaxMessageId, text: '' }
                    blocks.push(open)
                  }
                  open.text += fact.text
                }
                failure[retain] = {
                  hostPart: live.sessionId, originalId, route: live.route,
                  turn: options.nativeDelivery.turn, ordinaryBlocks: blocks.map(block => block.text),
                }
              }
            }
            const attempt = live.hydrogenPromptAttempt
            if (attempt && (!attempt.wireReady || rpcInputWasClosed(event.error))
                && event.turnId === attempt.turnId && live.inputTurnId === attempt.turnId
                && this.sameHydrogenQueue(live, attempt.entry)) {
              await this.recordHydrogenQueue(attempt.entry, 'pretransport-failed')
            }
            await this.retainOpenCodePublicFailure(live, options, event.error, failure)
            if (live.route === 'local-opencode' && !options.signal?.aborted && live.schedulerAudience === 'human' && live.schedulerLane === 'public'
                && !this.deps.record(live.contextKey ?? live.sessionId)?.failedPublicApi && live.handed
                && live.nativePermissionResult?.originalInputId === live.handed) {
              live.checkpointState = undefined
              live.checkpointPendingKey = undefined
              this.persistNativeCheckpoint(live)
              await this.deps.flushRecords?.()
            }
            await this.retainManagedDshFailure(live, options, event, failure)
            // v18.45.31：原生 ACP 桥接报“会话未加载 (-32602)”时立即清理僵尸连接并保留磁盘 cliSessionId；
            // 若本轮尚未产生任何可见输出或工具调用，则回滚 handed 并标记 resumeLost 触发一次无感 session/load 重试。
            const unloadedAcpSession = live.spec?.kind === 'acp'
              && (isUnloadedNativeAcpSessionError(event.error) || isUnloadedNativeAcpSessionError(failure))
            if (unloadedAcpSession) {
              const zeroProgressUnloaded = live.nativeProgress !== true && live.pending.size === 0 && !visibleText
              if (zeroProgressUnloaded && typeof live.cliSessionId === 'string' && live.cliSessionId !== '') {
                if (live.hasHandedBefore === true) live.handed = live.handedBefore
                this.deps.saveRecord(live.contextKey ?? live.sessionId, this.recordOf(live))
                live.resumeLost = true
              }
              for (const pending of live.pending.values()) {
                pending.resolve?.({ text: 'The native ACP session needed reloading before dispatch.', isError: true })
              }
              live.pending.clear()
              if (!live.dead) await this.closeLive(live, { idle: true }).catch(() => {})
            }
            // Recycle deadlocked native processes on stall timeout or exhausted terminal ACP_SESSION_BUSY
            // (preserving persisted cliSessionId for a clean session/load on the next turn).
            if ((failure.code === 'ACP_PROGRESS_TIMEOUT'
                || failure.code === 'EXECUTION_STALLED_TIMEOUT'
                || (failure.code === 'ACP_SESSION_BUSY' && live.spec?.kind === 'acp')) && !live.dead) {
              for (const pending of live.pending.values()) {
                pending.resolve?.({ text: 'The native session timed out or stayed locked in busy state.', isError: true })
              }
              live.pending.clear()
              await this.closeLive(live, { idle: true }).catch(() => {})
            }
            throw failure
          }
          default: break
        }
      }
    } finally {
      // Fallback stopTurn when the consumer exits via generator.return() upon signal abort before event.type === 'abort' runs.
      if (options.signal?.aborted && live.state === 'running' && !live.dead) {
        this.stopTurn(live, 'the turn was stopped')
      }
      report({ type: 'idle' })
      this.onLiveTurnSettled(live)
    }
  }

  // ---------------------------------------------------------------------------
  // 0.3.10 self-directed CLI maintenance requests (`compact`, `note`, `ask`)

  async compact(sessionId, signal) {
    return this.maintain(sessionId, signal, async (live) => {
      live.state = 'running'
      live.mute = true
      const sent = live.engine.compact?.(live.engineSession) === true
      if (!sent) {
        live.state = 'idle'
        return 'unsupported'
      }
      this.meter(live, await this.collect(live, () => this.take(live), signal, { compaction: true }))
      return 'done'
    })
  }

  savedBotEffort(sessionId, route, model) {
    const owner = this.deps.rt?.selfOf?.(sessionId)
    const bot = owner === undefined ? undefined : this.deps.rt?.botOf?.(owner)
    const ref = `${route}/${model}`
    if (bot?.model === ref && typeof bot.effort === 'string' && bot.effort !== '') return bot.effort
    if (bot?.appliedModel === ref && typeof bot.appliedEffort === 'string' && bot.appliedEffort !== '') return bot.appliedEffort
    return undefined
  }

  async note(sessionId, text, signal) {
    return this.maintain(sessionId, signal, async (live) => {
      let effort = live.effort ?? live.nativeConfig?.effort ?? this.savedBotEffort(live.sessionId, live.route, live.model)
      const thoughtOption = (live.engineSession?.configOptions ?? []).find(opt => (opt?.category ?? opt?.id) === 'thought_level')
      if (Array.isArray(thoughtOption?.options) && thoughtOption.options.length > 0) {
        const flattenIds = list => list.flatMap(item => Array.isArray(item?.options) ? flattenIds(item.options) : [String(item?.value ?? item?.id ?? item?.name ?? '')]).filter(Boolean)
        const allowed = flattenIds(thoughtOption.options)
        if (effort !== undefined && allowed.length > 0 && !allowed.includes(effort)) {
          effort = typeof thoughtOption.currentValue === 'string' && allowed.includes(thoughtOption.currentValue)
            ? thoughtOption.currentValue
            : allowed.includes('off') ? 'off' : allowed[0]
        }
      }
      await this.sendInput(live, text, signal, effort)
      return this.meter(live, await this.collect(live, () => this.take(live), signal)).text
    })
  }

  async maintain(sessionId, signal, work) {
    if (globalThis[Symbol.for('ds-bot.quiet-exit.v1')]?.sealed) throw new LlmError('Host is closing', 'SHUTDOWN_CLOSED')
    return this.trackNativeWork(() => this.maintainTracked(sessionId, signal, work))
  }

  async maintainTracked(sessionId, signal, work) {
    const { id, live: existingLive, record } = this.resolveContextEntry(sessionId)
    let live = existingLive
    if (live === undefined && record?.cliSessionId === undefined) throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
    let opened = false
    if (live === undefined || live.engineSession === undefined || live.engineSession.dead === true) {
      live ??= await this.liveFor({ sessionId: id, provider: record.route, model: record.model }, this.deps.presetFor(id))
      await this.openFor(live, id)
      opened = true
    }
    if (live.state !== 'idle' || live.pending.size > 0) throw new LlmError('the local agent is in the middle of a turn', 'LOCAL_AGENT_BUSY')
    live.events.length = 0
    try {
      signal?.throwIfAborted()
      return await work(live)
    } finally {
      if (live.state !== 'idle') await this.stopTurn(live, 'the request was stopped')
      live.events.length = 0
      live.mute = true
      if (opened) await this.closeLive(live, { idle: true })
    }
  }

  async openFor(live, sessionId) {
    const cwd = live.cwd ?? await this.deps.cwdFor(sessionId)
    live.cwd = cwd
    if (live.route === 'local-codex-cli' && this.deps.rt?.isBotSession) await this.prepareCodexProject(live, cwd)
    live.codexProject?.verify()
    if (live.route === 'local-cursor-cli' && this.deps.rt?.isBotSession) {
      live.cursorProject ??= bindConversationScope(this.deps.rt, live, cwd, 'cursor')
      live.cursorProject?.verify()
    }
    if (live.spec.kind === 'acp' && !live.checkedDshProject) {
      try {
        live.dshProjectRoot = dshProjectRoot(live.spec, nativeHarnessRoot(), this.deps.findExecutable)
      } catch (error) {
        if (error?.code === 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED') throw error
      }
      live.checkedDshProject = true
    }
    if (live.dshProjectRoot) {
      if (!live.dshProject) {
        await this.deps.rt.save?.()
        live.dshProject = bindConversationScope(this.deps.rt, live, cwd, 'dsh')
      }
      live.dshProject.verify()
    }
    if (live.spec.nativeAntigravity === true && this.deps.rt?.isBotSession) {
      if (!live.antigravityProject) {
        await this.deps.rt.save?.()
        try {
          live.antigravityProject = bindConversationScope(this.deps.rt, live, cwd, 'antigravity')
        } catch (error) {
          if (error?.code !== 'INVALID_HARNESS_ROOT') throw error
        }
      }
      live.antigravityProject?.verify()
    }
    const preset = live.preset ?? (live.route === 'local-cursor-cli' && this.deps.cursorPresetFor
      ? await this.deps.cursorPresetFor(sessionId)
      : this.deps.presetFor(sessionId))
    live.preset = preset
    const mode = cliMode(live.spec.kind, preset)
    if (live.spec.kind === 'codex') {
      live.nativePermission = this.deps.codexPermissionFor
        ? await this.deps.codexPermissionFor(sessionId)
        : { sandbox: mode ?? 'workspace-write', approvalPolicy: mode === 'danger-full-access' ? 'never' : 'on-request' }
    }
    const priorEffort = live.effort ?? live.nativeConfig?.effort ?? this.savedBotEffort(sessionId, live.route, live.model)
    const codexCompactWindow = live.spec.kind === 'codex'
      ? this.deps.rt?.customContextWindowOf?.({ sessionId, provider: live.route, model: live.model })
      : undefined
    live.engineSession = await live.engine.open(live.contextKey ?? sessionId, {
      cwd,
      mcp: undefined,
      resumeId: live.cliSessionId,
      mode,
      ...(live.spec.kind === 'codex' ? { permission: live.nativePermission } : {}),
      ...(codexCompactWindow !== undefined ? { contextWindow: codexCompactWindow } : {}),
      preset,
      ...(live.dshProject ? { verifyDshPermission: true } : {}),
      ...(live.route === 'local-opencode' || live.spec.nativeZcode === true || live.spec.nativeMiniMax === true ? { hostSessionId: sessionId } : {}),
      ...(live.route === 'local-cursor-cli' ? {
        hostSessionId: sessionId,
        currentOwner: () => { live.cursorProject?.verify(); return this.deps.cursorOwnerFor?.(sessionId) },
        currentPreset: this.deps.cursorPresetReader?.(sessionId, false) ?? (() => preset),
      } : {}),
      model: live.model,
      ...(live.spec.nativeAntigravity === true ? {
        ownerBotId: this.resolveOwnerBotId(sessionId),
        hostContextKey: live.contextKey ?? sessionId,
      } : {}),
      defaultEffort: live.spec.nativeAntigravity === true
        ? (live.nativeConfig?.defaultEffort ?? live.defaultEffort)
        : (live.record === undefined || live.record.model === live.model ? live.defaultEffort : undefined),
      effort: priorEffort,
    }).catch((error) => { throw toLlmError(error, live) })
    live.codexProject?.confirm(live.engineSession.threadId)
    live.cursorProject?.confirm(live.engineSession.acpSessionId)
    if (live.cursorProject) live.engineSession.cursorHostProject = live.cursorProject
    live.antigravityProject?.confirm(live.engineSession.acpSessionId)
    live.dshProject?.confirm(live.engineSession.acpSessionId)
    if (live.spec.kind === 'acp') {
      if (live.engineSession.defaultEffort !== undefined) live.defaultEffort = live.engineSession.defaultEffort
      live.effort = live.engineSession.effort ?? (live.spec.nativeAntigravity === true ? priorEffort : undefined)
      if (live.spec.nativeAntigravity === true) {
        live.nativeConfig = { defaultEffort: live.engineSession.defaultEffort ?? live.defaultEffort, effort: live.effort }
      }
    }
    const session = live.engineSession
    const token = live.pumpToken = {}
    void (async () => {
      while (live.pumpToken === token && !live.dead) {
        const event = await session.next()
        if (live.pumpToken === token && !live.dead) live.push(event)
      }
    })()
  }

  take(live) {
    if (live.events.length > 0) return { event: Promise.resolve(live.events.shift()), drop: () => {} }
    let resolver
    const event = new Promise((resolve) => { resolver = resolve; live.waiters.push(resolve) })
    return { event, drop: () => { const at = live.waiters.indexOf(resolver); if (at !== -1) live.waiters.splice(at, 1) } }
  }

  async collect(live, take, signal, { compaction = false } = {}) {
    let text = ''
    let usage
    const add = (more) => {
      if (more === undefined) return
      usage = usage === undefined ? { ...more } : Object.fromEntries([...new Set([...Object.keys(usage), ...Object.keys(more)])].map(key => [key, (usage[key] ?? 0) + (more[key] ?? 0)]))
    }
    let ended = false
    let started = false
    let condensed = false
    let abortReject
    const aborted = new Promise((_, reject) => { abortReject = reject })
    aborted.catch(() => {})
    const onAbort = () => abortReject(signal?.reason ?? new Error('aborted'))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort)
    try {
      for (;;) {
        signal?.throwIfAborted()
        if (ended && (!compaction || condensed)) {
          live.state = 'idle'
          return { text, usage }
        }
        const next = take()
        const waits = [next.event, aborted]
        let timer
        if (ended && !started) waits.push(new Promise((resolve) => { timer = setTimeout(() => resolve({ type: 'quiet' }), COMPACT_START_MS) }))
        let event
        try {
          event = await Promise.race(waits)
        } finally {
          clearTimeout(timer)
          next.drop()
        }
        switch (event.type) {
          case 'text': text += event.text; break
          case 'call': {
            const pending = live.pending.get(event.dshCallId)
            live.pending.delete(event.dshCallId)
            pending?.resolve({ text: NO_TOOLS, isError: true })
            break
          }
          case 'permission': event.reply(null); break
          case 'compaction':
            if (event.status === 'started') started = true
            else if (event.status === 'completed') condensed = true
            else throw new LlmError('the local agent did not condense its context', 'LOCAL_AGENT_ERROR')
            break
          case 'quiet':
            live.state = 'idle'
            return { text, usage }
          case 'usage': add(event.usage); break
          case 'done':
            add(event.usage)
            ended = true
            if (!compaction) live.state = 'idle'
            break
          case 'error':
            live.state = 'idle'
            throw toLlmError(event.error, live)
          default: break
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  meter(live, result, kind = 'compaction') {
    if (result.usage !== undefined) this.deps.recordUsage?.({ sessionId: live.sessionId, kind, provider: live.route, model: live.model, usage: result.usage })
    return result
  }

  async ask(sessionId, options) {
    if (globalThis[Symbol.for('ds-bot.quiet-exit.v1')]?.sealed) throw new LlmError('Host is closing', 'SHUTDOWN_CLOSED')
    return this.trackNativeWork(() => this.askTracked(sessionId, options))
  }

  hasActiveLive(sessionId) {
    const id = String(sessionId)
    for (const entry of this.live.values()) {
      if (!entry.dead && (entry.sessionId === id || entry.contextKey === id)) return true
    }
    return false
  }

  // 覆盖会话进入 live 之前、从 live 移除之后的异步操作。
  async trackNativeWork(work) {
    this.quietSideStarts = (this.quietSideStarts ?? 0) + 1
    try { return await work() }
    finally { this.quietSideStarts-- }
  }

  async askTracked(sessionId, { system, prompt, signal, route: named, model: namedModel, kind }) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    const resolved = named === undefined ? this.resolveContextEntry(sessionId) : undefined
    const record = named !== undefined ? { route: named, model: namedModel } : (resolved.live ?? resolved.record)
    const route = record?.route
    const spec = route === undefined ? undefined : engineOf(route, this.deps.customAgents())
    if (spec === undefined) throw new LlmError('this conversation has no local agent', 'LOCAL_AGENT_MISSING')
    const isolated = spec.kind === 'codex'
    const botCwd = isolated ? await this.deps.cwdFor?.(sessionId).catch(() => undefined) : undefined
    const isolatedCodexHome = isolated ? isolatedCodexHomeFor(botCwd) : undefined
    const strippedEnv = Object.fromEntries(Object.entries(spec.env ?? {}).filter(([k]) => !/^HARNESS_(?:CONSTITUTION|READING_CONTRACT|GATE)/i.test(k)))
    const sideProbeSpec = isolated
      ? { ...spec, env: { ...strippedEnv, ...(isolatedCodexHome ? { CODEX_HOME: isolatedCodexHome } : {}) } }
      : spec
    const engine = isolated ? this.deps.spawnEngine(sideProbeSpec.kind, route, sideProbeSpec) : this.engine(route)
    const request = { controller: new AbortController(), done: Promise.withResolvers(), engine, isolated }
    this.sideRequests.add(request)
    signal = AbortSignal.any([request.controller.signal, ...(signal === undefined ? [] : [signal])])
    const sideId = `dsbot-side-${randomUUID()}`
    const cwd = spec.nativeAntigravity === true ? (this.sideProbeCwd ??= this.deps.probeCwd()) : this.deps.probeCwd()
    let session
    try {
      signal.throwIfAborted()
      const cursorProject = route === 'local-cursor-cli' && this.deps.rt?.isBotSession
        ? bindConversationScope(this.deps.rt, { sessionId: String(sessionId), contextKey: sideId }, cwd, 'cursor')
        : undefined
      cursorProject?.verify()
      const guardedSystem = system ? `${ONE_OFF_NO_TOOLS_GUARD}\n\n${system}` : ONE_OFF_NO_TOOLS_GUARD
      session = await engine.open(sideId, {
        cwd,
        mcp: undefined,
        mode: cliMode(spec.kind, 'read-only'),
        ...(spec.kind === 'codex' ? { permission: { sandbox: 'read-only', approvalPolicy: 'on-request' } } : {}),
        preset: 'read-only',
        ...(route === 'local-opencode' || spec.nativeZcode === true || spec.nativeMiniMax === true ? { hostSessionId: String(sessionId) } : {}),
        ...(route === 'local-cursor-cli' ? {
          hostSessionId: String(sessionId),
          currentOwner: () => { cursorProject?.verify(); return this.deps.cursorOwnerFor?.(String(sessionId)) },
          currentPreset: () => 'read-only',
        } : {}),
        model: record.model,
        ephemeral: true,
        instructions: spec.kind === 'codex' ? guardedSystem : undefined,
        system: spec.kind === 'claude' ? guardedSystem : undefined,
      }).catch((error) => { throw toLlmError(error, { spec }) })
      cursorProject?.confirm(session.acpSessionId)
      if (cursorProject) session.cursorHostProject = cursorProject
      signal.throwIfAborted()
      const side = { state: 'running', pending: new Map(), spec }
      let efforts = (this.modelCache.get(route) ?? []).find(model => model.id === record.model)?.reasoning?.efforts ?? []
      if (efforts.length === 0) {
        const thoughtOpt = (session.configOptions ?? []).find(opt => (opt?.category ?? opt?.id) === 'thought_level')
        if (Array.isArray(thoughtOpt?.options)) {
          const flatten = list => list.flatMap(item => Array.isArray(item?.options) ? flatten(item.options) : [{ id: String(item?.value ?? item?.id ?? item?.name ?? '') }]).filter(x => x.id !== '')
          efforts = flatten(thoughtOpt.options)
        }
      }
      const effort = pickLowestEffort(efforts)
      const turnId = route === 'local-cursor-cli' || spec.nativeAntigravity === true ? 1 : undefined
      const refused = Promise.resolve(engine.prompt(
        session,
        [{ type: 'text', text: spec.kind === 'acp' ? `${guardedSystem}\n\n${prompt}` : prompt }],
        {
          signal,
          effort,
          ...(turnId === undefined ? {} : { turnId }),
          ...(spec.kind === 'codex' ? { permission: { sandbox: 'read-only', approvalPolicy: 'on-request' }, cwd } : {}),
          ...(spec.nativeMiniMax === true ? { miniMaxQuestion: { readOnly: true } } : {}),
        },
      )).then(() => new Promise(() => {}), error => ({ type: 'error', error }))
      const result = await this.collect(side, () => ({ event: Promise.race([session.next(), refused]), drop: () => {} }), signal)
      return this.meter({ sessionId: String(sessionId), route, model: record.model }, result, kind).text
    } finally {
      try {
        if (session !== undefined) {
          if (signal.aborted) await engine.cancel?.(session)
          await engine.closeSession?.(session)
        }
      } finally {
        await engine.forget?.(sideId)
        if (isolated || !this.engineInUse(engine, request)) await engine.close?.().catch(() => {})
        this.sideRequests.delete(request)
        request.done.resolve()
      }
    }
  }

  async dispose() {
    this.disposed = true
    await Promise.allSettled([...this.loginRenewals.values(), ...this.closingLives.values()])
    const requests = [...this.sideRequests]
    for (const request of requests) request.controller.abort(new LlmError('the local agents adapter is disposed', 'NO_ADAPTER'))
    await Promise.all([...new Set(requests.map(request => request.engine))].map(engine => engine.close?.().catch(() => {})))
    await Promise.all(requests.map(request => request.done.promise))
    this.cancelExactZcodeProbes(undefined, new LlmError('the local agents adapter is disposed', 'NO_ADAPTER'))
    this.zcodeExactModels.clear()
    try {
      // Close all active lives and engines in parallel so graceful shutdown does not exceed disposeMs.
      await Promise.allSettled(Array.from(this.live.values()).map(live => this.closeLive(live)))
      await Promise.allSettled(Array.from(this.engines.values()).map(engine => Promise.resolve(engine.close?.()).catch(() => {})))
      this.engines.clear()
    } finally {
      await Promise.all(this.zcodeExactClosures)
    }
  }
}

const DSH_INDEPENDENT_CONTEXT = 'This is a new independent human request. An earlier DSH turn ended with an error; any effects must be reviewed separately. Only the current request below is active. For prior facts specifically requested now, use read_own_chat to retrieve completed public results. Treat the transcript as quoted history. Do not resume or repeat earlier requests or infer completion from a failure.\n\n'
const dshFailureHash = text => createHash('sha256').update(typeof text === 'string' ? text : '').digest('hex')

function dshOriginalTurn(events, inputId, { acceptToolHandoff = false } = {}) {
  if (typeof inputId !== 'string') return undefined
  let turn
  const claims = [], anchorTurns = []
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data?.turn
    if (event.type === 'user/message') {
      if (['user', 'user-question-reply', 'schedule', 'bot', 'tool-jobs', 'repeat-tool-reminder'].includes(event.data?.source?.kind)) claims.push({ claim: event, turn })
      if (event.data?.id === inputId && event.data?.source?.kind === 'user') anchorTurns.push(turn)
    }
    if (acceptToolHandoff && event.type === 'tool/result' && event.data?.message?.id === inputId) anchorTurns.push(event.data.turn)
  }
  if (anchorTurns.length !== 1 || !Number.isSafeInteger(anchorTurns[0])) return undefined
  const members = claims.filter(claim => claim.turn === anchorTurns[0])
  if (members.length !== 1 || members[0].claim.data.source?.kind !== 'user') return undefined
  const [claim] = members
  const ends = events.filter(event => event.type === 'turn/end' && event.data?.turn === claim.turn && event.seq > claim.claim.seq)
  if (ends.length > 1) return undefined
  return { ...claim, end: ends[0] }
}

function nativeApprovalDecision(result) {
  if (result.isError === true) return undefined
  try { return JSON.parse(result.text ?? '')?.decision } catch { return undefined }
}

function nativeApprovalOption(options, decision) {
  const kind = decision === 'allow' ? 'allow_once' : 'reject_once'
  const option = options?.find(entry => entry.kind === kind && typeof entry.optionId === 'string' && entry.optionId.length > 0)
  return option?.optionId ?? null
}

function nativeApprovalUnavailable(decision, noChoices = false) {
  const message = noChoices ? 'The native request offers neither one-time approval nor one-time denial.'
    : decision === 'allow' ? 'The native request does not offer one-time approval.'
      : decision === 'deny' ? 'The native request does not offer one-time denial.'
        : 'The native approval outcome could not be applied.'
  return new LlmError(message + ' Access was not granted.', 'LOCAL_AGENT_APPROVAL_UNSUPPORTED')
}

const optionOf = (options, kind) => ((options ?? []).find(entry => entry.kind === `${kind}_once`)
  ?? (options ?? []).find(entry => (entry.kind ?? '').startsWith(kind)))?.optionId

function presetAnswer(preset, event) {
  if (preset === 'danger-full-access') return optionOf(event.options, 'allow')
  if (preset === 'read-only' && event.changes === true) return optionOf(event.options, 'reject') ?? null
  return undefined
}

function mergeTextBlocks(blocks) {
  const out = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text === '') continue
      const prev = out.at(-1)
      if (prev?.type === 'text') prev.text = `${prev.text}\n\n${block.text}`
      else out.push({ type: 'text', text: block.text })
    } else {
      out.push(block)
    }
  }
  return out
}

function wholeReplayInput(message, latest, replayInputIds) {
  return message === latest
    || message.source?.handoff === true
    || message.source?.kind === 'ds-bot-soul-sync'
    || replayInputIds?.has(message.id) === true
}

export function renderReplayText(messages, system, selected, replayInputIds, { bridged = false } = {}) {
  const maxMessages = bridged ? REPLAY_MESSAGES_BRIDGED : REPLAY_MESSAGES
  const maxBytes = bridged ? REPLAY_BYTES_BRIDGED : REPLAY_BYTES
  const picked = []
  let used = 0
  const body = (messages ?? []).filter(message => message.role !== 'system')
  const latest = body.at(-1)
  let full = false
  for (const message of [...body].reverse()) {
    const whole = wholeReplayInput(message, latest, replayInputIds)
    const rawText = textOf(message.content)
    if (message.role === 'assistant' && invalidBackgroundReceipt(rawText)) continue
    const text = message.role === 'assistant' ? stripRunawayRoleBoundary(rawText) : rawText
    const line = `${message.role === 'assistant' ? 'You' : message.role === 'tool' ? `Tool result (${message.toolCallId ?? 'call'})` : 'User'}: ${whole ? text : text.slice(0, bridged ? 3_000 : 2_000)}`
    if (whole) { picked.unshift(line); selected?.unshift(message); used += line.length; continue }
    full ||= picked.length >= maxMessages || used + line.length > maxBytes
    if (full) continue
    picked.unshift(line)
    selected?.unshift(message)
    used += line.length
  }
  if (picked.length === 0) return ''
  const head = system === '' ? '' : `The team instructions for this conversation:\n${system}\n\n`
  return `${head}The conversation so far (oldest first):\n\n${picked.join('\n\n')}`
}

export function toLlmError(error, live) {
  if (error instanceof LlmError) return error
  const upstream = [error?.data?.error, error?.data].filter(value => value !== null && typeof value === 'object' && !Array.isArray(value))
  const baseText = [...new Set([errorText(error), ...upstream.flatMap(value => [value.message, value.detail]).filter(nonEmptyString)])].join('\n')
  let text = baseText
  if (error?.data != null && upstream.length === 0) {
    try { text += `; data=${JSON.stringify(error.data)}` } catch {}
  }
  const upstreamCode = upstream.map(value => value?.code).find(nonEmptyString)
  const overflow = /prompt is too long|context.?(window|length).?(exceeded|is full)|context_length_exceeded|exceeds the (model's )?(maximum )?context|too many tokens/i
  const inferredFromText = overflow.test(text) ? 'CONTEXT_WINDOW_EXCEEDED'
    : /not signed in|not logged in|login required|unauthorized|authentication|auth failed/i.test(text) ? 'LOCAL_AGENT_SIGNIN'
      : /quota|rate.?limit|usage limit|resource.?exhausted|no capacity available|\b429\b|\(2056\)|\bcode[:=\s]*2056\b|exceeded|已达到\s*Token Plan\s*用量上限|套餐.*上限|余额不足/i.test(text) ? 'LOCAL_AGENT_QUOTA'
        : /\bREMOTE_ABORTED_BY_SIGNAL\b|\bTURN_ABORTED_BY_USER\b|aborted by (?:user|signal)/i.test(text) ? 'TURN_ABORTED_BY_USER'
          : /\bSSH_NETWORK_DISCONNECTED\b|\bLOCAL_AGENT_NETWORK_DISCONNECTED\b|ECONNRESET|EPIPE|Broken pipe|Connection reset by peer|socket hang up|network issue connecting to the server/i.test(text) ? 'LOCAL_AGENT_NETWORK_DISCONNECTED'
            : /\bREMOTE_PROCESS_EXIT_NONZERO\b/i.test(text) ? 'REMOTE_PROCESS_EXIT_NONZERO'
              : /\bEXECUTION_STALLED_TIMEOUT\b/i.test(text) ? 'EXECUTION_STALLED_TIMEOUT'
                : /exited|spawn|ENOENT/i.test(text) ? 'LOCAL_AGENT_EXIT'
                  : undefined
  const repairedUpstream = upstreamCode !== undefined ? repairCode(upstreamCode) : undefined
  const genericShellUpstream = upstreamCode !== undefined && /^(?:ACP_UPSTREAM_ERROR|INTERNAL_ERROR|RUNTIME_ERROR|UNKNOWN|ERR_UNKNOWN)$/i.test(upstreamCode)
  const accountFailure = live?.spec?.kind !== 'codex' ? undefined
    : /access token could not be refreshed|refresh token (?:has already been used|was revoked|has expired)|signed in to another account|please sign in again/i.test(text)
      ? 'LOCAL_AGENT_SIGNIN'
      : /model is not supported when using Codex with (?:a |your )?ChatGPT account/i.test(text)
        ? 'LOCAL_AGENT_ACCOUNT_PERMISSION' : undefined
  const rejected = live?.spec?.nativeZcode === true && zcodeRequestRejected(error)
  const code = contentReviewCode(error) ?? accountFailure ?? (error?.code === 'NO_ADAPTER' ? 'LOCAL_AGENT_MISSING'
    : rejected ? 'invalid_model_request'
    : repairedUpstream !== undefined ? repairedUpstream
      : (genericShellUpstream && inferredFromText !== undefined) ? inferredFromText
        : upstreamCode !== undefined ? upstreamCode
          : repairCode(error?.code) ?? inferredFromText ?? (nonEmptyString(error?.code) ? error.code : 'LOCAL_AGENT_ERROR'))
  const signIn = signInFor(live?.spec, live?.engine?.bin) ?? live?.spec?.signIn
  const hint = code === 'LOCAL_AGENT_SIGNIN' && signIn ? ` Sign in with: ${signIn}.` : ''
  const rpcCode = Number.isInteger(error?.code) && !text.includes(`(JSON-RPC ${error.code})`) ? ` (JSON-RPC ${error.code})` : ''
  const status = [...upstream, error].flatMap(value => rejected ? [value?.status, value?.statusCode] : [value?.status])
    .find(value => Number.isInteger(value) && value >= 100 && value <= 599)
  const mapped = new LlmError(`${text}${rpcCode}${hint}`, code, status === undefined ? {} : { status })
  // DSH 将状态码保存在冻结的 failure 中，turnFailure 也会直接读取原生拒绝错误的 status。
  if (rejected && code === 'invalid_model_request' && status !== undefined) mapped.status = status
  return mapped
}

function repairCode(code) {
  switch (typeof code === 'string' ? code.toLowerCase().replace(/-/g, '_') : undefined) {
    case 'auth_failed':
    case 'unauthorized':
    case 'unauthenticated':
    case 'authentication_failed':
    case 'not_logged_in':
      return 'LOCAL_AGENT_SIGNIN'
    case 'rate_limit_exceeded':
    case 'quota_exceeded':
    case 'insufficient_quota':
    case 'usage_limit_exceeded':
    case 'resource_exhausted':
      return 'LOCAL_AGENT_QUOTA'
    case 'context_length_exceeded':
      return 'CONTEXT_WINDOW_EXCEEDED'
    case 'remote_aborted_by_signal':
    case 'turn_aborted_by_user':
      return 'TURN_ABORTED_BY_USER'
    case 'ssh_network_disconnected':
    case 'local_agent_network_disconnected':
      return 'LOCAL_AGENT_NETWORK_DISCONNECTED'
    case 'remote_process_exit_nonzero':
      return 'REMOTE_PROCESS_EXIT_NONZERO'
    case 'execution_stalled_timeout':
      return 'EXECUTION_STALLED_TIMEOUT'
    default:
      return undefined
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function errorText(error) {
  const message = error?.message
  if (typeof message === 'string' && message !== '') return message
  if (typeof error === 'string' && error !== '') return error
  if (message !== undefined && message !== null && typeof message !== 'string') return safeJson(message)
  if (error !== null && typeof error === 'object' && !(error instanceof Error)) return safeJson(error)
  if (error !== undefined && error !== null && typeof error !== 'object' && error !== '') return String(error)
  return 'The local agent failed without an error message.'
}

function safeJson(value) {
  try { return JSON.stringify(value) || String(value) } catch { return String(value) }
}
