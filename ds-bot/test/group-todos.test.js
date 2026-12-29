import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// The team of test/sections.test.js: three Bots and one existing group, so the to-do
// list has to work on a room that was saved before it existed.
const baseTeam = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
    writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Copy', instructions: '', createdAt: 2 },
    editor: { id: 'editor', sessionId: 'editor', name: 'Editor', role: 'Video', instructions: '', createdAt: 3 },
  },
  rooms: {
    r1: { id: 'r1', sessionId: 'r1', name: 'Video Room', named: true, members: ['chief', 'writer', 'editor'], admin: 'chief', mode: 'admin', notice: '', createdAt: 4 },
    r2: { id: 'r2', sessionId: 'r2', name: 'Other Room', named: true, members: ['chief', 'writer'], admin: 'chief', mode: 'admin', notice: '', createdAt: 5 },
  },
})

function start(saved, existingHome) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-todos-'))
  if (saved !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(saved))
  const ctx = fakeContext()
  let sessions = 0
  Object.assign(ctx, {
    workspaceRegistry: {
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const tool = name => rt.teamTools.find(entry => entry.name === name)
  const exec = id => ({ agent: { id, session: { id } } })
  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, tool, exec, stop, home, rt }
}

const todosOf = async (call, id = 'r1') => (await call('state', {})).value.rooms.find(room => room.id === id)?.todos

test('add, list and check share one list between the members', async (t) => {
  const { call, tool, exec, stop } = start(baseTeam())
  t.after(stop)
  // The room comes from a state.json written before to-do lists existed.
  assert.equal(await todosOf(call), undefined)

  const added = await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: '  Buy   props ' }, exec('chief'))
  assert.match(added, /^Added "Buy props" to the shared to-do list of "Video Room" \(1 open, todo [0-9a-f]{8}\)\.$/)
  let todos = await todosOf(call)
  assert.equal(todos.length, 1)
  assert.equal(todos[0].text, 'Buy props')
  assert.equal(todos[0].done, false)
  assert.equal(todos[0].createdBy, 'chief')
  const id = todos[0].id

  // Another member reads the same list, and a member ticks it by the short id.
  const listed = await tool('group_todo').execute({ group: 'Video Room', action: 'list' }, exec('writer'))
  assert.match(listed, /^Shared to-do list of "Video Room" \(1 open, 0 done\):$/m)
  assert.match(listed, new RegExp(`^- \\[ \\] Buy props \\(todo ${id.slice(0, 8)}\\)$`, 'm'))
  const ticked = await tool('group_todo').execute({ group: 'Video Room', action: 'check', id: id.slice(0, 8) }, exec('writer'))
  assert.match(ticked, /^Ticked "Buy props" \(0 open\)\.$/)
  todos = await todosOf(call)
  assert.equal(todos[0].done, true)
  assert.equal(todos[0].doneBy, 'writer')
  assert.equal(typeof todos[0].doneAt, 'number')

  // Ticking twice is not an error, so two members can act on the same row.
  assert.match(await tool('group_todo').execute({ group: 'Video Room', action: 'check', id }, exec('editor')), /^Ticked /)
  const unticked = await tool('group_todo').execute({ group: 'Video Room', action: 'check', id, done: false }, exec('editor'))
  assert.match(unticked, /^Unticked "Buy props" \(1 open\)\.$/)
  todos = await todosOf(call)
  assert.equal(todos[0].done, false)
  assert.equal(todos[0].doneAt, undefined)
  assert.equal(todos[0].doneBy, undefined)
})

test('a member of another group cannot read or change this list, but a Main Bot can', async (t) => {
  const { call, tool, exec, stop } = start(baseTeam())
  t.after(stop)
  // Editor is in Video Room but not in Other Room, and is not a Main Bot.
  await assert.rejects(tool('group_todo').execute({ group: 'Other Room', action: 'add', text: 'Nope' }, exec('editor')),
    { message: 'No group chat called "Other Room" that you can see. Groups: "Video Room".' })

  assert.equal((await call('set-main', { id: 'editor', main: true })).ok, true)
  const added = await tool('group_todo').execute({ group: 'Other Room', action: 'add', text: 'Main Bot item' }, exec('editor'))
  assert.match(added, /^Added "Main Bot item"/)
  assert.equal((await todosOf(call, 'r2')).length, 1)
  assert.equal((await todosOf(call, 'r1')), undefined)
})

