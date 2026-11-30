// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Informational receipt review only. Never completes, cancels or retries native work.
const WAIT_MS = 300_000
const bounded = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/u.test(value)
export function createNativeTerminalReview({ route, nativeSessionId, owner, isBusy, emit, now = Date.now, schedule = fn => setInterval(fn, 1000), unschedule = clearInterval }) {
  if (route !== 'local-opencode' || !bounded(nativeSessionId) || owner?.version !== 1
      || !['sessionId','contextKey','originalInputId','inputTurnId'].every(key => bounded(owner[key]))) return undefined
  const identity = Object.freeze({ version: 1, route, nativeSessionId, ...Object.fromEntries(['sessionId','contextKey','originalInputId','inputTurnId'].map(key => [key, owner[key]])) })
  let lastActivityAt = now(), seenText = false, waiting = false, recorded = false, closed = false, sequence = 0, noticeShown = false
  const publish = (state, showNotice = false) => {
    const terminal = ['confirmed','protocol-error','interrupted','transport-unconfirmed'].includes(state)
    if (sequence >= (terminal ? 64 : 63)) return
    emit({ ...identity, state, sequence: ++sequence, showNotice, observedAt: now(), lastActivityAt, quietMs: WAIT_MS,
      protocolTerminalObserved: state === 'confirmed' || state === 'protocol-error', doNotReplay: true })
  }
  const progress = () => {
    if (closed) return
    lastActivityAt = now()
    if (waiting) { waiting = false; publish('active') }
  }
  const poll = () => {
    if (closed || !seenText || waiting || now() - lastActivityAt < WAIT_MS) return
    let blocked = true
    try { blocked = isBusy?.() !== false } catch { /* uncertain blockers stay protected */ }
    if (blocked) return
    waiting = true; recorded = true
    publish('waiting', !noticeShown); noticeShown = true
  }
  const timer = schedule(poll); timer?.unref?.()
  return {
    observe(update) { if (closed) return; if (update.kind === 'agent_message_chunk' && update.hasText === true) seenText = true; progress() },
    progress, poll,
    finish(state) {
      if (closed) return
      closed = true; unschedule(timer)
      if (recorded) publish(['confirmed','protocol-error','interrupted','transport-unconfirmed'].includes(state) ? state : 'transport-unconfirmed')
    },
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, realpathSync, readSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { customRoute } from './engines.js'
import { minimaxProjectRoot } from './native-project-registration.js'

const release = 'f497f02bac0f8fc8ad3791d59e8827208684ab466bec94cd7702594d19f5735a'
const sha = value => createHash('sha256').update(value).digest('hex')
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const id = value => token(value) || Number.isSafeInteger(value) && value >= 0
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && isAbsolute(a) && isAbsolute(b)
  && (process.platform === 'win32' ? normalize(a).toLowerCase() === normalize(b).toLowerCase() : normalize(a) === normalize(b))
const read = path => JSON.parse(readBounded(path,128*1024))

// No UI, settings field, model, env var or provider result can populate this registry.
// The paired host installer activates one explicit provider-owned QA surface.
const grants = new WeakMap()
const pendingRevocations = new WeakMap()

function profileDirectoryIdentity(profile) {
  if (!exactPath(profile, profile)) return undefined
  const stat = statSync(profile, { bigint:true })
  if (!stat.isDirectory() || stat.ino === 0n) return undefined
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function liveRegistration(runtime, grant) {
  try {
    const entries = runtime.state?.localAgents?.custom?.filter(entry => customRoute(entry.id) === grant.route)
    return entries?.length === 1
      && pendingRevocations.get(runtime)?.get(grant.route) !== grant.profileGrantSHA256
      && runtime.state.localAgents.miniMaxReadbackRevocations?.[grant.profileGrantSHA256] !== grant.route
      && minimaxProjectRoot({ ...entries[0], nativeMiniMax:true }, grant.root) !== undefined
      && exactRegisteredProfile(grant, grant.root)
  } catch { return false }
}

export async function revokeMiniMaxQuestionReadback(runtime, route) {
  const registered = grants.get(runtime)?.get(route)
  let pending = pendingRevocations.get(runtime)
  if (registered) {
    if (!pending) pendingRevocations.set(runtime, pending = new Map())
    pending.set(route, registered.grant.profileGrantSHA256)
    registered.revoke()
  }
  const pin = pending?.get(route)
  if (!pin) return Object.values(runtime.state.localAgents?.miniMaxReadbackRevocations ?? {}).includes(route)

  // An acknowledged revocation must survive both retries and the next load.
  // Keep the old route available for an explicit retry until this commits.
  const revoked = runtime.state.localAgents.miniMaxReadbackRevocations ??= {}
  revoked[pin] = route
  await runtime.save({ required:true })
  if (runtime.state.localAgents?.miniMaxReadbackRevocations?.[pin] !== route) {
    throw new Error('The local agent readback revocation could not be confirmed.')
  }
  pending.delete(route)
  return true
}
const ordinaryRegistrationAuthority=Symbol('dedicated private installation')
function registerMiniMaxQuestionReadback(runtime, value, authority) {
  const scope=authority===ordinaryRegistrationAuthority ? 'owned-private' : 'isolated-qa'
  if (value?.version !== 1 || value.scope !== scope || value.packageSHA256 !== release
      || !hex(value.profileGrantSHA256) || !hex(value.harnessesSHA256) || !token(value.route) || !token(value.botId)
      || !isAbsolute(value.root ?? '') || !isAbsolute(value.profile ?? '')
      || typeof value.readCompletion !== 'function' || typeof value.current !== 'function'
      || typeof value.confirmClientReceipt !== 'function') {
    throw new TypeError('Invalid managed MiniMax QA readback')
  }
  const root = realpathSync.native(value.root)
  const profile = realpathSync.native(value.profile)
  const profileIdentity = profileDirectoryIdentity(profile)
  if (!profileIdentity) throw new Error('The managed MiniMax QA profile has no verified directory identity')
  const controller = new AbortController()
  const grant = Object.freeze({ ...value, root, profile, profileIdentity, revocationSignal:controller.signal })
  let profiles = grants.get(runtime)
  if (!profiles) grants.set(runtime,profiles = new Map())
  if (profiles.has(grant.route)) throw new Error('The managed MiniMax QA route already has a reader')
  const registered = {
    grant,
    revoke() {
      if (profiles.get(grant.route) !== registered) return
      profiles.delete(grant.route)
      controller.abort()
    },
  }
  profiles.set(grant.route,registered)
  return registered.revoke
}

export function miniMaxReadbackFor(runtime, route) {
  return () => {
    const registered = grants.get(runtime)?.get(route)
    if (!registered) return undefined
    if (liveRegistration(runtime, registered.grant)) return registered.grant
    registered.revoke()
    return undefined
  }
}

export function miniMaxFormFingerprint(params) {
  function sorted(value) {
    if (Array.isArray(value)) return value.map(sorted)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])]))
  }
  return sha(JSON.stringify(sorted(params)))
}

