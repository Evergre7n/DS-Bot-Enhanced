// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Roster: creating, changing, and deleting Bots and group chats, the Main Bot role, and
// the first Main Bot of a new team.
import { isProtectedBot } from './privacy.js'
import { openSessions } from './threads.js'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { MAX_AVATAR_IMAGE, ROOM_MAX_MEMBERS, ROOM_MODES, ROOM_NAME_MAX, ROOM_NOTICE_MAX, ROOM_TODO_MAX, ROOM_TODO_TEXT_MAX, SECTION_COLORS, SECTION_NAME_MAX } from './constants.js'
import { currentColor, isColor, normalize, unquote, splitRef } from './text.js'
import { nameProblem } from '../shared/mentions.js'
import { parseContextWindow } from '../shared/context-window.js'

const BROWSER_GRANT_KINDS = new Set(['post', 'upload', 'download', 'delete', '*'])
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/

// 解析显式配置的协同主 Bot 跨引擎切换白名单与隔离席位集合（仅认不可变 Bot ID，不按可变显示名授信）。
function parseConfiguredBotIdSet(stateList, envName) {
  const out = new Set()
  if (Array.isArray(stateList)) {
    for (const item of stateList) {
      if (typeof item === 'string' && item.trim() !== '') out.add(item.trim())
    }
  }
  const raw = process.env[envName]
  if (typeof raw === 'string' && raw.trim() !== '') {
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (trimmed !== '') out.add(trimmed)
    }
  }
  return out
}

function coordinatorCanSwitchEngine(state, actorId, targetId) {
  const allowed = parseConfiguredBotIdSet(state?.coordinatorEngineSwitchIds, 'DSBOT_COORDINATOR_ENGINE_SWITCH_IDS')
  if (!allowed.has(actorId)) return false
  const isolated = parseConfiguredBotIdSet(state?.isolatedBotIds, 'DSBOT_ISOLATED_BOT_IDS')
  return !isolated.has(targetId)
}

const OWN_RULES = 'Where your instructions say otherwise, follow them.'
const writeIn = language => `Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`
// The first Main Bot's greeting when the user wrote before it had a model that works.
const AFTER_USER = 'You were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet. Answer it now, and say in one short sentence that you run their Bot team.'

