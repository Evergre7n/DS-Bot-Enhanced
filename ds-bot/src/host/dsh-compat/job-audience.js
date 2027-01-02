// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// 后台任务的受众证明只由本会话的真实工具、注册、终态和通知账生成。
export const JOB_NOTICE_RECORD = 'plugin:ds-bot/job-notice';
const SCHEDULE_REPORT_IDS_KEY = Symbol.for('dsbot.cross-audience-schedule-report-ids');
const UNIFY_SCHEDULE_SESSION_KEY = Symbol.for('dsbot.can-unify-schedule-session');
const SCHEDULE_REPORT_IDS_MAX = 4096;
export function crossAudienceScheduleReportIds() {
 let set = globalThis[SCHEDULE_REPORT_IDS_KEY];
 if (!(set instanceof Set)) globalThis[SCHEDULE_REPORT_IDS_KEY] = set = new Set();
 return set;
}
function noteCrossAudienceScheduleReportId(id) {
 if (!string(id)) return;
 const set = crossAudienceScheduleReportIds();
 if (set.has(id)) set.delete(id);
 set.add(id);
 while (set.size > SCHEDULE_REPORT_IDS_MAX) {
  const oldest = set.values().next().value;
  if (oldest === undefined) break;
  set.delete(oldest);
 }
}
export function scheduleAudienceOf(message) {
 const source = message?.source;
 if (string(source?.scheduleId)) return 'schedule:task:' + source.scheduleId;
 const text = Array.isArray(message?.content)
  ? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  : (typeof message?.content === 'string' ? message.content : '');
 if (text) {
  const single = /^schedule_id_json:\s*(.+)$/m.exec(text);
  if (single) {
   try {
    const id = JSON.parse(single[1]);
    if (string(id)) return 'schedule:task:' + id;
   } catch {}
  }
  const batch = /^reminders_json:\s*(.+)$/m.exec(text);
  if (batch) {
   try {
    const items = JSON.parse(batch[1]);
    if (Array.isArray(items)) {
     const ids = [...new Set(items.map(item => item?.schedule_id).filter(string))].sort();
     if (ids.length === 1) return 'schedule:task:' + ids[0];
     if (ids.length > 1) return 'schedule:batch:' + ids.join(',');
    }
   } catch {}
  }
 }
 return 'schedule:' + message?.id;
}
const cache = new WeakMap();
const string = value => typeof value === 'string' && value !== '';
const rootOf = value => value?.toolCall?.rootCallId ?? value?.toolCall?.callId;
const signature = message => JSON.stringify({id:message.id,content:message.content,source:{kind:message.source?.kind,form:message.source?.form,summary:message.source?.summary,dsbotJobNotice:message.source?.dsbotJobNotice}});
function sourceRoute(session, message, events, seen) {
 const source=message?.source;
 if (!source || !string(message.id)) return;
 if (source.kind==='tool-jobs') {
  const previous=resolveJobNotice(session,message,events,seen);
  if(previous)return {lane:previous.lane,sourceClass:previous.sourceClass,patrolQuiet:previous.patrolQuiet,...previous.info?{info:previous.info}:{}};
  return;
 }
 if (source.kind==='dsbot-continuation') {
  if(source.version!==1||source.sessionId!==session.id||!string(source.lane)||!source.routing||typeof source.routing!=='object')return;
  const info=source.routing.info;
  if(source.lane!=='public'&&(!info||sourceRoute(session,{id:message.id,source:info},events,seen)?.lane!==source.lane))return;
  const sourceClass=source.sourceClass==='schedule'||source.routing.patrolQuiet===true?'schedule':source.sourceClass??'continuation';
  if(!['human','schedule','peer','continuation'].includes(sourceClass))return;
  return {lane:source.lane,sourceClass,patrolQuiet:source.routing.patrolQuiet===true,...info?{info}: {}};
 }
 if(source.kind==='schedule')return {lane:'public',sourceClass:'schedule',patrolQuiet:true};
 if(source.kind==='user'||source.kind==='user-question-reply'||source.kind==='bot'&&source.audience==='user')return {lane:'public',sourceClass:'human',patrolQuiet:false};
 if(source.kind!=='bot')return;
 const privateLane=source.audience!=='user'&&(source.work!==undefined||['request','reply','stopped'].includes(source.role))&&source.roomId===undefined&&source.senderRoomId===undefined;
 if(privateLane&&(!string(source.exchangeId)||!string(source.senderSessionId)))return;
 const lane=privateLane?(source.work!==undefined?'work:'+source.work:'exchange:'+(source.exchangeId??message.id)):'public';
 return {lane,sourceClass:'peer',patrolQuiet:false,...privateLane?{info:source}:{}};
}

