import { restoreRotation, rotate } from './priority-rotation.js'

export function mainBotPreemptEnabled(rt) {
  return rt.mainBotPreemptEnabled?.() === true || rt.state?.prefs?.mainBotPreempt === true
}

// 同席跨重启保留连续加急次数。仅使用会话历史、领取通知和公开的收件箱命令。
const limit = 3
const peer = s => s?.kind === 'bot' && s.form === 'relay' && s.role !== 'board' && s.audience !== 'user' && s.exchangeId
function recent(session) {
  const result = { count: 0, turn: -1 }
  const events = session.snapshotEvents()
  let first
  for (let i = events.length - 1; i >= 0 && result.count < limit; --i) {
    const { type, data } = events[i]
    if (type === 'user/message' && peer(data?.source)) first = data.source
    if (type !== 'turn/start') continue
    if (first) {
      if (result.turn === -1) result.turn = data.turn
      if (first.mainBotPriority !== true) break
      result.count++
      first = undefined
    }
  }
  return result
}

function arrivedDuringBurst(journal,rows) {
  // 只在同席首次遇到竞争时核对仍待领取的编号。换位产生的同号记录不重置到达次序。
  const remaining=new Map(rows.filter(m=>peer(m.source)).map(m=>[m.id,m.source.mainBotPriority!==undefined]))
  let earlier=false
  for(const event of journal.snapshotEvents()) {
    if(event.type!=='agent/inbox/spliced' || event.data.target!=='next-turn') continue
    for(const msg of event.data.inserted) {
      if(!remaining.has(msg.id)) continue
      if(remaining.get(msg.id)) earlier=true
      else if(earlier) return true
      remaining.delete(msg.id)
    }
    if(!remaining.size) break
  }
  return false
}