function cleanBrowserGrants(input) {
  if (input === null) return null
  if (!Array.isArray(input) || input.length > 50) throw new Error('Browser grants must be an array of at most 50 entries')
  const grants = []
  const seen = new Set()
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Each browser grant must have a site and kinds')
    }
    const until = entry.until
    if (until !== undefined) {
      if (typeof until !== 'number' || !Number.isFinite(until)) {
        throw new Error('Browser grant until must be a future epoch-millisecond timestamp')
      }
      if (until <= Date.now()) continue
    }
    const site = typeof entry.site === 'string' ? entry.site.trim().toLowerCase() : ''
    if (site !== '*' && !HOSTNAME.test(site)) throw new Error('Browser grant site must be * or a hostname')
    if (!Array.isArray(entry.kinds) || entry.kinds.length === 0
      || entry.kinds.some(kind => typeof kind !== 'string' || !BROWSER_GRANT_KINDS.has(kind))) {
      throw new Error('Browser grant kinds must be a non-empty subset of post, upload, download, delete, *')
    }
    const kinds = [...new Set(entry.kinds)].sort()
    const key = `${site}\0${kinds.join('\0')}\0${until ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    grants.push({ site, kinds, ...(until !== undefined ? { until } : {}) })
  }
  return grants
}

export function install(rt) {
  const { ctx, defaults, state } = rt

  let bootstrapping = null

  // The team folder is DS Bot's own: deleted, it is made again before a Session needs it.
  async function keepTeamFolder() {
    const team = rt.teamFolder()
    if (team !== undefined) await mkdir(team, { recursive: true }).catch(error => rt.warn('ds-bot: team folder %s not made again: %s', team, error))
    return team
  }

  async function ensureWorkspace() {
    if (state.workspaceId && ctx.workspaceRegistry.get(state.workspaceId)) {
      await keepTeamFolder()
      return state.workspaceId
    }
    const path = rt.defaultTeamFolder()
    await mkdir(path, { recursive: true })
    const workspace = await ctx.workspaceRegistry.resolveByPath(path) ?? await ctx.workspaceRegistry.create(path, 'DS Bot')
    state.workspaceId = workspace.id
    await rt.save()
    return workspace.id
  }

  // Under the PTC preset (DSH Desktop's default) a model may call only run_code, which
  // turns down the group_relay call that a group chat's Session is given. A Session
  // keeps the preset it is made with.
  async function botPreset() {
    const presets = ctx.get?.('agentPresets')
    if (presets === undefined) return {}
    const standard = (await presets.list()).some(preset => preset.id === 'standard' && preset.broken === undefined)
    return standard ? { agentPreset: 'standard' } : {}
  }

  // `dir` is a working folder outside the team workspace. Such a Session is made by cwd
  // alone, so it joins no DSH workspace and the user's own project lists stay as they are —
  // unless the folder is already registered as a workspace, which it then joins (#710).
  async function createSession(title, { dir, model, effort, permission } = {}) {
    // A Bot's tools run here too; while another dsh holds the team, a new Session would
    // belong to no saved Bot.
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
    const usable = dir !== undefined && await rt.isFolder(dir)
    if (dir !== undefined && !usable) rt.warn('ds-bot: the working folder %s is gone; %s starts in the team workspace', dir, title)
    const known = usable ? await ctx.workspaceRegistry.resolveByPath(dir) : undefined
    const place = known !== undefined ? { workspaceId: known.id } : usable ? { cwd: dir } : { workspaceId: await ensureWorkspace() }
    const { sessionId } = await ctx.sessionController.create({ ...place, ...await botPreset() })
    const agent = await rt.resolveAgent(sessionId)
    if (permission !== undefined) {
      try {
        ctx.get('permissionPresets').set(agent.session, permission)
      } catch (error) {
        await ctx.workspaceRegistry.archiveSession(sessionId)
          .catch(archiveError => rt.warn('ds-bot: permission cleanup for %s failed: %s', title, archiveError))
        throw error
      }
    }
    await ctx.sessionTitle.rename(agent.session, title)
    if (model !== undefined) {
      try {
        const route = { ...splitRef(model), ...(effort === undefined ? {} : { reasoningEffort: effort }) }
        if (typeof agent.model?.select === 'function') {
          await agent.model.select(route)
        } else {
          await rt.selectSessionModel(sessionId, route)
        }
      } catch (error) {
        await ctx.workspaceRegistry.archiveSession(sessionId)
          .catch(archiveError => rt.warn('ds-bot: initial model cleanup for %s failed: %s', title, archiveError))
        throw error
      }
    }
    return sessionId
  }

  function cleanAvatar(input) {
    if (input === null || typeof input !== 'object') return undefined
    const avatar = {}
    if (typeof input.shape === 'string' && /^[a-z][\w-]{0,31}$/.test(input.shape)) avatar.shape = input.shape
    if (typeof input.image === 'string') {
      if (!/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(input.image)) throw new Error('Avatar images must be PNG, JPEG, WebP, GIF, or SVG')
      if (input.image.length > MAX_AVATAR_IMAGE) throw new Error('Avatar image is too large')
      avatar.image = input.image
    }
    return Object.keys(avatar).length > 0 ? avatar : undefined
  }

  // A new Bot or group is written only after its Session is made, several awaits after
  // its name was checked. The name is held from the check until the create ends, so a
  // create or rename that runs meanwhile cannot take it too.
  const held = { bot: new Set(), room: new Set() }
  // deleteBot waits for the Bot's memory archive and running turns before removing it
  // from state.bots; while it is on its way out, no group or Bot change treats it as
  // alive, and a second deleteBot does not start.
  const deleting = new Set()
  const botDeleteHooks = []
  const liveBot = id => (deleting.has(id) ? undefined : rt.botOf(id))
  const isHeld = (kind, name) => held[kind].has(normalize(name))
  async function holdName(kind, name, work) {
    const key = normalize(name)
    if (key === '') return work()
    held[kind].add(key)
    try {
      return await work()
    } finally {
      held[kind].delete(key)
    }
  }
  const botNameTaken = name => rt.findBot(name) !== undefined || isHeld('bot', name)

  const freshName = (base) => {
    const stem = base.slice(0, 34)
    if (!botNameTaken(stem)) return stem
    let index = 2
    while (botNameTaken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  function cleanSectionName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX)
    if (next === '') throw new Error('Enter a section name')
    if ((state.sections ?? []).some(sec => sec.id !== selfId && normalize(sec.name) === normalize(next))) {
      throw new Error(`Another section is already called "${next}"`)
    }
    return next
  }

  function freshSectionName(base = 'New section') {
    const stem = unquote(base).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX - 4) || 'New section'
    const taken = name => (state.sections ?? []).some(sec => normalize(sec.name) === normalize(name))
    if (!taken(stem)) return stem
    let index = 2
    while (taken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  // Resolves a section by id (`sectionId`) or by name/id (`section`, creating one when
  // a new name is given); `null` or an empty string clears the entry's section.
  function resolveSectionInput({ section, sectionId }, { allowCreate = true } = {}) {
    if (section === undefined && sectionId === undefined) return undefined
    const raw = section !== undefined ? section : sectionId
    if (raw === null || raw === '' || /^(none|null|无|未分组)$/i.test(String(raw).trim())) return null
    const list = (state.sections ??= [])
    const byId = list.find(sec => sec.id === raw)
    if (byId !== undefined) return byId.id
    if (section === undefined) throw new Error('Unknown section')
    const byName = list.find(sec => normalize(sec.name) === normalize(raw))
    if (byName !== undefined) return byName.id
    const clean = cleanSectionName(raw)
    if (!allowCreate) return clean
    const created = { id: `sec-${randomUUID().slice(0, 8)}`, name: clean }
    list.push(created)
    return created.id
  }

  // `pickModel` leaves the model to the user: the chat opens on a model card, and the
  // greeting waits until a model is chosen. So does a Bot made when no model it can
  // run on is served.
  let privacyTopology = Promise.resolve()
  let copyBatch
  function withPrivacyTopology(work) {
    copyBatch = undefined
    const pending = privacyTopology.then(work)
    privacyTopology = pending.catch(() => {})
    return pending
  }

  function createBot(options) {
    return withPrivacyTopology(() => createBotInTopology(options))
  }

  async function createBotInTopology(options) {
    const cleanName = String(options.name ?? '').trim().slice(0, 40)
    const problem = nameProblem(cleanName)
    if (problem !== undefined) throw new Error(problem)
    if (botNameTaken(cleanName)) throw new Error(`A Bot named ${cleanName} already exists`)
    return holdName('bot', cleanName, () => buildBot(cleanName, options))
  }

  // Require the exact new session to be readable from its persistence backend before publishing its roster entry.
  async function ensureCreationJournal(id, failureMessage) {
    const persistence = ctx.get?.('sessionPersistence')
    const session = ctx.sessions?.get?.(id)
    if (persistence === undefined || session === undefined) return
    const persistenceIdentity = persistence?.identity
    if (!await ctx.sessions.flush(session)) {
      throw new Error(failureMessage)
    }
    const stored = await persistence.stat(id)
    if (ctx.sessions.get(id) !== session || ctx.get('sessionPersistence')?.identity !== persistenceIdentity
      || stored?.header?.id !== id || !(stored.sizeBytes > 0)) {
      throw new Error(failureMessage)
    }
  }

  async function buildBot(cleanName, { role = '', instructions = '', color, brief = '', createdBy, main = false, avatar, model, effort, contextWindow, workDir, copyOf, pickModel = false, section, sectionId, permission }) {
    const cleanAvatarValue = cleanAvatar(avatar)
    const parsedContextWindow = parseContextWindow(contextWindow)
    // The model is fixed at creation, so a later change of the DSH default leaves it alone.
    const modelRef = model ? await rt.resolveModel(model) : pickModel ? undefined : await rt.defaultBotModel()
    // A thinking level needs a model to resolve against; with none it would be dropped
    // silently, so the create fails before a Session is made.
    if (effort && modelRef === undefined) throw new Error('Pick a model before choosing a thinking level')
    // An explicit level wins; an explicit Default (null) picks the model's own
    // level; an untouched pick inherits the profile default's level.
    const effortId = modelRef === undefined ? undefined
      : effort === null || effort === '' ? undefined
      : (await rt.resolveEffort(modelRef, effort)) ?? await rt.defaultEffort(modelRef)
    const dir = workDir === undefined || workDir === null ? undefined : await rt.cleanWorkDir(workDir)
    const clash = dir === undefined ? undefined : await rt.privateClash(dir)
    if (clash) throw new Error(`${dir} is in or around the folder of ${clash.name}, a private Bot, so ${cleanName} cannot work there`)
    if (!main && (section !== undefined || sectionId !== undefined)) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    if (createdBy !== undefined && permission !== undefined) throw new Error("Only the user can select a new Bot's permissions")
    const preset = permission === undefined ? undefined : rt.cleanBotPermission(permission)
    const id = await createSession(cleanName, { dir, model: modelRef, effort: effortId, permission: preset })
    try {
      await ensureCreationJournal(id, 'The new Bot could not be saved')
      const resolvedSecId = !main ? resolveSectionInput({ section, sectionId }) : undefined
      state.bots[id] = {
        id,
        name: cleanName,
        role: String(role).trim().slice(0, 24),
        // A color is only stored when the user picks one; otherwise the id picks it.
        ...(isColor(currentColor(color)) ? { color: currentColor(color) } : {}),
        ...(cleanAvatarValue ? { avatar: cleanAvatarValue } : {}),
        ...(modelRef ? { model: modelRef } : {}),
        ...(effortId ? { effort: effortId } : {}),
        ...(parsedContextWindow !== undefined ? { contextWindow: parsedContextWindow } : {}),
        ...(preset !== undefined ? { permission: preset } : {}),
        ...(dir ? { workDir: dir } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        instructions: String(instructions).trim(),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
        capabilities: [],
        packs: [],
      }
      if (main) state.mainBotIds.push(id)
      const creator = rt.botOf(createdBy)
      const original = rt.botOf(copyOf)
      const language = rt.uiLanguage?.()
      // The kickoff arrives as a user message, so it outranks the Bot's instructions
      // unless it gives way to them, and it names no tool those instructions may rule out.
      const kickoff = main
        ? `You were just set up as the user's Main Bot. Greet the user in one or two short messages: say you will run their Bot team and that they can come to you for anything that needs a decision. Then ask in one short question what they want the team to help with first. ${writeIn(language)}`
        : original
          ? `The user just made you as a copy of ${original.name}: same job, fresh memory. Greet the user in one short message, then ask in one short question what this copy should focus on.`
          : creator
            ? `${creator.name} just created you for the user.${brief ? ` Why you exist: ${brief}` : ''}\nGreet the user in one short message, then ask in one short question where to start. Keep it brief.`
            : brief
              ? `The user just created you and sent this first message:\n\n${brief}\n\nIntroduce yourself in one short line, then help with it.`
              : 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.'
      const opener = `${kickoff}\n${OWN_RULES}`
      const text = !main && language ? `${opener}\nWrite in ${language}.` : opener
      const bot = state.bots[id]
      const greeting = { text, from: createdBy ?? null, ...(main ? { main: true } : {}) }
      // The Bot is saved by now; a failure here must not archive it in the catch below.
      const scopeTools = () => rt.resolveAgent(id)
        .catch(error => rt.warn('ds-bot: scoped tools for %s not applied: %s', cleanName, error))
      if (modelRef === undefined) {
        bot.kickoff = greeting
        await rt.save()
        // The Session was resolved before the Bot existed, so its scoped tools land now.
        await scopeTools()
        return bot
      }
      await rt.save()
      await scopeTools()
      // The greeting runs on the Bot's own model, once its provider is registered.
      // Reading the model catalog can throw: the greeting then goes out on the model
      // the Bot has, as a released greeting does. Nothing awaits this chain, so an
      // uncaught rejection here would end the host.
      void rt.waitForModel(bot)
        .then(
          () => rt.applyModel(bot).catch(error => rt.warn('ds-bot: model for %s not applied: %s', cleanName, error)),
          error => rt.warn('ds-bot: model for %s not ready, greeting on its current model: %s', cleanName, error),
        )
        .then(() => sendKickoff(bot, greeting))
        .catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', cleanName, error))
      return bot
    } catch (error) {
      // The Bot's Session was already made: archive it instead of leaving an orphan.
      delete state.bots[id]
      state.mainBotIds = state.mainBotIds.filter(other => other !== id)
      rt.chatOwners.delete(id)
      // A save that another change queued meanwhile still carries this Bot; a later
      // one writes the team without it.
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', cleanName, archiveError))
      throw error
    }
  }

  // Greetings sent, by Bot: one whose turn a key, a sign-in or a balance stops is held
  // again (turns.js), to go out once the user has fixed that.
  const sentKickoffs = new Map()
  function sendKickoff(bot, greeting) {
    // A greeting waiting for its model may still be waiting when the host goes away.
    if (rt.hostClosing?.() === true) return
    sentKickoffs.set(bot.id, greeting)
    const text = greeting.afterUser ? `${AFTER_USER} ${writeIn(rt.uiLanguage?.())}\n${OWN_RULES}` : greeting.text
    void rt.deliver({ fromId: greeting.from ?? undefined, toId: bot.id, text, role: 'kickoff' })
      .catch(error => rt.warn('ds-bot: kickoff failed: %s', error))
  }

  // A held greeting goes out once its Bot has a model, on that model once its provider
  // is registered. False while the Bot has none.
  const releasing = new Set()
  async function releaseKickoff(bot) {
    const greeting = bot.kickoff
    if (greeting === undefined || !bot.model) return false
    delete bot.kickoff
    releasing.add(bot.id)
    await rt.save().catch((error) => { releasing.delete(bot.id); throw error })
    const send = () => { releasing.delete(bot.id); sendKickoff(bot, greeting) }
    void rt.waitForModel(bot).then(send, send)
    return true
  }

  // A greeting on its way to a Bot: released and waiting for its model, or sent to its
  // chat and not yet taken up by a turn there (resume.js notes what no turn took up).
  const greetingOut = botId => releasing.has(botId)
    || (rt.unreadOf?.(rt.chatOf(botId)) ?? []).some(args => args.role === 'kickoff')

  function holdKickoffAgain(botId) {
    const bot = rt.botOf(botId)
    const greeting = sentKickoffs.get(botId)
    sentKickoffs.delete(botId)
    if (bot === undefined || greeting === undefined || bot.kickoff !== undefined) return
    // "You are the Main Bot" must not go out after a demotion.
    if (greeting.main && !rt.isMain(botId)) return
    bot.kickoff = greeting
    void rt.save().catch(() => {})
  }

  // The user wrote in a Bot's own chat, so a held greeting would only interrupt. The
  // first Main Bot's stays while that Bot has no model it can run on, and a Bot that a
  // key, a sign-in or a balance blocks has none: once it has one, it answers the message
  // first, unless a turn answered it meanwhile (userAnswered). Read from the catalog as
  // last listed, so it is marked before that turn can end.
  function userWrote(botId) {
    const bot = rt.botOf(botId)
    const greeting = bot?.kickoff
    if (greeting === undefined || greeting.afterUser) return
    if (greeting.main && (bot.blocked !== undefined || !rt.isUsable(bot.model))) greeting.afterUser = true
    else delete bot.kickoff
    void rt.save().catch(() => {})
  }

  // A turn that answered the user in a Bot's own chat leaves nothing for a greeting held
  // for that message to answer.
  function userAnswered(botId) {
    const bot = rt.botOf(botId)
    if (bot?.kickoff?.afterUser !== true) return
    delete bot.kickoff
    void rt.save().catch(() => {})
  }

  function duplicateBot(id) {
    // 只有相邻且同源的复制可以同时准备会话。中间任一权限或目录写入都隔断本批。
    if (!copyBatch || copyBatch.id !== id) copyBatch = { id, before: privacyTopology }
    const batch = copyBatch
    const pending = batch.before.then(() => duplicateBotInTopology(id))
    const tail = Promise.all([privacyTopology, pending.catch(() => {})]).then(() => {
      if (privacyTopology === tail) copyBatch = undefined
    })
    privacyTopology = tail
    return pending
  }

  async function duplicateBotInTopology(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (rt.isPrivate?.(bot.id) === true || isProtectedBot(bot)) throw new Error(`${bot.name} is private, so it cannot be copied`)
    const served = (await rt.catalog()).some(entry => entry.ref === bot.model)
    const workDir = bot.workDir !== undefined && await rt.isFolder(bot.workDir) ? bot.workDir : undefined
    return createBotInTopology({
      name: freshName(`${bot.name} copy`),
      role: bot.role,
      instructions: bot.instructions,
      color: bot.color,
      avatar: bot.avatar,
      model: served ? bot.model : undefined,
      effort: served ? (bot.effort ?? null) : undefined,
      contextWindow: bot.contextWindow,
      workDir,
      sectionId: bot.sectionId,
      copyOf: bot.id,
      permission: bot.permission,
    })
  }

  const botSettingsWrites = new Map()
  async function updateBot(id, patch, actorId, fromSessionId) {
    const previous = botSettingsWrites.get(id)
    const save = () => saveBotSettings(id, patch, actorId, fromSessionId)
    const changesTopology = patch.workDir !== undefined || patch.private !== undefined || patch.name !== undefined
    const current = (previous ?? Promise.resolve()).catch(() => {})
      .then(() => {
        // 创建期间已占用的名称可以立即拒绝。实际写入仍在锁内校验一次。
        if (actorId === undefined && patch.name !== undefined) {
          const next = String(patch.name).trim().slice(0, 40)
          const bot = liveBot(id)
          if (bot && isHeld('bot', next) && normalize(next) !== normalize(bot.name)) throw new Error(`Name ${next} is not available`)
        }
        return changesTopology ? withPrivacyTopology(save) : save()
      })
    botSettingsWrites.set(id, current)
    try {
      return await current
    } finally {
      if (botSettingsWrites.get(id) === current) botSettingsWrites.delete(id)
    }
  }

  async function saveBotSettings(id, patch, actorId, fromSessionId) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (patch.browserGrants !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can set what ${bot.name} may do in the browser`)
    }
    if (patch.private !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can make ${bot.name} private or open`)
    }
    if ((patch.section !== undefined || patch.sectionId !== undefined) && actorId !== undefined && !rt.isMain(actorId)) {
      throw new Error(`Only the user or a Main Bot can move ${bot.name} between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    const browserGrants = patch.browserGrants === undefined ? undefined : cleanBrowserGrants(patch.browserGrants)
    const permission = patch.permission === undefined ? undefined : rt.cleanBotPermission(patch.permission)
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const flag = patch.private === undefined ? undefined : patch.private === true
    await rt.checkPrivacyChange(bot, { flag, moving, workDir })
    const modelRef = patch.model === undefined ? undefined
      : patch.model === null || patch.model === '' ? null
      : await rt.resolveModel(patch.model)
    const engineBefore = rt.engineOf === undefined ? undefined : rt.engineOfBot(bot) ?? 'model'
    if (modelRef === null && engineBefore !== undefined && engineBefore !== 'model') throw new Error(`${bot.name} runs on a local agent and keeps a model of it`)
    const engineChanged = !!modelRef && engineBefore !== undefined && rt.engineOf(modelRef) !== engineBefore
    // 仅显式配置的协同主 Bot（按不可变 ID）可切换非主/非只读/非受保护/非隔离席位的运行引擎。
    const engineSwitchByCoordinator = engineChanged
      && actorId !== undefined
      && actorId !== bot.id
      && !rt.isMain(bot.id)
      && !isProtectedBot(bot)
      && bot.permission !== 'read-only'
      && rt.isMain(actorId)
      && coordinatorCanSwitchEngine(state, actorId, bot.id)
    if (engineChanged && actorId !== undefined && !engineSwitchByCoordinator) throw new Error(`Only the user can change what ${bot.name} runs on, in the Bot's settings`)
    if (engineChanged && patch.changeEngine !== true && !engineSwitchByCoordinator) throw new Error(`Changing what ${bot.name} runs on needs a confirmation in the Bot's settings`)
    const effortRef = modelRef === undefined ? bot.model ?? bot.appliedModel : modelRef ?? bot.appliedModel
    let effortId
    let resetIncompatibleEffort = false
    if (patch.effort !== undefined) {
      if (patch.effort === null || patch.effort === '') effortId = null
      else {
        if (effortRef === undefined) throw new Error('Pick a model before choosing a thinking level')
        effortId = await rt.resolveEffort(effortRef, patch.effort)
      }
    } else if (patch.model !== undefined && (modelRef ?? undefined) !== bot.model && bot.effort !== undefined) {
      // When switching to a different model or engine without naming an effort, drop a
      // previously saved thinking level that the target model does not advertise so
      // managed ZCode / local routes never reject the switch or show a phantom level.
      if (engineChanged || !modelRef || modelRef.endsWith('/default')) {
        resetIncompatibleEffort = true
      } else if (typeof rt.reasoningOf === 'function') {
        const nextReasoning = await Promise.resolve(rt.reasoningOf(modelRef)).catch(() => undefined)
        if (!(nextReasoning?.efforts ?? []).some(entry => entry.id === bot.effort)) {
          resetIncompatibleEffort = true
        }
      }
    }
    if (!liveBot(id)) throw new Error('Unknown Bot')
    const fields = {}
    if (patch.name !== undefined) {
      const next = String(patch.name).trim().slice(0, 40)
      const clash = rt.findBot(next)
      const pending = isHeld('bot', next) && normalize(next) !== normalize(bot.name)
      if (next === '' || (clash && clash.id !== id) || pending) throw new Error(`Name ${next} is not available`)
      const problem = next === bot.name ? undefined : nameProblem(next)
      if (problem !== undefined) throw new Error(problem)
      if (next !== bot.name) fields.name = next
    }
    const roleBefore = bot.role
    const instructionsBefore = bot.instructions
    if (patch.role !== undefined) fields.role = String(patch.role).trim().slice(0, 24)
    if (patch.instructions !== undefined) fields.instructions = String(patch.instructions).trim()
    let modelChanged = false
    if (patch.color !== undefined) {
      if (patch.color === null) fields.color = undefined
      else if (isColor(currentColor(patch.color))) fields.color = currentColor(patch.color)
    }
    if (patch.avatar !== undefined) fields.avatar = cleanAvatar(patch.avatar)
    if (patch.model !== undefined) {
      if ((modelRef ?? undefined) !== bot.model) {
        fields.blocked = undefined
        if (bot.upstreamRetry !== undefined) {
          fields.upstreamRetry = {
            ...bot.upstreamRetry,
            probeExchangeId: undefined,
            probeStartedAt: undefined,
            writtenRetry: undefined,
            writtenFor: undefined,
            attempts: 0,
            retryAfter: Date.now(),
            probing: false,
            poolKey: undefined,
          }
        }
      }
      fields.model = modelRef ?? undefined
      modelChanged = true
    }
    if (patch.effort !== undefined) {
      fields.effort = effortId ?? undefined
      modelChanged = true
    } else if (resetIncompatibleEffort) {
      fields.effort = undefined
      modelChanged = true
    }
    if (patch.contextWindow !== undefined) {
      fields.contextWindow = parseContextWindow(patch.contextWindow)
    }
    if (browserGrants !== undefined) fields.browserGrants = browserGrants ?? undefined
    if (flag !== undefined) fields.private = flag || undefined
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const nextSecId = id === state.mainBotIds[0] ? null : resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      fields.sectionId = nextSecId ?? undefined
    }
    const moved = moving && workDir !== bot.workDir
    if (moving) fields.workDir = workDir
    if (permission !== undefined) await rt.setPermission(bot, permission, fields)
    else {
      const hasProfileChange = Object.keys(fields).length > 0
      await rt.save(hasProfileChange ? { required: true, profile: { bot, fields } } : undefined)
    }
    let titleError
    if (fields.name !== undefined) {
      try {
        const agent = await rt.resolveAgent(rt.chatOf(id))
        await ctx.sessionTitle.rename(agent.session, bot.name)
        const rooms = Object.values(state.rooms).filter(room => room.members.includes(id))
        if (await followMemberNames(rooms)) await rt.save({ required: true })
      } catch (cause) {
        titleError = Object.assign(new Error('The Bot name was saved, but the chat titles could not be confirmed.', { cause }),
          { code: 'bot/title-application-unconfirmed' })
      }
    }
    const notes = []
    if (bot.role !== roleBefore) notes.push(`Your role is now "${bot.role || '(none)'}"`)
    if (bot.instructions !== instructionsBefore) notes.push(`Your instructions now read:\n${bot.instructions || '(none)'}`)
    const selfEditInChat = actorId === bot.id && fromSessionId === rt.chatOf(bot.id)
    if (notes.length > 0 && bot.kickoff === undefined && !selfEditInChat) {
      void rt.deliver({ toId: bot.id, text: notes.join('\n'), role: 'update' })
        .catch(error => rt.warn('ds-bot: profile update for %s not delivered: %s', bot.name, error?.message ?? error))
    }
    if (modelChanged) {
      try {
        await rt.applyModel(bot, { force: true, requireDurability: true, profileAlreadySaved: true })
      } catch (cause) {
        throw Object.assign(new Error('The model settings were saved, but the active model could not be confirmed.', { cause }), { code: 'bot/model-application-unconfirmed' })
      }
    }
    if (engineChanged) void rt.followEngine(bot.id).catch(error => rt.warn('ds-bot: %s did not follow its new engine: %s', bot.name, error?.message ?? error))
    if (moved) void rt.followFolder({ botId: bot.id })
    if (modelChanged && bot.blocked === undefined) await releaseKickoff(bot)
    if (titleError !== undefined) throw titleError
    return bot
  }

  async function setFlags(id, { pinned, hidden, sectionId }) {
    const entry = rt.botOf(id) ?? rt.roomOf(id) ?? rt.own(state.agents, id)
    if (entry === undefined) throw new Error('Unknown conversation')
    if (typeof pinned === 'boolean') entry.pinned = pinned
    if (typeof hidden === 'boolean') entry.hidden = hidden
    if (sectionId !== undefined) {
      if (sectionId === null || sectionId === '' || id === state.mainBotIds[0]) delete entry.sectionId
      else if (typeof sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === sectionId)) entry.sectionId = sectionId
      else throw new Error('Unknown section')
    }
    await rt.save()
    return entry
  }

  async function saveSection({ id, name, collapsed, color, items, add, remove } = {}) {
    if (color !== undefined && color !== null && color !== '' && !SECTION_COLORS.includes(color)) {
      throw new Error('Unknown section color')
    }
    const list = (state.sections ??= [])
    let sec
    if (id !== undefined && id !== null && id !== '') {
      sec = list.find(entry => entry.id === id)
      if (sec === undefined) throw new Error('Unknown section')
      if (name !== undefined) sec.name = cleanSectionName(name, sec.id)
      if (typeof collapsed === 'boolean') {
        if (collapsed) sec.collapsed = true
        else delete sec.collapsed
      }
      if (color !== undefined) {
        if (color === null || color === '') delete sec.color
        else sec.color = color
      }
    } else {
      const clean = name !== undefined && String(name).trim() !== '' ? cleanSectionName(name) : freshSectionName()
      sec = {
        id: `sec-${randomUUID().slice(0, 8)}`,
        name: clean,
        ...(collapsed === true ? { collapsed: true } : {}),
        ...(SECTION_COLORS.includes(color) ? { color } : {}),
      }
      list.push(sec)
    }
    const entryOf = entryId => (entryId === state.mainBotIds[0] ? undefined : rt.botOf(entryId) ?? rt.roomOf(entryId) ?? rt.own(state.agents, entryId))
    if (Array.isArray(items)) {
      const keep = new Set(items)
      for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
        if (entry.sectionId === sec.id && !keep.has(entry.id)) delete entry.sectionId
      }
      for (const itemId of keep) {
        const entry = entryOf(itemId)
        if (entry !== undefined) entry.sectionId = sec.id
      }
    }
    for (const itemId of add ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined) entry.sectionId = sec.id
    }
    for (const itemId of remove ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined && entry.sectionId === sec.id) delete entry.sectionId
    }
    await rt.save()
    return sec
  }

  async function reorderSections(ids) {
    if (!Array.isArray(ids)) throw new Error('Section order must be an array of section ids')
    const list = (state.sections ??= [])
    const byId = new Map(list.map(sec => [sec.id, sec]))
    const next = []
    for (const id of ids) {
      const sec = byId.get(id)
      if (sec !== undefined) {
        next.push(sec)
        byId.delete(id)
      }
    }
    for (const sec of byId.values()) next.push(sec)
    state.sections = next
    await rt.save()
    return state.sections
  }

  async function deleteSection(id) {
    const list = (state.sections ??= [])
    if (!list.some(sec => sec.id === id)) throw new Error('Unknown section')
    state.sections = list.filter(sec => sec.id !== id)
    for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
      if (entry.sectionId === id) delete entry.sectionId
    }
    await rt.save()
  }

  // ---------------------------------------------------------------------------
  // Group chat settings. The user and every Main Bot may change any group; a group's
  // admin may change its own group but not delete it. Only a member can be admin.

  const roomBusy = id => [...rt.roomProgress.values()].some(round => round.roomId === id)
  const autoRoomName = members => ['You', ...members.map(id => rt.botOf(id)?.name).filter(Boolean)].join(', ')
  // A notice past the limit is refused rather than silently cut (#710).
  const cleanNotice = (text) => {
    const notice = String(text ?? '').trim()
    if (notice.length > ROOM_NOTICE_MAX) throw new Error(`A group's notice can hold at most ${ROOM_NOTICE_MAX} characters; this one has ${notice.length}`)
    return notice
  }

  function cleanRoomName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, ROOM_NAME_MAX)
    if (next !== '' && (rt.findRooms(next).some(room => room.id !== selfId) || isHeld('room', next))) throw new Error(`Another group chat is already called "${next}"`)
    return next
  }

  async function retitleRoom(room) {
    try {
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      await ctx.sessionTitle.rename(agent.session, room.name)
    } catch (error) {
      rt.warn('ds-bot: group title for %s not updated: %s', room.name, error)
    }
  }

  // Groups without a chosen name are named after their members, so they follow renames.
  async function followMemberNames(rooms = Object.values(state.rooms)) {
    let changed = false
    for (const room of rooms) {
      if (room.named) continue
      const next = autoRoomName(room.members)
      if (next === room.name) continue
      changed = true
      room.name = next
      await retitleRoom(room)
    }
    return changed
  }

  function checkMembers(members) {
    if (members.length < 2) throw new Error('A group chat needs at least two Bots')
    if (members.length > ROOM_MAX_MEMBERS) throw new Error(`A group chat holds at most ${ROOM_MAX_MEMBERS} Bots`)
    rt.checkNoPrivate(members)
  }

  // A Main Bot leads the groups it makes; a group the user makes is led by a Main Bot
  // member when it has one.
  const defaultAdmin = (members, createdBy) => (members.includes(createdBy) ? createdBy : members.find(rt.isMain) ?? null)

  function createRoom(options) {
    return withPrivacyTopology(() => createRoomInTopology(options))
  }

  async function createRoomInTopology({ members: memberIds = [], name: roomName, notice, mode, admin, createdBy, section, sectionId, permission } = {}) {
    const members = [...new Set(memberIds)].filter(id => liveBot(id))
    checkMembers(members)
    const custom = cleanRoomName(roomName ?? '')
    const adminId = admin !== undefined ? admin : defaultAdmin(members, createdBy)
    if (adminId !== null && !members.includes(adminId)) throw new Error('The admin must be a member of the group')
    if (mode !== undefined && !ROOM_MODES.includes(mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    if (section !== undefined || sectionId !== undefined) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    if (createdBy !== undefined && permission !== undefined) throw new Error("Only the user can select a new group's permissions")
    const preset = permission === undefined ? undefined : rt.cleanRoomPermission(permission) ?? undefined
    return holdName('room', custom, () => buildRoom({ members, custom, notice, mode, adminId, createdBy, section, sectionId, preset }))
  }

  async function buildRoom({ members, custom, notice, mode, adminId, createdBy, section, sectionId, preset }) {
    const title = custom || autoRoomName(members)
    const id = await createSession(title, { permission: preset })
    try {
      await ensureCreationJournal(id, 'The new group chat could not be saved')
      const live = members.filter(member => liveBot(member))
      checkMembers(live)
      const lead = adminId === null || live.includes(adminId) ? adminId : defaultAdmin(live, createdBy)
      const name = custom || autoRoomName(live)
      const resolvedSecId = resolveSectionInput({ section, sectionId })
      const room = {
        id,
        name,
        ...(custom ? { named: true } : {}),
        ...(preset !== undefined ? { permission: preset } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        members: live,
        admin: lead,
        mode: mode ?? 'admin',
        notice: cleanNotice(notice),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
      }
      state.rooms[id] = room
      await rt.save()
      // A new Session starts on DSH's default, which may be a model no longer served.
      await rt.selectRoomSession(id)
      // The Session was resolved before the group owned it, so its relay tool lands now.
      await rt.resolveAgent(id)
      if (name !== title) await retitleRoom(room)
      return room
    } catch (error) {
      // The group's Session was already made: archive it instead of leaving an orphan.
      delete state.rooms[id]
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', title, archiveError))
      throw error
    }
  }

  // What a change would write to the group as it is now, or why it cannot be made. It
  // reads only the team, so updateRoom runs it to fail fast and again after its last
  // await: another change or a deleted Bot may have come in meanwhile, and `add` and
  // `remove` apply to the members the group has then.
  function planRoomChange(room, patch, actorId) {
    const byMain = actorId === undefined || rt.isMain(actorId)
    const byAdmin = !byMain && rt.isAdminOf(room, actorId)
    if (!byMain && !byAdmin) throw new Error(`Only the user, a Main Bot, or the admin of "${room.name}" can change it`)
    let members = Array.isArray(patch.members) ? [...new Set(patch.members)] : [...room.members]
    for (const member of patch.add ?? []) if (!members.includes(member)) members.push(member)
    members = members.filter(member => !(patch.remove ?? []).includes(member) && liveBot(member))
    // A group left with one Bot by a deletion can still change its other settings.
    const current = room.members.filter(member => liveBot(member))
    if (members.length !== current.length || members.some(member => !current.includes(member))) checkMembers(members)
    let admin = room.admin ?? null
    if (patch.admin !== undefined) {
      admin = patch.admin || null
      if (admin === null && byAdmin) throw new Error('Hand the admin role to another member instead of leaving the group without one')
      if (admin !== null && !members.includes(admin)) throw new Error(`${rt.botOf(admin)?.name ?? 'That Bot'} must be a member to be the admin`)
    }
    if (admin !== null && !members.includes(admin)) {
      if (byAdmin && admin === actorId) throw new Error('Hand the admin role to another member before leaving the group')
      admin = null
    }
    if (patch.mode !== undefined && !ROOM_MODES.includes(patch.mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    const notice = patch.notice === undefined ? undefined : cleanNotice(patch.notice)
    if (patch.workDir !== undefined && byAdmin) throw new Error(`Only the user or a Main Bot can set the folder of "${room.name}"`)
    if ((patch.section !== undefined || patch.sectionId !== undefined) && byAdmin) {
      throw new Error(`Only the user or a Main Bot can move "${room.name}" between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    // A Bot's own permissions are the user's to set, so a group's are too.
    if (patch.permission !== undefined && actorId !== undefined) throw new Error(`Only the user can set the permissions of "${room.name}"`)
    const permission = patch.permission === undefined ? undefined : rt.cleanRoomPermission(patch.permission)
    // The second run is the last check before the change is written, so no other change
    // can take the name in between.
    const name = patch.name === undefined ? undefined : cleanRoomName(patch.name, room.id)
    return { members, admin, name, notice, permission }
  }

  // `actorId` is the Bot asking, or undefined for the user. Returns what changed, in words.
  async function updateRoom(id, patch, actorId) {
    if (actorId === undefined && patch.name !== undefined && rt.roomOf(id)) {
      // 同批创建先登记所占名称。预检只拒绝重名，不提交任何成员或目录变更。
      await Promise.resolve()
      cleanRoomName(patch.name, id)
    }
    return withPrivacyTopology(() => updateRoomInTopology(id, patch, actorId))
  }

  async function updateRoomInTopology(id, patch, actorId) {
    const asked = rt.roomOf(id)
    if (asked === undefined) throw new Error('Unknown group chat')
    planRoomChange(asked, patch, actorId)
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const clash = workDir === undefined ? undefined : await rt.privateClash(workDir)
    if (clash) throw new Error(`${workDir} is in or around the folder of ${clash.name}, a private Bot, so a group cannot work there`)
    // No await from here until every change is written.
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const { members, admin, name, notice, permission } = planRoomChange(room, patch, actorId)

    const changes = []
    const names = ids => ids.map(member => liveBot(member)?.name).filter(Boolean).join(', ')
    const added = members.filter(member => !room.members.includes(member))
    const removed = room.members.filter(member => !members.includes(member))
    if (added.length > 0) changes.push(`added ${names(added)}`)
    // A deleted Bot still listed goes without a word.
    if (names(removed) !== '') changes.push(`removed ${names(removed)}`)
    // A member who leaves and comes back starts from a fresh look at the log.
    for (const member of removed) {
      if (room.seen) delete room.seen[member]
      rt.dropGroupSession(room, member)
    }
    room.members = members
    if (admin !== (room.admin ?? null)) changes.push(admin ? `made ${rt.botOf(admin).name} the admin` : 'removed the admin')
    room.admin = admin
    if (patch.mode !== undefined && patch.mode !== room.mode) {
      room.mode = patch.mode
      changes.push(patch.mode === 'admin' ? 'plain messages now go to the admin first' : 'every member now replies in turn')
    }
    if (notice !== undefined && notice !== (room.notice ?? '')) {
      room.notice = notice
      changes.push(notice ? 'updated the notice' : 'cleared the notice')
    }
    // Members' group conversations move on to the folder at their next turn there;
    // the group's own Session moves the same way, now when it is idle.
    if (moving && workDir !== room.workDir) {
      delete room.folderNotice
      if (workDir === undefined) delete room.workDir
      else room.workDir = workDir
      // A member's own pick for this group gives way to the group's folder, and a
      // cleared one does not bring it back.
      delete room.memberDirs
      changes.push(workDir ? `every member now works in ${workDir} here` : 'every member works in its own folder again')
      void rt.followFolder({ roomId: room.id })
    }
    const before = room.name
    if (name !== undefined) {
      if (name !== '') {
        room.named = true
        room.name = name
      } else {
        delete room.named
      }
    }
    if (!room.named) room.name = autoRoomName(room.members)
    // The preset is written before its first await; the members' Sessions follow it.
    if (permission !== undefined && await rt.setRoomPermission(room, permission)) {
      changes.push(permission ? `every member now works with the ${permission} permissions here` : 'every member uses its own permissions again')
    }
    if (room.name !== before) {
      changes.push(`renamed it "${room.name}"`)
      await retitleRoom(room)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const nextSecId = resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      if ((nextSecId ?? undefined) !== room.sectionId) {
        if (nextSecId === null || nextSecId === undefined) {
          delete room.sectionId
          changes.push('removed it from its sidebar section')
        } else {
          room.sectionId = nextSecId
          const secName = (state.sections ?? []).find(sec => sec.id === nextSecId)?.name ?? nextSecId
          changes.push(`moved it to section "${secName}"`)
        }
      }
    }
    await rt.save()
    for (const member of removed) {
      await rt.stopMemberRoomTasks?.(room.id, member, 'removed from group')
        .catch(error => rt.warn('ds-bot: stopping group tasks for removed member %s in %s failed: %s', member, room.name, error))
      await rt.reconcileStoppedRoomTask?.(room.id, member)
        .catch(error => rt.warn('ds-bot: reconciling group batch for removed member %s in %s failed: %s', member, room.name, error))
    }
    if (added.length > 0 || removed.length > 0) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
    return { room, changes }
  }

  async function deleteRoom(id) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    // Before the group's Sessions leave the state, which the archive reads.
    const archived = rt.archiveGroupMemory(room)
    await rt.stopRoomTasks?.(room.id, 'group deleted')
      .catch(error => rt.warn('ds-bot: stopping tasks of deleted group %s failed: %s', room.name, error))
    for (const botId of Object.keys(room.sessions ?? {})) rt.dropGroupSession(room, botId)
    for (const segment of room.parts ?? []) delete state.switching[segment.sessionId]
    delete state.switching[rt.sessionOfRoom(room)]
    delete state.rooms[id]
    rt.roomInbox.delete(id)
    rt.dropGroupLines(id)
    await archived
    const failed = await saveForDelete()
    // Armed scheduled tasks refuse a plain archive and would keep delivering into
    // the deleted group; the session-stop that stopActivity runs removes them.
    await ctx.workspaceRegistry.archiveSession(rt.sessionOfRoom(room), { stopActivity: true })
      .catch(error => rt.warn('ds-bot: group chat %s not archived: %s', room.name, error))
    if (failed !== undefined) throw failed
  }

  // The shared to-do list of a group lives on the room, so every member reads the same
  // list and deleting the group deletes it with the rest of the room.
  // 同一群的增删与勾选按顺序保存，避免失败回滚覆盖下一笔修改。
  const todoWrites = new WeakMap()
  const serializeTodo = change => async (id, ...args) => {
    const room = rt.roomOf(id)
    if (!room) throw new Error('Unknown group chat')
    const previous = todoWrites.get(room) ?? Promise.resolve()
    const pending = previous.then(async () => {
      if (rt.roomOf(id) !== room) throw new Error('Unknown group chat')
      const before = room.todos?.map(item => ({ ...item }))
      try {
        return await change(id, ...args)
      } catch (error) {
        if (before === undefined) delete room.todos
        else room.todos = before
        throw error
      }
    })
    const tail = pending.catch(() => {})
    todoWrites.set(room, tail)
    try {
      return await pending
    } finally {
      if (todoWrites.get(room) === tail) todoWrites.delete(room)
    }
  }

  async function addRoomTodo(id, text, by) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (clean === '') throw new Error('Write the to-do first.')
    if (clean.length > ROOM_TODO_TEXT_MAX) throw new Error(`Use at most ${ROOM_TODO_TEXT_MAX} UTF-16 code units after whitespace normalization (received ${clean.length}).`)
    const todos = room.todos ??= []
    if (todos.length >= ROOM_TODO_MAX) throw new Error(`The shared to-do list is full (${ROOM_TODO_MAX}). Remove one or clear the completed items.`)
    const item = { id: randomUUID(), text: clean, done: false, createdAt: Date.now(), ...(by ? { createdBy: by } : {}) }
    todos.push(item)
    await rt.save({ required: true })
    return item
  }

  // Without `done` the item flips; ticking twice is not an error, so two members can
  // act on the same row without a race.
  async function setRoomTodoDone(id, todoId, done, by) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const item = (room.todos ?? []).find(entry => entry.id === todoId)
    if (item === undefined) throw new Error('That to-do is no longer on the list.')
    const next = done === undefined ? item.done !== true : done === true
    if (item.done !== next) {
      item.done = next
      if (next) {
        item.doneAt = Date.now()
        if (by) item.doneBy = by
      } else {
        delete item.doneAt
        delete item.doneBy
      }
      await rt.save({ required: true })
    }
    return item
  }

  async function removeRoomTodo(id, todoId) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const index = todos.findIndex(entry => entry.id === todoId)
    if (index === -1) throw new Error('That to-do is no longer on the list.')
    const [item] = todos.splice(index, 1)
    await rt.save({ required: true })
    return item
  }

  // Open rows stay. A full list is unblocked by dropping the completed ones, or by
  // removing a single row, and nothing is discarded on its own.
  async function clearDoneRoomTodos(id) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const removed = []
    let index = 0
    while (index < todos.length) {
      if (todos[index].done === true) removed.push(todos.splice(index, 1)[0])
      else index += 1
    }
    if (removed.length > 0) await rt.save({ required: true })
    return removed
  }

  // The first Main Bot is the sidebar tile. `replace` gives a Main Bot's place to
  // another Bot in one step, so the team never has none; `primary` moves a Bot to the
  // front and keeps the others.
  function setMain(id, main, options) {
    return withPrivacyTopology(() => setMainInTopology(id, main, options))
  }

  async function setMainInTopology(id, main, { primary = false, replace } = {}) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (main && (rt.isPrivate?.(bot.id) === true || isProtectedBot(bot))) throw new Error(`${bot.name} is private, so it cannot be a Main Bot`)
    const others = state.mainBotIds.filter(other => other !== id)
    let next
    if (!main) {
      if (!rt.isMain(id)) return
      if (others.length === 0) throw new Error('The team needs at least one Main Bot')
      next = others
    } else if (replace !== undefined && replace !== id) {
      const at = others.indexOf(replace)
      if (at === -1) throw new Error('Only a Main Bot can be replaced')
      next = others.with(at, id)
    } else if (primary) {
      next = [id, ...others]
    } else {
      next = rt.isMain(id) ? state.mainBotIds : [...others, id]
    }
    // The sidebar shows every Main Bot, so a hidden Bot would vanish again once demoted.
    if (main) delete bot.hidden
    // A held setup greeting says "you are the Main Bot"; it must not go out after demotion.
    for (const other of state.mainBotIds.filter(other => !next.includes(other))) {
      if (rt.botOf(other)?.kickoff?.main) delete rt.botOf(other).kickoff
    }
    state.mainBotIds = next
    if (next[0] && state.bots[next[0]]) delete state.bots[next[0]].sectionId
    await rt.save()
  }

  async function deleteBot(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (rt.isMain(id)) throw new Error('A Main Bot cannot be deleted; remove its Main Bot role first')
    deleting.add(id)
    try {
      for (const hook of botDeleteHooks) await hook(id)
      rt.forgetBotTasks?.(bot)
      // Before the Bot and its group Sessions leave the state, which the archive reads.
      const archived = rt.archiveBotMemory(id)
      const current = rt.chatOf(id)
      // Questions and exchange turns are kept per Session, so every part of the chat is cleared.
      const parts = new Set([id, current, ...(bot.segments ?? []).map(segment => segment.sessionId), ...openSessions(bot)])
      // `archiving` stands until the archive's path is known: the memory may already be
      // there, and no region of its own closes it yet.
      const closedArchive = (rt.isPrivate?.(bot.id) === true || isProtectedBot(bot)) ? {
        id: bot.id,
        name: bot.name,
        ...(bot.workDir === undefined ? {} : { workDir: bot.workDir }),
        sessionIds: [...parts, ...rt.groupSessionsOf(id)],
        archiving: true,
      } : undefined
      await rt.releaseBot(id, [...parts, ...rt.groupSessionsOf(id)])
      if (closedArchive !== undefined) state.privateArchives = [...(state.privateArchives ?? []).filter(entry => entry.id !== id), closedArchive]
      delete state.bots[id]
      // The shared capability list is the user's and keeps its items; only a
      // still-unapproved local MCP this Bot alone asked for leaves with it.
      rt.dropOrphanCapabilities?.(bot)
      for (const part of parts) {
        delete state.questions[part]
        if (state.views !== undefined) delete state.views[part]
        if (state.closedCards !== undefined) delete state.closedCards[part]
        delete state.exchangeTurns[part]
        delete state.switching[part]
      }
      const touched = []
      for (const room of Object.values(state.rooms)) {
        if (!room.members.includes(id)) continue
        room.members = room.members.filter(member => member !== id)
        if (room.admin === id) room.admin = null
        rt.dropGroupSession(room, id)
        touched.push(room)
      }
      await followMemberNames(touched)
      await rt.forgetBotSecrets(id)
      const archivePath = await archived
      if (closedArchive !== undefined) {
        // No path means nothing was moved: a memory that stayed in place is a region already.
        if (archivePath !== undefined) closedArchive.archivePath = archivePath
        delete closedArchive.archiving
      }
      const failed = await saveForDelete()
      for (const room of touched) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
      // Same as deleteRoom: stopActivity removes the Session's armed scheduled tasks.
      // Past parts are archived too: a part move can leave tasks on the old Session,
      // which otherwise stays armed and invisible. Already-archived ids are a no-op.
      for (const part of parts) {
        await ctx.workspaceRegistry.archiveSession(part, { stopActivity: true })
          .catch(error => rt.warn('ds-bot: Bot %s not archived: %s', bot.name, error))
      }
      if (failed !== undefined) throw failed
    } finally {
      deleting.delete(id)
    }
  }

  // A deletion whose save fails stays in memory, and the next save writes it, so its
  // Sessions are stopped anyway: left armed, their scheduled tasks would keep running
  // with nothing in the team to show or delete them. Only a host that lost the team
  // to another dsh keeps them, since the other host's copy still has them.
  async function saveForDelete() {
    try {
      await rt.save()
      return undefined
    } catch (error) {
      if (error?.code === 'ELOCKLOST' || rt.readOnly() !== undefined) throw error
      return error
    }
  }

  async function bootstrap() {
    await rt.load()
    void rt.syncModels()
    if (state.mainBotIds.some(id => rt.botOf(id))) return
    // Only the team's first Main Bot is stored as the DeepSeek whale; other Bots get a
    // look from their id, and a Bot made Main Bot later keeps its own.
    bootstrapping ??= createBot({ name: defaults.mainName, role: defaults.mainRole, main: true, color: 'deepseek', avatar: { shape: 'whale' }, pickModel: true })
      .finally(() => { bootstrapping = null })
    await bootstrapping
  }

  Object.assign(rt, {
    // Reverse install order (side before BTW) matches the old delete wrappers.
    onBotDelete: hook => { botDeleteHooks.unshift(hook) },
    ensureWorkspace, keepTeamFolder, createSession, createBot, duplicateBot, updateBot, setFlags,
    saveSection, reorderSections, deleteSection,
    withPrivacyTopology, roomBusy, autoRoomName, retitleRoom, createRoom, updateRoom, deleteRoom,
    addRoomTodo: serializeTodo(addRoomTodo),
    setRoomTodoDone: serializeTodo(setRoomTodoDone),
    removeRoomTodo: serializeTodo(removeRoomTodo),
    clearDoneRoomTodos: serializeTodo(clearDoneRoomTodos),
    setMain, deleteBot, bootstrap, releaseKickoff, greetingOut, holdKickoffAgain, userWrote, userAnswered,
  })
}
