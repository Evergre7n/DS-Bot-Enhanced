import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/parts.js'

function fixture() {
  const history = []
  const counts = { full:0, rows:0, calls:0 }
  const session = {
    id:'s', header:{}, get seq() { return history.length },
    snapshotEvents(from, to) {
      counts.calls++
      if (from === undefined) counts.full++
      const slice = history.slice(from,to)
      counts.rows += slice.length
      return slice
    },
  }
  const ctx = fakeContext({ services:{ agents:new Map([['s',{id:'s',session}]]) } })
  ctx.sessionController = { page:async () => ({ records:[], hasMore:false }) }
  const rt = {
    ctx, config:{}, state:{ bots:{ b:{ id:'b', sessionId:'s' } }, exchangeTurns:{}, userReportsBySession:{} },
    chatOwners:new Map([['s','b']]), groupOwners:new Map(), roomOwners:new Map(), taskOwners:new Map(), pastOwners:new Map(),
    chatOf:() => 's', botOf:id => rt.state.bots[id], own:(obj,key) => obj?.[key],
  }
  install(rt)
  const push = (type,data,emit=false) => {
    const row = { type, seq:history.length, time:1000+history.length, data }
    history.push(row)
    if (emit) for (const notify of ctx.listeners.get('session/event') ?? []) notify(session,row)
    return row
  }
  const user = text => ({ id:'m'+history.length, source:{kind:'user'},content:[{type:'text',text}] })
  const result = (callId, message) => ({ turn:1, message:{ toolCallId:callId, isError:false,content:[] },
    ...(message ? {meta:{ dsbotUserReport:{version:1,audience:'user',message} }} : {}) })
  return { rt,ctx,session,history,counts,push,user,result }
}

test('a long history page only obtains report evidence for genuine reports, once per pass', () => {
  const {rt,session,history,counts,push,user,result} = fixture()
  push('turn/start',{turn:1})
  push('user/message',user('Ready'))
  for (let i=0;i<1800;i++) {
    push('tool/call',{ turn:1,name:'read_file',callId:'c'+i })
    push('tool/result',result('c'+i))
  }
  const rows = rt.displayItems('s',history,session,1)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text,'Ready')
  assert.equal(counts.full,0)
  for (let i=0;i<24;i++) {
    push('tool/call',{ turn:1, name:'report_to_user', callId:'p'+i,arguments:{message:'report '+i} })
    push('tool/result',result('p'+i,'report '+i))
  }
  push('tool/result',result('missing','no call'))
  push('tool/result',result('p0','different contents'))
  const reports = rt.displayItems('s',history,session,1).filter(item => item.kind === 'bot')
  assert.deepEqual(reports.map(item => item.text),Array.from({length:24},(_,i) => 'report '+i))
  assert.equal(rt.state.userReportsBySession.s.length,20)
  assert.ok(counts.full <= 2,'full reads '+counts.full)
  counts.full = 0
  for (let i=0;i<3;i++) void rt.refreshUserReportIndex()
  assert.ok(counts.full <= 1,'repeated warm reads '+counts.full)
})

test('ordinary tool events do not keep refreshing the preview or lose the next visible turn', async () => {
  const {rt,session,counts,push,user,result} = fixture()
  rt.chatTail('s')
  await tick()
  push('turn/start',{turn:1},true)
  push('user/message',user('First'),true)
  assert.equal(rt.chatTail('s')?.preview,'First')
  const initial = counts.calls
  for (let i=0;i<200;i++) {
    push('tool/call',{ turn:1,name:'read_file',callId:'c'+i },true)
    push('tool/result',result('c'+i),true)
    push('plugin:unknown/progress',{turn:1},true)
  }
  assert.equal(counts.calls,initial)
  push('assistant/message',{turn:1, message:{content:[{type:'text',text:'Still visible'}]}},true)
  assert.equal(rt.chatTail('s')?.preview,'Still visible')
  assert.equal(session.seq,603)
  push('tool/call',{ turn:1, name:'report_to_user',callId:'r',arguments:{message:'Check'} },true)
  push('tool/result',result('r','Check'),true)
  assert.equal(rt.chatTail('s')?.preview,'Check')
})

test('a late cold read cannot erase a newer live preview even on a failing fallback', async () => {
  for (const fail of [false,true]) {
    const {rt,ctx,push,user} = fixture()
    let release
    ctx.sessionController.page = () => new Promise((resolve,reject) => {
      release = () => fail ? reject(new Error('temporary error'))
        : resolve({ records:[{ event:{type:'user/message',seq:0,data:user('Old'),time:1} }],hasMore:false })
    })
    rt.chatTail('s')
    await tick()
    assert.ok(release)
    push('turn/start',{turn:1},true)
    push('user/message',user('Latest'),true)
    const before = rt.tailsVersion()
    release()
    await tick()
    assert.equal(rt.chatTail('s').preview,'Latest')
    assert.equal(rt.tailsVersion(),before)
  }
})
