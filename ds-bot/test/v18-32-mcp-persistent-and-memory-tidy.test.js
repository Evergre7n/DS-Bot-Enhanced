import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { selectTidySlice } from '../src/host/memory-tidy.js'
import { serversFor as agyServersFor } from '../src/host/local-agents/antigravity.js'

const ROOT = join(import.meta.dirname, '..', 'src', 'host')
const MCP_STDIO_SRC = readFileSync(join(ROOT, 'local-agents', 'mcp-stdio.js'), 'utf8')
const AGY_SRC = readFileSync(join(ROOT, 'local-agents', 'antigravity.js'), 'utf8')
const ACP_SRC = readFileSync(join(ROOT, 'local-agents', 'acp.js'), 'utf8')
const TIDY_SRC = readFileSync(join(ROOT, 'memory-tidy.js'), 'utf8')

test('v18.32: selectTidySlice bounds giant memories to prevent MODEL_TIMEOUT_MS starvation', () => {
  const huge = Array.from({ length: 250 }, (_, i) => ({ text: `entry-${i}-` + 'x'.repeat(1200) }))
  const sliced = selectTidySlice(huge)
  assert.ok(sliced.length >= 8 && sliced.length <= 80, `unexpected slice length: ${sliced.length}`)
  const totalBytes = sliced.reduce((acc, e) => acc + Buffer.byteLength(e.text, 'utf8') + 24, 0)
  assert.ok(totalBytes <= 32_000, `slice exceeded 32KB cap: ${totalBytes}`)
  assert.equal(sliced[0].text, huge[0].text)
})

test('v18.32: memory-tidy uses per-scope backoff and round-robin cursor to prevent head-of-line starvation', () => {
  assert.ok(TIDY_SRC.includes('FAIL_BACKOFF_MS'), 'missing FAIL_BACKOFF_MS')
  assert.ok(TIDY_SRC.includes('const failedAt = new Map()'), 'missing per-scope failedAt map')
  assert.ok(TIDY_SRC.includes('nextCursor'), 'missing round-robin cursor')
})

test('v18.32: Antigravity serversFor marks deterministic pipes persistent and binds host PID across all ACP Harnesses', () => {
  const fakeMcp = {
    url: 'http://127.0.0.1:12345/mcp',
    token: 't'.repeat(64),
    pipeName: String.raw`\\.\pipe\dsbot-mcp-0123456789abcdef-` + 'a'.repeat(48),
    deterministicPipeSuffix: 'a'.repeat(48),
    tools: () => [{ name: 'message_bot' }],
  }
  const servers = agyServersFor(fakeMcp, 'stdio')
  assert.equal(servers.length, 1)
  const envMap = Object.fromEntries(servers[0].env.map(e => [e.name, e.value]))
  assert.equal(envMap.DSBOT_MCP_PERSISTENT_PIPE, '1')
  assert.equal(envMap.DSBOT_MCP_HOST_PID, String(process.pid))
  assert.ok(ACP_SRC.includes("name: 'DSBOT_MCP_HOST_PID'"), 'acp.js must pass DSBOT_MCP_HOST_PID')
})

test('v18.32: mcp-stdio never kills persistent deterministic pipes on idle and Antigravity retires wedged zero-hostCalls workers', () => {
  assert.ok(MCP_STDIO_SRC.includes("process.env.DSBOT_MCP_PERSISTENT_PIPE === '1'"), 'mcp-stdio must read persistent pipe flag')
  assert.ok(MCP_STDIO_SRC.includes('if (persistentPipe || pipe === undefined'), 'persistent pipe must skip !existsSync suicide')
  assert.ok(MCP_STDIO_SRC.includes('isHostDead()'), 'mcp-stdio must reap itself when DS Bot host PID exits')
  assert.ok(AGY_SRC.includes('toolEvidence.nativeToolOutcome?.failedCount > 0 && toolEvidence.nativeToolOutcome.hostCalls === 0'), 'antigravity must detect wedged zero-hostCalls MCP bridge')
  assert.match(AGY_SRC, /this\.verifiedMcpServers\.clear\(\)\r?\n\s+this\.retireAfterPrompt = true/, 'antigravity must clear cache & retire wedged worker')
})
