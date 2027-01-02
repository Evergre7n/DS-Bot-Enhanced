// 验证 Direct/全引擎宿主中断续办（dsbot-continuation）命中宿主阻塞卡时注入精简恢复引导，严格保留 blocked 真态且不绕过 get/resume。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fakeContext } from './fake-ctx.js'
import { continuationBlockedHint, install as installBoardRuntime } from '../src/host/board-runtime.js'

test('continuationBlockedHint formats host-blocked card ids, reason, doneSteps and openSteps cleanly', () => {
  assert.equal(continuationBlockedHint([]), '')
  const out = continuationBlockedHint([{
    id: 'T-1234567890ab',
    reason: '执行回合中断，请核对已完成的步骤。',
    steps: [{ text: 's0', done: true }, { text: 's1', done: true }, { text: 's2', done: false }],
  }])
  assert.match(out, /\[Task board recovery note\]/)
  assert.match(out, /T-1234567890ab/)
  assert.match(out, /doneSteps=\[0,1\]/)
  assert.match(out, /openSteps=\[2\]/)
  assert.match(out, /get\(id\)/)
  assert.match(out, /resume\(id, outcome\)/)
})

test('beforeModel injects recovery hint only for host-interrupted blocked cards on dsbot-continuation while keeping card status blocked', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsbot-cont-hint-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }))
  const ctx = fakeContext()
  const bots = { a: { id: 'a', name: 'Worker', sessionId: 'a' } }
  const rt = {
    ctx,
    home,
    state: { bots, rooms: {}, exchanges: [], prefs: {} },
    warn: () => {},
    changed: () => {},
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    selfOf: id => id,
    isBotSession: id => Boolean(bots[id]),
    readOnly: () => undefined,
    ownsBoardStorage: () => true,
    boardQueueClear: () => true,
    chatOwners: new Map([['a', 'a']]),
    taskOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    live: new Map(),
    exchangesOf: () => [],
    teamTools: [],
  }
  installBoardRuntime(rt)
  t.after(() => ctx.dispose())

  const who = { botId: 'a', sessionId: 'a' }
  const [card] = await rt.board.store.offer([{
    botId: 'a', source: 'user', sessionId: 'a', inputId: 'in-1', title: '处理核心数据对账', delivery: 'delivered',
  }])
  await rt.board.store.act(who, { id: card.id, action: 'register' })
  await rt.board.store.act(who, { id: card.id, action: 'start' })
  await rt.board.store.act(who, { id: card.id, action: 'plan', steps: ['读取基线', '生成报表', '核验落盘'] })
  await rt.board.store.act(who, { id: card.id, action: 'step', index: 0, outcome: '已读取基线' })
  await rt.board.store.admit(who, {
    id: card.id, sessionId: 'a', inputId: 'in-1', messageId: 'm-1', turn: 7, runId: 'run-7', checkedAt: Date.now(),
  })
  // 模拟宿主重启中断，卡变为 status='blocked'（by='host'，无 blockage）
  await rt.board.store.interrupted('run-7', [card.id], 'restart', false)

  const before = await rt.board.store.get({ user: true }, card.id)
  assert.equal(before.status, 'blocked')

  // 触发 dsbot-continuation 指向 originTurn=7
  const fakeAgent = {
    id: 'a',
    ctx: { tools: { get: name => (name === 'task_board' ? rt.teamTools[0] : undefined) } },
    session: { id: 'a', snapshotEvents: () => [] },
  }
  const prompt = await rt.board.beforeModel(fakeAgent, {
    sessionId: 'a',
    provider: 'deepseek',
    messages: [{
      id: 'cont-1',
      role: 'user',
      content: [{ type: 'text', text: 'Continue after host restart.' }],
      source: { kind: 'dsbot-continuation', version: 1, originTurn: 7 },
    }],
  })
  assert.match(prompt, /\[Task board recovery note\]/)
  assert.match(prompt, new RegExp(card.id))
  assert.match(prompt, /doneSteps=\[0\]/)
  assert.match(prompt, /openSteps=\[1,2\]/)

  // 严禁私自改写状态：卡仍必须严格处于 blocked，由模型经 get -> resume 显式解阻
  const after = await rt.board.store.get({ user: true }, card.id)
  assert.equal(after.status, 'blocked')

  // 负控：普通用户消息（非 dsbot-continuation）不得触发宿主中断恢复提示
  const normalPrompt = await rt.board.beforeModel(fakeAgent, {
    sessionId: 'a',
    provider: 'deepseek',
    messages: [{
      id: 'u-normal',
      role: 'user',
      content: [{ type: 'text', text: '你好' }],
      source: { kind: 'user' },
    }],
  })
  assert.doesNotMatch(normalPrompt, /\[Task board recovery note\]/)
})
