import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'
import { initialRating, REVIEW_TEXT_LIMIT, taskScore } from '../shared/board-stats.js'
import { bucket, dateLabel, dateTimeLocal, deliveryNames, duration, phase, phaseNames, priorityNames, progressText, staleAfter } from './board-view.js'

const events = {
  'report-progress': 'Progress needed', 'report-delivery': 'Delivery needed', progress:'Progress reported',
  score:'Rating updated', offer: 'Assigned', register: 'Registered', start: 'Started', step: 'Checklist updated', submit: 'Submitted',
  rework: 'Return for revision', accept: 'Accepted', complete: 'Completed by the bot', release:'Decision recorded', block: 'Blocked', resume: 'Resumed', waive: 'Optional',
  checkpoint: 'Checkpoint', plan: 'Checklist', decline: 'Declined', append: 'Added requirement',
  dependency: 'Dependency', edit: 'Details updated', pause: 'Pause task', unpause: 'Resume task', cancel: 'Cancel task',
  delivered: 'Delivered', sent: 'Sent', failed: 'Send failed', stopped: 'Stopped', unsupported: 'Unsupported',
  'rework-sent': 'Revision requested', 'remind-sent': 'Reminder sent', remind: 'Send reminder',
  'remind-failed': 'Send failed', 'rework-failed': 'Send failed', link: 'Linked records',
  'awaiting-conclusion': 'Waiting for the final message', unverified: 'Unconfirmed',
}
const recordNames = {
  background:'Linked background job', group_todo:'Group checklist item', group_task:'Linked group task',
  schedule:'Linked schedule', message:'Original message', assignment:'Assigned work',
}
const commands = {
  accept: 'Accept delivery', rework: 'Return for revision', remind: 'Send reminder', pause: 'Pause task',
  cancel: 'Cancel task', unpause: 'Resume task', release: 'Record decision',
}
const commandHelp = {
  accept: 'Accept the latest delivery and close this task?',
  rework: 'Send the reason to the owner and reopen this task?',
  remind: 'Send a reminder to the owner of this task?',
  pause: 'Request a checkpoint for this task only?',
  unpause: 'Allow this task to continue at the next opportunity?',
  cancel: 'Request cancellation of this task only?',
  release: 'Record your decision and release this task? Tool permissions stay unchanged.',
}
const cssButton = (text, onClick, cls = '', disabled = false) =>
  h('button', { type: 'button', className: cls, disabled, onClick }, text)
const item = (name, value) => h('div', { className: 'bt-board-kv' }, h('dt', null, t(name)), h('dd', null, value))
const section = (title, ...body) => h('section', { className: 'bt-board-part' }, h('h4', null, t(title)), ...body)
const botName = (roster, id) => id === 'user-delegated' ? t('User-delegated review') : id === 'user' || !id ? t('You') : id === 'host' ? 'DS Bot' : (roster.byId[id]?.name || t('Former Bot'))
const field = (title, control) => h('label', { className: 'bt-board-field' }, h('span', null, t(title)), control)
const option = (id, text) => h('option', { key: id, value: id }, text)
const idFor = () => 'board-' + crypto.randomUUID()

function NewTask({ roster, scope, draft, setDraft, perform, busy, choose, close }) {
  const [preview, show] = useState(false)
  const value = draft ?? { title: '', criteria: '', botId: scope.botId ?? '' }
  const change = (key, content) => setDraft({ ...value, [key]: content, requestId: idFor() })
  const target = roster.byId[value.botId]
  const complete = value.title.trim() && value.criteria.trim() && target
  const dispatch = () => perform('board-dispatch', { ...value, confirmed: true }, card => {
    setDraft(null)
    choose(card.id)
  })
  return h('div', { className: 'bt-board-form' },
    h('p', { className: 'bt-board-sub' }, preview ? t('Dispatch sends this task in a private chat.') : t('Nothing is sent until you preview and dispatch.')),
    preview
      ? h('div', { className: 'bt-board-preview' },
          h('span', null, t('Owner'), ' · ', target?.name), h('h3', null, value.title),
          section('Acceptance criteria', h('p', null, value.criteria)))
      : h('div', { className: 'bt-board-form' },
          field('Owner', h('select', { value: value.botId, onChange: e => change('botId',e.target.value) },
            option('', t('Select a Bot')), ...roster.bots.map(b => option(b.id,b.name)))),
          field('Delivery goal', h('textarea', { value: value.title, maxLength: 200, rows: 3, onChange: e => change('title',e.target.value), required: true })),
          field('Acceptance criteria', h('textarea', { value: value.criteria, maxLength: 4000, rows: 6, onChange: e => change('criteria',e.target.value), required: true }))),
    h('div', { className: 'bt-board-controls' },
      preview ? cssButton(t('Back'), () => show(false), '', busy) : cssButton(t('Keep draft'), close),
      preview ? cssButton(t('Dispatch'), dispatch, 'bt-board-primary', !complete || busy)
        : cssButton(t('Preview'), () => show(true), 'bt-board-primary', !complete || busy)),
    !preview && draft ? cssButton(t('Discard draft'), () => setDraft(null), 'bt-board-quiet', busy) : null)
}

