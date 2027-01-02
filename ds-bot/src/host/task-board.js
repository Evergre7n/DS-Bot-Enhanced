// 看板独立于聊天历史。由现有宿主锁保护，未持久化的修改不发给调用方。
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { boardStats, REVIEW_TEXT_LIMIT, initialRating, rankTasks, taskScore, validScore } from '../shared/board-stats.js'
import { replaceFile } from './files.js'
import { blockingPlan, stepAvailable, FAILED_RUN_REASON } from './board-flow.js'
import { createBoardDrive } from './board-drive.js'

// 仅在已验证负责人和会话范围后使用。提交核查与写入可跨越验收，必须按当前状态再判断。
export function checkWorkState(card) {
  switch (card.status) {
    case 'review': throw new Error('Task already in review. Use get(id) to inspect the submitted delivery. Only the original issuer can decide.')
    case 'done': throw new Error('Task already accepted. No further progress is required. Do not resubmit or open a replacement.')
    case 'cancelled': throw new Error('Task cancelled. Do not continue or resubmit.')
    case 'ended': throw new Error('Assignment ended before registration. Do not continue or resubmit.')
    case 'paused': throw new Error('Task paused. Keep the saved progress and wait for an explicit unpause.')
  }
}

export const SUMMARY_LIMIT = REVIEW_TEXT_LIMIT
export const OUTCOME_LIMIT = 2048
const check = (value, message) => { if (!value) throw new Error(message) }
const required = (value, max = OUTCOME_LIMIT) => {
  check(typeof value === 'string' && value.trim() && value.length <= max, 'Expected non-empty task text, max ' + max)
  return value.trim()
}
// 在读取文件或回看会话前校验摘要。落盘时仍用同一个检查，避免工具和存储的边界不一致。
export function checkSummary(value) {
  check(typeof value === 'string' && value.trim(), 'A non-empty summary is required')
  check(value.length <= SUMMARY_LIMIT, 'Task summary length ' + value.length +
    ' exceeds ' + SUMMARY_LIMIT + ' UTF-16 units. Submit a short conclusion and keep details in the evidence.')
  return value.trim()
}
// 只识别整条回执。短判词、数值、带结论的回复，以及明确要求原样回复的任务仍可提交。
const receiptText = /^(?:\[PASS\]|已?(?:收到|收悉|知悉)|已读|acknowledged|received)[。.！!]?$/iu
export function bareReceipt(card, text) {
  if (typeof text !== 'string' || !receiptText.test(text.trim())) return false
  const token = text.trim().replace(/[。.！!]$/u,'').toLowerCase()
  return ![card.title,card.criteria].some(field => field?.split(/[，,。；;！!\n]/u).some(part => {
    const match = part.trim().match(/^(?:(?:请)?(?:只需|只|仅需|仅)(?:回复|答复|回)|(?:please )?reply only with)\s*[：:]?\s*["“「『']?([^"”」』'。.!！]{1,20})["”」』']?\.?$/iu)
    return match?.[1].trim().toLowerCase() === token
  }))
}
function receiptSummary(card, summary, evidence) {
  return evidence?.length && evidence.every(ref => ref.startsWith('message:')) && bareReceipt(card,summary)
}
export const RECEIPT_ERROR = 'A receipt alone cannot establish a conclusion. Submit the actual outcome with verifiable evidence on this card, or use progress if work is ongoing.'
const key = () => 'T-' + randomUUID().replaceAll('-', '').slice(0, 12)
const subject = who => who.user === true ? 'user' : required(who.botId, 200)
const isIssuer = (card, who) => card.issuerId ? who.botId === card.issuerId : who.user === true
const isOwner = (card, who) => !who.user && who.botId === card.botId
// 用户交办允许执行席明确完成。没有派单席的旧 Bot 记录也不能冒充用户交办。
const fromUser = card => !card.issuerId && !card.isolatedOrder &&
  (card.source === 'user' && !card.roomId || card.source === 'room' && Boolean(card.roomId))
// 只采纳明确置顶的用户指令。正文引用、转述和同事消息中的优先级不能抬升本席队列。
function intakeRating(card) {
  if (card.priority !== 'normal' || card.issuerId || !fromUser(card)) return initialRating(card.priority)
  const match = /^(?:【|\[)\s*(?:优先级\s*[:：]\s*)?(紧急|高优先级|普通|低优先级|urgent|high|normal|low)\s*(?:】|\])/iu.exec(card.title)
  if (!match) return initialRating(card.priority)
  const tag = match[1].toLowerCase()
  return initialRating(({ 紧急:'urgent', 高优先级:'high', 普通:'normal', 低优先级:'low' })[tag] ?? tag)
}
const missingChild = b => b?.incomplete === true && b.kind === 'dependency' && !b.afterTaskId
const childRule = '等待必需子卡时，用 block 补上 afterTaskId。若没有未通过的必需子卡且误选了等待类型，核对原卡后用 block 补正。传 heldSince=blockage.at，保留 reason、releaseWhen 和原范围，填 reviewInMinutes。外部条件用 external，需本人决定用 user 或 approval。补正不解除等待。'
const ownsUserOrder = (card, who) => fromUser(card) && isOwner(card, who) && card.roomId === who.roomId
const selfCompleted = card => {
  if (card.status !== 'done' || !fromUser(card)) return false
  const last = card.deliveries.at(-1)
  return Boolean(last?.id && !last.acceptedAt && !last.returnedAt &&
    card.events.some(e => e.action === 'complete' && e.status === 'done' && e.by === card.botId && e.detail === last.id))
}
// 两种决定使用同一交付版本检查。完成不授予验收、打回、取消或豁免权限。
const reviewId = (card, who) => card.status === 'review' && !card.command && !card.control &&
  (isIssuer(card, who) || ownsUserOrder(card, who))
  ? card.deliveries.at(-1)?.id : undefined
// 行号索引只在新增任务时重建。状态转换复制涉及的卡，失败时直接丢弃副本。
// 只接受独立的中文交付期限标签、完整日期和明确时区。未给时区或出现冲突时留空。
// 发件队列的 expiresAt 仅用于判断能否送达，不能作为任务的截止时间。
function declaredDeadline(title) {
  if (typeof title !== 'string' || !/(?:死线|截止|交付期限)/u.test(title) ||
      /延期|取消|改为|作废|原定|暂定|示例|举例|不设|无需|延后|顺延|更改|调整为/u.test(title) ||
      title.match(/(?:死线|截止|交付期限)/gu)?.length !== 1 ||
      title.match(/[0-9]{4}-[0-9]{2}-[0-9]{2}/gu)?.length !== 1) return null
  const found = /(?:^|[（(｜|【])\s*(?:死线|截止(?:时间|日期)?|交付期限)\s*[:：]?\s*(\x60?)(20\d\d)-(\d\d)-(\d\d)[ T](\d\d):(\d\d)\s*(?:北京时间|CST|(?:UTC)?\+08:00)\1\s*(?=[）)]?(?:[，,、。:：｜|】]|$))/u.exec(title)
  if (!found) return null
  const [year,month,day,hour,minute] = found.slice(2).map(Number)
  const local = new Date(Date.UTC(year,month-1,day,hour,minute))
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month-1 || local.getUTCDate() !== day ||
      local.getUTCHours() !== hour || local.getUTCMinutes() !== minute) return null
  return local.getTime() - 8 * 3600000
}

// 历史记录只在读取时补齐显示。旧的手动清空可能与编辑备注使用同一事件，无法确认就尊重现有值。
function deadline(card) {
  if (card.dueAt != null) return card.dueAt
  const at = declaredDeadline(card.title)
  return at && !card.events.some(e => e.action === 'edit') ? at : card.dueAt
}
function* withDeadlines(db) {
  const parents = index(db).children
  for (const card of db.cards) {
    // boardStats 会直接跳过所有已归档终态与提醒卡；提前过滤避免每轮 countsOnly 对数千张历史终态卡重复做正则与父子聚合。
    if (card.reminderOf || closed(card)) continue
    const dueAt = deadline(card)
    const lastProgressAt = parents.has(card.id) ? parentActivity(db,card,deps(db,card)).lastProgressAt : card.lastProgressAt
    yield dueAt === card.dueAt && lastProgressAt === card.lastProgressAt ? card : { ...card, dueAt, lastProgressAt }
  }
}

const indexes = new WeakMap()
const pending = new WeakMap()
const encodedRows = new WeakMap()
function index(db) {
  const existing = indexes.get(db)
  if (existing?.length === db.cards.length) return existing
  const byId = new Map(), children = new Map(), byOwner = new Map(), byIssuer = new Map()
  for (let i = 0; i < db.cards.length; i++) {
    const card = db.cards[i]
    check(!byId.has(card.id), 'Duplicate task identifier')
    byId.set(card.id, i)
    let owned = byOwner.get(card.botId)
    if (!owned) byOwner.set(card.botId, owned = [])
    owned.push(i)
    if (card.issuerId) {
      let issued = byIssuer.get(card.issuerId)
      if (!issued) byIssuer.set(card.issuerId, issued = [])
      issued.push(i)
    }
    if (!card.parentId) continue
    let siblings = children.get(card.parentId)
    if (!siblings) children.set(card.parentId, siblings = [])
    siblings.push(i)
  }
  const rows = { byId, children, byOwner, byIssuer, length: db.cards.length }
  indexes.set(db, rows)
  return rows
}
const find = (db, id) => id ? db.cards[index(db).byId.get(id)] : undefined
const deps = (db, card) => (index(db).children.get(card.id) ?? []).map(i => db.cards[i])
// 从执行记录还原时间。登记、改分、建子卡和返工通知不表示交付更接近完成。
// 已提交卡片采用写时复制。仅缓存提交后的时间，始终在分页前计算。
const activityCache = new WeakMap()
function activityOf(db, card) {
  const cached = activityCache.get(card)
  if (cached) return cached
  let ownerAt = 0, issueAt = 0, deliveryAt = 0, acceptedAt = 0
  for (const event of card.events) {
    if (event.by === card.botId && (event.action === 'step' || event.action === 'progress')) {
      ownerAt = Math.max(ownerAt, event.at)
    }
    if (['block','rework','decline','expired','cancel','failed'].includes(event.action) ||
        (event.action === 'checkpoint' && ['paused','cancelled'].includes(event.status))) {
      issueAt = Math.max(issueAt, event.at)
    }
  }
  for (const row of card.deliveries) {
    deliveryAt = Math.max(deliveryAt, row.at || 0)
    acceptedAt = Math.max(acceptedAt, row.acceptedAt || 0)
    issueAt = Math.max(issueAt, row.returnedAt || 0)
  }
  const times = { ownerAt, deliveryAt, acceptedAt, issueAt }
  if (!pending.has(db)) activityCache.set(card, times)
  return times
}

function parentActivity(db, card, children) {
  if (!children.length) return
  const self = activityOf(db,card)
  let milestone = Math.max(card.createdAt, self.ownerAt, self.deliveryAt, self.acceptedAt)
  const activity = { ...self, childAt:0, required:0, remaining:0, blocked:0, reviewing:0, paused:0, stopped:0 }
  for (const child of children) {
    const part = activityOf(db,child)
    activity.childAt = Math.max(activity.childAt,part.ownerAt)
    activity.deliveryAt = Math.max(activity.deliveryAt,part.deliveryAt)
    activity.acceptedAt = Math.max(activity.acceptedAt,part.acceptedAt)
    activity.issueAt = Math.max(activity.issueAt,part.issueAt)
    if (!child.required) continue
    activity.required++
    if (child.status === 'done') {
      milestone = Math.max(milestone,part.acceptedAt)
      continue
    }
    activity.remaining++
    if (child.status === 'blocked') activity.blocked++
    if (child.status === 'review') activity.reviewing++
    if (child.status === 'paused') activity.paused++
    if (child.status === 'ended' || child.status === 'cancelled') activity.stopped++
  }
  return { lastProgressAt:milestone, activity }
}

function mutable(db, id) {
  if (!id) return
  const i = index(db).byId.get(id)
  if (i === undefined) return
  const dirty = pending.get(db)
  if (!dirty.has(i)) {
    db.cards[i] = structuredClone(db.cards[i])
    dirty.add(i)
  }
  return db.cards[i]
}
function encodeRow(card) {
  let line = encodedRows.get(card)
  if (!line) {
    line = Buffer.from(JSON.stringify(card))
    encodedRows.set(card, line)
  }
  return line
}
const comma = Buffer.from(',')
const end = Buffer.from(']}')
function snapshot(db) {
  const chunks = [Buffer.from('{"version":1,"revision":' + db.revision + ',"cards":[')]
  for (const card of db.cards) {
    if (chunks.length > 1) chunks.push(comma)
    chunks.push(encodeRow(card))
  }
  chunks.push(end)
  return Buffer.concat(chunks)
}
// 大看板保留一个基准快照和一份累计差量。每次只原子替换其中一个文件，
// 合并快照后旧差量版本自然过期。小看板仍然只需一个文件。
const deltaThreshold = 256
const validRevision = value => Number.isSafeInteger(value) && value >= 0
const validCard = c => typeof c?.id === 'string' && c.id && c.botId && c.inputId && c.title
  && Array.isArray(c.events) && Array.isArray(c.steps) && Array.isArray(c.deliveries)
  && Array.isArray(c.additions) && Array.isArray(c.runs) && Array.isArray(c.links)
  && ['pending', 'ready', 'doing', 'blocked', 'paused', 'review', 'done', 'ended', 'cancelled'].includes(c.status)
