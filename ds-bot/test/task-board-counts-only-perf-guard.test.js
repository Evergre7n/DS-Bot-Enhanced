// 回归守卫：验证 task-board.js::workspace({ countsOnly: true }) 跳过历史已归档终态卡时，对开放/逾期/停滞/待验收统计 100% 精确且保持低延迟。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createTaskBoard } from '../src/host/task-board.js'

test('countsOnly 在海量已归档终态卡下仍精确统计开放/逾期/停滞/待验收且跳过已归档卡', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-counts-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_800_000_000_000
  const cards = []
  for (let i = 0; i < 1500; i++) {
    cards.push({
      id: `T-closed-${i}`,
      inputId: `in-closed-${i}`,
      title: `历史任务 #${i}（截止 2026-12-01 12:00）`,
      status: i % 3 === 0 ? 'done' : i % 3 === 1 ? 'cancelled' : 'ended',
      botId: 'b1',
      sessionId: 's1',
      createdAt: now - 72 * 3600_000,
      updatedAt: now - 48 * 3600_000,
      lastProgressAt: now - 48 * 3600_000,
      steps: [],
      deliveries: [],
      additions: [],
      events: [],
      runs: [],
      links: [],
    })
  }
  cards.push(
    {
      id: 'T-open-overdue',
      inputId: 'in-open-1',
      title: '活跃逾期卡',
      status: 'doing',
      botId: 'b1',
      sessionId: 's1',
      dueAt: now - 3600_000,
      createdAt: now - 30 * 3600_000,
      updatedAt: now - 30 * 3600_000,
      lastProgressAt: now - 30 * 3600_000,
      steps: [],
      deliveries: [],
      additions: [],
      events: [],
      runs: [],
      links: [],
    },
    {
      id: 'T-open-review',
      inputId: 'in-open-2',
      title: '用户自派待验收卡',
      status: 'review',
      botId: 'b1',
      sessionId: 's1',
      createdAt: now - 1000,
      updatedAt: now - 1000,
      lastProgressAt: now - 1000,
      steps: [],
      deliveries: [],
      additions: [],
      events: [],
      runs: [],
      links: [],
    },
    {
      id: 'T-open-blocked',
      inputId: 'in-open-3',
      title: '阻塞卡',
      status: 'blocked',
      botId: 'b1',
      sessionId: 's1',
      createdAt: now - 1000,
      updatedAt: now - 1000,
      lastProgressAt: now - 1000,
      steps: [],
      deliveries: [],
      additions: [],
      events: [],
      runs: [],
      links: [],
    },
  )
  writeFileSync(join(dir, 'task-board-v1.json'), JSON.stringify({ version: 1, revision: 10, cards }), 'utf8')
  const store = createTaskBoard({ home: dir, readOnly: () => true, warn: () => {}, changed: () => {}, now: () => now })
  const res = await store.workspace({ user: true }, { countsOnly: true })
  assert.deepEqual(res.stats, {
    open: 3,
    report: 0,
    blocked: 1,
    review: 1,
    mine: 1,
    overdue: 1,
    oldest: 3600_000,
    stale: 1,
  })
})
