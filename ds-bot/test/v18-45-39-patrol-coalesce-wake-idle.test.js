import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coalesceOrEnqueuePatrolWake } from '../src/host/channel.js'

function makeFakeAgent({ phaseKind = 'idle', initialNextTurn = [] } = {}) {
  const nextTurn = [...initialNextTurn]
  let wakes = 0
  return {
    status: phaseKind === 'idle' ? 'idle' : 'running',
    phase: { kind: phaseKind },
    inbox: {
      nextTurn,
      replace(id, msg) {
        const idx = nextTurn.findIndex(m => m.id === id)
        if (idx < 0) return false
        nextTurn[idx] = msg
        return true
      },
      remove(id) {
        const idx = nextTurn.findIndex(m => m.id === id)
        if (idx >= 0) nextTurn.splice(idx, 1)
      },
    },
    followup(msg) {
      nextTurn.push(msg)
      if (this.phase.kind === 'idle') this.wakeDriver()
    },
    wakeDriver() { wakes += 1 },
    get wakes() { return wakes },
  }
}

const existingPatrol = {
  id: 'patrol-1',
  role: 'user',
  content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "Alert 1"\n\nAlert 1 detail' }],
  source: { kind: 'schedule', via: 'platform-alert-outbox', coalescedCount: 1 },
}

test('coalesceOrEnqueuePatrolWake wakes idle agent immediately after in-place inbox.replace', () => {
  const agent = makeFakeAgent({ phaseKind: 'idle', initialNextTurn: [existingPatrol] })
  const res = coalesceOrEnqueuePatrolWake(agent, { text: 'Alert 2 detail', alertId: 'a-2' })
  assert.equal(res.coalesced, true)
  assert.equal(res.totalRawCount, 2)
  assert.equal(agent.wakes, 1)
  assert.equal(agent.inbox.nextTurn.length, 1)
})

test('coalesceOrEnqueuePatrolWake does not spuriously wake already-running agent', () => {
  const agent = makeFakeAgent({ phaseKind: 'running', initialNextTurn: [existingPatrol] })
  const res = coalesceOrEnqueuePatrolWake(agent, { text: 'Alert 2 detail', alertId: 'a-2' })
  assert.equal(res.coalesced, true)
  assert.equal(agent.wakes, 0)
})

test('fold-only coalesce (incoming=null) folds backlog without waking idle agent', () => {
  const existing2 = { ...existingPatrol, id: 'patrol-2' }
  const agent = makeFakeAgent({ phaseKind: 'idle', initialNextTurn: [existingPatrol, existing2] })
  const res = coalesceOrEnqueuePatrolWake(agent, null)
  assert.equal(res.coalesced, true)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(agent.wakes, 0)
})