function recoverDelta(data, patch, dirty) {
  check(patch.version === 1 && validRevision(patch.revision), 'Invalid board revision')
  if (patch.revision <= data.revision) return
  check(patch.base === data.revision && patch.first === data.cards[0]?.id && patch.length === data.cards.length
    && Array.isArray(patch.rows) && patch.rows.length && validRevision(patch.size), 'Wrong board base')
  for (const [i, row] of patch.rows) {
    check(validRevision(i) && i <= data.cards.length && !dirty.has(i) && validCard(row) &&
      (!data.cards[i] || data.cards[i].id === row.id), 'Invalid board change')
    dirty.add(i)
    data.cards[i] = row
  }
  check(data.cards.length === patch.size, 'Incomplete board')
  data.revision = patch.revision
}
async function readJSON(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
const closed = card => ['done', 'cancelled', 'ended'].includes(card.status)
const active = card => ['ready', 'doing', 'blocked'].includes(card?.status)
// 旧卡可能只有开工记录。读视图提示核对，不倒填进度、重发任务或伪造收尾。
function needsCloseout(card, bootAt) {
  if (card.status !== 'doing' || card.reportDue || card.control) return false
  const latest = card.runs.at(-1)
  const run = latest?.recovery ?? latest
  if (!run?.messageId || !Number.isSafeInteger(run.turn)) return false
  // 上次启动前的手动恢复没有独立的结束收据。仅提示核对，不推断失败或替席位补报。
  const last = card.events.findLast(e => e.action !== 'score' && e.action !== 'edit')
  if (last?.action === 'resume' && last.by === card.botId && last.at <= bootAt &&
      !card.command && !card.proposal && !card.links.length && latest.sessionId === card.sessionId &&
      Number.isSafeInteger(run.eventIndex) && run.eventIndex < card.events.length && last.at >= run.at) {
    const block = card.events.findLastIndex(e => e.action === 'block')
    if (block >= run.eventIndex) {
      const stop = card.events[block]
      if (stop.by === 'host' || (stop.by === card.botId && run.closeout?.result === 'blocked' &&
          stop.at <= run.closeout.at && run.closeout.at <= last.at)) return true
    }
  }
  if (run.closeout || run.checkedAt !== undefined || run.eventIndex !== undefined) return false
  return !card.events.some(e => e.at >= run.at && e.by === card.botId &&
    ['step','progress','block','resume','submit'].includes(e.action))
}
// 解除依赖本身不等于取消。只在派单方明确免交且执行方也确认了同一通知时提示核对。
// 后续工作、补充要求、交付或控制请求始终优先。保留原始状态和审计记录。
function noticeReview(db, card) {
  if (card.status !== 'doing' || !card.waiver || card.required || !card.parentId || !card.issuerId ||
      card.source !== 'bot' || card.roomId || card.control || card.command || card.reportDue || card.proposal ||
      card.runs.length !== 1 || card.steps.length || card.additions.length || card.deliveries.length ||
      deps(db,card).length) return false
  const run = card.runs[0]
  if (!run.closeout || run.recovery || !['reported','progress'].includes(run.closeout.result)) return false
  if (!/(?:通知|提示|知会|预告)/u.test(card.title) || !/(?:无需|不必)(?:回复|处理|行动)/u.test(card.title) ||
      /(?:请|仍需|还需|务必|必须|但要)/u.test(card.title)) return false
  const waiver = card.events.findLast(e => e.action === 'waive')
  const latest = card.events.findLast(e => e.action !== 'edit' && e.action !== 'score')
  if (waiver?.by !== card.issuerId || waiver.detail !== card.waiver || latest?.action !== 'progress' ||
      latest.by !== card.botId || latest.at < waiver.at) return false
  return /(?:^|[，。；\n])\s*(?:本单|本条|此条|该项)?(?:仅为|为|是|只是|仅|属于)?(?:礼貌)?(?:通知|提示|知会|预告)[，、 ]*(?:免走(?:额外)?\s*submit\s*流程|免交|无需(?:额外|再次|重复)?提交)[。！.!]?\s*$/iu.test(waiver.detail) &&
    /(?:^|[，。；\n])\s*(?:无需|不必)(?:重复|再次|额外)?(?:提交|交付|回复)[。！.!]?\s*$/u.test(latest.detail)
}
const healthGoal = /(?:健康(?:状态|检查|检测|探测|接口|探针|监测)|(?:健康|存活|就绪|可用性)探针|健康度|探活|\/(?:ready|live)\b|\b(?:healthz?|readyz|livez|readiness|liveness)\b)/iu
// 只判断引用类型，不访问网址。验收时对旧版仅附健康探针的交付提示原派单方核对。
export function healthCheckOnly(card, refs) {
  if (!refs?.length || !refs.every(ref => {
    if (!/^https?:\/\//iu.test(ref)) return false
    try { return /^\/(?:healthz?|readyz?|livez?|readiness|liveness)\/?$/iu.test(new URL(ref).pathname) }
    catch { return false }
  })) return false
  return ![card.title, card.criteria, ...card.steps.map(s => s.text)].some(t => t && healthGoal.test(t))
}
function checklist(input) {
  check(Array.isArray(input) && input.length <= 100, 'Invalid checklist')
  return input.map(text => ({ text: required(text, 512), done: false }))
}
function record(card, action, by, at, detail = '', progress = true) {
  if (card.reportDue && (closed(card) || action === 'submit' || action === 'block' ||
      (card.reportDue === 'progress' && ['progress','step','resume'].includes(action)))) delete card.reportDue
  card.events.push({ at, action, by, detail, status: card.status })
  card.updatedAt = at
  if (progress) card.lastProgressAt = at
}

export function createTaskBoard({
  home, bot, now = Date.now, writable = () => true, changed = () => {}, previousRequest, routing,
  inRoom = () => false, isolated = () => false, isolatedOrder = () => false, generation = () => 0, owns = writable,
}) {
  // 允许仅构造工具清单的客户端，没有工作目录时拒绝实际读写。
  const file = typeof home === 'string' && home.trim() ? join(home, 'task-board-v1.json') : undefined
  // 窗口只记行号，每次从已提交快照重新检查可见范围。跨锁代、重启或落后太多时改取全量。
  let viewEpoch
  const revisions = new Map()
  // 启动时只保留恢复记录的定位字段。会话尚未完成对账时，不把上一进程的回合当作正在执行。
  // 只影响用户视图，不替代实际的阻塞写入、登记校验或消息投递。
  const savedTurns = new Map()
  let bootAt
  function noteInterrupted(rows) {
    if (bootAt !== undefined) return
    bootAt = now()
    for (const { sessionId, record } of rows) {
      if (!sessionId || !record?.botId || !Number.isSafeInteger(record.turn) ||
          !Number.isSafeInteger(record.since) || !Number.isSafeInteger(record.startSeq)) continue
      const key = JSON.stringify([sessionId,record.turn])
      const { botId, roomId, since, startSeq, trigger, nativeHuman } = record
      savedTurns.set(key, savedTurns.has(key) || record.scheduleOrigin || record.scheduleInputId ? null : {
        botId, roomId, since, startSeq, role:trigger?.role, sender:trigger?.senderSessionId,
        exchange:trigger?.exchangeId, message:nativeHuman?.messageId,
      })
    }
    if (viewEpoch) {
      viewEpoch = randomUUID()
      revisions.clear()
    }
  }
  function recoveryPending(card) {
    if (!savedTurns.size || card.status !== 'doing' || card.control || card.command || card.reportDue) return false
    // 同席新回合已在本版卡上成功恢复。旧队列仍单独核对，不作第二次登记。
    if (resumedBy.has(card)) return false
    const row = card.runs.at(-1), run = row?.recovery ?? row
    if (!run?.messageId || run.closeout || !Number.isSafeInteger(run.turn) || !Number.isSafeInteger(run.at) ||
        run.at > bootAt || !row.sessionId || row.sessionId !== card.sessionId) return false
    const past = savedTurns.get(JSON.stringify([row.sessionId,run.turn]))
    if (!past || past.botId !== card.botId || past.roomId !== card.roomId || past.since > run.at) return false
    if (card.roomId) return card.source === 'room' && past.role === 'room'
    if (card.source === 'user' && !card.issuerId) return (!past.role && (!past.message || past.message === run.messageId)) ||
      (Boolean(row.recovery) && past.role === 'resume' && past.exchange === 'resume:' + row.sessionId + ':' + row.turn)
    return card.source === 'bot' && past.role === 'request' && past.sender === card.issuerId &&
      Boolean(row.inputId) && past.exchange === row.inputId
  }
  // 旧版可能已把续接另存为第二张卡。只在用户视图叠放可证明同一交付的两份记录。
  // 仅缓存本次读取的历史行号，任何操作都保留两份独立的事件、交付、控制与验收权。
  let initialRows = 0, companions, reminders, supplements
  function predecessor(db,i,next,request) {
    const found = index(db).byOwner.get(next.botId).filter(j => {
      const prior = db.cards[j]
      return j < i && prior.inputId === request.id && prior.issuerId === next.issuerId &&
        prior.sessionId === next.sessionId && !prior.roomId && prior.source === 'bot' && request.text.startsWith(prior.title)
    })
    if (found.length === 1) return found[0]
  }
  // 只在清理时重新核验当前已提交快照。保留证据不写入配对缓存，也不授予操作权。
  function retainedRequestKeys() {
    if (stopping || !committed || loadedAt !== generation() || !writable() || !owns()) return
    const db = committed, keep = new Set(), linked = new Set(), candidates = []
    for (let i = 0; i < db.cards.length; i++) {
      const next = db.cards[i]
      if (next.roomId || next.source !== 'bot' || !next.issuerId || !next.sessionId || next.isolatedOrder) continue
      previousRequest?.(next,id => find(db,id),(request, key, other) => {
        const j = predecessor(db,i,next,request)
        if (j === undefined || (request.supplement && request.supplement !== db.cards[j].id)) return
        if (key) candidates.push({i,j,key,other})
        if (relationship(db,next,{user:true},db.cards[j],next,request.queuedReminder,request.supplement)) {
          linked.add(i)
          linked.add(j)
        }
      })
    }
    // 原单存在多条路径时保留冲突证据。否则淘汰其中一条会让另一条被误当成唯一配对。
    for (const {i,j,key,other} of candidates) if (linked.has(i) || linked.has(j)) {
      keep.add(key)
      if (other) keep.add(other)
    }
    return keep
  }
  function historicalPairs(db) {
    if (companions) return companions
    companions = new Map()
    reminders = new Set()
    supplements = new Set()
    if (!previousRequest) return companions
    const links = new Map(), occupied = new Set()
    for (let i = 0; i < initialRows; i++) {
      const next = db.cards[i]
      if (next.roomId || next.source !== 'bot' || !next.issuerId || !next.sessionId) continue
      const request = previousRequest(next,id => find(db,id))
      if (!request) continue
      const j = predecessor(db,i,next,request)
      if (j === undefined) continue
      if (links.has(j)) occupied.add(j)
      if (links.has(i)) occupied.add(i)
      if (request.supplement) {
        if (request.supplement !== db.cards[j].id) continue
        supplements.add(i)
      }
      if (request.queuedReminder) reminders.add(i)
      links.set(j,i)
      links.set(i,j)
    }
    for (const [i,j] of links) if (!occupied.has(i) && !occupied.has(j) && links.get(j) === i) companions.set(i,j)
    return companions
  }
  // 旧版偶尔将已在队列中的任务催办也登记为一张卡。只保留已核实的历史关系，
  // 不改动两张原卡。收件前原单已经验收，次卡从未推进，也没有独立交付。
  function reminderHistory(db, prior, next, who) {
    if (prior.status !== 'done' || next.status !== 'doing' || next.reportDue !== 'progress' ||
        prior.deliveries.length !== 1 || next.deliveries.length || next.steps.length || next.required ||
        prior.required || next.events.length !== 6 || !visible(prior,who) || !visible(next,who)) return false
    const completed = prior.deliveries[0]
    if (completed.sessionId !== prior.sessionId || completed.returnedAt ||
        !(prior.registeredAt <= next.createdAt && next.createdAt <= completed.at &&
          completed.at <= completed.acceptedAt && completed.acceptedAt < next.registeredAt)) return false
    for (const row of [prior,next]) {
      if (row.control || row.command || row.lastCommand || row.proposal || row.notes || deadline(row) ||
          row.goalKey !== 'primary' || row.priority !== 'normal' || row.criteria || row.parentId || deps(db,row).length ||
          row.links.length || row.additions.length || row.delivery !== 'delivered' || row.runs.length !== 1 ||
          row.runs[0].sessionId !== row.sessionId || row.runs[0].inputId !== row.inputId || row.runs[0].recovery) return false
    }
    const accepted = prior.events.at(-1)
    return accepted?.action === 'accept' && accepted.by === prior.issuerId && accepted.detail === completed.id &&
      accepted.at === completed.acceptedAt && next.runs[0].closeout?.result === 'progress' &&
      next.events.map(ev=>ev.action).join(',') === 'offer,sent,delivered,register,start,report-progress' &&
      next.events[2].at >= accepted.at && next.events[3].by === next.botId && next.events[4].by === next.botId
  }
  function reminderOnly(db, card, who) {
    return card.reportDue === 'progress' && card.status === 'doing' && !who.roomId &&
      Boolean(related(db,card,who)?.reminderOf)
  }
  function related(db, card, who) {
    if (who.roomId || card.roomId || (!who.user && (card.status !== 'doing' || card.reportDue !== 'progress'))) return
    const i = index(db).byId.get(card.id), j = historicalPairs(db).get(i)
    if (j === undefined) return
    const other = db.cards[j]
    const [prior,next] = i < j ? [card,other] : [other,card]
    const k = Math.max(i,j)
    return relationship(db,card,who,prior,next,reminders.has(k),supplements.has(k))
  }
  function relationship(db, card, who, prior, next, reminder, supplement) {
    const other = card === prior ? next : prior
    if (!bot(card.botId) || !bot(card.issuerId) || isolated(card.botId) || isolated(card.issuerId) ||
        !visible(other,who) || prior.createdAt > next.createdAt) return
    if (reminder) {
      if (!reminderHistory(db,prior,next,who)) return
      if (card.id === next.id) return { sameGoal:prior.id, foldedInto:prior.id, reminderOf:prior.id, reportDue:undefined }
      return who.user ? { sameGoal:next.id } : undefined
    }
    if (!who.user) return
    for (const row of [prior,next]) {
      if (row.control || row.command || row.lastCommand || row.proposal || row.reportDue || row.notes || deadline(row) ||
          row.goalKey !== 'primary' || row.priority !== 'normal' || row.criteria || (row.parentId && (!supplement || row === next)) || deps(db,row).length ||
          row.links.length || row.additions.length || row.delivery !== 'delivered' || row.runs.length !== 1) return
    }
    const delivered = row => ['review','done'].includes(row.status) && row.deliveries.length === 1 &&
      row.deliveries[0].sessionId === row.sessionId && !row.deliveries[0].returnedAt &&
      (row.status === 'done') === Boolean(row.deliveries[0].acceptedAt)
    if (!delivered(next)) return
    const sameFile = (a,b,p) => p.location && p.stamp && a.files.some(q => q.location === p.location &&
      q.stamp === p.stamp && a.evidence[q.index] === b.evidence[p.index] && b.evidence[p.index]?.startsWith('file:'))
    if (supplement) {
      // 历史并案可能含独有证据。验收仍分开，双方都已验收才折叠，原卡与附件一直可查。
      if (!delivered(prior)) return
      const a = prior.deliveries[0], b = next.deliveries[0]
      if (!a.files?.length || !b.files?.some(p => sameFile(a,b,p))) return
      const accepted = row => row.status === 'done' && row.events.some(e => e.action === 'accept' &&
        e.by === row.issuerId && e.at === row.deliveries[0].acceptedAt && e.detail === row.deliveries[0].id)
      const fold = card.id === next.id && accepted(prior) && accepted(next)
      return { sameGoal:other.id, ...(fold ? {foldedInto:prior.id} : {}) }
    }
    let main
    if (prior.status === 'blocked' && !prior.deliveries.length && prior.updatedAt <= next.createdAt &&
        prior.events.at(-1)?.action === 'block' && prior.events.at(-1).by === 'host') main = next
    else if (delivered(prior)) {
      const a = prior.deliveries[0], b = next.deliveries[0]
      if (!a.files?.length || !b.files?.length || b.files.length !== b.evidence.length ||
          !b.files.every(p => sameFile(a,b,p))) return
      main = prior.status === 'done' && next.status === 'review' ? next : prior
    } else return
    return { sameGoal:other.id, ...(card.id !== main.id ? {foldedInto:main.id} : {}) }
  }
  function remember(base, draft, edits) {
    for (let i = base.cards.length; i < draft.cards.length; i++) edits.add(i)
    const byId = index(base).byId
    for (const i of edits) {
      if (edits.size > 64) return revisions.clear()
      const companion = companions?.get(i)
      if (companion !== undefined) edits.add(companion)
      const parent = byId.get(draft.cards[i].parentId)
      if (parent !== undefined) edits.add(parent)
    }
    // 单次大批改动不常驻内存。下一次更新从新的基准重新积累。
    if (edits.size > 64) return revisions.clear()
    revisions.set(base.revision, [...edits])
    if (revisions.size > 128) revisions.delete(revisions.keys().next().value)
  }
  function changesSince(since, stamp, db) {
    if (db !== committed || typeof since !== 'string' || since.length > 1024) return
    let cursor
    try { cursor = JSON.parse(since)?.[1] } catch { return }
    if (!validRevision(cursor) || stamp(cursor) !== since || !revisions.has(cursor)) return
    const indices = new Set()
    for (; cursor < db.revision; cursor++) {
      const rows = revisions.get(cursor)
      if (!rows) return
      for (const i of rows) indices.add(i)
      if (indices.size > 256) return
    }
    return [...indices].sort((a,b) => a-b).map(i => db.cards[i])
  }
  const deltaFile = file && file + '.delta'
  let committed, loadedAt, loading, tail = Promise.resolve()
  let sequence = 0, stopping = false, saveError
  async function settled(verify = false) {
    let queued
    do {
      queued = tail
      await queued
    } while (queued !== tail)
    if (verify && saveError) throw saveError
  }
  function shutdown() {
    stopping = true
    return settled(true)
  }
  let changedRows = new Set(), baseRevision, baseLength
  function load() {
    const epoch = generation()
    const writer = writable()
    if (writer && committed && loadedAt === epoch) return committed
    if (!writer || epoch !== loadedAt) committed = undefined
    if (loading) return loading.then(data => !writer || data === committed && loadedAt === generation() ? data : load())
    return loading = readBoard(writer, epoch).finally(() => { loading = undefined })
  }
  async function readBoard(writer, epoch) {
    check(file, 'Task board data directory unavailable')
    const [src, patch] = await Promise.all([readJSON(file), readJSON(deltaFile)])
    const data = src === undefined ? { version: 1, revision: 0, cards: [] } : src
    check(data?.version === 1 && validRevision(data.revision) && Array.isArray(data.cards)
      && data.cards.every(validCard), 'Invalid task board')
    const dirty = new Set()
    baseRevision = data.revision
    baseLength = data.cards.length
    if (patch !== undefined) recoverDelta(data, patch, dirty)
    index(data)
    changedRows = dirty
    initialRows = data.cards.length
    companions = undefined
    revisions.clear()
    viewEpoch = randomUUID()
    if (writer && writable() && epoch === generation()) {
      loadedAt = epoch
      committed = data
    }
    return data
  }
  function command(run, claim) {
    if (stopping) return Promise.reject(new Error('Task board is closing'))
    sequence++
    const result = tail.then(async () => {
      const base = await load()
      // 自动续办等待串行队列时，原授权、交付内容和人员关系仍可能改变。
      let withdrawn=false
      const privateGrant=claim?.ticket.verified || claim?.ticket.kind==='coordinate'
      const verify = () => {
        if (claim && (!validClaim(base,claim.ticket,claim.who) ||
            privateGrant && routing.stillCurrent && !routing.stillCurrent())) {
          withdrawn=true
          if (['coordinate','resolve'].includes(claim.ticket.kind)) throw new Error('协调资格或任务状态已变化，请核对原卡。')
          throw new Error('续办范围已变化。请核对原卡。')
        }
      }
      if (privateGrant) await routing.load?.(true)
      verify()
      const validWriter = () => base === committed && generation() === loadedAt && writable() && owns()
      check(validWriter(), 'Task board is read-only')
      const draft = { ...base, cards: base.cards.slice() }
      indexes.set(draft, index(base))
      const edits = new Set()
      pending.set(draft, edits)
      const selected = run(draft)
      pending.delete(draft)
      if (draft.cards.length === base.cards.length &&
        [...edits].every(i => encodeRow(base.cards[i]).equals(encodeRow(draft.cards[i])))) return structuredClone(selected)
      draft.revision++
      const dirty = new Set(changedRows)
      for (const i of edits) dirty.add(i)
      for (let i = base.cards.length; i < draft.cards.length; i++) dirty.add(i)
      const small = baseLength >= deltaThreshold && dirty.size <= Math.min(128, Math.floor(baseLength / 8))
      const target = small ? deltaFile : file
      const tmp = target + '.' + randomUUID() + '.tmp'
      try {
        await mkdir(home, { recursive:true })
        const bytes = small ? JSON.stringify({ version: 1, revision: draft.revision, base: baseRevision, first: draft.cards[0].id,
          length: baseLength, size: draft.cards.length, rows: [...dirty].map(i => [i, draft.cards[i]]) }) : snapshot(draft)
        await writeFile(tmp, bytes, { flush: true, mode: 0o600, flag: 'wx' })
        if (privateGrant) {
          try { await routing.load?.(true) } catch (error) { withdrawn=true; throw error }
        }
        verify()
        check(validWriter(), 'Task board is read-only')
        // Windows 读取者可暂时阻止替换。仅重试已落盘的同一份临时文件，每次重验写权限，限制串行队列等待。
        const deadline = performance.now() + 900
        await replaceFile(tmp, target, () => {
          verify()
          check(validWriter(), 'Task board is read-only')
          check(performance.now() < deadline, 'Task board file is busy. Try again after the reader releases it.')
        })
        saveError = undefined
      } catch (error) {
        if (!withdrawn) saveError = error
        await unlink(tmp).catch(() => {})
        throw error
      }
      if (small) changedRows = dirty
      else {
        baseRevision = draft.revision
        baseLength = draft.cards.length
        changedRows.clear()
      }
      committed = draft
      remember(base, draft, edits)
      try { changed(draft.revision) } catch { /* 刷新通知失败不撤销已提交的收据。 */ }
      return structuredClone(selected)
    })
    tail = result.catch(() => {})
    return result
  }

  // 每次访问重新验证群成员资格。跨群关联不隐含读取子卡详情的权利。
  function visible(card, who) {
    if (!card || (who.roomId && who.roomId !== card.roomId)) return false
    if (who.user === true) return true
    if (card.isolatedOrder) return who.roomId === card.roomId && (isOwner(card,who) || isIssuer(card,who)) &&
      isolatedOrder(card,who)
    return Boolean(who.botId && bot(who.botId) && (isOwner(card, who) || isIssuer(card, who))
      && (!card.roomId || inRoom(card.roomId, who.botId))
      && (!card.issuerId || (!isolated(card.issuerId) && !isolated(card.botId))))
  }
  function dependencyVisible(card, child, who) {
    return visible(child, who) && (!card.roomId || child.roomId === card.roomId || (who.user && !who.roomId))
  }
  // 终止不等于豁免。只有可见的必需子任务才向派单席指出需复核，不能据此代签。
  function stoppedRequired(card, child, who) {
    return child.required && (child.status === 'ended' || child.status === 'cancelled') &&
      active(card) && !card.control && (who.user || isIssuer(child,who)) && dependencyVisible(card,child,who)
  }
  // 隔离任务的结果仍由原消息通道交付。原派单席只能核对本次标题、状态和验收版本。
  function isolatedReview(card, who) {
    return { id:card.id, isolatedOrder:true, title:card.title, status:card.status, deliveryId:reviewId(card,who) }
  }
  function view(db, card, who) {
    if (card.isolatedOrder && isIssuer(card,who)) return isolatedReview(card,who)
    const hidden = new Set()
    let stopped = 0
    const children = deps(db,card)
    const dependencies = children.map(child => {
      const detail = dependencyVisible(card,child,who)
      if (stoppedRequired(card,child,who)) stopped++
      if (!detail) hidden.add(child.id)
      return {
        status: child.status, required: child.required, done: child.status === 'done',
        ...(detail ? { id: child.id, title: child.title, botId: child.botId, summary: child.deliveries.at(-1)?.summary, waiver: child.waiver } : {}),
      }
    })
    const items = [...card.steps, ...dependencies.filter(row => row.required)]
    const result = { ...card, dueAt:deadline(card), deliveryId: reviewId(card, who), dependencies, progress: { done: items.filter(row => row.done).length, total: items.length } }
    const progress = parentActivity(db,card,children)
    if (progress) {
      result.lastProgressAt = progress.lastProgressAt
      if (!hidden.size && (who.user || isOwner(card,who))) result.activity = progress.activity
    }
    delete result.drive
    delete result.flowVersion
    if (stopped) result.stoppedRequired = stopped
    if (card.status === 'blocked' && missingChild(card.blockage) && !card.control && !card.command &&
        !card.isolatedOrder && !isolated(card.botId) && isOwner(card,who) && who.roomId === card.roomId &&
        who.sessionId === card.sessionId) result.waitRule = childRule
    // 原单类型来自持久化派单关系。读卡和最后一步共用这条提示，不提前发放完成权。
    if (card.status === 'doing' && isOwner(card,who) && card.roomId === who.roomId &&
        !card.isolatedOrder && !isolated(card.botId) && !card.control && !card.command && !card.reminderOf) {
      if (ownsUserOrder(card,who)) result.submitRule = 'For verified user work, submit with complete:true or omit it for user review.'
      else if (card.issuerId) result.submitRule = 'Omit complete on submit. Only the assigning Bot may accept.'
    }
    if (result.deliveryId && ownsUserOrder(card,who) && !isolated(card.botId)) result.canComplete = true
    if (selfCompleted(card)) result.selfCompleted = true
    if (!card.isolatedOrder && (who.user || isOwner(card,who))) result.ranking = taskScore(result,now())
    else {
      delete result.rating
      delete result.scoreOverride
    }
    if (!who.user) delete result.notes
    else if (recoveryPending(card)) result.recoveryPending = true
    else if (needsCloseout(card,bootAt)) result.needsCloseout = true
    else if (noticeReview(db,card)) result.noticeReview = true
    const latest = card.status === 'review' && card.deliveries.at(-1)
    if (latest && receiptSummary(card,latest.summary,latest.evidence)) {
      result.evidenceWarning = 'Receipt only in the summary. Check the cited messages for a conclusion before accepting.'
    } else if (latest && healthCheckOnly(card,latest.evidence)) {
      result.evidenceWarning = 'Health check only. Verify the actual result before accepting.'
    }
    if (hidden.size) {
      result.events = card.events.filter(event => !(event.action === 'dependency' || event.action.startsWith('child-')) || !hidden.has(event.detail))
      result.deliveries = card.deliveries.map(d => ({ ...d, dependencies: (d.dependencies ?? []).filter(id => !hidden.has(id)) }))
    }
    if (card.parentId && !visible(find(db, card.parentId), who)) delete result.parentId
    return result
  }
  function uniqueLink(db, owner, ref, id) {
    check(ref?.id && ref.kind, 'Missing task record')
    if (ref.kind === 'schedule') return
    check(!db.cards.some(c => c.id !== id && c.roomId === owner.roomId &&
      (owner.roomId || c.botId === owner.botId) && c.links.some(r => r.kind === ref.kind && r.id === ref.id)), 'Record already linked')
  }
  function offer(inputs) {
    const reserve = (db, input) => {
      check(bot(input.botId) && input.inputId && input.title, 'Invalid task assignment')
      const { botId, source, issuerId, sessionId, roomId, inferredParentId } = input
      const inputId = required(input.inputId, 512)
      const goalKey = required(input.goalKey ?? 'primary', 160)
      if (input.isolatedOrder) check(issuerId && !input.parentId && !inferredParentId && !input.links?.length &&
        isolatedOrder(input), 'Invalid issuer')
      else if (source === 'bot' && !issuerId) check(!isolated(botId), 'Invalid issuer')
      for (const i of index(db).byOwner.get(botId) ?? []) {
        const item = db.cards[i]
        if ((item.isolatedOrder || input.isolatedOrder) && item.inputId === inputId && item.roomId === roomId) {
          check(item.isolatedOrder === input.isolatedOrder && item.issuerId === issuerId && item.source === source &&
            isolatedOrder(item), 'Invalid issuer')
        }
        if (item.roomId !== roomId || item.issuerId !== issuerId) continue
        if (item.source === source && item.inputId === inputId && item.goalKey === goalKey) return view(db,item,{user:true})
        if (source === 'bot' && !roomId && item.additions.length) {
          check(!item.additions.some(row => row.inputId === inputId), 'Task replay prevented')
        }
      }
      for (const ref of input.links ?? []) uniqueLink(db, input, ref)
      if (issuerId && !input.isolatedOrder) check(bot(issuerId) && issuerId !== botId && !isolated(issuerId) && !isolated(botId), 'Invalid issuer')
      if (roomId) check(inRoom(roomId, botId) && (!issuerId || inRoom(roomId, issuerId)), 'Not a room participant')
      // 与提交串行判定。已交付的快照不可追加依赖，同一回合后续独立派单无需继承它。
      // 明确指定主卡、归属不符或已停止时保持原约束，不靠失败后重发来解除关联。
      let parentId = input.parentId ?? inferredParentId
      if (parentId) {
        const candidate = find(db, parentId)
        check(candidate && !candidate.isolatedOrder && candidate.botId === issuerId && !candidate.control, 'Parent unavailable')
        if (input.parentId == null && ['review','done'].includes(candidate.status)) parentId = undefined
        else check(active(candidate) || candidate.status === 'pending', 'Parent unavailable')
      }
      const parent = mutable(db, parentId)
      const at = now()
      const card = {
        id: key(), flowVersion:1, title: required(input.title, 200), criteria: input.criteria ? required(input.criteria, 4000) : '',
        botId, source, issuerId, sessionId, roomId, inputId, goalKey, parentId, required: Boolean(parentId),
        messageId: input.messageId, reason: input.reason, links: structuredClone(input.links ?? []), additions: [], runs: [],
        ...(input.roomSeq ? { roomSeq: input.roomSeq } : {}),
        ...(input.isolatedOrder ? { isolatedOrder:input.isolatedOrder } : {}),
        ...(source === 'bot' && Number.isSafeInteger(input.expiresAt) && input.expiresAt > 0 ? { expiresAt: input.expiresAt } : {}),
        status: 'pending', delivery: input.delivery ?? 'delivered', priority: 'normal', dueAt: declaredDeadline(input.title), notes: '',
        steps: checklist(input.steps ?? []), deliveries: [], events: [], createdAt: at, updatedAt: at, lastProgressAt: at,
      }
      if (input.reviewFirst) {
        check(source === 'user' && !issuerId && !roomId && card.steps.length === 2, 'Invalid checklist')
        card.reviewFirst = true
      }
      record(card, 'offer', issuerId || 'user', at)
      db.cards.push(card)
      if (parent) record(parent, 'dependency', issuerId, at, card.id, false)
      return view(db, card, { user: true })
    }
    return command(db => {
      if (!Array.isArray(inputs)) return reserve(db, inputs)
      check(inputs.length > 0 && inputs.length <= 20, 'Invalid number of deliverables')
      return inputs.map(input => reserve(db, input))
    })
  }
  // 投递与登记可能跨越不同事件循环。迟到的发送回执不能覆盖实际接收或终止。
  function delivery(ids, state, meta = {}) {
    const receive = (db, id) => {
      // 同一写入队列中再次确认归属、原始消息范围和投递状态，保留已接单或正在办理的任务。
      if (meta.roomStop) {
        const { roomId, botId, from, to } = meta.roomStop
        const prior = find(db, id)
        if (state !== 'stopped' || prior?.source !== 'room' || prior.roomId !== roomId ||
            prior.botId !== botId || prior.status !== 'pending' || prior.delivery !== 'sent' ||
            !Number.isSafeInteger(prior.roomSeq) || prior.roomSeq < from || prior.roomSeq > to ||
            prior.inputId !== 'room:' + roomId + ':' + prior.roomSeq) return
      }
      const card = mutable(db, id)
      check(card && ['sent', 'delivered', 'stopped', 'failed', 'unsupported', 'unverified'].includes(state), 'Invalid delivery')
      if (card.status !== 'pending') return view(db, card, { user: true })
      if (state === 'sent' && card.delivery !== 'sending') return view(db, card, { user: true })
      if (state === 'failed' && card.delivery === 'delivered') return view(db, card, { user: true })
      if (meta.sessionId) card.sessionId = meta.sessionId
      if (meta.messageId) card.messageId = meta.messageId
      if (state === 'stopped' || state === 'failed') card.status = 'ended'
      if (state !== card.delivery || meta.reason !== card.reason) {
        card.delivery = state
        card.reason = meta.reason
        record(card, state, 'host', now(), meta.reason)
      }
      return view(db, card, { user: true })
    }
    return command(db => Array.isArray(ids) ? ids.map(id => receive(db, id)) : receive(db, ids))
  }
  function extend(who, args) {
    return command(db => {
      const inputId = required(args.inputId, 512)
      let id = args.id
      if (!id) {
        // 先找已经落盘的补充消息。新卡不能接管旧消息，即使原卡已经取消或结案。
        let exact, candidate, ambiguous = false
        for (const row of db.cards) {
          if (row.botId !== who.botId || row.roomId !== who.roomId || row.issuerId !== args.issuerId) continue
          if (row.inputId === inputId || row.additions.some(item => item.inputId === inputId)) {
            if (exact || !visible(row, who)) return { ambiguous:true }
            exact = row
          }
          if (closed(row) || (args.reference && args.reference.toLowerCase() !== row.id.toLowerCase())) continue
          if (candidate) ambiguous = true
          candidate = row
        }
        if (exact) return view(db, exact, who)
        if (ambiguous) return { ambiguous:true }
        if (!candidate) return
        id = candidate.id
      }
      const card = mutable(db, id)
      check(visible(card, who) && isOwner(card, who) && !closed(card) && !card.command && !card.control, 'Task unavailable')
      if (args.continuationOnly) {
        check(args.reference === card.id && args.sessionId === card.sessionId && card.source === 'user' &&
          !card.roomId && !card.issuerId && active(card) && !card.blockage && !card.proposal &&
          !card.links.length && card.delivery === 'delivered' && Number.isSafeInteger(card.registeredAt), 'Task unavailable')
      }
      if (args.continuing) {
        // 续接不等于打回。前面读卡之后可能已提交，写入队列内再次核对原始派单与当前状态。
        // 原卡可能是子任务。归属与父卡状态只在这里核对，不向执行席暴露上级任务。
        const parent = card.parentId && find(db,card.parentId)
        const child = args.supplement === card.id && card.goalKey === 'primary' && parent &&
          parent.botId === card.issuerId && !parent.control && (active(parent) || parent.status === 'pending')
        check(!who.roomId && !card.roomId && card.source === 'bot' && card.issuerId && card.issuerId === args.issuerId &&
          card.botId === args.botId && card.sessionId === args.sessionId && card.id === args.reference &&
          card.inputId === args.continuing && !card.links.length && (!card.parentId || child) && !card.proposal &&
          (active(card) || card.status === 'pending'), 'Task unavailable')
      }
      if (card.inputId !== inputId && !card.additions.some(row => row.inputId === inputId)) {
        const at = now()
        const text = required(args.text, 6000)
        if (args.afterInput) {
          check(args.reference === card.id && card.reviewFirst && args.afterInput === card.inputId &&
            card.sessionId === args.sessionId && card.source === 'user' && !card.roomId && !card.issuerId &&
            !card.proposal && !card.blockage && !card.additions.length && !card.deliveries.length &&
            card.steps[1] && !card.steps[1].done && ['doing','ready'].includes(card.status) &&
            card.delivery === 'delivered' && Number.isSafeInteger(card.registeredAt), 'Task unavailable')
          // 原文保留在补充中。未获得检查证据之前，时间本身不会解除后续步骤的限制。
          card.blockage = { at, kind:'external', reason:text, releaseWhen:text, reviewAt:at,
            needsReviewTime:true, indexes:[1], incomplete:false, all:card.steps[0].done }
          card.reason = text
          if (card.blockage.all) card.status = 'blocked'
        }
        delete card.proposal
        card.additions.push({ inputId, text, at, sessionId: args.sessionId, messageId: args.messageId,
          ...(card.status === 'pending' ? { awaitingOriginal:true } : {}) })
        if (card.status === 'review') {
          Object.assign(card.deliveries.at(-1), { reason: text, returnedAt: at, inputId })
          card.status = 'ready'
        }
        record(card, 'append', card.issuerId || 'user', at, inputId, false)
      }
      return view(db, card, who)
    })
  }
  // 延续的是当前私聊的同一个请求。只有宿主确认中断的最后一次接单才有资格再次接续。
  function interruptedAssignment(db, who, sessionId, inputId) {
    const id = who.botId
    if (!id || who.roomId || !inputId || !sessionId || routing?.session(id) !== sessionId) return
    let card
    for (const i of index(db).byOwner.get(id) ?? []) {
      const row = db.cards[i]
      if (row.inputId !== inputId && !row.runs.some(r => r.inputId === inputId) &&
          !row.additions.some(a => a.inputId === inputId)) continue
      if (card) return
      card = row
    }
    if (!card || card.source !== 'bot' || !card.issuerId || card.issuerId === id || card.flowVersion !== 1 ||
        card.sessionId !== sessionId || card.inputId !== inputId || card.roomId || card.isolatedOrder ||
        !visible(card, who) || !isOwner(card, who) || !routing.session(card.issuerId) ||
        card.status !== 'blocked' || card.delivery !== 'delivered' || card.runs.length !== 1 ||
        card.control || card.command || card.lastCommand || card.blockage || card.additions.length ||
        card.links.length || card.proposal || card.deliveries.length || card.drive || card.waiver ||
        !['执行回合中断，请核对已完成的步骤。','宿主退出时执行回合中断。请核对已完成的步骤和续办状态。'].includes(card.reason)) return
    if (card.parentId) {
      const parent = find(db, card.parentId)
      if (parent?.botId !== card.issuerId || !['ready','doing'].includes(parent.status) || parent.control || parent.command || parent.blockage) return
    }
    if (deps(db, card).some(child => child.required && child.status !== 'done')) return
    const [run] = card.runs
    const block = card.events.at(-1)
    if (!run.recovery || run.closeout || run.recovery.closeout || run.sessionId !== sessionId ||
        run.messageId !== card.messageId || run.inputId !== inputId || !Number.isSafeInteger(card.registeredAt) ||
        block?.action !== 'block' || block.by !== 'host' || block.status !== 'blocked' ||
        block.detail !== card.reason || block.at !== card.updatedAt || block.at < run.recovery.at) return
    return card
  }
  async function restartAssignment(who, sessionId, inputId) {
    await tail
    const card = interruptedAssignment(await load(), who, sessionId, inputId)
    if (card) return structuredClone(card)
  }

  // 一个入口可能同时领取多条消息。整批绑定同一执行轮次，避免其中一条失败却消耗其余授权。
  function admit(who, args) {
    return command(db => {
      const batch = Array.isArray(args) ? args : [args]
      const result = batch.map(row => {
        const card = mutable(db, row.id)
        check(visible(card, who) && isOwner(card, who) && !card.control && active(card)
          && card.registeredAt !== undefined && card.delivery === 'delivered', 'A registration receipt is required')
        const runId = required(row.runId, 200)
        const inputId = required(row.inputId, 512)
        check(card.inputId === inputId || card.additions.some(item => item.inputId === inputId)
          || card.deliveries.some(item => item.inputId === inputId) || card.lastCommand?.inputId === inputId, 'Wrong task input')
        const prior = card.runs.find(item => item.inputId === inputId)
        if (row.resumeAfter !== undefined) check(prior?.recovery && prior.runId !== runId, 'Task replay prevented')
        if (prior && prior.runId !== runId) {
          // 恢复只接续原消息最近的一次执行。事务内重验，避免抢先到达的重投、暂停或返工被覆盖。
          const last = card.runs.at(-1)
          check(row.recoveryOf === prior.runId && last?.runId === prior.runId && !card.command &&
            prior.sessionId === row.sessionId && Number.isSafeInteger(prior.turn) &&
            Number.isSafeInteger(row.turn) && row.turn > prior.turn, 'Task replay prevented')
          if (last.recovery) {
            if (last.recovery.runId === runId) return view(db, card, who)
            const prev = last.recovery
            check(row.resumeAfter === prev.turn && row.turn > prev.turn &&
              row.previousRun === prev.runId && row.previousEvents === card.events.length &&
              Number.isSafeInteger(row.checkedAt) && row.checkedAt >= card.updatedAt &&
              row.messageId && row.messageId !== prev.messageId && row.messageId !== prior.messageId &&
              !(last.previousRecoveries ?? []).some(r => r.runId === runId || r.messageId === row.messageId) &&
              interruptedAssignment(db, who, row.sessionId, inputId) === card,
              'Task replay prevented')
            last.previousRecoveries ??= []
            last.previousRecoveries.push(prev)
          } else check(row.resumeAfter === undefined, 'Task replay prevented')
          const block = card.events.findLast(event => event.action === 'block')
          check(card.status === 'doing' || (card.status === 'blocked' && block?.by === 'host' &&
            block.detail === card.reason && block.at >= last.at), 'Task replay prevented')
          const at = now()
          last.recovery = { runId, at, turn:row.turn, messageId:row.messageId }
          card.status = 'doing'
          delete card.reason
          delete card.proposal
          record(card, 'resume', who.botId, at)
          last.recovery.checkedAt = row.checkedAt
          last.recovery.eventIndex = card.events.length
        }
        if (!prior) {
          const at = now()
          const checkIn = { checkedAt:row.checkedAt, eventIndex:card.events.length }
          card.runs.push({ inputId, runId, at, sessionId: row.sessionId, messageId: row.messageId, turn: row.turn, ...checkIn })
          // 先到的补充只在原消息获准时一起生效。重投不能单独再启动一次。
          if (card.inputId === inputId) for (const item of card.additions) {
            if (!item.awaitingOriginal) continue
            card.runs.push({ inputId:item.inputId, runId, at, sessionId:row.sessionId, messageId:item.messageId, turn:row.turn, ...checkIn })
            delete item.awaitingOriginal
          }
          if (card.status === 'ready') {
            card.status = 'doing'
            record(card, 'start', who.botId, at)
          }
        }
        return view(db, card, who)
      })
      return Array.isArray(args) ? result : result[0]
    })
  }
  // 接单时只度量身份、投递和状态。无需克隆历史记录和文件清单。
  async function readReceipt(who, id) {
    await tail
    const card = find(await load(),id)
    if (visible(card,who) && isOwner(card,who) && card.roomId === who.roomId) {
      return { id, botId:card.botId, roomId:card.roomId, status:card.status, delivery:card.delivery, checkedAt:now() }
    }
  }
  function reportState(who, id) {
    const card = committed && find(committed,id)
    if (visible(card,who) && isOwner(card,who) && card.roomId === who.roomId &&
        card.status === 'doing' && !card.control && !reminderOnly(committed,card,who)) return card.reportDue
  }
  // 只提示当前范围内仍可完成的用户交办，不传递任务正文或跨席信息。
  function hasCompletions(who) {
    if (!committed || !who.botId || isolated(who.botId)) return false
    return (index(committed).byOwner.get(who.botId) ?? []).some(i => {
      const card = committed.cards[i]
      return ownsUserOrder(card,who) && visible(card,who) && Boolean(reviewId(card,who))
    })
  }

  // 只按派单人索引轮换。旧答复、跨群记录、控制中的卡和已变更的会话不能作为审核入口。
  function reviewPage(who, at, after, current) {
    if (!committed || !who.botId || who.user || who.roomId || !Number.isSafeInteger(at)) return
    const rows = index(committed).byIssuer.get(who.botId)
    if (!rows?.length) return
    const ids = []
    let pos = Number.isSafeInteger(after) && after >= 0 && after < rows.length ? after : -1
    for (let i=0; i<rows.length && ids.length<2; i++) {
      pos = (pos + 1) % rows.length
      const card = committed.cards[rows[pos]]
      if (card.isolatedOrder || card.source !== 'bot' || card.roomId || !reviewId(card,who) || !visible(card,who)) continue
      const last = card.deliveries.at(-1)
      if (last.sessionId !== card.sessionId || !Number.isSafeInteger(last.at) || last.at > at - 30 * 60000 ||
          last.acceptedAt || last.returnedAt || !current(card.botId,card.sessionId,card)) continue
      ids.push(card.id)
    }
    if (ids.length) return { ids, after:pos }
  }
  // 私聊回执只返回唯一原卡的编号。执行席或交付版次已变、卡片不再可见时，旧回执不能指向新交付。
  function reviewForReply(who, sender, sessionId, inputId, at) {
    const db = committed
    if (!db || who.roomId || !who.botId || sender === who.botId || !sessionId || !Number.isSafeInteger(at)) return
    let match
    for (const i of index(db).byOwner.get(sender) ?? []) {
      const card = db.cards[i]
      if (card.isolatedOrder || card.issuerId !== who.botId || card.source !== 'bot' || card.roomId) continue
      if (card.inputId !== inputId && !card.additions.some(item => item.inputId === inputId &&
          item.sessionId === sessionId && item.messageId && item.messageId === card.runs.at(-1)?.messageId)) continue
      if (match) return
      match = card
    }
    if (!match || !visible(match,who) || !reviewId(match,who) || match.sessionId !== sessionId ||
        match.deliveries.length !== 1 || match.runs.at(-1)?.inputId !== inputId) return
    const delivery = match.deliveries[0]
    if (delivery.sessionId === sessionId && Number.isSafeInteger(delivery.at) && delivery.at <= at) return match.id
  }
  // 仅基于已提交快照的派单人索引核验是否存在未验收/未退回的正式 review 交付，
  // 覆盖首轮与返工多轮交付（零写盘、隔离席位一律排除）。
  function hasPendingReviewReply({ issuerId, botId, replyTo } = {}) {
    const db = committed
    if (!db || !issuerId || !botId || issuerId === botId || typeof replyTo !== 'string' || !replyTo) return false
    if (isolated(issuerId) || isolated(botId)) return false
    const rows = index(db).byIssuer.get(issuerId)
    if (!rows?.length) return false
    for (const i of rows) {
      const card = db.cards[i]
      if (!card || card.isolatedOrder || card.source !== 'bot' || card.roomId) continue
      if (card.botId !== botId || card.issuerId !== issuerId || card.status !== 'review' || card.control) continue
      const last = card.deliveries?.at(-1)
      if (!last?.id || last.acceptedAt || last.returnedAt || last.completedAt) continue
      if (card.inputId === replyTo
          || card.lastCommand?.inputId === replyTo
          || card.runs?.some(r => r.inputId === replyTo)
          || card.additions?.some(a => a.inputId === replyTo)) return true
    }
    return false
  }
  // 仅基于已提交快照判断原派单在看板上的全部关联卡是否均已终态（'done' / 'cancelled' / false），
  // 用于安全退役残留 recoveryTurns 与僵尸 state.works（隔离席位、群卡、无卡、存在任意未结卡或 control 时一律返回 false）。
  function isPeerWorkTerminal(inputId, issuerId, botId) {
    const db = committed
    if (!db || typeof inputId !== 'string' || !inputId || !issuerId || !botId || issuerId === botId) return false
    if (isolated(issuerId) || isolated(botId)) return false
    const rows = index(db).byIssuer.get(issuerId)
    if (!rows?.length) return false
    let matched = 0
    let allDone = true
    for (const i of rows) {
      const card = db.cards[i]
      if (!card || card.isolatedOrder || card.source !== 'bot' || card.roomId) continue
      if (card.botId !== botId || card.issuerId !== issuerId || card.inputId !== inputId) continue
      if (card.control || !closed(card)) return false
      if (card.status !== 'done') allDone = false
      matched += 1
    }
    if (matched === 0) return false
    return allDone ? 'done' : 'cancelled'
  }
  function checklistFinished(db, card) {
    if (!card.steps.every(s => s.done)) return false
    const required = deps(db,card).filter(c => c.required)
    return Boolean((card.steps.length || required.length) && required.every(c => c.status === 'done'))
  }
  // 在其他正常回合补完原卡或通过最后一项依赖，仍须提交证据。不能因补报清掉交付义务。
  function checkDelivery(db,card,at) {
    if (card.status !== 'doing' || card.control || card.reportDue === 'delivery') return
    const last = card.runs.at(-1)
    if (!(last?.recovery ?? last)?.closeout || !(card.proposal || checklistFinished(db,card))) return
    card.reportDue = 'delivery'
    record(card,'report-delivery','host',at,'',false)
  }
  // 仅读取执行方当前范围内需要复核的记录。不取交付正文或其他会话历史。
  // 不重复扫描没有变化的旧意向。弱引用不延长卡片或证据的生命周期。
  const inspected = new WeakSet()
  async function checksFor(who, sessionId, beforeTurn) {
    await tail
    const db = await load(), missing = [], due = [], drafts = []
    for (const i of index(db).byOwner.get(who.botId) ?? []) {
      const card = db.cards[i]
      if (card.roomId !== who.roomId || card.status !== 'doing' || card.control ||
          !visible(card, who) || !isOwner(card, who)) continue
      if (card.reportDue && !reminderOnly(db,card,who)) due.push(card.id)
      const last = card.runs.at(-1), run = last?.recovery ?? last
      const draft = card.proposal
      if (!who.roomId && !card.command && card.reportDue === 'delivery' && draft?.id &&
          draft.sessionId === sessionId && last?.sessionId === sessionId && run?.closeout?.result === 'delivery' &&
          run.messageId && Number.isSafeInteger(run.turn) && draft.at >= run.at && draft.at <= run.closeout.at &&
          card.events.at(-1)?.action === 'report-delivery' && card.events.at(-2)?.action === 'awaiting-conclusion' &&
          card.events.at(-2).by === who.botId && card.events.at(-2).at === draft.at && draft.evidence.includes('message:next') &&
          run.turn < beforeTurn && !inspected.has(draft) && drafts.length < 16 &&
          !receiptSummary(card,draft.summary,draft.evidence)) {
        inspected.add(draft)
        drafts.push({ id:card.id, turn:run.turn, runId:run.runId, messageId:run.messageId, events:card.events.length,
          source:card.source, issuerId:card.issuerId, inputId:last.inputId,
          proposal:{ id:draft.id, at:draft.at, summary:draft.summary, evidence:[...draft.evidence] } })
      }
      if (!run || run.closeout || last.sessionId !== sessionId ||
          !Number.isSafeInteger(run.turn) || !run.messageId) continue
      missing.push({ id:card.id, sessionId, turn:run.turn, runId:run.runId, messageId:run.messageId,
        ...(card.source === 'bot' && !card.roomId && !last.recovery && !card.deliveries.length
          ? { inputId:last.inputId } : {}) })
    }
    return { due, missing, drafts }
  }
  // 只核对已绑定的最后一轮。收尾不是进展，不改勾选、验收、真实进展时间或控制请求。
  function closeout(who, inputs) {
    return command(db => {
      const results = []
      for (const row of inputs) {
        const before = find(db, row.id)
        if (!before || !isOwner(before, who) || before.roomId !== who.roomId ||
            !visible(before, who) || closed(before)) continue
        const last = before.runs.at(-1), target = last?.recovery ?? last
        if (!target || target.closeout || last.sessionId !== row.sessionId ||
            target.runId !== row.runId || target.turn !== row.turn || target.messageId !== row.messageId) continue
        const card = mutable(db, row.id)
        const current = card.runs.at(-1)
        const run = current.recovery ?? current
        const at = now()
        let result = card.control ? 'control' : card.status
        if (card.status === 'doing' && !card.control) {
          const progressed = card.events.some((e,i) =>
            (Number.isSafeInteger(run.eventIndex) ? i >= run.eventIndex : e.at >= run.at) &&
            e.by === who.botId && ['step','progress','block','resume'].includes(e.action))
          const due = card.proposal || checklistFinished(db,card) || card.reportDue === 'delivery'
            ? 'delivery' : progressed ? undefined : 'progress'
          result = due ?? 'reported'
          if (due !== card.reportDue) {
            if (due) {
              card.reportDue = due
              record(card, 'report-' + due, 'host', at, '', false)
            } else delete card.reportDue
          }
        }
        recordCloseout(db,card,run,at,result)
        results.push({ id:card.id, result })
      }
      return results
    })
  }
  // 只认成功提交的那一版卡。其他回合写入会替换对象，自动使旧关联失效。
  const resumedBy = new WeakMap()
  function interrupted(runId, ids, kind, resumed) {
    return command(db => {
      // 与恢复操作共用串行写队列，等到前序写入落盘后再读取关联。
      for (const id of resumed ? new Set([...ids,...resumed]) : ids) {
        const previous = find(db, id)
        const latest = previous?.runs.at(-1)
        if (previous?.status !== 'doing' || previous.control || previous.command ||
            (resumedBy.get(previous) ?? latest?.recovery?.runId ?? latest?.runId) !== runId) continue
        const card = mutable(db, id)
        card.status = 'blocked'
        card.reason = kind === 'aborted' ? '执行回合中断，请核对已完成的步骤。' : FAILED_RUN_REASON
        record(card, 'block', 'host', now(), card.reason, false)
      }
    })
  }
  // 启动对账与回合结束事件共用同一写入队列。上轮退出之后有编辑、操作或续办时，一律以较新的记录为准。
  function reconcileExits(who,sessionId,verified) {
    const turns = new Map(verified.map(row => [row.turn,row]))
    return command(db => {
      for (const i of index(db).byOwner.get(who.botId) ?? []) {
        const prior = db.cards[i]
        if (prior.status !== 'doing' || prior.control || prior.command || prior.roomId !== who.roomId ||
            !isOwner(prior,who) || !visible(prior,who)) continue
        const last = prior.runs.at(-1), run = last?.recovery ?? last
        const row = turns.get(run?.turn)
        if (!row || !run || run.closeout || last.sessionId !== sessionId || !row.ids.has(run.messageId) ||
            !(run.at >= row.since && run.at < row.at && prior.updatedAt < row.at)) continue
        if (row.exitTurn !== undefined && (!row.attemptRejected || !row.disposed ||
            prior.roomId || prior.source !== 'bot' || prior.sessionId !== sessionId ||
            prior.messageId !== run.messageId || prior.issuerId !== row.issuerId ||
            prior.inputId !== row.inputId || last.inputId !== row.inputId || run.runId !== row.rejectedRunId ||
            last.recovery || prior.deliveries.length || prior.proposal)) continue
        const card = mutable(db,prior.id)
        card.status = 'blocked'
        card.reason = '宿主退出时执行回合中断。请核对已完成的步骤和续办状态。'
        record(card,'block','host',now(),card.reason,false)
      }
    })
  }
  const changing = new Map()
  function act(who, args, guardReply, continuation, ticket) {
    // 控制请求进入写队列即暂缓本卡交接，待写入成功或失败后再以实际状态为准。
    const control = ['cancel','pause','block','checkpoint'].includes(args.action)
    const id = args.id
    const result = command(db => {
      const priorVersion = continuation && find(db,args.id)
      const card = mutable(db, args.id)
      check(visible(card, who), 'Task unavailable')
      check(who.user || !reminderOnly(db,card,who), 'Reminder for an accepted task. Check the original card and do not repeat work.')
      const owner = isOwner(card, who), issuer = isIssuer(card, who)
      if (card.isolatedOrder) check(args.action !== 'link' && (!issuer || args.action === 'accept'), 'Task unavailable')
      const at = now(), by = subject(who)
      check(!card.control || ['edit', 'unpause', 'checkpoint'].includes(args.action), 'Waiting for a task checkpoint')
      if (owner && who.roomId === card.roomId && ['plan','step','progress','block','resume','submit'].includes(args.action)) {
        checkWorkState(card)
      }
      // 在私聊中仍可查看本人参与的群任务，但不能据此绕过阻塞状态去更新清单。
      if (owner && card.status === 'blocked' && ['plan','progress','step'].includes(args.action)) {
        throw new Error('Task blocked. Use get(id) to verify the reason and saved steps. Only when resolved, use resume(id) before reporting progress.')
      }
      let detail = ''
      let saveRating
      const ratingOnly = args.action === 'score'
      const withRating = !args.pendingId && (args.importance !== undefined || args.urgency !== undefined) &&
        ['plan','progress','step','block','submit'].includes(args.action)
      if (ratingOnly || withRating) {
        // mutable 的副本没有原卡的弱引用。只认本轮本席已恢复且期间未被其他写入替换的版本。
        const resumed = continuation?.runId && continuation.sessionId === who.sessionId &&
          continuation.ids.has(card.id) && resumedBy.get(priorVersion) === continuation.runId && continuation.current?.()
        // 只允许在原会话补报最近已收尾回合的进度时附带评分。重复步骤仍在保存评分前返回。
        const last = card.runs.at(-1), run = last?.recovery ?? last
        const reporting = card.reportDue === 'progress' && card.status === 'doing' &&
          who.sessionId && last?.sessionId === who.sessionId && run.runId && run.messageId &&
          Number.isSafeInteger(run.turn) && run.closeout?.result === 'progress' &&
          ['progress','step'].includes(args.action)
        check(owner && card.roomId === who.roomId && !card.isolatedOrder && !isolated(card.botId) &&
          (!who.sessionId || who.sessionId === card.sessionId) && card.registeredAt !== undefined &&
          ['ready','doing'].includes(card.status) && !card.proposal && !card.command && (!card.reportDue || reporting) &&
          !recoveryPending(resumed ? priorVersion : card) && !needsCloseout(card,bootAt) && !noticeReview(db,card), 'Score only your own active task in its original chat')
        check(validScore(args.importance) && validScore(args.urgency), 'Use whole numbers from 0 to 100 for importance and urgency')
        const changed = !card.rating || card.rating.automatic || card.rating.importance !== args.importance ||
          card.rating.urgency !== args.urgency
        if (changed) saveRating = () => {
          // 跟随当前步骤一次落盘。后续清单或证据校验失败时，整次写入一起撤销。
          card.rating = { importance:args.importance, urgency:args.urgency, by, at }
          record(card, 'score', by, at, args.importance + ' / ' + args.urgency, false)
        }
        if (args.action !== 'step') saveRating?.()
        if (ratingOnly) {
          if (resumed) resumedBy.set(card,continuation.runId)
          return view(db,card,who)
        }
      }
      switch (args.action) {
        case 'edit':
          check(who.user && !closed(card), 'Only the user can edit an open task')
          if (args.priority !== undefined) {
            check(['low', 'normal', 'high', 'urgent'].includes(args.priority), 'Invalid priority')
            if (card.priority !== args.priority) card.scoreOverride = initialRating(args.priority)
            card.priority = args.priority
          }
          if (args.importance !== undefined || args.urgency !== undefined) {
            check(!card.isolatedOrder && !isolated(card.botId),'Task unavailable')
            const next = { ...card.scoreOverride }
            for (const key of ['importance','urgency']) {
              if (args[key] === undefined) continue
              check(args[key] === null || validScore(args[key]),'Use a whole number from 0 to 100')
              if (args[key] === null) delete next[key]
              else next[key] = args[key]
            }
            if (Object.keys(next).length) card.scoreOverride = next
            else delete card.scoreOverride
            detail = (next.importance ?? 'auto') + ' / ' + (next.urgency ?? 'auto')
          }
          if (args.dueAt !== undefined) {
            check(args.dueAt === null || (Number.isSafeInteger(args.dueAt) && args.dueAt > 0 && args.dueAt <= 8640000000000000), 'Invalid due date')
            card.dueAt = args.dueAt
          } else if (card.dueAt == null) card.dueAt = deadline(card)
          if (args.notes !== undefined) card.notes = args.notes === '' ? '' : required(args.notes, 4000)
          break
        case 'link': {
          check(owner && !closed(card) && card.roomId === who.roomId, 'Task unavailable')
          const { kind, id } = args.ref ?? {}
          uniqueLink(db, card, { kind, id }, card.id)
          if (card.links.some(r => r.kind === kind && r.id === id)) return view(db, card, who)
          check(card.links.length < 100, 'Too many linked records')
          card.links.push({ kind, id })
          detail = kind
          break
        }
        case 'plan': {
          check(!card.blockage, '有受阻步骤。先核对解除条件，不能用重排清单跳过。')
          check(owner && active(card), 'Not an active task')
          const incoming = checklist(args.steps)
          const items = new Set(card.steps.map(step => step.text))
          for (const item of incoming) if (!items.has(item.text)) {
            card.steps.push(item)
            items.add(item.text)
          }
          check(card.steps.length <= 100, 'Too many checklist items')
          break
        }
        case 'cancel':
        case 'pause':
          check(who.user && !card.command && !closed(card) && (args.action === 'cancel' || card.status !== 'paused'), 'Control unavailable')
          if (['pending', 'paused', 'review'].includes(card.status)) {
            if (args.action === 'cancel') {
              card.status = card.status === 'pending' ? 'ended' : 'cancelled'
              detail = card.reason = args.reason ? required(args.reason) : 'Cancelled by user'
            } else {
              card.previous = card.status
              card.status = 'paused'
            }
          } else {
            card.control = { id: randomUUID(), type: args.action, by, at }
          }
          break
        case 'checkpoint':
          check(owner && card.control?.id && card.control.id === args.controlId, 'No matching control')
          detail = required(args.reason)
          card.checkpoint = { ...card.control, detail, savedAt: at }
          card.previous = card.status
          card.status = card.control.type === 'pause' ? 'paused' : 'cancelled'
          delete card.control
          break
        case 'unpause':
          check(who.user && (card.status === 'paused' || card.control?.type === 'pause'), 'Not paused')
          if (card.control) delete card.control
          else {
            card.status = card.previous
            delete card.previous
          }
          break
        case 'decline':
          check(owner && card.status === 'pending' && card.delivery === 'delivered', 'No pending assignment')
          card.status = 'ended'
          detail = card.reason = required(args.reason)
          break
        case 'register': {
          check(owner, 'Only the receiving bot can register')
          if (card.registeredAt !== undefined) return view(db, card, who)
          check(card.status === 'pending' && card.delivery === 'delivered', 'Assignment has not been delivered')
          if (card.reviewFirst && args.steps?.length) {
            check(args.steps.length === card.steps.length && card.steps.every((item,i) => item.text === args.steps[i]), '不能覆盖先审后做的原始清单。')
          } else if (args.steps?.length || !card.steps.length) card.steps = checklist(args.steps ?? [])
          card.registeredAt = at
          if (!card.isolatedOrder && !isolated(card.botId)) card.rating = { ...intakeRating(card), by, at, automatic:true }
          card.status = 'ready'
          break
        }
        case 'start':
          check(owner && card.status === 'ready', 'A registration receipt is required')
          card.status = 'doing'
          break
        case 'block': {
          check(owner && active(card), 'Not an active task')
          detail = required(args.reason)
          const plan = blockingPlan(card,args,at,deps(db,card))
          if (card.blockage && detail === card.reason &&
              JSON.stringify({ ...card.blockage, at }) === JSON.stringify(plan)) return view(db, card, who)
          const prior = card.blockage
          if (prior && prior.kind && prior.kind !== 'capacity') {
            // 旧卡缺子卡编号时，只允许原席按当前版本补正误选的等待类型。补正不等于恢复。
            const correcting = missingChild(prior) && card.status === 'blocked' && !card.isolatedOrder &&
              !isolated(card.botId) && !card.command && !card.proposal && who.roomId === card.roomId &&
              who.sessionId && who.sessionId === card.sessionId && Number.isSafeInteger(prior.at) &&
              args.heldSince === prior.at && ['external','user','approval'].includes(plan.kind) &&
              prior.reason === plan.reason && prior.all && plan.all && prior.indexes.length === plan.indexes.length &&
              !deps(db,card).some(child => child.required && child.status !== 'done')
            check(!plan.incomplete && (plan.kind === prior.kind || correcting) && (!prior.releaseWhen || plan.releaseWhen === prior.releaseWhen) &&
              (!prior.afterTaskId || plan.afterTaskId === prior.afterTaskId) && prior.indexes.every(index => plan.indexes.includes(index)),
              '需核实原有条件后再解除，不能用改报阻塞绕过。')
          }
          if (prior) plan.at = Math.max(at,prior.at+1)
          card.blockage = plan
          card.status = plan.incomplete || plan.all ? 'blocked' : 'doing'
          card.reason = detail
          break
        }
        case 'release':
          check(who.user && active(card) && card.blockage && card.blockage.at === args.heldSince &&
            ['user','approval'].includes(card.blockage.kind), '等待条件已变化，请重新核对原卡。')
          detail = required(args.reason)
          delete card.blockage
          delete card.reason
          card.status = 'doing'
          break
        case 'resume':
          check(owner && (card.status === 'blocked' || card.status === 'doing' && card.blockage), 'Not a blocked task')
          if (card.blockage) {
            const { kind, afterTaskId } = card.blockage
            check(!['user','approval'].includes(kind), '等待用户确认，执行席不能自行解除。')
            if (missingChild(card.blockage)) throw new Error('必需子卡尚未通过或正式豁免。' + childRule)
            if (kind === 'dependency') check(deps(db,card).some(child => child.id === afterTaskId &&
              (child.status === 'done' || !child.required && child.waiver)), '必需子卡尚未通过或正式豁免。')
            if (kind === 'external') {
              check(typeof args.outcome === 'string' && args.outcome.trim(), '请在 outcome 提供解除外部阻塞的核实结果。')
              detail = required(args.outcome)
            }
          }
          card.status = 'doing'
          delete card.blockage
          delete card.reason
          break
        case 'waive':
          check(issuer, 'Only the issuer can change an open dependency')
          check(card.parentId, '该卡没有父任务。免除依赖只适用于必需子卡。')
          check(card.required, '该子卡已不是必需依赖。')
          check(active(find(db, card.parentId)), '请先核对父任务状态，当前不能免除依赖。')
          detail = required(args.reason)
          card.required = false
          card.waiver = detail
          break
        case 'progress': {
          check(owner && who.roomId === card.roomId, 'Only the current owner may report progress')
          check(card.status === 'doing', card.status === 'ready'
            ? 'Task registered. Use start(id) when beginning work, before reporting progress.'
            : 'Task not in progress. Use get(id) to verify its status before proceeding.')
          detail = required(args.outcome)
          const previous = card.events.findLast(event => event.action === 'progress')
          check(previous?.detail !== detail, 'Progress is unchanged')
          break
        }
        case 'step': {
          const item = card.steps[args.index]
          check(owner && card.status === 'doing', 'Invalid task step. Check the task status with get(id).')
          check(Number.isInteger(args.index) && item, card.steps.length
            ? 'Invalid task step. Use get(id) and a zero-based index from 0 to ' + (card.steps.length - 1) + '.'
            : 'Invalid task step. No checklist exists. Use progress(id,outcome) or plan(id,steps) first.')
          if (card.reviewFirst && args.index === 1) check(card.steps[0].done && card.steps[0].reviewPassed === true, '请先核实审核已通过，再执行下一步。')
          check(stepAvailable(card,args.index), '这一步仍在等待。解除条件满足后先 resume，再记录完成。')
          const outcome = required(args.outcome)
          // 迟到的重复回执既不撤销新评分，也不是当前步骤的安全切换点。
          if (item.done && item.outcome === outcome) return { ...view(db, card, who), stepUnchanged:true }
          if (card.reviewFirst && args.index === 0) {
            check(args.reviewPassed === true, '仅在核实审核通过时传 reviewPassed:true，否则保留未完成并报告阻塞。')
            item.reviewPassed = true
          }
          saveRating?.()
          item.outcome = outcome
          item.done = true
          if (card.blockage && card.steps.every((step,i) => step.done || card.blockage.indexes.includes(i))) {
            card.status = 'blocked'
          }
          detail = String(args.index + 1) + ' · ' + outcome
          break
        }
        case 'submit': {
          check(!card.blockage, '仍有受阻步骤，请核对解除条件。')
          check(owner && card.status === 'doing' && (!args.pendingId || args.pendingId === card.proposal?.id), 'Only the working bot can submit')
          // 排队等待写盘时，原请求可能已撤回或会话已换段。保留尚未绑定回复的提交记录。
          if (args.pendingId && guardReply) check(guardReply(card), 'Task submission changed')
          const finish = args.pendingId ? card.proposal?.complete === true : args.complete === true
          if (finish) check(ownsUserOrder(card,who) && !isolated(card.botId) && !card.command && !card.control,
            'Only the assigned bot can complete a user task')
          if (args.priorRun) {
            const last = card.runs.at(-1)
            check(!card.control && !card.command && !card.roomId && !who.roomId &&
              last?.sessionId === args.sessionId && (last?.recovery ?? last)?.runId === args.priorRun &&
              card.events.length === args.priorEvents && card.reportDue === 'delivery' &&
              card.proposal?.sessionId === args.sessionId && card.proposal?.summary === args.summary, 'Task submission changed')
          }
          if (card.steps.some(item => !item.done)) {
            const open = card.steps.flatMap((item,i) => item.done ? [] : [i])
            throw new Error('Checklist incomplete. Use get(id) to verify each open step. Zero-based index: ' + open.join(', ') + '.')
          }
          const requiredChildren = deps(db, card).filter(c => c.required)
          check(requiredChildren.every(c => c.status === 'done'), 'A required dependency is still open')
          check(Array.isArray(args.evidence) && args.evidence.length > 0 && args.evidence.length <= 32, 'Evidence is required')
          const evidence = args.evidence.map(value => {
            const ref = required(value)
            check(!ref.includes('\0') && /^(?:message:\S+|file:[^\r\n]+|https?:\/\/\S+)$/iu.test(ref), 'Expected message, file or URL evidence')
            return ref
          })
          // 超长与空值分开报告。只返回长度，不回显原文，也不静默截断交付证据。
          const summary = checkSummary(args.summary)
          check(!receiptSummary(card,summary,evidence), RECEIPT_ERROR)
          const files = args.pendingId ? card.proposal.files : args.files
          const proof = files?.length ? { files:structuredClone(files) } : {}
          if (evidence.includes('message:next')) {
            // 只用宿主传入的本轮接单记录，在写入队列内复核。工具参数不能指定收件人。
            check(!guardReply || guardReply(card), 'message:next requires this task to match the current reply. Keep unrelated results out of this answer. Use verified file or URL evidence, or wait for the original request.')
            const sessionId = required(args.sessionId, 512)
            card.proposal = { sessionId, summary, evidence, id: randomUUID(), at, ...proof, ...(finish ? { complete:true } : {}) }
            record(card, 'awaiting-conclusion', by, at)
            checkDelivery(db,card,at)
            return view(db, card, who)
          }
          const delivery = { id: randomUUID(), at, sessionId: args.sessionId, summary, evidence, ...proof,
            steps: structuredClone(card.steps), dependencies: requiredChildren.map(c => c.id) }
          card.deliveries.push(delivery)
          card.status = 'review'
          detail = delivery.id
          if (finish) {
            // 交付和执行人完成同一次持久化，保留两条事件，不生成用户验收记录。
            record(card, 'submit', by, at, detail)
            card.status = 'done'
            args = { ...args, action:'complete' }
          }
          break
        }
        case 'remind':
          check(who.user && !closed(card) && !card.command && card.status !== 'paused', 'Reminder unavailable')
          detail = args.reason ? required(args.reason, 500) : ''
          card.command = { id: randomUUID(), type: args.action, by, at, reason: detail }
          break
        case 'complete':
        case 'rework':
        case 'accept': {
          const submission = card.deliveries.at(-1)
          const finishing = args.action === 'complete'
          const reopen = args.action === 'rework' && who.user === true && selfCompleted(card)
          if (finishing) check(ownsUserOrder(card,who) && !isolated(card.botId), 'Only the assigned bot can complete a user task')
          else check(issuer, 'Only the issuer may review this submission')
          check(!card.command, 'A task command is already in progress. Check the task before reviewing.')
          check((card.status === 'review' || reopen) && submission?.id, 'Task is not awaiting review')
          check(typeof args.deliveryId === 'string' && args.deliveryId.trim(), 'Missing deliveryId. Use get(id), review the evidence and pass that deliveryId with the task id.')
          check(submission.id === args.deliveryId, 'Submission changed. Use get(id) and review the new delivery before deciding.')
          if (args.action === 'rework') {
            detail = required(args.reason, REVIEW_TEXT_LIMIT)
            card.command = { id: randomUUID(), type: args.action, reason: detail, by, at, deliveryId: submission.id }
            break
          }
          if (finishing) {
            check(!submission.acceptedAt && !submission.returnedAt && !card.proposal &&
              Boolean(submission.summary?.trim()) && submission.evidence?.length &&
              !submission.evidence.includes('message:next') && !receiptSummary(card, submission.summary, submission.evidence),
            'A verified delivery is required to complete a user task')
            check(card.steps.every(step => step.done), 'Checklist incomplete')
            check(deps(db,card).every(child => !child.required || child.status === 'done'), 'A required dependency is still open')
          } else submission.acceptedAt = at
          card.status = 'done'
          detail = submission.id
          break
        }
        default: throw new Error('Unknown task action')
      }
      const progress = !['edit', 'score', 'link', 'pause', 'cancel', 'unpause', 'remind'].includes(args.action)
      if (card.proposal && (progress || card.status !== 'doing')) delete card.proposal
      record(card, args.action, by, at, detail, progress)
      const parent = mutable(db, card.parentId)
      if (['step','resume','unpause'].includes(args.action)) checkDelivery(db,card,at)
      if (progress && parent && !closed(parent)) {
        record(parent, 'child-' + args.action, by, at, card.id, args.action === 'accept' && card.required)
        if (args.action === 'accept' || args.action === 'waive') checkDelivery(db,parent,at)
      }
      if (continuation && owner && card.status === 'doing' && card.roomId === who.roomId &&
          card.sessionId === continuation.sessionId && card.registeredAt !== undefined &&
          card.delivery === 'delivered' && !card.links.some(ref => ref.kind === 'background')) {
        const row = card.runs.at(-1), run = row?.recovery ?? row
        if (row?.sessionId === card.sessionId && run?.runId && Number.isSafeInteger(run.turn) &&
            continuation.turn > run.turn && (args.action === 'resume' || resumedBy.get(priorVersion) === continuation.runId)) {
          resumedBy.set(card,continuation.runId)
          continuation.ids.add(card.id)
        }
      }
      return view(db, card, who)
    }, ticket ? { ticket,who } : undefined)
    if (control) {
      changing.set(id, result)
      const done = () => { if (changing.get(id) === result) changing.delete(id) }
      result.then(done, done)
    }
    return result
  }
  // 只在传输层确认排队后改变返工状态。进程中断留下操作编号，以便核对；不会自动重发。
  function complete(id, op, result) {
    return command(db => {
      const card = mutable(db, id)
      if (card?.lastCommand?.id === op && op) return view(db, card, { user: true })
      const cmd = card?.command
      check(cmd && cmd.id === op, 'No matching dispatch')
      const at = now()
      if (result.error) {
        cmd.error = required(result.error)
        record(card, cmd.type + '-failed', cmd.by, at, cmd.error, false)
      } else {
        cmd.inputId = required(result.inputId, 512)
        if (cmd.type === 'rework') {
          const submission = card.deliveries.at(-1)
          check(submission.id === cmd.deliveryId && (card.status === 'review' ||
            (cmd.by === 'user' && selfCompleted(card))), 'Submission changed')
          Object.assign(submission, { reason: cmd.reason, returnedAt: at, inputId: cmd.inputId })
          card.status = 'ready'
        }
        record(card, cmd.type + '-sent', cmd.by, at, cmd.inputId, cmd.type === 'rework')
        // 群发言可能排在后续操作之后才读到，用原文和发起人一起核对这次投递。
        if (card.roomId && cmd.reason) card.events.at(-1).reason = cmd.reason
      }
      card.lastCommand = cmd
      delete card.command
      return view(db, card, { user: true })
    })
  }
  function summary(db, card, who) {
    if (card.isolatedOrder && isIssuer(card,who)) return isolatedReview(card,who)
    const { id, botId, issuerId, status, title, priority, delivery, roomId,
      updatedAt, createdAt, reason, parentId, messageId, inputId, source, control } = card
    const children = deps(db,card)
    const lastProgressAt = parentActivity(db,card,children)?.lastProgressAt ?? card.lastProgressAt
    let done = 0, total = card.steps.length
    for (const item of card.steps) if (item.done) done++
    for (const child of children) if (child.required) {
      total++
      if (child.status === 'done') done++
    }
    return { id, botId, issuerId, status, title, priority, dueAt:deadline(card), delivery, deliveryId: reviewId(card, who), lastProgressAt, roomId, updatedAt,
      reviewAt:card.status === 'review' && Number.isSafeInteger(card.deliveries.at(-1)?.at) ? card.deliveries.at(-1).at : undefined,
      selfCompleted:selfCompleted(card) || undefined,
      ...(card.blockage ? { checkAt:card.blockage.reviewAt, missingBlockDetails:card.blockage.incomplete } : {}),
      reportDue: card.status === 'doing' && !control ? card.reportDue : undefined,
      ...(card.status === 'pending' && card.expiresAt ? { expiresAt:card.expiresAt } : {}),
      createdAt, reason, messageId, inputId, source, progress: { done, total }, control: control && { ...control },
      parentId: parentId && visible(find(db, parentId), who) ? parentId : undefined,
      command: card.command && { type: card.command.type }, lastCommand: card.lastCommand && { error: card.lastCommand.error } }
  }
  // 侧栏不取明细。版本同时绑定本次进程、持久化序号和可见范围，不能跨窗口范围复用。
  async function workspace(who, { botId, since, countsOnly, incremental }) {
    check(who.user === true, 'User view required')
    await tail
    const db = await load()
    const include = card => visible(card, who) && (!botId || card.botId === botId || card.issuerId === botId)
    if (countsOnly === true) return { stats: boardStats(withDeadlines(db), now(),
      card => include(card) && !related(db,card,who)?.foldedInto) }
    const stamp = seq => JSON.stringify([viewEpoch, seq, who.roomId || '', botId || ''])
    const version = stamp(db.revision)
    if (version === since) return { version, unchanged:true }
    const changed = incremental === true ? changesSince(since, stamp, db) : undefined
    const cards = []
    for (const card of changed ?? db.cards) if (include(card)) {
      const { id, botId, issuerId, title, status, priority, dueAt, progress, delivery, control,
        lastProgressAt, updatedAt, createdAt, roomId, reason, command, parentId, lastCommand, reviewAt, selfCompleted:ownerFinished } = summary(db, card, who)
      const archived = closed(card)
      const ranked = !archived && !card.isolatedOrder
      const item = { id, botId, issuerId, title, status, priority, dueAt, progress, delivery, lastProgressAt, roomId,
        reportDue: card.status === 'doing' && !control ? card.reportDue : undefined,
        reviewAt, selfCompleted:ownerFinished,
        // 列表只需要两个数，详情才返回来源。旧卡和已归档卡不增加传输量。
        importance:ranked ? card.scoreOverride?.importance ?? card.rating?.importance : undefined,
        urgency:ranked ? card.scoreOverride?.urgency ?? card.rating?.urgency : undefined,
        updatedAt, createdAt, parentId, reason, pendingControl:control?.type, pendingDispatch:command?.type,
        failed:lastCommand?.error, archived }
      if (recoveryPending(card)) item.recoveryPending = true
      else if (needsCloseout(card,bootAt)) item.needsCloseout = true
      else if (noticeReview(db,card)) item.noticeReview = true
      const relatedCard = related(db,card,who)
      if (relatedCard) Object.assign(item,relatedCard)
      cards.push(item)
    }
    return changed ? { version, base:since, patch:cards } : { version, cards }
  }
  async function list(who, { compact = false, filter, after, limit = Infinity, ownerId, actionable = false, intake } = {}) {
    await tail
    const db = await load()
    const table = index(db)
    if (after !== undefined) check(visible(find(db, after),who), 'Task cursor unavailable')
    const position = after === undefined ? -1 : table.byId.get(after)
    const rows = []
    const owned = ownerId ? table.byOwner.get(ownerId) ?? [] : undefined
    const size = owned ? owned.length : db.cards.length
    for (let i = owned ? 0 : position + 1; i < size; i++) {
      const n = owned ? owned[i] : i
      if (n <= position) continue
      const card = db.cards[n]
      if (filter && !filter(card)) continue
      if (!visible(card,who)) {
        // 恢复时只剩消息正文，显式任务可能看似普通对话。失去原群权限也不能免登记执行。
        if (intake && (card.isolatedOrder || isolated(card.botId) || card.issuerId && isolated(card.issuerId)) &&
            (card.inputId === intake.inputId || intake.refMap.has(card.id))) {
          throw new Error('Task unavailable')
        }
        continue
      }
      if (!actionable || !reminderOnly(db,card,who)) rows.push(card)
      if (rows.length >= limit) break
    }
    if (!compact) return rows.map(card => structuredClone(view(db, card, who)))
    // 只有 Bot 的工具列表需要依赖提示。侧栏和全局看板不增加检查或字段。
    return rows.map(card => {
      const result = summary(db, card, who)
      if (!isOwner(card,who)) return result
      let stopped = 0
      for (const i of index(db).children.get(card.id) ?? []) {
        if (stoppedRequired(card, db.cards[i], who)) stopped++
      }
      if (stopped) result.stoppedRequired = stopped
      return result
    })
  }
  async function get(who, id, history) {
    await tail
    const db = await load(), card = find(db, id)
    if (!visible(card, who)) return
    const visibleCard = view(db, card, who)
    if (card.isolatedOrder && isIssuer(card,who)) return visibleCard
    Object.assign(visibleCard,related(db,card,who))
    if (who.user && routing) visibleCard.followUp=describe(db,card)
    // 先按可见范围过滤，再按已展示记录的位置向前取。追加事件不会挤走上次翻页的边界。
    // 详情只需最后一次执行。证据核对和写入仍然使用完整原卡和原始交付编号。
    if (history && typeof history === 'object') {
      visibleCard.history = {}
      for (const [name,size] of [['events',40],['deliveries',4],['additions',20],['dependencies',24]]) {
        const rows = visibleCard[name]
        const total = rows.length
        const n = history[name]
        const end = Number.isSafeInteger(n) && n > 0 ? Math.min(n,total) : total
        const start = Math.max(0,end-size)
        visibleCard.history[name] = { start, end, total, size }
        visibleCard[name] = rows.slice(start,end)
      }
      visibleCard.runs = visibleCard.runs.slice(-1)
    }
    return structuredClone(visibleCard)
  }
  async function linked(who) {
    await tail
    const db = await load()
    const used = new Set()
    for (const i of index(db).byOwner.get(who.botId) ?? []) {
      const c = db.cards[i]
      if (c.roomId !== who.roomId || !visible(c,who)) continue
      used.add('assignment:' + c.inputId)
      for (const item of c.additions) used.add('assignment:' + item.inputId)
      for (const ref of c.links) used.add(ref.kind + ':' + ref.id)
    }
    return used
  }
  // 仅调度已经在原会话登记的本席工作。队列取自已提交快照，不复制历史、证据或发件地址。
  async function nextPage(who, query) {
    await tail
    await load()
    return executionOrder(who,query)
  }
  function executionOrder(who, { sessionId, ids, recipient, after, limit = Infinity } = {}) {
    const db = committed
    if (!db || !sessionId || !who.botId || who.user || isolated(who.botId) ||
        loadedAt !== generation() || !writable() || !owns()) return []
    const rows = [], at = now()
    const table = index(db)
    // 仅沿用同一受众在本会话确认过的步骤。历史收据不授权重投或唤醒。
    function sameAudience(card) {
      if (recipient?.user) return !card.roomId && fromUser(card)
      if (recipient?.roomId) return card.roomId === recipient.roomId && who.roomId === card.roomId
      return Boolean(recipient?.issuerId && card.source === 'bot' && !card.roomId && card.issuerId === recipient.issuerId)
    }
    const positions = ids && !recipient ? Array.from(ids, id => table.byId.get(id)) : table.byOwner.get(who.botId) ?? []
    for (const position of positions) {
      const card = db.cards[position]
      if (!card || card.botId !== who.botId || card.sessionId !== sessionId || card.roomId !== who.roomId ||
          card.isolatedOrder || !['ready','doing'].includes(card.status) || card.control || card.command ||
          card.delivery !== 'delivered' || card.registeredAt === undefined || card.proposal ||
          card.reportDue || recoveryPending(card) || needsCloseout(card,bootAt) ||
          !visible(card,who) || noticeReview(db,card) || related(db,card,who)?.foldedInto || reminderOnly(db,card,who) ||
          card.links.some(r => r.kind === 'background')) continue
      const unstarted = card.steps.some((step,i) => !step.done && stepAvailable(card,i))
      if (card.blockage && (!unstarted || card.blockage.incomplete)) continue
      if (ids && !ids.has(card.id)) {
        if (card.status !== 'doing' || !sameAudience(card) || !unstarted || card.links.length ||
            !card.steps.some(step => step.done)) continue
        const last = card.runs.at(-1)
        const run = last?.recovery ?? last
        if (last?.sessionId !== sessionId || !run?.messageId || !Number.isSafeInteger(run.turn) ||
            run.closeout?.result !== 'reported' || run.closeout.at < run.at || !Number.isSafeInteger(run.checkedAt)) continue
      }
      if (!unstarted && deps(db,card).some(child => child.required && child.status !== 'done')) continue
      const { id, priority, rating, scoreOverride, createdAt, status } = card
      rows.push({ id, priority, rating, scoreOverride, createdAt, status, dueAt:deadline(card) })
    }
    const sorted = rankTasks(rows,at)
    const cursor = after === undefined ? -1 : sorted.findIndex(row => row.id === after)
    check(after === undefined || cursor >= 0,'Task order changed. List again.')
    return sorted.slice(cursor+1,cursor+1+limit).map(row => ({
      id:row.id, status:row.status, ...taskScore(row,at), dueAt:row.dueAt,
      rated:Boolean(row.rating && !row.rating.automatic),
    }))
  }
  // 清理时只认当前写锁下已保存、已登记且实际进过执行回合的未结派单。
  async function preparePeerWork() {
    if (!stopping && writable() && owns()) await load()
  }
  function pendingPeerWork({ includeCancelled = false } = {}) {
    if (stopping || !committed || loadedAt !== generation() || !writable() || !owns()) return undefined
    return openPeerWork(committed.cards, includeCancelled)
  }
  // 同一个输入可拆成多张卡。部分取消不能冲掉另一项交付，清理器也不能代交旧答复。
  function peerReplyState(id, from, to) {
    if (stopping || !committed || loadedAt !== generation() || !writable() || !owns()) return 'unavailable'
    const rows = index(committed).byIssuer.get(from) ?? []
    let open = false, stopped = false, submitted = false, cancelled = false
    for (const i of rows) {
      const c = committed.cards[i]
      if (c.inputId !== id || c.botId !== to || c.issuerId !== from || !verifiedPeer(c)) continue
      if (changing.has(c.id)) return 'unavailable'
      if (c.control || ['paused','blocked'].includes(c.status)) stopped = true
      else if (c.status === 'cancelled') cancelled = true
      else if (active(c)) open = true
      else if (c.status === 'done' || (c.status === 'review' && c.deliveries?.length)) submitted = true
      else stopped = true
    }
    if (stopped) return 'restricted'
    if (open) return cancelled ? 'partial' : 'open'
    if (submitted) return cancelled ? 'mixed' : 'submitted'
    if (cancelled) return 'cancelled'
  }
  function verifiedPeer(card) {
    return card.source === 'bot' && card.issuerId && !card.roomId && !card.isolatedOrder &&
      card.delivery === 'delivered' && Number.isSafeInteger(card.registeredAt) &&
      card.runs.some(r => r.inputId === card.inputId && Number.isSafeInteger(r.checkedAt)
        && r.sessionId === card.sessionId && Number.isSafeInteger(r.turn))
  }
  function *openPeerWork(cards, includeCancelled) {
    for (const card of cards) {
      if ((active(card) || card.status === 'paused' || (includeCancelled && card.status === 'cancelled')) && verifiedPeer(card)) {
        yield { id:card.inputId, from:card.issuerId, to:card.botId }
      }
    }
  }
  // 通知只核对归属。不展开主卡全部子项、证据及历史，也不把上级卡交给收件席。
  async function noticeTarget({ issuerId, botId, parentId, senderSessionId, sessionId }, label) {
    await tail
    const db = await load(), parent = find(db,parentId), who = { botId:issuerId }
    if (!visible(parent,who) || parent.isolatedOrder || parent.botId !== issuerId ||
        parent.sessionId !== senderSessionId || parent.roomId || parent.control || parent.command ||
        !(active(parent) || parent.status === 'pending')) return
    if (!label) return true
    let target
    for (const i of index(db).children.get(parentId) ?? []) {
      const c = db.cards[i]
      if (c.botId !== botId || c.issuerId !== issuerId || c.source !== 'bot' || c.roomId ||
          c.sessionId !== sessionId || !c.title.includes(label) || closed(c)) continue
      if (target || !visible(c,who) || c.isolatedOrder || c.control || c.command || c.waiver || !c.required ||
          !['pending','doing','ready'].includes(c.status) || !['sent','delivered'].includes(c.delivery)) return
      target = { inputId:c.inputId, title:c.title }
    }
    return target
  }

  // 单向通知仅允许原收件席看到自己原卡的交付状态，避免构造整张卡的历史及关联信息。
  function deliveryAfterNotice(who, sessionId, issuer, id, sent, received) {
    const card = committed && find(committed,id)
    if (!card || !visible(card,who) || card.isolatedOrder || card.roomId || card.source !== 'bot' ||
        card.botId !== who.botId || card.issuerId !== issuer || card.sessionId !== sessionId ||
        card.control || card.command || card.delivery !== 'delivered' || !['review','done'].includes(card.status)) return
    const proof = card.deliveries.at(-1)
    if (proof?.id && proof.sessionId === sessionId && !proof.returnedAt &&
        [sent,received,proof.at,card.registeredAt].every(Number.isSafeInteger) &&
        card.registeredAt <= sent && sent < proof.at && proof.at <= received &&
        (card.status === 'review' ? !proof.acceptedAt : Number.isSafeInteger(proof.acceptedAt))) return card.status
  }
  function controlState(id) {
    const card = committed && find(committed, id)
    return card && { status: card.status, type: card.control?.type, controlId: card.control?.id }
  }
  const { drive,describe,validClaim,recordCloseout }=createBoardDrive({
    read:async()=>{await tail;return load()},
    command,find,mutable,deps,now,bot,visible,isolated,deadline,record,routing,
    savedReview:(row,proof)=>{
      const saved=savedTurns.get(JSON.stringify([row.sessionId,proof.turn]))
      return saved?.role==='board' && saved.exchange==='board-'+row.token && saved.botId===row.actor &&
        !saved.roomId && saved.since===proof.since && saved.startSeq===proof.startSeq
    },
    skip:(db,card)=>recoveryPending(card) && 'recovery' || needsCloseout(card,bootAt) && 'closeout' ||
      noticeReview(db,card) && 'notice' || related(db,card,{user:true})?.foldedInto && 'linked' ||
      reminderOnly(db,card,{botId:card.botId,roomId:card.roomId}) && 'linked',
  })
  return { drive, noticeTarget, preparePeerWork, pendingPeerWork, peerReplyState, hasPendingReviewReply, isPeerWorkTerminal, retainedRequestKeys, offer, delivery, extend, admit, restartAssignment, interrupted, reconcileExits, noteInterrupted, act, complete, list, get, controlState, executionOrder, nextPage, linked, workspace, checksFor, closeout, reportState, reviewPage, reviewForReply, deliveryAfterNotice, hasCompletions, readReceipt,
    settled, shutdown, sequence: () => sequence }
}
