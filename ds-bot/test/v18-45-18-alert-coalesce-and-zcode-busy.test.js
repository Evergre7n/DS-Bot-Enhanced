// Comprehensive unit & simulation tests for DS Bot v18.45.18:
// 1. In-queue auto-coalescing of queued `platform-alert-outbox` patrol alerts (preserving first arrival ID & queue order,
//    deduplicating repeated bursts, pinning critical/P0 alerts, enforcing 16KB cap, and isolating human/peer/calendar/noCoalesce items).
// 2. Automatic folding of pre-existing multi-item patrol alert backlogs (e.g. 9-item legacy queue -> 1 merged item).
// 3. ZCode zero-progress transient session-busy backoff retry (`backend still busy` / `auto-compaction in progress`) with non-replay safety when progress already occurred.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  isCoalesceablePatrolMessage,
  coalesceOrEnqueuePatrolWake,
  renderPatrolReminderPayload,
} from '../src/host/channel.js'
import {
  AcpEngine,
  isZcodeTransientBusyError,
} from '../src/host/local-agents/acp.js'

function createMockAgentInbox(initialNextTurn = []) {
  const queue = [...initialNextTurn]
  const orderMap = new Map()
  let seq = 1
  for (const m of queue) orderMap.set(m.id, seq++)

  const inbox = {
    get nextTurn() {
      return queue
    },
    orderOf(id) {
      return orderMap.get(id)
    },
    replace(id, newMsg) {
      const idx = queue.findIndex(m => m.id === id)
      if (idx < 0) return false
      const prevId = queue[idx].id
      queue[idx] = newMsg
      if (newMsg.id !== prevId) {
        orderMap.delete(prevId)
        orderMap.set(newMsg.id, seq++)
      }
      return true
    },
    remove(id) {
      const idx = queue.findIndex(m => m.id === id)
      if (idx < 0) return false
      queue.splice(idx, 1)
      orderMap.delete(id)
      return true
    },
  }
  return {
    session: { id: 'session-test-seat' },
    inbox,
    followup(msg) {
      queue.push(msg)
      if (!orderMap.has(msg.id)) orderMap.set(msg.id, seq++)
    },
  }
}

test('v18.45.18 [Queue Coalesce]: 24 burst gateway alerts coalesce in-place into 1 queued item, preserving original ID, arrival order, critical pinning, and non-alert messages', () => {
  const humanMsg = {
    id: 'msg-human-1',
    content: [{ type: 'text', text: '请先看下网关状态' }],
    source: { kind: 'user', rpcId: 'rpc-1' },
  }
  const peerMsg = {
    id: 'msg-peer-leadbot',
    content: [{ type: 'text', text: '收到回复: LeadBot 审批通过' }],
    source: { kind: 'bot', role: 'reply', fromId: 'bot-leadbot', exchangeId: 'ex-1' },
  }
  const userScheduleMsg = {
    id: 'msg-cal-1',
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "每日 09:00 早报"\n\n生成早报' }],
    source: { kind: 'schedule', scheduleId: 'sched-daily-9am' },
  }

  const agent = createMockAgentInbox([humanMsg])

  // 1st alert arrives while seat is busy -> appended as 1st patrol item
  const r1 = coalesceOrEnqueuePatrolWake(agent, {
    text: '【实时接警 · model-single-leg · warn】\n- 标题：model-alpha single leg',
    alertId: 'ztp-1',
    unifySchedule: true,
  })
  assert.equal(r1.coalesced, false)
  const firstPatrolId = r1.messageId
  const firstPatrolOrder = agent.inbox.orderOf(firstPatrolId)
  assert.ok(firstPatrolId)

  // Peer message and user calendar schedule arrive after the 1st patrol alert
  agent.followup(peerMsg)
  agent.followup(userScheduleMsg)

  // 23 more burst alerts arrive (including 8 identical duplicates of model-alpha and 1 critical P0 all-legs-down at #20)
  for (let i = 2; i <= 24; i += 1) {
    const isDup = i <= 9
    const isCrit = i === 20
    const txt = isCrit
      ? '【实时接警 · model-all-legs-down · critical】\n- 标题：[P0] model-flagship all legs down\n- 详情：0 healthy legs'
      : (isDup
          ? '【实时接警 · model-single-leg · warn】\n- 标题：model-alpha single leg'
          : `【实时接警 · model-single-leg · warn】\n- 标题：model-extra-${i} single leg`)
    const res = coalesceOrEnqueuePatrolWake(agent, {
      text: txt,
      alertId: `ztp-${i}`,
      unifySchedule: true,
    })
    assert.equal(res.coalesced, true)
    assert.equal(res.messageId, firstPatrolId, 'In-place replace must strictly preserve the first pending patrol message ID')
  }

  // Non-coalesceable administrative broadcast (`noCoalesce: true`) must NOT merge into patrol alerts
  const adminRes = coalesceOrEnqueuePatrolWake(agent, {
    text: '【部门专函】请启动发布前品牌核验',
    alertId: 'admin-broadcast-1',
    noCoalesce: true,
  })
  assert.equal(adminRes.coalesced, false)
  assert.notEqual(adminRes.messageId, firstPatrolId)

  // Final queue layout must be exact: [humanMsg, mergedPatrol, peerMsg, userScheduleMsg, adminBroadcast] (5 items instead of 28!)
  const q = agent.inbox.nextTurn
  assert.equal(q.length, 5)
  assert.equal(q[0].id, 'msg-human-1')
  assert.equal(q[1].id, firstPatrolId)
  assert.equal(agent.inbox.orderOf(firstPatrolId), firstPatrolOrder, 'Original arrival priority order must never drift')
  assert.equal(q[2].id, 'msg-peer-leadbot')
  assert.equal(q[3].id, 'msg-cal-1')
  assert.equal(q[4].id, adminRes.messageId)

  const mergedText = q[1].content[0].text
  assert.ok(mergedText.length <= 16_000, `Merged alert must obey 16KB cap (got ${mergedText.length})`)
  assert.match(mergedText, /实时接警自动合并 · 共 24 条（16 类，高优 1 条）/)
  assert.match(mergedText, /\[高优置顶\].*model-all-legs-down/)
  assert.match(mergedText, /\[重复 ×9\].*model-single-leg/)
  assert.match(mergedText, /早前非高优折叠/)
  // Critical item must appear BEFORE normal detail items
  assert.ok(mergedText.indexOf('model-flagship all legs down') < mergedText.indexOf('model-extra-24'))
})

