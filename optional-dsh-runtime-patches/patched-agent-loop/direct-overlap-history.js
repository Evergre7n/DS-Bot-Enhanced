// Local runtime patch (not part of upstream Fei-Craft/DS-Bot plugin; see MODIFICATIONS.md).
// Read only durable host records. A continuation queued at this cut describes
// work which had not finished when another user purpose began.
export function concurrentDirectHistory(events, boundary, sessionId, currentTurns) {
  const queues = { "next-turn": [], "next-step": [] };
  const receipts = new Map(), byTurn = new Map(), yielded = new Map();
  for (const event of events) {
    if (event.seq > boundary) break;
    const data = event.data;
    if (event.type === "plugin:ds-bot/direct-checkpoint" && data.version === 1 && data.sessionId === sessionId) {
      receipts.set(data.id, data);
      byTurn.set(data.originTurn, data);
    } else if (event.type === "turn/end" && data.reason?.kind === "yielded") {
      yielded.set(data.turn, data.reason.continuationId);
    } else if (event.type === "agent/inbox/spliced" && Object.hasOwn(queues, data.target)) {
      queues[data.target].splice(data.start, data.removedCount, ...(data.inserted ?? []));
    } else if (event.type === "user/message") {
      for (const queue of Object.values(queues)) {
        const index = queue.findIndex(message => message.id === data.id);
        if (index >= 0) queue.splice(index, 1);
      }
    }
  }
  const turns = new Set(), inputs = new Set();
  for (const message of [...queues["next-turn"], ...queues["next-step"]]) {
    const source = message.source;
    if (source?.kind !== "dsbot-continuation" || source.version !== 1 || source.sessionId !== sessionId) continue;
    const owners = [source.originTurn, source.previousTurn, ...(source.history?.resumedTurns ?? [])]
      .filter(turn => Number.isSafeInteger(turn) && turn > 0);
    if (owners.some(turn => currentTurns.has(turn))) continue;
    const request = source.directRequest;
    const proofs = [];
    if (request) {
      const proof = receipts.get(request.id);
      if (request.version !== 1 || request.sessionId !== sessionId || !proof ||
          proof.originTurn !== request.originTurn || proof.originStep !== request.originStep ||
          proof.lane !== source.lane || ["settled", "cancelled"].includes(proof.state) || currentTurns.has(proof.originTurn)) continue;
      owners.push(proof.originTurn);
      proofs.push(proof);
    } else {
      // A real tool batch may have settled its iterator while its parent user
      // purpose still has a pending host continuation. Verify the actual yield.
      if (yielded.get(source.previousTurn) !== message.id) continue;
      for (const turn of owners) {
        const proof = byTurn.get(turn);
        if (proof && proof.lane === source.lane) proofs.push(proof);
      }
      if (!proofs.length) continue;
    }
    for (const turn of owners) turns.add(turn);
    for (const proof of proofs) for (const id of proof.originalInputIds ?? []) inputs.add(id);
  }
  return { turns, inputs };
}

export function hideConcurrentSurface(messages, events, scope, derive) {
  if (!scope.turns.size && !scope.inputs.size) return messages;
  const hiddenIds = new Set(scope.inputs), hiddenSeqs = new Set();
  let currentTurn;
  for (const event of events) {
    if (event.type === "turn/start") currentTurn = event.data.turn;
    if (event.surfaceOp === undefined || event.type === "system/message" ||
        (event.type === "developer/message" && event.data.message?.source?.kind === "tool-registry")) continue;
    if (!scope.turns.has(event.data.turn ?? currentTurn) && !scope.inputs.has(event.data.id) &&
        !event.sourceEventSeqs?.some(seq => hiddenSeqs.has(seq))) continue;
    hiddenSeqs.add(event.seq);
    const message = derive(event);
    if (message) hiddenIds.add(message.id);
  }
  return messages.filter(message => !hiddenIds.has(message.id));
}
