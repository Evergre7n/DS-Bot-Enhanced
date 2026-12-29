import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const sourceDir = new URL('../src/host/', import.meta.url)
const readSource = url => readFileSync(url, 'utf8').replaceAll('\r\n', '\n')
const groups = readSource(new URL('groups.js', sourceDir))
const turns = readSource(new URL('turns.js', sourceDir))
const { cancelRoomAgent } = await import(new URL('room-stop.js', sourceDir))

function section(source, start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, start)
  return source.slice(from, to)
}

const build = new Function('fixture', `
  const { rt, ctx, room, round, key, agent, live, stopSubagents, runRound, groupRows } = fixture
  let disposed = false
  const finalizing = new Set()
  const laterPosts = new Map()
  const roundRuns = fixture.roundRuns
  const stoppedFinishing = new Set()
  const stoppedRoomTurns = new Set()
  const rememberStopped = (set, id) => set.add(id)
  const runningRound = roomId => [...rt.roomProgress.values()].find(entry => entry.roomId === roomId)
  const bookOf = roomId => roomId
  const cancelRoomAgent = fixture.cancelRoomAgent
  ${groups.match(/^const ROOM_ROUND_STOPPED = .+$/m)?.[0] ?? ''}
  ${section(groups, '  rt.stopRoomRound = ', '  // A call that comes in while a round runs')}
  ${section(groups, '  // Rounds stop with the plugin.', '  function startRound(')}
  ${section(turns, '  async function stopRoomTurn(', '  // Per DSH Agent')}
  rt.stopRoomTurn = (...args) => {
    const pending = stopRoomTurn(...args)
    fixture.pendingStops.push(pending)
    return pending
  }
  return async () => {
    const open = []
    const signal = round.abort.signal
    ${section(groups, '    try {\n      await runRound(room, round, signal, agent)', '\n  }\n\n  rt.teamTools.push')}
  }
`)

function setup({ shared = false } = {}) {
  const key = 'round'
  const room = { id: 'room', name: 'Fixture room', seq: 1, sessions: { member: 'member-session' } }
  const round = {
    roomId: room.id,
    abort: new AbortController(),
    started: [{ botId: 'member', exchangeId: 'group-request', sessionId: 'member-session', unified: shared }],
    from: 1,
    passed: [], failed: [],
  }
  const queued = ['inbox-1', 'inbox-2', 'inbox-3']
  const agent = {
    inbox: { nextStep: [], nextTurn: queued.map(id => ({ id })) },
    cancel(cause, options) {
      calls.push({ cause, options })
      if (!options?.keepInbox) this.inbox.nextTurn.splice(0)
    },
  }
  const ledger = []
  const calls = []
  const gate = Promise.withResolvers()
  let dispose, goals = 0
  const rt = {
    roomProgress: new Map([[key, round]]),
    chatOf: () => 'member-session',
    groupOwners: shared ? new Map() : new Map([['member-session', { roomId: room.id, botId: 'member' }]]),
    resolveAgent: async () => agent,
    goalDrive: async () => { goals++ },
    save: async () => {},
    warn: (_msg, _room, error) => { throw error },
    ledger: { append: (_id, row) => ledger.push(row), flush: async () => {} },
  }
  const stoppedChildren=[]
  const fixture = {
    rt, room, round, key, agent, cancelRoomAgent,
    ctx: { effect(fn) { dispose = fn() } },
    live: new Map([['member-session', { turn: 'active', info: { roomId: room.id, exchangeId: 'group-request' } }]]),
    stopSubagents: async id => { stoppedChildren.push(id) },
    runRound: () => gate.promise,
    groupRows: () => [],
    pendingStops: [],
    roundRuns: new Map(),
  }
  const finish = build(fixture)()
  fixture.roundRuns.set(room.id, new Set([finish]))
  const settle = async () => {
    gate.resolve()
    await finish
    await Promise.all(fixture.pendingStops)
  }
  return { rt, round, agent, dispose, settle, ledger, calls, queued, goals: () => goals, live:fixture.live, stoppedChildren }
}

test('plugin disposal preserves all queued work and does not send the explicit stop hook', async () => {
  const f = setup()
  f.dispose()
  await f.settle()
  assert.equal(f.round.abort.signal.aborted, true)
  assert.deepEqual({ queue: f.agent.inbox.nextTurn.map(row => row.id), cancellations: f.calls }, { queue: f.queued, cancellations: [] })
  assert.equal(f.ledger.at(-1).stopped, true)
  assert.equal(f.goals(), 0)
})

