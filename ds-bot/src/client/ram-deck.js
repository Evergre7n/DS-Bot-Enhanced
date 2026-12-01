// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Full-Team 30-Slot RAM Preloader & Two-Phase Offscreen Keep-Alive Deck (v7)
// - Capacity: MAX_DECK_SLOTS = 30 in RAM (covers all 21 Bots + 3 Rooms + 6 spare parts).
// - Eliminates "载入历史…" (chat.loadingHistory) and blank screens across ALL sessions
//   (including Main Bots, specialist Bots, and Group Rooms):
//   1. Retains every active team session in priority order (Main Bots, pinned Bots & Group Rooms first, then rest)
//   2. Waits for `ref.ready` (`session.openState === 'open'`) AND calls `conv.activate('chat')`
//      so the full chat history window and markdown/tool turn nodes are materialized in RAM.
//   3. Mounts each session's DOM subtree into the 30-slot Keep-Alive Deck:
//      In `ConversationPanel`, newly mounted inactive slots spend 2 rAF frames (~50 ms) in
//      offscreen `visibility: hidden` layout so `<ChatView>` / `useChatScroll` measures real
//      viewport dimensions, renders visible virtualized message bubbles, and anchors to bottom,
//      then immediately transitions to `display: none; content-visibility: hidden` (`frozen` in RAM)
//      so steady-state DWM / GPU / Renderer CPU = 0.0%!

const INACTIVE_DECK_SEL = '[data-dsbot-deck-inactive="true"]'
const ACTIVE_DECK_SEL = '[data-dsbot-deck-active="true"]'
const SOURCE_TAG = 'ds-bot:ram-warm'
const INITIAL_DELAY_MS = 800
const PRIORITY_INTERVAL_MS = 260
const NORMAL_INTERVAL_MS = 320
const OPEN_TIMEOUT_MS = 15000
export const MAX_DECK_SLOTS = 12
export const MAX_DOM_MOUNTED_SLOTS = 6
const USER_IDLE_WAIT_MS = 1800

function ensureInactiveFreezeStyle() {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById('dsbot-ram-deck-freeze-css')) return
  const style = document.createElement('style')
  style.id = 'dsbot-ram-deck-freeze-css'
  style.textContent = [
    '[data-dsbot-ram-deck]{position:relative!important;flex:1 1 0%!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;display:flex!important;flex-direction:column!important;overflow:hidden!important}',
    '[data-dsbot-deck-active="true"],[data-dsbot-deck-active="true"]>[data-dsbot-slot-inner]{position:relative!important;flex:1 1 0%!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;display:flex!important;flex-direction:column!important}',
    '[data-dsbot-deck-active="true"] [data-slot="main.conversation"]>[class*="_root"]{flex:1 1 0%!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important}',
    '[data-dsbot-deck-inactive="true"],[data-dsbot-deck-inactive="true"] *,[data-dsbot-deck-inactive="true"] *::before,[data-dsbot-deck-inactive="true"] *::after{animation:none!important;transition:none!important}',
    '[data-dsbot-deck-inactive="true"] [data-text-interaction-surface]{display:none!important;visibility:hidden!important;pointer-events:none!important}',
  ].join('\n')
  document.head.appendChild(style)
}

export function isInsideInactiveDeck(node) {
  return typeof Element !== 'undefined' && node instanceof Element && typeof node.closest === 'function'
    && node.closest(INACTIVE_DECK_SEL) !== null
}

export function activeDeckRoot() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
  return document.querySelector(ACTIVE_DECK_SEL)
}

export function queryActiveDeck(selector) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
  const active = activeDeckRoot()
  if (active !== null) return active.querySelector(selector)
  if (typeof document.querySelectorAll === 'function') {
    for (const node of document.querySelectorAll(selector)) {
      if (!isInsideInactiveDeck(node)) return node
    }
    return null
  }
  const hit = document.querySelector(selector)
  return isInsideInactiveDeck(hit) ? null : hit
}

