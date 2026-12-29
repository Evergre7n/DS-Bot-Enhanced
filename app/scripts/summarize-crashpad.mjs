// Usage: node app/scripts/summarize-crashpad.mjs debug.log [turn-times.txt]
// Only the explicitly supplied files are read. Do not include input lines or paths in errors.
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const WINDOW_MS = 500
const registration = /^\uFEFF?\[(?:(\d+):\d+:)?([^\]:]{1,32}):ERROR:(?:[^\]]*[\\/])?registration_protocol_win\.cc(?:\(\d+\)|:\d+)\]\s*TransactNamedPipe\b.*\(0x0*e9\)\s*$/iu

// Chromium's local timestamps omit the year. Compare a single sample in one
// calendar year, using a leap year and UTC arithmetic to avoid the reader's time zone.
function milliseconds(text) {
  const match = /^(\d\d)(\d\d)\/(\d\d)(\d\d)(\d\d)\.(\d{3})(?:\d{3})?$/u.exec(text)
  if (!match) return
  const [, month, day, hour, minute, second, ms] = match.map(Number)
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return
  const time = Date.UTC(2000, month - 1, day, hour, minute, second, ms)
  if (new Date(time).getUTCDate() === day) return time
}

const ascending = (a, b) => a - b

export async function summarizeCrashpad(log, starts) {
  const times = new Set()
  const counts = { matchingLines: 0, linesWithPid: 0, invalidTimes: 0 }
  for await (const line of log) {
    const match = registration.exec(line)
    if (!match) continue
    counts.matchingLines++
    if (match[1]) counts.linesWithPid++
    const time = milliseconds(match[2])
    if (time === undefined) counts.invalidTimes++
    else times.add(time)
  }
  counts.distinctMilliseconds = times.size
  if (starts === undefined) return counts

  const turns = []
  for await (const line of starts) {
    if (!line.trim()) continue
    const time = milliseconds(line.trim())
    if (time === undefined) throw new Error('Invalid turn timestamp')
    turns.push(time)
  }
  const errors = [...times].sort(ascending)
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
  const [log, turns, extra] = process.argv.slice(2)
  if (!log || extra !== undefined) {
    console.error('Usage: node app/scripts/summarize-crashpad.mjs debug.log [turn-times.txt]')
    process.exitCode = 1
  } else {
    try {
      const counts = await summarizeCrashpad(lines(log), turns === undefined ? undefined : lines(turns))
      console.log(JSON.stringify(counts, null, 2))
    } catch (error) {
      console.error(error.message === 'Invalid turn timestamp'
        ? 'Use one local MMDD/HHMMSS.mmm timestamp per line in the turn file.'
        : 'Could not read the supplied file. Check that it exists and is readable.')
      process.exitCode = 1
    }
  }
}
