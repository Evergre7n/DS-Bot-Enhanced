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

test('uses the stated calendar year for February boundaries and rejects impossible dates', async () => {
  const start = ['0228/235959.900']
  const march = [line('0301/000000.042')]
  const ordinary = await summarizeCrashpad(march, start, 2026)
  assert.deepEqual(ordinary.delayMs, { min: 142, median: 142, max: 142 })
  assert.equal((await summarizeCrashpad(march, start, 2024)).pairedTurns, 0)
  assert.equal((await summarizeCrashpad(march, ['0229/235959.900'], 2024)).delayMs.median, 142)
  assert.equal((await summarizeCrashpad([line('0229/000000.042')], start, 2000)).delayMs.median, 142)
  assert.equal((await summarizeCrashpad([line('0229/000000.042')], undefined, 2100)).invalidTimes, 1)
  await assert.rejects(summarizeCrashpad(march, ['0229/235959.900'], 2026), /Invalid turn timestamp/u)
})

test('only an explicit consecutive year range pairs December with the following January', async () => {
  const log = [line('0101/000000.042'), line('1231/235959.930'), line('0101/000000.042')]
  const starts = ['1231/235959.920', '1231/235959.900']
  const across = await summarizeCrashpad(log, starts, '2026-2027')
  assert.deepEqual(across.delayMs, { min: 30, median: 76, max: 122 })
  assert.equal(across.distinctMilliseconds, 2)
  assert.equal((await summarizeCrashpad(log, starts, 2026)).pairedTurns, 1)
  assert.equal((await summarizeCrashpad([line('0201/000000.042')], undefined, '2026-2027')).invalidTimes, 1)
  await assert.rejects(summarizeCrashpad(log, ['1130/235959.900'], '2026-2027'), /Invalid turn timestamp/u)
  for (const bad of ['2027-2026', '2026-2028', '2026-2026', '2026x', 0, '']) {
    await assert.rejects(summarizeCrashpad(log, starts, bad), /Invalid sample year/u)
  }
})

test('yearless samples refuse ambiguous windows but still count errors and pair ordinary dates', async () => {
  for (const [from, to] of [['0228', '0301'], ['1231', '0101']]) {
    const starts = [from + '/235959.900']
    const log = [line(to + '/000000.400')]
    await assert.rejects(summarizeCrashpad(log, starts), /Sample year required/u)
    assert.equal((await summarizeCrashpad(log)).distinctMilliseconds, 1)
    assert.equal((await summarizeCrashpad([line(to + '/000000.401')], starts)).pairedTurns, 0)
  }
  const leap = await summarizeCrashpad([line('0301/000000.042')], ['0229/235959.900'])
  assert.equal(leap.delayMs.median, 142)
})

test('the CLI prints only aggregates and omits file names, timestamps and private text on errors', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'private-sample-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'private.log')
  const turns = join(dir, 'private.txt')
  const script = fileURLToPath(new URL('../scripts/summarize-crashpad.mjs', import.meta.url))
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10_000 })
    assert.doesNotMatch(result.stdout + result.stderr, /private|0201\/120000|235959|000000\.042|2026/u)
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
  writeFileSync(log, line('0301/000000.042'))
  writeFileSync(turns, '0228/235959.900')
  for (const args of [[log, turns], ['--year', 'private', log, turns], ['--year']]) {
    const failure = run(...args)
    assert.equal(failure.status, 1)
    assert.equal(failure.stdout, '')
    assert.match(failure.stderr, /--year/u)
  }
  assert.equal(JSON.parse(run('--year', '2026', log, turns).stdout).delayMs.median, 142)
  writeFileSync(log, line('0101/000000.042'))
  writeFileSync(turns, '1231/235959.900')
  assert.equal(JSON.parse(run('--year', '2026-2027', log, turns).stdout).delayMs.median, 142)
})
