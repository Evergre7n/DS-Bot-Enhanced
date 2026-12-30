import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseQuotaResetAtMs } from '../src/host/turns.js'

const reference = new Date(2026, 11, 30, 9, 26, 19).getTime()
const parse = (hint, start = reference) => parseQuotaResetAtMs('Usage limit. Try again at ' + hint + '.', start)

test('Codex quota reset with an ordinal and year keeps the date across New Year', () => {
  assert.equal(parse('Jan 5th, 2027 6:04 PM'), new Date(2027, 0, 5, 18, 4, 45).getTime())
  assert.equal(parse('JAN 1st, 2027 12:00 AM'), new Date(2027, 0, 1, 0, 0, 45).getTime())
  assert.equal(parse('January 2nd, 2027 12:12 PM'), new Date(2027, 0, 2, 12, 12, 45).getTime())
  assert.equal(parse('jan 3rd, 2027 07:20'), new Date(2027, 0, 3, 7, 20, 45).getTime())
})

test('date is parsed without locale-dependent date strings or month rollover', () => {
  const now = new Date(2028, 1, 27, 1, 0).getTime()
  assert.equal(parse('Feb 29, 2028 08:03 AM', now), new Date(2028, 1, 29, 8, 3, 45).getTime())
  assert.equal(parse('Feb 29th, 2028 18:15', now), new Date(2028, 1, 29, 18, 15, 45).getTime())
  for (const bad of ['Feb 29th, 2027 6:04 PM', 'Dec 20th, 2026 6:04 PM', 'Jan 5th, 2027 26:04',
    'Jan 0th, 2027 6:04 PM', 'Jan 5th, 2027 6:72 PM', 'Jan 5th, 2027 00:04 PM',
    'Jan 5th, 2027 19:04 AM', 'Jan 5th, 2027 6:04 PM UTC', 'Jan 5th, 2027 6:04 PM+03:00',
    'Jan 5th, 2027 6:04:09', 'Jan 5th, 2027 6:04 PML', 'Jan 5th, 2027 6:04 PMX',
    'Jan 5th, 2027 6:04 PM tomorrow', 'Invalid 5th, 2027 6:04 PM']) {
    assert.equal(parse(bad), reference + 15 * 60_000, bad)
  }
})

test('current dated minute observes the existing minimum delay without adding a day', () => {
  assert.equal(parse('Dec 30th, 2026 9:26 AM'), reference + 60_000)
})

test('existing time-only, relative and missing quota hints preserve their policies', () => {
  assert.equal(parse('6:04 PM'), new Date(2026, 11, 30, 18, 4, 45).getTime())
  assert.equal(parse('1:04 AM'), new Date(2026, 11, 31, 1, 4, 45).getTime())
  assert.equal(parseQuotaResetAtMs('Try again in 2 days, 1 hour and 4 minutes.', reference), reference + (49 * 60 + 4) * 60_000 + 15_000)
  assert.equal(parseQuotaResetAtMs(undefined, reference), reference + 15 * 60_000)
})
