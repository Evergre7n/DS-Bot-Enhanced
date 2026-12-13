import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const root = new URL('../src/host/', import.meta.url)
const source = name => readFileSync(new URL(name, root), 'utf8')

function excerpt(name, begin, end) {
  const code = source(name)
  const start = code.indexOf(begin)
  const stop = code.indexOf(end, start)
  assert.ok(start >= 0 && stop > start)
  return code.slice(start, stop)
}

const pageCode = excerpt('parts.js', '  function tryReadColdV4Page(', '  async function partPage(')
const iterateCode = excerpt('chat-index.js', '  async function* eventsBackwards(', '  function openIndex(')

function harness(frames) {
  const observations = { activate: 0, page: 0, open: 0, close: 0 }
  const warm = new Map()
  const indexes = new Map()
  const ctx = {
    get: kind => kind === 'agents' ? warm : new Map(),
    sessionController: {
      page: async () => {
        observations.page += 1
        return { cursor: 19, records: [], hasMore: false }
      },
    },
  }
  const rt = {
    resolveAgent: async () => {
      observations.activate += 1
      return { session: { seq: 20 } }
    },
  }
  const scope = {
    ctx, rt, EARLIER_PAGE: 20, HISTORY_PAGE: 2, HISTORY_PAGES_MAX: 5,
    resolveV4ZstdPath: () => 'synthetic.zstd',
    getColdV4Index: sessionId => {
      if (indexes.get(sessionId)?.length !== frames.length) {
        indexes.set(sessionId, { starts: frames, length: frames.length, frameCache: new Map() })
      }
      return indexes.get(sessionId)
    },
    openSync: () => { observations.open += 1; return 5 },
    closeSync: () => { observations.close += 1 },
    decodeColdV4Frame: (_fd, index, frame, cache = index.frameCache) => {
      cache.set(frame, frames[frame])
      return frames[frame]
    },
  }
  rt.readSessionPageFast = runInNewContext(pageCode + '\nreadSessionPageFast', scope)
  const readColdPage = runInNewContext(pageCode + '\ntryReadColdV4Page', scope)
  const iter = runInNewContext(iterateCode + '\neventsBackwards', scope)
  return { observations, rt, iter, warm, indexes, readColdPage }
}

const event = (seq, type = 'user/message', sourceEventSeqs) => ({ seq, type, sourceEventSeqs })
const sequences = page => Array.from(page.records, record => record.event.seq)
const consume = async iterable => {
  const result = []
  for await (const ev of iterable) result.push(ev.seq)
  return result
}

test('paging a long cold history never resolves an Agent or falls back to a native full read', async () => {
  const frames = [null, [event(0), event(1), event(2)], [event(3), event(4), event(5)]]
  const harnessed = harness(frames)
  const read = {}
  assert.deepEqual(await consume(harnessed.iter('cold', undefined, 5, read)), [5, 4, 3, 2, 1, 0])
  assert.equal(harnessed.observations.activate, 0)
  assert.equal(harnessed.observations.page, 0)
  assert.equal(harnessed.observations.open, harnessed.observations.close)
  assert.deepEqual(read, { complete: true, capped: false })
})

test('cold pages use an exact inclusive cursor even if frames are appended between pages', async () => {
  const frames = [null, [event(0), event(1), event(2, 'tool/call')], [event(3, 'assistant/message', [2]), event(4)]]
  const { rt, observations } = harness(frames)
  const first = await rt.readSessionPageFast('cold', { maxMessages: 2 })
  assert.equal(first.cursor, 4)
  assert.equal(first.hasMore, true)
  assert.deepEqual(sequences(first), [2, 3, 4])
  frames.push([event(5), event(6)])
  const next = await rt.readSessionPageFast('cold', { throughSeq: first.cursor, beforeSeq: 2, maxMessages: 2 })
  assert.equal(next.cursor, 4)
  assert.equal(next.hasMore, false)
  assert.deepEqual(sequences(next), [0, 1])
  const capped = await rt.readSessionPageFast('cold', { throughSeq: first.cursor, maxMessages: 2 })
  assert.deepEqual(sequences(capped), [2, 3, 4])
  assert.equal(observations.page, 0)
  assert.equal(observations.open, observations.close)
})

test('legacy first pages without cursor pin to the last event and never activate the session', async () => {
  const { rt, iter, observations } = harness([null])
  const requests = []
  rt.readSessionPageFast = async (_id, request) => {
    requests.push(request)
    return request.beforeSeq === undefined
      ? { records: [event(3), event(4)].map(ev => ({ event: ev })), hasMore: true }
      : { records: [event(0), event(1), event(2)].map(ev => ({ event: ev })), hasMore: false }
  }
  assert.deepEqual(await consume(iter('cold')), [4, 3, 2, 1, 0])
  assert.equal(requests[1].throughSeq, 4)
  assert.equal(requests[1].beforeSeq, 3)
  assert.equal(observations.activate, 0)
})

test('empty cold histories complete without opening an Agent and invalid cut and warm reads keep the native fallback', async () => {
  const empty = harness([null])
  const read = {}
  assert.deepEqual(await consume(empty.iter('cold', undefined, 5, read)), [])
  assert.equal(read.complete, true)
  assert.equal(empty.observations.activate, 0)
  const nonempty = harness([null, [event(0), event(1)]])
  await nonempty.rt.readSessionPageFast('cold', { throughSeq: 5 })
  assert.equal(nonempty.observations.page, 1)
  nonempty.warm.set('cold', { session: { seq: 2 } })
  await nonempty.rt.readSessionPageFast('cold', { throughSeq: 1 })
  assert.equal(nonempty.observations.page, 2)
  await assert.rejects(nonempty.rt.readSessionPageFast('cold', {}, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(nonempty.observations.page, 2)
})

test('invalid empty legacy pages fail without activating an Agent or certifying completeness', async () => {
  const { rt, iter, observations } = harness([null])
  rt.readSessionPageFast = async () => ({ records: [], hasMore: true })
  const read = {}
  await assert.rejects(consume(iter('cold', undefined, 5, read)), /no valid cursor/)
  assert.equal(read.complete, false)
  assert.equal(observations.activate, 0)
})

test('a sweep of 50 cold histories leaves no Agent or decoded frame retained', async () => {
  const frames = [null, [event(0), event(1), event(2)], [event(3), event(4), event(5)]]
  const { iter, observations, indexes } = harness(frames)
  let events = 0
  for (let part = 0; part < 50; part += 1) {
    events += (await consume(iter(`cold-${part}`))).length
  }
  assert.equal(observations.activate, 0)
  assert.equal(observations.page, 0)
  assert.equal(events, 300)
  assert.equal([...indexes.values()].reduce((size, index) => size + index.frameCache.size, 0), 0)
})

test('existing direct cold history callers can use the original three-argument form', () => {
  const { readColdPage } = harness([null, [event(0), event(1)], [event(2), event(3)]])
  const page = readColdPage('cold', undefined, 1_000_000)
  assert.deepEqual(sequences(page), [0, 1, 2, 3])
  assert.equal(page.hasMore, false)
})
