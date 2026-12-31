import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { format } from 'node:util'
import { install } from '../src/host/diagnostics.js'
import { DENIED, GONE, NO_MATCH, looksSecret, MEMORY_LIMITS } from '../src/host/memory-entries.js'
import { installReview } from '../src/host/memory-review.js'

// 用真实审核队列、解析器和诊断输出。只替换模型、会话和记忆存储。
const marker = 'zzsynthetic'
const digits = '0'.repeat(17)
const bot = { id: marker + 'botid', name: marker + 'botname' }
const id = marker + 'session'
const room = { id: marker + 'roomid', name: marker + 'roomname', members: [bot.id], admin: bot.id, seq: 2, log: [{ who: 'User', seq: 2, text: marker + 'user' }] }
const fault = code => Object.assign(new Error(marker + 'failure'), { code })
const added = (fields = {}) => ({ op: 'add', text: marker + 'addition', ...fields })

async function review(t, { changes, reply = JSON.stringify({ changes }), failure, modelFailure, group = false, expected, cursor = 2, saved = [] }) {
  const home = mkdtempSync(join(tmpdir(), 'ds-review-'))
  const root = join(home, 'memory')
  mkdirSync(root)
  const stops = []
  const log = []
  const stderr = []
  const writes = []
  const key = group ? 'group:' + room.id : 'chat:' + id
  const path = join(root, 'reviewed.json')
  if (group) writeFileSync(path, JSON.stringify({ [key]: 1 }))
  let idle
  let calls = 0
  const rt = {
    ctx: {
      logger: { warn: (...args) => log.push(format(...args)) },
      effect: setup => stops.push(setup()),
      on: (event, fn) => { if (event === 'agent/status') idle = fn },
    },
    config: { memoryReviewDelayMs: 0 }, home,
    state: { mainBotIds: [bot.id], bots: { [bot.id]: bot }, rooms: { [room.id]: room } },
    chatOwners: new Map(group ? [] : [[id, bot.id]]), groupOwners: new Map([[id, { roomId: room.id }]]), pastOwners: new Map(),
    readOnly: () => undefined, isBotSession: () => true, isMain: () => true,
    botOf: () => bot, chatOf: () => id, roomOf: () => room, partsOfThread: () => [], findBot: () => undefined,
    async *partLines() { yield { seq: 2, who: 'user', text: marker + 'user' } },
    backfillGroupLog: async () => { throw fault('EBUSY') },
    groupLinesAfter: async () => { throw fault('EACCES') },
  }
  install(rt)
  const write = async (op, change) => {
    if (failure) throw failure
    writes.push([op, change.scope.kind, change.text ?? change.match])
    return { changed: true }
  }
  const { memoryReviews } = installReview(rt, {
    root, reviewOn: true, mainLimit: () => 1000, TEAM: { kind: 'team' },
    ownScope: botId => ({ kind: 'bot', botId }), groupScope: roomId => ({ kind: 'group', roomId }),
    keeperOf: () => bot, writesTeam: () => true, labelOf: () => marker + 'label', fileName: () => marker + 'topic',
    today: () => '2000-01-01', writeText: async (p, content) => writeFileSync(p, content), settled: read => read(),
    loadScope: scope => [{ entries: scope.kind === 'team' ? [] : [{ text: marker + 'stored', meta: {} }] }],
    addEntry: change => write('add', change), replaceEntry: change => write('edit', change), removeEntry: change => write('remove', change),
    entryProblem: text => text.length > MEMORY_LIMITS.entry ? 'An entry holds at most 500 characters' : looksSecret(text) ? 'protected' : undefined,
    secretEntry: looksSecret, languageNow: () => 'en',
    botShot: async () => {
      calls++
      if (modelFailure) throw modelFailure
      return reply
    },
  })
  const old = console.error
  console.error = (...args) => stderr.push(format(...args))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }))
  try {
    idle({ agent: { id }, status: 'idle' })
    for (let n = 0; n < 200 && memoryReviews(); n++) await delay(5)
    assert.equal(memoryReviews(), 0)
  } finally {
    console.error = old
    for (const stop of stops.reverse()) await stop()
  }
  assert.equal(calls, 1)
  assert.equal(JSON.parse(readFileSync(path, 'utf8'))[key], cursor)
  assert.deepEqual(writes, saved)
  const report = await rt.diagnostics.report()
  const file = join(home, 'logs', 'diagnostics.jsonl')
  const disk = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  assert.equal(disk.length, expected.length)
  assert.equal(report.total, expected.length)
  assert.equal(log.length, expected.length)
  assert.equal(stderr.length, expected.length)
  const sinks = { logger: log, stderr, disk, entries: await rt.diagnostics.entries(), download: await rt.diagnostics.logText(), markdown: report.markdown, report: report.entries }
  const found = {}
  for (const [channel, value] of Object.entries(sinks)) {
    const text = JSON.stringify(value)
    const matches = [...new Set(text.match(/zzsynthetic[a-z]*|0{17}/g) ?? [])]
    if (matches.length) found[channel] = matches
  }
  assert.deepEqual(found, {})
  for (const reason of expected) assert.match(log.join('\n'), reason)
}

test('memory review never quotes a model answer without a change list', async t => {
  assert.ok(looksSecret(digits))
  await review(t, { reply: marker + 'answer ' + digits, expected: [/no list of changes/] })
})

test('memory review reports malformed and protected changes but saves valid ones', t => review(t, {
  changes: [{ op: 'bad', text: marker + 'malformed' }, { op: 'bad', text: digits }, added({ text: digits }), added()],
  expected: [/not a well-formed change/, /ID number/, /ID number/], saved: [['add', 'bot', marker + 'addition']],
}))

test('memory review never quotes invalid topics, audiences, entry numbers or oversized entries', t => review(t, {
  changes: [added({ topic: marker + 'topic/' }), added({ for: marker + 'target' }), added({ group: marker + 'group' }),
    added({ text: marker + 'oversize ' + 'x'.repeat(520) }), { op: 'remove', entry: '1' + digits }],
  expected: [/invalid topic/, /no Bot/, /no group/, /at most 500/, /not listed/],
}))

for (const [op, code] of [['remove', NO_MATCH], ['edit', DENIED], ['add', 'ENOSPC']]) {
  test('memory review keeps only operation, scope and failure category for ' + op, t => review(t, {
    changes: [{ op, entry: 1, text: marker + 'replacement' }], failure: fault(code),
    cursor: op === 'add' ? 1 : 2, expected: [new RegExp(op + ' for bot: ' + code), ...(op === 'add' ? [/failed: ENOSPC/] : [])],
  }))
}

test('memory review never quotes a model failure, unknown code or session ID', t => review(t, {
  modelFailure: fault(marker + 'code'), expected: [/failed: unclassified error/], cursor: 1,
}))

test('memory review retains group recovery and read reasons without identifying the group', t => review(t, {
  group: true, changes: [added({ team: true })], expected: [/recovered: EBUSY/, /read: EACCES/], saved: [['add', 'group', marker + 'addition']],
}))

test('memory review keeps deletion silent and stops applying changes', t => review(t, {
  changes: [added(), added()], failure: fault(GONE), expected: [],
}))

test('memory review saves a successful change without a warning', t => review(t, {
  changes: [added()], expected: [], saved: [['add', 'bot', marker + 'addition']],
}))