export function rememberMiniMaxOrdinaryText(trace, messageId, text) {
  if (!trace || trace.overflow || typeof text !== 'string' || text.length === 0) return
  const adjacent = messageId === trace.lastOrdinaryId
  trace.lastOrdinaryId = token(messageId) ? messageId : undefined
  if (!token(messageId)) return
  const previous = trace.messages.get(messageId)
  const ambiguous = previous?.ambiguous || !!previous && !adjacent
  const result = (previous?.text ?? '') + text
  trace.bytes += Buffer.byteLength(text)
  if (trace.bytes > 256 * 1024 || !trace.messages.has(messageId) && trace.messages.size >= 128) {
    trace.overflow = true
    trace.messages.clear()
    return
  }
  trace.messages.set(messageId, { text:result, ambiguous })
}

function exactRegisteredProfile(grant, root) {
  if (!samePath(root,grant.root)) return false
  const configPath = join(grant.root,'config','harnesses.json')
  if (!samePath(realpathSync.native(configPath),configPath)) return false
  const bytes = readBounded(configPath,128*1024)
  if (sha(bytes) !== grant.harnessesSHA256) return false
  const config = JSON.parse(bytes)
  const profile = config.version === 1 && config.instances?.minimaxCode?.environment?.MINIMAX_DATA_DIR
  return samePath(profile,grant.profile) && profileDirectoryIdentity(profile) === grant.profileIdentity
}

export function captureMiniMaxQuestionLaunch(findGrant, root) {
  try {
    const grant = findGrant?.()
    return grant && exactRegisteredProfile(grant,root) ? grant : undefined
  } catch { return undefined }
}

function exactInstalledScope(grant, request) {
  if (!exactRegisteredProfile(grant,request.root) || request.owner.botId !== grant.botId) return false
  // The original scoped launcher wrote this receipt, before the business prompt was allowed.
  const receiptPath = join(grant.root,'gate-state','minimaxCode','session-bindings',sha(request.nativeSID)+'.json')
  if (!samePath(realpathSync.native(receiptPath),receiptPath)) return false
  const receipt = read(receiptPath)
  return receipt.sessionId === request.nativeSID && receipt.scope?.owner === grant.botId
    && receipt.scope.hostSessionId === request.owner.hostPart && receipt.scope.contextKey === request.contextKey
    && samePath(receipt.scope.dir,request.directory) && ['bound','outside'].includes(receipt.scope.kind)
}

export async function confirmManagedMiniMaxQuestion(findGrant, request) {
  const { owner, trace, result, answer, peerEpoch, nativeSID, current } = request
  const grant = typeof findGrant === 'function' ? findGrant() : undefined
  const note = (stage) => { grant?.observe?.(stage); return false }
  if (typeof findGrant !== 'function' || typeof current !== 'function' || !current()
      || !owner || !token(owner.originalId) || !token(owner.hostPart) || !token(owner.botId)
      || request.agentName !== 'minimax-code' || request.version !== '0.7.8'
      || !token(peerEpoch) || !/^mvs_[a-f0-9]{20,64}$/.test(nativeSID)
      || !trace || trace.overflow || trace.acceptedForms !== 1 || !id(trace.promptRPC) || !id(answer?.rpcId)
      || !answer?.written || !hex(answer.formFingerprint) || !hex(answer.optionSHA256)
      || result?.stopReason !== 'end_turn') return note('prompt-or-form-not-confirmed')
  const native = result._meta?.['minimax-code/turn']
  if (!token(native?.turnId) || native.runId !== 'acp_'+native.turnId
      || !Array.isArray(native.continuationTurnIds) || native.continuationTurnIds.length < 1
      || native.continuationTurnIds.length > 32
      || !native.continuationTurnIds.every(token)
      || native.continuationTurnIds.includes(native.turnId)
      || new Set(native.continuationTurnIds).size !== native.continuationTurnIds.length) return note('native-terminal-metadata-unavailable')
  const ordinaryFrames = Object.freeze([...trace.messages]
    .filter(([,v])=>!v.ambiguous && v.text.trim() !== '')
    .map(([messageId,v])=>Object.freeze({nativeMessageIdSHA256:sha(messageId),textSHA256:sha(v.text)})))
  if (!ordinaryFrames.length) return note('native-ordinary-message-evidence-unavailable')
  if (!grant || grant !== trace.grant || grant.packageSHA256 !== release) return note('launch-grant-no-longer-current')
  const claim = Object.freeze({
    version:1,requestNonce:randomUUID(),peerEpoch,nativeSID,hostPart:owner.hostPart,originalId:owner.originalId,
    contextKey:request.contextKey,profileGrantSHA256:grant.profileGrantSHA256,
    packageSHA256:release,promptRPC:trace.promptRPC,formRPC:answer.rpcId,
    formFingerprint:answer.formFingerprint,optionSHA256:answer.optionSHA256,
    turnId:native.turnId,runId:native.runId,continuationTurnIds:Object.freeze([...native.continuationTurnIds]),ordinaryFrames,
  })
  const live = () => current() && findGrant() === grant && exactInstalledScope(grant,request)
  let ownerReceipt
  const owns = () => live() && grant.current(claim) === true && (ownerReceipt?.owns?.() ?? false)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  request.signal?.addEventListener('abort',cancel,{ once:true })
  grant.revocationSignal.addEventListener('abort',cancel,{ once:true })
  if (request.signal?.aborted || grant.revocationSignal.aborted) cancel()
  let timer
  const aborted = new Promise(resolve => controller.signal.addEventListener('abort',()=>resolve(undefined),{ once:true }))
  try {
    if (controller.signal.aborted || !live() || !grant.current(claim)) return note('pre-read-owner-or-scope-unavailable')
    const deadlineStarts = performance.now()
    timer = setTimeout(()=>{
      const elapsedMs = Math.min(9999,Math.round(performance.now()-deadlineStarts))
      cancel()
      grant.observe?.('host-budget-detail',{stage:'host-budget',reason:'readback-budget-expired',elapsedMs})
    },2000)
    timer.unref?.()
    ownerReceipt = await Promise.race([grant.confirmClientReceipt(claim,controller.signal,live),aborted])
    if (!ownerReceipt?.owns) return note(ownerReceipt?.status ?? 'client-receipt-timeout-or-cancelled')
    note('client-receipt-confirmed')
    if (!owns()) return note('client-receipt-owner-changed')
    const result = await Promise.race([grant.readCompletion(claim,controller.signal,owns),aborted])
    if (!result || !owns() || result.status !== 'verified') return note('provider-proof-unavailable')
    if (result.version !== 1
        || result.requestNonce !== claim.requestNonce || result.peerEpoch !== claim.peerEpoch
        || result.nativeSID !== claim.nativeSID || result.hostPart !== claim.hostPart
        || result.originalId !== claim.originalId || result.profileGrantSHA256 !== claim.profileGrantSHA256
        || result.promptRPC !== claim.promptRPC || result.formRPC !== claim.formRPC
        || result.initialTurnId !== claim.turnId || result.formFingerprint !== claim.formFingerprint
        || result.optionSHA256 !== claim.optionSHA256 || !hex(result.questionIdSHA256)
        || !claim.continuationTurnIds.includes(result.continuationTurnId)
        || result.ingressSource !== 'questionnaire' || result.ingressStatus !== 'completed'
        || result.exactQuestionIngress !== true || result.exactNativeInputOrigin !== true
        || result.exactInitialTool !== true || result.uniqueFullQuestion !== true) return note('provider-proof-does-not-match-claim')
    if (ordinaryFrames.filter(frame => frame.nativeMessageIdSHA256 === result.nativeMessageIdSHA256
      && frame.textSHA256 === result.textSHA256).length !== 1) return note('provider-text-does-not-match-stream')
    note('verified')
    return true
  } catch {
    return note('readback-boundary-failed')
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort',cancel)
    grant.revocationSignal.removeEventListener('abort',cancel)
    controller.abort()
  }
}