export function installPriorityGuard(rt, moving, writable, syncOrder) {
  const seen = new WeakMap()
  const competing = rows => rows?.some(m => peer(m.source) && m.source.mainBotPriority === undefined)
  function history(agent) {
    let record = seen.get(agent)
    if (!record) {
      record = recent(agent.session)
      seen.set(agent,record)
    }
    return record
  }
  // 入队前决定是否让行。入队后的失败回退必须保持一次，不得再补一次换位。
  rt.holdMainPriority = agent => {
    if (agent?.session?.id !== agent?.id || !writable() || !rt.isBotSession(agent.id) ||
        !competing(agent.inbox?.nextTurn)) return false
    try {
      let used = history(agent).count
      for (const m of agent.inbox.nextTurn) {
        if (!peer(m.source)) continue
        if (m.source.mainBotPriority === false) return true
        if (m.source.mainBotPriority === true) used++
      }
      return used >= limit
    }
    catch (error) { rt.warn('ds-bot: could not read priority history: %s',error?.name);return false }
  }
  function refresh(agent, message, turn) {
    const { session, inbox, id } = agent
    if (!session || session.id !== id || !writable() || !rt.isBotSession(id)) return
    const journal = rt.ctx.get('sessions')?.get?.(id) ?? session
    if (!seen.has(agent) && !message && journal.id===id && inbox?.nextTurn?.length) {
      if (restoreRotation(journal,inbox,moving)) syncOrder(id,inbox.nextTurn)
    }
    const rows = inbox?.nextTurn
    const adjust = rows?.some(m => peer(m.source) && typeof m.source.mainBotPriority === 'boolean')
    if (!seen.has(agent) && !adjust) return
    const record = history(agent)
    if (adjust) {
      const waiting = rows.filter(m=>peer(m.source) && m.source.mainBotPriority===undefined)
      if (record.waiting && waiting.some(m=>!record.waiting.has(m.id))) record.late=true
      if (!record.waiting && waiting.length) record.late=arrivedDuringBurst(journal,rows)
      record.waiting=new Set(waiting.map(m=>m.id))
    }
    if (peer(message?.source) && Number.isSafeInteger(turn) && turn > record.turn) {
      record.turn = turn
      record.count = message.source.mainBotPriority === true ? Math.min(limit, record.count + 1) : 0
    }
    if (!adjust || typeof inbox.splice !== 'function') return
    let allowance = competing(rows) ? Math.max(0,limit - record.count) : Infinity
    const before = rows.slice()
    let requested
    function permitted(source) {
      if (typeof source.mainBotPriority !== 'boolean') return false
      // 仅恢复同席同号、仍有原派单加急凭据的主席消息，普通消息没有这个标志。
      requested ??= new Map(rt.unreadOf(id).map(x => [x.exchangeId,x]))
      const note = requested.get(source.exchangeId)
      const sender = note?.fromId ?? (note?.role === 'room' ? note.askedBy : undefined)
      return mainBotPreemptEnabled(rt) && note?.priority === true && sender && rt.isMain?.(sender) === true &&
        note.toId === rt.selfOf(id) && sender !== note.toId && note.role === source.role &&
        note.fromId === source.senderSessionId && note.roomId === source.roomId && note.askedBy === source.askedBy &&
        !note.retried && !note.resumed && !note.abandoned && !note.deferred
    }
    // 同一段内稳定排序，不跨越真人、定时或系统输入。不拆分插入与移除。
    for (let start = 0; start < rows.length;) {
      if (!peer(rows[start].source)) { start++; continue }
      let end = start + 1
      while (end < rows.length && peer(rows[end].source)) end++
      const fast = [], ordinary = [], revoked = []
      for (let i = start; i < end; i++) {
        const row = before[i], s = row.source
        if (s.mainBotPriority === undefined) { ordinary.push(row); continue }
        if (!permitted(s)) {
          const source = { ...s }
          delete source.mainBotPriority
          revoked.push({ ...row, source })
          continue
        }
        fast.push(row)
      }
      // 排好后续每三条让行一次的顺序，仅当前可领取的加急项保留抢占标记。
      // 后续窗口开启时只重写新获准的几条，避免每次让行都把整队正文写回日志。
      const after = []
      if (allowance === 0 && ordinary.length) {
        // 让行尚未兑现时只把最早的普通请求放在前面。撤回后下一份仍可先走。
        const byId = new Map()
        for (const row of fast) byId.set(row.id, row.source.mainBotPriority === false ? row :
          { ...row, source: { ...row.source, mainBotPriority:false } })
        after.push(ordinary[0])
        for (let i = start; i < end; i++) {
          const row = before[i]
          if (row === ordinary[0]) continue
          if (row.source.mainBotPriority === undefined) after.push(row)
          else if (byId.has(row.id)) after.push(byId.get(row.id))
        }
      } else {
        let u = 0, p = 0, credit = allowance
        while (u < fast.length) {
          if (credit === 0 && p < ordinary.length) {
            after.push(ordinary[p++])
            credit = limit
          }
          const row = fast[u++], active = allowance > 0
          after.push(row.source.mainBotPriority === active ? row :
            { ...row, source: { ...row.source, mainBotPriority: active } })
          if (active) allowance--
          if (credit > 0) credit--
        }
        while (p < ordinary.length) after.push(ordinary[p++])
      }
      for (const item of revoked) after.push(item)
      let a = 0, b = after.length
      while (a < b && rows[start+a] === after[a]) a++
      while (b > a && rows[start+b-1] === after[b-1]) b--
      const rotateNow=record.late && peer(message?.source) && fast.length && ordinary.length &&
        !revoked.length && journal.id===id && after.every(m=>m.source.role==='request' && !m.source.roomId)
      if (rotateNow) { a=0; b=after.length }
      if (a < b) {
        const items = after.slice(a,b)
        // 旧版引擎在同编号换位时也发 discarded，真实撤回不在该同步区间内。
        if (inbox.nextTurn.length !== before.length ||
            items.some((_,j) => inbox.nextTurn[start+a+j] !== before[start+a+j])) return
        for (const m of items) moving.set(m.id,{inbox,exchangeId:m.source.exchangeId})
        try {
          if (rotateNow && rotate(journal,inbox,start,before.slice(start,end),after,moving)) record.late=false
          else inbox.splice('next-turn',start+a,b-a,items)
        }
        finally {
          for (const m of items) moving.delete(m.id)
          syncOrder(id,inbox.nextTurn)
        }
        if (inbox.nextTurn.length !== before.length) return
      }
      start = end
    }
  }
  function apply({ agent, message, turn } = {}) {
    if (!agent) return
    try { refresh(agent,message,turn) }
    catch (error) { rt.warn('ds-bot: could not reconcile priority order: %s',error?.name) }
  }
  rt.balancePriority = agent => apply({agent})
  rt.ctx.on('agent/created',apply)
  rt.ctx.on('agent/inbox/claimed',apply)
  rt.ctx.on('agent/inbox/discarded',({agent,message}={})=>{
    if (moving.size || !peer(message?.source) || !agent?.inbox?.nextTurn?.length) return
    apply({agent})
  })
}
