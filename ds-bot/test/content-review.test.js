import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contentReviewCode } from '../src/shared/content-review.js'
import { isMiniMaxTransientBusyError, isRetriableCursorTransportError,
  isRetriableMiniMaxTransportError, isRetriableZcodeTransportError } from '../src/host/local-agents/acp.js'
import { isRetriableAntigravityNetworkError } from '../src/host/local-agents/antigravity.js'
import { toLlmError } from '../src/host/local-agents/adapter.js'
import { assembleLlmStream, install } from '../src/host/models.js'
import { turnFailure } from '../src/host/turns.js'

const rpc = {
  code: -32603,
  message: 'model_request_failed: temporary network error (503)',
  data: { error: { code: 'ACP_CONTENT_REVIEW_BLOCKED', status: 403 } },
}

test('review codes survive ACP, Codex app-server and Direct provider wrappers', () => {
  const samples = [
    [rpc, 'ACP_CONTENT_REVIEW_BLOCKED'],
    [{ data: { additionalDetails: 'content filter blocked', codexErrorInfo: 'other' } }, 'CONTENT_POLICY'],
    [{ data: { code: 'content_policy_rejected' } }, 'content_policy_rejected'],
    [{ code: 'AUTH', status: 403, message: 'content_policy_violation' }, 'CONTENT_POLICY'],
    [{ type: 'ResponsibleAIPolicyViolation' }, 'ResponsibleAIPolicyViolation'],
  ]
  for (const [failure, code] of samples) {
    assert.equal(contentReviewCode(failure), code)
    assert.equal(turnFailure(failure).code, code)
    if (failure.data) assert.equal(toLlmError(failure).code, code)
  }
  assert.equal(turnFailure({ code: 'AUTH', status: 403, message: 'permission denied' }).code, 'AUTH')
  assert.equal(contentReviewCode({ message: 'I cannot help with this request' }), undefined)
})

test('MiniMax, ZCode, Cursor and both AGY accounts keep the first review outcome', () => {
  for (const canRetry of [isRetriableMiniMaxTransportError, isRetriableZcodeTransportError,
    isRetriableCursorTransportError, isRetriableAntigravityNetworkError]) {
    assert.equal(canRetry(rpc), false)
    assert.equal(canRetry({ message: 'ECONNRESET' }), true)
  }
  assert.equal(isMiniMaxTransientBusyError({ ...rpc, code: 'ACP_SESSION_BUSY' }), false)
  assert.equal(isMiniMaxTransientBusyError({ code: 'ACP_SESSION_BUSY' }), true)
})

test('DS Bot preempts the default retry waterfall for review-marked transport or overflow errors', async () => {
  let hook
  install({ state: {}, ctx: { on(type, callback, options) {
    if (type !== 'agent/request-error') return
    assert.equal(options.prepend, true)
    hook = callback
  } } })
  assert.equal(typeof hook, 'function')
  for (const code of ['TRANSPORT', 'SERVER', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'ACP_CONTENT_REVIEW_BLOCKED']) {
    const action = await hook({ failure: { code, message: 'content review blocked; upstream timeout' } },
      () => assert.fail('provider retry hook was invoked'))
    assert.deepEqual(action, { kind: 'stop' })
  }
})

test('auxiliary Direct/hosted stream does not retry thrown or returned review-marked failures', async () => {
  const failure = { code: 'TIMEOUT', message: '503 upstream timeout with content review blocked' }
  for (const thrown of [false, true]) {
    let requests = 0
    const llm = { async *stream() {
      requests++
      if (thrown) throw Object.assign(new Error(failure.message), { failure })
      yield { type: 'finish', reason: { kind: 'error', failure } }
    } }
    const result = assembleLlmStream({ get: name => name === 'llm' ? llm : undefined }, { provider: 'mock' })
    if (thrown) await assert.rejects(result, /content review blocked/)
    else assert.deepEqual((await result).finish.failure, failure)
    assert.equal(requests, 1)
  }
})
