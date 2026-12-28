import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { summarizeCrashpad } from '../scripts/summarize-crashpad.mjs'

const line = time => '[' + time + ':ERROR:registration_protocol_win.cc(136)] TransactNamedPipe: private text (0xE9)'

test('recognizes localized registration errors and separates malformed timestamps and unrelated pipes', async () => {
  const valid = line('0201/120000.042')
  const log = [
    valid, valid,
    '[1234:5678:0201/120000.042900:ERROR:crashpad\\util\\win\\registration_protocol_win.cc:140] TransactNamedPipe: 管道错误 (0x000000E9)',
    line('0230/120000.000'), line('0201/246000.000'),
    valid.replace('0xE9', '0xE90'), valid.replace('TransactNamedPipe', 'ReadFile'),
    valid.replace('registration_protocol_win', 'unrelated'),
    'Error: write EPIPE', '2026-02-01T12:00:00Z [host] ' + valid,
  ]
  assert.deepEqual(await summarizeCrashpad(log), {
    matchingLines: 5, linesWithPid: 1, invalidTimes: 2, distinctMilliseconds: 1,
  })
})

test('pairs sorted starts with the first unused millisecond in the inclusive 500 ms window', async () => {
  const log = [
    '0202/000002.501', '0202/000001.500', '0202/000000.020',
    '0202/000000.020', '0201/235958.000', '0202/000000.050',
  ].map(line)
  const turns = ['0202/000001.000', '0201/235959.990', '0202/000002.000', '0201/235959.990', '0201/235959.990']
  assert.deepEqual(await summarizeCrashpad(log, turns), {
    matchingLines: 6, linesWithPid: 0, invalidTimes: 0, distinctMilliseconds: 5,
    windowMs: 500, turns: 5, pairedTurns: 3, unpairedTurns: 2, unpairedTimes: 2,
    delayMs: { min: 30, median: 60, max: 500 },
  })
})

test('no match yields no delay estimate and two distinct matches give the midpoint', async () => {
  const starts = ['0201/120000.000', '0201/120001.000']
  const none = await summarizeCrashpad([], starts)
  assert.equal(none.pairedTurns, 0)
  assert.equal(none.unpairedTurns, 2)
  assert.equal(none.delayMs, null)
  const both = await summarizeCrashpad([line('0201/120000.000'), line('0201/120001.015')], starts)
  assert.deepEqual(both.delayMs, { min: 0, median: 7.5, max: 15 })
})

test('the CLI prints only aggregates and omits file names, timestamps and private text on errors', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'private-sample-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'private.log')
  const turns = join(dir, 'private.txt')
  const script = fileURLToPath(new URL('../scripts/summarize-crashpad.mjs', import.meta.url))
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10_000 })
    assert.doesNotMatch(result.stdout + result.stderr, /private|0201\/120000/u)
    return result
  }
  writeFileSync(log, '\uFEFF' + line('0201/120000.042') + '\r\n')
  writeFileSync(turns, '\uFEFF0201/120000.001\r\n')
  const good = run(log, turns)
  assert.equal(good.status, 0)
  assert.equal(JSON.parse(good.stdout).delayMs.median, 41)
  const missing = join(dir, 'private-missing')
  for (const args of [[missing], [log, missing], []]) {
    const failure = run(...args)
    assert.equal(failure.status, 1)
    assert.equal(failure.stdout, '')
    assert.ok(failure.stderr.length > 0)
  }
  writeFileSync(turns, 'private invalid timestamp\n')
  const bad = run(log, turns)
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /MMDD/u)
})
