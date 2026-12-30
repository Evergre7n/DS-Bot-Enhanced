// 仅为隔离存储和通信提供测试数据，执行 Enhanced 的真实恢复与落盘回读方法。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { promptReceipts } from '../src/host/channel.js'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

const source = name => readFileSync(new URL('../../optional-dsh-runtime-patches/' + name, import.meta.url), 'utf8')
const client = source('patched-conversation/client.js')
function inside(s, from, until) {
  const start = s.indexOf(from), end = s.indexOf(until, start)
  assert.ok(start >= 0 && end > start, from)
  return s.slice(start, end)
}
function defer() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const tick = () => new Promise(done => setImmediate(done))
async function settle() { for (let i = 0; i < 6; i++) await tick() }
const sid = 'chat-A'
const key = 'test-id-A'
const motion = (id = key, text = 'original', extras = {}) => ({
  version: 2, id: sid + ':' + id, requestId: id, sessionId: sid, text, draft: { text, references: [] },
  mode: 'queue', content: [{ type: 'text', text }], peerReplyIntent: null, attachments: [], attachmentIds: [],
  draftToken: 'same-draft', state: 'pending', attempts: 1, at: 42, ...extras,
})
const claim = (id = key, seq = 11) => ({
  seq, type: 'user/message', data: { id: 'm-' + id, source: { kind: 'user', rpcId: id }, content: [{ type: 'text', text: 'never echo' }] },
})
function response(events, durable = 11) {
  const matches = events.flatMap(e => {
    const messages = e.type === 'user/message' ? [e.data] : e.data.inserted
    return messages.filter(q => q.source?.kind === 'user').map(q => ({ requestId:q.source.rpcId, type:e.type, seq:e.seq }))
  })
  return { ok:true, value:{ sessionId:sid, matches, throughSeq:durable } }
}
function desk({ entries = [motion()], readLocal, text = 'original', onEvents, stored } = {}) {
  const started = defer(), wait = defer()
  const notices = [], attempts = [], edits = [], messages = [], removes = [], calls = []
  let savedToken = 'same-draft'
  const world = {
    async fetch(route, options) {
      assert.equal(route, 'api/bot')
      assert.equal(options.mode, 'same-origin')
      assert.equal(options.redirect, 'error')
      const { endpoint, payload } = JSON.parse(options.body)
      assert.equal(endpoint, 'prompt-receipts')
      calls.push(payload)
      started.resolve()
      const result = await (onEvents ? onEvents(payload) : wait.promise)
      return { ok:true, json:async () => result }
    },
    indexedDB: {}, Blob, File, AbortController, setTimeout, clearTimeout, queueMicrotask, nextPaint: tick,
    nativeDraftMark: () => ({ token: savedToken }),
    nativeDraftMarkSave: () => ({ token: savedToken = 'edited' }),
    nativeSendList: async () => structuredClone(entries), nativeSendPut: async row => { edits.push(structuredClone(row)) },
    nativeSendDelete: async id => { removes.push(id) }, readConversationDraft: () => ({ text: shell.snapshot.draft, references: [] }),
    composerDraftUpdate: async (_, apply) => { const result = apply(stored); if (result !== undefined) stored = result },
    randomUUID: () => 'unique-new-id', frozen: phase => ['sending','submitting','adjudicating'].includes(phase),
    composerDraftGet: async () => stored,
  }
  const controller = runInNewContext(
    inside(client, 'function composerDraftAudience(', '/** Scope-addressed conversation service') +
    '\nnew (class {\n' + inside(client, 'async pruneAcceptedComposerDraft(', 'persistComposerDraft(session, shell, previousRevision,') +
    inside(client, 'restoreNativeSend(session, shell) {', 'async runPromptWithTimeout(') +
    inside(client, 'async sendNativeIntent(', 'async sendSession(') + '\n})()', world)
  const session = {
    sessionId: sid, peerReplyIntentRevision: 0, getSnapshot: () => ({}),
    setPeerReplyIntent(intent) { this.peerReplyIntent = intent; this.peerReplyIntentRevision++ },
    beginSubmission: () => ({ abandon() {} }),
  }
  Object.assign(controller, {
    activeComposerShells: new Map(), nativeSendDrafts: new Map(), nativeBadSends: new Map(),
    nativeDraftFingerprints: new Map(), nativeRestorePromises: new Map(), unsavedComposerDrafts: new Map(),
    nativeRestoring: new Set(), fileUploads: { getSnapshot: () => ({}) },
    readComposerDraft: readLocal ?? (async () => ({ draft: stored })),
    resolveDraftAttachments: () => [], captureSubmittedAttachments: () => [],
    runPromptWithTimeout: async (_s, data, mode, signal, id, options) => {
      attempts.push({ id, data, mode, options })
      return { ok: true }
    },
    restoreDraftAttachments(_sid, editor, parts) {
      if (parts.length) editor.snapshot.attachmentIds = parts.map(a => a.id)
    },
    releaseDraftAttachments() {},
    persistComposerDraft() {},
  })
  const shell = {
    snapshot: { draft: text, draftRev: 0, phase: 'plain', attachmentIds: [] },
    notify(kind, value) { notices.push([kind, value]) },
    setDraft(draft) {
      this.snapshot.draft = typeof draft === 'string' ? draft : draft.text
      this.snapshot.draftRev++
      this.publish()
    },
    pruneAttachments(ids) { this.snapshot.attachmentIds = ids; this.publish() },
    publish() {
      messages.push(Boolean(this.nativeRestorePending))
      if (!this.nativeRestorePending) controller.nativeDraftEdited(sid, this.snapshot.draft, this.snapshot.attachmentIds)
    },
  }
  const local = controller.restoreNativeSend(session, shell)
  return { controller, session, shell, edits, notices, attempts, calls, removes, started, wait, local,
    send: () => controller.sendNativeIntent(session, shell.snapshot.draft, shell.snapshot.attachmentIds, 'queue', undefined, () => {}) }
}