import { spawn } from 'node:child_process'

const approvedMiniMaxQA = '1d96b4fb25157eabce404b2795614d2727f182e40c5cbadd1618a7f5407d8811' // DS_BOT_APPROVED_MINIMAX_QA_MANIFEST_SHA
const qaDirectory = 'qa-question-readback'
const qaFiles = ['readback-worker.py','qa_snapshot_provider.py','managed_host_reader.py']
const manifestName = 'minimax-question-readback.json'
const profileName = process.env.DSBOT_MINIMAX_QA_PROFILE || ''

const exactPath = (value, expected) => samePath(value, expected) && samePath(realpathSync.native(value), expected)
function readBounded(path, limit) {
  const handle = openSync(path,'r')
  try {
    const before = fstatSync(handle)
    if (!before.isFile() || before.size > limit) throw new Error('QA readback material is oversized')
    const bytes = readFileSync(handle)
    const after = fstatSync(handle)
    if (bytes.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw new Error('QA readback material changed during read')
    return bytes
  } finally { closeSync(handle) }
}

const pinDigestCache = new Map()
function physicallyPinned(path, expected) {
  if (!hex(expected) || !exactPath(path,path)) return false
  const handle = openSync(path,'r')
  try {
    const initial = fstatSync(handle)
    if (!initial.isFile() || initial.size > 128*1024*1024) return false
    const stamp = `${initial.dev}:${initial.ino}:${initial.size}:${initial.mtimeMs}:${initial.ctimeMs}`
    const cached = pinDigestCache.get(path)
    if (cached && cached.stamp === stamp) return cached.hex === expected
    const digest = createHash('sha256')
    const buffer = Buffer.allocUnsafe(512*1024)
    let total = 0
    for (let length; (length = readSync(handle,buffer,0,buffer.length,null)) > 0;) {
      total += length
      if (total > initial.size) return false
      digest.update(buffer.subarray(0,length))
    }
    const final = fstatSync(handle)
    if (total !== initial.size || final.size !== initial.size || final.mtimeMs !== initial.mtimeMs) return false
    const computed = digest.digest('hex')
    if (pinDigestCache.size > 128) pinDigestCache.delete(pinDigestCache.keys().next().value)
    pinDigestCache.set(path, { stamp, hex: computed })
    return computed === expected
  } finally { closeSync(handle) }
}

function qaLaunch(root, pin) {
  if (!hex(pin) || process.platform !== 'win32' || !/^I:[\\/]/i.test(root)) return undefined
  const manifestPath = join(root,'config',manifestName)
  if (!exactPath(manifestPath,manifestPath)) return undefined
  const bytes = readBounded(manifestPath,4096)
  if (sha(bytes) !== pin) return undefined
  const manifest = JSON.parse(bytes)
  if (manifest.schema !== 'dsbot-minimax-question-readback-v2' || manifest.packageSHA256 !== release
      || !exactPath(root,manifest.installationRoot) || !exactPath(manifest.profile,profileName)
      || !token(manifest.botId) || !token(manifest.route) || !token(manifest.clientRequestId) || 'originalId' in manifest
      || !exactPath(manifest.workspace,join(root,'workspace','independent'))
      || !hex(manifest.scheduledCaseSHA256) || !hex(manifest.harnessesSHA256)
      || !Number.isSafeInteger(manifest.expiresAt) || Date.now() >= manifest.expiresAt
      || manifest.expiresAt - Date.now() > 8*60*60*1000
      || !Number.isSafeInteger(manifest.notBefore) || Date.now() < manifest.notBefore
      || manifest.expiresAt - manifest.notBefore > 8*60*60*1000) return undefined
  const location = join(root,qaDirectory)
  const scratch = join(location,'scratch')
  const config = join(root,'config','harnesses.json')
  if (!exactPath(location,location) || !exactPath(scratch,scratch)
      || !(samePath(manifest.python?.path, process.env.PYTHON_EXE || 'C:/Python314/python.exe') || samePath(manifest.python?.path, 'C:/Python314/python.exe'))
      || !physicallyPinned(manifest.python.path,manifest.python.sha256)
      || !physicallyPinned(config,manifest.harnessesSHA256)
      || !qaFiles.every(name=>physicallyPinned(join(location,name),manifest.components?.[name])))
    return undefined
  const entry = read(config).instances?.minimaxCode
  if (!exactPath(entry?.environment?.MINIMAX_DATA_DIR,manifest.profile)
      || !exactPath(entry.command,join(root,'runtime','node.exe'))
      || !physicallyPinned(entry.command,manifest.nativeNodeSHA256)
      || !Array.isArray(entry.args) || entry.args.length !== 1
      || !exactPath(entry.args[0],join(root,'qa-minimax-078-native-gate','minimax-launch.mjs'))
      || !physicallyPinned(entry.args[0],manifest.nativeLauncherSHA256)
      || !physicallyPinned(join(root,'qa-minimax-078-native-gate','minimax-entry.mjs'),manifest.nativeEntrySHA256)
      || !physicallyPinned(join(root,'qa-minimax-078-native-gate','minimax-input-loader.mjs'),manifest.nativeLoaderSHA256)
      || !physicallyPinned(manifest.nativeCLI?.path,manifest.nativeCLI?.sha256)
      || manifest.nativeCLI.sha256 !== '05f7cf22a9f5c57b6b81de3eef17405606b9fd6c22ee4500fe90f77b3be4a0b8') return undefined
  return { ...manifest, manifestPath, location, scratch }
}

function launchIsCurrent(runtime, root, launch, claim, pin, hostLease) {
  try {
    if (Date.now() >= launch.expiresAt || !physicallyPinned(launch.manifestPath,pin)
        || !physicallyPinned(join(root,'config','harnesses.json'),launch.harnessesSHA256)
        || claim.profileGrantSHA256 !== pin) return false
    const lock = join(root,'data','bot','state.lock')
    const proof = join(root,'gate-state','minimaxCode','session-bindings',sha(claim.nativeSID)+'.json')
    const receipt = exactPath(proof,proof) && read(proof)
    const bot = runtime.botOf?.(launch.botId)
    return exactPath(lock,lock) && hostLease() === sha(readBounded(lock,16*1024)) && read(lock).pid === process.pid
      && runtime.selfOf?.(claim.hostPart) === launch.botId && runtime.chatOwners.get(claim.hostPart) === launch.botId
      && runtime.chatOf(launch.botId) === claim.hostPart && !runtime.groupOwners.has(claim.hostPart)
      && typeof bot?.model === 'string' && bot.model.split('/')[0] === launch.route
      && exactPath(receipt?.scope?.dir,launch.workspace)
      && receipt.scope?.owner === launch.botId && receipt.scope.hostSessionId === claim.hostPart
      && receipt.scope.contextKey === claim.contextKey
      && receipt.sessionId === claim.nativeSID
  } catch { return false }
}

const workerDetailCodes = {
  "scope": [
    "registered-scope-unavailable"
  ],
  "module-load": [
    "provider-module-unavailable"
  ],
  "source-binding": [
    "pair-file-missing",
    "owner-not-current",
    "owner-or-file-identity-unavailable",
    "not-an-isolated-I-path",
    "directory-reparse-or-not-directory",
    "source-is-not-a-single-linked-regular-file",
    "scratch-is-not-private-user-and-system",
    "source-access-denied",
    "source-binding-unavailable"
  ],
  "provider-readback": [
    "proof-returned",
    "unclassified-provider-reason",
    "provider-invocation-failed",
    "unsupported-time-budget",
    "provider-already-running",
    "deadline-or-cancel",
    "owner-not-current",
    "owner-or-provider-unavailable",
    "owner-or-budget-changed-before-return",
    "pair-file-missing",
    "scoped-windows-file-unavailable",
    "scoped-file-or-sqlite-unavailable",
    "private-scratch-cleanup-unavailable",
    "scratch-is-not-private-user-and-system",
    "scratch-requires-registered-user",
    "scratch-parent-changed",
    "scratch-unexpected-member",
    "scratch-content-differs",
    "scratch-short-write",
    "source-short-read",
    "not-an-isolated-I-path",
    "directory-reparse-or-not-directory",
    "source-is-not-a-single-linked-regular-file",
    "source-identity-mismatch",
    "source-size-bounds",
    "source-changed-during-copy",
    "source-changed-before-verification",
    "source-content-changed-between-reads",
    "source-changed-during-verification",
    "invalid-claim-shape",
    "invalid-claim-scope",
    "bounded-native-witness-unavailable",
    "unregistered-scope",
    "different-current-binding",
    "original-wire-or-choice-unverified",
    "native-prompt-terminal-metadata-unverified",
    "not-a-query-only-snapshot",
    "same-run-question-limit",
    "no-unique-full-native-question-shape",
    "native-question-answer-state-unverified",
    "native-reply-is-not-the-current-question",
    "native-selected-option-differs",
    "exact-initial-tool-anchor-unverified",
    "no-unique-exact-question-ingress",
    "another-triggered-continuation",
    "exact-question-turn-not-completed",
    "no-unique-native-questionnaire-input",
    "separate-native-causal-edge-missing",
    "bounded-assistant-read-unavailable",
    "bounded-host-model-output-unavailable",
    "ordinary-new-body-not-exactly-once",
    "ownership-changed-during-read",
    "malformed-or-unavailable-scoped-evidence",
    "unapproved-host-claim",
    "malformed-scoped-host-claim"
  ]
}
const knownWorkerDetail = value => {
  const {stage, reason, elapsedMs} = value ?? {}
  if (typeof stage !== 'string' || !Object.hasOwn(workerDetailCodes,stage)
      || !workerDetailCodes[stage].includes(reason) || !Number.isSafeInteger(elapsedMs)
      || elapsedMs < 0 || elapsedMs > 1850) return undefined
  return {stage,reason,elapsedMs}
}

// One finite, ordinary child. Every checkpoint is acknowledged by the owning
// live host after rereading the persisted grant and application association.
function qaReadCompletion(launch, claim, signal, current, observe) {
  return new Promise(resolve => {
    const began = performance.now()
    const elapsed = () => Math.min(9999, Math.max(0, Math.round(performance.now()-began)))
    if (signal.aborted || !current() || !qaFiles.every(name=>physicallyPinned(join(launch.location,name),launch.components[name]))) {
      resolve(); return
    }
    const worker = spawn(launch.python.path, ['-I','-B',join(launch.location,qaFiles[0])], {
      cwd:launch.location, windowsHide:true, stdio:['pipe','pipe','ignore'],
      env:{SystemRoot:process.env.SystemRoot ?? 'C:/Windows',WINDIR:process.env.WINDIR ?? 'C:/Windows'},
    })
    let line = '', seq = 0, settled = false, rejected = false, result
    const cancelled = () => worker.stdin.end()
    signal.addEventListener('abort',cancelled,{ once:true })
    const finish = value => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort',cancelled)
      resolve(value)
    }
    const reject = () => { rejected = true; cancelled(); result = undefined }
    const send = value => {
      if (worker.stdin.writableEnded || worker.stdin.destroyed) return
      worker.stdin.write(JSON.stringify(value)+'\n')
    }
    worker.once('spawn',()=>observe('worker-started'))
    worker.on('error',()=>{observe('worker-spawn-or-transport-failed');reject()})
    worker.stdin.on('error',reject)
    worker.stdout.on('error',reject)
    worker.stdout.setEncoding('utf8')
    worker.stdout.on('data',chunk => {
      if (settled || rejected) return
      line += chunk
      if (line.length > 48*1024) { reject(); return }
      for (let nl; (nl = line.indexOf('\n')) !== -1;) {
        let value
        try { value = JSON.parse(line.slice(0,nl)) } catch { reject(); return }
        line = line.slice(nl+1)
        if (value.nonce !== claim.requestNonce || !current() || signal.aborted) { reject(); return }
        if (value.type === 'owner' && result === undefined && value.sequence === seq+1 && seq < 32) {
          send({type:'owner',nonce:claim.requestNonce,sequence:++seq,current:true})
        }
        else if (value.type === 'result' && result === undefined && seq > 0) {
          result = value.proof ?? null
          observe(result?.status === 'verified' ? 'worker-returned-proof' : 'worker-returned-unknown')
          const detail = knownWorkerDetail(value.diagnostic)
          observe('worker-result-detail',detail ?? {stage:'worker-protocol',reason:'diagnostic-unavailable',elapsedMs:elapsed()})
          cancelled()
        }
        else { reject(); return }
      }
    })
    worker.on('close',(status,termination) => {
      const reason = signal.aborted ? 'boundary-cancelled'
        : termination ? 'process-terminated'
        : status === 0 ? 'exit-ok'
        : status === 1 ? 'exit-refused'
        : status === null ? 'spawn-failed'
        : 'exit-other'
      observe('worker-exit-detail',{stage:'worker-process',reason,elapsedMs:elapsed()})
      if (result === undefined || status !== 0 || rejected) observe('worker-closed-without-proof')
      finish(status === 0 && !rejected && !signal.aborted && current() && line.length === 0 ? result : undefined)
    })
    send({type:'claim',claim})
  })
}

