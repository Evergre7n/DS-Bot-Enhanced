import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

import { install as installPermissions } from '../src/host/permissions.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { requireGroupPostAudience } from '../src/host/peer-audience.js'
import { antigravityEnv } from '../src/host/local-agents/antigravity.js'

// 1. Trap 4: permissions.js syncs offline-edited bot.permission onto existing DSH session on agent/created
test('permissions: agent/created syncs offline bot.permission onto existing session when pendingPermission is unset', async () => {
  const writes = []
  let createdListener
  const currentMap = new Map([['isolatedbot6-sess', 'workspace-write']])
  const service = {
    catalog: () => ({ options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'danger-full-access' }], defaultPreset: 'danger-full-access' }),
    resolve: () => ({}),
    current: session => currentMap.get(session.id),
    set: (session, name) => { currentMap.set(session.id, name); writes.push(`${session.id}=${name}`) },
  }
  const rt = {
    ctx: {
      get: name => (name === 'permissionPresets' ? service : undefined),
      on: (event, fn) => { if (event === 'agent/created') createdListener = fn },
    },
    load: async () => {},
    selfOf: () => 'isolatedbot6',
    botOf: id => (id === 'isolatedbot6' ? { id: 'isolatedbot6', name: 'IsolatedBot6', permission: 'read-only' } : undefined),
    chatOf: id => `${id}-sess`,
    groupSessionsOf: () => [],
    groupOwners: new Map(),
    roomOf: () => undefined,
    resolveAgent: async id => ({ session: { id } }),
    warn() {},
  }
  installPermissions(rt)
  assert.equal(typeof createdListener, 'function')
  await createdListener({ agent: { session: { id: 'isolatedbot6-sess' } } })
  assert.deepEqual(writes, ['isolatedbot6-sess=read-only'])
  assert.equal(currentMap.get('isolatedbot6-sess'), 'read-only')
})

// 2. B2 backend: deliveredReplyOf ignores stale pre-redelivery replies and synthetic failure notices
test('delivery: deliveredReplyOf ignores synthetic failure notices and pre-redelivery replies', () => {
  const records = []
  const rt = {
    ctx: { sessionController: { resolveAgent: async () => ({ error: {} }) } },
    state: {
      bots: { leadbot2: { id: 'leadbot2', name: 'LeadBot2' }, ds3: { id: 'ds3', name: 'DS3' } },
      exchanges: [],
      works: {},
    },
    botOf: id => rt.state.bots[id],
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOf: () => undefined,
    ledger: {
      importer() {},
      records: () => records,
    },
  }
  installDelivery(rt)

  // Yesterday: req-1 delivered, then synthetic gate failure reply delivered
  records.push(
    { id: 'req-1', from: 'ds3', to: 'leadbot2', role: 'request', text: 'Check queue' },
    { event: 'delivered', id: 'req-1' },
    { id: 'err-reply-1', from: 'leadbot2', to: 'ds3', role: 'reply', replyTo: 'req-1', text: 'LeadBot2 could not answer your message: DS Bot DSH gate: workspace owner unavailable.' },
    { event: 'delivered', id: 'err-reply-1', failureRequestId: 'gate-err-1' },
  )
  assert.equal(rt.deliveredReplyOf('leadbot2', 'ds3', 'req-1'), undefined, 'synthetic failure reply must not suppress real reply')

  // Today: req-1 re-delivered after an earlier reply, no fresh substantive reply yet
  records.push(
    { id: 'old-real', from: 'leadbot2', to: 'ds3', role: 'reply', replyTo: 'req-1', text: 'Old partial reply' },
    { event: 'delivered', id: 'old-real' },
    { event: 'delivered', id: 'req-1' },
  )
  assert.equal(rt.deliveredReplyOf('leadbot2', 'ds3', 'req-1'), undefined, 'reply delivered before latest req-1 redelivery must not suppress new reply')

  // Now LeadBot2 delivers substantive reply after redelivery
  records.push(
    { id: 'new-real', from: 'leadbot2', to: 'ds3', role: 'reply', replyTo: 'req-1', text: 'DS3, 单已收到，下面是 10:38:29 实测值...' },
    { event: 'delivered', id: 'new-real' },
  )
  assert.equal(rt.deliveredReplyOf('leadbot2', 'ds3', 'req-1')?.id, 'new-real')
})

