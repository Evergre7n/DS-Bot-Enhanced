// A card concludes the host turn. The native call that asked it still needs its
// real tool result and a terminal prompt boundary before the answer may follow.
const fields = ['v','hostSessionId','owner','contextKey','nativeSessionId','originTurn','originalId','callId','cardId']
const message = 'This answer could not be bound to the original private Antigravity conversation. The answer is retained. No earlier request was sent again; you can submit a new independent request.'
const currentMode = live => live.engineSession?.configOptions?.find(option => (option.category ?? option.id) === 'mode')?.currentValue
const samePolicy = (a, b) => a?.sandbox === b?.sandbox && a?.approvalPolicy === b?.approvalPolicy
const oldTurn = (live, handoff) => !live.dead && live.agyQuestion === handoff
  && live.inputTurnId === handoff.nativeTurn && live.engineSession === handoff.session
  && live.cliSessionId === handoff.receipt.nativeSessionId && live.handed === handoff.receipt.originalId
const matchingCard = (handoff, card) => handoff && card && handoff.receipt.callId === card.callId
  && handoff.receipt.cardId === card.id
const sameReceipt = (left, right) => left && right && fields.every(field => left[field] === right[field])

export const agyQuestionFailure = message

export function armAgyQuestion(live, options, event, owner, preset, policy) {
  const admitted = options.nativeDelivery?.admittedIds
  const originalId = live.handed
  const original = options.messages?.find(item => item.id === originalId)
  const originTurn = options.nativeDelivery?.turn
  const mode = currentMode(live)
  const slot = live.pending.get(event.dshCallId)
  if (!owner || !policy || !mode || !slot || event.name !== 'ask_user'
      || options.nativeDelivery?.control !== undefined || options.schedulerContext !== undefined
      || options.schedulerAudience !== 'human' || (options.schedulerLane ?? 'public') !== 'public'
      || !Number.isSafeInteger(originTurn) || !Number.isSafeInteger(live.inputTurnId)
      || !live.contextKey || !live.cliSessionId || live.engineSession?.acpSessionId !== live.cliSessionId
      || live.engineSession.activePrompt !== live.inputTurnId || live.promptCompletion?.turnId !== live.inputTurnId
      || admitted?.length !== 1 || admitted[0] !== originalId || original?.role !== 'user'
      || !['user','user-question-reply'].includes(original.source?.kind)
      || live.pending.size !== 1 || live.queue.length || live.engineSession.nativePermissions?.size
      || live.agyQuestion) return
  const receipt = { v: 1, hostSessionId: live.sessionId, owner, contextKey: live.contextKey,
    nativeSessionId: live.cliSessionId, originTurn, originalId, callId: event.dshCallId }
  let receiptResolve
  const handoff = { receipt, nativeTurn: live.inputTurnId, session: live.engineSession,
    slot, preset, policy, mode, terminal: new Promise(resolve => { receiptResolve = resolve }) }
  // Keep the deferred resolver on the in-memory handoff only.
  handoff.finish = value => {
    handoff.outcome = value
    receiptResolve(value)
  }
  live.agyQuestion = handoff
}

export function bindAgyCard(live, owner, card) {
  const handoff = live.agyQuestion
  if (!handoff || !oldTurn(live, handoff) || owner !== handoff.receipt.owner
      || live.pending.get(card.callId) !== handoff.slot || card.callId !== handoff.receipt.callId
      || handoff.receipt.cardId !== undefined || typeof card.id !== 'string') return
  handoff.receipt.cardId = card.id
  return { ...handoff.receipt }
}

export function rejectAgyCard(live, card) {
  const handoff = live.agyQuestion
  if (matchingCard(handoff, card) && !handoff.committed) {
    handoff.finish({ kind: 'card-save-failed' })
    live.agyQuestion = undefined
  }
}

export function rejectsPostCardCall(live) {
  const handoff = live.agyQuestion
  return handoff?.committed === true && oldTurn(live, handoff)
}

async function terminalEvent(live, handoff, signal) {
  while (oldTurn(live, handoff)) {
    const event = await live.next(signal)
    if (event.turnId !== handoff.nativeTurn) {
      if (['done','permission','call','error'].includes(event.type)) {
        live.events.unshift(event)
        return { kind: 'unowned-event' }
      }
      continue
    }
    if (event.type === 'permission') {
      // This invocation has handed off. Preserve all other turns' approvals.
      event.reply(null)
      return { kind: 'late-action' }
    }
    if (event.type === 'done') return { kind: 'terminal', reason: event.reason }
    if (event.type === 'error') return { kind: 'native-error' }
  }
  return { kind: 'stale' }
}