// Only the paired, durable call and result in this physical turn can own a tool advisory.
export function isAttachedToolFeedback(event, turn, session, events) {
 const src=event.data?.source, proof=src?.toolFeedback;
 if (event.type!=='user/message'||src?.kind!=='repeat-tool-reminder'||src.form!=='notice'||!proof||proof.owner!==session.id||proof.turn!==turn) return false;
 const refs=event.sourceEventSeqs;
 if (refs?.length!==2||refs[0]!==proof.callSeq||refs[1]!==proof.resultSeq||!(proof.callSeq<proof.resultSeq&&proof.resultSeq<event.seq)) return false;
 const get=seq=>events instanceof Map?events.get(seq):events[seq]?.seq===seq?events[seq]:events.find(row=>row.seq===seq);
 const call=get(proof.callSeq), result=get(proof.resultSeq);
 return call?.type==='tool/call'&&call.data.turn===turn&&call.data.step===proof.step&&call.data.callId===proof.callId
   &&result?.type==='tool/result'&&result.data.turn===turn&&result.data.step===proof.step&&result.data.message.toolCallId===proof.callId
   &&result.sourceEventSeqs?.includes(proof.callSeq)===true;
}

export function jobOrigin(session, job, suppliedEvents, seen=new Set()) {
 if(job?.owner!==session?.id||!string(job.id)||!session.snapshotEvents)return;
 if(seen.has(job.id)||seen.size>=16)return;
 seen.add(job.id);
 try {
 const events=suppliedEvents??session.snapshotEvents();
 // 旧停放记录不是新任务的授权；不得靠升级补丁重新挂到任何收件人。
 if(events.some(e=>e.type==='plugin:ds-bot/scoped-job-notice'&&e.data.jobId===job.id))return;
 const registrations=events.filter(e=>e.type==='job/registered'&&e.data.jobId===job.id);
 const settlements=events.filter(e=>e.type==='job/settled'&&e.data.jobId===job.id);
 if(registrations.length!==1||settlements.length!==1)return;
 const [registration]=registrations,[settlement]=settlements,rootCallId=rootOf(registration.data);
 if(!string(rootCallId)||rootOf(job)!==undefined&&rootOf(job)!==rootCallId)return;
 const calls=events.filter(e=>e.type==='tool/call'&&e.data.callId===rootCallId);
 if(calls.length!==1)return;
 const [call]=calls;
 if(registration.data.owner!==session.id||settlement.data.owner!==session.id||rootOf(registration.data)!==rootCallId||rootOf(settlement.data)!==rootCallId||!(call.seq<registration.seq&&registration.seq<settlement.seq))return;
 const originTurn=call.data.turn;if(!Number.isSafeInteger(originTurn)||originTurn<1)return;
 let turn;const inputs=[];
 for(const event of events){
  if(event.seq>=call.seq)break;
  if(event.type==='turn/start')turn=event.data.turn;
  if(event.type==='user/message'&&turn===originTurn){
   const source=event.data.source;
   // 仅忽略宿主明确声明的上下文快照；未知输入不能被当成“没有别的受众”。
   if(source?.kind==='runtime-context'&&source.form==='snapshot'||source?.kind==='skill-catalog'&&source.form==='catalog'||source?.kind==='time-context'&&source.form==='snapshot')continue;
   if(isAttachedToolFeedback(event,turn,session,events))continue;
   const route=sourceRoute(session,event.data,events,seen);
   if(!route)return;
   inputs.push({message:event.data,route});
  }
 }
 if(!inputs.length)return;
 const first=inputs[0],key=value=>JSON.stringify([value.lane,value.sourceClass,value.patrolQuiet,value.info?.exchangeId,value.info?.senderSessionId]);
 if(inputs.some(input=>key(input.route)!==key(first.route)))return;
 return {version:1,jobId:job.id,owner:session.id,rootCallId,originTurn,originMessageId:first.message.id,...structuredClone(first.route)};
 } finally {seen.delete(job.id)}
}
export function resolveJobNotice(session,message,suppliedEvents,seen=new Set()) {
 const proof=message?.source?.dsbotJobNotice;
 if(message?.source?.kind!=='tool-jobs'||message.source.form!=='notice'||proof?.version!==1||proof.owner!==session?.id||!string(proof.jobId)||!string(proof.rootCallId)||!string(proof.originMessageId)||!Number.isSafeInteger(proof.originTurn)||!string(proof.lane)||seen.has(proof.jobId))return;
 const stamp=signature(message),memo=cache.get(session)?.get(message.id);
 if(memo?.stamp===stamp)return memo.route;
 const events=suppliedEvents??session.snapshotEvents(),receipts=events.filter(e=>e.type===JOB_NOTICE_RECORD&&e.data.jobId===proof.jobId&&e.data.owner===session.id);
 if(receipts.length!==1)return;
 const receipt=receipts[0];
 if(receipt.data.version!==1||receipt.data.message?.id!==message.id||signature(receipt.data.message)!==stamp)return;
 const job={id:proof.jobId,owner:proof.owner,toolCall:{rootCallId:proof.rootCallId}};
 const settlement=events.find(e=>e.type==='job/settled'&&e.data.jobId===proof.jobId&&e.data.owner===session.id);
 if(!settlement||settlement.seq>=receipt.seq)return;
 if(events.some(e=>e.type==='agent/inbox/spliced'&&e.data.inserted?.some(item=>item.id===message.id)&&e.seq<=receipt.seq))return;
 const route=jobOrigin(session,job,events,seen);
 if(!route||JSON.stringify(route)!==JSON.stringify(proof))return;
 let map=cache.get(session);if(!map)cache.set(session,map=new Map());map.set(message.id,{stamp,route});return route;
}
// 可见性只继承原文证明的隐藏；公开标志不能解除未知后台通知的整条续件链。
export function jobVisibility(events,{session,sessionId=session?.id,hiddenTurns=[],complete=false,throughSeq=-1,seedTurn}={}) {
 const hidden=new Set(hiddenTurns.filter(Number.isSafeInteger));
 const first=events[0]?.seq;
 const contiguous=events.every((event,i)=>Number.isSafeInteger(event.seq)&&(!i||event.seq===events[i-1].seq+1));
 const full=contiguous&&(events.length===0?complete:first===0||complete&&first<=throughSeq+1);
 let proofEvents;
 const view=session??{id:sessionId,snapshotEvents:()=>events};
 let turn=seedTurn,firstTurn;const witnessed=new Set();
 for(const event of events){
  if(event.type==='turn/start'){turn=event.data.turn;firstTurn??=turn;continue}
  if(event.type!=='user/message')continue;
  const source=event.data.source;
  if(['user','user-question-reply','bot','schedule','tool-jobs','dsbot-continuation'].includes(source?.kind))witnessed.add(turn);
  if(source?.kind==='tool-jobs'){
   // 注册、结束和通知可能跨页；用同一会话的历史证明原受众。
   proofEvents ??= first===0 ? events : (session?.snapshotEvents?.() ?? events);
   const route=resolveJobNotice(view,event.data,proofEvents);
   if(!route||route.lane!=='public')hidden.add(turn);
  }else if(source?.kind==='dsbot-continuation'){
   const refs=[source.originTurn,source.previousTurn,source.routing?.originTurn,...(Array.isArray(source.history?.resumedTurns)?source.history.resumedTurns:[])].filter(value=>value!==undefined);
   if(source.version!==1||source.sessionId!==sessionId||!refs.length||refs.some(value=>!Number.isSafeInteger(value)||value>=turn)||refs.some(value=>hidden.has(value))||!full&&refs.some(value=>value<(firstTurn??turn)))hidden.add(turn);
  }
 }
 if(!full){let current=seedTurn;for(const event of events){if(event.type==='turn/start')current=event.data.turn;if(event.type==='assistant/message'&&!witnessed.has(event.data.turn??current))hidden.add(event.data.turn??current)}}
 return {hiddenTurns:[...hidden].filter(Number.isSafeInteger).sort((a,b)=>a-b),complete:full,throughSeq:Math.max(throughSeq,events.at(-1)?.seq??-1)};
}
export function verifiedUserReport(events,event) {
 const report=event.data?.meta?.dsbotUserReport,message=event.data?.message;
 if(event.type!=='tool/result'||report?.version!==1||report.audience!=='user'||!string(report.message)||message?.isError!==false||!string(message.toolCallId))return;
 const calls=events.filter(row=>row.type==='tool/call'&&row.data.callId===message.toolCallId&&row.data.turn===event.data.turn&&row.seq<event.seq&&row.data.name==='report_to_user');
 if(calls.length!==1)return;
 let args=calls[0].data.arguments;
 if(typeof args==='string')try{args=JSON.parse(args)}catch{return}
 if(args?.message!==report.message)return;
 const ids=Array.isArray(args.images)?args.images:[];
 if(ids.length||report.images?.length){if(!Array.isArray(report.images)||JSON.stringify([...new Set(ids)])!==JSON.stringify(report.images.map(a=>a.attachmentId)))return;}
 return {callId:message.toolCallId,callSeq:calls[0].seq,resultSeq:event.seq};
}

