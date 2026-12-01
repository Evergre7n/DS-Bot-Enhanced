// Local runtime patch (not part of upstream Fei-Craft/DS-Bot plugin; see MODIFICATIONS.md).
function recordedToolStep(events, response, endSeq) {
  const expected = response?.data?.message?.content?.filter(block => block.type === 'tool-call') ?? [];
  if (!expected.length) return;
  const callIds = new Set(expected.map(block => block.id));
  if (callIds.has(undefined) || callIds.size !== expected.length) return;
  const step = events.filter(event =>
    event.seq > response.seq && event.seq < endSeq &&
    event.data?.turn === response.data.turn && event.data?.step === response.data.step);
  const calls = step.filter(event => event.type === 'tool/call');
  const results = step.filter(event => event.type === 'tool/result');
  if (calls.length !== callIds.size || results.length !== callIds.size) return;
  for (const id of callIds) {
    const call = calls.filter(event => event.data.callId === id);
    const result = results.filter(event => (event.data.message?.toolCallId ?? event.data.callId) === id);
    if (call.length !== 1 || result.length !== 1 || result[0].seq <= call[0].seq) return;
  }
  return { calls, results };
}

const providerTerminalCodes = new Set(['TIMEOUT', 'TRANSPORT']);
export const directProviderTerminal = event => event?.type === 'turn/end' &&
  event.data?.reason?.kind === 'error' && providerTerminalCodes.has(event.data.reason.error?.code);

const equalIds = (one, two) => Array.isArray(one) && Array.isArray(two) &&
  one.length === two.length && one.every(id => typeof id === 'string' && two.includes(id)) &&
  new Set(one).size === one.length;

// A final provider failure in the step after an acknowledged tool batch
// did not lose a running tool or a live request to shutdown.
export function finishedDirectAttempt(events, sessionId, saved) {
  if (events[0]?.seq !== 0 || saved?.version !== 1 || typeof saved.id !== 'string' || saved.sessionId !== sessionId ||
      !['attempting', 'recovered-held'].includes(saved.state) ||
      saved.state === 'recovered-held' && saved.recoveryControlId !== `dsbot-crash:${saved.id}` ||
      saved.submission !== 'attempted-unknown' || saved.tools !== 'not-started' || saved.effectReview !== undefined ||
      !Number.isSafeInteger(saved.originStep) || saved.originStep < 2 ||
      !Number.isSafeInteger(saved.originTurn) || saved.originalInputIds?.length !== 1 ||
      saved.originalRpcIds?.length !== 1) return;
  const { originTurn: turn, originStep: step } = saved;
  const snapshot = events.filter(event => event.type === 'plugin:ds-bot/direct-checkpoint' &&
    event.data?.version === 1 && event.data.sessionId === sessionId && event.data.id === saved.id);
  const attempts = snapshot.filter(event => event.data.state === 'attempting');
  const [attempt] = attempts;
  if (attempts.length !== 1 || snapshot.some(event => !['attempting', 'recovered-held'].includes(event.data.state)) ||
      attempt.data.originTurn !== turn || attempt.data.originStep !== step ||
      attempt.data.tools !== 'not-started' || attempt.data.submission !== 'attempted-unknown' ||
      !equalIds(attempt.data.originalInputIds, saved.originalInputIds) ||
      !equalIds(attempt.data.originalRpcIds, saved.originalRpcIds)) return;
  const start = events.findLast(event => event.seq < attempt.seq && event.type === 'turn/start');
  if (start?.data.turn !== turn) return;
  const input = events.filter(event => event.seq > start.seq && event.seq < attempt.seq &&
    event.type === 'user/message' && event.data?.id === saved.originalInputIds[0] &&
    event.data.source?.kind === 'user' && event.data.source.rpcId === saved.originalRpcIds[0]);
  if (input.length !== 1) return;
  const terminal = events.find(event => event.seq > attempt.seq && event.type === 'turn/end' && event.data.turn === turn);
  if (!directProviderTerminal(terminal)) return;
  const pendingStep = events.filter(event => event.seq > input[0].seq && event.seq < terminal.seq &&
    event.data?.turn === turn && event.data.step === step);
  const opened = pendingStep.filter(event => event.type === 'step/start');
  const closed = pendingStep.filter(event => event.type === 'step/end');
  const providerAttempts = pendingStep.filter(event => event.type === 'assistant/attempt');
  const providerStream = providerAttempts[0]?.data?.stream;
  const finalProviderReason = Array.isArray(providerStream) && providerStream.at(-1)?.chunk?.reason;
  const providerFailed = providerAttempts.length === 1 && finalProviderReason?.kind === 'error' &&
    finalProviderReason.failure?.code === terminal.data.reason.error.code;
  if (opened.length !== 1 || closed.length !== 1 || !providerFailed ||
      !(opened[0].seq < attempt.seq && attempt.seq < providerAttempts[0].seq && providerAttempts[0].seq < closed[0].seq) ||
      pendingStep.some(event => ['assistant/message', 'tool/call', 'tool/result'].includes(event.type)) ||
      events.some(event => event.seq > terminal.seq && event.type === 'user/message' &&
        event.data.source?.kind === 'dsbot-continuation' && event.data.source.directRequest?.id === saved.id)) return;
  const prior = events.filter(event => event.seq > input[0].seq && event.seq < opened[0].seq &&
    event.type === 'plugin:ds-bot/direct-checkpoint' && event.data?.version === 1 &&
    event.data.sessionId === sessionId && event.data.originTurn === turn && event.data.originStep === step - 1 &&
    event.data.state === 'settled' && event.data.submission === 'assistant-committed' && event.data.tools === 'settled' &&
    equalIds(event.data.originalInputIds, saved.originalInputIds) && equalIds(event.data.originalRpcIds, saved.originalRpcIds));
  if (prior.length !== 1) return;
  const response = events.findLast(event => event.seq > input[0].seq && event.seq < prior[0].seq &&
    event.type === 'assistant/message' && event.data.turn === turn && event.data.step === step - 1);
  const proof = recordedToolStep(events, response, prior[0].seq);
  if (!proof || proof.results.some(result => result.data.message?.isError !== false || result.data.error !== undefined)) return;
  return { turn, step, attemptSeq: attempt.seq, turnEndSeq: terminal.seq, code: terminal.data.reason.error.code,
    priorToolResultSeqs: proof.results.map(result => result.seq) };
}

