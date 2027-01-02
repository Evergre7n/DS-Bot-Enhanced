// 回归测试：纯单向留底/只读备案/精度补注/根因已定位（无需回复）不误建任务卡；带真实可执行动作的派单仍必须建卡。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decide } from '../src/host/board-intake.js'

const BOT_REQ = { kind: 'bot', role: 'request' }

test('纯单向留底、只读备案、根因已定位与精度补注（无需回复）归类为 chat 不误建僵尸卡', () => {
  const notices = [
    '【单向留底｜无需回复｜A→B：20:32–20:48 异常纯只读证据已结案】日志已归档至 evidence/20270101.json，无需额外操作。',
    '【模块根因已定位（无需回复）｜A→B】已查清超时来自上游 60s 阈值，原件已入台账第 70 行。',
    '【Phase B-1 跨席联调精度补注（无需回复）｜SPEC-20261231】字段口径维持现有版本，已同步说明文档。',
    '【12:22 巡邮安全转办 · 登录告警提醒｜只读备案】已确认系本人操作，仅作记录无需处理。',
  ]
  for (const text of notices) {
    assert.equal(decide(text, BOT_REQ).kind, 'chat', `should be chat: ${text}`)
  }
})

test('含留底/补注/无需回复字样但带有真实交付动作或明确派单指令时，仍必须按 assign 建卡不漏单', () => {
  const realOrders = [
    '【精度补注（无需回复）】请立即修复 src/auth.js 的空指针缺陷并补充回归测试，完成后提交报告。',
    '【正式派单｜单向留底归档】请把 logs/20270101.jsonl 汇总成日报并输出至 reports/daily.md。',
    '【根因已定位（无需回复）｜A→B】请重跑全量单元测试并提交验证报告。',
  ]
  for (const text of realOrders) {
    assert.equal(decide(text, BOT_REQ).kind, 'assign', `should still assign: ${text}`)
  }
})
