import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

test('mail connector Google OAuth enforces userinfo identity verification fail-closed (#4916)', () => {
  const src = readFileSync(new URL('../src/host/connectors/mail/index.js', import.meta.url), 'utf8')
  assert.ok(!src.includes('pending.address || await googleEmail'), 'must not trust unverified pending.address over userinfo')
  assert.ok(src.includes('const email = await googleEmail(tokens.access_token)'))
  assert.ok(src.includes('if (!response.ok)'))
  assert.ok(src.includes('body.email_verified === false || body.verified_email === false'))
})
