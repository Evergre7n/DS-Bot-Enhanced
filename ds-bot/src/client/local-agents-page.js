// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// The Local agents page: the agent CLIs found on this machine and the custom
// ACP agents the user added. A Bot runs on one of these when the user chooses it:
// on the Create Bot form, or later under Runs on in the Bot's settings.
import { createElement as h, useEffect, useState } from 'react'
import { AgentLogo, shortVersion } from './agent-cards.js'
import { cleanAgentDisplayName, hasCustomMiniMaxAgent, rememberCustomAgentClis } from './agent-routes.js'
import { PlusIcon, TrashIcon } from './icons.js'
import { call } from './api.js'
import { t } from './i18n.js'
import { formatContextWindow } from '../shared/context-window.js'


export function formatAgentArgs(list) {
  return (list ?? []).map(arg => {
    const s = String(arg ?? '')
    return /[\s"]/.test(s) ? `"${s.replace(/["\\]/g, '\\$&')}"` : s
  }).join(' ')
}

export function tokenizeAgentArgs(raw) {
  const input = String(raw ?? '')
  const tokens = []
  let current = ''
  let quote = null
  let tokenStarted = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote !== null) {
      if (ch === '\\' && i + 1 < input.length && (input[i + 1] === quote || input[i + 1] === '\\')) {
        current += input[i + 1]
        i += 1
      } else if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      tokenStarted = true
      continue
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        tokens.push(current)
        current = ''
        tokenStarted = false
      }
      continue
    }
    current += ch
    tokenStarted = true
  }
  if (tokenStarted) tokens.push(current)
  return tokens.filter(Boolean)
}

function AgentForm({ initial, submit, close }) {
  const [name, setName] = useState(initial?.name ?? '')
  const [command, setCommand] = useState(initial?.command ?? '')
  const [args, setArgs] = useState(formatAgentArgs(initial?.args))
  const [contextWindow, setContextWindow] = useState(formatContextWindow(initial?.contextWindow))
  const [error, setError] = useState('')
  const save = () => {
    const trimmedWin = contextWindow.trim()
    const payload = {
      name,
      command,
      args: tokenizeAgentArgs(args),
      contextWindow: trimmedWin === '' ? null : trimmedWin,
    }
    submit(payload).then(() => close()).catch(failure => setError(failure?.message ?? String(failure)))
  }
  return h('div', { className: 'bt-set-form' },
    h('label', { className: 'bt-set-field' }, h('span', null, t('Name')), h('input', { className: 'bt-input', value: name, autoFocus: true, onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' }, h('span', null, t('Command')), h('input', { className: 'bt-input bt-la-code-input', value: command, placeholder: 'my-agent', spellCheck: false, onChange: event => setCommand(event.target.value) })),
      h('label', { className: 'bt-set-field' }, h('span', null, t('Arguments')), h('input', { className: 'bt-input bt-la-code-input', value: args, placeholder: 'acp', spellCheck: false, onChange: event => setArgs(event.target.value) }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Context window (optional)')),
      h('input', {
        className: 'bt-input bt-la-code-input',
        value: contextWindow,
        placeholder: t('Default 200K (e.g. 128K, 256K, 1M)'),
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => setContextWindow(event.target.value),
      })),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: save }, t('Save'))))
}

function LocalAgentContextWindow({ agent, onAction }) {
  const initialText = formatContextWindow(agent.contextWindow)
  const [text, setText] = useState(initialText)
  const [busy, setBusy] = useState(false)
  useEffect(() => { setText(formatContextWindow(agent.contextWindow)) }, [agent.contextWindow, agent.route])
  if (typeof onAction !== 'function') return null
  const commit = (raw) => {
    if (busy) return
    setBusy(true)
    Promise.resolve(onAction('local-agent-context-window', { route: agent.route, contextWindow: raw === '' ? null : raw }))
      .finally(() => setBusy(false))
  }
  const placeholder = agent.detectedContextWindow
    ? t('Desktop tier {size}', { size: formatContextWindow(agent.detectedContextWindow) })
    : t('Default 200K')
  const dirty = text.trim() !== initialText
  return h('div', {
    className: 'bt-la-ctx-row',
    style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginTop: '6px' },
  },
  h('span', { className: 'bt-set-hint', style: { fontSize: '12px' } }, t('Context window')),
  h('input', {
    className: 'bt-input bt-la-code-input',
    style: { width: '132px', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box', height: '26px', fontSize: '12px', padding: '0 8px' },
    'aria-label': t('{name} context window', { name: agent.name }),
    placeholder,
    value: text,
    disabled: busy,
    spellCheck: false,
    autoComplete: 'off',
    onChange: event => setText(event.target.value),
    onKeyDown: (event) => { if (event.key === 'Enter' && dirty) commit(text.trim()) },
  }),
  dirty ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => commit(text.trim()) }, t('Save')) : null,
  agent.contextWindow ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { setText(''); commit('') } }, t('Reset')) : null)
}

const AGY_DESKTOP_STATUS = new Map([
  ['unmatched', 'The desktop account is not authorized in either slot.'],
  ['signed-out', 'Antigravity Desktop is signed out.'],
  ['unavailable', 'Desktop sign-in status is unavailable.'],
  ['switching', 'Switching AGY CLI to the desktop account…'],
  ['sign-in-required', 'Run agy acp --login to authorize the desktop account in AGY CLI.'],
  ['deferred', 'The desktop account switch is deferred.'],
])

function AgyAccountSlots({ agyAccounts, onAction }) {
  const [busy, setBusy] = useState(false)
  const [signingIn, setSigningIn] = useState(null)
  const openSlot = agyAccounts.slots.some(item => !item.saved)
  const desktopStatus = AGY_DESKTOP_STATUS.get(agyAccounts.desktopState)
  const act = (endpoint, slot) => {
    if (busy) return
    setBusy(true)
    if (endpoint === 'local-agent-agy-login-slot') setSigningIn(slot)
    Promise.resolve(onAction(endpoint, { slot })).finally(() => { setBusy(false); setSigningIn(null) })
  }
  return h('div', { className: 'bt-la-agy-slots' },
    h('div', { className: 'bt-la-agy-grid' },
      agyAccounts.slots.map(item => {
        const canSwitch = typeof onAction === 'function' && item.saved && !item.active
        const canLogin = typeof onAction === 'function' && agyAccounts.manualOnly === true
        const canSave = typeof onAction === 'function' && agyAccounts.signedIn === true
          && (!item.saved || (!item.active && agyAccounts.activeSlot === null))
        return h('div', { key: item.slot, className: 'bt-la-agy-slot', 'data-active': item.active ? '' : undefined },
          h('div', { className: 'bt-la-agy-meta' },
            h('strong', null, `${t('Account slot')} ${item.slot}`),
            item.active ? h('span', null, t('Active slot')) : null,
            item.saved && item.slot === agyAccounts.desktopSlot ? h('span', null, t('Desktop account')) : null,
            item.inCooldown ? h('span', { className: 'bt-la-agy-cooldown' }, t('429 cooldown')) : null,
            item.needsLogin ? h('span', { className: 'bt-la-agy-cooldown' }, t('Sign-in needed')) : null),
          item.saved && item.email ? h('span', { className: 'bt-la-agy-email', dir: 'ltr' }, item.email) : null,
          !item.saved ? h('span', { className: 'bt-set-hint' }, t('Empty slot')) : null,
          canSwitch || canSave || canLogin ? h('div', { className: 'bt-la-agy-meta' },
            canSwitch ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              'aria-label': t('Switch to slot {slot}', { slot: item.slot }),
              disabled: busy,
              onClick: () => act('local-agent-agy-switch-slot', item.slot),
            }, t('Switch')) : null,
            canSave ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              'aria-label': t('Save current account to slot {slot}', { slot: item.slot }),
              disabled: busy,
              onClick: () => act('local-agent-agy-save-slot', item.slot),
            }, t('Save current')) : null,
            canLogin ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              'aria-label': t('Sign in to slot {slot}', { slot: item.slot }),
              disabled: busy,
              onClick: () => act('local-agent-agy-login-slot', item.slot),
            }, t('Sign in')) : null) : null)
      })),
    desktopStatus ? h('span', { className: 'bt-set-hint', role: 'status' }, t(desktopStatus)) : null,
    agyAccounts.desktopState ? h('span', { className: 'bt-set-hint' },
      t('AGY CLI follows a saved desktop account when the desktop sign-in changes or the CLI is signed out. Manual switches and 429 cooldowns still apply.')) : null,
    signingIn ? h('span', { className: 'bt-set-hint', role: 'status' }, t('Finish signing in in the browser…')) : null,
    agyAccounts.manualOnly ? h('span', { className: 'bt-set-hint' },
      t('Use Sign in on a slot to authorize its Google account in the browser. DS Bot switches accounts only when you switch here or when a 429 cooldown fails over.')) : null,
    !agyAccounts.manualOnly && openSlot && agyAccounts.desktopState !== 'sign-in-required' ? h('span', { className: 'bt-set-hint' },
      t('To add an account, run agy acp --login, then save it in an empty slot.')) : null)
}

// A detected agent's row: logo, name + version, path, and sign-in state. An agent
// that is already signed in or has no sign-in command of its own shows no Sign in
// button; when clicked, the copy result is always visible (#1083).
export function AgentSignInRow({ agent, onAction }) {
  const [note, setNote] = useState(null)
  const copy = () => {
    const done = copied => setNote({ copied, command: agent.signIn })
    try {
      const writing = navigator.clipboard?.writeText(agent.signIn)
      if (writing === undefined) { done(false); return }
      void Promise.resolve(writing).then(() => done(true), () => done(false))
    } catch {
      done(false)
    }
  }
  const version = shortVersion(agent.version)
  const canSignIn = Boolean(agent.signIn) && agent.signedIn !== true
  const status = agent.signedIn === true ? t('Signed in') : agent.signedIn === false ? t('Not signed in') : null
  const message = note === null ? null : h('span', {
    className: note.copied ? 'bt-note bt-la-note' : 'bt-note bt-la-note bt-danger',
    role: note.copied ? 'status' : 'alert',
  }, note.copied
    ? t('Sign-in command copied. Run it in a terminal: {command}', { command: note.command })
    : t('Could not copy the sign-in command. Run this in a terminal: {command}', { command: note.command }))
  const displayName = cleanAgentDisplayName(agent.name)
  const hasAgySlots = agent.agyAccounts?.supported && Array.isArray(agent.agyAccounts.slots)
  return h('div', { className: hasAgySlots ? 'bt-set-row bt-la-row bt-la-agy-row' : 'bt-set-row bt-la-row' },
    h(AgentLogo, { route: agent.route, name: displayName, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' },
        h('span', { className: 'bt-la-name' }, displayName),
        version ? h('span', { className: 'bt-la-ver' }, version) : null),
      agent.path ? h('span', { className: 'bt-la-path' }, agent.path) : null,
      h(LocalAgentContextWindow, { agent, onAction }),
      message),
    status !== null || canSignIn ? h('div', { className: 'bt-set-control bt-la-actions' },
      status !== null ? h('span', { className: 'bt-la-state', 'data-state': String(agent.signedIn) },
        h('i', { className: 'bt-cli-dot', 'aria-hidden': true }), status) : null,
      canSignIn ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Copies the sign-in command'), onClick: copy }, t('Sign in')) : null) : null,
    hasAgySlots ? h(AgyAccountSlots, { agyAccounts: agent.agyAccounts, onAction }) : null)
}

// 仅查看设置页已有的回执，不启动命令，也不改变权限。
export function CommandHealth({ agent }) {
  if (typeof agent.modelListSeen !== 'boolean') return null
  const last = agent.commandCheck?.last
  const failures = agent.commandCheck?.coreFailures
  const model = !agent.available ? t('ACP unavailable') : agent.modelListSeen ? t('Models listed') : t('ACP registered')
  const command = last === 'ok' ? t('Last command · exit code 0')
    : last === 'nonzero' ? t('Last command failed')
      : last === 'core' ? t('Windows Core launch failed') : t('Command unverified')
  return h('details', { className:'bt-set-hint', style:{ overflowWrap:'anywhere' } },
    h('summary', { style:{ cursor:'pointer' } }, model, ' · ', command),
    h('div', null, t('Results cover this adapter since startup. Permissions can vary by workspace.')),
    Number.isSafeInteger(failures) && failures > 0
      ? h('div', null, t('Windows Core launch failures · {count}', { count: failures }), ' · ',
        h('a', { href:'https://developers.openai.com/codex/windows/', target:'_blank', rel:'noopener noreferrer' }, t('Codex on Windows')))
      : null,
    h('div', null, t('For a manual check, use the same adapter and permissions in an empty test folder. Run a local echo command and check the exit code.')))
}

export function LocalAgentsPage({ run, Row }) {
  const [view, setView] = useState(null)
  const [editing, setEditing] = useState(null) // 'new' | agent.id
  const [armedRemove, setArmedRemove] = useState(null)
  // run() reports a failure and resolves to whether it worked, so the page's
  // data is taken from the call itself.
  const load = (endpoint, payload) => run(call(endpoint, { ...payload, settings: true }).then(setView))
  const refresh = () => load('local-agent-refresh')
  useEffect(() => { void load('local-agents') }, [])
  if (view === null) return null
  if (view.available === false) return h('p', { className: 'bt-set-hint' }, t('This DSH cannot register local agent routes.'))
  rememberCustomAgentClis(view.custom)
  const hideBuiltinMiniMax = hasCustomMiniMaxAgent(view.custom)
  const detectedAgents = hideBuiltinMiniMax
    ? view.detected.filter(agent => agent.route !== 'local-minimax-code')
    : view.detected
  return [
    h('section', { key: 'found', className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Detected agents')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: refresh }, t('Refresh'))),
      h('div', { className: 'bt-set-card' },
        detectedAgents.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No agent CLIs found'))) : null,
        detectedAgents.map(agent => h(AgentSignInRow, { key: agent.route, agent, Row, onAction: (ep, body) => load(ep, body) })))),
    h('section', { key: 'custom', className: 'bt-set-section' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Custom agents')),
        editing === 'new' ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'aria-label': t('Add agent'), 'data-tour': 'la-add', onClick: () => { setArmedRemove(null); setEditing('new') } }, h(PlusIcon), t('Add agent'))),
      h('div', { className: 'bt-set-card' },
        view.custom.length === 0 && editing !== 'new'
          ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('ACP-compatible agents, added by command.')))
          : null,
        view.custom.map(agent => (editing === agent.id
          ? h(AgentForm, { key: agent.id, initial: agent, close: () => setEditing(null), submit: payload => call('local-agent-update', { id: agent.id, ...payload }).then(() => load('local-agents')) })
          : h('div', { key: agent.id, className: 'bt-set-row bt-la-row' },
            h(AgentLogo, { route: agent.route, name: cleanAgentDisplayName(agent.name), command: agent.command, args: agent.args, size: 32, className: 'bt-cli-logo bt-la-logo' }),
            h('div', { className: 'bt-set-copy bt-la-copy' },
              h('span', { className: 'bt-la-head' },
                h('span', { className: 'bt-la-name' }, cleanAgentDisplayName(agent.name)),
                agent.contextWindow ? h('span', { className: 'bt-la-ver' }, formatContextWindow(agent.contextWindow)) : null),
              h(LocalAgentContextWindow, { agent, onAction: (ep, body) => load(ep, body) }),
              h(CommandHealth, { agent })),
            h('div', { className: 'bt-set-control bt-la-actions' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setArmedRemove(null); setEditing(agent.id) } }, t('Edit')),
              h('button', {
                type: 'button',
                className: armedRemove === agent.id ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm bt-danger',
                'aria-label': armedRemove === agent.id ? t('Click again to remove') : t('Remove'),
                onClick: () => {
                  if (armedRemove !== agent.id) { setArmedRemove(agent.id); return }
                  setArmedRemove(null)
                  void run(call('local-agent-remove', { id: agent.id })).then(() => load('local-agents'))
                },
                onBlur: () => { if (armedRemove === agent.id) setArmedRemove(null) },
              }, armedRemove === agent.id ? t('Remove?') : h(TrashIcon)))))),
        editing === 'new'
          ? h(AgentForm, { key: 'new', close: () => setEditing(null), submit: payload => call('local-agent-add', payload).then(() => load('local-agents')) })
          : null)),
  ]
}