function EditMeta({ card, act, busy, now }) {
  const [priority, prioritySet] = useState(card.priority)
  const [due, dueSet] = useState(dateTimeLocal(card.dueAt))
  const [notes, notesSet] = useState(card.notes ?? '')
  const [importance, setImportance] = useState(String(card.scoreOverride?.importance ?? ''))
  const [urgency, setUrgency] = useState(String(card.scoreOverride?.urgency ?? ''))
  const valid = v => v === '' || (/^[0-9]{1,3}$/.test(v) && Number(v) <= 100)
  const invalid = !valid(importance) || !valid(urgency)
  const changes = {}
  if (priority !== card.priority) changes.priority = priority
  if (due !== dateTimeLocal(card.dueAt)) changes.dueAt = due ? new Date(due).getTime() : null
  if (notes !== (card.notes ?? '')) changes.notes = notes
  if (card.ranking && !invalid) {
    for (const [key,value] of Object.entries({ importance,urgency })) {
      if (changes.priority || value !== String(card.scoreOverride?.[key] ?? '')) changes[key] = value === '' ? null : Number(value)
    }
  }
  const dirty = Object.keys(changes).length > 0
  const save = () => act('edit',changes)
  const defaults = card.rating ?? initialRating(priority)
  const preview = taskScore({ ...card, ...changes, priority, scoreOverride:{
    importance:importance !== '' && valid(importance) ? Number(importance) : defaults.importance,
    urgency:urgency !== '' && valid(urgency) ? Number(urgency) : defaults.urgency,
  } },now)
  const selectPriority = e => {
    prioritySet(e.target.value)
    const preset = initialRating(e.target.value)
    setImportance(String(preset.importance))
    setUrgency(String(preset.urgency))
  }
  const scoreInput = (label,key,value,set) => field(label,h('input',{
    inputMode:'numeric', type:'text', autoComplete:'off', value, placeholder:String(defaults[key]),
    'aria-invalid':!valid(value), title:t('Enter whole numbers from 0 to 100'),
    onChange:e => set(e.target.value),
  }))
  return h('div', { className: 'bt-board-meta' },
    h('div', { className: 'bt-board-pair' },
      field('Priority', h('select', { value: priority, onChange: selectPriority },
        ...Object.entries(priorityNames).map(([id,name]) => option(id,t(name))))),
      field('Due date', h('input', { type: 'datetime-local', value: due, onChange: e => dueSet(e.target.value) }))),
    card.ranking ? h('details', {className:'bt-board-rating'},
      h('summary',null,t('Priority score'),' ',h('b',null,invalid ? '—' : preview.score),' / 100',
        h('span',null,t(importance || urgency ? 'Your rating' : card.rating?.automatic || !card.rating ? 'Initial rating' : 'Bot rating'))),
      h('div',{className:'bt-rating-pair'},
        scoreInput('Importance','importance',importance,setImportance),
        scoreInput('Urgency','urgency',urgency,setUrgency)),
      invalid ? h('small',{role:'alert'},t('Enter whole numbers from 0 to 100')) :
        h('small', { 'aria-live':'polite' }, t('Importance'),' ',preview.importance,' × 60% + ',
          t('Urgency'),' ',preview.urgency,' × 40% = ',preview.score),
      preview.urgency > preview.baseUrgency ? h('small',null,t('Deadline boost'),' · ',preview.baseUrgency,' → ',preview.urgency) : null,
      importance || urgency ? cssButton(t('Use Bot rating'),() => { setImportance(''); setUrgency('') },'bt-board-link',busy) : null) : null,
    field('Private notes', h('textarea', { rows: 2, value: notes, maxLength: 4000, onChange: e => notesSet(e.target.value) })),
    dirty || invalid ? cssButton(t('Save changes'), save, 'bt-board-soft', busy || invalid) : null)
}

