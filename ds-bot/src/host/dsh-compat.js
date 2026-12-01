// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Compatibility bridge for running DS Bot cleanly on BOTH:
// 1. Vanilla upstream @deepseek-ai/dsh-* packages (macOS / Linux / Windows / CLI), where the
//    8 extended prompt-dedup & direct-recovery helpers are not exported by upstream DSH; and
// 2. Locally patched desktop runtimes (`optional-dsh-runtime-patches`), where sharing the exact
//    in-process Symbols and helper instances with SessionController / AgentLoop is desired.
import { createHash } from 'node:crypto'
import * as sessionControllerPkg from '@deepseek-ai/dsh-api-session-controller'
import * as agentLoopPkg from '@deepseek-ai/dsh-agent-loop'

// --- 1. @deepseek-ai/dsh-api-session-controller compatibility fallbacks ---

const FALLBACK_PROMPT_INTENT_METADATA = Symbol.for('session-controller.prompt-intent.compat')
const FALLBACK_DS_BOT_INTERNAL_PROMPT = Symbol.for('session-controller.ds-bot-internal.compat')

function fallbackPromptContentIdentity(value) {
  const canonical = (item) => {
    if (item === null || typeof item !== 'object') return item
    if (ArrayBuffer.isView(item)) return { bytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64') }
    if (item instanceof ArrayBuffer) return { bytes: Buffer.from(item).toString('base64') }
    if (Array.isArray(item)) return item.map(canonical)
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .filter(key => item[key] !== undefined)
        .map(key => [key, canonical(item[key])]),
    )
  }
  return { version: 1, sha256: createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex') }
}

function validPromptIdentity(value) {
  return value?.version === 1 && typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256)
}

function promptRequestSourceMatches(source, requestId) {
  return source?.kind === 'user' && source.rpcId === requestId
}

function fallbackPromptRequestMessagesFromEvent(event, requestId) {
  const messages = event?.type === 'agent/inbox/spliced'
    ? (event.data?.inserted ?? [])
    : event?.type === 'user/message'
      ? [event.data]
      : []
  return messages.filter(message => promptRequestSourceMatches(message?.source, requestId))
}

function fallbackPromptRequestVerdict(messages, requestId, expected, field = 'promptIdentity', legacyContent) {
  const originals = new Map()
  for (const message of messages ?? []) {
    if (promptRequestSourceMatches(message?.source, requestId)) {
      if (typeof message.id !== 'string') return 'unverified'
      if (!originals.has(message.id)) originals.set(message.id, message)
    }
  }
  if (originals.size === 0) return 'absent'
  if (originals.size !== 1 || !validPromptIdentity(expected)) return 'unverified'
  const message = originals.values().next().value
  const saved = message.source?.[field]
  if (saved !== undefined) {
    return !validPromptIdentity(saved) ? 'unverified' : saved.sha256 === expected.sha256 ? 'same' : 'conflict'
  }
  if (
    field !== 'promptIdentity'
    || !Array.isArray(legacyContent)
    || !Array.isArray(message.content)
    || !legacyContent.every(part => part?.type === 'text')
    || !message.content.every(part => part?.type === 'text')
  ) {
    return 'unverified'
  }
  return fallbackPromptContentIdentity(message.content).sha256 === expected.sha256 ? 'same' : 'conflict'
}

// --- 2. @deepseek-ai/dsh-agent-loop compatibility fallbacks ---

function reasoningWithoutVisibleContent(content) {
  return Array.isArray(content)
    && content.some(block => block?.type === 'reasoning')
    && content.every(block => block?.type === 'reasoning' || (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() === ''))
}

