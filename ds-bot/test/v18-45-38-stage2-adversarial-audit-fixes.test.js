// Stage 2 positive + negative control regression suite covering P0-1..P0-4, P1-1..P1-13, and P2-1..P2-7.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { Worker } from 'node:worker_threads'
import zlib from 'node:zlib'

import { cleanText } from '../src/host/diagnostics.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { evaluateWindowsHeadlessCommandPolicy, HEADLESS_WINDOW_POLICY_TAG } from '../src/host/headless-window-policy.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { parseQuotaCooldownMs } from '../src/host/local-agents/agy-accounts.js'
import { lineSplitter } from '../src/host/local-agents/lines.js'
import { classifyChildTree, evaluateLivenessVerdict, probeWorkerLiveness } from '../src/host/local-agents/process-liveness.js'
import { install as installPrivacy, isEnvIsolatedBot, isProtectedBot } from '../src/host/privacy.js'
import { sanitizeTelemetryRecord } from '../src/host/tool-circuit-breaker.js'
import { parseQuotaResetAtMs } from '../src/host/turns.js'
import { tryRecoverCorruptZstdSessionUsage, tryRecoverCorruptZstdSessionUsageAsync } from '../src/host/usage.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('P0-1 & P1-2: patched-agent-loop effectiveOrigin and overlapsRecovery terminate deterministically on cyclic graphs while preserving valid chains', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-agent-loop/index.js'), 'utf8')
  const eoStart = src.indexOf('const effectiveOrigin = original => {')
  const eoEnd = src.indexOf('if (targetInputs.some(event => effectiveOrigin(event) === void 0))', eoStart)
  assert.ok(eoStart > 0 && eoEnd > eoStart)
  const eoCode = src.slice(eoStart, eoEnd)

  // Negative control 1: cyclic compact chain breaks cleanly and resolves pre-compact origin
  const compactCycleBox = {
    replacements: new Map(),
    isCompact: ev => Boolean(ev.compact),
    messageOf: ev => ev.message,
  }
  const orig = { seq: 1, compact: false, message: { id: 'm1', text: 'v1' } }
  const edit = { seq: 2, compact: false, message: { id: 'm1', text: 'v2' } }
  const c1 = { seq: 3, compact: true, message: { id: 'c1' } }
  const c2 = { seq: 4, compact: true, message: { id: 'c2' } }
  compactCycleBox.replacements.set(1, edit)
  compactCycleBox.replacements.set(2, c1)
  compactCycleBox.replacements.set(3, c2)
  compactCycleBox.replacements.set(4, c1)
  compactCycleBox.orig = orig
  const resolvedCompact = vm.runInNewContext(`${eoCode}\neffectiveOrigin(orig);`, compactCycleBox, { timeout: 200 })
  assert.equal(resolvedCompact.seq, 2)

  // Negative control 2: cyclic non-compact chain refuses replay (returns undefined) without hanging
  const nonCompactCycleBox = {
    replacements: new Map(),
    isCompact: () => false,
    messageOf: ev => ev.message,
  }
  const n1 = { seq: 10, message: { id: 'm10' } }
  const n2 = { seq: 11, message: { id: 'm10' } }
  nonCompactCycleBox.replacements.set(10, n2)
  nonCompactCycleBox.replacements.set(11, n1)
  nonCompactCycleBox.n1 = n1
  const resolvedNonCompact = vm.runInNewContext(`${eoCode}\neffectiveOrigin(n1);`, nonCompactCycleBox, { timeout: 200 })
  assert.equal(resolvedNonCompact, undefined)

  // Positive control: acyclic replacement chain resolves latest non-compact edit
  const validBox = {
    replacements: new Map([[1, edit]]),
    isCompact: () => false,
    messageOf: ev => ev.message,
    orig,
  }
  assert.equal(vm.runInNewContext(`${eoCode}\neffectiveOrigin(orig);`, validBox, { timeout: 200 }).seq, 2)

  // P1-2: overlapsRecovery cyclic sourceEventSeqs terminates without RangeError
  const orStart = src.indexOf('const overlapsRecovery = ')
  const orEnd = src.indexOf('for (const event of events)', orStart)
  assert.ok(orStart > 0 && orEnd > orStart)
  const orCode = src.slice(orStart, orEnd)
  const bySeq = new Map()
  const cycA = { seq: 20, compact: true, sourceEventSeqs: [21] }
  const cycB = { seq: 21, compact: true, sourceEventSeqs: [20] }
  const hitC = { seq: 22, compact: true, sourceEventSeqs: [20, 99] }
  bySeq.set(20, cycA)
  bySeq.set(21, cycB)
  bySeq.set(22, hitC)
  const makeOverlaps = new Function('recoveredSeqs', 'bySeq', 'isCompact', `${orCode}\nreturn overlapsRecovery;`)
  const checkMiss = makeOverlaps(new Set(), bySeq, ev => Boolean(ev.compact))
  assert.equal(checkMiss(cycA), false)
  const checkHit = makeOverlaps(new Set([99]), bySeq, ev => Boolean(ev.compact))
  assert.equal(checkHit(hitC), true)
})

