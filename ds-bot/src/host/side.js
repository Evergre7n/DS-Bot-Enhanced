// Side chats: questions answered from a fresh snapshot of a Bot's private chat,
// shown in the Bot's side panel. A follow-up carries the chat's finished pairs
// on top of a new snapshot, so the route sees a short conversation. Nothing is
// written into the Session, and no tool call is ever dispatched. A Bot's chats
// live in one file (<home>/side/<botId>.json), not in state.json; only the host
// that owns the team writes them.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ASIDE_LIMIT } from './constants.js'
import { makeNativeAside, recoverNativeAside, clearNativeAsides, NATIVE_SIDE_RECOVERY, findNativeAsideProof } from './native-aside.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { EMPTY_ERROR, RESTART_ERROR, TOOL_ERROR, callAside, locatePrivate, snapshotOf } from './btw.js'
import { replaceFile } from './files.js'
import { replyText } from './parts.js'

// The mock model recognizes a side question by this first line.
export const SIDE_MARKER = 'ds-bot/side'

const SIDE_PROMPT = [
  SIDE_MARKER,
  'Answer from the conversation so far, based on progress up to this snapshot, and from this side chat.',
  'Do not call any tool.',
  'If the answer needs information that is not in the conversation, say so.',
  'Never claim to have done anything.',
].join('\n')
const SIDE_RETRY = 'Do not call any tool. Answer in text only.'
const GROUP_REFUSAL = "Side chat is only available in a Bot's private chat."
const BUSY_ERROR = 'Wait for the answer, or cancel it.'
const CHAT_ERROR = 'This side chat is no longer here.'
const ENTRY_ERROR = 'This side question is no longer here.'
const HUMAN_CHAT_CONTEXT = 'human-chat-v1'

const promptFor = (question, retry) => [SIDE_PROMPT, ...(retry ? [SIDE_RETRY] : []), question].join('\n\n')
const answerText = row => row.text ?? replyText(JSON.stringify({ questions: row.questions, answers: row.answers }))

// Earlier finished pairs sit between the snapshot and the new question.
// Older answers stay visible but may have been generated from coworker context.
const pairsOf = (chat, entry, route) =>
  (chat.entries ?? []).filter(other => other !== entry && other?.status === 'done' && other.contextAudience === HUMAN_CHAT_CONTEXT)
    .flatMap(other => [
      { role: 'user', content: [{ type: 'text', text: other.question }] },
      { role: 'assistant', content: [{ type: 'text', text: other.answer }], source: { kind: 'model', provider: route?.provider, model: route?.model } },
    ])

const answering = chat => (chat?.entries ?? []).some(entry => entry?.status === 'answering')

