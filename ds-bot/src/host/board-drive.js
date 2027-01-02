import { createHash, randomUUID } from 'node:crypto'
import { blockingPlan, chooseWork, nextAction, FAILED_RUN_REASON } from './board-flow.js'

const open = card => ['doing','ready','blocked','review'].includes(card.status)
const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const held = d => d?.state === 'reserved' || d?.state === 'running'
const same = (record,ticket) => record && ticket?.token && record.token === ticket.token &&
  record.actor === ticket.actor && record.sessionId === ticket.sessionId
const regular = new Set(['work','release','finish','review'])
const minutes = 60000
const waitKinds = ['external','user','approval','capacity','dependency']

// 只在确实完成步骤、交付版本变化、收到新要求或依赖解除后开始下一段。
// 编辑、调分、同义进展、重复唤醒和普通心跳都不提供新的执行许可。
function milestone(card,children) {
  return digest([card.id,card.botId,card.sessionId,card.issuerId,card.roomId,card.inputId,
    card.runs.at(-1)?.inputId,card.additions.map(a=>a.inputId),
    card.steps.flatMap((item,i)=>item.done?[i]:[]),card.deliveries.map(d=>[d.id,d.returnedAt,d.acceptedAt]),
    children.flatMap(c=>c.status==='done'||!c.required&&c.waiver?[c.id]:[]),
    card.events.findLast(e=>['release','unpause'].includes(e.action))?.at])
}

// 旧卡的核准不能仅凭标题。受托人、原始消息、补充要求、范围、交付、阶段和控制历史共同绑定。
export function taskVersion(card,children,key=milestone(card,children)) {
  return digest([key,card.source,card.createdAt,card.registeredAt,card.parentId,
    card.goalKey,card.messageId,card.title,card.criteria,card.notes,card.reviewFirst,card.additions,card.steps,card.runs,
    card.deliveries,card.status,card.reason,card.blockage,card.control,card.command,card.lastCommand,
    card.proposal,card.waiver,card.links,card.events.filter(e=>!['score','edit'].includes(e.action)),
    children.map(c=>[c.id,c.status,c.required,c.deliveries.at(-1)?.id])])
}

// 续接消息有自己的编号。核对原始交办、登记和同一会话内的续接收据，保留派单方的复核入口。
function boundAssignment(card,last,run) {
  if (!card.messageId || last?.messageId!==card.messageId || last.inputId!==card.inputId) return false
  if (!last.recovery) return true
  if (last.sessionId!==card.sessionId || last.closeout || run.runId===last.runId ||
      ![last.runId,run.runId,run.messageId].every(v=>typeof v==='string' && v.length>0) ||
      ![last.turn,run.turn,last.at,run.at,last.checkedAt,run.checkedAt,last.eventIndex,run.eventIndex,
        card.createdAt,card.registeredAt].every(Number.isSafeInteger) ||
      last.turn<0 || run.turn<=last.turn || last.checkedAt<card.createdAt || last.checkedAt>last.at ||
      last.at<card.registeredAt || run.checkedAt<last.at || run.checkedAt>run.at ||
      last.eventIndex<1 || run.eventIndex<=last.eventIndex) return false
  const resumed=card.events[run.eventIndex-1]
  return resumed?.action==='resume' && resumed.status==='doing' && resumed.by===card.botId && resumed.at===run.at &&
    card.events.some((e,i)=>i<last.eventIndex && e.action==='register' && e.by===card.botId && e.at===card.registeredAt)
}

