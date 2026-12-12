export const OPENING_WAIT_MS = 5000

export function bindOpeningWait(ui, { waitMs = OPENING_WAIT_MS, schedule = setTimeout, clear = clearTimeout, onSlow } = {}) {
  let active = null
  const stop = () => {
    const wait = active
    active = null
    if (wait?.timer != null) clear(wait.timer)
  }
  return {
    begin(pending) {
      stop()
      const wait = { timer: null }
      active = wait
      ui.set(state => ({ ...state, pendingOpen: pending }))
      if (active !== wait || !pending) return
      const timer = schedule(() => {
        if (active !== wait) return
        wait.timer = null
        let held = false
        ui.set(state => {
          held = state.pendingOpen === pending && pending.slow !== true
          return held ? { ...state, pendingOpen: { ...pending, slow: true } } : state
        })
        if (active === wait && held) onSlow?.()
      }, waitMs)
      if (active === wait) wait.timer = timer
      else clear(timer)
    },
    end() {
      stop()
      ui.set(state => (state.pendingOpen === null ? state : { ...state, pendingOpen: null }))
    },
  }
}

export function openingModel({ pending, current, roster }) {
  // 预热完成时，主视图可能仍在显示前一个会话。
  if (!pending || pending.target === undefined || current === pending.target) return null
  const bot = roster?.byId?.[pending.id]
  const room = roster?.roomsById?.[pending.id]
  return {
    id: pending.id,
    name: bot?.name ?? room?.name ?? pending.name ?? '',
    bot,
    group: room !== undefined,
    slow: pending.slow === true,
  }
}
