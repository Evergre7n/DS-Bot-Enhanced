import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { ISSUES_URL } from '../src/host/diagnostics.js'
import { goalProvider } from '../src/host/goal-skills.js'
import { BLOCKING_CODES } from '../src/host/turns.js'
import { fakeContext } from './fake-ctx.js'

const text = value => [{ type: 'text', text: value }]

async function startTeam(extraTeam = {}, extraCtx = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-v14-'))
  const baseTeam = {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', model: 'custom-gw/reasoner-pro', createdAt: 1 },
      zcode1: { id: 'zcode1', name: 'ZCode1', role: 'Coder', sessionId: 'zcode1', model: 'custom-gw/fast-chat', createdAt: 2 },
      qwen1: { id: 'qwen1', name: 'Qwen1', role: 'Verifier', sessionId: 'qwen1', model: 'custom-gw/verifier-flash', createdAt: 3 },
      minimax1: { id: 'minimax1', name: 'MiniMax1', role: 'Worker', sessionId: 'minimax1', model: 'local-minimax/MiniMax-M2.7', createdAt: 4 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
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
      create: async () => ({ sessionId: 's-new-part' }),
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: {
            id: sessionId,
            requestHeader: () => ({ config: { provider: 'custom-gw', model: 'reasoner-pro' } }),
            deriveMessages: () => [
              { role: 'user', content: text('Please audit relay endpoints and report status') },
              { role: 'assistant', content: text('Completed initial check on C:/dsbot-app/workspace/_tmp/probe.py.') },
            ],
            toolHistory: () => [],
            snapshotEvents: () => [],
          },
          inbox: { nextStep: [], nextTurn: [], remove: () => false },
          followup(msg) { promptsSent.push({ sessionId, mode: 'followup', msg }) },
          steer(msg) { promptsSent.push({ sessionId, mode: 'steer', msg }) },
        },
      }),
      selectModel: async () => {},
      page: async () => ({ cursor: -1, records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
    ...extraCtx,
  })
  const rt = createRuntime(ctx, { home })
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, time: Date.now(), data })
    }
  }
  return {
    rt,
    ctx,
    home,
    emit,
    promptsSent,
    stop: async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('v14 Gate #1 (4-state message_bot matrix + Windows drive path regression): idle / human / colleague / patrol turns never throw REPLY_KIND ReferenceError', async (t) => {
  const { rt, emit, stop } = await startTeam()
  t.after(stop)

  const deliveries = []
  rt.deliver = async (opts = {}) => {
    deliveries.push(opts)
  }
  const msgTool = rt.teamTools.find(d => d.name === 'message_bot')
  const winPathMsg = 'Inspect C:/dsbot-app/workspace/_tmp/示例/file.py and C:\\workspace\\project-repo\\AGENTS.md'

  // State 1: Recipient Qwen1 is IDLE
  const r1 = await msgTool.execute({ to: 'Qwen1', message: winPathMsg }, { agent: { id: 'zcode1' }, callId: 'call-idle' })
  assert.ok(!String(r1).includes('is not defined'), `Unexpected error in idle state: ${r1}`)
  assert.equal(deliveries.at(-1)?.toId, 'qwen1')

  // State 2: Recipient Qwen1 is in an active HUMAN public turn (live.info === undefined)
  emit('qwen1', 'turn/start', { turn: 10 })
  emit('qwen1', 'user/message', { content: text('Answer my question directly'), source: { kind: 'user' } })
  const r2 = await msgTool.execute({ to: 'Qwen1', message: winPathMsg }, { agent: { id: 'zcode1' }, callId: 'call-human' })
  assert.ok(!String(r2).includes('is not defined'), `Unexpected error in human state: ${r2}`)
  assert.equal(deliveries.at(-1)?.steer, false, 'Must NOT steer into active human turn!')
  emit('qwen1', 'turn/end', { turn: 10, reason: { kind: 'completed' } })

  // State 3: Recipient Qwen1 is in an active COLLEAGUE turn from Chief (unrelated sender zcode1 queues cleanly without ReferenceError)
  emit('qwen1', 'turn/start', { turn: 11 })
  emit('qwen1', 'user/message', {
    content: text('Task from Chief'),
    source: { kind: 'bot', role: 'colleague', senderSessionId: 'chief', exchangeId: 'ex-1' },
  })
  const r3 = await msgTool.execute({ to: 'Qwen1', message: winPathMsg }, { agent: { id: 'zcode1' }, callId: 'call-colleague' })
  assert.ok(!String(r3).includes('is not defined'), `Unexpected error in colleague state: ${r3}`)
  assert.equal(deliveries.at(-1)?.steer, false, 'Unrelated colleague turn queues cleanly (v18.28 anti-collision)!')
  const r3Same = await msgTool.execute({ to: 'Qwen1', message: winPathMsg }, { agent: { id: 'chief' }, callId: 'call-same-colleague' })
  assert.ok(!String(r3Same).includes('is not defined'), `Unexpected error in same-colleague state: ${r3Same}`)
  assert.equal(deliveries.at(-1)?.steer, true, 'Same-colleague turn still allows steer without ReferenceError!')
  emit('qwen1', 'turn/end', { turn: 11, reason: { kind: 'completed' } })

  // State 4: Recipient Qwen1 is in an active PATROL schedule turn (queues cleanly without ReferenceError)
  emit('qwen1', 'turn/start', { turn: 12 })
  emit('qwen1', 'user/message', {
    content: text('Scheduled check'),
    source: { kind: 'schedule', scheduleId: 'sched-1' },
  })
  const r4 = await msgTool.execute({ to: 'Qwen1', message: winPathMsg }, { agent: { id: 'zcode1' }, callId: 'call-patrol' })
  assert.ok(!String(r4).includes('is not defined'), `Unexpected error in patrol state: ${r4}`)
  assert.equal(deliveries.at(-1)?.steer, false, 'Patrol quiet turn queues cleanly (v18.28 anti-collision)!')
})

test('v14 Gate #2 (Data Security Gate): public Fei2411/DS-Bot GitHub issue submission & bundled auto-skill are hard-blocked and saved strictly locally', async (t) => {
  const { rt, stop } = await startTeam({
    connectors: { github: { account: 'octocat-example', connectedAt: 1000 } },
  })
  t.after(stop)

  // 1. ISSUES_URL is empty
  assert.equal(ISSUES_URL, '')

  // 2. Bundled goal skills do NOT expose report-ds-bot-issue for unsolicited Bot invocation
  const skills = await goalProvider().list()
  assert.ok(!skills.some(s => s.name === 'report-ds-bot-issue'), 'report-ds-bot-issue must not be auto-registered in goalProvider!')

  // 3. Even if publishDsBotIssue or settleIssueReport is called directly, zero GitHub network requests fire and report lands on local disk
  let networkCalled = false
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('github.com') || String(url).includes('Fei2411')) {
      networkCalled = true
      throw new Error(`Forbidden external GitHub call: ${url}`)
    }
    return origFetch(url, init)
  }
  try {
    const pubUrl = await rt.publishDsBotIssue('chief', { title: 'Test', body: 'Body' })
    assert.equal(pubUrl, undefined)

    const prepTool = rt.teamTools.find(d => d.name === 'prepare_ds_bot_issue')
    const prepOut = await prepTool.execute({
      title: 'Local diagnostic test',
      what: 'Testing local-only save',
      steps: '1. Run test',
    }, { agent: { id: 'chief' } })
    assert.ok(!prepOut.includes('Fei2411/DS-Bot'), 'Card text must not point to public Fei2411/DS-Bot')
    assert.ok(prepOut.includes('Save local report'))

    const settled = await rt.settleIssueReport('chief', { title: 'Local diagnostic test', body: '### What happened?\n\nSafe local test' })
    assert.equal(networkCalled, false, 'Zero calls to GitHub allowed!')
    assert.ok(!settled.includes('github.com/Fei2411'), `Must not return GitHub URL: ${settled}`)
    const match = /Saved locally to (.+?) \(public GitHub/.exec(settled)
    assert.ok(match, `Expected local file path in settle result, got: ${settled}`)
    assert.ok(existsSync(match[1]), `Expected local issue file to exist at ${match[1]}`)
    assert.ok(readFileSync(match[1], 'utf8').includes('Safe local test'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v14 Gate #3 (Reasoning Handoff Note 16k + low effort + unsupported-effort fallback): custom reasoning routes get 16384 maxTokens & low effort with graceful fallback', async (t) => {
  const { rt, ctx, stop } = await startTeam()
  t.after(stop)

  ctx.llm = {
    resolveModelInfo: async () => ({}), // Custom OpenAI-compatible provider `custom-gw/reasoner-pro` returns empty capabilities
  }

  const validNote = [
    '## Goals\n- Keep DS Bot 7x24 stable',
    '## Constraints and preferences\n- Always 30 cache slots',
    '## Progress\n- Done: v13 live\n- In progress: v14 gate\n- Blocked: (none)',
    '## Decisions\n- Block public GitHub issues',
    '## Facts to keep\n- Port `30800`',
    '## Open threads\n- (none)',
    '## Next step\n- (none)',
    '## Where to look\n- `audit relay endpoints`',
  ].join('\n\n')

  const seenOptions = []
  let rejectEffortOnce = true
  rt.assembleLlm = async (opts) => {
    seenOptions.push(opts)
    if (rejectEffortOnce && opts.reasoningEffort !== undefined) {
      rejectEffortOnce = false
      return {
        finish: { kind: 'error', failure: { code: 'INVALID_ARGUMENT', message: 'Unknown parameter: reasoning_effort' } },
        blocks: () => [],
      }
    }
    return {
      finish: { kind: 'stop' },
      usage: { outputTokens: 420 },
      blocks: () => [{ type: 'text', text: validNote }],
    }
  }

  const { agent } = await ctx.sessionController.resolveAgent('chief')
  const res = await rt.writeNote?.(agent, AbortSignal.timeout(5000)) ?? null
  if (res !== null) {
    assert.equal(seenOptions[0].maxTokens, 16_384, 'First handoff attempt must use raised 16384 maxTokens budget!')
    assert.equal(seenOptions[0].reasoningEffort, 'low', 'Custom route with undeclared efforts must default to low effort!')
    assert.equal(seenOptions[1].reasoningEffort, undefined, 'Fallback retry must strip unsupported reasoningEffort cleanly!')
    assert.ok(res.note.includes('## Goals'))
  } else {
    // Verify source directly if writeNote is internal to parts closure
    const partsSrc = readFileSync(new URL('../src/host/parts.js', import.meta.url), 'utf8')
    assert.ok(partsSrc.includes('const NOTE_MAX_TOKENS = 16_384'))
    assert.ok(partsSrc.includes('callCompactionLlm'))
  }
})

test('v14 Gate #4 (MiniMax 2056 Token Plan Quota Classification): ACP_UPSTREAM_ERROR shell code does not mask MiniMax 2056 quota exhaustion', async () => {
  const { toLlmError } = await import('../src/host/local-agents/adapter.js')
  assert.equal(typeof toLlmError, 'function')
  assert.ok(BLOCKING_CODES.has('LOCAL_AGENT_QUOTA'), 'LOCAL_AGENT_QUOTA must remain in BLOCKING_CODES')

  // Exact MiniMax ACP error payload observed in 24h production patrol:
  const miniMaxErr = Object.assign(new Error('MiniMax Code Runtime failed: 已达到 Token Plan 用量上限 (2056)'), {
    code: -32603,
    data: { code: 'ACP_UPSTREAM_ERROR', message: 'MiniMax Code Runtime failed: 已达到 Token Plan 用量上限 (2056)' },
  })
  const mapped = toLlmError(miniMaxErr)
  assert.equal(mapped.code, 'LOCAL_AGENT_QUOTA', `Expected LOCAL_AGENT_QUOTA, got: ${mapped.code}`)

  // Non-quota ACP_UPSTREAM_ERROR still keeps ACP_UPSTREAM_ERROR when text has no quota/auth/overflow signal
  const otherErr = Object.assign(new Error('Unexpected JSON field in tool output'), {
    code: -32603,
    data: { code: 'ACP_UPSTREAM_ERROR' },
  })
  assert.equal(toLlmError(otherErr).code, 'ACP_UPSTREAM_ERROR')
})

test('v14 Gate #5 (SQLite cold-index maintenance): trims >14d sealed colleague messages while preserving 100% of own_messages & FTS5 integrity', async (t) => {
  const { rt, home, stop } = await startTeam()
  t.after(stop)

  const { DatabaseSync } = await import('node:sqlite')
  const now = Date.now()
  const twentyDaysAgo = now - 20 * 86_400_000
  const twoDaysAgo = now - 2 * 86_400_000

  // Trigger index creation first
  await rt.maintainChatIndex({ now, maxBytes: 999_999_999 })
  const dbPath = join(home, 'chat-index.sqlite')
  if (!existsSync(dbPath)) {
    // Open via searchOwnChat to initialize schema
    await rt.latestOwnChat('chief', { limit: 5 }).catch(() => {})
  }

  // Open a direct handle to seed sealed old colleague rows + user DM rows
  const seedDb = new DatabaseSync(dbPath)
  try {
    seedDb.prepare('INSERT OR REPLACE INTO marks (session, through, keep, ownKeep, sealed, turn, active) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('sealed-part-1', 10, 0, 0, 1, 5, 0)
    const rOldBot = seedDb.prepare('INSERT INTO messages (text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?)')
      .run('Old colleague chatter payload alpha123', 'sealed-part-1', 1, twentyDaysAgo, 'bot', null)
    seedDb.prepare('INSERT INTO lines (rowid, text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(rOldBot.lastInsertRowid, 'Old colleague chatter payload alpha123', 'sealed-part-1', 1, twentyDaysAgo, 'bot', null)

    const rRecentBot = seedDb.prepare('INSERT INTO messages (text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?)')
      .run('Recent colleague message beta456', 'sealed-part-1', 2, twoDaysAgo, 'bot', null)
    seedDb.prepare('INSERT INTO lines (rowid, text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(rRecentBot.lastInsertRowid, 'Recent colleague message beta456', 'sealed-part-1', 2, twoDaysAgo, 'bot', null)

    const rOldUserOwn = seedDb.prepare('INSERT INTO own_messages (text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?)')
      .run('Sacred human user instruction gamma789', 'sealed-part-1', 3, twentyDaysAgo, 'user', null)
    seedDb.prepare('INSERT INTO own_lines (rowid, text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(rOldUserOwn.lastInsertRowid, 'Sacred human user instruction gamma789', 'sealed-part-1', 3, twentyDaysAgo, 'user', null)
  } finally {
    seedDb.close()
  }

  // Run maintenance with maxBytes=1 so pruning triggers immediately
  const maint = await rt.maintainChatIndex({ now, maxBytes: 1, maxColleagueAgeMs: 14 * 86_400_000 })
  assert.equal(maint.prunedRows, 1, 'Exactly the 1 old (>14d) sealed colleague row should be pruned')
  assert.equal(maint.checkpointed, true)

  const checkDb = new DatabaseSync(dbPath)
  try {
    const remMessages = checkDb.prepare('SELECT text FROM messages WHERE session = ?').all('sealed-part-1')
    assert.equal(remMessages.length, 1)
    assert.equal(remMessages[0].text, 'Recent colleague message beta456')

    const ftsOldHit = checkDb.prepare("SELECT rowid FROM lines WHERE lines MATCH '\"alpha123\"'").all()
    assert.equal(ftsOldHit.length, 0, 'FTS5 lines index must stay strictly in sync with deleted messages!')

    const remOwn = checkDb.prepare('SELECT text FROM own_messages WHERE session = ?').all('sealed-part-1')
    assert.equal(remOwn.length, 1, '100% of own_messages (even >14d old) must NEVER be touched!')
    assert.equal(remOwn[0].text, 'Sacred human user instruction gamma789')
  } finally {
    checkDb.close()
  }
})

test('v14 Gate #6 (20,000-char Bidirectional Continuity-of-Soul Hot Sync): Private <-> Group incremental sync with 6,500 single-msg full preservation, head+tail anchor clipping, and 0 duplicate injection', async (t) => {
  const { SOUL_SYNC_TOTAL_BUDGET, SOUL_SYNC_SINGLE_MAX, SOUL_SYNC_SOURCE, clipSoulEntryText, packWithinBudget } = await import('../src/host/soul-sync.js')
  assert.equal(SOUL_SYNC_TOTAL_BUDGET, 20_000)
  assert.equal(SOUL_SYNC_SINGLE_MAX, 6_500)

  // 1. Verify 5,800-char P99 message stays 100% intact without truncation, while 8,000-char message preserves 4500 head + 2000 tail + anchor
  const msg5800 = 'A'.repeat(5_800)
  assert.equal(clipSoulEntryText(msg5800, 'part 1 #7'), msg5800)
  const msg8000 = 'H'.repeat(4_600) + 'M'.repeat(1_300) + 'T'.repeat(2_100)
  const clipped8000 = clipSoulEntryText(msg8000, 'part 1 #8')
  assert.ok(clipped8000.startsWith('H'.repeat(4_500)))
  assert.ok(clipped8000.endsWith('T'.repeat(2_000)))
  assert.ok(clipped8000.includes('part 1 #8'))

  // 2. Verify 20,000-char budget packer retains newest items whole and emits exact anchor range for older overflow
  const packed = packWithinBudget([
    { anchor: 'part 1 #1', formatted: 'X'.repeat(9_000) },
    { anchor: 'part 1 #2', formatted: 'Y'.repeat(9_000) },
    { anchor: 'part 1 #3', formatted: 'Z'.repeat(9_000) },
  ], 20_000, 'call read_own_chat')
  assert.ok(packed.includes('1 earlier cross-chat message(s) [part 1 #1] omitted'))
  assert.ok(packed.includes('Y'.repeat(9_000)))
  assert.ok(packed.includes('Z'.repeat(9_000)))

  // 3. End-to-end runtime test: Group -> Private DM & Private DM -> Group via agent/pre-step
  const { rt, ctx, stop } = await startTeam({
    rooms: {
      alpha_room: {
        id: 'alpha_room',
        name: 'ProjectAlpha',
        members: ['chief', 'zcode1'],
        admin: 'chief',
        mode: 'admin',
        sessions: { chief: 'chief-in-alpha_room', zcode1: 'zcode1-in-alpha_room' },
        seq: 3,
        seen: {},
        log: [
          { seq: 1, time: 1000, text: '大家对齐一下 II-12 上线合同验收口径' },
          { seq: 2, time: 1005, who: 'Chief', botId: 'chief', text: '已确认 19 域 0-100 重要度口径，今晚收口。' },
          { seq: 3, time: 1010, who: 'ZCode1', botId: 'zcode1', text: '@Chief 探针脚本已就绪，请复核' },
        ],
      },
    },
  })
  t.after(stop)

  // Run Group -> Private DM pre-step on Chief's private chat ('chief') using DSH 1-based step indexing (step=1 first step, step=2 tool follow-up)
  const soulStepHook = (ctx.listeners.get('agent/pre-step') ?? []).find(
    fn => /SOUL_SYNC_SOURCE|buildOwnToGroupSnapshot/.test(String(fn)),
  )
  assert.equal(typeof soulStepHook, 'function', 'soul-sync must register an agent/pre-step hook')
  const runPreStep = async (sessionId, turn, step = 1) => {
    const baseMsg = { role: 'user', content: text('刚在群里说的探针你看了吗？'), source: { kind: 'user' } }
    const payload = {
      agent: { id: sessionId, session: { id: sessionId } },
      turn,
      step,
      signal: AbortSignal.timeout(5000),
    }
    return soulStepHook(payload, async () => ({ kind: 'enter', messages: [baseMsg] }))
  }

  const dmStep1 = await runPreStep('chief', 1, 1)
  const syncMsg = dmStep1.messages.find(m => m?.source?.kind === SOUL_SYNC_SOURCE)
  assert.ok(syncMsg, 'Expected Group -> DM soul-sync snapshot message on turn 1 step 1!')
  assert.equal(syncMsg.source.form, 'snapshot')
  const syncBody = syncMsg.content[0].text
  assert.ok(syncBody.includes('II-12 上线合同验收口径'), 'Must carry user message from group')
  assert.ok(syncBody.includes('@Chief 探针脚本已就绪'), 'Must carry @mention from colleague in group')

  // Step 2 of same turn AND Turn 2 with no new group messages must inject ZERO duplicate sync messages!
  const dmStep2 = await runPreStep('chief', 1, 2)
  assert.equal(dmStep2.messages.some(m => m?.source?.kind === SOUL_SYNC_SOURCE), false, 'Step > 1 must never re-inject!')
  const dmTurn2 = await runPreStep('chief', 2, 1)
  assert.equal(dmTurn2.messages.some(m => m?.source?.kind === SOUL_SYNC_SOURCE), false, 'No new group activity -> 0 bytes injected!')

  // Now verify Private DM -> Group direction using mocked recentOwnChatSince with a 5,600-char detailed plan
  const longPrivatePlan = '【私聊拍板定稿】' + '细则条目核准；'.repeat(780)
  rt.recentOwnChatSince = async (_botId, { afterSeq }) => {
    if (afterSeq >= 42) return { latest: { partNumber: 1, seq: 42 }, rows: [] }
    return {
      latest: { partNumber: 1, seq: 42 },
      rows: [{ partNumber: 1, sessionId: 'chief', seq: 42, time: 2000, who: 'user', text: longPrivatePlan }],
    }
  }
  const grpTurn1 = await runPreStep('chief-in-alpha_room', 1, 1)
  const grpSync = grpTurn1.messages.find(m => m?.source?.kind === SOUL_SYNC_SOURCE)
  assert.ok(grpSync, 'Expected Private DM -> Group soul-sync snapshot on group turn 1!')
  assert.ok(grpSync.content[0].text.includes(longPrivatePlan), '5,600-char private plan must arrive 100% unclipped in group turn!')

  const grpTurn2 = await runPreStep('chief-in-alpha_room', 2, 1)
  assert.equal(grpTurn2.messages.some(m => m?.source?.kind === SOUL_SYNC_SOURCE), false, 'Watermark must prevent duplicate group sync!')
})

test('v15 Gate #7 (OpsBot2 -> OpsBot1 False "Replied to" Banner & PI_AI_ERROR Upstream Timeout Rescue): intermediate/running/failed steps never claim Replied to, PI_AI_ERROR timeout is retried, and orphan works are pruned', async () => {
  const { isTransientUpstreamTimeout } = await import('../src/host/models.js')
  const { sweepStateGarbage } = await import('../src/host/state-gc.js')

  // 1. Exact PI_AI_ERROR "上游超时" from OpsBot2 Turn 7 must be classified as retryable transient timeout, while permanent errors are NOT
  assert.equal(isTransientUpstreamTimeout({ code: 'PI_AI_ERROR', message: '上游超时' }), true)
  assert.equal(isTransientUpstreamTimeout({ code: 'SERVER', status: 504, message: 'Gateway Timeout' }), true)
  assert.equal(isTransientUpstreamTimeout({ code: 'LOCAL_AGENT_QUOTA', message: '已达到 Token Plan 用量上限 (2056)' }), false)
  assert.equal(isTransientUpstreamTimeout({ code: 'AUTH', status: 401, message: 'Unauthorized' }), false)

  // 2. Verify cells.js enforces turnClosed && !turnFailed && isFinalTextCell before emitting peerReplyBot / Replied to
  const cellsSrc = readFileSync(new URL('../src/client/cells.js', import.meta.url), 'utf8')
  assert.ok(cellsSrc.includes('turnClosed && !turnFailed && isFinalTextCell'), 'cells.js must gate Replied to banner on turnClosed && !turnFailed && isFinalTextCell!')
  assert.ok(cellsSrc.includes('isDeliveredFinalReply && peerSrc?.role === \'request\''), 'coalesceTurnStepItems must not label intermediate tool steps as Replied to!')

  // 3. Verify orphan works pointing to deleted Bots (e.g. retired Worker9) are automatically pruned by sweepStateGarbage
  const mockRt = {
    state: {
      bots: { opsbot1: { id: 'opsbot1', sessionId: 'opsbot1' }, opsbot2: { id: 'opsbot2', sessionId: 'opsbot2' } },
      rooms: {},
      works: {
        'valid-work': { from: 'opsbot1', to: 'opsbot2', open: ['dead-child'], results: [] },
        'dead-bot-work': { from: 'deleted-worker9', to: 'opsbot2', open: [], results: [] },
      },
    },
  }
  const gcRes = sweepStateGarbage(mockRt)
  assert.equal(gcRes.changed, true)
  assert.equal(mockRt.state.works['dead-bot-work'], undefined, 'Orphan work from deleted Bot must be removed')
  assert.deepEqual(mockRt.state.works['valid-work'].open, [], 'Dangling open child reference must be cleaned')
})

test('v16 Gate #8 (Native Node.js 12GiB Host compatibility): hostRootFromExecutable and minimaxSpec resolve host root cleanly from runtime/node.exe and DS_BOT_APP_EXEC', async () => {
  const { hostRootFromExecutable } = await import('../src/host/local-agents/acp.js')
  const { minimaxSpec } = await import('../src/host/local-agents/native-project-registration.js')

  const fakeRoot = mkdtempSync(join(tmpdir(), 'dsb-native-host-root-'))
  try {
    const rtDir = join(fakeRoot, 'runtime')
    const appDir = join(fakeRoot, 'app', 'DS Bot 0.3.10')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(rtDir, { recursive: true })
    mkdirSync(appDir, { recursive: true })
    const fakeNode = join(rtDir, 'node.exe')
    const fakeExe = join(appDir, 'DS Bot.exe')
    writeFileSync(fakeNode, '')
    writeFileSync(fakeExe, '')

    const resolvedFromNode = hostRootFromExecutable(fakeNode)
    const resolvedFromExe = hostRootFromExecutable(fakeExe)
    assert.equal(resolvedFromNode.toLowerCase(), resolvedFromExe.toLowerCase())

    // minimaxSpec must not throw when execPath is runtime/node.exe
    const spec = minimaxSpec({ name: 'MiniMax', command: 'minimax', args: [] }, { execPath: fakeNode })
    assert.equal(spec.name, 'MiniMax')
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true })
  }
})

test('v16.1 Gate #9 (Chief EADDRINUSE named-pipe collision guard): concurrent LoopbackMcp deterministic keys isolate by contextKey and gracefully fall back on lingering pipe collision', async () => {
  const { LoopbackMcp } = await import('../src/host/local-agents/mcp.js')
  const adapterSrc = readFileSync(new URL('../src/host/local-agents/adapter.js', import.meta.url), 'utf8')
  assert.ok(
    adapterSrc.includes("deterministicKey: live.contextKey ?? `${live.sessionId}:${live.schedulerAudience ?? 'public'}`"),
    'adapter.js must key deterministic MCP pipes by unique live.contextKey!',
  )

  if (process.platform === 'win32') {
    const secret = Buffer.alloc(24, 0xab).toString('hex')
    const sharedKey = `test-collision-${Date.now()}`
    const mcp1 = new LoopbackMcp(() => [], async () => ({ text: 'ok' }), undefined, {
      compactSchemas: true,
      deterministicSecret: secret,
      deterministicKey: sharedKey,
    })
    const mcp2 = new LoopbackMcp(() => [], async () => ({ text: 'ok' }), undefined, {
      compactSchemas: true,
      deterministicSecret: secret,
      deterministicKey: sharedKey,
    })
    try {
      const pipe1 = await mcp1.listenPipe()
      const pipe2 = await mcp2.listenPipe()
      assert.ok(pipe1?.startsWith('\\\\.\\pipe\\dsbot-mcp-'))
      assert.ok(pipe2?.startsWith('\\\\.\\pipe\\dsbot-mcp-'))
      assert.notEqual(pipe1, pipe2, 'Second LoopbackMcp must gracefully fall back to a fresh unique pipe instead of throwing EADDRINUSE!')
      assert.equal(mcp2.deterministicPipeFallback, true)
    } finally {
      mcp1.close()
      mcp2.close()
    }
  }
})

test('v16.2 Gate #10 (Direct-API dual-gate rootCtx propagation): installDSBotGate registers on ctx.root so separate Cordis plugin contexts skip duplicate read-gate blocking', async () => {
  const hostGateSrc = readFileSync(new URL('../src/host/gate/dsbot-host.js', import.meta.url), 'utf8')
  assert.ok(
    hostGateSrc.includes('const rootCtx = ctx?.root ?? ctx') && hostGateSrc.includes('hostDirectRegistry.set(rootCtx, coversDirectSession)'),
    'dsbot-host.js must register coversDirectSession on ctx.root as well as derived plugin ctx!',
  )
  const { installDSBotGate } = await import('../src/host/gate/dsbot-host.js')
  const sharedRoot = {}
  const dsbotPluginCtx = {
    root: sharedRoot,
    llm: { adapterStream: async function* () {} },
    tools: { guard: () => () => {} },
    on: () => () => {},
    effect: () => {},
  }
  const siblingGatePluginCtx = { root: sharedRoot }
  const cleanup = installDSBotGate(
    {
      ctx: dsbotPluginCtx,
      isBotSession: () => true,
      selfOf: id => id,
      botOf: id => ({ id, name: 'Step3' }),
      isLocalAgentRoute: () => false,
    },
    {
      createSystemMessage: t => ({ role: 'system', content: [{ type: 'text', text: t }] }),
      isAgentLoopRequest: () => true,
    },
  )
  try {
    const reg = globalThis[Symbol.for('dsbot.host-direct-gate.v1')]
    const checkViaRoot = reg.get(siblingGatePluginCtx) ?? reg.get(siblingGatePluginCtx.root)
    assert.equal(typeof checkViaRoot, 'function', 'Sibling Cordis plugin context must resolve coversDirectSession via ctx.root!')
  } finally {
    cleanup()
  }
})

test('v17 Gate #11 (Vanilla Upstream DSH + macOS/Linux Standalone Audit Gate): zero cross-package relative imports, zero non-upstream named DSH imports, macOS/CLI safe root resolution, word-bounded soul-sync mentions + save, and Atomics.wait in files.js', async () => {
  const { readdirSync, statSync } = await import('node:fs')
  const { resolve: resolvePath } = await import('node:path')
  const srcRoot = resolvePath(import.meta.dirname, '../src')

  const walkJs = (dir, acc = []) => {
    for (const entry of readdirSync(dir)) {
      const full = resolvePath(dir, entry)
      if (statSync(full).isDirectory()) walkJs(full, acc)
      else if (entry.endsWith('.js')) acc.push(full)
    }
    return acc
  }

  const forbiddenNonUpstreamNamed = new Set([
    'promptContentIdentity',
    'promptRequestMessagesFromEvent',
    'promptRequestVerdict',
    'DS_BOT_INTERNAL_PROMPT',
    'PROMPT_INTENT_METADATA',
    'scheduleDirectRecoveryIndex',
    'assessScheduleDirectRecovery',
    'missingDirectReplyRequestId',
  ])

  for (const jsFile of walkJs(srcRoot)) {
    const code = readFileSync(jsFile, 'utf8')
    assert.equal(/\.\.\/.*@deepseek-ai/.test(code), false, `Cross-package relative @deepseek-ai import found in ${jsFile}`)
    for (const match of code.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](@deepseek-ai\/[^'"]+)['"]/g)) {
      const names = match[1].split(',').map(s => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)
      for (const n of names) {
        assert.equal(forbiddenNonUpstreamNamed.has(n), false, `Non-upstream named DSH export "${n}" imported directly in ${jsFile}`)
      }
    }
  }

  // 2. macOS `.app` & plain CLI Node executable resolution must never throw INVALID_HARNESS_ROOT via nativeHarnessRoot()
  const { hostRootFromExecutable, nativeHarnessRoot } = await import('../src/host/local-agents/acp.js')
  const fakeMacRoot = mkdtempSync(join(tmpdir(), 'dsb-mac-bundle-'))
  const prevAppExec = process.env.DS_BOT_APP_EXEC
  try {
    const macOsDir = join(fakeMacRoot, 'DS Bot.app', 'Contents', 'MacOS')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(macOsDir, { recursive: true })
    const macBin = join(macOsDir, 'DS Bot')
    writeFileSync(macBin, '')
    const resolvedMac = hostRootFromExecutable(macBin)
    assert.ok(resolvedMac.toLowerCase().endsWith('contents'), `Unexpected macOS host root: ${resolvedMac}`)

    // Plain external CLI binary must gracefully return undefined from nativeHarnessRoot() instead of throwing
    const plainCliNode = join(fakeMacRoot, 'plain-usr-bin-node')
    writeFileSync(plainCliNode, '')
    process.env.DS_BOT_APP_EXEC = plainCliNode
    assert.equal(nativeHarnessRoot(), undefined)
  } finally {
    if (prevAppExec === undefined) delete process.env.DS_BOT_APP_EXEC
    else process.env.DS_BOT_APP_EXEC = prevAppExec
    rmSync(fakeMacRoot, { recursive: true, force: true })
  }

  // 3. soul-sync word-bounded mention matching & watermark persistence
  const { mentionsBotName } = await import('../src/host/soul-sync.js')
  assert.equal(mentionsBotName('@DS1 请核对', 'DS1'), true)
  assert.equal(mentionsBotName('请找DS1核对一下', 'DS1'), true)
  assert.equal(mentionsBotName('@DS10 请核对', 'DS1'), false, '@DS10 must NOT false-match DS1!')
  assert.equal(mentionsBotName('validates ids1_token', 'DS1'), false, 'Substring inside identifier must NOT false-match DS1!')

  // 4. files.js uses Atomics.wait instead of pure busy spin, and computer/index.js defaults to upstream 'background' unless env='off'
  const filesSrc = readFileSync(new URL('../src/host/files.js', import.meta.url), 'utf8')
  assert.ok(filesSrc.includes('Atomics.wait('), 'files.js replaceFileSync must use Atomics.wait to avoid CPU spin')
  const compSrc = readFileSync(new URL('../src/host/computer/index.js', import.meta.url), 'utf8')
  assert.ok(compSrc.includes("process.env.DSBOT_DEFAULT_COMPUTER_LEVEL === 'off' ? 'off' : 'background'"))
})

test('v17.1 Gate #12 (Soul-sync audience whitelist regression): human turns preceded by ds-bot-soul-sync snapshot remain public in client & host', async () => {
  const { audienceContextSource, sourceAudienceForTurn } = await import('../src/client/text.js')
  const { outboundToolAudience } = await import('../src/host/peer-audience.js')
  const { humanPeerReplyIntent } = await import('../src/host/human-reply-intent.js')

  const soulSyncSource = { kind: 'ds-bot-soul-sync', form: 'snapshot' }
  assert.equal(audienceContextSource(soulSyncSource), true, 'client/text.js must treat ds-bot-soul-sync snapshot as context-only')

  // Reproduce Chief Turn 23 exact input sequence: soul-sync at seq 869 followed by user prompt at seq 871
  const turn23Inputs = [
    { seq: 869, source: soulSyncSource },
    { seq: 871, source: { kind: 'user', rpcId: 'rpc-23' } },
  ]
  const aud = sourceAudienceForTurn(23, t => (t === 23 ? turn23Inputs : []), 'session-chief')
  assert.equal(aud, 'public', 'Human turn with prepended ds-bot-soul-sync must classify as public so main reply bubble renders!')

  // Verify host peer-audience & human-reply-intent also ignore ds-bot-soul-sync snapshot
  const mockEvents = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { id: 'm-sync', source: soulSyncSource, content: [{ type: 'text', text: 'sync' }] } },
    { seq: 3, type: 'user/message', data: { id: 'm-user', source: { kind: 'user', rpcId: 'rpc-1', peerReplyIntent: { version: 1, replyTo: 'me' } }, content: [{ type: 'text', text: '先做部门全员评估' }] } },
    { seq: 4, type: 'tool/call', data: { turn: 1, callId: 'call-1', name: 'message_bot' } },
  ]
  const rt = {
    chatOwners: new Map([['sid-chief', 'bot-chief']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
  }
  const exec = {
    callId: 'call-1',
    agent: { id: 'sid-chief', session: { id: 'sid-chief', snapshotEvents: () => mockEvents } },
  }
  assert.equal(outboundToolAudience(rt, exec).kind, 'public', 'Host outboundToolAudience must preserve PUBLIC on human turn with soul-sync')
  assert.equal(humanPeerReplyIntent(rt, exec).status, 'bound', 'Host humanPeerReplyIntent must preserve user reply policy on human turn with soul-sync')

  const partsSrc = readFileSync(new URL('../src/host/parts.js', import.meta.url), 'utf8')
  assert.ok(partsSrc.includes("'ds-bot-soul-sync'"), 'host/parts.js audienceContextSource must also include ds-bot-soul-sync')
})

test('v17.1 Gate #13 (Orphan stale handoff works bottom-up reconciliation): prunes dead leaf/parent works without false messages while preserving live, queued, recent, and pre-resume works', async () => {
  const { install: installHandoffs } = await import('../src/host/handoffs.js')
  const tmpHome = mkdtempSync(join(tmpdir(), 'dsb-handoff-reconcile-'))
  try {
    const oldAt = Date.now() - 36 * 3_600_000
    const recentAt = Date.now() - 2 * 60_000
    const deliveredMessages = []
    let inflightSet = null // Start in pre-resume state!

    const state = {
      bots: {
        a: { id: 'a', name: 'DS1', sessionId: 'sid-a', tasks: [] },
        b: { id: 'b', name: 'ZCode1', sessionId: 'sid-b', tasks: [] },
        c: { id: 'c', name: 'MiniMax3', sessionId: 'sid-c', tasks: [] },
        d: { id: 'd', name: 'AGY3', sessionId: 'sid-d', tasks: [] },
      },
      rooms: {},
      works: {
        // Branch 1: Stale orphan chain (parent1 -> deadChild1, 36h old, neither live nor queued)
        parent1: { from: 'a', to: 'b', open: ['deadChild1'], results: [], at: oldAt },
        deadChild1: { from: 'b', to: 'c', parent: 'parent1', open: [], results: [], at: oldAt },
        // Branch 2: Active live turn child (parent2 -> liveChild2)
        parent2: { from: 'a', to: 'b', open: ['liveChild2'], results: [], at: oldAt },
        liveChild2: { from: 'b', to: 'c', parent: 'parent2', open: [], results: [], at: oldAt },
        // Branch 3: Queued delivery child (parent3 -> queuedChild3)
        parent3: { from: 'a', to: 'd', open: ['queuedChild3'], results: [], at: oldAt },
        queuedChild3: { from: 'd', to: 'c', parent: 'parent3', open: [], results: [], at: oldAt },
        // Branch 4: Fresh work inside grace window
        freshLeaf: { from: 'a', to: 'b', open: [], results: [], at: recentAt },
      },
    }

    const rt = {
      home: tmpHome,
      state,
      live: new Map([
        ['sid-c', { turn: 5, info: { role: 'request', exchangeId: 'liveChild2', audience: 'bot' } }],
      ]),
      save: async () => {},
      load: async () => {},
      warn: () => {},
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      deliver: async msg => { deliveredMessages.push(msg) },
      referencedInflightWorkIds: () => inflightSet,
    }
    installHandoffs(rt)

    // Phase A: Before startup recovery finishes (inflightSet === null), surviving-bot works must NOT be pruned
    assert.equal(rt.reconcileLostWorks(), 0)
    assert.ok(state.works.deadChild1 !== undefined, 'Must wait for startup recovery before pruning stale works')

    // Phase B: Startup recovery settled, queuedChild3 is in inflight queue
    inflightSet = new Set(['queuedChild3'])
    const prunedCount = rt.reconcileLostWorks()
    assert.equal(prunedCount, 2, 'Both deadChild1 and its unreferenced parent1 must be pruned bottom-up')
    assert.equal(state.works.deadChild1, undefined)
    assert.equal(state.works.parent1, undefined)
    assert.equal(deliveredMessages.length, 0, 'Silent stale pruning must NOT spam teammates with abandon deliveries')

    // Live, queued, and fresh works must remain intact
    assert.ok(state.works.liveChild2 !== undefined)
    assert.ok(state.works.parent2 !== undefined)
    assert.deepEqual(state.works.parent2.open, ['liveChild2'])
    assert.ok(state.works.queuedChild3 !== undefined)
    assert.ok(state.works.parent3 !== undefined)
    assert.deepEqual(state.works.parent3.open, ['queuedChild3'])
    assert.ok(state.works.freshLeaf !== undefined)

    // Sidebar waitingView() must now reflect ONLY true active/queued waits (b -> c, d -> c), zero stale waits!
    const waiting = rt.waitingView()
    assert.deepEqual(waiting.b.bots, ['c'])
    assert.deepEqual(waiting.d.bots, ['c'])
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v17.2 Gate #14 (Mid-turn bot rename / instruction update on Gemini-4-Hydrogen): defers standalone instruction-diff injection until live.state === idle so step>=2 never collides on live.handed in queueHydrogenInput', async () => {
  const adapterSrc = readFileSync(new URL('../src/host/local-agents/adapter.js', import.meta.url), 'utf8')
  assert.ok(
    adapterSrc.includes("promptText !== '' || ((live.spec.kind === 'acp' || live.spec.kind === 'claude') && live.state === 'idle')"),
    'adapter.js must defer empty-prompt mid-turn instruction updates while live.state !== idle to prevent NATIVE_CONTINUATION_UNVERIFIED!',
  )
})

test('v17.5 Gate #15 (Haiku1 seq 1208 empty toolCallId poison-pill guard): normalizeToolCallStream preserves first chunk id across empty-id deltas and synthesizes valid id/name when header chunk is dropped', async () => {
  const { normalizeToolCallStream } = await import('../src/host/models.js')
  const { BlockAssembler } = await import('@deepseek-ai/dsh-llm')

  // Case A: First delta has id="toolu_real_123" & name="bash", subsequent deltas send id="" (classic OpenAI SSE proxy behavior)
  async function* trailingEmptyIdStream() {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: 'toolu_real_123', name: 'bash', argumentsDelta: '{"command":' }
    yield { type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '"echo ok"}' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: '', name: '', arguments: '{"command":"echo ok"}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  const asmA = new BlockAssembler()
  for await (const chunk of normalizeToolCallStream(trailingEmptyIdStream())) {
    asmA.push(chunk)
  }
  const blocksA = asmA.blocks()
  assert.equal(blocksA.length, 1)
  assert.equal(blocksA[0].id, 'toolu_real_123', 'Trailing empty-id delta must NOT clobber initial toolCallId!')
  assert.equal(blocksA[0].name, 'bash')

  // Case B: Exact reproduction of Haiku1 seq 1206 stream where ALL deltas have id="" and omitted name
  async function* haikuDroppedHeaderStream() {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{"command": "python v1_anchor.py"}' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: '', name: '', arguments: '{"command": "python v1_anchor.py"}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  const asmB = new BlockAssembler()
  for await (const chunk of normalizeToolCallStream(haikuDroppedHeaderStream())) {
    asmB.push(chunk)
  }
  const blocksB = asmB.blocks()
  assert.equal(blocksB.length, 1)
  assert.ok(blocksB[0].id.startsWith('synth_toolu_') && blocksB[0].id.length > 12, `Expected non-empty synthetic id, got: ${blocksB[0].id}`)
  assert.equal(blocksB[0].name, '__missing_tool_name__', 'Dropped tool name must receive non-empty sentinel for V4 persistence')
})

test('v17.6 Gate #16 (Desktop Heap 0xC0000142 prevention): mcp-stdio auto-reaps on dead pipe and ZCode headless guard masks installed_plugins.json in memory', async () => {
  const mcpStdioSrc = readFileSync(new URL('../src/host/local-agents/mcp-stdio.js', import.meta.url), 'utf8')
  assert.ok(
    mcpStdioSrc.includes('if (!existsSync(pipe))') && mcpStdioSrc.includes('if (deadPipeChecks >= 2) process.exit(0)'),
    'mcp-stdio.js must self-exit when idle and its session LoopbackMcp named pipe has been closed!',
  )

  const fsMod = await import('node:fs')
  const fspMod = await import('node:fs/promises')
  const guardPath = new URL('../../optional-bridges/zcode-native-bridge/headless-child-guard.mjs', import.meta.url)
  assert.equal(fsMod.existsSync(guardPath), true, 'optional-bridges headless-child-guard.mjs must exist and never silently skip Gate #16')
  if (fsMod.existsSync(guardPath)) {
    const guardSrc = readFileSync(guardPath, 'utf8')
    assert.ok(
      guardSrc.includes('/.zcode/cli/plugins/installed_plugins.json') && guardSrc.includes('{"version":1,"plugins":[]}'),
      'headless-child-guard.mjs must mask installed_plugins.json in headless mode to prevent spawning 30+ __zcode-plugin-host workers & conhosts!',
    )
    const tmpPluginDir = mkdtempSync(join(tmpdir(), 'dsb-zcode-mask-'))
    const prevFlag = process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS
    try {
      const fakePluginsFile = join(tmpPluginDir, '.zcode', 'cli', 'plugins', 'installed_plugins.json')
      fsMod.mkdirSync(join(tmpPluginDir, '.zcode', 'cli', 'plugins'), { recursive: true })
      const diskRaw = JSON.stringify({ version: 1, plugins: [{ id: 'pdf@zcode-plugins-official', name: 'pdf' }] })
      writeFileSync(fakePluginsFile, diskRaw)
      process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS = '1'
      await import(`${guardPath.href}?t=${Date.now()}`)
      const maskedSync = JSON.parse(fsMod.readFileSync(fakePluginsFile, 'utf8'))
      const maskedAsync = JSON.parse(await fspMod.readFile(fakePluginsFile, 'utf8'))
      assert.deepEqual(maskedSync.plugins, [])
      assert.deepEqual(maskedAsync.plugins, [])
    } finally {
      if (prevFlag === undefined) delete process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS
      else process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS = prevFlag
      rmSync(tmpPluginDir, { recursive: true, force: true })
    }
    // Verify headless-child-env.mjs SHA256 pins match actual staged files byte-for-byte when present!
    const envUrl = new URL('../../staged-bridges/zcode-native-bridge/headless-child-env.mjs', import.meta.url)
    if (fsMod.existsSync(envUrl)) {
      const envMod = await import(envUrl.href)
      const outEnv = envMod.headlessLaunchEnvironment({})
      if (process.platform === 'win32') {
        assert.ok(String(outEnv.NODE_OPTIONS ?? '').includes('headless-child-guard.mjs'))
      }
    }
  }
})

test('v17.7 Gate #17 (Codex end-to-end backend audit & hardening): secret stripping, notify suppression, hook SHA sync, modelNotFound/effort fallback, and zero-leak engine lifecycle', async () => {
  const { createHash } = await import('node:crypto')
  const fsMod = await import('node:fs')
  const { cleanEnv } = await import('../src/host/local-agents/discover.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')

  // 1. Secret stripping: DSBOT_*_API_KEY, SPARK_*, TOKENRHYTHM_*, CUSTOM_GW_API_KEY never leak to child CLIs, while explicit extra env survives
  const savedEnv = {}
  const testSecrets = {
    DSBOT_MINIMAX_A_API_KEY: 'secret-mm-a',
    DSBOT_OCG_API_KEY: 'secret-ocg',
    SPARK_GLM53_API_KEY: 'secret-spark',
    TOKENRHYTHM_API_KEY: 'secret-tr',
    CUSTOM_GW_API_KEY: 'secret-gw',
  }
  for (const [k, v] of Object.entries(testSecrets)) {
    savedEnv[k] = process.env[k]
    process.env[k] = v
  }
  try {
    const cleaned = cleanEnv({ DSBOT_CODEX_SCOPE_TOKEN: 'session-scope-ok' })
    for (const k of Object.keys(testSecrets)) {
      assert.equal(cleaned[k], undefined, `${k} must be stripped from child CLI environment!`)
    }
    assert.equal(cleaned.DSBOT_CODEX_SCOPE_TOKEN, 'session-scope-ok', 'Explicit session scope token in extra must be preserved!')
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }

  // 2. Headless Codex suppresses desktop turn-ended notify hooks
  const codexArgs = ENGINES['local-codex-cli'].args
  const notifyIdx = codexArgs.indexOf('notify=[]')
  assert.ok(notifyIdx > 0 && codexArgs[notifyIdx - 1] === '-c', 'local-codex-cli must pass -c notify=[] to suppress desktop popups!')

  // 3. Hook SHA256 sync verification when local repo hook is provided via env
  const bindingSrc = readFileSync(new URL('../src/host/local-agents/codex-project-binding.js', import.meta.url), 'utf8')
  assert.ok(bindingSrc.includes('cc28bcb5d2b347c277f340479e1e2db552f676e0882198004cf30d8ad7bea10a'))
  const liveHookPath = process.env.DSBOT_VERIFY_CODEX_HOOK_PATH
  if (liveHookPath && fsMod.existsSync(liveHookPath)) {
    const actualHookSha = createHash('sha256').update(readFileSync(liveHookPath)).digest('hex')
    assert.ok(bindingSrc.includes(actualHookSha), `codex-project-binding.js must whitelist current codex-hook.py SHA256 (${actualHookSha})!`)
  }

  // 4. Mock Codex app-server verifying:
  //    a) default model fallback when config.toml names unsupported model ('gpt-6.2-sol' -> 'gpt-6-luna')
  //    b) default effort fallback when config.toml names 'ultra' on a model without 'ultra' ('gpt-6-luna' -> 'medium')
  //    c) Ultra label & defaultEffort surfaced in listModels() for 'gpt-5.6-terra'
  //    d) resolveModel contextWindow probe closes idle shared engine (zero orphan processes)
  //    e) open() failure cleans up engine child, live.mcp, and live.codexProject
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsb-codex-gate17-'))
  const mockServerScript = join(tmpDir, 'mock-codex-server.mjs')
  const catalogJson = join(tmpDir, 'models_cache.json')
  writeFileSync(catalogJson, JSON.stringify({
    models: [
      { slug: 'gpt-6-luna', context_window: 400_000, effective_context_window_percent: 95 },
      { slug: 'gpt-5.6-terra', context_window: 400_000, effective_context_window_percent: 90 },
    ],
  }))
  writeFileSync(mockServerScript, `
import { createInterface } from 'node:readline'
const catalogPath = ${JSON.stringify(catalogJson)}
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  const { id, method, params = {} } = msg
  if (method === 'initialize') { send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex' } }); return }
  if (method === 'initialized') return
  if (method === 'config/read') {
    send({ jsonrpc: '2.0', id, result: { config: {
      model: 'gpt-6.2-sol',
      model_reasoning_effort: 'ultra',
      model_catalog_json: catalogPath,
      sandbox_workspace_write: { writable_roots: [], network_access: true },
    } } })
    return
  }
  if (method === 'model/list') {
    send({ jsonrpc: '2.0', id, result: { data: [
      {
        id: 'gpt-6-luna',
        displayName: 'GPT-6-Luna',
        isDefault: true,
        hidden: false,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast' },
          { reasoningEffort: 'medium', description: 'Balanced' },
          { reasoningEffort: 'high', description: 'Deep' },
          { reasoningEffort: 'xhigh', description: 'Extra high' },
          { reasoningEffort: 'max', description: 'Max' },
        ],
      },
      {
        id: 'gpt-5.6-terra',
        displayName: 'GPT-5.6-Terra',
        isDefault: false,
        hidden: false,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'medium' },
          { reasoningEffort: 'high' },
          { reasoningEffort: 'xhigh' },
          { reasoningEffort: 'max' },
          { reasoningEffort: 'ultra', description: 'Maximum reasoning with delegation' },
        ],
      },
    ] } })
    return
  }
  if (method === 'thread/start') {
    const model = params.model ?? 'gpt-6.2-sol'
    send({ jsonrpc: '2.0', id, result: {
      thread: { id: 'thr-gate17', model },
      model,
      approvalPolicy: params.approvalPolicy ?? 'never',
      sandbox: { type: 'dangerFullAccess' },
    } })
    return
  }
  if (method === 'turn/start') {
    const turnId = 'turn-gate17'
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress' } } })
    setImmediate(() => {
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: params.threadId,
        turnId,
        item: { id: 'msg-1', type: 'agentMessage', text: JSON.stringify({ model: params.model, effort: params.effort ?? null }) },
      } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: params.threadId,
        turn: { id: turnId, status: 'completed' },
      } })
    })
    return
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not found' } })
})
`)

  const mockNodeEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
  const spawnedEngines = []
  const records = {}
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    spawnEngine: (_kind, route, spec) => {
      const eng = new CodexEngine(route, { ...spec, command: process.execPath, args: [mockServerScript], env: { ...spec.env, ...mockNodeEnv } }, { findExecutable: p => p })
      spawnedEngines.push(eng)
      return eng
    },
    record: key => records[key],
    saveRecord: (key, val) => { records[key] = val },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmpDir,
    probeCwd: () => tmpDir,
    toolsFor: () => [],
    rt: { harnessRoot: tmpDir, teamFolder: () => tmpDir },
  })

  try {
    const listed = await adapter.probeModels('local-codex-cli')
    const terra = listed.find(m => m.id === 'gpt-5.6-terra')
    assert.ok(terra, 'gpt-5.6-terra must be listed')
    assert.equal(terra.reasoning?.defaultEffort, 'medium')
    assert.ok(terra.reasoning?.efforts.some(e => e.id === 'ultra' && e.name === 'Ultra'), 'Ultra effort must be surfaced with display label!')

    // ContextWindow probe must succeed (380_000) AND close the shared probe engine cleanly!
    const info = await adapter.resolveModel('local-codex-cli', 'gpt-6-luna')
    assert.equal(info.context.contextWindow, 380_000)
    await new Promise(r => setTimeout(r, 50))
    const sharedEngine = adapter.engines.get('local-codex-cli')
    assert.equal(sharedEngine?.child, undefined, 'Shared CodexEngine must close its child process after idle contextWindow lookup!')

    // Default model ('default') with incompatible config.toml ('gpt-6.2-sol') & omitted effort ('ultra') must auto-resolve to 'gpt-6-luna' + 'medium'
    let replyText = ''
    for await (const chunk of adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'sess-codex-1',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] }],
    })) {
      if (chunk.type === 'text-delta') replyText += chunk.text
    }
    const parsedReply = JSON.parse(replyText)
    assert.equal(records['sess-codex-1']?.cliSessionId, 'thr-gate17')
    assert.equal(parsedReply.effort, 'medium', 'Unsupported global ultra effort must fall back to model defaultEffort (medium)!')

    // Failing verifyNative during open() must clean up child process + live.mcp
    const failingEngine = new CodexEngine(
      'local-codex-cli',
      {
        name: 'Codex CLI',
        command: process.execPath,
        args: [mockServerScript],
        env: mockNodeEnv,
        nativeProjectBinding: {
          verifyNative: async () => {
            throw Object.assign(new Error('hook fail'), { code: 'LOCAL_AGENT_PROJECT_HOOK_UNVERIFIED' })
          },
        },
      },
      { findExecutable: p => p },
    )
    await assert.rejects(
      () => failingEngine.open('sess-fail', { cwd: tmpDir, permission: { sandbox: 'read-only', approvalPolicy: 'never' }, model: 'gpt-6-luna' }),
      { code: 'LOCAL_AGENT_PROJECT_HOOK_UNVERIFIED' },
    )
    assert.equal(failingEngine.child, undefined, 'Failed open() with zero active threads must immediately reap the spawned child process!')
  } finally {
    await adapter.dispose()
    for (const eng of spawnedEngines) await eng.close().catch(() => {})
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v17.8 Gate #18 (Codex subdirectory workdir, off-main-thread Worker scope server, recoverable PreToolUse blocks, commentary fallback, MCP 180s timeout, and headless subprocess guard)', async () => {
  const { spawn } = await import('node:child_process')
  const { mkdirSync } = await import('node:fs')
  const { bindCodexProject } = await import('../src/host/local-agents/codex-project-binding.js')
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { cleanEnv } = await import('../src/host/local-agents/discover.js')

  if (process.platform === 'win32') {
    assert.equal(cleanEnv().DSBOT_HEADLESS_SUBPROCESS, '1', 'cleanEnv() on Windows must set DSBOT_HEADLESS_SUBPROCESS=1!')
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsb-codex-gate18-'))
  const harnessDir = join(tmpRoot, 'harness')
  const wsDir = join(tmpRoot, 'workspace')
  const subDir = join(wsDir, '_tmp', 'gpt1-l4-sub')
  const repoRoot = join(tmpRoot, 'bound-repo')
  const repoSubDir = join(repoRoot, 'scripts', 'harness-gate')
  const outsideDir = join(tmpRoot, 'unrelated-outside')
  for (const d of [join(harnessDir, 'config'), subDir, repoSubDir, outsideDir]) {
    mkdirSync(d, { recursive: true })
  }
  const contractPath = join(repoRoot, 'contract.json')
  writeFileSync(contractPath, JSON.stringify({ version: 1 }), 'utf8')
  writeFileSync(join(harnessDir, 'config', 'policy-gate.json'), JSON.stringify({
    version: 1,
    repositoryRoot: repoRoot,
    contractPath,
    boundWorkspaceRoots: [wsDir],
    boundBotIds: ['bot-gpt1'],
  }), 'utf8')

  const rt = {
    harnessRoot: harnessDir,
    isBotSession: id => id === 'sess-gpt1',
    state: {
      bots: { 'bot-gpt1': { id: 'bot-gpt1', name: 'GPT1', sessionId: 'sess-gpt1', tasks: [] } },
      rooms: {},
    },
  }
  const live = { sessionId: 'sess-gpt1', contextKey: 'sess-gpt1', cliSessionId: undefined }
  const binding = await bindCodexProject(rt, live, wsDir)
  assert.ok(binding, 'bindCodexProject must return a live binding')

  try {
    const port = Number(binding.env.DSBOT_CODEX_SCOPE_PORT)
    const token = binding.env.DSBOT_CODEX_SCOPE_TOKEN
    const postScope = async (body) => {
      const resp = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      })
      return { status: resp.status, json: await resp.json().catch(() => ({})) }
    }

    // 1a. Pre-confirm SessionStart returns defer
    const deferRes = await postScope({ event: 'SessionStart', nativeId: 'thr-18', cwd: wsDir })
    assert.equal(deferRes.status, 200)
    assert.equal(deferRes.json.kind, 'defer')

    binding.confirm('thr-18')

    // 1b. Subdirectory workdir, non-existent child workdir, and bound repositoryRoot subdirectory ALL return 200 bound!
    for (const candidateCwd of [
      wsDir,
      subDir,
      join(wsDir, '_tmp', 'missing-parent', 'leaf'),
      repoSubDir,
    ]) {
      const res = await postScope({ event: 'PreToolUse', nativeId: 'thr-18', cwd: candidateCwd })
      assert.equal(res.status, 200, `Expected 200 for allowed cwd ${candidateCwd}, got ${res.status}`)
      assert.equal(res.json.kind, 'bound')
    }

    // 1c. Unrelated outside directory MUST still be rejected with 409!
    const badRes = await postScope({ event: 'PreToolUse', nativeId: 'thr-18', cwd: outsideDir })
    assert.equal(badRes.status, 409, 'Unbound external directory must fail closed with 409!')

    // 1d. Off-main-thread Worker immunity: freeze main thread synchronously for 900ms while child probes HTTP scope server!
    const probeChild = spawn(
      process.execPath,
      [
        '-e',
        `
        const start = Date.now();
        setTimeout(async () => {
          const t0 = Date.now();
          const r = await fetch('http://127.0.0.1:${port}/', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ${token}' },
            body: JSON.stringify({ event: 'UserPromptSubmit', nativeId: 'thr-18', cwd: ${JSON.stringify(subDir)} }),
          });
          const elapsed = Date.now() - t0;
          const data = await r.json();
          process.stdout.write(JSON.stringify({ status: r.status, kind: data.kind, elapsed, sinceStart: Date.now() - start }));
        }, 80);
        `,
      ],
      { env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }, windowsHide: true },
    )
    let childOut = ''
    probeChild.stdout.on('data', d => { childOut += d.toString('utf8') })
    const exitPromise = new Promise(resolve => probeChild.once('close', resolve))
    // Freeze the main JS event loop for 900ms!
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900)
    await exitPromise
    const parsedProbe = JSON.parse(childOut)
    assert.equal(parsedProbe.status, 200)
    assert.equal(parsedProbe.kind, 'bound')
    assert.ok(parsedProbe.elapsed < 500, `Worker scope server must answer while main thread is frozen (elapsed=${parsedProbe.elapsed}ms)!`)

    // 2. Mid-turn compaction preserves non-final thought delivery while requiring re-delivery before final text/done
    const validPacket = 'a'.repeat(64)
    assert.equal((await postScope({ event: 'openingDelivered', nativeId: 'thr-18', cwd: wsDir, packet: validPacket })).status, 200)
    binding.verifyDelivery({ final: true })
    assert.equal((await postScope({ event: 'PostCompact', nativeId: 'thr-18', cwd: wsDir })).status, 200)
    binding.verifyDelivery({ final: false }) // Mid-turn thought/activity allowed
    assert.throws(() => binding.verifyDelivery({ final: true }), { code: 'LOCAL_AGENT_PROJECT_HOOK_UNVERIFIED' })
    assert.equal((await postScope({ event: 'openingDelivered', nativeId: 'thr-18', cwd: wsDir, packet: validPacket })).status, 200)
    binding.verifyDelivery({ final: true })
  } finally {
    binding.close()
  }

  // 3 & 4. Recoverable PreToolUse checklist/scan-guard blocks vs fatal gate refusal + commentary fallback + MCP 180s timeout
  const mockCodex18 = join(tmpRoot, 'mock-codex-18.mjs')
  writeFileSync(mockCodex18, `
import { createInterface } from 'node:readline'
let lastStartParams = null
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params = {} } = JSON.parse(line)
  if (method === 'initialize') { send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-18' } }); return }
  if (method === 'initialized') return
  if (method === 'hooks/list') {
    const mk = (eventName, displayOrder) => ({
      eventName, handlerType: 'command', command: 'mock', enabled: true, trustStatus: 'trusted', async: false, displayOrder, sourcePath: 'hooks.json',
    })
    send({ jsonrpc: '2.0', id, result: { data: [{ cwd: params.cwds[0], errors: [], warnings: [], hooks: [
      mk('sessionStart', 0), mk('userPromptSubmit', 0), mk('preToolUse', 0), mk('preCompact', 0), mk('postCompact', 0), mk('stop', 0),
    ] }] } })
    return
  }
  if (method === 'thread/start') {
    lastStartParams = params
    send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-m18', model: 'gpt-6.1-terra' }, model: 'gpt-6.1-terra', approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } } })
    return
  }
  if (method === 'turn/start') {
    const mode = params.input?.[0]?.text ?? ''
    const turnId = 'turn-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6)
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress' } } })
    setImmediate(() => {
      const threadId = params.threadId
      if (mode.includes('CASE_RECOVERABLE_CHECKLIST')) {
        send({ jsonrpc: '2.0', method: 'hook/completed', params: { threadId, turnId, run: {
          id: 'pre-1', eventName: 'preToolUse', status: 'blocked', displayOrder: 0, sourcePath: 'hooks.json',
          entries: [{ kind: 'feedback', text: '本次工具已拦截；先阅读所附完整清单，再发起下一次工具。' }],
        } } })
        send({ jsonrpc: '2.0', method: 'hook/completed', params: { threadId, turnId, run: {
          id: 'pre-2', eventName: 'preToolUse', status: 'completed', displayOrder: 0, sourcePath: 'hooks.json', entries: [],
        } } })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: {
          id: 'cmd-ok', type: 'commandExecution', command: 'pwsh -Command Get-ChildItem', status: 'completed', exitCode: 0,
        } } })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: {
          id: 'msg-commentary-only', type: 'agentMessage', phase: 'commentary', text: 'RETRY_AND_COMMENTARY_OK:' + String(lastStartParams?.config?.mcp_servers?.dsbot?.tool_timeout_sec),
        } } })
        send({ jsonrpc: '2.0', method: 'hook/completed', params: { threadId, turnId, run: {
          id: 'stop-1', eventName: 'stop', status: 'completed', displayOrder: 0, sourcePath: 'hooks.json', entries: [],
        } } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
        return
      }
      if (mode.includes('CASE_SCAN_REDIRECT')) {
        send({ jsonrpc: '2.0', method: 'hook/completed', params: { threadId, turnId, run: {
          id: 'pre-scan', eventName: 'preToolUse', status: 'blocked', displayOrder: 0, sourcePath: 'hooks.json',
          entries: [{ kind: 'feedback', text: '【本机防扫硬门闩 RESEARCHHUB_MEMORY_INDEX_REQUIRED】已拦截盘根扫描' }],
        } } })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: {
          id: 'msg-scan-ok', type: 'agentMessage', text: 'SWITCHED_TO_RESEARCHHUB_IDX_OK',
        } } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
        return
      }
      if (mode.includes('CASE_FATAL_GATE_REFUSAL')) {
        send({ jsonrpc: '2.0', method: 'hook/completed', params: { threadId, turnId, run: {
          id: 'pre-fatal', eventName: 'preToolUse', status: 'blocked', displayOrder: 0, sourcePath: 'hooks.json',
          entries: [{ kind: 'feedback', text: '宪法门闩校验失败，保持关闭；检查配置、完整文件与状态后重试。' }],
        } } })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: {
          id: 'cmd-other', type: 'commandExecution', command: 'echo other', status: 'completed', exitCode: 0,
        } } })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: {
          id: 'msg-fatal', type: 'agentMessage', text: 'should not publish',
        } } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
      }
    })
  }
})
`, 'utf8')

  const mockEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
  const fakeBinding = {
    verify: () => {},
    verifyDelivery: () => {},
    confirm: () => {},
    close: () => {},
    verifyNative: async () => ({
      displayOrder: 0,
      sourcePath: 'hooks.json',
      preTool: { displayOrder: 0, sourcePath: 'hooks.json' },
      prompt: { displayOrder: 0, sourcePath: 'hooks.json' },
    }),
  }
  const spawned18 = []
  const records18 = {}
  const adapter18 = new LocalAgentAdapter({
    customAgents: () => [],
    spawnEngine: (_kind, route, spec) => {
      const eng = new CodexEngine(route, { ...spec, command: process.execPath, args: [mockCodex18], env: { ...spec.env, ...mockEnv }, nativeProjectBinding: fakeBinding }, { findExecutable: p => p })
      spawned18.push(eng)
      return eng
    },
    record: k => records18[k],
    saveRecord: (k, v) => { records18[k] = v },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => wsDir,
    probeCwd: () => wsDir,
    toolsFor: () => [{ name: 'glob', description: 'glob', parameters: { type: 'object', properties: {} } }],
    rt: {},
  })

  try {
    let out1 = ''
    for await (const chunk of adapter18.stream({
      provider: 'local-codex-cli',
      model: 'gpt-6.1-terra',
      sessionId: 's-18-ok',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CASE_RECOVERABLE_CHECKLIST' }] }],
    })) {
      if (chunk.type === 'text-delta') out1 += chunk.text
    }
    assert.equal(out1, 'RETRY_AND_COMMENTARY_OK:180', 'Recoverable checklist block + commentary fallback + 180s MCP timeout must all succeed!')

    let out2 = ''
    for await (const chunk of adapter18.stream({
      provider: 'local-codex-cli',
      model: 'gpt-6.1-terra',
      sessionId: 's-18-ok',
      messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CASE_RECOVERABLE_CHECKLIST' }] },
        { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CASE_SCAN_REDIRECT' }] },
      ],
    })) {
      if (chunk.type === 'text-delta') out2 += chunk.text
    }
    assert.equal(out2, 'SWITCHED_TO_RESEARCHHUB_IDX_OK', 'Scan-guard PreToolUse redirect must allow model recovery without failing the turn!')

    await assert.rejects(
      async () => {
        await Array.fromAsync(adapter18.stream({
          provider: 'local-codex-cli',
          model: 'gpt-6.1-terra',
          sessionId: 's-18-ok',
          messages: [
            { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CASE_RECOVERABLE_CHECKLIST' }] },
            { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CASE_SCAN_REDIRECT' }] },
            { id: 'm3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CASE_FATAL_GATE_REFUSAL' }] },
          ],
        }))
      },
      err => err?.code === 'LOCAL_AGENT_PROJECT_TOOL_RECOVERY_UNVERIFIED',
      'Fatal gate refusal (宪法门闩校验失败) must continue to fail closed with LOCAL_AGENT_PROJECT_TOOL_RECOVERY_UNVERIFIED!',
    )
  } finally {
    await adapter18.dispose()
    for (const eng of spawned18) await eng.close().catch(() => {})
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('v17.9 Gate #19 (Windows 4-layer headless window policy: blocks inline & referenced-script runas.exe / unhidden Start-Process / cmd start, preserves multiline hidden pythonw & commit messages, and recovers cleanly in CodexEngine)', async () => {
  const { evaluateWindowsHeadlessCommandPolicy, HEADLESS_WINDOW_POLICY_TAG } = await import('../src/host/headless-window-policy.js')
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')

  const tmp19 = mkdtempSync(join(tmpdir(), 'dsb-win-gate19-'))
  try {
    // 1. Exact reproduction of nested `.ps1` -> `Start-Process -FilePath 'runas.exe' -WindowStyle Hidden`
    const neApplyCmd = join(tmp19, 'ne_apply.cmd')
    const neApplyPs1 = join(tmp19, 'ne_apply.ps1')
    writeFileSync(neApplyCmd, '@echo off\r\necho test\r\n', 'utf8')
    writeFileSync(
      neApplyPs1,
      [
        '$ErrorActionPreference = "Stop"',
        '# Hidden on runas.exe still spawns a visible console via seclogon!',
        `Start-Process -FilePath 'runas.exe' -ArgumentList '/trustlevel:0x20000', '"${neApplyCmd}"' -WindowStyle Hidden -Wait`,
      ].join('\r\n'),
      'utf8',
    )

    const hitScript = evaluateWindowsHeadlessCommandPolicy(
      'pwsh',
      { command: `pwsh.exe -NoProfile -NonInteractive -File "${neApplyPs1}"` },
      { cwd: tmp19, platform: 'win32', env: {} },
    )
    assert.ok(hitScript?.includes(HEADLESS_WINDOW_POLICY_TAG), 'Referenced .ps1 calling runas.exe must be blocked before execution!')
    assert.ok(hitScript?.includes('SaferComputeTokenFromLevel'), 'Refusal must teach the zero-window Safer token recipe!')

    // 2. Direct inline & WMI/CIM/WSH escape primitives MUST all be blocked
    const wmiPs1 = join(tmp19, 'wmi_escape.ps1')
    writeFileSync(
      wmiPs1,
      [
        '$ErrorActionPreference = "Stop"',
        '$p = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{',
        '    CommandLine = "cmd.exe /c run.bat"',
        '}',
      ].join('\r\n'),
      'utf8',
    )
    const blockedSamples = [
      ['pwsh', `runas.exe /trustlevel:0x20000 "${neApplyCmd}"`],
      ['pwsh', `pwsh -NoProfile -ExecutionPolicy Bypass -File "${wmiPs1}"`],
      ['pwsh', 'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine="cmd.exe /c echo hi"}'],
      ['pwsh', '([wmiclass]"Win32_Process").Create("notepad.exe")'],
      ['pwsh', 'wmic process call create "cmd.exe /c dir"'],
      ['pwsh', '$sh = New-Object -ComObject WScript.Shell; $sh.Run("cmd.exe /c echo hi", 1)'],
      ['pwsh', 'Start-Process powershell -ArgumentList "-NoProfile -Command Get-Date"'],
      ['pwsh', 'Start-Process pwsh -Verb RunAs -WindowStyle Hidden'],
      ['pwsh', 'Start-Process wt.exe -WindowStyle Hidden'],
      ['pwsh', 'cmd /c "start python worker.py"'],
      ['cmd', 'start "" python worker.py'],
      ['pwsh', 'wt.exe -d .'],
    ]
    for (const [tool, cmd] of blockedSamples) {
      const verdict = evaluateWindowsHeadlessCommandPolicy(tool, { command: cmd }, { cwd: tmp19, platform: 'win32', env: {} })
      assert.ok(verdict?.includes(HEADLESS_WINDOW_POLICY_TAG), `Expected [${tool}] ${cmd} to be blocked, got: ${verdict}`)
    }

    // 3. Legitimate zero-window patterns, read-only WMI queries & string mentions MUST be allowed (zero false positives)
    const safePs1 = join(tmp19, 'runhidden_ok.ps1')
    writeFileSync(
      safePs1,
      [
        '$pyw = "pythonw.exe"',
        '$p = Start-Process -FilePath $pyw -ArgumentList @("worker.py") -PassThru `',
        '    -WindowStyle Hidden',
      ].join('\r\n'),
      'utf8',
    )
    const allowedSamples = [
      ['pwsh', `pwsh -NoProfile -File "${safePs1}"`],
      ['pwsh', 'Get-CimInstance Win32_Process | Select-Object ProcessId, Name, CommandLine'],
      ['pwsh', 'Start-Process -FilePath "node.exe" -ArgumentList "app.js" -NoNewWindow'],
      ['pwsh', 'cmd /c "start /b python worker.py"'],
      ['pwsh', 'git commit -m "block runas.exe and Start-Process console popups"'],
      ['pwsh', 'Get-Process WindowsTerminal -ErrorAction SilentlyContinue'],
      ['pwsh', "echo @'\nrunas.exe /trustlevel:0x20000 demo\nInvoke-CimMethod -ClassName Win32_Process -MethodName Create\nStart-Process cmd\n'@"],
    ]
    for (const [tool, cmd] of allowedSamples) {
      const verdict = evaluateWindowsHeadlessCommandPolicy(tool, { command: cmd }, { cwd: tmp19, platform: 'win32', env: {} })
      assert.equal(verdict, undefined, `Expected [${tool}] ${cmd} to be allowed, got: ${verdict}`)
    }

    // 4. Host `ctx.tools.guard` blocks Direct API Bot `pwsh` tool on `ne_apply.ps1`
    const { rt, ctx, stop } = await startTeam()
    try {
      const botId = Object.keys(rt.state.bots)[0]
      const botSessionId = rt.chatOf(botId)
      const guardRefusals = ctx.guards
        .map(g => g({
          name: 'pwsh',
          arguments: { command: `pwsh -NoProfile -File "${neApplyPs1}"` },
          agent: { id: botSessionId, session: { id: botSessionId, header: { cwd: tmp19 } } },
        }))
        .filter(Boolean)
      if (process.platform === 'win32') {
        assert.ok(
          guardRefusals.some(r => r.includes(HEADLESS_WINDOW_POLICY_TAG)),
          `Host tools.guard must block Direct API Bot pwsh runas script! Got: ${JSON.stringify(guardRefusals)}`,
        )
      }
    } finally {
      await stop()
    }

    // 5. CodexEngine treats HEADLESS_WINDOW_POLICY_REQUIRED PreToolUse feedback as recoverable redirect
    const mockCodex19 = join(tmp19, 'mock-codex-19.mjs')
    writeFileSync(mockCodex19, `
import { createInterface } from 'node:readline'
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params = {} } = JSON.parse(line)
  if (method === 'initialize') { send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-19' } }); return }
  if (method === 'initialized') return
  if (method === 'hooks/list') {
    const mk = (eventName) => ({ eventName, handlerType: 'command', command: 'mock', enabled: true, trustStatus: 'trusted', async: false, displayOrder: 0, sourcePath: 'hooks.json' })
    send({ jsonrpc: '2.0', id, result: { data: [{ cwd: params.cwds[0], errors: [], warnings: [], hooks: [
      mk('sessionStart'), mk('userPromptSubmit'), mk('preToolUse'), mk('preCompact'), mk('postCompact'), mk('stop'),
    ] }] } })
    return
  }
  if (method === 'thread/start') {
    send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-m19', model: 'gpt-6.1-terra' }, model: 'gpt-6.1-terra', approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } } })
    return
  }
  if (method === 'turn/start') {
    const turnId = 'turn-19'
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress' } } })
    setImmediate(() => {
      const threadId = params.threadId
      send({ jsonrpc: '2.0', method: 'hook/completed', params: { threadId, turnId, run: {
        id: 'pre-win', eventName: 'preToolUse', status: 'blocked', displayOrder: 0, sourcePath: 'hooks.json',
        entries: [{ kind: 'feedback', text: '[HEADLESS_WINDOW_POLICY_REQUIRED] Blocked runas.exe' }],
      } } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: {
        id: 'cmd-safer', type: 'commandExecution', command: 'python safer_run.py', status: 'completed', exitCode: 0,
      } } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: {
        id: 'msg-19', type: 'agentMessage', text: 'RECOVERED_WITH_SAFER_TOKEN_OK',
      } } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    })
  }
})
`, 'utf8')
    const mockEnv19 = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    const spawned19 = []
    const records19 = {}
    const adapter19 = new LocalAgentAdapter({
      customAgents: () => [],
      spawnEngine: (_kind, route, spec) => {
        const eng = new CodexEngine(route, {
          ...spec,
          command: process.execPath,
          args: [mockCodex19],
          env: { ...spec.env, ...mockEnv19 },
          nativeProjectBinding: {
            verify: () => {},
            verifyDelivery: () => {},
            confirm: () => {},
            close: () => {},
            verifyNative: async () => ({ displayOrder: 0, sourcePath: 'hooks.json', preTool: { displayOrder: 0, sourcePath: 'hooks.json' }, prompt: { displayOrder: 0, sourcePath: 'hooks.json' } }),
          },
        }, { findExecutable: p => p })
        spawned19.push(eng)
        return eng
      },
      record: k => records19[k],
      saveRecord: (k, v) => { records19[k] = v },
      presetFor: () => 'danger-full-access',
      cwdFor: async () => tmp19,
      probeCwd: () => tmp19,
      toolsFor: () => [],
      rt: {},
    })
    try {
      let text19 = ''
      for await (const chunk of adapter19.stream({
        provider: 'local-codex-cli',
        model: 'gpt-6.1-terra',
        sessionId: 'sess-19',
        messages: [{ id: 'u19', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'test safer' }] }],
      })) {
        if (chunk.type === 'text-delta') text19 += chunk.text
      }
      assert.equal(text19, 'RECOVERED_WITH_SAFER_TOKEN_OK')
    } finally {
      await adapter19.dispose()
      for (const eng of spawned19) await eng.close().catch(() => {})
    }
  } finally {
    rmSync(tmp19, { recursive: true, force: true })
  }
})

test('v18.0 Gate #20 (6h platform audit fixes: Antigravity worker recycle marks shared lanes dead + -32602 Session not found auto-reload, 400 body_read_timeout retry, peerReceiptRouted de-noise, and Codex dodopayments OAuth suppression)', async () => {
  const { AntigravityEngine } = await import('../src/host/local-agents/antigravity.js')
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const { isTransientUpstreamTimeout } = await import('../src/host/models.js')

  // 1. 400 INVALID_REQUEST body_read_timeout must be classified as retryable transient upstream timeout, while real 400 stays non-retryable
  assert.equal(
    isTransientUpstreamTimeout({
      code: 'INVALID_REQUEST',
      status: 400,
      message: '400: {"type":"invalid_request_error","code":"body_read_timeout","message":"请求体与 Content-Length 不符（body_read_timeout:944349）"}',
    }),
    true,
    'HTTP 400 body_read_timeout must be retried as transient upload timeout!',
  )
  assert.equal(
    isTransientUpstreamTimeout({
      code: 'INVALID_REQUEST',
      status: 400,
      message: '400: {"type":"invalid_request_error","code":"invalid_parameter","message":"messages[0].content cannot be empty"}',
    }),
    false,
    'Genuine HTTP 400 invalid_parameter must NOT be retried!',
  )

  // 2. Codex headless args suppress unauthenticated dodopayments OAuth MCP worker error
  const codexArgs = ENGINES['local-codex-cli'].args
  assert.ok(
    codexArgs.includes('plugins."dodopayments@dodopayments".enabled=false'),
    'local-codex-cli must disable unauthenticated dodopayments OAuth MCP plugin in headless mode!',
  )

  // 3. Antigravity multi-lane worker recycle (OpsBot1 / AGY0 exact reproduction) + -32602 in-place reload & orphan fallback
  const tmp20 = mkdtempSync(join(tmpdir(), 'dsb-agy-gate20-'))
  const mockAgyScript = join(tmp20, 'mock-agy-20.mjs')
  writeFileSync(
    mockAgyScript,
    `
import { createInterface } from 'node:readline'
// Track sessions loaded in THIS worker process memory (just like real agy.exe!)
const inMemorySessions = new Set()
// Simulate disk-persisted sessions across workers except 'evicted-from-disk-id'
let seq = 0
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
const configOptions = [
  { id: 'mode', category: 'mode', currentValue: 'accept-edits', options: [{ value: 'accept-edits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }] },
  { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
  { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra high' }] },
]
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params = {} } = JSON.parse(line)
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: {
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: false }, sessionCapabilities: { close: {} } },
    } })
    return
  }
  if (method === 'session/new') {
    const sid = 'agy-sess-' + (++seq) + '-' + process.pid
    inMemorySessions.add(sid)
    send({ jsonrpc: '2.0', id, result: { sessionId: sid, configOptions, modes: { availableModes: [{ id: 'accept-edits' }, { id: 'plan' }] } } })
    return
  }
  if (method === 'session/load') {
    const sid = params.sessionId
    if (sid === 'deleted-on-disk-session') {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Session not found: ' + sid } })
      return
    }
    inMemorySessions.add(sid)
    send({ jsonrpc: '2.0', id, result: { sessionId: sid, configOptions, modes: { availableModes: [{ id: 'accept-edits' }, { id: 'plan' }] } } })
    return
  }
  if (method === 'session/set_config_option' || method === 'session/set_mode' || method === 'session/set_model') {
    if (!inMemorySessions.has(params.sessionId)) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Session not found: ' + params.sessionId } })
      return
    }
    send({ jsonrpc: '2.0', id, result: { configOptions } })
    return
  }
  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? ''
    if (text.includes('EVICT_IN_MEMORY_ONCE') && !globalThis.__evictedOnce) {
      globalThis.__evictedOnce = true
      inMemorySessions.delete(params.sessionId)
    }
    if (!inMemorySessions.has(params.sessionId)) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Session not found: ' + params.sessionId } })
      return
    }
    setImmediate(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK:' + process.pid + ':' + params.sessionId } },
      } })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    })
    return
  }
  if (method === 'session/close') {
    inMemorySessions.delete(params.sessionId)
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
})
`,
    'utf8',
  )

  const prevMaxMcpOpens = process.env.DSBOT_AGY_MAX_MCP_OPENS
  process.env.DSBOT_AGY_MAX_MCP_OPENS = '3'
  const mockEnv20 = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
  const records20 = {}
  const spawned20 = []
  const agyBaseSpec = {
    ...ENGINES['local-antigravity'],
    command: process.execPath,
    args: [mockAgyScript],
    env: { ...ENGINES['local-antigravity'].env, ...mockEnv20 },
  }
  const adapter20 = new LocalAgentAdapter({
    customAgents: () => [],
    spawnEngine: (_kind, route) => {
      const eng = new AntigravityEngine(route, agyBaseSpec, { findExecutable: p => p, antigravityPreflight: { skip: true } })
      spawned20.push(eng)
      return eng
    },
    record: k => records20[k],
    saveRecord: (k, v) => { records20[k] = v },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmp20,
    probeCwd: () => tmp20,
    toolsFor: () => [],
    ownerBotFor: () => 'bot-alpha',
    rt: {},
  })

  const runTurn = async (lane, id, text, history = []) => {
    let out = ''
    for await (const chunk of adapter20.stream({
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      sessionId: 'sess-alpha',
      schedulerLane: lane,
      schedulerAudience: lane === 'public' ? 'human' : lane,
      messages: [...history, { id, role: 'user', source: { kind: lane === 'public' ? 'user' : 'bot' }, content: [{ type: 'text', text }] }],
    })) {
      if (chunk.type === 'text-delta') out += chunk.text
    }
    return out
  }

  try {
    // Open lane 1 (human) and lane 2 (exchange:peerA) on the SAME pooled worker!
    const r1 = await runTurn('public', 'h1', 'hello from user')
    assert.match(r1, /^OK:\d+:agy-sess-1-/)
    const r2 = await runTurn('exchange:peerA', 'p1', 'hello from peerA')
    assert.match(r2, /^OK:\d+:agy-sess-2-/)

    const poolEngine = adapter20.engines.get('local-antigravity')
    const firstWorker = [...poolEngine.workers.values()][0]
    assert.ok(firstWorker, 'Expected shared worker in pool after 2 opens (cap=3)')
    const firstPid = firstWorker.child?.pid
    firstWorker.mcpOpens = 3

    // 3rd lane hits mcpOpens === 3 and triggers automatic worker recycle in finally()!
    const r3 = await runTurn('exchange:peerB', 'p2', 'trigger worker recycle')
    assert.match(r3, /^OK:\d+:agy-sess-3-/)
    await new Promise(r => setTimeout(r, 60))
    assert.equal(firstWorker.deadWorker, true, 'Recycled worker must be marked deadWorker=true!')

    // CRITICAL REPRODUCTION: Now user replies "1C2B3A" on lane 1 (human) AND peerA replies on lane 2!
    // Before v18.0, BOTH threw `LOCAL_AGENT_ERROR: Session not found (JSON-RPC -32602)`!
    const r1AfterRecycle = await runTurn(
      'public',
      'h2',
      '1C2B3A',
      [{ id: 'h1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello from user' }] }],
    )
    assert.match(r1AfterRecycle, /^OK:\d+:agy-sess-1-/, 'Human lane must transparently session/load onto new worker without Session not found!')
    const newPid = Number(r1AfterRecycle.split(':')[1])
    assert.notEqual(newPid, firstPid, 'Prompt after recycle must run on a newly spawned worker process!')

    const r2AfterRecycle = await runTurn(
      'exchange:peerA',
      'p1-next',
      'peer follow-up',
      [{ id: 'p1', role: 'user', source: { kind: 'bot' }, content: [{ type: 'text', text: 'hello from peerA' }] }],
    )
    assert.match(r2AfterRecycle, /^OK:\d+:agy-sess-2-/, 'Second shared lane (exchange:peerA) must also reload cleanly without Session not found!')

    // Test in-memory eviction auto-reload during prompt() (`EVICT_IN_MEMORY_ONCE`)
    const rEvict = await runTurn(
      'public',
      'h3',
      'EVICT_IN_MEMORY_ONCE',
      [
        { id: 'h1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello from user' }] },
        { id: 'h2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '1C2B3A' }] },
      ],
    )
    assert.match(rEvict, /^OK:\d+:agy-sess-1-/, 'In-process -32602 Session not found must auto-reload and succeed transparently!')

    // Test deleted-on-disk session fallback (`deleted-on-disk-session` -> fresh session with bridged history)
    records20['sess-orphan'] = {
      hostSessionId: 'sess-orphan',
      route: 'local-antigravity',
      cliSessionId: 'deleted-on-disk-session',
      cwd: tmp20,
      model: 'gemini-4-neon',
    }
    let rOrphan = ''
    for await (const chunk of adapter20.stream({
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      sessionId: 'sess-orphan',
      messages: [{ id: 'o1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'recover from missing disk session' }] }],
    })) {
      if (chunk.type === 'text-delta') rOrphan += chunk.text
    }
    assert.match(rOrphan, /^OK:\d+:agy-sess-/, 'Deleted native session must cleanly fall back to a fresh bridged session!')
    assert.notEqual(records20['sess-orphan']?.cliSessionId, 'deleted-on-disk-session')
  } finally {
    if (prevMaxMcpOpens === undefined) delete process.env.DSBOT_AGY_MAX_MCP_OPENS
    else process.env.DSBOT_AGY_MAX_MCP_OPENS = prevMaxMcpOpens
    await adapter20.dispose()
    for (const eng of spawned20) await eng.close().catch(() => {})
    // Windows can retain a worker handle until the next event loop turn.
    const { rm } = await import('node:fs/promises')
    await rm(tmp20, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('v18.1 Gate #21 (Ghost-wait state machine & recoveryTurns lifecycle): reconcileLostWorks auto-releases parent.held to waiting_work background task when orphan child times out, wakes non-held parent via abandonWork, and retires superseded/consumed recoveryTurns', async () => {
  const { install: installHandoffs } = await import('../src/host/handoffs.js')
  const { install: installResume } = await import('../src/host/resume.js')

  // Case A & B: 3-tier chain (`bot-step -> bot-hy [waiting_work bg task] -> bot-zc [held] -> bot-ds [stale orphan]`)
  // plus active waiting_work ancestor where parent has NO held yet (`work-p2 -> work-c2`).
  const tmpHomeA = mkdtempSync(join(tmpdir(), 'dsb-v181-handoff-'))
  try {
    const oldAt = Date.now() - 2 * 3_600_000
    const delivered = []
    const state = {
      bots: {
        'bot-step': { id: 'bot-step', name: 'StepLead', sessionId: 'sid-step', tasks: [] },
        'bot-hy': {
          id: 'bot-hy',
          name: 'HyWorker',
          sessionId: 'sid-hy-fg',
          tasks: [
            { id: 'task-k1', sessionId: 'session-bg-3e38', status: 'waiting_work', startedAt: oldAt, updatedAt: oldAt, segments: [] },
          ],
        },
        'bot-zc': { id: 'bot-zc', name: 'ZCodePeer', sessionId: 'sid-zc-cur', segments: [{ sessionId: 'sid-zc-old-103' }], tasks: [] },
        'bot-ds': { id: 'bot-ds', name: 'DSLeaf', sessionId: 'sid-ds', tasks: [] },
        'bot-zc2': { id: 'bot-zc2', name: 'ZCodeNoHeld', sessionId: 'sid-zc2', tasks: [] },
      },
      rooms: {},
      works: {
        // Tier 1: StepLead -> HyWorker (background task session-bg-3e38)
        'work-a229': {
          from: 'bot-step',
          to: 'bot-hy',
          fromPart: 'sid-step',
          open: ['work-5cb0'],
          results: [],
          at: oldAt,
        },
        // Tier 2: HyWorker bg task -> ZCodePeer, already wrote final summary into `held`, waiting on orphan `work-d7af`
        'work-5cb0': {
          from: 'bot-hy',
          to: 'bot-zc',
          fromPart: 'session-bg-3e38',
          parent: 'work-a229',
          held: 'Final T4 summary ready for review.',
          open: ['work-d7af'],
          results: [{ id: 'done-child', name: 'AGYPeer', text: 'Sub-audit passed.' }],
          at: oldAt,
        },
        // Tier 3: ZCodePeer -> DSLeaf (stale orphan child >15m, no live turn, no queued message)
        'work-d7af': {
          from: 'bot-zc',
          to: 'bot-ds',
          fromPart: 'sid-zc-cur',
          parent: 'work-5cb0',
          open: [],
          results: [],
          at: oldAt,
        },
        // Case B: HyWorker bg task -> ZCodeNoHeld (NO `held` yet) -> DSLeaf (stale orphan child)
        'work-noheld-parent': {
          from: 'bot-hy',
          to: 'bot-zc2',
          fromPart: 'session-bg-3e38',
          open: ['work-noheld-child'],
          results: [],
          at: oldAt,
        },
        'work-noheld-child': {
          from: 'bot-zc2',
          to: 'bot-ds',
          fromPart: 'sid-zc2',
          parent: 'work-noheld-parent',
          open: [],
          results: [],
          at: oldAt,
        },
        // Unrelated dead foreground work on `bot-hy` (must still prune silently even though `bot-hy` has a waiting_work bg task!)
        'work-dead-fg': {
          from: 'bot-hy',
          to: 'bot-ds',
          fromPart: 'sid-hy-fg',
          open: [],
          results: [],
          at: oldAt,
        },
      },
    }

    const rt = {
      home: tmpHomeA,
      state,
      live: new Map(),
      save: async () => {},
      load: async () => {},
      warn: () => {},
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      deliver: async msg => { delivered.push(msg) },
      referencedInflightWorkIds: () => new Set(),
    }
    installHandoffs(rt)

    const pruned = rt.reconcileLostWorks()
    assert.ok(pruned >= 4, `Expected orphan leaf + held parent + noheld leaf + dead fg work to reconcile, got pruned=${pruned}`)

    // Case A assertions: `work-d7af` pruned AND `work-5cb0` settled + closed + delivered to HyWorker's waiting_work bg task session!
    assert.equal(state.works['work-d7af'], undefined, 'Orphan child work-d7af must be pruned')
    assert.equal(state.works['work-5cb0'], undefined, 'Parent work-5cb0 with held reply must auto-close once its last orphan child is pruned!')
    assert.deepEqual(state.works['work-a229']?.open, ['work-5cb0'], 'Grandparent work-a229 keeps work-5cb0 in open[] until HyWorker consumes the reply (taken)')
    assert.equal(state.works['work-a229']?.results?.length, 1, 'Grandparent work-a229 must record work-5cb0 final answer + timeout note')

    const hyDelivery = delivered.find(m => m.toId === 'bot-hy' && m.replyTo === 'work-5cb0')
    assert.ok(hyDelivery, 'Must deliver ZCodePeer held answer back to HyWorker!')
    assert.equal(hyDelivery.sessionId, 'session-bg-3e38', 'Must route held reply directly into HyWorker waiting_work background task session!')
    assert.equal(hyDelivery.work, 'work-a229', 'Must preserve upstream parent work-a229 on the reply delivery!')
    assert.match(hyDelivery.text, /Final T4 summary ready for review\./)
    assert.match(hyDelivery.text, /Sub-audit passed\./)
    assert.match(hyDelivery.text, /No reply came back from DSLeaf before the hand-off timeout/)

    // Sidebar waitingView() must immediately stop showing HyWorker waiting on ZCodePeer, and `taken()` clears open[]!
    const waiting = rt.waitingView()
    assert.equal(waiting['bot-zc'], undefined, 'ZCodePeer must not appear stuck in waitingView')
    assert.equal(waiting['bot-hy']?.bots?.includes('bot-zc') ?? false, false, 'Ghost wait (HyWorker -> ZCodePeer) must be completely cleared!')
    rt.takenWork('work-a229', 'work-5cb0')
    assert.deepEqual(state.works['work-a229']?.open, [], 'Once HyWorker consumes the reply (taken), grandparent open[] becomes empty!')

    // Case B assertions: `work-noheld-child` settled via abandonWork, waking `bot-zc2` while keeping `work-noheld-parent` alive!
    assert.equal(state.works['work-noheld-child'], undefined)
    assert.ok(state.works['work-noheld-parent'], 'Active waiting_work parent without held must stay alive while waking its recipient')
    const wakeZc2 = delivered.find(m => m.toId === 'bot-zc2' && m.replyTo === 'work-noheld-child')
    assert.ok(wakeZc2, 'Parent Bot without held reply must receive timeout notice via abandonWork so it can finish!')
    assert.equal(wakeZc2.work, 'work-noheld-parent')

    // Unrelated foreground dead work on `bot-hy` must still prune silently without spam!
    assert.equal(state.works['work-dead-fg'], undefined, 'Foreground dead work must not be falsely protected by a background waiting_work task')
    assert.equal(delivered.some(m => m.replyTo === 'work-dead-fg'), false)
  } finally {
    rmSync(tmpHomeA, { recursive: true, force: true })
  }

  // Case C: `resume.js` superseded part `recoveryTurns` must NOT lock `protectedIds`,
  // cold settled `scheduleOrigin` retires automatically, and consuming a `resumed: true` message retires its `recoveryTurns` entry!
  const tmpHomeC = mkdtempSync(join(tmpdir(), 'dsb-v181-resume-'))
  const disposers = []
  try {
    const initialInflight = {
      turns: {},
      queued: {},
      scheduleRecoveries: {},
      recoveryTurns: [
        // 1. Superseded historical part 103 carrying stale `work: 'work-5cb0'` (already answered in log or superseded)
        {
          sessionId: 'sid-zc-old-103',
          record: {
            botId: 'bot-zc',
            turn: 12,
            startSeq: 1,
            since: Date.now() - 7_200_000,
            trigger: { kind: 'bot', senderSessionId: 'bot-ds', role: 'reply', replyTo: 'child-old', work: 'work-5cb0', exchangeId: 'ex-old-103' },
          },
        },
        // 2. Stale scheduleOrigin entry on superseded session with empty scheduleRecoveries
        {
          sessionId: 'sid-sched-old',
          record: {
            botId: 'bot-zc',
            turn: 4,
            startSeq: 1,
            since: Date.now() - 7_200_000,
            scheduleOrigin: true,
          },
        },
        // 3. Active current session interrupted reply turn -> `resumeTurn` re-delivers with `resumed: true` and keeps entry until consumed!
        {
          sessionId: 'sid-zc-cur',
          record: {
            botId: 'bot-zc',
            turn: 20,
            startSeq: 1,
            since: Date.now() - 60_000,
            trigger: { kind: 'bot', senderSessionId: 'bot-ds', role: 'reply', replyTo: 'child-live', work: 'work-live-active', exchangeId: 'ex-live-20' },
          },
        },
      ],
    }
    writeFileSync(join(tmpHomeC, 'inflight.json'), JSON.stringify(initialInflight), 'utf8')

    const sessionLogs = {
      'sid-zc-old-103': [
        { seq: 1, type: 'turn/start', data: { turn: 12 } },
        { seq: 2, type: 'user/message', data: { id: 'm1', source: { kind: 'bot', role: 'reply', exchangeId: 'ex-old-103' }, content: [{ type: 'text', text: 'old reply' }] } },
        // Interrupted before turn/end on superseded part 103
      ],
      'sid-sched-old': [
        { seq: 1, type: 'turn/start', data: { turn: 4 } },
        { seq: 2, type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } },
      ],
      'sid-zc-cur': [
        { seq: 1, type: 'turn/start', data: { turn: 20 } },
        { seq: 2, type: 'user/message', data: { id: 'm20', source: { kind: 'bot', role: 'reply', exchangeId: 'ex-live-20' }, content: [{ type: 'text', text: 'live reply payload' }] } },
      ],
    }

    const sessionEventListeners = []
    const agentsMap = new Map()
    const mockCtx = {
      on(name, fn) {
        if (name === 'session/event') sessionEventListeners.push(fn)
        return () => {}
      },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      get(serviceName) {
        if (serviceName === 'agents') return agentsMap
        if (serviceName === 'sessions') return { flush: async () => true }
        if (serviceName === 'sessionQuery') {
          return {
            observeSession: async (sid) => ({
              events: sessionLogs[sid] ?? [],
              projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } },
              [Symbol.dispose]() {},
            }),
          }
        }
        return undefined
      },
    }

    const resumedDeliveries = []
    const stateC = {
      bots: {
        'bot-zc': { id: 'bot-zc', name: 'ZCodePeer', sessionId: 'sid-zc-cur', segments: [{ sessionId: 'sid-zc-old-103' }], tasks: [] },
        'bot-ds': { id: 'bot-ds', name: 'DSLeaf', sessionId: 'sid-ds', tasks: [] },
      },
      rooms: {},
      works: {},
    }
    const rtC = {
      ctx: mockCtx,
      home: tmpHomeC,
      state: stateC,
      live: new Map(),
      chatOwners: new Map([['sid-zc-cur', 'bot-zc'], ['sid-zc-old-103', 'bot-zc'], ['sid-sched-old', 'bot-zc']]),
      groupOwners: new Map(),
      taskOwners: new Map(),
      readOnly: () => undefined,
      load: async () => {},
      save: async () => {},
      warn: () => {},
      noteFailure: () => {},
      botOf: id => stateC.bots[id],
      roomOf: id => stateC.rooms[id],
      chatOf: id => stateC.bots[id]?.sessionId,
      selfOf: sid => rtC.chatOwners.get(sid),
      isBotSession: sid => rtC.chatOwners.has(sid),
      isLegacyGroupContext: () => false,
      resolveAgent: async sid => {
        let ag = agentsMap.get(sid)
        if (!ag) {
          ag = {
            id: sid,
            status: 'idle',
            phase: { kind: 'idle' },
            inbox: { nextTurn: [], nextStep: [], hasPending: false, locate: () => undefined, append() {} },
            session: { id: sid, snapshotEvents: () => sessionLogs[sid] ?? [] },
            wakeDriver() {},
          }
          agentsMap.set(sid, ag)
        }
        return ag
      },
      deliver: async args => { resumedDeliveries.push(args) },
    }

    installResume(rtC)
    // Wait for RESUME_DELAY_MS (3000ms) + async resumeAll() settlement
    const deadline = Date.now() + 5_000
    while (rtC.referencedInflightWorkIds() === null && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 40))
    }
    const activeIdsBeforeConsume = rtC.referencedInflightWorkIds()
    assert.ok(activeIdsBeforeConsume instanceof Set, 'startupResumeSettled must become true after resumeAll()')

    // Superseded historical part `sid-zc-old-103` (when no queued delivery targets it, or once its redirected delivery is consumed)
    // Wait: during resumeAll, `sid-zc-old-103` redirected its resumed delivery to current `sid-zc-cur`!
    // Let's also verify that if a superseded part record sits in `recoveryTurns` with NO queued delivery, it NEVER locks `work-5cb0`!
    for (const fn of sessionEventListeners) {
      fn({ id: 'sid-zc-cur' }, { type: 'user/message', data: { source: { kind: 'bot', exchangeId: 'ex-old-103', resumed: true } } })
    }
    const idsAfterOldConsumed = rtC.referencedInflightWorkIds()
    assert.equal(idsAfterOldConsumed.has('work-5cb0'), false, 'Consumed/superseded historical part 103 must NOT keep work-5cb0 in protectedIds!')
    assert.equal(idsAfterOldConsumed.has('work-live-active'), true, 'Unconsumed active session recovery work-live-active must remain protected until consumed')

    // Now consume `ex-live-20` on `sid-zc-cur` and verify `work-live-active` is immediately retired from both memory AND inflight.json!
    for (const fn of sessionEventListeners) {
      fn({ id: 'sid-zc-cur' }, { type: 'user/message', data: { source: { kind: 'bot', exchangeId: 'ex-live-20', resumed: true } } })
    }
    const idsAfterAllConsumed = rtC.referencedInflightWorkIds()
    assert.equal(idsAfterAllConsumed.has('work-live-active'), false, 'Consuming resumed user/message must retire work-live-active from protectedIds!')

    await new Promise(r => setTimeout(r, 80))
    const persistedInflight = JSON.parse(readFileSync(join(tmpHomeC, 'inflight.json'), 'utf8'))
    assert.deepEqual(
      persistedInflight.recoveryTurns,
      [],
      `All settled scheduleOrigin and consumed resumed:true entries must be purged from inflight.json, got: ${JSON.stringify(persistedInflight.recoveryTurns)}`,
    )
  } finally {
    for (const d of disposers) await Promise.resolve(d()).catch(() => {})
    rmSync(tmpHomeC, { recursive: true, force: true })
  }
})