function Execution({ card, busy, act, roster }) {
  const [confirmation, set] = useState(null)
  const [reason, explain] = useState('')
  const submit = () => act(confirmation.action, { reason, confirmed: true, deliveryId: confirmation.deliveryId,
    ...(confirmation.action === 'release' ? { heldSince:confirmation.heldSince } : {}) },
    () => { set(null); explain('') })
  const ask = action => {
    explain('')
    set({ action, deliveryId: card.deliveries.at(-1)?.id, heldSince:card.blockage?.at })
  }
  if (card.command) return h('p', { role: 'status' }, t('Awaiting delivery confirmation'))
  const revision = card.deliveries.at(-1)?.id
  if (confirmation) {
    const { action, deliveryId } = confirmation
    const tooLong = action === 'rework' && reason.length > REVIEW_TEXT_LIMIT
    const explainAction = action === 'rework' || action === 'release'
    const changed = revision !== deliveryId || action === 'release' && confirmation.heldSince !== card.blockage?.at
    return h('div', { className: 'bt-board-confirm' },
      h('b', null, t(commandHelp[action])),
      ['rework','remind'].includes(action) ? h('small', null, botName(roster,card.botId),
        card.roomId ? ' · ' + (roster.roomsById[card.roomId]?.name || t('Group chat')) : '') : null,
      explainAction ? field(action === 'release' ? 'Decision' : 'Reason', h('textarea', { value: reason, rows: 4, required: true,
        maxLength: action === 'release' ? 2048 : undefined, 'aria-invalid': tooLong || undefined,
        onChange: e => explain(e.target.value) })) : null,
      tooLong ? h('span', { role: 'alert' }, t('Shorten the reason to continue.'), ' ', reason.length, ' / ', REVIEW_TEXT_LIMIT) : null,
      changed ? h('span', { role: 'alert' }, t('The delivery has changed. Review it again.')) : null,
      h('div', { className: 'bt-board-controls' },
        cssButton(t('Back'), () => set(null), '', busy),
        cssButton(t(commands[action]), submit, action === 'cancel' ? 'bt-board-destructive' : 'bt-board-primary',
          busy || changed || tooLong || (explainAction && !reason.trim()))))
  }
  const button = (action, cls) => cssButton(t(commands[action]), () => ask(action), cls, busy)
  if (card.selfCompleted && card.status === 'done') {
    return h('div', { className:'bt-board-controls' }, button('rework'))
  }
  return h('div', { className: 'bt-board-controls' },
    card.status === 'review' && !card.issuerId && !card.control ? button('accept','bt-board-primary') : null,
    card.status === 'review' && !card.issuerId && !card.control ? button('rework') : null,
    ['doing','blocked'].includes(card.status) && !card.control && ['user','approval'].includes(card.blockage?.kind)
      ? button('release','bt-board-primary') : null,
    card.status !== 'paused' && !card.control ? button('remind') : null,
    card.status === 'paused' || card.control?.type === 'pause' ? button('unpause') : !card.control ? button('pause') : null,
    !card.control ? button('cancel','bt-board-danger') : null)
}

