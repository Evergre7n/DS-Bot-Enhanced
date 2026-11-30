import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ReactLoopInbox as Inbox } from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { install as installBuiltinPacks } from '../src/host/builtin-packs.js'
import { install as installPrompt, antigravityStartupContext } from '../src/host/prompt.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installTools } from '../src/host/tools.js'
import { compactToolsForAntigravity, flattenSchema } from '../src/host/local-agents/mcp.js'
import { installLocale, t } from '../src/client/i18n.js'
import { fakeContext } from './fake-ctx.js'

test('Chinese i18n exposes exact strings for multi-Main-Bot opt-in queue-jump and Dual AGY Account Slots', (tTest) => {
  const dicts = new Map()
  const off = installLocale({
    dicts,
    getLocale: () => ({ active: 'zh', locales: [{ id: 'en' }, { id: 'zh' }] }),
    register: (ns, lang, dict) => {
      if (!dicts.has(ns)) dicts.set(ns, new Map())
      dicts.get(ns).set(lang, dict)
      return () => {}
    },
    bind: ns => key => dicts.get(ns)?.get('zh')?.[key] ?? key,
  })
  tTest.after(() => off())
  assert.equal(t('Allow Main Bot messages to jump the queue'), '允许主 Bot 消息插队')
  assert.equal(
    t('When on, every Main Bot knows this is available and can choose per message whether to jump ahead of other Bots and scheduled tasks, right after your own messages.'),
    '开启后，所有主 Bot 会知晓该能力，并可在每次发信时自主选择是否插队（排在普通同事与定时任务之前，仅次于你的直接消息）。',
  )
  assert.equal(t('Main Bot priority'), '主 Bot 插队')
  assert.equal(t('Account slot'), '槽位')
  assert.equal(t('Active slot'), '当前')
  assert.equal(t('Save current'), '存入当前')
})

test('All 3 Main Bots (Chief, LeadBot2, OpsBot1) — and ONLY Main Bots — are informed when switch is ON across Direct API and Antigravity prompts, frozen per turn', (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())

  const mainBotIds = [
    'session-a28ec917-43f6-4922-bb3e-304e17925fc5', // Chief
    'session-247cb099-94b7-4784-b644-5e354accd0ab', // LeadBot2
    'session-2714e822-576a-4f66-932f-58b800733a44', // OpsBot1
  ]
  const state = { prefs: {}, mainBotIds }
  const bots = new Map([
    [mainBotIds[0], { id: mainBotIds[0], name: 'Chief', role: 'Chief' }],
    [mainBotIds[1], { id: mainBotIds[1], name: 'LeadBot2', role: '一区调度', instructions: 'Dispatch research.' }],
    [mainBotIds[2], { id: mainBotIds[2], name: 'OpsBot1', role: 'Ops Lead', instructions: 'Run operations.' }],
    ['worker-opsbot3', { id: 'worker-opsbot3', name: 'OpsBot3', role: '运维', instructions: 'Run checks.' }],
    ['worker-ds2', { id: 'worker-ds2', name: 'DS2', role: '研究员', instructions: 'Research.' }],
  ])
  const rt = {
    ctx,
    state,
    selfOf: id => id,
    botOf: id => bots.get(id),
    roomOf: () => undefined,
    isMain: id => state.mainBotIds.includes(id),
    isBotSession: id => bots.has(id),
  }
  installBuiltinPacks(rt)
  installPrompt(rt)

  const promptOf = id => ctx.sections.get('bot-identity').text({ agent: { id } })
  const emit = (id, type) => ctx.listeners.get('session/event')[0]({ id }, { type })

  // 1. Default OFF: none of the 3 Main Bots or workers sees the active queue-jump notice
  for (const id of [...mainBotIds, 'worker-opsbot3', 'worker-ds2']) {
    assert.doesNotMatch(promptOf(id), /Main Bot priority queue-jump is AVAILABLE/)
  }

  // 2. Toggle ON mid-turn for LeadBot2: current turn stays byte-frozen; next turn informs all 3 Main Bots!
  emit(mainBotIds[1], 'turn/start')
  const frozenBefore = promptOf(mainBotIds[1])
  state.prefs.mainBotPreempt = true
  assert.equal(promptOf(mainBotIds[1]), frozenBefore, 'Mid-turn prompt prefix must remain byte-stable')
  emit(mainBotIds[1], 'turn/end')

  for (const id of mainBotIds) {
    emit(id, 'turn/start')
    const directPrompt = promptOf(id)
    assert.match(directPrompt, /Main Bot priority queue-jump is AVAILABLE/, `Direct API prompt must inform Main Bot ${bots.get(id).name}`)
    assert.match(directPrompt, /every Main Bot on the team can choose per message whether to jump the queue/)
    // Native Antigravity startup context rewrite (used by Chief & OpsBot1!) must also preserve it
    const rewritten = antigravityStartupContext(`Header\n${directPrompt}\nFooter`, rt, id, false)
    assert.match(rewritten, /Main Bot priority queue-jump is AVAILABLE/, `Antigravity prompt must inform Main Bot ${bots.get(id).name}`)
    const rewrittenHydrogen = antigravityStartupContext(`Header\n${directPrompt}\nFooter`, rt, id, true)
    assert.match(rewrittenHydrogen, /Main Bot priority queue-jump is AVAILABLE/)
    emit(id, 'turn/end')
  }

  for (const workerId of ['worker-opsbot3', 'worker-ds2']) {
    assert.doesNotMatch(promptOf(workerId), /Main Bot priority queue-jump is AVAILABLE/, 'Non-Main Bots must never receive Main Bot queue-jump authority')
  }
})