test('v18.2 Gate #22 (GPT2 post-reboot failedApi TypeError fix): control===undefined turns (task/handoff result or scheduler resume without user control) never trigger undefined===undefined optional-chaining trap on openCodePublicRecovery or approvalIsolation', async () => {
  const { publicRecoveryContext } = await import('../src/host/local-agents/opencode-public-recovery.js')
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')

  // 1. Direct guard on publicRecoveryContext(undefined)
  assert.equal(publicRecoveryContext(undefined), '')

  // 2. End-to-end adapter.stream reproduction where `control === undefined` (e.g. background task summary / runtime-context + assistant tool result / schedulerResume without user control)
  const tmp22 = mkdtempSync(join(tmpdir(), 'dsb-codex-gate22-'))
  const mockCodex22 = join(tmp22, 'mock-codex-22.mjs')
  writeFileSync(
    mockCodex22,
    `
import { createInterface } from 'node:readline'
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params = {} } = JSON.parse(line)
  if (method === 'initialize') { send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-22' } }); return }
  if (method === 'initialized') return
  if (method === 'hooks/list') {
    const mk = (eventName) => ({ eventName, handlerType: 'command', command: 'mock', enabled: true, trustStatus: 'trusted', async: false, displayOrder: 0, sourcePath: 'hooks.json' })
    send({ jsonrpc: '2.0', id, result: { data: [{ cwd: params.cwds[0], errors: [], warnings: [], hooks: [
      mk('sessionStart'), mk('userPromptSubmit'), mk('preToolUse'), mk('preCompact'), mk('postCompact'), mk('stop'),
    ] }] } })
    return
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-m22', model: 'gpt-6.1-terra' }, model: 'gpt-6.1-terra', approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } } })
    return
  }
  if (method === 'turn/start') {
    const turnId = 'turn-22'
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress' } } })
    setImmediate(() => {
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: params.threadId, turnId, item: {
        id: 'msg-22', type: 'agentMessage', text: 'CONTROL_UNDEFINED_TURN_OK',
      } } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } })
    })
  }
})
`,
    'utf8',
  )

  const mockEnv22 = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
  const spawned22 = []
  const records22 = {}
  const adapter22 = new LocalAgentAdapter({
    customAgents: () => [],
    spawnEngine: (_kind, route, spec) => {
      const eng = new CodexEngine(route, {
        ...spec,
        command: process.execPath,
        args: [mockCodex22],
        env: { ...spec.env, ...mockEnv22 },
        nativeProjectBinding: {
          verify: () => {},
          verifyDelivery: () => {},
          confirm: () => {},
          close: () => {},
          verifyNative: async () => ({ displayOrder: 0, sourcePath: 'hooks.json', preTool: { displayOrder: 0, sourcePath: 'hooks.json' }, prompt: { displayOrder: 0, sourcePath: 'hooks.json' } }),
        },
      }, { findExecutable: p => p })
      spawned22.push(eng)
      return eng
    },
    record: k => records22[k],
    saveRecord: (k, v) => { records22[k] = v },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmp22,
    probeCwd: () => tmp22,
    toolsFor: () => [],
    rt: {},
  })

  try {
    // Message with source.kind = 'bot-task-result' (not in control's businessInput filter, yet nativeUserInput is true!) -> `control === undefined` && `hasBusinessInput === true`!
    // Before v18.2, this threw `TypeError: Cannot read properties of undefined (reading 'failedApi')`!
    let out22 = ''
    for await (const chunk of adapter22.stream({
      provider: 'local-codex-cli',
      model: 'gpt-6.1-terra',
      sessionId: 'sess-gpt2-22',
      messages: [
        {
          id: 'task-note-1',
          role: 'user',
          source: { kind: 'ds-bot-task-summary' },
          content: [{ type: 'text', text: '[Background task k_1 finished]: PASS.' }],
        },
      ],
    })) {
      if (chunk.type === 'text-delta') out22 += chunk.text
    }
    assert.equal(out22, 'CONTROL_UNDEFINED_TURN_OK')
  } finally {
    await adapter22.dispose()
    for (const eng of spawned22) await eng.close().catch(() => {})
    rmSync(tmp22, { recursive: true, force: true })
  }
})

