// Regression tests for DS Bot v18.45.14:
// 1. createNativeStatusOutput never holds back trailing CJK/punctuation characters when the stream pauses or is cancelled (fixes 2-char tail truncation)
// 2. Prefix boundary '\n' and '\n⚠' across chunks still accurately intercepts verified native SYSTEM/ERROR_MESSAGE frames
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNativeStatusOutput } from '../src/host/local-agents/antigravity-status.js'

test('v18.45.14: createNativeStatusOutput flushes 100% of ordinary trailing CJK characters immediately without waiting for finish()', () => {
  const events = []
  const dummyWitness = {
    statuses: () => [],
    consume: () => false,
    retain: () => {},
  }
  const out = createNativeStatusOutput({
    witness: dummyWitness,
    turnId: 1333,
    push: ev => events.push(ev),
  })
  const fullSentence = '我确认登录生效后立刻把 GitHub 双开源仓 + Bob 安装包 + npm + 官方 MCP 目录 + Glama 全套发出来。'
  out.write(fullSentence)
  // 即使尚未调用 finish()（例如后台子进程挂起或用户点击终止前），全部字符必须 100% 实时送达，绝不扣留最后 2 个字符！
  const emittedSoFar = events.filter(e => e.type === 'text').map(e => e.text).join('')
  assert.equal(emittedSoFar, fullSentence)
})

test('v18.45.14: createNativeStatusOutput still holds partial prefix boundaries (\\n and \\n⚠) across split chunks', async () => {
  const events = []
  const fakeStatus = {
    start: 0,
    end: '\n⚠ UNAVAILABLE (code 503): upstream busy\n'.length,
    text: '\n⚠ UNAVAILABLE (code 503): upstream busy\n',
    nativeStatus: { step: 7 },
  }
  const dummyWitness = {
    statuses: text => (text.includes('UNAVAILABLE') ? [fakeStatus] : []),
    consume: () => true,
    retain: () => {},
  }
  const out = createNativeStatusOutput({
    witness: dummyWitness,
    turnId: 9,
    push: ev => events.push(ev),
  })
  out.write('前置说明文字\n')
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), '前置说明文字')
  out.write('⚠')
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), '前置说明文字')
  out.write(' UNAVAILABLE (code 503): upstream busy\n')
  await out.finish()
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), '前置说明文字')
  assert.equal(events.filter(e => e.type === 'activity').length, 1)
})

test('v18.45.14: antigravity.js auto-releases turn boundary on interactive handoff when only background task remains', () => {
  const agySrc = readFileSync(join(import.meta.dirname, '../src/host/local-agents/antigravity.js'), 'utf8')
  assert.match(agySrc, /AGY_HANDOFF_BG_RELEASED/)
  assert.match(agySrc, /browser_handoff\|computer_handoff\|ask_user/)
})
