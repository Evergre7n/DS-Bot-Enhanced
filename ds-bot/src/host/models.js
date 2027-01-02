// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Models. Every Bot runs on one model of its own, fixed when it is created and changed
// only in its settings or by a Main Bot. The team's first Main Bot has none until the
// user picks one in its chat. The Session keeps the selection durably.
import { randomUUID } from 'node:crypto'
import { BlockAssembler, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { normalize, splitRef } from './text.js'
import { serviceOf } from './services.js'
import { ownChatSessions } from './threads.js'
import { cursorSelection } from './local-agents/acp.js'
import { engineOf as localAgentEngine } from './local-agents/engines.js'
import { isValidContextWindow, parseContextWindow } from '../shared/context-window.js'
import { contentReviewCode } from '../shared/content-review.js'

const CATALOG_TTL_MS = 60_000
const ROUTE_WAIT_MS = 30_000
// The DeepSeek account's sign-in grant (dsh-deepseek-account-platform).
const ACCOUNT_RECORD = 'deepseek-account-platform/default'
const TRANSIENT_LLM_CODES = new Set(['TRANSPORT', 'TIMEOUT', 'MALFORMED_RESPONSE', 'RATE_LIMIT', 'PI_AI_ERROR'])
const MALFORMED_RETRIES = 2
const RATE_LIMIT_RETRIES = 3
const UPSTREAM_TIMEOUT_RETRIES = 3
const RATE_LIMIT_COOLDOWN_STEPS_MS = [15_000, 30_000, 60_000]
const UPSTREAM_TIMEOUT_STEPS_MS = [5_000, 12_000, 25_000]
const TRANSIENT_429_TEXT = /rate[_\s-]?limit|too many requests|no healthy upstream|\b429\b/i
const TRANSIENT_TIMEOUT_TEXT = /上游超时|upstream timeout|gateway timeout|bad gateway|service unavailable|timed?\s*out|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|unexpected eof|\b(?:502|503|504|520|522|524)\b/i
const TRANSIENT_BODY_READ_TIMEOUT_TEXT = /body_read_timeout|request_timeout|read timeout/i

function isTransient429Failure(failure) {
  if (!failure || failure.code === 'LOCAL_AGENT_QUOTA' || failure.code === 'ACCOUNT_QUOTA') return false
  if (failure.status === 429 || failure.code === 'RATE_LIMIT') return true
  return (failure.code === 'QUOTA' || failure.code === 'PI_AI_ERROR') && TRANSIENT_429_TEXT.test(String(failure.message ?? ''))
}

export function isTransientUpstreamTimeout(failure) {
  if (!failure) return false
  const code = String(failure.code ?? '')
  if (['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'CONTEXT_WINDOW_EXCEEDED', 'LOCAL_AGENT_QUOTA', 'ACCOUNT_QUOTA'].includes(code)) return false
  if (code === 'TIMEOUT' || code === 'TRANSPORT') return true
  if ([408, 502, 503, 504, 520, 522, 524].includes(failure.status)) return true
  const msg = String(failure.message ?? '')
  if ((code === 'INVALID_REQUEST' || failure.status === 400) && TRANSIENT_BODY_READ_TIMEOUT_TEXT.test(msg)) return true
  if (['PI_AI_ERROR', 'SERVER', 'UNKNOWN', ''].includes(code) && TRANSIENT_TIMEOUT_TEXT.test(msg)) return true
  return false
}

function retryPolicyOf(ctx, provider) {
  try {
    const resolved = serviceOf(ctx, 'llm')?.providerRetryPolicy?.(provider)
    if (resolved !== undefined) return resolved
  } catch {}
  return resolveRetryPolicy(undefined, 'ds-bot')
}

function retryDelayMs(policy, failure, retry, backoff, random) {
  const initialDelayMs = backoff?.initialDelayMs ?? policy.initialDelayMs
  const maxDelayMs = backoff?.maxDelayMs ?? policy.maxDelayMs
  const jitterRatio = backoff?.jitterRatio ?? policy.jitterRatio
  const providerAfter = failure?.providerRetryAfterMs
  if (providerAfter !== undefined && Number.isFinite(providerAfter) && providerAfter > 0) {
    if (providerAfter <= maxDelayMs) return providerAfter
    if (policy.mode === 'normal') return undefined
  }
  const exponential = Math.min(initialDelayMs * 2 ** Math.min(retry - 1, 1024), maxDelayMs)
  const jitter = 1 - jitterRatio + 2 * jitterRatio * random()
  return Math.min(exponential * jitter, maxDelayMs)
}

function waitRetryDelay(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortedAssembler(failure) {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'finish', reason: { kind: 'aborted', failure: failure ?? { code: 'ABORTED', message: 'aborted' } } })
  return assembler
}

function canRetryPolicy(policy, code, retry) {
  if (policy?.mode !== 'normal' && policy?.mode !== 'always') return false
  if (code === 'MALFORMED_RESPONSE') return retry <= (policy.mode === 'normal' ? Math.min(MALFORMED_RETRIES, policy.maxRetries) : MALFORMED_RETRIES)
  if (policy.mode === 'always') return true
  if (policy.mode !== 'normal') return false
  return Array.isArray(policy.retryableCodes) && policy.retryableCodes.includes(code) && retry <= policy.maxRetries
}

// Auxiliary calls (memory, learning, handoff, steward, OCR, side chats, browser_task)
// bypass the agent loop's `agent/request-error` hook, so `dsh-llm-retry` never sees
// their transport, stream-idle or malformed-response failures. Retry those transient codes on the same
// route with the provider's own retry policy, discarding partial chunks from failed attempts.
export async function assembleLlmStream(ctx, options, { signal, backoff, random = Math.random, handleFailure } = {}) {
  const service = serviceOf(ctx, 'llm')
  if (service === undefined) throw Object.assign(new Error('DS Bot is shutting down'), { code: 'ABORTED', failure: { code: 'ABORTED', message: 'DS Bot is shutting down' } })
  const fused = options.signal && signal ? AbortSignal.any([options.signal, signal]) : (options.signal ?? signal)
  const request = fused === options.signal ? options : { ...options, signal: fused }
  for (let retry = 1; ; retry += 1) {
    const assembler = new BlockAssembler()
    let thrown
    try {
      for await (const chunk of service.stream(request)) assembler.push(chunk)
    } catch (error) {
      thrown = error
    }
    if (thrown !== undefined) {
      const code = thrown?.failure?.code ?? thrown?.code
      const failure = thrown?.failure ?? { code, message: thrown?.message || String(thrown), status: thrown?.status }
      if (fused?.aborted || contentReviewCode(failure) || (!TRANSIENT_LLM_CODES.has(code) && !isTransientUpstreamTimeout(failure))) throw thrown
      const policy = retryPolicyOf(ctx, options.provider)
      const effectiveCode = TRANSIENT_LLM_CODES.has(code) ? code : 'TIMEOUT'
      if (!canRetryPolicy(policy, effectiveCode, retry)) throw thrown
      const delayMs = retryDelayMs(policy, failure, retry, backoff, random)
      if (delayMs === undefined) throw thrown
      if (!await waitRetryDelay(delayMs, fused)) throw fused?.reason ?? thrown
      continue
    }
    const finish = assembler.finish
    if (finish.kind !== 'error' || fused?.aborted) return assembler
    const failure = finish.failure
    // 调用方自己处理的完成错误不在这里以相同参数重试。流抛出的传输异常仍走原策略。
    if (handleFailure?.(failure)) return assembler
    const code = failure?.code
    if (contentReviewCode(failure) || (!TRANSIENT_LLM_CODES.has(code) && !isTransientUpstreamTimeout(failure))) return assembler
    const policy = retryPolicyOf(ctx, options.provider)
    const effectiveCode = TRANSIENT_LLM_CODES.has(code) ? code : 'TIMEOUT'
    if (!canRetryPolicy(policy, effectiveCode, retry)) return assembler
    const delayMs = retryDelayMs(policy, failure, retry, backoff, random)
    if (delayMs === undefined) return assembler
    if (!await waitRetryDelay(delayMs, fused)) return abortedAssembler({ code: 'ABORTED', message: failure?.message ?? 'aborted' })
  }
}

export async function* normalizeToolCallStream(stream) {
  const idsByIndex = new Map()
  const namesByIndex = new Map()
  const usedIds = new Set()
  const allocId = (index) => {
    let candidate
    do {
      candidate = `synth_toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}_${index}`
    } while (usedIds.has(candidate))
    usedIds.add(candidate)
    return candidate
  }

  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') {
      yield chunk
      continue
    }
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
      idsByIndex.delete(chunk.index)
      namesByIndex.delete(chunk.index)
      yield chunk
      continue
    }
    if (chunk.type === 'tool-call-delta') {
      const idx = chunk.index ?? 0
      const rawId = typeof chunk.id === 'string' && chunk.id.trim() !== '' ? chunk.id : undefined
      if (rawId !== undefined && !idsByIndex.has(idx) && !usedIds.has(rawId)) {
        usedIds.add(rawId)
        idsByIndex.set(idx, rawId)
      }
      let safeId = idsByIndex.get(idx)
      if (safeId === undefined) {
        safeId = allocId(idx)
        idsByIndex.set(idx, safeId)
      }
      const rawName = typeof chunk.name === 'string' && chunk.name.trim() !== '' ? chunk.name : undefined
      if (rawName !== undefined && !namesByIndex.has(idx)) {
        namesByIndex.set(idx, rawName)
      }
      const normalized = {
        ...chunk,
        id: safeId,
      }
      if (rawName !== undefined) normalized.name = rawName
      else delete normalized.name
      yield normalized
      continue
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      const idx = chunk.index ?? 0
      const blockId = typeof chunk.block.id === 'string' && chunk.block.id.trim() !== '' ? chunk.block.id : undefined
      if (blockId !== undefined && !idsByIndex.has(idx) && !usedIds.has(blockId)) {
        usedIds.add(blockId)
        idsByIndex.set(idx, blockId)
      }
      let safeId = idsByIndex.get(idx)
      if (safeId === undefined) {
        safeId = allocId(idx)
        idsByIndex.set(idx, safeId)
      }
      const rawBlockName = typeof chunk.block.name === 'string' && chunk.block.name.trim() !== '' ? chunk.block.name : undefined
      const safeName = namesByIndex.get(idx) ?? rawBlockName ?? '__missing_tool_name__'
      if (!namesByIndex.has(idx)) {
        namesByIndex.set(idx, safeName)
        yield {
          type: 'tool-call-delta',
          index: idx,
          id: safeId,
          name: safeName,
          argumentsDelta: '',
        }
      }
      yield {
        ...chunk,
        block: {
          ...chunk.block,
          id: safeId,
          name: safeName,
        },
      }
      continue
    }
    yield chunk
  }
}