// 出图只借用原工具调用所在会话、同受众当前仍可见的正式 image blocks。
// 不解析路径，不从附件总库按 ID 取图，也不借晚到回调时的新真人 turn 授权。
export function toolImageContext(session, callId) {
 if(!session?.snapshotEvents||!Array.isArray(session.surface?.nodes)||!string(callId))return;
 const all=session.snapshotEvents(),calls=all.filter(e=>e.type==='tool/call'&&e.data.callId===callId);
 if(calls.length!==1)return;
 const call=calls[0],events=all.filter(e=>e.seq<call.seq),routes=new Map();let turn;
 const ignored=s=>s?.kind==='runtime-context'&&s.form==='snapshot'||s?.kind==='skill-catalog'&&s.form==='catalog'||s?.kind==='time-context'&&s.form==='snapshot'||['ds-bot-group-memory','ds-bot-memory-update','ds-bot-memory-recall','ds-bot-soul-sync'].includes(s?.kind)&&s.form==='snapshot';
 for(const event of events){
  if(event.type==='turn/start'){turn=event.data.turn;continue}
  if(event.type!=='user/message'||ignored(event.data.source)||isAttachedToolFeedback(event,turn,session,all))continue;
  const route=sourceRoute(session,event.data,all,new Set()),prior=routes.get(turn);
  if(!route||prior===null||prior&&prior.lane!==route.lane)routes.set(turn,null);
  else routes.set(turn,route);
 }
 const route=routes.get(call.data.turn);if(!route)return;
 const visible=new Set(session.surface.nodes),images=new Map();turn=undefined;
 for(const event of events){
  if(event.type==='turn/start'){turn=event.data.turn;continue}
  if(!visible.has(event.seq)||!['user/message','tool/result'].includes(event.type))continue;
  const own=event.type==='user/message'?sourceRoute(session,event.data,all,new Set()):routes.get(event.data.turn??turn);
  if(!own||own.lane!==route.lane||event.type==='tool/result'&&event.data.message?.isError!==false)continue;
  const message=session.deriveEventMessage?.(event);if(!message)continue;
  for(const block of message.content??[]){
   const a=block?.attachment;
   if(block?.type!=='image'||!/^sha256:[a-f0-9]{64}$/.test(a?.attachmentId??'')||!(a.mediaType??'').startsWith('image/')||!(a.width>0&&a.height>0&&a.bytes>0))continue;
   images.set(a.attachmentId,{attachment:structuredClone(a),sourceSeq:event.seq,sourceMessageId:message.id});
  }
 }
 return {owner:session.id,call,route,images:[...images.values()]};
}