test('the details endpoint ticks one item and refuses unknown rooms and ids', async (t) => {
  const { call, tool, exec, stop } = start(baseTeam())
  t.after(stop)
  await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Ship the cut' }, exec('chief'))
  const id = (await todosOf(call))[0].id

  const ticked = await call('room-todo', { roomId: 'r1', id, done: true })
  assert.equal(ticked.ok, true)
  assert.equal(ticked.value.item.done, true)
  assert.equal(ticked.value.todos[0].done, true)

  const unknownRoom = await call('room-todo', { roomId: 'nope', id, done: true })
  assert.equal(unknownRoom.ok, false)
  assert.equal(unknownRoom.error.message, 'Unknown group chat')

  const unknownItem = await call('room-todo', { roomId: 'r1', id: 'deadbeef', done: true })
  assert.equal(unknownItem.ok, false)
  assert.equal(unknownItem.error.message, 'That to-do is no longer on the list.')

  const unticked = await call('room-todo', { roomId: 'r1', id, done: false })
  assert.equal(unticked.ok, true)
  assert.equal(unticked.value.item.done, false)
})

test('concurrent adds keep every item', async (t) => {
  const { call, tool, exec, stop } = start(baseTeam())
  t.after(stop)
  const texts = Array.from({ length: 8 }, (_, index) => `Item ${index}`)
  const outputs = await Promise.all(texts.map((text, index) => tool('group_todo').execute({ group: 'Video Room', action: 'add', text }, exec(index % 2 === 0 ? 'chief' : 'writer'))))
  for (const output of outputs) assert.match(output, /^Added /)
  const todos = await todosOf(call)
  assert.equal(todos.length, texts.length)
  assert.deepEqual(todos.map(item => item.text).sort(), texts.sort())
})

test('the list shows open items first and done ones last', async (t) => {
  const { tool, exec, stop } = start({
    ...baseTeam(),
    rooms: {
      r1: {
        ...baseTeam().rooms.r1,
        todos: [
          { id: 'aaaaaaaa-1', text: 'Done first', done: true, createdAt: 1 },
          { id: 'bbbbbbbb-2', text: 'Open second', done: false, createdAt: 2 },
          { id: 'cccccccc-3', text: 'Open third', done: false, createdAt: 3 },
        ],
      },
    },
  })
  t.after(stop)
  const listed = await tool('group_todo').execute({ group: 'Video Room', action: 'list' }, exec('chief'))
  assert.equal(listed, [
    'Shared to-do list of "Video Room" (2 open, 1 done):',
    '- [ ] Open second (todo bbbbbbbb)',
    '- [ ] Open third (todo cccccccc)',
    '- [x] Done first (todo aaaaaaaa)',
  ].join('\n'))
})

test('group_todo accepts exactly 200 normalized UTF-16 units and rejects longer input without changing the list', async t => {
  const { call, tool, exec, stop } = start(baseTeam())
  t.after(stop)
  const add = text => tool('group_todo').execute({ group: 'Video Room', action: 'add', text }, exec('chief'))
  const line = '文'.repeat(197) + ' ' + '📚'
  const raw = '  ' + '文'.repeat(197) + '\n\t📚  '
  assert.equal(line.length, 200)
  assert.match(await add(raw), /^Added /)
  const saved = await todosOf(call)
  assert.equal(saved[0].text, line)
  await assert.rejects(add('📚'.repeat(101)), /at most 200 UTF-16 code units.*received 202/)
  await assert.rejects(add(line + 'x'), /at most 200 UTF-16 code units.*received 201/)
  assert.deepEqual(await todosOf(call), saved)
})

