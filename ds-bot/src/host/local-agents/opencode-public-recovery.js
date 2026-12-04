// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createHash } from 'node:crypto'

const human = source => ['user','user-question-reply'].includes(source?.kind)
  && (source.audience === undefined || ['user','human','public'].includes(source.audience))
  && (source.lane === undefined || source.lane === 'public')
const context = source => ['runtime-context','time-context','skill-catalog'].includes(source?.kind)
  || source?.kind === 'model-selection' && source.form === 'notice'
  || ['ds-bot-group-memory','ds-bot-memory-update','ds-bot-memory-recall'].includes(source?.kind) && source.form === 'snapshot'
const business = source => !context(source)
const samePath = (a,b) => typeof a === 'string' && typeof b === 'string' && a.replaceAll('\\','/').toLowerCase() === b.replaceAll('\\','/').toLowerCase()

// A new human original may have its own native thread. This grants no authority
// to load, resume, finish, cancel or replay an earlier native request.
export function independentPublicRecovery({ events, records, sessionId, owner, model, cwd, inputId, admittedIds, lane, audience, provedFailure }) {
  if (!owner || audience !== 'human' || lane !== 'public' || !Array.isArray(admittedIds)
      || admittedIds.length !== 1 || admittedIds[0] !== inputId) return undefined
  const claims=[]
  let turn
  for (const event of events ?? []) {
    if (event.type === 'turn/start') turn=event.data?.turn
    if (event.type === 'user/message') claims.push({event,turn})
  }
  const current=claims.filter(row=>row.event.data?.id===inputId)
  if (current.length!==1 || !human(current[0].event.data?.source)) return undefined
  const active=current[0], members=claims.filter(row=>row.turn===active.turn && business(row.event.data?.source))
  if (provedFailure && active.event.data?.source?.kind !== 'user') return undefined
  if (members.length!==1 || members[0]!==active) return undefined
  let prior=provedFailure
  for (const [key,record] of Object.entries(records ?? {})) {
    const cp=record.nativeCheckpoint, bound=cp?.nativePermissionResult
    // Never turn a previously handed current original into another fresh input.
    if (record.hostSessionId===sessionId && [record.handedId,bound?.originalInputId,record.openCodeRecoveryDispatch?.inputId].includes(inputId)) return undefined
    if (provedFailure) continue
    if (record.hostSessionId!==sessionId || record.route!=='local-opencode' || record.schedulerAudience!=='human'
        || typeof record.cliSessionId!=='string' || !record.cliSessionId || record.model!==model || !samePath(record.cwd,cwd) || record.startUncertain
        || Object.keys(record.nativeOutbox ?? {}).length || cp?.version!==2 || cp.state!=='unverified'
        || !Array.isArray(cp.pendingCalls) || cp.pendingCalls.length || cp.queuedInputs!==0
        || bound?.version!==1 || bound.sessionId!==sessionId || bound.contextKey!==key
        || typeof bound.inputTurnId!=='string' || !bound.inputTurnId || record.handedId!==bound.originalInputId
        || cp.handedId!==bound.originalInputId || bound.originalInputId===inputId) continue
    const original=claims.filter(row=>row.event.data?.id===bound.originalInputId)
    if (original.length!==1 || original[0].event.seq>=active.event.seq || !human(original[0].event.data?.source)) continue
    if (!prior || original[0].event.seq>prior.seq) prior={contextKey:key,nativeSessionId:record.cliSessionId,originalInputId:bound.originalInputId,seq:original[0].event.seq}
  }
  if (!prior) return undefined
  // A human-owned turn is not proof that every assistant fragment reached the
  // human feed. Preserve host history; never copy its unprojected bodies here.
  // The ordinary read_own_chat tool applies the host's public-history projection.
  const key=`${sessionId}:queue:${createHash('sha256').update(JSON.stringify([provedFailure ? 'opencode-api-error-isolation-v1' : 'opencode-public-recovery-v1',sessionId,owner,inputId])).digest('hex').slice(0,24)}`
  if (records?.[key]) return undefined
  return {version:1,key,inputId,prior,historyCopyBytes:0,doNotReplay:true, ...(provedFailure ? {failedApi:true} : {})}
}

export function publicRecoveryContext(plan) {
  if (!plan) return ''
  const earlier=plan.failedApi ? 'The earlier native request ended with a provider error; intermediate actions may already have taken effect.' : 'The earlier native request remains unconfirmed and must not be resumed, repeated or treated as completed.'
  return 'This is a new independent human request in the same public conversation. ' + earlier + ' The host conversation history is retained. If prior public facts are needed, call read_own_chat for this same conversation; its normal host projection determines which records are visible. No earlier request or unfiltered history is included in this input. Only the newly admitted request below is active.\n\n'
}