test('round shutdown: repeated disposal joins the same bounded drain and ignores a late finalizer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = setup()
  const warnings = []
  f.rt.warn = message => warnings.push(message)
  const first = f.dispose()
  assert.equal(f.dispose(),first)
  t.mock.timers.tick(2001)
  await first
  assert.equal(warnings.length,1)
  assert.match(warnings[0],/could not be confirmed/)
  assert.deepEqual(f.agent.inbox.nextTurn.map(item => item.id),f.queued)
  await f.settle()
  assert.equal(f.ledger.length,0)
  assert.equal(f.calls.length,0)
})

test('explicit stop retains dedicated room cancellation semantics', async () => {
  const f = setup()
  assert.equal(f.rt.stopRoomRound('room'), true)
  await f.settle()
  assert.deepEqual(f.agent.inbox.nextTurn, [])
  assert.deepEqual(f.calls, [{ cause: { kind: 'hook', reason: 'ds-bot/stopped' }, options: undefined }])
  assert.equal(f.ledger.at(-1).stopped, true)
  assert.equal(f.goals(), 0)
})

test('explicit shared room stop still keeps the shared inbox', async () => {
  const f = setup({ shared: true })
  f.rt.stopRoomRound('room')
  await f.settle()
  assert.deepEqual(f.agent.inbox.nextTurn.map(row => row.id), f.queued)
  assert.deepEqual(f.calls, [{ cause: { kind: 'hook', reason: 'ds-bot/stopped' }, options: { keepInbox: true } }])
  assert.equal(f.ledger.at(-1).stopped, true)
})

test('an explicit stop already issued before disposal still takes effect', async () => {
  const f = setup()
  f.rt.stopRoomRound('room')
  f.dispose()
  await f.settle()
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.agent.inbox.nextTurn, [])
  assert.equal(f.ledger.at(-1).stopped, true)
})

test('an unaborted group round still runs its ordinary completion goal check', async () => {
  const f = setup()
  await f.settle()
  assert.deepEqual(f.agent.inbox.nextTurn.map(row => row.id), f.queued)
  assert.deepEqual(f.calls, [])
  assert.equal(f.ledger.at(-1).stopped, undefined)
  assert.equal(f.goals(), 1)
})

for (const shared of [false,true]) test('an older group stop leaves newer work, its tools and queued messages intact, shared='+shared, async()=>{
  const f=setup({shared})
  const sid='member-session'
  const calls=[]
  const pending=['old-input','new-input','other']
  f.agent.inbox.nextTurn=pending.map((id,i)=>({id,source:{exchangeId:['group-request','board-new','different'][i]}}))
  f.agent.inbox.remove=id=>{
    const pos=f.agent.inbox.nextTurn.findIndex(row=>row.id===id)
    if(pos===-1) return false
    f.agent.inbox.nextTurn.splice(pos,1)
    return true
  }
  f.live.set(sid,{turn:'new-turn',info:{role:'board',roomId:'room',exchangeId:'board-new'}})
  f.rt.activeRoomOf=()=>({botId:'member',roomId:'room',unified:shared})
  f.rt.stopMemberRoomTasks=async(...args)=>calls.push(args)
  await f.rt.stopRoomTurn(sid,'group-request')
  assert.deepEqual(f.agent.inbox.nextTurn.map(m=>m.id),pending.slice(1))
  assert.equal(f.stoppedChildren.length,0)
  assert.equal(f.calls.length,0)
  assert.equal(calls.length,0)
  await f.settle()
})
test('an exact dedicated room stop still stops the matching tools and children once',async()=>{
  const f=setup()
  const calls=[]
  f.rt.stopMemberRoomTasks=async(...args)=>calls.push(args)
  await f.rt.stopRoomTurn('member-session','group-request')
  assert.equal(f.calls.length,1)
  assert.equal(calls.length,1)
  assert.deepEqual(f.stoppedChildren,['member-session'])
  await f.settle()
})
test('a queued matching stop on a dedicated room with no active turn still settles its old children',async()=>{
  const f=setup()
  const calls=[]
  f.rt.stopMemberRoomTasks=async(...args)=>calls.push(args)
  f.live.delete('member-session')
  await f.rt.stopRoomTurn('member-session','group-request')
  assert.equal(f.calls.length,0)
  assert.equal(calls.length,1)
  assert.deepEqual(f.stoppedChildren,['member-session'])
  await f.settle()
})