function EvidenceDetail({ proof }) {
  if (proof.pending) return h('small', { role:'status' }, t('Loading…'))
  if (!proof.available) return h('small', { role:'status' }, t('Evidence unavailable'))
  if (proof.kind !== 'file') return h('p', { className:'bt-board-origin' }, proof.text)
  const attrs = f => Number(f.bytes).toLocaleString() + ' B · ' + dateLabel(f.mtimeMs)
  return h('div', { className:'bt-board-file',role:'status' },
    h('strong', { className:proof.changed ? 'bt-board-alert' : '' }, t(proof.changed ? 'File metadata changed' : 'File metadata matches')),
    h('code', null, proof.path),
    h('span', null, t('Current file'), ' · ', attrs(proof)),
    proof.changed ? h('span', null, t('At submission'), ' · ', attrs(proof.original)) : null)
}
function Evidence({ delivery, inspect, proof }) {
  return h('article', { className: 'bt-board-delivery' },
    h('small', null, dateLabel(delivery.at), delivery.acceptedAt ? ' · ' +
      t(delivery.acceptedBy === 'user-delegated' ? 'User-delegated review' : 'Accepted') : null),
    h('p', null, delivery.summary),
    ...delivery.steps.map((step, i) => h('div', { className: 'bt-board-outcome', key: i }, step.text, ' · ', step.outcome)),
    ...delivery.evidence.map((value,i) => h('div',{ key: 'e' + i, className: 'bt-board-proof' },
      /^https?:\/\//iu.test(value) ? h('a', { href: value, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' }, value)
        : value.startsWith('message:') ? cssButton(t('View conclusion'),() => inspect(delivery.id, value),'bt-board-link')
          : cssButton(value.slice(5),() => inspect(delivery.id, value),'bt-board-link'),
      proof?.deliveryId === delivery.id && proof.value === value ? h(EvidenceDetail, { proof }) : null)),
    delivery.reason ? h('div', { className: 'bt-board-alert' }, t('Revision requested'), ' · ', delivery.reason) : null)
}
// 续办资格和任务状态是两件事。仅在详情说明下一步，不向卡面添加字段。
const followUpLabels = {
  verify:'Verify the original assignment', session:'Verify the conversation', closeout:'Waiting for turn results',
  parent:'Check the parent task', linked:'Handled by a linked task', isolated:'Isolated assignment',
  recovery:'Recovery under review', unassigned:'Assignment needed', held:'Review pending conditions',
  intake:'Awaiting pickup', scheduled:'Recheck', waiting:'Recheck', decision:'Waiting for a decision',
  running:'Follow-up in progress', stopped:'Follow-up stopped', reserved:'Awaiting confirmation',
  proof:'Waiting for the final message',
}
export function followUpText(card) {
  const state=card.followUp
  if (!state || card.control || card.command || card.recoveryQueued || card.recoveryPending ||
      card.needsCloseout || card.noticeReview || card.stoppedRequired || card.proposal ||
      ['pending','paused','ended','done','cancelled'].includes(card.status)) return
  const label = state.state==='ready'
    ? ['resolve','coordinate'].includes(state.kind) ? 'Waiting for coordination'
      : state.kind==='review' ? 'Waiting for an available reviewer' : 'Waiting for an available seat'
    : Object.hasOwn(followUpLabels,state.state) ? followUpLabels[state.state] : undefined
  if (!label || state.state==='waiting' && card.blockage?.reviewAt) return
  return t(label) + (state.at && state.at!==card.blockage?.reviewAt ? ' · '+dateLabel(state.at) : '')
}
export function ParentProgress({ activity }) {
  if (!activity) return null
  const reasons = [
    [activity.blocked, phaseNames.blocked], [activity.paused, phaseNames.paused],
    [activity.reviewing, phaseNames.review], [activity.stopped, 'Stopped'],
  ].filter(([count]) => count).map(([count,key]) => t(key) + ' ' + count)
  return h('details', { className:'bt-board-part' },
    h('summary', null, t('Required subtasks remaining'), ' ', activity.remaining, '/', activity.required,
      reasons.length ? ' · ' + reasons.join(' · ') : null),
    h('dl', null, item('Owner progress',dateLabel(activity.ownerAt)),
      item('Subtask progress',dateLabel(activity.childAt)),
      item('Latest submission',dateLabel(activity.deliveryAt)),
      item('Latest acceptance',dateLabel(activity.acceptedAt)),
      item('Latest issue',dateLabel(activity.issueAt))))
}

