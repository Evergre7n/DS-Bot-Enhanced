import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import vm from 'node:vm'
import { zstdCompressSync } from 'node:zlib'
import { listedOpener } from '../src/client/open-listed.js'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
const OPTIONAL_PATCHES_URL = `${pathToFileURL(join(REPO_ROOT, 'optional-dsh-runtime-patches')).href}/`
const HARNESS_ANCHOR = pathToFileURL(resolve(process.env.DSH_HARNESS || join(REPO_ROOT, 'ds-bot'), 'package.json')).href

// Allow ESM imports from optional-dsh-runtime-patches/* to resolve bare packages (@deepseek-ai/*, p-limit, etc.) from DSH_HARNESS.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const isBare = !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('node:') && !specifier.startsWith('file:')
    if (isBare && context.parentURL?.startsWith(OPTIONAL_PATCHES_URL)) {
      return nextResolve(specifier, { ...context, parentURL: HARNESS_ANCHOR })
    }
    return nextResolve(specifier, context)
  },
})

test('v18.45.20: listedOpener.show is idempotent for same waiting target (prevents openingWait reset)', () => {
  const listeners = new Set()
  const snapshot = { byId: {} }
  const notify = () => { for (const fn of listeners) fn() }
  const list = {
    getSnapshot: () => snapshot,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
  }
  const opened = []
  const began = []
  const finished = []
  let refreshes = 0
  const show = listedOpener({
    list,
    open: (id) => opened.push(id),
    refresh: () => { refreshes += 1 },
    current: () => undefined,
    begin: (id) => began.push(id),
    done: (id) => finished.push(id),
  })

  show('session-main')
  assert.deepEqual(began, ['session-main'])
  assert.deepEqual(finished, [])
  assert.equal(refreshes, 1)

  // 1.5s roster polls calling show(same target) must be a complete no-op while waiting.
  show('session-main')
  show('session-main')
  show('session-main')
  assert.deepEqual(began, ['session-main'])
  assert.deepEqual(finished, [])
  assert.equal(refreshes, 1)
  assert.deepEqual(opened, [])

  // Once the target arrives in list, it opens immediately and cleans up once.
  snapshot.byId['session-main'] = { id: 'session-main' }
  notify()
  assert.deepEqual(finished, ['session-main'])
  assert.deepEqual(opened, ['session-main'])

  // Navigating to a different un-listed target cancels previous wait and starts a new wait.
  show('session-other-1')
  show('session-other-2')
  assert.deepEqual(began, ['session-main', 'session-other-1', 'session-other-2'])
  assert.deepEqual(finished, ['session-main', 'session-other-1'])
  show.cancel()
  assert.deepEqual(finished, ['session-main', 'session-other-1', 'session-other-2'])
})