export function install(rt) {
  const { ctx, state } = rt
  /** @type {Map<string, {botId: string, controller: AbortController, done?: Promise<void>}>} */
  const flights = new Map()
  /** @type {Map<string, Set<string>>} */
  const byBot = new Map()
  // Set before abort, so a call that settles in the abort turn cannot save.
  let disposing = false
  const dropped = new Set()

  const track = (id, botId, controller) => {
    flights.set(id, { botId, controller })
    const ids = byBot.get(botId) ?? new Set()
    ids.add(id)
    byBot.set(botId, ids)
  }
  const untrack = (id) => {
    const flight = flights.get(id)
    if (flight === undefined) return
    flights.delete(id)
    const ids = byBot.get(flight.botId)
    ids?.delete(id)
    if (ids?.size === 0) byBot.delete(flight.botId)
  }

  // All of a Bot's chats in one list. It is read from
  // <home>/side/<botId>.json on first need and kept here; writes are
  // whole-file replaces, queued so a finish and a cancel never interleave. A
  // runtime without a home (a bare channel install) keeps chats in memory only.
  const sideDir = typeof rt.home === 'string' ? join(rt.home, 'side') : undefined
  const botFile = botId => join(sideDir, `${botId}.json`)
  const writes = () => rt.readOnly?.() === undefined
  /** @type {Map<string, object[]>} */
  const chats = new Map()
  const reading = new Map()
  let writing = Promise.resolve()

  const saveList = async (botId, list) => {
    if (!writes() || dropped.has(botId) || rt.botOf(botId) === undefined) throw stopError(botId)
    if (sideDir === undefined) return
    const path = botFile(botId)
    await mkdir(sideDir, { recursive: true })
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify(list, null, 2), 'utf8')
      await replaceFile(temp, path)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }

  const enqueueWrite = action => {
    const run = writing.then(action)
    writing = run.catch(() => {})
    return run
  }

  // Concurrent UI operations and provider completions see only committed entries.
  // A write denied by the filesystem must leave the prior snapshot intact.
  const commit = (botId, change, retainOutcome) => enqueueWrite(async () => {
    if (disposing || dropped.has(botId)) throw stopError(botId)
    const list = structuredClone(chats.get(botId) ?? [])
    const result = change(list)
    if (!result) return result
    try {
      await saveList(botId, list)
      await clearReceipts(botId)
    } catch (error) {
      if (!retainOutcome) throw error
      await retainOutcome(list, error)
    }
    if (!dropped.has(botId)) chats.set(botId, list)
    return result
  }).then(async result => {
    if (result) await rt.save().catch(error => rt.warn('ds-bot: side revision refresh failed: %s', error))
    return result
  })


  // A Bot's chat list, reading its file once. The owning host records the
  // restart a previous process left behind: an 'answering' entry that is not
  // one of this process's flights failed with it, and the file is written
  // again. A reading host keeps the chats as they were saved.
  async function readBot(botId) {
    const held = chats.get(botId)
    if (held !== undefined) return held
    const pending = reading.get(botId)
    if (pending !== undefined) return pending
    const job = (async () => {
      let list = []
      if (sideDir !== undefined) {
        try {
          const parsed = JSON.parse(await readFile(botFile(botId), 'utf8'))
          if (!Array.isArray(parsed)) throw new Error('Invalid side chat history')
          list = parsed.filter(chat => chat !== null && typeof chat === 'object' && !Array.isArray(chat))
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
      for (const chat of list) if (!Array.isArray(chat.entries)) chat.entries = []
      if (writes()) {
        const now = Date.now()
        let touched = false
        for (const chat of list) {
          for (const entry of chat.entries) {
            if (entry?.status !== 'answering' || flights.has(entry.id)) continue
            const restored = await priorTerminal(botId, chat, entry)
            if (restored) Object.assign(entry, restored)
            else Object.assign(entry, { status: 'failed', error: entry.error ?? RESTART_ERROR, finishedAt: entry.finishedAt ?? now })
            touched = true
          }
        }
        chats.set(botId, list)
        if (touched) await enqueueWrite(async () => {
          await saveList(botId, list)
          await clearReceipts(botId)
        }).catch(error => rt.warn('ds-bot: side recovery of %s not saved: %s', botId, error))
      } else {
        chats.set(botId, list)
      }
      return chats.get(botId)
    })()
    reading.set(botId, job)
    try {
      return await job
    } finally {
      reading.delete(botId)
    }
  }

  const originalLoad = rt.load?.bind(rt)
  if (typeof originalLoad === 'function') {
    let ready
    rt.load = () => (ready ??= (async () => {
      await originalLoad()
      for (const botId of Object.keys(state.bots)) {
        try { await readBot(botId) } catch (error) { rt.warn('ds-bot: unable to read side chats for %s: %s', botId, error) }
      }
    })())
  }

  const originalRefresh = rt.refresh?.bind(rt)
  if (typeof originalRefresh === 'function') {
    rt.refresh = async () => {
      const wasWriting = writes()
      await originalRefresh()
      // Taking over a team the other host closed makes this one the writer:
      // re-read the loaded Bots so a leftover 'answering' is recorded now.
      if (wasWriting || !writes()) return
      for (const botId of [...chats.keys()]) {
        chats.delete(botId)
        try { await readBot(botId) } catch (error) { rt.warn('ds-bot: unable to refresh side chats for %s: %s', botId, error) }
      }
    }
  }

  // The team view carries every Bot's chats, sorted by creation.
  const sideView = () => {
    const view = {}
    for (const botId of Object.keys(state.bots)) {
      const list = chats.get(botId) ?? []
      if (list.length > 0) view[botId] = [...list].sort((a, b) => (a?.createdAt ?? 0) - (b?.createdAt ?? 0))
    }
    return view
  }

  const abandoned = botId => disposing || dropped.has(botId) || rt.botOf(botId) === undefined
  const stopError = (botId) => new Error(disposing && !dropped.has(botId) && rt.botOf(botId) !== undefined ? 'DS Bot is stopping.' : 'Unknown Bot')

  // Wait until every targeted flight has left. A call still inside resolveAgent
  // has no `done` yet; yielding lets it notice disposal and drop the slot.
  async function drain(ids) {
    const left = () => (ids === undefined ? [...flights.keys()] : ids.filter(id => flights.has(id)))
    for (;;) {
      const idsLeft = left()
      if (idsLeft.length === 0) return
      const waiting = idsLeft.map(id => flights.get(id)?.done).filter(Boolean)
      if (waiting.length > 0) {
        await Promise.allSettled(waiting)
        continue
      }
      await new Promise(resolve => { setTimeout(resolve, 0) })
    }
  }

  // The entry is gone when its Bot was deleted, this host is unloading, or the
  // chat itself was closed.
  const terminalPath = (botId, id) => join(sideDir, botId + '.terminal.' + id + '.json')
  const receipts = new Map()
  const validId = id => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)
  function knownEntry(botId, chat, entry) {
    return chats.get(botId)?.find(c => c.id === chat.id)?.entries.find(e => e.id === entry.id)
  }
  function alive(botId, chat, entry) {
    return !abandoned(botId) && knownEntry(botId, chat, entry)?.status === 'answering'
  }

  async function clearReceipts(botId) {
    for (const [id, owner] of receipts) {
      if (owner !== botId) continue
      try {
        await unlink(terminalPath(botId, id))
        receipts.delete(id)
      } catch (error) {
        if (error?.code === 'ENOENT') receipts.delete(id)
        else rt.warn('ds-bot: side receipt cleanup for %s failed: %s', botId, error)
      }
    }
  }

  async function priorTerminal(botId, chat, entry) {
    if (!sideDir || !validId(entry.id)) return
    try {
      const proof = JSON.parse(await readFile(terminalPath(botId, entry.id), 'utf8'))
      if (proof.version === 1 && proof.bot === botId && proof.chat === chat.id &&
          proof.entry === entry.id && proof.createdAt === entry.createdAt &&
          ['failed', 'done'].includes(proof.result?.status) && typeof proof.result.answer === 'string') {
        receipts.set(entry.id, botId)
        return proof.result
      }
      throw new Error('Side receipt identity mismatch')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (entry.nativeAside === 1) return recoverNativeAside(rt, { sessionId: entry.sessionId ?? rt.chatOf(botId), botId, chatId: chat.id, entryId: entry.id, createdAt: entry.createdAt })
  }

  async function settle(botId, chat, entry, patch) {
    // A finished provider call has already happened. If only the destination
    // file is locked, preserve its outcome separately without calling it again.
    if (!alive(botId, chat, entry)) return
    const result = { ...patch, finishedAt: Date.now() }
    const change = list => {
      const c = list.find(x => x.id === chat.id)
      const target = c?.entries.find(x => x.id === entry.id)
      if (target?.status !== 'answering') return false
      Object.assign(target, result)
      c.updatedAt = result.finishedAt
      return true
    }
    try {
      await commit(botId, change, async (list, error) => {
        if (!sideDir || !validId(entry.id) || abandoned(botId) || !writes()) throw error
        const dest = terminalPath(botId, entry.id), temp = dest + '.' + process.pid + '.tmp'
        try {
          await writeFile(temp, JSON.stringify({ version: 1, bot: botId, chat: chat.id, entry: entry.id, createdAt: entry.createdAt, result }), 'utf8')
          await replaceFile(temp, dest)
        } finally { await unlink(temp).catch(() => {}) }
        receipts.set(entry.id, botId)
      })
    } catch (error) {
      // Neither the main file nor its receipt was writable. Preserve the queued
      // original and surface storage failure; never run the provider a second time.
      rt.warn('ds-bot: side result for %s could not be saved: %s', botId, error)
      if (!abandoned(botId)) {
        const current = knownEntry(botId, chat, entry)
        if (current?.status === 'answering') {
          Object.assign(current, result, { status: 'failed', error: 'Unable to save the answer: ' + (error?.code ?? error?.message ?? error) })
          await rt.save().catch(() => {})
        }
      }
    }
  }


  async function complete(botId, chat, entry, snapshot, signal) {
    const extra = pairsOf(chat, entry, snapshot.header?.config)
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (signal.aborted || entry.status !== 'answering' || !alive(botId, chat, entry)) return
        const nativeAside = isLocalAgentRoute(snapshot.header?.config?.provider) ? makeNativeAside(rt, { sessionId: snapshot.sessionId, botId, chatId: chat.id, entryId: entry.id, createdAt: entry.createdAt, attempt }, { alive: () => alive(botId, chat, entry), canRetain: () => knownEntry(botId, chat, entry)?.status === 'answering' && !dropped.has(botId) && rt.botOf(botId) !== undefined, publish: patch => settle(botId, chat, entry, patch) }) : undefined
        const result = await callAside(ctx, rt, snapshot, { extra, question: entry.question, promptFor, kind: 'side', retry: attempt === 1, signal, nativeAside })
        if (signal.aborted || entry.status !== 'answering' || !alive(botId, chat, entry)) return
        if (result.failed !== undefined) {
          // Cancel already left this entry, and the check above returned. A provider
          // that stops on its own still fails it, so it does not stay 'answering'.
          await settle(botId, chat, entry, { status: 'failed', error: result.failed, answer: '' })
          return
        }
        if (result.cutOff) {
          const answer = result.text ?? ''
          await settle(botId, chat, entry, { status: 'failed', error: ASIDE_LIMIT, answer, finish: 'max-tokens' })
          return
        }
        if (result.toolCalls) {
          if (attempt === 0) continue
          await settle(botId, chat, entry, { status: 'failed', error: TOOL_ERROR, answer: '' })
          return
        }
        if (result.text === '') {
          await settle(botId, chat, entry, { status: 'failed', error: EMPTY_ERROR, answer: '' })
          return
        }
        await settle(botId, chat, entry, { status: 'done', answer: result.text })
        return
      }
    } catch (error) {
      if (signal.aborted || entry.status !== 'answering' || !alive(botId, chat, entry)) return
      const message = error?.message ?? String(error)
      rt.warn('ds-bot: side for %s failed: %s', botId, message)
      await settle(botId, chat, entry, { status: 'failed', error: message, answer: '' })
    }
  }

  const newChat = botId => ({ id: randomUUID(), botId, createdAt: Date.now(), updatedAt: Date.now(), entries: [] })

  async function sideNew({ sessionId: raw }) {
    const { botId } = locatePrivate(rt, raw, GROUP_REFUSAL)
    await readBot(botId)
    const chat = newChat(botId)
    await commit(botId, list => { list.push(chat); return true })
    return { chatId: chat.id }
  }

  async function sideAsk({ sessionId: raw, chatId, recent, text }) {
    const question = typeof text === 'string' ? text : ''
    if (question.trim() === '') throw Object.assign(new Error('Write a question.'), { code: 'bot/invalid' })
    const { sessionId, botId } = locatePrivate(rt, raw, GROUP_REFUSAL)
    await readBot(botId)
    const id = randomUUID(), controller = new AbortController()
    track(id, botId, controller)
    let started = false
    try {
      const agent = await rt.resolveAgent(sessionId)
      if (abandoned(botId)) throw stopError(botId)
      const snapshot = snapshotOf(rt, agent.session, ctx.get?.('sessionProjections'), answerText)
      const route = snapshot.header?.config
      if (!route?.provider || !route?.model) throw new Error('This Bot has not called a model yet. Send a normal message first.')
      const { chat, entry } = await commit(botId, list => {
        let chat
        if (typeof chatId === 'string' && chatId !== '') {
          chat = list.find(item => item.id === chatId)
          if (!chat) throw new Error(CHAT_ERROR)
        } else if (recent === true) {
          chat = [...list].filter(item => !answering(item)).sort((a, b) => b.updatedAt - a.updatedAt)[0]
        }
        if (!chat) { chat = newChat(botId); list.push(chat) }
        if (answering(chat)) throw new Error(BUSY_ERROR)
        const entry = { id, ...(isLocalAgentRoute(route.provider) ? { sessionId, nativeAside: 1 } : {}), question, answer: '', status: 'answering', createdAt: Date.now(), contextAudience: HUMAN_CHAT_CONTEXT }
        chat.entries.push(entry)
        chat.updatedAt = entry.createdAt
        return { chat, entry }
      })
      if (!alive(botId, chat, entry)) {
        if (knownEntry(botId, chat, entry)) return { chatId: chat.id, entryId: id }
        throw stopError(botId)
      }
      const done = complete(botId, chat, entry, snapshot, controller.signal).catch(error =>
        rt.warn('ds-bot: side completion for %s could not be persisted: %s', botId, error)
      ).finally(() => untrack(id))
      const flight = flights.get(id)
      if (flight) flight.done = done
      started = true
      return { chatId: chat.id, entryId: id }
    } finally {
      if (!started) untrack(id)
    }
  }

  async function sideCancel({ chatId, entryId }) {
    for (const [botId, current] of chats) {
      if (!current.some(c => c.id === chatId)) continue
      const changed = await commit(botId, list => {
        const chat = list.find(c => c.id === chatId)
        if (!chat) throw new Error(CHAT_ERROR)
        const entry = chat.entries.find(e => e.id === entryId)
        if (!entry) throw new Error(ENTRY_ERROR)
        if (entry.status !== 'answering') return false
        entry.status = 'cancelled'
        entry.finishedAt = Date.now()
        chat.updatedAt = entry.finishedAt
        return true
      })
      if (changed) flights.get(entryId)?.controller.abort()
      return { answering: changed }
    }
    throw new Error(CHAT_ERROR)
  }

  async function sideClose({ chatId }) {
    for (const [botId, current] of chats) {
      if (!current.some(c => c.id === chatId)) continue
      const ids = await commit(botId, list => {
        const pos = list.findIndex(c => c.id === chatId)
        if (pos < 0) return false
        return list.splice(pos, 1)[0].entries.map(entry => entry.id)
      })
      if (ids) {
        for (const id of ids) flights.get(id)?.controller.abort()
        await drain(ids)
        if (writes()) await clearNativeAsides(rt, botId, chatId)
      }
      break
    }
    return {}
  }


  // Plugin unload. The entry stays 'answering'; the next owning host records the restart.
  async function sideDispose() {
    disposing = true
    for (const flight of flights.values()) flight.controller.abort()
    await drain()
    await writing
  }

  // Clears the Bot's chats before the roster save, and waits out calls that
  // would otherwise finish into the deleted team.
  async function dropBot(botId) {
    dropped.add(botId)
    chats.delete(botId)
    reading.delete(botId)
    const ids = [...(byBot.get(botId) ?? [])]
    for (const id of ids) flights.get(id)?.controller.abort()
    await drain(ids)
    await writing
    if (sideDir && writes()) { await clearReceipts(botId); await clearNativeAsides(rt, botId) }
    if (sideDir !== undefined && writes()) await rm(botFile(botId), { force: true }).catch(error => rt.warn('ds-bot: side chats of %s not removed: %s', botId, error))
  }

  // Channel can be installed without the roster (the thinking route test).
  rt.onBotDelete?.(dropBot)

  rt[NATIVE_SIDE_RECOVERY] = async checkpoint => {
    const botId = checkpoint?.receipt?.side?.botId
    if (typeof botId !== 'string' || rt.botOf(botId) === undefined) throw new Error('Native side owner no longer exists')
    await readBot(botId)
    return findNativeAsideProof(rt, checkpoint)
  }
  const sideJoin = id => flights.get(id)?.done ?? Promise.resolve()

  Object.assign(rt, { sideNew, sideAsk, sideCancel, sideClose, sideJoin, sideDispose, sideView })
}