test('the list stops at 100 items, and each item stays one short line', async (t) => {
  const seeded = baseTeam()
  seeded.rooms.r1.todos = Array.from({ length: 99 }, (_, index) => ({ id: `t${index}`, text: `Item ${index}`, done: false, createdAt: index }))
  const { call, tool, exec, stop } = start(seeded)
  t.after(stop)

  assert.match(await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Last one' }, exec('chief')), /^Added "Last one"/)
  const add = text => tool('group_todo').execute({ group: 'Video Room', action: 'add', text }, exec('chief'))
  await assert.rejects(add('One too many'), { message: 'Could not change the to-do list of "Video Room": The shared to-do list is full (100). Remove one or clear the completed items.' })
  assert.equal((await todosOf(call)).length, 100)

  await assert.rejects(add('x'.repeat(201)), { message: 'Could not change the to-do list of "Video Room": Use at most 200 UTF-16 code units after whitespace normalization (received 201).' })
  await assert.rejects(add('   '), { message: 'Could not change the to-do list of "Video Room": Write the to-do first.' })
})

test('remove deletes one item and clear drops only the completed ones', async (t) => {
  const { call, tool, exec, stop, home } = start({
    ...baseTeam(),
    rooms: {
      r1: {
        ...baseTeam().rooms.r1,
        todos: [
          { id: 'abcdef00-1', text: 'Keep open', done: false, createdAt: 1, createdBy: 'chief' },
          { id: 'abcdef11-2', text: 'Also open', done: false, createdAt: 2 },
          { id: 'zzzzzzzz-3', text: 'Done one', done: true, createdAt: 3, doneBy: 'writer' },
          { id: 'yyyyyyyy-4', text: 'Done two', done: true, createdAt: 4 },
        ],
      },
    },
  })
  t.after(stop)

  const remove = id => tool('group_todo').execute({ group: 'Video Room', action: 'remove', id }, exec('writer'))
  await assert.rejects(remove('abcdef'), { message: 'Several to-dos start with "abcdef". Use a longer id.' })
  await assert.rejects(remove('deadbeef'), { message: 'No to-do with id "deadbeef" on the list.' })
  assert.equal((await todosOf(call)).length, 4)

  const removed = await tool('group_todo').execute({ group: 'Video Room', action: 'remove', id: 'abcdef00' }, exec('writer'))
  assert.equal(removed, 'Removed "Keep open" from the shared to-do list of "Video Room" (1 open).')
  let todos = await todosOf(call)
  assert.deepEqual(todos.map(item => item.text), ['Also open', 'Done one', 'Done two'])

  // Editor is in Video Room, and not in Other Room.
  await assert.rejects(tool('group_todo').execute({ group: 'Other Room', action: 'remove', id: 'abcdef11' }, exec('editor')),
    /No group chat called "Other Room"/)

  const cleared = await tool('group_todo').execute({ group: 'Video Room', action: 'clear' }, exec('editor'))
  assert.equal(cleared, 'Cleared 2 completed to-dos from "Video Room" (1 open).')
  todos = await todosOf(call)
  assert.equal(todos.length, 1)
  assert.equal(todos[0].text, 'Also open')
  assert.equal(todos[0].done, false)

  const again = await tool('group_todo').execute({ group: 'Video Room', action: 'clear' }, exec('chief'))
  assert.equal(again, 'No completed to-dos to clear on "Video Room" (1 open).')
  assert.equal((await todosOf(call)).length, 1)

  // One completed item uses the singular, and the deletion is what state.json keeps.
  await tool('group_todo').execute({ group: 'Video Room', action: 'check', id: todos[0].id }, exec('chief'))
  const one = await tool('group_todo').execute({ group: 'Video Room', action: 'clear' }, exec('chief'))
  assert.equal(one, 'Cleared 1 completed to-do from "Video Room" (0 open).')
  assert.equal((await todosOf(call)).length, 0)
  const saved = readFileSync(join(home, 'state.json'), 'utf8')
  assert.equal(saved.includes('Keep open'), false)
  assert.equal(saved.includes('Done one'), false)
  assert.equal(saved.includes('Also open'), false)
})

test('a full list accepts another item after one is removed or the completed ones are cleared', async (t) => {
  const seeded = baseTeam()
  seeded.rooms.r1.todos = [
    ...Array.from({ length: 98 }, (_, index) => ({ id: `open-${index}`, text: `Open ${index}`, done: false, createdAt: index })),
    { id: 'done-aaaaaaaa', text: 'Done A', done: true, createdAt: 98 },
    { id: 'done-bbbbbbbb', text: 'Done B', done: true, createdAt: 99 },
  ]
  const { call, tool, exec, stop } = start(seeded)
  t.after(stop)

  await assert.rejects(tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'One too many' }, exec('chief')),
    { message: 'Could not change the to-do list of "Video Room": The shared to-do list is full (100). Remove one or clear the completed items.' })

  const cleared = await tool('group_todo').execute({ group: 'Video Room', action: 'clear' }, exec('writer'))
  assert.equal(cleared, 'Cleared 2 completed to-dos from "Video Room" (98 open).')
  assert.equal((await todosOf(call)).length, 98)
  assert.match(await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'After clear' }, exec('chief')), /^Added "After clear"/)

  // Fill the last open slot, then free one by removing a single row.
  assert.match(await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Last slot' }, exec('chief')), /^Added "Last slot"/)
  await assert.rejects(tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Still full' }, exec('chief')), /The shared to-do list is full \(100\)/)
  const removed = await tool('group_todo').execute({ group: 'Video Room', action: 'remove', id: 'open-0' }, exec('writer'))
  assert.match(removed, /^Removed "Open 0"/)
  assert.match(await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'After remove' }, exec('chief')), /^Added "After remove"/)
  const todos = await todosOf(call)
  assert.equal(todos.length, 100)
  assert.equal(todos.some(item => item.text === 'Open 0'), false)
  assert.equal(todos.some(item => item.text === 'After remove'), true)
})