// Index audience ownership independently of scheduling. In particular, ordinary
// fresh turns need the same context isolation as a resumed or detached turn.
export class InferenceAudience {
  constructor(session, routeLane) {
    this.session = session
    this.routeLane = routeLane
    this.offset = 0
    this.turns = new Map()
    this.nodes = new Map()
    this.reportCalls = new Map()
  }

  inputOwner(message) {
    const source = message.source
    if (!source) return
    if (source.kind === 'dsbot-continuation') {
      if (source.version !== 1 || source.sessionId !== this.session.id) return null
      const origin = source.originTurn ?? source.routing?.originTurn
      return this.turns.get(origin) ?? null
    }
    if (source.kind === 'tool-jobs') {
      const proof = resolveJobNotice(this.session, message)
      return proof ? this.turns.get(proof.originTurn) ?? null : null
    }
    // Only the host attaches a destination-bound scope to a newly created part.
    // Keep its transcript routing unchanged while exposing its safe context to the
    // matching model audience. Older unstamped notes have no verifiable scope.
    if (source.handoff === true && source.kind === 'bot') {
      const scope = source.handoffScope
      if (scope?.version === 2 && scope.sessionId === this.session.id) return typeof scope.owner === 'string' ? scope.owner : 'unattributed-handoff:' + message.id
      return 'legacy-handoff:' + message.id
    }
    if (source.kind === 'schedule') {
      if (source.unifiedBrain === true) return 'human'
      const canUnifySchedule = globalThis[UNIFY_SCHEDULE_SESSION_KEY]
      if (typeof canUnifySchedule === 'function' && canUnifySchedule(this.session?.id) === true) return 'human'
      return scheduleAudienceOf(message)
    }
    if (source.kind === 'user' || source.kind === 'user-question-reply') return 'human'
    if (source.kind !== 'bot') return
    if (source.audience === 'user') return 'human'
    // v18.43：非隔离内部 Bot 经宿主隔离闸签发 unifiedBrain: true 的同事往来/回执/内部群回合全部并入唯一 human 主大脑；
    // UI 气泡隐藏与调度抢占仍由 sourceRoute / routeLane / jobVisibility 独立控制，隔离席位（IsolatedBot6/private/外群）不带该标记保持严格隔离。
    if (source.unifiedBrain === true) return 'human'
    const lane = this.routeLane(message)
    if (lane !== 'public') return lane
    if (source.roomId) return 'room:' + source.roomId
    if (source.senderRoomId) return 'room-request:' + (source.exchangeId ?? message.id)
    return source.role === 'kickoff' ? 'human' : 'relay:' + (source.exchangeId ?? message.id)
  }

