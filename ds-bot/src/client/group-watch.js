import { historyBudget, pageWeight } from '../shared/history-budget.js'

// 每条回复长度不一。过大的结果照常显示，只是不再由跨会话缓存额外持有。
export function groupCache(bytes = 8 * 1024 * 1024, maxPage = 1024 * 1024, maxRows = 512) {
  const entries = historyBudget(bytes).scope(maxRows)
  return {
    get: entries.get,
    set(key, value) {
      const weight = pageWeight(value, maxPage)
      entries.set(key, value, weight <= maxPage ? weight : Infinity)
    },
  }
}

// 比较宿主送来的 JSON 数据。避免每个可见单元长期保存一份序列化的聊天正文。
export function sameGroupPage(a, b, depth = 0) {
  if (a === b) return true
  if (depth > 40 || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameGroupPage(a[i], b[i], depth + 1)) return false
    return true
  }
  if (Array.isArray(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) if (!Object.hasOwn(b, key) || !sameGroupPage(a[key], b[key], depth + 1)) return false
  return true
}

// 同一单元最多发起一次在途读取。回合封账即解除监听，切回聊天时无需重查整页。
export function followGroup(gate, read, apply) {
  let timer, unsubscribe
  let closed = false, reading = false
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    unsubscribe?.()
  }
  async function tick() {
    if (closed || reading || gate?.isFrozen?.()) return
    clearTimeout(timer)
    reading = true
    let result
    try {
      result = await read()
    } catch {
      // 请求失败保留上次画面，按正常活动频率重试。
      result = null
    } finally {
      reading = false
    }
    if (closed || gate?.isFrozen?.()) return
    if (result != null && !apply(result)) { close(); return }
    if (!closed && !gate?.isFrozen?.()) timer = setTimeout(tick, globalThis.document?.hidden ? 5000 : 1000)
  }
  unsubscribe = gate?.subscribeUnfreeze?.(tick)
  void tick()
  return close
}
