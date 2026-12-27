import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/parts.js'
import { historyBudget, pageWeight } from '../src/shared/history-budget.js'

test('the frame limit spans sessions and evicts least recently used entries in either one', () => {
  const cache = historyBudget(1000)
  const a = cache.scope(2), b = cache.scope(2)
  a.set(0,'a',400)
  b.set(0,'b',400)
  assert.equal(a.get(0),'a')
  b.set(1,'c',300)
  assert.equal(a.get(0),'a')
  assert.equal(b.get(0),undefined)
  assert.equal(b.get(1),'c')
  assert.equal(cache.bytes,700)
  b.set(1,'replacement',100)
  assert.equal(cache.bytes,500)
  a.set(2,'next',100)
  a.set(3,'last',100)
  assert.equal(a.get(0),undefined)
  assert.equal(cache.bytes,300)
  a.clear()
  assert.equal(cache.bytes,100)
  b.set(1,'huge',1200)
  assert.equal(b.get(1),undefined)
  assert.equal(cache.bytes,0)
  b.set(7,'fresh',1200)
  assert.equal(b.get(7),undefined)
  assert.equal(cache.bytes,0)
})

test('a large page or decoded frame cannot evict smaller hot pages and is never partially cached', () => {
  const cache = historyBudget(10000)
  const pages = cache.scope(12)
  const row={ items:[{ text:'hello', value:42, binary:new Uint8Array(720) }] }
  const bytes = pageWeight(row,10000)
  assert.ok(bytes >= 720 && bytes < 10000)
  pages.set(1,row,bytes)
  for (const data of [new Uint8Array(65536),'中'.repeat(12000),Array.from({length:1000},(_,i)=>({i}))]) {
    const page = { items:[{ text:'large', data }] }
    const n = pageWeight(page,10000)
    assert.ok(n > 10000)
    pages.set(2,page,n)
    assert.equal(pages.get(2),undefined)
    assert.equal(pages.get(1),row)
  }
  assert.equal(cache.bytes,bytes)
})

const frame = item => zstdCompressSync(Buffer.from(JSON.stringify(item) + '\n'))
async function cold(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsb-history-budget-'))
  t.after(() => rm(home,{ recursive:true, force:true }))
  const id = 'session-fixture'
  const dir = join(home,'sessions','workspace',id)
  await mkdir(dir,{recursive:true})
  const file = join(dir,'session.v4.jsonl.zstd')
  const ctx = fakeContext()
  let coldMisses = 0
  ctx.sessionController = { page:async () => {
    coldMisses++
    return {records:[],hasMore:false}
  } }
  const rt = {
    ctx,dshHome:home,config:{},state:{ exchangeTurns:{}, userReportsBySession:{}, jobAudienceBySession:{} },
    roomOf:() => undefined, chatOf:() => id,botOf:() => ({ id:'b', sessionId:id }),
    chatOwners:new Map([[id,'b']]), groupOwners:new Map(),roomOwners:new Map(),taskOwners:new Map(),pastOwners:new Map(),
  }
  const msg = (seq,text) => frame({ seq,type:'user/message',time:50+seq,data:{id:'m'+seq,source:{kind:'user'},content:[{type:'text',text}]} })
  const header = frame({type:'session', version:4, id})
  const start = frame({seq:0,type:'turn/start',data:{turn:1},time:50})
  await writeFile(file,Buffer.concat([header,start,msg(1,'first')]))
  install(rt)
  return {rt,id,file,header,start,msg,misses:() => coldMisses}
}

test('a cold page respects newly appended frames and never resurfaces a deleted source', async t => {
  const {rt,file,msg,misses} = await cold(t)
  const page = () => rt.chatPage('b')
  const first = await page()
  assert.equal(first.items.at(-1)?.text,'first')
  first.items[0].text = 'mutated'
  assert.equal((await page()).items[0].text,'first')
  await appendFile(file,msg(2,'new tail'))
  assert.equal((await page()).items.at(-1)?.text,'new tail')
  assert.equal(misses(),0)
  await rm(file)
  assert.equal((await page()).items.length,0)
  assert.ok(misses()>0)
})

test('a cold read yields for interactive work, respects cancellation and never publishes a partial page', async t => {
  const {rt,id,file,msg,misses} = await cold(t)
  const more = Array.from({length:230},(_,i)=>msg(i+2,'text-'.repeat(2600)+i))
  await appendFile(file,Buffer.concat(more))
  const controller = new AbortController()
  setImmediate(() => controller.abort())
  await assert.rejects(rt.readSessionPageFast(id,{maxMessages:200},controller.signal), { name:'AbortError' })
  assert.equal(misses(),0)
  let ran = false
  setImmediate(() => { ran = true })
  const page = await rt.readSessionPageFast(id,{maxMessages:200})
  assert.equal(ran,true)
  assert.deepEqual(page.records.map(r=>r.event.seq),Array.from({length:200},(_,i)=>i+32))
  const first = page.records[0].event.seq
  const pinned = await rt.readSessionPageFast(id,{throughSeq:page.cursor,beforeSeq:first,maxMessages:200})
  assert.equal(pinned.records[0].event.seq,0)
  assert.equal(pinned.records.at(-1).event.seq,31)
  assert.equal(misses(),0)
})

test('a file replacement during a cooperative read cannot mix events from two source versions', async t => {
  const {rt,id,file,header,start,msg} = await cold(t)
  await appendFile(file,Buffer.concat(Array.from({length:160},(_,i)=>msg(i+2,'old'))))
  const replacement = Buffer.concat([header,start,msg(1,'current')])
  const { writeFileSync } = await import('node:fs')
  setImmediate(() => writeFileSync(file,replacement))
  const result = await rt.readSessionPageFast(id,{maxMessages:150})
  assert.ok(result.records.every(r=>r.event.seq<2))
  const latest = await rt.readSessionPageFast(id,{maxMessages:10})
  assert.equal(latest.records.at(-1).event.data.content[0].text,'current')
})
