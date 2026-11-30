// Permissions. A Bot's permission preset is its own: kept on the Bot and set on every
// Session it speaks from, so a fresh part or a new group Session keeps it. A group may
// set one preset for all its members there, in place of each member's own, as it may
// set one working folder.
import { publishCursorPermission } from './local-agents/cursor-policy.js'
import { activeTasksOf } from './threads.js'

// DSH offers Auto review for the current Session only, so neither a Bot nor a group keeps it.
const SESSION_ONLY = 'auto'

export function install(rt) {
  const { ctx } = rt

  const presets = () => ctx.get?.('permissionPresets')

  // The presets DSH offers, or undefined when the profile has none.
  function permissionCatalog() {
    const service = presets()
    if (service === undefined) return undefined
    const { options, defaultPreset } = service.catalog()
    return { options: options.filter(option => option.value !== SESSION_ONLY), defaultPreset }
  }

  const roomOfSession = sessionId => rt.roomOf(rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)

  // `name` may be a function: it is read once the agent resolves, so a change asked
  // for while the resolve ran wins over the one still being applied.
  async function setPreset(sessionId, name, requireDurability = false) {
    const agent = await rt.resolveAgent(sessionId)
    const wanted = typeof name === 'function' ? name() : name
    if (wanted) {
      const service = presets()
      service.set(agent.session, wanted)
      publishCursorPermission(sessionId, () => service.current(agent.session))
      if (requireDurability && await ctx.get('sessions')?.flush(agent.session) !== true) {
        throw new Error('The Session permission could not be confirmed on disk.')
      }
    }
    return wanted
  }

  // Sets the preset on one of the Bot's Sessions: its group's there, else its own; a Bot
  // without one keeps DSH's default. `room` is for a group Session not indexed yet.
  // Returns the preset it set, or undefined when it set none.
  async function applyPermission(bot, sessionId, room = roomOfSession(sessionId)) {
    const name = () => room?.permission ?? bot.permission
    if (presets() === undefined || !name()) return
    return setPreset(sessionId, name)
  }

  function checkPreset(name, whose) {
    const service = presets()
    if (service === undefined) throw new Error('Permissions are not available in this DeepSeek Harness')
    const wanted = String(name ?? '').trim()
    if (wanted === SESSION_ONLY) throw new Error(`Auto review applies to one Session only and cannot be ${whose} permission`)
    service.resolve(wanted)
    return wanted
  }

  const changingPermission = new WeakSet()
  const cleanBotPermission = name => checkPreset(name, 'a Bot\'s')

  // A team save records the request before a Session may change. A leftover
  // request after a crash never becomes the Bot's confirmed permission.
  // Also synchronize any offline-updated Bot/Room permission onto existing DSH Sessions on load.
  ctx.on?.('agent/created', async ({ agent }) => {
    await rt.load()
    const id = agent.session.id
    const bot = rt.botOf(rt.selfOf(id))
    if (!bot || changingPermission.has(bot)) return
    const explicit = roomOfSession(id)?.permission ?? bot.permission
    if (bot.pendingPermission === undefined && explicit === undefined) return
    const service = presets()
    if (service === undefined) {
      if (bot.pendingPermission !== undefined) throw new Error('The Bot permission is unconfirmed and the permission service is unavailable.')
      return
    }
    const confirmed = explicit ?? service.catalog().defaultPreset
    if (bot.pendingPermission !== undefined || service.current?.(agent.session) !== confirmed) {
      service.set(agent.session, confirmed)
    }
    publishCursorPermission(id, () => service.current(agent.session))
  })

  async function setPermission(bot, name, fields) {
    const wanted = cleanBotPermission(name)
    const previous = bot.permission
    const saveProfile = next => rt.save({ required: true, profile: { bot, fields: next } })
    const stillOwner = () => rt.botOf(bot.id) === bot && bot.pendingPermission === wanted
    const ownSessions = () => [
      rt.chatOf(bot.id),
      ...activeTasksOf(bot).filter(task => task.roomId === undefined).map(task => task.sessionId),
    ].filter((sessionId, index, list) => sessionId !== undefined && list.indexOf(sessionId) === index)
    const groupSessions = () => [
      ...rt.groupSessionsOf(bot.id),
      ...activeTasksOf(bot).filter(task => task.roomId !== undefined).map(task => task.sessionId),
    ].filter((sessionId, index, list) => sessionId !== undefined && list.indexOf(sessionId) === index)
    const apply = async value => {
      const failures = []
      const own = ownSessions()
      const sessions = [
        ...own,
        ...groupSessions().filter(id => !own.includes(id) && !roomOfSession(id)?.permission),
      ]
      const requireDurability = ctx.get?.('sessions')?.flush !== undefined
      for (const id of sessions) {
        try {
          await setPreset(id, () => {
            if (!stillOwner()) throw new Error('The Bot permission request lost its original owner.')
            const service = presets()
            return roomOfSession(id)?.permission ?? value ?? service.catalog().defaultPreset
          }, requireDurability)
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length) throw failures[0]
    }
    changingPermission.add(bot)
    try {
      await saveProfile({ pendingPermission: wanted })
      try {
        await apply(wanted)
        if (!stillOwner()) throw new Error('The Bot permission request lost its original owner.')
        await saveProfile({ ...fields, permission: wanted, pendingPermission: undefined })
      } catch (cause) {
        let restored = false
        if (stillOwner()) {
          try {
            await apply(previous)
            await saveProfile({ pendingPermission: undefined })
            restored = true
          } catch (error) {
            rt.warn('ds-bot: confirmed permission for %s could not be restored durably: %s', bot.name, error)
          }
        }
        throw Object.assign(new Error(restored
          ? 'The permission was not changed. The previous permission was restored.'
          : 'The permission change did not complete. The previous setting remains the confirmed value.', { cause }),
          { code: 'bot/permission-application-unconfirmed' })
      }
    } finally {
      changingPermission.delete(bot)
    }
  }

  // A group's preset, or null when each member uses its own.
  const cleanRoomPermission = name => (name === null || name === '' ? null : checkPreset(name, 'a group\'s'))

  // Members' Sessions in the group change now; a member that has none there yet gets the
  // group's preset when its first turn there makes one. Returns whether it changed.
  async function setRoomPermission(room, name) {
    const wanted = cleanRoomPermission(name) ?? undefined
    if (wanted === room.permission) return false
    if (wanted === undefined) delete room.permission
    else room.permission = wanted
    const service = presets()
    if (service === undefined) return true
    for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) {
      const bot = rt.botOf(botId)
      if (bot === undefined) continue
      // A member without a preset of its own goes back to the default its Session started on.
      await setPreset(sessionId, () => room.permission ?? bot.permission ?? service.catalog().defaultPreset)
        .catch(error => rt.warn('ds-bot: permission for %s in %s not applied: %s', bot.name, room.name, error))
    }
    for (const botId of room.members ?? []) {
      const bot = rt.botOf(botId)
      if (bot === undefined) continue
      for (const task of activeTasksOf(bot)) {
        if (task.roomId !== room.id) continue
        await setPreset(task.sessionId, () => room.permission ?? bot.permission ?? service.catalog().defaultPreset)
          .catch(error => rt.warn('ds-bot: permission for task %s of %s in %s not applied: %s', task.id, bot.name, room.name, error))
      }
    }
    return true
  }

  Object.assign(rt, { permissionCatalog, applyPermission, cleanBotPermission, setPermission, cleanRoomPermission, setRoomPermission })
}