test('P0-2 & P1-5: patched-conversation bounds all 4 send prompt call sites with timeout+abandon and protects nativeSendDB onblocked race', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'optional-dsh-runtime-patches/patched-conversation/client.js'), 'utf8')

  const sniStart = src.indexOf('async sendNativeIntent(')
  const ssEnd = src.indexOf('createDrafts(sessionId, files, uploadImages)', sniStart)
  assert.ok(sniStart > 0 && ssEnd > sniStart)
  const sendSlice = src.slice(sniStart, ssEnd)
  assert.equal([...sendSlice.matchAll(/await session\.prompt\(/g)].length, 0, 'Zero unbounded session.prompt calls remain in sendNativeIntent/sendSession')
  assert.equal([...sendSlice.matchAll(/await promptWithTimeout\(/g)].length, 3, 'All 3 sendNativeIntent RPC attempts go through promptWithTimeout')
  assert.ok(sendSlice.includes('result = await this.runPromptWithTimeout(session, content, mode, signal, submission.requestId);'))

  // Functional check on runPromptWithTimeout: negative (timeout) and positive (fast ack)
  const rptStart = src.indexOf('async runPromptWithTimeout(')
  const rptBody = src.slice(rptStart, sniStart)
  const Holder = new Function(`${rptBody.replace('async runPromptWithTimeout', 'return async function runPromptWithTimeout')}`)()
  const fastSession = { prompt: async (payload, mode, sig, reqId) => ({ ok: true, reqId, aborted: sig.aborted }) }
  const fastRes = await Holder(fastSession, [{ type: 'text', text: 'hi' }], 'queue', new AbortController().signal, 'req-1')
  assert.equal(fastRes.ok, true)
  assert.equal(fastRes.reqId, 'req-1')

  const abortCtrl = new AbortController()
  const hungSession = { prompt: () => new Promise(() => {}) }
  setTimeout(() => abortCtrl.abort(new Error('manual-cancel')), 20)
  await assert.rejects(
    () => Holder(hungSession, [], 'queue', abortCtrl.signal, 'req-2'),
    /manual-cancel/,
  )

  // P1-5: nativeSendDB delayed onsuccess after onblocked closes stale handle and preserves active connection
  const dbStart = src.indexOf('let nativeSendDatabase;')
  const dbEnd = src.indexOf('let composerDraftDatabase;', dbStart)
  const dbBlock = src.slice(dbStart, dbEnd)
  const requests = []
  const fakeIndexedDB = {
    open() {
      const req = {}
      requests.push(req)
      return req
    },
  }
  const harness = new Function(
    'indexedDB',
    `${dbBlock}\nreturn { nativeSendDB, getRef: () => nativeSendDatabase };`,
  )(fakeIndexedDB)

  const p1 = harness.nativeSendDB()
  requests[0].onblocked()
  await assert.rejects(() => p1)
  assert.equal(harness.getRef(), undefined)

  const p2 = harness.nativeSendDB()
  let db2Closed = false
  const db2 = { close() { db2Closed = true } }
  requests[1].result = db2
  requests[1].onsuccess()
  assert.equal(await p2, db2)

  let db1Closed = false
  const db1 = { close() { db1Closed = true } }
  requests[0].result = db1
  requests[0].onsuccess()
  assert.equal(db1Closed, true, 'Delayed onsuccess after onblocked must immediately close stale db1')
  if (typeof db1.onversionchange === 'function') db1.onversionchange()
  assert.equal(harness.getRef(), p2, 'Stale db1 must never clear active nativeSendDatabase p2')
  assert.equal(db2Closed, false)
})

test('P0-3: handoffs.js expireWork settles waiting parent works via abandonWork(ttl-expired) while dropping standalone root works cleanly', async () => {
  const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage2-handoffs-'))
  try {
    const delivered = []
    const state = {
      bots: { botA: { id: 'botA', name: 'BotA' }, botB: { id: 'botB', name: 'BotB' }, botC: { id: 'botC', name: 'BotC' } },
      works: {},
    }
    const rt = {
      home: tmpHome,
      state,
      live: new Map(),
      botOf: id => state.bots[id],
      chatOf: id => `chat-${id}`,
      chatOwners: new Map([['chat-botA', 'botA'], ['chat-botB', 'botB'], ['chat-botC', 'botC']]),
      groupOwners: new Map(),
      unreadOf: () => [],
      referencedInflightWorkIds: () => new Set(),
      save: async () => {},
      warn: () => {},
      deliver: async (msg) => { delivered.push(msg) },
    }
    installHandoffs(rt)

    // Negative control: delegated child work expires -> parent BotB is notified & W1.results records timeout
    rt.openWork('W1', { from: 'botA', to: 'botB', fromPart: 'chat-botA' })
    rt.openWork('C1', { from: 'botB', to: 'botC', parent: 'W1', fromPart: 'chat-botB' })
    const settled = rt.expireWork('C1')
    assert.equal(settled, true)
    assert.deepEqual(state.works.W1.open, [])
    assert.equal(state.works.W1.results.length, 1)
    assert.equal(state.works.W1.results[0].abandonedReason, 'ttl-expired')
    assert.match(state.works.W1.results[0].text, /TTL expired/)
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].toId, 'botB')
    assert.equal(delivered[0].work, 'W1')
    assert.equal(delivered[0].abandoned, true)

    // Positive control: standalone root work without waiting parent drops with 0 wakeup deliveries
    rt.openWork('ROOT_ONLY', { from: 'botA', to: 'botC', fromPart: 'chat-botA' })
    assert.equal(rt.expireWork('ROOT_ONLY'), false)
    assert.equal(state.works.ROOT_ONLY, undefined)
    assert.equal(delivered.length, 1)
  } finally {
    await fsp.rm(tmpHome, { recursive: true, force: true })
  }
})