test('a cold chat can edit and send the original intent while receipt lookup is still pending', async () => {
  const p = desk()
  await p.started.promise
  await settle()
  try {
    assert.equal(p.shell.nativeRestorePending, false)
    assert.equal(p.controller.nativeRestorePromises.size, 0)
    assert.equal(p.attempts.length, 0)
    assert.equal(p.shell.snapshot.draft, 'original')
    assert.equal((await p.send()).kind, 'success')
    assert.deepEqual(p.attempts.map(a => a.id), [key])
    assert.equal(p.edits.at(-1).attempts, 2)
  } finally { p.wait.resolve(response([])); await p.local }
})
test('typing new text while the old receipt is slow keeps the edit and does not reuse the old request', async () => {
  const p = desk()
  await p.started.promise
  await settle()
  p.shell.setDraft('a new message')
  p.wait.resolve(response([claim()]))
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'a new message')
  assert.equal(p.attempts.length, 0)
  assert.equal((await p.send()).kind, 'success')
  assert.deepEqual(p.attempts.map(a => a.id), ['unique-new-id'])
})
test('a late durable receipt clears only the unchanged original after local restoration', async () => {
  const p = desk()
  await p.started.promise
  await settle()
  p.wait.resolve(response([claim()]))
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, '')
  assert.equal(p.controller.nativeSendDrafts.has(sid), false)
  assert.deepEqual(p.removes, [sid + ':' + key])
  assert.equal(p.attempts.length, 0)
})
test('switching chat during receipt lookup leaves the replacement editor alone', async () => {
  const p = desk()
  await p.started.promise
  await settle()
  const replacement = { snapshot: { draft: 'new' } }
  p.controller.activeComposerShells.set(sid, replacement)
  p.wait.resolve(response([claim()]))
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.equal(replacement.snapshot.draft, 'new')
  assert.equal(p.removes.length, 0)
})
for (const [name, result] of [
  ['missing durable watermark', response([claim()], 10)],
  ['other request', response([claim('test-id-B')])],
  ['peer message', response([{ ...claim(), data: { source: { kind: 'peer', rpcId: key } } }])],
  ['queued but not yet claimed', response([{ type: 'agent/inbox/spliced', seq: 11, data: { inserted: [claim().data] } }])],
  ['lookup rejected', { ok: false }],
]) test(name + ' cannot clear the pending draft or trigger a send', async () => {
  const p = desk({ onEvents: () => Promise.resolve(result) })
  await p.local
  await settle()
  assert.equal(p.shell.nativeRestorePending, false)
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.equal(p.controller.nativeSendDrafts.get(sid)?.requestId, key)
  assert.equal(p.attempts.length, 0)
  assert.equal(p.removes.length, 0)
})
test('a slow receipt does not change the selected audience or send an old request to new recipients', async () => {
  const p = desk()
  await p.started.promise
  await settle()
  p.session.setPeerReplyIntent({ version: 1, replyTo: 'user', recipients: ['changed'] })
  p.wait.resolve(response([claim()]))
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.deepEqual(p.session.peerReplyIntent.recipients, ['changed'])
  await assert.rejects(p.send(), /收件范围/)
  assert.equal(p.attempts.length, 0)
})
test('a fresh chat never starts a remote history read or a model call', async () => {
  const p = desk({ entries: [], text: '' })
  await p.local
  assert.equal(p.shell.nativeRestorePending, false)
  assert.equal(p.attempts.length + p.calls.length, 0)
})

