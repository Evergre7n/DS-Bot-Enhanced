// 全局看板与会话筛选共用同一数据源，卡片不渲染详情或私有备注。
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { observeBoard } from './board-poll.js'
import { t } from './i18n.js'
import { BotMark } from './mark.js'
import { boardStats, boardWarning, bucket, dueNames, duration, filtered, phaseNames, priorityNames, progressText, staleAfter } from './board-view.js'
import { BoardSheet } from './board-sheet.js'
import { rankTasks, taskScore } from '../shared/board-stats.js'

const icons = {
  board: 'M4 4h16v16H4z M9.33 4v16M14.66 4v16M4 9h5.33M9.33 14h5.33M14.66 11H20',
  list: 'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11',
  plus: 'M5 12h14M12 5v14', close: 'M6 6l12 12M18 6L6 18', next: 'M9 5l7 7-7 7',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0zM15.5 15.5L21 21',
  time: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0zM12 6v6l4 2',
  blocked: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0zM6 6l12 12',
  review: 'M5 12l4 4L19 6M5 6H3v15h15v-5',
  report: 'M5 3h14v18H5z M9 8h6 M9 12h3 M9 16h3 M16 12v2 M16 17v.2',
  stale: 'M4 4v16h16M7 13l4-4 4 4h5', arrow: 'M5 12h14m-6-6 6 6-6 6',
  filter: 'M3 7h6m4 0h8M3 17h11m4 0h3M9 4v6M15 14v6',
}
export const icon = (name, size = 17) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: icons[name] }))
const CHANGE = 'ds-bot:board-change'
const empty = { cards: [], warnings: [], unsupported: [] }
const all = ['pending','ready','doing','blocked','review','report','confirm','paused']
const standard = new Set(['pending','doing','blocked','review'])
const statNames = { overdue: 'Overdue', blocked: 'Blocked', review: 'Awaiting acceptance', report:'Report needed', stale: 'No progress in 24 hr' }
const viewPref = 'ds-bot:task-board-view'
const signalChange = () => window.dispatchEvent(new Event(CHANGE))
function useRows(scope, every, countsOnly = false) {
  const [value, setValue] = useState(empty)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)
  const [waiting, setWaiting] = useState(true)
  const { botId, roomId } = scope
  useEffect(() => {
    let latest, labels, minute
    return observeBoard({
      every,
      request:(since, signal) => call('board-list', { botId, roomId, countsOnly, incremental:!countsOnly, since }, signal),
      receive:page => {
        const time = Date.now()
        const next = JSON.stringify([page.warnings, page.unsupported, page.stats])
        if (latest !== page.cards || labels !== next) {
          setValue(page)
          latest = page.cards
          labels = next
          setNow(time)
        } else if (minute !== Math.floor(time / 60000)) setNow(time)
        minute = Math.floor(time / 60000)
        setError('')
        setWaiting(false)
      },
      fail:error => {
        setError(error?.message || t('Could not reach DSH. Check that it is still running.'))
        setWaiting(false)
      },
    })
  }, [botId, roomId, every, countsOnly])
  return { value, error, now, waiting }
}

export function BoardButton({ actions, rail, selected }) {
  const { value, now, error } = useRows({}, 60000, true)
  const stats = value.stats ?? boardStats(value.cards, now)
  const info = Object.entries(statNames).filter(([key]) => stats[key] > 0)
  const title = [t('Task board'), ...info.map(([key,name]) => t(name) + ' ' + stats[key]), stats.oldest ? duration(stats.oldest) : '', error].filter(Boolean).join(' · ')
  return h('button', { type: 'button', title, 'aria-label': title, 'aria-pressed': Boolean(selected),
    className: 'bt-board-entry' + (rail ? ' is-rail' : ''), onClick: () => actions.openBoard({}) },
  icon('board', 18),
  rail ? null : h('span', null, t('Task board')),
  stats.open || error ? h('strong', { 'data-urgent': Boolean(stats.oldest || error) }, error ? '!' : stats.open) : null,
  !rail && info.length ? h('small', null, info.map(([key]) =>
    h('span', { key, 'data-stat': key, title: t(statNames[key]) }, icon(key === 'overdue' ? 'time' : key, 12), stats[key],
      key === 'overdue' && stats.oldest ? ' · ' + duration(stats.oldest) : null))) : null)
}

