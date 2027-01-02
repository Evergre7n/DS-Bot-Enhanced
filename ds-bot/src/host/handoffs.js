// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { invalidBackgroundReceipt } from '../shared/runaway-turn-guard.js'
import { replaceFileSync } from './files.js'
// Hand-offs: the work Bots give each other, and what each Bot is doing right now.
//
// A Bot's request to another Bot is a piece of work. What the recipient hands on while
// it works on it hangs below it, and the recipient's answer goes up only once all of
// that came back, together with what came back. Results find their way up by
// themselves, so no Bot needs to message one that waits for it, and that is the one
// hand-off refused. The open works are kept in state.json so a restart waits on.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LATE_ANSWER, MESSAGE_INLINE_MAX, TEXT_KEPT } from './constants.js'
import { headOf } from './text.js'
import { ownChatSessions, threadCurrentOfPart, threadOfPart } from './threads.js'

const minutes = since => {
  const count = Math.floor((Date.now() - since) / 60_000)
  return count < 1 ? 'for less than a minute' : `for ${count} min`
}
// A card can wait for days.
const forHowLong = since => {
  const hours = Math.floor((Date.now() - since) / 3_600_000)
  if (hours < 1) return minutes(since)
  if (hours < 24) return `for ${hours} hour${hours === 1 ? '' : 's'}`
  const days = Math.floor(hours / 24)
  return `for ${days} day${days === 1 ? '' : 's'}`
}