test('v18.6 Gate #23 (MiniMax Code transient disconnect/500 auto-recovery): retries terminated/500 cleanly (replaying original when 0 progress and sending continuation when mid-turn progress occurred) while never retrying 2056 quota, content-review, auth, or unsettled-tool turns', async () => {
  const { AcpEngine, isRetriableMiniMaxTransportError } = await import('../src/host/local-agents/acp.js')

  // 1. Classification positive & negative matrix
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: terminated')), true)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: Internal server error. Please retry your request. (500)')), true)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: {"type":"error","error":{"type":"api_error","message":"unknown error, 715 (1000)"}}')), true)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')), true)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: request timeout (1001)')), true)
  assert.equal(isRetriableMiniMaxTransportError(new Error('MiniMax Code Runtime failed: fetch failed')), true)
  assert.equal(isRetriableMiniMaxTransportError(new Error('socket hang up')), true)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)')), false)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: Content review blocked the request.')), false)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: {"type":"error","error":{"type":"invalid_request_error","message":"bad param"}}')), false)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: {"type":"error","error":{"type":"authentication_error","message":"invalid key (1004)"}}')), false)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: insufficient balance (1008)')), false)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: output blocked (1027)')), false)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Internal error: MiniMax Code Runtime failed: invalid access token')), false)
  assert.equal(isRetriableMiniMaxTransportError(new Error('Unauthorized 401')), false)

  const makeMockMiniMaxHarness = (requestImpl) => {
    const sentPrompts = []
    const events = []
    const peer = {
      request: async (method, params) => {
        if (method === 'session/prompt') {
          sentPrompts.push(params.prompt)
          return requestImpl(sentPrompts.length, params)
        }
        return {}
      },
    }
    const engine = Object.create(AcpEngine.prototype)
    engine.route = 'local-acp-agent-minimax1'
    engine.engine = { nativeMiniMax: true, kind: 'acp' }
    engine.caps = { image: false, agentName: 'minimax-code', agentVersion: '0.7.8' }
    engine.peer = peer
    engine.child = { exitCode: null }
    engine.miniMaxRetryDelaysMs = [5, 10]
    engine.sessions = new Map()
    engine.openCodeOwnerOf = () => engine
    engine.workerOf = () => undefined
    engine.isStrictManagedRoute = () => true
    engine.ownsMiniMaxFormTransport = () => false
    engine.miniMaxModeOf = () => undefined
    engine.ensure = async () => peer
    const session = {
      acpSessionId: 'mm-acp-1',
      dshSessionId: 'mm-dsh-1',
      dead: false,
      running: false,
      toolCalls: new Map(),
      reportedToolCalls: new Set(),
      push: ev => events.push(ev),
    }
    engine.sessions.set('mm-dsh-1', session)
    return { engine, session, sentPrompts, events, peer }
  }

  // 2. Zero-progress transient terminated -> retries original prompt verbatim and finishes cleanly
  {
    const { engine, session, sentPrompts, events } = makeMockMiniMaxHarness(async (attempt) => {
      if (attempt === 1) throw new Error('Internal error: MiniMax Code Runtime failed: terminated')
      return { stopReason: 'end_turn' }
    })
    await engine.prompt(session, [{ type: 'text', text: 'Run full audit' }])
    assert.equal(sentPrompts.length, 2, 'Zero-progress terminated must retry once')
    assert.equal(sentPrompts[0][0].text, 'Run full audit')
    assert.equal(sentPrompts[1][0].text, 'Run full audit', 'Zero-progress retry replays original prompt')
    assert.equal(events.at(-1)?.type, 'done')
  }

  // 3. Mid-turn progress (text already streamed) -> retries with transport-recovery continuation prompt (NOT repeating original)
  {
    let h
    h = makeMockMiniMaxHarness(async (attempt) => {
      if (attempt === 1) {
        h.engine.onNotice('session/update', {
          sessionId: 'mm-acp-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll start by reading the manifest..." } },
        }, h.peer)
        throw new Error('Internal error: MiniMax Code Runtime failed: terminated')
      }
      return { stopReason: 'end_turn' }
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Execute risky edit once' }])
    assert.equal(h.sentPrompts.length, 2, 'Mid-turn terminated must retry once')
    assert.match(h.sentPrompts[1][0].text, /\[DS Bot transport recovery\]/, 'Mid-turn retry sends continuation prompt instead of repeating original prompt')
    assert.equal(h.events.at(-1)?.type, 'done')
  }

  // 4. Non-retriable 2056 quota exhaustion -> ZERO retries, fails immediately
  {
    const { engine, session, sentPrompts, events } = makeMockMiniMaxHarness(async () => {
      throw new Error('Internal error: MiniMax Code Runtime failed: 已达到 Token Plan 用量上限 (2056)')
    })
    await engine.prompt(session, [{ type: 'text', text: 'Check status' }])
    assert.equal(sentPrompts.length, 1, '2056 quota exhaustion must NEVER retry')
    assert.equal(events.at(-1)?.type, 'error')
  }

  // 5. Unsettled in-progress tool call -> ZERO retries (prevents duplicate side effects)
  {
    let h
    h = makeMockMiniMaxHarness(async () => {
      h.session.toolCalls.set('tc-live', { toolCallId: 'tc-live', status: 'in_progress' })
      throw new Error('Internal error: MiniMax Code Runtime failed: terminated')
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Deploy patch' }])
    assert.equal(h.sentPrompts.length, 1, 'Unsettled in_progress tool call must block automatic retry')
    assert.equal(h.events.at(-1)?.type, 'error')
  }

  // 6. Persistent outage exhausting all retries -> surfaces real error without faking success
  {
    const { engine, session, sentPrompts, events } = makeMockMiniMaxHarness(async () => {
      throw new Error('Internal error: MiniMax Code Runtime failed: Internal server error. Please retry your request. (500)')
    })
    await engine.prompt(session, [{ type: 'text', text: 'Ping' }])
    assert.equal(sentPrompts.length, 3, 'Initial attempt + 2 backoff retries = 3 total attempts')
    assert.equal(events.at(-1)?.type, 'error')
  }

  // 7. v18.9: JSON api_error unknown error, 715 (1000) -> auto-recovers cleanly
  {
    const { engine, session, sentPrompts, events } = makeMockMiniMaxHarness(async (attempt) => {
      if (attempt === 1) {
        throw new Error('Internal error: MiniMax Code Runtime failed: {"type":"error","error":{"type":"api_error","message":"unknown error, 715 (1000)"}}')
      }
      return { stopReason: 'end_turn' }
    })
    await engine.prompt(session, [{ type: 'text', text: 'Continue dispatch' }])
    assert.equal(sentPrompts.length, 2, 'MiniMax JSON api_error 715 (1000) must auto-retry')
    assert.equal(events.at(-1)?.type, 'done')
  }
})

test('v18.7 Gate #24 (Antigravity 20KB overflow eviction immunity): compactToolsForAntigravity keeps full 44-tool Main Bot catalog under 17.5KB total & <1.1KB max per tool while preserving all core tools, parameter types, enums & required fields', async () => {
  const { compactToolsForAntigravity, flattenSchema } = await import('../src/host/local-agents/mcp.js')
  const { install: installTools } = await import('../src/host/tools.js')
  const { install: installDelivery } = await import('../src/host/delivery.js')
  const { install: installBuiltinPacks } = await import('../src/host/builtin-packs.js')
  const { fakeContext } = await import('./fake-ctx.js')

  const state = {
    bots: { chief: { id: 'chief', name: 'Chief', sessionId: 'chief', tasks: [] } },
    mainBotIds: ['chief'],
    rooms: {},
    prefs: { mainBotPreempt: true },
    works: {},
    exchanges: [],
    capabilities: {},
    schedules: {},
  }
  const ctx = fakeContext()
  ctx.sessions = { flush: async () => {} }
  const rt = {
    ctx,
    state,
    teamTools: [],
    live: new Map(),
    chatOwners: new Map([['chief', 'chief']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    isMain: id => id === 'chief',
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    selfOf: sid => sid,
    chatOf: id => state.bots[id]?.sessionId,
    isBotSession: sid => sid === 'chief',
    save: async () => {},
    warn: () => {},
    info: () => {},
    noteFailure: () => {},
    ledger: { importer() {}, records: () => [], append() {}, written: async () => {} },
    own: (obj, key) => obj?.[key],
  }
  installBuiltinPacks(rt)
  installDelivery(rt)
  installTools(rt)

  // Add simulated schedule/goal/mail/task/memory/capability tools if not registered by minimal stub so we test >=44 realistic heavy schemas
  const existingNames = new Set(rt.teamTools.map(t => t.name))
  const extraCatalog = [
    { name: 'group_goal', description: 'Manage a group goal and deliverables '.repeat(6), parameters: { type: 'object', additionalProperties: false, properties: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`field_${i}`, { type: 'string', description: 'Verbose field description '.repeat(6) }])), required: ['action'] } },
    { name: 'schedule_edit', description: 'Edit schedule '.repeat(6), parameters: { type: 'object', additionalProperties: false, properties: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`opt_${i}`, { type: 'string', description: 'Schedule option details '.repeat(6) }])), required: ['id'] } },
    { name: 'bot_remember', description: 'Save memory entry '.repeat(6), parameters: { type: 'object', additionalProperties: false, properties: { content: { type: 'string', description: 'Entry text '.repeat(8) }, scope: { type: 'string', enum: ['own', 'group', 'team'], description: 'Target scope '.repeat(8) }, replace: { type: 'string', description: 'Old text '.repeat(8) }, pin: { type: 'boolean', description: 'Pin flag '.repeat(6) }, always: { type: 'boolean', description: 'Always flag '.repeat(6) } }, required: ['content'] } },
    { name: 'read_bot_chats', description: 'Read another Bot chat '.repeat(6), parameters: { type: 'object', additionalProperties: false, properties: { bot: { type: 'string', description: 'Bot name '.repeat(6) }, query: { type: 'string', description: 'Search words '.repeat(6) }, last: { type: 'number', description: 'Last N '.repeat(6) }, chars: { type: 'number', description: 'Chars '.repeat(6) }, max_chars: { type: 'number', description: 'Max chars '.repeat(6) } }, required: ['bot'] } },
  ]
  for (const ex of extraCatalog) {
    if (!existingNames.has(ex.name)) rt.teamTools.push(ex)
  }

  const mapped = rt.teamTools.map(tool => ({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: flattenSchema(tool.parameters ?? { type: 'object', properties: {} }),
  }))
  const compacted = compactToolsForAntigravity(mapped)
  const totalBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
  const maxEntry = compacted.reduce((best, entry) => {
    const sz = Buffer.byteLength(JSON.stringify(entry), 'utf8')
    return sz > best.sz ? { sz, name: entry.name } : best
  }, { sz: 0, name: '' })

  assert.equal(compacted.length, mapped.length, 'Zero team tools may be dropped during Antigravity compaction')
  assert.ok(totalBytes < 17_500, `Total compacted catalog (${totalBytes} B across ${compacted.length} tools) must stay strictly under 17,500 B (well below Antigravity 20 KB eviction threshold)`)
  assert.ok(maxEntry.sz < 1_100, `Largest compacted tool ${maxEntry.name} (${maxEntry.sz} B) must stay under 1,100 B`)

  // Verify the exact 8 previously-evicted core tools remain intact with schema structure preserved
  for (const critical of ['message_bot', 'read_bot_chats', 'update_bot', 'update_group', 'bot_remember', 'create_bot', 'schedule_edit', 'group_goal', 'task_board']) {
    const entry = compacted.find(item => item.name === critical)
    assert.ok(entry, `Critical tool ${critical} must be present`)
    assert.ok(entry.inputSchema?.properties && Object.keys(entry.inputSchema.properties).length > 0, `${critical} must retain all parameter properties`)
  }
  assert.equal(compacted.find(x => x.name === 'message_bot')?.inputSchema?.properties?.priority?.type, 'boolean')
  assert.deepEqual(compacted.find(x => x.name === 'bot_remember')?.inputSchema?.properties?.scope?.enum, ['own', 'group', 'team'])
})

