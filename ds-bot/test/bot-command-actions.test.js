import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The client module imports the icon set (a React module) and the interface copy; bundle
// it with a React stand-in, as the composer's own client tests do.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/command-actions.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react'],
})
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => (name === 'react' ? { createElement: () => null } : {}),
})
const { installCommandActions, commandEntries, SCHEDULED_TASK } = module.exports

const bot = { id: 'a', name: 'A' }
const room = { id: 'r1', name: 'G', members: ['a'], admin: 'a' }
const rosterOf = () => ({
  getSnapshot: () => ({
    byId: { a: bot, 'a-part': bot },
    roomsById: { r1: room, 'r1-part': room },
  }),
})

const calls = []
const actions = {
  openSettings: (...args) => calls.push(['settings', ...args]),
  composeGoal: id => calls.push(['goal', id]),
}

test('the scheduled-task action exists for a Bot chat and a group chat, and for nothing else', () => {
  const { contributions, decorations } = commandEntries({ roster: rosterOf(), actions })
  assert.equal(contributions.length, 1)
  assert.equal(decorations.length, 1)
  const [schedule] = contributions
  assert.equal(schedule.name, SCHEDULED_TASK)
  assert.equal(schedule.available({ sessionId: 'a' }), true)
  assert.equal(schedule.available({ sessionId: 'a-part' }), true)
  assert.equal(schedule.available({ sessionId: 'r1' }), true)
  assert.equal(schedule.available({ sessionId: 'r1-part' }), true)
  assert.equal(schedule.available({ sessionId: 'plain-dsh-agent' }), false)
  assert.equal(typeof schedule.label(), 'string')
  assert.equal(typeof schedule.description(), 'string')
})

test('picking the scheduled-task action opens this chat\u2019s scheduled tasks', () => {
  calls.length = 0
  const { contributions } = commandEntries({ roster: rosterOf(), actions })
  contributions[0].ui.run({ sessionId: 'a' })
  contributions[0].ui.run({ sessionId: 'r1' })
  assert.deepEqual(calls, [['settings', 'schedules', 'bot:a'], ['settings', 'schedules', 'room:r1']])
})

test('a bare /goal in a group chat opens the group goal, and a Bot chat is left to the host', () => {
  calls.length = 0
  const { decorations } = commandEntries({ roster: rosterOf(), actions })
  const [goal] = decorations
  assert.equal(goal.name, 'goal')
  assert.equal(goal.available({ sessionId: 'r1' }), true)
  assert.equal(goal.available({ sessionId: 'r1-part' }), true)
  assert.equal(goal.available({ sessionId: 'a' }), false)
  goal.ui.run({ sessionId: 'r1' })
  assert.deepEqual(calls, [['goal', 'r1']])
})

test('the install registers one contribution, one decoration, and wraps /model and /permission for team chats', async () => {
  const registrations = []
  const updated = []
  const liveContributions = new Map([
    ['model', {
      name: 'model',
      available: () => true,
      ui: {
        kind: 'popupSelect',
        options: async () => [{ id: 'raw/dsh', label: 'Raw DSH' }],
        onSelect: async (opt) => { updated.push(['raw-model', opt.id]) },
      },
    }],
  ])
  const liveDecorations = new Map([
    ['permission', {
      name: 'permission',
      available: () => true,
      ui: {
        kind: 'popupSelect',
        options: async () => [
          { id: 'auto', label: 'Auto' },
          { id: 'workspace-write', label: 'Workspace write' },
        ],
        onSelect: async (opt) => { updated.push(['raw-perm', opt.id]) },
      },
    }],
  ])
  const teamRoster = {
    getSnapshot: () => ({
      byId: { a: { id: 'a', name: 'A', model: 'custom-gw/flash', permission: 'workspace-write' }, 'a-part': { id: 'a', name: 'A', model: 'custom-gw/flash' } },
      roomsById: { r1: room, 'r1-part': room },
      models: [
        { ref: 'custom-gw/flash', id: 'flash', name: 'Flash', provider: 'custom-gw', providerName: 'CustomGW' },
        { ref: 'custom-gw/pro', id: 'pro', name: 'Pro', provider: 'custom-gw', providerName: 'CustomGW' },
      ],
    }),
  }
  const teamActions = {
    ...actions,
    updateBot: async (id, patch) => { updated.push(['update-bot', id, patch]) },
    updateRoom: async (id, patch) => { updated.push(['update-room', id, patch]) },
    showDetails: id => { updated.push(['show-details', id]) },
  }
  const ctx = {
    inject(services, callback) {
      assert.equal(services.length, 1)
      assert.equal(services[0], 'commandUi')
      const scope = {
        effect: execute => execute(),
        commandUi: {
          live: { contributions: liveContributions, decorations: liveDecorations },
          register: contribution => { registrations.push(['register', contribution.name]); return () => {} },
          decorate: decoration => { registrations.push(['decorate', decoration.name]); return () => {} },
        },
      }
      callback(scope)
      return { dispose() {} }
    },
  }
  installCommandActions(ctx, { roster: teamRoster, actions: teamActions })
  assert.deepEqual(registrations, [['register', 'scheduled-task'], ['decorate', 'goal']])

  // Bot chat /model routes to DS Bot updateBot, plain session routes to raw DSH
  const modelWrapped = liveContributions.get('model')
  const botOpts = await modelWrapped.ui.options({ sessionId: 'a' })
  assert.equal(botOpts.length, 2)
  assert.equal(botOpts[0].active, true)
  await modelWrapped.ui.onSelect({ id: 'custom-gw/pro' }, { sessionId: 'a' })
  await modelWrapped.ui.onSelect({ id: 'raw/dsh' }, { sessionId: 'plain-dsh' })

  // Bot chat /permission filters out session-only 'auto' and routes to updateBot
  const permWrapped = liveDecorations.get('permission')
  const permOpts = await permWrapped.ui.options({ sessionId: 'a' })
  assert.deepEqual(permOpts.map(o => o.id), ['workspace-write'])
  await permWrapped.ui.onSelect({ id: 'workspace-write' }, { sessionId: 'a' })

  assert.deepEqual(JSON.parse(JSON.stringify(updated)), [
    ['update-bot', 'a', { model: 'custom-gw/pro' }],
    ['raw-model', 'raw/dsh'],
    ['update-bot', 'a', { permission: 'workspace-write' }],
    ['show-details', 'a'],
  ])
})