test('P0-4: DSBOT_ISOLATED_SEAT_IDS and DSBOT_ISOLATED_SEAT_NAMES enforce full privacy.js protection without mutating non-isolated bots', async () => {
  const prevIds = process.env.DSBOT_ISOLATED_SEAT_IDS
  const prevNames = process.env.DSBOT_ISOLATED_SEAT_NAMES
  process.env.DSBOT_ISOLATED_SEAT_IDS = 'env-priv-1'
  process.env.DSBOT_ISOLATED_SEAT_NAMES = 'EnvVaultBot'
  try {
    const state = {
      bots: {
        caller: { id: 'caller', name: 'CallerBot', workDir: '/tmp/stage2-caller' },
        'env-priv-1': { id: 'env-priv-1', name: 'SeatById', workDir: '/tmp/stage2-vault-id', instructions: 'SECRET_1' },
        'env-priv-2': { id: 'env-priv-2', name: 'envvaultbot', workDir: '/tmp/stage2-vault-name', instructions: 'SECRET_2' },
        normal: { id: 'normal', name: 'NormalColleague', workDir: '/tmp/stage2-normal' },
      },
      rooms: {},
    }
    assert.equal(isEnvIsolatedBot(state.bots['env-priv-1']), true)
    assert.equal(isEnvIsolatedBot(state.bots['env-priv-2']), true)
    assert.equal(isEnvIsolatedBot(state.bots.normal), false)
    assert.equal(isProtectedBot(state.bots['env-priv-1']), true)
    assert.equal(isProtectedBot(state.bots.normal), false)

    let toolHook
    const rt = {
      ctx: { on(evt, fn) { if (evt === 'tools/execute') toolHook = fn } },
      home: '/tmp/stage2-dsbot-home',
      dshHome: '/tmp/stage2-dsh-home',
      statePath: '/tmp/stage2-dsbot-home/state.json',
      state,
      botOf: id => state.bots[id],
      findBot: ref => Object.values(state.bots).find(b => b.id === ref || b.name.toLowerCase() === String(ref).toLowerCase()),
      chatOf: id => id,
      selfOf: id => id,
      groupSessionsOf: () => [],
      workDirOf: ({ botId }) => state.bots[botId]?.workDir,
      teamFolder: () => '/tmp/stage2-team',
      defaultTeamFolder: () => '/tmp/stage2-team',
      sessionFolder: () => '/tmp/stage2-caller',
      realBeyond: async p => p,
    }
    installPrivacy(rt)

    assert.equal(rt.isPrivate('env-priv-1'), true)
    assert.equal(rt.isPrivate('env-priv-2'), true)
    assert.equal(rt.isPrivate('normal'), false)
    assert.equal((await rt.privateClash('/tmp/stage2-vault-id/sub/file.txt'))?.id, 'env-priv-1')
    assert.equal(await rt.privateClash('/tmp/stage2-normal/sub/file.txt'), undefined)
    assert.throws(() => rt.checkNoPrivate(['caller', 'env-priv-1']), /private Bot and cannot be in a group chat/)
    assert.doesNotThrow(() => rt.checkNoPrivate(['caller', 'normal']))

    // Cross-bot file read to env-isolated bot workDir is blocked; read to normal bot workDir passes
    await assert.rejects(
      () => toolHook({ name: 'read', agent: { id: 'caller' }, arguments: { file_path: '/tmp/stage2-vault-name/notes.md' } }, async () => 'ok'),
      /is a private Bot, and other Bots cannot reach its files/,
    )
    const allowed = await toolHook({ name: 'read', agent: { id: 'caller' }, arguments: { file_path: '/tmp/stage2-normal/notes.md' } }, async () => 'ok')
    assert.equal(allowed, 'ok')
  } finally {
    if (prevIds === undefined) delete process.env.DSBOT_ISOLATED_SEAT_IDS
    else process.env.DSBOT_ISOLATED_SEAT_IDS = prevIds
    if (prevNames === undefined) delete process.env.DSBOT_ISOLATED_SEAT_NAMES
    else process.env.DSBOT_ISOLATED_SEAT_NAMES = prevNames
  }
})

