// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Automatic periodic and startup state.json slimming & GC for 7x24 lag-free operation.
// Safely prunes terminal/orphan records without touching active turns, pending approvals,
// open works, or recent segments.

const TWO_HOURS_MS = 2 * 3_600_000
const THREE_HOURS_MS = 3 * 3_600_000
const SIX_HOURS_MS = 6 * 3_600_000
const ONE_DAY_MS = 24 * 3_600_000
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS
const GC_INTERVAL_MS = 15 * 60_000
const MAX_DELIVERED_REQUESTS = 1_000
const MAX_SETTLED_FINALITY = 60
const MAX_CLIENT_PROMPT_CLAIMS = 300

export function sweepStateGarbage(rt, now = Date.now()) {
  const { state } = rt
  if (!state || rt.readOnly?.() !== undefined) return { changed: false, stats: {} }

  let changed = false
  const stats = {
    strippedInheritedNotes: 0,
    externalizedSegmentNotes: 0,
    prunedPeerFinality: 0,
    prunedLocalSessions: 0,
    trimmedRequests: 0,
    prunedOrphanSessionMaps: 0,
  }

  // Build set of all known/referenced sessionIds across bots, tasks, and rooms
  const activeSessions = new Set()
  const recentSessions = new Set()
  const allKnownSessions = new Set()

  for (const [botId, bot] of Object.entries(state.bots ?? {})) {
    if (!bot || typeof bot !== 'object') continue
    const curSid = bot.sessionId ?? botId
    activeSessions.add(curSid)
    recentSessions.add(curSid)
    allKnownSessions.add(curSid)
    allKnownSessions.add(botId)

    if (Array.isArray(bot.segments)) {
      const segLen = bot.segments.length
      for (let i = 0; i < segLen; i += 1) {
        const seg = bot.segments[i]
        if (!seg || typeof seg !== 'object') continue
        if (typeof seg.sessionId === 'string') {
          allKnownSessions.add(seg.sessionId)
          if (i >= segLen - 4) recentSessions.add(seg.sessionId)
        }
        if (typeof seg.note === 'string' && seg.note.length > 512 && typeof rt.externalizeSegmentNote === 'function') {
          const ext = rt.externalizeSegmentNote(seg.sessionId ?? `${botId}_seg_${i}`, seg)
          if (ext !== seg) {
            bot.segments[i] = ext
            stats.externalizedSegmentNotes += 1
            changed = true
          }
        }
      }
    }

    if (Array.isArray(bot.tasks)) {
      for (const task of bot.tasks) {
        if (!task || typeof task !== 'object') continue
        if (typeof task.sessionId === 'string') {
          allKnownSessions.add(task.sessionId)
          if (['running', 'waiting_work', 'waiting_approval'].includes(task.status)) {
            activeSessions.add(task.sessionId)
            recentSessions.add(task.sessionId)
          }
        }
        for (const tseg of Array.isArray(task.segments) ? task.segments : []) {
          if (typeof tseg?.sessionId === 'string') allKnownSessions.add(tseg.sessionId)
        }
        if (Array.isArray(task.inheritedSegments)) {
          for (let i = 0; i < task.inheritedSegments.length; i += 1) {
            const iseg = task.inheritedSegments[i]
            if (iseg && typeof iseg === 'object' && ('note' in iseg || 'noteFile' in iseg || 'noteScope' in iseg)) {
              task.inheritedSegments[i] = {
                sessionId: iseg.sessionId,
                ...(iseg.endedAt !== undefined ? { endedAt: iseg.endedAt } : {}),
              }
              stats.strippedInheritedNotes += 1
              changed = true
            }
          }
        }
      }
    }
  }

  for (const [roomId, room] of Object.entries(state.rooms ?? {})) {
    if (!room || typeof room !== 'object') continue
    const rSid = room.sessionId ?? roomId
    activeSessions.add(rSid)
    recentSessions.add(rSid)
    allKnownSessions.add(rSid)
    allKnownSessions.add(roomId)

    for (const mSid of Object.values(room.sessions ?? {})) {
      if (typeof mSid === 'string') {
        activeSessions.add(mSid)
        recentSessions.add(mSid)
        allKnownSessions.add(mSid)
      }
    }
    for (const rpart of Array.isArray(room.parts) ? room.parts : []) {
      if (typeof rpart?.sessionId === 'string') allKnownSessions.add(rpart.sessionId)
    }
    if (room.segments && typeof room.segments === 'object') {
      for (const [mId, segList] of Object.entries(room.segments)) {
        if (!Array.isArray(segList)) continue
        for (let i = 0; i < segList.length; i += 1) {
          const seg = segList[i]
          if (!seg || typeof seg !== 'object') continue
          if (typeof seg.sessionId === 'string') {
            allKnownSessions.add(seg.sessionId)
            if (i >= segList.length - 2) recentSessions.add(seg.sessionId)
          }
          if (typeof seg.note === 'string' && seg.note.length > 512 && typeof rt.externalizeSegmentNote === 'function') {
            const ext = rt.externalizeSegmentNote(seg.sessionId ?? `${roomId}_${mId}_${i}`, seg)
            if (ext !== seg) {
              segList[i] = ext
              stats.externalizedSegmentNotes += 1
              changed = true
            }
          }
        }
      }
    }
  }

  // 1. Prune settled localAgents.peerFinality & orphaned settling records from closed historical segments
  const pf = state.localAgents?.peerFinality
  if (pf && typeof pf === 'object') {
    const entries = Object.entries(pf)
    const settled = []
    for (const [k, v] of entries) {
      const recSid = v?.record?.sessionId ?? v?.sessionId
      // 已切段归档的历史旧分段上的终态死账永不可能再结算，直接清理以消除每次重启的 NATIVE_PEER_FINALITY_HELD 刷屏。
      if (typeof recSid === 'string' && recSid !== '' && !activeSessions.has(recSid)) {
        delete pf[k]
        stats.prunedPeerFinality += 1
        changed = true
        continue
      }
      if (v?.state === 'settled') {
        const at = v.updatedAt ?? v.settledAt ?? v.at ?? 0
        if (at > 0 && now - at > SIX_HOURS_MS) {
          delete pf[k]
          stats.prunedPeerFinality += 1
          changed = true
        } else {
          settled.push([k, at])
        }
      }
    }
    if (settled.length > MAX_SETTLED_FINALITY) {
      settled.sort((a, b) => a[1] - b[1])
      for (const [k] of settled.slice(0, settled.length - MAX_SETTLED_FINALITY)) {
        delete pf[k]
        stats.prunedPeerFinality += 1
        changed = true
      }
    }
  }

  // 2. Prune stale unreferenced localAgents.sessions (preserving active/recent & any uncertain/outbox records)
  const laSessions = state.localAgents?.sessions
  if (laSessions && typeof laSessions === 'object') {
    for (const [key, rec] of Object.entries(laSessions)) {
      if (!rec || typeof rec !== 'object') continue
      if (rec.startUncertain || (rec.nativeOutbox && Object.keys(rec.nativeOutbox).length > 0)) continue
      if (rec.continuationReview && Number(rec.continuationReview.at ?? 0) > 0 && now - Number(rec.continuationReview.at) > ONE_DAY_MS) {
        delete rec.continuationReview
        changed = true
      }
      const hostSid = rec.hostSessionId ?? key.split(':queue:')[0]
      if (activeSessions.has(hostSid) || recentSessions.has(hostSid)) continue
      const updated = rec.updatedAt ?? rec.nativeCheckpoint?.updatedAt ?? 0
      if (!allKnownSessions.has(hostSid) || updated === 0 || now - updated > ONE_DAY_MS) {
        delete laSessions[key]
        stats.prunedLocalSessions += 1
        changed = true
      }
    }
  }

  // 3. Trim delivered state.requests receipts (>24h) and cap total delivered entries
  const reqs = state.requests
  if (reqs && typeof reqs === 'object') {
    const deliveredList = []
    for (const [k, r] of Object.entries(reqs)) {
      if (!r || r.outcome !== 'delivered') continue
      const at = Number(r.at ?? 0)
      if (at > 0 && now - at > ONE_DAY_MS && r.receipt !== undefined) {
        delete r.receipt
        stats.trimmedRequests += 1
        changed = true
      }
      if (at > 0 && now - at > SEVEN_DAYS_MS) {
        delete reqs[k]
        stats.trimmedRequests += 1
        changed = true
      } else {
        deliveredList.push([k, at])
      }
    }
    if (deliveredList.length > MAX_DELIVERED_REQUESTS) {
      deliveredList.sort((a, b) => a[1] - b[1])
      for (const [k] of deliveredList.slice(0, deliveredList.length - MAX_DELIVERED_REQUESTS)) {
        delete reqs[k]
        stats.trimmedRequests += 1
        changed = true
      }
    }
  }

  // 4. Clean completely unreferenced orphan keys from session maps
  for (const mapName of ['sessionModelSelections', 'userReportsBySession', 'userReportIndexCoverageBySession']) {
    const mapObj = state[mapName]
    if (!mapObj || typeof mapObj !== 'object') continue
    for (const sid of Object.keys(mapObj)) {
      if (!allKnownSessions.has(sid)) {
        delete mapObj[sid]
        stats.prunedOrphanSessionMaps += 1
        changed = true
      }
    }
  }
  if (state.exchangeTurns && typeof state.exchangeTurns === 'object') {
    for (const sid of Object.keys(state.exchangeTurns)) {
      if (!allKnownSessions.has(sid)) {
        delete state.exchangeTurns[sid]
        stats.prunedOrphanSessionMaps += 1
        changed = true
      }
    }
  }
  if (state.soulSync && typeof state.soulSync === 'object') {
    for (const subKey of ['toGroup', 'toOwn']) {
      const sub = state.soulSync[subKey]
      if (!sub || typeof sub !== 'object') continue
      for (const sid of Object.keys(sub)) {
        if (!activeSessions.has(sid) && !recentSessions.has(sid)) {
          delete sub[sid]
          stats.prunedOrphanSessionMaps += 1
          changed = true
        }
      }
    }
  }

  // 5. Bound clientPromptClaims
  const claims = state.clientPromptClaims?.claims
  if (claims && typeof claims === 'object') {
    const entries = Object.entries(claims)
    if (entries.length > MAX_CLIENT_PROMPT_CLAIMS) {
      entries.sort((a, b) => Number(a[1]?.at ?? 0) - Number(b[1]?.at ?? 0))
      for (const [k] of entries.slice(0, entries.length - MAX_CLIENT_PROMPT_CLAIMS)) {
        delete claims[k]
        changed = true
      }
    }
  }

  // 6. Prune orphan/stale state.works pointing to deleted Bots, dangling child work IDs, or >2h-old abandoned leaf chains not actively running
  const works = state.works
  if (works && typeof works === 'object') {
    const botsMap = state.bots ?? {}
    const activeLiveWorkIds = new Set()
    if (rt.live && typeof rt.live.values === 'function') {
      for (const liveEntry of rt.live.values()) {
        if (!liveEntry || liveEntry.turn === undefined) continue
        const wid = typeof rt.workOf === 'function' ? rt.workOf(liveEntry.info) : (liveEntry.info?.work ?? liveEntry.info?.exchangeId)
        if (typeof wid === 'string' && wid !== '') activeLiveWorkIds.add(wid)
        for (const joined of liveEntry.joined ?? []) {
          const jwid = typeof rt.workOf === 'function' ? rt.workOf(joined?.info) : (joined?.info?.work ?? joined?.info?.exchangeId)
          if (typeof jwid === 'string' && jwid !== '') activeLiveWorkIds.add(jwid)
        }
      }
    }
    let progressed = true
    while (progressed) {
      progressed = false
      for (const [wid, w] of Object.entries(works)) {
        if (!w || typeof w !== 'object') continue
        const missingTo = w.to !== undefined && w.room === undefined && botsMap[w.to] === undefined
        const missingFrom = w.from !== undefined && botsMap[w.from] === undefined
        const openArr = Array.isArray(w.open) ? w.open : []
        const workAt = Number(w.at ?? w.createdAt ?? 0)
        const expiredLeaf = openArr.length === 0 && !activeLiveWorkIds.has(wid) && workAt > 0 && now - workAt > TWO_HOURS_MS
        if (missingTo || missingFrom || expiredLeaf) {
          delete works[wid]
          stats.prunedOrphanWorks = (stats.prunedOrphanWorks ?? 0) + 1
          changed = true
          progressed = true
        }
      }
      for (const w of Object.values(works)) {
        if (w && Array.isArray(w.open) && w.open.length > 0) {
          const filtered = w.open.filter(cid => works[cid] !== undefined)
          if (filtered.length !== w.open.length) {
            w.open = filtered
            stats.prunedOrphanWorks = (stats.prunedOrphanWorks ?? 0) + 1
            changed = true
            progressed = true
          }
        }
      }
    }
  }

  return { changed, stats }
}