export function installManagedMiniMaxQA(runtime, root) {
  const events = new Set()
  const observe = (stage, detail) => {
    if (events.size >= 24 || events.has(stage)) return
    events.add(stage)
    try {
      if (detail)
        runtime.warn?.('ds-bot: MiniMax managed question diagnostic %s %s %d',detail.stage,detail.reason,detail.elapsedMs)
      else runtime.warn?.('ds-bot: MiniMax managed question readback %s',stage)
    } catch { /* no authority from logging */ }
  }
  try {
    const pin = approvedMiniMaxQA
    if (!hex(pin)) return undefined
    const launch = qaLaunch(root,pin)
    if (!launch) { observe('launch-grant-not-accepted'); return undefined }
    let reading = false, used = false, lockSHA256
    const witness = () => {
      if (!lockSHA256) {
        const lock = join(root,'data','bot','state.lock')
        if (exactPath(lock,lock) && read(lock).pid === process.pid) lockSHA256 = sha(readBounded(lock,16*1024))
      }
      return lockSHA256
    }
    const revoke = registerMiniMaxQuestionReadback(runtime,{
      version:1,scope:'isolated-qa',packageSHA256:release,
      root,profile:launch.profile,profileGrantSHA256:pin,harnessesSHA256:launch.harnessesSHA256,
      route:launch.route,botId:launch.botId,
      current:claim=>launchIsCurrent(runtime,root,launch,claim,pin,witness),
      confirmClientReceipt:(claim,signal,active)=>confirmSavedQuestionInput(
        runtime,launch,claim,signal,()=>active() && launchIsCurrent(runtime,root,launch,claim,pin,witness)),
      observe,
      async readCompletion(claim,signal,live) {
        if (reading || used || !live() || !launchIsCurrent(runtime,root,launch,claim,pin,witness)) return undefined
        reading = true; used = true
        try {
          return await qaReadCompletion(launch,claim,signal,
            ()=>live() && launchIsCurrent(runtime,root,launch,claim,pin,witness),observe)
        } finally { reading = false }
      },
    })
    observe('launch-grant-registered')
    return revoke
  } catch {
    if (hex(approvedMiniMaxQA)) observe('launch-grant-unavailable')
    return undefined
  }
}

