import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { InferenceAudience as HostInferenceAudience } from '../src/host/dsh-compat/job-audience.js'
import { InferenceAudience as LoopInferenceAudience } from '../../optional-dsh-runtime-patches/patched-agent-loop/job-audience.js'
import { install as installStore } from '../src/host/store.js'
import { install as installSoulSync } from '../src/host/soul-sync.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const ISOLATED_SEAT_ID = 'session-isolated-external-demo-0001'
process.env.DSBOT_ISOLATED_SEAT_IDS = ISOLATED_SEAT_ID
process.env.DSBOT_ISOLATED_SEAT_NAMES = 'IsolatedBot6'

function makeFakeSession(id, events) {
  const surfaceNodes = events.filter(e => e.surfaceOp !== undefined).map(e => e.seq)
  return {
    id,
    surface: { nodes: surfaceNodes },
    snapshotEvents: (offset = 0) => events.filter(e => e.seq >= offset),
    eventAt: seq => events.find(e => e.seq === seq),
    deriveEventMessage: event => event?.data?.message ?? event?.data,
  }
}

test('v18.33-1: store.js 隔离闸严格放行内部群、硬拒 IsolatedBot6 / 含 IsolatedBot6 外群 / isPrivate Bot，且无损归档旧群会话', async () => {
  const archived = []
  const ctx = {
    workspaceRegistry: {
      archiveSession: async (sid, opts) => { archived.push({ sid, opts }) },
    },
    on: () => {},
    effect: () => {},
  }
  const rt = {
    ctx,
    home: '',
    log: () => {},
    warn: () => {},
    live: new Map(),
    isPrivate: id => id === 'bot-priv',
    cancelApprovals: () => {},
  }
  installStore(rt)

  rt.state.bots = {
    'bot-opsbot1': { id: 'bot-opsbot1', name: 'OpsBot1', sessionId: 'own-opsbot1' },
    'bot-opsbot4': { id: 'bot-opsbot4', name: 'OpsBot4', sessionId: 'own-opsbot4' },
    [ISOLATED_SEAT_ID]: { id: ISOLATED_SEAT_ID, name: 'IsolatedBot6', sessionId: 'own-isolatedbot6' },
    'bot-priv': { id: 'bot-priv', name: 'PrivBot', private: true, sessionId: 'own-priv' },
  }
  rt.state.rooms = {
    'room-internal': {
      id: 'room-internal',
      name: 'Core Ops Room',
      members: ['bot-opsbot1', 'bot-opsbot4'],
      sessions: { 'bot-opsbot4': 'legacy-group-opsbot4' },
    },
    'room-external': {
      id: 'room-external',
      name: 'Support Triage Room',
      members: ['bot-opsbot1', ISOLATED_SEAT_ID],
      sessions: {},
    },
    'room-priv': {
      id: 'room-priv',
      name: '私密群',
      members: ['bot-opsbot1', 'bot-priv'],
      sessions: {},
    },
  }
  rt.chatOwners.set('own-opsbot1', 'bot-opsbot1')
  rt.chatOwners.set('own-opsbot4', 'bot-opsbot4')
  rt.chatOwners.set('own-isolatedbot6', ISOLATED_SEAT_ID)
  rt.groupOwners.set('legacy-group-opsbot4', { botId: 'bot-opsbot4', roomId: 'room-internal' })

  // 内部群放行
  assert.equal(rt.canUnifyGroupSession(rt.state.rooms['room-internal'], rt.state.bots['bot-opsbot1']), true)
  assert.equal(rt.canUnifyGroupSession(rt.state.rooms['room-internal'], rt.state.bots['bot-opsbot4']), true)
  // IsolatedBot6 与含 IsolatedBot6 的外群必须硬性隔离（连同群的 OpsBot1 也严禁把内部私聊合入外群）
  assert.equal(rt.canUnifyGroupSession(rt.state.rooms['room-external'], rt.state.bots[ISOLATED_SEAT_ID]), false)
  assert.equal(rt.canUnifyGroupSession(rt.state.rooms['room-external'], rt.state.bots['bot-opsbot1']), false)
  // isPrivate Bot 与含 isPrivate 的群强制隔离
  assert.equal(rt.canUnifyGroupSession(rt.state.rooms['room-priv'], rt.state.bots['bot-priv']), false)
  assert.equal(rt.canUnifyGroupSession(rt.state.rooms['room-priv'], rt.state.bots['bot-opsbot1']), false)

  // 动态回合归属 activeRoomOf
  assert.equal(rt.activeRoomOf('own-opsbot4'), undefined)
  rt.live.set('own-opsbot4', { turn: 99, info: { role: 'room', roomId: 'room-internal', unifiedBrain: true } })
  assert.deepEqual(rt.activeRoomOf('own-opsbot4'), { botId: 'bot-opsbot4', roomId: 'room-internal', unified: true })
  rt.live.set('own-opsbot4', { turn: 100, info: undefined })
  assert.equal(rt.activeRoomOf('own-opsbot4'), undefined)

  // 与群共用一个会话时，内部续办只接受宿主已经认领的那一张票据。
  const driveInfo={kind:'bot',form:'relay',role:'board',roomId:'room-internal',unifiedBrain:true,exchangeId:'board-valid'}
  const currentBoard=rt.board
  assert.equal(rt.activeRoomOf('own-opsbot4',driveInfo),undefined)
  rt.board={ownsRoomContinuation:(id,src)=>id==='own-opsbot4' && src.exchangeId==='board-valid'}
  assert.deepEqual(rt.activeRoomOf('own-opsbot4',driveInfo),{botId:'bot-opsbot4',roomId:'room-internal',unified:true})
  for (const change of [{roomId:'room-external'},{unifiedBrain:false},{senderSessionId:'other'},{exchangeId:'stale'},{abandoned:true}]) {
    assert.equal(rt.activeRoomOf('own-opsbot4',{...driveInfo,...change}),undefined)
  }
  rt.board=currentBoard

  // 无损归档旧群会话
  assert.equal(rt.archiveUnifiedGroupSession(rt.state.rooms['room-internal'], 'bot-opsbot4'), true)
  assert.equal(rt.state.rooms['room-internal'].sessions['bot-opsbot4'], undefined)
  assert.equal(rt.groupOwners.has('legacy-group-opsbot4'), false)
  assert.deepEqual(rt.pastOwners.get('legacy-group-opsbot4'), { botId: 'bot-opsbot4', roomId: 'room-internal' })
  assert.equal(rt.state.rooms['room-internal'].segments['bot-opsbot4'][0].sessionId, 'legacy-group-opsbot4')
  assert.equal(rt.state.rooms['room-internal'].segments['bot-opsbot4'][0].unifiedToOwn, true)
  assert.equal(archived[0]?.sid, 'legacy-group-opsbot4')
})