test('the details endpoint removes one item and clears completed ones', async (t) => {
  const { call, tool, exec, stop } = start(baseTeam())
  t.after(stop)
  await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Keep' }, exec('chief'))
  await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Drop me' }, exec('writer'))
  await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Finished' }, exec('editor'))
  const todos = await todosOf(call)
  const drop = todos.find(item => item.text === 'Drop me')
  const finished = todos.find(item => item.text === 'Finished')
  await call('room-todo', { roomId: 'r1', id: finished.id, done: true })

  const removed = await call('room-todo', { roomId: 'r1', id: drop.id, action: 'remove' })
  assert.equal(removed.ok, true)
  assert.equal(removed.value.item.text, 'Drop me')
  assert.equal(removed.value.todos.some(item => item.id === drop.id), false)

  const unknown = await call('room-todo', { roomId: 'r1', id: drop.id, action: 'remove' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.message, 'That to-do is no longer on the list.')

  const cleared = await call('room-todo', { roomId: 'r1', action: 'clear' })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.value.removed, 1)
  assert.deepEqual(cleared.value.todos.map(item => item.text), ['Keep'])

  const none = await call('room-todo', { roomId: 'r1', action: 'clear' })
  assert.equal(none.ok, true)
  assert.equal(none.value.removed, 0)
  assert.deepEqual(none.value.todos.map(item => item.text), ['Keep'])

  const unknownRoom = await call('room-todo', { roomId: 'nope', action: 'clear' })
  assert.equal(unknownRoom.ok, false)
  assert.equal(unknownRoom.error.message, 'Unknown group chat')
})

test('deleting the group deletes its list with the rest of the room', async (t) => {
  const { call, tool, exec, stop, home } = start(baseTeam())
  t.after(stop)
  await tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Only in this room' }, exec('chief'))
  const deleted = await tool('delete_group').execute({ group: 'Video Room' }, exec('chief'))
  assert.match(deleted, /^Deleted "Video Room"\./)

  const state = (await call('state', {})).value
  assert.equal(state.rooms.some(room => room.id === 'r1'), false)
  assert.equal(JSON.stringify(state).includes('Only in this room'), false)
  const saved = readFileSync(join(home, 'state.json'), 'utf8')
  assert.equal(saved.includes('Only in this room'), false)
})

test('the list survives a reload of the same state.json', async (t) => {
  const first = start(baseTeam())
  await first.tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Keep me' }, first.exec('chief'))
  await first.stop({ keep: true })
  const second = start(undefined, first.home)
  t.after(() => second.stop())
  const todos = await todosOf(second.call)
  assert.equal(todos.length, 1)
  assert.equal(todos[0].text, 'Keep me')
})

test('review13 a rejected save followed by retry creates a single row', async t => {
  const { rt, tool, exec, stop, call } = start(baseTeam())
  t.after(stop)
  await rt.load()
  await rt.save({ required:true })
  const save = rt.save
  const add = () => tool('group_todo').execute({ group: 'Video Room', action: 'add', text: 'Check the report' }, exec('chief'))
  let fails = 0
  rt.save = async (...args) => {
    if (rt.roomOf('r1').todos?.length && fails++ === 0) throw new Error('synthetic save failure')
    return save(...args)
  }
  await assert.rejects(add(), /synthetic save failure/)
  assert.equal(fails, 1)
  rt.save = save
  assert.match(await add(), /^Added /)
  assert.equal((await todosOf(call)).length, 1)
})

test('review13 reject check remove and clear without changing the stored list, then keep a subsequent concurrent addition', async t => {
  const seed = baseTeam()
  seed.rooms.r1.todos = [
    { id:'a', text:'One', done:false, createdAt:1 },
    { id:'b', text:'Two', done:true, doneAt:2, createdAt:2 },
  ]
  const { rt, stop, home } = start(seed)
  t.after(stop)
  await rt.load()
  await rt.save({ required:true })
  const save = rt.save
  const original = structuredClone(rt.roomOf('r1').todos)
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms.r1.todos
  rt.save = async () => { throw new Error('synthetic save failure') }
  for (const operation of [
    () => rt.setRoomTodoDone('r1','a',true,'chief'),
    () => rt.removeRoomTodo('r1','a'),
    () => rt.clearDoneRoomTodos('r1'),
  ]) {
    await assert.rejects(operation(), /synthetic save failure/)
    assert.deepEqual(rt.roomOf('r1').todos, original)
    assert.deepEqual(saved(), original)
  }
  let first = true
  rt.save = async (...args) => {
    if (!first) return save(...args)
    first = false
    await new Promise(resolve => setImmediate(resolve))
    throw new Error('synthetic save failure')
  }
  const results = await Promise.allSettled([rt.addRoomTodo('r1','Failed'), rt.addRoomTodo('r1','Kept')])
  assert.deepEqual(results.map(r => r.status), ['rejected','fulfilled'])
  assert.deepEqual(saved().map(row => row.text), ['One','Two','Kept'])
  assert.deepEqual(rt.roomOf('r1').todos, saved())
})
