// 截断超长上下文模型在回答完毕（如输出 `[PASS]`）后未命中 EOS 停止词而自回归续写出的
// 伪下一轮角色边界（`\nuser\n<USER_REQUEST>...` 或 `[PASS]\n<USER_REQUEST>...`），
// 防止伪造 `<USER_REQUEST>` 落盘污染自身下一轮上下文或污染界面展示。

const RUNAWAY_ROLE_BOUNDARY_RE = /(?:\r?\n|^)[ \t]*(?:user|human)[ \t]*\r?\n<USER_REQUEST>(?:\r?\n|[\s\S])*$/u
const PASS_DIRECT_USER_REQUEST_RE = /^([ \t]*\[PASS\])[ \t]*\r?\n<USER_REQUEST>(?:\r?\n|[\s\S])*$/u

// 仅当末尾后缀可能是 `\nuser\n<USER_REQUEST>` / `\nhuman\n<USER_REQUEST>` / `[PASS]\n<USER_REQUEST>`
// 的不完整前缀时，才暂存该精确前缀字节；所有普通文本零缓冲直通，不改变任何分块边界。
const PARTIAL_SUFFIX_RE = /(?:\r?\n[ \t]*(?:u(?:s(?:e(?:r)?)?)?|h(?:u(?:m(?:a(?:n)?)?)?)?)[ \t]*(?:\r?\n(?:<(?:U(?:S(?:E(?:R(?:_(?:R(?:E(?:Q(?:U(?:E(?:S(?:T(?:>)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?|\r?\n?\[PASS\][ \t]*(?:\r?\n(?:<(?:U(?:S(?:E(?:R(?:_(?:R(?:E(?:Q(?:U(?:E(?:S(?:T(?:>)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?|\r)$/u

export function stripRunawayRoleBoundary(text) {
  if (typeof text !== 'string' || !text.includes('<USER_REQUEST>')) return text
  const passMatch = PASS_DIRECT_USER_REQUEST_RE.exec(text)
  if (passMatch) return passMatch[1]
  const roleMatch = RUNAWAY_ROLE_BOUNDARY_RE.exec(text)
  if (roleMatch) return text.slice(0, roleMatch.index)
  return text
}

function findBoundaryIndex(buffer) {
  if (!buffer.includes('<USER_REQUEST>')) return -1
  const passMatch = PASS_DIRECT_USER_REQUEST_RE.exec(buffer)
  if (passMatch) return passMatch[1].length
  const roleMatch = RUNAWAY_ROLE_BOUNDARY_RE.exec(buffer)
  if (roleMatch) return roleMatch.index
  return -1
}

function pendingTailStart(buffer) {
  // `[PASS]` 出现在开头且总长很短时暂存，等待下一块确认是否紧接 `\nuser\n<USER_REQUEST>` 或 `\n<USER_REQUEST>`
  if (/^[ \t]*\[PASS\][ \t]*$/u.test(buffer)) return 0
  const m = PARTIAL_SUFFIX_RE.exec(buffer)
  return m ? m.index : buffer.length
}

// 流式裁剪器：对逐块到达的 assistant 文本流仅在命中潜在伪边界后缀时暂存，
// 一旦跨 chunk 拼接命中 `\nuser\n<USER_REQUEST>` 或 `[PASS]\n<USER_REQUEST>`，当场截断并屏蔽后续越界块。
export function createRunawayRoleGuard() {
  let pending = ''
  let truncated = false
  let sawAny = false
  return {
    get truncated() { return truncated },
    push(chunk) {
      if (truncated || typeof chunk !== 'string' || chunk.length === 0) return ''
      const combined = pending + chunk
      const cutAt = findBoundaryIndex(combined)
      if (cutAt >= 0) {
        truncated = true
        pending = ''
        const safe = combined.slice(0, cutAt)
        if (safe.length > 0) sawAny = true
        return safe
      }
      const holdFrom = pendingTailStart(combined)
      if (holdFrom >= combined.length) {
        pending = ''
        sawAny = true
        return combined
      }
      const out = combined.slice(0, holdFrom)
      pending = combined.slice(holdFrom)
      if (out.length > 0) sawAny = true
      return out
    },
    flush() {
      if (truncated || pending.length === 0) {
        pending = ''
        return ''
      }
      const cutAt = findBoundaryIndex(pending)
      const out = cutAt >= 0 ? pending.slice(0, cutAt) : pending
      if (cutAt >= 0) truncated = true
      pending = ''
      if (out.length > 0) sawAny = true
      return out
    },
    sawOutput() { return sawAny },
  }
}
