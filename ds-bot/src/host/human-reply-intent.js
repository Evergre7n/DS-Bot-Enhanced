// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// 此检查只约束 message_bot 的同事回复受众；report_to_user 与群聊保留各自契约。
import { peerReplyIntent } from './dsh-compat/peer-reply-intent.js'
import { isAttachedToolFeedback, resolveJobNotice } from './dsh-compat/job-audience.js'

const contextOnly = source => source?.kind === 'runtime-context' && source.form === 'snapshot'
  || source?.kind === 'skill-catalog' && source.form === 'catalog'
  || source?.kind === 'time-context' && source.form === 'snapshot'
  || source?.kind === 'model-selection' && source.form === 'notice'
  || ['ds-bot-group-memory', 'ds-bot-memory-update', 'ds-bot-memory-recall', 'ds-bot-soul-sync'].includes(source?.kind) && source.form === 'snapshot'
  || source?.kind === 'working-directory'
  || source?.kind === 'bot' && (source.role === 'task-handoff' || (source.role === 'update' && source.senderSessionId === undefined))
const UNKNOWN = Object.freeze({ status: 'unverified', policies: [] })

export function humanPeerReplyIntent(rt, exec) {
  const session = exec.agent?.session, id = exec.agent?.id
  if (!session?.snapshotEvents || session.id !== id || typeof exec.callId !== 'string'
    || !rt.chatOwners.has(id) || rt.groupOwners.has(id) || rt.taskOwners?.get(id)?.roomId !== undefined) return UNKNOWN
  const all = session.snapshotEvents()
  const calls = all.filter(event => event.type === 'tool/call' && event.data.callId === exec.callId)
  if (calls.length !== 1) return UNKNOWN
  const call = calls[0]
  if (!Number.isSafeInteger(call.seq) || !Number.isSafeInteger(call.data.turn)) return UNKNOWN
  const inputs = new Map(), ends = new Map()
  let turn
  for (const event of all) {
    if (event.seq >= call.seq) continue
    if (event.type === 'turn/start') turn = event.data.turn
    const at = event.data?.turn ?? turn
    if (event.type === 'turn/end') ends.set(at, [...(ends.get(at) ?? []), event])
    if (event.type !== 'user/message' || contextOnly(event.data?.source) || isAttachedToolFeedback(event, at, session, all)) continue
    inputs.set(at, [...(inputs.get(at) ?? []), event])
  }
  const merge = values => values.some(value => value.status === 'unverified') ? UNKNOWN
    : { status: values.some(value => value.policies.length) ? 'bound' : 'unspecified', policies: values.flatMap(value => value.policies) }
  const trace = (at, through, seen = new Set()) => {
    if (!Number.isSafeInteger(at) || at < 1 || seen.has(at) || seen.size >= 32) return UNKNOWN
    const path = new Set(seen); path.add(at)
    const rows = (inputs.get(at) ?? []).filter(event => event.seq < through)
    if (!rows.length) return UNKNOWN
    return merge(rows.map(event => {
      const source = event.data?.source
      if (source?.kind === 'user') {
        try {
          const policy = peerReplyIntent(source.peerReplyIntent)
          if (policy && (typeof source.rpcId !== 'string' || source.rpcId === '')) return UNKNOWN
          return { status: policy ? 'bound' : 'unspecified', policies: policy ? [{ ...policy, inputId: event.data.id, rpcId: source.rpcId, originTurn: at }] : [] }
        } catch { return UNKNOWN }
      }
      if (source?.kind === 'dsbot-continuation') {
        const origin = source.originTurn, previous = source.previousTurn ?? origin
        if (source.version !== 1 || source.sessionId !== id || source.routing?.originTurn !== origin
          || !Number.isSafeInteger(origin) || !Number.isSafeInteger(previous) || origin < 1 || origin > previous || previous >= at) return UNKNOWN
        const paired = (ends.get(previous) ?? []).filter(row => row.seq < event.seq
          && row.data.reason?.kind === 'yielded' && row.data.reason.continuationId === event.data.id)
        if (paired.length !== 1) return UNKNOWN
        return merge([trace(origin, event.seq, path), trace(previous, event.seq, path)])
      }
      if (source?.kind === 'tool-jobs') {
        const proof = resolveJobNotice(session, event.data, all)
        return proof && proof.originTurn < at ? trace(proof.originTurn, event.seq, path) : UNKNOWN
      }
      if (source?.kind === 'bot' && source.role === 'resume' && source.resumed === true) {
        const prefix = 'resume:' + id + ':'
        const raw = typeof source.exchangeId === 'string' && source.exchangeId.startsWith(prefix) ? source.exchangeId.slice(prefix.length) : ''
        const parent = /^\d+$/.test(raw) ? Number(raw) : undefined
        return Number.isSafeInteger(parent) && parent > 0 && parent < at ? trace(parent, event.seq, path) : UNKNOWN
      }
      // 非真人输入不能创建人类绑定。其他受众隔离仍由 peer-audience.js 执行。
      return { status: 'unspecified', policies: [] }
    }))
  }
  const result = trace(call.data.turn, call.seq)
  if (result.status !== 'unverified') result.policies = [...new Map(result.policies.map(policy => [policy.inputId, policy])).values()]
  return result
}

export function requireHumanPeerReplyIntent(rt, exec, recipientId) {
  const result = humanPeerReplyIntent(rt, exec)
  if (result.status === 'unverified' || result.policies.some(policy => policy.replyTo === 'me' || !policy.recipients.includes(recipientId))) {
    throw new Error('Not sent: this original input does not allow a direct user reply from this recipient. Keep reply_to "me". Only a new human/RPC submission can change its peerReplyIntent; tool arguments and quoted text cannot.')
  }
}
