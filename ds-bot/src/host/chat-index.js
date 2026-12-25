// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Reading a Bot's own chat: Session history pages, the SQLite FTS5 index, and the
// search, latest, and around reads behind read_own_chat.
//
// Chat index. read_own_chat searches a SQLite FTS5 table of every part of a Bot's own
// chat, ranked by BM25. The trigram tokenizer matches any run of three or more
// characters, so Chinese needs no word splitting; shorter words fall back to LIKE.
// The index is derived from the Session logs: a part catches up when it is read, an
// ended part is sealed once it is complete, and deleting the file only costs a
// rebuild. Without SQLite, read_own_chat scans the logs as before.
import { mkdir, stat, unlink } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { ANCHOR_LINE_MAX, HISTORY_PAGE, HISTORY_PAGES_MAX, HISTORY_SCAN_PAGES, HISTORY_TIMEOUT_MS, OWN_CHAT_BRIEF, OWN_CHAT_LINE_MAX, OWN_CHAT_READ, OWN_CHAT_SEARCH } from './constants.js'
import { excerpt } from './text.js'
import { historyPolicy, outboundToolCallText, ownChatHistoryEntry, recordHistoryOwner, resolveHistoryOwner } from './parts.js'

const INDEX_VERSION = 8
const AROUND_LINES = 6
const SEARCH_TERMS_MAX = 6
const ANY_TERM_HITS = 50
const INDEX_TIMEOUT_MS = 120_000
// A part still gets a few events (a title, a late reply) just after it ends.
const SEAL_AFTER_MS = 60_000
const INDEXED_TOOL_CALLS = new Set(['report_to_user', 'ask_user', 'show_view', 'message_bot', 'post_to_group'])

// Retains only events and fields that chat-index catchUp inspects, discarding bulky
// tool outputs, checkpoints, reasoning blocks, and raw streams during backward paging.
export function slimIndexEvent(event) {
  switch (event?.type) {
    case 'turn/start':
      return { seq: event.seq, type: 'turn/start', data: { turn: event.data?.turn } }
    case 'user/message':
      return event
    case 'assistant/message': {
      const msg = event.data?.message
      const content = Array.isArray(msg?.content) ? msg.content.filter(b => b?.type === 'text') : msg?.content
      const delivery = msg?.source?.replayState?.dsbotNativeDelivery
      return {
        seq: event.seq,
        type: 'assistant/message',
        time: event.time,
        data: {
          message: {
            content,
            ...(delivery ? { source: { replayState: { dsbotNativeDelivery: delivery } } } : {}),
          },
        },
      }
    }
    case 'tool/call':
    case 'tool/ptc-dispatch-start':
      return INDEXED_TOOL_CALLS.has(event.data?.name) ? event : undefined
    case 'tool/result':
      return event.data?.meta?.dsbotUserReport ? event : undefined
    case undefined:
      return event
    default:
      return undefined
  }
}

const likeOf = term => `%${term.replace(/[\%_]/g, char => `\\${char}`)}%`
// Each term is a quoted FTS5 phrase when trigrams can match it, else a LIKE filter.
export function termQuery(terms, sessions, limit, hidden, newest = false, ownChat = false) {
  const ftsTable = ownChat ? 'own_lines' : 'lines'
  const baseTable = ownChat ? 'own_messages' : 'messages'
  const long = terms.filter(term => [...term].length >= 3)
  const short = terms.filter(term => [...term].length < 3)
  const table = long.length > 0 ? ftsTable : baseTable
  const where = ['session IN (SELECT value FROM json_each(?))']
  const args = [JSON.stringify(sessions)]
  if (hidden !== undefined) {
    where.push(hidden.origin === undefined ? 'NOT (session = ? AND seq >= ?)' : 'NOT (session = ? AND (seq >= ? OR origin = ?))')
    args.push(hidden.session, hidden.from)
    if (hidden.origin !== undefined) args.push(hidden.origin)
  }
  if (long.length > 0) {
    where.unshift(`${ftsTable} MATCH ?`)
    args.unshift(long.map(term => `"${term.replace(/"/g, '""')}"`).join(' '))
  }
  for (const term of short) {
    // Use +text when no FTS match is present so SQLite uses (session, seq) index instead of full-table scan on 360MB DB
    where.push(long.length === 0 ? "+text LIKE ? ESCAPE '\\'" : "text LIKE ? ESCAPE '\\'")
    args.push(likeOf(term))
  }
  const orderClause = newest ? 'seq DESC' : long.length > 0 ? 'rank' : 'session, seq DESC'
  return { sql: `SELECT text, session, seq, time, who FROM ${table} WHERE ${where.join(' AND ')} ORDER BY ${orderClause} LIMIT ${limit}`, args }
}

