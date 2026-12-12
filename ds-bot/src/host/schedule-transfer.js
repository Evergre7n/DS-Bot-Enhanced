// The create request that gives a stored record its timing again, for a move.
function requestOf(record) {
  const base = { title: record.title, prompt: record.prompt }
  if (record.kind === 'after' || record.kind === 'at') return { ...base, at: record.scheduledAt }
  if (record.kind === 'every') return { ...base, every_seconds: record.everySeconds }
  if (record.kind === 'daily') return { ...base, daily: { time: record.time, time_zone: record.timeZone } }
  if (record.kind === 'weekly') return { ...base, weekly: { time: record.time, time_zone: record.timeZone, weekdays: record.weekdays } }
  if (record.kind === 'cron') return { ...base, cron: { expression: record.expression, time_zone: record.timeZone } }
  return null
}

// DSH 0.2.2 keeps tasks Host-wide, each with a delivery target, and changes them through
// edit(); DSH 0.2.1 keeps them by Session. Both are served.
export const hostWide = service => typeof service.edit === 'function'
// The existing Session a task delivers to; a task that opens new Sessions has none.
export const sessionOf = entry => entry.target === undefined ? entry.sessionId : entry.target.kind === 'session' ? entry.target.sessionId : undefined
// Re-read the catalog before retiring a part. An edit can report a conflict
// without throwing, or commit even if its response is lost.
async function moveTargets(service, fromId, toId) {
  const remaining = async () => (await service.catalog()).filter(entry => entry.status !== 'ended' && sessionOf(entry) === fromId)
  const tasks = await remaining()
  if (tasks.length === 0) return
  const failures = []
  for (const entry of tasks) {
    try {
      await service.edit({
        id: entry.id, action: 'update', expectedUpdatedAt: entry.updatedAt ?? null,
        patch: { target: { kind: 'session', sessionId: toId } },
      })
    } catch (error) {
      failures.push(error)
    }
  }
  const pending = await remaining()
  if (pending.length) throw new AggregateError(failures, `Could not move ${pending.length} schedule(s) from the earlier part`)
}

export async function moveSchedules(service, fromId, toId, warn) {
  if (service === null || fromId === toId) return
  if (hostWide(service)) return moveTargets(service, fromId, toId)
  const records = await service.list({ sessionId: fromId })
  for (const record of records) {
    const request = requestOf(record)
    if (request === null || (request.at !== undefined && Date.parse(request.at) <= Date.now())) continue
    // A failed read or copy must prevent stopActivity from deleting an unmoved
    // task. Equal requests can be separate tasks; copy each source record.
    await service.create(toId, request)
    try {
      await service.delete({ sessionId: fromId, id: record.id })
    } catch (error) {
      // The copy is safe; archiving the earlier part will remove its old task.
      warn('ds-bot: earlier copy of task %s not removed: %s', record.title, error?.message ?? error)
    }
  }
}
