// Local runtime patch (not part of upstream Fei-Craft/DS-Bot plugin; see MODIFICATIONS.md).
// Only a proven, unanswered, text-only human input or setup message is replaced in subsequent
// direct-model requests. Its original user message remains in durable chat.
export class FailedHumanHistory {
  offset = 0;
  failed = new Map();
  active;

  update(session) {
    if (this.offset >= session.seq) return;
    for (const event of session.snapshotEvents(this.offset)) {
      this.offset = event.seq + 1;
      const data = event.data;
      if (event.type === 'turn/start') {
        this.active = { turn: data.turn, inputs: [], output: false };
        continue;
      }
      const active = this.active;
      if (!active) continue;
      if (event.type === 'user/message') {
        const source = data.source;
        const human = source?.kind === 'user' && typeof source.rpcId === 'string';
        const kickoff = source?.kind === 'bot' && source.form === 'relay' &&
          source.role === 'kickoff' && typeof source.exchangeId === 'string' && source.exchangeId.length > 0;
        if ((human || kickoff) && Array.isArray(data.content) && data.content.length &&
            data.content.every(block => block.type === 'text')) {
          active.inputs.push({ id: data.id, seq: event.seq, kickoff });
        }
      }
      if (event.type === 'tool/call' || event.type === 'tool/result' ||
          (event.type === 'assistant/message' && data.message?.content?.some(block =>
            block.type !== 'reasoning' && (block.type !== 'text' || block.text?.trim())))) {
        active.output = true;
      }
      if (event.type !== 'turn/end' || data.turn !== active.turn) continue;
      if (!active.output && (data.reason?.kind === 'error' || data.reason?.kind === 'aborted')) {
        for (const { id, seq, kickoff } of active.inputs) {
          this.failed.set(id, { seq, turn: active.turn, reason: data.reason.kind, kickoff });
        }
      }
      this.active = undefined;
    }
  }

  project(message, currentOrigins) {
    const old = this.failed.get(message.id);
    if (!old || message.role !== 'user' || currentOrigins.has(old.turn)) return message;
    const outcome = old.reason === 'error' ? 'failed' : 'was stopped';
    return { ...message, content: [{ type: 'text', text:
      '[Platform history] Earlier ' + (old.kickoff ? 'bot setup message #' : 'user message #') + old.seq + ' ' + outcome + ' before returning a reply or a tool result. ' +
      'That attempt has ended. To recover its original text if the current user refers to it, use read_own_chat around #' + old.seq + '.' }] };
  }
}
