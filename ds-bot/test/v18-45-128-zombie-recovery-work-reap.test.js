// 验证终态看板卡（done / 超24h cancelled）关联的僵尸 recoveryTurns 与 state.works 被静默退役清理（绝不发幽灵回复、绝不误清活跃卡、24h内取消草稿或 MOSS6 隔离席）。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fakeContext } from './fake-ctx.js'
import { createTaskBoard } from '../src/host/task-board.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installResume } from '../src/host/resume.js'

async function makeFixture(t, { isolatedIds = [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsbot-zombie-reap-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }))
  let clock = Date.now()
  const isoSet = new Set(isolatedIds)
  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 'chief' },
    agy0: { id: 'agy0', name: 'AGY0', sessionId: 'agy0' },
    ds5: { id: 'ds5', name: 'DS5', sessionId: 'ds5' },
    moss6: { id: 'moss6', name: 'MOSS6', sessionId: 'moss6' },
  }
  const boardStore = createTaskBoard({
    home,
    bot: id => bots[id],
    inRoom: () => true,
    isolated: id => isoSet.has(id),
    isolatedOrder: c => c.isolatedOrder === 'direct:agy0:moss6',
    now: () => clock,
  })
  const delivered = []
  const ctx = fakeContext({
    services: {
      agents: new Map(),
      sessions: { flush: async () => true, get: () => undefined },
      sessionQuery: { listSessions: async () => [] },
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots,
      rooms: {},
      exchanges: [],
      prefs: {},
      works: {},
    },
    warn: () => {},
    isLegacyGroupContext: () => false,
    load: async () => {},
    save: async () => {},
    changed: () => {},
    resolveAgent: async () => undefined,
    ensureCapabilities: async () => {},
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => bots[id]?.sessionId ?? id,
    selfOf: id => id,
    isBotSession: id => Boolean(bots[id]),
    readOnly: () => undefined,
    chatOwners: new Map(Object.keys(bots).map(id => [id, id])),
    taskOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map([['old-archived-part', { botId: 'ds5' }]]),
    live: new Map(),
    deliver: async args => { delivered.push(args) },
    board: {
      store: boardStore,
      isPeerWorkTerminal: boardStore.isPeerWorkTerminal,
    },
  }
  return { home, rt, boardStore, delivered, setNow: v => { clock = v } }
}

