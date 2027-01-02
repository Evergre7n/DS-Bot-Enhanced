// 回归测试：一次性侧通道 ask()（如 memory tidy/review/summary）禁止调用工具、选最低思考档、并在 ACP ephemeral 会话下硬拒绝工具权限请求。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LocalAgentAdapter, ONE_OFF_NO_TOOLS_GUARD, pickLowestEffort } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { SUMMARY_SYSTEM, askSystem, reviewSystem, tidySystem } from '../src/host/memory-copy.js'

test('pickLowestEffort 优先选择最低思考档，不被倒序 efforts[0]=max/high 带偏', () => {
  assert.equal(pickLowestEffort([{ id: 'max' }, { id: 'high' }, { id: 'medium' }, { id: 'low' }]), 'low')
  assert.equal(pickLowestEffort([{ id: 'high' }, { id: 'Minimal' }, { id: 'low' }]), 'Minimal')
  assert.equal(pickLowestEffort([{ id: 'low' }, { id: 'none' }, { id: 'high' }]), 'none')
  assert.equal(pickLowestEffort([{ id: 'none' }, { id: 'off' }, { id: 'low' }]), 'off')
  assert.equal(pickLowestEffort([{ id: 'custom-a' }, { id: 'custom-b' }]), 'custom-a')
  assert.equal(pickLowestEffort([]), undefined)
})

test('adapter.ask() 为 ACP 一次性侧通道前置无工具硬约束并选用最低思考档', async () => {
  const seen = { promptText: '', effort: undefined, openArgs: undefined }
  const session = {
    configOptions: [
      {
        id: 'thought_level',
        category: 'thought_level',
        options: [{ value: 'max' }, { value: 'high' }, { value: 'low' }],
      },
    ],
    _q: [{ type: 'text', text: '{"changes":[]}' }, { type: 'done' }],
    async next() {
      return this._q.shift() ?? new Promise(() => {})
    },
  }
  const engine = {
    async open(_id, args) {
      seen.openArgs = args
      return session
    },
    async prompt(_session, blocks, opts) {
      seen.promptText = blocks.map(b => b.text).join('\n')
      seen.effort = opts.effort
    },
    async closeSession() {},
    async forget() {},
    async close() {},
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'minimax-fake', name: 'Fake MiniMax', command: 'x', args: [] }],
    findExecutable: p => p,
    spawnEngine: () => engine,
    record: () => ({ route: 'local-acp-minimax-fake', model: 'm3.1' }),
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => process.cwd(),
    probeCwd: () => process.cwd(),
    toolsFor: () => [],
  })
  const text = await adapter.ask('s1', {
    route: 'local-acp-minimax-fake',
    model: 'm3.1',
    system: 'Tidy system.',
    prompt: 'The entries: [1] hello',
    kind: 'memory',
  })
  assert.equal(text, '{"changes":[]}')
  assert.equal(seen.openArgs.ephemeral, true)
  assert.equal(seen.effort, 'low')
  assert.ok(seen.promptText.includes(ONE_OFF_NO_TOOLS_GUARD))
  assert.ok(seen.promptText.includes('Tidy system.'))
  assert.ok(seen.promptText.includes('The entries: [1] hello'))
})

test('AcpEngine 对 ephemeral 侧通道会话的所有 session/request_permission（含自有工具）一律拒绝', async () => {
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP' }, { findExecutable: () => undefined })
  const session = engine.sessionFor('dsbot-side-1')
  session.acpSessionId = 'acp-side-1'
  session.ephemeral = true
  const res = await engine.onRequest('session/request_permission', {
    sessionId: 'acp-side-1',
    toolCall: { toolCallId: 'c1', title: 'dsbot:task_board', kind: 'execute' },
    options: [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
    ],
  }, {}, null)
  assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject-1' } })

  const resNoReject = await engine.onRequest('session/request_permission', {
    sessionId: 'acp-side-1',
    toolCall: { toolCallId: 'c2', title: 'run_code', kind: 'execute' },
    options: [{ optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' }],
  }, {}, null)
  assert.deepEqual(resNoReject, { outcome: { outcome: 'cancelled' } })
})

test('memory-copy.js 全部侧通道系统提示词明确禁止调用工具与查磁盘文件', () => {
  for (const text of [
    SUMMARY_SYSTEM,
    askSystem(false),
    askSystem(true),
    reviewSystem({}),
    tidySystem({ who: 'one Bot, MiniMax2', max: 4 }),
  ]) {
    assert.match(text, /do not invoke tools/i)
  }
})
