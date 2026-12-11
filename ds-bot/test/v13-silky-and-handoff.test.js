import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { sweepStateGarbage } from '../src/host/state-gc.js'
import { toolName, previewOf } from '../src/client/text.js'
import { fakeContext } from './fake-ctx.js'

const text = value => [{ type: 'text', text: value }]

async function startTeam(extraTeam = {}, extraSessionPages = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-v13-'))
  const baseTeam = {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
      opsbot2: { id: 'opsbot2', name: 'OpsBot2', role: 'Ops', sessionId: 'opsbot2', createdAt: 2 },
      opsbot5: { id: 'opsbot5', name: 'OpsBot5', role: 'Audit', sessionId: 'opsbot5', createdAt: 3 },
      opsbot7: { id: 'opsbot7', name: 'OpsBot7', role: 'Worker', sessionId: 'opsbot7', createdAt: 4 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    works: {},
    prefs: {},
    revision: 0,
    ...extraTeam,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseTeam))
  const ctx = fakeContext()
  const promptsSent = []
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async p => ({ id: 'w1', path: p }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's-new' }),
      resolveAgent: async sessionId => ({
        agent: {
          session: { id: sessionId },
          inbox: { nextStep: [], nextTurn: [], remove: () => false },
          followup(msg) { promptsSent.push({ sessionId, mode: 'followup', msg }) },
          steer(msg) { promptsSent.push({ sessionId, mode: 'steer', msg }) },
        },
      }),
      selectModel: async () => {},
      page: async (req) => {
        const sid = req?.address?.sessionId ?? req?.sessionId
        const fn = extraSessionPages[sid]
        if (typeof fn === 'function') return fn(req)
        return { cursor: -1, records: [], hasMore: false }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  return {
    rt,
    home,
    emit,
    promptsSent,
    stop: async () => {
      await ctx.dispose()
      try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }) } catch {}
    },
  }
}

test('v13 Fix #1 (OpsBot2 -> OpsBot5 handoff memory): openWork persists summary and statusOf surfaces inbound owed hand-off replies across restarts', async (t) => {
  const { rt, stop } = await startTeam()
  t.after(stop)

  rt.openWork('work-parent-opsbot5', { to: 'opsbot5' })
  rt.openWork('work-opsbot5-to-opsbot2', {
    from: 'opsbot5',
    to: 'opsbot2',
    parent: 'work-parent-opsbot5',
    summary: 'Verify upstream failover key rotation and return audit receipt',
  })

  assert.equal(rt.state.works['work-opsbot5-to-opsbot2'].summary, 'Verify upstream failover key rotation and return audit receipt')

  const opsbot2Status = rt.statusOf('opsbot2')
  assert.ok(opsbot2Status.includes('OpsBot5'), `Expected OpsBot2 status to mention OpsBot5, got: ${opsbot2Status}`)
  assert.ok(opsbot2Status.includes('Verify upstream failover key rotation'), `Expected OpsBot2 status to surface summary, got: ${opsbot2Status}`)

  const opsbot5Status = rt.statusOf('opsbot5')
  assert.ok(opsbot5Status.includes('OpsBot2'), `Expected OpsBot5 status to show waiting for OpsBot2, got: ${opsbot5Status}`)
})

test('v13 Fix #3 (OpsBot7 colleague leak prevention): colleague message_bot does NOT steer into an active human public turn', async (t) => {
  const { rt, emit, stop } = await startTeam()
  t.after(stop)

  const deliveries = []
  rt.deliver = async (opts = {}) => {
    deliveries.push(opts)
  }

  // Start a human user turn on OpsBot7 (in turns.js, human turns keep live.get(id).info === undefined!)
  emit('opsbot7', 'turn/start', { turn: 1 })
  emit('opsbot7', 'user/message', { content: text('Give me your concise status summary'), source: { kind: 'user' } })

  assert.equal(rt.live.get('opsbot7')?.turn, 1)
  assert.equal(rt.live.get('opsbot7')?.info, undefined)

  // Colleague Chief sends message_bot to OpsBot7 while OpsBot7 is mid-turn answering the human user
  const msgTool = rt.teamTools.find(d => d.name === 'message_bot')
  await msgTool.execute(
    { to: 'OpsBot7', message: 'Internal colleague audit details for OpsBot1 only' },
    { agent: { id: 'chief' }, callId: 'c-colleague-1' },
  )

  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].toId, 'opsbot7')
  assert.equal(deliveries[0].steer, false, 'Colleague message_bot must NOT steer into an active human public turn!')
})

