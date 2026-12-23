// Unit tests for DS Bot v18.45.21:
// 1. read_own_chat({ part: currentPart }) returns latest messages of the active part (for rotated/model-switched CLI/ACP bots)
//    while strictly honoring schedule prefixEndSeq snapshot isolation and keeping closed-part handoff behavior unchanged.
// 2. isRetriableZcodeTransportError recognizes disguised HTTP 400 upstream failures (`"type":"upstream_error"`, `degraded`, `timeout_isolated`)
//    without retrying real client 400/401/403/quota/context-length errors.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { install as installGroups } from '../src/host/groups.js'
import { isRetriableZcodeTransportError } from '../src/host/local-agents/acp.js'

function makeReadOwnChatHarness({ parts, latestLines = [], handoff = 'closed handoff summary' }) {
  const latestCalls = []
  const rt = {
    ctx: { on: () => () => {}, effect: () => {}, get: () => undefined, server: { register() {} } },
    home: '',
    ledger: { importer() {}, after: () => [], record: () => undefined },
    teamTools: [],
    groupOwners: new Map(),
    taskOwners: new Map(),
    chatOwners: new Map([['sess-bot', 'bot-1']]),
    async load() {},
    botOf(id) { return id === 'bot-1' ? { id: 'bot-1', name: 'TestBot' } : undefined },
    roomOf() { return undefined },
    chatOf() { return 'sess-bot' },
    partsOfThread() { return parts },
    partIndex(list) { return list.map((_, i) => `part ${i + 1}`).join(', ') },
    clock(ts) { return `T${ts}` },
    async readHandoffNote() { return handoff },
    async latestOwnChat(botId, opts) {
      latestCalls.push({ botId, opts })
      return latestLines
    },
    async save() {},
    rpc: {},
  }
  // Minimal stubs for registerHooks / install(rt) side-effects if any
  rt.addRpc = () => {}
  rt.on = () => {}
  rt.register = () => {}
  installGroups(rt)
  const tool = rt.teamTools.find(t => t.name === 'read_own_chat')
  assert.ok(tool, 'read_own_chat tool must be registered by groups.install')
  return { tool, latestCalls }
}

test('v18.45.21 [read_own_chat]: querying current active part returns latest messages and honors schedule prefixEndSeq', async () => {
  const parts = [
    { sessionId: 's1', startedAt: 100, endedAt: 200 },
    { sessionId: 's2', startedAt: 300, endedAt: undefined },
  ]
  const { tool, latestCalls } = makeReadOwnChatHarness({
    parts,
    latestLines: ['[part 2 #10 · 12-22 23:40] user: 请核对发布材料', '[part 2 #11 · 12-22 23:43] user: 请继续'],
  })

  // Normal interactive turn requesting current part (part 2)
  const res = await tool.execute({ part: 2 }, { agent: { id: 'sess-bot', inbox: {} } })
  assert.equal(typeof res, 'string')
  assert.match(res, /Part 2 is the current part/)
  assert.match(res, /请核对发布材料/)
  assert.match(res, /请继续/)
  assert.doesNotMatch(res, /it is in your context/)
  assert.equal(latestCalls.length, 1)
  assert.equal(latestCalls[0].opts.through, undefined)

  // Scheduled turn requesting current part must pass prefixEndSeq as `through`
  const schedRes = await tool.execute(
    { part: 2 },
    { agent: { id: 'sess-bot', inbox: { turnSourceClass: 'schedule', turnHistory: { prefixEndSeq: 42 } } } },
  )
  assert.match(schedRes, /Part 2 is the current part/)
  assert.equal(latestCalls.length, 2)
  assert.equal(latestCalls[1].opts.through, 42)

  // Closed earlier part (part 1) still returns handoff note
  const closedRes = await tool.execute({ part: 1 }, { agent: { id: 'sess-bot', inbox: {} } })
  assert.match(closedRes, /closed handoff summary/)
})

test('v18.45.21 [ZCode disguised-400]: classifies upstream_error / degraded / timeout_isolated as retriable transport errors and rejects real client 400s', () => {
  assert.equal(
    isRetriableZcodeTransportError({
      code: '400',
      message: 'ZCode turn failed: 400 请求参数未通过上游校验，请检查参数格式与取值：HTTP 400: {"error":{"message":"[code=upstream_error] The request could not be completed.","type":"upstream_error","code":"upstream_error"}}',
    }),
    true,
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: '400',
      message: 'ZCode turn failed: 400 请求参数未通过上游校验，请检查参数格式与取值：degraded',
    }),
    true,
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: '400',
      message: 'ZCode turn failed: 400 请求参数未通过上游校验，请检查参数格式与取值：timeout_isolated',
    }),
    true,
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: '400',
      message: 'ZCode turn failed: 400 Function call is missing a thought_signature in functionCall parts.',
    }),
    false,
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: '400',
      message: 'prompt is too long: context length exceeded',
    }),
    false,
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: '403',
      message: '403 forbidden: insufficient balance',
    }),
    false,
  )

  const bridgeSrc = readFileSync(new URL('../../optional-bridges/zcode-native-bridge/acp-effort.mjs', import.meta.url), 'utf8')
  assert.match(bridgeSrc, /upstream_error/)
  assert.match(bridgeSrc, /degraded\|timeout/)
})
