import { createHash } from 'node:crypto'

const sha = value => createHash('sha256').update(value).digest('hex')
const human = value => ['user','user-question-reply'].includes(value)
const business = value => ['user','user-question-reply','schedule','bot','tool-jobs','repeat-tool-reminder'].includes(value)
export const openCodePublicFailurePreset = preset => ['read-only','workspace-write','danger-full-access'].includes(preset)

// 只凭已结束的原生API错误生成回执；队列/审批/取消/其它受众不能继承。
export function publicApiFailure({ live, input, error, publicError, owner, caps, preset, aborted, now = Date.now() }) {
  if (live.route !== 'local-opencode' || live.schedulerAudience !== 'human' || live.schedulerLane !== 'public'
      || !openCodePublicFailurePreset(preset) || aborted || live.pending.size || live.queue.length || live.events.length
      || live.engineSession?.nativePermissions?.size || !owner || !live.cliSessionId
      || input?.role !== 'user' || !human(input.source?.kind) || input.id !== live.humanInputId
      || caps?.agentName !== 'OpenCode' || caps.agentVersion !== '1.18.30'
      || error?.code !== -32603 || error?.data?.service !== 'session' || error.data.errorName !== 'APIError') return undefined
  return { version:1, kind:'failed-public-api', hostSessionId:live.sessionId, contextKey:live.contextKey,
    owner, nativeSessionId:live.cliSessionId, originalInputId:input.id, handedId:live.handed,
    route:live.route, model:live.model, cwd:live.cwd, preset, audience:'human', lane:'public',
    errorCode:-32603, service:'session', errorName:'APIError', hostErrorSHA256:sha(publicError.message), at:now }
}

function journal(events) {
  let turn;const claims=[],ends=[],answers=[]
  for (const e of events ?? []) {
    if (e.type === 'turn/start') turn=e.data?.turn
    if (e.type === 'user/message') claims.push({event:e,turn})
    if (e.type === 'turn/end') ends.push(e)
    if (e.type === 'assistant/message') answers.push({event:e,turn})
  }
  return {claims,ends,answers}
}

export function failedPublicContext({ events, records, sessionId, owner, inputId, completedKey }) {
  const {claims,ends,answers}=journal(events)
  const current=claims.filter(x=>x.event.data?.id===inputId)
  if (current.length!==1 || !human(current[0].event.data?.source?.kind)) return {key:completedKey}
  const failedNativeIds=new Set()
  let best
  const prior=[]
  for (const [key,record] of Object.entries(records ?? {})) {
    if (record.hostSessionId!==sessionId || record.route!=='local-opencode' || record.schedulerAudience!=='human' || !record.cliSessionId) continue
    const originIds=[record.handedId,record.nativeCheckpoint?.humanInputId,record.nativeCheckpoint?.nativePermissionResult?.originalInputId,record.failedPublicApi?.originalInputId]
    if (!claims.some(c=>originIds.includes(c.event.data?.id) && human(c.event.data?.source?.kind))) continue
    prior.push(record)
    const r=record.failedPublicApi
    if (r?.version!==1 || r.kind!=='failed-public-api' || r.owner!==owner || r.hostSessionId!==sessionId || r.contextKey!==key
        || r.nativeSessionId!==record.cliSessionId || r.handedId!==record.handedId || r.model!==record.model
        || r.cwd!==record.cwd || !openCodePublicFailurePreset(r.preset) || r.audience!=='human' || r.lane!=='public'
        || r.errorCode!==-32603 || r.service!=='session' || r.errorName!=='APIError' || record.startUncertain
        || Object.keys(record.nativeOutbox ?? {}).length || record.nativeCheckpoint?.pendingCalls?.length || record.nativeCheckpoint?.queuedInputs) continue
    const original=claims.filter(x=>x.event.data?.id===r.originalInputId)
    if (original.length!==1 || !human(original[0].event.data?.source?.kind)) continue
    if (r.originalInputId===inputId) return {alreadyFailed:true}
    const terminal=ends.filter(e=>e.data?.turn===original[0].turn && e.seq>original[0].event.seq && e.seq<current[0].event.seq)
    if (terminal.length!==1 || terminal[0].data.reason?.kind!=='error' || terminal[0].data.reason.error?.code!=='LOCAL_AGENT_ERROR'
        || sha(terminal[0].data.reason.error.message ?? '')!==r.hostErrorSHA256 || terminal[0].time<r.at) continue
    failedNativeIds.add(r.nativeSessionId)
    if (!best || terminal[0].seq>best.seq) best={contextKey:key,seq:terminal[0].seq,nativeSessionId:r.nativeSessionId,originalInputId:r.originalInputId}
  }
  const completed=records?.[completedKey]
  const completedSeq=completed?.nativeCheckpoint?.hostReceipt?.seq ?? -1
  if (completedKey && !failedNativeIds.has(completed?.cliSessionId) && (!best || completedSeq>best.seq)) return {key:completedKey}
  if (best) return {failed:best}
  // 无可用回执时只给真人可核对的公共指针，不复制历史正文或重派旧请求。
  let previous
  for (const end of ends) {
    if (end.seq>=current[0].event.seq || end.data?.reason?.kind!=='completed') continue
    const inputs=claims.filter(c=>c.turn===end.data.turn && business(c.event.data?.source?.kind))
    if (!inputs.length || inputs.some(c=>!human(c.event.data?.source?.kind))) continue
    const answer=answers.filter(a=>a.turn===end.data.turn && a.event.seq<end.seq).at(-1)?.event
    const body=(answer?.data?.message?.content ?? []).filter(b=>b.type==='text').map(b=>b.text ?? '').join('')
    if (body.trim()) previous={seq:answer.seq,time:answer.time,bodySHA256:sha(body)}
  }
  return {key:undefined,unverifiedPriorContext:prior.length>0,previousPublicCompletion:previous}
}
