import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { reminderPrompts } from '../src/host/text.js'
import { isScheduleInput } from '../src/host/schedule-lineage.js'

const CHANNEL_SRC = readFileSync(join(import.meta.dirname, '..', 'src', 'host', 'channel.js'), 'utf8')

test('v18.31: consumeOutboxSpecFile never calls sendUser and always routes through sendInternalPatrolWake', () => {
  const start = CHANNEL_SRC.indexOf('async function consumeOutboxSpecFile(')
  const end = CHANNEL_SRC.indexOf('let outboxBusy = false', start)
  assert.ok(start > 0 && end > start, 'consumeOutboxSpecFile block must exist')
  const block = CHANNEL_SRC.slice(start, end)
  assert.equal(block.includes('sendUser('), false, 'consumeOutboxSpecFile MUST NEVER call sendUser (user conversation channel)')
  assert.equal(block.includes('sendInternalPatrolWake('), true, 'consumeOutboxSpecFile must route alerts through sendInternalPatrolWake')
})

test('v18.31: sendInternalPatrolWake uses non-user schedule channel and valid reminder_prompt_json framing', () => {
  const start = CHANNEL_SRC.indexOf('async function sendInternalPatrolWake(')
  const end = CHANNEL_SRC.indexOf('async function consumeOutboxSpecFile(', start)
  assert.ok(start > 0 && end > start, 'sendInternalPatrolWake block must exist')
  const block = CHANNEL_SRC.slice(start, end)
  assert.equal(block.includes("kind: 'schedule'"), true, 'must stamp source.kind = schedule (quiet patrol lane)')
  assert.equal(block.includes("kind: 'user'"), false, 'must never stamp source.kind = user')
  assert.equal(block.includes('sessionController.prompt'), false, 'must never enter human prompt admission')

  const title = '【0-Token 预检红灯唤醒 · OpsTeam 测试】'
  const framed = `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(title)}\n\n${title}\n详情`
  assert.deepEqual(reminderPrompts(framed), [title])
  assert.equal(isScheduleInput({ source: { kind: 'schedule', via: 'platform-alert-outbox' } }, 'session-test'), true)
})