function journal(events, { stored = events, moved = false, paused = false, header = { id: sid, delegationDepth: 0 },
  flushOK = true, origin, disconnected = false, active = true, released = () => {} } = {}) {
  const counts = { reads: 0, closes: 0, flushes: 0, pages: 0, requests: 0 }
  let live = paused ? undefined : {}
  const ctx = {
    sessions: { get: () => live, flush: async () => { counts.flushes++; return flushOK } },
    get(name) {
      if (name === 'sessionQuery') return { observeSession(id, opts) {
        assert.equal(id, sid)
        assert.equal(opts.projectionMode, 'none')
        return { header: origin ? { id, origin } : { id }, source: paused ? 'cold' : 'live', events,
          cursor: events.at(-1)?.seq ?? -1, [Symbol.dispose]: released }
      } }
      assert.equal(name, 'sessionPersistence')
      return { open: async (id, access) => {
        assert.equal(id, sid)
        assert.equal(access, 'read')
        return { header,
          async read(start, n) {
            counts.reads++
            if (moved) live = {}
            return { events: stored.slice(start, start + n) }
          },
          async close() { counts.closes++ },
        }
      } }
    },
    sessionController: { events() { counts.pages++; throw Error('Unexpected history page') } },
  }
  const rt = { ctx, chatOwners:new Map(active ? [[sid,'seat']] : []), roomOwners:new Map(), pastOwners:new Map(), groupOwners:new Map() }
  const ask = async (args = {}, signal) => {
    counts.requests++
    return promptReceipts(rt, { sessionId: sid, requestIds: [key], ...args }, signal, !disconnected)
  }
  return { counts, ask, reply: async q => ({ ok: true, value: await ask(q) }) }
}
test('one compact receipt for a late match in a long chat, no history payload', async () => {
  const events = Array.from({ length: 43492 }, (_, seq) => claim('other-' + seq, seq))
  events[3] = claim(key, 3)
  const j = journal(events)
  const p = desk({ onEvents: j.reply })
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, '')
  assert.deepEqual(j.counts, { requests: 1, reads: 1, flushes: 1, closes: 1, pages: 0 })
  const res = await j.ask()
  assert.ok(JSON.stringify(res).length < 300)
  assert.equal(JSON.stringify(res).includes('never echo'), false)
  assert.equal(res.matches[0].seq, 3)
  assert.deepEqual(Object.keys(res).sort(), ['matches','sessionId','throughSeq'])
})
test('an interrupted send absent from a long chat needs no extra journal replay', async () => {
  const events = Array.from({ length: 43492 }, (_, seq) => claim('other-' + seq, seq))
  const j = journal(events)
  const p = desk({ onEvents: j.reply })
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.equal(p.controller.nativeSendDrafts.get(sid).requestId, key)
  assert.deepEqual(j.counts, { requests: 1, reads: 0, flushes: 0, closes: 0, pages: 0 })
})
test('client groups requests, including older receipts, and never sends to discover delivery', async () => {
  const entries = [motion()]
  for (let n = 1; n < 130; n++) entries.push(motion('id-' + n, '', { draftToken: 'stale-' + n }))
  const j = journal([claim('id-101', 0), claim('id-1', 1)])
  const p = desk({ entries, onEvents: j.reply })
  await p.local
  await settle()
  assert.deepEqual(p.calls.map(q => q.requestIds.length), [64, 64, 2])
  assert.equal(p.controller.nativeSendDrafts.get(sid).requestId, key)
  assert.deepEqual(p.removes.sort(), ['chat-A:id-1','chat-A:id-101'])
  assert.equal(p.attempts.length, 0)
})
test('only authenticated user requests for registered sessions can ask for bounded receipt metadata', async () => {
  const j = journal([claim(key, 0)])
  for (const patch of [
    { requestIds: [] }, { requestIds: [''] }, { requestIds: [44] },
    { requestIds: ['x'.repeat(257)] }, { requestIds: Array(65).fill(key) },
    { requestIds: null }, { sessionId: 'other' }, { sessionId: null },
  ]) await assert.rejects(j.ask(patch), { code: 'bot/refused' })
  for (const settings of [{ origin:'subagent' }, { disconnected:true }, { active:false }]) {
    await assert.rejects(journal([claim(key, 0)], settings).ask(), { code:'bot/refused' })
  }
  assert.equal(j.counts.reads, 0)
})
test('replaced sessions, failed flushes, changed headers and stale memory are not receipts', async () => {
  for (const options of [{ moved: true }, { flushOK: false }, { header:'other' }, { stored: [] }, { stored: [claim('different',0)] }]) {
    const j = journal([claim(key, 0)], options)
    await assert.rejects(j.ask(), { code: 'bot/refused' })
    assert.equal(j.counts.reads, j.counts.closes)
  }
})
test('the returned claim binds the exact session, request, event kind and durable position', async () => {
  for (const patch of [{ requestId: 'wrong' }, { type: 'assistant/message' }, { seq: 12 }, { seq: -1 }, { seq: null }, { sessionId:'other' }]) {
    const p = desk({ onEvents: async () => ({ ok:true, value:{
      throughSeq:11, sessionId: patch.sessionId ?? sid, matches:[{ requestId:key, seq:11, type:'user/message', ...patch }],
    } }) })
    await p.local
    await settle()
    assert.equal(p.shell.snapshot.draft, 'original')
    assert.equal(p.removes.length, 0)
  }
})
test('a durable queued acknowledgement only retires a previously accepted intent', async () => {
  for (const state of ['pending', 'accepted']) {
    const j = journal([{ type:'agent/inbox/spliced', seq:0, data:{ inserted:[claim().data] } }], { paused:true })
    const p = desk({ entries:[motion(key,'original',{ state })], onEvents: j.reply })
    await p.local
    await settle()
    assert.equal(j.counts.flushes, 0)
    assert.equal(p.shell.snapshot.draft, state === 'pending' ? 'original' : '')
    assert.equal(p.attempts.length, 0)
  }
})