test('v18.45.18 [Backlog Fold]: pre-existing 9-item legacy patrol queue folds cleanly down to 1 item on agent open', () => {
  const legacyItems = []
  for (let i = 1; i <= 9; i += 1) {
    legacyItems.push({
      id: `legacy-patrol-${i}`,
      content: [{
        type: 'text',
        text: `[SCHEDULE REMINDER]\nreminder_prompt_json: "【实时接警 · model-single-leg · warn】"\n\n【实时接警 · model-single-leg · warn】\n- 标题：legacy-slot-${i <= 5 ? 'same' : i}`,
      }],
      source: {
        kind: 'schedule',
        via: 'platform-alert-outbox',
        alertId: `legacy-aid-${i}`,
      },
    })
  }
  const peerBetween = {
    id: 'peer-keep-me',
    content: [{ type: 'text', text: '同事消息不许丢' }],
    source: { kind: 'bot', role: 'request', fromId: 'bot-1' },
  }
  const agent = createMockAgentInbox([legacyItems[0], legacyItems[1], peerBetween, ...legacyItems.slice(2)])
  assert.equal(isCoalesceablePatrolMessage(peerBetween), false)
  assert.equal(isCoalesceablePatrolMessage(legacyItems[0]), true)

  const folded = coalesceOrEnqueuePatrolWake(agent, null)
  assert.equal(folded.coalesced, true)
  assert.equal(folded.messageId, 'legacy-patrol-1')
  assert.equal(folded.totalRawCount, 9)
  assert.equal(folded.removedDuplicates, 8)
  assert.equal(agent.inbox.nextTurn.length, 2)
  assert.equal(agent.inbox.nextTurn[0].id, 'legacy-patrol-1')
  assert.equal(agent.inbox.nextTurn[1].id, 'peer-keep-me')
  assert.match(agent.inbox.nextTurn[0].content[0].text, /共 9 条（5 类）/)
})

test('v18.45.18 [Cap Guard]: extreme 80-alert storm stays strictly under 16,000 chars while retaining all critical alerts', () => {
  const entries = []
  for (let i = 0; i < 80; i += 1) {
    entries.push({
      text: `【实时接警 · ${i % 25 === 0 ? 'model-all-legs-down · critical' : 'model-single-leg · warn'}】\n- 编号：#${i}\n- 详情：${'x'.repeat(420)}`,
      count: 1,
      alertIds: [`storm-${i}`],
    })
  }
  const rendered = renderPatrolReminderPayload(entries)
  assert.ok(rendered.framedText.length <= 16_000, `Expected <= 16000 chars, got ${rendered.framedText.length}`)
  assert.equal(rendered.criticalCount, 4)
  for (const critIdx of [0, 25, 50, 75]) {
    assert.match(rendered.framedText, new RegExp(`编号：#${critIdx}\\b`))
  }
})

