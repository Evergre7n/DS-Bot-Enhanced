import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cancelRoomAgent } from '../src/host/room-stop.js'

test('a shared group stop leaves retained Direct requests and cold recovery controls from other work alone', () => {
  const info = { role: 'room', roomId: 'a', exchangeId: 'group-request' }
  const stopped = []
  const agent = {
    directRequests: new Map([['active', { routing: { info } }]]),
    inbox: { nextTurn: [], nextStep: [] },
    cancel: (cause, options) => stopped.push({ cause, options }),
  }
  const stop = () => cancelRoomAgent(agent, { kind: 'user' }, true, 'a', 'group-request')
  agent.directRequests.set('elsewhere', { routing: { info: { kind: 'user' } } })
  assert.throws(stop, /retained request/)
  agent.directRequests.delete('elsewhere')
  agent.inbox.nextTurn.push({ source: { directRequest: { version: 1, state: 'crash-held' } } })
  assert.throws(stop, /retained request/)
  assert.deepEqual(stopped, [])
  agent.inbox.nextTurn.length = 0
  stop()
  assert.deepEqual(stopped, [{ cause: { kind: 'user' }, options: { keepInbox: true } }])
})