import { promptContentIdentity } from '@deepseek-ai/dsh-api-session-controller'

function managedClientClaim(runtime, launch, claim) {
  const ledger = runtime.state?.clientPromptClaims
  const key = promptContentIdentity({channel:'ds-bot/client-send',id:launch.clientRequestId}).sha256
  const saved = ledger?.version === 1 && ledger.complete === true && ledger.claims?.[key]
  if (!saved || saved.owner !== launch.botId || saved.sessionId !== claim.hostPart
      || saved.admitted !== true || saved.persisted !== true || saved.historical === true || saved.conflict === true
      || saved.ambiguous === true || saved.unattributed === true || !hex(saved.sha256)
      || saved.messageId !== undefined && saved.messageId !== claim.originalId) return undefined
  return saved
}

function questionInputPair(events, launch, claim, identity) {
  let accepted, claimed, turnStart
  let otherHuman = false
  const related = message => message?.id === claim.originalId || message?.source?.rpcId === launch.clientRequestId
  const match = message => {
    const source = message?.source
    return (message?.id === claim.originalId && message.role === 'user' && source?.kind === 'user'
      && source.rpcId === launch.clientRequestId && source.principal === undefined
      && source.clientIntentIdentity?.version === 1 && source.clientIntentIdentity.sha256 === identity
      && source.promptIdentity?.version === 1 && hex(source.promptIdentity.sha256))
      ? [source.promptIdentity.sha256,promptContentIdentity(message.content).sha256] : undefined
  }
  for (const event of events) {
    if (event.type === 'turn/start') { turnStart = event.seq; otherHuman = false }
    if (event.type === 'turn/end') turnStart = undefined
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data?.inserted ?? []) {
        if (!related(message)) continue
        const fields = match(message)
        if (accepted || !fields || event.data?.target !== 'next-turn' || !Number.isSafeInteger(event.seq)) return undefined
        accepted = { seq:event.seq,fields,target:event.data.target }
      }
    }
    if (event.type === 'user/message') {
      const message = event.data?.message ?? event.data
      if (!related(message)) {
        if (turnStart !== undefined && message?.source?.kind === 'user') otherHuman = true
        continue
      }
      const fields = match(message)
      if (claimed || !fields || event.surfaceOp !== 'append' || message.source.dsbotAdmission?.version !== 1
          || !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(turnStart) || turnStart >= event.seq) return undefined
      claimed = { seq:event.seq,fields,turnStart }
    }
  }
  if (!accepted || !claimed || accepted.seq >= claimed.turnStart || turnStart !== claimed.turnStart || otherHuman
      || accepted.fields.some((field,i)=>field !== claimed.fields[i])) return undefined
  return { accepted, claimed }
}

