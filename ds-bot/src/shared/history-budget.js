// 各会话保留自己的键。总额按估算的解码体积在整台宿主内共享，超大项只在当前请求中使用。
export function historyBudget(capacity) {
  const recency = new Set()
  let bytes = 0
  const remove = entry => {
    if (entry && recency.delete(entry)) {
      entry.keys.delete(entry.key)
      bytes -= entry.weight
    }
  }
  function scope(limit) {
    const keys = new Map()
    return {
      get(key) {
        const entry = keys.get(key)
        if (!entry) return
        keys.delete(key)
        keys.set(key,entry)
        recency.delete(entry)
        recency.add(entry)
        return entry.value
      },
      set(key, value, weight) {
        remove(keys.get(key))
        if (!Number.isSafeInteger(weight) || weight <= 0 || weight > capacity || limit <= 0) return
        if (keys.size >= limit) remove(keys.values().next().value)
        while (bytes + weight > capacity && recency.size) remove(recency.values().next().value)
        const entry = { key, keys, value, weight }
        keys.set(key,entry)
        recency.add(entry)
        bytes += weight
      },
      clear() { for (const entry of keys.values()) remove(entry) },
    }
  }
  return { scope, get bytes() { return bytes } }
}

// 以字符、二进制和对象开销估算，避免在热路径再序列化整页。超过单项上限立即结束。
export function pageWeight(page, limit) {
  let total = 64
  const seen = new Set()
  function count(value, depth) {
    if (typeof value === 'string') total += 16 + value.length * 2
    else if (value === null || typeof value !== 'object') total += 8
    else if (!seen.has(value)) {
      if (depth > 40) { total = limit + 1; return }
      seen.add(value)
      total += 64
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) total += value.byteLength
      else if (Array.isArray(value)) {
        for (const item of value) {
          total += 8
          count(item,depth + 1)
          if (total > limit) break
        }
      } else {
        for (const key in value) if (Object.hasOwn(value,key)) {
          total += 16 + key.length * 2
          count(value[key],depth + 1)
          if (total > limit) break
        }
      }
    }
  }
  count(page,0)
  return total
}