test('v18.45.18 [ZCode Busy Retry]: AcpEngine retries zero-progress ZCode session-busy rejections and never replays after mid-turn progress', async () => {
  assert.equal(
    isZcodeTransientBusyError(new Error('Internal error: zcode send failed: backend still busy after 150s (A prompt is already running for this session)')),
    true,
  )
  assert.equal(
    isZcodeTransientBusyError(new Error('Internal error: zcode send failed: backend auto-compaction in progress (A prompt is already running for this session)')),
    true,
  )
  assert.equal(
    isZcodeTransientBusyError(Object.assign(new Error('ZCode did not produce a verified reply after reading its required documents.'), { code: 'LOCAL_AGENT_PERMISSION' })),
    false,
  )
  assert.equal(
    isZcodeTransientBusyError(new Error('401 Unauthorized: invalid api key')),
    false,
  )

  const engine = new AcpEngine('local-acp-agent-zcode-test', { name: 'ZCode', nativeZcode: true }, () => undefined)
  engine.openCodeIsolated = true
  engine.openCodeContext = 'session-zcode-gatewaybot'
  engine.zcodeBusyRetryDelaysMs = [15, 25, 40]
  engine.acpStreamStallTimeoutMs = 2_000

  let attempts = 0
  const fakePeer = {
    request: async (method, _params, opts) => {
      if (method === 'session/prompt') {
        attempts += 1
        if (attempts <= 2) {
          opts?.onReply?.(attempts, false)
          const err = new Error('Internal error\nzcode send failed: backend still busy after 150s (A prompt is already running for this session)')
          err.code = -32603
          throw err
        }
        opts?.onReply?.(attempts, true)
        return { stopReason: 'end_turn' }
      }
      return {}
    },
    notify: () => {},
  }
  engine.peer = fakePeer
  engine.ensure = async () => fakePeer

  const session = engine.sessionFor('session-zcode-gatewaybot')
  engine.sessions.set('session-zcode-gatewaybot', session)
  session.acpSessionId = `sess_${randomUUID().replace(/-/g, '')}`
  session.zcodeCatalogueVerified = true
  session.nativePermission = { preset: 'workspace-write', mode: 'bypassPermissions', verifiedAt: Date.now() }
  session.configOptions = [{ id: 'mode', category: 'mode', currentValue: 'bypassPermissions' }]

  const events = []
  session.push = ev => events.push(ev)

  await engine.prompt(session, [{ type: 'text', text: '收到回复: LeadBot 请继续' }], {})
  assert.equal(attempts, 3, 'Must retry twice on zero-progress backend busy and succeed on attempt 3')
  assert.equal(events.some(e => e.type === 'error'), false)
  assert.equal(events.some(e => e.type === 'done' && e.reason === 'end_turn'), true)

  // Negative safety test: if tool progress already occurred in the attempt, NEVER replay the prompt on error!
  let unsafeAttempts = 0
  const midTurnPeer = {
    request: async (method, _params, opts) => {
      if (method === 'session/prompt') {
        unsafeAttempts += 1
        session.acpAttemptProgress.toolEvents += 1
        opts?.onReply?.(unsafeAttempts, false)
        throw new Error('zcode send failed: backend still busy after 150s (A prompt is already running for this session)')
      }
      return {}
    },
    notify: () => {},
  }
  engine.peer = midTurnPeer
  engine.ensure = async () => midTurnPeer
  events.length = 0
  await engine.prompt(session, [{ type: 'text', text: 'do side-effecting write' }], {})
  assert.equal(unsafeAttempts, 1, 'Must NOT replay prompt once tool/text progress occurred')
  assert.equal(events.some(e => e.type === 'error'), true)
})

