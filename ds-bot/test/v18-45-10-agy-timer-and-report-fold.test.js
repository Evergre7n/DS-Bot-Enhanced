import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isNativeAntigravityTimerCall, extractNativeTimerSpec } from '../src/host/local-agents/antigravity.js'
import { promoteOwnTurnTexts } from '../src/client/text.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test('v18.45.10: detects native Antigravity in-turn schedule timer calls while ignoring DS Bot MCP schedule_create', () => {
  assert.equal(
    isNativeAntigravityTimerCall({
      name: 'schedule',
      rawInput: { DurationSeconds: 26346, Prompt: 'V2EX post check at 20:05:28' },
    }),
    true,
  )
  assert.equal(
    isNativeAntigravityTimerCall({
      title: 'Timer: 7h 19m, Prompt: Check V2EX unlock',
      rawInput: {},
    }),
    true,
  )
  assert.equal(
    isNativeAntigravityTimerCall({
      name: 'mcp_dsbot_7dd03a24_schedule_create',
      rawInput: { title: 'V2EX', prompt: 'post' },
    }),
    false,
  )
  const spec = extractNativeTimerSpec({
    name: 'schedule',
    rawInput: { DurationSeconds: 26346, Prompt: 'Run V2EX release post' },
  })
  assert.deepEqual(spec, { durationSeconds: 26346, prompt: 'Run V2EX release post' })
})

test('v18.45.10: promoteOwnTurnTexts folds post-report_to_user meta-receipt notes in foreground user turns while keeping genuine user replies intact', () => {
  // 1) Foreground user turn WITH report_to_user + trailing meta-receipt -> folded into bgTexts!
  const folded = promoteOwnTurnTexts({
    rawTexts: ['三大核心工作区 NTFS 解锁验证与 Space 双号桥接暂停均已完成，已通过 `report_to_user` 通知用户可在 Gemini 桌面端直接挂载工作区，并记入 2026-12-19.md。'],
    isNonUserOwnTurn: false,
    ownBotChat: true,
    inputs: [],
    sessionId: 'bot-1',
    turnHasUserReport: true,
    running: false,
  })
  assert.deepEqual(folded.visibleTexts, [])
  assert.equal(folded.bgTexts.length, 1)

  // 2) Normal foreground user turn without report_to_user -> 100% visible!
  const normal = promoteOwnTurnTexts({
    rawTexts: ['已先备份三大核心工作区的原始权限，完成后通知您。'],
    isNonUserOwnTurn: false,
    ownBotChat: true,
    inputs: [],
    sessionId: 'bot-1',
    turnHasUserReport: false,
    running: false,
  })
  assert.equal(normal.visibleTexts.length, 1)
  assert.deepEqual(normal.bgTexts, [])
})

test('v18.45.10: delivery.js guards steered internal receipts during active foreground user turns from claiming plain text stays in background notes', () => {
  const deliverySrc = readFileSync(fileURLToPath(new URL('../src/host/delivery.js', import.meta.url)), 'utf8')
  assert.ok(deliverySrc.includes('steeringIntoActiveUserTurn'))
  assert.ok(deliverySrc.includes('active foreground user turn whose final reply is already shown directly in the main chat'))
})

test('v18.45.10: LocalAgentAdapter.drain bridges released one-shot native Antigravity timers into persistent DS Bot schedule-create', async () => {
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const createdSchedules = []
  const adapter = Object.create(LocalAgentAdapter.prototype)
  adapter.live = new Map()
  adapter.deps = {
    rt: {
      noteLocalAgentEvent: () => {},
      groupOwners: new Map(),
      chatOwners: new Map([['sess-leadbot', 'bot-leadbot']]),
      scheduleEndpoint: async (ep, body) => {
        createdSchedules.push({ ep, body })
        return { available: true, tasks: [] }
      },
    },
  }
  adapter.hasInteractivePending = () => false
  adapter.hasUrgentHumanPreemption = () => false
  adapter.canParkNativeApproval = () => false
  adapter.recordNativeToolOutcome = async () => {}
  adapter.stageNativeDelivery = async () => undefined
  adapter.nextQueueBoundary = async (lv) => lv.events.shift()
  const live = {
    sessionId: 'sess-leadbot',
    contextKey: 'sess-leadbot',
    route: 'local-antigravity',
    spec: { kind: 'acp', nativeAntigravity: true },
    state: 'running',
    dead: false,
    parked: false,
    inputTurnId: 1,
    engineSession: { acpSessionId: 'agy-1' },
    pending: new Map(),
    queue: [],
    events: [
      { type: 'text', turnId: 1, text: 'All done.' },
      {
        type: 'done',
        turnId: 1,
        reason: 'end_turn',
        releasedNativeTimers: [{ durationSeconds: 26346, prompt: 'Publish V2EX post at 20:05:28' }],
      },
    ],
  }
  const chunks = []
  for await (const ch of adapter.drain(live, { sessionId: 'sess-leadbot' })) {
    chunks.push(ch)
  }
  assert.equal(createdSchedules.length, 1)
  assert.equal(createdSchedules[0].ep, 'schedule-create')
  assert.equal(createdSchedules[0].body.target, 'bot-leadbot')
  assert.equal(createdSchedules[0].body.prompt, 'Publish V2EX post at 20:05:28')
  assert.equal(createdSchedules[0].body.when.kind, 'at')
})