export function install(rt) {
  rt.sweepStateGarbage = (now) => sweepStateGarbage(rt, now)
  const gcEnabled = process.env.NODE_TEST_CONTEXT
    ? process.env.DS_BOT_APP === '1'
    : process.env.DSBOT_DISABLE_STATE_GC !== '1'
  if (!rt.ctx?.effect || !gcEnabled) return

  rt.ctx.effect(() => {
    let lastIndexMaintAt = 0
    const runSweep = () => {
      if (rt.readOnly?.() !== undefined) return
      void rt.load().then(async () => {
        const now = Date.now()
        const { changed } = sweepStateGarbage(rt, now)
        if (changed) await rt.save().catch(() => {})
        if (now - lastIndexMaintAt >= SIX_HOURS_MS && typeof rt.maintainChatIndex === 'function') {
          lastIndexMaintAt = now
          await rt.maintainChatIndex({ now }).catch(() => {})
        }
      }).catch(() => {})
    }
    const initTimer = setTimeout(runSweep, 20_000)
    initTimer.unref?.()
    const periodic = setInterval(runSweep, GC_INTERVAL_MS)
    periodic.unref?.()
    return () => {
      clearTimeout(initTimer)
      clearInterval(periodic)
    }
  }, 'ds-bot: state-gc')
}
