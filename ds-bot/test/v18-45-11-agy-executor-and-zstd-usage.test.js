// Regression tests for DS Bot v18.45.11:
// 1. >4MB transcript_full.jsonl tail-window witness + `agent executor error` interception after completed tool steps
// 2. Corrupt cold `.v4.jsonl.zstd` usage recovery when DSH throws SessionFormatError on empty tool call id
// 3. Client folding of historical raw `⚠ agent executor error: ...` bubble into step activity notes
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { beginNativeStatusWitness, createAntigravityPromptOutput } from '../src/host/local-agents/antigravity-status.js'
import { tryRecoverCorruptZstdSessionUsage, foldCalls } from '../src/host/usage.js'
import { promoteOwnTurnTexts } from '../src/client/text.js'

test('v18.45.11: >4MB transcript_full.jsonl witness stays active and intercepts post-tool agent executor error without leaking to chat text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-agy-4mb-'))
  try {
    const sid = '661b35c4-d8df-4a5f-af3b-9bb0bf16fa91'
    const logDir = join(root, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const tf = join(logDir, 'transcript_full.jsonl')

    // Build > 4.6 MB baseline history (steps 0..99)
    const pad = 'x'.repeat(48_000)
    const baseLines = []
    for (let i = 0; i < 100; i++) {
      baseLines.push(JSON.stringify({
        step_index: i,
        source: i % 2 === 0 ? 'USER_EXPLICIT' : 'MODEL',
        type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        content: pad,
      }))
    }
    writeFileSync(tf, baseLines.join('\n') + '\n', 'utf8')

    const userPrompt = 'Which viewport sizes remain untested?'
    const witness = beginNativeStatusWitness({
      nativeSessionId: sid,
      turnId: 1236,
      blocks: [{ type: 'text', text: userPrompt }],
      freshSession: false,
      args: ['--gemini-dir', root],
      env: {},
    })
    assert.ok(witness, 'witness must NOT be undefined on >4MB transcript_full.jsonl!')

    // Append new turn: USER_INPUT -> tool step DONE -> 5x PLANNER_RESPONSE ERROR
    const nowIso = new Date().toISOString()
    const turnLines = [
      JSON.stringify({ step_index: 100, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: `<USER_REQUEST>\n${userPrompt}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: 101, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '', tool_calls: [{ name: 'message_bot', args: '{}' }] }),
      JSON.stringify({ step_index: 102, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'Delivered to peer.' }),
      JSON.stringify({ step_index: 103, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', created_at: nowIso, content: '', error: 'response stopped due to an unspecified provider reason' }),
      JSON.stringify({ step_index: 104, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', created_at: nowIso, content: '', error: 'response stopped due to an unspecified provider reason' }),
    ]
    writeFileSync(tf, baseLines.concat(turnLines).join('\n') + '\n', 'utf8')

    const events = []
    const out = createAntigravityPromptOutput({
      witness,
      turnId: 1236,
      effort: 'xhigh',
      push: ev => events.push(ev),
    })

    // Simulate tool boundary flush followed by CLI executor error chunk + end_turn
    out.flush({ keepWitness: true })
    const rawErrChunk = '\n⚠ agent executor error: generating and executing: A response attempt was discarded due to an unspecified provider stop reason\nOutput retries exhausted after 4 attempts\n'
    out.write(rawErrChunk)
    const err = await out.finish({ stopReason: 'end_turn', noTools: false, completedReads: [] })

    assert.ok(err, 'finish() must return an Error rather than flushing executor error as assistant text')
    assert.equal(err.code, 'LOCAL_AGENT_ERROR')
    assert.equal(err.executorError, true)
    assert.equal(err.executorRecoveryEligible, true)
    assert.equal(events.filter(e => e.type === 'text' && e.text.includes('agent executor error')).length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v18.45.11: tryRecoverCorruptZstdSessionUsage recovers token usage past empty tool call id records', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-zstd-usage-'))
  try {
    const zstPath = join(root, 'session.v4.jsonl.zstd')
    const rows = [
      { seq: 1, type: 'request/context', data: { provider: 'custom-gw', model: 'claude-haiku' } },
      { seq: 2, type: 'tool/call', data: { turn: 1, step: 1, callId: '', name: '', arguments: '{}' } },
      { seq: 3, type: 'assistant/message', time: 1796150676000, data: { turn: 1, step: 2, usage: { inputTokens: 1200, cacheReadTokens: 400, outputTokens: 85 } } },
    ]
    writeFileSync(zstPath, zstdCompressSync(Buffer.from(rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')))

    const rec = tryRecoverCorruptZstdSessionUsage(zstPath, -1)
    assert.ok(rec)
    assert.equal(rec.maxSeq, 3)
    const folded = foldCalls(rec.slimEvents)
    assert.equal(folded.rows.length, 1)
    assert.equal(folded.rows[0].input, 1200)
    assert.equal(folded.rows[0].cacheRead, 400)
    assert.equal(folded.rows[0].output, 85)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v18.45.11: promoteOwnTurnTexts folds historical raw agent executor error bubble into bgTexts on foreground ownBotChat turns', () => {
  const raw = '\n⚠ agent executor error: generating and executing: A response attempt was discarded due to an unspecified provider stop reason\nOutput retries exhausted after 4 attempts\n'
  const res = promoteOwnTurnTexts({
    rawTexts: [raw],
    isNonUserOwnTurn: false,
    ownBotChat: true,
    inputs: [],
    sessionId: 'sess-leadbot',
    turnHasUserReport: false,
    running: false,
  })
  assert.deepEqual(res.visibleTexts, [])
  assert.equal(res.bgTexts.length, 1)
})