test('v18.33-2: 双正本 InferenceAudience（Direct API & agent-loop）让 unifiedBrain 内部群与私聊共享 human 连续上下文，外群仍严密隔离', () => {
  for (const [label, AudClass] of [['host', HostInferenceAudience], ['loop', LoopInferenceAudience]]) {
    const events = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', surfaceOp: 'append', data: { id: 'm-dm', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '私聊任务A' }] } },
      { seq: 3, type: 'assistant/message', surfaceOp: 'append', data: { id: 'a-dm', message: { id: 'a-dm', role: 'assistant', content: [{ type: 'text', text: '私聊已完成A' }] } } },
      { seq: 4, type: 'turn/end', data: { turn: 1 } },

      { seq: 5, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, type: 'user/message', surfaceOp: 'append', data: { id: 'm-uni', role: 'user', source: { kind: 'bot', role: 'room', roomId: 'room-internal', unifiedBrain: true }, content: [{ type: 'text', text: '内部群讨论A' }] } },
      { seq: 7, type: 'assistant/message', surfaceOp: 'append', data: { id: 'a-uni', message: { id: 'a-uni', role: 'assistant', content: [{ type: 'text', text: '我在群里继续跟进A' }] } } },
      { seq: 8, type: 'turn/end', data: { turn: 2 } },

      { seq: 9, type: 'turn/start', data: { turn: 3 } },
      { seq: 10, type: 'user/message', surfaceOp: 'append', data: { id: 'm-ext', role: 'user', source: { kind: 'bot', role: 'room', roomId: 'room-external' }, content: [{ type: 'text', text: '外群消息' }] } },
      { seq: 11, type: 'turn/end', data: { turn: 3 } },
    ]
    const session = makeFakeSession('own-opsbot4', events)
    const aud = new AudClass(session, () => 'public')
    aud.update()
    assert.equal(aud.current(1), 'human', `${label} dm audience`)
    assert.equal(aud.current(2), 'human', `${label} unified room audience must merge into human`)
    assert.equal(aud.current(3), 'room:room-external', `${label} isolated room audience must stay isolated`)

    // 私聊与内部群互相可见，外群完全不可见
    const msgs = [
      { id: 'm-dm', role: 'user' },
      { id: 'a-dm', role: 'assistant' },
      { id: 'm-uni', role: 'user' },
      { id: 'a-uni', role: 'assistant' },
      { id: 'm-ext', role: 'user' },
    ]
    const visibleHuman = aud.visible(msgs, 'human').map(m => m.id)
    assert.deepEqual(visibleHuman, ['m-dm', 'a-dm', 'm-uni', 'a-uni'], `${label} human visible set`)
    const visibleExt = aud.visible(msgs, 'room:room-external').map(m => m.id)
    assert.deepEqual(visibleExt, ['m-ext'], `${label} external room must not see internal human/room msgs`)
  }
})

