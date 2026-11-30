// DS Bot's own actions in the `/` menu of a Bot's chat and a group chat. The DSH
// command rows cannot be removed from that menu through the documented client API (the
// `/` source registry is global and offers no per-Session filtering); the host module
// `agent-commands.js` stops their raw execution there.
//
//   - Scheduled task (`/scheduled-task`) opens this chat's scheduled tasks.
//   - In a group chat, a bare `/goal` opens DS Bot's group goal instead of DSH's goal.
//   - In a Bot or group chat, `/model` and `/permission` route through DS Bot's durable
//     `updateBot` / `updateRoom` / `openSettings` contracts instead of mutating DSH's
//     raw session behind DS Bot's back or failing in `agent-commands.js`.
import { isLocalRoute, modelsFor, routeOf } from './agent-routes.js'
import { ClockIcon } from './icons.js'
import { t } from './i18n.js'

// The contribution name; DSH rejects a contribution whose name collides with a host
// command, so it is namespaced and unlikely to collide.
export const SCHEDULED_TASK = 'scheduled-task'

const modelLabelOf = model => (model.id === 'default' && isLocalRoute(model.ref) ? t('CLI default') : (model.name ?? model.ref))

export function botSlashModelUi({ roster, actions, fallbackUi }) {
  const botOf = sessionId => roster.getSnapshot().byId?.[sessionId]
  const roomOf = sessionId => roster.getSnapshot().roomsById?.[sessionId]
  const isTeam = sessionId => botOf(sessionId) !== undefined || roomOf(sessionId) !== undefined
  return {
    kind: 'popupSelect',
    searchMode: 'substring',
    searchLabels: () => (fallbackUi?.searchLabels?.() ?? {
      placeholder: t('Search models…'),
      empty: t('No models are set up in DeepSeek Harness yet.'),
      noResults: t('No matching models.'),
    }),
    async options(session, signal) {
      const sid = session?.sessionId
      if (!isTeam(sid)) return fallbackUi ? fallbackUi.options(session, signal) : []
      const room = roomOf(sid)
      if (room !== undefined) {
        const snap = roster.getSnapshot()
        const members = (room.members ?? []).map(id => snap.byId?.[id]).filter(Boolean)
        return [
          { id: '__bot_models__', label: t('Bot models'), detail: t('Change several Bots'), active: true },
          ...members.map(member => ({
            id: `bot:${member.id}`,
            label: member.name,
            detail: member.model ?? member.appliedModel ?? '',
            group: { name: t('Bots · {count}', { count: members.length }) },
          })),
        ]
      }
      const bot = botOf(sid)
      const initialRef = bot?.model ?? bot?.appliedModel
      if (isLocalRoute(initialRef) && actions.agentModels) {
        await Promise.resolve(actions.agentModels(routeOf(initialRef), true)).catch(() => {})
      } else if (actions.refreshModels) {
        await Promise.resolve(actions.refreshModels()).catch(() => {})
      }
      const snap = roster.getSnapshot()
      const freshBot = snap.byId?.[sid] ?? bot
      const current = freshBot?.model ?? freshBot?.appliedModel
      const available = modelsFor(snap.models ?? [], current).filter(entry => !entry.needsKey)
      if (available.length === 0) {
        return [{ id: '__open_models__', label: t('Models and API keys'), detail: t('Open model settings'), active: true }]
      }
      return available.map(entry => ({
        id: entry.ref,
        label: modelLabelOf(entry),
        detail: entry.ref,
        group: { name: entry.providerName ?? entry.provider ?? entry.ref.split('/')[0] },
        active: entry.ref === current,
      }))
    },
    async onSelect(option, session) {
      const sid = session?.sessionId
      if (!isTeam(sid)) return fallbackUi?.onSelect(option, session)
      if (option.id === '__bot_models__') {
        actions.openSettings?.('bot-models')
        return
      }
      if (option.id === '__open_models__') {
        actions.openSettings?.('models')
        return
      }
      if (option.id.startsWith('bot:')) {
        actions.openSettings?.('bots', option.id.slice(4))
        return
      }
      const bot = botOf(sid)
      if (bot !== undefined) {
        await actions.updateBot(bot.id, { model: option.id })
      }
    },
  }
}