// 返工另有投递编号。按顺序核对原始收据和每一版退回、送达及开工记录，旧交付不作新成果。
function boundRework(card,last,block) {
  const {lastCommand:cmd,deliveries,runs,events,botId,issuerId,sessionId}=card
  const first=runs[0], proof=deliveries.at(-1), offer=events[0]
  if(card.flowVersion!==1 || card.links.length || card.reportDue || !proof || runs.length!==deliveries.length+1 ||
     offer?.action!=='offer' || offer.by!==issuerId || offer.at!==card.createdAt ||
     cmd?.type!=='rework' || cmd.by!==issuerId || cmd.error || cmd.id!==cmd.inputId || cmd.inputId!==last.inputId ||
     cmd.deliveryId!==proof.id || cmd.reason!==proof.reason || cmd.at!==events[last.eventIndex-2]?.at ||
     first.recovery?.messageId===first.messageId ||
     !boundAssignment(card,first,first.recovery??first) || !Number.isSafeInteger(card.createdAt) ||
     card.createdAt>card.registeredAt || !events.some((e,i)=>i<first.eventIndex && e.action==='register' &&
       e.by===botId && e.status==='ready' && e.at===card.registeredAt) ||
     !Number.isSafeInteger(block.at) || block.status!=='blocked' || block!==events[last.eventIndex+1]) return false
  const ids=new Set(), messages=new Set(), inputs=new Set(), versions=new Set()
  let previous
  for(const [i,row] of runs.entries()) {
    const start=events[row.eventIndex]
    if(row.sessionId!==sessionId || row.previousRecoveries?.length ||
       ![row.runId,row.messageId,row.inputId].every(v=>typeof v==='string' && v.trim()) ||
       ids.has(row.runId) || messages.has(row.messageId) || inputs.has(row.inputId) ||
       ![row.turn,row.checkedAt,row.at,row.eventIndex].every(Number.isSafeInteger) || row.turn<0 ||
       row.checkedAt<card.createdAt || row.checkedAt>row.at || row.at<card.registeredAt ||
       start?.action!=='start' || start.status!=='doing' || start.by!==botId || start.at!==row.at) return false
    ids.add(row.runId)
    messages.add(row.messageId)
    inputs.add(row.inputId)
    if(i===0) {
      previous=row.recovery??row
      ids.add(previous.runId)
      messages.add(previous.messageId)
      continue
    }
    const d=deliveries[i-1]
    const [submit,request,sent]=events.slice(row.eventIndex-3,row.eventIndex)
    if(row.recovery || row.turn<=previous.turn || row.eventIndex-3<previous.eventIndex ||
       !d?.id || versions.has(d.id) || d.sessionId!==sessionId || d.inputId!==row.inputId ||
       d.acceptedAt!=null || d.completedAt!=null || !d.reason || !d.summary ||
       !Array.isArray(d.evidence) || !d.evidence.length || d.evidence.includes('message:next') ||
       ![d.at,request?.at,d.returnedAt].every(Number.isSafeInteger) ||
       d.at<previous.at || request.at<d.at || d.returnedAt<request.at || row.checkedAt<d.returnedAt ||
       submit?.action!=='submit' || submit.by!==botId || submit.status!=='review' || submit.at!==d.at || submit.detail!==d.id ||
       request.action!=='rework' || request.by!==issuerId || request.status!=='review' || request.detail!==d.reason ||
       sent?.action!=='rework-sent' || sent.by!==issuerId || sent.status!=='ready' ||
       sent.at!==d.returnedAt || sent.detail!==row.inputId) return false
    versions.add(d.id)
    previous=row
  }
  return true
}

// 仅核对宿主写下的异常结束。主动停止、暂停和外部等待都不能由这条路径解除。
function unclosedFailure(card,last,run) {
  if(card.status!=='blocked' || card.blockage || card.source!=='bot' || !card.issuerId ||
     card.botId===card.issuerId || card.roomId || card.reason!==FAILED_RUN_REASON ||
     !Number.isSafeInteger(run.at) || run.at<card.registeredAt || run.closeout ||
     card.additions.length) return false
  const status=card.events.findLast(e=>!['score','edit','intervene'].includes(e.action))
  return status?.by==='host' && status.action==='block' && status.detail===FAILED_RUN_REASON && status.at>=run.at &&
    (card.deliveries.length ? boundRework(card,last,status) : boundAssignment(card,last,run))
}

// 允许原派单席核对已交付的这一版。不切回旧会话，不给执行席恢复业务的权限。
function submittedByOwner(card,last,run) {
  if(card.status!=='review' || card.source!=='bot' || !card.issuerId || card.botId===card.issuerId ||
     card.roomId || !boundAssignment(card,last,run) ||
     !Number.isSafeInteger(run.at) || run.at<card.registeredAt) return false
  const proof=card.deliveries.at(-1)
  if(!proof?.id || proof.sessionId!==card.sessionId || !Number.isSafeInteger(proof.at) || proof.at<run.at ||
     proof.acceptedAt || proof.returnedAt || proof.completedAt || !proof.summary || !proof.evidence?.length ||
     proof.evidence.includes('message:next') || !card.steps.every(item=>item.done) ||
     JSON.stringify(proof.steps)!==JSON.stringify(card.steps)) return false
  const submitted=card.events.findLast(e=>e.action==='submit')
  return submitted?.by===card.botId && submitted.at===proof.at && submitted.detail===proof.id
}

