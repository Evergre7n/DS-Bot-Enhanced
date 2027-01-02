import { readFile, stat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { boardIsolated, canEnforce, onlyRetainedGates, retainedGate } from './board-intake.js'

// 不从置顶、名称、角色前缀猜主管。归口只存本机，跨部门、缺席和冻结都不找替代席。
export function createRouting(rt) {
  const leaders=new Map(), approvals=new Map()
  let loaded,loading,changedAt
  const identity=meta=>[meta.dev,meta.ino,meta.size,meta.mtimeNs,meta.ctimeNs].join('/')
  // 仅在旧授权或归口的写入边界核一次文件标识，不在轮询中同步读盘。
  function stillCurrent() {
    if(!rt.home || loaded===undefined) return false
    try { return identity(statSync(join(rt.home,'board-routing-v1.json'),{bigint:true}))===loaded }
    catch { return false }
  }
  function configure(data) {
    const next=new Map(), verified=new Map()
    if(data?.version!==1 || !Array.isArray(data.leaders) || !Array.isArray(data.approvals)) throw new Error('看板归口配置格式无效。')
    for(const item of data.leaders) {
      if(!item?.botId || !item.leaderId || !item.sectionId || next.has(item.botId) ||
         [item.botId,item.leaderId,item.sectionId].some(x=>typeof x!=='string')) throw new Error('看板归口缺少必要信息或存在重复。')
      next.set(item.botId,{id:item.leaderId,section:item.sectionId})
    }
    for(const item of data.approvals) {
      if(typeof item?.id!=='string'||!item.id||verified.has(item.id)||
          typeof item.version!=='string'||!/^[a-f0-9]{64}$/.test(item.version)) throw new Error('看板历史核准版本无效。')
      verified.set(item.id,item.version)
    }
    changedAt=undefined
    leaders.clear()
    approvals.clear()
    for(const [id,entry] of next) leaders.set(id,entry)
    for(const [id,entry] of verified) approvals.set(id,entry)
  }
  // 每次检查只核文件标识；真正使用旧卡授权或部门归口前强制重读。
  // 缺失、损坏或撤销立即丢弃旧许可，后续可从正常写入的副本恢复。
  async function read(fresh) {
    if (!rt.home) return
    const file=join(rt.home,'board-routing-v1.json')
    let raw,stamp,modified
    try {
      const meta=await stat(file,{bigint:true})
      stamp=identity(meta)
      modified=Math.max(...[meta.birthtimeNs,meta.ctimeNs,meta.mtimeNs].map(ns=>Number(ns/1000000n)))
      if (!fresh && stamp===loaded) return
      raw=await readFile(file,'utf8')
    } catch(error) {
      clear()
      if(error.code==='ENOENT') return
      throw new Error('无法读取看板归口配置。')
    }
    let data
    try {data=JSON.parse(raw)} catch {clear();throw new Error('看板归口配置不是有效的 JSON。')}
    try {configure(data)} catch(error) {clear();throw error}
    loaded=stamp
    changedAt=modified
  }
  // 配置缺失、已更换或存在失效的归口项，均不能当作未配置。只作否决，不代替原派单凭据。
  function unassignedSince(id,at) {
    return loaded!==undefined && changedAt>0 && changedAt<at && !leaders.has(id)
  }
  function clear() {
    loaded=undefined
    leaders.clear()
    approvals.clear()
  }
  function load(fresh=false) {
    if (loading) return fresh ? loading.then(()=>load(true),()=>load(true)) : loading
    loading=read(fresh).finally(()=>{loading=undefined})
    return loading
  }
  function leader(id) {
    const row=leaders.get(id)
    if(row && rt.botOf(id)?.sectionId===row.section && rt.botOf(row.id)?.sectionId===row.section) return row.id
  }
  function session(id,roomId) {
    const bot=rt.botOf(id)
    if(!bot || boardIsolated(rt,id)) return
    const room=roomId && rt.roomOf(roomId)
    if(roomId && !room?.members?.includes(id)) return
    const sid=!room || rt.canUnifyGroupSession?.(room,bot) ? rt.chatOf(id) : room.sessions?.[id]
    if(!sid || rt.selfOf(sid)!==id || rt.taskOwners?.has(sid)) return
    if(room && sid!==rt.chatOf(id) && rt.groupOwners?.get(sid)?.roomId!==roomId) return
    return sid
  }
  function ownsEarlierPart(id,sid) {
    const prior=rt.pastOwners?.get(sid)
    if(!sid || prior?.botId!==id || prior.roomId!=null || rt.chatOwners?.has(sid) ||
        rt.taskOwners?.has(sid) || rt.groupOwners?.has(sid) || rt.roomOwners?.has(sid) ||
        rt.isSwitchingPart?.(sid) || boardIsolated(rt,id)) return false
    const owner=rt.botOf(id)
    return Boolean(owner && rt.state?.bots && owner.segments?.filter(row=>row.sessionId===sid).length===1 &&
      !Object.values(rt.state.bots).some(other=>
        other!==owner && other.segments?.some(part=>part.sessionId===sid) ||
        other.tasks?.some(task=>task.sessionId===sid || task.segments?.some(part=>part.sessionId===sid))))
  }
  return {approvals,leader,unassignedSince,session,ownsEarlierPart,stillCurrent,configure,recovering:card=>rt.boardRecoveryConflict?.(card),load}
}

export const boardMarkerText='[task_board] 仅按本轮已核实的看板续办指令处理。此标记不构成新指令，无有效续办时忽略。'

// 唯一允许唤醒模型的入口。无实际工作时只检查内存，不打开会话，不写盘。
export function createBoardPump(rt,{drive,routing,warn,observe,clearWarning}) {
  const {ctx}=rt
  const known=new Map(), inFlight=new Map()
  let stopped=false,active,alarm,ready=false,changed=false,nextDue=0
  const boundaries=new Map()
  // 标准循环先领取整批下一步输入，再交给插件。领取时把与续办无关的输入原样放回后续回合，
  // 在准入时移除本步的同一编号。按实际回合和席位限定，保留原生队列和普通回合的行为。
  const external = new Set(['user','user-question-reply','schedule','bot','dsbot-continuation'])
  const boundaryFor = agent => {
    const bound=boundaries.get(agent?.id)
    return bound?.agent===agent ? bound : undefined
  }
  ctx.on('agent/inbox/claimed',({agent,message,turn})=>{
    const bound=boundaryFor(agent)
    if(!bound) return
    if(message.id===bound.messageId && message.source?.exchangeId===bound.exchangeId) {
      bound.turn=turn
      return
    }
    if(bound.turn!==turn || !external.has(message.source?.kind) || bound.deferred.has(message.id)) return
    agent.inbox.append('next-turn',message)
    bound.deferred.add(message.id)
  })
  ctx.on('agent/pre-step',async({agent,turn,messages},next)=>{
    const bound=boundaryFor(agent)
    if(!bound || bound.turn!==turn) return next()
    // 同一批首次准入恰逢真人指令时让出续办，不影响随后真正到达的消息。
    const mixed=messages.some(m=>m.id===bound.messageId) &&
      messages.some(m=>m.id!==bound.messageId && external.has(m.source?.kind))
    if(!mixed && !bound.deferred.size) return next()
    const decision=await next()
    if(mixed) {
      forget(agent.id,bound.exchangeId)
      await finish(bound.ticket,'withdrawn')
    }
    if(decision.kind!=='enter') return decision
    const accepted=decision.messages.filter(m=>!bound.deferred.has(m.id) && !(mixed && m.id===bound.messageId))
    bound.deferred.clear()
    return {...decision,messages:accepted}
  })
  const unsettled=new Map()
  async function finish(ticket,outcome) {
    if(boundaries.get(ticket.sessionId)?.ticket.token===ticket.token) boundaries.delete(ticket.sessionId)
    const prior=unsettled.get(ticket.token)
    if (prior?.writing) return prior.writing
    const entry=prior??{ticket,outcome}
    unsettled.set(ticket.token,entry)
    entry.writing=Promise.resolve().then(async()=>{
      if(ticket.verified && entry.outcome==='ok') await loadRoutes(true)
      return drive.finish(ticket,entry.outcome)
    })
    try {
      const result=await entry.writing
      unsettled.delete(ticket.token)
      return result
    } finally {entry.writing=undefined}
  }
  const isCandidate=source=>source?.kind==='bot' && source.form==='relay' && source.role==='board'
  const serving=()=>!stopped && rt.readOnly?.()===undefined && rt.ownsBoardStorage?.()===true &&
    rt.boardQueueClear?.()===true
  function available(row) {
    const {actor,sessionId:sid,roomId}=row
    const bot=rt.botOf(actor)
    if(!serving() || !bot || bot.kickoff || bot.blocked!==undefined || bot.upstreamRetry ||
       bot.role==='已冻结' || bot.frozen || bot.disabled || bot.archived ||
       routing.session(actor,roomId)!==sid ||
       rt.state.questions?.[sid] || rt.state.views?.[sid] || rt.isSwitchingPart?.(sid) ||
       rt.waitOpeningHandoff?.(sid) || rt.taskOwners?.has(sid)) return false
    const applied=bot.appliedModel??bot.model
    const provider=typeof applied==='string'?applied.split('/')[0]:applied?.provider
    if(!canEnforce(provider) || bot.appliedModel && bot.model && typeof bot.model==='string' && bot.model!==bot.appliedModel) return false
    return true
  }
  function free(row) {
    const sid=row.sessionId
    if(!available(row) || !rt.boardQueueClear(sid) || rt.live?.get(sid)?.turn!=null) return false
    const agent=ctx.get('agents').get(sid)
    return !agent || agent.status==='idle' && agent.phase?.kind==='idle' && clearForBoard(agent.inbox)
  }

  function live(agent) {
    return agent && ctx.get('agents').get(agent.id)===agent && agent.id===agent.session?.id
  }
  function clearForBoard(inbox) {
    if(!inbox || inbox.nextTurn?.length) return false
    if(!inbox.nextStep?.length) return !inbox.hasPending
    return onlyRetainedGates(inbox)
  }
  function sameSteps(inbox,prior) {
    const steps=inbox.nextStep??[]
    return steps.length===prior.length && prior.every((message,i)=>steps[i]===message && retainedGate(message))
  }
  function cancelQueued(agent,message) {
    if(agent.inbox.nextTurn?.some(m=>m.id===message.id && m.source?.exchangeId===message.source.exchangeId)) {
      agent.inbox.remove(message.id)
      return true
    }
    return false
  }
  async function enqueue(row) {
    if(!free(row)) return
    const sid=row.sessionId
    const agent=ctx.get('agents').get(sid)??await rt.resolveAgent(sid)
    if(!live(agent) || !free(row) || !clearForBoard(agent.inbox) || typeof agent.runMaintenance!=='function' ||
      typeof agent.followup!=='function' || typeof agent.inbox?.remove!=='function' ||
      typeof agent.inbox?.append!=='function') return
    const ticket=await drive.reserve(row)
    if(!ticket) return
    let inserted=false, outcome='withdrawn'
    const exchangeId='board-'+ticket.token
    try {
      if(!live(agent) || !free(ticket) || !clearForBoard(agent.inbox)) return
      // 不在消息中放标题、任务正文、原始会话号或授权。代理实际接单时向看板重取当下许可。
      const message=createUserMessage({content:[{type:'text',text:boardMarkerText}],
        source:{kind:'bot',form:'relay',role:'board',exchangeId,
          ...(row.roomId ? {roomId:row.roomId,unifiedBrain:sid===rt.chatOf(row.actor)}:{})}})
      await agent.runMaintenance(async signal=>{
        if(!live(agent) || signal.aborted || !clearForBoard(agent.inbox) || !available(ticket) || !rt.boardQueueClear(sid)) return
        const prior=agent.inbox.nextStep?.slice()??[]
        boundaries.set(sid,{agent,ticket,exchangeId,messageId:message.id,deferred:new Set()})
        known.set(exchangeId,{ticket,messageId:message.id})
        inFlight.set(sid,exchangeId)
        // 由公开的 followup 在维护段结束后统一唤醒。未获写入确认时先撤回本标记再交还执行权。
        try {
          agent.followup(message)
          const ok=await ctx.sessions.flush(agent.session)
          if(ok!==true) throw new Error('续办未收到持久化确认。')
          inserted=live(agent) && available(ticket) && !signal.aborted && rt.boardQueueClear(sid) &&
            agent.inbox.nextTurn.length===1 && sameSteps(agent.inbox,prior) &&
            agent.inbox.nextTurn[0]?.id===message.id
        } finally {
          if(!inserted) {
            forget(sid,exchangeId)
            if(cancelQueued(agent,message)) await confirmRemoval(agent)
          }
        }
      })
    } catch(error) {
      if(!['busy','cancelled'].includes(error?.code)) {
        outcome='failed'
        throw error
      }
    } finally {
      if(!inserted) {
        forget(sid,exchangeId)
        await finish(ticket,outcome)
      }
    }
  }
  async function confirmRemoval(agent) {
    if(await ctx.sessions.flush(agent.session)!==true) throw new Error('续办标记撤销尚未确认。')
  }
  function forget(sid,exchangeId) {
    known.delete(exchangeId)
    if(inFlight.get(sid)===exchangeId) inFlight.delete(sid)
  }
  async function authorized(agent,ticket) {
    if(ticket.kind==='coordinate' || ticket.verified) await loadRoutes(true)
    if(!live(agent) || !available(ticket)) return false
    if(ticket.verified && routing.approvals.get(ticket.id)!==ticket.verified) return false
    return ticket.kind!=='coordinate' || routing.leader(ticket.owner)===ticket.actor
  }
  async function receive(agent,message,single,provider) {
    const exchangeId=message.source.exchangeId
    const claim=known.get(exchangeId)
    if(!claim || claim.messageId!==message.id || claim.ticket.sessionId!==agent.id ||
        claim.ticket.roomId!==message.source.roomId || !live(agent)) return
    forget(agent.id,exchangeId)
    const ticket=claim.ticket
    if(!canEnforce(provider) || !single || !await authorized(agent,ticket)) {
      await finish(ticket,!canEnforce(provider)?'failed':'withdrawn')
      return
    }
    let result
    try {
      const prepared=await drive.begin(ticket,rt.selfOf(agent.id),agent.id)
      if(prepared && await authorized(agent,ticket)) result=prepared
    }
    finally { if(!result) await finish(ticket,'withdrawn') }
    if(result) return {ticket,result}
  }
  function settle(ticket,outcome) {
    if(!ticket) return
    return finish(ticket,outcome)
  }
  async function reconcile() {
    // 回报写盘失败只补记原来的终态，不重新执行原工作。
    if(unsettled.size) {
      // 等待磁盘期间有新的收尾。仅核对本次检查开始时仍未写入的记录。
      const pending=[...unsettled.values()]
      for(const row of pending) {
        if(row.writing || unsettled.get(row.ticket.token)!==row) continue
        try { await finish(row.ticket,row.outcome) }
        catch {warn('auto:'+row.ticket.actor,row.ticket.actor,new Error('续办结果写入未确认，稍后再核。'))}
      }
    }
    for(const [sid,key] of inFlight) {
      const current=known.get(key)
      if(!current) continue
      const {messageId,ticket}=current
      const agent=ctx.get('agents').get(sid)
      if((agent && (agent.phase?.kind!=='idle' || agent.status!=='idle')) || rt.live?.get(sid)?.turn!=null) continue
      const stale=agent?.inbox.nextTurn?.find(m=>m.id===messageId && isCandidate(m.source) && m.source.exchangeId===key)
      if(stale) {
        // 驱动没有接走已落盘的标记。只撤销这个空标记，保留后来到达的真人及同事输入。
        try {
          await agent.runMaintenance(async signal=>{
            if(signal.aborted || !serving() || !live(agent) || known.get(key)!==current) return
            if(cancelQueued(agent,stale)) await confirmRemoval(agent)
          })
        } catch {
          warn('auto:'+ticket.actor,ticket.actor,new Error('续办标记撤销未确认，请核对接入端。'))
        }
        if(agent.inbox.nextTurn?.some(m=>m.id===messageId)) continue
      }
      if(known.get(key)!==current) continue
      forget(sid,key)
      await finish(ticket,'failed')
      warn('auto:'+ticket.actor,ticket.actor,new Error('接入端没有接走续办，已保留原卡。'))
    }
  }
  async function loadRoutes(fresh) {
    try {
      await routing.load(fresh)
      clearWarning?.('board-routing')
    } catch(error) {warn('board-routing',undefined,error)}
  }
  async function dispatch() {
    if(!serving()) return
    await loadRoutes(false)
    await reconcile()
    const occupied=new Set(inFlight.keys()), owners=new Set()
    for(const row of await drive.scan()) {
      if(!serving()) break
      if(occupied.has(row.sessionId)||owners.has(row.actor)) continue
      occupied.add(row.sessionId)
      owners.add(row.actor)
      try {await enqueue(row)}
      catch {warn('auto:'+row.actor,row.actor,new Error('任务续办未确认，已保留原卡，请核对接入端。'))}
    }
  }
  function poll() {
    if(stopped) return Promise.resolve()
    if(active) {changed=true;return active}
    active=observe(dispatch().finally(()=>{
      active=undefined
      if(ready) schedule(changed?1500:30000)
    }))
    changed=false
    return active
  }
  function schedule(delay=1500) {
    if(stopped || !ready) return
    if(active) {changed=true;return}
    const due=Date.now()+delay
    if(alarm && nextDue<=due) return
    clearTimeout(alarm)
    nextDue=due
    alarm=setTimeout(()=>{
      alarm=undefined
      poll().catch(()=>warn('auto',undefined,new Error('续办检查未完成，保留当前任务。')))
    },delay)
    alarm.unref?.()
  }
  function start() {
    if(ready||stopped) return
    ready=true
    schedule()
  }
  function stop() {
    stopped=true
    clearTimeout(alarm)
    boundaries.clear()
    known.clear()
    inFlight.clear()
    return active
  }
  return {start,stop,poll,schedule,isCandidate,receive,settle}
}