test('retires zombie recoveryTurns & state.works for done/72h-cancelled cards without sending phantom replies while protecting active & <24h cancelled drafts', async t => {
  const { home, rt, boardStore, delivered } = await makeFixture(t, { isolatedIds: ['moss6'] })
  const now = Date.now()
  const ago78h = now - 78 * 3600_000
  const ago2h = now - 2 * 3600_000

  // 1. 复现 AGY0 -> DS5 78h 前已 done 卡（e50316de）+ 父单 Chief -> AGY0 78h 前已 cancelled 且带 held（3d547537）
  const [doneCard] = await boardStore.offer([{
    botId: 'ds5', issuerId: 'agy0', source: 'bot', sessionId: 'ds5', inputId: 'ex-done-ds5', title: 'BLIND15', delivery: 'delivered',
  }])
  await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: doneCard.id, action: 'register' })
  await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: doneCard.id, action: 'start' })
  const sub = await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, {
    id: doneCard.id, action: 'submit', summary: '完成交付。', evidence: ['file:out.md'],
  })
  await boardStore.act({ botId: 'agy0', sessionId: 'agy0' }, {
    id: doneCard.id, action: 'accept', deliveryId: sub.deliveries.at(-1).id,
  })

  const [oldCancelCard] = await boardStore.offer([{
    botId: 'agy0', issuerId: 'chief', source: 'bot', sessionId: 'agy0', inputId: 'ex-cancel-chief', title: 'Old Chief umbrella', delivery: 'delivered',
  }])
  await boardStore.act({ botId: 'agy0', sessionId: 'agy0' }, { id: oldCancelCard.id, action: 'register' })
  await boardStore.act({ user: true }, { id: oldCancelCard.id, action: 'cancel', reason: 'superseded' })
  const oldCtrl = (await boardStore.get({ user: true }, oldCancelCard.id)).control
  if (oldCtrl) await boardStore.act({ botId: 'agy0', sessionId: 'agy0' }, { id: oldCancelCard.id, action: 'checkpoint', controlId: oldCtrl.id, reason: 'superseded' })

  // 2. 负控 A：2 小时前刚取消且带 held 的草稿卡必须继续受保护（遵循 board-held-replies 契约）
  const [freshCancelCard] = await boardStore.offer([{
    botId: 'ds5', issuerId: 'agy0', source: 'bot', sessionId: 'ds5', inputId: 'ex-fresh-cancel', title: 'Recent cancel draft', delivery: 'delivered',
  }])
  await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: freshCancelCard.id, action: 'register' })
  await boardStore.act({ user: true }, { id: freshCancelCard.id, action: 'cancel', reason: 'stop' })
  const freshCtrl = (await boardStore.get({ user: true }, freshCancelCard.id)).control
  if (freshCtrl) await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: freshCancelCard.id, action: 'checkpoint', controlId: freshCtrl.id, reason: 'stopped' })

  // 3. 负控 B：仍在 doing 的活跃派单必须继续受保护
  const [doingCard] = await boardStore.offer([{
    botId: 'ds5', issuerId: 'agy0', source: 'bot', sessionId: 'ds5', inputId: 'ex-active-doing', title: 'Active doing work', delivery: 'delivered',
  }])
  await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: doingCard.id, action: 'register' })
  await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: doingCard.id, action: 'start' })

  // 4. 负控 C：隔离席 MOSS6 的 done 卡 isPeerWorkTerminal 必须返回 false
  const [isoCard] = await boardStore.offer([{
    botId: 'moss6', issuerId: 'agy0', source: 'bot', sessionId: 'moss6', inputId: 'ex-iso-moss6',
    title: 'Isolated order', delivery: 'delivered', isolatedOrder: 'direct:agy0:moss6',
  }])
  await boardStore.act({ botId: 'moss6', sessionId: 'moss6' }, { id: isoCard.id, action: 'register' })
  await boardStore.act({ botId: 'moss6', sessionId: 'moss6' }, { id: isoCard.id, action: 'start' })
  const isoSub = await boardStore.act({ botId: 'moss6', sessionId: 'moss6' }, {
    id: isoCard.id, action: 'submit', summary: 'done', evidence: ['file:iso.md'],
  })
  await boardStore.act({ botId: 'agy0', sessionId: 'agy0' }, {
    id: isoCard.id, action: 'accept', deliveryId: isoSub.deliveries.at(-1).id,
  })
  assert.equal(boardStore.isPeerWorkTerminal('ex-iso-moss6', 'agy0', 'moss6'), false)
  assert.equal(boardStore.isPeerWorkTerminal('ex-done-ds5', 'agy0', 'ds5'), 'done')
  assert.equal(boardStore.isPeerWorkTerminal('ex-cancel-chief', 'chief', 'agy0'), 'cancelled')
  assert.equal(boardStore.isPeerWorkTerminal('ex-active-doing', 'agy0', 'ds5'), false)

  // 预置 inflight.json（含 2 条僵尸 recoveryTurns：1 条 done + 1 条已归档旧段远古记录；以及 1 条活跃 doing）
  await writeFile(join(home, 'inflight.json'), JSON.stringify({
    turns: {},
    queued: {},
    scheduleRecoveries: {},
    recoveryTurns: [
      { sessionId: 'ds5', record: { botId: 'ds5', turn: 343, since: ago78h, trigger: { role: 'request', exchangeId: 'ex-done-ds5', senderSessionId: 'agy0' } } },
      { sessionId: 'old-archived-part', record: { botId: 'ds5', turn: 12, since: ago78h, trigger: { role: 'request', exchangeId: 'ex-ancient-gone', senderSessionId: 'agy0' } } },
      { sessionId: 'ds5', record: { botId: 'ds5', turn: 440, since: ago2h, trigger: { role: 'request', exchangeId: 'ex-active-doing', senderSessionId: 'agy0' } } },
    ],
  }))

  rt.state.works = {
    'ex-cancel-chief': { from: 'chief', to: 'agy0', at: ago78h, open: ['ex-done-ds5'], held: 'stale 3-day draft', results: [{ id: 'prev', text: 'old' }] },
    'ex-done-ds5': { from: 'agy0', to: 'ds5', parent: 'ex-cancel-chief', at: ago78h, open: [], results: [] },
    'ex-fresh-cancel': { from: 'agy0', to: 'ds5', at: ago2h, open: [], held: 'recent draft must stay', results: [{ id: 'r1', text: 'x' }] },
    'ex-active-doing': { from: 'agy0', to: 'ds5', at: ago2h, open: [], results: [] },
  }

  installHandoffs(rt)
  installResume(rt)
  t.after(() => rt.ctx.dispose())

  // 等待真实启动恢复完成（startupResumeSettled === true）
  for (let i = 0; i < 250 && rt.referencedInflightWorkIds() === null; i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.notEqual(rt.referencedInflightWorkIds(), null, 'startup resume must settle')
  await boardStore.preparePeerWork()
  rt.reconcileLostWorks()

  // 1) AGY0->DS5 (done) 与 Chief->AGY0 (78h cancelled parent) 均已静默清除，且零幽灵回信发往 Chief/AGY0
  assert.equal(rt.state.works['ex-done-ds5'], undefined)
  assert.equal(rt.state.works['ex-cancel-chief'], undefined)
  assert.equal(delivered.length, 0, 'Must NOT send phantom stale held replies for closed/cancelled works')

  // 2) 负控：2h 内取消草稿与活跃 doing 均完好保留
  assert.ok(rt.state.works['ex-fresh-cancel'], 'recent <24h cancelled work with held must stay protected')
  assert.ok(rt.state.works['ex-active-doing'], 'active doing work must stay protected')

  // 3) inflight.json 中 done 与归档远古 recoveryTurns 已自动退役，仅保留活跃 doing 的 recoveryTurn
  await new Promise(r => setTimeout(r, 60))
  const savedInf = JSON.parse(await readFile(join(home, 'inflight.json'), 'utf8'))
  const remIds = (savedInf.recoveryTurns ?? []).map(r => r.record?.trigger?.exchangeId)
  assert.deepEqual(remIds, ['ex-active-doing'])
})