function fallbackMissingDirectReplyRequestId(window, sessionId, turn) {
  if (!Array.isArray(window) || window.some(event => event?.type === 'tool/call' || event?.type === 'tool/result')) return undefined
  const claims = window.filter(event => event?.type === 'user/message')
  const responses = window.filter(event => event?.type === 'assistant/message')
  const checkpoints = window.filter(event => event?.type === 'plugin:ds-bot/direct-checkpoint')
  if (claims.length !== 1 || responses.length !== 1 || checkpoints.length !== 2) return undefined
  const [claim] = claims
  const [response] = responses
  const [attempt, settled] = checkpoints
  const source = claim.data?.source
  const data = settled.data
  if (
    source?.kind !== 'user' || source.via !== undefined || source.dsbotAdmission?.version !== 1
    || typeof source.rpcId !== 'string' || source.rpcId === '' || !claim.data?.content?.length
    || claim.data.content.some(block => block?.type !== 'text')
    || response.data?.turn !== turn || response.data?.step !== 1 || response.data?.message?.source?.kind !== 'model'
    || !reasoningWithoutVisibleContent(response.data?.message?.content)
    || !(claim.seq < attempt.seq && attempt.seq < response.seq && response.seq < settled.seq)
    || data?.version !== 1 || data.sessionId !== sessionId || data.originTurn !== turn || data.originStep !== 1
    || data.bucket !== 'human' || data.lane !== 'public' || data.tools !== 'not-started'
    || data.state !== 'settled' || data.submission !== 'assistant-committed' || data.outcome !== 'visible-reply-missing'
    || attempt.data?.state !== 'attempting' || attempt.data.sessionId !== sessionId || attempt.data.id !== data.id
    || data.originalInputIds?.length !== 1 || data.originalInputIds[0] !== claim.data.id
    || data.originalRpcIds?.length !== 1 || data.originalRpcIds[0] !== source.rpcId
  ) {
    return undefined
  }
  return source.rpcId
}

function fallbackScheduleDirectRecoveryIndex(events, sessionId) {
  const messages = new Map()
  const inputs = new Map()
  const checkpoints = new Map()
  const queues = { 'next-turn': [], 'next-step': [] }
  let turn
  let provider
  for (const event of events ?? []) {
    const data = event?.data ?? {}
    if (event?.type === 'session/end-seed' && data.inherited === true) {
      queues['next-turn'] = []
      queues['next-step'] = []
      turn = undefined
      continue
    }
    if (event?.type === 'model/selection') provider = data.provider
    if (event?.type === 'turn/start') turn = data.turn
    if (event?.type === 'agent/inbox/spliced') {
      queues[data.target]?.splice(data.start, data.removedCount ?? 0, ...(data.inserted ?? []))
      for (const message of data.inserted ?? []) {
        if (!messages.has(message.id)) messages.set(message.id, { message, provider })
      }
    }
    if (event?.type === 'user/message') {
      const message = data.message ?? data
      messages.set(message.id, { message, turn, provider, claimed: true })
      const claimed = inputs.get(turn) ?? []
      claimed.push(message)
      inputs.set(turn, claimed)
      for (const target of ['next-turn', 'next-step']) {
        queues[target] = queues[target].filter(item => item.id !== message.id)
      }
    }
    if (event?.type === 'plugin:ds-bot/direct-checkpoint' && data.version === 1 && data.sessionId === sessionId && typeof data.id === 'string') {
      checkpoints.set(data.id, data)
    }
    if (event?.type === 'turn/end') turn = undefined
  }
  return { sessionId, messages, inputs, checkpoints, pending: [...queues['next-turn'], ...queues['next-step']] }
}