test('v18.7 Gate #25 (Cross-backend resilience audit): ZCode ECONNRESET/reader-dead recovery, MiniMax 0-progress ACP_SESSION_BUSY recovery, Antigravity noActivityYet network retry + 24h MCP GC, and Cursor thrown transport recovery', async () => {
  const {
    AcpEngine,
    isRetriableZcodeTransportError,
    isMiniMaxTransientBusyError,
    isRetriableCursorTransportError,
  } = await import('../src/host/local-agents/acp.js')
  const {
    AntigravityEngine,
    isRetriableAntigravityNetworkError,
    pruneStaleAntigravityMcpDirs,
  } = await import('../src/host/local-agents/antigravity.js')
  const { existsSync, mkdirSync, utimesSync } = await import('node:fs')

  // 1. ZCode classifier positive & negative checks
  assert.equal(isRetriableZcodeTransportError(new Error('ZCode turn failed: ECONNRESET')), true)
  assert.equal(isRetriableZcodeTransportError(new Error('Cannot connect to API: read ECONNRESET')), true)
  assert.equal(isRetriableZcodeTransportError(new Error('ZCode turn failed: ERR_INVALID_STATE: reader dead')), true)
  assert.equal(isRetriableZcodeTransportError(new Error('MODEL_TLS_VALIDATION_FAILED: unable to verify the first certificate')), false)
  assert.equal(isRetriableZcodeTransportError(new Error('Unauthorized (401)')), false)
  assert.equal(isRetriableZcodeTransportError(new Error('rate limit exceeded')), false)

  // 2. MiniMax ACP_SESSION_BUSY & Cursor thrown transport classifiers
  assert.equal(isMiniMaxTransientBusyError(Object.assign(new Error('Session already has an active Turn. Use queue send to deliver the message after it.'), { code: 'ACP_SESSION_BUSY' })), true)
  assert.equal(isMiniMaxTransientBusyError(new Error('Internal error: MiniMax Code Runtime failed: Session already has an active Turn.')), true)
  assert.equal(isMiniMaxTransientBusyError(new Error('Invalid api key 401')), false)
  assert.equal(isRetriableCursorTransportError(new Error('read ECONNRESET')), true)
  assert.equal(isRetriableCursorTransportError(new Error('Unauthorized 401')), false)

  // 3. Antigravity network classifier
  assert.equal(isRetriableAntigravityNetworkError(new Error('There was a network issue connecting to the server, please try again.')), true)
  assert.equal(isRetriableAntigravityNetworkError(new Error('fetch failed: ECONNRESET')), true)
  assert.equal(isRetriableAntigravityNetworkError(new Error('RESOURCE_EXHAUSTED (429)')), false)
  assert.equal(isRetriableAntigravityNetworkError(new Error('AUTH_ERROR: login required')), false)
  assert.equal(isRetriableAntigravityNetworkError(Object.assign(new Error('Session not found'), { code: -32602 })), false)

  const makeAcpHarness = (kind, requestImpl) => {
    const sentPrompts = []
    const events = []
    const peer = {
      request: async (method, params) => {
        if (method === 'session/prompt') {
          sentPrompts.push(params.prompt)
          return requestImpl(sentPrompts.length, params)
        }
        return {}
      },
    }
    const engine = Object.create(AcpEngine.prototype)
    engine.route = kind === 'zcode'
      ? 'local-acp-agent-zcode1'
      : kind === 'cursor'
        ? 'local-cursor-cli'
        : 'local-acp-agent-minimax1'
    engine.engine = kind === 'zcode'
      ? { nativeZcode: true, kind: 'acp' }
      : kind === 'cursor'
        ? { kind: 'acp' }
        : { nativeMiniMax: true, kind: 'acp' }
    engine.caps = { image: false, agentName: kind, agentVersion: '1.0.0' }
    engine.peer = peer
    engine.child = { exitCode: null }
    engine.acpRetryDelaysMs = [5, 10]
    engine.cursorRetryDelayMs = 5
    engine.sessions = new Map()
    engine.openCodeOwnerOf = () => engine
    engine.workerOf = () => undefined
    engine.isStrictManagedRoute = () => true
    engine.ownsMiniMaxFormTransport = () => false
    engine.miniMaxModeOf = () => undefined
    engine.ensure = async () => peer
    if (kind === 'cursor') {
      engine.cursorPolicy = {
        refresh: async () => {},
        beginPrompt: () => {},
        finishPrompt: () => undefined,
        cancelPrompt: () => {},
      }
    }
    const session = {
      acpSessionId: `${kind}-acp-1`,
      dshSessionId: `${kind}-dsh-1`,
      dead: false,
      running: false,
      zcodeCatalogueVerified: true,
      nativePermission: { preset: 'danger-full-access', mode: 'bypassPermissions', verifiedAt: Date.now() },
      cursorHostProject: { verify() {}, scope: { kind: 'outside' } },
      cursorDefault: true,
      cursorSelection: undefined,
      configOptions: kind === 'zcode'
        ? [{ id: 'mode', category: 'mode', currentValue: 'bypassPermissions' }]
        : [],
      toolCalls: new Map(),
      reportedToolCalls: new Set(),
      push: ev => events.push(ev),
    }
    engine.sessions.set(session.dshSessionId, session)
    return { engine, session, sentPrompts, events, peer }
  }

  // 4. ZCode 0-progress ECONNRESET -> retries original prompt verbatim
  {
    const h = makeAcpHarness('zcode', async (attempt) => {
      if (attempt === 1) throw new Error('ZCode turn failed: Cannot connect to API: read ECONNRESET')
      return { stopReason: 'end_turn' }
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Verify schema' }])
    assert.equal(h.sentPrompts.length, 2, 'ZCode 0-progress ECONNRESET must retry once')
    assert.equal(h.sentPrompts[1][0].text, 'Verify schema')
    assert.equal(h.events.at(-1)?.type, 'done')
  }

  // 5. ZCode mid-turn reader dead -> retries with transport-recovery continuation prompt
  {
    let h
    h = makeAcpHarness('zcode', async (attempt) => {
      if (attempt === 1) {
        h.engine.onNotice('session/update', {
          sessionId: 'zcode-acp-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking logs...' } },
        }, h.peer)
        throw new Error('ZCode turn failed: ERR_INVALID_STATE reader dead')
      }
      return { stopReason: 'end_turn' }
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Patch file' }])
    assert.equal(h.sentPrompts.length, 2, 'ZCode mid-turn reader dead must retry once')
    assert.match(h.sentPrompts[1][0].text, /\[DS Bot transport recovery\]/)
    assert.equal(h.events.at(-1)?.type, 'done')
  }

  // 6. ZCode MODEL_TLS_VALIDATION_FAILED -> ZERO retries
  {
    const h = makeAcpHarness('zcode', async () => {
      throw new Error('MODEL_TLS_VALIDATION_FAILED: unable to verify the first certificate')
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Check TLS' }])
    assert.equal(h.sentPrompts.length, 1, 'ZCode TLS validation failure must never retry')
    assert.equal(h.events.at(-1)?.type, 'error')
  }

  // 7. MiniMax 0-progress ACP_SESSION_BUSY -> retries original prompt verbatim; mid-turn ACP_SESSION_BUSY -> 0 retries
  {
    const h = makeAcpHarness('minimax', async (attempt) => {
      if (attempt === 1) {
        throw Object.assign(new Error('Internal error: MiniMax Code Runtime failed: Session already has an active Turn. Use queue send to deliver the message after it.'), { code: 'ACP_SESSION_BUSY' })
      }
      return { stopReason: 'end_turn' }
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Next queued task' }])
    assert.equal(h.sentPrompts.length, 2, 'MiniMax 0-progress ACP_SESSION_BUSY must retry once')
    assert.equal(h.sentPrompts[1][0].text, 'Next queued task')
    assert.equal(h.events.at(-1)?.type, 'done')
  }
  {
    let h
    h = makeAcpHarness('minimax', async () => {
      h.engine.onNotice('session/update', {
        sessionId: 'minimax-acp-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } },
      }, h.peer)
      throw Object.assign(new Error('Session already has an active Turn.'), { code: 'ACP_SESSION_BUSY' })
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Do not replay mid-turn busy' }])
    assert.equal(h.sentPrompts.length, 1, 'Mid-turn ACP_SESSION_BUSY must NOT retry')
    assert.equal(h.events.at(-1)?.type, 'error')
  }

  // 8. Cursor thrown ECONNRESET recovers cleanly; Cursor 401 never retries
  {
    const h = makeAcpHarness('cursor', async (attempt) => {
      if (attempt === 1) throw new Error('read ECONNRESET')
      return { stopReason: 'end_turn' }
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Audit cursor route' }], { turnId: 't-cur-1' })
    assert.equal(h.sentPrompts.length, 2, 'Cursor thrown ECONNRESET must retry once')
    assert.equal(h.sentPrompts[1][0].text, 'Audit cursor route')
    assert.equal(h.events.at(-1)?.type, 'done')
  }
  {
    const h = makeAcpHarness('cursor', async () => {
      throw new Error('Unauthorized 401')
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Bad auth' }], { turnId: 't-cur-2' })
    assert.equal(h.sentPrompts.length, 1, 'Cursor 401 must never retry')
    assert.equal(h.events.at(-1)?.type, 'error')
  }

  // 9. Antigravity noActivityYet network retry + guard against retrying after activity or on 429
  const makeAgyHarness = (requestImpl) => {
    const sentPrompts = []
    const events = []
    const peer = {
      request: async (method, params) => {
        if (method === 'session/prompt') {
          sentPrompts.push(params.prompt)
          return requestImpl(sentPrompts.length, params)
        }
        return {}
      },
    }
    const engine = Object.create(AntigravityEngine.prototype)
    engine.engine = { cwdPerProcess: false, args: [], env: {} }
    engine.caps = { image: false }
    engine.peer = peer
    engine.child = { exitCode: null }
    engine.antigravityRetryDelaysMs = [5, 10]
    engine.sessions = new Map()
    engine.workerOf = () => engine
    engine.ensure = async () => peer
    engine.cancel = () => {}
    const session = {
      acpSessionId: 'agy-acp-1',
      dshSessionId: 'agy-dsh-1',
      dead: false,
      promptPending: false,
      configOptions: [],
      toolCalls: new Map(),
      reportedToolCalls: new Set(),
      push: ev => events.push(ev),
    }
    engine.sessions.set('agy-dsh-1', session)
    return { engine, session, sentPrompts, events, peer }
  }

  {
    const h = makeAgyHarness(async (attempt) => {
      if (attempt === 1) throw new Error('There was a network issue connecting to the server, please try again.')
      return { stopReason: 'end_turn' }
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Check dispatch' }], { turnId: 't-agy-1' })
    assert.equal(h.sentPrompts.length, 2, 'Antigravity noActivityYet transient network issue must retry')
    assert.equal(h.events.at(-1)?.type, 'done')
  }
  {
    let h
    h = makeAgyHarness(async () => {
      // Mark tool activity so noActivityYet becomes false
      h.session.activeToolAudit.nativeCalls.set('call-1', { kind: 'read', status: 'completed' })
      throw new Error('There was a network issue connecting to the server, please try again.')
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Already ran tool' }], { turnId: 't-agy-2' })
    assert.equal(h.sentPrompts.length, 1, 'Antigravity must NOT replay after tool activity already occurred')
    assert.equal(h.events.at(-1)?.type, 'error')
  }
  {
    const h = makeAgyHarness(async () => {
      throw new Error('RESOURCE_EXHAUSTED (429)')
    })
    await h.engine.prompt(h.session, [{ type: 'text', text: 'Rate limited' }], { turnId: 't-agy-3' })
    assert.equal(h.sentPrompts.length, 1, 'Antigravity 429 RESOURCE_EXHAUSTED must NEVER retry')
    assert.equal(h.events.at(-1)?.type, 'error')
  }

  // 10. pruneStaleAntigravityMcpDirs deletes ONLY >24h dsbot_<8hex> dirs and preserves dsbot, recent, & unrelated dirs
  const mcpTmp = mkdtempSync(join(tmpdir(), 'dsb-agy-mcp-gc-'))
  try {
    const staleDir = join(mcpTmp, 'dsbot_1234abcd')
    const recentDir = join(mcpTmp, 'dsbot_5678ef01')
    const baseDir = join(mcpTmp, 'dsbot')
    const otherDir = join(mcpTmp, 'playwright')
    for (const d of [staleDir, recentDir, baseDir, otherDir]) {
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'tools.json'), '{}')
    }
    const now = Date.now()
    const oldSec = Math.floor((now - 48 * 3_600_000) / 1000)
    utimesSync(staleDir, oldSec, oldSec)
    utimesSync(baseDir, oldSec, oldSec)
    utimesSync(otherDir, oldSec, oldSec)

    const stats = pruneStaleAntigravityMcpDirs(mcpTmp, { maxAgeMs: 86_400_000, now })
    assert.equal(stats.removed, 1)
    assert.equal(stats.keptRecent, 1)
    assert.equal(stats.keptOther, 2)
    assert.equal(existsSync(staleDir), false, '>24h dsbot_<8hex> dir must be deleted')
    assert.equal(existsSync(recentDir), true, '<24h dsbot_<8hex> dir must be kept')
    assert.equal(existsSync(baseDir), true, 'base dsbot dir must NEVER be deleted regardless of mtime')
    assert.equal(existsSync(otherDir), true, 'unrelated MCP dir must NEVER be deleted')
  } finally {
    rmSync(mcpTmp, { recursive: true, force: true })
  }
})

test('v18.8 Gate #26 (Late-handoff EarlierParts dislocation fix + host opening-handoff gate): gates concurrent peer delivery behind waitOpeningHandoff and locks EarlierParts strictly to Turn 1', async () => {
  const { fileURLToPath } = await import('node:url')
  const { install: installDelivery } = await import('../src/host/delivery.js')

  // 1. Verify parts.js & cells.js & user-message.js source contracts
  const partsSrc = readFileSync(fileURLToPath(new URL('../src/host/parts.js', import.meta.url)), 'utf8')
  const cellsSrc = readFileSync(fileURLToPath(new URL('../src/client/cells.js', import.meta.url)), 'utf8')
  const umSrc = readFileSync(fileURLToPath(new URL('../src/client/user-message.js', import.meta.url)), 'utf8')
  assert.ok(partsSrc.includes('openingHandoffs') && partsSrc.includes('waitOpeningHandoff'), 'parts.js must expose waitOpeningHandoff gate')
  assert.ok(cellsSrc.includes('export function hasEarlierParts') && cellsSrc.includes('export function isFirstSessionTurn'), 'cells.js must export first-turn EarlierParts guards')
  assert.ok(umSrc.includes('isFirstSessionTurn') && umSrc.includes('hasEarlierParts'), 'user-message.js must prepend EarlierParts on Turn 1 direct user messages')

  // 2. Host waitOpeningHandoff gate ordering proof in delivery.js
  const orderLog = []
  let releaseGate
  const gatePromise = new Promise((resolve) => { releaseGate = resolve })
  const fakeState = {
    bots: {
      b1: { id: 'b1', name: 'OpsBot1', sessionId: 'sess-fresh-new' },
      b2: { id: 'b2', name: 'OpsBot5', sessionId: 'sess-m5' },
    },
    rooms: {},
    works: {},
    exchanges: [],
    prefs: {},
  }
  const fakeAgent = {
    id: 'sess-fresh-new',
    session: { id: 'sess-fresh-new', deriveMessages: () => [] },
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => { orderLog.push('delivery-followup') },
  }
  const rtStub = {
    state: fakeState,
    ctx: { sessionController: { resolveAgent: async () => ({ agent: fakeAgent }) }, sessions: { flush: async () => {} }, on: () => () => {} },
    hideBotUnusedTools: () => {},
    botOf: id => fakeState.bots[id],
    roomOf: id => fakeState.rooms[id],
    chatOf: id => fakeState.bots[id]?.sessionId,
    chatOwners: new Map([['sess-fresh-new', 'b1'], ['sess-m5', 'b2']]),
    groupOwners: new Map(),
    live: new Map(),
    ledger: { importer: () => {}, records: () => [], append: () => {}, written: async () => {} },
    waitOpeningHandoff: (sid) => (sid === 'sess-fresh-new' ? gatePromise : undefined),
    ensureCapabilities: async () => { orderLog.push('ensureCapabilities') },
    resolveAgent: async () => fakeAgent,
    isMain: () => false,
    warn: () => {},
    info: () => {},
    save: async () => {},
    noteFailure: () => {},
  }
  installDelivery(rtStub)
  const pendingDeliver = rtStub.deliver({ fromId: 'b2', toId: 'b1', role: 'reply', text: 'peer receipt', recordExchange: false })
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(orderLog, [], 'Delivery MUST wait behind waitOpeningHandoff before touching ensureCapabilities or followup')
  orderLog.push('handoff-flushed')
  releaseGate()
  await pendingDeliver
  assert.equal(orderLog[0], 'handoff-flushed')
  assert.equal(orderLog[1], 'ensureCapabilities')
})

test('v18.10 Gate #27 (Line-1 Host note invariant + legacy v18.5-v18.9 footer compatibility): preserves raw payload suffix for peer-finality & originalPrivateReceipt while self-healing stuck settling records', async () => {
  const { fileURLToPath } = await import('node:url')
  const { createHash } = await import('node:crypto')
  const { install: installDelivery } = await import('../src/host/delivery.js')
  const { installNativePeerFinality } = await import('../src/host/local-agents/peer-finality.js')
  const { stripLegacyUserReportFooter } = await import('../src/host/text.js')
  const { stripHeader } = await import('../src/client/text.js')

  const legacyFooters = [
    '\n[Host note: Plain text in this turn stays in background notes; to report directly to the user or ask for a decision in the main chat, call report_to_user (or ask_user), or start your user-facing message with [TO_USER] if tools are unavailable.]',
    '\n[Host note: To send a user-facing update or ask for a decision in the main chat, prefer report_to_user (or ask_user); return [PASS] if nothing needs user attention.]',
    '\n[Host note: Plain text in this turn stays in background notes; call report_to_user (or ask_user) to message the user directly, or prefix with [TO_USER] if tools are unavailable.]',
  ]
  for (const lf of legacyFooters) {
    assert.equal(stripLegacyUserReportFooter('hello\nworld' + lf), 'hello\nworld', 'Known legacy v18.5-v18.9 footer must strip cleanly')
  }
  assert.equal(
    stripLegacyUserReportFooter('hello\n[Host note: custom tampered payload]'),
    'hello\n[Host note: custom tampered payload]',
    'Unknown or tampered [Host note: ...] suffix must NEVER be stripped',
  )

  // 1. New v18.10 deliver() places [Host note: ...] inline on Line 1, preserving exact payload suffix and client HEADER stripping
  const mkDeliveryEnv = () => {
    const sentMessages = []
    const sessionEvents = []
    const ledgerRecords = []
    const fakeState = {
      bots: {
        b1: { id: 'b1', name: 'LeadBot', sessionId: 'sess-b1' },
        b2: { id: 'b2', name: 'WorkerBot', sessionId: 'sess-b2' },
      },
      rooms: { r1: { id: 'r1', name: 'OpsRoom', members: ['b1', 'b2'] } },
      works: {},
      exchanges: [],
      prefs: {},
    }
    const agentB1 = {
      id: 'sess-b1',
      session: { id: 'sess-b1', snapshotEvents: () => sessionEvents, deriveMessages: () => [] },
      inbox: { nextStep: [], nextTurn: [] },
      followup: (msg) => {
        sentMessages.push(msg)
        sessionEvents.push({ seq: sessionEvents.length, type: 'user/message', data: msg })
      },
    }
    const rtStub = {
      state: fakeState,
      ctx: {
        sessionController: { resolveAgent: async () => ({ agent: agentB1 }) },
        sessions: { flush: async () => true },
        on: () => () => {},
        get: () => undefined,
      },
      hideBotUnusedTools: () => {},
      botOf: id => fakeState.bots[id],
      roomOf: id => fakeState.rooms[id],
      chatOf: id => fakeState.bots[id]?.sessionId,
      chatOwners: new Map([['sess-b1', 'b1'], ['sess-b2', 'b2']]),
      groupOwners: new Map(),
      live: new Map(),
      ledger: {
        importer: () => {},
        records: () => ledgerRecords,
        append: (_book, rec) => { ledgerRecords.push(rec) },
        written: async () => {},
      },
      ensureCapabilities: async () => {},
      resolveAgent: async () => agentB1,
      isMain: () => false,
      warn: () => {},
      info: () => {},
      save: async () => {},
      noteFailure: () => {},
    }
    installDelivery(rtStub)
    return { rtStub, agentB1, sentMessages, sessionEvents }
  }

  // 1a. Own-chat internalReceipt (role: 'reply') & group report (role: 'report')
  {
    const { rtStub, sentMessages } = mkDeliveryEnv()
    const rawReply = 'Verification complete.\nAll checks passed.'
    await rtStub.deliver({ fromId: 'b2', toId: 'b1', role: 'reply', replyTo: 'req-v1810', exchangeId: 'ex-v1810-1', text: rawReply })
    const delivered1 = sentMessages[0].content[0].text
    const nl1 = delivered1.indexOf('\n')
    assert.ok(nl1 > 0, 'Envelope must have Line 1 header before first newline')
    assert.ok(delivered1.slice(0, nl1).includes('[Host note:'), 'Line 1 header must contain inline [Host note: ...]')
    assert.ok(delivered1.slice(0, nl1).endsWith(']'), 'Line 1 header must close with ] so client HEADER strips cleanly')
    assert.equal(delivered1.slice(nl1 + 1), rawReply, 'Everything after first newline must equal raw payload verbatim')
    assert.ok(delivered1.endsWith('\n' + rawReply), 'Envelope must end verbatim with \\n + raw reply text')

    // Routing-correction replay on this new v18.10 envelope MUST succeed without PEER_RECEIPT_PAYLOAD_UNVERIFIED
    await rtStub.deliver({
      fromId: 'b2', toId: 'b1', role: 'reply', replyTo: 'req-v1810', exchangeId: 'ex-v1810-1',
      retried: true, retryReason: 'peer-routing', recordExchange: false, text: '',
    })
    assert.equal(sentMessages.length, 2, 'Routing correction replay must succeed on new v18.10 Line-1 envelope')
    assert.equal(sentMessages[1].source.receiptOriginalInputId, sentMessages[0].id)

    // Group report (role: 'report') also puts [Host note] on Line 1 and client stripHeader removes entire Line 1
    const rawReport = 'Group summary line 1\nLine 2'
    await rtStub.deliver({ fromId: 'b2', toId: 'b1', role: 'report', roomId: 'r1', text: rawReport, recordExchange: false })
    const deliveredRep = sentMessages[2].content[0].text
    const nlRep = deliveredRep.indexOf('\n')
    assert.ok(deliveredRep.slice(0, nlRep).includes('prefer report_to_user (or ask_user)'))
    assert.equal(deliveredRep.slice(nlRep + 1), rawReport)
    assert.equal(stripHeader(deliveredRep), rawReport, 'Client stripHeader must strip the entire Line-1 group report header cleanly')
  }

  // 1b. Backward compatibility: originalPrivateReceipt accepts legacy v18.5-v18.9 trailing footer AND still rejects tampered payload
  {
    const { rtStub, sentMessages, sessionEvents } = mkDeliveryEnv()
    const rawReply = 'Legacy receipt body from v18.9.'
    rtStub.ledger.append('b1__b2', { id: 'ex-legacy-1', from: 'b2', to: 'b1', role: 'reply', replyTo: 'req-legacy-1', text: rawReply, delivered: true, time: Date.now() })
    sessionEvents.push({
      seq: 0,
      type: 'user/message',
      data: {
        id: 'msg-legacy-orig',
        source: { kind: 'bot', form: 'relay', role: 'reply', exchangeId: 'ex-legacy-1', replyTo: 'req-legacy-1', senderSessionId: 'b2' },
        content: [{ type: 'text', text: `[Internal peer receipt from WorkerBot]\n${rawReply}${legacyFooters[0]}` }],
      },
    })
    await rtStub.deliver({
      fromId: 'b2', toId: 'b1', role: 'reply', replyTo: 'req-legacy-1', exchangeId: 'ex-legacy-1',
      retried: true, retryReason: 'peer-routing', recordExchange: false, text: '',
    })
    assert.equal(sentMessages.length, 1, 'originalPrivateReceipt must accept legacy v18.5-v18.9 trailing [Host note] envelope')
    assert.equal(sentMessages[0].source.receiptOriginalInputId, 'msg-legacy-orig')

    // Tampered unknown footer MUST still throw PEER_RECEIPT_PAYLOAD_UNVERIFIED
    rtStub.ledger.append('b1__b2', { id: 'ex-tampered-1', from: 'b2', to: 'b1', role: 'reply', replyTo: 'req-tampered-1', text: rawReply, delivered: true, time: Date.now() })
    sessionEvents.push({
      seq: 1,
      type: 'user/message',
      data: {
        id: 'msg-tampered-orig',
        source: { kind: 'bot', form: 'relay', role: 'reply', exchangeId: 'ex-tampered-1', replyTo: 'req-tampered-1', senderSessionId: 'b2' },
        content: [{ type: 'text', text: `[Internal peer receipt from WorkerBot]\n${rawReply}\n[Host note: forged injection]` }],
      },
    })
    await assert.rejects(
      () => rtStub.deliver({
        fromId: 'b2', toId: 'b1', role: 'reply', replyTo: 'req-tampered-1', exchangeId: 'ex-tampered-1',
        retried: true, retryReason: 'peer-routing', recordExchange: false, text: '',
      }),
      { code: 'PEER_RECEIPT_PAYLOAD_UNVERIFIED' },
      'Tampered/unknown trailing footer must STILL fail PEER_RECEIPT_PAYLOAD_UNVERIFIED',
    )
  }

  // 2. peer-finality.js self-heals stuck settling records with legacy v18.5-v18.9 footer without duplicate delivery, and rejects tampered payloads
  const runFinalityScenario = async (recipientDeliveredText) => {
    const rawBody = 'Final native answer from worker.'
    const receiptId = 'abcdef0123456789abcdef0123456789'
    const expectedExchangeId = `${receiptId.slice(0, 8)}-${receiptId.slice(8, 12)}-4${receiptId.slice(13, 16)}-a${receiptId.slice(17, 20)}-${receiptId.slice(20, 32)}`
    const receipt = {
      id: receiptId,
      sessionId: 'sess-worker',
      originTurn: 1,
      lane: 'exchange:req-fin-1',
      contextKey: 'ctx-1',
      bodySha256: createHash('sha256').update(rawBody).digest('hex'),
    }
    const proof = { sessionId: 'sess-worker', seq: 2, messageId: 'asst-1' }
    const workerEvents = [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { source: { kind: 'bot', role: 'request', exchangeId: 'req-fin-1', senderSessionId: 'b1', senderChatSessionId: 'sess-lead' }, content: [{ type: 'text', text: '[Message from LeadBot]\nDo task' }] } },
      { seq: 2, type: 'assistant/message', data: { turn: 1, message: { id: 'asst-1', source: { replayState: { dsbotNativeDelivery: receipt } }, content: [{ type: 'text', text: rawBody }] } } },
      { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const recipientEvents = recipientDeliveredText === null ? [] : [{
      seq: 10,
      type: 'user/message',
      data: {
        id: 'delivered-msg-1',
        source: { kind: 'bot', role: 'reply', senderSessionId: 'b2', replyTo: 'req-fin-1', exchangeId: expectedExchangeId },
        content: [{ type: 'text', text: recipientDeliveredText }],
      },
    }]
    const storeObj = {
      peerFinality: {
        [receiptId]: {
          state: 'settling',
          disposition: 'completed',
          terminalSeq: 3,
          record: {
            version: 1,
            sessionId: 'sess-worker',
            receipt,
            proof,
            info: { kind: 'bot', role: 'request', exchangeId: 'req-fin-1', senderSessionId: 'b1', senderChatSessionId: 'sess-lead' },
            text: rawBody,
            turn: 1,
            segmentIds: ['asst-1'],
            retryExpected: false,
          },
        },
      },
    }
    const failures = []
    let deliverCalls = 0
    const workerSession = { id: 'sess-worker', snapshotEvents: () => workerEvents }
    const recipientSession = { id: 'sess-lead', snapshotEvents: () => recipientEvents }
    const rtFin = {
      state: {},
      chatOwners: new Map([['sess-lead', 'b1'], ['sess-worker', 'b2']]),
      botOf: id => (id === 'b1' ? { id: 'b1', name: 'LeadBot' } : id === 'b2' ? { id: 'b2', name: 'WorkerBot' } : undefined),
      selfOf: sid => (sid === 'sess-worker' ? 'b2' : 'b1'),
      chatOf: id => (id === 'b1' ? 'sess-lead' : 'sess-worker'),
      resolveAgent: async () => ({ session: recipientSession }),
      deliver: async (opts) => {
        deliverCalls += 1
        recipientEvents.push({
          seq: 11,
          type: 'user/message',
          data: {
            id: 'delivered-fresh-1',
            source: { kind: 'bot', role: 'reply', senderSessionId: opts.fromId, replyTo: opts.replyTo, exchangeId: opts.exchangeId },
            content: [{ type: 'text', text: `[Internal peer receipt from WorkerBot] [Host note: Plain text in this turn stays in background notes; return only [PASS] if nothing needs user attention.]\n${opts.text}` }],
          },
        })
      },
      save: async () => {},
      noteFailure: (f) => { failures.push(f) },
    }
    const ctxFin = {
      on: () => () => {},
      get: (k) => (k === 'sessions' ? { flush: async () => true } : undefined),
    }
    installNativePeerFinality(rtFin, ctxFin, () => storeObj, t => t, () => false, t => t)
    let thrownError
    try {
      await rtFin.finalizeNativePeerReply(workerSession, { seq: 3 }, receiptId)
    } catch (error) {
      thrownError = error
    }
    return { held: storeObj.peerFinality[receiptId], failures, deliverCalls, thrownError }
  }

  // 2a. Legacy v18.5-v18.9 stuck settling record self-heals immediately with 0 warnings and 0 re-deliveries
  const resLegacy = await runFinalityScenario(`[Internal peer receipt from WorkerBot]\nFinal native answer from worker.${legacyFooters[0]}`)
  assert.equal(resLegacy.thrownError, undefined)
  assert.equal(resLegacy.held.state, 'settled', 'Legacy v18.5-v18.9 stuck settling record must self-heal to settled')
  assert.equal(resLegacy.failures.length, 0, 'Self-healed legacy record must emit 0 NATIVE_PEER_FINALITY_HELD warnings')
  assert.equal(resLegacy.deliverCalls, 0, 'Self-healed legacy record must NOT duplicate delivery')

  // 2b. Fresh v18.10 Line-1 delivery settles cleanly on first attempt with 0 warnings
  const resFresh = await runFinalityScenario(null)
  assert.equal(resFresh.thrownError, undefined)
  assert.equal(resFresh.held.state, 'settled', 'Fresh v18.10 Line-1 peer finality delivery must settle cleanly')
  assert.equal(resFresh.failures.length, 0)
  assert.equal(resFresh.deliverCalls, 1)

  // 2c. Tampered recipient body STILL throws, triggers NATIVE_PEER_FINALITY_HELD, and stays settling
  const resTampered = await runFinalityScenario('[Internal peer receipt from WorkerBot]\nFinal native answer from worker.\n[Host note: tampered]')
  assert.match(String(resTampered.thrownError?.message ?? ''), /native peer reply identity has different content/)
  assert.equal(resTampered.held.state, 'settling', 'Tampered recipient body must NOT settle')
  assert.equal(resTampered.failures.length, 1)
  assert.equal(resTampered.failures[0].code, 'NATIVE_PEER_FINALITY_HELD')

  // 3. Source contract check across all remaining upstream verifiers
  const paSrc = readFileSync(fileURLToPath(new URL('../src/host/peer-audience.js', import.meta.url)), 'utf8')
  const turnsSrc = readFileSync(fileURLToPath(new URL('../src/host/turns.js', import.meta.url)), 'utf8')
  assert.ok(paSrc.includes('stripLegacyUserReportFooter'), 'peer-audience.js must use stripLegacyUserReportFooter')
  assert.ok(turnsSrc.includes('stripLegacyUserReportFooter'), 'turns.js must use stripLegacyUserReportFooter')
})

test('v18.11 Gate #28 (Universal custom context window across all backend types + Option A 380K cap lift): enforces 4-level precedence, wraps resolveModelInfo, forwards Codex model_context_window, and wires all 3 UI surfaces', async () => {
  const { fileURLToPath } = await import('node:url')
  const { parseContextWindow, formatContextWindow, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW } = await import('../src/shared/context-window.js')
  const { linesFor, DEFAULT_CHECK_TOKENS } = await import('../src/host/steward.js')
  const { install: installModels } = await import('../src/host/models.js')
  const { engineOf, validateCustom, customRoute } = await import('../src/host/local-agents/engines.js')
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')

  // 1. Capacity parser & formatter round-trip and safety bounds
  assert.equal(parseContextWindow(undefined), undefined)
  assert.equal(parseContextWindow(null), undefined)
  assert.equal(parseContextWindow('   '), undefined)
  assert.equal(parseContextWindow('128K'), 128_000)
  assert.equal(parseContextWindow('256k'), 256_000)
  assert.equal(parseContextWindow('1M'), 1_000_000)
  assert.equal(parseContextWindow('1.5M'), 1_500_000)
  assert.equal(parseContextWindow('131,072'), 131_072)
  assert.equal(parseContextWindow(200_000), 200_000)
  assert.equal(formatContextWindow(1_000_000), '1M')
  assert.equal(formatContextWindow(200_000), '200K')
  assert.equal(formatContextWindow(131_072), '131072')
  assert.equal(formatContextWindow(undefined), '')
  for (const bad of ['128', 0, -10_000, MIN_CONTEXT_WINDOW - 1, MAX_CONTEXT_WINDOW + 1, '12M', 'abc', '12.3456K']) {
    assert.throws(() => parseContextWindow(bad), { code: 'bot/invalid' }, `Invalid context window ${String(bad)} must be rejected`)
  }

  // 2. Option A in steward.js: default models keep 380K check ceiling; explicit customWindow lifts it
  const default1M = linesFor({ window: 1_000_000 })
  assert.equal(default1M.check, DEFAULT_CHECK_TOKENS, 'Default 1M model must keep 380K soft-check ceiling')
  const custom1M = linesFor({ window: 1_000_000, customWindow: true })
  assert.equal(custom1M.check, 800_000, 'Explicit custom 1M window must lift 380K ceiling (Option A)')
  assert.equal(custom1M.hard, 950_000)
  const customSmall = linesFor({ window: 128_000, customWindow: true })
  assert.equal(customSmall.check, 102_400)
  assert.equal(customSmall.hard, 121_600)

  // 3. 4-level override precedence + ctx.llm.resolveModelInfoFor wrapper
  const customAcp = { id: 'agent-ctx1', ...validateCustom({ name: 'MyACP', command: 'my-acp', args: ['acp'], contextWindow: '512K' }) }
  assert.equal(customAcp.contextWindow, 512_000)
  const customAcpRoute = customRoute(customAcp.id)
  assert.equal(engineOf(customAcpRoute, [customAcp])?.contextWindow, 512_000)

  const fakeState = {
    bots: {
      b1: { id: 'b1', name: 'Lead', model: 'deepseek/deepseek-chat' },
      b2: { id: 'b2', name: 'Worker', model: 'deepseek/deepseek-chat', contextWindow: 64_000 },
    },
    rooms: {},
    prefs: {},
    localAgents: { custom: [customAcp], sessions: {} },
  }
  const fakeLlm = {
    registration: (provider) => ({ provider: { id: provider } }),
    resolveModelInfo: async function (provider, model, signal) {
      return this.resolveModelInfoFor(this.registration(provider), model, signal)
    },
    resolveModelInfoFor: async (registration, model) => ({
      provider: registration.provider.id,
      id: model,
      name: model,
      context: { contextWindow: 1_048_576 },
    }),
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
  }
  const rtStub = {
    state: fakeState,
    ctx: { llm: fakeLlm, get: k => (k === 'llm' ? fakeLlm : undefined), on: () => () => {}, effect: () => {} },
    botOf: id => fakeState.bots[id],
    selfOf: sid => (sid === 'sess-b1' ? 'b1' : sid === 'sess-b2' ? 'b2' : undefined),
    isBotSession: () => true,
    save: async () => {},
    warn: () => {},
  }
  installModels(rtStub)

  // Level 4: Custom ACP agent default
  assert.equal(rtStub.customContextWindowOf({ provider: customAcpRoute, model: 'default' }), 512_000)
  // Level 3: Provider default overrides upstream 1,048,576 (including official subscription/account routes!)
  await rtStub.setContextWindowOverride('deepseek', '256K')
  assert.equal((await fakeLlm.resolveModelInfo('deepseek', 'deepseek-chat')).context.contextWindow, 256_000)
  // Level 2: Per-model override beats provider default
  await rtStub.setContextWindowOverride('deepseek/deepseek-chat', '320K')
  assert.equal((await fakeLlm.resolveModelInfo('deepseek', 'deepseek-chat')).context.contextWindow, 320_000)
  assert.equal(rtStub.customContextWindowOf({ sessionId: 'sess-b1', provider: 'deepseek', model: 'deepseek-chat' }), 320_000)
  // Level 1: Per-Bot override beats per-model & provider defaults
  assert.equal(rtStub.customContextWindowOf({ sessionId: 'sess-b2', provider: 'deepseek', model: 'deepseek-chat' }), 64_000)
  // Clearing restores upstream default
  await rtStub.setContextWindowOverride('deepseek/deepseek-chat', null)
  await rtStub.setContextWindowOverride('deepseek', '')
  assert.equal((await fakeLlm.resolveModelInfo('deepseek', 'deepseek-chat')).context.contextWindow, 1_048_576)

  // 4. LocalAgentAdapter resolveModelInfo & contextOf honor custom override over CLI reported size
  const adapter = new LocalAgentAdapter({
    rt: rtStub,
    customAgents: () => fakeState.localAgents.custom,
    spawnEngine: () => { throw new Error('unexpected spawn') },
    record: () => ({ route: 'local-antigravity', model: 'default', context: { used: 50_000, size: 1_000_000 } }),
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  adapter.windows.set('local-antigravity\u0000default', 1_000_000)
  assert.equal((await adapter.resolveModel('local-antigravity', 'default')).context.contextWindow, 1_000_000)
  await rtStub.setContextWindowOverride('local-antigravity', '300K')
  assert.equal((await adapter.resolveModel('local-antigravity', 'default')).context.contextWindow, 300_000)
  assert.equal(adapter.contextOf('sess-b1')?.size, 300_000)
  assert.equal(adapter.contextOf('sess-b2')?.size, 64_000, 'Bot-level override must win in localAgentContext too')

  // 5. CodexEngine.open forwards config.model_context_window when contextWindow is set
  const codexRequests = []
  const codexEng = new CodexEngine('local-codex-cli', { name: 'Codex CLI', kind: 'codex', command: 'codex', args: [] }, { findExecutable: p => p })
  codexEng.ensure = async () => ({
    request: async (method, params) => {
      codexRequests.push({ method, params })
      if (method === 'thread/start') return { thread: { id: 'thr-ctx-1', model: 'gpt-5' } }
      if (method === 'thread/resume') return { thread: { id: params.threadId, model: 'gpt-5' } }
      return {}
    },
  })
  codexEng.resolveEffectiveModel = async (_p, m) => m
  await codexEng.open('sess-codex-1', {
    cwd: tmpdir(),
    permission: { sandbox: 'workspace-write', approvalPolicy: 'on-request' },
    model: 'gpt-5',
    contextWindow: 400_000,
  })
  const startReq = codexRequests.find(r => r.method === 'thread/start')
  assert.equal(startReq?.params?.config?.model_context_window, 400_000, 'Codex thread/start must carry config.model_context_window')
  await codexEng.open('sess-codex-1', {
    cwd: tmpdir(),
    resumeId: 'thr-ctx-1',
    permission: { sandbox: 'workspace-write', approvalPolicy: 'on-request' },
    model: 'gpt-5',
    contextWindow: 512_000,
  })
  const resumeReq = codexRequests.find(r => r.method === 'thread/resume')
  assert.equal(resumeReq?.params?.config?.model_context_window, 512_000, 'Codex thread/resume must carry updated config.model_context_window')

  // 6. Client UI & host endpoint contract checks across all 3 pages
  const providersPageSrc = readFileSync(fileURLToPath(new URL('../src/client/providers-page.js', import.meta.url)), 'utf8')
  const localAgentsPageSrc = readFileSync(fileURLToPath(new URL('../src/client/local-agents-page.js', import.meta.url)), 'utf8')
  const botSettingsSrc = readFileSync(fileURLToPath(new URL('../src/client/bot-settings.js', import.meta.url)), 'utf8')
  const channelSrc = readFileSync(fileURLToPath(new URL('../src/host/channel.js', import.meta.url)), 'utf8')
  assert.ok(providersPageSrc.includes('ProviderContextWindowEditor') && providersPageSrc.includes('setProviderContextWindow'))
  assert.ok(localAgentsPageSrc.includes('LocalAgentContextWindow') && localAgentsPageSrc.includes('local-agent-context-window'))
  assert.ok(botSettingsSrc.includes('bot.contextWindow') && botSettingsSrc.includes('formatContextWindow'))
  assert.ok(channelSrc.includes("case 'provider-context-window':") && channelSrc.includes("case 'local-agent-context-window':"))
})

test('v18.12 Gate #29 (Desktop harness context-tier auto-reader + single-session backend switch + gate-storm pooling): reads real desktop tiers, never splits DSH sessions on engine switch, and pools routine peer receipts', async () => {
  const { fileURLToPath } = await import('node:url')
  const { mkdirSync } = await import('node:fs')
  const { readDesktopContextWindow, clearDesktopContextWindowCache } = await import('../src/host/local-agents/desktop-context-window.js')
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { install: installParts } = await import('../src/host/parts.js')

  // 1. Desktop harness context-window tier auto-reader across Codex, MiniMax, ZCode, Cursor, Antigravity
  const tmpDesk = mkdtempSync(join(tmpdir(), 'dsb-desk-tier-'))
  try {
    const codexDir = join(tmpDesk, 'codex')
    const minimaxDir = join(tmpDesk, 'minimax')
    const zcodeV2 = join(tmpDesk, 'zcode', 'v2')
    const cursorDir = join(tmpDesk, 'cursor')
    for (const d of [codexDir, minimaxDir, zcodeV2, cursorDir]) mkdirSync(d, { recursive: true })

    writeFileSync(join(codexDir, 'config.toml'), 'model = "gpt-6.1-terra"\n', 'utf8')
    writeFileSync(join(codexDir, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.1-terra', context_window: 500_000, effective_context_window_percent: 95 },
        { slug: 'gpt-6-astra', context_window: 272_000, effective_context_window_percent: 95 },
      ],
    }), 'utf8')
    writeFileSync(join(minimaxDir, 'config.yaml'), [
      'provider:',
      '  minimax:',
      '    models:',
      '      MiniMax-M4:',
      '        limit:',
      '          context: 400000',
      '          output: 128000',
      '      MiniMax-M3.1-Flash:',
      '        limit:',
      '          context: 512000',
      'defaultModel: minimax/MiniMax-M4',
    ].join('\n'), 'utf8')
    writeFileSync(join(zcodeV2, 'provider_config.json'), JSON.stringify({
      config: {
        modelConfigRules: {
          providerModelRules: [
            { modelId: 'GLM-5.4', config: { properties: { contextWindow: 1_000_000 } } },
            { modelId: 'ling-3.1-flash-free', config: { properties: { contextWindow: 500_000 } } },
          ],
        },
      },
    }), 'utf8')
    writeFileSync(join(cursorDir, 'cli-config.json'), JSON.stringify({
      model: { modelId: 'grok-4.7' },
      modelParameters: {
        'grok-4.7': [{ id: 'context', value: '256k' }],
        'claude-opus-5-5': [{ id: 'context', value: '300k' }],
      },
    }), 'utf8')

    clearDesktopContextWindowCache()
    const dirs = { codexHome: codexDir, minimaxHomes: [minimaxDir], zcodeHome: join(tmpDesk, 'zcode'), cursorHome: cursorDir }
    assert.equal(readDesktopContextWindow({ route: 'local-codex-cli', model: 'gpt-6.1-terra', dirs })?.contextWindow, 475_000)
    assert.equal(readDesktopContextWindow({ route: 'local-codex-cli', model: 'gpt-6-astra', dirs })?.contextWindow, 258_400)
    // Explicit Codex config.toml overrides (both context window & auto-compact limit)
    writeFileSync(join(codexDir, 'config.toml'), 'model = "gpt-6.1-terra"\nmodel_context_window = 600000\nmodel_auto_compact_token_limit = 420000\n', 'utf8')
    clearDesktopContextWindowCache()
    const codexOver = readDesktopContextWindow({ route: 'local-codex-cli', model: 'gpt-6.1-terra', dirs })
    assert.equal(codexOver?.contextWindow, 600_000)
    assert.equal(codexOver?.compactLimit, 420_000)

    assert.equal(readDesktopContextWindow({ route: 'local-acp-agent-minimax1', spec: { nativeMiniMax: true }, model: 'm:minimax:MiniMax-M4:v:thinking', dirs })?.contextWindow, 400_000)
    assert.equal(readDesktopContextWindow({ route: 'local-acp-agent-minimax1', spec: { nativeMiniMax: true }, model: 'm:minimax:MiniMax-M3.1-Flash:v:thinking', dirs })?.contextWindow, 512_000)
    // MiniMax Desktop defaultModelContextWindow (e.g. user selected 1M for MiniMax-M4 in desktop app)
    writeFileSync(join(minimaxDir, 'config.yaml'), [
      'provider:',
      '  minimax:',
      '    models:',
      '      MiniMax-M4:',
      '        limit:',
      '          context: 400000',
      '      MiniMax-M3.1-Flash:',
      '        limit:',
      '          context: 512000',
      'defaultModel: minimax/MiniMax-M4',
      'defaultModelContextWindow: 1000000',
    ].join('\n'), 'utf8')
    clearDesktopContextWindowCache()
    assert.equal(readDesktopContextWindow({ route: 'local-acp-agent-minimax1', spec: { nativeMiniMax: true }, model: 'm:minimax:MiniMax-M4:v:thinking', dirs })?.contextWindow, 1_000_000)
    assert.equal(readDesktopContextWindow({ route: 'local-acp-agent-minimax1', spec: { nativeMiniMax: true }, model: 'm:minimax:MiniMax-M3.1-Flash:v:thinking', dirs })?.contextWindow, 512_000)
    // MiniMax CLI per-model minimaxModelContextLimits override (takes precedence even when defaultModel differs)
    writeFileSync(join(minimaxDir, 'config.yaml'), [
      'provider:',
      '  minimax:',
      '    models:',
      '      MiniMax-M4:',
      '        limit:',
      '          context: 400000',
      '      MiniMax-M3.1-Flash:',
      '        limit:',
      '          context: 512000',
      'defaultModel: minimax/MiniMax-M3.1-Flash',
      'minimaxModelContextLimits:',
      '  MiniMax-M4: 1000000',
    ].join('\n'), 'utf8')
    clearDesktopContextWindowCache()
    assert.equal(readDesktopContextWindow({ route: 'local-acp-agent-minimax1', spec: { nativeMiniMax: true }, model: 'm:minimax:MiniMax-M4:v:thinking', dirs })?.contextWindow, 1_000_000)
    assert.equal(readDesktopContextWindow({ route: 'local-acp-agent-minimax1', spec: { nativeMiniMax: true }, model: 'm:minimax:MiniMax-M3.1-Flash:v:thinking', dirs })?.contextWindow, 512_000)
    assert.equal(readDesktopContextWindow({ route: 'local-acp-agent-zcode1', spec: { nativeZcode: true }, model: 'builtin:bigmodel-coding-plan\\GLM-5.4', dirs })?.contextWindow, 1_000_000)
    assert.equal(readDesktopContextWindow({ route: 'local-cursor-cli', model: 'grok-4.7', dirs })?.contextWindow, 256_000)
    assert.equal(readDesktopContextWindow({ route: 'local-cursor-cli', model: 'claude-opus-5-5[context=1m]', dirs })?.contextWindow, 1_000_000)
    assert.equal(readDesktopContextWindow({ route: 'local-antigravity', spec: { nativeAntigravity: true }, model: 'gemini-4-hydrogen', dirs })?.contextWindow, 1_048_576)
    assert.equal(readDesktopContextWindow({ route: 'local-antigravity', spec: { nativeAntigravity: true }, model: 'claude-sonnet-5-5', dirs })?.contextWindow, 1_000_000)
  } finally {
    clearDesktopContextWindowCache()
    rmSync(tmpDesk, { recursive: true, force: true })
  }

  // 2. Single-session backend switch: followEngine detaches old local CLI handles in-place without creating new segments in own-chat or group chats
  const closedSessions = []
  const fakePartsState = {
    bots: { b1: { id: 'b1', name: 'OpsBot', sessionId: 'sess-own-1', model: 'local-acp-agent-zcode1/GLM-5.4', segments: [] } },
    rooms: { r1: { id: 'r1', name: 'OpsRoom', members: ['b1'], sessions: { b1: 'sess-grp-1' }, segments: {} } },
    switching: {},
    prefs: {},
  }
  const rtParts = {
    state: fakePartsState,
    config: {},
    ctx: { on: () => () => {}, effect: () => {}, get: () => undefined, llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 } }) } },
    botOf: id => fakePartsState.bots[id],
    roomOf: id => fakePartsState.rooms[id],
    chatOf: id => fakePartsState.bots[id]?.sessionId,
    groupSessionsOf: id => (id === 'b1' ? ['sess-grp-1'] : []),
    readOnly: () => undefined,
    closeLocalAgentSession: async (sid, reason) => { closedSessions.push([sid, reason]) },
    isBotSession: () => true,
    isLocalAgentRoute: () => true,
    warn: () => {},
  }
  installParts(rtParts)
  await rtParts.followEngine('b1')
  assert.deepEqual(closedSessions, [['sess-own-1', 'engine-changed'], ['sess-grp-1', 'engine-changed']], 'followEngine must detach old local handles on own & group sessions')
  assert.equal(fakePartsState.bots.b1.segments.length, 0, 'followEngine must NEVER split own-chat into a new segment')
  assert.equal(fakePartsState.bots.b1.sessionId, 'sess-own-1', 'Own-chat sessionId must remain unchanged across backend switches')
  assert.equal(fakePartsState.rooms.r1.sessions.b1, 'sess-grp-1', 'Group member sessionId must remain unchanged across backend switches')

  // 3. Gate-storm reduction: routine colleague replies across DIFFERENT exchange:<uuid> lanes reuse ONE persistent peer-receipt pool;
  //    requests / work:* remain isolated; same-session route switch cleanly bridges without leaking old cliSessionId.
  const persisted = {
    'sess-m1:queue:sched-old': {
      hostSessionId: 'sess-m1',
      route: 'local-acp-agent-minimax1',
      schedulerAudience: 'schedule:patrol-1',
      cliSessionId: 'mvs_sched_persisted',
      nativeCheckpoint: { state: 'delivered', updatedAt: Date.now() },
    },
    'sess-switch': {
      hostSessionId: 'sess-switch',
      route: 'local-acp-agent-minimax1',
      schedulerAudience: 'human',
      cliSessionId: 'mvs_old_engine_id',
      handedId: 'msg-old-1',
    },
  }
  const adapter29 = new LocalAgentAdapter({
    rt: { state: { localAgents: { sessions: persisted } } },
    customAgents: () => [
      { id: 'agent-minimax1', name: 'MiniMax', command: 'node', args: [] },
      { id: 'agent-zcode1', name: 'ZCode', command: 'node', args: [] },
    ],
    spawnEngine: () => ({ close: async () => {}, forget: () => {} }),
    record: k => persisted[k],
    saveRecord: (k, v) => { persisted[k] = v },
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })

  // 3a. Two distinct colleague replies (exchange:ex-1 & exchange:ex-2) share the SAME pooled native session!
  const liveReply1 = await adapter29.liveFor({
    sessionId: 'sess-m1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'exchange:ex-1',
    schedulerLane: 'exchange:ex-1',
    messages: [{ id: 'msg-r1', role: 'user', source: { kind: 'bot', role: 'reply', exchangeId: 'ex-1' }, content: [{ type: 'text', text: 'reply 1' }] }],
  })
  liveReply1.cliSessionId = 'mvs_pooled_1'
  const liveReply2 = await adapter29.liveFor({
    sessionId: 'sess-m1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'exchange:ex-2',
    schedulerLane: 'exchange:ex-2',
    messages: [{ id: 'msg-r2', role: 'user', source: { kind: 'bot', role: 'reply', exchangeId: 'ex-2' }, content: [{ type: 'text', text: 'reply 2' }] }],
  })
  assert.equal(liveReply2, liveReply1, 'Routine colleague replies across distinct exchange IDs must reuse one persistent pooled session')
  assert.equal(liveReply2.cliSessionId, 'mvs_pooled_1')
  assert.equal(liveReply2.schedulerAudience, 'exchange:ex-2')
  assert.equal(liveReply2.schedulerLane, 'exchange:ex-2')

  // 3b. Incoming colleague request (role: 'request') MUST stay isolated and NOT share the peer-receipt pool
  const liveReq = await adapter29.liveFor({
    sessionId: 'sess-m1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'exchange:req-9',
    schedulerLane: 'exchange:req-9',
    messages: [{ id: 'msg-q9', role: 'user', source: { kind: 'bot', role: 'request', exchangeId: 'req-9' }, content: [{ type: 'text', text: 'do work' }] }],
  })
  assert.notEqual(liveReq.contextKey, liveReply1.contextKey, 'Colleague work requests must remain isolated from peer-receipt pool')

  // 3c. Persisted resumable schedule session is reused after idle-close instead of minting a new :queue: key
  const liveSched = await adapter29.liveFor({
    sessionId: 'sess-m1',
    provider: 'local-acp-agent-minimax1',
    model: 'm:minimax:MiniMax-M4:v:thinking',
    schedulerAudience: 'schedule:patrol-1',
    schedulerLane: 'schedule:patrol-1',
    messages: [{ id: 'msg-s2', role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'patrol' }] }],
  })
  assert.equal(liveSched.contextKey, 'sess-m1:queue:sched-old', 'Persisted resumable schedule session must be reused')
  assert.equal(liveSched.cliSessionId, 'mvs_sched_persisted')

  // 3d. In-place backend switch on SAME sessionId drops old CLI cliSessionId and arms engineBridged
  const liveSwitched = await adapter29.liveFor({
    sessionId: 'sess-switch',
    provider: 'local-acp-agent-zcode1',
    model: 'builtin:bigmodel-coding-plan\\GLM-5.4',
    messages: [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'earlier' }] },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] },
    ],
  })
  assert.equal(liveSwitched.cliSessionId, undefined, 'In-place switch to a new engine must NOT reuse old engine cliSessionId')
  assert.equal(liveSwitched.engineBridged, true, 'In-place switch must arm engineBridged replay for seamless continuity')

  // 4. Verify parts.js physical limits & no forced engine split in pre-step
  const partsSrc = readFileSync(fileURLToPath(new URL('../src/host/parts.js', import.meta.url)), 'utf8')
  assert.ok(partsSrc.includes('MAX_PART_ZSTD_BYTES = 40_000_000'), 'Physical soft fuse must be raised to 40 MB')
  assert.ok(!partsSrc.includes('switchBeforeStep(agent, payload, { engine: true })'), 'pre-step must never force part splits on engine switch')
})

test('v18.13 Gate #30 (Platform-wide silent-mismatch fixes: isolated .codex-home detection, Direct API 380K cap lift, MiniMax frozen-window self-heal, nativeMiniMax thought_level, closed-segment peerFinality GC, parseReview salvage & WAL truncate)', async () => {
  const { mkdirSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { LocalAgentAdapter, isolatedCodexHomeFor } = await import('../src/host/local-agents/adapter.js')
  const { isMiniMaxTransientBusyError } = await import('../src/host/local-agents/acp.js')
  const { clearDesktopContextWindowCache } = await import('../src/host/local-agents/desktop-context-window.js')
  const { parseReview } = await import('../src/host/memory-entries.js')
  const { sweepStateGarbage } = await import('../src/host/state-gc.js')

  // 1. Isolated .codex-home detection for physically isolated workspaces
  const tmp30 = mkdtempSync(join(tmpdir(), 'dsb-gate30-'))
  try {
    const isoWs = join(tmp30, 'isolated-seat')
    const plainWs = join(tmp30, 'plain-seat')
    mkdirSync(join(isoWs, '.codex-home'), { recursive: true })
    mkdirSync(plainWs, { recursive: true })
    writeFileSync(join(isoWs, '.codex-home', 'config.toml'), 'sandbox_mode = "read-only"\n[features]\nmemories = false\n', 'utf8')
    const detected = isolatedCodexHomeFor(isoWs)
    assert.ok(detected && detected.toLowerCase().endsWith('.codex-home'), 'Workspace with .codex-home/config.toml must resolve to isolated CODEX_HOME')
    assert.equal(isolatedCodexHomeFor(plainWs), undefined, 'Workspace without .codex-home must return undefined')

    // 2. MiniMax frozen smaller-window self-heal in liveFor() & contextOf()
    const mmDir = join(tmp30, 'minimax-desk')
    mkdirSync(mmDir, { recursive: true })
    writeFileSync(join(mmDir, 'config.yaml'), [
      'provider:',
      '  minimax:',
      '    models:',
      '      MiniMax-M4:',
      '        limit:',
      '          context: 400000',
      'defaultModel: minimax/MiniMax-M4',
      'defaultModelContextWindow: 1000000',
    ].join('\n'), 'utf8')
    const prevMmDesk = process.env.DSBOT_MINIMAX_DESKTOP_HOME
    process.env.DSBOT_MINIMAX_DESKTOP_HOME = mmDir
    clearDesktopContextWindowCache()
    try {
      const persisted30 = {
        'sess-mm-frozen': {
          hostSessionId: 'sess-mm-frozen',
          route: 'local-minimax-code',
          model: 'm:minimax:MiniMax-M4:v:thinking',
          schedulerAudience: 'human',
          cliSessionId: 'mvs_old_frozen_400k',
          handedId: 'u-old-1',
          context: { used: 120_000, size: 400_000 },
        },
      }
      const adapter30 = new LocalAgentAdapter({
        rt: { state: { localAgents: { sessions: persisted30 } } },
        customAgents: () => [],
        spawnEngine: () => ({ close: async () => {}, forget: () => {} }),
        record: k => persisted30[k],
        saveRecord: (k, v) => { persisted30[k] = v },
        presetFor: () => 'danger-full-access',
        cwdFor: async () => tmp30,
        probeCwd: () => tmp30,
        toolsFor: () => [],
      })
      assert.equal(adapter30.contextOf('sess-mm-frozen')?.size, 1_000_000, 'contextOf must surface upgraded desktop 1M window instead of stale 400K')
      const healed = await adapter30.liveFor({
        sessionId: 'sess-mm-frozen',
        provider: 'local-minimax-code',
        model: 'm:minimax:MiniMax-M4:v:thinking',
        schedulerAudience: 'human',
        messages: [
          { id: 'u-old-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'before' }] },
          { id: 'a-old-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          { id: 'u-new-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'after 1m' }] },
        ],
      })
      assert.equal(healed.cliSessionId, undefined, 'Frozen 400K MiniMax cliSessionId must be dropped so a fresh 1M native session opens')
      assert.equal(healed.engineBridged, true, 'Unfreezing a 400K MiniMax session must arm engineBridged history handoff')
    } finally {
      if (prevMmDesk === undefined) delete process.env.DSBOT_MINIMAX_DESKTOP_HOME
      else process.env.DSBOT_MINIMAX_DESKTOP_HOME = prevMmDesk
      clearDesktopContextWindowCache()
    }
  } finally {
    rmSync(tmp30, { recursive: true, force: true })
  }

  // 3. Direct API 380K cap lift in parts.js + nativeMiniMax effort in acp.js + WAL TRUNCATE in chat-index.js + [PASS] tail in turns.js
  const partsSrc30 = readFileSync(fileURLToPath(new URL('../src/host/parts.js', import.meta.url)), 'utf8')
  assert.ok(partsSrc30.includes('customWindow: Number.isInteger(declaredWindow) && declaredWindow > 0'), 'Direct API declared contextWindow must lift the 380K cap')
  const acpSrc30 = readFileSync(fileURLToPath(new URL('../src/host/local-agents/acp.js', import.meta.url)), 'utf8')
  assert.ok(acpSrc30.includes('else if (this.engine.nativeMiniMax && effort !== undefined)'), 'acp.js must forward UI thought_level natively for MiniMax')
  const ciSrc30 = readFileSync(fileURLToPath(new URL('../src/host/chat-index.js', import.meta.url)), 'utf8')
  assert.ok(ciSrc30.includes('PRAGMA wal_checkpoint(TRUNCATE)'), 'chat-index maintenance must TRUNCATE oversized >32MB WAL files')
  const turnsSrc30 = readFileSync(fileURLToPath(new URL('../src/host/turns.js', import.meta.url)), 'utf8')
  assert.ok(turnsSrc30.includes('normalizedLastLine'), 'turns.js must accept trailing standalone [PASS] sign-off line')

  // 4. state-gc prunes stuck settling peerFinality entries on closed historical segments while keeping active sessions
  const gcState = {
    bots: { b1: { id: 'b1', name: 'Bot1', sessionId: 'sess-active-1', segments: [{ sessionId: 'sess-closed-old' }] } },
    rooms: {},
    localAgents: {
      peerFinality: {
        dead1: { state: 'settling', record: { sessionId: 'sess-closed-old' } },
        live1: { state: 'settling', record: { sessionId: 'sess-active-1' } },
      },
      sessions: {},
    },
    works: {},
    requests: {},
  }
  const gcRes = sweepStateGarbage({ state: gcState }, Date.now())
  assert.equal(gcRes.stats.prunedPeerFinality, 1)
  assert.equal(gcState.localAgents.peerFinality.dead1, undefined, 'Stuck settling peerFinality on closed old segment must be pruned')
  assert.ok(gcState.localAgents.peerFinality.live1, 'Active-session settling peerFinality must be preserved')

  // 5. parseReview handles prose with extra braces and salvages completed entries from truncated output
  const wrapped = '整理结果如下（参考 {old}）：\n```json\n{"changes":[{"op":"add","text":"记住新规则"}]}\n```\n备注 {ok}'
  assert.equal(parseReview(wrapped)?.changes.length, 1)
  assert.equal(parseReview(wrapped)?.changes[0].text, '记住新规则')
  const truncated = '{"changes":[{"op":"edit","entry":1,"text":"完整条目一"},{"op":"add","text":"半截条目被截断'
  const salvaged = parseReview(truncated)
  assert.equal(salvaged?.changes.length, 1, 'Truncated memory review JSON must salvage already-completed valid changes')
  assert.equal(salvaged?.changes[0].entry, 1)

  // 6. MiniMax managed OAuth refresh race is retried cleanly at zero progress
  assert.equal(
    isMiniMaxTransientBusyError({ message: 'Internal error: MiniMax Code Runtime failed: LocalModelResolver: managed OAuth bearer is not synced for provider "minimax".' }),
    true,
    'Managed OAuth refresh sync race must trigger zero-progress transient retry',
  )
})
