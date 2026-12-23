// M-1：长回合（>=15s）附加最近步骤活跃脉搏，区分“40 分钟真在推进”与“前端看似静止卡死”。
// 抽离至 shared 零外部依赖模块，供 client/activity-row.js 与 node --test 共同复用。
export const LONG_TURN_PULSE_THRESHOLD_MS = 15_000

export function formatLongTurnPulse({ turnStartedAt, lastStepAt, stepCount = 0, nowMs = Date.now(), waitingBg = false } = {}) {
  if (waitingBg) return ''
  if (!Number.isFinite(turnStartedAt) || turnStartedAt <= 0) return ''
  const totalElapsedMs = Math.max(0, nowMs - turnStartedAt)
  if (totalElapsedMs < LONG_TURN_PULSE_THRESHOLD_MS) return ''
  const parts = []
  if (Number.isSafeInteger(stepCount) && stepCount > 0) parts.push(`已推进 ${stepCount} 步`)
  if (Number.isFinite(lastStepAt) && lastStepAt > 0) {
    const agoSec = Math.max(0, Math.floor((nowMs - lastStepAt) / 1000))
    const agoLabel = agoSec < 60
      ? `${agoSec}s 前`
      : (agoSec < 3600 ? `${Math.floor(agoSec / 60)}m ${agoSec % 60}s 前` : `${Math.floor(agoSec / 3600)}h ${Math.floor((agoSec % 3600) / 60)}m 前`)
    parts.push(`最近活跃 ${agoLabel}`)
  }
  return parts.join(' · ')
}