test('v18.33-3: 全部 7 种本地 CLI/ACP Harness（Antigravity/Codex/ZCode/MiniMax/Cursor/OpenCode/DSH）在 unifiedBrain 群回合 100% 复用唯一主 CLI contextKey', async () => {
  const routes = [
    'local-antigravity',
    'local-codex-cli',
    'local-acp-agent-zcode1',
    'local-acp-agent-minimax1',
    'local-cursor-cli',
    'local-opencode',
    'local-dsh',
  ]
  for (const route of routes) {
    const sid = `own-${route}`
    const mainContextKey = `${sid}:queue:main-human-ctx`
    const records = {
      [mainContextKey]: {
        hostSessionId: sid,
        route,
        cliSessionId: `cli-thread-${route}`,
        schedulerAudience: 'human',
        handedId: 'human-msg-1',
        nativeCheckpoint: {
          state: 'delivered',
          updatedAt: Date.now() - 5000,
          humanInputId: 'human-msg-1',
          hostReceipt: {
            durable: true,
            receiptId: 'rcpt-1',
            seq: 12,
            sessionId: sid,
            contextKey: mainContextKey,
            lane: 'public',
            handedId: 'human-msg-1',
          },
        },
        nativeOutbox: {},
      },
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      record: key => records[key],
      saveRecord: () => {},
      presetFor: () => 'workspace-write',
      rt: {
        state: { localAgents: { sessions: records } },
        groupOwners: new Map(),
        chatOwners: new Map([[sid, 'bot-1']]),
        isBotSession: () => true,
        selfOf: () => 'bot-1',
      },
    })
    const messages = [
      { id: 'human-msg-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
      { id: 'room-msg-2', role: 'user', source: { kind: 'bot', role: 'room', roomId: 'room-internal', unifiedBrain: true }, content: [{ type: 'text', text: '群里同步下进展' }] },
    ]
    const reused = adapter.completedHumanContext(sid, route, messages, { allowResumeFallback: true })
    assert.equal(reused, mainContextKey, `${route} must reuse single primary human CLI contextKey`)
  }
})