// 3. B3: requireGroupPostAudience allows non-private colleague in same group, blocks cross-group & non-member
test('peer-audience: requireGroupPostAudience allows Worker9 posting to shared group on OpsBot1 assignment and blocks cross-group or outsider', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 2,
      type: 'user/message',
      data: {
        turn: 1,
        source: { kind: 'bot', role: 'request', senderSessionId: 'opsbot1', exchangeId: 'ex-1' },
        content: [{ type: 'text', text: 'Audit GAP-02 and post summary to Core Ops Room' }],
      },
    },
    { seq: 3, type: 'tool/call', data: { turn: 1, callId: 'call-post-1', name: 'post_to_group' } },
  ]
  const rt = {
    chatOwners: new Map([['worker9-chat', 'worker9']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    botOf: id => ({
      opsbot1: { id: 'opsbot1', name: 'OpsBot1' },
      worker9: { id: 'worker9', name: 'Worker9' },
      isolatedbot6: { id: 'isolatedbot6', name: 'IsolatedBot6' },
    }[id]),
    isMain: () => false,
    roomOf: id => ({
      'room-core': { id: 'room-core', name: 'Core Ops Room', members: ['opsbot1', 'worker9'] },
      'room-ext': { id: 'room-ext', name: 'Support Triage Room', members: ['opsbot1', 'isolatedbot6'] },
    }[id]),
  }
  const exec = {
    callId: 'call-post-1',
    agent: { id: 'worker9-chat', session: { id: 'worker9-chat', snapshotEvents: () => events } },
  }

  // Allowed: both OpsBot1 and Worker9 are members of room-core, no cross-room tag
  assert.doesNotThrow(() => requireGroupPostAudience(rt, exec, 'room-core'))

  // Blocked: Worker9 is not a member of room-ext
  assert.throws(() => requireGroupPostAudience(rt, exec, 'room-ext'), /Not sent:/)

  // Blocked: if trigger originated from room-ext, cannot post into room-core
  const crossEvents = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 2,
      type: 'user/message',
      data: {
        turn: 1,
        source: { kind: 'bot', role: 'request', senderSessionId: 'opsbot1', senderRoomId: 'room-ext', exchangeId: 'ex-2' },
        content: [{ type: 'text', text: 'Cross room' }],
      },
    },
    { seq: 3, type: 'tool/call', data: { turn: 1, callId: 'call-post-2', name: 'post_to_group' } },
  ]
  const crossExec = {
    callId: 'call-post-2',
    agent: { id: 'worker9-chat', session: { id: 'worker9-chat', snapshotEvents: () => crossEvents } },
  }
  assert.throws(() => requireGroupPostAudience(rt, crossExec, 'room-core'), /Not sent:/)
})

