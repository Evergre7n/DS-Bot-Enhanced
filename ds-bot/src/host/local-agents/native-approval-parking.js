import { randomUUID } from 'node:crypto'

export const PARKED_APPROVAL_RESULT = 'dsbot-native-approval-pending-v1'
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

// 只管理真实申请的登记与送达，决策仍来自原 approval.request。
export class NativeApprovalParking {
  constructor(owner, { persist, dispatch, onSettled }) {
    this.owner = Object.freeze({ ...owner })
    this.persist = persist
    this.dispatch = dispatch
    this.onSettled = onSettled
    this.controller = new AbortController()
    this.ready = deferred()
    this.opened = deferred()
    this.snapshot = { version: 1, ...owner, registrationId: randomUUID(), status: 'opening', at: Date.now() }
    this.acknowledged = false
    this.replyStarted = false
    this.interrupted = false
  }

  acknowledgement() {
    return { type: PARKED_APPROVAL_RESULT, registrationId: this.snapshot.registrationId,
      sessionId: this.owner.sessionId, contextKey: this.owner.contextKey,
      originalInputId: this.owner.originalInputId, callId: this.owner.callId,
      approvalId: this.snapshot.approvalId, status: 'pending', decisionApplied: false }
  }

  matches(result) {
    let value
    try { value = JSON.parse(result.text) } catch { return false }
    return result.isError !== true && value.type === PARKED_APPROVAL_RESULT
      && value.registrationId === this.snapshot.registrationId && value.callId === this.owner.callId
      && value.sessionId === this.owner.sessionId && value.contextKey === this.owner.contextKey
      && value.originalInputId === this.owner.originalInputId && value.approvalId === this.snapshot.approvalId
      && value.status === 'pending' && value.decisionApplied === false
  }

  async save(status, extra = {}) {
    this.snapshot = { ...this.snapshot, ...extra, status, at: Date.now() }
    await this.persist(structuredClone(this.snapshot))
  }

  async start(request, observe, nativeSignal) {
    if (this.started) return this.acknowledgement()
    this.started = true
    try { await this.save('opening') }
    catch (error) {
      this.interrupted = true
      this.finished = true
      this.failure = error
      await this.dispatch({text:'Native approval registration could not be persisted.',isError:true,nativeApprovalCancellation:true}).catch(() => {})
      this.onSettled?.(this)
      throw error
    }
    const detach = observe((kind, card) => {
      if (kind !== 'open' || card.sessionId !== this.owner.sessionId
          || card.callId !== this.owner.callId || card.tool !== 'approve_agent_action') return
      this.opened.resolve(card.id)
    })
    const signal = nativeSignal ? AbortSignal.any([this.controller.signal, nativeSignal]) : this.controller.signal
    const abort = () => { this.interrupted = true }
    signal.addEventListener('abort', abort, { once: true })
    let decision
    try { decision = Promise.resolve(request(signal)) }
    catch (error) { decision = Promise.reject(error) }
    this.settled = decision.then(
      outcome => this.finish(outcome),
      error => this.finish('request-error', error),
    ).finally(() => { detach(); signal.removeEventListener('abort', abort) })
    // 登记失败不可伪造“已开卡”；已有真实卡和请求依然由同一生命周期收尾。
    const early = decision.then(() => { throw new Error('Native approval finished before an observable card was registered') })
    try {
      const approvalId = await Promise.race([this.opened.promise, early])
      await this.save('pending', { approvalId })
      this.ready.resolve()
      return this.acknowledgement()
    } catch (error) {
      this.interrupted = true
      this.controller.abort(error)
      this.ready.resolve()
      await this.settled.catch(() => {})
      throw error
    }
  }

  async finish(outcome, error) {
    await this.ready.promise
    if (this.replyStarted) return
    this.replyStarted = true
    const cancelled = this.interrupted || this.controller.signal.aborted
      || !['allowed-once', 'rejected'].includes(outcome)
    const decision = !cancelled && outcome === 'allowed-once' ? 'allow' : 'deny'
    try {
      await this.save(cancelled ? 'interrupted' : 'decided', {
        ...(cancelled ? {} : { decision }),
        ...(error ? { errorCategory: String(error.code ?? error.name ?? 'approval-error').slice(0, 80) } : {}),
      })
      // 停止可与持久化交错；最后一刻再次检查，不能把迟到的 allow 发出。
      const stopped = cancelled || this.interrupted || this.controller.signal.aborted
      await this.dispatch({ text: JSON.stringify({ decision: stopped ? 'deny' : decision }),
        isError: stopped, nativeApprovalCancellation: stopped })
      if (!stopped) await this.save('replied', { decision })
    } catch (fault) {
      this.failure = fault
      // 持久化失败不准发 allow；只发送取消，且 dispatch 的原生一次性围栏仍然生效。
      await this.dispatch({ text: 'Native approval receipt unavailable; original retained for review.',
        isError: true, nativeApprovalCancellation: true }).catch(() => {})
      throw fault
    } finally { this.finished = true; this.onSettled?.(this) }
  }

  interrupt(reason) {
    this.interrupted = true
    if (!this.controller.signal.aborted) this.controller.abort(new Error(String(reason)))
    return this.settled ?? Promise.resolve()
  }
}
