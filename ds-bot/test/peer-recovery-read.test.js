import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/resume.js'

// 启动走真实恢复入口。旧段只给只读快照，消息投递只记类型，禁止触发模型。
async function restart(mode) {
  const home = await mkdtemp(join(tmpdir(), 'peer-read-'))
  const file = join(home, 'inflight.json')
  const seats = mode === 'concurrent' ? ['a','b'] : ['a']
  const segments = ['first','middle','middle','last'].map(sessionId => ({sessionId}))
  const bots = { lead:{id:'lead', sessionId:'now', name:'lead', segments} }
  const live = new Map()
  const turns = {}
  const inbox = () => ({nextTurn:[],nextStep:[],hasPending:false})
  const sent = [], errors = [], codes = [], reads = [], signals = []
  const done = Promise.withResolvers()
  let locked = false, delivered = false, disposed = 0, leases = 0, peak = 0, thrown = 0
  const content = [{type:'text',text:'Completed verification of both independent controls.'}]
  for (const id of seats) {
    bots[id] = {id,sessionId:id,name:id}
    const trigger = {role:'request',peerRequest:true,exchangeId:'job-'+id,senderSessionId:'lead',senderPart:'first'}
    turns[id] = {botId:id,turn:1,startSeq:0,since:Date.now()-500,trigger}
    const events = [
      {seq:0,type:'turn/start',data:{turn:1}},
      {seq:1,type:'user/message',data:{id:'input',role:'user',source:{kind:'bot',...trigger},content}},
      {seq:2,type:'turn/end',data:{turn:1,reason:{kind:'aborted',reason:{kind:'user'}}}},
    ]
    live.set(id,{id,status:'idle',session:{id,seq:events.length,snapshotEvents:()=>events},inbox:inbox()})
  }
  const receipt = (senderSessionId,seq=0) => ({seq,type:'user/message',data:{content,source:{
    kind:'bot',role:'reply',replyTo:'job-a',senderSessionId,exchangeId:'result-'+seq}}})
  live.set('now',{id:'now',status:'idle',session:{id:'now',seq:0,snapshotEvents:()=>[]},inbox:inbox()})
  await writeFile(file,JSON.stringify({turns,queued:{},recoveryTurns:[],scheduleRecoveries:{}}))
  const sessionQuery = {
    async observeSession(id,{signal,projectionMode}) {
      if (projectionMode !== 'none') throw Error('unexpected projection')
      reads.push(id)
      signals.push(signal)
      const count = reads.filter(name=>name===id).length
      if (count>2) { errors.push('unbounded'); throw Error('unexpected third read') }
      if (mode === 'concurrent') await wait(8)
      const fault = name => { thrown++; throw Object.assign(Error('private-test-error'),{name}) }
      let events = []
      if (id === 'middle') {
        if (count === 1 && mode !== 'clean') {
          if (mode === 'stop') { void ctx.dispose(); setTimeout(done.resolve,50) }
          if (mode === 'readonly') { locked=true; setTimeout(done.resolve,50) }
          if (mode === 'io') fault('Error')
          if (mode === 'abort') fault('AbortError')
          if (mode === 'invalid') events=[receipt('a',2)]
          else if (mode === 'code') { thrown++; throw Object.assign(Error('private-test-error'),{code:'ETIMEDOUT'}) }
          else if (mode === 'deadline' || mode === 'late') {
            await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
            if (mode === 'deadline') fault('AbortError')
          } else fault('TimeoutError')
        } else if (count === 2) {
          if (mode === 'persistent') fault('TimeoutError')
          if (mode === 'ledger') delivered=true
          if (mode === 'readonly-after') { locked=true; setTimeout(done.resolve,50) }
          if (mode === 'gap') events=[receipt('a',2)]
          if (mode === 'foreign') events=[receipt('b')]
          if (mode === 'conflict') events=[receipt('a'),receipt('b',1)]
          if (mode === 'existing' || mode === 'concurrent') events=[receipt('a')]
        }
      }
      if (id === 'first' && mode === 'older') events=[receipt('a')]
      peak=Math.max(peak,++leases)
      return {header:{id:mode==='wrong-id' && id==='middle'?'other':id},
        cursor:events.length-1+(mode==='cursor' && id==='middle'?1:0),events,
        [Symbol.dispose]() { leases--; disposed++ }}
    },
  }
  const ctx = fakeContext({services:{agents:live,sessions:{get:id=>live.get(id)?.session},sessionQuery}})
  const rt = {ctx,home,state:{bots,rooms:{}},groupOwners:new Map(),chatOwners:new Map([['now','lead'],...seats.map(id=>[id,id])]),
    taskOwners:new Map(),live,load:async()=>{},save:async()=>{},readOnly:()=>locked?'locked':undefined,
    warn:(...details)=>{errors.push(details.find(e=>e instanceof Error)?.message ?? 'runtime warning')},
    noteFailure:issue=>{
      codes.push(issue.code)
      if (issue.code === 'PEER_RECOVERY_READ_TIMEOUT' &&
        (issue.sessionId || JSON.stringify(issue).includes('private-test-error') || JSON.stringify(issue).includes('Completed verification'))) errors.push('diagnostic leak')
    },
    workOf:()=>undefined,ownsWork:()=>false,roomOf:()=>undefined,
    wasReplyDelivered:()=>delivered, isLegacyGroupContext:()=>false, isMain:()=>false,
    chatOf:id=>bots[id]?.sessionId, selfOf:id=>id==='now'?'lead':id,isBotSession:id=>live.has(id),
    botOf:id=>bots[id], resolveAgent:async id=>live.get(id),
    deliver:async args=>sent.push([args.role,args.fromId,args.toId,args.replyTo,args.text.includes('was stopped')]),
    reconcileTasksAfterRestart:async()=>{},settleRoomBatches:async()=>{},reconcileCanceledDirectWorks:async()=>{},
    recoverStagedPrivateReplies:async()=>{},reconcileLostWorks:()=>done.resolve()}
  const timer=setTimeout(()=>done.reject(new Error('startup did not finish')),28000)
  try {
    install(rt)
    await done.promise
    await ctx.dispose()
    const saved=JSON.parse(await readFile(file,'utf8'))
    const held=saved.recoveryTurns?.map(i=>i.record.botId) ?? []
    return {mode,reads,sent,codes,held,errors,disposed,leases,peak,thrown,signals:new Set(signals).size}
  } finally {
    clearTimeout(timer)
    await ctx.dispose()
    await rm(home,{force:true,recursive:true})
  }
}