export function install(rt) {
  const { ctx, state } = rt
  const works = () => (state.works ??= {})
  // What came back, whole; state.json keeps the start of each.
  const whole = new Map()
  const save = () => void rt.save().catch(() => {})
  const nameOf = id => rt.botOf(id)?.name

  // The whole result of a work, in a file of its own: state.json is written whole on
  // every save, so it keeps only the start of a long result, and a restart would cut
  // that result short before it reached the Bot that asked for it.
  const resultsDir = join(rt.home, 'handoff-results')
  const resultPath = name => join(resultsDir, name)
  // A work id is a UUID, but a saved team could carry any name: it stays inside the
  // folder, and one that is not plain falls back to a hash of the id.
  const resultName = id => {
    const text = String(id)
    return `${/^[A-Za-z0-9_-]{1,80}$/.test(text) ? text : createHash('sha256').update(text).digest('hex')}.txt`
  }
  const keptName = file => (typeof file === 'string' && /^[A-Za-z0-9_-]+\.txt$/.test(file) ? file : undefined)
  const writes = () => rt.readOnly?.() === undefined

  // The result of a work, whole, in a file of its own. The file is written before the
  // team file names it, so a result that is claimed to exist is there.
  function keepResult(id, text) {
    if (text.length <= TEXT_KEPT || !writes()) return undefined
    const name = resultName(id)
    const path = resultPath(name)
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(resultsDir, { recursive: true })
      writeFileSync(temp, text, 'utf8')
      replaceFileSync(temp, path)
      return name
    } catch (error) {
      rt.warn('ds-bot: result of work %s not kept whole: %s', id, error)
      try {
        rmSync(temp, { force: true })
      } catch {}
      return undefined
    }
  }

  // 只有对应状态文件已成功替换，且该快照和当前内存都不再引用的全文，才可以清理。
  const retireResults = files => {
    const names = new Set(files.map(keptName).filter(Boolean))
    if (!names.size) return save()
    void rt.save({ afterHandoffSave: referenced => {
      if (!writes()) return
      for (const work of Object.values(rt.state?.works ?? {})) {
        for (const item of records(work)) names.delete(item.file)
      }
      for (const name of names) {
        if (referenced.has(name)) continue
        try { rmSync(resultPath(name), { force: true }) }
        catch (error) { rt.warn('ds-bot: could not remove a retired handoff result: %s', error) }
      }
    } }).catch(() => {})
  }

  // What came back for a work: the whole result if it is still to be found, else the
  // start of it. A result that a restart cut, or whose file is gone, is reported as
  // such and not passed on as if it were whole.
  function resultText(result) {
    if (whole.has(result.id)) return { text: whole.get(result.id), whole: true }
    if (result.length === undefined) return { text: result.text ?? '', whole: true }
    const name = keptName(result.file)
    if (name !== undefined) {
      try {
        const text = readFileSync(resultPath(name), 'utf8')
        if (text.length === result.length) return { text, whole: true }
      } catch {
        // The file is gone or unreadable: the start of the result is all there is.
      }
    }
    return { text: result.text ?? '', whole: false }
  }

  // The work a turn does: the request it answers, or the work a result that came back
  // (or a turn picked up again) goes on with.
  const workOf = info => (info === undefined ? undefined
    : info.role === 'request' && info.audience !== 'user' ? info.exchangeId : info.work)

  // `parent`: the work the sender was doing when it sent this one. `child`: the
  // session id of the subagent a run of this work belongs to — the run, not the
  // child, is the sub-work, so a child that is continued hands up a result per run.
  // `fromPart`: the part of the sender's own chat it wrote from, which its answer goes
  // back to when that is a background part.
  function openWork(id, { from, to, parent, fromRoom, room, name, child, fromPart, peerOrigin, summary }) {
    const above = parent === undefined ? undefined : works()[parent]
    const cleanSummary = typeof summary === 'string' && summary.trim() !== '' ? headOf(summary.replace(/\s+/gu, ' ').trim(), 240) : undefined
    works()[id] = { ...(peerOrigin?.ownerBotId === from ? { peerOrigin } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(room ? { room } : {}), ...(above ? { parent } : {}), ...(fromRoom ? { fromRoom } : {}), ...(fromPart ? { fromPart } : {}), ...(name ? { name } : {}), ...(child ? { child } : {}), ...(cleanSummary ? { summary: cleanSummary } : {}), open: [], results: [], at: Date.now() }
    if (above !== undefined) above.open.push(id)
    save()
  }

  // The answer to work `id` is on its way, with `result` from `name`. Returns the work
  // it goes on with. That work keeps waiting until a turn reads the answer (`taken`).
  function closeWork(id, name, text, extra = {}) {
    const work = works()[id]
    if (work === undefined) return undefined
    delete works()[id]
    // What it still waits for comes back to it alone.
    for (const child of Object.values(works())) if (child.parent === id) delete child.parent
    const above = works()[work.parent]
    if (above !== undefined) {
      // The whole result goes into a file of its own before the team file names it.
      above.results.push({ ...storedResult(id, text), name, ...(work.child ? { child: work.child } : {}), ...extra })
    }
    for (const result of records(work)) whole.delete(result.id)
    // Old state can still name these files until the replacement state lands.
    // A failed save must leave them available to the next host.
    retireResults(records(work).map(result => result.file))
    return above === undefined ? undefined : work.parent
  }
  // The subagent run a settlement notice names. The notice carries only the
  // child's id, and a child's runs end one after another, so it is the earliest
  // settled run of that child not read yet, else a run of it still out.
  const subWorkRun = (id) => {
    let settled
    let live
    for (const [workId, work] of Object.entries(works())) {
      for (const openId of work.open) {
        const result = work.results?.find(result => result.id === openId)
        if ((result?.child ?? works()[openId]?.child ?? openId) !== id) continue
        if (result === undefined) live ??= { id: openId, parent: workId }
        else if (settled === undefined || (result.at ?? 0) < settled.at) settled = { id: openId, parent: workId, at: result.at ?? 0 }
      }
    }
    return settled ?? live
  }
  // A settled run is handed back like a teammate's reply: its closing text joins
  // the results of the work it hung under. `id` is the run's id, `child` the
  // child's, which named the sub-work before runs did.
  function settleSubWork(id, text, child) {
    const key = works()[id] !== undefined ? id : child
    const work = works()[key]
    if (work === undefined) {
      // The wait was already given up: the run's closing text still reaches the
      // Bot that waited, marked late, and settles nothing a second time.
      lateSubWorkResult(id, child, text)
      return undefined
    }
    const { parent } = work
    closeWork(key, work.name ?? 'subagent', text)
    return parent
  }
  // The closing text of a run whose wait was given up: delivered like a late reply,
  // and only while the Bot that waited is still on the team.
  function lateSubWorkResult(id, child, text) {
    const late = takeAbandoned(id) ?? takeAbandoned(child)
    if (late === undefined || text === '') return
    const waiting = late.waiting ?? works()[late.parent]?.to
    if (waiting === undefined || rt.botOf(waiting) === undefined) return
    void rt.deliver({
      fromName: late.name ?? 'the subagent', toId: waiting, text: LATE_ANSWER + text, role: 'reply',
      exchangeId: randomUUID(), recordExchange: false,
    }).catch(error => rt.warn('ds-bot: the late result of %s did not reach %s: %s', late.name ?? 'a subagent', waiting, error))
  }
  // A fast child can settle before its tool result identifies the call that made it.
  const nameSubWork = (id, name) => {
    const work = Object.entries(works()).find(([key, work]) => (work.child ?? key) === id)?.[1]
      ?? Object.values(works()).flatMap(work => work.results ?? []).find(result => (result.child ?? result.id) === id)
    if (work === undefined || work.name === name) return
    work.name = name
    save()
  }

  const dropWork = (id) => {
    const work = works()[id]
    if (work === undefined) return
    const { parent } = work
    delete works()[id]
    for (const child of Object.values(works())) if (child.parent === id) delete child.parent
    const above = works()[parent]
    if (above !== undefined) above.open = above.open.filter(other => other !== id)
    for (const result of records(work)) whole.delete(result.id)
    retireResults(records(work).map(result => result.file))
  }

  function taken(workId, id, exchangeId) {
    const work = works()[workId]
    const result = exchangeId && work?.results?.find(r => r.id === id && r.boardNotice?.exchangeId === exchangeId)
    if (result) {
      delete result.boardNotice
      save()
    }
    if (work === undefined || !work.open.includes(id)) return
    work.open = work.open.filter(other => other !== id)
    save()
  }

  // A delivery the restart delayed is marked, so the answer that comes back for
  // the work says the request only arrived then.
  function lateWork(id) {
    const work = works()[id]
    if (work === undefined || work.late === true) return
    work.late = true
    save()
  }

  // The reply carrying a result never reached the asker: the failure reaches it
  // as an input instead (turns.js), which ends the wait when it is read like any
  // reply. The result kept with the work it was for is marked, so the answer
  // that goes up names it.
  function answerMissed(id) {
    for (const work of Object.values(works())) {
      if (!work.open.includes(id)) continue
      const result = (work.results ?? []).find(item => item.id === id)
      if (result !== undefined) result.failed = true
      save()
      return
    }
  }

  const owns = (botId, workId) => workId !== undefined && works()[workId]?.to === botId
  const hasCancelledChild = work => work?.results?.some(result => result?.abandonedReason === 'board-cancelled')
  const pendingNotice = work => work?.results?.some(result => !!result?.boardNotice)
  const waits = workId => (works()[workId]?.open.length ?? 0) > 0 || !!pendingNotice(works()[workId])
  function pendingPeersOf(workId, excludeChildId) {
    const work = workId === undefined ? undefined : works()[workId]
    if (!work || !Array.isArray(work.open) || work.open.length === 0) return []
    const names = []
    for (const childId of work.open) {
      if (childId === excludeChildId) continue
      const child = works()[childId]
      if (!child) continue
      const label = child.room !== undefined
        ? `group "${rt.roomOf(child.room)?.name ?? 'group'}"`
        : (nameOf(child.to) ?? child.name ?? 'teammate')
      if (label && !names.includes(label)) names.push(label)
    }
    return names
  }
  function records(work) {
    return work.progress ? [...work.results, ...work.progress] : work.results ?? []
  }

  function storedResult(id, text) {
    const file = keepResult(id, text)
    if (text.length > TEXT_KEPT) whole.set(id, text)
    return {
      id, text: headOf(text, TEXT_KEPT), at: Date.now(),
      ...(text.length > TEXT_KEPT ? { length: text.length } : {}),
      ...(file ? { file } : {}),
    }
  }

  async function alertWork(workId, text, { recoveryAt } = {}) {
    const work = works()[workId]
    if (!work?.from || work.fromRoom || work.room || !work.to || work.from === work.to) return false
    const asker = rt.botOf(work.from)
    if (!asker) return false
    const sessionId = work.fromPart && threadCurrentOfPart(asker, work.fromPart)
    let exchangeId
    if (recoveryAt !== undefined) {
      // 回执中断提示只认原发件会话。已落盘的投递与仍在队的投递均不能再发。
      if (!Number.isSafeInteger(recoveryAt) || (work.fromPart && !sessionId) || state.canceledDirectReplies?.[workId]
        || state.abandonedWorks?.[workId] || !rt.botOf(work.to)) return false
      exchangeId = 'dsbot-review-' + createHash('sha256')
        .update(JSON.stringify([workId, work.from, work.to, recoveryAt])).digest('hex')
      const sent = rt.exchangeOf?.(exchangeId, work.to, work.from)
      if (sent) return sent.role === 'reply' && sent.parentExchangeId === workId
        && sent.from === work.to && sent.to === work.from && !sent.replyTo
      const target = sessionId ?? rt.chatOf?.(work.from)
      if (rt.confirmWorkReview) {
        try {
          const verified = await rt.confirmWorkReview(exchangeId, work.to, work.from, target, workId)
          if (verified !== undefined) return verified
        } catch (error) {
          rt.warn('ds-bot: work review delivery could not be verified: %s', error)
          return false
        }
      }
      if (works()[workId] !== work || rt.unreadOf?.(target)?.some(m => m.exchangeId === exchangeId)) return false
    }
    return rt.deliver({
      fromId: work.to, toId: work.from, role: 'reply', parentExchangeId: workId,
      ...(sessionId ? { sessionId } : {}), ...(exchangeId ? { exchangeId } : {}), workAlert: true, text,
    }).then(() => true, error => {
      rt.warn('ds-bot: work alert delivery failed: %s', error)
      return false
    })
  }

  function recordProgress(workId, text) {
    const work = works()[workId]
    const body = text.trim()
    if (!work || !body || body === '[PASS]') return
    const id = 'progress-' + createHash('sha256').update(workId).update('\0').update(body).digest('hex')
    const progress = (work.progress ??= [])
    if (progress.some(item => item.id === id)) return
    progress.push(storedResult(id, body))
    if (/^\[(?:BLOCKED|DECISION_REQUIRED|FAILED)\](?:\s|$)/u.test(body)
      && !holdPeerReply(workId, true)) alertWork(workId, headOf(body, TEXT_KEPT))
  }

  function hold(workId, text, source) {
    const work = works()[workId]
    if (work === undefined || text === '' || invalidBackgroundReceipt(text)) return
    if (source?.role === 'reply' && work.from && !work.fromRoom && !work.room) recordProgress(workId, text)
    if (work.progress?.length) {
      const key = 'progress-' + createHash('sha256').update(workId).update('\0').update(text.trim()).digest('hex')
      work.heldProgressId = work.progress.find(item => item.id === key)?.id
    }
    delete work.needsFreshReply
    work.held = headOf(text, TEXT_KEPT)
    save()
  }
  // Who asked for the work, as the turn that answers a request sees its trigger.
  const askedBy = workId => {
    const work = works()[workId]
    return work === undefined ? undefined : { kind: 'bot', role: 'request', exchangeId: workId, senderSessionId: work.from, ...(work.fromPart ? { senderPart: work.fromPart } : {}), ...(work.fromRoom ? { senderRoomId: work.fromRoom } : {}) }
  }
  // 子项结算不能把暂存答复当作本人新提交的答复。只按原请求、原收件席与派单席核对。
  const checkingReplies = new Set()
  function replyState(id) {
    const work = works()[id]
    if (!work?.from || !work.to || work.fromRoom || work.room || work.child) return
    return rt.board?.store?.peerReplyState?.(id, work.from, work.to)
  }
  function preparePeerReply(id) {
    if (replyState(id) !== 'unavailable') return
    const work = works()[id], board = rt.board.store
    checkingReplies.add(id)
    return (async () => {
      await board.preparePeerWork()
      await board.settled()
      return work === works()[id] && board === rt.board?.store && replyState(id) !== 'unavailable'
    })().finally(() => checkingReplies.delete(id))
  }
  // 暂存原稿只作恢复依据。异常回执不得结束父任务或释放旧稿。
  function retainInterruptedReply(id) {
    const work = works()[id]
    if (work && !work.needsFreshReply) {
      work.needsFreshReply = true
      // 同一份旧稿有时也作为进度保存，保留审计记录，禁止将副本拼入新的终答。
      for (const item of work.progress ?? []) {
        if (work.heldProgressId ? item.id === work.heldProgressId :
            item.length === undefined && item.text && item.text === work.held?.trim()) item.withheld = true
      }
      save()
    }
  }
  function holdPeerReply(id, fresh) {
    if (!fresh && (works()[id]?.needsFreshReply || invalidBackgroundReceipt(works()[id]?.held))) return true
    const status = replyState(id)
    if (status === 'cancelled' || status === 'unavailable' || status === 'restricted') return true
    return !fresh && (status === 'open' || status === 'partial' || hasCancelledChild(works()[id]))
  }
  // The answer that goes up: what the Bot said last for this work, then what came back.
  function answerText(workId, reply, botName) {
    const work = works()[workId]
    const status = replyState(workId)
    // 上级只能收到本次有效答复或已确认的交付提示。拆单时不拼接已取消分支的历史。
    if (hasCancelledChild(work) && !reply.trim()) return 'A delegated task was cancelled. The parent task needs a new answer.'
    if (status === 'mixed' || status === 'partial') {
      return reply.trim() || 'Part of this assignment was cancelled. Check the submitted task on the board.'
    }
    if (status === 'submitted' && !reply.trim()) return 'The result was submitted on the task board.'
    const said = reply !== '' ? reply : work?.held ?? ''
    if (invalidBackgroundReceipt(said)) return 'Invalid acknowledgment withheld. A new answer is required.'
    const results = (work?.results ?? []).map(result => {
      const { text, whole } = resultText(result)
      if (invalidBackgroundReceipt(text)) return result.name + ': Invalid acknowledgment withheld.'
      const cut = whole ? '' : `\n[cut; ${result.length} characters in all, the rest was not kept]`
      if (result.failed === true) return `${result.name} could not send its reply to you; what it had answered:\n${text}${cut}`
      return `${result.name}:\n${text}${cut}`
    })
    const progress = (hasCancelledChild(work) ? [] : work?.progress ?? []).map(item => {
      const { text, whole } = resultText(item)
      if (item.withheld || invalidBackgroundReceipt(text)) return ''
      return whole ? text : text + ' [cut; full progress unavailable]'
    }).filter(text => text && text !== said.trim())
    if (progress.length) results.push(['[Progress]', ...progress].join('\n\n'))
    const body = results.length === 0 ? said || `${botName} finished without a reply.`
      : [said || `${botName} finished and wrote nothing more.`, `[Handed back to ${botName} for this work]`, ...results].join('\n\n')
    // The request reached its target only after a restart; the answer says so.
    return work?.late === true ? `[This request reached ${botName} only after DeepSeek Harness restarted.]\n\n${body}` : body
  }

  // The Bots waiting for the result of these works: whoever asked for each, and on up.
  function upstreamOf(workIds) {
    const bots = new Set()
    for (const workId of workIds) {
      const seen = new Set()
      for (let id = workId; id !== undefined && !seen.has(id) && works()[id] !== undefined; id = works()[id].parent) {
        seen.add(id)
        if (works()[id].from) bots.add(works()[id].from)
      }
    }
    return bots
  }

  // Two requests from one sender belong to the same work when they were sent for it.
  const sameWork = (id, parent) => (works()[id]?.parent ?? undefined) === (works()[parent] === undefined ? undefined : parent)

  // The works their Bots wait on, outside a turn that does them (`busy`): each with what
  // it handed on that has not come back yet. One that came back waits only to be read.
  const held = busy => Object.entries(works())
    .filter(([id, work]) => work.to !== undefined && work.open.length > 0 && !busy.has(id))
    .map(([id, work]) => ({ id, work, out: work.open.map(childId => ({ id: childId, work: works()[childId] })).filter(child => child.work !== undefined) }))
  const busyWith = sessionIds => new Set(sessionIds.map(sessionId => rt.live.get(sessionId)).filter(entry => entry?.turn !== undefined).map(entry => workOf(entry.info)).filter(Boolean))

  // Per Bot, the Bots and groups it waits for, and the Bots it does that work for.
  function waitingView() {
    const view = {}
    const add = (list, id) => { if (id !== undefined && !list.includes(id)) list.push(id) }
    for (const { work, out } of held(busyWith([...rt.live.keys()]))) {
      if (out.length === 0) continue
      const entry = view[work.to] ??= { bots: [], rooms: [], for: [], waits: [] }
      for (const { id, work: child } of out) {
        add(child.room ? entry.rooms : entry.bots, child.room ?? child.to)
        entry.waits.push({ id, ...(child.room ? { room: child.room, name: rt.roomOf(child.room)?.name } : { to: child.to, name: nameOf(child.to) ?? child.name }) })
      }
      add(entry.for, work.from)
    }
    return view
  }

  // Works whose wait was given up, kept so a reply that arrives afterwards is known
  // for a late answer instead of a new one. Small: a reply uses one up, and only the
  // newest are kept.
  const ABANDONED_KEPT = 100
  const abandonedWorks = () => (state.abandonedWorks ??= {})
  function rememberAbandoned(id, entry) {
    const map = abandonedWorks()
    map[id] = entry
    const ids = Object.keys(map)
    if (ids.length > ABANDONED_KEPT) {
      for (const old of ids.sort((a, b) => (map[a].at ?? 0) - (map[b].at ?? 0)).slice(0, ids.length - ABANDONED_KEPT)) delete map[old]
    }
    save()
  }
  // The abandoned wait a late reply is for, if any. One reply only: the note is used up.
  function takeAbandoned(id) {
    const map = abandonedWorks()
    const entry = map[id]
    if (entry === undefined) return undefined
    delete map[id]
    save()
    return entry
  }
  const cap = text => text.charAt(0).toUpperCase() + text.slice(1)
  const labelOfWork = work => (work.room !== undefined
    ? `the group chat "${rt.roomOf(work.room)?.name ?? 'a group chat'}"`
    : nameOf(work.to) ?? work.name ?? 'the other Bot')

  // Giving up one wait: the sub-work closes with an explicit result that says no reply
  // came back, so the work above it goes on. Only this branch settles; the parent's
  // other open works stay. `gone` is the startup sweep, whose target no longer exists.
  function abandonWork(id, reason = 'user') {
    const work = works()[id]
    const parent = work?.parent === undefined ? undefined : works()[work.parent]
    if (work === undefined || parent === undefined || !parent.open.includes(id)) return false
    const target = labelOfWork(work)
    const name = rt.botOf(work.to)?.name ?? work.name ?? (work.room !== undefined ? rt.roomOf(work.room)?.name : undefined) ?? 'the other Bot'
    const timedOut = reason === 'ttl-expired' || reason === 'stale-timeout'
    const text = reason === 'gone'
      ? cap(target) + ' is no longer on the team, so no reply can come back for the work handed to it. The user gave up waiting for that answer: this counts as its result. Go on with the work you were given, and say plainly that this answer is missing.'
      : timedOut
        ? 'No reply came back from ' + target + ' before its hand-off queue TTL expired, so the wait timed out automatically. This counts as its result: go on with the work you were given, and say plainly that this answer timed out.'
        : 'No reply came back from ' + target + ', and the user gave up waiting for it. This counts as its result: go on with the work you were given, and say plainly that this answer is missing.'
    rememberAbandoned(id, { at: Date.now(), from: work.from, to: work.to, room: work.room, parent: work.parent, name, reason, ...(work.privateReplyAttachments ? { stagedPrivateReply: true } : {}), ...(parent.to !== undefined ? { waiting: parent.to } : {}) })
    closeWork(id, name, text, { abandoned: true, abandonedAt: Date.now(), abandonedReason: reason })
    // The wait is over now, not when the Bot next reads the result.
    parent.open = parent.open.filter(other => other !== id)
    save()
    // The Bot that waited goes on with its work now, the same way a reply brings it back.
    const waitingBot = parent.to
    if (waitingBot !== undefined && rt.botOf(waitingBot) !== undefined) {
      const said = reason === 'gone'
        ? target + ' is no longer on the team, so the work you handed it has no answer. The user gave up waiting for it; this is its result. Go on with the work you were given.'
        : timedOut
          ? 'No reply came back from ' + target + ' before its hand-off queue TTL expired, so the wait timed out automatically. This is its result: go on with the work you were given.'
          : 'No reply came back from ' + target + ', and the user gave up waiting for it. This is its result: go on with the work you were given.'
      const targetSession = work.fromPart === undefined ? undefined : threadCurrentOfPart(rt.botOf(waitingBot), work.fromPart)
      void rt.deliver({
        fromId: work.to !== undefined && rt.botOf(work.to) !== undefined ? work.to : undefined,
        fromName: name, toId: waitingBot, ...(targetSession ? { sessionId: targetSession } : {}), text: said, role: 'reply', replyTo: id,
        exchangeId: randomUUID(), work: work.parent, abandoned: true, recordExchange: false,
      }).catch(error => rt.warn('ds-bot: giving up the wait for %s was not delivered: %s', waitingBot, error))
    }
    return true
  }

  // 通知与父项结果一同保存。若在队列落盘前退出，只能在原会话证明尚未收件后补交同一编号。
  const notifying = new Set()
  function boardNotice(workId, result, recovering) {
    const note = result?.boardNotice
    const parent = works()[workId]
    if (!note || !parent || notifying.has(note.exchangeId)) return
    const { fromId, toId, sessionId, exchangeId } = note
    const valid = () => works()[workId] === parent && parent.to === toId && parent.results.includes(result)
      && result.boardNotice === note && result.abandonedReason === 'board-cancelled'
      && rt.readOnly?.() === undefined && rt.botOf(fromId) && rt.botOf(toId)
      && (!rt.selfOf || rt.selfOf(sessionId) === toId) && !rt.groupOwners?.has(sessionId)
      && !state.canceledDirectReplies?.[workId] && !state.abandonedWorks?.[workId]
    if (!valid()) return
    notifying.add(exchangeId)
    const send = async () => {
      if (recovering) {
        const waiting = () => rt.referencedInflightWorkIds?.()?.has(exchangeId) !== false
        if (waiting()) return
        const log = await recovering(sessionId, { exchangeId })
        if (!valid() || !log || waiting()) return
        const receipt = log.find(e => e.type === 'user/message' && e.data?.source?.exchangeId === exchangeId)
        if (receipt) {
          const s = receipt.data.source
          if (s.role === 'reply' && s.abandoned && s.senderSessionId === fromId
              && s.work === workId && s.replyTo === result.id) taken(workId, result.id, exchangeId)
          return
        }
        if (log.historyOutcome !== 'exhausted') return
      }
      await rt.save({ required:true })
      if (!valid() || rt.referencedInflightWorkIds?.()?.has(exchangeId)) return
      await rt.deliver({ fromId, toId, sessionId, exchangeId, role:'reply', replyTo:result.id,
        work:workId, abandoned:true, recordExchange:false, text:result.text })
    }
    return send().catch(error => rt.warn('ds-bot: task cancellation notice retained: %s', error))
      .finally(() => notifying.delete(exchangeId))
  }
  function recoverBoardNotices(logOf) {
    for (const [id, work] of Object.entries(works())) {
      for (const result of work.results ?? []) if (result?.boardNotice) boardNotice(id, result, logOf)
    }
  }
  function cancelPeerWait(id, work, parent) {
    const bot = rt.botOf(work.from)
    if (!bot || !rt.botOf(work.to)) return false
    const target = work.fromPart ? threadCurrentOfPart(bot, work.fromPart) : rt.chatOf(work.from)
    if (!target || rt.selfOf && rt.selfOf(target) !== work.from || rt.groupOwners?.has(target)) return false
    const text = 'The task assigned to ' + labelOfWork(work) + ' was cancelled.'
    const result = { ...storedResult(id, text), name: nameOf(work.to), abandoned:true,
      abandonedAt: Date.now(), abandonedReason:'board-cancelled',
      boardNotice: { exchangeId:randomUUID(), sessionId:target, fromId:work.to, toId:work.from } }
    parent.results.push(result)
    parent.open = parent.open.filter(other => other !== id)
    boardNotice(work.parent, result)
    return true
  }

  function expireWork(id) {
    const work = works()[id]
    if (work === undefined) return false
    const parent = work.parent === undefined ? undefined : works()[work.parent]
    if (parent !== undefined && Array.isArray(parent.open) && parent.open.includes(id)) {
      return abandonWork(id, 'ttl-expired')
    }
    dropWork(id)
    return false
  }

  // A restart settles the waits whose target no longer exists, with the same path as a
  // user giving up: a deleted Bot or a deleted group. Those are the targets the team
  // file states for certain. A subagent run is left to the menu: whether its Session
  // still exists cannot be told apart from a DSH that cannot read Sessions, and a
  // running child must not be given up on a guess.
  const STALE_WORK_GRACE_MS = 15 * 60_000
  const STALE_CANCELLED_WORK_TTL_MS = 24 * 60 * 60_000
  const WORK_RECONCILE_INTERVAL_MS = 5 * 60_000
  const ACTIVE_BG_TASK_STATUSES = new Set(['running', 'waiting_work', 'waiting_approval'])

  function reconcileLostWorks({ graceMs = STALE_WORK_GRACE_MS } = {}) {
    if (rt.readOnly?.() !== undefined) return 0
    // 看板刚重启、换写锁或尚未读完时，缺一份引用清单不能当作没人等待。
    const board = rt.board?.store
    const assigned = board?.pendingPeerWork?.({ includeCancelled: true })
    if (board?.pendingPeerWork && !assigned) return 0
    let dirty = false
    let pruned = 0
    const droppedResultFiles = []

    // 1. Settle waits whose target Bot or group was deleted from the team.
    for (const [id, work] of Object.entries(works())) {
      if (work.parent !== undefined && works()[work.parent] !== undefined && works()[work.parent].open.includes(id)) {
        const gone = work.room !== undefined ? rt.roomOf(work.room) === undefined
          : work.to !== undefined ? rt.botOf(work.to) === undefined
            : false
        if (gone) abandonWork(id, 'gone')
        continue
      }
      if (work.parent !== undefined && works()[work.parent] === undefined) {
        delete work.parent
        dirty = true
      }
      const rootTargetGone = (work.from !== undefined && rt.botOf(work.from) === undefined)
        || (work.to !== undefined && rt.botOf(work.to) === undefined)
        || (work.room !== undefined && rt.roomOf(work.room) === undefined)
      if (work.parent === undefined && rootTargetGone) {
        dropWork(id)
        pruned += 1
      }
    }

    // 2. Once startup recovery has settled (or in unit tests without resume.js), prune
    //    orphaned leaf works bottom-up when no live turn, queued delivery, active task,
    //    room round, or subagent session references them past the grace window.
    const inflightIds = typeof rt.referencedInflightWorkIds === 'function'
      ? rt.referencedInflightWorkIds()
      : new Set()
    if (inflightIds !== null) {
      const now = Date.now()
      const protectedIds = new Set([...inflightIds, ...checkingReplies])
      const liveSessionIds = new Set()
      const liveWorkIds = new Set(checkingReplies)
      const cancelledOrders = new Set()
      const protectInput = source => {
        if (!source) return
        const work = workOf(source)
        if (work) {
          protectedIds.add(work)
          liveWorkIds.add(work)
        }
        for (const field of ['exchangeId', 'work', 'replyTo']) {
          const value = source[field]
          if (typeof value === 'string' && value) protectedIds.add(value)
        }
      }
      for (const [sessionId, entry] of rt.live.entries()) {
        // 收件先于回合、切步让出、延后答复均可能暂时没有当前主输入。
        protectInput(entry?.pending)
        protectInput(entry?.carry?.info)
        for (const row of entry?.carry?.joined ?? []) protectInput(row?.info)
        for (const row of entry?.carry?.later ?? []) protectInput(row?.info)
        if (entry?.turn === undefined) continue
        liveSessionIds.add(sessionId)
        protectInput(entry.info)
        for (const row of entry.joined ?? []) protectInput(row?.info)
        for (const row of entry.later ?? []) protectInput(row?.info)
      }
      // 上游重试有自己的输入编号，收件箱和运行中回合可能都不再引用原请求。
      // 同时保留清理与结果释放两处保护，避免提前结束上级等待，或投递旧的半成品。
      for (const bot of Object.values(state.bots ?? {})) {
        const retry = bot?.upstreamRetry
        if (retry?.internalTurn !== true || !Array.isArray(retry.heldPeers)) continue
        for (const source of retry.heldPeers) {
          const key = source?.exchangeId
          if (typeof key !== 'string' || !key || source.kind !== 'bot' || source.role !== 'request'
            || source.audience === 'user' || source.abandoned || state.canceledDirectReplies?.[key]
            || state.abandonedWorks?.[key]) continue
          const work = works()[key]
          if (work?.to !== bot.id || !work?.from || work.from !== source.senderSessionId
            || work.fromPart !== source.senderPart || work.fromRoom !== source.senderRoomId || work.room
            || !rt.botOf(work.from)) continue
          protectedIds.add(key)
          liveWorkIds.add(key)
        }
      }
      // 已接单后暂时受阻的工作仍由原发件人等待。不能凭相同标题或席位接管另一条等待。
      for (const { id, from, to } of assigned ?? []) {
        const work = works()[id]
        if (work && work.from === from && work.to === to && !work.fromRoom && !work.room && !work.child
          && !state.canceledDirectReplies?.[id] && !state.abandonedWorks?.[id]) {
          // 已取消的卡不保活空记录。未结或已取消的原派单都不能自动回传暂存答复。
          const status = replyState(id)
          if (status === 'submitted' || status === 'mixed') continue
          if (status === 'cancelled') cancelledOrders.add(id)
          else protectedIds.add(id)
          liveWorkIds.add(id)
        }
      }
      const taskWaitingSenderBots = new Set()
      for (const bot of Object.values(state.bots ?? {})) {
        for (const task of bot?.tasks ?? []) {
          if (!task || !ACTIVE_BG_TASK_STATUSES.has(task.status)) continue
          const sid = task.sessionId
          const taskAlive = (sid && liveSessionIds.has(sid))
            || (sid && rt.waitsForApproval?.(sid) === true)
            || (sid && (rt.unreadOf?.(sid)?.length ?? 0) > 0)
            || task.status === 'waiting_work'
            || (now - (task.updatedAt ?? task.startedAt ?? 0) < graceMs)
          if (!taskAlive) continue
          if (task.status === 'waiting_work' && bot?.id) taskWaitingSenderBots.add(bot.id)
          for (const key of ['exchangeId', 'workId', 'id']) {
            const val = task[key]
            if (typeof val === 'string' && val !== '') protectedIds.add(val)
          }
        }
      }
      // Protect works directly originated from an active waiting_work background task thread
      for (const [id, work] of Object.entries(works())) {
        if (!cancelledOrders.has(id) && work?.from && work.fromPart && taskWaitingSenderBots.has(work.from)) {
          const bot = rt.botOf(work.from)
          const thread = bot ? threadOfPart(bot, work.fromPart) : undefined
          if (thread?.thread === 'task' && bot.tasks?.[thread.index]?.status === 'waiting_work') {
            protectedIds.add(id)
          }
        }
      }
      const roomWork = rt.roomWorkView?.() ?? {}
      for (const [id, work] of Object.entries(works())) {
        if (work.child && (liveSessionIds.has(work.child) || (rt.unreadOf?.(work.child)?.length ?? 0) > 0)) {
          protectedIds.add(id)
        }
        if (work.room !== undefined && Array.isArray(roomWork[work.room]) && roomWork[work.room].length > 0) {
          protectedIds.add(id)
        }
      }

      const isBoardWorkReapable = (workId, w) => {
        if (!w || w.room !== undefined || w.fromRoom !== undefined || w.child !== undefined || !w.from || !w.to) return false
        const terminal = rt.board?.isPeerWorkTerminal?.(workId, w.from, w.to)
        if (terminal === 'done') return !w.privateReplyAttachments && !pendingNotice(w)
        if (terminal === 'cancelled') {
          return typeof w.at === 'number' && now - w.at >= STALE_CANCELLED_WORK_TTL_MS
            && !w.privateReplyAttachments && !pendingNotice(w)
        }
        return false
      }
      const activeHeld = (workId, w) => typeof w?.held === 'string' && w.held.trim() !== '' && !isBoardWorkReapable(workId, w)

      const hasAliveAncestorOrSelf = (startId) => {
        const seen = new Set()
        for (let cur = startId; cur !== undefined && !seen.has(cur); cur = works()[cur]?.parent) {
          seen.add(cur)
          const w = works()[cur]
          if (!w) break
          if (protectedIds.has(cur)
            || activeHeld(cur, w)
            || (typeof w.at === 'number' && now - w.at < graceMs)) {
            return true
          }
        }
        return false
      }

      // 仅处理当前仍在等待的已核实父子关系。已有运行、回执或附件时不抢结算。
      for (const id of cancelledOrders) {
        const work = works()[id]
        const parent = works()[work?.parent]
        if (!work || !parent || parent.to !== work.from || !parent.open?.includes(id)
          || work.held !== undefined && typeof work.held !== 'string'
          || protectedIds.has(id) || work.open?.length
          || work.privateReplyAttachments || parent.results?.some(r => r.id === id)
          || typeof work.at !== 'number' || now - work.at < graceMs) continue
        if (!cancelPeerWait(id, work, parent)) protectedIds.add(id)
      }
      for (const [id, work] of Object.entries(works())) {
        // 已读只证明收到了子项取消通知，不能把上级的旧稿放行；超 24h 且已终态的僵尸根单除外。
        if (!hasCancelledChild(work) || isBoardWorkReapable(id, work)) continue
        protectedIds.add(id)
        liveWorkIds.add(id)
      }
      for (const id of cancelledOrders) {
        const held = works()[id]
        if (isBoardWorkReapable(id, held)) continue
        if (held?.progress?.length || held?.results?.length || held?.privateReplyAttachments) protectedIds.add(id)
      }
      const parentsWithPrunedChild = new Set()
      for (let pass = 0; pass < 16; pass += 1) {
        let passChanged = false
        for (const [id, work] of Object.entries(works())) {
          if (work === undefined) continue
          if (work.parent !== undefined && works()[work.parent] === undefined) {
            delete work.parent
            dirty = true
            passChanged = true
          }
          const hasHeld = activeHeld(id, work)
          const aliveSelf = protectedIds.has(id)
            || hasHeld
            || (typeof work.at === 'number' && now - work.at < graceMs)
          if (Array.isArray(work.open) && work.open.length > 0) {
            const settledIds = new Set((work.results ?? []).map(item => item?.id).filter(Boolean))
            const filtered = work.open.filter(openId => works()[openId] !== undefined || ((aliveSelf || protectedIds.has(openId)) && settledIds.has(openId)))
            if (filtered.length !== work.open.length) {
              work.open = filtered
              dirty = true
              passChanged = true
            }
          }
          const openLen = Array.isArray(work.open) ? work.open.length : 0
          if (openLen === 0 && !aliveSelf) {
            const parentId = work.parent
            const parentWork = parentId !== undefined ? works()[parentId] : undefined
            if (parentWork !== undefined && Array.isArray(parentWork.open) && parentWork.open.includes(id)) {
              const parentHasHeld = activeHeld(parentId, parentWork)
              const upstreamWaiting = parentHasHeld || hasAliveAncestorOrSelf(parentId)
              if (upstreamWaiting) {
                if (!parentHasHeld && parentWork.to !== undefined && rt.botOf(parentWork.to) !== undefined) {
                  // Parent has no held reply yet and an upstream caller is actively waiting:
                  // settle via abandonWork so the parent Bot receives the timeout notice and can finish.
                  if (abandonWork(id, 'stale-timeout')) {
                    dirty = true
                    passChanged = true
                    pruned += 1
                    continue
                  }
                }
                const childTarget = labelOfWork(work)
                const childName = rt.botOf(work.to)?.name ?? work.name ?? 'the other Bot'
                ;(parentWork.results ??= []).push({
                  id,
                  name: childName,
                  text: `No reply came back from ${childTarget} before the hand-off timeout; settled automatically.`,
                  abandoned: true,
                  abandonedReason: 'stale-timeout',
                  at: now,
                })
                parentsWithPrunedChild.add(parentId)
              }
              parentWork.open = parentWork.open.filter(other => other !== id)
            }
            delete works()[id]
            for (const result of records(work)) {
              whole.delete(result.id)
              if (result.file) droppedResultFiles.push(result.file)
            }
            dirty = true
            passChanged = true
            pruned += 1
          }
        }
        if (!passChanged) break
      }

      // 3. Release any parent work stuck with `open: []` and non-empty `held` once no live
      //    turn or unread inbound message is running for that work (bottom-up across chains).
      for (let settlePass = 0; settlePass < 8; settlePass += 1) {
        let settledAny = false
        for (const [id, work] of Object.entries(works())) {
          if (work === undefined) continue
          const openLen = Array.isArray(work.open) ? work.open.length : 0
          const hasHeld = activeHeld(id, work)
          if (openLen !== 0 || !hasHeld || work.needsFreshReply || invalidBackgroundReceipt(work.held) || liveWorkIds.has(id)
              || rt.board?.isPeerWorkTerminal?.(id, work.from, work.to) === 'cancelled') continue
          // If the recipient still has a queued/inbox message for this work (e.g. a normal reply
          // not yet consumed), wait for that turn unless we just pruned its last orphan child.
          if (inflightIds.has(id) && !parentsWithPrunedChild.has(id)) continue
          if (work.from === undefined || rt.botOf(work.from) === undefined || work.to === undefined || rt.botOf(work.to) === undefined) {
            delete works()[id]
            dirty = true
            pruned += 1
            settledAny = true
            continue
          }
          const senderName = nameOf(work.to) ?? 'The other Bot'
          const text = answerText(id, '', senderName)
          const targetSession = work.fromRoom !== undefined
            ? rt.roomOf(work.fromRoom)?.sessions?.[work.from]
            : (work.fromPart === undefined ? undefined : threadCurrentOfPart(rt.botOf(work.from), work.fromPart))
          const peerOrigin = work.peerOrigin?.ownerBotId === work.from ? work.peerOrigin : undefined
          const upstreamParent = closeWork(id, senderName, text)
          const deliverReply = (long) => rt.deliver({
            fromId: work.to,
            toId: work.from,
            ...(targetSession ? { sessionId: targetSession } : {}),
            text: long?.text ?? text,
            ...(long?.length === undefined ? {} : { files: long.files, length: long.length }),
            role: 'reply',
            replyTo: id,
            ...(peerOrigin ? { peerOrigin } : {}),
            exchangeId: randomUUID(),
            ...(upstreamParent ? { work: upstreamParent } : {}),
          }).catch(error => rt.warn('ds-bot: releasing held reply for %s failed: %s', id, error))
          if (text.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function') {
            void rt.attachLong(text, `Answer from ${senderName}.txt`).then(deliverReply, () => deliverReply(undefined))
          } else {
            void deliverReply(undefined)
          }
          dirty = true
          pruned += 1
          settledAny = true
        }
        if (!settledAny) break
      }
    } else {
      for (const work of Object.values(works())) {
        if (!Array.isArray(work.open) || work.open.length === 0) continue
        const settledIds = new Set((work.results ?? []).map(item => item?.id).filter(Boolean))
        const filtered = work.open.filter(openId => works()[openId] !== undefined || settledIds.has(openId))
        if (filtered.length !== work.open.length) {
          work.open = filtered
          dirty = true
        }
      }
    }

    if (dirty) retireResults(droppedResultFiles)
    return pruned
  }
  // A host without a context (the narrow tests) has no startup to reconcile. The sweep
  // waits a tick: the team file loads through every module's own setup, and this module
  // is installed before the ones that load it.
  ctx?.effect?.(() => {
    let disposed = false
    const sweep = async () => {
      if (disposed || rt.readOnly?.() !== undefined) return
      await rt.board?.store?.preparePeerWork?.()
      if (!disposed) reconcileLostWorks()
    }
    const timer = setTimeout(() => {
      void rt.load().then(sweep).catch(error => rt.warn('ds-bot: lost waits not settled: %s', error))
    }, 0)
    const periodic = setInterval(() => {
      void sweep().catch(error => rt.warn('ds-bot: periodic work reconcile failed: %s', error))
    }, WORK_RECONCILE_INTERVAL_MS)
    periodic?.unref?.()
    return () => {
      disposed = true
      clearTimeout(timer)
      clearInterval(periodic)
    }
  }, 'ds-bot: lost hand-offs')

  // A deleted Bot answers no more work and waits for none.
  function forgetBot(botId) {
    const waiting = Object.entries(works()).filter(([, work]) => work.to === botId).map(([id]) => askedBy(id))
    for (const [id, work] of Object.entries(works())) if (work.from === botId && work.to !== botId) dropWork(id)
    return waiting
  }

  // What a Bot is doing, in one line for the Bots that work with it.
  function statusOf(botId) {
    const chat = rt.chatOf(botId)
    // A Bot's own chat may keep parts running in the background, as its group Sessions
    // may run: a Bot working there is not idle, and the line says where.
    const bot = rt.botOf(botId)
    const own = bot === undefined ? [chat] : ownChatSessions(bot)
    const sessions = [...new Set([...own, ...(rt.groupSessionsOf?.(botId) ?? [])])]
    const place = sessionId => {
      const room = rt.roomOf((rt.activeRoomOf?.(sessionId) ?? rt.groupOwners.get(sessionId))?.roomId)
      if (room) return `in group "${room.name}"`
      const task = rt.taskBySession?.(sessionId)?.task
      if (task !== undefined) return `in background task "${task.title}"`
      return 'in its own chat'
    }
    const forWhom = (sessionId, info) => {
      if (rt.activeRoomOf?.(sessionId, info) !== undefined || rt.groupOwners.has(sessionId)) return info?.askedBy && nameOf(info.askedBy) ? `, for ${nameOf(info.askedBy)}` : ''
      const asker = info?.role === 'request' || info?.role === 'stopped' ? info.senderSessionId : works()[workOf(info)]?.from
      if (asker !== undefined) return nameOf(asker) ? `, for ${nameOf(asker)}` : ''
      return info === undefined ? ', for the user' : ''
    }
    const doing = (entry) => {
      const what = rt.doingOf?.(entry) ?? {}
      const now = Date.now()
      const turnAgeMs = now - (entry?.since ?? now)
      const actAgeSec = Number.isFinite(entry?.lastActivityAt) ? Math.max(0, Math.round((now - entry.lastActivityAt) / 1000)) : undefined
      const pulse = turnAgeMs >= 60_000 && actAgeSec !== undefined ? ` [active ${actAgeSec}s ago, steps=${entry?.toolCount ?? 0}]` : ''
      if (what.tool) {
        const detail = what.target
          ? ` on ${what.target}`
          : ((what.tool === 'cli' || what.tool === 'read') && what.note ? ` (${what.note.slice(0, 80)})` : '')
        return `: running ${what.tool}${detail}${pulse}`
      }
      if (what.said) return `: "${what.said.slice(0, 100)}"${pulse}`
      return pulse ? `: thinking${pulse}` : ''
    }
    const lines = []
    const approval = (rt.approvalsView?.() ?? []).find(entry => entry.botId === botId)
    const switching = [...(rt.switchJobs?.() ?? [])].find(job => job.botId === botId)
    const running = sessions.filter(sessionId => rt.live.get(sessionId)?.turn !== undefined)
    if (approval !== undefined) lines.push(`waiting for the user's approval to run ${approval.tool || 'a tool'} ${place(approval.sessionId)} (${minutes(approval.at)})`)
    else if (switching !== undefined) lines.push(`moving on to a fresh part of its ${switching.roomId ? `conversation in group "${rt.roomOf(switching.roomId)?.name ?? '?'}"` : 'own chat'}`)
    for (const sessionId of approval === undefined && switching === undefined ? running : []) {
      const entry = rt.live.get(sessionId)
      lines.push(`working ${place(sessionId)} ${minutes(entry.since ?? Date.now())}${forWhom(sessionId, entry.info)}${doing(entry)}`)
    }
    const activeBusy = busyWith(running)
    for (const { work, out } of held(activeBusy)) {
      if (work.to !== botId) continue
      const forName = nameOf(work.from) ? `, for ${nameOf(work.from)}` : ''
      const on = [...new Set(out.map(({ work: child }) => (child.room ? `group "${rt.roomOf(child.room)?.name ?? 'a group'}"` : child.name ?? nameOf(child.to) ?? 'a teammate')))]
      lines.push(on.length > 0 ? `waiting for ${on.join(' and ')} to hand back work${forName}` : `about to go on with work${forName}, whose results came back`)
    }
    // Surface direct inbound open works owed to colleagues (e.g. OpsBot5 waiting on OpsBot2 after restart/model switch)
    for (const [workId, work] of Object.entries(works())) {
      if (work.to !== botId || (work.open?.length ?? 0) > 0 || activeBusy.has(workId) || replyState(workId) === 'cancelled') continue
      const askerName = nameOf(work.from)
      if (!askerName) continue
      const brief = work.summary ? `: "${work.summary.slice(0, 120)}"` : ''
      lines.push(`owed hand-off reply to ${askerName} (waiting ${forHowLong(work.at ?? Date.now())})${brief}`)
    }
    if (lines.length === 0) lines.push('idle')
    for (const [kind, card] of [['question', state.questions?.[chat]], ['view', state.views?.[chat]]]) {
      if (card !== undefined) lines.push(`a ${kind} card in its own chat has waited for the user's answer ${forHowLong(card.askedAt)}`)
    }
    const unread = new Map()
    for (const args of rt.unreadOf?.(chat) ?? []) {
      const name = nameOf(args.fromId)
      if (name !== undefined) unread.set(name, (unread.get(name) ?? 0) + 1)
    }
    if (unread.size > 0) lines.push(`not read yet: ${[...unread].map(([name, count]) => `${count} from ${name}`).join(', ')}`)
    return lines.join('; ')
  }

  Object.assign(rt, { recoverBoardNotices, cancelledPeerWork: id => replyState(id) === 'cancelled', preparePeerReply, retainInterruptedReply, holdPeerReply, workOf, openWork, closeWork, dropWork, expireWork, takenWork: taken, lateWork, answerMissed, ownsWork: owns, waitsWork: waits, pendingPeersOf, alertWork, recordProgress, holdWork: hold, workAsker: askedBy, answerText, upstreamOf, sameWork, forgetBotWork: forgetBot, statusOf, waitingView, settleSubWork, subWorkRun, nameSubWork, abandonWork, abandonedWork: takeAbandoned, reconcileLostWorks })
}