function observedQuestionInput(runtime, launch, claim, identity) {
  const session = runtime.ctx?.sessions?.get(claim.hostPart)
  if (!session || session.id !== claim.hostPart) return undefined
  const pair = questionInputPair(session.snapshotEvents().slice(-512),launch,claim,identity)
  return pair && { session, ...pair }
}

async function confirmSavedQuestionInput(runtime, launch, claim, signal, current) {
  const admission = managedClientClaim(runtime,launch,claim)
  if (!admission) return { status:'client-receipt-unavailable' }
  const observed = observedQuestionInput(runtime,launch,claim,admission.sha256)
  if (!observed) return { status:'matching-inbox-and-claim-unavailable' }
  const persistence = runtime.ctx.get?.('sessionPersistence')
  if (!persistence) return { status:'session-persistence-unavailable' }
  signal.throwIfAborted()
  const handle = await persistence.open(claim.hostPart,'read',{signal})
  try {
    const { events:[accepted] } = await handle.read(observed.accepted.seq,1,{signal})
    const { events:[claimed] } = await handle.read(observed.claimed.seq,1,{signal})
    if (accepted?.seq !== observed.accepted.seq || accepted.type !== 'agent/inbox/spliced'
        || accepted.data?.target !== observed.accepted.target
        || claimed?.seq !== observed.claimed.seq || claimed.type !== 'user/message' || claimed.surfaceOp !== 'append')
      return { status:'persisted-inbox-and-claim-unavailable' }
    // Run the same exact matcher on the physical event payloads. The start of
    // the still-live Host turn was already established from this exact session.
    const events = [accepted,{type:'turn/start',seq:observed.claimed.turnStart},claimed].sort((a,b)=>a.seq-b.seq)
    const durable = questionInputPair(events,launch,claim,admission.sha256)
    if (!durable || durable.accepted.fields.some((field,i)=>field !== observed.accepted.fields[i]))
      return { status:'persisted-client-identity-mismatch' }
    const owns = () => {
      if (!current() || signal.aborted || managedClientClaim(runtime,launch,claim) !== admission) return false
      const live = observedQuestionInput(runtime,launch,claim,admission.sha256)
      return live?.session === observed.session && live.accepted.seq === observed.accepted.seq
        && live.claimed.seq === observed.claimed.seq
        && live.claimed.fields.every((field,i)=>field === observed.claimed.fields[i])
    }
    return owns() ? { status:'client-receipt-confirmed', owns } : { status:'owner-changed' }
  } finally { await handle.close() }
}


const settingsToken = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value)
const settingsHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const installedPath = value => typeof value === 'string' && /^[a-z]:[\\/]/i.test(value)
const routeId = value => typeof value === 'string' && /^local-acp-agent-[a-z0-9-]+$/.test(value)
const requestKeys = new Set(['botId', 'route', 'action'])
const actions = new Set(['status', 'enable', 'disable'])
const scopeFields = [
  'scope', 'version', 'root', 'profile', 'workspace', 'route', 'botId',
  'hostPart', 'packageSHA256', 'harnessesSHA256', 'profileGrantSHA256', 'profileIdentity',
]

