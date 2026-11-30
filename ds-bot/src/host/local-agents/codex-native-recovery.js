// Native-history recovery planner. It never sends a prompt or executes a tool.
import { createHash } from 'node:crypto'
export const recoveryReadOnlyTool = name => ['list_bots','read','read_own_chat','read_group_chat','get_peer_reply_intent'].includes(name)
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value
export const recoveryArgumentHash = args => createHash('sha256').update(JSON.stringify(canonical(args ?? {}))).digest('hex')
const bodyOf = item => (item.content ?? []).map(block=>typeof block?.text==='string' ? block.text : '').join('\n')
const review = reason => ({kind:'manual',reason,doNotReplay:true})
const safeText = item => item?.type === 'userMessage' && typeof item.id === 'string' && bodyOf(item)
export function planCodexRecovery({sessionId,contextKey,record,checkpoint,original,history,hostResults=[]}) {
  const owner=checkpoint?.nativePermissionResult
  if (record?.hostSessionId!==sessionId || record.route!=='local-codex-cli' || !record.cliSessionId
    || !checkpoint || ![2,3].includes(checkpoint.version) || !checkpoint.inputTurnId || checkpoint.queuedInputs
    || owner?.version!==1 || owner.sessionId!==sessionId || owner.contextKey!==contextKey
    || owner.inputTurnId!==checkpoint.inputTurnId || typeof owner.originalInputId!=='string'
    || original?.id!==owner.originalInputId || original.role!=='user' || original.source?.kind!=='user'
    || typeof original.source.rpcId!=='string' || !original.source.rpcId || original.content?.some(block=>block.type!=='text'))
    return review('The persisted native turn cannot be bound to this exact human original; verify ownership before any recovery.')
  if (record.startUncertain || record.nativeHistoryRecovery?.state==='starting')
    return review('A prior native acceptance is uncertain. Inspect that native turn; no continuation input was sent again.')
  if (history?.threadId!==record.cliSessionId || history.turn?.id!==checkpoint.inputTurnId)
    return review('Native history did not prove the exact saved thread and turn.')
  const turn=history.turn,items=turn.items ?? []
  if (!Array.isArray(items) || !['completed','interrupted','inProgress'].includes(turn.status))
    return review('The exact native turn is failed, unavailable or has an unsupported status; no original was replayed.')
  if (owner.deniedCount || owner.afterDeniedText || owner.afterDeniedHostSuccess)
    return review('A native permission denial remains bound to this original and cannot be discharged by recovery.')
  const originalTurnId=record.nativeHistoryRecovery?.originalNativeTurnId ?? checkpoint.inputTurnId
  const originalTurn=originalTurnId===turn.id ? turn : history.turns?.find(row=>row.id===originalTurnId)
  const originalText=original.content.map(block=>block.text ?? '').join('\n')
  const matches=(originalTurn?.items ?? []).filter(item=>safeText(item) && bodyOf(item).includes(originalText))
  if (!originalText || matches.length!==1)
    return review('The native turn has no unique durable copy of the original human input. Do not manufacture history or re-send the original.')
  const proof={nativeSessionId:record.cliSessionId,nativeTurnId:turn.id,originalNativeTurnId:originalTurnId,
    originalInputId:original.id,nativeUserItemId:matches[0].id,originalBodySHA256:createHash('sha256').update(originalText).digest('hex'),doNotReplay:true}
  // A native completed final is an output receipt. Publishing it never runs any
  // completed action again, even if the original involved a mutating tool.
  if (turn.status==='completed') {
    if (items.some(item=>item.type==='hookPrompt'))return review('A native hook intervened; its final ownership needs explicit verification.')
    const final=items.filter(item=>item.type==='agentMessage' && item.phase!=='commentary' && typeof item.text==='string').at(-1)
    if (!final?.text)return review('Native completion has no retained final response; no output was invented.')
    return {kind:'deliver',proof,events:[{type:'text',text:final.text,turnId:turn.id},{type:'done',reason:'stop',turnId:turn.id}]}
  }
  const actions=items.filter(item=>!['userMessage','agentMessage','reasoning','plan','contextCompaction'].includes(item.type))
  const outputs=[],waiting=[],usedPending=new Set()
  for (const item of actions) {
    if (item.type!=='mcpToolCall' || item.server!=='dsbot' || !recoveryReadOnlyTool(item.tool))
      return review('An interrupted native action may have side effects. Preserve its receipt for human review instead of replaying it.')
    if (item.status==='completed' && (item.result || item.error))continue
    const pending=(checkpoint.pendingCalls ?? []).filter(row=>row.name===item.tool && row.argumentsHash===recoveryArgumentHash(item.arguments))
    if (pending.length!==1)return review('The unfinished native read has no unique persisted host-call identity; no read was repeated.')
    if (usedPending.has(pending[0].id))return review('More than one native read matches the same host receipt; no ambiguous result was injected.')
    usedPending.add(pending[0].id)
    const result=hostResults.filter(message=>message.role==='tool' && message.toolCallId===pending[0].id)
    if (result.length!==1) { waiting.push({id:pending[0].id,nativeCallId:item.id,name:item.tool});continue }
    const text=(result[0].content ?? []).filter(block=>block.type==='text').map(block=>block.text ?? '').join('\n')
    if (!text)return review('The completed read result has no retained text; no substitute result was created.')
    outputs.push({type:'function_call_output',call_id:item.id,output:text})
  }
  if (waiting.length)return {kind:'wait-result',proof,waiting,reason:'The same read-only call is still awaiting its original result; do not execute it again.'}
  if (checkpoint.pendingCalls?.some(row=>!recoveryReadOnlyTool(row.name)))
    return review('A pending host action is not an attested read-only operation; keep it for human review.')
  if (turn.status==='inProgress')return history.threadStatus?.type==='active' ? {kind:'follow',proof}
    : review('Native history reports an unfinished turn without a confirmed live actor; do not start it again automatically.')
  return {kind:'resume-readonly',proof,injectItems:outputs,
    control:'Continue only the unfinished user request already retained in this native thread. Use completed read-only tool results already in history. Do not restate or repeat the original input, any completed tool, or any mutating action. This is recovery control, not a new user task.'}
}