export function RelatedTasks({ actions, botId, roomId }) {
  return h('button', { className: 'bt-board-related', type: 'button', onClick: () => actions.openBoard({ botId, roomId }) },
    icon('board'), t('Related tasks'), icon('next', 14))
}

export function TaskTile({ card, roster, choose, compact }) {
  const bot = roster.byId[card.botId]
  const name = bot?.name || t('Former Bot')
  const steps = card.progress
  return h('button', { type: 'button', className: 'bt-task-tile' + (compact ? ' is-line' : ''), onClick: () => choose(card.id) },
    h('span', { className: 'bt-task-title' }, card.title),
    h('span', { className: 'bt-task-assignee' }, bot ? h(BotMark, { bot, size: 21 }) : null, h('span', null, name)),
    h('span', { className: 'bt-task-progress' },
      steps?.total > 0 ? h('span', { className: 'bt-task-track', 'aria-hidden': true },
        h('i', { style: { width: (steps.done * 100 / steps.total) + '%' } })) : null,
      progressText(card)))
}

const pageSize = 32
export function TaskPage({ cards, roster, choose, compact }) {
  const [offset, move] = useState(0)
  const start = Math.min(offset, Math.max(0, Math.floor((cards.length - 1) / pageSize) * pageSize))
  const end = Math.min(cards.length, start + pageSize)
  return h('div', { className:'bt-board-stack' },
    cards.length > pageSize ? h('div', { className:'bt-board-pages' },
      h('button',{ type:'button', disabled:!start, 'aria-label':t('Previous page'), onClick:() => move(start - pageSize) },icon('next',14)),
      h('span',{ 'aria-live':'polite' }, (start + 1) + '–' + end + ' / ' + cards.length),
      h('button',{ type:'button', disabled:end === cards.length, 'aria-label':t('Next page'), onClick:() => move(end) },icon('next',14))) : null,
    h('div', { className:'bt-board-items', key:start },
      ...cards.slice(start,end).map(card => h(TaskTile, { key:card.id, card, roster, choose, compact }))))
}
// 这里只收起普通、独立且有本次交付时间的 Bot 待验项。状态、总数、用户验收和依赖均保持可见。
function ReviewRows({ cards, roster, choose, compact, now, filter }) {
  const [expanded, setExpanded] = useState(false)
  const older = [], current = []
  const canFold = !Object.values(filter ?? {}).some(Boolean)
  for (const card of cards) {
    if (canFold && card.issuerId && !card.parentId && !card.dueAt && !card.pendingDispatch && !card.failed &&
        ['normal','low'].includes(card.priority) && taskScore(card,now).score < 70 && Number.isSafeInteger(card.reviewAt) && card.reviewAt > 0 &&
        now - card.reviewAt >= staleAfter) older.push(card)
    else current.push(card)
  }
  const open = expanded && older.length > 0
  const shown = open ? older.concat(current) : current
  return h('div', { className:'bt-board-stack' },
    older.length ? h('button', { type:'button', className:'bt-board-earlier', 'aria-expanded':open,
      onClick:() => setExpanded(!open) }, icon('next',14), t('Bot reviews ≥ 24 hr'), h('b',null,older.length)) : null,
    shown.length ? h(TaskPage,{ key:open ? 'expanded' : 'current', cards:shown, roster, choose, compact }) : null)
}

function Column({ id, cards, roster, choose, compact, pageKey, now, filter }) {
  return h('section', { className: 'bt-board-col', 'data-status': id },
    h('h3', null, h('i', null), t(phaseNames[id]), h('span', null, cards.length)),
    id === 'review' && cards.length ? h(ReviewRows, { key:pageKey, cards, roster, choose, compact, now, filter }) :
      cards.length ? h(TaskPage, { key:pageKey, cards, roster, choose, compact })
      : h('div', { className: 'bt-board-clear' }, t('No tasks')))
}