test('v18.45.20: ClientSessions.seedKnownSession enables instant retain while pending and yields cleanly to authoritative refresh', async () => {
  const ctrlClientPath = join(REPO_ROOT, 'optional-dsh-runtime-patches', 'patched-session-controller', 'client.js')
  const ctrlSrc = readFileSync(ctrlClientPath, 'utf8')

  let loadedDef = null
  const sandboxWindow = {
    __ModuleLoader__: {
      load(def) { loadedDef = def },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  }
  const sandbox = {
    window: sandboxWindow,
    globalThis: null,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    Promise,
    Map,
    Set,
    WeakMap,
    Symbol,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Date,
    Math,
    JSON,
    Error,
    TypeError,
    Uint8Array,
    AbortController,
    crypto,
    Intl,
    atob,
    btoa,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(ctrlSrc, sandbox, { filename: ctrlClientPath })
  assert.ok(loadedDef && typeof loadedDef.factory === 'function', 'client bundle must register module factory')

  class MockNotifier {
    constructor(rebuild) {
      this._rebuild = rebuild
      this._dirty = false
      this._listeners = new Set()
    }
    markDirty() {
      this._dirty = true
      this.ensureFresh()
      for (const fn of [...this._listeners]) fn()
    }
    markFrameDirty() { this.markDirty() }
    markThrottledDirty() { this.markDirty() }
    ensureFresh() {
      if (this._dirty) {
        this._dirty = false
        this._rebuild()
      }
    }
    subscribe(fn) {
      this._listeners.add(fn)
      return () => { this._listeners.delete(fn) }
    }
    dispose() { this._listeners.clear() }
  }
  const mockRequire = (id) => {
    if (id === '@deepseek-ai/cordis') {
      class Service {
        constructor(ctx, name) {
          this.ctx = ctx
          this.name = name
          ctx.provide?.(name, this)
        }
      }
      return { Service }
    }
    if (id === '@deepseek-ai/dsh-api-gateway/client') {
      class RemoteJournalStream {
        constructor() {}
        dispose() {}
      }
      class RemoteStreamCarrierError extends Error {}
      class RemoteSnapshotStream {
        start() {}
        restart() {}
        async dispose() {}
      }
      return {
        isRemoteFailure: (e) => Boolean(e && e.isDSHRemoteError),
        RemoteJournalStream,
        RemoteSnapshotStream,
        RemoteStreamCarrierError,
        openRemoteStream: () => ({ start() {}, restart() {}, dispose: async () => {} }),
      }
    }
    if (id === '@deepseek-ai/dsh-client-store') {
      return {
        Notifier: MockNotifier,
        notifySubscribers(listeners, _label, ...args) {
          for (const fn of [...listeners]) fn(...args)
        },
        createSnapshotStore(initial) {
          let snap = initial
          const subs = new Set()
          return {
            getSnapshot: () => snap,
            set: (next) => {
              snap = typeof next === 'function' ? next(snap) : next
              for (const fn of [...subs]) fn(snap)
            },
            update: (recipe) => {
              const draft = structuredClone(snap)
              recipe(draft)
              snap = draft
              for (const fn of [...subs]) fn(snap)
            },
            subscribe: (fn) => { subs.add(fn); return () => { subs.delete(fn) } },
          }
        },
      }
    }
    throw new Error(`Unexpected browser module require: ${id}`)
  }

  const ctrlMod = loadedDef.factory(mockRequire)
  let registered = null
  const remoteListItems = [
    { sessionId: 'session-chief', updatedAt: 1700000100000, running: true, blank: false, agentAvailable: true },
    { sessionId: 'session-other', updatedAt: 1700000000000, running: false, blank: true, agentAvailable: true },
  ]
  const fakeRemote = {
    $on: () => () => {},
    $stream: () => ({}),
    session: {
      list: async () => ({ ok: true, value: { items: remoteListItems } }),
      follow: async () => ({ ok: true, value: { events: [], tail: true } }),
      projections: async () => ({ ok: true, value: null }),
    },
  }
  const fakeCtx = {
    remote: fakeRemote,
    get: (k) => (k === 'connection' ? { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } : undefined),
    typert: { contexts: { registerClient: () => {} } },
    reflect: { provide: (name, svc) => { if (name === 'sessions') registered = svc } },
    effect: () => {},
    on: () => () => {},
    provide: (name, svc) => { if (name === 'sessions') registered = svc },
    set: (name, svc) => { if (name === 'sessions') registered = svc },
    plugin: (def) => {
      if (typeof def === 'function') def(fakeCtx)
      else if (def?.apply) def.apply(fakeCtx)
      return { dispose: () => {} }
    },
  }
  ctrlMod.apply(fakeCtx)
  assert.ok(registered, 'ClientSessions service should be provided')
  assert.equal(registered.list.getSnapshot().phase, 'pending')

  // Before seeding, retaining unknown session throws.
  assert.throws(() => registered.retain('session-chief', { source: 'mainView' }), /unknown session/)

  // Seeding while pending puts session-chief in list snapshot immediately.
  assert.equal(registered.seedKnownSession('session-chief', { cwd: 'W:/team' }), true)
  assert.equal(registered.seedKnownSession('session-ghost', { cwd: 'W:/team' }), true)
  const snapAfterSeed = registered.list.getSnapshot()
  assert.ok(snapAfterSeed.byId['session-chief'], 'seeded session must appear in list.byId immediately')
  assert.equal(snapAfterSeed.byId['session-chief'].cwd, 'W:/team')

  // Authoritative session.list replaces pending seeds without leaving ghosts or overriding running/blank.
  await registered.refresh()
  const snapReady = registered.list.getSnapshot()
  assert.equal(snapReady.phase, 'ready')
  assert.equal(snapReady.byId['session-chief'].running, true)
  assert.equal(snapReady.byId['session-chief'].blank, false)
  assert.equal(snapReady.byId['session-ghost'], undefined, 'pending seed absent from Host list must not persist after ready')

  // After ready, default seedKnownSession does not inject unknown sessions.
  assert.equal(registered.seedKnownSession('session-never-existed'), false)
  assert.equal(registered.list.getSnapshot().byId['session-never-existed'], undefined)
})

test('v18.45.20: patched-session-persistence-jsonl persists header cache outside sessions/, skips zstd reads on warm list, invalidates on file change, and coalesces concurrent list()', async () => {
  const work = mkdtempSync(join(tmpdir(), 'dsbot-v184520-jsonl-'))
  try {
    const sessionsRoot = join(work, 'sessions')
    const cacheFile = join(work, 'cache', 'jsonl-header-cache-v1.json')
    mkdirSync(sessionsRoot, { recursive: true })

    const persistenceModPath = join(REPO_ROOT, 'optional-dsh-runtime-patches', 'patched-session-persistence-jsonl', 'index.js')
    const persistenceMod = await import(pathToFileURL(persistenceModPath).href)
    const { Context } = await import('@deepseek-ai/cordis')

    const mountPersistence = async () => {
      const root = new Context()
      const fork = root.plugin(persistenceMod, { root: sessionsRoot, compression: 'zstd', listConcurrency: 16 })
      await fork.await()
      const instance = root.get('sessionPersistence')
      assert.ok(instance, 'JsonlSessionPersistence service should mount on sessionPersistence')
      return { instance, stop: () => fork.dispose() }
    }

    // 1. Seed two authentic v4 zstd sessions via persistence.create(), then test concurrent list() & cache outside sessions/
    const m1 = await mountPersistence()
    let m2 = null
    try {
      const p1 = m1.instance
      const hA = await p1.create({ version: 4, id: 'session-alpha', cwd: work, createdAt: 1700000000000, isSeeded: false })
      await hA.flush()
      await hA.close()
      const hB = await p1.create({ version: 4, id: 'session-beta', cwd: work, createdAt: 1700000001000, isSeeded: false })
      await hB.flush()
      await hB.close()
      const alphaLog = p1.locate({ id: 'session-alpha', cwd: work }).path

      const [r1a, r1b] = await Promise.all([p1.list(), p1.list()])
      assert.equal(r1a.length, 2)
      assert.equal(r1b.length, 2)
      await new Promise((r) => setTimeout(r, 750))
      assert.ok(existsSync(cacheFile), 'persistent header cache must live at ../cache/jsonl-header-cache-v1.json')
      assert.equal(existsSync(join(sessionsRoot, 'jsonl-header-cache-v1.json')), false, 'cache must NEVER pollute sessions/')

      // 2. Fresh instance (simulating cold host restart) hits disk cache with 0 readGenerationHeader() decompressions
      m2 = await mountPersistence()
      const p2 = m2.instance
      let readHeaderCalls = 0
      const origReadHeader = p2.readGenerationHeader.bind(p2)
      p2.readGenerationHeader = async (...args) => {
        readHeaderCalls += 1
        return origReadHeader(...args)
      }
      const r2 = await p2.list()
      assert.equal(r2.length, 2)
      assert.equal(readHeaderCalls, 0, 'warm persistent cache must incur ZERO zstd header reads on cold restart!')

      // 3. Touching alpha's mtime invalidates only alpha and triggers exactly 1 readGenerationHeader()
      const future = new Date(Date.now() + 5000)
      utimesSync(alphaLog, future, future)
      const r3 = await p2.list()
      assert.equal(r3.length, 2)
      assert.equal(readHeaderCalls, 1, 'only the modified session log should re-decompress its header')
    } finally {
      await m2?.stop()
      await m1.stop()
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('v18.45.20: host channel.js, resume.js, session-controller server, host-process.mjs & sidebar.js wiring assertions', () => {
  const channelSrc = readFileSync(join(REPO_ROOT, 'ds-bot', 'src', 'host', 'channel.js'), 'utf8')
  assert.match(channelSrc, /__dsbotBootAt/, 'channel.js must initialize __dsbotBootAt at install()')
  assert.match(channelSrc, /__dsbotLastInteractiveAt/, 'channel.js must initialize __dsbotLastInteractiveAt at install()')

  const resumeSrc = readFileSync(join(REPO_ROOT, 'ds-bot', 'src', 'host', 'resume.js'), 'utf8')
  assert.match(resumeSrc, /cachedSessionListPromise/, 'resume.js must single-flight sessions.list() in coldInboxKnownEmpty')
  assert.match(resumeSrc, /__dsbotUiMainOpenedAt/, 'resume.js must wait for UI-first startup barrier before heavy hydration')
  assert.match(resumeSrc, /taskRow\.status\s*!==\s*'running'/, 'resume.js must skip cold full-log hydration for non-running bot tasks')

  const ctrlSrvSrc = readFileSync(join(REPO_ROOT, 'optional-dsh-runtime-patches', 'patched-api-session-controller-server', 'index.js'), 'utf8')
  assert.match(ctrlSrvSrc, /__dsbotUiMainOpenedAt/, 'WebController.follow must stamp __dsbotUiMainOpenedAt')
  assert.match(ctrlSrvSrc, /coldSummaryMemo/, 'ApiSessionList must memoize summarizeCold()')

  const hostProcSrc = readFileSync(join(REPO_ROOT, 'optional-electron-shell-patches', 'host-process.mjs'), 'utf8')
  assert.match(hostProcSrc, /UV_THREADPOOL_SIZE/, 'host-process.mjs must configure UV_THREADPOOL_SIZE=16')

  const sidebarSrc = readFileSync(join(REPO_ROOT, 'ds-bot', 'src', 'client', 'sidebar.js'), 'utf8')
  assert.match(sidebarSrc, /\[mainView,\s*rosterReady,\s*mainBotId,\s*mainBotTarget\]/, 'useLandOnMainBot must stabilize deps away from 1.5s roster ref')
  assert.match(sidebarSrc, /currentPart\(b\)\s*===\s*id/, 'useLandOnMainBot must recognize rotated bot session parts')

  const clientIdxSrc = readFileSync(join(REPO_ROOT, 'ds-bot', 'src', 'client', 'index.js'), 'utf8')
  assert.match(clientIdxSrc, /seedKnownTeamSession\(target\)/, 'client/index.js must seed known team session before show(target)')
})