test('Per-message opt-in (priority: boolean) works across all 3 Main Bots on message_bot and post_to_group, preserves normal order when omitted/false, rejects spoofing, and fits Antigravity 34 KB MCP schema budget', async (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())

  const mainIds = ['chief', 'leadbot2', 'opsbot1']
  const state = {
    prefs: { mainBotPreempt: false },
    mainBotIds: mainIds,
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Chief' },
      leadbot2: { id: 'leadbot2', name: 'LeadBot2', role: '一区调度' },
      opsbot1: { id: 'opsbot1', name: 'OpsBot1', role: 'Ops Lead' },
      opsbot2: { id: 'opsbot2', name: 'OpsBot2', role: '开发' },
      ds3: { id: 'ds3', name: 'DS3', role: '核查' },
    },
    rooms: {
      'room-ops': { id: 'room-ops', name: 'Core Ops Room', members: ['opsbot1', 'opsbot2'], admin: 'opsbot1', mode: 'admin', seq: 0, log: [], seen: {} },
    },
    works: {},
    exchanges: [],
    sections: [],
    questions: {},
    views: {},
  }

  const deliveredMessages = []
  const postedToRooms = []
  const agents = new Map()
  const makeAgent = (id) => {
    const evs = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { turn: 1, source: { kind: 'user' } } },
      { seq: 3, type: 'tool/call', data: { turn: 1, callId: 'call-grp-1' } },
      { seq: 4, type: 'tool/call', data: { turn: 1, callId: 'call-grp-2' } },
    ]
    return {
      id,
      session: { id, snapshotEvents: () => evs },
      ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
      inbox: { nextStep: [], nextTurn: [], remove: () => false },
      steer: (msg) => { deliveredMessages.push({ via: 'steer', toSession: id, msg }) },
      followup: (msg) => { deliveredMessages.push({ via: 'followup', toSession: id, msg }) },
    }
  }
  for (const id of Object.keys(state.bots)) agents.set(id, makeAgent(id))

  const ledgerMap = new Map()
  const rt = {
    ctx,
    state,
    teamTools: [],
    live: new Map(),
    chatOwners: new Map(Object.keys(state.bots).map(id => [id, id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    load: async () => {},
    save: async () => {},
    warn: () => {},
    info: () => {},
    selfOf: id => id,
    botOf: id => state.bots[id],
    chatOf: id => id,
    roomOf: id => state.rooms[id],
    findBot: ref => state.bots[ref] ?? Object.values(state.bots).find(b => b.name === ref),
    findRooms: ref => Object.values(state.rooms).filter(r => r.id === ref || r.name === ref),
    isMain: id => state.mainBotIds.includes(id),
    isBotSession: id => Boolean(state.bots[id]),
    isAdminOf: (room, id) => room?.admin === id,
    roomBusy: () => false,
    statusOf: () => 'working',
    groupSessionsOf: () => [],
    sessionFolder: () => 'C:/workspace/project-repo',
    ensureCapabilities: async () => {},
    resolveAgent: async id => agents.get(id),
    attachLong: async text => ({ text, files: [], length: undefined }),
    upstreamOf: () => new Set(),
    ownsWork: () => false,
    workOf: () => undefined,
    sameWork: () => false,
    openWork: (id, rec) => { state.works[id] = rec },
    dropWork: id => { delete state.works[id] },
    postToRoom: async (room, sender, text, extra) => { postedToRooms.push({ room: room.id, sender: sender.id, text, extra }) },
    ledger: {
      importer: () => {},
      records: key => ledgerMap.get(key) ?? [],
      append: (key, rec) => { const arr = ledgerMap.get(key) ?? []; arr.push(rec); ledgerMap.set(key, arr) },
      written: async () => {},
    },
  }
  ctx.sessions = { flush: async () => {} }
  ctx.sessionController = { resolveAgent: async id => ({ agent: agents.get(id) }) }

  installBuiltinPacks(rt)
  installDelivery(rt)
  installTools(rt)

  const toolOf = name => rt.teamTools.find(tl => tl.name === name)
  const listBots = toolOf('list_bots')
  const messageBot = toolOf('message_bot')
  const postToGroup = toolOf('post_to_group')
  assert.ok(listBots && messageBot && postToGroup)

  // Verify Antigravity 34 KB MCP schema budget with our new priority fields!
  const mappedTools = rt.teamTools.map(tool => ({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: flattenSchema(tool.parameters ?? { type: 'object', properties: {} }),
  }))
  const compacted = compactToolsForAntigravity(mappedTools)
  const compactedJsonBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
  assert.equal(compacted.length, mappedTools.length, 'No team tool may be dropped by Antigravity compaction')
  assert.ok(compactedJsonBytes < 34_000, `Compacted tools JSON (${compactedJsonBytes} B) must stay under 34,000 B`)
  assert.equal(compacted.find(x => x.name === 'message_bot')?.inputSchema?.properties?.priority?.type, 'boolean')
  assert.equal(compacted.find(x => x.name === 'post_to_group')?.inputSchema?.properties?.priority?.type, 'boolean')

  // Mark recipients busy so we also verify queue/steer receipts
  rt.live.set('opsbot2', { turn: 1 })
  rt.live.set('ds3', { turn: 1 })

  // Case 1: Switch is OFF -> even if Chief passes priority: true, mainBotPriority is NOT set, and Chief gets explicit OFF note
  const offRes = await messageBot.execute({ to: 'opsbot2', message: 'check logs', priority: true }, { agent: agents.get('chief') })
  assert.match(offRes, /Note: priority=true was not applied/)
  assert.equal(deliveredMessages.at(-1).msg.source.mainBotPriority, undefined)
  assert.doesNotMatch(await listBots.execute({}, { agent: agents.get('leadbot2') }), /Main Bot queue-jump switch: ON/)

  // Case 2: Turn switch ON -> all 3 Main Bots see ON banner in list_bots; non-Main Bot does not!
  state.prefs.mainBotPreempt = true
  for (const mId of mainIds) {
    const lb = await listBots.execute({}, { agent: agents.get(mId) })
    assert.match(lb, /\[Main Bot queue-jump switch: ON/, `${mId} must see queue-jump ON banner in list_bots`)
  }
  assert.doesNotMatch(await listBots.execute({}, { agent: agents.get('opsbot2') }), /Main Bot queue-jump switch: ON/)

  // Case 3: Switch is ON, Main Bot (LeadBot2) omits priority -> normal queue order (mainBotPriority is undefined!)
  const normalRes = await messageBot.execute({ to: 'ds3', message: 'routine check', when: 'queue' }, { agent: agents.get('leadbot2') })
  assert.doesNotMatch(normalRes, /with Main Bot priority/)
  assert.equal(deliveredMessages.at(-1).msg.source.mainBotPriority, undefined, 'Omitting priority must keep normal queue order')

  // Case 4: Switch is ON, Main Bot (OpsBot1) explicitly passes priority: false -> normal queue order!
  await messageBot.execute({ to: 'opsbot2', message: 'routine sync', priority: false }, { agent: agents.get('opsbot1') })
  assert.equal(deliveredMessages.at(-1).msg.source.mainBotPriority, undefined, 'priority: false must keep normal queue order')

  // Case 5: Switch is ON, each of the 3 Main Bots (Chief, LeadBot2, OpsBot1) passes priority: true -> mainBotPriority === true!
  for (const [mId, targetId] of [['chief', 'opsbot2'], ['leadbot2', 'ds3'], ['opsbot1', 'opsbot2']]) {
    const prioRes = await messageBot.execute({ to: targetId, message: `urgent from ${mId}`, priority: true }, { agent: agents.get(mId) })
    assert.match(prioRes, /with Main Bot priority/)
    assert.equal(deliveredMessages.at(-1).msg.source.mainBotPriority, true, `Main Bot ${mId} passing priority: true must set mainBotPriority`)
  }

  // Case 6: Non-Main Bot (opsbot2) tries to spoof priority: true -> strictly ignored!
  await messageBot.execute({ to: 'ds3', message: 'spoof attempt', priority: true }, { agent: agents.get('opsbot2') })
  assert.equal(deliveredMessages.at(-1).msg.source.mainBotPriority, undefined, 'Ordinary Bot must never spoof mainBotPriority')

  // Case 7: post_to_group per-message opt-in for OpsBot1 (a Main Bot): omitted -> no priority; priority: true -> extra.priority === true
  const grpNormal = await postToGroup.execute({ group: 'Core Ops Room', message: '@OpsBot2 routine check' }, { agent: agents.get('opsbot1'), callId: 'call-grp-1' })
  assert.doesNotMatch(grpNormal, /with Main Bot priority/)
  assert.equal(postedToRooms.at(-1).extra.priority, undefined)

  const grpPrio = await postToGroup.execute({ group: 'Core Ops Room', message: '@OpsBot2 urgent incident', priority: true }, { agent: agents.get('opsbot1'), callId: 'call-grp-2' })
  assert.match(grpPrio, /with Main Bot priority/)
  assert.equal(postedToRooms.at(-1).extra.priority, true)

  // Also check room-turn delivery priority propagation in rt.deliver(role: 'room', askedBy: 'opsbot1', priority: true)
  await rt.deliver({ fromId: undefined, toId: 'opsbot2', sessionId: 'opsbot2', role: 'room', roomId: 'room-ops', askedBy: 'opsbot1', priority: true, text: 'group urgent' })
  assert.equal(deliveredMessages.at(-1).msg.source.mainBotPriority, true, 'Group roomTurn called by Main Bot with priority=true must propagate mainBotPriority')
})

test('Inbox scheduler prioritizes Main Bot opt-in messages ahead of peers and schedules, behind direct human messages, with quantumUrgent yield and 3-turn anti-starvation cap', () => {
  const events = []
  const inboxState = { 'next-step': [], 'next-turn': [] }
  const session = {
    id: 'dm-worker',
    snapshotEvents: () => events,
    append: (type, data) => {
      if (type === 'agent/inbox/spliced') {
        inboxState[data.target].splice(data.start, data.removedCount ?? 0, ...(data.inserted ?? []))
      }
      const ev = { seq: events.length + 1, time: Date.now(), type, data }
      events.push(ev)
      return ev
    },
  }
  const dispatch = { emit() {} }
  const inbox = new Inbox(() => inboxState, session, dispatch)

  const peerMsg1 = createUserMessage({
    content: [{ type: 'text', text: '[Message from OpsBot2]\nordinary peer work 1' }],
    source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-1', senderSessionId: 'opsbot2', senderName: 'OpsBot2' },
  })
  const leadbot2NormalMsg = createUserMessage({
    content: [{ type: 'text', text: '[Message from LeadBot2]\nnon-priority main bot message' }],
    source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-leadbot2-norm', senderSessionId: 'leadbot2', senderName: 'LeadBot2' },
  })
  const schedMsg = createUserMessage({
    content: [{ type: 'text', text: '[Scheduled task]\npatrol tick' }],
    source: { kind: 'schedule', scheduleId: 'sch-1' },
  })
  const opsbot1UrgentMsg = createUserMessage({
    content: [{ type: 'text', text: '[Message from OpsBot1]\nurgent dispatch from OpsBot1' }],
    source: { kind: 'bot', form: 'relay', role: 'request', mainBotPriority: true, exchangeId: 'ex-opsbot1-1', senderSessionId: 'opsbot1', senderName: 'OpsBot1' },
  })

  // Queue ordinary peer, non-priority LeadBot2, and schedule FIRST, then urgent OpsBot1 AFTER them
  inbox.append('next-turn', peerMsg1)
  inbox.append('next-turn', leadbot2NormalMsg)
  inbox.append('next-turn', schedMsg)
  inbox.append('next-turn', opsbot1UrgentMsg)

  // 1. Urgent OpsBot1 (priority=true) jumps ahead of peerMsg1, non-priority LeadBot2, and schedMsg!
  const firstClaim = inbox.claim('next-turn', 1)
  assert.equal(firstClaim.length, 1)
  assert.equal(firstClaim[0].id, opsbot1UrgentMsg.id, 'Main Bot message with priority=true must jump ahead of earlier peer, non-priority Main Bot, and scheduled items')

  // 2. If a direct human message AND an urgent LeadBot2 message are both waiting, human still goes first!
  const leadbot2UrgentMsg = createUserMessage({
    content: [{ type: 'text', text: '[Message from LeadBot2]\nurgent leadbot2 dispatch' }],
    source: { kind: 'bot', form: 'relay', role: 'request', mainBotPriority: true, exchangeId: 'ex-leadbot2-urg', senderSessionId: 'leadbot2', senderName: 'LeadBot2' },
  })
  const humanMsg = createUserMessage({
    content: [{ type: 'text', text: 'Direct message from user' }],
    source: { kind: 'user', rpcId: 'rpc-1' },
  })
  inbox.append('next-turn', leadbot2UrgentMsg)
  inbox.append('next-turn', humanMsg)

  const secondClaim = inbox.claim('next-turn', 2)
  assert.equal(secondClaim[0].id, humanMsg.id, 'Direct user message must still take precedence over Main Bot')

  // Next turn immediately claims LeadBot2 urgent ahead of peerMsg1, leadbot2NormalMsg, and schedMsg!
  const thirdClaim = inbox.claim('next-turn', 3)
  assert.equal(thirdClaim[0].id, leadbot2UrgentMsg.id, 'Main Bot priority=true takes second place right after direct user message')

  // 3. While schedMsg is running (Turn 4), a new Chief priority steer triggers quantumUrgent() at step boundary!
  const fourthClaim = inbox.claim('next-turn', 4)
  assert.equal(fourthClaim[0].id, schedMsg.id)
  assert.equal(inbox.quantumUrgent(), false)

  const chiefSteer = createUserMessage({
    content: [{ type: 'text', text: '[Message from Chief]\nredirect now' }],
    source: { kind: 'bot', form: 'relay', role: 'request', mainBotPriority: true, exchangeId: 'ex-chief-3', senderSessionId: 'chief', senderName: 'Chief' },
  })
  inbox.append('next-step', chiefSteer)
  assert.equal(inbox.quantumUrgent(), true, 'Running schedule/peer turn must yield at step boundary when Main Bot priority=true message arrives')

  // 4. Anti-starvation cap: after 3 consecutive Main Bot priority turns, ordinary queue gets a turn
  const bursts = []
  for (let n = 0; n < 3; n++) {
    const cm = createUserMessage({
      content: [{ type: 'text', text: `burst ${n}` }],
      source: { kind: 'bot', form: 'relay', role: 'request', mainBotPriority: true, exchangeId: `ex-b-${n}`, senderSessionId: 'chief', senderName: 'Chief' },
    })
    bursts.push(cm)
    inbox.append('next-turn', cm)
  }
  assert.equal(inbox.claim('next-turn', 5)[0].id, chiefSteer.id)
  assert.equal(inbox.claim('next-turn', 6)[0].id, bursts[0].id)
  assert.equal(inbox.claim('next-turn', 7)[0].id, bursts[1].id)
  // Turn 8 must let a waiting ordinary item run before bursts[2] so peers never starve indefinitely!
  const eighthId = inbox.claim('next-turn', 8)[0].id
  assert.ok(eighthId === peerMsg1.id || eighthId === leadbot2NormalMsg.id)
  // Turn 9 resets burst and claims bursts[2] immediately!
  assert.equal(inbox.claim('next-turn', 9)[0].id, bursts[2].id)
})