function createMiniMaxReadbackSettings(rt, installedOwner) {
  const attached = new Map()

  function resolve(botId, route) {
    try {
      const part = rt.chatOf(botId)
      if (!settingsToken(part) || rt.selfOf(part) !== botId || rt.chatOwners.get(part) !== botId
          || rt.groupOwners.has(part) || rt.botOf(botId)?.model?.split('/')[0] !== route)
        return undefined
      const issuer = installedOwner?.resolveSeat(Object.freeze({ botId, route, hostPart:part }))
      const scope = issuer?.scope
      if (!scope || !Object.isFrozen(issuer) || !Object.isFrozen(scope)
          || scope.botId !== botId || scope.route !== route || scope.scope !== 'owned-private' || scope.version !== 1
          || ![scope.root, scope.profile, scope.workspace].every(installedPath)
          || ![scope.packageSHA256, scope.profileGrantSHA256, scope.harnessesSHA256].every(settingsHash)
          || !settingsToken(scope.profileIdentity) || issuer.currentInstallation(scope) !== true)
        return undefined
      return { issuer, part }
    } catch { return undefined }
  }

  function detach(key, entry = attached.get(key)) {
    if (!entry || attached.get(key) !== entry) return
    attached.delete(key)
    entry.revoke?.()
  }

  function activate(botId, route, binding, key) {
    const { issuer, part } = binding
    const entry = { botId, route, binding }
    attached.set(key, entry)
    function currentInstallation(scope) {
      if (attached.get(key) !== entry || !scope) return false
      const current = resolve(botId, route)
      return current?.issuer === issuer && current.part === part
        && scopeFields.every(field => scope[field] === issuer.scope[field])
    }
    const scoped = Object.freeze({
      ...issuer,
      currentInstallation,
      onRevoked(notify) {
        return issuer.onRevoked(() => {
          if (attached.get(key) === entry) attached.delete(key)
          notify()
        })
      },
    })
    try {
      const revoke = installedOwner.attach(rt, scoped)
      if (typeof revoke === 'function') {
        entry.revoke = revoke
        if (currentInstallation(issuer.scope)) return true
        if (attached.get(key) !== entry) revoke()
      }
    } catch {
      // attach owns cleanup of partial registration before throwing.
    }
    detach(key, entry)
    return false
  }

  return {
    endpoint(body) {
      if (!body || Object.keys(body).length !== requestKeys.size
          || Object.keys(body).some(key => !requestKeys.has(key))
          || !settingsToken(body.botId) || !routeId(body.route) || !actions.has(body.action))
        throw new TypeError('Invalid readback preference.')
      const { botId, route, action } = body
      const key = route+'/'+botId
      const binding = resolve(botId, route)
      const entry = attached.get(key)
      const active = entry !== undefined && binding !== undefined
        && entry.binding.issuer === binding.issuer && entry.binding.part === binding.part
      if (action === 'disable' || !active) detach(key, entry)
      // The current reader registry has one attachment per route. Distinct
      // seats must never replace one another when they share that route.
      const occupied = Array.from(attached.values()).some(other => other.route === route && other.botId !== botId)
      const available = Boolean(binding) && !occupied
      if (action !== 'enable') return { available, enabled:action === 'status' && active }
      return { available, enabled:active || (available ? activate(botId, route, binding, key) : false) }
    },
    invalidateRoute(route) {
      for (const [key, entry] of attached) {
        if (entry.route === route) detach(key, entry)
      }
    },
    dispose() {
      for (const key of attached.keys()) detach(key)
    },
  }
}

// Ordinary, explicitly activated readback. The trusted installation owner
// supplies a scope; message text, registration argv and Settings never do.
const ordinaryOwnerManifest = 'minimax-ordinary-owner.json'
const ordinaryProfilePath = (root,botId) => join(root,'profiles','minimax-ordinary',sha(botId))
const ordinaryComponentPins=Object.freeze({"managed_host_reader.py":"bc4e4f0edff21f7b4dcbff38598cace800b282e080c6c1897bf6b4f122796810","qa_snapshot_provider.py":"100d3a234cab1f18e418b97e5f1dfc77c602e77a54b5e4217b1967d3ea8f1c10","readback-worker.py":"50ae057516ef157f445f68c2f8822d729046e58349faef3e0fe242a5e44e49e4"})
const ordinaryWorkerFiles = ['readback-worker.py','qa_snapshot_provider.py','managed_host_reader.py']

function ordinaryLaunch(root, scope) {
  if (process.platform!=='win32' || !installedPath(root) || scope.scope !== 'owned-private' || scope.packageSHA256 !== release
      || !samePath(scope.root,root) || !hex(scope.profileGrantSHA256) || !hex(scope.harnessesSHA256)
      || !exactPath(scope.profile,ordinaryProfilePath(root,scope.botId)) || !exactPath(scope.workspace,scope.workspace)
      || scope.profileIdentity !== profileDirectoryIdentity(scope.profile)) return undefined
  const manifestPath=join(root,qaDirectory,ordinaryOwnerManifest)
  if (!physicallyPinned(manifestPath,scope.profileGrantSHA256)) return undefined
  const manifest=read(manifestPath)
  if (manifest.schema !== 'dsbot-owned-minimax-readback-v1'
      || manifest.botId !== scope.botId || manifest.route !== scope.route
      || manifest.harnessesSHA256 !== scope.harnessesSHA256 || manifest.profileIdentity !== scope.profileIdentity
      || !samePath(manifest.workspace,scope.workspace) || !samePath(manifest.root,root)
      || Object.hasOwn(manifest,'clientRequestId') || Object.hasOwn(manifest,'originalId')
      || !Number.isSafeInteger(manifest.expiresAt) || Date.now() >= manifest.expiresAt
      || !(samePath(manifest.python?.path, process.env.PYTHON_EXE || 'C:/Python314/python.exe') || samePath(manifest.python?.path, 'C:/Python314/python.exe'))
      || !physicallyPinned(manifest.python.path,manifest.python.sha256)) return undefined
  const location=join(root,qaDirectory), scratch=join(location,'scratch')
  if (!exactPath(scratch,scratch) || !ordinaryWorkerFiles.every(name=>
       manifest.components?.[name]===ordinaryComponentPins[name] && physicallyPinned(join(location,name),ordinaryComponentPins[name]))) return undefined
  return { ...manifest, profile:scope.profile, manifestPath, location, scratch }
}

function currentOrdinaryClientInput(runtime, claim) {
  const session=runtime.ctx?.sessions?.get(claim.hostPart)
  if (!session || session.id!==claim.hostPart) return undefined
  const current=session.snapshotEvents().slice(-512)
  const start=current.findLastIndex(event=>event.type==='turn/start' || event.type==='turn/end')
  if (start<0 || current[start].type!=='turn/start') return undefined
  const human=current.slice(start+1).filter(event=>event.type==='user/message'
    && (event.data?.message ?? event.data)?.source?.kind==='user')
  if (human.length!==1 || human[0].surfaceOp!=='append') return undefined
  const message=human[0].data?.message ?? human[0].data
  const source=message.source
  if (message.id!==claim.originalId || message.role!=='user' || !token(source.rpcId)
      || source.principal!==undefined || source.dsbotAdmission?.version!==1
      || source.clientIntentIdentity?.version!==1 || !hex(source.clientIntentIdentity.sha256)) return undefined
  return { session, clientRequestId:source.rpcId, seq:human[0].seq }
}

