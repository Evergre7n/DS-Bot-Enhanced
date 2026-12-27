// 旧记录始终由原模块管理。只保存当前权限下核对过的编号，读取详情时重新解析。
import { boardIsolated, decide, roomAssignments } from './board-intake.js'
import { isActiveTask } from './threads.js'

const check = value => { if (!value) throw new Error('Linked record or assignment unavailable') }
const label = value => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, 180)
const openGroup = row => ['active','blocked','review'].includes(row?.status)
const same = (a,b) => a.kind === b.kind && a.id === b.id
const userText = entry => (entry?.content ?? []).filter(p => p?.type === 'text').map(p => p.text).join('\n').trim()
const asRef = args => {
  const kind = args.record_kind
  const id = args.record_id
  check(['group_task','group_todo','background','schedule','message','assignment'].includes(kind)
    && typeof id === 'string' && id.trim() && id.length <= 512)
  return { kind, id }
}

function participant(rt, who) {
  const bot = rt.botOf(who.botId)
  const room = who.roomId ? rt.roomOf(who.roomId) : undefined
  if (!bot || (who.roomId && !room?.members.includes(who.botId))) return
  return { bot, room }
}

async function record(rt, who, ref) {
  const current = participant(rt, who)
  if (!current) return
  const { room, bot } = current
  const { kind, id } = ref
  let row
  if (kind === 'group_task') {
    row = Object.values(room?.tasks ?? {}).find(t => t.id === id && t.botId === bot.id)
    if (row) return { ...ref, title: label(row.goal), status: row.status, open: openGroup(row) }
  } else if (kind === 'group_todo') {
    row = room?.todos?.find(t => t.id === id)
    if (row) return { ...ref, title: label(row.text), status: row.done ? 'done' : 'active', open: !row.done }
  } else if (kind === 'background') {
    row = bot.tasks?.find(t => t.id === id && t.roomId === who.roomId)
    if (row) return { ...ref, title: label(row.title), status: row.status, open: isActiveTask(row) }
  } else if (kind === 'schedule') {
    row = await rt.boardSchedule?.(id, who)
    if (row && participant(rt, who)) return { ...ref, title: label(row.title), status: row.status, open: false }
  } else if (kind === 'assignment' && !room) {
    row = Object.hasOwn(rt.state.works ?? {}, id) ? rt.state.works[id] : undefined
    if (row?.to === bot.id && row.from && rt.botOf(row.from) && !row.fromRoom && !boardIsolated(rt, row.from)
      && !boardIsolated(rt, bot.id) && !row.closed && !row.cancelled) {
      return { ...ref, status: 'active', open: true }
    }
  }
}

export async function resolveLinks(rt, card) {
  if (!card.links?.length) return card
  const links = await Promise.all(card.links.map(async ({ kind, id }) => {
    const row = await record(rt, { botId:card.botId, roomId:card.roomId }, { kind, id }).catch(() => undefined)
    return row ? { kind, id, title: row.title, status: row.status, available: true } : { kind, id, available: false }
  }))
  return { ...card, links }
}

