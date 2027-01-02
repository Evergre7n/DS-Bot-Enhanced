// 历史归档旧段与长闲冷席安全冷卸载器：
// 捕获 dsh-agent-loop create/resume 返回的单 Agent 原子 dispose 句柄，
// 在确认空闲、落盘无竞态且无在途/排队/CLI/主席/前台交互依赖后，释放其内存态 Session 事件数组回 V8 GC；
// 后续任何消息、定时或看板唤醒到达时，resolveAgent 透明按需从磁盘 .jsonl.zstd 重新水合。

const ARCHIVED_IDLE_MS = 5 * 60_000
const ACTIVE_COLD_IDLE_MS = 45 * 60_000
const INTERACTIVE_QUIET_MS = 30_000
const MAX_ARCHIVED_EVICT_PER_SWEEP = 8
const MAX_ACTIVE_EVICT_PER_SWEEP = 4
const WRAPPED_MARK = Symbol.for('ds-bot.agent-evict-wrapped.v1')

function unwrapCordisTarget(service) {
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) return service
  // Cordis Service 代理把真实目标挂在内置 original symbol 上，兼容无代理的纯对象/测试替身。
  for (const sym of Object.getOwnPropertySymbols(service)) {
    if (sym.description === 'cordis.original' || sym.description === 'original') {
      const inner = service[sym]
      if (inner && typeof inner === 'object') return inner
    }
  }
  return service
}

function isAgentIdleAndEmpty(agent) {
  if (!agent) return false
  if (agent.status !== 'idle') return false
  const inbox = agent.inbox
  if (inbox) {
    if (inbox.hasPending === true) return false
    if (Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0) return false
    if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.length > 0) return false
  }
  return true
}