function dedicatedOrdinarySeat(runtime, root, scope) {
  const routes=new Set(runtime.state?.localAgents?.custom?.filter(entry=>
    minimaxProjectRoot({...entry,nativeMiniMax:true},root)!==undefined).map(entry=>customRoute(entry.id)))
  return routes.has(scope.route) && Object.entries(runtime.state?.bots ?? {}).every(([id,bot])=>
    id===scope.botId || !routes.has(bot.model?.split('/')[0]))
}

function attachOrdinaryMiniMaxReader(runtime, root, issuer) {
  let revoked=false, remove, unsubscribe, active, lockSHA256
  const { scope }=issuer
  function detach() {
    if (revoked) return
    revoked=true
    active?.abort()
    remove?.()
    unsubscribe?.()
  }
  try {
    const launch=ordinaryLaunch(root,scope)
    if (!launch || !issuer.currentInstallation(scope) || !liveRegistration(runtime,scope)) return undefined
    const bindActive=(claim) => {
      if (revoked || !issuer.currentInstallation(scope)
          || scope.hostPart!==claim.hostPart || !dedicatedOrdinarySeat(runtime,root,scope) || !liveRegistration(runtime,scope)) return false
      return launchIsCurrent(runtime,root,launch,claim,scope.profileGrantSHA256,()=>{
        const lock=join(root,'data','bot','state.lock')
        if (!lockSHA256 && exactPath(lock,lock) && read(lock).pid===process.pid)
          lockSHA256=sha(readBounded(lock,16*1024))
        return lockSHA256
      })
    }
    const receipts=new WeakMap()
    let previousOriginal
    const current=claim=>bindActive(claim) && currentOrdinaryClientInput(runtime,claim)!==undefined
    remove=registerMiniMaxQuestionReadback(runtime,{
      ...scope,current,
      async confirmClientReceipt(claim,signal,live) {
        if (!live() || !bindActive(claim)) return {status:'owner-occurrence-unavailable'}
        const input=currentOrdinaryClientInput(runtime,claim)
        if (!input) return {status:'owner-occurrence-unavailable'}
        const same=()=>{
          const latest=currentOrdinaryClientInput(runtime,claim)
          return !signal.aborted && live() && bindActive(claim) && latest?.session===input.session
            && latest.seq===input.seq && latest.clientRequestId===input.clientRequestId
        }
        const result=await confirmSavedQuestionInput(runtime,{botId:scope.botId,clientRequestId:input.clientRequestId},claim,signal,same)
        if (result?.owns?.() && same()) receipts.set(claim,result.owns)
        return result
      },
      async readCompletion(claim,signal,live) {
        const receipt=receipts.get(claim)
        if (active || previousOriginal===claim.originalId || !receipt?.() || !live() || signal.aborted) return undefined
        previousOriginal=claim.originalId
        const controller=new AbortController()
        active=controller
        const readerSignal=AbortSignal.any([signal,controller.signal])
        const owns=()=>!readerSignal.aborted && live() && receipt() && bindActive(claim)
        try {
          const result=await qaReadCompletion(launch,claim,readerSignal,owns,()=>{})
          return owns() ? result : undefined
        } finally { if (active===controller) active=undefined }
      },
    },ordinaryRegistrationAuthority)
    unsubscribe=issuer.onRevoked(detach)
    if (typeof unsubscribe!=='function' || revoked || !issuer.currentInstallation(scope)) {
      if (revoked) unsubscribe?.()
      else detach()
      return undefined
    }
    return detach
  } catch { detach(); return undefined }
}

// The paired installer issues this in the dedicated instance. The signed
// program fixes provider bytes and physical profile location; no JS context
// injection, user-entered path, import or token lookup is needed.
export function ordinaryMiniMaxSettings(runtime, root) {
  let owned
  function resolveSeat(request) {
    if (process.platform!=='win32' || !installedPath(root)) return undefined
    const manifestPath=join(root,qaDirectory,ordinaryOwnerManifest)
    if (!exactPath(manifestPath,manifestPath)) return undefined
    const raw=readBounded(manifestPath,4096), pin=sha(raw)
    const manifest=JSON.parse(raw)
    if (manifest.schema!=='dsbot-owned-minimax-readback-v1' || manifest.botId!==request.botId
        || manifest.route!==request.route || manifest.hostPart!==request.hostPart) return undefined
    if (owned?.scope.profileGrantSHA256===pin) return owned
    const scope=Object.freeze({
      version:1,scope:'owned-private',packageSHA256:release,root,
      botId:manifest.botId,route:manifest.route,hostPart:manifest.hostPart,
      workspace:manifest.workspace,profile:ordinaryProfilePath(root,manifest.botId),
      profileIdentity:manifest.profileIdentity,harnessesSHA256:manifest.harnessesSHA256,profileGrantSHA256:pin,
    })
    if (!ordinaryLaunch(root,scope) || !liveRegistration(runtime,scope)) return undefined
    owned=Object.freeze({
      scope,
      currentInstallation(expected) {
        return expected?.profileGrantSHA256===pin && Date.now()<manifest.expiresAt
          && physicallyPinned(manifestPath,pin) && dedicatedOrdinarySeat(runtime,root,scope) && liveRegistration(runtime,scope)
      },
      onRevoked(callback) {
        const probe=setInterval(()=>{
          if (owned?.scope!==scope || !owned.currentInstallation(scope)) {
            clearInterval(probe)
            callback()
          }
        },250)
        probe.unref?.()
        return ()=>clearInterval(probe)
      },
    })
    return owned
  }
  return createMiniMaxReadbackSettings(runtime, {
    resolveSeat,
    attach: (rt, issuer)=>attachOrdinaryMiniMaxReader(rt,root,issuer),
  })
}
