import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { parseMemory, looksSecret } from '../src/host/memory.js'
import { fakeContext } from './fake-ctx.js'

const marker = 'zzretrycanary'
const digits = '0'.repeat(17)
const unavailable = { code: 'SERVER', status: 503, message: 'Service Unavailable ' + marker }
const gateway = { code: 'SERVER', status: 502, message: 'Bad Gateway ' + marker }

// 替身只提供合成会话和流。运行时、路由、文件保存、游标和七处诊断均用实际模块。
function fixture(t, replies, fallback = false) {
  const home = mkdtempSync(join(tmpdir(), 'memory-retry-'))
  const bot = { id: 'm1', sessionId: 'm1', name: 'Writer', role: '', model: 'deepseek/v4', instructions: '', createdAt: 1 }
  const team = { version: 1, mainBotIds: ['m1'], revision: 1, whaleStored: true, bots: { m1: bot }, rooms: {}, exchanges: [], exchangeTurns: {}, questions: {} }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const services = fallback ? { agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'flash' }) } } : {}
  const ctx = fakeContext({ services })
  const requests = []
  const warnings = []
  const history = [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Saved.' }] } } } },
  ]
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  ctx.llm = {
    ...ctx.llm,
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'v4' }, { id: 'flash' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 1, retryableCodes: ['TIMEOUT', 'TRANSPORT', 'RATE_LIMIT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
    async *stream(request) {
      requests.push(request)
      if (!replies.length) throw new Error('unexpected extra request')
      const reply = replies.shift()
      if (reply instanceof Error) throw reply
      const ok = typeof reply === 'string'
      yield { type: 'text-delta', index: 0, text: ok ? reply : marker + 'partial' }
      yield { type: 'finish', reason: ok ? { kind: 'stop' } : { kind: 'error', failure: reply } }
    },
  }
  ctx.sessionController = {
    resolveAgent: async () => ({ agent: { session: { id: 'm1', seq: 12 } } }),
    selectModel: async () => {},
    page: async () => ({ records: history, hasMore: false }),
  }
  ctx.sessions = { messageProjections: [] }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const rt = createRuntime(ctx, { home, memoryReviewDelayMs: 0 })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const shot = () => rt.botShot(rt.botOf('m1'), 'Memory', 'Synthetic', { kind: 'memory', sessionId: 'm1' })
  const routes = () => requests.map(r => [r.model, r.maxTokens])
  return { ctx, rt, home, warnings, requests, routes, shot }
}

for (const installed of [true, false]) {
  test('记忆对网关空答只扩大一次预算，运行时装配器 ' + installed, async t => {
    const f = fixture(t, [gateway, 'complete'])
    if (!installed) f.rt.assembleLlm = undefined
    assert.equal(await f.shot(), 'complete')
    assert.deepEqual(f.routes(), [['v4', 16384], ['v4', 32768]])
    assert.ok(f.requests.every(r => r.sessionId === 'm1' && r.reasoningEffort === 'off' && !('handleFailure' in r)))
  })
}

test('明确的 503 交给默认路由，不让第一路拿走它的答复', async t => {
  const f = fixture(t, [unavailable, 'fallback'], true)
  assert.equal(await f.shot(), 'fallback')
  assert.deepEqual(f.routes(), [['v4', 16384], ['flash', 16384]])
})

test('两次 502 后只抛第二次错误，保留后续答复', async t => {
  const replies = [gateway, { code: 'EMPTY_RESPONSE', status: 502, message: 'second' }, 'reserved']
  const f = fixture(t, replies)
  await assert.rejects(f.shot(), /provider returned an error \(EMPTY_RESPONSE 502\): second/)
  assert.deepEqual(f.routes(), [['v4', 16384], ['v4', 32768]])
  assert.deepEqual(replies, ['reserved'])
})

for (const failure of [
  { code: 'SERVER', status: 504, message: 'Gateway Timeout' },
  { code: 'TRANSPORT', message: 'stream closed' },
  { code: 'RATE_LIMIT', status: 429, message: 'rate limit' },
  { code: 'MALFORMED_RESPONSE', message: 'bad response' },
  Object.assign(new Error('thrown 503'), { failure: unavailable }),
]) {
  test('记忆保留通用瞬时重试并丢弃残片 ' + (failure.code ?? 'thrown'), async t => {
    const f = fixture(t, [failure, 'complete'])
    assert.equal(await f.shot(), 'complete')
    assert.deepEqual(f.routes(), [['v4', 16384], ['v4', 16384]])
  })
}

for (const failure of [gateway, unavailable]) {
  test('非记忆调用保留同预算重试 ' + failure.status, async t => {
    const f = fixture(t, [failure, 'complete'])
    const answer = await f.rt.assembleLlm({ provider: 'deepseek', model: 'v4', maxTokens: 900, messages: [] })
    assert.equal(answer.finish.kind, 'stop')
    assert.deepEqual(answer.blocks().map(b => b.text), ['complete'])
    assert.deepEqual(f.routes(), [['v4', 900], ['v4', 900]])
  })
}

// 先让审核因 503 终止，再用 502 和成功答复恢复。每个出口必须同时具备阳性证据。
test('审核保留失败游标，恢复后只保存合法条目，七处诊断不回显合成标记', async t => {
  assert.equal(looksSecret(digits), true)
  const good = 'A safe synthetic note'
  const changes = [
    { op: 'bad', text: marker + 'malformed' },
    { op: 'add', text: digits },
    { op: 'add', text: marker + 'topic', topic: marker + '/invalid' },
    { op: 'add', text: good },
  ]
  const f = fixture(t, [unavailable, gateway, JSON.stringify({ changes })])
  const stderr = []
  const old = console.error
  const path = (...parts) => join(f.home, 'memory', ...parts)
  const cursor = () => JSON.parse(readFileSync(path('reviewed.json'), 'utf8'))
  const review = async () => {
    f.ctx.emit('agent/status', { agent: { id: 'm1' }, status: 'idle' })
    for (let n = 0; n < 400 && f.rt.memoryReviews(); n++) await delay(10)
    assert.equal(f.rt.memoryReviews(), 0)
  }
  console.error = (...args) => stderr.push(format(...args))
  try {
    await review()
    assert.deepEqual(f.routes(), [['v4', 16384]])
    assert.deepEqual(cursor(), { 'chat:m1': 9 })
    assert.equal(existsSync(path('bots', 'm1', 'MEMORY.md')), false)
    await review()
    assert.deepEqual(f.routes(), [['v4', 16384], ['v4', 16384], ['v4', 32768]])
    assert.deepEqual(cursor(), { 'chat:m1': 11 })
    assert.deepEqual(parseMemory(readFileSync(path('bots', 'm1', 'MEMORY.md'), 'utf8')).entries.map(e => e.text), [good])
    await review()
    assert.equal(f.requests.length, 3)
    await f.ctx.dispose()
  } finally {
    console.error = old
  }
  const diag = f.rt.diagnostics
  const report = await diag.report()
  const disk = readFileSync(join(f.home, 'logs', 'diagnostics.jsonl'), 'utf8')
  const sinks = { logger: f.warnings, stderr, disk, entries: await diag.entries(), download: await diag.logText(), markdown: report.markdown, report: report.entries }
  for (const [name, sink] of Object.entries(sinks)) {
    const value = JSON.stringify(sink)
    for (const reason of ['memory review of chat failed', 'not a well-formed change', 'ID number', 'invalid topic']) assert.ok(value.includes(reason), name + ' lacks ' + reason)
    assert.ok(!value.includes(marker) && !value.includes(digits), name + ' leaked marker')
  }
})
