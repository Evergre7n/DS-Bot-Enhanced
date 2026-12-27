// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Keep recently visited sessions. Only a click or sustained hover loads another history.

const INACTIVE_DECK_SEL = '[data-dsbot-deck-inactive="true"]'
const ACTIVE_DECK_SEL = '[data-dsbot-deck-active="true"]'
const SOURCE_TAG = 'ds-bot:ram-warm'
export const MAX_DECK_SLOTS = 6
export const MAX_DOM_MOUNTED_SLOTS = 4
function ensureInactiveFreezeStyle() {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById('dsbot-ram-deck-freeze-css')) return
  const style = document.createElement('style')
  style.id = 'dsbot-ram-deck-freeze-css'
  style.textContent = [
    '[data-dsbot-ram-deck]{position:relative!important;flex:1 1 0%!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;display:flex!important;flex-direction:column!important;overflow:hidden!important}',
    '[data-dsbot-deck-active="true"],[data-dsbot-deck-active="true"]>[data-dsbot-slot-inner]{position:relative!important;flex:1 1 0%!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;display:flex!important;flex-direction:column!important}',
    '[data-dsbot-deck-active="true"] [data-slot="main.conversation"]>[class*="_root"]{flex:1 1 0%!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important}',
    // 槽位按容器定宽高，切换时不从整段历史反推尺寸。保留弹出菜单的定位和绘制范围。
    '[data-dsbot-ram-deck]>[data-dsbot-deck-slot][data-dsbot-deck-active="true"]{contain:size style!important}',
    // 只保留已冻结槽位的布局树。预热仍按原流程量高，当前会话不做绘制裁剪。
    // 不支持跳过子树绘制的浏览器仍走内联隐藏规则。
    '@supports (content-visibility:hidden){[data-dsbot-deck-inactive="true"][aria-hidden="true"][inert][style*="content-visibility: hidden"]{position:absolute!important;inset:0!important;display:flex!important;flex-direction:column!important;pointer-events:none!important;opacity:0!important;z-index:-1!important;flex:1 1 0%!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;contain:size style!important;content-visibility:hidden!important}}',
    '@supports not (content-visibility:hidden){[data-dsbot-deck-inactive="true"] *{animation:none!important;transition:none!important}}',
    '[data-dsbot-deck-inactive="true"] [data-text-interaction-surface]{display:none!important;visibility:hidden!important;pointer-events:none!important}',
  ].join('\n')
  document.head.appendChild(style)
}

export function isInsideInactiveDeck(node) {
  return typeof Element !== 'undefined' && node instanceof Element && typeof node.closest === 'function'
    && node.closest(INACTIVE_DECK_SEL) !== null
}

// 只在入口切换时关闭旧窗口的浮层。布局复核与延迟事件不能误关新会话刚打开的菜单。
export function onDeckDeparture(close, events = globalThis.window) {
  if (!events?.addEventListener) return undefined
  const moved = event => { if (event.detail?.phase === 'sync') close() }
  events.addEventListener('dsbot-deck-switch', moved)
  return () => events.removeEventListener('dsbot-deck-switch', moved)
}

// 回复动作可能在切换会话后才提交，避免强制激活已冻结的输入框。
export function whenDeckActive(node, action, events = window) {
  if (!node) return
  let finished = false
  const cancel = () => {
    finished = true
    events.removeEventListener('dsbot-deck-switch', run)
  }
  const run = () => {
    if (finished || !node.isConnected) return cancel()
    if (node.closest(INACTIVE_DECK_SEL)) return
    cancel()
    action()
  }
  if (node.closest(INACTIVE_DECK_SEL)) events.addEventListener('dsbot-deck-switch', run)
  else run()
  return cancel
}

export function activeDeckRoot() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
  return document.querySelector(ACTIVE_DECK_SEL)
}

export function queryActiveDeck(selector, active = activeDeckRoot()) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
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

export function queryAllActiveDeck(selector, active = activeDeckRoot()) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return []
  if (active !== null) return Array.from(active.querySelectorAll(selector))
  return Array.from(document.querySelectorAll(selector)).filter(node => !isInsideInactiveDeck(node))
}

