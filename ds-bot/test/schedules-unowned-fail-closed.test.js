import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeContext } from './fake-ctx.js'
import { install } from '../src/host/schedules.js'

function setup() {
  const catalogItems = [
    { id: 't-bot1', status: 'active', title: 'Bot1 Task', target: { kind: 'session', sessionId: 'bot1-chat' } },
    { id: 't-bot2', status: 'active', title: 'Bot2 Task', target: { kind: 'session', sessionId: 'bot2-chat' } },
  ]
  const service = {
    catalog: async () => catalogItems,
    create: async () => {},
    edit: async () => {},
  }
  const ctx = fakeContext({ services: { schedule: service } })
  const preHandlers = []
  const execHandlers = []
  const origOn = ctx.on.bind(ctx)
  ctx.on = (name, fn) => {
    if (name === 'tools/pre-execute') preHandlers.push(fn)
    if (name === 'tools/execute') execHandlers.push(fn)
    return origOn(name, fn)
  }
  const rt = {
    ctx,
    state: { bots: { b1: { id: 'b1', sessionId: 'bot1-chat' }, b2: { id: 'b2', sessionId: 'bot2-chat' } }, rooms: {} },
    chatOwners: new Map([['bot1-chat', 'b1'], ['bot2-chat', 'b2']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    load: async () => {},
    isBotSession: id => ['bot1-chat', 'bot2-chat', 'unowned-bot-sess'].includes(id),
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    chatOf: id => rt.state.bots[id]?.sessionId,
    warn: () => {},
  }
  install(rt)
  return { pre: preHandlers[0], exec: execHandlers[0], ctx }
}

test('schedule_delete enforces same-owner isolation and unowned Bot sessions fail closed (#4908)', async () => {
  const { pre, exec, ctx } = setup()
  try {
    // 1) Bot1 cannot delete Bot2's task via schedule_delete
    const crossDel = await pre(
      { name: 'schedule_delete', agent: { id: 'bot1-chat' }, arguments: { id: 't-bot2' } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(crossDel.kind, 'deny')
    assert.match(crossDel.reason, /belongs to another chat/)

    // 2) Bot1 can delete its own task
    const ownDel = await pre(
      { name: 'schedule_delete', agent: { id: 'bot1-chat' }, arguments: { id: 't-bot1' } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(ownDel.kind, 'allow')

    // 3) Unowned Bot session fails closed on create/edit/view/delete in pre-execute
    for (const tool of ['schedule_create', 'schedule_edit', 'schedule_view', 'schedule_delete']) {
      const dec = await pre(
        { name: tool, agent: { id: 'unowned-bot-sess' }, arguments: { id: 't-bot1' } },
        async () => ({ kind: 'allow' }),
      )
      assert.equal(dec.kind, 'deny', `${tool} must deny unowned bot session`)
      assert.match(dec.reason, /no scheduled-task owner/)
    }

    // 4) Unowned Bot session gets empty schedule_list without calling next()
    let nextCalled = false
    const listRes = await exec(
      { name: 'schedule_list', agent: { id: 'unowned-bot-sess' }, arguments: { limit: 10, offset: 0 } },
      async () => { nextCalled = true; return { isError: false, value: { items: [{ id: 'leak' }] } } },
    )
    assert.equal(nextCalled, false)
    assert.deepEqual(listRes, { isError: false, value: { items: [], shown: 0, total: 0, limit: 10, offset: 0 } })
  } finally {
    await ctx.dispose()
  }
})
