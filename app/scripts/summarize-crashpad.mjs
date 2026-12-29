// Usage: node app/scripts/summarize-crashpad.mjs [--year YYYY|YYYY-YYYY] debug.log [turn-times.txt]
// Only the explicitly supplied files are read. Do not include input lines or paths in errors.
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const WINDOW_MS = 500
const registration = /^\uFEFF?\[(?:(\d+):\d+:)?([^\]:]{1,32}):ERROR:(?:[^\]]*[\\/])?registration_protocol_win\.cc(?:\(\d+\)|:\d+)\]\s*TransactNamedPipe\b.*\(0x0*e9\)\s*$/iu

// Chromium 的本地时间不含年份。缺年时只借闰年校验月日，不能据此判断有歧义的跨日配对。
const TEMPLATE_YEAR = 2000

function sampleYears(year) {
  if (year === undefined) return [TEMPLATE_YEAR]
  const match = /^([1-9]\d{3})(?:-([1-9]\d{3}))?$/u.exec(year)
  if (!match || (match[2] && Number(match[2]) !== Number(match[1]) + 1)) {
    throw new Error('Invalid sample year')
  }
  return match[2] ? [Number(match[1]), Number(match[2])] : [Number(match[1])]
}

function milliseconds(text, [year, nextYear]) {
  const match = /^(\d\d)(\d\d)\/(\d\d)(\d\d)(\d\d)\.(\d{3})(?:\d{3})?$/u.exec(text)
  if (!match) return
  const [, month, day, hour, minute, second, ms] = match.map(Number)
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return
  // 显式跨年样本只收前一年的 12 月和后一年的 1 月，避免凭输入顺序推算年份。
  if (nextYear && month !== 12 && month !== 1) return
  const time = Date.UTC(nextYear && month === 1 ? nextYear : year, month - 1, day, hour, minute, second, ms)
  if (new Date(time).getUTCDate() === day) return time
}

const ascending = (a, b) => a - b

function needsYear(errors, turns) {
  // 分别检查平年和跨年时可能相邻的午夜。按闰年模板排序后，只需考虑午夜后的首个错误。
  const febEnd = Date.UTC(TEMPLATE_YEAR, 1, 29)
  const yearEnd = Date.UTC(TEMPLATE_YEAR + 1, 0, 1)
  for (const [end, start] of [[febEnd, Date.UTC(TEMPLATE_YEAR, 2, 1)], [yearEnd, Date.UTC(TEMPLATE_YEAR, 0, 1)]]) {
    const error = errors.find(time => time >= start)
    if (error !== undefined && turns.some(turn => turn < end && end - turn + (error - start) <= WINDOW_MS)) return true
  }
  return false
}

export async function summarizeCrashpad(log, starts, year) {
  const years = sampleYears(year)
  const times = new Set()
  const counts = { matchingLines: 0, linesWithPid: 0, invalidTimes: 0 }
  for await (const line of log) {
    const match = registration.exec(line)
    if (!match) continue
    counts.matchingLines++
    if (match[1]) counts.linesWithPid++
    const time = milliseconds(match[2], years)
    if (time === undefined) counts.invalidTimes++
    else times.add(time)
  }
  counts.distinctMilliseconds = times.size
  if (starts === undefined) return counts

  const turns = []
  for await (const line of starts) {
    if (!line.trim()) continue
    const time = milliseconds(line.trim(), years)
    if (time === undefined) throw new Error('Invalid turn timestamp')
    turns.push(time)
  }
  const errors = [...times].sort(ascending)
  if (year === undefined && needsYear(errors, turns)) throw new Error('Sample year required')
  const delays = []
  let next = 0
  for (const turn of turns.sort(ascending)) {
    while (next < errors.length && errors[next] < turn) next++
    if (next < errors.length && errors[next] - turn <= WINDOW_MS) delays.push(errors[next++] - turn)
  }
  delays.sort(ascending)
  const middle = Math.floor(delays.length / 2)
  return {
    ...counts, windowMs: WINDOW_MS, turns: turns.length, pairedTurns: delays.length,
    unpairedTurns: turns.length - delays.length, unpairedTimes: errors.length - delays.length,
    delayMs: delays.length === 0 ? null : {
      min: delays[0],
      median: delays.length % 2 ? delays[middle] : (delays[middle - 1] + delays[middle]) / 2,
      max: delays.at(-1),
    },
  }
}

// Open the second file only when its reader is ready to consume lines.
async function* lines(path) {
  const input = createReadStream(path, { encoding: 'utf8' })
  try {
    yield* createInterface({ input, crlfDelay: Infinity })
  } finally {
    input.destroy()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const hasYear = process.argv[2] === '--year'
  const year = hasYear ? process.argv[3] : undefined
  const [log, turns, extra] = process.argv.slice(hasYear ? 4 : 2)
  if (!log || extra !== undefined) {
    console.error('Usage: node app/scripts/summarize-crashpad.mjs [--year YYYY|YYYY-YYYY] debug.log [turn-times.txt]')
    process.exitCode = 1
  } else {
    try {
      const counts = await summarizeCrashpad(lines(log), turns === undefined ? undefined : lines(turns), year)
      console.log(JSON.stringify(counts, null, 2))
    } catch (error) {
      if (error.message === 'Invalid sample year' || error.message === 'Sample year required') {
        console.error('Specify --year YYYY for one calendar year or --year YYYY-YYYY for consecutive December and January.')
      } else if (error.message === 'Invalid turn timestamp') {
        console.error('Use one local MMDD/HHMMSS.mmm timestamp per line in the turn file.')
      } else {
        console.error('Could not read the supplied file. Check that it exists and is readable.')
      }
      process.exitCode = 1
    }
  }
}