const scenarios = [
  'clean','once','code','existing','older','ledger','concurrent','persistent','gap','foreign','conflict',
  'wrong-id','cursor','invalid','io','abort','readonly','readonly-after','stop',
]
test('startup peer history checks retry a timed out read once and never replay work', {timeout:8000}, async () => {
  const rows = await Promise.all(scenarios.map(restart))
  for (const row of rows) {
    const {mode,reads,sent,codes,held,errors,disposed,leases,peak,thrown,signals}=row
    const retried = !['clean','invalid','io','abort','stop','readonly'].includes(mode)
    const uncertain = ['persistent','gap','foreign','conflict','wrong-id','cursor','invalid','io','abort','readonly','readonly-after','stop'].includes(mode)
    const result = mode==='concurrent'?'b':['clean','once','code'].includes(mode)?'a':undefined
    assert.deepEqual(errors,[],mode)
    assert.equal(reads.filter(name=>name==='middle').length,retried?2:1,mode)
    assert.equal(reads.filter(name=>name==='last').length,1,mode)
    assert.equal(reads.filter(name=>name==='first').length,['existing','readonly','readonly-after','stop'].includes(mode)?0:1,mode)
    assert.equal(signals,reads.length,mode)
    assert.equal(disposed,reads.length-thrown,mode)
    assert.equal(leases,0,mode)
    assert.equal(peak,1,mode)
    assert.deepEqual(sent,result?[['reply',result,'lead','job-'+result,true]]:[],mode)
    assert.deepEqual(held,uncertain?['a']:[],mode)
    assert.equal(codes.filter(code=>code==='PEER_RECOVERY_READ_TIMEOUT').length,retried?1:0,mode)
    assert.equal(codes.filter(code=>code==='PEER_RECOVERY_UNCERTAIN').length,uncertain?1:0,mode)
    assert.equal(codes.length,Number(retried)+Number(uncertain),mode)
  }
})