function fallbackAssessScheduleDirectRecovery(index, input) {
  const source = input?.source ?? {}
  const sid = index.sessionId
  let prior = input
  if (source.scheduleRecovery?.version === 1) {
    const recovery = source.scheduleRecovery
    prior = (index.inputs.get(source.previousTurn) ?? []).find(item => item.id === recovery.previousInputMessageId)
    if (source.kind !== 'dsbot-continuation' || source.sessionId !== sid || !prior) {
      return { blocked: true, state: 'identity-unverified', originalMessageIds: [], requestIds: [] }
    }
  }
  const roots = new Set()
  const requestIds = new Set()
  const seen = new Set()
  const resolve = (id) => {
    if (typeof id !== 'string' || seen.has(id) || seen.size >= 128) return
    seen.add(id)
    const entry = index.messages.get(id)
    const message = entry?.message
    const s = message?.source ?? {}
    if (s.kind === 'schedule' && entry.claimed) { roots.add(id); return }
    if (s.kind !== 'dsbot-continuation' || s.version !== 1 || s.sessionId !== sid) return
    const direct = s.directRequest
    if (direct?.version === 1 && direct.sessionId === sid) {
      requestIds.add(direct.id)
      for (const original of index.checkpoints.get(direct.id)?.originalInputIds ?? direct.recovery?.originalInputIds ?? []) resolve(original)
      for (const original of index.inputs.get(direct.originTurn) ?? []) if (original.id !== id) resolve(original.id)
    }
    for (const original of [s.scheduleRecovery?.originMessageId, s.scheduleRecovery?.previousInputMessageId]) {
      if (original !== id) resolve(original)
    }
  }
  resolve(prior.id)
  if (!roots.size) return { blocked: true, state: 'identity-unverified', originalMessageIds: [], requestIds: [...requestIds] }
  if (
    source.scheduleRecovery?.version === 1
    && source.scheduleRecovery.originMessageId !== (prior.source?.scheduleRecovery?.originMessageId ?? prior.id)
    && !roots.has(source.scheduleRecovery.originMessageId)
  ) {
    return { blocked: true, state: 'identity-unverified', originalMessageIds: [...roots], requestIds: [...requestIds] }
  }
  const intersects = ids => (ids ?? []).some(id => roots.has(id))
  const facts = new Map()
  for (const saved of index.checkpoints.values()) {
    if (requestIds.has(saved.id) || intersects(saved.originalInputIds)) {
      facts.set(saved.id, { id: saved.id, state: saved.state, submission: saved.submission, tools: saved.tools })
    }
  }
  const controls = []
  for (const message of index.pending) {
    const direct = message.source?.directRequest
    if (direct?.version !== 1 || direct.sessionId !== sid || (!requestIds.has(direct.id) && !intersects(direct.recovery?.originalInputIds))) continue
    controls.push(message.id)
    const previous = facts.get(direct.id)
    if (['cancelled', 'retired', 'settled'].includes(previous?.state)) continue
    facts.set(direct.id, {
      id: direct.id,
      state: direct.state,
      submission: direct.recovery?.submission ?? previous?.submission ?? 'attempted-unknown',
      tools: direct.recovery?.tools ?? previous?.tools ?? 'unknown',
    })
  }
  const direct = prior.source?.directRequest
  if (direct?.version === 1 && direct.sessionId === sid && !facts.has(direct.id)) {
    facts.set(direct.id, {
      id: direct.id,
      state: direct.state,
      submission: direct.recovery?.submission ?? 'attempted-unknown',
      tools: direct.recovery?.tools ?? 'unknown',
    })
  }
  const evidence = [...facts.values()]
  let state = 'no-direct-evidence'
  let blocked = false
  if (evidence.length) {
    if (evidence.every(item => item.submission === 'not-started' && !['cancelled', 'retired', 'settled'].includes(item.state))) {
      state = 'proven-not-started'
    } else {
      blocked = true
      state = evidence.every(item => ['cancelled', 'retired'].includes(item.state)) ? 'explicitly-retired' : 'submitted-or-outcome-unknown'
    }
  }
  return {
    blocked,
    state,
    originalMessageIds: [...roots],
    requestIds: [...new Set([...requestIds, ...facts.keys()])],
    heldControlIds: controls,
    evidence,
  }
}

export const DS_BOT_INTERNAL_PROMPT = sessionControllerPkg.DS_BOT_INTERNAL_PROMPT ?? FALLBACK_DS_BOT_INTERNAL_PROMPT
export const PROMPT_INTENT_METADATA = sessionControllerPkg.PROMPT_INTENT_METADATA ?? FALLBACK_PROMPT_INTENT_METADATA
export const promptContentIdentity = sessionControllerPkg.promptContentIdentity ?? fallbackPromptContentIdentity
export const promptRequestMessagesFromEvent = sessionControllerPkg.promptRequestMessagesFromEvent ?? fallbackPromptRequestMessagesFromEvent
export const promptRequestVerdict = sessionControllerPkg.promptRequestVerdict ?? fallbackPromptRequestVerdict

export const missingDirectReplyRequestId = agentLoopPkg.missingDirectReplyRequestId ?? fallbackMissingDirectReplyRequestId
export const scheduleDirectRecoveryIndex = agentLoopPkg.scheduleDirectRecoveryIndex ?? fallbackScheduleDirectRecoveryIndex
export const assessScheduleDirectRecovery = agentLoopPkg.assessScheduleDirectRecovery ?? fallbackAssessScheduleDirectRecovery