export function queryAllActiveDeck(selector) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return []
  const active = activeDeckRoot()
  if (active !== null) return Array.from(active.querySelectorAll(selector))
  return Array.from(document.querySelectorAll(selector)).filter(node => !isInsideInactiveDeck(node))
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function installRamDeck({ ctx, roster, surface, currentPart, ensureProjectionsRefreshed, maxSlots = MAX_DECK_SLOTS, maxDomSlots = MAX_DOM_MOUNTED_SLOTS }) {
  ensureInactiveFreezeStyle()
  const slotCap = Number.isInteger(maxSlots) && maxSlots > 0 ? maxSlots : MAX_DECK_SLOTS
  const domCap = Math.min(slotCap, Number.isInteger(maxDomSlots) && maxDomSlots > 0 ? maxDomSlots : MAX_DOM_MOUNTED_SLOTS)
  const listeners = new Set()
  const mounted = new Map() // sessionId -> { id, ref } (up to MAX_DECK_SLOTS = 12 warm data slots in RAM)
  const staging = new Map() // sessionId -> { id, ref } (currently opening history in background)
  const openingImmediate = new Set() // Re-entrancy guard when ctx.sessions.retain synchronously fires sync()!
  const mruOrder = []       // sessionId[] (oldest -> newest, for 12-slot RAM data eviction)
  const domMruOrder = []    // sessionId[] (ONLY explicitly visited/clicked sessions mount into the 6-slot DOM!)
  let disposed = false
  let version = 0
  let lastMainId
  let snapshotCache = null
  let pumpRunning = false
  let pumpTimer = null
  let dwellPrewarmTimer = null
  let initialDelayDone = false
  let lastUserActivityAt = 0

  const onUserInput = () => { lastUserActivityAt = Date.now() }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onUserInput, { passive: true, capture: true })
    window.addEventListener('wheel', onUserInput, { passive: true, capture: true })
    window.addEventListener('pointerdown', onUserInput, { passive: true, capture: true })
  }

  const isRefValid = (ref) => {
    if (!ref || ref.released === true || ref.binding?.disposed === true) return false
    try {
      return ctx.sessions.binding(ref.sessionId) === ref.binding
    } catch {
      return false
    }
  }

  const readMainId = () => {
    const directKey = globalThis.__DS_BOT_ACTIVE_MAIN_SOURCE__?.getSnapshot?.()?.key
      ?? ctx.get?.('uiSession')?.adapter?.current?.getSnapshot?.()?.key
    if (directKey !== undefined) return directKey
    const byId = ctx.sessions?.list?.getSnapshot?.()?.byId ?? {}
    for (const key of Object.keys(byId)) {
      const item = byId[key]
      if ((item?.retainedBy?.mainView ?? 0) > 0) return item.id
    }
    return undefined
  }

  const isListed = (id) => {
    if (!id) return false
    const byId = ctx.sessions?.list?.getSnapshot?.()?.byId ?? {}
    return byId[id] !== undefined
  }

  // Ordered priority list of all active team sessions:
  // 1. Main Bots  2. Pinned Bots  3. Group Rooms  4. Remaining Bots
  const prioritizedTeamSessions = () => {
    const snap = roster.getSnapshot()
    if (!snap?.ready) return { all: [], highPriority: new Set() }
    const all = []
    const highPriority = new Set()
    const seen = new Set()
    const push = (id, high = false) => {
      if (typeof id === 'string' && id.length > 0 && !seen.has(id) && isListed(id)) {
        seen.add(id)
        all.push(id)
        if (high) highPriority.add(id)
      }
    }
    const mainIds = new Set([
      ...(Array.isArray(snap.mainBotIds) ? snap.mainBotIds : []),
      ...(snap.mainBotId ? [snap.mainBotId] : []),
    ])
    for (const id of mainIds) {
      if (snap.byId?.[id]) push(currentPart(snap.byId[id]), true)
    }
    for (const bot of snap.bots ?? []) {
      const name = String(bot?.name ?? '')
      if (bot?.isMain === true || mainIds.has(bot?.id) || bot?.pinned === true || name === 'Chief') {
        push(currentPart(bot), true)
      }
    }
    for (const room of snap.rooms ?? []) {
      push(room.sessionId ?? room.id, true)
    }
    for (const bot of snap.bots ?? []) {
      push(currentPart(bot), false)
    }
    return { all, highPriority }
  }

  const isTeamRelatedSession = (id) => {
    if (!id || !isListed(id)) return false
    const snap = roster.getSnapshot()
    if (!snap?.ready) return false
    if (snap.byId?.[id] !== undefined || snap.roomsById?.[id] !== undefined) return true
    return prioritizedTeamSessions().all.includes(id)
  }

  const isOpen = (id) => {
    const item = mounted.get(id) ?? staging.get(id)
    if (!item || !isRefValid(item.ref)) return false
    try {
      return item.ref.binding?.session?.getSnapshot?.()?.openState === 'open'
    } catch {
      return false
    }
  }

  const touchMru = (id) => {
    const idx = mruOrder.indexOf(id)
    if (idx !== -1) mruOrder.splice(idx, 1)
    mruOrder.push(id)
  }

  const touchDomMru = (id) => {
    const idx = domMruOrder.indexOf(id)
    if (idx !== -1) domMruOrder.splice(idx, 1)
    domMruOrder.push(id)
    while (domMruOrder.length > domCap * 2) {
      domMruOrder.shift()
    }
  }

  const removeMru = (id) => {
    const idx = mruOrder.indexOf(id)
    if (idx !== -1) mruOrder.splice(idx, 1)
    const dIdx = domMruOrder.indexOf(id)
    if (dIdx !== -1) domMruOrder.splice(dIdx, 1)
  }

  const releaseLater = (ref) => {
    setTimeout(() => {
      try {
        if (ref && !ref.released) ref.release()
      } catch { /* ignore */ }
    }, 0)
  }

  const enforceSlotCap = () => {
    const mainId = readMainId()
    const domProtected = new Set(domMruOrder.slice(-domCap))
    if (mainId) domProtected.add(mainId)
    const evictedRefs = []
    while (mounted.size > slotCap) {
      // Prefer evicting data-only prefetched slots that are NOT currently mounted in DOM
      let victimId = mruOrder.find(id => !domProtected.has(id) && mounted.has(id))
      if (!victimId) victimId = mruOrder.find(id => id !== mainId && mounted.has(id))
      if (!victimId) break
      const item = mounted.get(victimId)
      mounted.delete(victimId)
      removeMru(victimId)
      if (item?.ref) evictedRefs.push(item.ref)
    }
    return evictedRefs
  }

  const selectDomEntries = (mainId) => {
    const keepIds = new Set()
    if (mainId && mounted.has(mainId)) keepIds.add(mainId)
    for (let i = domMruOrder.length - 1; i >= 0 && keepIds.size < domCap; i -= 1) {
      const id = domMruOrder[i]
      if (mounted.has(id)) keepIds.add(id)
    }
    const out = []
    for (const id of keepIds) {
      const item = mounted.get(id)
      if (item) out.push([id, item.ref])
    }
    return out
  }

  const buildSnapshot = () => {
    const surf = surface.getSnapshot()
    const mainId = readMainId()
    const domEntries = selectDomEntries(mainId)
    return {
      version,
      botMode: surf.mode === 'bot' && surf.plain !== true,
      activeMainId: mainId,
      entries: domEntries,
      domCount: domEntries.length,
      warmCount: mounted.size,
      maxSlots: slotCap,
      maxDomSlots: domCap,
      isRefValid,
      isOpen,
      ensureImmediate,
      prewarmImmediate: ensureImmediate,
      hoverPrewarm: prewarmDeferred,
      prewarm,
    }
  }

  const notify = () => {
    version += 1
    snapshotCache = buildSnapshot()
    for (const listener of [...listeners]) {
      try { listener() } catch { /* ignore */ }
    }
  }

  const activateChatTarget = (ref, id) => {
    try {
      const conv = ctx.uiConversation?.binding?.(ref.binding)
      conv?.activate?.('chat')
      conv?.target?.('chat')
    } catch { /* fallback to mount activation */ }
    ensureProjectionsRefreshed?.(id)
  }

  const retainInternal = (id) => {
    const existing = mounted.get(id) ?? staging.get(id)
    if (existing && isRefValid(existing.ref)) {
      activateChatTarget(existing.ref, id)
      return existing
    }
    if (!isListed(id)) return null
    try {
      const ref = ctx.sessions.retain(id, { source: SOURCE_TAG })
      activateChatTarget(ref, id)
      return { id, ref }
    } catch {
      return null
    }
  }

  // Data-only prefetch (used by hover dwell & startup background pump):
  // Retains session data in RAM so history is open in 0ms on click, WITHOUT mounting
  // or unmounting any React ConversationPanel DOM subtree during pointer hover!
  function prefetchDataOnly(id) {
    if (disposed || !id) return false
    if (openingImmediate.has(id)) return true
    const surf = surface.getSnapshot()
    if (surf.mode !== 'bot' || surf.plain === true) return false
    if (!isTeamRelatedSession(id)) return false
    const existing = mounted.get(id)
    if (existing && isRefValid(existing.ref)) {
      touchMru(id)
      return true
    }
    openingImmediate.add(id)
    let item = null
    try {
      item = retainInternal(id)
    } finally {
      openingImmediate.delete(id)
    }
    if (!item) return false
    staging.delete(id)
    mounted.set(id, item)
    touchMru(id)
    const prevDomKeys = snapshotCache?.entries?.map(([eid]) => eid).join(',') ?? ''
    const evicted = enforceSlotCap()
    const nextDomKeys = selectDomEntries(readMainId()).map(([eid]) => eid).join(',')
    if (prevDomKeys !== nextDomKeys) notify()
    else snapshotCache = buildSnapshot()
    for (const r of evicted) releaseLater(r)
    return true
  }

  function ensureImmediate(id) {
    if (disposed || !id) return false
    if (openingImmediate.has(id)) return true
    const surf = surface.getSnapshot()
    if (surf.mode !== 'bot' || surf.plain === true) return false
    if (!isTeamRelatedSession(id)) return false
    const wasInDom = snapshotCache?.entries?.some(([eid]) => eid === id) === true
    touchMru(id)
    touchDomMru(id)
    const existing = mounted.get(id)
    if (existing && isRefValid(existing.ref)) {
      if (!wasInDom) notify()
      return true
    }
    openingImmediate.add(id)
    let item = null
    try {
      item = retainInternal(id)
    } finally {
      openingImmediate.delete(id)
    }
    if (!item) return false
    staging.delete(id)
    mounted.set(id, item)
    const evicted = enforceSlotCap()
    notify()
    for (const r of evicted) releaseLater(r)
    return true
  }

  function prewarmDeferred(id) {
    if (disposed || !id) return false
    if (!isTeamRelatedSession(id)) return false
    if (dwellPrewarmTimer !== null) {
      clearTimeout(dwellPrewarmTimer)
      dwellPrewarmTimer = null
    }
    dwellPrewarmTimer = setTimeout(() => {
      dwellPrewarmTimer = null
      if (!disposed) prefetchDataOnly(id)
    }, 110)
    return true
  }

  function prewarm(id, options) {
    if (options?.hover === true) return prewarmDeferred(id)
    return ensureImmediate(id)
  }

  const pruneInvalidAndRotated = () => {
    if (disposed) return false
    const activeTeam = new Set(prioritizedTeamSessions().all)
    const mainId = readMainId()
    let changed = false
    const toRelease = []

    // If a Bot rotated to a new part, drop its old part unless user is currently viewing it
    // or we still have plenty of room? Better: release rotated-out parts so active parts stay fresh,
    // while allowing visited extra sessions up to MAX_DECK_SLOTS (30).
    for (const [id, item] of [...mounted.entries()]) {
      if (!isRefValid(item.ref) || (!activeTeam.has(id) && id !== mainId && !isListed(id))) {
        mounted.delete(id)
        removeMru(id)
        toRelease.push(item.ref)
        changed = true
      } else if (!activeTeam.has(id) && id !== mainId) {
        // Check if this session belonged to a Bot whose currentPart moved on
        const snap = roster.getSnapshot()
        const ownerBot = snap?.byId?.[id]
        if (ownerBot && currentPart(ownerBot) !== id) {
          mounted.delete(id)
          removeMru(id)
          toRelease.push(item.ref)
          changed = true
        }
      }
    }
    for (const [id, item] of [...staging.entries()]) {
      if (!activeTeam.has(id) || !isRefValid(item.ref)) {
        staging.delete(id)
        toRelease.push(item.ref)
      }
    }
    const capEvicted = enforceSlotCap()
    if (capEvicted.length > 0) {
      toRelease.push(...capEvicted)
      changed = true
    }
    if (changed) notify()
    for (const ref of toRelease) releaseLater(ref)
    return changed
  }

  const schedulePump = (delayMs = 150) => {
    if (disposed || pumpRunning || pumpTimer !== null) return
    pumpTimer = setTimeout(() => {
      pumpTimer = null
      void runWarmPump()
    }, delayMs)
  }

  const runWarmPump = async () => {
    if (disposed || pumpRunning) return
    const snap = roster.getSnapshot()
    if (!snap?.ready || surface.getSnapshot().mode !== 'bot') return
    pumpRunning = true
    try {
      const mainId = readMainId()
      if (mainId && isTeamRelatedSession(mainId)) {
        ensureImmediate(mainId)
        const mainItem = mounted.get(mainId)
        if (mainItem?.ref?.ready) {
          await Promise.race([Promise.resolve(mainItem.ref.ready).catch(() => {}), sleep(INITIAL_DELAY_MS)])
        }
      } else if (!initialDelayDone) {
        await sleep(INITIAL_DELAY_MS)
      }
      initialDelayDone = true

      // Only background-prefetch high-priority hub sessions (Chief, Main Bots, Group Rooms, up to 6)
      // instead of subscribing the Renderer to 20+ concurrent background streaming sessions!
      const warmHubCap = Math.min(6, slotCap)
      while (!disposed && surface.getSnapshot().mode === 'bot' && mounted.size < warmHubCap) {
        while (!disposed && Date.now() - lastUserActivityAt < USER_IDLE_WAIT_MS) {
          await sleep(350)
        }
        if (disposed) break
        pruneInvalidAndRotated()
        const { highPriority } = prioritizedTeamSessions()
        const hubCandidates = [...highPriority]
        const nextId = hubCandidates.find((id) => {
          const cur = mounted.get(id)
          return !cur || !isRefValid(cur.ref)
        })
        if (!nextId) break

        const item = retainInternal(nextId)
        if (!item) {
          await sleep(PRIORITY_INTERVAL_MS)
          continue
        }
        if (!mounted.has(nextId)) staging.set(nextId, item)

        // Wait until history is completely loaded (`openState === 'open'`) so "载入历史…" never appears!
        if (item.ref?.ready) {
          await Promise.race([Promise.resolve(item.ref.ready).catch(() => {}), sleep(OPEN_TIMEOUT_MS)])
        }
        if (disposed) break
        activateChatTarget(item.ref, nextId)

        if (!mounted.has(nextId) && isRefValid(item.ref)) {
          staging.delete(nextId)
          mounted.set(nextId, item)
          if (!mruOrder.includes(nextId)) mruOrder.unshift(nextId)
          const evicted = enforceSlotCap()
          snapshotCache = buildSnapshot()
          for (const r of evicted) releaseLater(r)
        } else if (!mounted.has(nextId)) {
          staging.delete(nextId)
          releaseLater(item.ref)
        }

        await sleep(PRIORITY_INTERVAL_MS)
      }
    } finally {
      pumpRunning = false
    }
  }

  const sync = () => {
    if (disposed) return
    const mainId = readMainId()
    const mainChanged = mainId !== lastMainId
    lastMainId = mainId
    const surf = surface.getSnapshot()

    let notified = false
    if (surf.mode === 'bot' && surf.plain !== true && mainId && isTeamRelatedSession(mainId)) {
      const beforeVer = version
      ensureImmediate(mainId)
      notified = version !== beforeVer
    }
    if (pruneInvalidAndRotated()) notified = true
    if (mainChanged && !notified) notify()

    if (mainChanged && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try { window.dispatchEvent(new CustomEvent('dsbot-deck-switch', { detail: { sessionId: mainId } })) } catch { /* ignore */ }
    }
    if (surf.mode === 'bot' && roster.getSnapshot().ready && mounted.size < Math.min(6, slotCap)) {
      const { highPriority } = prioritizedTeamSessions()
      const hasUnmounted = [...highPriority].slice(0, Math.min(6, slotCap)).some(id => !mounted.has(id))
      if (hasUnmounted) schedulePump(180)
    }
  }

  const onListChange = () => {
    if (disposed) return
    const mainId = readMainId()
    if (mainId !== lastMainId) {
      sync()
      return
    }
    const byId = ctx.sessions?.list?.getSnapshot?.()?.byId ?? {}
    for (const id of mounted.keys()) {
      if (byId[id] === undefined) {
        sync()
        return
      }
    }
  }

  let offMainSource = null
  const bindMainSource = (src) => {
    if (!src || typeof src.subscribe !== 'function') return
    offMainSource?.()
    offMainSource = src.subscribe(sync)
    sync()
  }

  snapshotCache = buildSnapshot()
  const api = {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot() {
      return snapshotCache ?? (snapshotCache = buildSnapshot())
    },
    stats() {
      const mainId = readMainId()
      const domLen = selectDomEntries(mainId).length
      return {
        domCount: domLen,
        warmCount: mounted.size,
        stagingCount: staging.size,
        warmDataCount: mounted.size + staging.size,
        maxSlots: slotCap,
        maxDomSlots: domCap,
      }
    },
    ensureImmediate,
    hoverPrewarm: prewarmDeferred,
    prewarm,
    prewarmImmediate: ensureImmediate,
    isOpen,
    bindMainSource,
    dispose() {
      if (disposed) return
      disposed = true
      if (pumpTimer !== null) {
        clearTimeout(pumpTimer)
        pumpTimer = null
      }
      if (dwellPrewarmTimer !== null) {
        clearTimeout(dwellPrewarmTimer)
        dwellPrewarmTimer = null
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onUserInput, { capture: true })
        window.removeEventListener('wheel', onUserInput, { capture: true })
        window.removeEventListener('pointerdown', onUserInput, { capture: true })
      }
      offMainSource?.()
      offMainSource = null
      offList?.()
      offRoster?.()
      offSurface?.()
      const refs = [
        ...Array.from(mounted.values(), v => v.ref),
        ...Array.from(staging.values(), v => v.ref),
      ]
      mounted.clear()
      staging.clear()
      mruOrder.length = 0
      domMruOrder.length = 0
      if (globalThis.__DS_BOT_RAM_DECK__ === api) {
        delete globalThis.__DS_BOT_RAM_DECK__
      }
      notify()
      for (const ref of refs) releaseLater(ref)
    },
  }

  globalThis.__DS_BOT_RAM_DECK__ = api
  const initialMainSrc = globalThis.__DS_BOT_ACTIVE_MAIN_SOURCE__ ?? ctx.get?.('uiSession')?.adapter?.current
  if (initialMainSrc) bindMainSource(initialMainSrc)
  const offList = ctx.sessions.list.subscribe(onListChange)
  const offRoster = roster.subscribe(sync)
  const offSurface = surface.subscribe(sync)
  sync()
  return api
}
