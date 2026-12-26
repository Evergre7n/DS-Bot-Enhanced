// Regression tests for DS Bot Enhanced v18.45.50:
// When an upstream gateway returns a Cloudflare 5xx HTML page mid-stream, an ACP backend can abort with
// `ERR_INVALID_STATE: ... reader dead` (or Undici stream/socket errors / LOCAL_AGENT_EMPTY_RESPONSE).
// The upstream auto-continuation classifier must recognize those as transient recoverable failures while
// still refusing unrelated ERR_INVALID_STATE bugs or non-retryable auth/policy errors.
import assert from 'node:assert/strict'
import test from 'node:test'
import { isUpstreamRecoverableFailure } from '../src/host/turns.js'

test('v18.45.50: stream reader-dead and transport-abort errors enter upstream auto-continuation', () => {
  assert.equal(isUpstreamRecoverableFailure({ code: 'ERR_INVALID_STATE', message: 'ZCode turn failed: ERR_INVALID_STATE reader dead' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'ERR_INVALID_STATE', message: 'ReadableStream controller is already closed' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'ERR_STREAM_PREMATURE_CLOSE', message: 'Premature close' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_EMPTY_RESPONSE', message: 'Agent returned empty response' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'UND_ERR_BODY_TIMEOUT', message: 'Body Timeout Error' }), true)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_ERROR', message: 'Cloudflare 524 origin timeout' }), true)
})

test('v18.45.50: unrelated ERR_INVALID_STATE bugs and non-retryable failures stay non-recoverable', () => {
  assert.equal(isUpstreamRecoverableFailure({ code: 'ERR_INVALID_STATE', message: 'Cannot set property foo on frozen widget' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'ERR_INVALID_STATE', message: 'Authentication failed: invalid api key' }), false)
  assert.equal(isUpstreamRecoverableFailure({ code: 'LOCAL_AGENT_PERMISSION', message: 'reader dead' }), false)
})