function BoardFilters({ roster, filter, setFilter, scope, showFilters, setShowFilters }) {
  const set = (key, value) => setFilter(prev => ({ ...prev, [key]: value }))
  const select = (key, name, options) => h('select', { key, value: filter[key] || '', 'aria-label': t(name),
    onChange: e => set(key,e.target.value), 'data-value': Boolean(filter[key]) },
  h('option', { value: '' }, t(name)),
  ...options.map(([value, label]) => h('option', { key: value, value }, label)))
  const pairs = values => values.map(item => [item.id,item.name])
  const translated = values => Object.entries(values).map(([key, label]) => [key,t(label)])
  const room = roster.roomsById[scope.roomId]
  return h('div', { className: 'bt-board-filters', 'data-show': showFilters },
    h('label', { className: 'bt-board-query' }, icon('search', 15), h('input', {
      type: 'search', value: filter.query ?? '', placeholder: t('Search tasks'), 'aria-label': t('Search tasks'),
      onChange: e => set('query',e.target.value),
    })),
    h('button', { type: 'button', className: 'bt-board-filter-toggle', 'aria-expanded': showFilters, onClick: () => setShowFilters(!showFilters) }, icon('filter'),t('Filters')),
    h('div', { className: 'bt-board-criteria' },
      select('botId','Owner',pairs(roster.bots.filter(b => !room || room.members.includes(b.id)))),
      select('sectionId','Department',pairs(roster.sections ?? [])),
      !scope.roomId ? select('roomId','Group chat',pairs(roster.rooms)) : null,
      select('priority','Priority',translated(priorityNames)), select('due','Due date',translated(dueNames)),
      select('sort','Highest score first',translated({ due:'Earliest deadline', recent:'Recently updated' }))),
    h('button', { type: 'button', className: 'bt-board-mine', 'aria-pressed': filter.mine || false, onClick: () => set('mine',!filter.mine) }, icon('review', 14), t('My approvals')),
    Object.values(filter).some(Boolean) ? h('button', { type: 'button', className: 'bt-board-reset', onClick: () => setFilter({}) }, t('Reset')) : null)
}

function statsBar(stats, filter, setFilter) {
  return h('div', { className: 'bt-board-stats' },
    ...Object.entries(statNames).map(([key,name]) => h('button', {
      key, type: 'button', 'data-stat': key, 'aria-pressed': filter.alert === key,
      onClick: () => setFilter(v => ({ ...v, alert: v.alert === key ? '' : key })),
    }, icon(key === 'overdue' ? 'time' : key,16), t(name), h('b', null, stats[key]),
    key === 'overdue' && stats.oldest ? h('span', null, duration(stats.oldest)) : null)))
}

export function groupRows(cards, filter, roster, now) {
  const lanes = new Map([...all, 'archive'].map(id => [id,[]]))
  const matches = filtered(cards, filter, roster, now)
  for (const card of matches) lanes.get(bucket(card))?.push(card)
  for (const id of all) {
    const lane = lanes.get(id)
    if (lane.length < 2) continue
    const ranked = rankTasks(lane,now,id === 'review')
    if (filter.sort === 'recent') ranked.sort((a,b) => b.updatedAt - a.updatedAt)
    if (filter.sort === 'due') ranked.sort((a,b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity))
    lanes.set(id,ranked)
  }
  const archived = lanes.get('archive').sort((a,b) => b.updatedAt - a.updatedAt)
  return { count:matches.length, lanes, archived }
}
export function TaskColumns({ lanes, roster, choose, compact, pageKey, now, filter }) {
  const columns = all.filter(id => lanes.get(id).length > 0 || (!compact && standard.has(id)))
  return h('div', { className: 'bt-board-lanes' + (compact ? ' is-compact' : '') },
    ...columns.map(id => h(Column,{ id, key:id, cards:lanes.get(id), roster, choose, compact, pageKey, now, filter })))
}
export function BoardWorkspace(props) {
  const { botId, roomId } = props.scope ?? {}
  return h(ScopedWorkspace, { ...props, key: JSON.stringify([botId,roomId]) })
}

