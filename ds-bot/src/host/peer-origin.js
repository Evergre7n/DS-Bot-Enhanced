// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// 同事的答案只是数据；原真人指令只回给原持有人和原物理会话，不能交给执行者。
import { createHash } from 'node:crypto'
import { toolImageContext } from './dsh-compat/job-audience.js'

const sha = value => createHash('sha256').update(value).digest('hex')
const textOf = data => (data?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('')
const string = value => typeof value === 'string' && value.length > 0 && value.length <= 200
const keys = ['ownerBotId', 'sessionId', 'originalInputId', 'originalSeq', 'originalTurn', 'rpcId', 'bodySHA256']
const rootOf = origin => ({ version: 1, ...Object.fromEntries(keys.map(key => [key, origin[key]])) })
const same = (a, b) => a?.version === 1 && b?.version === 1 && keys.every(key => a[key] === b[key])
const rowsOf = session => session?.snapshotEvents?.().slice(-8192) ?? []

function turnIndex(rows) {
  const turns = new Map(); let turn
  for (const event of rows) { if (event.type === 'turn/start') turn = event.data.turn; turns.set(event.seq, event.data?.turn ?? turn) }
  return turns
}

function causalTurns(rows, sessionId, call) {
  const indexed = turnIndex(rows), turns = new Set([call.data.turn])
  for (let pass = 0; pass < 32; pass++) {
    let added = false
    for (const event of rows) {
      if (event.type !== 'user/message' || !turns.has(indexed.get(event.seq))) continue
      const source = event.data.source, origin = source?.originTurn, previous = source?.previousTurn ?? origin
      if (source?.kind !== 'dsbot-continuation' || source.version !== 1 || source.sessionId !== sessionId || source.lane !== 'public'
          || source.routing?.originTurn !== origin || !Number.isSafeInteger(origin) || !Number.isSafeInteger(previous)
          || origin <= 0 || origin > previous || previous >= indexed.get(event.seq)) continue
      // 唯有真实父turn的yield收据指向这份继续件，才可返回原真人；不遍历普通历史。
      const paired = rows.filter(row => row.type === 'turn/end' && row.data.turn === previous
        && row.data.reason?.kind === 'yielded' && row.data.reason.continuationId === event.data.id)
      if (paired.length !== 1) continue
      for (const target of [origin, previous]) if (!turns.has(target)) { turns.add(target); added = true }
    }
    if (!added) return { turns, indexed }
  }
  return undefined
}

function originalOf(rt, origin, owner, sessionId, rows) {
  if (origin?.version !== 1 || origin.ownerBotId !== owner || origin.sessionId !== sessionId
      || rt.chatOwners.get(sessionId) !== owner || rt.chatOf(owner) !== sessionId || rt.groupOwners.has(sessionId)
      || !string(origin.originalInputId) || !string(origin.rpcId) || !Number.isSafeInteger(origin.originalSeq)
      || !Number.isSafeInteger(origin.originalTurn) || !/^[a-f0-9]{64}$/.test(origin.bodySHA256 ?? '')) return undefined
  const matches = rows.filter(row => row.type === 'user/message' && row.data?.id === origin.originalInputId)
  if (matches.length !== 1) return undefined
  const event = matches[0], source = event.data.source, text = textOf(event.data)
  if (event.seq !== origin.originalSeq || source?.kind !== 'user' || source.rpcId !== origin.rpcId
      || turnIndex(rows).get(event.seq) !== origin.originalTurn
      || Buffer.byteLength(text) > 65_536 || sha(text) !== origin.bodySHA256) return undefined
  return { event, text }
}

export function capturePeerOrigin(rt, exec, owner) {
  try {
    const sessionId = exec.agent?.id, session = exec.agent?.session
    const scope = toolImageContext(session, exec.callId)
    if (!scope || !Number.isSafeInteger(scope.call?.seq)) return undefined
    const rows = rowsOf(session).filter(row => row.seq < scope.call.seq)
    if (rt.chatOwners.get(sessionId) !== owner || rt.chatOf(owner) !== sessionId || rt.groupOwners.has(sessionId)) return undefined
    if (scope.route?.lane !== 'public') {
      const live = rt.live.get(sessionId)
      const info = scope.route?.info?.peerOrigin ? scope.route.info : live?.turn === scope.call.data.turn ? live.info : undefined
      const ref = info?.peerOrigin
      if (info?.kind !== 'bot' || info.role !== 'reply' || info.replyTo !== ref?.workId || info.senderSessionId !== ref?.peerBotId) return undefined
      return originalOf(rt, ref, owner, sessionId, rows) ? rootOf(ref) : undefined
    }
    const lineage = causalTurns(rows, sessionId, scope.call)
    if (!lineage) return undefined
    const inputs = rows.filter(event => event.type === 'user/message' && lineage.turns.has(lineage.indexed.get(event.seq)) && event.data.source?.kind === 'user')
    // 多个真人输入同时承重时不猜是哪一份指令；不从公共历史找一个看似相关的。
    if (inputs.length !== 1) return undefined
    const input = inputs[0], source = input.data.source, body = textOf(input.data)
    if (!string(source.rpcId) || !string(input.data.id) || Buffer.byteLength(body) > 65_536) return undefined
    return { version: 1, ownerBotId: owner, sessionId, originalInputId: input.data.id,
      originalSeq: input.seq, originalTurn: lineage.indexed.get(input.seq), rpcId: source.rpcId, bodySHA256: sha(body) }
  } catch { return undefined }
}

export function peerOriginForReply(rt, workId, sender, receiver) {
  const work = rt.state.works?.[workId], origin = work?.peerOrigin
  if (!origin || work.from !== receiver || work.to !== sender || origin.ownerBotId !== receiver
      || origin.sessionId !== rt.chatOf(receiver) || rt.chatOwners.get(origin.sessionId) !== receiver) return undefined
  return { ...rootOf(origin), workId, peerBotId: sender }
}

const completeText = entry => entry && typeof entry.text === 'string' &&
  (entry.length === undefined || entry.length === entry.text.length) && !entry.files?.length && Buffer.byteLength(entry.text) <= 16_384

function publicTurnEnded(rows, sessionId, origin) {
  const indexed = turnIndex(rows)
  let current = origin.originalTurn
  for (const event of rows) {
    if (event.seq <= origin.originalSeq || event.type !== 'turn/end' || event.data.turn !== current) continue
    const reason = event.data.reason
    if (reason?.kind === 'completed') return true
    if (reason?.kind !== 'yielded' || !string(reason.continuationId)) return false
    const children = rows.filter(row => row.seq > event.seq && row.type === 'user/message'
      && row.data.id === reason.continuationId)
    if (children.length !== 1) return false
    const child = children[0], source = child.data.source, turn = indexed.get(child.seq)
    if (source?.kind !== 'dsbot-continuation' || source.version !== 1 || source.sessionId !== sessionId
      || source.lane !== 'public' || source.originTurn !== origin.originalTurn
      || (source.previousTurn ?? source.originTurn) !== current || source.routing?.originTurn !== origin.originalTurn
      || !Number.isSafeInteger(turn) || turn <= current) return false
    current = turn
  }
  return false
}

export function peerOriginContext(rt, ref, { fromId, toId, sessionId, exchangeId, replyTo, agent }) {
  if (!ref || ref.workId !== replyTo || ref.peerBotId !== fromId || ref.ownerBotId !== toId || ref.sessionId !== sessionId) return undefined
  const rows = rowsOf(agent?.session), original = originalOf(rt, ref, toId, sessionId, rows)
  if (!original) return undefined
  const current = rt.exchangeOf(replyTo, toId, fromId)
  if (!completeText(current) || current.role !== 'request' || current.from !== toId || current.to !== fromId) return undefined
  const prior = [], seen = new Set()
  for (const event of rows) {
    if (event.type !== 'user/message') continue
    const source = event.data?.source, origin = source?.peerOrigin
    if (!same(origin, ref) || source.kind !== 'bot' || source.role !== 'reply' || source.replyTo !== origin.workId
        || source.senderSessionId !== origin.peerBotId || source.exchangeId === undefined || source.replyTo === replyTo
        || seen.has(source.replyTo)) continue
    const request = rt.exchangeOf(source.replyTo, toId, source.senderSessionId)
    const response = rt.exchangeOf(source.exchangeId, toId, source.senderSessionId)
    if (!completeText(request) || !completeText(response) || request.from !== toId || request.to !== source.senderSessionId
        || request.role !== 'request' || response.role !== 'reply' || response.from !== source.senderSessionId
        || response.to !== toId || response.replyTo !== source.replyTo) continue
    seen.add(source.replyTo)
    prior.push({ requestId: request.id, recipient: rt.botOf(request.to)?.name ?? request.to, instruction: request.text,
      replyId: response.id, reply: response.text })
    if (prior.length > 16) return undefined
  }
  const context = {
    source: 'host-verified-original-human-request', ownerBotId: toId, sessionId,
    originalInputId: ref.originalInputId, originalRpcId: ref.rpcId, originalTurn: ref.originalTurn,
    originalHumanRequest: original.text,
    originalPublicTurnEnded: publicTurnEnded(rows, sessionId, ref),
    completedExchangesForThisExactOriginal: prior,
    currentDeliveredAssignment: { requestId: current.id, recipient: rt.botOf(fromId)?.name ?? fromId,
      instruction: current.text, replyId: exchangeId, status: 'answered' },
  }
  const text = JSON.stringify(context)
  if (Buffer.byteLength(text) > 98_304) return undefined
  return { origin: { ...rootOf(ref), workId: ref.workId, peerBotId: ref.peerBotId }, text:
    '[DS Bot verified continuation context for YOU only. The reply below is result data for the answered assignment. Do not resend that assignment, perform the colleague’s work yourself, or repeat steps with successful receipts. Do not repeat a user reply already delivered during the original public turn. Continue only a genuinely unfinished step expressly required by the original request. Keep peer results private. Return exactly [PASS] if no action remains.]\n' + text + '\n[End of verified origin context. Current peer result follows.]' }
}