// 没有清单也不能把已登记的独立派单永久搁置。仅由收尾凭据证明缺报，不据此重做原任务。
function unreportedPeer(card,children) {
  if(card.flowVersion!==1 || card.status!=='doing' || card.reportDue!=='progress' || card.source!=='bot' ||
     !card.issuerId || card.issuerId===card.botId || card.roomId || card.delivery!=='delivered' ||
     card.steps.length || card.links.length || card.additions.length || card.deliveries.length || children.length ||
     card.lastCommand || card.reason || card.blockage || card.expiresAt || card.runs.length!==1) return
  const last=card.runs[0], run=last.recovery??last
  if(!boundAssignment(card,last,run) || last.sessionId!==card.sessionId || !run.messageId ||
     ![card.createdAt,card.registeredAt,run.checkedAt,run.turn,run.at,run.closeout?.at].every(Number.isSafeInteger) ||
     run.checkedAt<card.createdAt || run.checkedAt>run.at || run.at<card.registeredAt ||
     run.closeout.at<run.at || run.closeout.result!=='progress') return
  const start=card.events[last.eventIndex]
  if(!Number.isSafeInteger(last.eventIndex) || last.eventIndex<1 || !last.runId || last.turn<0 ||
     start?.action!=='start' || start.by!==card.botId || start.at!==last.at ||
     !card.events.some((event,i)=>i<last.eventIndex && event.action==='register' &&
       event.by===card.botId && event.at===card.registeredAt)) return
  const missing=card.events.findLast(e=>!['edit','score','intervene'].includes(e.action))
  if(missing?.action!=='report-progress' || missing.by!=='host' || missing.at!==run.closeout.at) return
  return missing.at+5*minutes
}

// 原派单席明确核实剩余工作后，只放行一次相同版本。新增要求、交付、变更备注等都不能沿用旧决定。
function issuerDecision(card,children,order,action) {
  const event=card.events.at(-1)
  return order?.kind==='resolve' && order.actor===card.issuerId && order.decision?.decision===action &&
    event?.action==='intervene' && event.by===card.issuerId && event.at===order.decision.at &&
    event.detail===action+'/'+order.decision.kind &&
    taskVersion({...card,events:card.events.slice(0,-1)},children)===order.version
}

// 提示与落盘共用卡片条件。提示不是凭据，写入时仍核对当前权限、版本和参数。
function canRetry(card,children,drive,at) {
  if(card.blockage) return false
  const missingAt=unreportedPeer(card,children)
  return drive.kind==='resolve' && drive.actor===card.issuerId && missingAt!==undefined && missingAt<=at ||
    nextAction(card,children,at)?.kind==='work'
}

function canRequestUser(card,drive) {
  return drive.kind==='resolve' && drive.actor===card.issuerId && ['doing','ready'].includes(card.status) &&
    !card.blockage && !card.deliveries.length
}