// 原生执行证据只保留可核查的结构字段，不返回参数、命令和工具正文。
export function executionSummary(events, { cutoff, workspace, hiddenFrom } = {}) {
  const visible = events.filter(e => hiddenFrom === undefined || e.seq < hiddenFrom)
  const results = new Map()
  const idOf = e => e.type?.startsWith('tool/ptc-') ? e.data?.subCallId : e.data?.callId ?? e.data?.message?.toolCallId ?? e.data?.message?.source?.callId
  const keyOf = e => `${e.type?.startsWith('tool/ptc-') ? 'ptc' : 'tool'}:${idOf(e)}:${e.data?.turn}`
  for (const e of visible) if ((e.type === 'tool/result' || e.type === 'tool/ptc-dispatch') && typeof idOf(e) === 'string') results.set(keyOf(e), e)
  const safePath = value => {
    if (typeof value !== 'string' || !workspace || value.length > 500 || /[\r\n\x00]/.test(value)) return undefined
    const full = resolve(workspace, value), rel = relative(resolve(workspace), full)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
    if (/(?:^|[\\/])(?:\.env(?:\.|$)|\.git|\.codex|\.ssh|\.credentials|secrets?|credentials?|tokens?|passwords?)(?:[\\/.]|$)|private|agent-open-brief|AGENTS\.md|SKILL\.md|config\.local|\.(?:pem|key|p12|pfx)$/i.test(rel)) return undefined
    return full
  }
  const calls = []
  for (const e of visible) {
    if ((e.type !== 'tool/call' && e.type !== 'tool/ptc-dispatch-start') || !Number.isFinite(e.time) || e.time < cutoff) continue
    const d = e.data ?? {}, matched = typeof idOf(e) === 'string' ? results.get(keyOf(e)) : undefined
    const r = matched?.seq > e.seq ? matched : undefined, m = r?.data?.message
    const tool = typeof d.name === 'string' && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(d.name) ? d.name : '(redacted tool name)'
    const status = !r ? 'unmatched' : m?.isError === true || r.data?.isError === true ? 'failed' : m?.isError === false || r.data?.isError === false ? 'succeeded' : 'unknown'
    let path
    if (/(?:^|[_:/.-])(?:read|write|edit|file_read|file_write|file_edit)(?:$|[_:/.-])/.test(tool)) {
      let args = d.arguments
      if (typeof args === 'string' && args.length <= 65536) { try { args = JSON.parse(args) } catch { args = undefined } }
      path = safePath(r?.data?.meta?.path) ?? safePath(args?.file_path) ?? safePath(args?.path) ?? safePath(args?.filePath)
    }
    const category = /(?:message|chat|deliver|receipt|ack|group|schedule|wait|ask_user|show_view)/i.test(tool) ? 'coordination' : /(?:read|search|list|glob|grep)/i.test(tool) ? 'inspection' : path && /(?:write|edit)/i.test(tool) ? 'artifact_write' : 'execution'
    calls.push({ tool, seq: e.seq, time: e.time, turn: Number.isInteger(d.turn) ? d.turn : null, status,
      ...(r ? { result: { seq: r.seq, time: r.time, turn: Number.isInteger(r.data?.turn) ? r.data.turn : null } } : {}),
      category, ...(path ? { path } : {}) })
  }
  calls.sort((a, b) => b.seq - a.seq)
  const counts = { succeeded: 0, failed: 0, unmatched: 0, unknown: 0 }
  for (const c of calls) counts[c.status] += 1
  const artifact = calls.find(c => c.category === 'artifact_write' && c.status === 'succeeded') ?? null
  // 工具返回成功只证明工具级结果；不等于业务任务验收完成。
  return { counts, recent: calls.slice(0, 8), artifact, omittedCalls: Math.max(0, calls.length - 8), meaning: 'Tool outcomes only; unmatched means no matching result in the scanned visible range, not proof it is still running. Coordination, inspection and stale events are not business progress.' }
}

