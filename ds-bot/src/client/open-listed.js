// DSH's main view opens only a Session that its client list already holds; any other id
// throws `sessions.retain: unknown session`. A part the Host made a moment ago, or any part
// before the first list arrives, waits for the list; a newer navigation — through here or
// elsewhere — drops the wait. `begin`/`done` report that wait, so the caller can show the
// Session it asked for instead of leaving the previous one on screen.
export function listedOpener({ list, open, refresh, current, begin, done }) {
  let latest = null
  let waiting = null
  const finish = (request) => {
    waiting = null
    request.unsubscribe?.()
    done?.(request.target)
  }
  const show = (target) => {
    const listed = () => list.getSnapshot().byId?.[target] !== undefined
    // 已在等待同一个 target 时保持幂等，避免 1.5s 名册轮询反复 finish/begin 重置打开态与计时器。
    if (waiting !== null && waiting.target === target && latest?.target === target) {
      if (listed()) {
        finish(waiting)
        open(target)
      }
      return
    }
    const request = { target, unsubscribe: null }
    latest = request
    if (waiting) finish(waiting)
    if (latest !== request) return

    if (listed()) { open(target); return }
    const from = current?.()
    waiting = request
    begin?.(target)
    if (waiting !== request) return

    const check = () => {
      // 订阅方可能已经复制了监听器列表，取消订阅也挡不住那一轮的回调。
      if (waiting !== request) return
      if (current?.() !== from) { finish(request); return }
      if (!listed()) return
      finish(request)
      if (latest === request) open(target)
    }
    const unsubscribe = list.subscribe(check)
    if (waiting !== request) { unsubscribe(); return }
    request.unsubscribe = unsubscribe
    // begin 发布遮罩时，列表也可能已经更新。
    check()
    if (waiting === request) refresh?.()
  }
  show.cancel = () => {
    latest = null
    if (waiting) finish(waiting)
  }
  return show
}