export function install(rt) {
  const { ctx, state } = rt

  // Guard every model stream against OpenAI-compatible SSE converters emitting empty tool_call `id: ""` or omitted `name`:
  // prevents `dsh-llm` BlockAssembler from overwriting/retaining `id: ""` and poisoning V4 session persistence at `tool/result`.
  ctx.on?.('llm/stream', (_options, next) => normalizeToolCallStream(next()))

  const malformedRetries = new WeakMap()
  const rateLimitRetries = new WeakMap()
  const timeoutRetries = new WeakMap()
  const routeCooldownUntil = new Map()

  ctx.on?.('agent/request-error', async (payload, next) => {
    const { agent, turn, step, signal, failure } = payload
    if (contentReviewCode(failure)) return { kind: 'stop' }
    const decided = await next()
    if (signal?.aborted || !rt.isBotSession(agent.id)) return decided

    if (isTransient429Failure(failure)) {
      const routeKey = `${payload.provider ?? ''}/${payload.model ?? ''}`
      let rl = rateLimitRetries.get(agent)
      if (!rl || rl.turn !== turn || rl.step !== step) {
        rl = { turn, step, count: 0 }
        rateLimitRetries.set(agent, rl)
      }
      if (rl.count < RATE_LIMIT_RETRIES) {
        rl.count += 1
        const stepDelay = RATE_LIMIT_COOLDOWN_STEPS_MS[Math.min(rl.count - 1, RATE_LIMIT_COOLDOWN_STEPS_MS.length - 1)]
        const prevUntil = routeCooldownUntil.get(routeKey) ?? 0
        const now = Date.now()
        const waitMs = Math.max(stepDelay, prevUntil > now ? prevUntil - now : 0)
        routeCooldownUntil.set(routeKey, now + stepDelay)
        rt.warn(`Upstream 429 cooldown for ${agent.id} on ${routeKey} (retry ${rl.count}/${RATE_LIMIT_RETRIES}, wait ${Math.round(waitMs / 1000)}s)`)
        if (!await waitRetryDelay(waitMs, signal)) return undefined
        return { kind: 'retry' }
      }
      return decided
    }

    // Rescue 30-40 step colleague turns from transient PI_AI_ERROR ("上游超时" / 502 / 504 / ECONNRESET)
    if (decided === undefined && isTransientUpstreamTimeout(failure)) {
      let tr = timeoutRetries.get(agent)
      if (!tr || tr.turn !== turn || tr.step !== step) {
        tr = { turn, step, count: 0 }
        timeoutRetries.set(agent, tr)
      }
      if (tr.count < UPSTREAM_TIMEOUT_RETRIES) {
        tr.count += 1
        const delayMs = UPSTREAM_TIMEOUT_STEPS_MS[Math.min(tr.count - 1, UPSTREAM_TIMEOUT_STEPS_MS.length - 1)]
        rt.warn(`Retrying transient upstream timeout for ${agent.id} (turn ${turn}, step ${step}, retry ${tr.count}/${UPSTREAM_TIMEOUT_RETRIES}, wait ${Math.round(delayMs / 1000)}s): ${failure?.message ?? failure?.code}`)
        if (!await waitRetryDelay(delayMs, signal)) return undefined
        return { kind: 'retry' }
      }
      return decided
    }

    if (decided !== undefined || failure?.code !== 'MALFORMED_RESPONSE') return decided
    let retries = malformedRetries.get(agent)
    if (!retries || retries.turn !== turn || retries.step !== step) {
      retries = { turn, step, count: 0 }
      malformedRetries.set(agent, retries)
    }
    const policy = payload.retryPolicy ?? retryPolicyOf(ctx, payload.provider)
    if (!canRetryPolicy(policy, failure.code, retries.count + 1)) return undefined
    retries.count += 1
    rt.warn(`Retrying malformed model response for ${agent.id} (turn ${turn}, step ${step}, retry ${retries.count}/${MALFORMED_RETRIES})`)
    if (!await waitRetryDelay(250, signal)) return undefined
    return { kind: 'retry' }
  }, { prepend: true })

  let closing = false
  let modelsSynced = null
  // A model service that cannot be read means the host is going away.
  const llm = () => closing ? undefined : serviceOf(ctx, 'llm')
  let catalogCache = { at: 0, value: [] }
  // Routes DSH serves that cannot answer a request at all — a hosted loop engine
  // publishes one so its Sessions can be prompted. Once one refuses with
  // HOSTED_ENGINE_ROUTE it is remembered with the models its provider served then,
  // and nothing chooses it again until that provider serves different models.
  const refused = new Map()
  const answerable = entries => (refused.size === 0 ? entries : entries.filter(entry => !refused.has(entry.ref)))
  // The models a ref's provider serves, as a string to compare; undefined when it
  // cannot be listed, e.g. the provider is not registered.
  async function servedModels(ref) {
    const service = llm()
    if (service === undefined) return undefined
    try { return JSON.stringify(await service.listModels(splitRef(ref).provider)) } catch { return undefined }
  }
  // An adapter update may have replaced a refused placeholder with a real route, which
  // serves other models; the same models again are the same route, still refused.
  async function forgetChangedRefusals() {
    for (const [ref, served] of refused) {
      const now = await servedModels(ref)
      if (now !== undefined && now !== served) refused.delete(ref)
    }
  }
  // A model's thinking levels, resolved once and kept for a short while: they change
  // only with the provider, which also drops the catalog cache.
  const reasoningCache = new Map()
  let syncedKey
  const dropCatalog = () => { catalogCache = { at: 0, value: [] } }
  // 原生目录刚成功探测后，冷启时缓存的未知档位不再是能力证据。
  // 仅丢弃该原生route的能力缓存；不合成档位，后续仍由正式模型信息验证。
  const invalidateLocalModelCapabilities = route => {
    if (rt.isLocalAgentRoute?.(route) !== true) return
    for (const ref of reasoningCache.keys()) if (splitRef(ref)?.provider === route) reasoningCache.delete(ref)
    for (const entry of catalogCache.value) if (entry.provider === route) delete entry.reasoning
  }
  // A key set or a sign-in may be the user's fix for a Bot's failed turn (turns.js); a
  // key removed or a sign-out is not. A provider that registers or changes fixes
  // nothing by itself: providers register late at every start.
  ctx.on?.('llm/adapters-updated', () => { dropCatalog(); syncedKey = undefined; reasoningCache.clear(); return forgetChangedRefusals() })
  ctx.on?.('credentials/reference-updated', async (ref) => {
    dropCatalog()
    if (await inPlace(credentials => credentials.describe(ref))) rt.unblockBots?.({ ref })
  })
  // A sign-in writes the account's record. A sign-out removes it, and so does a token
  // the provider refused, while the turn that failed on it still runs. Other plugins'
  // records (an OAuth token refresh) say nothing about the account.
  ctx.on?.('credentials/record-updated', async (key) => {
    dropCatalog()
    if (String(key) !== ACCOUNT_RECORD) return
    if (await inPlace(credentials => credentials.describeRecord(key))) rt.unblockBots?.({ signedIn: true })
  })
  let internalSelectionSaveUntil = 0
  ctx.on?.('settings/document-updated', () => {
    if (Date.now() < internalSelectionSaveUntil) return
    dropCatalog()
  })

  // Whether a credential is there after a change. One that cannot be read counts as
  // there, so a fix is not missed.
  async function inPlace(describe) {
    const credentials = ctx.get?.('credentials')
    if (credentials === undefined) return true
    try { return (await describe(credentials))?.configured !== false } catch { return true }
  }

  // The thinking levels a model serves: `{efforts: [{id, name, description?}],
  // defaultEffort?}`, or undefined when it has none or the provider cannot say.
  async function reasoningOf(ref, { discoverNative = true } = {}) {
    const route = splitRef(ref)
    if (route && discoverNative && rt.isManagedZcode?.(route.provider)) {
      return rt.zcodeModelReasoning(route.provider, route.model)
    }
    if (route?.provider === 'local-cursor-cli') {
      // 用户实际选档或恢复已选档时才探测。普通全局目录只读内存，避免为列其他后端启动 Cursor。
      if (route.model === 'default' || route.model === 'default[]') return { efforts: [] }
      if (discoverNative) {
        const listed = await rt.localAgentModels(route.provider)
        return (listed.find(entry => entry.id === route.model && entry.reasoning) ??
          listed.find(entry => entry.id === route.model.split('[')[0]))?.reasoning
      }
      return (await llm()?.resolveModelInfo?.(route.provider, route.model).catch(() => undefined))?.reasoning
    }
    const cached = reasoningCache.get(ref)
    if (cached !== undefined && Date.now() - cached.at < CATALOG_TTL_MS) return cached.value
    const service = llm()
    if (service === undefined) return undefined
    const info = route === undefined ? undefined : await service.resolveModelInfo?.(route.provider, route.model).catch(() => undefined)
    const value = info?.reasoning === undefined ? undefined : {
      efforts: (info.reasoning.efforts ?? []).map(effort => ({ id: effort.id, name: effort.name ?? effort.id, ...(effort.description ? { description: effort.description } : {}) })),
      ...(info.reasoning.defaultEffort === undefined ? {} : { defaultEffort: info.reasoning.defaultEffort }),
    }
    reasoningCache.set(ref, { at: Date.now(), value })
    return value
  }

  // A provider's model list can change in DSH settings without any event, so a picker
  // that is about to be used asks for a `fresh` one. Entries for models a Bot uses
  // also carry their `reasoning`, so the picker can offer thinking levels.
  async function catalog({ fresh = false } = {}) {
    if (!fresh && Date.now() - catalogCache.at < CATALOG_TTL_MS && catalogCache.value.length > 0) return answerable(catalogCache.value)
    // The host is gone: the last answer stands, and no service is read again.
    const service = llm()
    if (service === undefined) return answerable(catalogCache.value)
    const providers = service.listProviders().filter(provider =>
      !(rt.isLocalAgentRoute?.(provider.id) && rt.isLocalAgentAvailable?.(provider.id) === false))
    const perProvider = await Promise.all(providers.map(async (provider) => {
      let models = []
      try {
        models = await Promise.race([
          service.listModels(provider.id),
          new Promise((_, reject) => {
            const t = setTimeout(() => reject(new Error('catalog provider list timeout')), 2500)
            t.unref?.()
          }),
        ])
      } catch {
        return []
      }
      return (models ?? []).map(model => ({
        ref: `${provider.id}/${model.id}`,
        provider: provider.id,
        providerName: provider.name ?? provider.id,
        id: model.id,
        name: model.name ?? model.id,
        ...(provider.id === 'local-cursor-cli' && model.reasoning ? { reasoning: model.reasoning } : {}),
        ...(model.inputModalities ? { input: [...model.inputModalities] } : {}),
      }))
    }))
    const entries = perProvider.flat()
    // The host was disposed while the models were listed: keep the answer, skip the
    // work that would read other services.
    if (llm() === undefined) return answerable(entries)
    // DSH serves a provider's models whether or not its key is set; without one, every
    // turn on them fails.
    const missing = await rt.missingKeys?.([...new Set(entries.map(entry => entry.provider))]) ?? new Set()
    for (const entry of entries) if (missing.has(entry.provider)) entry.needsKey = true
    // A key can arrive without an event (an environment variable at the next start), so
    // a provider listed with its key again lifts what its missing key blocked.
    rt.unblockBots?.({ keyed: new Set(entries.filter(entry => !entry.needsKey).map(entry => entry.provider)) })
    const used = new Set(Object.values(state.bots ?? {}).flatMap(bot => [bot.model, bot.appliedModel].filter(Boolean)))
    await Promise.all(entries.filter(entry => used.has(entry.ref) && !entry.reasoning).map(async (entry) => {
      const reasoning = await reasoningOf(entry.ref, { discoverNative: false })
      if (reasoning !== undefined) entry.reasoning = reasoning
    }))
    catalogCache = { at: Date.now(), value: entries }
    return answerable(entries)
  }

  // The profile default model of DSH as set, served or not, and able to answer.
  const defaultRef = () => {
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (!selection?.provider || !selection?.model) return undefined
    const ref = `${selection.provider}/${selection.model}`
    return refused.has(ref) ? undefined : ref
  }
  // A model whose provider has no key fails every turn, so no Bot is given one unasked.
  const keyed = entries => entries.filter(entry => entry.needsKey !== true)
  const isLocal = ref => rt.isLocalAgentRef?.(ref) === true
  // Matches DSH's attachment admission (commands.js): a model rejects images only when
  // its resolved `inputModalities` is defined and omits 'image'. When `listModels` omits
  // `inputModalities`, confirm via `resolveModelInfo` before picking the route for a room.
  const acceptsImagesListed = entry => entry !== undefined && (entry.input === undefined || entry.input.includes('image'))
  async function acceptsImages(entry) {
    if (!acceptsImagesListed(entry)) return false
    if (entry.input !== undefined) return true
    const service = llm()
    if (typeof service?.resolveModelInfo !== 'function') return true
    try {
      const info = await service.resolveModelInfo(entry.provider, entry.id)
      return info?.inputModalities === undefined || info.inputModalities.includes('image')
    } catch {
      return true
    }
  }
  async function firstImageCapable(entries) {
    for (const entry of entries) {
      if (await acceptsImages(entry)) return entry.ref
    }
    return undefined
  }
  // Nor is a Bot given a local agent unasked: what it runs on changes only in its settings.
  const usableOf = entries => keyed(entries).filter(entry => !isLocal(entry.ref))
  // By the catalog as last listed, without waiting for a fresh one.
  const isUsable = ref => keyed(catalogCache.value).some(entry => entry.ref === ref)
  // The profile default model of DSH, when it is served and usable; else the first
  // usable model; else none.
  function pickDefault(entries) {
    const usable = usableOf(entries)
    const ref = defaultRef()
    // Neither a refused route nor one that fails for a missing key is picked.
    const list = answerable(usable)
    return list.find(entry => entry.ref === ref)?.ref ?? list[0]?.ref
  }
  const defaultModel = async () => pickDefault(await catalog())

  // The model a create that names none starts on: the team's pick while the catalog
  // still serves it, else the DSH default. A create fixes the ref then, so a later
  // change of either default leaves the Bot alone.
  const pickBotDefault = (entries) => {
    const preferred = state.prefs.defaultBotModel
    return !isLocal(preferred) && entries.some(entry => entry.ref === preferred) ? preferred : pickDefault(entries)
  }
  const defaultBotModel = async () => pickBotDefault(await catalog())

  // A local agent's model, by its full ref only, so a short name never moves a Bot onto
  // a CLI. Its CLI is asked only when DS Bot does not know the model yet.
  async function resolveLocalModel(ref) {
    const { provider, model } = splitRef(ref)
    if (rt.isLocalAgentAvailable?.(provider) === false) throw new Error(`Model ${ref} is not available: its local agent route is not registered`)
    const service = llm()
    if (service === undefined) throw new Error('DS Bot is shutting down')
    const cursorVariant = provider === 'local-cursor-cli' && model.includes('[') && model !== 'default[]'
    const known = await service.listModels(provider).catch(() => [])
    const probed = cursorVariant || !known.some(entry => entry.id === model)
    const served = probed ? await rt.localAgentModels(provider) : known
    const accept = () => {
      if (probed) dropCatalog()
      return ref
    }
    if (cursorVariant) {
      let selection
      try { selection = cursorSelection(model) } catch {}
      if (selection) {
        const { model: base, parameters } = selection
        const axes = new Set(parameters.map(parameter => parameter.id))
        const serialized = parameters.map(parameter => `${parameter.id}=${parameter.value}`).join(',')
        if (parameters.length > 0 && axes.size === parameters.length && model === `${base}[${serialized}]` &&
          served.some(entry => (entry.id === base || (base === 'default' && entry.id === 'default[]')) &&
            parameters.every(parameter => entry.cursorConfigOptions?.some(option =>
              option.id === parameter.id && option.values.includes(parameter.value))))) return accept()
      }
    } else if (served.some(entry => entry.id === model)) return accept()
    // 给已配置的 Cursor 模型去掉旧档位时保留原有的上下文和快速模式。只承认已列记录的这种投影。
    if (!cursorVariant && provider === 'local-cursor-cli' && served.some(entry => {
      const match = /^([^[\]]+)\[([^[\]]+)\]$/.exec(entry.id)
      if (!match) return false
      const kept = match[2].split(',').filter(field => !/^(?:reasoning_effort|effort|reasoning)=/.test(field.trim()))
      return model === (kept.length ? match[1] + '[' + kept.join(',') + ']' : match[1])
    })) return accept()
    throw new Error(`Model ${ref} is not available. Available models: ${served.map(entry => `${provider}/${entry.id}`).join(', ') || 'none'}`)
  }

  // A full `provider/model` ref, or a model id or name that only one provider serves.
  async function resolveModel(text) {
    const wanted = String(text ?? '').trim()
    if (isLocal(wanted)) return resolveLocalModel(wanted)
    if (catalogCache.value.length > 0) {
      const warmEntries = answerable(catalogCache.value).filter(entry => !isLocal(entry.ref))
      const warmExact = warmEntries.find(entry => entry.ref === wanted)
      if (warmExact) return warmExact.ref
    }
    const entries = (await catalog({ fresh: true })).filter(entry => !isLocal(entry.ref))
    const exact = entries.find(entry => entry.ref === wanted)
    if (exact) return exact.ref
    const key = normalize(wanted)
    const named = entries.filter(entry => normalize(entry.id) === key || normalize(entry.name) === key)
    if (named.length === 1) return named[0].ref
    const known = entries.map(entry => entry.ref).join(', ') || 'none'
    throw new Error(named.length > 1
      ? `Model ${wanted} is served by more than one provider; use one of ${named.map(entry => entry.ref).join(', ')}`
      : `Model ${wanted} is not available. Available models: ${known}`)
  }

  // A Bot with no model yet waits for the user to pick one and changes nothing. A
  // model that is no longer served falls back to the last one it ran on, then the
  // default; a fallback is never one that needs a key, nor a local agent. A local
  // agent that is gone stays the Bot's: its turn fails with the repair card.
  async function desiredModel(bot) {
    if (!bot.model) return undefined
    if (isLocal(bot.model)) return bot.model
    const entries = await catalog()
    if (entries.some(entry => entry.ref === bot.model)) return bot.model
    return usableOf(entries).some(entry => entry.ref === bot.appliedModel) ? bot.appliedModel : pickDefault(entries)
  }

  const isHydrogen = route => route?.model === 'gemini-4-hydrogen'
    && localAgentEngine(route.provider, state.localAgents?.custom)?.nativeAntigravity === true
  const extraUnavailable = () => new LlmError(
    '保存的 Gemini 4 Hydrogen Extra (xhigh) 未获确认。请在席位设置中确认 Extra 后继续。',
    'LOCAL_AGENT_MODEL',
  )

  // Use the owner of this physical Session, including a group member's inner Session.
  // Other seats can share the same model, provider and working directory.
  function insistSavedHydrogenExtra(sessionId, options) {
    const owner = rt.selfOf(sessionId)
    const bot = owner === undefined ? undefined : rt.botOf(owner)
    const route = splitRef(bot?.model)
    if (bot?.effort === 'xhigh' && isHydrogen(route)
        && !sameSelection({ ...route, reasoningEffort: 'xhigh' }, options)) throw extraUnavailable()
  }

  // Most models keep their provider default when a requested level is unavailable.
  // An explicitly saved Hydrogen Extra requires a positive catalogue entry.
  async function desiredEffort(bot, ref) {
    if (bot.effort === undefined || ref === undefined) return undefined
    const reasoning = await reasoningOf(ref)
    const supported = reasoning?.efforts?.some(effort => effort.id === bot.effort)
    if (!supported && bot.effort === 'xhigh' && ref === bot.model && isHydrogen(splitRef(ref))) {
      throw extraUnavailable()
    }
    if (!supported && rt.isManagedZcode?.(splitRef(ref)?.provider)) {
      throw new Error(`ZCode did not advertise saved thinking level ${bot.effort} for ${ref}.`)
    }
    return supported ? bot.effort : undefined
  }

  // A thinking level id, or a name only one level of the model has, like resolveModel.
  async function resolveEffort(ref, text) {
    const wanted = String(text ?? '').trim()
    if (wanted === '') return undefined
    const reasoning = await reasoningOf(ref)
    const efforts = reasoning?.efforts ?? []
    if (efforts.length === 0) throw new Error(`Model ${ref} has no thinking levels`)
    const key = normalize(wanted)
    const named = efforts.filter(effort => normalize(effort.id) === key || normalize(effort.name) === key)
    if (named.length === 1) return named[0].id
    throw new Error(`Thinking level ${wanted} is not available for ${ref}. Available: ${efforts.map(effort => effort.name).join(', ')}`)
  }

  // The profile default model's thinking level, when the model a Bot starts on
  // serves it. A level the model does not know is ignored, like an inherited
  // `bot.effort` — the model's own default applies instead.
  async function defaultEffort(ref) {
    const wanted = ctx.get?.('agentDefaultModel')?.currentSelection?.()?.reasoningEffort
    if (ref === undefined || wanted === undefined) return undefined
    return resolveEffort(ref, wanted).catch(() => undefined)
  }

  // DSH's selectModel also saves the selection as the profile default model, in the
  // background. A Bot's model is its own, so the user's default is written back after
  // it. Selections run one at a time and wait for the write-back: profile writes land in
  // submission order, so the next one reads the user's default, not a Bot's.
  // High-priority interactive model switches jump ahead of queued cold-boot sync work
  // while still running strictly one selection at a time.
  let selectBusy = false
  let lowPrewarming = false
  const selectHighQueue = []
  const selectLowReadyQueue = []
  const selectLowQueue = []
  let dirtySelectionsSave = false
  let lowQueueDeferTimer
  const modelsBootAt = Date.now()
  const MODELS_MAX_INTERACTIVE_DEFER_MS = 25_000

  function pumpSelectQueue() {
    if (!selectBusy && selectHighQueue.length > 0) {
      const hi = selectHighQueue.shift()
      selectBusy = true
      Promise.resolve()
        .then(hi.fn)
        .then(hi.resolve, hi.reject)
        .finally(() => {
          selectBusy = false
          pumpSelectQueue()
        })
      return
    }
    const interactiveActive = Date.now() - modelsBootAt < MODELS_MAX_INTERACTIVE_DEFER_MS && Date.now() - (rt.lastInteractiveClientAt ?? 0) < 3500
    if (interactiveActive) {
      if ((selectLowReadyQueue.length > 0 || selectLowQueue.length > 0) && lowQueueDeferTimer === undefined) {
        lowQueueDeferTimer = setTimeout(() => {
          lowQueueDeferTimer = undefined
          pumpSelectQueue()
        }, 900)
        lowQueueDeferTimer.unref?.()
      }
      return
    }
    if (!selectBusy && selectLowReadyQueue.length > 0) {
      const ready = selectLowReadyQueue.shift()
      selectBusy = true
      Promise.resolve()
        .then(ready.fn)
        .then(ready.resolve, ready.reject)
        .finally(() => {
          selectBusy = false
          pumpSelectQueue()
        })
      return
    }
    if (!lowPrewarming && selectLowQueue.length > 0) {
      const raw = selectLowQueue.shift()
      if (!raw.prewarm) {
        selectLowReadyQueue.push(raw)
        pumpSelectQueue()
        return
      }
      lowPrewarming = true
      Promise.resolve()
        .then(raw.prewarm)
        .catch(() => {})
        .finally(() => {
          lowPrewarming = false
          selectLowReadyQueue.push({ fn: raw.fn, resolve: raw.resolve, reject: raw.reject })
          pumpSelectQueue()
        })
    }
  }

  function enqueueSelect(fn, highPriority = false, prewarm = undefined) {
    return new Promise((resolve, reject) => {
      if (highPriority) selectHighQueue.push({ fn, resolve, reject })
      else selectLowQueue.push({ fn, resolve, reject, prewarm })
      pumpSelectQueue()
    })
  }

  // Recheck group Sessions after every restart: Bot-level applied fields cannot
  // prove that an older group Session received the member's thinking level.
  const sessionSelections = new Map()
  const selectedSessions = new Set()

  // Cold Sessions avoid replay only when the checkpoint and our durable selection
  // agree. A composer change lost before a crash flushed the checkpoint remains
  // undetectable without a DSH freshness witness.
  const LISTING_TTL_MS = 15_000
  let listing
  async function listedSessions() {
    if (listing !== undefined && Date.now() - listing.at < LISTING_TTL_MS) return listing.records
    const query = serviceOf(ctx, 'sessionQuery')
    if (query?.listSessions === undefined) return undefined
    const records = new Map()
    for (const record of await query.listSessions()) records.set(record.header.id, record)
    let pruned = false
    for (const id of Object.keys(state.sessionModelSelections ?? {})) {
      if (records.has(id)) continue
      delete state.sessionModelSelections[id]
      pruned = true
    }
    if (pruned) await rt.save()
    listing = { at: Date.now(), records }
    return records
  }

  // The selection a stored Session runs on, or undefined when this start can only learn
  // it by resuming the Session. A live Session is left to the call: the composer's own
  // model picker can move it at any time, and loading it costs nothing.
  async function recordedSelection(sessionId) {
    try {
      if (selectedSessions.has(sessionId)) return undefined
      const cache = serviceOf(ctx, 'sessionProjectionCache')
      if (cache?.cachedSnapshot === undefined) return undefined
      const record = (await listedSessions())?.get(sessionId)
      if (record === undefined || !record.persisted || record.live) return undefined
      if (serviceOf(ctx, 'sessions')?.get?.(sessionId) !== undefined || serviceOf(ctx, 'agents')?.get?.(sessionId) !== undefined) return undefined
      const selection = cache.cachedSnapshot(record.header, ['modelSelection'])?.values?.modelSelection
      return selection?.next ?? selection?.lastUsed ?? undefined
    } catch (error) {
      rt.warn?.('ds-bot: the model selection %s runs on was not read: %s', sessionId, error)
      return undefined
    }
  }

  const isSessionWarm = sessionId =>
    serviceOf(ctx, 'sessions')?.get?.(sessionId) !== undefined ||
    serviceOf(ctx, 'agents')?.get?.(sessionId) !== undefined

  async function selectSessionModel(sessionId, { provider, model, reasoningEffort }, { force = false, saveState = true, highPriority = true } = {}) {
    if (llm() === undefined) return
    const route = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    if (!force) {
      const witnessed = state.sessionModelSelections?.[sessionId]
      const requested = witnessed?.requested ?? witnessed
      const resolved = witnessed?.resolved ?? witnessed
      if (requested !== undefined && sameSelection(requested, route)) {
        if (!isSessionWarm(sessionId) && resolved !== undefined && sameSelection(resolved, route)) {
          sessionSelections.set(sessionId, route)
          return { selected: route }
        }
        const recorded = await recordedSelection(sessionId)
        if (recorded !== undefined && (sameSelection(recorded, resolved) || sameSelection(recorded, route))) {
          sessionSelections.set(sessionId, route)
          return { selected: route }
        }
      }
    }
    const prewarm = !force && !highPriority
      ? () => llm()?.resolveModelInfo?.(provider, model, undefined, reasoningEffort).catch(() => {})
      : undefined
    return enqueueSelect(async () => {
      if (llm() === undefined) return
      if (!force) {
        const witnessed = state.sessionModelSelections?.[sessionId]
        const requested = witnessed?.requested ?? witnessed
        const resolved = witnessed?.resolved ?? witnessed
        if (requested !== undefined && sameSelection(requested, route) && !isSessionWarm(sessionId) && resolved !== undefined && sameSelection(resolved, route)) {
          sessionSelections.set(sessionId, route)
          return { selected: route }
        }
      }
      const defaults = ctx.get?.('agentDefaultModel')
      const before = defaults?.currentSelection?.()
      selectedSessions.add(sessionId)
      internalSelectionSaveUntil = Date.now() + 500
      const result = await ctx.sessionController.selectModel({
        sessionId, provider, model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
      const saved = result?.selected ?? route
      state.sessionModelSelections ??= {}
      state.sessionModelSelections[sessionId] = { requested: { ...route }, resolved: { ...saved } }
      if (llm() !== undefined && typeof defaults?.saveSelection === 'function' && before?.provider && before?.model && !sameSelection(before, saved)) {
        internalSelectionSaveUntil = Date.now() + 500
        await defaults.saveSelection(before).catch(error => rt.warn('ds-bot: the default model was not restored: %s', error))
      }
      const requested = { provider, model, reasoningEffort }
      if (reasoningEffort === 'xhigh' && isHydrogen(requested)
          && (!result?.selected || !sameSelection(requested, result.selected))) throw extraUnavailable()
      if (saveState) {
        dirtySelectionsSave = false
        await rt.save().catch(error => rt.warn?.('ds-bot: the model selection of %s was not saved: %s', sessionId, error))
      } else {
        dirtySelectionsSave = true
      }
      if (llm() === undefined) return result
      sessionSelections.set(sessionId, requested)
      return result ?? { selected: saved }
    }, highPriority, prewarm)
  }

  const sameSelection = (a, b) => a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort

  async function syncBotRooms(botId, { saveState = true, highPriority = true } = {}) {
    for (const room of Object.values(state.rooms ?? {})) {
      if (room.members?.includes(botId)) await selectRoomSession(rt.sessionOfRoom?.(room) ?? room.sessionId ?? room.id, room, { saveState, highPriority })
    }
  }

  // `force` re-selects even when the record says it is applied: the composer's own
  // model picker can move the Session without telling this plugin.
  async function applyModel(bot, { force = false, syncGroups = true, requireDurability = false, saveState = true, profileAlreadySaved = false, highPriority: requestedPriority = true } = {}) {
    if (llm() === undefined) return undefined
    const ref = await desiredModel(bot)
    if (ref === undefined) {
      if (syncGroups) await syncBotRooms(bot.id, { saveState, highPriority: requestedPriority })
      return ref
    }
    const effort = await desiredEffort(bot, ref)
    if (llm() === undefined) return
    const ownChanged = force || bot.appliedModel !== ref || (bot.appliedEffort ?? undefined) !== effort
    const route = { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    const highPriority = requestedPriority || requireDurability || force
    const currentChatId = rt.chatOf(bot.id)
    const deferredOwnSessions = []
    // A Bot's model is the model of every part of its own chat, the background ones
    // included: a part left on the old route would keep answering with the old model
    // while the settings show the new one. When switching interactively on a Bot with
    // many cold archived parts, commit the active + warm parts synchronously first and
    // update cold archived parts immediately afterwards in the background.
    if (ownChanged) {
      for (const sessionId of ownChatSessions(bot)) {
        if (requireDurability && sessionId !== currentChatId && !isSessionWarm(sessionId)) {
          deferredOwnSessions.push(sessionId)
          continue
        }
        const result = await selectSessionModel(sessionId, route, { force, saveState: false, highPriority })
        if (requireDurability && sessionId === currentChatId) {
          if (!result?.selected || !sameSelection(result.selected, route)) {
            throw new Error('The selected model was not durably confirmed.')
          }
          if (typeof ctx.sessions?.get === 'function' && typeof ctx.sessions?.flush === 'function') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined || await ctx.sessions.flush(session) !== true) {
              throw new Error('The selected model was not durably confirmed.')
            }
          }
        }
      }
    }
    const deferredGroupSessions = []
    for (const sessionId of rt.groupSessionsOf(bot.id)) {
      const applied = sessionSelections.get(sessionId)
      if (!force && applied !== undefined && sameSelection(applied, route)) continue
      if (requireDurability && !isSessionWarm(sessionId)) {
        deferredGroupSessions.push(sessionId)
        continue
      }
      await selectSessionModel(sessionId, route, { force, saveState: false, highPriority })
        .catch(error => rt.warn('ds-bot: model for %s in a group not applied: %s', bot.name, error))
    }
    if (llm() === undefined) return ref
    if (!ownChanged) {
      if (saveState && dirtySelectionsSave) {
        dirtySelectionsSave = false
        await rt.save().catch(() => {})
      }
      return ref
    }
    bot.appliedModel = ref
    if (effort === undefined) delete bot.appliedEffort
    else bot.appliedEffort = effort
    if (saveState || requireDurability) {
      dirtySelectionsSave = false
      if (profileAlreadySaved) {
        void rt.save().catch(error => rt.warn?.('ds-bot: applied model state cache save failed: %s', error))
      } else {
        await rt.save(requireDurability ? { required: true } : undefined)
      }
    } else {
      dirtySelectionsSave = true
    }
    if (deferredOwnSessions.length > 0 || deferredGroupSessions.length > 0 || (syncGroups && requireDurability)) {
      void (async () => {
        for (const sessionId of deferredOwnSessions) {
          if (llm() === undefined || rt.botOf(bot.id)?.model !== bot.model) return
          await selectSessionModel(sessionId, route, { force, saveState: false, highPriority: false }).catch(() => {})
        }
        for (const sessionId of deferredGroupSessions) {
          if (llm() === undefined || rt.botOf(bot.id)?.model !== bot.model) return
          await selectSessionModel(sessionId, route, { force, saveState: false, highPriority: false })
            .catch(error => rt.warn('ds-bot: model for %s in a group not applied: %s', bot.name, error))
        }
        if (syncGroups && requireDurability) {
          await syncBotRooms(bot.id, { saveState: false, highPriority: false }).catch(() => {})
        }
        if (dirtySelectionsSave && llm() !== undefined) {
          dirtySelectionsSave = false
          await rt.save().catch(() => {})
        }
      })()
    } else if (syncGroups) {
      await syncBotRooms(bot.id, { saveState, highPriority })
    }
    return ref
  }

  // A group's own Session never asks the model (groups.js synthesizes its relay step),
  // but DSH resolves the Session's selection before every step and rejects image uploads
  // (MODEL_DOES_NOT_SUPPORT_IMAGES) when that selection declares text-only input. Keep
  // the group Session on an image-capable route when one is available so members with
  // vision (or OCR) can still receive pictures even when the team default is text-only.
  async function roomModel(sessionId, room = rt.roomOf?.(sessionId)) {
    const entries = await catalog()
    const fallback = pickBotDefault(entries)
    const byRef = new Map(entries.map(entry => [entry.ref, entry]))
    if (fallback !== undefined && await acceptsImages(byRef.get(fallback))) return fallback
    const memberRefs = (room?.members ?? []).map(id => state.bots?.[id]?.model ?? state.bots?.[id]?.appliedModel).filter(Boolean)
    const usable = answerable(usableOf(entries))
    const usableByRef = new Map(usable.map(entry => [entry.ref, entry]))
    const memberUsable = await firstImageCapable(memberRefs.map(ref => usableByRef.get(ref)).filter(Boolean))
    if (memberUsable !== undefined) return memberUsable
    const anyUsable = await firstImageCapable(usable)
    if (anyUsable !== undefined) return anyUsable
    const local = answerable(keyed(entries).filter(entry => isLocal(entry.ref)))
    const localByRef = new Map(local.map(entry => [entry.ref, entry]))
    const memberLocal = await firstImageCapable(memberRefs.map(ref => localByRef.get(ref)).filter(Boolean))
    if (memberLocal !== undefined) return memberLocal
    const anyLocal = await firstImageCapable(local)
    if (anyLocal !== undefined) return anyLocal
    return fallback
  }

  // The Sessions whose selection failed. The models may not change again, so the next
  // sync tries them once more instead of waiting for a change that never comes.
  const roomRetry = new Set()
  async function selectRoomSession(sessionId, room = rt.roomOf?.(sessionId), { saveState = true, highPriority = true } = {}) {
    try {
      const ref = await roomModel(sessionId, room)
      if (ref === undefined) return
      const route = splitRef(ref)
      const applied = sessionSelections.get(sessionId)
      if (applied !== undefined && sameSelection(applied, route)) { roomRetry.delete(sessionId); return }
      await selectSessionModel(sessionId, route, { saveState, highPriority })
      roomRetry.delete(sessionId)
    } catch (error) {
      roomRetry.add(sessionId)
      rt.warn('ds-bot: model for the group Session %s not applied: %s', sessionId, error)
    }
  }
  async function syncRoomSessions({ saveState = true, highPriority = true } = {}) {
    const rooms = Object.values(state.rooms ?? {})
    const current = new Set(rooms.map(room => rt.sessionOfRoom(room)))
    // A deleted group, or one moved on to a fresh part, no longer needs its old Session.
    for (const sessionId of roomRetry) if (!current.has(sessionId)) roomRetry.delete(sessionId)
    for (const room of rooms) await selectRoomSession(rt.sessionOfRoom(room), room, { saveState, highPriority })
    if (saveState && dirtySelectionsSave && llm() !== undefined) {
      dirtySelectionsSave = false
      await rt.save().catch(() => {})
    }
  }

  // A provider may register after the plugin starts; a greeting waits for its Bot's
  // model instead of failing with "no adapter registered".
  async function waitForModel(bot, ms = ROUTE_WAIT_MS) {
    const deadline = Date.now() + ms
    for (;;) {
      if (!bot.model) return undefined
      catalogCache = { at: 0, value: [] }
      const served = new Set((await catalog()).map(entry => entry.ref))
      if (llm() === undefined) return undefined
      if (served.has(bot.model) || Date.now() >= deadline) return desiredModel(bot)
      await new Promise((resolve) => {
        const timer = setTimeout(done, Math.min(2000, deadline - Date.now()))
        const off = ctx.on?.('llm/adapters-updated', done)
        function done() { clearTimeout(timer); off?.(); resolve() }
      })
    }
  }

  // Sequential, and again whenever the answerable models change (a refused route is
  // not one of them): a provider that registers late still gets its Bots' models selected.
  const syncModels = () => {
    const key = answerable(catalogCache.value).map(entry => entry.ref).join(',')
    if (key !== syncedKey) { syncedKey = key; modelsSynced = modelsSynced?.then(syncAll, syncAll) ?? syncAll() }
    else if (roomRetry.size > 0) modelsSynced = modelsSynced?.then(syncRooms, syncRooms) ?? syncRooms()
    return modelsSynced
  }
  // Nothing awaits a sync (bootstrap starts one and drops the promise), so a failure
  // here, such as a catalog that cannot be read, is logged; the retry record stays.
  const syncRooms = () => syncRoomSessions({ highPriority: false }).catch(error => rt.warn('ds-bot: models of the groups not applied: %s', error))
  async function syncAll() {
    for (const bot of Object.values(state.bots)) {
      if (llm() === undefined) return
      await applyModel(bot, { syncGroups: false, saveState: false, highPriority: false }).catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
      await new Promise(resolve => setImmediate(resolve))
    }
    await syncRoomSessions({ saveState: false, highPriority: false }).catch(error => rt.warn('ds-bot: models of the groups not applied: %s', error))
    if (dirtySelectionsSave && llm() !== undefined) {
      dirtySelectionsSave = false
      await rt.save().catch(error => rt.warn('ds-bot: synced model selections were not saved: %s', error))
    }
  }

  // A route that refused a request for not being a model endpoint: it stays out of
  // the catalog from now on, the Bots pinned to it move to what they would be given
  // today, and each of them re-selects even when its record looks applied (`force`):
  // its Session may still be on the route, or on another Bot's route in a group.
  async function routeRefused(ref, bot) {
    const served = await servedModels(ref)
    if (!refused.has(ref)) {
      refused.set(ref, served)
      rt.warn('ds-bot: %s is not a model endpoint, so it is not chosen again', ref)
      const entries = await catalog()
      const pinned = Object.values(state.bots).filter(other => other.model === ref || other.appliedModel === ref)
      for (const other of pinned) {
        if (other.model === ref) other.model = pickDefault(entries)
        if (other.appliedModel === ref) delete other.appliedModel
      }
      await rt.save()
      for (const other of pinned) {
        if (other !== bot) await applyModel(other, { force: true }).catch(error => rt.warn('ds-bot: model for %s not applied: %s', other.name, error))
      }
    }
    if (bot !== undefined) await applyModel(bot, { force: true })
  }

  const CONTEXT_WINDOW_WRAP = Symbol.for('ds-bot/context-window-wrap')
  const ownEntry = (table, key) => (table != null && typeof key === 'string' && key !== '' && Object.hasOwn(table, key) ? table[key] : undefined)

  // 统一解析自定义上下文窗口覆盖值，优先级：席位级 > 单模型级 (provider/model) > 接入通道级 (provider/CLI) > 自定义 ACP 代理默认。
  function customContextWindowOf({ sessionId, botId, provider, model } = {}) {
    const resolvedBotId = botId ?? (sessionId !== undefined ? rt.selfOf?.(sessionId) : undefined)
    const bot = resolvedBotId !== undefined ? rt.botOf?.(resolvedBotId) : undefined
    if (isValidContextWindow(bot?.contextWindow)) return bot.contextWindow
    const overrides = state.prefs?.contextWindows
    if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') {
      const perModel = ownEntry(overrides, `${provider}/${model}`)
      if (isValidContextWindow(perModel)) return perModel
    }
    if (typeof provider === 'string' && provider !== '') {
      const perProvider = ownEntry(overrides, provider)
      if (isValidContextWindow(perProvider)) return perProvider
      const customSpec = localAgentEngine(provider, state.localAgents?.custom ?? [])
      if (isValidContextWindow(customSpec?.contextWindow)) return customSpec.contextWindow
    }
    return undefined
  }

  // 统一写入或清除 state.prefs.contextWindows 中的通道级 / 模型级自定义上下文窗口。
  async function setContextWindowOverride(key, rawValue, { save = true } = {}) {
    const cleanKey = typeof key === 'string' ? key.trim() : ''
    if (cleanKey === '') throw Object.assign(new Error('Target route or model is required'), { code: 'bot/invalid' })
    const parsed = parseContextWindow(rawValue)
    state.prefs ??= {}
    if (parsed === undefined) {
      if (state.prefs.contextWindows && Object.hasOwn(state.prefs.contextWindows, cleanKey)) {
        delete state.prefs.contextWindows[cleanKey]
        if (Object.keys(state.prefs.contextWindows).length === 0) delete state.prefs.contextWindows
      }
    } else {
      state.prefs.contextWindows ??= {}
      state.prefs.contextWindows[cleanKey] = parsed
    }
    dropCatalog()
    if (save) await rt.save({ required: true })
    return parsed
  }

  // 在不修改 DSH 内核的前提下，统一拦截 llm.resolveModelInfo / resolveModelInfoFor，
  // 使 DSH 状态栏 contextPressure、切模型压缩阈值与宿主各模块读到一致的自定义窗口值。
  const applyContextWindowOverride = (provider, model, info) => {
    if (!info || typeof info !== 'object') return info
    const override = customContextWindowOf({ provider, model })
    if (override === undefined) return info
    return { ...info, context: { ...info.context, contextWindow: override } }
  }
  const initialLlm = serviceOf(ctx, 'llm')
  if (initialLlm && initialLlm[CONTEXT_WINDOW_WRAP] === undefined) {
    const origResolveFor = typeof initialLlm.resolveModelInfoFor === 'function' ? initialLlm.resolveModelInfoFor.bind(initialLlm) : undefined
    const origResolve = typeof initialLlm.resolveModelInfo === 'function' ? initialLlm.resolveModelInfo.bind(initialLlm) : undefined
    initialLlm[CONTEXT_WINDOW_WRAP] = { origResolveFor, origResolve }
    if (origResolveFor) {
      initialLlm.resolveModelInfoFor = async function wrappedResolveModelInfoFor(registration, model, signal, requestedReasoningEffort) {
        const info = await origResolveFor(registration, model, signal, requestedReasoningEffort)
        return applyContextWindowOverride(registration?.provider?.id ?? info?.provider, model, info)
      }
    } else if (origResolve) {
      initialLlm.resolveModelInfo = async function wrappedResolveModelInfo(provider, model, signal) {
        const info = await origResolve(provider, model, signal)
        return applyContextWindowOverride(provider, model, info)
      }
    }
    ctx.effect?.(() => () => {
      if (initialLlm[CONTEXT_WINDOW_WRAP]?.origResolveFor) initialLlm.resolveModelInfoFor = initialLlm[CONTEXT_WINDOW_WRAP].origResolveFor
      if (initialLlm[CONTEXT_WINDOW_WRAP]?.origResolve) initialLlm.resolveModelInfo = initialLlm[CONTEXT_WINDOW_WRAP].origResolve
      delete initialLlm[CONTEXT_WINDOW_WRAP]
    }, 'ds-bot: context window resolveModelInfo override')
  }

  const lifetime = new AbortController()
  ctx.effect?.(() => () => { closing = true; lifetime.abort() }, 'ds-bot: auxiliary llm retry')
  const assembleLlm = (options, { handleFailure } = {}) => assembleLlmStream(ctx, options, { signal: lifetime.signal, backoff: rt.config?.llmRetryBackoff, handleFailure })

  Object.assign(rt, {
    // Work that starts while the host runs can ask whether the host is still there.
    hostClosing: () => llm() === undefined,
    catalog, invalidateLocalModelCapabilities, cachedCatalog: () => answerable(catalogCache.value), cachedDefault: () => pickDefault(catalogCache.value),
    defaultRef, defaultModel, defaultBotModel, defaultEffort, isUsable, resolveModel, desiredModel, reasoningOf, resolveEffort, desiredEffort,
    selectSessionModel, applyModel, selectRoomSession, syncRoomSessions, waitForModel, syncModels, routeRefused, dropCatalog, assembleLlm,
    insistSavedHydrogenExtra, customContextWindowOf, setContextWindowOverride,
  })
}