test('a late acknowledgement does not clear a draft while a second send is in progress', async () => {
  const p = desk()
  await p.started.promise
  p.shell.snapshot.phase = 'sending'
  p.wait.resolve(response([claim()]))
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.equal(p.controller.nativeSendDrafts.get(sid)?.requestId, key)
  assert.equal(p.removes.length, 0)
})
test('attachment changes invalidate old receipts, even without typing', async () => {
  const p = desk()
  await p.started.promise
  p.shell.snapshot.attachmentIds = ['new-file']
  p.shell.publish()
  p.wait.resolve(response([claim()]))
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.deepEqual(p.shell.snapshot.attachmentIds, ['new-file'])
  assert.equal(p.attempts.length, 0)
})
test('unresolved request with files restores the same ids; late claim keeps unrelated held files', async () => {
  const file = id => ({ id, kind:'file', blob:new Blob(['synthetic']), intakeSessionId:sid })
  const entries = [motion(key, 'original', { attachments: [file('a')], attachmentIds: ['a'] })]
  const stored = { sessionId: sid, version:1, revision:'v1', attachments:[file('a')], heldAttachments:[file('other')] }
  const p = desk({ entries, stored })
  await p.started.promise
  await p.local
  assert.deepEqual(Array.from(p.shell.snapshot.attachmentIds), ['a'])
  assert.deepEqual(Array.from(p.shell.heldComposerFiles, x => x.id), ['other'])
  p.wait.resolve(response([claim()]))
  await settle()
  assert.equal(p.shell.snapshot.draft, '')
  assert.equal(p.shell.snapshot.attachmentIds.length, 0)
  assert.deepEqual(Array.from(p.shell.heldComposerFiles, x => x.id), ['other'])
  assert.equal(p.attempts.length, 0)
})
test('a failed local read protects the unresolved intent and leaves the editor usable', async () => {
  const p = desk({ readLocal: async () => { throw Error('disk unavailable') } })
  await p.local
  assert.equal(p.shell.nativeRestorePending, false)
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.equal(p.calls.length, 0)
  await assert.rejects(p.send(), /原发送记录/)
  p.shell.setDraft('different message')
  await p.send()
  assert.equal(p.attempts[0].id, 'unique-new-id')
})
test('ambiguous local identities cannot be selected arbitrarily for manual send', async () => {
  const p = desk({ entries: [motion(),motion('id-with-same-token')], onEvents:async () => response([claim()]) })
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  await assert.rejects(p.send(), /原发送记录/)
  assert.equal(p.attempts.length, 0)
})
test('a disposed editor drops late confirmations even with matching attachments', async () => {
  const p = desk()
  await p.started.promise
  p.shell.disposed = true
  p.shell.nativeReceiptWatch.abort()
  p.wait.resolve(response([claim()]))
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.equal(p.removes.length, 0)
  assert.equal(p.shell.nativeReceiptWatch, undefined)
})
test('no network lookup during a local read, no restoration after the editor was replaced', async () => {
  const wait = defer()
  const p = desk({ readLocal: () => wait.promise })
  await settle()
  assert.equal(p.calls.length, 0)
  p.controller.activeComposerShells.set(sid, {})
  wait.resolve({})
  await p.local
  assert.equal(p.calls.length, 0)
  assert.equal(p.controller.nativeRestorePromises.size, 0)
})
test('overwriting the input while the local snapshot is loading keeps the new text', async () => {
  const wait = defer()
  const p = desk({ readLocal: () => wait.promise, onEvents:async () => response([claim()]) })
  await settle()
  p.shell.setDraft('dictation after open')
  wait.resolve({})
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'dictation after open')
  assert.equal(p.attempts.length, 0)
})

