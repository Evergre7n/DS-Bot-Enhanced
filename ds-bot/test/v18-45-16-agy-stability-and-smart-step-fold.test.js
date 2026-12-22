// Comprehensive regression tests for DS Bot v18.45.16 (all 6 merged platform fixes):
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { LoopbackMcp, compactToolsPreserveAll } from '../src/host/local-agents/mcp.js'
import { isRetriableZcodeTransportError } from '../src/host/local-agents/acp.js'

test('v18.45.16 [Fix 1]: 6 active Antigravity seats stay resident without LRU worker thrashing (cap=10, 120m idle keepalive, maxWorkerMcpOpens=64)', () => {
  const adapter = new LocalAgentAdapter({
    mcpSecret: 'c'.repeat(64),
    customAgents: () => [],
    findExecutable: () => undefined,
    spawnEngine: () => ({}),
    usedModels: () => [],
    record: () => undefined,
    saveRecord: () => {},
    patchRecord: () => {},
    cursorOwnerFor: sid => `bot-${sid}`,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  const closedKeys = []
  adapter.closeLive = async (victim) => {
    victim.dead = true
    closedKeys.push(victim.contextKey)
  }

  const makeAgyLive = (sid, lastIdleAt) => ({
    sessionId: sid,
    contextKey: `${sid}:public`,
    cwd: '/workspace/project',
    spec: { kind: 'acp', nativeAntigravity: true },
    state: 'idle',
    dead: false,
    parked: false,
    pending: new Map(),
    queue: [],
    waiters: [],
    lastIdleAt,
    engineSession: { dead: false, promptPending: false },
  })

  const seats6 = ['Chief', 'AGY0', 'AGY1', 'LeadBot', 'SiteBot', 'AdminBot'].map((nm, i) => makeAgyLive(nm, 1000 + i * 100))
  for (const s of seats6) adapter.live.set(s.contextKey, s)
  adapter.onLiveTurnSettled(seats6[5])
  for (const s of seats6) clearTimeout(s.idle)
  assert.deepEqual(closedKeys, [], '6 concurrent idle Antigravity seats MUST NOT trigger LRU worker eviction')

  const extra5 = ['AGY_7', 'AGY_8', 'AGY_9', 'AGY_10', 'AGY_11'].map((nm, i) => makeAgyLive(nm, 2000 + i * 100))
  for (const s of extra5) adapter.live.set(s.contextKey, s)
  adapter.onLiveTurnSettled(extra5[4])
  for (const s of [...seats6, ...extra5]) clearTimeout(s.idle)
  assert.deepEqual(closedKeys, ['Chief:public'], '11th idle seat evicts only oldest 1st seat under cap=10')

  const adapterSrc = readFileSync(join(import.meta.dirname, '../src/host/local-agents/adapter.js'), 'utf8')
  const agySrc = readFileSync(join(import.meta.dirname, '../src/host/local-agents/antigravity.js'), 'utf8')
  assert.match(adapterSrc, /AGY_IDLE_CLOSE_MS\s*=.*120\s*\*\s*60_000/)
  assert.match(adapterSrc, /MAX_IDLE_AGY_WORKERS\s*=.*:\s*10/)
  assert.match(agySrc, /maxWorkerMcpOpens[\s\S]{0,160}:\s*64/)
})

test('v18.45.16 [Fix 2]: smart work-step coalesced folding handles background accumulation, pre-commit deck switch, and settled bt-think closure', () => {
  const cellsSrc = readFileSync(join(import.meta.dirname, '../src/client/cells.js'), 'utf8')
  const ramDeckSrc = readFileSync(join(import.meta.dirname, '../src/client/ram-deck.js'), 'utf8')
  assert.match(ramDeckSrc, /fireDeckSwitch\('sync'\)/)
  assert.match(ramDeckSrc, /fireDeckSwitch\('settled'\),\s*96/)
  assert.match(cellsSrc, /attributeFilter:\s*\['data-dsbot-deck-active',\s*'data-dsbot-deck-inactive'\]/)
  assert.match(cellsSrc, /flushActiveDeckStepFolds\(\{\s*immediate:\s*true/)
  assert.match(cellsSrc, /attributeFilter:\s*\['data-live-think'\]/)
  assert.match(cellsSrc, /else if \(el\.classList\?\.contains\('bt-think'\)\)\s*\{\s*if \(el\.open\) el\.open = false/)
  assert.match(cellsSrc, /defaultStepsOpen:\s*stepsExpanded\(roster\.prefs\)/)
})

test('v18.45.16 [Fix 3]: InfraBot status bar & list_bots clear completed DSH v4 MCP tool calls and surface live native CLI activity pulse', () => {
  const turnsSrc = readFileSync(join(import.meta.dirname, '../src/host/turns.js'), 'utf8')
  const handoffsSrc = readFileSync(join(import.meta.dirname, '../src/host/handoffs.js'), 'utf8')
  const acpSrc = readFileSync(join(import.meta.dirname, '../src/host/local-agents/acp.js'), 'utf8')

  // Must pass resolved callId (not event.data?.callId which is undefined in DSH v4 tool/result!)
  assert.doesNotMatch(turnsSrc, /endCall\(id,\s*entry,\s*event\.data\?\.callId\)/)
  assert.match(turnsSrc, /endCall\(id,\s*entry,\s*callId\)/)
  assert.match(turnsSrc, /entry\.lastActivityAt\s*=\s*Date\.now\(\)/)

  // Native ACP tool completion pushes { type: 'idle' } when no native tool remains active
  assert.match(acpSrc, /if \(!anyActiveNative\) session\.push\(\{\s*type:\s*'idle'\s*\}\)/)

  // handoffs.js statusOf includes native CLI note & active pulse
  assert.match(handoffsSrc, /\[active \$\{actAgeSec\}s ago,\s*steps=\$\{entry\?\.toolCount \?\? 0\}\]/)
})

test('v18.45.16 [Fix 4]: LoopbackMcp compactDescriptions preserves 100% of tools (including message_bot) while shrinking descriptions below OpenAI 1024-char cap', () => {
  const giantTools = Array.from({ length: 46 }, (_, i) => ({
    name: i === 30 ? 'message_bot' : `tool_${i}`,
    description: 'X'.repeat(2400),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        to: { type: 'string', description: 'Y'.repeat(1500) },
        text: { type: 'string', description: 'Z'.repeat(1500) },
      },
      required: ['to', 'text'],
    },
  }))
  const mcp = new LoopbackMcp(() => giantTools, async () => ({ text: 'ok' }), undefined, {
    compactSchemas: false,
    compactDescriptions: true,
  })
  const reply = mcp.answer({ id: 1, method: 'tools/list', params: {} })
  const listed = reply.result.tools
  assert.equal(listed.length, 46, 'compactDescriptions MUST preserve 100% of tools without 19KB count truncation')
  const msgBot = listed.find(t => t.name === 'message_bot')
  assert.ok(msgBot, 'message_bot must be present')
  assert.ok(msgBot.description.length < 256, `message_bot description too long: ${msgBot.description.length}`)
  assert.equal(msgBot.inputSchema.properties.to.description, undefined)
  assert.deepEqual(msgBot.inputSchema.required, ['to', 'text'])
})

test('v18.45.16 [Fix 5 & Fix 6]: ZCode body_read_timeout retry classification, custom route retry recognition, and dual-listener chunk deduplication', () => {
  assert.equal(
    isRetriableZcodeTransportError({
      code: 'body_read_timeout',
      message: 'ZCode turn failed: body_read_timeout 请求体与 Content-Length 不符（body_read_timeout:1957951） (Turn execution failed)',
    }),
    true,
    'body_read_timeout (~2MB request upload timeout) must be classified as retriable ZCode transport error',
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: 'ACP_UPSTREAM_TIMEOUT',
      message: 'upstream request timed out',
    }),
    true,
  )
  assert.equal(
    isRetriableZcodeTransportError({
      code: 'quota_exceeded',
      message: 'insufficient balance / quota exceeded',
    }),
    false,
  )

  const acpSrc = readFileSync(join(import.meta.dirname, '../src/host/local-agents/acp.js'), 'utf8')
  assert.match(acpSrc, /const sameTurnDualEcho = prev !== undefined/)
  assert.match(acpSrc, /\/zcode\/i\.test\(String\(this\.route \?\? ''\)\)/)
})
