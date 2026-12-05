// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// 全后端统一的上下文窗口容量解析与格式化工具（与 DSH 设置页容量语法完全对齐，采用十进制 SI：1K = 1,000，1M = 1,000,000）。
export const MIN_CONTEXT_WINDOW = 4_096
export const MAX_CONTEXT_WINDOW = 10_000_000

const CAPACITY_PATTERN = /^(\d+(?:\.\d+)?)\s*([km])?$/i
const CAPACITY_SCALE = { k: 1_000, m: 1_000_000 }

export const isValidContextWindow = (value) =>
  Number.isInteger(value) && value >= MIN_CONTEXT_WINDOW && value <= MAX_CONTEXT_WINDOW

const invalidContextWindow = () => Object.assign(
  new Error('Context window must be between 4,096 and 10,000,000 tokens (e.g. 128K, 256K, 1M, or 131072)'),
  { code: 'bot/invalid' },
)

// 将用户输入的整数或 K/M 文本解析为合法的上下文窗口 token 数；留空/null/undefined 返回 undefined（表示清除覆盖、恢复默认）。
export function parseContextWindow(input) {
  if (input === undefined || input === null) return undefined
  if (typeof input === 'number') {
    if (!isValidContextWindow(input)) throw invalidContextWindow()
    return input
  }
  if (typeof input !== 'string') throw invalidContextWindow()
  const trimmed = input.trim().replace(/[,_\s]+/g, '')
  if (trimmed === '') return undefined
  const match = CAPACITY_PATTERN.exec(trimmed)
  if (match === null) throw invalidContextWindow()
  const suffix = match[2]?.toLowerCase()
  const scale = suffix === 'k' || suffix === 'm' ? CAPACITY_SCALE[suffix] : 1
  const scaled = Number(match[1]) * scale
  const rounded = Math.round(scaled)
  if (!Number.isFinite(scaled) || Math.abs(scaled - rounded) >= 1e-6 || !isValidContextWindow(rounded)) {
    throw invalidContextWindow()
  }
  return rounded
}

// 将正整数 token 数格式化为可无损回读的最简可读文本（如 1000000 -> "1M"，200000 -> "200K"，131072 -> "131072"）。
export function formatContextWindow(value) {
  if (!Number.isInteger(value) || value <= 0) return ''
  if (value % CAPACITY_SCALE.m === 0) return `${value / CAPACITY_SCALE.m}M`
  if (value % CAPACITY_SCALE.k === 0) return `${value / CAPACITY_SCALE.k}K`
  return String(value)
}
