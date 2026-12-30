// 列表只保留一个已核对的版本。范围切换、断线重连或基准不匹配时，丢弃差量，重新拉取。
export function mergeBoardPage(current, page) {
  if (page?.stats || Array.isArray(page?.cards)) return page
  if (!current || typeof current.version !== 'string' || typeof page?.version !== 'string') return
  if (page.unchanged) return page.version === current.version ? { ...page, cards:current.cards } : undefined
  const { base, patch, ...next } = page
  if (base !== current.version || !Array.isArray(patch) || !Array.isArray(current.cards)) return
  if (!patch.length) return { ...next, cards:current.cards }
  const changed = new Map()
  for (const card of patch) {
    if (typeof card?.id !== 'string' || !card.id || changed.has(card.id)) return
    changed.set(card.id, card)
  }
  const cards = current.cards.map(card => {
    const updated = changed.get(card.id)
    if (!updated) return card
    changed.delete(card.id)
    return updated
  })
  for (const card of changed.values()) cards.push(card)
  return { ...next, cards }
}

// 定时刷新合并到在途读取。主动变更可以抢先刷新一次，连续变更合并，避免慢连接永远读不到结果。
export function observeBoard({ every, request, receive, fail, env = window }) {
  const doc = env.document
  const event = 'ds-bot:board-change'
  let current, pending, disposed = false, queued = false
  function cancel() {
    const job = pending
    if (!job) return
    pending = undefined
    env.clearTimeout(job.timer)
    job.controller.abort()
  }
  function update(force = false, full = false) {
    if (disposed || doc.visibilityState === 'hidden') return
    const priority = Boolean(pending) || full
    if (pending) {
      if (!force) return
      if (pending.priority) { queued = true; return }
      cancel()
    }
    const controller = new AbortController()
    const job = { controller, priority }
    pending = job
    job.timer = env.setTimeout(() => {
      if (job !== pending) return
      cancel()
      queued = false
      fail()
    }, 60000)
    function finish() {
      if (job !== pending) return false
      env.clearTimeout(job.timer)
      pending = undefined
      return true
    }
    function follow() {
      if (!queued) return
      queued = false
      update(true)
    }
    void request(full ? undefined : current?.version, controller.signal).then(page => {
      if (!finish()) return
      const next = mergeBoardPage(current, page)
      if (next) {
        current = next
        receive(next)
      } else if (!full) {
        queued = false
        return update(true, true)
      } else fail()
      follow()
    }, error => {
      if (!finish()) return
      fail(error)
      follow()
    })
  }
  let timer
  // 主动读取后从新时刻安排下一次轮询，避免恰逢旧周期时紧接着再请求一次。
  function restart(force) {
    if (disposed || doc.visibilityState === 'hidden') return
    if (timer !== undefined) env.clearInterval(timer)
    timer = env.setInterval(() => update(), every)
    update(force)
  }
  const refresh = () => restart(true)
  const visibility = () => {
    if (doc.visibilityState === 'hidden') {
      queued = false
      cancel()
      env.clearInterval(timer)
      timer = undefined
    } else restart(false)
  }
  restart(false)
  env.addEventListener(event, refresh)
  doc.addEventListener('visibilitychange', visibility)
  return () => {
    disposed = true
    cancel()
    env.clearInterval(timer)
    env.removeEventListener(event, refresh)
    doc.removeEventListener('visibilitychange', visibility)
  }
}