function CardBody({ data, roster, actions, choose, now, canChange, act, busy, inspect, proof, page, icon }) {
  const { origin, card } = data
  const live = bucket(card) !== 'archive'
  const parent = card.parentId
  const reviewer = botName(roster,card.issuerId)
  const due = card.dueAt && card.dueAt < now && live
  const last = card.runs?.at(-1)
  const run = last?.recovery ?? last
  const report = card.status === 'doing' && !card.control && card.reportDue
  const followUp = live ? followUpText(card) : undefined
  const ordinary = card.steps.length
  const assigned = card.dependencies.length
  const deliveryPage = card.history?.deliveries
  const previousDelivery = deliveryPage && deliveryPage.end !== deliveryPage.total
  function pages(name) {
    const range = card.history?.[name]
    if (!range || range.total <= range.size) return null
    const { start, end, total, size } = range
    return h('div', { className:'bt-board-pages', 'data-history':name },
      h('button', { type:'button', disabled:busy || end === total, 'aria-label':t('Previous page'),
        onClick:() => page(name, end + size >= total ? undefined : end + size) }, icon('next',14)),
      h('span', { 'aria-live':'polite' }, (total - end + 1) + '–' + (total - start) + ' / ' + total),
      h('button', { type:'button', disabled:busy || !start, 'aria-label':t('Next page'),
        onClick:() => page(name, start) }, icon('next',14)))
  }
  return h('div', { className: 'bt-board-detail' },
    h('small', { className: 'bt-board-id' }, card.id, ' · ', phase(card)),
    h('h3', null, card.title),
    h('dl', null, item('Owner',botName(roster,card.botId)), item('Reviewer',reviewer),
      card.roomId ? item('Group chat', roster.roomsById[card.roomId]?.name || t('Unavailable')) : null,
      item('Progress', progressText(card)),
      item('Delivery status', t(deliveryNames[card.delivery] ?? 'Unconfirmed')),
      card.expiresAt && ['pending','ended'].includes(card.status) ? item('Unread request expires',dateLabel(card.expiresAt)) : null,
      item('Last progress', dateLabel(card.lastProgressAt)),
      followUp ? item('Automatic follow-up',followUp) : null,
      run?.checkedAt ? item('Task read',dateLabel(run.checkedAt)) : null,
      run?.closeout ? item('Turn checked',dateLabel(run.closeout.at)) : null,
      card.sameGoal ? item('Same deliverable', cssButton(card.sameGoal, () => choose(card.sameGoal), 'bt-board-link')) : null,
      parent ? item('Parent task', cssButton(parent, () => choose(parent), 'bt-board-link')) : null),
    card.activity ? h(ParentProgress, { activity:card.activity }) : null,
    live && now - card.lastProgressAt >= staleAfter ? h('p', { className: 'bt-board-alert' }, t('No progress in 24 hr'), ' · ', duration(now - card.lastProgressAt)) : null,
    due ? h('p', { className: 'bt-board-alert' }, t('Overdue'), ' · ', duration(now - card.dueAt)) : null,
    live && card.stoppedRequired > 0 ? h('p',{ className:'bt-board-alert' },
      t('A required subtask was stopped or cancelled. The issuer must review it before the parent task can be submitted.')) : null,
    card.evidenceWarning ? h('p',{ className:'bt-board-alert' },t(card.evidenceWarning)) : null,
    card.recoveryPending && !card.control && !report && card.status === 'doing' ? h('p',{ className:'bt-board-alert' },
      t('The previous turn was saved at restart. Resumption has not been verified.')) : null,
    card.noticeReview && !card.control && !report && card.status === 'doing' ? h('p',{ className:'bt-board-alert' },
      t('The issuer waived submission for this notice and the owner confirmed. Check the source. The card remains open.')) : null,
    card.needsCloseout && !card.control && !report && card.status === 'doing' ? h('p',{ className:'bt-board-alert' },
      t('No closeout record for this older turn. The owner can verify it on the next normal turn.')) : null,
    report ? h('p',{ className:'bt-board-alert', 'data-report':report },
      h('b',null,t(report === 'delivery' ? 'Delivery needed' : 'Progress needed')), ' · ',
      t(report === 'delivery' ? 'The owner needs to submit a result with evidence for review.'
        : 'The owner needs to report progress or explain a blocker.')) : null,
    card.recoveryQueued && card.status === 'blocked' && !card.control && !card.command ? h('p',{ className:'bt-board-sub' },
      t('A request to resume this task was queued when these details loaded. Execution has not been confirmed.')) : null,
    card.reason ? h('p', { className: 'bt-board-alert' }, card.reason === 'Request expired' ? t('Request expired') : card.reason) : null,
    card.blockage ? h('div', { className:'bt-board-sub' },
      card.blockage.incomplete ? h('div',null,t('Owner must specify the condition and review time')) : null,
      card.blockage.releaseWhen ? h('div',null,t('Resume when'), ' · ', card.blockage.releaseWhen) : null,
      !card.blockage.all && card.blockage.indexes?.length ? h('div',null,t('Waiting steps'),' · ',
        card.blockage.indexes.map(i => i + 1).join(', ')) : null,
      card.blockage.reviewAt ? h('div',null,t('Recheck'),' · ',dateLabel(card.blockage.reviewAt)) : null) : null,
    card.control ? h('p', { className: 'bt-board-alert' }, t(commands[card.control.type]), ' · ', t('Awaiting confirmation')) : null,
    card.checkpoint ? h('p', { className: 'bt-board-sub' }, t('Checkpoint'), ' · ', card.checkpoint.detail) : null,
    card.lastCommand?.error ? h('p', { className: 'bt-board-alert' }, t('Send failed'), ' · ', card.lastCommand.error) : null,
    card.proposal ? h('p', { className:'bt-board-sub' }, t('Waiting for the final message')) : null,
    card.criteria ? section('Acceptance criteria',h('p',null,card.criteria)) : null,
    card.additions.length ? section('Added requirement', pages('additions'), ...card.additions.map(row => h('p', { key: row.inputId }, row.text))) : null,
    ordinary || assigned ? section('Checklist',
      ...card.steps.map((step,i) => h('div', { key: i, className: 'bt-board-step' },
        h('input', { type: 'checkbox', checked: Boolean(step.done), disabled: true, 'aria-label': step.text }),
        h('div', null, step.text, step.outcome ? h('small',null,step.outcome) : null))),
      pages('dependencies'),
      ...card.dependencies.map((child,i) => h('div', { className: 'bt-board-step', key: 'sub' + i },
        child.required ? h('input', { type: 'checkbox', checked: child.done, disabled: true, 'aria-label': t('Required task') }) : null,
        h('div', null, child.id
          ? cssButton(child.title, () => choose(child.id), 'bt-board-link') : t('Linked task'),
        h('small', null, t(child.required ? 'Required task' : 'Optional'), ' · ', t(phaseNames[child.status])),
        child.summary ? h('p', null, child.summary) : null, child.waiver ? h('small',null,child.waiver) : null)))) : null,
    card.deliveries.length ? section('Deliveries', pages('deliveries'), ...card.deliveries.slice().reverse().map(d =>
      h(Evidence,{ key: d.id, delivery: d, inspect, proof }))) : null,
    (live || card.selfCompleted) && canChange ? section('Task actions', previousDelivery
      ? cssButton(t('Latest delivery'), () => page('deliveries',undefined), 'bt-board-link', busy)
      : h(Execution, { card, busy, act, roster })) : null,
    live && canChange ? h(EditMeta, { key:card.id, card, busy, act, now }) : h('dl',null,
      item('Priority',t(priorityNames[card.priority])), item('Due date',dateLabel(card.dueAt)),
      card.notes ? item('Private notes',card.notes) : null),
    section('Source', origin.available ? h('details',null,
      h('summary', null, t('Original message')),
      h('p', { className: 'bt-board-origin' }, origin.text),
      origin.roomId || origin.sessionId ? cssButton(t('Open chat'), () => actions.openSession(origin.roomId || origin.sessionId), 'bt-board-link') : null)
      : h('span', { className: 'bt-board-sub' }, t('Source unavailable')),
    h('small', { className: 'bt-board-id' }, card.inputId)),
    card.links?.length ? section('Linked records', ...card.links.map((link, i) =>
      h('p', { key: i }, link.title || link.id, ' · ', link.available === false ? t('Unavailable') : t(recordNames[link.kind] ?? 'Linked records')))) : null,
    section('Timeline', pages('events'), ...card.events.slice().reverse().map((entry, i) =>
      h('div', { key: i, className: 'bt-board-event' },
        h('small', null, dateLabel(entry.at), ' · ',botName(roster,entry.by)),
        h('div',null, entry.action.startsWith('child-') ? t('Dependency') + ' · ' : null,
          t(events[entry.action.replace(/^child-/u,'')] ?? entry.action)),
        entry.detail && !['submit','accept','complete','append','remind-sent','rework-sent'].includes(entry.action) ? h('p',null,entry.detail) : null))))
}