  update() {
    for (const event of this.session.snapshotEvents(this.offset)) {
      this.offset = event.seq + 1
      if (event.type === 'turn/start') this.turn = event.data.turn
      const turn = event.data.turn ?? this.turn
      if (event.type === 'user/message' && event.surfaceOp === 'append' && Number.isSafeInteger(turn)) {
        const label = this.inputOwner(event.data)
        if (label !== undefined) {
          const previous = this.turns.get(turn)
          this.turns.set(turn, previous === undefined || previous === label ? label : null)
        }
      }
      if (event.type === 'tool/call' && event.data?.name === 'report_to_user' && string(event.data.callId)) {
        let args = event.data.arguments
        if (typeof args === 'string') {
          try { args = JSON.parse(args) } catch { args = undefined }
        }
        if (string(args?.message)) {
          this.reportCalls.set(event.data.callId, { turn, seq: event.seq, message: args.message })
        }
      }
      if (event.surfaceOp !== undefined) {
        const msg = event.data?.message ?? event.data
        const kind = msg?.source?.kind
        const blocks = Array.isArray(msg?.content) ? msg.content : []
        const publicAssistantReport = event.type === 'assistant/message'
          && blocks.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
          && !blocks.some(block => block?.type === 'tool-call' || block?.type === 'tool_use' || block?.type === 'server_tool_use')
          && !(Array.isArray(msg?.toolCalls) && msg.toolCalls.length > 0)
        const reportMeta = event.type === 'tool/result' ? event.data?.meta?.dsbotUserReport : undefined
        const matchedCall = reportMeta?.version === 1 && reportMeta.audience === 'user' && string(reportMeta.message)
          && msg?.isError === false && string(msg.toolCallId)
          ? this.reportCalls.get(msg.toolCallId)
          : undefined
        const userReportText = matchedCall && matchedCall.turn === turn && matchedCall.seq < event.seq && matchedCall.message === reportMeta.message
          ? reportMeta.message
          : undefined
        this.nodes.set(event.seq, {
          turn,
          checkpoint: event.type === 'user/message' && event.surfaceOp?.op === 'replace' && event.data.source?.kind === 'compact-checkpoint',
          scope: event.data.source?.dsbotScope,
          shared: event.type === 'system/message' || event.type === 'developer/message' && kind === 'tool-registry',
          publicAssistantReport,
          ...(userReportText !== undefined ? { userReportText } : {}),
          id: msg?.id ?? event.data.id,
          sources: event.surfaceOp === 'append' ? undefined : event.sourceEventSeqs ?? [],
        })
      }
      if (event.type === 'turn/end') this.turn = undefined
    }
  }