export function installRamDeck({ ctx, roster, surface, currentPart, ensureProjectionsRefreshed, maxSlots = MAX_DECK_SLOTS, maxDomSlots = MAX_DOM_MOUNTED_SLOTS }) {
  ensureInactiveFreezeStyle()
  const slotCap = Number.isInteger(maxSlots) && maxSlots > 0 ? maxSlots : MAX_DECK_SLOTS
  const domCap = Math.min(slotCap, Number.isInteger(maxDomSlots) && maxDomSlots > 0 ? maxDomSlots : MAX_DOM_MOUNTED_SLOTS)
  const listeners = new Set()
  const mounted = new Map() // sessionId -> { id, ref }
  const staging = new Map() // sessionId -> { id, ref } (currently opening history in background)
  const openingImmediate = new Set() // Re-entrancy guard when ctx.sessions.retain synchronously fires sync()!
  const mruOrder = []       // sessionId[] (oldest -> newest)
  const domMruOrder = []    // 仅明确访问过的会话才挂载页面。
  let disposed = false
  let version = 0
  let lastMainId
  let snapshotCache = null
  let dwellPrewarmTimer = null
  let hovered
  let switchVersion = 0
  function cancelHover(id) {
    if (dwellPrewarmTimer === null || (id !== undefined && id !== hovered)) return
    clearTimeout(dwellPrewarmTimer)
    dwellPrewarmTimer = null
    hovered = undefined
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

  const teamSessionIds = (snap) => {
    const ids = new Set()
    if (!snap?.ready) return ids
    for (const bot of snap.bots ?? []) ids.add(currentPart(bot))
    for (const room of snap.rooms ?? []) ids.add(room.sessionId ?? room.id)
    for (const id of snap.mainBotIds ?? []) {
      if (snap.byId?.[id]) ids.add(currentPart(snap.byId[id]))
    }
    if (snap.byId?.[snap.mainBotId]) ids.add(currentPart(snap.byId[snap.mainBotId]))
    return ids
  }

  const isTeamRelatedSession = (id) => {
    if (!id || !isListed(id)) return false
    const snap = roster.getSnapshot()
    if (!snap?.ready) return false
    if (snap.byId?.[id] !== undefined || snap.roomsById?.[id] !== undefined) return true
    return teamSessionIds(snap).has(id)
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
    const item = mounted.get(id)
    if (item) item.lastVisit = Date.now()
    const idx = mruOrder.indexOf(id)
    if (idx !== -1) mruOrder.splice(idx, 1)
    mruOrder.push(id)
  }

  const touchDomMru = (id) => {
    const idx = domMruOrder.indexOf(id)
    if (idx !== -1) domMruOrder.splice(idx, 1)
    domMruOrder.push(id)
    while (domMruOrder.length > domCap) {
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

  // 释放的是浏览器自己的 retain，不停止会话、不写历史、不碰其他窗口。
  // 监听器只留在本次挂载周期内。隐藏后异步补发的 scroll 不覆盖阅读位置。
  const rememberPosition = ({ target }) => {
    if (!target?.hasAttribute?.('data-conversation-scroll')) return
    const id = target.closest?.(ACTIVE_DECK_SEL)?.getAttribute?.('data-dsbot-deck-slot')
    const item = id && mounted.get(id)
    if (item && target.clientHeight > 0) {
      item.atEnd = target.scrollHeight - target.scrollTop - target.clientHeight <= 48
    }
  }
  const keepInput = (id, busy) => {
    const item = mounted.get(id)
    if (item) item.inputBusy = Boolean(busy)
  }
  const doc = globalThis.document
  doc?.addEventListener?.('scroll', rememberPosition, { capture:true, passive:true })
  let idleTimer
  function startIdleTimer() {
    if (disposed || idleTimer !== undefined || mounted.size === 0) return
    if (mounted.size === 1 && mounted.has(readMainId())) return
    idleTimer = setTimeout(releaseIdle, 60_000)
    idleTimer?.unref?.()
  }
  function releaseIdle() {
    idleTimer = undefined
    if (disposed) return
    const now = Date.now()
    const mainId = readMainId()
    const visible = new Set((snapshotCache?.entries ?? []).map(([id]) => id))
    const release = []
    for (const [id, item] of mounted) {
      if (id === mainId || id === hovered || item.inputBusy) continue
      const hasPage = visible.has(id)
      if (now - item.lastVisit < (hasPage ? 10 : 2) * 60_000) continue
      if (hasPage && !item.atEnd) continue
      const state = item.ref.binding?.session?.getSnapshot?.()
      if (!state || state.loadingOlder || state.pendingSubmissions?.length || state.awaitingFirstTurn || state.promptError) continue
      if (ctx.sessions.list.getSnapshot()?.byId?.[id]?.retainedBy?.mainView > 0) continue
      mounted.delete(id)
      removeMru(id)
      release.push(item.ref)
    }
    if (release.length) notify()
    for (const ref of release) releaseLater(ref)
    startIdleTimer()
  }
  function cacheItem(id, item) {
    const previous = mounted.get(id)
    if (previous && previous.ref !== item.ref) releaseLater(previous.ref)
    item.lastVisit = Date.now()
    mounted.set(id, item)
    startIdleTimer()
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
    // 最近访问顺序只控制淘汰。切换时移动已有节点会让浏览器在隐藏后
    // 再发一次 scroll，把此前的阅读位置覆盖为 0，还会触发子树重新布局。
    const out = []
    for (const [id, item] of mounted) {
      if (keepIds.has(id)) out.push([id, item.ref])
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

  // A hover loads data without mounting the conversation.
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
    cacheItem(id, item)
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
    cacheItem(id, item)
    const evicted = enforceSlotCap()
    notify()
    for (const r of evicted) releaseLater(r)
    return true
  }

  function prewarmDeferred(id) {
    cancelHover()
    if (disposed || !id) return false
    if (!isTeamRelatedSession(id)) return false
    if (isOpen(id)) {
      if (mounted.has(id)) mounted.get(id).lastVisit = Date.now()
      return true
    }
    hovered = id
    dwellPrewarmTimer = setTimeout(() => {
      dwellPrewarmTimer = null
      const wanted = hovered === id
      hovered = undefined
      if (!disposed && wanted && globalThis.document?.hidden !== true) prefetchDataOnly(id)
    }, 140)
    return true
  }

  function prewarm(id, options) {
    if (options?.hover === true) return prewarmDeferred(id)
    return ensureImmediate(id)
  }

  const pruneInvalidAndRotated = () => {
    if (disposed) return false
    const activeTeam = teamSessionIds(roster.getSnapshot())
    const mainId = readMainId()
    let changed = false
    const toRelease = []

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

  const sync = () => {
    if (disposed) return
    const mainId = readMainId()
    const mainChanged = mainId !== lastMainId
    if (mainChanged && mounted.has(lastMainId)) mounted.get(lastMainId).lastVisit = Date.now()
    lastMainId = mainId
    if (mainChanged) startIdleTimer()
    if (mainChanged) cancelHover()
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
      const currentSwitch = ++switchVersion
      const fireDeckSwitch = (phase) => {
        if (disposed || currentSwitch !== switchVersion) return
        try { window.dispatchEvent(new CustomEvent('dsbot-deck-switch', { detail: { sessionId: mainId, phase } })) } catch { /* ignore */ }
      }
      fireDeckSwitch('sync')
      const nextFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 16)
      nextFrame(() => {
        fireDeckSwitch('raf1')
        nextFrame(() => fireDeckSwitch('raf2'))
      })
      setTimeout(() => fireDeckSwitch('settled'), 96)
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
    cancelHover,
    keepInput,
    prewarm,
    prewarmImmediate: ensureImmediate,
    isOpen,
    bindMainSource,
    dispose() {
      if (disposed) return
      disposed = true
      cancelHover()
      clearTimeout(idleTimer)
      doc?.removeEventListener?.('scroll', rememberPosition, true)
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