export function BoardSheet({ sheet, scope, revision, choose, roster, actions, canChange, draft, setDraft, close, changed, icon, now }) {
  const panel = useRef(null)
  const inFlight = useRef(false)
  const [busy, setBusy] = useState(false)
  const [data, setData] = useState(null)
  const [proof, setProof] = useState(null)
  const checking = useRef(null)
  const [error,setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [history, setHistory] = useState({})
  const [reading, setReading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const page = (name, end) => setHistory(prev => ({ ...prev, [name]:end }))
  useEffect(() => {
    const original = document.activeElement
    panel.current?.focus()
    const onKey = e => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.stopPropagation()
        e.preventDefault()
        if (!inFlight.current) close()
      }
      if (e.key !== 'Tab') return
      const controls = panel.current.querySelectorAll('button:not(:disabled),select:not(:disabled),input:not(:disabled),textarea:not(:disabled),a[href],summary')
      const first = controls[0], last = controls[controls.length-1]
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
        e.preventDefault()
        last?.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first?.focus()
      }
    }
    window.addEventListener('keydown',onKey,true)
    return () => {
      window.removeEventListener('keydown',onKey,true)
      if (original?.isConnected) original.focus()
    }
  }, [])
  useEffect(() => {
    if (sheet.create) return
    setProof(null)
    setLoadError('')
    setReading(true)
    const controller = new AbortController()
    const timeout = setTimeout(() => {
      controller.abort()
      setLoadError(t('Could not reach DSH. Check that it is still running.'))
      setReading(false)
    }, 60000)
    void call('board-detail', { ...scope, id: sheet.id, history }, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result)
    }, e => { if (!controller.signal.aborted) setLoadError(e.message) }).finally(() => {
      clearTimeout(timeout)
      if (!controller.signal.aborted) setReading(false)
    })
    return () => {
      clearTimeout(timeout)
      controller.abort()
      checking.current?.abort()
    }
  }, [sheet.id, refresh, revision, history])
  const perform = async (endpoint, args, done) => {
    if (inFlight.current || !canChange) return
    inFlight.current = true
    setError('')
    setBusy(true)
    try {
      const value = await call(endpoint, args)
      done?.(value)
    } catch (e) { setError(e.message) }
    finally {
      inFlight.current = false
      setBusy(false)
      changed()
      setRefresh(v => v + 1)
    }
  }
  const act = (action, args, done) => perform('board-action', { ...scope, ...args, action, id: sheet.id }, done)
  const inspect = (deliveryId, value) => {
    checking.current?.abort()
    const controller = checking.current = new AbortController()
    const index = value.indexOf(':')
    const kind = value.slice(0,index), ref = value.slice(index + 1)
    setProof({ pending:true, deliveryId, value })
    void call('board-evidence', { ...scope, id:sheet.id, deliveryId, kind, ref }, controller.signal).then(result => {
      if (!controller.signal.aborted) setProof({ ...result, deliveryId, value })
    }, e => {
      if (!controller.signal.aborted) { setProof(null); setError(e.message) }
    })
  }
  const title = sheet.create ? t('New task') : t('Task details')
  return h('div', { className: 'bt-board-shade', onMouseDown: e => { if (e.target === e.currentTarget && !busy) close() } },
    h('aside', { className: 'bt-board-sheet', ref: panel, role: 'dialog', 'aria-modal': true, 'aria-label': title, tabIndex: -1 },
      h('header', null, h('strong',null,title),
        h('button', { type: 'button', disabled: busy, onClick: close, title: t('Close'), 'aria-label': t('Close') }, icon('close', 18))),
      error ? h('div', { role: 'alert', className: 'bt-board-alert' }, error) : null,
      loadError ? h('div', { role:'alert', className:'bt-board-alert' }, loadError, ' ',
        cssButton(t('Refresh all'), () => setRefresh(v => v+1), 'bt-board-link')) : null,
      h('div', { className: 'bt-board-scroll' },
        sheet.create ? h(NewTask,{ roster, scope, draft, setDraft, perform, busy, choose, close }) :
          data ? h(CardBody, { data, roster, actions, choose, now, canChange, act, busy:busy || reading || Boolean(loadError),
            inspect, proof, page, icon }) : !loadError ? t('Loading…') : null)))
}
