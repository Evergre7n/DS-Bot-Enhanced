// OpenCode 1.18.30 的 directorySnapshot 在 get/messages/MCP/replay 前运行。
// 仅恢复这个已核对源码的只读阶段；未知版本、任何原生通知或归属变化均不重试。
export async function loadOpenCodeSession(peer, params, { agentName, agentVersion, verify, record, timeout = 30_000, now = () => performance.now() }) {
  const started = now(), sessionId = params.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw Object.assign(new Error('The original native identity is missing.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
  const serialized = JSON.stringify(params)
  const originalNotice = peer.notificationHandler, originalRequest = peer.requestHandler
  let observations = 0, attempts = 0
  const notice = function(...args) { observations++; return originalNotice?.apply(this, args) }
  const request = function(...args) { observations++; return originalRequest?.apply(this, args) }
  peer.notificationHandler = notice
  peer.requestHandler = request
  const failure = (error, eligible) => ({ kind: 'failed', attempt: attempts, nativeSessionId: sessionId,
    phase: error?.code === -32603 && error?.data?.service === 'directory' ? 'directory-metadata' : 'native-load',
    errorCode: typeof error?.code === 'number' ? error.code : 'NATIVE_LOAD_FAILED',
    service: ['directory','session','mcp'].includes(error?.data?.service) ? error.data.service : 'unknown',
    retryEligible: eligible, nativeObservations: observations })
  try {
    for (;;) {
      verify()
      const remaining = timeout - (now() - started)
      if (remaining <= 0) throw Object.assign(new Error('Native session metadata recovery exceeded its total deadline; no business input was sent.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
      attempts++
      try {
        const reply = await peer.request('session/load', JSON.parse(serialized), { timeout: remaining })
        if (reply?.sessionId !== undefined && reply.sessionId !== sessionId) throw Object.assign(new Error('Native resume returned another session identity.'), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' })
        verify()
        if (attempts > 1) await record({ kind: 'recovered', attempt: attempts, nativeSessionId: sessionId, phase: 'directory-metadata', nativeObservations: observations })
        return { reply, attempts }
      } catch (error) {
        const eligible = attempts === 1 && agentName === 'OpenCode' && /^(?:1\.18\.|[2-9]\.)/.test(String(agentVersion ?? ''))
          && typeof record === 'function' && error?.code === -32603 && error?.data?.service === 'directory'
          && observations === 0 && timeout - (now() - started) >= 1_000
        if (typeof record === 'function') await record(failure(error, eligible))
        // 落盘期间收到原生进展也不能把 load 当无副作用重试。
        if (!eligible || observations !== 0) {
          const final = Object.assign(new Error(`OpenCode native session load failed on ${attempts} attempt(s) (${error?.code === -32603 && error?.data?.service === 'directory' ? '-32603/directory' : 'native-load'}); no new session or business input was started.`), { code: 'LOCAL_AGENT_RESUME_UNVERIFIED', cause: error })
          final.nativeLoadAttempts = attempts
          throw final
        }
      }
    }
  } finally {
    if (peer.notificationHandler === notice) peer.notificationHandler = originalNotice
    if (peer.requestHandler === request) peer.requestHandler = originalRequest
  }
}