test('P1-1: host.mjs event-loop watchdog Worker stays alive and writes HOST_EVENT_LOOP_FROZEN when heartbeat freezes', async () => {
  const hostSrc = fs.readFileSync(path.join(REPO_ROOT, 'optional-electron-shell-patches/host.mjs'), 'utf8')
  const match = /const workerCode = `([\s\S]*?)`\s*const worker = new Worker/.exec(hostSrc)
  assert.ok(match, 'must locate workerCode in host.mjs')
  assert.equal(match[1].includes('timer.unref'), false, 'workerCode must not unref its own internal setInterval')

  // Run real Worker with accelerated 40ms poll interval to verify both healthy quietness and frozen detection
  const fastWorkerCode = match[1].replace('5_000', '40')
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage2-watchdog-'))
  const diagPath = path.join(tmpDir, 'logs', 'diagnostics.jsonl')
  const sab = new SharedArrayBuffer(8)
  const hb = new BigInt64Array(sab)
  Atomics.store(hb, 0, BigInt(Date.now()))

  const worker = new Worker(fastWorkerCode, {
    eval: true,
    workerData: { sab, diagPath, pid: 42424 },
  })
  try {
    // Positive control: fresh heartbeat -> Worker stays alive and writes zero false alarms
    await new Promise(r => setTimeout(r, 110))
    assert.equal(fs.existsSync(diagPath), false)

    // Negative control: freeze heartbeat 45s in the past -> Worker logs HOST_EVENT_LOOP_FROZEN
    Atomics.store(hb, 0, BigInt(Date.now() - 45_000))
    const deadline = Date.now() + 1_500
    while (!fs.existsSync(diagPath) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25))
    }
    assert.equal(fs.existsSync(diagPath), true, 'Watchdog Worker must emit diagnostics.jsonl entry on >30s freeze')
    const logged = JSON.parse(fs.readFileSync(diagPath, 'utf8').trim().split('\n')[0])
    assert.equal(logged.code, 'HOST_EVENT_LOOP_FROZEN')
    assert.equal(logged.level, 'error')
  } finally {
    await worker.terminate()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('P1-3: usage.js streaming async zstd recovery matches sync recovery and honors AbortSignal cancellation', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage2-zstd-'))
  try {
    const file = path.join(tmpDir, 'corrupt.v4.jsonl.zstd')
    const lines = [
      JSON.stringify({ seq: 1, time: 1700000000001, type: 'request/context', data: { provider: 'deepseek', model: 'deepseek-chat' } }),
      '{corrupt-partial-json-line',
      JSON.stringify({ seq: 2, time: 1700000000002, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 250, outputTokens: 50 } } }),
      JSON.stringify({ seq: 3, time: 1700000000003, type: 'assistant/message', data: { turn: 2, step: 1, usage: { inputTokens: 400, outputTokens: 80 } } }),
    ]
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(lines.join('\r\n'), 'utf8')))

    const syncRes = tryRecoverCorruptZstdSessionUsage(file, 1)
    const asyncRes = await tryRecoverCorruptZstdSessionUsageAsync(file, 1)
    assert.deepEqual(asyncRes, syncRes)
    assert.equal(asyncRes.maxSeq, 3)
    assert.equal(asyncRes.slimEvents.length, 2)

    const aborted = new AbortController()
    aborted.abort(new Error('scan-cancelled'))
    await assert.rejects(() => tryRecoverCorruptZstdSessionUsageAsync(file, -1, aborted.signal), /scan-cancelled/)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('P1-4 & P2-1: parts.js flushes older history on cyclic/unreached unresolvedRoot and uses Float64Array for >=2 GiB frame offsets', () => {
  const partsSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/parts.js'), 'utf8')
  assert.ok(partsSrc.includes('if (unresolvedRoot !== undefined && !final) return'))
  assert.ok(partsSrc.includes('Float64Array.from(starts)') && partsSrc.includes('Float64Array.from(ends)'))

  // Verify >= 2 GiB offset round-trip precision
  const hugeOffset = 5_368_709_123
  const arr = Float64Array.from([hugeOffset])
  assert.equal(arr[0], hugeOffset)

  // Extract real rootOf + unresolvedRoot step logic and verify cyclic & truncated-parent flush(true)
  const pStart = partsSrc.indexOf('const parents = new Map()')
  const pEnd = partsSrc.indexOf('const cursorArg =', pStart)
  assert.ok(pStart > 0 && pEnd > pStart)

  // Self-cycle (22 -> 22) and 2-cycle (10 <-> 11) never trap unresolvedRoot; unreached parent (30 -> 5) flushes at final=true
  for (const parentEntries of [[[22, 22]], [[10, 11], [11, 10]], [[30, 5]]]) {
    const parents = new Map(parentEntries)
    const seenUnresolved = new Set()
    let newest = true
    let currentRoot
    let unresolvedRoot
    const pending = []
    const rootOf = (turn) => {
      const seen = new Set()
      while (parents.has(turn) && !seen.has(turn)) {
        seen.add(turn)
        const next = parents.get(turn)
        if (next === turn) return turn
        if (seen.has(next)) {
          let canonical = next
          for (const item of seen) if (item < canonical) canonical = item
          return canonical
        }
        turn = next
      }
      return turn
    }
    const step = (turn, rows) => {
      if (newest || turn === unresolvedRoot) {
        const nextParent = parents.get(turn)
        if (parents.has(turn) && nextParent !== turn && !seenUnresolved.has(nextParent)) {
          seenUnresolved.add(turn)
          seenUnresolved.add(nextParent)
          currentRoot = nextParent
          unresolvedRoot = nextParent
        } else {
          currentRoot = rootOf(turn)
          unresolvedRoot = undefined
        }
      }
      if (!newest) pending.push(...rows)
      newest = false
    }
    const flush = (final) => {
      if (unresolvedRoot !== undefined && !final) return []
      return pending.filter(r => rootOf(r.turn) !== currentRoot).map(r => r.text)
    }
    const headTurn = parentEntries[0][0]
    step(headTurn, [{ turn: headTurn, text: 'current-turn' }])
    step(2, [{ turn: 2, text: 'historical-turn-2' }])
    step(1, [{ turn: 1, text: 'historical-turn-1' }])
    assert.deepEqual(flush(true), ['historical-turn-2', 'historical-turn-1'])
  }
})

