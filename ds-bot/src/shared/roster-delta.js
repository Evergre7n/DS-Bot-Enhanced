// 团队历史的增量传输。仅处理显式允许的集合，身份、在线状态、权限与密钥视图仍走原通道。
// 宿主只保留最近一份序列化后的对照值。不能保存对源对象的引用，回合列表会原地追加。
const fields = ['bots', 'rooms', 'agents', 'sections', 'models', 'capabilities',
  'exchangeTurns', 'userReportsBySession', 'userReportIndexCoverageBySession', 'closedCards']
const allowed = new Set(fields)
const collection = v => v !== null && typeof v === 'object'

export function createRosterDelta(epoch) {
  let serial = 0, last
  function matches(key) { return Boolean(key && last?.key === key) }

  function encode(value, key) {
    const base = matches(key) ? key : undefined
    const out = { ...value }, changes = {}, tables = new Map()
    let different = false
    for (const field of fields) {
      const source = value[field]
      if (!collection(source)) continue
      const array = Array.isArray(source)
      const before = last?.tables.get(field)
      const prior = before && before.array === array ? before.rows : undefined
      const rows = new Map(), put = [], drop = []
      // 数组空洞在网络上是 null。与完整快照一致，不能按删除条目解释。
      for (const [index, item] of (array ? source.entries() : Object.entries(source))) {
        const id = array ? String(index) : index
        const text = JSON.stringify(item) ?? (array ? 'null' : undefined)
        if (text === undefined && !array) continue
        rows.set(id, text)
        if (!prior?.has(id) || prior.get(id) !== text) put.push([id, item])
      }
      if (prior) {
        for (const id of prior.keys()) if (!rows.has(id)) drop.push(id)
      }
      tables.set(field, { array, rows })
      if (!prior || put.length || drop.length) different = true
      if (!base || !prior || (array && source.length !== prior.size)) continue
      delete out[field]
      // 即使整项被删除也要下发，不能让旧快照继续保留已移除的数据。
      changes[field] = put.length || drop.length ? { put, drop } : null
    }
    if (!last || different || tables.size !== last.tables.size) {
      last = { tables, key: epoch + '.' + (++serial) }
    }
    out.parts = { key: last.key, ...(base ? { base, changes } : {}) }
    return out
  }
  return { matches, encode }
}

// 使用发起请求时捕获的基线。重叠拉取、丢失响应和宿主重启不能拼接不同版本。
export function restoreRoster(reply, prior) {
  if (!reply.parts) return { value: reply, snapshot: reply.unchanged ? prior : undefined }
  const { parts, ...value } = reply
  if (typeof parts.key !== 'string' || !parts.key) throw new Error('Invalid team snapshot')
  if (parts.base !== undefined) {
    if (!prior || prior.key !== parts.base) throw new Error('Missing team snapshot')
    for (const [field, change] of Object.entries(parts.changes)) {
      if (!allowed.has(field) || !collection(prior.data[field]) || Object.hasOwn(value, field)) throw new Error('Invalid team delta')
      const before = prior.data[field]
      if (change === null) value[field] = before
      else {
        const array = Array.isArray(before)
        const next = array ? before.slice() : { ...before }
        if (array && change.drop.length) throw new Error('Invalid team delta length')
        for (const id of change.drop) delete next[id]
        for (const [id, item] of change.put) {
          if (array && (!/^(?:0|[1-9]\d*)$/u.test(id) || Number(id) >= next.length)) throw new Error('Invalid team delta index')
          Object.defineProperty(next, id, { value: item, enumerable: true, writable: true, configurable: true })
        }
        value[field] = next
      }
    }
  }
  const data = Object.fromEntries(fields.filter(k => collection(value[k])).map(k => [k, value[k]]))
  return { value, snapshot: { key: parts.key, data } }
}
