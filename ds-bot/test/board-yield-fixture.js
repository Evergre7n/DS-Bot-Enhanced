import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/board-runtime.js'

export const input = (id, source, text = 'Resume') => ({ id, role:'user', source, content:[{ type:'text', text }] })
export const disposed = () => ({ kind:'aborted', reason:{ kind:'disposed' } })
export const yielded = continuationId => ({ kind:'yielded', continuationId })

// 走真实的接单和卡片写入路径。中间一轮属于另一请求，恢复信不会重发原始正文。
export async function scenario(t, hops = 1, terminal = disposed()) {
  const home = await mkdtemp(join(tmpdir(),'board-yield-'))
  const ctx = fakeContext(), events = []
  const agent = { id:'s', session:{ id:'s', snapshotEvents:() => events },
    ctx:{ tools:{ get:(name, scope) => scope === agent && ctx.registeredTools.get(name) } } }
  const bots = { lead:{ id:'lead', name:'A' }, peer:{ id:'peer', name:'B' } }
  const rt = {
    home, ctx, teamTools:[], state:{ bots, rooms:{} }, live:new Map(), readOnly:() => undefined,
    botOf:id => bots[id], selfOf:id => id === 's' ? 'lead' : undefined, isBotSession:id => id === 's',
    chatOf:id => id === 'lead' ? 's' : 'p', roomOf:() => undefined, load:async () => {},
    groupOwners:new Map(), activeRoomOf:() => undefined, isPrivate:() => false,
  }
  install(rt)
  t.after(async () => {
    await rt.board.shutdown()
    await rm(home,{ recursive:true, force:true })
  })
  for (const tool of rt.teamTools) ctx.tools.register(tool)
  const emit = (type, data) => {
    const event = { type, data, time:Date.now(), seq:events.length }
    events.push(event)
    for (const listen of ctx.listeners.get('session/event')) listen(agent.session,event)
    return event
  }
  const start = turn => emit('turn/start',{ turn })
  const end = (turn, reason) => emit('turn/end',{ turn, reason })
  const receive = m => emit('user/message',m)
  const admit = m => rt.board.beforeModel(agent,{ provider:'direct-api', sessionId:agent.id, messages:[m] })
  const request = { kind:'bot', role:'request', form:'relay', exchangeId:'work', senderSessionId:'peer',
    senderPart:'p', senderName:'B', unifiedBrain:true, dsbotAdmission:{ version:1 } }
  const original = input('origin',{ ...request, senderChatSessionId:'p', independentRequest:true,
    expiresAt:Date.now() + 60000 },'[peer]\n请复核安装包并提供结果')
  const next = input('restart',{ ...request, resumed:true })
  start(11)
  receive(original)
  receive(input('memory',{ kind:'ds-bot-memory-recall', form:'snapshot', sections:[] }))
  await admit(original)
  const store = rt.board.store
  const [card] = await store.list({ user:true })
  assert.equal(card.runs[0].turn,11)
  const read = () => store.get({ user:true },card.id)
  const firstEnd = end(11,yielded('yield-11'))
  start(12)
  const other = receive(input('unrelated',{ ...request, exchangeId:'other' }))
  const otherEnd = end(12,{ kind:'completed' })
  const chain = []
  let previousTurn = 11
  for (let turn = 13; turn < 13 + hops; turn++) {
    const opening = start(turn)
    const source = { kind:'dsbot-continuation', version:1, sessionId:'s', originTurn:11, previousTurn,
      lane:'exchange:work', routing:{ originTurn:11, info:{ ...original.source } } }
    const continuation = input('yield-' + previousTurn,source)
    const arrival = receive(continuation)
    await admit(continuation)
    const exit = end(turn,turn === 12 + hops ? terminal : yielded('yield-' + turn))
    chain.push({ opening, arrival, source, exit })
    previousTurn = turn
  }
  await rt.board.settled()
  const current = start(13 + hops)
  const accept = () => {
    receive(next)
    receive(input('clock',{ kind:'time-context', form:'snapshot', sections:[] }))
    return admit(next)
  }
  return { rt, events, next, original, firstEnd, other, otherEnd, chain, current,
    accept, read, start, end, receive, admit, card, store }
}
