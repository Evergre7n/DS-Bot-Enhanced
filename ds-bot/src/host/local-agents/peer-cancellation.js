// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createHash } from 'node:crypto'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'

export const NATIVE_PEER_CANCELED = 'plugin:ds-bot/native-peer-canceled'
const privateRequest = s => s?.kind === 'bot' && s.role === 'request' && s.audience !== 'user'
  && !s.roomId && !s.senderRoomId && typeof s.exchangeId === 'string' && typeof s.senderSessionId === 'string'
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const final = reason => !['yielded', 'paused', 'steered'].includes(reason?.kind)

// 按 journal 的真实 splice 投影取消；状态对象缺失、目录相同均不能证明归属或取消。
export function nativeCancellationRemoval(session, row) {
  const queues = { 'next-turn': [], 'next-step': [] }
  let removed
  for (const event of session.snapshotEvents()) {
    if (event.type === 'user/message') {
      for (const key of Object.keys(queues)) queues[key] = queues[key].filter(message => message.id !== event.data.id)
    }
    if (event.type !== 'agent/inbox/spliced') continue
    const d = event.data, queue = queues[d.target], count = d.removedCount ?? 0
    if (!queue || !Number.isSafeInteger(d.start) || d.start < 0 || d.start > queue.length
      || !Number.isSafeInteger(count) || count < 0 || d.start + count > queue.length || !Array.isArray(d.inserted)) throw new Error('native cancellation inbox proof is incomplete')
    const retired = queue.splice(d.start, count, ...d.inserted)
    if (event.seq >= row.captureSeq && d.outcome === 'canceled' && retired.some(message => message.id === row.continuationId
      && message.source?.routing?.nativeContext === row.contextKey && message.source.originTurn === row.originTurn)
      && !d.inserted.some(message => message.id === row.continuationId)) removed = event
  }
  return removed
}

export function nativeCancellationCandidate(session, message, live, activeOrigin) {
  const s = message?.source, owner = live?.nativePermissionResult, info = s?.routing?.info
  if (s?.kind !== 'dsbot-continuation' || s.version !== 1 || s.sessionId !== session.id || s.directRequest
    || !Number.isSafeInteger(s.originTurn) || s.originTurn < 1 || !Number.isSafeInteger(s.previousTurn)
    || activeOrigin === s.originTurn || s.routing?.originTurn !== s.originTurn || !privateRequest(info)
    || s.lane !== 'exchange:' + info.exchangeId || s.routing?.joined?.length || s.routing?.later?.length
    || live?.sessionId !== session.id || live.contextKey !== s.routing.nativeContext || live.schedulerLane !== s.lane
    || (live.schedulerAudience !== s.lane && live.schedulerAudience !== 'human') || !live.cliSessionId || owner?.version !== 1 || owner.sessionId !== session.id
    || owner.contextKey !== live.contextKey || owner.inputTurnId !== live.inputTurnId || !owner.originalInputId) return
  const turns = new Set([s.originTurn]); let turn, original, insertion
  for (const event of session.snapshotEvents()) {
    if (event.type === 'turn/start') turn = event.data.turn
    if (event.type === 'user/message') {
      const d = event.data, source = d.source
      if (turn === s.originTurn && d.id === owner.originalInputId && privateRequest(source)
        && source.exchangeId === info.exchangeId && source.senderSessionId === info.senderSessionId) original = event
      if (source?.kind === 'dsbot-continuation' && source.version === 1 && source.sessionId === session.id
        && source.originTurn === s.originTurn && source.lane === s.lane && source.routing?.nativeContext === live.contextKey
        && turns.has(source.previousTurn)) turns.add(turn)
    }
    if (event.type === 'turn/end' && turns.has(event.data.turn) && final(event.data.reason)) return
    if (event.type === 'agent/inbox/spliced' && event.data.inserted?.some(item => item.id === message.id
      && JSON.stringify(item.source) === JSON.stringify(s))) insertion = event
  }
  if (!original || !insertion || !turns.has(s.previousTurn)) return
  const row = { version: 1, sessionId: session.id, contextKey: live.contextKey, nativeSessionId: live.cliSessionId,
    inputTurnId: owner.inputTurnId, originalInputId: owner.originalInputId, originalSeq: original.seq,
    originTurn: s.originTurn, continuationId: message.id, insertionSeq: insertion.seq,
    lane: s.lane, info: structuredClone(original.data.source), captureSeq: session.seq }
  row.id = digest([row.sessionId, row.contextKey, row.originalInputId, row.originTurn, row.continuationId])
  return row
}