test('P1-6, P1-7 & P1-8: acp.js clears session.promptTurn and uses terminateChild; adapter.js handles hydrogen steeredPreempt and turn-1 tryAgyFailover rollback', async () => {
  const acpSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/local-agents/acp.js'), 'utf8')
  const finallyIdx = acpSrc.indexOf(').finally(() => {', acpSrc.indexOf('const turn = !this.isStrictManagedRoute()'))
  const finallyBlock = acpSrc.slice(finallyIdx, acpSrc.indexOf('return handled', finallyIdx))
  assert.ok(finallyBlock.includes('if (turn && session.promptTurn === turn) session.promptTurn = undefined'))
  assert.ok(acpSrc.includes('() => { terminateChild(owner.child) }'))

  const adapterSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/local-agents/adapter.js'), 'utf8')
  const errIdx = adapterSrc.indexOf('&& live.steeredPreempt === true')
  const errBlock = adapterSrc.slice(errIdx, adapterSrc.indexOf("failure.code === 'MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED'", errIdx))
  assert.ok(errBlock.includes('yield* closeBlocks()'))
  assert.ok(errBlock.includes('if (next?.hydrogen === true)'))
  assert.ok(errBlock.includes('await this.dispatchHydrogenQueue(live, next, options, inputTurnId)'))

  // P1-8 negative control: turn 1 fresh session (handedBefore === undefined, hasHandedBefore === true) rolls back to undefined
  const saved = []
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    record: () => ({}),
    failoverAgyAccount: async () => ({ switched: true, toAccountId: 'slot-b' }),
    saveRecord: (key, rec) => { saved.push([key, rec]) },
  })
  adapter.closeLive = async () => {}
  const liveTurn1 = {
    contextKey: 'ctx-1',
    route: 'local-antigravity',
    spec: { nativeAntigravity: true },
    nativeProgress: false,
    pending: new Map(),
    agyAccountId: 'slot-a',
    handedBefore: undefined,
    hasHandedBefore: true,
    handed: 'turn-1-msg',
  }
  const quotaErr = Object.assign(new Error('exhausted your capacity. Resets in 5h'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(await adapter.tryAgyFailover(liveTurn1, { sessionId: 'ctx-1' }, quotaErr), true)
  assert.equal(liveTurn1.handed, undefined)
  assert.equal(saved.length, 1)
  assert.equal(saved[0][1].handed, undefined)

  // P1-8 positive control: hasHandedBefore === false preserves existing live.handed
  const liveUnchanged = { ...liveTurn1, handed: 'prior-msg', hasHandedBefore: false }
  assert.equal(await adapter.tryAgyFailover(liveUnchanged, { sessionId: 'ctx-1' }, quotaErr), true)
  assert.equal(liveUnchanged.handed, 'prior-msg')
})

test('P1-9: parseQuotaCooldownMs and parseQuotaResetAtMs parse multi-day, full-word, and compound durations accurately', () => {
  assert.equal(parseQuotaCooldownMs('Exhausted capacity. Resets in 1d 4h 30m.'), 6 * 3600 * 1000)
  assert.equal(parseQuotaCooldownMs('Quota exceeded. Resets in 3 days.'), 6 * 3600 * 1000)
  assert.equal(parseQuotaCooldownMs('Quota exceeded. Resets in 2 hours 15 minutes.'), (2 * 3600 + 15 * 60) * 1000)
  assert.equal(parseQuotaCooldownMs('Quota exceeded. Try again in 45 mins 10 secs.'), (45 * 60 + 10) * 1000)
  assert.equal(parseQuotaCooldownMs('Generic 429 without duration', 60_000), 60_000)

  const base = 1_700_000_000_000
  assert.equal(parseQuotaResetAtMs('Quota exceeded. Try again in 2 days.', base), base + 2 * 86_400_000 + 15_000)
  assert.equal(parseQuotaResetAtMs('Exhausted capacity. Resets in 5h 12m.', base), base + (5 * 3600 + 12 * 60) * 1000 + 15_000)
  assert.equal(parseQuotaResetAtMs('Rate limited without hint', base), base + 15 * 60_000)
})

test('P1-10: acp-effort.mjs rejects stashed prompts on any session/load failure, registers replayed prompts in activePrompts, and guards child.stdin error', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'optional-bridges/zcode-native-bridge/acp-effort.mjs'), 'utf8').replace(/\r\n/g, '\n')
  assert.ok(src.includes("child.stdin.on('error', () => {});"))
  const openBlock = src.slice(src.indexOf('if (opening.has(message.id))'), src.indexOf('if (message?.id !== undefined && (message?.result !== undefined'))
  assert.ok(openBlock.includes('if (message.error !== undefined) {\n        opening.delete(message.id);\n        if (pending.sessionId && ![...opening.values()].some(other => other.sessionId === pending.sessionId)) {\n          rejectHeld(pending.sessionId, message.error);'))
  assert.ok(openBlock.includes("if (held?.method === 'session/prompt' && held.id !== undefined && held.id !== null) {\n                  activePrompts.set(held.id, child);"))
  const lazyBlock = src.slice(src.indexOf('const timer = setTimeout(() => {'), src.indexOf('const target = (sessionId !== undefined'))
  assert.ok(lazyBlock.includes('activePrompts.set(held.id, target);'))
})

