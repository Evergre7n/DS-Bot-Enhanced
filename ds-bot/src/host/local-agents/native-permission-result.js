import { createHash, randomUUID } from 'node:crypto'

const keyOf = live => live.contextKey ?? live.sessionId
const scalarId = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const routeOf = live => /^local-[a-z0-9-]{1,64}$/.test(live.route ?? '') ? live.route : 'native-agent'
const permissionId = event => createHash('sha256').update(String(event.id ?? '')).digest('hex')

// Only a real prompt starts a new result fold. A resumed drain keeps this object.
export function beginNativePermissionInput(live, originalInputId) {
  live.nativePermissionResult = {
    version: 1, sessionId: live.sessionId, contextKey: keyOf(live),
    inputTurnId: live.inputTurnId ?? `input-${randomUUID()}`,
    originalInputId: originalInputId ?? live.handed,
    deniedCount: 0, denialIds: [], afterDeniedText: false,
    afterDeniedHostSuccess: false, noticePending: false,
  }
  return live.nativePermissionResult
}

export function restoreNativePermissionResult(live, saved) {
  if (saved === undefined) { live.nativePermissionResult = undefined; return }
  if (saved?.version !== 1 || saved.sessionId !== live.sessionId || saved.contextKey !== keyOf(live)
      || live.inputTurnId !== undefined && saved.inputTurnId !== live.inputTurnId
      || !scalarId(saved.originalInputId) || !(scalarId(saved.inputTurnId) || Number.isSafeInteger(saved.inputTurnId))
      || !Number.isSafeInteger(saved.deniedCount) || saved.deniedCount < 0
      || !Array.isArray(saved.denialIds) || saved.denialIds.length > 32
      || !saved.denialIds.every(id => /^[a-f0-9]{64}$/.test(id))
      || !['afterDeniedText', 'afterDeniedHostSuccess', 'noticePending'].every(k => typeof saved[k] === 'boolean')) {
    throw new Error('Native permission result ownership is invalid')
  }
  live.nativePermissionResult = structuredClone(saved)
}

export function snapshotNativePermissionResult(live) {
  return live.nativePermissionResult === undefined ? undefined : structuredClone(live.nativePermissionResult)
}

export function nativePermissionDenial(live, event, preset, source) {
  let state = live.nativePermissionResult
  if (state === undefined) state = beginNativePermissionInput(live, live.handed)
  if (state.contextKey !== keyOf(live) || state.sessionId !== live.sessionId
      || live.inputTurnId !== undefined && state.inputTurnId !== live.inputTurnId
      || !scalarId(state.originalInputId)) throw new Error('Native permission denial has no matching original input')
  const id = permissionId(event)
  if (state.denialIds.includes(id)) return undefined
  state.deniedCount++
  if (state.denialIds.length < 32) state.denialIds.push(id)
  state.afterDeniedText = false
  state.afterDeniedHostSuccess = false
  state.noticePending = true
  return {
    version: 1, source, decision: 'deny', sessionId: live.sessionId,
    contextKey: keyOf(live), nativeSessionId: live.cliSessionId,
    inputTurnId: state.inputTurnId, originalInputId: state.originalInputId,
    permissionIdSHA256: id, route: routeOf(live),
    ...(typeof event.nativeToolCallId === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(event.nativeToolCallId) ? { nativeToolCallId: event.nativeToolCallId } : {}),
    preset: ['read-only', 'workspace-write', 'danger-full-access'].includes(preset) ? preset : 'unknown',
    actionKind: event.changes === true ? 'state-changing' : 'native-action',
    deniedCount: state.deniedCount,
  }
}

export function noteNativePermissionText(live, text) {
  if (live.nativePermissionResult?.deniedCount && text?.trim()) live.nativePermissionResult.afterDeniedText = true
}

export function noteNativePermissionHostResult(live, pending, result, approvalName) {
  const state = live.nativePermissionResult
  if (state?.deniedCount && pending.name !== approvalName && result.isError !== true
      && pending.permissionInputTurnId === state.inputTurnId) state.afterDeniedHostSuccess = true
}

export function takeNativePermissionNotice(live) {
  const state = live.nativePermissionResult
  if (!state?.noticePending) return undefined
  state.noticePending = false
  return `[DS Bot native policy: ${routeOf(live)}] A native action was refused by the current permission policy. It was not approved or retried.\n`
}

export function nativePermissionUnresolved(live) {
  const state = live.nativePermissionResult
  return state?.deniedCount > 0 && !state.afterDeniedText && !state.afterDeniedHostSuccess
}

export function nativePermissionFailureText(live) {
  return `[DS Bot native policy: ${routeOf(live)}] The current native input ended after a permission refusal without a subsequent assistant response or successful allowed host action. Earlier progress text is not completion. The refused action was not approved or retried; inspect this original input before any new attempt.`
}