export function install(rt) {
  const { ctx, home } = rt

  const indexPath = join(home, 'chat-index.sqlite')
  let chatIndex
  let indexOpening

  // A Session's events from newest to oldest, also for an archived part.
  // Supports both V136 `snapshotSeq` (number) and 0.3.10 `read` ({ complete, capped, continue })
  // without restoring archived agents.
  async function* eventsBackwards(sessionId, signal, maxPages = HISTORY_PAGES_MAX, snapshotSeqOrRead) {
    const isReadObj = snapshotSeqOrRead !== null && typeof snapshotSeqOrRead === 'object'
    const read = isReadObj ? snapshotSeqOrRead : undefined
    let throughSeq = typeof snapshotSeqOrRead === 'number' ? snapshotSeqOrRead : undefined
    if (read !== undefined) Object.assign(read, { complete: false, capped: false })
    if (throughSeq === undefined) {
      const warm = ctx.get?.('agents')?.get?.(sessionId)
      if (warm?.session?.seq !== undefined) throughSeq = Number(warm.session.seq) - 1
    }
    if (throughSeq !== undefined && throughSeq < 0) {
      if (read !== undefined) read.complete = true
      return
    }
    let beforeSeq
    for (let pages = 0; throughSeq === undefined || throughSeq >= 0; pages += 1) {
      if (pages >= maxPages) {
        if (read !== undefined) read.capped = true
        if (!read?.continue?.()) return
      }
      const page = typeof rt.readSessionPageFast === 'function'
        ? await rt.readSessionPageFast(sessionId, {
            ...(throughSeq === undefined ? {} : { throughSeq }),
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
            maxMessages: HISTORY_PAGE,
            cacheFrames: false,
          }, signal)
        : await ctx.sessionController.page({
            address: { kind: 'session', sessionId },
            ...(throughSeq === undefined ? {} : { throughSeq }),
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
            maxMessages: HISTORY_PAGE,
          }, signal)
      const events = (page.records ?? []).map(record => record.event)
      if (throughSeq === undefined) {
        // 旧冷页没有 cursor，尾页最后一个事件仍能固定本次读取的上界。
        throughSeq = page.cursor ?? events.at(-1)?.seq ?? (page.hasMore ? undefined : -1)
        if (!Number.isSafeInteger(throughSeq) || throughSeq < -1) throw new Error('Session history page has no valid cursor')
        if (throughSeq < 0) {
          if (read !== undefined) read.complete = true
          return
        }
      }
      for (let index = events.length - 1; index >= 0; index -= 1) yield events[index]
      if (!page.hasMore) {
        if (read !== undefined) read.complete = true
        return
      }
      if (events.length === 0) return
      beforeSeq = events[0].seq
    }
  }

  function openIndex() {
    if (chatIndex !== undefined) return Promise.resolve(chatIndex)
    const opening = indexOpening ??= (async () => {
      let DatabaseSync
      try {
        ({ DatabaseSync } = await import('node:sqlite'))
        await mkdir(home, { recursive: true })
      } catch (error) {
        rt.warn('ds-bot: no chat index, read_own_chat scans the logs: %s', error)
        return null
      }
      // A damaged file is rebuilt from the logs once; transient lock contention must never unlink a valid index.
      for (const fresh of [false, true]) {
        try {
          if (fresh) await unlink(indexPath).catch(() => {})
          return createIndex(new DatabaseSync(indexPath))
        } catch (error) {
          const locked = error?.errcode === 5 || /database is locked|SQLITE_BUSY/i.test(String(error?.message ?? error ?? ''))
          if (locked || fresh) {
            rt.warn('ds-bot: no chat index, read_own_chat scans the logs: %s', error)
            if (locked) break
          }
        }
      }
      return null
    })().then((index) => {
      // The plugin may have been disposed while the file opened.
      if (indexOpening !== opening) {
        index?.db.close()
        return null
      }
      return chatIndex = index
    })
    return opening
  }

  function createIndex(db) {
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('PRAGMA journal_mode = WAL')
      if (db.prepare('PRAGMA user_version').get().user_version !== INDEX_VERSION) {
        db.exec(`
          DROP TABLE IF EXISTS lines;
          DROP TABLE IF EXISTS messages;
          DROP TABLE IF EXISTS own_lines;
          DROP TABLE IF EXISTS own_messages;
          DROP TABLE IF EXISTS own_report_calls;
          DROP TABLE IF EXISTS marks;
          DROP TABLE IF EXISTS history_owners;
          DROP TABLE IF EXISTS history_turns;
          CREATE TABLE history_turns (session TEXT NOT NULL, physical INTEGER NOT NULL, origin INTEGER NOT NULL, PRIMARY KEY(session, physical)) WITHOUT ROWID;
          CREATE TABLE history_owners (session TEXT NOT NULL, owner TEXT NOT NULL, keep INTEGER NOT NULL, PRIMARY KEY(session, owner)) WITHOUT ROWID;
          CREATE TABLE messages (id INTEGER PRIMARY KEY, text, session, seq, time, who, origin);
          CREATE INDEX messages_session_seq ON messages (session, seq);
          CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, origin UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
          CREATE TABLE own_messages (id INTEGER PRIMARY KEY, text, session, seq, time, who, origin);
          CREATE INDEX own_messages_session_seq ON own_messages (session, seq);
          CREATE VIRTUAL TABLE own_lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, origin UNINDEXED, content = 'own_messages', content_rowid = 'id', tokenize = 'trigram');
          CREATE TABLE own_report_calls (session TEXT NOT NULL, call TEXT NOT NULL, turn INTEGER NOT NULL, seq INTEGER NOT NULL, arguments TEXT NOT NULL, PRIMARY KEY(session, call, turn, seq)) WITHOUT ROWID;
          CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, ownKeep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL, active INTEGER NOT NULL);
          PRAGMA user_version = ${INDEX_VERSION};`)
      }
      const insertMessage = db.prepare('INSERT INTO messages (text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?)')
      const insertLine = db.prepare('INSERT INTO lines (rowid, text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      const insertOwnMessage = db.prepare('INSERT INTO own_messages (text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?)')
      const insertOwnLine = db.prepare('INSERT INTO own_lines (rowid, text, session, seq, time, who, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      return {
        db,
        origin: db.prepare('SELECT origin FROM history_turns WHERE session = ? AND physical = ?'),
        resume: db.prepare('INSERT OR REPLACE INTO history_turns (session, physical, origin) VALUES (?, ?, ?)'),
        owner: db.prepare('SELECT keep FROM history_owners WHERE session = ? AND owner = ?'),
        setOwner: db.prepare('INSERT OR REPLACE INTO history_owners (session, owner, keep) VALUES (?, ?, ?)'),
        mark: db.prepare('SELECT through, keep, ownKeep, sealed, turn, active FROM marks WHERE session = ?'),
        setMark: db.prepare('INSERT OR REPLACE INTO marks (session, through, keep, ownKeep, sealed, turn, active) VALUES (?, ?, ?, ?, ?, ?, ?)'),
        insert: (...values) => {
          const { lastInsertRowid } = insertMessage.run(...values)
          insertLine.run(lastInsertRowid, ...values)
        },
        before: db.prepare('SELECT text, session, seq, time, who FROM messages WHERE session = ? AND seq < ? AND origin IS NOT ? ORDER BY seq DESC LIMIT ?'),
        from: db.prepare('SELECT text, session, seq, time, who FROM messages WHERE session = ? AND seq >= ? AND origin IS NOT ? ORDER BY seq LIMIT ?'),
        own: {
          insert: (...values) => {
            const { lastInsertRowid } = insertOwnMessage.run(...values)
            insertOwnLine.run(lastInsertRowid, ...values)
          },
          before: db.prepare('SELECT text, session, seq, time, who FROM own_messages WHERE session = ? AND seq < ? AND origin IS NOT ? ORDER BY seq DESC LIMIT ?'),
          from: db.prepare('SELECT text, session, seq, time, who FROM own_messages WHERE session = ? AND seq >= ? AND origin IS NOT ? ORDER BY seq LIMIT ?'),
          report: db.prepare('INSERT INTO own_report_calls (session, call, turn, seq, arguments) VALUES (?, ?, ?, ?, ?)'),
          reports: db.prepare('SELECT seq, arguments FROM own_report_calls WHERE session = ? AND call = ? AND turn = ? AND seq < ? LIMIT 2'),
        },
      }
    } catch (error) {
      db.close()
      throw error
    }
  }
  ctx.effect(() => () => {
    chatIndex?.db.close()
    chatIndex = undefined
    indexOpening = undefined
  }, 'ds-bot: chat index')

  // Adds what a part said since its mark. Reads of one part wait for each other, so no
  // line is added twice.
  // v18.43.1：全局串行写锁 + 分片让出事件循环，防止索引重建时多分段并发整段加载与同步 FTS 写入长时间阻塞宿主（前端卡死）。
  const catchingUp = new Map()
  let indexWriteChain = Promise.resolve()
  const INDEX_YIELD_EVERY = 300
  const yieldLoop = () => new Promise(resolve => setImmediate(resolve))
  function catchUp(index, part) {
    const running = catchingUp.get(part.sessionId)
    if (running) return running
    const prior = indexWriteChain
    const job = (async () => {
      await prior.catch(() => {})
      const mark = index.mark.get(part.sessionId)
      if (mark?.sealed) return
      const through = mark?.through ?? -1
      const events = []
      let maxSeq = through
      let minSeq
      for await (const event of eventsBackwards(part.sessionId, AbortSignal.timeout(INDEX_TIMEOUT_MS), Infinity)) {
        if (event.seq <= through) break
        if (event.seq > maxSeq) maxSeq = event.seq
        minSeq = event.seq
        const slim = slimIndexEvent(event)
        if (slim !== undefined) events.push(slim)
      }
      if (minSeq !== undefined && minSeq !== through + 1) throw new Error(`the history of ${part.sessionId} came back with a gap`)
      events.reverse()
      if (index !== chatIndex) return
      let keep = mark?.keep === 1
      let ownKeep = mark?.ownKeep === 1
      let turn = mark?.turn ?? -1
      let active = mark?.active ?? -1
      const rootOf = physical => index.origin.get(part.sessionId, physical)?.origin ?? physical
      let origin = rootOf(active)
      const get = key => {
        const row = index.owner.get(part.sessionId, key)
        return row === undefined ? undefined : row.keep === 1
      }
      const set = (key, value) => index.setOwner.run(part.sessionId, key, value ? 1 : 0)
      const getOwn = key => get('own:' + key)
      const setOwn = (key, value) => set('own:' + key, value)
      const seal = part.endedAt !== undefined && Date.now() - part.endedAt > SEAL_AFTER_MS && rt.isRetiring?.(part.sessionId) !== true
      index.db.exec('BEGIN')
      try {
        let processed = 0
        for (const event of events) {
          if (++processed % INDEX_YIELD_EVERY === 0) await yieldLoop()
          if (event.type === 'tool/call' && (call0Name(event) === 'message_bot' || call0Name(event) === 'post_to_group')) {
            const outbound = outboundToolCallText(event.data.name, event.data.arguments)
            if (outbound !== '') index.insert(outbound, part.sessionId, event.seq, event.time ?? 0, 'you', origin)
            continue
          }
          if (event.type === 'turn/start') {
            turn = event.seq
            active = event.data?.turn ?? -1
            origin = active
            keep = false
            ownKeep = false
          }
          const entry = rt.historyEntry(event, false)
          const call = event.data
          if (event.type === 'tool/call' && call?.name === 'report_to_user' && typeof call.callId === 'string' &&
              Number.isSafeInteger(call.turn) && (typeof call.arguments === 'string' || (call.arguments && typeof call.arguments === 'object'))) {
            index.own.report.run(part.sessionId, call.callId, call.turn, event.seq, JSON.stringify(call.arguments))
          }
          const reportId = event.data?.message?.toolCallId
          const reports = event.type === 'tool/result' && event.data?.meta?.dsbotUserReport &&
            typeof reportId === 'string' && Number.isSafeInteger(event.data.turn)
            ? index.own.reports.all(part.sessionId, reportId, event.data.turn, event.seq).map(row => ({
              type: 'tool/call', seq: row.seq,
              data: { name: 'report_to_user', callId: reportId, turn: event.data.turn, arguments: JSON.parse(row.arguments) },
            })) : []
          const ownEntry = ownChatHistoryEntry(event, entry, reports)
          const ownRule = historyPolicy(event, ownEntry, part.sessionId, active)
          if (ownRule?.input) {
            ownKeep = resolveHistoryOwner(ownRule.policy, getOwn) === true
            recordHistoryOwner(getOwn, setOwn, active, ownRule.id, ownKeep)
          }
          if (ownRule && ownEntry?.text) {
            const policy = ownEntry.answer ? ownRule.policy ?? (getOwn(String(active)) ?? ownKeep) : true
            if (resolveHistoryOwner(policy, getOwn) === true) {
              const source = ownRule.policy
              index.own.insert(ownEntry.text, part.sessionId, event.seq, event.time ?? 0,
                ownEntry.answer ? 'you' : ownEntry.who, typeof source === 'object' ? rootOf(source.turn) : origin)
            }
          }
          const rule = historyPolicy(event, entry, part.sessionId, active)
          if (!rule) continue
          if (rule.input) {
            if (typeof rule.policy === 'object') {
              origin = rootOf(rule.policy.turn)
              index.resume.run(part.sessionId, active, origin)
            }
            keep = resolveHistoryOwner(rule.policy, get) === true
            recordHistoryOwner(get, set, active, rule.id, keep)
          }
          if (!entry?.text) continue
          if (entry.answer) {
            const policy = rule.policy ?? (get(String(active)) ?? keep)
            if (resolveHistoryOwner(policy, get) === true) {
              index.insert(entry.text, part.sessionId, event.seq, event.time ?? 0, 'you', typeof rule.policy === 'object' ? rootOf(rule.policy.turn) : origin)
            }
          } else {
            index.insert(entry.text, part.sessionId, event.seq, event.time ?? 0, entry.who, origin)
          }
        }
        index.setMark.run(part.sessionId, maxSeq, keep ? 1 : 0, ownKeep ? 1 : 0, seal ? 1 : 0, turn, active)
        index.db.exec('COMMIT')
      } catch (error) {
        index.db.exec('ROLLBACK')
        throw error
      }
    })().finally(() => catchingUp.delete(part.sessionId))
    indexWriteChain = job.catch(() => {})
    catchingUp.set(part.sessionId, job)
    return job
  }
  function call0Name(event) {
    return typeof event?.data?.name === 'string' ? event.data.name : ''
  }

  const partsFor = (botId, askingId) => (askingId === undefined || typeof rt.partsOfThread !== 'function'
    ? rt.partsOf(botId)
    : rt.partsOfThread(botId, askingId))

  // A message's anchor: its part (once there are several) and its seq in that part.
  const anchorOf = (parts, row) => {
    const part = parts.find(item => item.sessionId === row.session)
    return `${parts.length > 1 ? `part ${part?.number ?? '?'} ` : ''}#${row.seq}`
  }
  const speakerPrefix = who => (who === 'user' ? 'User: ' : who === 'you' ? 'You: ' : '')
  const rowLine = (parts, row, terms = [], max = OWN_CHAT_LINE_MAX) => {
    const lower = row.text.toLowerCase()
    const wanted = terms.find(term => lower.includes(term)) ?? ''
    const prefix = speakerPrefix(row.who)
    return `[${anchorOf(parts, row)} · ${rt.clock(row.time)}] ${prefix}${excerpt(row.text, wanted, max - prefix.length)}`
  }

  // Every part, caught up. Asked from the current part, the turn that asks is left out
  // (`hidden`): it is in context, and its own question would match.
  async function indexedParts(botId, askingId) {
    const index = await openIndex()
    const parts = partsFor(botId, askingId)
    if (index === null) return { index, parts, failures: [] }
    const failures = []
    for (const part of parts) {
      try { await catchUp(index, part) } catch (error) {
        failures.push({ sessionId: part.sessionId, error: String(error.message ?? error) })
        rt.warn('ds-bot: indexing %s failed: %s', part.sessionId, error)
      }
    }
    const mark = askingId !== undefined && askingId === parts.at(-1)?.sessionId ? index.mark.get(askingId) : undefined
    const hidden = mark && mark.turn >= 0 ? { session: askingId, from: mark.turn, origin: index.origin.get(askingId, mark.active)?.origin ?? mark.active } : undefined
    return { index, parts, failures, hidden }
  }

  function formatChatRows(rows, terms, fullTerms, chars) {
    return rows.sort((a, b) => a.seq - b.seq).map(row => {
      const folded = fullTerms.length ? row.text.toLowerCase() : ''
      const matched = fullTerms.filter(term => folded.includes(term))
      const full = chars === 0 || matched.length > 0
      return {
        seq: row.seq, time: row.time, who: row.who,
        text: full ? row.text : excerpt(row.text, terms[0] ?? '', chars),
        length: row.text.length, truncated: !full && row.text.length > chars,
        ...(matched.length ? { matched } : {}),
      }
    })
  }

  // 团队巡检使用相同的原生历史投影，逐段补齐后只返回所需的最近消息。
  // v18.43：未显式指定 part/seq 时按最新分段在前（降序）返回，防止旧月份 part 占满 max_chars 截断今日记录。
  async function readBotChat(botId, { askingId, last = 2, chars = 900, query = '', part: partNumber, seq, fullTerms = [], ownChat = false } = {}) {
    const { index, parts, failures, hidden } = await indexedParts(botId, askingId)
    const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, SEARCH_TERMS_MAX)
    const selectedParts = parts.filter(item => partNumber === undefined || item.number === partNumber)
    const orderedParts = partNumber === undefined && seq === undefined ? [...selectedParts].reverse() : selectedParts
    if (index === null) {
      const result = { readAt: Date.now(), failures, parts: [] }
      const signal = AbortSignal.timeout(INDEX_TIMEOUT_MS)
      for (const part of orderedParts) {
        const rows = []
        let through = null
        try {
          const observed = await ctx.sessionQuery.observeSession(part.sessionId, { signal, projectionMode: 'none' })
          const snapshot = observed.cursor
          observed[Symbol.dispose]()
          const omitCurrent = part.sessionId === askingId && part === parts.at(-1)
          for await (const row of journalRows(part, signal, { omitCurrent, through: snapshot, ownChat })) {
            if (seq !== undefined && row.seq < seq) break
            if (seq !== undefined && row.seq !== seq) continue
            if (terms.length && !terms.every(term => row.text.toLowerCase().includes(term))) continue
            rows.push(row)
            if (seq !== undefined || rows.length >= last) break
          }
          through = snapshot
        } catch (error) {
          failures.push({ sessionId: part.sessionId, error: String(error.message ?? error) })
        }
        result.parts.push({ number: part.number, sessionId: part.sessionId, through, lines: formatChatRows(rows, terms, fullTerms, chars) })
      }
      return result
    }
    return {
      readAt: Date.now(),
      failures,
      parts: orderedParts.map(part => {
        const below = hidden?.session === part.sessionId ? hidden.from : Number.MAX_SAFE_INTEGER
        const search = terms.length ? termQuery(terms, [part.sessionId], last, hidden, true, ownChat) : undefined
        const view = ownChat ? index.own : index
        const rows = seq === undefined ? (search ? index.db.prepare(search.sql).all(...search.args) : view.before.all(part.sessionId, below, hidden?.session === part.sessionId ? hidden.origin : null, last))
          : view.from.all(part.sessionId, seq, hidden?.session === part.sessionId ? hidden.origin : null, 1).filter(row => row.seq === seq && row.seq < below)
        return {
          number: part.number, sessionId: part.sessionId,
          through: index.mark.get(part.sessionId)?.through ?? null,
          lines: formatChatRows(rows, terms, fullTerms, chars),
        }
      }),
    }
  }

  // Messages with all the words, best first; with none of them having all, those with
  // the most of them. Shown oldest first.
  async function searchOwnChat(botId, query, { askingId, limit = OWN_CHAT_SEARCH, includeColleagues = false } = {}) {
    const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, SEARCH_TERMS_MAX)
    const { index, parts, hidden } = await indexedParts(botId, askingId)
    if (index === null) return scanOwnChat(parts, terms, limit, askingId)
    const sessions = parts.map(part => part.sessionId)
    const run = (wanted, max, ownOnly = true) => {
      const { sql, args } = termQuery(wanted, sessions, max, hidden, false, ownOnly)
      return index.db.prepare(sql).all(...args)
    }
    const byTime = (a, b) => (a.time - b.time) || (sessions.indexOf(a.session) - sessions.indexOf(b.session)) || (a.seq - b.seq)
    let rows = run(terms, limit, true)
    let every = true
    if (rows.length === 0 && includeColleagues) {
      rows = run(terms, limit, false)
    }
    if (rows.length === 0 && terms.length > 1) {
      every = false
      const found = new Map()
      for (const term of terms) {
        const hits = run([term], ANY_TERM_HITS, true)
        const effHits = hits.length > 0 || !includeColleagues ? hits : run([term], ANY_TERM_HITS, false)
        for (const row of effHits) {
          const key = `${row.session}#${row.seq}`
          const hit = found.get(key) ?? { row, count: 0 }
          hit.count += 1
          found.set(key, hit)
        }
      }
      rows = [...found.values()].sort((a, b) => (b.count - a.count) || (b.row.time - a.row.time)).slice(0, limit).map(hit => hit.row)
    }
    return { lines: rows.sort(byTime).map(row => rowLine(parts, row, terms)), every }
  }

  // The latest messages across all parts, oldest first.
  async function latestOwnChat(botId, { askingId, limit = OWN_CHAT_READ, through } = {}) {
    const { index, parts, hidden } = await indexedParts(botId, askingId)
    if (index === null) return (await scanOwnChat(parts, [], limit, askingId, through)).lines
    const rows = []
    for (const part of [...parts].reverse()) {
      const beforeTurn = hidden?.session === part.sessionId ? hidden.from : Number.MAX_SAFE_INTEGER
      const below = part.sessionId === askingId && through !== undefined ? Math.min(beforeTurn, through + 1) : beforeTurn
      rows.push(...index.own.before.all(part.sessionId, below, hidden?.session === part.sessionId ? hidden.origin : null, limit - rows.length))
      if (rows.length >= limit) break
    }
    return rows.reverse().map(row => rowLine(parts, row))
  }

  function ownChatAnchor(parts, anchor) {
    const found = /(?:part\s*)?(\d+)?\s*#\s*(\d+)/i.exec(anchor)
    if (found === null || !Number.isSafeInteger(Number(found[2]))) {
      return { error: '"' + anchor + '" is not an anchor. Anchors look like "part 2 #1234", or "#1234" in the current part.' }
    }
    const number = found[1] === undefined ? parts.length : Number(found[1])
    const part = parts[number - 1]
    if (part === undefined) return { error: 'Your own chat has no part ' + number + '.' }
    const seq = Number(found[2])
    return { part, seq, anchor: 'part ' + part.number + ' #' + seq }
  }

  // Exact reads and previews use the same audience as the own-chat transcript.
  async function readOwnChatMessage(botId, anchor, askingId, { includeColleagues = false } = {}) {
    const selected = ownChatAnchor(partsFor(botId, askingId), anchor)
    if (selected.error) return selected
    const { part, seq } = selected
    let history = await readBotChat(botId, { part: part.number, seq, chars: 0, askingId, ownChat: true })
    if (includeColleagues && (history.parts[0]?.lines?.length ?? 0) === 0) {
      history = await readBotChat(botId, { part: part.number, seq, chars: 0, askingId, ownChat: false })
    }
    const found = history.parts[0]
    if (found?.sessionId !== part.sessionId || history.failures.some(failure => failure.sessionId === part.sessionId)) {
      return { error: 'Saved chat history is unavailable for ' + selected.anchor + '.' }
    }
    const line = found.lines[0]
    if (line === undefined) return { error: 'No readable message at ' + selected.anchor + '.' }
    return { anchor: selected.anchor, sessionId: found.sessionId, line }
  }

  // The messages around an anchor, in its part.
  async function aroundOwnChat(botId, anchor, askingId, { includeColleagues = false } = {}) {
    const { index, parts } = await indexedParts(botId, askingId)
    const selected = ownChatAnchor(parts, anchor)
    if (selected.error) return selected
    const { part, seq } = selected
    let rows = index === null ? await scanAround(part, seq) : [...index.own.before.all(part.sessionId, seq, null, AROUND_LINES).reverse(), ...index.own.from.all(part.sessionId, seq, null, AROUND_LINES + 1)]
    if (includeColleagues && index !== null && !rows.some(r => r.seq === seq)) {
      const peerRows = [...index.before.all(part.sessionId, seq, null, AROUND_LINES).reverse(), ...index.from.all(part.sessionId, seq, null, AROUND_LINES + 1)]
      if (peerRows.length > 0) rows = peerRows
    }
    const target = rows.find(row => row.seq === seq)
    const clipped = target !== undefined && target.text.length > ANCHOR_LINE_MAX - speakerPrefix(target.who).length
    return {
      part, exact: target !== undefined,
      lines: rows.map(row => rowLine(parts, row, [], row.seq === seq ? ANCHOR_LINE_MAX : OWN_CHAT_LINE_MAX)),
      ...(clipped ? { continuation: { around: selected.anchor, offset: 0 } } : {}),
    }
  }

  // Reuse the same audience and origin projection used by handoff and the
  // index. A formatted label is metadata and must not become a search term.
  async function* journalRows(part, signal, options = {}) {
    for await (const line of rt.partLines(part.sessionId, signal, { pages: HISTORY_SCAN_PAGES, ...options })) {
      const prefix = speakerPrefix(line.who)
      const text = prefix && line.text.startsWith(prefix) ? line.text.slice(prefix.length) : line.text
      yield { ...line, session: part.sessionId, text }
    }
  }

  // Prefer full matches. If none exist, rank partial hits by number of
  // matched words and then newest. Retain only as many as the caller needs.
  async function scanOwnChat(parts, terms, limit, askingId, through) {
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    const hits = [], partial = []
    let capped = false
    for (const part of [...parts].reverse()) {
      const read = {}
      const omitCurrent = part.sessionId === askingId && part === parts.at(-1)
      for await (const row of journalRows(part, signal, { omitCurrent, through: omitCurrent ? through : undefined, ownChat: true, pages: HISTORY_SCAN_PAGES, read })) {
        const text = row.text.toLowerCase()
        const count = terms.filter(term => text.includes(term)).length
        if (count === terms.length) {
          hits.push(row)
          if (hits.length === limit) break
        } else if (!hits.length && count) {
          partial.push({ count, row })
          partial.sort((a, b) => b.count - a.count || b.row.time - a.row.time || b.row.seq - a.row.seq)
          if (partial.length > limit) partial.pop()
        }
      }
      capped ||= read.capped === true && read.complete !== true
      if (hits.length === limit) break
    }
    const every = hits.length > 0 || !partial.length
    const rows = every ? hits.reverse() : partial.map(hit => hit.row).sort((a, b) => a.time - b.time || a.seq - b.seq)
    const lines = rows.map(row => rowLine(parts, row, terms))
    if (capped && terms.length === 0) lines.push('(Older messages were not searched.)')
    return { every, lines }
  }

  async function scanAround(part, seq) {
    const before = [], after = []
    for await (const row of journalRows(part, AbortSignal.timeout(HISTORY_TIMEOUT_MS), { ownChat: true, pages: Infinity })) {
      if (row.seq >= seq) {
        after.push(row)
        if (after.length > AROUND_LINES + 1) after.shift()
      } else {
        before.push(row)
        if (before.length === AROUND_LINES) break
      }
    }
    return [...before.reverse(), ...after.reverse()]
  }

  // The parts of a Bot's own chat, for the model: when each ran.
  const partIndex = parts => parts.map(part => `part ${part.number} (${rt.clock(part.startedAt)} – ${part.endedAt === undefined ? 'now' : rt.clock(part.endedAt)})`).join(', ')

  async function ownChatBrief(member) {
    let lines = []
    try { lines = await latestOwnChat(member.id, { limit: OWN_CHAT_BRIEF }) } catch (error) { rt.warn('ds-bot: brief for %s failed: %s', member.name, error) }
    return [
      'Your own chat with the user so far (latest messages, oldest first; private, so share only what the group needs):',
      lines.length > 0 ? lines.join('\n') : 'Nothing yet.',
      'This brief does not change. Call read_own_chat when you need something newer or older from your own chat.',
    ].join('\n')
  }

  // 每席仅当前私聊 Session；最多三页，不走全历史索引补齐。
  async function readBotExecution(botId, { askingId, minutes, now = Date.now() } = {}) {
    const part = rt.partsOf(botId).at(-1)
    const cutoff = now - minutes * 60_000
    const base = { readAt: now, cutoff, minutes, currentSessionOnly: true, limits: { pages: 3, recordsPerPage: HISTORY_PAGE, recentCalls: 8, timeoutMs: 10000 }, eventTypes: ['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'] }
    if (!part) return { ...base, coverage: { complete: false, reason: 'no_current_session' }, recent: [], artifact: null }
    const events = []
    let pages = 0, hasMore = false, beforeSeq, throughSeq, complete = false, hiddenFrom
    try {
      const signal = AbortSignal.timeout(10_000)
      const observed = await ctx.sessionQuery.observeSession(part.sessionId, { signal, projectionMode: 'none' })
      throughSeq = observed.cursor
      const workspace = observed.header.cwd
      observed[Symbol.dispose]()
      for (; throughSeq >= 0 && pages < 3;) {
        const page = await ctx.sessionController.page({ address: { kind: 'session', sessionId: part.sessionId }, throughSeq, ...(beforeSeq === undefined ? {} : { beforeSeq }), maxMessages: HISTORY_PAGE }, signal)
        pages += 1
        const rows = page.records.map(r => r.event)
        events.push(...rows)
        hasMore = page.hasMore === true
        if (!hasMore) { complete = true; break }
        if (rows.length === 0) break
        beforeSeq = rows[0].seq
        if (Number.isFinite(rows[0].time) && rows[0].time < cutoff) { complete = true; break }
      }
      if (askingId === part.sessionId) {
        hiddenFrom = events.filter(e => e.type === 'turn/start').reduce((n, e) => Math.max(n, e.seq), -1)
        if (hiddenFrom < 0) hiddenFrom = 0
      }
      const seqs = events.map(e => e.seq).filter(Number.isFinite), times = events.map(e => e.time).filter(Number.isFinite)
      return { ...base, sessionId: part.sessionId, part: part.number,
        coverage: { complete, reason: complete ? 'window_or_session_start' : pages >= 3 ? 'page_limit' : 'empty_page', pages, hasMore,
          throughSeq, scannedSeq: seqs.length ? [Math.min(...seqs), Math.max(...seqs)] : null, scannedTime: times.length ? [Math.min(...times), Math.max(...times)] : null,
          ...(hiddenFrom === undefined ? {} : { hiddenFrom }), paused: rt.statusOf?.(botId) === 'paused' },
        ...executionSummary(events, { cutoff, workspace, hiddenFrom }) }
    } catch {
      return { ...base, sessionId: part.sessionId, coverage: { complete: false, reason: 'native_history_unavailable', pages, throughSeq: throughSeq ?? null }, recent: [], artifact: null }
    }
  }

  // Periodic safe cold-index maintenance: checkpoints WAL passively, optimizes FTS/query
  // planner statistics, and when chat-index.sqlite exceeds 450 MB (SI), trims >14-day
  // sealed colleague chatter rows from `messages` + `lines` while keeping 100% of
  // `own_messages` / `own_lines` (all user DM history) and raw `.zstd` logs untouched.
  async function maintainChatIndex({
    now = Date.now(),
    maxBytes = 450_000_000,
    maxColleagueAgeMs = 14 * 86_400_000,
    batchLimit = 2_000,
  } = {}) {
    const size = await stat(indexPath).then(info => info.size, () => 0)
    if (size === 0) return { size: 0, prunedRows: 0, checkpointed: false }
    const index = await openIndex()
    if (!index?.db) return { size, prunedRows: 0, checkpointed: false }
    const db = index.db
    let prunedRows = 0
    if (size > maxBytes) {
      const cutoff = now - maxColleagueAgeMs
      const candidates = db.prepare(`
        SELECT m.id, m.text, m.session, m.seq, m.time, m.who, m.origin
        FROM messages m
        INNER JOIN marks k ON k.session = m.session
        WHERE k.sealed = 1 AND m.who = 'bot' AND m.time > 0 AND m.time < ?
        LIMIT ?
      `).all(cutoff, batchLimit)
      if (candidates.length > 0) {
        const delFts = db.prepare("INSERT INTO lines(lines, rowid, text, session, seq, time, who, origin) VALUES('delete', ?, ?, ?, ?, ?, ?, ?)")
        const delMsg = db.prepare('DELETE FROM messages WHERE id = ?')
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const row of candidates) {
            delFts.run(row.id, row.text, row.session, row.seq, row.time, row.who, row.origin)
            delMsg.run(row.id)
          }
          db.exec('COMMIT')
          prunedRows = candidates.length
          try { db.exec("INSERT INTO lines(lines) VALUES('optimize')") } catch {}
        } catch (error) {
          try { db.exec('ROLLBACK') } catch {}
          throw error
        }
      }
    }
    try { db.exec('PRAGMA optimize') } catch {}
    // v18.13：当 -wal 文件超过 32 MB 时优先执行 TRUNCATE 回写截断（防止 WAL 膨胀数百 MB），被读锁占用时平滑回退 PASSIVE。
    const walBytes = await stat(`${indexPath}-wal`).then(info => info.size, () => 0)
    if (walBytes > 32_000_000) {
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {
        try { db.exec('PRAGMA wal_checkpoint(PASSIVE)') } catch {}
      }
    } else {
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)') } catch {}
    }
    return { size, prunedRows, walBytes, checkpointed: true }
  }

  // Fast incremental tail reader for Bidirectional Soul Sync (Private DM -> Group):
  // touches ONLY the latest active part (plus previous part right across a part switch),
  // never scanning historical cold archives.
  async function recentOwnChatSince(botId, { afterPart = 0, afterSeq = -1, maxRows = 24 } = {}) {
    const allParts = partsFor(botId)
    if (allParts.length === 0) return { latest: null, rows: [] }
    const tailParts = (afterPart > 0 && allParts.length >= 2 && afterPart < allParts.at(-1).number)
      ? allParts.slice(-2)
      : allParts.slice(-1)
    const index = await openIndex()
    if (index === null) {
      const latestPart = allParts.at(-1)
      const collected = []
      const signal = AbortSignal.timeout(5_000)
      try {
        for await (const row of journalRows(latestPart, signal, { ownChat: true, pages: 2 })) {
          if (latestPart.number === afterPart && row.seq <= afterSeq) break
          collected.push({ partNumber: latestPart.number, sessionId: latestPart.sessionId, seq: row.seq, time: row.time, who: row.who, text: row.text })
          if (collected.length >= maxRows) break
        }
      } catch {}
      collected.reverse()
      const last = collected.at(-1)
      return {
        latest: last ? { partNumber: last.partNumber, seq: last.seq } : (afterPart > 0 ? { partNumber: afterPart, seq: afterSeq } : null),
        rows: collected,
      }
    }

    for (const part of tailParts) {
      try { await catchUp(index, part) } catch {}
    }
    const latestPart = allParts.at(-1)
    const latestMark = index.mark.get(latestPart.sessionId)
    const rows = []
    for (const part of [...tailParts].reverse()) {
      const fetched = index.own.before.all(part.sessionId, Number.MAX_SAFE_INTEGER, null, maxRows - rows.length)
      for (const r of fetched) {
        const newer = part.number > afterPart || (part.number === afterPart && r.seq > afterSeq)
        if (newer) {
          rows.push({
            partNumber: part.number,
            sessionId: part.sessionId,
            seq: r.seq,
            time: r.time,
            who: r.who,
            text: r.text,
          })
        }
      }
      if (rows.length >= maxRows) break
    }
    rows.sort((a, b) => (a.partNumber - b.partNumber) || (a.seq - b.seq))
    const lastRow = rows.at(-1)
    const latest = lastRow
      ? { partNumber: lastRow.partNumber, seq: lastRow.seq }
      : (latestMark?.through !== undefined && latestMark.through >= 0
          ? { partNumber: latestPart.number, seq: latestMark.through }
          : null)
    return { latest, rows }
  }

  Object.assign(rt, { readBotExecution, readBotChat, eventsBackwards, searchOwnChat, latestOwnChat, aroundOwnChat, readOwnChatMessage, partIndex, ownChatBrief, maintainChatIndex, recentOwnChatSince })
}