test('reaps 0-delivery done verifiedPeer card (T-2d0497e2c551) + 78h cancelled parent and ancient >72h resumed orphan recoveryTurns while keeping <72h resumed turns', async t => {
  const { home, rt, boardStore, delivered } = await makeFixture(t, { isolatedIds: ['moss6'] })
  const now = Date.now()
  const ago78h = now - 78 * 3600_000
  const ago10h = now - 10 * 3600_000

  // 构造真实 0-delivery verifiedPeer done 卡（类似用户授权状态清理/直接结单后的 T-2d0497e2c551）+ 78h cancelled 父单（T-7eae0676be40）
  const [zeroDelDone] = await boardStore.offer([{
    botId: 'ds5', issuerId: 'agy0', source: 'bot', sessionId: 'ds5', inputId: 'ex-zero-del-done', title: 'BLIND15 T2T4', delivery: 'delivered',
  }])
  await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: zeroDelDone.id, action: 'register' })
  await boardStore.act({ botId: 'ds5', sessionId: 'ds5' }, { id: zeroDelDone.id, action: 'start' })

  const [parentCancel] = await boardStore.offer([{
    botId: 'agy0', issuerId: 'chief', source: 'bot', sessionId: 'agy0', inputId: 'ex-parent-cancel', title: 'Chief umbrella', delivery: 'delivered',
  }])
  await boardStore.act({ botId: 'agy0', sessionId: 'agy0' }, { id: parentCancel.id, action: 'register' })
  await boardStore.act({ user: true }, { id: parentCancel.id, action: 'cancel', reason: 'superseded' })
  const pCtrl = (await boardStore.get({ user: true }, parentCancel.id)).control
  if (pCtrl) await boardStore.act({ botId: 'agy0', sessionId: 'agy0' }, { id: parentCancel.id, action: 'checkpoint', controlId: pCtrl.id, reason: 'superseded' })
  await boardStore.shutdown()

  // 模拟离线状态清理 / 历史直结：将 zeroDelDone 直接置 done 且 deliveries=[]，保留 verifiedPeer 所需的 runs，然后重新冷加载看板
  const boardPath = join(home, 'task-board-v1.json')
  const rawBoard = JSON.parse(await readFile(boardPath, 'utf8'))
  const targetCard = rawBoard.cards.find(c => c.id === zeroDelDone.id)
  assert.ok(targetCard)
  targetCard.status = 'done'
  targetCard.deliveries = []
  targetCard.runs = [{ inputId: 'ex-zero-del-done', checkedAt: ago78h, sessionId: 'ds5', turn: 343 }]
  rawBoard.revision += 1
  await writeFile(boardPath, JSON.stringify(rawBoard))

  const reloadedBoard = createTaskBoard({
    home,
    bot: id => rt.state.bots[id],
    inRoom: () => true,
    isolated: id => id === 'moss6',
    isolatedOrder: c => c.isolatedOrder === 'direct:agy0:moss6',
  })
  rt.board = { store: reloadedBoard, isPeerWorkTerminal: reloadedBoard.isPeerWorkTerminal }

  await reloadedBoard.preparePeerWork()
  // 关键断言：0-delivery done 卡 peerReplyState 必须为 'submitted' 而非 'restricted'，且 openPeerWork({ includeCancelled: true }) 不再产出 done 卡
  assert.equal(reloadedBoard.peerReplyState('ex-zero-del-done', 'agy0', 'ds5'), 'submitted')
  const pendingIds = [...reloadedBoard.pendingPeerWork({ includeCancelled: true })].map(r => r.id)
  assert.ok(!pendingIds.includes('ex-zero-del-done'), 'done card must not be yielded by pendingPeerWork')

  await writeFile(join(home, 'inflight.json'), JSON.stringify({
    turns: {},
    queued: {},
    scheduleRecoveries: {},
    recoveryTurns: [
      { sessionId: 'ds5', record: { botId: 'ds5', turn: 66, since: ago78h, resumed: true, trigger: { role: 'resume', exchangeId: 'resume:ds5:65' } } },
      { sessionId: 'ds5', record: { botId: 'ds5', turn: 77, since: ago78h, resumed: true, trigger: { role: 'request', exchangeId: 'ex-preboard-ancient', senderSessionId: 'agy0' } } },
      { sessionId: 'ds5', record: { botId: 'ds5', turn: 440, since: ago10h, resumed: true, trigger: { role: 'request', exchangeId: 'ex-recent-resumed', senderSessionId: 'agy0' } } },
    ],
  }))

  rt.state.works = {
    'ex-parent-cancel': { from: 'chief', to: 'agy0', at: ago78h, open: ['ex-zero-del-done'], held: 'stale parent draft', results: [{ id: 'r0', text: 'old' }] },
    'ex-zero-del-done': { from: 'agy0', to: 'ds5', parent: 'ex-parent-cancel', at: ago78h, open: [], results: [] },
  }

  installHandoffs(rt)
  installResume(rt)
  t.after(() => rt.ctx.dispose())

  for (let i = 0; i < 250 && rt.referencedInflightWorkIds() === null; i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.notEqual(rt.referencedInflightWorkIds(), null)
  await reloadedBoard.preparePeerWork()
  rt.reconcileLostWorks()

  // 0-delivery done 子卡与 78h cancelled 父卡均彻底清除且零幽灵回信
  assert.equal(rt.state.works['ex-zero-del-done'], undefined)
  assert.equal(rt.state.works['ex-parent-cancel'], undefined)
  assert.equal(delivered.length, 0)

  // >72h 孤儿 resumed recoveryTurns 自动退役，<72h 的 recent resumed 完好保留
  await new Promise(r => setTimeout(r, 60))
  const savedInf = JSON.parse(await readFile(join(home, 'inflight.json'), 'utf8'))
  const remIds = (savedInf.recoveryTurns ?? []).map(r => r.record?.trigger?.exchangeId)
  assert.deepEqual(remIds, ['ex-recent-resumed'])
})