test('single alerts keep the exact body across the old text limit, including unmerged deliveries', () => {
  const agent = createMockAgentInbox()
  for (const n of [2399, 2400, 2401, 2448, 2743, 2763, 16384]) {
    const text = 'a'.repeat(n - 4) + '\u{1f4cc}结尾'
    const r = coalesceOrEnqueuePatrolWake(agent, { text, alertId: String(n), noCoalesce: true })
    const item = agent.inbox.nextTurn.at(-1)
    assert.equal(item.id, r.messageId)
    assert.equal(item.source.kind, 'schedule')
    assert.equal(item.source.noCoalesce, true)
    assert.equal(item.content[0].text.split('\n\n').slice(1).join('\n\n') === text, true, String(n))
  }
  assert.equal(agent.inbox.nextTurn.length, 7)
})

test('alerts sharing a long prefix keep distinct tails and exact repeats keep their references', () => {
  const agent = createMockAgentInbox()
  const prefix = '告警\n' + 'a'.repeat(2759)
  for (const [i, suffix] of ['甲', '乙', '甲'].entries()) {
    coalesceOrEnqueuePatrolWake(agent, { text: prefix + suffix, alertId: 'a-' + i })
    assert.equal(agent.inbox.nextTurn.length, 1)
    assert.ok(agent.inbox.nextTurn[0].content[0].text.includes(prefix + suffix))
  }
  const msg = agent.inbox.nextTurn[0]
  assert.equal(msg.source.coalescedCount, 3)
  assert.equal(msg.source.coalescedUniqueCount, 2)
  assert.ok(msg.content[0].text.includes(prefix + '乙'))
  assert.deepEqual(msg.source.coalescedEntries.find(e => e.count === 2).alertIds, ['a-0', 'a-2'])
})

test('overflow keeps earlier queue positions on arrival and restart, and a later short alert still merges', () => {
  const agent = createMockAgentInbox()
  const first = '[P0]\n' + 'a'.repeat(9200) + '甲'
  const second = '[P0]\n' + 'b'.repeat(7200) + '乙'
  const a = coalesceOrEnqueuePatrolWake(agent, { text: first, alertId: 'alert-A' })
  const user = { id: 'user', source: { kind: 'user' } }
  agent.followup(user)
  const b = coalesceOrEnqueuePatrolWake(agent, { text: second, alertId: 'alert-B' })
  const c = coalesceOrEnqueuePatrolWake(agent, { text: 'short', alertId: 'alert-C' })
  assert.equal(b.coalesced, false)
  assert.equal(c.messageId, b.messageId)
  const q = agent.inbox.nextTurn
  assert.deepEqual(q.map(m => m.id), [a.messageId, user.id, b.messageId])
  assert.ok(q[0].content[0].text.endsWith(first))
  assert.ok(q[2].content[0].text.includes(second))
  assert.deepEqual(q[2].source.coalescedAlertIds, ['alert-B', 'alert-C'])
  const restored = createMockAgentInbox(structuredClone(q))
  assert.equal(coalesceOrEnqueuePatrolWake(restored, null).mutated, false)
  assert.deepEqual(restored.inbox.nextTurn, q)
})

test('storm preserves all alert bodies and identifiers even for folded normals and repeated alerts', () => {
  for (const same of [true, false]) {
    const agent = createMockAgentInbox()
    const body = i => same ? '重复告警' : '异常\n' + 'a'.repeat(60) + '独立结尾-' + i + '。'
    for (let i = 0; i < 80; i += 1) {
      coalesceOrEnqueuePatrolWake(agent, { text: body(i), alertId: 'alert-' + i })
    }
    const q = agent.inbox.nextTurn
    const items = q.flatMap(m => m.source.coalescedEntries)
    const ids = items.flatMap(e => e.alertIds)
    assert.equal(ids.length, 80)
    assert.equal(items.reduce((s, e) => s + e.count, 0), 80)
    for (let i = 0; i < 80; i += 1) {
      assert.ok(ids.includes('alert-' + i))
      assert.ok(q.some(m => m.content[0].text.includes(body(i))))
    }
    assert.ok(q.every(m => m.content[0].text.length <= 16000))
  }
})

test('a failed in-place replacement leaves the original intact and queues the entire incoming body', () => {
  const agent = createMockAgentInbox()
  coalesceOrEnqueuePatrolWake(agent, { text: 'first', alertId: 'a' })
  agent.inbox.replace = () => false
  const text = 'b'.repeat(2763)
  coalesceOrEnqueuePatrolWake(agent, { text, alertId: 'b' })
  const q = agent.inbox.nextTurn
  assert.equal(q.length, 2)
  assert.ok(q[0].content[0].text.endsWith('first'))
  assert.ok(q[1].content[0].text.endsWith(text))
})