function validateRow(session, row) {
  if (row?.version !== 1 || row.sessionId !== session.id || !privateRequest(row.info)
    || row.lane !== 'exchange:' + row.info.exchangeId || !Number.isSafeInteger(row.captureSeq)
    || row.id !== digest([row.sessionId, row.contextKey, row.originalInputId, row.originTurn, row.continuationId])) throw new Error('native cancellation original identity mismatch')
  const events = session.snapshotEvents(), original = events.find(event => event.seq === row.originalSeq && event.type === 'user/message'
    && event.data.id === row.originalInputId && JSON.stringify(event.data.source) === JSON.stringify(row.info))
  const insertion = events.find(event => event.seq === row.insertionSeq && event.type === 'agent/inbox/spliced')
  const message = insertion?.data.inserted?.find(item => item.id === row.continuationId)
  const owner = { version: 1, sessionId: row.sessionId, contextKey: row.contextKey, inputTurnId: row.inputTurnId, originalInputId: row.originalInputId }
  const recreated = message && nativeCancellationCandidate({ id: session.id, seq: row.captureSeq,
    snapshotEvents: () => events.filter(event => event.seq < row.captureSeq) }, message,
    { sessionId: row.sessionId, contextKey: row.contextKey, schedulerLane: row.lane, schedulerAudience: row.lane,
      cliSessionId: row.nativeSessionId, nativePermissionResult: owner, inputTurnId: row.inputTurnId })
  if (!original || !recreated || JSON.stringify(recreated) !== JSON.stringify(row)) throw new Error('native cancellation retained proof changed')
}

export function installNativePeerCancellation(rt, ctx, store, adapter) {
  const records = () => store().nativeCancellations ??= {}
  const warn = error => rt.noteFailure?.({ source: 'turn', level: 'warn', code: 'NATIVE_PEER_CANCEL_REVIEW',
    text: 'Stopped native peer bookkeeping needs review; original work was not replayed: ' + String(error?.message ?? error).slice(0, 200) })
  const proofOf = (session, held) => {
    validateRow(session, held.row)
    const removal = nativeCancellationRemoval(session, held.row)
    const event = session.snapshotEvents().find(item => item.type === NATIVE_PEER_CANCELED && item.seq === held.proofSeq && item.data?.id === held.row.id)
    if (!removal || event?.data.removalSeq !== removal.seq || event.data.localState !== 'canceled'
      || event.data.nativeOutcome !== 'unverified' || JSON.stringify(event.data.original) !== JSON.stringify(held.row)) return
    return event
  }
  rt.isNativeOriginalCanceled = (session, contextKey, originTurn) => Object.values(records()).some(held => held.row.contextKey === contextKey
    && held.row.originTurn === originTurn && held.row.sessionId === session.id && proofOf(session, held))

  rt.prepareNativePeerCancellation = async agent => {
    const session = agent?.session
    if (!session || rt.readOnly?.() !== undefined) return []
    const entry = rt.liveOf?.(session.id), ids = []
    for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
      const key = message.source?.routing?.nativeContext, live = adapter.live.get(key)
      const row = nativeCancellationCandidate(session, message, live, entry?.originTurn ?? entry?.turn)
      if (!row) continue
      if (!records()[row.id]) records()[row.id] = { row, state: 'prepared' }
      ids.push(row.id)
    }
    if (ids.length) await rt.save()
    return ids
  }
  const active = new Map()
  async function commit(session, id) {
    const held = records()[id]
    if (!held || held.state === 'settled') return
    validateRow(session, held.row)
    const removal = nativeCancellationRemoval(session, held.row)
    if (!removal) { held.state = 'review'; held.code = 'CANCELLATION_NOT_JOURNALED'; await rt.save(); return }
    let event = session.snapshotEvents().find(item => item.type === NATIVE_PEER_CANCELED && item.data?.id === id)
    if (!event) {
      appendPluginRecord(session, NATIVE_PEER_CANCELED, { id, version: 1, original: held.row, removalSeq: removal.seq,
        localState: 'canceled', cause: 'user-stop-chat', nativeOutcome: 'unverified', externalEffects: 'unverified', automaticResume: false })
      event = session.snapshotEvents().find(item => item.type === NATIVE_PEER_CANCELED && item.data?.id === id)
    }
    if (!event || await ctx.sessions.flush(session) !== true) throw new Error('native cancellation journal unacknowledged')
    held.proofSeq = event.seq
    if (!proofOf(session, held)) throw new Error('native cancellation terminal proof mismatch')
    held.state = 'local-canceled'; await rt.save()
    if (await rt.settleCanceledNativeWork?.(session, event) === true) { held.state = 'settled'; await rt.save() }
  }
  const once = (session, id) => {
    if (active.has(id)) return active.get(id)
    const promise = commit(session, id).catch(warn).finally(() => active.delete(id)); active.set(id, promise); return promise
  }
  rt.commitNativePeerCancellation = async (agent, ids) => {
    for (const id of ids ?? []) await once(agent.session, id)
  }
  return async () => {
    for (const [id, held] of Object.entries(records())) {
      if (held.state === 'settled') continue
      try { const agent = await rt.resolveAgent(held.row.sessionId); await once(agent.session, id) } catch (error) { warn(error) }
    }
  }
}