// A completed tool step may outlive the runtime request parked by shutdown.
// Resume from its durable results. The original provider request is never replayed.
export function completedDirectStep(events, sessionId, saved, control) {
  const source = control?.source;
  const request = source?.directRequest;
  if (events[0]?.seq !== 0 || saved.state !== 'settled' ||
      saved.submission !== 'assistant-committed' || saved.tools !== 'settled' ||
      source?.kind !== 'dsbot-continuation' || source.version !== 1 ||
      source.sessionId !== sessionId || request?.version !== 1 ||
      request.sessionId !== sessionId || request.id !== saved.id ||
      request.originTurn !== saved.originTurn || request.originStep !== saved.originStep ||
      source.lane !== saved.lane || !Number.isSafeInteger(source.previousTurn) ||
      !Number.isSafeInteger(source.history?.prefixEndSeq)) return;
  const checkpoint = events.findLastIndex(event =>
    event.type === 'plugin:ds-bot/direct-checkpoint' &&
    event.data?.sessionId === sessionId && event.data.id === saved.id);
  if (checkpoint < 0 || events[checkpoint].data.state !== 'settled') return;
  const ownTurns = new Set([saved.originTurn, source.previousTurn]);
  let current;
  for (const event of events.slice(0, checkpoint)) {
    if (event.type === 'turn/start') current = event.data.turn;
    if (event.type === 'user/message' &&
        event.data.source?.sessionId === sessionId &&
        event.data.source.directRequest?.id === saved.id) ownTurns.add(current);
    if (event.type === 'turn/end') current = undefined;
  }
  const response = events.slice(0, checkpoint).findLast(event =>
    event.type === 'assistant/message' && ownTurns.has(event.data.turn) &&
    event.seq >= saved.prefixEndSeq);
  const proof = recordedToolStep(events, response, events[checkpoint].seq);
  if (!proof) return;
  const { calls, results } = proof;
  const unverifiedEffects = [];
  for (const result of results) {
    const id = result.data.message?.toolCallId ?? result.data.callId;
    const call = calls.find(event => event.data.callId === id);
    const error = result.data.error;
    const fact = result.data.meta?.dsbotEffectRecovery;
    // Older connectors could return arbitrary meta. Proof requires both the
    // pipeline result and its matching Direct host checkpoint.
    const confirmed = saved.effectEvidenceVersion === 1 &&
      events[checkpoint].data.effectEvidenceVersion === 1 && fact?.version === 1 &&
      (fact.kind === 'not-dispatched' || fact.kind === 'read-only');
    // A cancellation, transport exception or other error after an invocation
    // can be recorded successfully even when its external action already ran.
    if (!confirmed && (result.data.message?.isError !== false || error !== undefined)) {
      unverifiedEffects.push({ callId: id, callSeq: call.seq, resultSeq: result.seq,
        ...(typeof error?.code === 'string' ? { code: error.code } : {}) });
    }
  }
  let ended;
  for (const event of events.slice(checkpoint + 1)) {
    if (event.type === 'user/message' &&
        (event.data.id === control.id || event.data.source?.previousTurn === source.previousTurn)) return;
    if (event.type === 'turn/end' && ownTurns.has(event.data.turn)) {
      const reason = event.data.reason;
      if (reason?.kind === 'blocked' ||
          reason?.kind === 'aborted' && ['user', 'parent'].includes(reason.reason?.kind)) return;
      if (event.data.turn === source.previousTurn) ended = reason;
    }
  }
  if (ended?.kind === 'completed') return { state: 'completed', response, calls, results };
  if (ended?.kind !== 'interrupted' &&
      !(ended?.kind === 'aborted' && ended.reason?.kind === 'disposed')) return;
  if (unverifiedEffects.length > 0) return { state: 'review', response, calls, results, unverifiedEffects };
  return { state: 'continue', response, calls, results };
}