function ScopedWorkspace({ roster, actions, paneLeft, scope = {}, draft, setDraft }) {
  const [filter, setFilter] = useState({})
  const [sheet, setSheet] = useState(null)
  const [showFilters, setShowFilters] = useState(false)
  const [history, setHistory] = useState(false)
  const [compact, setCompact] = useState(() => {
    try { return localStorage.getItem(viewPref) === 'list' } catch { return false }
  })
  const root = useRef(null)
  const { value, now, waiting, error } = useRows(scope, 15000)
  const pageKey = JSON.stringify(filter)
  const byId = filter.query || filter.sectionId ? roster.byId : null
  const roomsById = filter.query ? roster.roomsById : null
  const { count, lanes, archived } = useMemo(() => groupRows(value.cards,filter,{ byId:byId ?? {}, roomsById },now),
    [value.cards, filter, byId, roomsById, now])
  const stats = useMemo(() => boardStats(value.cards, now), [value.cards,now])
  const canChange = !roster.readOnly
  const locked = scope.roomId || scope.botId
  const name = scope.roomId ? roster.roomsById[scope.roomId]?.name : roster.byId[scope.botId]?.name
  const choose = useCallback(id => setSheet({ id }), [])
  const close = () => actions.closeBoard()
  useEffect(() => {
    const prev = document.activeElement
    root.current?.focus()
    return () => { if (prev?.isConnected && root.current?.contains(document.activeElement)) prev.focus() }
  }, [])
  useEffect(() => {
    const onKey = e => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || sheet) return
      e.preventDefault()
      e.stopPropagation()
      actions.closeBoard()
    }
    window.addEventListener('keydown',onKey,true)
    return () => window.removeEventListener('keydown',onKey,true)
  }, [actions, sheet])
  const switchView = next => {
    setCompact(next)
    try { localStorage.setItem(viewPref,next ? 'list' : 'board') } catch { /* 使用本次视图。 */ }
  }
  const detail = sheet && value.cards.find(c => c.id === sheet.id)
  const mode = (kind, label) => h('button', { type: 'button', 'aria-label': t(label), title: t(label),
    'aria-pressed': compact === (kind === 'list'), onClick: () => switchView(kind === 'list') }, icon(kind,16))
  return h('div', { ref: root, className: 'bt-pane bt-workspace', style: { left: paneLeft }, tabIndex: -1, role: 'region', 'aria-label': t('Task board') },
    h('div', { className: 'bt-board-page', inert: sheet ? true : undefined },
      h('header', { className: 'bt-board-top' },
        h('h2', null, t('Task board'), h('span', { title: t('Open tasks') }, stats.open)),
        locked ? h('button', { type: 'button', className: 'bt-board-scope', title: t('All tasks'), onClick: () => actions.openBoard({}) }, name || t('Related tasks'), icon('close',14)) : null,
        h('div', { className: 'bt-board-views' }, mode('board','Board view'),mode('list','Compact list')),
        h('button', { type: 'button', className: 'bt-board-primary', disabled: !canChange, onClick: () => setSheet({ create: true }) },
          icon('plus',16), draft?.title ? t('Continue draft') : t('New task')),
        h('button', { type: 'button', className: 'bt-board-icon', onClick: close, title: t('Close'), 'aria-label': t('Close') }, icon('close',19))),
      h(BoardFilters, { roster, scope, filter, setFilter, showFilters, setShowFilters }),
      statsBar(stats, filter, setFilter),
      error ? h('div', { className: 'bt-board-alert', role: 'alert' }, error,
        h('button', { type: 'button', onClick: signalChange }, t('Retry'))) : null,
      ...value.warnings.map((item,i) => h('div', { className: 'bt-board-alert', role: 'status', key: i }, roster.byId[item.botId]?.name, ' · ', boardWarning(item.reason))),
      value.unsupported.length ? h('div', { className: 'bt-board-alert' }, t('Unsupported'), ' · ', value.unsupported.map(id => roster.byId[id]?.name).filter(Boolean).join(', ')) : null,
      h('div', { className: 'bt-board-body' },
        waiting ? h('div', { className: 'bt-board-placeholder', role: 'status' }, t('Loading…')) : null,
        !waiting && !error && !value.cards.length ? h('div', { className: 'bt-board-placeholder' }, icon('board',30),
          h('b', null, t('No tasks yet')), h('span', null, t('An assigned Bot registers its task here.')) ) : null,
        !waiting && value.cards.length && !count ? h('div', { className: 'bt-board-placeholder' }, t('No matching tasks')) : null,
        count > archived.length ? h(TaskColumns,{ lanes, roster, choose, compact, pageKey, now, filter }) : null,
        archived.length ? h('div', { className: 'bt-board-history' },
          h('button', { type: 'button', 'aria-expanded': Boolean(history || filter.query), onClick: () => setHistory(!history) },
            icon('next',14),t('Closed tasks'),h('span',null, archived.length)),
          history || filter.query ? h(TaskPage,{ key:pageKey, cards:archived, roster, choose, compact:true }) : null) : null)),
    sheet ? h(BoardSheet, { key: sheet.id || 'create', scope, sheet, draft, setDraft, actions, roster, canChange, now, choose, revision: detail,
      close: () => setSheet(null), changed: signalChange, icon }) : null)
}