export function installAgentEvict(rt) {
  const { ctx } = rt
  if (!ctx?.on || !ctx?.effect) return { evictIdleAgents: async () => ({ archived: 0, activeCold: 0, skipped: 0 }) }

  /** @type {Map<string, { agent: any, dispose: () => Promise<void>, loadedAt: number }>} */
  const handles = new Map()
  /** @type {Map<string, number>} */
  const lastActiveAt = new Map()
  const evicting = new Set()
  let stopped = false

  const touch = (sessionId, at = Date.now()) => {
    if (typeof sessionId === 'string' && sessionId !== '') lastActiveAt.set(sessionId, at)
  }

  const recordHandle = (result, now = Date.now()) => {
    const agent = result?.agent
    const dispose = result?.dispose
    const id = agent?.id ?? agent?.session?.id
    if (typeof id === 'string' && id !== '' && typeof dispose === 'function') {
      handles.set(id, { agent, dispose, loadedAt: now })
      if (!lastActiveAt.has(id)) lastActiveAt.set(id, now)
    }
    return result
  }

  // 监听会话活动与生命周期释放，精确追踪空闲时长并在销毁时清表防泄漏。
  ctx.on('agent/status', ({ agent }) => {
    const id = agent?.id ?? agent?.session?.id
    if (id) touch(id)
  })
  ctx.on('session/event', (session) => {
    const id = session?.id
    if (id) touch(id)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const id = agent?.id ?? agent?.session?.id
    if (!id) return
    if (handles.get(id)?.agent === agent) handles.delete(id)
    lastActiveAt.delete(id)
    evicting.delete(id)
  })

  // 拦截 ctx.agents.create / resume，捕获单 Agent 原子 dispose 句柄（零侵入 DSH 源码）。
  const attachAgentsInterceptor = () => {
    const agents = ctx.get?.('agents') ?? ctx.agents
    if (!agents) return () => {}
    const target = unwrapCordisTarget(agents)
    if (!target || target[WRAPPED_MARK]) return () => {}
    const origCreate = typeof target.create === 'function' ? target.create : undefined
    const origResume = typeof target.resume === 'function' ? target.resume : undefined
    if (!origCreate && !origResume) return () => {}

    const restores = []
    if (origCreate) {
      const hasOwn = Object.prototype.hasOwnProperty.call(target, 'create')
      target.create = function wrappedCreate(...args) {
        const out = origCreate.apply(this, args)
        return out && typeof out.then === 'function' ? out.then(res => recordHandle(res)) : recordHandle(out)
      }
      restores.push(() => {
        if (hasOwn) target.create = origCreate
        else delete target.create
      })
    }
    if (origResume) {
      const hasOwn = Object.prototype.hasOwnProperty.call(target, 'resume')
      target.resume = function wrappedResume(...args) {
        const out = origResume.apply(this, args)
        return out && typeof out.then === 'function' ? out.then(res => recordHandle(res)) : recordHandle(out)
      }
      restores.push(() => {
        if (hasOwn) target.resume = origResume
        else delete target.resume
      })
    }
    target[WRAPPED_MARK] = true
    return () => {
      for (const restore of restores) restore()
      delete target[WRAPPED_MARK]
    }
  }

  let detachInterceptor = attachAgentsInterceptor()
  ctx.effect(() => () => {
    stopped = true
    detachInterceptor?.()
    detachInterceptor = undefined
    handles.clear()
    lastActiveAt.clear()
    evicting.clear()
  }, 'ds-bot: agent-evict')

  const isArchivedSegment = (id) => (
    !rt.isBotSession?.(id)
    && Boolean(rt.pastOwners?.has?.(id))
    && !rt.taskOwners?.has?.(id)
  )

  const isProtected = (id, agent, { allowSelfEvicting = false } = {}) => {
    if (stopped || rt.readOnly?.() !== undefined) return true
    if (!allowSelfEvicting && evicting.has(id)) return true
    const agents = ctx.get?.('agents') ?? ctx.agents
    if (!agents || agents.get?.(id) !== agent) return true
    if (!isAgentIdleAndEmpty(agent)) return true
    if (rt.resume?.pending?.(id) === true) return true
    if (rt.hasActiveLocalAgent?.(id) === true) return true
    const state = rt.state
    if (state?.questions?.[id] !== undefined) return true
    if (state?.switching?.[id] !== undefined) return true
    if (state?.views?.[id] !== undefined) return true
    // 主 Bot（如 Chief）永不冷卸载，保障用户切主会话零等待秒开。
    const ownerBotId = rt.selfOf?.(id)
    if (ownerBotId !== undefined && rt.isMain?.(ownerBotId) === true) return true
    return false
  }

  async function evictIdleAgents(now = Date.now()) {
    if (stopped || process.env.DSBOT_DISABLE_AGENT_EVICT === '1' || rt.readOnly?.() !== undefined) {
      return { archived: 0, activeCold: 0, skipped: 0 }
    }
    // 若安装时 ctx.agents 尚未就绪，首次巡检时延迟挂载拦截器。
    if (handles.size === 0) {
      const reattach = attachAgentsInterceptor()
      if (reattach !== undefined) {
        const prev = detachInterceptor
        detachInterceptor = () => { reattach(); prev?.() }
      }
    }
    if (now - (rt.lastInteractiveClientAt ?? 0) < INTERACTIVE_QUIET_MS) {
      return { archived: 0, activeCold: 0, skipped: handles.size }
    }

    const archivedIdleMs = Number(rt.config?.agentEvictArchivedMs) > 0
      ? Number(rt.config.agentEvictArchivedMs)
      : ARCHIVED_IDLE_MS
    const envColdMs = Number(process.env.DSBOT_AGENT_EVICT_COLD_MS)
    const activeColdMs = Number(rt.config?.agentEvictColdMs) > 0
      ? Number(rt.config.agentEvictColdMs)
      : (Number.isFinite(envColdMs) && envColdMs >= 60_000 ? envColdMs : ACTIVE_COLD_IDLE_MS)

    const archivedCandidates = []
    const activeCandidates = []
    let skipped = 0

    for (const [id, entry] of handles) {
      const idleSince = lastActiveAt.get(id) ?? entry.loadedAt
      const idleMs = now - idleSince
      if (isProtected(id, entry.agent)) {
        skipped += 1
        continue
      }
      if (isArchivedSegment(id)) {
        if (idleMs >= archivedIdleMs) archivedCandidates.push({ id, entry, idleMs })
        else skipped += 1
      } else if (idleMs >= activeColdMs) {
        activeCandidates.push({ id, entry, idleMs })
      } else {
        skipped += 1
      }
    }

    // 优先驱逐空闲最久的会话，单轮控量防集中 GC 抖动。
    archivedCandidates.sort((a, b) => b.idleMs - a.idleMs)
    activeCandidates.sort((a, b) => b.idleMs - a.idleMs)
    const chosen = [
      ...archivedCandidates.slice(0, MAX_ARCHIVED_EVICT_PER_SWEEP).map(item => ({ ...item, kind: 'archived' })),
      ...activeCandidates.slice(0, MAX_ACTIVE_EVICT_PER_SWEEP).map(item => ({ ...item, kind: 'activeCold' })),
    ]

    let archived = 0
    let activeCold = 0
    const sessions = ctx.get?.('sessions') ?? ctx.sessions

    for (const item of chosen) {
      const { id, entry, kind } = item
      if (isProtected(id, entry.agent)) {
        skipped += 1
        continue
      }
      evicting.add(id)
      try {
        const seqBefore = entry.agent.session?.seq
        if (typeof sessions?.flush === 'function' && entry.agent.session) {
          try {
            await sessions.flush(entry.agent.session)
          } catch (flushError) {
            rt.warn?.('ds-bot: idle agent flush failed before cold eviction for %s: %s', id, flushError?.message ?? flushError)
            skipped += 1
            continue
          }
        }
        // flush 期间若有任何新事件写入或状态变化，立即放弃本次冷卸载，零竞态丢消息。
        if (entry.agent.session?.seq !== seqBefore || isProtected(id, entry.agent, { allowSelfEvicting: true })) {
          skipped += 1
          continue
        }
        await entry.dispose()
        if (handles.get(id) === entry) handles.delete(id)
        lastActiveAt.delete(id)
        if (kind === 'archived') archived += 1
        else activeCold += 1
      } catch (error) {
        rt.warn?.('ds-bot: idle agent cold eviction skipped for %s: %s', id, error?.message ?? error)
        skipped += 1
      } finally {
        evicting.delete(id)
      }
    }

    if (archived > 0 || activeCold > 0) {
      rt.ctx?.logger?.info?.('ds-bot: cold-evicted idle agents (archived=%d, activeCold=%d, remainingTracked=%d)', archived, activeCold, handles.size)
    }
    return { archived, activeCold, skipped }
  }

  rt.evictIdleAgents = evictIdleAgents
  rt._agentEvictTrack = (agent, dispose, loadedAt) => recordHandle({ agent, dispose }, loadedAt)
  return { evictIdleAgents, handles, lastActiveAt }
}