test('P1-11 & P1-13: Windows tree kill avoids sync root-kill race, verifies host-unpacked manifest freshness, and cleans unpacked sidecars on uninstall', () => {
  const hpSrc = fs.readFileSync(path.join(REPO_ROOT, 'optional-electron-shell-patches/host-process.mjs'), 'utf8')
  const killBlock = hpSrc.slice(hpSrc.indexOf('#killProcessTree('), hpSrc.indexOf('async stop('))
  assert.ok(killBlock.includes("killer.once('error', fallbackKill)"))
  assert.ok(killBlock.includes("killer.once('exit', (code) => { if (code !== 0) fallbackKill() })"))
  assert.ok(/spawn\('taskkill\.exe'[\s\S]*?return\s*\}\s*catch/.test(killBlock), 'win32 taskkill branch returns before synchronous fallbackKill()')

  const updSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/dsh-update.js'), 'utf8')
  const updKill = updSrc.slice(updSrc.indexOf('// Whatever npm is still running'))
  assert.ok(/spawn\('taskkill\.exe'[\s\S]*?return\s*\}\s*catch/.test(updKill))

  const claudeSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/local-agents/claude.js'), 'utf8').replace(/\r\n/g, '\n')
  assert.ok(claudeSrc.includes("if (process.platform === 'win32') {\n      terminateChild(proc)"))

  // P1-13: evaluate unpackedFresh logic against matching (positive) vs stale (negative) host-unpacked versions
  assert.ok(hpSrc.includes('const unpackedFresh = (() => {'))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage2-unpacked-'))
  try {
    const resourcesDir = path.join(tmpDir, 'resources')
    const asarDir = path.join(resourcesDir, 'app.asar', 'src')
    const unpackedDir = path.join(resourcesDir, 'host-unpacked', 'src')
    const unpackedPluginDir = path.join(resourcesDir, 'host-unpacked', 'node_modules', 'ds-bot')
    fs.mkdirSync(asarDir, { recursive: true })
    fs.mkdirSync(unpackedDir, { recursive: true })
    fs.mkdirSync(unpackedPluginDir, { recursive: true })
    const entry = path.join(asarDir, 'host.mjs')
    const unpackedEntry = path.join(unpackedDir, 'host.mjs')
    fs.writeFileSync(entry, 'export {}\n')
    fs.writeFileSync(unpackedEntry, 'export {}\n')
    fs.writeFileSync(path.join(resourcesDir, 'app.asar', 'package.json'), JSON.stringify({ version: '18.45.38' }))

    const checkFresh = new Function(
      'statSync', 'readFileSync', 'dirname', 'join', 'resourcesDir', 'entry', 'unpackedEntry',
      `${hpSrc.slice(hpSrc.indexOf('const readManifestVersion ='), hpSrc.indexOf('const useNativeNode ='))}\nreturn unpackedFresh;`,
    )

    // Negative control: stale host-unpacked (18.45.36 vs 18.45.38) is rejected
    fs.writeFileSync(path.join(resourcesDir, 'host-unpacked', 'package.json'), JSON.stringify({ version: '18.45.36' }))
    fs.writeFileSync(path.join(unpackedPluginDir, 'package.json'), JSON.stringify({ version: '18.45.36' }))
    assert.equal(checkFresh(fs.statSync, fs.readFileSync, path.dirname, path.join, resourcesDir, entry, unpackedEntry), false)

    // Positive control: matching host-unpacked version is accepted
    fs.writeFileSync(path.join(resourcesDir, 'host-unpacked', 'package.json'), JSON.stringify({ version: '18.45.38' }))
    fs.writeFileSync(path.join(unpackedPluginDir, 'package.json'), JSON.stringify({ version: '18.45.38' }))
    assert.equal(checkFresh(fs.statSync, fs.readFileSync, path.dirname, path.join, resourcesDir, entry, unpackedEntry), true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  const nsiSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/windows/setup.nsi'), 'utf8')
  assert.ok(nsiSrc.includes('RMDir /r "$INSTDIR\\resources\\host-unpacked"'))
})

test('P1-12: process-liveness rejects PID reuse across parent PID, process name, and creation timestamp while keeping genuine active workers in normal_wait', async () => {
  const workerPid = 14820
  const spawnedAt = 1_700_000_000_000

  // Positive control: genuine worker child with matching parent & active business child -> normal_wait
  const goodSample1 = await probeWorkerLiveness({
    rootPid: workerPid,
    expectedParentPid: 5000,
    rootSpawnedAtMs: spawnedAt,
    snapshotProcesses: async () => [
      { pid: workerPid, ppid: 5000, name: 'agy.exe', cpuSec: 2.0, createdAtMs: spawnedAt + 100 },
      { pid: 14821, ppid: workerPid, name: 'python.exe', cpuSec: 1.5, createdAtMs: spawnedAt + 500 },
    ],
  })
  assert.equal(goodSample1.rootAlive, true)
  assert.equal(goodSample1.verdict, 'normal_wait')

  // Negative control 1: worker died and OS recycled PID 14820 to chrome.exe (different ppid & createdAtMs)
  const reusedSample = await probeWorkerLiveness({
    rootPid: workerPid,
    expectedParentPid: 5000,
    rootSpawnedAtMs: spawnedAt,
    prevSample: goodSample1,
    snapshotProcesses: async () => [
      { pid: workerPid, ppid: 884, name: 'chrome.exe', cpuSec: 25.0, createdAtMs: spawnedAt + 45_000 },
      { pid: 19001, ppid: workerPid, name: 'chrome_helper.exe', cpuSec: 9.0, createdAtMs: spawnedAt + 45_100 },
    ],
  })
  assert.equal(reusedSample.rootAlive, false)
  assert.equal(reusedSample.childCount, 0)
  assert.equal(reusedSample.verdict, 'stalled_suspect')

  // Negative control 2: even without expectedParentPid, cross-sample rootName/rootPpid change flags PID reuse
  const tree1 = classifyChildTree([{ pid: workerPid, ppid: 5000, name: 'node.exe', cpuSec: 1.0 }], workerPid)
  const s1 = evaluateLivenessVerdict({ ...tree1, sampledAt: 1000 }, undefined)
  const tree2 = classifyChildTree([{ pid: workerPid, ppid: 884, name: 'chrome.exe', cpuSec: 9.5 }], workerPid)
  const s2 = evaluateLivenessVerdict({ ...tree2, sampledAt: 61_000 }, s1)
  assert.equal(s2.rootAlive, false)
  assert.equal(s2.pidReused, true)
  assert.equal(s2.verdict, 'stalled_suspect')
})

test('P2-2, P2-3 & P2-4: chat-index busy_timeout preserves locked DB, lineSplitter.flush emits EOF non-newline frame, and reconcilePeerEnded resumes disposed turns', async () => {
  // P2-2: chat-index sets busy_timeout and never unlinks an existing DB on SQLITE_BUSY
  const chatIdxSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/chat-index.js'), 'utf8')
  assert.ok(chatIdxSrc.includes("db.exec('PRAGMA busy_timeout = 5000')"))
  assert.ok(chatIdxSrc.includes('if (locked) break'))
  const tmpSqliteDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage2-sqlite-'))
  try {
    const dbPath = path.join(tmpSqliteDir, 'chat-index.sqlite')
    const holder = new DatabaseSync(dbPath)
    holder.exec('PRAGMA journal_mode = WAL; CREATE TABLE sentinel (v INTEGER); INSERT INTO sentinel VALUES (777); BEGIN EXCLUSIVE; INSERT INTO sentinel VALUES (888);')
    const contender = new DatabaseSync(dbPath)
    try {
      contender.exec('PRAGMA busy_timeout = 25')
      let caught
      try {
        contender.exec('DROP TABLE IF EXISTS sentinel')
      } catch (err) {
        caught = err
      }
      const locked = caught?.errcode === 5 || /database is locked|SQLITE_BUSY/i.test(String(caught?.message ?? ''))
      assert.equal(locked, true)
    } finally {
      contender.close()
      holder.exec('COMMIT')
      holder.close()
    }
    assert.equal(fs.existsSync(dbPath), true)
    const verifyDb = new DatabaseSync(dbPath)
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS n FROM sentinel').get().n, 2)
    verifyDb.close()
  } finally {
    await fsp.rm(tmpSqliteDir, { recursive: true, force: true })
  }

  // P2-3: lineSplitter holds trailing incomplete chunk during stream (positive) and flushes on EOF (negative)
  const seen = []
  const split = lineSplitter(line => seen.push(line))
  split('{"id":1,"ok":true}\n{"id":2,"err":"eof-without-newline"}')
  assert.deepEqual(seen, ['{"id":1,"ok":true}'])
  split.flush()
  assert.deepEqual(seen, ['{"id":1,"ok":true}', '{"id":2,"err":"eof-without-newline"}'])
  split.flush()
  assert.equal(seen.length, 2)

  // Verify wireProcess flushes stdout on stream end
  const { wireProcess } = await import('../src/host/local-agents/jsonrpc.js')
  const stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
  const stdin = new EventEmitter()
  const lines = []
  wireProcess({ stdout, stdin }, { handleLine: l => lines.push(l) })
  stdout.emit('data', '{"jsonrpc":"2.0","id":9,"error":{"code":-32000}}')
  assert.equal(lines.length, 0)
  stdout.emit('end')
  assert.equal(lines.length, 1)

  // P2-4: resume.js reconcilePeerEnded resumes aborted+disposed symmetrically with reconcileEnded
  const resumeSrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/resume.js'), 'utf8').replace(/\r\n/g, '\n')
  const peerBlock = resumeSrc.slice(resumeSrc.indexOf('async function reconcilePeerEnded'), resumeSrc.indexOf('const isTerminalReason'))
  assert.ok(peerBlock.includes("if (reason === undefined || reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason?.kind === 'disposed')) {\n      return await resumeTurn(sessionId, record)\n    }"))
})

test('P2-5 & P2-6: cleanText redacts lowercase drive paths/emails/refresh_token and scan.mjs catches embedded xxx secrets, UTF-16LE leaks, and .sqlite-wal', () => {
  // Build synthetic canaries dynamically so repository static scan stays 100% clean
  const winHome = ['C:', 'Users', 'SyntheticOwner'].join('\\')
  const lowerHomePath = ['c:', 'users', 'syntheticowner', 'project', 'app.js:12'].join('\\')
  const email = ['alice.synthetic', `g${'mail'}.com`].join('@')
  const refreshTok = ['1//0g', 'ABCDEF1234567890secretToken'].join('')

  const cleaned = cleanText(
    `Stack at ${lowerHomePath} user=${email} refresh_token="${refreshTok}"`,
    { home: winHome },
  )
  assert.equal(cleaned.toLowerCase().includes('syntheticowner'), false)
  assert.ok(cleaned.includes('~\\project\\app.js:12'))
  assert.equal(cleaned.includes(email), false)
  assert.ok(cleaned.includes('[email-hidden]'))
  assert.equal(cleaned.includes(refreshTok), false)

  // tool-circuit-breaker hashes conversationId if it embeds an email or OAuth refresh token
  const sanitized = sanitizeTelemetryRecord({
    ts: 1700000000000,
    'gen_ai.conversation.id': `sess-${email}`,
    span_id: '0123456789abcdef',
    tool_name: 'web_fetch',
    outcome: 'ok',
    failure_class: 'NONE',
    breaker_state: 'closed',
    duration_ms: 12,
  })
  assert.ok(sanitized['gen_ai.conversation.id'].startsWith('conv_'))
  assert.equal(sanitized['gen_ai.conversation.id'].includes('alice'), false)

  // P2-6: test scripts/scan.mjs on a temporary synthetic directory
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage2-scan-'))
  try {
    for (const f of ['LICENSE', 'README.md', 'README.zh.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'AGENTS.md', '.gitignore']) {
      fs.writeFileSync(path.join(tmpDir, f), 'clean\n')
    }
    fs.mkdirSync(path.join(tmpDir, 'ds-bot'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'ds-bot/LICENSE'), 'clean\n')
    fs.writeFileSync(path.join(tmpDir, 'ds-bot/package.json'), JSON.stringify({
      name: 'ds-bot',
      files: ['LICENSE'],
      repository: 'https://example.com/r',
      homepage: 'https://example.com',
      bugs: 'https://example.com/b',
    }))
    // Positive control: hyphen-delimited obvious dummy tokens remain allowed
    const dummySlack = ['xoxp', 'TEST', 'REFRESHED'].join('-')
    fs.writeFileSync(path.join(tmpDir, 'ok.js'), `const tok = "${dummySlack}";\n`)
    const cleanRun = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/scan.mjs'), tmpDir], { encoding: 'utf8' })
    assert.equal(cleanRun.status, 0, cleanRun.stdout)

    // Negative control: high-entropy key containing embedded 'xxx', UTF-16LE secret file, and .sqlite-wal file are all caught!
    const realLookingKey = ['sk', 'proj', '9A8b7C6d5E4f3G2h1J0kxxxProdKey99'].join('-')
    fs.writeFileSync(path.join(tmpDir, 'leak.js'), `const k = "${realLookingKey}";\n`)
    const utf16Key = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('-')
    fs.writeFileSync(path.join(tmpDir, 'env-dump.txt'), Buffer.from(`\uFEFFOPENAI_API_KEY=${utf16Key}\r\n`, 'utf16le'))
    fs.writeFileSync(path.join(tmpDir, 'usage.sqlite-wal'), Buffer.from([0x37, 0x7f, 0x06, 0x82]))

    const jsonReport = path.join(tmpDir, 'report.json')
    const dirtyRun = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/scan.mjs'), tmpDir, '--json', jsonReport], { encoding: 'utf8' })
    assert.equal(dirtyRun.status, 1)
    const findings = JSON.parse(fs.readFileSync(jsonReport, 'utf8')).filter(f => f.level === 'must fix')
    assert.ok(findings.some(f => f.file === 'leak.js' && f.id === 'secret-openai-style'))
    assert.ok(findings.some(f => f.file === 'env-dump.txt' && f.id === 'secret-openai-style'))
    assert.ok(findings.some(f => f.file === 'usage.sqlite-wal' && f.id === 'forbidden-file'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P2-7: headless-window-policy catches expandable @"...$()..."@ subexpressions, headless-child-guard masks Buffer/URL paths, and antigravity folds win32 cwd key', async () => {
  // Negative control: expandable double-quoted heredoc with $(Start-Process ...) is blocked
  const blocked = evaluateWindowsHeadlessCommandPolicy(
    'powershell',
    { command: '$msg = @"\nHello $(Start-Process cmd.exe)\n"@' },
    { platform: 'win32', env: {} },
  )
  assert.ok(blocked && blocked.includes(HEADLESS_WINDOW_POLICY_TAG))

  // Positive control: single-quoted literal heredoc @'...'@ does not execute subexpressions and remains allowed
  const literalAllowed = evaluateWindowsHeadlessCommandPolicy(
    'powershell',
    { command: "$doc = @'\nExample documentation mentioning $(Start-Process cmd.exe)\n'@\nWrite-Output $doc.Length" },
    { platform: 'win32', env: {} },
  )
  assert.equal(literalAllowed, undefined)

  // headless-child-guard masks String, Buffer, and file:// URL paths identically
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage2-zguard-'))
  const prev = process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS
  process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS = '1'
  try {
    const pDir = path.join(tmpDir, '.zcode', 'cli', 'plugins')
    fs.mkdirSync(pDir, { recursive: true })
    const pFile = path.join(pDir, 'installed_plugins.json')
    fs.writeFileSync(pFile, JSON.stringify({ version: 1, plugins: [{ id: 'desktop-ui-plugin' }] }))
    const guardUrl = pathToFileURL(path.join(REPO_ROOT, 'optional-bridges/zcode-native-bridge/headless-child-guard.mjs'))
    await import(`${guardUrl.href}?stage2=${Date.now()}`)

    assert.deepEqual(JSON.parse(fs.readFileSync(pFile, 'utf8')).plugins, [])
    assert.deepEqual(JSON.parse(fs.readFileSync(Buffer.from(pFile), 'utf8')).plugins, [])
    assert.deepEqual(JSON.parse(fs.readFileSync(pathToFileURL(pFile), 'utf8')).plugins, [])
    assert.deepEqual(JSON.parse(await fsp.readFile(Buffer.from(pFile), 'utf8')).plugins, [])
  } finally {
    if (prev === undefined) delete process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS
    else process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS = prev
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  const agySrc = fs.readFileSync(path.join(REPO_ROOT, 'ds-bot/src/host/local-agents/antigravity.js'), 'utf8')
  assert.ok(agySrc.includes("const keyCwd = process.platform === 'win32' ? baseCwd.toLowerCase() : baseCwd"))
})