// 4. C2-b: antigravityEnv strips WindowsApps and dead PATH entries on Windows
test('antigravityEnv strips Microsoft\\WindowsApps and non-existent PATH entries on win32', () => {
  const liveDir = mkdtempSync(join(tmpdir(), 'agy-env-ok-'))
  try {
    const fakeWinApps = 'C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps'
    const deadDir = 'C:\\NonExistentDir_123456'
    const env = antigravityEnv({ PATH: `${liveDir};${fakeWinApps};${deadDir}`, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH')
    const parts = env[key].split(';')
    assert.ok(parts.includes(liveDir))
    assert.ok(!parts.some(p => /WindowsApps/i.test(p)), 'WindowsApps must be stripped for exebox')
    assert.ok(!parts.includes(deadDir), 'Non-existent PATH entry must be stripped')
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  } finally {
    rmSync(liveDir, { recursive: true, force: true })
  }
})

// 5. B1 & B2 client: ChatRows step coalescing, syncOwnChatStepFolds DOM coalescing, and non-user bubble suppression
test('client: ChatRows merges consecutive steps/events and syncOwnChatStepFolds collapses intermediate steps between prose', async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/cells.js', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod, exports: mod.exports, Intl, Date, TextEncoder, queueMicrotask,
    require: (name) => {
      if (name === 'react') {
        return {
          Fragment: 'fragment',
          createContext: initial => { const c = { value: initial }; c.Provider = ({ children }) => children; return c },
          useContext: c => c.value,
          useCallback: fn => fn,
          useId: () => 'id',
          useSyncExternalStore: (_s, get) => get(),
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
          useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
          useRef: current => ({ current }),
          useLayoutEffect() {},
          useEffect() {},
          useMemo: make => make(),
        }
      }
      if (name === 'react-dom' || name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`unexpected ${name}`)
    },
  })
  const { ChatRows, AssistantCell, syncOwnChatStepFolds } = mod.exports
  const roster = {
    byId: { m1: { id: 'm1', name: 'OpsBot1', color: 'orange' }, m3: { id: 'm3', name: 'OpsBot3', color: 'green' } },
    bots: [{ id: 'm1', name: 'OpsBot1' }, { id: 'm3', name: 'OpsBot3' }],
    roomsById: {},
    exchangeTurns: { m1: [2] },
    prefs: {},
  }

  // 5a: ChatRows merges consecutive steps + own-chat peer events between two prose messages
  const rows = ChatRows({
    items: [
      { kind: 'user', text: 'start', time: 1000 },
      { kind: 'steps', tools: [{ name: 'step', line: 'Read a.md' }], time: 2000 },
      { kind: 'event', role: 'request', botId: 'm3', name: 'OpsBot3', time: 2500 },
      { kind: 'steps', tools: [{ name: 'step', line: 'Run list_bots' }, { name: 'step', line: 'Edit b.md' }], time: 3000 },
      { kind: 'bot', text: 'All done.', time: 4000 },
    ],
    sessionId: 'm1',
    roster,
    actions: {},
  })
  assert.equal(rows.length, 3, 'user + 1 merged StepActivityFold + bot')
  assert.equal(rows[1].type.name, 'StepActivityFold')
  assert.equal(rows[1].props.lines.length, 4)

  // 5b: AssistantCell suppresses user-facing Bubbles on hidden colleague turn (turn 2) and emits Replied to EventLine
  const peerOut = AssistantCell({
    node: {
      key: 'step-peer',
      data: {
        turn: 2,
        seq: 20,
        status: 'settled',
        blocks: [{ kind: 'text', text: 'DS3, 单已收到，下面是实测值...' }],
      },
    },
    sessionId: 'm1',
    openFile() {},
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useTurnSteps: () => [],
    useTurnContext: () => [],
    useTurnTrigger: () => ([{ seq: 10, source: { kind: 'bot', role: 'request', senderSessionId: 'm3', senderName: 'OpsBot3' } }]),
    useTurnUser: () => undefined,
    useTurnSteering: () => [],
    actions: { noteLive() {}, openExchange() {} },
  })
  const children = peerOut.children.filter(Boolean)
  assert.equal(children.some(ch => ch.type?.name === 'Bubbles'), false, 'colleague reply must NOT render as user DM Bubbles')
  assert.equal(children.some(ch => ch.type?.name === 'EventLine'), true, 'colleague reply renders clickable EventLine')

  // 5c: syncOwnChatStepFolds collapses multiple folds + settled thinking + events between prose bubbles into 1 leader
  const mkFold = (ownSteps, ownLatest, open = false) => {
    const attrs = new Map([['data-steps-fold', '']])
    const countEl = { textContent: '' }
    const prevEl = { textContent: '', hidden: false }
    return {
      open,
      dataset: { ownSteps: String(ownSteps), ownLatest },
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
      classList: { contains: () => false },
      closest: () => null,
      querySelector: sel => (sel === '[data-steps-count-label]' ? countEl : sel === '[data-steps-preview-label]' ? prevEl : null),
      _attrs: attrs,
      _countEl: countEl,
      _prevEl: prevEl,
    }
  }
  const mkNode = (cls, extraAttr) => {
    const attrs = new Map(extraAttr ? [[extraAttr, '']] : [])
    return {
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
      classList: { contains: k => k === cls },
      closest: () => null,
      textContent: cls === 'bt-event' ? '已发消息给 OpsBot2' : '',
      _attrs: attrs,
    }
  }
  const userMsg = mkNode('bt-urow')
  const f1 = mkFold(2, 'Read 1.md', false)
  const think1 = mkNode('bt-think')
  const ev1 = mkNode('bt-event')
  const f2 = mkFold(5, 'Edit 2.md', false)
  const botMsg = mkNode('bt-astack')
  const flow = {
    querySelector: sel => (sel === '[data-own-chat-step-anchor]' ? {} : null),
    querySelectorAll: () => [userMsg, f1, think1, ev1, f2, botMsg],
  }
  syncOwnChatStepFolds(flow)
  assert.equal(f1._attrs.has('data-step-coalesced-hidden'), false)
  assert.equal(think1._attrs.has('data-step-coalesced-hidden'), true)
  assert.equal(ev1._attrs.has('data-step-coalesced-hidden'), true)
  assert.equal(f2._attrs.has('data-step-coalesced-hidden'), true)
  assert.match(f1._countEl.textContent, /8/)
  assert.equal(f1._prevEl.textContent, '· Edit 2.md')

  // Opening leader expands all coalesced items
  f1.open = true
  syncOwnChatStepFolds(flow)
  assert.equal(think1._attrs.has('data-step-coalesced-hidden'), false)
  assert.equal(ev1._attrs.has('data-step-coalesced-hidden'), false)
  assert.equal(f2._attrs.has('data-step-coalesced-hidden'), false)
  assert.equal(f2.open, true)
})