export function createTaskLinks(rt, store) {
  function candidates(who) {
    const current = participant(rt, who)
    if (!current) return []
    const { room, bot } = current
    const rows = []
    for (const task of Object.values(room?.tasks ?? {})) {
      if (task.botId === bot.id && openGroup(task)) rows.push({ kind:'group_task', id:task.id, title:label(task.goal) })
    }
    for (const task of bot.tasks ?? []) if (task.roomId === who.roomId && isActiveTask(task)) {
      rows.push({ kind:'background', id:task.id, title:label(task.title) })
    }
    // 排队中尚未读到的派单不能因查看存量任务提前进入工作上下文。
    if (!room && !boardIsolated(rt, bot.id)) {
      const info = rt.live?.get(rt.chatOf(bot.id))?.info
      const id = info?.exchangeId
      if (id && info.role === 'request' && rt.state.works?.[id]?.to === bot.id) rows.push({ kind:'assignment', id })
    }
    return rows
  }
  async function backlog(who) {
    const rows = candidates(who)
    if (!rows.length) return []
    const used = await store.linked(who)
    return rows.filter(r => !used.has(r.kind + ':' + r.id))
  }
  async function link(who, args) {
    const ref = asRef(args)
    const card = await store.get(who, args.id)
    check(card?.botId === who.botId && card.roomId === who.roomId)
    const row = await record(rt, who, ref)
    check(row && (ref.kind !== 'assignment' || ref.id === card.inputId))
    return store.act(who, { id:card.id, action:'link', ref })
  }
  async function groupOrigin(who, args) {
    const { room } = participant(rt, who) ?? {}
    check(room && Number.isSafeInteger(args.room_seq) && args.room_seq > 0)
    const row = await rt.groupLine(room.id, args.room_seq)
    check(row && row.seq === args.room_seq && !row.kind && !row.via && (row.botId || row.who === 'User'))
    const people = room.members.map(id => rt.botOf(id)).filter(bot => bot && bot.id !== row.botId)
    const goal = roomAssignments(row.displayText ?? row.text, people).find(g => g.botId === who.botId && g.kind === 'assign')
    check(goal && participant(rt, who))
    const inputId = 'room:' + room.id + ':' + row.seq
    const issuerId = goal.parentBotId ?? row.botId
    let parentId
    if (goal.parentBotId) {
      const leaders = await store.list({ user:true, roomId:room.id }, { compact:true,
        filter: card => card.botId === issuerId && card.inputId === inputId })
      check(leaders.length === 1)
      parentId = leaders[0].id
    }
    return { source:'room', roomId:room.id, roomSeq: row.seq, issuerId, parentId, inputId, title:goal.title }
  }
  async function directOrigin(who, agent, args, ref) {
    const task = ref.kind === 'background' && rt.botOf(who.botId)?.tasks?.find(t => t.id === ref.id)
    const exchange = ref.kind === 'assignment' ? ref.id : task?.exchangeId
    const messageId = ref.kind === 'message' ? ref.id : args.message_id
    const sessionId = task?.from || agent.id
    check(sessionId && rt.selfOf(sessionId) === who.botId && !rt.groupOwners?.has(sessionId) && !rt.pastOwners?.get(sessionId)?.roomId)
    check(exchange || messageId)
    const read = rt.ctx.get('sessionQuery')
    const snapshot = await read.observeSession(sessionId, { signal: AbortSignal.timeout(5000) })
    try {
      const events = snapshot.events.filter(e => e.type === 'user/message'
        && (!messageId || e.data.id === messageId) && (!exchange || e.data.source?.exchangeId === exchange))
      check(events.length === 1 && rt.selfOf(sessionId) === who.botId)
      const entry = events[0].data, src = entry.source
      check((src?.kind === 'user' || (src?.kind === 'bot' && src.role === 'request' && src.senderSessionId)) && !src.roomId && !src.handoff && !src.workAlert)
      const raw = userText(entry)
      const plan = decide(src.kind === 'bot' && src.form === 'relay' ? raw.slice(raw.indexOf('\n') + 1) : raw, src)
      check(plan.kind === 'assign')
      const issuerId = src.kind === 'bot' ? src.senderSessionId : undefined
      if (exchange) check(issuerId && rt.state.works?.[exchange]?.from === issuerId && rt.state.works[exchange].to === who.botId)
      return { inputId:src.rpcId || src.exchangeId || entry.id, messageId:entry.id, sessionId, source:src.kind, issuerId, title:plan.title }
    } finally { snapshot[Symbol.dispose]?.() }
  }
  async function backfill(who, agent, args) {
    const ref = asRef(args)
    check(args.confirmed === true && ref.kind !== 'schedule')
    const journal = ref.kind === 'message'
    if (!journal) check((await record(rt, who, ref))?.open)
    const original = who.roomId ? await groupOrigin(who, args) : await directOrigin(who, agent, args, ref)
    if (!journal) check((await record(rt, who, ref))?.open)
    const ticket = await store.offer({ ...original, botId:who.botId, links:journal ? [] : [ref] })
    if (!journal && !ticket.links.some(r => same(r,ref))) await link(who, { ...args,id:ticket.id })
    return ticket
  }
  return { candidates, backlog, link, backfill }
}