test('v18.33-4: soul-sync 对已物理合一内部群自动跳过重复快照，并对含 IsolatedBot6 外群强制阻断私聊注入', async () => {
  const hooks = []
  const ctx = { on: (ev, fn) => hooks.push({ ev, fn }) }
  const roomInternal = {
    id: 'room-internal',
    name: 'Core Ops Room',
    members: ['bot-opsbot1', 'bot-opsbot4'],
    log: [{ seq: 1, who: 'OpsBot4', botId: 'bot-opsbot4', text: '内部群消息', time: Date.now() }],
  }
  const roomExternal = {
    id: 'room-external',
    name: 'Support Triage Room',
    members: ['bot-opsbot1', ISOLATED_SEAT_ID],
    log: [{ seq: 1, who: 'IsolatedBot6', botId: ISOLATED_SEAT_ID, text: '外群报障', time: Date.now() }],
  }
  const rt = {
    ctx,
    state: { rooms: { 'room-internal': roomInternal, 'room-external': roomExternal }, soulSync: {} },
    load: async () => {},
    save: async () => {},
    botOf: id => ({ 'bot-opsbot1': { id: 'bot-opsbot1', name: 'OpsBot1' }, [ISOLATED_SEAT_ID]: { id: ISOLATED_SEAT_ID, name: 'IsolatedBot6' } }[id]),
    selfOf: sid => (sid === 'own-opsbot1' || sid === 'ext-grp-opsbot1' ? 'bot-opsbot1' : undefined),
    roomOf: rid => rt.state.rooms[rid],
    chatOwners: new Map([['own-opsbot1', 'bot-opsbot1']]),
    groupOwners: new Map([['ext-grp-opsbot1', { botId: 'bot-opsbot1', roomId: 'room-external' }]]),
    canUnifyGroupSession: (room, bot) => room.id === 'room-internal' && bot.id !== ISOLATED_SEAT_ID,
    activeRoomOf: () => undefined,
    recentOwnChatSince: async () => ({
      latest: { partNumber: 1, seq: 10 },
      rows: [{ partNumber: 1, seq: 10, who: 'user', text: '机密内部指令', time: Date.now() }],
    }),
  }
  installSoulSync(rt)
  const preStep = hooks.find(h => h.ev === 'agent/pre-step').fn

  // 1) 外群会话（含 IsolatedBot6）：绝不注入 OpsBot1 内部私聊快照
  const extDecision = await preStep(
    { agent: { id: 'ext-grp-opsbot1' }, turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'proceed', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
  )
  assert.equal(extDecision.messages.length, 1, 'external group with IsolatedBot6 must never receive own-chat soul-sync')

  // 2) 私聊主会话：已合一内部群跳过 soul-sync，仅外群仍保留同步或无重复内部群内容
  const ownSnap = await rt.buildGroupsToOwnSnapshot('own-opsbot1', { id: 'bot-opsbot1', name: 'OpsBot1' })
  assert.ok(!String(ownSnap ?? '').includes('内部群消息'), 'unified internal room must be skipped by soul-sync')
})

test('v18.33-5: 静态回归守卫 — groups.js / turns.js / tools.js / delivery.js 关键单大脑不变量完备', () => {
  const root = join(import.meta.dirname, '..', 'src', 'host')
  const groupsSrc = readFileSync(join(root, 'groups.js'), 'utf8')
  const turnsSrc = readFileSync(join(root, 'turns.js'), 'utf8')
  const toolsSrc = readFileSync(join(root, 'tools.js'), 'utf8')
  const deliverySrc = readFileSync(join(root, 'delivery.js'), 'utf8')
  const steerSrc = readFileSync(join(root, 'steer.js'), 'utf8')
  const resumeSrc = readFileSync(join(root, 'resume.js'), 'utf8')

  assert.match(groupsSrc, /canUnifyGroupSession\?\.\(room, member\) === true/)
  assert.match(groupsSrc, /const shouldSteer = busy && \(!unified \|\| liveActiveRoom\?\.roomId === room\.id\)/)
  assert.match(groupsSrc, /unified \? \{ unifiedBrain: true \} : \{\}/)
  assert.match(turnsSrc, /info\?\.role !== 'room'/)
  // 独立群里也可能正在执行下一条消息。旧轮停止只能影响同一请求或没有在跑回合的专属会话。
  // 正反向执行和收件箱检查见 group-disposal.test.js。
  assert.match(turnsSrc, /const dedicated = rt\.groupOwners\.get\(sessionId\)/)
  assert.match(turnsSrc, /const ownsThisTurn = entryBefore\?\.info\?\.exchangeId === exchangeId \|\| \(dedicated !== undefined && entryBefore\?\.turn === undefined\)/)
  assert.match(turnsSrc, /if \(ownsThisTurn\) await stopSubagents\(sessionId\)/)
  assert.match(turnsSrc, /if \(entry\?\.turn !== undefined && entry\.info\?\.exchangeId === exchangeId\)/)
  assert.match(turnsSrc, /const unifiedRoomTurn = info => info\?\.unifiedBrain === true &&\s+\(info\.role === 'room' \|\| \(info\.role === 'task-report' && Boolean\(info\.roomId\)\)\)/)
  assert.match(turnsSrc, /const carryInfo = unifiedRoomTurn\(entry\.info\) \? undefined : entry\.info/)
  assert.match(turnsSrc, /if \(unifiedRoomTurn\(entry\.info\)\) entry\.info = undefined/)
  assert.match(steerSrc, /const roomTurn = source\?\.kind === 'bot' && source\.role === 'room'/)
  assert.match(steerSrc, /if \(entry\.info\?\.kind === 'bot' && entry\.info\.role === 'room'\) return/)
  assert.match(toolsSrc, /liveTurnEntry\?\.info\?\.role === 'room'/)
  assert.match(toolsSrc, /activeRoom !== undefined && activeRoom\.unified !== true/)
  assert.match(deliverySrc, /const effectiveUnifiedBrain = unifiedBrain !== false/)
  assert.match(resumeSrc, /var segmentRoomSource = segment\.find/)
  assert.match(resumeSrc, /const effectiveRoomId = record\.roomId \?\?/)
  assert.match(resumeSrc, /record\.roomId === undefined && info\.role === 'room' && info\.roomId/)
})
