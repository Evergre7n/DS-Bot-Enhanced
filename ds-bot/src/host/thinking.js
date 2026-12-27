// The exact thinking time of a Turn, read from the timed model stream DSH keeps in
// each assistant/message event: for one step, its last reasoning chunk's time minus
// its first one's, summed over the turn. assistant/attempt events are skipped on
// purpose — a failed or retried attempt's thinking never reached the reply.
import { HISTORY_TIMEOUT_MS } from './constants.js'

export function thinkingMs(events, turn) {
  let total = 0
  let timed = false
  for (const event of events) {
    if (event.type !== 'assistant/message' || event.data.turn !== turn) continue
    const span = streamReasoningMs(event.data.stream)
    if (span === undefined) continue
    timed = true
    total += span
  }
  return timed ? total : undefined
}

// One stream's reasoning span. A reasoning-chunks record packs its member times as
// the first time plus the gaps to each next member, so its last member lands at
// time0 + sum(dt).
const streamReasoningMs = (stream) => {
  let first
  let last
  for (const record of stream ?? []) {
    if (record.type !== 'reasoning-chunks' || record.texts.length === 0) continue
    const end = record.dt.reduce((time, gap) => time + gap, record.time0)
    if (first === undefined || record.time0 < first) first = record.time0
    if (last === undefined || end > last) last = end
  }
  return first === undefined ? undefined : last - first
}

// Thinking duration for every turn in an oldest-first page whose full span is inside `events`.
export function pageThinkingMs(events, { atTip = false } = {}) {
  const byTurn = new Map()
  const started = new Set()
  const ended = new Set()
  let minSeenTurn
  let maxTurn
  for (const event of events) {
    const turn = event.data?.turn
    if (typeof turn !== 'number') continue
    if (minSeenTurn === undefined || turn < minSeenTurn) minSeenTurn = turn
    if (maxTurn === undefined || turn > maxTurn) maxTurn = turn
    if (event.type === 'turn/start' || event.seq === 0 || minSeenTurn < turn) started.add(turn)
    if (event.type === 'turn/end') ended.add(turn)
    let bucket = byTurn.get(turn)
    if (bucket === undefined) {
      bucket = []
      byTurn.set(turn, bucket)
    }
    bucket.push(event)
  }
  const result = new Map()
  const startsAtZero = events[0]?.seq === 0
  for (const [turn, bucket] of byTurn) {
    const hasStart = startsAtZero || started.has(turn)
    const hasEnd = ended.has(turn) || (maxTurn !== undefined && maxTurn > turn) || atTip
    if (hasStart && hasEnd) result.set(turn, thinkingMs(bucket, turn))
  }
  return result
}

const COALESCE_TURN_SPAN = 50
// 只缓存已结束回合的数字或“无记录”。上限足以覆盖常用的历史页，滚动更远再按需重读。
const MAX_SETTLED = 8192

export function install(rt) {
  const settled = new Map()
  const pending = new Map()
  const queued = new Map()

  const readThinking = async (sessionId, turn) => {
    const key = sessionId + ':' + turn
    if (settled.has(key)) return settled.get(key)
    let stopBefore = turn
    for (const next of queued.get(sessionId)?.keys() ?? []) {
      if (next < stopBefore && turn - next <= COALESCE_TURN_SPAN) stopBefore = next
    }
    // 历史按逆序分批打开。立即汇总每一步，避免长回合把已读完的所有消息和工具输出留到最后。
    const elapsed = new Map()
    const closed = new Set()
    for await (const event of rt.eventsBackwards(sessionId, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
      const n = event.data?.turn
      if (typeof n !== 'number') continue
      if (n < stopBefore) break
      if (event.type === 'turn/end') closed.add(n)
      else if (event.type === 'assistant/message') {
        const span = streamReasoningMs(event.data.stream)
        if (span !== undefined) elapsed.set(n, (elapsed.get(n) ?? 0) + span)
      }
    }
    // 必须整次读取成功再提交，已结束但无计时数据的回合也可复用。
    for (const n of closed) {
      const id = sessionId + ':' + n
      settled.set(id, elapsed.get(n))
      if (settled.size > MAX_SETTLED) settled.delete(settled.keys().next().value)
    }
    return elapsed.get(turn)
  }

  rt.thinkingOf = (sessionId, turn) => {
    const key = sessionId + ':' + turn
    if (settled.has(key)) return Promise.resolve(settled.get(key))
    let waiters = queued.get(sessionId)
    if (!waiters) {
      waiters = new Map()
      queued.set(sessionId, waiters)
    }
    // 同一轮读取尚未开始时，多个消息行共用结果。开始后才来的请求要能看到最新步骤。
    if (waiters.has(turn)) return waiters.get(turn)
    const previous = pending.get(sessionId) ?? Promise.resolve()
    const current = previous.then(() => {
      waiters.delete(turn)
      return readThinking(sessionId, turn)
    })
    waiters.set(turn, current)
    const tail = current.catch(() => {}).finally(() => {
      if (!waiters.size && queued.get(sessionId) === waiters) queued.delete(sessionId)
      if (pending.get(sessionId) === tail) pending.delete(sessionId)
    })
    pending.set(sessionId, tail)
    return current
  }
}
