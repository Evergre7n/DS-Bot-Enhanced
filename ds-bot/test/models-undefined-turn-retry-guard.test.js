import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/models.js'

// 回归守卫：当 agent/request-error 携带 turn === undefined && step === undefined 时，
// 旧式 `rl?.turn !== turn || rl?.step !== step` 在 rl === undefined 下因 undefined !== undefined 为 false
// 会跳过初始化，紧接着读取 rl.count / tr.count / retries.count 抛出 TypeError 崩溃。
function setupModels() {
  const listeners = new Map()
  const warnings = []
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    get() { return undefined },
    effect() {},
  }
  const rt = {
    ctx,
    config: {},
    state: { bots: {}, rooms: {}, prefs: {} },
    isBotSession: () => true,
    warn: (...args) => warnings.push(args.join(' ')),
  }
  install(rt)
  const handler = listeners.get('agent/request-error')?.[0]
  assert.equal(typeof handler, 'function', 'agent/request-error listener must be registered')
  return { handler, warnings }
}

test('models.js agent/request-error does not crash with TypeError when turn/step are undefined (429 / timeout / MALFORMED_RESPONSE)', async () => {
  const { handler } = setupModels()
  const agent = { id: 'session-bot-undef' }

  // 1. 429 瞬时限流（信号立刻中止，确保无需真正等待 5s 退避，但必须先安全初始化 rl 且不抛 TypeError）
  const ac429 = new AbortController()
  const p429 = handler(
    { agent, turn: undefined, step: undefined, signal: ac429.signal, provider: 'test', model: 'm', failure: { status: 429, code: 'RATE_LIMIT', message: 'Too Many Requests' } },
    async () => { setTimeout(() => ac429.abort(), 15); return undefined },
  )
  await assert.doesNotReject(p429)

  // 2. 上游超时（同样在初始化 tr 后立即中止退避等待，验证零 TypeError）
  const acTimeout = new AbortController()
  const pTimeout = handler(
    { agent, turn: undefined, step: undefined, signal: acTimeout.signal, provider: 'test', model: 'm', failure: { status: 502, code: 'PI_AI_ERROR', message: 'Bad Gateway' } },
    async () => { setTimeout(() => acTimeout.abort(), 15); return undefined },
  )
  await assert.doesNotReject(pTimeout)

  // 3. MALFORMED_RESPONSE（250ms 退避，真实返回 { kind: 'retry' }）
  const resMalformed = await handler(
    {
      agent,
      turn: undefined,
      step: undefined,
      signal: new AbortController().signal,
      provider: 'test',
      model: 'm',
      retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['MALFORMED_RESPONSE'] },
      failure: { code: 'MALFORMED_RESPONSE', message: 'truncated json' },
    },
    async () => undefined,
  )
  assert.deepEqual(resMalformed, { kind: 'retry' })
})