export function createBoardDrive({read,command,find,mutable,deps,now,bot,visible,isolated,deadline,skip,record,routing,savedReview}) {
  const boot=randomUUID()
  // 看板以写时复制替换卡片。只缓存与时间无关的版本，子卡、权限和分数仍在每次领取时核对。
  const versions=new WeakMap()
  function versionsOf(card,children) {
    const saved=versions.get(card)
    if(saved && saved.children.length===children.length && children.every((child,i)=>saved.children[i]===child)) return saved
    const key=milestone(card,children)
    const current={key,version:taskVersion(card,children,key),children}
    versions.set(card,current)
    return current
  }
  const enabled=id=>{
    const b=id && bot(id)
    return Boolean(b && !b.frozen && !b.disabled && !b.archived && b.role!=='已冻结' && !isolated(id))
  }
  function route(card,actor,kind,reason) {
    const roomId=kind==='coordinate'?undefined:card.roomId
    if(!enabled(actor) || kind!=='coordinate' && !visible(card,{botId:actor,roomId})) return {state:'unassigned'}
    const sessionId=routing.session(actor,roomId)
    if(!sessionId || actor===card.botId && sessionId!==card.sessionId) return {state:'unassigned'}
    return {state:'ready',kind,actor,sessionId,roomId,reason}
  }

  function escalate(card,prior,reason) {
    if(!prior || regular.has(prior.kind) && !prior.escalated) {
      if(card.issuerId && card.issuerId!==card.botId && card.issuerId!==prior?.actor && enabled(card.issuerId)) {
        return route(card,card.issuerId,'resolve',reason)
      }
    }
    if(prior?.kind==='coordinate' || prior?.escalated==='coordinate') return {state:'unassigned',reason}
    const lead=routing.leader?.(card.botId)
    if(!lead || [card.botId,card.issuerId].includes(lead)) return {state:'unassigned',reason}
    return route(card,lead,'coordinate',reason)
  }

  // 原派单席亲自退回的必需子卡，只复核它约定的依赖。归口的撤销、失效或替换不提供新权限。
  function issuerFollowUp(db,card,order) {
    if(card.required!==true || !card.parentId || card.waiver || order.decision.kind!=='dependency' ||
       order.escalated!=='resolve' || !order.token || !order.boot || order.previous ||
       ![order.at,order.started,order.decision.at,order.ended].every(Number.isSafeInteger) ||
       order.at>order.started || order.started>order.decision.at || order.decision.at>order.ended ||
       card.events.at(-1)?.status!=='blocked') return false
    return issuerParent(db,card,order.sessionId,order.decision.at)
  }
  function issuerParent(db,card,sessionId,since) {
    const parent=find(db,card.parentId)
    return parent?.status==='doing' && parent.botId===card.issuerId && !parent.control && !parent.command &&
      !parent.isolatedOrder && !parent.blockage && !parent.proposal && !parent.roomId &&
      parent.sessionId===sessionId && routing.unassignedSince?.(card.botId,since)
  }

  function inspect(db,card,at,claim) {
    if(!routing || !['pending','paused','doing','ready','blocked','review'].includes(card.status)) return
    if(card.isolatedOrder || isolated(card.botId) || card.issuerId && isolated(card.issuerId)) return {state:'isolated'}
    if(card.control || card.command) return {state:'control'}
    if(card.status==='paused') return {state:'paused'}
    if(card.proposal) return {state:'proof'}
    if(card.status==='pending' || card.delivery!=='delivered' || !Number.isSafeInteger(card.registeredAt)) return {state:'intake'}
    const d=card.drive
    if(!enabled(card.botId)) return {state:'unassigned'}
    if(!visible(card,{botId:card.botId,roomId:card.roomId})) return {state:'session'}
    const ownerSession=routing.session(card.botId,card.roomId)
    const moved=ownerSession!==card.sessionId
    if(!ownerSession || moved && (card.status!=='review' || card.roomId ||
        !routing.ownsEarlierPart?.(card.botId,card.sessionId))) return {state:'session'}
    const excluded=skip(db,card)
    if(excluded) return {state:typeof excluded==='string'?excluded:'held'}
    if(routing.recovering?.(card)) return {state:'recovery'}
    if(!card.runs.some(row=>row.inputId===card.inputId && row.sessionId===card.sessionId)) return {state:'intake'}
    const last=card.runs.at(-1), run=last.recovery??last
    const prior=claim ? d?.previous : d
    const oldRead=!Number.isSafeInteger(run.checkedAt)
    const failedRun=unclosedFailure(card,last,run)
    const reworkFailure=failedRun && card.deliveries.length>0
    if(last.sessionId!==card.sessionId || !run.messageId || !Number.isSafeInteger(run.turn) ||
       oldRead && card.flowVersion===1 && !(failedRun && prior?.decision) ||
       !run.closeout && card.status!=='review' && !failedRun) return {state:'closeout'}
    // 早期版本没有记录读卡时间。仍须有原始消息、对应提交和本机逐卡核准，不能只凭状态放行。
    const reviewOnly=moved || oldRead && !failedRun
    if(reviewOnly && !submittedByOwner(card,last,run)) return {state:moved?'session':'closeout'}
    if(card.links.some(r=>['background','schedule'].includes(r.kind))) return {state:'linked'}
    if(card.additions.some(row=>!card.runs.some(r=>r.inputId===row.inputId)) ||
        card.lastCommand?.type==='rework' && !card.runs.some(r=>r.inputId===card.lastCommand.inputId)) return {state:'intake'}
    if(card.parentId) {
      const parent=find(db,card.parentId)
      if(!parent || parent.control || parent.command || !open(parent) || !card.required && card.waiver ||
         reworkFailure && (parent.botId!==card.issuerId || parent.isolatedOrder)) return {state:'parent'}
    }
    const children=deps(db,card)
    if(reworkFailure && children.some(c=>c.required && c.status!=='done')) return {state:'held'}
    const {key,version}=versionsOf(card,children)
    const order=prior?.key===key ? prior : undefined
    // 未领的原版票据若不匹配，不能绕过恢复校验，按新任务或协调请求发回原派单方。
    if(prior?.kind==='review' && prior.started===undefined && card.status==='review' &&
       (prior.state==='failed' || prior.unclaimedRetry) && prior.version===version &&
       (!order || prior.actor!==card.issuerId)) return {state:'held'}
    if(!claim && held(d) && d.boot===boot) return {state:d.state}
    if(order?.state==='stopped') return {state:'stopped'}
    const info={version,key,id:card.id}
    const legacy=card.flowVersion!==1 && routing.approvals?.get(card.id)!==version
    if(legacy) return {...info,state:'verify'}
    const action=nextAction(card,children,at)
    // 中断前只是读卡。仍由原席位核实同一版本，验收决定不能沿用，也不重派执行。
    if(order?.state==='yielded' && (!action || order.version!==version || order.kind!==action?.kind ||
       order.actor!==action.actor || routing.session(order.actor,card.roomId)!==order.sessionId)) return {...info,state:'held'}
    if(reviewOnly && action?.kind!=='review') return {...info,state:'held'}
    // 历史报阻缺少范围，核准版本只允许复核，不推定已经解除。
    const b=card.blockage ?? (card.status==='blocked'?{incomplete:true}:undefined)
    if(!action && (b?.kind==='user'||b?.kind==='approval')) {
      return {...info,state:'decision',at:b.reviewAt}
    }
    const reviewAt=!action && !b ? unreportedPeer(card,children) : undefined
    // 归口与派单方是同一席时，没有第二个人可以接手。保留它自己明确约定的到期判断。
    // 只允许核对当前版本。不会解除外部等待、重跑原件或在未作新决定时反复唤醒。
    if(order?.state==='stalled' && order.decision?.decision==='defer' &&
       Number.isSafeInteger(order.notBefore) && order.notBefore===order.decision.reviewAt &&
       order.notBefore>order.decision.at && order.notBefore<=at && !card.roomId &&
       card.issuerId && card.issuerId!==card.botId && order.actor===card.issuerId &&
       routing.session(card.issuerId)===order.sessionId && issuerDecision(card,children,order,'defer')) {
      if(routing.leader?.(card.botId)===card.issuerId) {
        const reason=failedRun?'failed-run':reviewAt!==undefined?'missing-progress':'overdue'
        return {...info,...route(card,card.issuerId,'resolve',reason)}
      }
      if(reworkFailure && issuerFollowUp(db,card,order)) {
        return {...info,...route(card,card.issuerId,'resolve','failed-run'),reviewSince:order.decision.at}
      }
    }
    if(reviewAt!==undefined) {
      if(!enabled(card.issuerId)) return {...info,state:'unassigned',reason:'missing-progress'}
      const due=Math.max(reviewAt,order?.notBefore??0)
      if(due>at) return {...info,state:'scheduled',at:due}
      if(order?.state==='retry' && order.decision?.kind==='capacity' &&
         routing.session(card.issuerId)===order.sessionId && issuerDecision(card,children,order,'retry')) return {...info,...route(card,card.botId,'work'),indexes:[]}
      return {...info,...escalate(card,order,'missing-progress')}
    }
    if(!action && (!b || !b.incomplete && b.reviewAt>at)) {
      return {...info,state:b?'waiting':'held',at:b?.reviewAt}
    }
    if(order?.notBefore>at) return {...info,state:'scheduled',at:order.notBefore}
    // 已退回的版本仅交原派单席核实。无权限或已处理时，不转派主管或重新启动执行席。
    if(reworkFailure) {
      if(order) return {...info,state:'held'}
      return {...info,...route(card,card.issuerId,'resolve','failed-run')}
    }
    if(order && (held(order) || ['stalled','failed'].includes(order.state))) {
      return {...info,...escalate(card,order,held(order)?'interrupted':order.state)}
    }
    if(!action) return {...info,...escalate(card,null,failedRun?'failed-run':b.incomplete?'incomplete':'overdue')}
    return {...info,...route(card,action.actor,action.kind,action.kind==='resolve'?'dependency':undefined),
      indexes:action.indexes,deliveryId:action.deliveryId,children:action.children}
  }

  function describe(db,card) {
    const info=inspect(db,card,now())
    if(!info) return
    const {state,kind,reason,at}=info
    return {state,kind,reason,at}
  }
  function rows(db,at,recheck) {
    const taken=new Set(), result=[]
    for(const card of db.cards) {
      if(card!==recheck && card.drive?.boot===boot && held(card.drive)) taken.add(card.drive.actor)
    }
    for(const card of db.cards) {
      const item=inspect(db,card,at,card===recheck)
      if(item?.state!=='ready' || taken.has(item.actor) || recheck && item.actor!==recheck.drive.actor) continue
      const {priority,rating,scoreOverride,createdAt,status}=card
      result.push({...item,priority,rating,scoreOverride,createdAt,status,dueAt:deadline(card)})
    }
    return chooseWork(result,at)
  }
  async function audit() {
    const db=await read(), at=now()
    return db.cards.flatMap(card=>{
      const info=inspect(db,card,at)
      return info?[{...info,id:card.id}]:[]
    })
  }
  async function scan() {
    const db=await read()
    return rows(db,now())
  }

  // 落盘之前重排。串行事务保证同一席位、同一卡在整个宿主只有一张在途凭据。
  function reserve(row) {
    return command(db=>{
      const at=now()
      const current=rows(db,at).find(item=>item.actor===row.actor)
      if(!current || current.id!==row.id || current.kind!==row.kind ||
         current.sessionId!==row.sessionId || current.version!==row.version ||
         current.reviewSince!==row.reviewSince || current.reviewSince!==undefined && !routing.stillCurrent?.()) return
      const card=mutable(db,current.id)
      const {id,key,version,actor,sessionId,kind,roomId}=current
      const token=randomUUID()
      const previous=card.drive
      card.drive={token,boot,key,version,actor,sessionId,kind,at,state:'reserved',
        escalated:!regular.has(kind)?kind:previous?.key===key?previous.escalated:undefined,
        unclaimedRetry:previous?.key===key ? previous.unclaimedRetry : undefined,
        previous:previous && {...previous,previous:undefined}}
      return {id,actor,sessionId,kind,roomId,token,owner:card.botId,verified:card.flowVersion!==1?version:undefined,
        ...(current.reviewSince!==undefined?{reviewSince:current.reviewSince}:{})}
    })
  }

  // 提示只跟随本次领取凭据，不进入协调结果、卡片或恢复记录。
  const reviewHints=new WeakMap()
  function decisionHint(ticket) {
    return reviewHints.get(ticket)
  }

  function begin(ticket,actor,sessionId) {
    return command(db=>{
      const raw=find(db,ticket.id), before=raw?.drive
      if(!same(before,ticket) || before.boot!==boot || before.actor!==actor ||
          before.sessionId!==sessionId || before.state!=='reserved') return
      // 排队和真正开工之间可能调分、到期或插入急件。只在开始前换单，不打断已工作的席位。
      const at=now(), item=rows(db,at,raw)[0]
      if(item?.id!==raw.id || item.version!==before.version || item.actor!==actor ||
        item.sessionId!==sessionId || item.kind!==before.kind || item.roomId!==ticket.roomId ||
        item.reviewSince!==ticket.reviewSince || item.reviewSince!==undefined && !routing.stillCurrent?.()) return
      const card=mutable(db,raw.id), drive=card.drive
      drive.state='running'
      drive.started=at
      delete drive.previous
      if(item.kind==='release') {
        delete card.blockage
        delete card.reason
        card.status='doing'
        record(card,'resume','host',at,'',false)
      }
      const {kind,reason,deliveryId,indexes}=item
      const choices=kind==='resolve' || kind==='coordinate' ? {canRetry:canRetry(card,deps(db,card),drive,at)} : undefined
      if(choices) reviewHints.set(ticket,choices)
      if(kind==='coordinate') {
        const steps=card.steps
        return {kind,reason,done:steps.filter(step=>step.done).length,total:steps.length}
      }
      if(kind==='resolve') {
        choices.canRequestUser=canRequestUser(card,drive)
        if(waitKinds.includes(card.blockage?.kind)) choices.waitKind=card.blockage.kind
      }
      return {kind,id:card.id,reason,deliveryId,indexes,children:item.children,reviewFirst:card.reviewFirst}
    })
  }

  // 已转入新分段时仍可协调原交付的验收，不能据此变更原卡、解除等待或复跑。
  function sameAuthority(card,kind) {
    const current=routing.session(card.botId,card.roomId)
    if(!current) return false
    if(current===card.sessionId) return true
    const last=card.runs.at(-1)
    return (kind==='coordinate' || kind==='review') && last?.sessionId===card.sessionId &&
      routing.ownsEarlierPart?.(card.botId,card.sessionId) && submittedByOwner(card,last,last.recovery??last)
  }

  // 执行席提交后可能晚于验收席开工才登记收尾。只沿用同一次写入前仍然有效的认领，
  // 原授权、交付和依赖在决定落盘前仍由 validClaim 复核，旧卡继续逐版核准。
  function recordCloseout(db,card,run,at,result) {
    const d=card.drive
    const pending=result==='review' && card.flowVersion===1 && (held(d) && d.boot===boot || d?.state==='yielded') &&
      (d.kind==='review' || d.kind==='finish') && !run.closeout
    const children=pending ? deps(db,card) : undefined
    const unchanged=pending && taskVersion(card,children)===d.version
    run.closeout={at,result}
    if(unchanged) d.version=taskVersion(card,children)
  }

  // 自动续办的一轮只绑定原操作者与原会话。验收还要绑定交付内容和依赖版本。
  function validClaim(db,ticket,who) {
    const card=find(db,ticket.id), d=card?.drive
    if(!same(d,ticket) || d.boot!==boot || d.state!=='running' || d.kind!==ticket.kind ||
       d.actor!==who.botId || d.sessionId!==who.sessionId || ticket.roomId!==who.roomId ||
       !enabled(d.actor) || !enabled(card.botId) || card.issuerId && !enabled(card.issuerId) ||
       d.kind!=='coordinate' && (!visible(card,who) || card.roomId!==who.roomId) || !open(card) ||
       routing.session(d.actor,who.roomId)!==d.sessionId ||
       ticket.verified && routing.approvals.get(card.id)!==ticket.verified) return false
    if(ticket.reviewSince!==undefined && (!issuerParent(db,card,d.sessionId,ticket.reviewSince) ||
       !routing.stillCurrent?.())) return false
    if(d.kind==='coordinate') return !ticket.roomId && !card.control && !card.command &&
      routing.leader?.(card.botId)===d.actor && ![card.botId,card.issuerId].includes(d.actor) &&
      sameAuthority(card,d.kind) && versionsOf(card,deps(db,card)).version===d.version
    if(d.kind!=='review' && d.kind!=='finish') return routing.session(card.botId,card.roomId)===card.sessionId
    if(card.status!=='review' || card.control || card.command || card.proposal ||
       !sameAuthority(card,d.kind) || skip(db,card) || routing.recovering?.(card)) return false
    const parent=card.parentId && find(db,card.parentId)
    if(card.parentId && (!parent || !open(parent) || parent.control || parent.command || !card.required && card.waiver)) return false
    const children=deps(db,card), action=nextAction(card,children,now())
    return action?.kind===d.kind && action.actor===d.actor && versionsOf(card,children).version===d.version
  }

  // 处理真实停滞才签发一次决策资格。负责人拿不到任务号，也不能代为验收、改派或解除原有条件。
  function intervene(ticket,actor,sessionId,args) {
    return command(db=>{
      const prior=find(db,ticket?.id),d=prior?.drive
      const invalid=()=>{throw new Error('协调资格或任务状态已变化，请核对原卡。')}
      if(!same(d,ticket) || d.boot!==boot || d.actor!==actor || d.sessionId!==sessionId ||
         d.state!=='running' || ticket.verified && routing.approvals?.get(ticket.id)!==ticket.verified || d.decision || !['resolve','coordinate'].includes(d.kind) ||
         !enabled(actor) || !enabled(prior.botId) || prior.issuerId && !enabled(prior.issuerId) ||
         !open(prior) || prior.control || prior.command || prior.proposal ||
         routing.session(actor,ticket.roomId)!==sessionId ||
         !sameAuthority(prior,d.kind) ||
         !visible(prior,{botId:prior.botId,roomId:prior.roomId}) || skip(db,prior) || routing.recovering?.(prior)) invalid()
      if(d.kind==='coordinate') {
        if(ticket.roomId || routing.leader?.(prior.botId)!==actor || [prior.botId,prior.issuerId].includes(actor)) invalid()
      } else if(ticket.roomId!==prior.roomId || ![prior.issuerId,prior.botId].includes(actor) ||
                !visible(prior,{botId:actor,roomId:ticket.roomId})) invalid()
      const children=deps(db,prior), at=now()
      if(versionsOf(prior,children).version!==d.version) invalid()
      const parent=prior.parentId && find(db,prior.parentId)
      if(prior.parentId && (!parent || !open(parent) || parent.control || parent.command)) invalid()
      const {decision,waitKind,reviewInMinutes}=args
      if(!['retry','refer','defer','user'].includes(decision) ||
         !waitKinds.includes(waitKind)) {
        throw new Error('请明确协调决定和等待类别。')
      }
      const card=mutable(db,prior.id)
      const result={decision}
      if(decision==='retry') {
        // 只重排仍可做的步骤，等待授权、外部条件及待验收的结果不在此处放行。
        if(waitKind!=='capacity' || !canRetry(card,children,d,at)) invalid()
      } else if(decision==='defer' || decision==='user') {
        if(!Number.isSafeInteger(reviewInMinutes) || reviewInMinutes<=0 ||
           at+reviewInMinutes*minutes>8640000000000000) throw new Error('请指定正整数分钟后复核。')
        if(decision==='defer') result.reviewAt=at+reviewInMinutes*minutes
        else {
          if(!canRequestUser(card,d) || !['user','approval'].includes(waitKind) ||
             typeof args.reason!=='string' || !args.reason.trim() || args.reason.length>1000) invalid()
          const plan=blockingPlan(card,{...args,reason:args.reason,allSteps:true},at,children)
          if(plan.incomplete || !plan.all) invalid()
          card.blockage=plan
          card.reason=plan.reason
          card.status='blocked'
        }
      }
      card.drive.decision={...result,kind:waitKind,at}
      record(card,'intervene',actor,at,decision+'/'+waitKind,false)
      return result
    }, ticket ? {ticket,who:{botId:actor,sessionId,roomId:ticket.roomId}} : undefined)
  }

  // 启动时只检查上一进程中断的私聊验收。投递者、执行者和版本均须与当时相同。
  function priorReview(db,card) {
    const d=card?.drive
    if(card?.status!=='review' || card.flowVersion!==1 || card.roomId || !d || !d.boot ||
       d.boot===boot || !d.token || d.decision || d.previous || !['review','finish'].includes(d.kind) ||
       !['running','failed'].includes(d.state) || !Number.isSafeInteger(d.at)) return
    // 没有开工时间不代表标记未领取。只让原派单方核对本版私聊交付的撤销回执，保留五分钟冷却。
    const unclaimed=d.started===undefined
    if(unclaimed) {
      const last=card.runs.at(-1)
      if(d.state!=='failed' || d.kind!=='review' || d.actor!==card.issuerId || d.unclaimedRetry!==undefined ||
         typeof d.boot!=='string' || typeof d.token!=='string' || d.decision!==undefined || d.previous!==undefined ||
         d.escalated!==undefined || !Number.isSafeInteger(d.ended) || d.ended<d.at || d.ended>now() ||
         !Number.isSafeInteger(d.notBefore) || d.notBefore!==d.ended+5*minutes || !last ||
         !submittedByOwner(card,last,last.recovery??last) || card.deliveries.at(-1).at>d.at) return
    } else if(!Number.isSafeInteger(d.started) || d.started<d.at ||
       (d.state==='failed' && (!Number.isSafeInteger(d.ended) || d.ended<d.started))) return
    const row=inspect(db,card,now(),true)
    if(row?.state!=='ready' || row.kind!==d.kind || row.actor!==d.actor || row.sessionId!==d.sessionId ||
       row.key!==d.key || row.version!==d.version || !row.deliveryId) return
    return {id:card.id,actor:d.actor,sessionId:d.sessionId,token:d.token,version:d.version,kind:d.kind,
      owner:card.botId,deliveryId:row.deliveryId,at:d.at,started:d.started,ended:d.ended,state:d.state,unclaimed}
  }
  async function reconcileReviews(prove,onlySession) {
    const groups=new Map()
    const db=await read()
    for(const card of db.cards) {
      if(onlySession && card.drive?.sessionId!==onlySession) continue
      const row=priorReview(db,card)
      if(!row) continue
      if(!groups.has(row.sessionId)) groups.set(row.sessionId,[])
      groups.get(row.sessionId).push(row)
    }
    for(const [sessionId,items] of groups) {
      const confirmed=await prove(sessionId,items)
      if(!confirmed?.size) continue
      await command(current=>{
        for(const row of items) {
          const proof=confirmed.get(row.token)
          if(!proof || row.unclaimed!==(proof.unclaimed===true)) continue
          const card=find(current,row.id)
          const fresh=priorReview(current,card)
          if(!fresh || !Object.keys(row).every(k=>fresh[k]===row[k])) continue
          if(proof.disposed && !savedReview?.(row,proof)) continue
          const d=mutable(current,row.id).drive
          d.state='yielded'
          d.ended??=proof.at
          if(row.unclaimed) d.unclaimedRetry=true
          else delete d.notBefore
        }
      })
    }
  }

  function finish(ticket,outcome) {
    reviewHints.delete(ticket)
    return command(db=>{
      const current=find(db,ticket.id)
      if(!same(current?.drive,ticket) || current.drive.boot!==boot || !held(current.drive)) return
      const yielded=outcome==='yielded' && !ticket.roomId && ['review','finish'].includes(ticket.kind) &&
        validClaim(db,ticket,{botId:ticket.actor,sessionId:ticket.sessionId})
      const card=mutable(db,current.id), d=card.drive
      if(outcome==='withdrawn' && d.state==='reserved') {
        if(d.previous) card.drive=d.previous
        else delete card.drive
        return
      }
      const at=now()
      delete d.previous
      d.ended=at
      d.state=outcome==='stopped'?'stopped':yielded?'yielded':outcome!=='ok'?'failed':
        !open(card)||d.key!==milestone(card,deps(db,card))?'progress':'stalled'
      // 历史授权不能在刚领取时永久转正。原版本仍获准且已有有效进展或协调决定才承接。
      if(ticket.verified && outcome==='ok' && routing.approvals?.get(card.id)===ticket.verified &&
          (d.state==='progress' || d.decision)) card.flowVersion=1
      if(d.state==='failed'||d.state==='stalled') {
        if(d.decision?.decision==='retry') d.state='retry'
        else if(d.decision?.decision==='defer') d.notBefore=d.decision.reviewAt
        else if(!d.decision) d.notBefore=at+5*minutes
      }
      return d.state
    })
  }
  return {drive:{scan,audit,reserve,begin,decisionHint,finish,intervene,reconcileReviews},describe,validClaim,recordCloseout}
}
