// What went wrong in this browser, for Settings → Feedback and the report it builds.
// Calls whose failures the interface swallows (polls, previews) still land here.
import { t, language } from './i18n.js'

const MAX = 30
// The same failure again within this window bumps a count instead of a new line.
const REPEAT_MS = 5 * 60 * 1000
const entries = []
// An API failure is noted where it happens; the menu or form that shows it must not add it again.
const noted = new WeakSet()
export const markNoted = (error) => {
  if (error !== null && typeof error === 'object') noted.add(error)
  return error
}

// 仅桌面主窗口发送无载荷事件，不读取异常、路径或拒绝原因。
let signalingUiError = false
function signalUiError(kind) {
  if (signalingUiError) return
  signalingUiError = true
  try {
    if (!globalThis.dsBotApp) return
    window.dispatchEvent(new Event(`ds-bot:ui-error-${kind}`))
  } catch { /* 诊断失败不影响原反馈或触发递归 */ }
  finally { signalingUiError = false }
}

export function observeUiErrors() {
  if (!globalThis.dsBotApp) return
  const failed = event => signalUiError(event.target === window ? 'WINDOW' : 'RESOURCE')
  const rejected = () => signalUiError('REJECTION')
  const capture = { capture: true }
  window.addEventListener('error', failed, capture)
  window.addEventListener('unhandledrejection', rejected, capture)
  signalUiError('ATTACHED')
  return () => {
    window.removeEventListener('error', failed, capture)
    window.removeEventListener('unhandledrejection', rejected, capture)
    signalUiError('DETACHED')
  }
}

export function noteClientError(where, error) {
  if (error !== null && typeof error === 'object') {
    if (noted.has(error)) return
    noted.add(error)
  }
  signalUiError('CLIENT')
  const message = String(error?.message ?? error ?? 'error').slice(0, 300)
  const code = typeof error?.code === 'string' ? error.code : undefined
  const text = `${where}: ${message}`
  const now = Date.now()
  const last = entries.at(-1)
  if (last && last.text === text && now - last.time < REPEAT_MS) {
    last.time = now
    last.count = (last.count ?? 1) + 1
    return
  }
  entries.push({ time: now, level: 'error', text, ...(code ? { code } : {}) })
  if (entries.length > MAX) entries.splice(0, entries.length - MAX)
}

// A catch handler that keeps the failure without bothering the user.
export const quietly = where => error => noteClientError(where, error)

export const clearClientErrors = () => { entries.length = 0 }

export const clientErrors = () => entries.map(entry => (entry.count > 1 ? { ...entry, text: `${entry.text} (×${entry.count})` } : { ...entry }))

export function clientFacts() {
  return {
    surface: window.dshDesktop ? 'DSH Desktop' : 'DSH Web',
    language: language(),
    userAgent: navigator.userAgent,
  }
}

// Short words for the provider-neutral failure codes of DSH's LLM layer.
const FAILURES = {
  MISSING_CREDENTIAL: 'The model has no API key',
  INVALID_CREDENTIAL: 'The API key is not in the right format',
  AUTH: 'The API key was rejected',
  CONTENT_POLICY: 'The model service blocked the content',
  QUOTA: 'The account is out of quota',
  ACCOUNT_QUOTA: 'The account is out of quota',
  ACCOUNT_SIGN_IN_REQUIRED: 'The DeepSeek account needs a sign-in',
  ACCOUNT_SIGNED_OUT: 'The DeepSeek account is signed out',
  ACCOUNT_TOKEN_INVALID: 'The DeepSeek account sign-in has expired',
  RATE_LIMIT: 'Too many requests to the model',
  CONTEXT_WINDOW_EXCEEDED: 'The conversation is too long for the model',
  INVALID_REQUEST: 'The model service refused the request',
  SERVER: 'The model service failed',
  TIMEOUT: 'The model took too long to answer',
  TURN_ABORTED_BY_USER: 'Task was stopped',
  REMOTE_PROCESS_EXIT_NONZERO: 'Remote or child process exited with error',
  LOCAL_AGENT_NETWORK_DISCONNECTED: 'Network connection disconnected',
  EXECUTION_STALLED_TIMEOUT: 'Execution stalled (no active child process)',
  ACP_PROGRESS_TIMEOUT: 'Execution timed out',
  DIRECT_RECOVERY_REVIEW_REQUIRED: 'Earlier work requires recovery review. Check its recorded result before continuing.',
  TRANSPORT: 'Could not reach the model service',
  MODEL_SWITCH_COMPACTION_FAILED: "The conversation could not be compacted for the model switch",
  SESSION: 'Its group conversation could not open',
  SESSION_RESET: 'Its group conversation could not open, so it starts a new one next time',
}

// The short words for a known code, or undefined.
export const knownFailure = code => (Object.hasOwn(FAILURES, code ?? '') ? t(FAILURES[code]) : undefined)

export function failureLabel(code, message) {
  return knownFailure(code) ?? (message || code || t('Unknown error'))
}

// GitHub refuses very long addresses; past this the diagnostics go by the clipboard.
const URL_LIMIT = 7000
export const WHAT_MAX = 2000
const PASTE_NOTE = 'DS Bot copied the diagnostics to the clipboard. Paste them here.'
const REST_NOTE = 'The recent errors do not fit in the link. DS Bot copied the diagnostics to the clipboard: paste them below this line.'

export function issueUrl(base, { what = '', diagnostics }) {
  const text = what.trim().slice(0, WHAT_MAX)
  const title = text.split('\n')[0].slice(0, 80)
  const build = body => `${base}?${new URLSearchParams({ template: 'bug.yml', ...(title ? { title } : {}), ...(text ? { what: text } : {}), diagnostics: body })}`
  const full = build(diagnostics)
  if (full.length <= URL_LIMIT) return { url: full, inline: true }
  // The versions table leads the report and stays short; only the errors make it
  // long, and a report that lost the versions is hard to act on.
  const facts = build(`${diagnostics.split('\n\n')[0]}\n\n${REST_NOTE}`)
  return { url: facts.length <= URL_LIMIT ? facts : build(PASTE_NOTE), inline: false }
}