  current(turn) {
    this.update()
    if (this.turns.get(turn) === null) throw new Error('Cannot determine one audience for this turn')
    return this.turns.get(turn) ?? 'turn:' + turn
  }

  isScheduleReportVisibleToHuman(node, audience) {
    if (audience !== 'human' || !node || node.publicAssistantReport !== true) return false
    const owner = this.turns.has(node.turn) ? this.turns.get(node.turn) : 'turn:' + node.turn
    return typeof owner === 'string' && owner.startsWith('schedule:')
  }

  isUserReportVisibleToHuman(node, audience) {
    if (audience !== 'human' || !node || !string(node.userReportText)) return false
    const owner = this.turns.has(node.turn) ? this.turns.get(node.turn) : 'turn:' + node.turn
    return owner !== 'human'
  }

  allows(seq, audience, cache = new Map()) {
    if (cache.has(seq)) return cache.get(seq)
    const node = this.nodes.get(seq)
    if (!node) return false
    let allowed
    if (node.checkpoint) {
      // Unstamped checkpoints may contain material outside their original range.
      allowed = node.scope?.version === 1 && node.scope.sessionId === this.session.id && node.scope.owner === audience
    } else if (node.sources) {
      const parents = node.sources.filter(id => this.nodes.has(id))
      allowed = parents.length > 0 && parents.every(id => this.allows(id, audience, cache))
    } else {
      const owner = this.turns.has(node.turn) ? this.turns.get(node.turn) : 'turn:' + node.turn
      allowed = node.shared || owner === audience || this.isScheduleReportVisibleToHuman(node, audience) || this.isUserReportVisibleToHuman(node, audience)
    }
    cache.set(seq, allowed)
    return allowed
  }