test('v13 Fix #6 (Load Earlier across colleague-only pages): earlierPage auto-skips steps-only pages and returns real human conversation in 1 RPC', async (t) => {
  // Simulate OpsBot4 having an archived part 'opsbot4-part-0' where tail page (seq 10..19) is pure colleague steps
  // and older page (seq 0..9) holds the real human conversation!
  const part0Events = [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 1001, data: { id: 'u1', content: text('Please check relay health'), source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, time: 1005, data: { message: { content: text('Relay health is 200 OK across all nodes.') } } },
    { type: 'turn/end', seq: 3, time: 1006, data: { turn: 1, reason: { kind: 'complete' } } },
    { type: 'turn/start', seq: 10, time: 2000, data: { turn: 2 } },
    { type: 'user/message', seq: 11, time: 2001, data: { id: 'b1', content: text('[Message from OpsBot1]\nRun internal check'), source: { kind: 'bot', form: 'relay', role: 'request', senderSessionId: 'chief', exchangeId: 'ex1' } } },
    { type: 'tool/call', seq: 12, time: 2002, data: { callId: 'tc1', name: 'pwsh', args: { command: 'echo ok' } } },
    { type: 'tool/result', seq: 13, time: 2003, data: { callId: 'tc1', name: 'pwsh', content: text('ok'), isError: false } },
    { type: 'assistant/message', seq: 14, time: 2004, data: { message: { content: text('Internal check done.') } } },
    { type: 'turn/end', seq: 15, time: 2005, data: { turn: 2, reason: { kind: 'complete' } } },
  ]
  const { rt, stop } = await startTeam(
    {
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
        opsbot4: {
          id: 'opsbot4',
          name: 'OpsBot4',
          role: 'Ops',
          sessionId: 'opsbot4-part-1',
          createdAt: 2,
          segments: [{ sessionId: 'opsbot4-part-0', endedAt: 3000 }],
        },
      },
      exchangeTurns: { 'opsbot4-part-0': [2] },
    },
    {
      'opsbot4-part-0': (req) => {
        if (req.beforeSeq === undefined) {
          return {
            cursor: 15,
            records: part0Events.filter(e => e.seq >= 10).map(event => ({ type: 'event', event })),
            hasMore: true,
          }
        }
        return {
          cursor: 15,
          records: part0Events.filter(e => e.seq < req.beforeSeq).map(event => ({ type: 'event', event })),
          hasMore: false,
        }
      },
    },
  )
  t.after(stop)

  const page = await rt.earlierPage('opsbot4-part-1', undefined)
  const kinds = page.items.map(i => i.kind)
  assert.ok(kinds.includes('user'), `Expected earlierPage to auto-skip steps-only page and include 'user', got kinds: ${JSON.stringify(kinds)}`)
  assert.ok(kinds.includes('bot'), `Expected earlierPage to include 'bot' reply, got kinds: ${JSON.stringify(kinds)}`)
})

test('v13 Module A: toolName strips mcp_dsbot_<hash>_ and mcp__dsbot__ prefixes and previewOf memoizes repeated objects', () => {
  assert.equal(toolName({ name: 'mcp_dsbot_16d346f9_ask_user' }), 'ask_user')
  assert.equal(toolName({ name: 'mcp_dsbot_372ba458_read_bot_chats' }), 'read_bot_chats')
  assert.equal(toolName({ call: { name: 'mcp__dsbot__message_bot' } }), 'message_bot')
  assert.equal(toolName({ name: 'dsbot_0e8b551c__schedule_list' }), 'schedule_list')
  assert.equal(toolName({ name: 'pwsh' }), 'pwsh')

  const outline = [{ turn: 1, seq: 5, response: 'Hello from memoized outline' }]
  const list = { projectionsBySession: { s1: { values: { turnOutline: outline } } }, byId: {} }
  const p1 = previewOf(list, 's1', [], [])
  const p2 = previewOf(list, 's1', [], [])
  assert.equal(p1, 'Hello from memoized outline')
  assert.equal(p1, p2)
})