// 6. Cold-start regression: 20 Bots with skill capabilities do NOT trigger resolveAgent(.zstd decompression) on startup
test('capabilities: startup with 20 skill-attached Bots skips cold resolveAgent storm and reports ready immediately', async () => {
  let resolveCount = 0
  const effects = []
  const bots = {}
  for (let i = 1; i <= 20; i++) {
    bots[`bot-${i}`] = { id: `bot-${i}`, name: `Bot${i}`, capabilities: ['audit-skill'] }
  }
  const rt = {
    ctx: {
      systemPrompt: { section() {} },
      on() {},
      effect(fn) { effects.push(fn) },
    },
    state: {
      bots,
      capabilities: {
        items: {
          'audit-skill': { name: 'audit-skill', kind: 'skill', description: 'Skill doc', content: '# Rules' },
        },
      },
    },
    load: async () => {},
    loadSecrets: async () => {},
    readOnly: () => undefined,
    isMain: () => true,
    botOf: id => bots[id],
    isBotSession: id => Boolean(bots[id]),
    selfOf: id => id,
    chatOf: id => id,
    groupSessionsOf: () => ['grp-1', 'grp-2'],
    resolveAgent: async () => { resolveCount += 1; throw new Error('Should not resolve cold .zstd session on startup!') },
    redactSecrets: s => s,
    warn() {},
  }
  installCapabilities(rt)
  const cleanups = effects.map(fn => fn())
  await new Promise(r => setTimeout(r, 50))
  try {
    assert.equal(resolveCount, 0, 'pure skill capabilities must NEVER force cold session decompression on startup')
    const statuses = rt.capabilityStatusesView()
    assert.deepEqual(statuses['bot-1']['audit-skill'], { state: 'ready' })
    assert.deepEqual(statuses['bot-20']['audit-skill'], { state: 'ready' })
  } finally {
    for (const c of cleanups) await c?.()
  }
})
