// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Bidirectional Continuity-of-Soul Hot Sync (Private Chat <-> Group Chats)
// Injects incremental cross-surface context as an invisible `form: 'snapshot'` message
// at turn entry (`agent/pre-step`, step === 1 only). In DSH `@deepseek-ai/dsh-agent-loop`,
// `agent/pre-step` `decision.messages` contains ONLY the newly claimed turn-entry input
// (appended after all 1..N-1 historical messages), so prepending `snapshotMsg` before the
// new user message preserves 100% of prior-turn Prefix KV Cache.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { cleanText } from './diagnostics.js'

export const SOUL_SYNC_SOURCE = 'ds-bot-soul-sync'
export const SOUL_SYNC_TOTAL_BUDGET = 20_000
export const SOUL_SYNC_SINGLE_MAX = 6_500
const SINGLE_HEAD_CHARS = 4_500
const SINGLE_TAIL_CHARS = 2_000
const INITIAL_OWN_ROWS = 12
const INITIAL_ROOM_ROWS = 16
const MAX_FETCH_OWN_ROWS = 28
const MAX_FETCH_ROOM_ROWS = 30

export function clipSoulEntryText(rawText, anchorLabel, singleMax = SOUL_SYNC_SINGLE_MAX) {
  const text = String(rawText ?? '').trim()
  if (text.length <= singleMax) return text
  const head = text.slice(0, SINGLE_HEAD_CHARS)
  const tail = text.slice(text.length - SINGLE_TAIL_CHARS)
  const omitted = text.length - SINGLE_HEAD_CHARS - SINGLE_TAIL_CHARS
  return `${head}\n[… ${omitted} characters omitted; read full message via ${anchorLabel} …]\n${tail}`
}

// Packs chronological formatted entries into `totalBudget` keeping the NEWEST entries
// whole and prepending an exact anchor notice if older entries had to be left out.
export function packWithinBudget(items, totalBudget = SOUL_SYNC_TOTAL_BUDGET, overflowHint = '') {
  if (items.length === 0) return ''
  const kept = []
  let used = 0
  let omittedCount = 0
  let firstOmittedAnchor = null
  let lastOmittedAnchor = null

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    const cost = item.formatted.length + (kept.length > 0 ? 2 : 0)
    if (kept.length > 0 && used + cost > totalBudget) {
      omittedCount = i + 1
      firstOmittedAnchor = items[0].anchor
      lastOmittedAnchor = items[i].anchor
      break
    }
    if (kept.length === 0 && cost > totalBudget) {
      kept.unshift(item.formatted.slice(0, totalBudget))
      used = totalBudget
      if (i > 0) {
        omittedCount = i
        firstOmittedAnchor = items[0].anchor
        lastOmittedAnchor = items[i - 1].anchor
      }
      break
    }
    kept.unshift(item.formatted)
    used += cost
  }

  if (omittedCount > 0) {
    const range = firstOmittedAnchor === lastOmittedAnchor
      ? firstOmittedAnchor
      : `${firstOmittedAnchor} .. ${lastOmittedAnchor}`
    const banner = `(${omittedCount} earlier cross-chat message(s) [${range}] omitted to stay within the ${totalBudget}-char sync window${overflowHint ? `; ${overflowHint}` : ''}.)`
    return `${banner}\n\n${kept.join('\n\n')}`
  }
  return kept.join('\n\n')
}

export function mentionsBotName(text, botName) {
  const name = String(botName ?? '').trim()
  if (!name || !text) return false
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Match `@BotName` or standalone `BotName` bounded by non-ASCII-word characters so
  // `@DS10` or `"ids1"` never false-matches `DS1`, while CJK surroundings (`找DS1核对`) match cleanly.
  const rx = new RegExp(`(?:^|[^A-Za-z0-9_-])@?${escaped}(?![A-Za-z0-9_-])`, 'iu')
  return rx.test(String(text))
}

function isRelevantRoomLine(line, bot) {
  if (!line || typeof line !== 'object') return false
  if (line.kind === 'working' || line.kind === 'approval' || line.kind === 'lookup') return false
  if (line.kind === 'notice') return line.reason === 'goal' || line.about === bot.id
  if (line.kind !== undefined) return false
  // 保留该 Bot 所属群内的全部正式聊天发言（用户、自身及同群成员），由 20,000 字符预算窗口自动保留最新完整记录，确保私聊无缝知晓群内进展。
  return true
}