test('v13 Module B/C: state-gc strips inheritedSegments notes, externalizes >512B segment notes to part-notes/, and prunes stale finality/sessions', async (t) => {
  const prevApp = process.env.DS_BOT_APP
  process.env.DS_BOT_APP = '1'
  t.after(() => {
    if (prevApp === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prevApp
  })
  const bigNote = 'Carryover summary line. '.repeat(45) // > 1000 chars
  const now = Date.now()
  const { rt, home, stop } = await startTeam({
    bots: {
      chief: {
        id: 'chief',
        name: 'Chief',
        role: 'Lead',
        sessionId: 'chief-cur',
        createdAt: 1,
        segments: [
          { sessionId: 'chief-old-1', note: bigNote, endedAt: now - 10_000 },
        ],
      },
    },
    localAgents: {
      peerFinality: {
        stale1: { state: 'settled', updatedAt: now - 8 * 3_600_000 },
        fresh1: { state: 'settled', updatedAt: now - 60_000 },
      },
      sessions: {
        'orphan-dead-sid': { hostSessionId: 'orphan-dead-sid', updatedAt: now - 48 * 3_600_000 },
        'chief-cur': { hostSessionId: 'chief-cur', updatedAt: now - 48 * 3_600_000 },
      },
    },
    sessionModelSelections: {
      'chief-cur': 'custom-gw/glm-5.4',
      'totally-unknown-orphan': 'custom-gw/glm-5.4',
    },
  })
  t.after(stop)

  // Attach legacy bloated segments, inheritedSegments & stale localAgents entries on runtime state to verify sweepStateGarbage
  rt.state.bots.chief.segments = [
    { sessionId: 'chief-old-1', note: bigNote, endedAt: now - 10_000 },
  ]
  rt.state.bots.chief.tasks = [
    {
      id: 't1',
      title: 'Legacy task',
      sessionId: 'chief-task-1',
      status: 'done',
      createdAt: 1,
      inheritedSegments: [
        { sessionId: 'chief-old-0', note: bigNote, endedAt: now - 50_000 },
      ],
    },
  ]
  rt.state.localAgents = {
    peerFinality: {
      stale1: { state: 'settled', updatedAt: now - 8 * 3_600_000 },
      fresh1: { state: 'settled', updatedAt: now - 60_000 },
    },
    sessions: {
      'orphan-dead-sid': { hostSessionId: 'orphan-dead-sid', updatedAt: now - 48 * 3_600_000 },
      'chief-cur': { hostSessionId: 'chief-cur', updatedAt: now - 48 * 3_600_000 },
    },
  }
  rt.state.sessionModelSelections = {
    'chief-cur': 'custom-gw/glm-5.4',
    'totally-unknown-orphan': 'custom-gw/glm-5.4',
  }

  const { changed, stats } = sweepStateGarbage(rt, now)
  assert.equal(changed, true)
  assert.equal(stats.strippedInheritedNotes, 1)
  assert.equal(stats.externalizedSegmentNotes, 1)
  assert.equal(stats.prunedPeerFinality, 1)
  assert.equal(stats.prunedLocalSessions, 1)
  assert.ok(stats.prunedOrphanSessionMaps >= 1)

  const extSeg = rt.state.bots.chief.segments[0]
  assert.equal(extSeg.note, undefined, 'Inline >512B note must be removed from state.json')
  assert.ok(extSeg.noteFile, 'Externalized segment must carry noteFile')
  assert.equal(existsSync(join(home, 'part-notes', extSeg.noteFile)), true)
  assert.equal(rt.readSegmentNote(extSeg), bigNote, 'readSegmentNote must transparently read externalized noteFile')

  const inh = rt.state.bots.chief.tasks[0].inheritedSegments[0]
  assert.equal('note' in inh, false, 'inheritedSegments must not duplicate segment notes')
  assert.equal(rt.state.localAgents.peerFinality.stale1, undefined)
  assert.ok(rt.state.localAgents.peerFinality.fresh1)
  assert.equal(rt.state.localAgents.sessions['orphan-dead-sid'], undefined)
  assert.ok(rt.state.localAgents.sessions['chief-cur'])
  assert.equal(rt.state.sessionModelSelections['totally-unknown-orphan'], undefined)
})

test('v13 Module C: ZCode headless-child-guard masks enabledPlugins in memory without modifying disk config.json', (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsb-zcode-mask-'))
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }))

  const cfgDir = join(fakeHome, '.zcode', 'cli')
  rmSync(cfgDir, { recursive: true, force: true })
  spawnSync(process.execPath, ['-e', `import {mkdirSync} from 'node:fs'; mkdirSync(${JSON.stringify(cfgDir)}, {recursive:true})`], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
  })
  const cfgPath = join(cfgDir, 'config.json')
  const originalRaw = JSON.stringify({
    model: 'GLM-5.3-Flash',
    plugins: { enabledPlugins: { 'pyright-lsp': true, 'typescript-lsp': true } },
    enabledPlugins: { 'clangd-lsp': true },
  })
  writeFileSync(cfgPath, originalRaw, 'utf8')

  const guardUrl = pathToFileURL(resolve(import.meta.dirname, '../../optional-bridges/zcode-native-bridge/headless-child-guard.mjs')).href
  const probe = spawnSync(
    process.execPath,
    [
      '--import', guardUrl,
      '-e',
      `import fs from 'node:fs'; import fsp from 'node:fs/promises';
       const syncParsed = JSON.parse(fs.readFileSync(${JSON.stringify(cfgPath)}, 'utf8'));
       const asyncParsed = JSON.parse(await fsp.readFile(${JSON.stringify(cfgPath)}, 'utf8'));
       console.log(JSON.stringify({ syncParsed, asyncParsed }));`,
    ],
    {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS: '1',
      },
      encoding: 'utf8',
      windowsHide: true,
    },
  )
  assert.equal(probe.status, 0, probe.stderr)
  const { syncParsed, asyncParsed } = JSON.parse(probe.stdout.trim())
  assert.deepEqual(syncParsed.plugins.enabledPlugins, {})
  assert.deepEqual(syncParsed.enabledPlugins, {})
  assert.deepEqual(asyncParsed.plugins.enabledPlugins, {})
  assert.equal(syncParsed.model, 'GLM-5.3-Flash')
  assert.equal(readFileSync(cfgPath, 'utf8'), originalRaw, 'Disk config.json must remain 100% untouched!')
})