  *checkpointLeaves(seqs) {
    // Walk only compression edges. An edit or withdrawal is the authoritative
    // version of its covered rows and must never reveal its former text.
    const pending = [...seqs], seen = new Set()
    while (pending.length) {
      const seq = pending.pop()
      if (seen.has(seq)) continue
      seen.add(seq)
      const node = this.nodes.get(seq)
      if (!node) continue
      if (!node.checkpoint) {
        yield seq
        continue
      }
      for (const parent of node.sources ?? []) if (parent < seq) pending.push(parent)
    }
  }

  checkpointOwner(seqs, preferred) {
    let latest
    for (const seq of this.checkpointLeaves(seqs)) {
      const node = this.nodes.get(seq)
      if (node.shared) continue
      const owner = this.turns.get(node.turn)
      if (!owner || /^(?:legacy|unattributed)-handoff:/.test(owner)) continue
      if (owner === preferred) return owner
      latest ??= owner
    }
    return latest
  }

  archivedCheckpoint(seq, message, audience, cache) {
    // Older packages did not bind the prose in a checkpoint to an audience.
    // Build a small excerpt from authorized originals for this request only.
    const lines = []
    let length = 0
    for (const parent of this.checkpointLeaves([seq])) {
      const node = this.nodes.get(parent)
      if (node.shared || !this.allows(parent, audience, cache)) continue
      const event = this.session.eventAt(parent)
      if (!event || !['user/message', 'assistant/message', 'tool/result'].includes(event.type)) continue
      const original = this.session.deriveEventMessage(event)
      if (!original || original.source?.handoff && original.source.handoffScope?.version !== 2) continue
      if (original.role === 'user' && !['user','user-question-reply','bot','schedule'].includes(original.source?.kind)) continue
      const asUserReport = this.isUserReportVisibleToHuman(node, audience)
      const text = asUserReport ? node.userReportText.trim() : (original.content ?? []).filter(block => block.type === 'text').map(block => block.text).join(' ').trim()
      if (!text) continue
      const line = '[#' + parent + ' ' + (asUserReport ? 'assistant' : original.role) + '] ' + text.slice(0, 640)
      lines.push(line)
      length += line.length
      if (lines.length >= 12 || length >= 3200) break
    }
    if (!lines.length) return
    return { ...message, content: [{type:'text', text:'Archived context for this conversation. These are earlier records. Continue from the new request below.\n' + lines.reverse().join('\n')}] }
  }

  visible(messages, audience, cache = new Map()) {
    const ids = new Map()
    for (const seq of this.session.surface.nodes) {
      const node = this.nodes.get(seq)
      if (node && (node.checkpoint || this.allows(seq, audience, cache))) ids.set(node.id, seq)
    }
    const result = []
    for (const message of messages) {
      const seq = ids.get(message.id)
      if (seq === undefined) continue
      if (this.allows(seq, audience, cache)) {
        const node = this.nodes.get(seq)
        if (this.isUserReportVisibleToHuman(node, audience)) {
          const reportMsgId = 'user-report:' + message.id
          noteCrossAudienceScheduleReportId(reportMsgId)
          result.push({
            id: reportMsgId,
            role: 'assistant',
            source: { kind: 'model' },
            content: [{ type: 'text', text: node.userReportText }],
          })
          continue
        }
        if (this.isScheduleReportVisibleToHuman(node, audience)) {
          noteCrossAudienceScheduleReportId(message.id)
        }
        result.push(message)
      }
      else if (this.nodes.get(seq).checkpoint) {
        const excerpt = this.archivedCheckpoint(seq, message, audience, cache)
        if (excerpt) result.push(excerpt)
      }
    }
    return result
  }
}