export function install(rt) {
  const { ctx } = rt
  const syncedTurnKey = new Map() // sessionId -> turnKey

  const syncStore = () => {
    const root = (rt.state.soulSync ??= {})
    root.toGroup ??= {}
    root.toOwn ??= {}
    return root
  }

  const clean = (value) => {
    let out = cleanText(value, { redact: rt.redactSecrets, max: SOUL_SYNC_TOTAL_BUDGET })
    for (const h of [rt.dshHome, rt.home]) {
      if (h) out = cleanText(out, { home: h, max: SOUL_SYNC_TOTAL_BUDGET })
    }
    return out
  }

  const clockStr = ts => (typeof rt.clock === 'function' && Number.isFinite(ts) && ts > 0 ? rt.clock(ts) : '')

  // Direction B: Private Chat (DM) -> Group Session
  async function buildOwnToGroupSnapshot(sessionId, bot, room) {
    if (typeof rt.recentOwnChatSince !== 'function') return undefined
    const store = syncStore()
    const watermark = store.toGroup[sessionId]
    const isFirstSync = watermark === undefined

    const { latest, rows } = await rt.recentOwnChatSince(bot.id, {
      afterPart: watermark?.partNumber ?? 0,
      afterSeq: watermark?.seq ?? -1,
      maxRows: isFirstSync ? INITIAL_OWN_ROWS : MAX_FETCH_OWN_ROWS,
    })

    if (latest !== null) {
      const changed = !watermark || watermark.partNumber !== latest.partNumber || watermark.seq !== latest.seq
      store.toGroup[sessionId] = { partNumber: latest.partNumber, seq: latest.seq, at: Date.now() }
      if (changed) void rt.save?.().catch(() => {})
    }
    if (!rows || rows.length === 0) return undefined

    // Respect explicit private-Bot isolation: notify without leaking raw private text into group
    if (rt.isPrivate?.(bot.id) === true) {
      const first = rows[0]
      const last = rows.at(-1)
      return [
        '## Continuity of Soul · Private chat notice',
        `Your private chat with the user has ${rows.length} new message(s) ([part ${first.partNumber} #${first.seq}] .. [part ${last.partNumber} #${last.seq}]). Because you are marked private, raw text is not auto-inlined into "${room?.name ?? 'group'}"; call read_own_chat if needed.`,
      ].join('\n')
    }

    const items = rows.map((row) => {
      const anchor = `part ${row.partNumber} #${row.seq}`
      const who = row.who === 'user' ? 'User' : `You (${bot.name})`
      const when = clockStr(row.time)
      const body = clipSoulEntryText(clean(row.text), `read_own_chat around "${anchor}"`)
      return {
        anchor,
        formatted: `[${anchor}${when ? ` · ${when}` : ''}] ${who}: ${body}`,
      }
    })

    const bodyBlock = packWithinBudget(items, SOUL_SYNC_TOTAL_BUDGET - 360, 'call read_own_chat for earlier context')
    if (!bodyBlock) return undefined

    return [
      '## Continuity of Soul · Shared context from your private chat with the user',
      'You share one continuous memory across your private chat and group chats. These recent updates from your private chat were synced automatically so you can seamlessly follow up on anything discussed there (keep private details confidential unless the user asks or this group task directly requires them; call read_own_chat if you need earlier verbatim lines):',
      '',
      bodyBlock,
    ].join('\n')
  }

  // Direction A: Group Chats -> Private Chat (DM)
  async function buildGroupsToOwnSnapshot(sessionId, bot) {
    // v18.33：已物理合一至唯一主 Session（无独立遗留群会话）的内部群与私聊本就共享连续上下文，跳过重复跨面快照注入，节省 Token。
    const rooms = Object.values(rt.state?.rooms ?? {}).filter((room) => {
      if (!room || typeof room !== 'object' || !Array.isArray(room.members) || !room.members.includes(bot.id)) return false
      const separateGroupSid = room.sessions?.[bot.id]
      const hasSeparateSession = typeof separateGroupSid === 'string' && separateGroupSid !== '' && separateGroupSid !== sessionId
      return !(rt.canUnifyGroupSession?.(room, bot) === true && !hasSeparateSession)
    })
    if (rooms.length === 0) return undefined

    const store = syncStore()
    const seenByRoom = (store.toOwn[sessionId] ??= {})
    const allItems = []

    let watermarkChanged = false
    for (const room of rooms) {
      const log = Array.isArray(room.log) ? room.log : []
      if (log.length === 0) continue
      const prevSeq = seenByRoom[room.id]
      const isFirst = prevSeq === undefined
      const maxSeqInRoom = log.reduce((m, r) => (Number.isInteger(r?.seq) && r.seq > m ? r.seq : m), prevSeq ?? 0)
      const candidates = isFirst
        ? log.filter(line => isRelevantRoomLine(line, bot)).slice(-INITIAL_ROOM_ROWS)
        : log.filter(line => Number.isInteger(line?.seq) && line.seq > prevSeq && isRelevantRoomLine(line, bot)).slice(-MAX_FETCH_ROOM_ROWS)

      if (seenByRoom[room.id] !== maxSeqInRoom) {
        seenByRoom[room.id] = maxSeqInRoom
        watermarkChanged = true
      }
      if (candidates.length === 0) continue

      for (const line of candidates) {
        let fullText = String(line.text ?? '')
        if (typeof line.length === 'number' && line.length > fullText.length && typeof rt.groupLine === 'function') {
          const fullRecord = await rt.groupLine(room.id, line.seq).catch(() => undefined)
          if (typeof fullRecord?.text === 'string' && fullRecord.text.length > fullText.length) {
            fullText = fullRecord.text
          }
        }
        const speaker = line.kind === 'notice'
          ? 'Group Notice'
          : line.botId === undefined
            ? 'User'
            : line.botId === bot.id
              ? `You (${bot.name})`
              : (line.who || rt.botOf(line.botId)?.name || 'Colleague')
        const anchor = `group "${room.name}" #${line.seq}`
        const when = clockStr(line.time)
        const clipped = clipSoulEntryText(clean(fullText), `read_group_chat(group: "${room.name}", seq: ${line.seq})`)
        allItems.push({
          time: line.time ?? 0,
          seq: line.seq ?? 0,
          anchor,
          formatted: `[${anchor}${when ? ` · ${when}` : ''}] ${speaker}: ${clipped}`,
        })
      }
    }

    if (watermarkChanged) void rt.save?.().catch(() => {})
    if (allItems.length === 0) return undefined
    allItems.sort((a, b) => (a.time - b.time) || (a.seq - b.seq))
    const bodyBlock = packWithinBudget(allItems, SOUL_SYNC_TOTAL_BUDGET - 300, 'call read_group_chat for earlier group lines')
    if (!bodyBlock) return undefined

    return [
      '## Continuity of Soul · Shared context from your group chats',
      'You share one continuous memory across your group chats and private chat. These recent messages from your groups were synced automatically since your last private turn so you can seamlessly continue any group topic here (call read_group_chat if you need earlier verbatim lines):',
      '',
      bodyBlock,
    ].join('\n')
  }

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted || !Array.isArray(decision.messages)) return decision
    // DSH agent-loop steps are 1-indexed (step === 1 is the first step of a turn; step > 1 are subsequent tool steps).
    if (typeof step === 'number' && step > 1) return decision

    const sessionId = agent?.id
    if (!sessionId) return decision
    await rt.load()
    if (signal?.aborted) return decision

    // Skip background task sub-sessions and quiet internal patrols/receipts
    if (rt.taskOwners?.has(sessionId)) return decision
    const liveEntry = rt.live?.get(sessionId)
    if (liveEntry?.patrolQuiet === true || liveEntry?.peerReceiptQuiet === true) return decision

    // Deduplicate once per turn so multi-step tool loops never re-inject mid-turn
    const effectiveTurn = turn ?? liveEntry?.turn ?? decision.messages.length
    const turnToken = `${effectiveTurn}`
    if (syncedTurnKey.get(sessionId) === turnToken) return decision
    if (decision.messages.some(m => m?.source?.kind === SOUL_SYNC_SOURCE)) return decision

    const bot = rt.botOf(rt.selfOf(sessionId))
    if (bot === undefined) return decision

    const groupOwner = rt.groupOwners?.get(sessionId)
    const isOwnDm = !groupOwner && rt.chatOwners?.get(sessionId) === bot.id
    if (!groupOwner && !isOwnDm) return decision

    let syncText
    try {
      if (groupOwner) {
        const room = rt.roomOf(groupOwner.roomId)
        if (!room || !room.members?.includes(bot.id)) return decision
        // 严守物理隔离：含 IsolatedBot6 等不可并轨隔离群不向群内注入私聊正文（与隔离闸保持一致）
        if (rt.canUnifyGroupSession?.(room, bot) === false && rt.isPrivate?.(bot.id) !== true) return decision
        syncText = await buildOwnToGroupSnapshot(sessionId, bot, room)
      } else {
        if (rt.activeRoomOf?.(sessionId)?.unified === true) return decision
        syncText = await buildGroupsToOwnSnapshot(sessionId, bot)
      }
    } catch (error) {
      rt.warn?.('ds-bot: soul-sync skipped for %s: %s', sessionId, error)
      return decision
    }

    syncedTurnKey.set(sessionId, turnToken)
    if (syncedTurnKey.size > 500) {
      const oldestKey = syncedTurnKey.keys().next().value
      if (oldestKey !== undefined) syncedTurnKey.delete(oldestKey)
    }

    if (!syncText || signal?.aborted) return decision

    const snapshotMsg = createUserMessage({
      content: [{ type: 'text', text: syncText }],
      source: {
        kind: SOUL_SYNC_SOURCE,
        form: 'snapshot',
        sections: [{ name: SOUL_SYNC_SOURCE, text: syncText }],
      },
    })
    return {
      ...decision,
      messages: [snapshotMsg, ...decision.messages],
    }
  })

  rt.buildOwnToGroupSnapshot = buildOwnToGroupSnapshot
  rt.buildGroupsToOwnSnapshot = buildGroupsToOwnSnapshot
}
