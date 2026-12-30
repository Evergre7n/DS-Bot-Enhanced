// Resolve the original occurrence from claimed native inputs. A delivery receipt,
// an inbox removal and a yielded turn each leave execution outstanding.
export function isScheduleInput(message, sessionId) {
  const source = message?.source
  return source?.kind === 'schedule' || source?.kind === 'dsbot-continuation' &&
    source.version === 1 && source.sessionId === sessionId &&
    (source.sourceClass === 'schedule' || source.routing?.patrolQuiet === true)
}

// 平台明确叫停的回合保留核查记录。插话切断、引擎退出和其他钩子仍按各自路径恢复。
export function stoppedScheduleReason(reason) {
  return reason?.kind === 'aborted' && reason.reason?.kind === 'hook' && reason.reason.reason === 'ds-bot/stopped'
}

export function finalScheduleReason(reason) {
  return ['completed', 'error', 'blocked'].includes(reason?.kind) ||
    reason?.kind === 'aborted' && ['user', 'parent'].includes(reason.reason?.kind)
}

// The same-turn fallback is valid only for a single known occurrence. When several
// inputs shared that turn, explicit input IDs are needed to select among them.
function continuationRoots(source, previous, claims) {
  if (!Number.isSafeInteger(source.previousTurn) || !previous?.length) return []
  const recovery = source.scheduleRecovery
  if (recovery?.version === 1) {
    const parent = previous.find(row => row.id === recovery.previousInputMessageId)
    return parent?.root === recovery.originMessageId ? [parent.root] : []
  }
  const declaredIds = source.directRequest?.recovery?.originalInputIds
  const parents = previous.filter(row => row.root && row.originTurn === source.originTurn)
  if (Array.isArray(declaredIds) && declaredIds.length) {
    const asserted = new Set(declaredIds.map(id => claims.get(id)?.root).filter(Boolean))
    return [...new Set(parents.map(row => row.root).filter(root => asserted.has(root)))]
  }
  return [...new Set(parents.map(row => row.root))]
}

export function inspectScheduleHistory(events, sessionId, index) {
  const claims = new Map()
  const byTurn = new Map()
  const roots = new Map()
  const ambiguous = new Set()
  const ends = new Map()
  const duplicates = new Set()
  let current
  function resolve(message) {
    const src = message.source
    if (src.kind === 'schedule') return { root: message.id, originTurn: current }
    const previous = byTurn.get(src.previousTurn)
    const options = continuationRoots(src, previous, claims)
    if (options.length === 1) return { root: options[0], originTurn: claims.get(options[0])?.originTurn }
    for (const row of [...(previous ?? []), ...(byTurn.get(src.originTurn) ?? [])]) {
      if (row.root) ambiguous.add(row.root)
    }
    return {}
  }
  for (const event of events) {
    const data = event.data
    if (event.type === 'turn/start') current = data.turn
    if (event.type === 'turn/end') {
      ends.set(data.turn, data.reason)
      current = undefined
    }
    if (event.type !== 'user/message' || current === undefined) continue
    const message = data.message ?? data
    if (!isScheduleInput(message, sessionId)) continue
    const id = message.id
    if (claims.has(id)) {
      duplicates.add(id)
      const prior = claims.get(id)
      if (prior.root) ambiguous.add(prior.root)
      continue
    }
    const row = { id, turn: current, ...resolve(message) }
    claims.set(id, row)
    const entries = byTurn.get(current) ?? []
    entries.push(row)
    byTurn.set(current, entries)
    if (!row.root) continue
    let group = roots.get(row.root)
    if (!group) roots.set(row.root, group = { rows: [], followed: new Set() })
    group.rows.push(row)
    if (message.source.kind === 'dsbot-continuation') group.followed.add(message.source.previousTurn)
  }
  for (const m of index.pending) {
    if (!isScheduleInput(m, sessionId)) continue
    const pendingRoot = resolve(m).root
    if (pendingRoot) ambiguous.add(pendingRoot)
  }
  const unsettled = new Set()
  for (const cp of index.checkpoints.values()) {
    if (['settled', 'cancelled', 'retired'].includes(cp.state)) continue
    for (const id of cp.originalInputIds ?? []) {
      const root = claims.get(id)?.root
      if (root) unsettled.add(root)
    }
  }
  const settled = new Set()
  const failed = new Map()
  for (const [root, group] of roots) {
    if (ambiguous.has(root) || unsettled.has(root) || duplicates.has(root)) continue
    const failures = group.rows.filter(row => {
      const end = ends.get(row.turn)
      return end?.kind === 'error' && ((group.followed.size && row.id !== root) ||
        ['NATIVE_CONTINUATION_UNVERIFIED', 'NATIVE_DISPATCH_UNCONFIRMED'].includes(end.error?.code))
    })
    if (failures.length) {
      const row = failures.at(-1)
      const code = ends.get(row.turn)?.error?.code
      const error = ends.get(row.turn)?.error?.message
      // 只记机器可读类别。异常正文可能含业务内容，保留在原会话。
      failed.set(root, { originTurn: group.rows[0].turn, turn: row.turn, inputId: row.id,
        code: error === 'unpaired continuation tool result' ? 'UNPAIRED_TOOL_RESULT'
          : typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UNKNOWN' })
      continue
    }
    const last = group.rows.at(-1)
    if (stoppedScheduleReason(ends.get(last.turn))) {
      failed.set(root, { originTurn: group.rows[0].turn, turn: last.turn, inputId: last.id, code: 'SCHEDULE_STOPPED' })
      continue
    }
    if (group.rows.every(row => finalScheduleReason(ends.get(row.turn)) ||
        (group.followed.has(row.turn) && (ends.get(row.turn)?.kind === 'yielded' ||
          ends.get(row.turn)?.kind === 'interrupted' ||
          ends.get(row.turn)?.kind === 'aborted' && ends.get(row.turn)?.reason?.kind === 'disposed')))) {
      for (const row of group.rows) settled.add(row.id)
    }
  }
  return { claims, settled, failed, roots, held: ambiguous }
}
