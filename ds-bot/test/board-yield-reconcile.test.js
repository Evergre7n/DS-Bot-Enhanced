import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scenario, input } from './board-yield-fixture.js'

const rejection = { kind:'error', error:{ code:'UNKNOWN', message:'Task board · 待登记，未执行。登记失败。Task replay prevented' } }

async function wake(t, mutate = () => {}) {
  // 事件流与构造时保存 now 函数的卡片仓库共用同一个时钟。
  let clock = Date.now()
  t.mock.method(Date,'now', () => ++clock)
  const f = await scenario(t)
  const { end, start, next, admit, receive, current, read, events, chain } = f
  // 用原轮实际时间界定旧卡。后续读卡或补报不能刷新之前的进展。
  const before = await read()
  assert.ok(before.updatedAt < chain[0].exit.time)
  receive(next)
  receive(input('clock', { kind:'time-context', form:'snapshot', sections:[] }))
  const failed = end(current.data.turn, structuredClone(rejection))
  await f.rt.board.settled()
  await mutate({ ...f, failed, before })
  const check = async turn => {
    const m = input('question-' + turn, { kind:'user' }, '你好')
    start(turn)
    receive(m)
    await admit(m)
    end(turn, { kind:'completed' })
    await f.rt.board.settled()
    return read()
  }
  return { before, events, check }
}

test('旧版续办被防重拒绝，下次正常唤醒只标中断，不重投、不伪造进展',async t => {
  const { before, check } = await wake(t)
  assert.equal(before.status,'doing')
  const held = await check(15)
  assert.equal(held.status,'blocked')
  assert.equal(held.lastProgressAt,before.lastProgressAt)
  assert.deepEqual(held.runs,before.runs)
  assert.deepEqual(held.steps,before.steps)
  assert.equal(held.deliveries.length,0)
  assert.equal(held.events.at(-1).by,'host')
  assert.equal((await check(16)).events.filter(row => row.action === 'block').length,1)
})

for (const [name, alter] of [
  ['其他错误', ({ failed }) => { failed.data.reason.error.message = 'Unrelated error' }],
  ['其他请求', ({ next }) => { next.source.exchangeId = 'other' }],
  ['无让出凭据', ({ firstEnd }) => { firstEnd.data.reason.continuationId = 'other' }],
  ['同轮已有输出', ({ events, failed }) => {
    events.splice(events.indexOf(failed), 0, { type:'assistant/message', data:{ turn:14 }, time:failed.time })
    events.forEach((row,i) => { row.seq = i })
  }],
  ['已有后续进展', async ({ store, card }) => {
    await store.act({ botId:'lead' }, { action:'progress', id:card.id, outcome:'已核实新进展' })
  }],
]) test('不根据旧退出覆盖当前卡片状态 · '+name, async t => {
  const { check } = await wake(t,alter)
  const saved = await check(15)
  assert.equal(saved.status,'doing')
  assert.equal(saved.events.filter(e => e.action === 'block').length,0)
})