test('a newer nonempty draft on disk takes precedence over a stale recovered intent', async () => {
  const p = desk({ text: 'my latest edit', onEvents: async () => response([claim()]) })
  await p.local
  await settle()
  assert.equal(p.shell.snapshot.draft, 'my latest edit')
  assert.equal(p.controller.nativeSendDrafts.has(sid), false)
  await p.send()
  assert.equal(p.attempts[0].id, 'unique-new-id')
})
test('a late positive for an old entry cannot overwrite another retry or new text', async () => {
  const p = desk()
  await p.started.promise
  const gate = defer()
  const retry = defer()
  p.controller.runPromptWithTimeout = (_s,_data,_mode,_signal,id) => { retry.resolve(id); return gate.promise }
  const sending = p.send()
  assert.equal(await retry.promise, key)
  p.wait.resolve(response([claim()]))
  await settle()
  assert.equal(p.shell.snapshot.draft, 'original')
  assert.equal(p.removes.length, 0)
  gate.resolve({ ok:true })
  assert.equal((await sending).kind, 'success')
})
test('different message identities, parent session and nonzero delegation depth require review', async () => {
  const x = claim(key, 1)
  x.data.id = 'other'
  for (const j of [
    journal([claim(key,0), x]),
    journal([claim(key,0)], { header: { id:sid, delegationDepth:1 } }),
    journal([claim(key,0)], { header: { id:sid, parentSession:'foreign' } }),
  ]) await assert.rejects(j.ask(), { code:'bot/refused' })
})
test('on success and on failed persistence the observation and read handle are released', async () => {
  for (const flushOK of [true,false]) {
    let releases = 0
    const j = journal([claim(key,0)], { flushOK, released() { releases++ } })
    if (flushOK) assert.equal((await j.ask()).matches[0].seq, 0)
    else await assert.rejects(j.ask(), { code:'bot/refused' })
    assert.equal(releases, 1)
    assert.equal(j.counts.reads, j.counts.closes)
  }
})
test('an aborted confirmation performs no reads', async () => {
  const j = journal([claim(key,0)])
  await assert.rejects(j.ask({}, AbortSignal.abort()), { name:'AbortError' })
  assert.equal(j.counts.reads, 0)
})
test('an accepted legacy item with unknown reply recipients cannot trigger another send', async () => {
  const p = desk({ entries:[motion(key, 'original', { version:1 })], onEvents:async () => response([claim()]) })
  await p.local
  await settle()
  await assert.rejects(p.send(), /原发送记录/)
  assert.equal(p.attempts.length, 0)
})
