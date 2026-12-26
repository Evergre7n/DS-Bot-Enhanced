// Regression tests for DS Bot Enhanced v18.45.45:
// A stopped or settled background task leaves chatOwners before its final turn/end lands. resume.js used to
// return early for non-Bot sessions, so the running-turn note for that last turn stayed in inflight.json forever
// (a ghost turn that read as a 40-minute stall and could be offered to restart recovery).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SRC = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/host/resume.js'), 'utf8').replace(/\r\n/g, '\n')

function nonBotBranch() {
  const start = SRC.indexOf('    if (!rt.isBotSession(id)) {\n')
  assert.ok(start > 0, 'non-Bot-session branch must be a block, not an early bare return')
  const end = SRC.indexOf('\n    }\n', start)
  return SRC.slice(start, end + 6)
}

// Evaluate the shipped branch against a tiny harness that mirrors the closure it runs in.
function runBranch(isBot, event, note) {
  const turns = { s1: note }
  const removed = []
  const update = (id, change) => { if (change(turns[id]) === undefined) { removed.push(id); delete turns[id] } }
  const rt = { isBotSession: () => isBot }
  const id = 's1'
  const body = nonBotBranch()
  new Function('rt', 'id', 'event', 'turns', 'update', `(() => {\n${body}\n})()`)(rt, id, event, turns, update)
  return removed
}

test('v18.45.45: no bare early return for non-Bot sessions remains', () => {
  assert.equal(SRC.includes('    if (!rt.isBotSession(id)) return\n    const retained = scheduleRecoveries[id]'), false)
})

test('v18.45.45: a stopped task final turn/end drops its running-turn note', () => {
  const end = (reason) => ({ type: 'turn/end', data: { turn: 1, reason } })
  assert.deepEqual(runBranch(false, end({ kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot: task stopped' } }), { turn: 1 }), ['s1'])
  assert.deepEqual(runBranch(false, end({ kind: 'completed' }), { turn: 1 }), ['s1'])
  assert.deepEqual(runBranch(false, end({ kind: 'error', error: { code: '429' } }), { turn: 1 }), ['s1'])
})

test('v18.45.45: shutdown disposals, interrupted schedule turns, other turns and other events stay noted', () => {
  const end = (reason, turn = 1) => ({ type: 'turn/end', data: { turn, reason } })
  assert.deepEqual(runBranch(false, end({ kind: 'aborted', reason: { kind: 'disposed' } }), { turn: 1 }), [])
  assert.deepEqual(runBranch(false, end({ kind: 'interrupted' }), { turn: 1, scheduleOrigin: { messageId: 'm' } }), [])
  assert.deepEqual(runBranch(false, end({ kind: 'completed' }, 2), { turn: 1 }), [])
  assert.deepEqual(runBranch(false, { type: 'turn/start', data: { turn: 1 } }, { turn: 1 }), [])
  assert.deepEqual(runBranch(false, end({ kind: 'completed' }), undefined), [])
})
