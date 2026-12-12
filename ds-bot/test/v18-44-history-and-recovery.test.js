import assert from 'node:assert/strict'
import test from 'node:test'
import { win32 } from 'node:path'
import { findEngineExecutable, isStoreCodex } from '../src/host/local-agents/discover.js'
import { inspectScheduleHistory } from '../src/host/schedule-lineage.js'

test('Codex accepts the official package only inside the system app directory for this architecture', () => {
  const root = win32.join('D:\\', 'Programs', 'WindowsApps')
  const binary = arch => win32.join(root, 'OpenAI.Codex_1.2.3.4_' + arch + '__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe')
  for (const arch of ['arm64', 'x64']) {
    const path = binary(arch)
    assert.equal(isStoreCodex(path, root, arch), true)
    assert.equal(isStoreCodex(path.toUpperCase(), root, arch), true)
    assert.equal(isStoreCodex(path.replace('WindowsApps', 'LocalApps'), root, arch), false)
    assert.equal(isStoreCodex(path.replace('2p2nqsd0c76g0', 'other'), root, arch), false)
    assert.equal(isStoreCodex(path + '.cmd', root, arch), false)
  }
  assert.equal(isStoreCodex(binary('x64'), root, 'arm64'), false)
  const spec = { kind: 'codex', id: 'codex-cli', command: 'codex' }
  const custom = win32.join('D:\\', 'tools', 'codex.cmd')
  assert.equal(findEngineExecutable(spec, () => custom), custom)
  assert.equal(findEngineExecutable(spec, () => undefined), undefined)
})

function history(reason, index = {}) {
  const sessionId = 'example'
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'original', source: { kind: 'schedule' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { id: 'retry', source: {
      kind: 'dsbot-continuation', sourceClass: 'schedule', sessionId, version: 1, previousTurn: 1, originTurn: 1,
    } } },
    { type: 'turn/end', data: { turn: 2, reason } },
  ]
  return inspectScheduleHistory(events, sessionId, { pending: [], checkpoints: new Map(), ...index })
}

test('a failed continuation is held for review without persisting its error text', () => {
  const { failed, settled } = history({ kind: 'error', error: { code: 'NATIVE_CONTINUATION_UNVERIFIED', message: 'sample details' } })
  assert.equal(settled.size, 0)
  assert.deepEqual(failed.get('original'), { originTurn: 1, turn: 2, inputId: 'retry', code: 'NATIVE_CONTINUATION_UNVERIFIED' })
  assert.equal(history({ kind: 'error', error: { message: 'unpaired continuation tool result' } }).failed.get('original').code, 'UNPAIRED_TOOL_RESULT')
  assert.equal(history({ kind: 'error', error: { code: 'free form details' } }).failed.get('original').code, 'UNKNOWN')
})

test('a completed continuation settles both inputs but a live checkpoint prevents a final decision', () => {
  const result = history({ kind: 'completed' })
  assert.deepEqual([...result.settled], ['original', 'retry'])
  assert.equal(result.failed.size, 0)
  const checkpoints = new Map([['test', { state: 'attempting', originalInputIds: ['original'] }]])
  for (const kind of ['error', 'completed']) {
    const held = history({ kind }, { checkpoints })
    assert.equal(held.settled.size, 0)
    assert.equal(held.failed.size, 0)
  }
})