async function settle(live, handoff, report, graceMs, cancelMs) {
  const read = async ms => {
    const timeout = AbortSignal.timeout(ms)
    try { return await terminalEvent(live, handoff, timeout) }
    catch (error) { return { kind: timeout.aborted ? 'timeout' : 'native-error' } }
  }
  let result = await read(graceMs)
  let askedCancel = false
  if (['timeout','late-action'].includes(result.kind) && oldTurn(live, handoff)
      && live.engineSession.activePrompt === handoff.nativeTurn && live.engineSession.promptPending) {
    askedCancel = true
    live.engine.cancel(live.engineSession)
    result = await read(cancelMs)
  }
  if (result.kind === 'terminal') await live.promptCompletion?.finished
  const verified = result.kind === 'terminal'
    && (result.reason === 'end_turn' || askedCancel && result.reason === 'cancelled')
    && oldTurn(live, handoff) && !live.engineSession.promptPending && !live.pending.size
    && !live.queue.length && !live.engineSession.nativePermissions?.size
  if (verified) live.state = 'idle'
  const observed = { ...result, askedCancel, verified }
  report({ ...handoff.receipt, ...observed })
  handoff.finish(observed)
}

export function commitAgyCard(live, owner, card, result, report, graceMs = 4000, cancelMs = 8000) {
  const handoff = live.agyQuestion
  if (!matchingCard(handoff, card) || handoff.committed || !oldTurn(live, handoff)
      || handoff.receipt.owner !== owner || live.pending.size !== 1
      || live.pending.get(card.callId) !== handoff.slot || live.queue.length
      || live.engineSession.nativePermissions?.size) return
  handoff.committed = true
  live.pending.delete(card.callId)
  handoff.slot.resolve({ text: result, isError: false })
  void settle(live, handoff, report, graceMs, cancelMs).catch(() => {
    const outcome = { kind: 'settlement-failed', verified: false }
    report({ ...handoff.receipt, ...outcome })
    handoff.finish(outcome)
  })
}

function answerMatches(answer, receipt) {
  if (answer.source?.kind !== 'user-question-reply' || answer.source.callId !== receipt.callId
      || answer.source.outcome !== 'answered' || answer.content?.length !== 1
      || answer.content[0]?.type !== 'text') return false
  let value
  try { value = JSON.parse(answer.content[0].text) } catch { return false }
  return value.kind === 'answer_to_pending_question' && value.tool === 'ask_user' && value.callId === receipt.callId
    && value.questions?.length === 1 && value.questions[0]?.id === receipt.cardId
    && value.answers?.length === 1 && value.answers[0]?.id === receipt.cardId
}

export async function claimAgyAnswer(live, options, answer, ownerNow, policyNow, presetNow) {
  const handoff = live?.agyQuestion
  const receipt = answer.source?.nativeAgyQuestion
  const admitted = options.nativeDelivery?.admittedIds
  if (!handoff || !sameReceipt(receipt, handoff.receipt) || !answerMatches(answer, receipt)
      || options.schedulerContext !== undefined || options.nativeDelivery?.control !== undefined
      || options.schedulerAudience !== 'human' || (options.schedulerLane ?? 'public') !== 'public'
      || admitted?.length !== 1 || admitted[0] !== answer.id
      || String(options.sessionId) !== receipt.hostSessionId || options.provider !== live.route
      || options.model !== live.model || ownerNow() !== receipt.owner || handoff.claimed
      || !oldTurn(live, handoff)) return false
  handoff.claimed = answer.id
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(13000)]) : AbortSignal.timeout(13000)
  let result
  let onAbort
  try {
    result = await Promise.race([handoff.terminal, new Promise(resolve => {
      onAbort = () => resolve(undefined)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })])
  } finally { signal.removeEventListener('abort', onAbort) }
  if (!result?.verified || signal.aborted || !oldTurn(live, handoff)) return false
  let policy
  try { policy = await policyNow() } catch { return false }
  return !signal.aborted && ownsAgyAnswer(live, answer.id, ownerNow(), policy, presetNow())
}

export function ownsAgyAnswer(live, answerId, owner, policy, preset) {
  const handoff = live.agyQuestion
  return handoff?.claimed === answerId && handoff.outcome?.verified === true
    && oldTurn(live, handoff) && owner === handoff.receipt.owner && samePolicy(handoff.policy, policy)
    && preset === handoff.preset && currentMode(live) === handoff.mode
    && live.state === 'idle' && !live.pending.size && !live.queue.length
    && !live.events.length && !live.engineSession.nativePermissions?.size
}
