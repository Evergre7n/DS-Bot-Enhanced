// Regression test for DS Bot v18.45.13:
// Direct user-initiated turns (!isNonUserOwnTurn) MUST NEVER retract pre-tool foreground assistant replies into Background note (后台小结) when subsequent tools arrive.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promoteOwnTurnTexts, splitPreToolStepTexts } from '../src/client/text.js'

test('v18.45.13: direct user turn keeps pre-tool reply text in visibleTexts with zero bgTexts retraction across streaming and tool calls', () => {
  // 模拟 Agent1 21:11 真实场景：用户直接提问 -> 模型先输出一句过渡答复 -> 1 秒后调用工具 -> 最终输出结论
  const stepBlocksAtSecond0 = [
    { kind: 'text', text: '我核对一下现役发信与收信两端的实际邮箱配置，马上给你准确答复。' },
  ]
  const stepBlocksAtSecond1WithTools = [
    { kind: 'text', text: '我核对一下现役发信与收信两端的实际邮箱配置，马上给你准确答复。' },
    { kind: 'tool-call', name: 'mcp_dsbot_b6ec32e3_read_own_chat' },
    { kind: 'reasoning', text: '▸ Run python -c "import os"' },
  ]
  for (const blocks of [stepBlocksAtSecond0, stepBlocksAtSecond1WithTools]) {
    const fgTexts = blocks.filter(b => b.kind === 'text').map(b => b.text)
    const promoted = promoteOwnTurnTexts({
      rawTexts: fgTexts,
      isNonUserOwnTurn: false,
      ownBotChat: true,
      inputs: [{ source: { kind: 'user' } }],
      sessionId: 'agent1',
      running: true,
    })
    assert.deepEqual(promoted.visibleTexts, ['我核对一下现役发信与收信两端的实际邮箱配置，马上给你准确答复。'])
    assert.deepEqual(promoted.bgTexts, [])
  }

  // 同时确保 cells.js 源码严格限定仅在 isNonUserOwnTurn 时才调用 splitPreToolStepTexts
  const cellsSrc = readFileSync(join(import.meta.dirname, '../src/client/cells.js'), 'utf8')
  assert.match(cellsSrc, /ownBotChat && isNonUserOwnTurn\s*\?\s*splitPreToolStepTexts/)
  assert.match(cellsSrc, /!isNonUserOwnTurn\s*\?\s*\{\s*preToolBgTexts:\s*\[\],\s*tailTexts:\s*userForegroundStepTexts\s*\}/)

  // 后台非用户回合仍正常折叠
  const bgSplit = splitPreToolStepTexts(stepBlocksAtSecond1WithTools, { suppressNonUserPass: true })
  assert.equal(bgSplit.preToolBgTexts.length, 1)
  assert.deepEqual(bgSplit.tailTexts, [])
})