export function botSlashPermissionUi({ roster, actions, fallbackUi }) {
  const botOf = sessionId => roster.getSnapshot().byId?.[sessionId]
  const roomOf = sessionId => roster.getSnapshot().roomsById?.[sessionId]
  const isTeam = sessionId => botOf(sessionId) !== undefined || roomOf(sessionId) !== undefined
  return {
    kind: 'popupSelect',
    async options(session, signal) {
      const sid = session?.sessionId
      if (!isTeam(sid)) return fallbackUi ? fallbackUi.options(session, signal) : []
      const target = roomOf(sid) ?? botOf(sid)
      const current = target?.permission ?? roster.getSnapshot().permissions?.defaultPreset
      const base = fallbackUi ? await fallbackUi.options(session, signal).catch(() => []) : []
      const filtered = base.filter(opt => opt.id !== 'auto')
      if (filtered.length > 0) {
        return filtered.map(opt => ({ ...opt, active: opt.id === current }))
      }
      const fallbackPresets = [
        { id: 'read-only', label: 'Read-only' },
        { id: 'workspace-write', label: 'Workspace write' },
        { id: 'danger-full-access', label: 'Full access' },
      ]
      return fallbackPresets.map(opt => ({ ...opt, active: opt.id === current }))
    },
    async onSelect(option, session) {
      const sid = session?.sessionId
      if (!isTeam(sid)) return fallbackUi?.onSelect(option, session)
      const room = roomOf(sid)
      if (room !== undefined) {
        await actions.updateRoom(room.id, { permission: option.id })
        actions.showDetails?.(sid)
        return
      }
      const bot = botOf(sid)
      if (bot !== undefined) {
        await actions.updateBot(bot.id, { permission: option.id })
        actions.showDetails?.(sid)
      }
    },
  }
}

function interceptLiveMapEntry(map, key, transform) {
  if (!map || typeof map.get !== 'function' || typeof map.set !== 'function') return () => {}
  let originals = new WeakMap()
  const rawSet = map.set.bind(map)
  const applyWrap = (entry) => {
    if (!entry || entry.__dsBotWrapped) return entry
    const wrapped = transform(entry)
    Object.defineProperty(wrapped, '__dsBotWrapped', { value: true, enumerable: false })
    originals.set(wrapped, entry)
    return wrapped
  }
  if (map.has(key)) {
    rawSet(key, applyWrap(map.get(key)))
  }
  map.set = (k, v) => rawSet(k, k === key ? applyWrap(v) : v)
  return () => {
    map.set = rawSet
    const cur = map.get(key)
    if (cur && originals.has(cur)) {
      rawSet(key, originals.get(cur))
    }
  }
}

export function commandEntries({ roster, actions }) {
  const entry = (sessionId) => {
    const snapshot = roster.getSnapshot()
    return snapshot.byId?.[sessionId] ?? snapshot.roomsById?.[sessionId]
  }
  const isRoom = sessionId => roster.getSnapshot().roomsById?.[sessionId] !== undefined
  const isBotSurface = sessionId => entry(sessionId) !== undefined
  return {
    contributions: [{
      name: SCHEDULED_TASK,
      label: () => t('Scheduled task'),
      description: () => t('Open the scheduled tasks of this chat'),
      icon: ClockIcon,
      available: session => isBotSurface(session?.sessionId),
      ui: {
        kind: 'action',
        run(session) {
          const target = entry(session?.sessionId)
          if (target !== undefined) actions.openSettings('schedules', `${isRoom(session.sessionId) ? 'room' : 'bot'}:${target.id}`)
        },
      },
    }],
    decorations: [{
      name: 'goal',
      available: session => isRoom(session?.sessionId),
      ui: {
        kind: 'action',
        run(session) {
          const room = roster.getSnapshot().roomsById?.[session?.sessionId]
          if (room !== undefined) actions.composeGoal(room.id)
        },
      },
    }],
  }
}

export function installCommandActions(ctx, { roster, actions }) {
  const isTeam = (sessionId) => {
    const snap = roster.getSnapshot()
    return snap.byId?.[sessionId] !== undefined || snap.roomsById?.[sessionId] !== undefined
  }
  return ctx.inject(['commandUi'], (scope) => {
    scope.effect(() => {
      const entries = commandEntries({ roster, actions })
      const live = scope.commandUi?.live
      const undoModel = interceptLiveMapEntry(live?.contributions, 'model', orig => ({
        ...orig,
        available: session => isTeam(session?.sessionId) || Boolean(orig.available?.(session)),
        ui: botSlashModelUi({ roster, actions, fallbackUi: orig.ui }),
      }))
      const undoPerm = interceptLiveMapEntry(live?.decorations, 'permission', orig => ({
        ...orig,
        available: session => isTeam(session?.sessionId) || Boolean(orig.available?.(session)),
        ui: botSlashPermissionUi({ roster, actions, fallbackUi: orig.ui }),
      }))
      const disposers = [
        undoModel,
        undoPerm,
        ...entries.contributions.map(contribution => scope.commandUi.register(contribution)),
        ...entries.decorations.map(decoration => scope.commandUi.decorate(decoration)),
      ]
      return () => {
        for (const dispose of disposers) {
          try { dispose?.() } catch { /* the fiber is going away */ }
        }
      }
    }, 'ds-bot: bot command actions')
  })
}
