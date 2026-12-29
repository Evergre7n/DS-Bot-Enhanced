// 只用同一原生SID、本次新USER_INPUT和唯一SYSTEM记录作分类；缺证据全文保留。
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const MAX_FILE = 4_194_304
const MAX_BUFFER = 1_048_576
const PREFIX = '\n⚠ '
const sha = value => createHash('sha256').update(value).digest('hex')
const inside = (path, root) => { const tail = relative(root, path); return tail !== '' && !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`) }

function option(args, names) {
  const found = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (typeof arg !== 'string') return { invalid: true }
    if (names.includes(arg)) {
      if (typeof args[i + 1] !== 'string' || args[i + 1].startsWith('--')) return { invalid: true }
      found.push(args[++i])
    } else for (const name of names) if (arg.startsWith(`${name}=`)) found.push(arg.slice(name.length + 1))
  }
  return found.length > 1 ? { invalid: true } : { value: found[0] }
}

function nativePath(nativeSessionId, args, env, freshSession) {
  const directory = option(args, ['--gemini-dir', '--gemini_dir'])
  const app = option(args, ['--app-data-dir', '--app_data_dir'])
  if (directory.invalid || app.invalid) return undefined
  const userHome = Object.entries(env).find(([key]) => key.toUpperCase() === (process.platform === 'win32' ? 'USERPROFILE' : 'HOME'))?.[1] ?? homedir()
  const root = directory.value ?? join(userHome, '.gemini'), subdir = app.value ?? 'antigravity-cli'
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0') || /^(?:\\\\|\/\/)/u.test(root) || !/^[a-zA-Z0-9_-]{1,80}$/u.test(subdir)) return undefined
  const realRoot = realpathSync(resolve(root)), file = join(realRoot, subdir, 'brain', nativeSessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
  let realFile
  try { realFile = realpathSync(file) } catch (error) { if (freshSession === true && error?.code === 'ENOENT') return file; return undefined }
  if (!inside(realFile, realRoot) || (process.platform === 'win32' ? realFile.toLowerCase() !== file.toLowerCase() : realFile !== file)) return undefined
  return realFile
}

function snapshot(file, tail = false) {
  if (realpathSync(file) !== file) return undefined
  let fd
  try {
    fd = openSync(file, 'r'); const before = fstatSync(fd)
    if (!before.isFile() || (!tail && before.size > MAX_FILE)) return undefined
    if (before.size === 0) return { rows: [], lines: [] }
    const offset = tail ? Math.max(0, before.size - MAX_FILE) : 0
    const bytes = Buffer.alloc(before.size - offset)
    if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length || bytes.at(-1) !== 10) return undefined
    const after = fstatSync(fd)
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || realpathSync(file) !== file) return undefined
    const start = offset === 0 ? 0 : bytes.indexOf(10) + 1
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start)).split('\n').filter(Boolean)
    const rows = lines.map(line => JSON.parse(line))
    if (rows.some((row, i) => !Number.isSafeInteger(row.step_index) || row.step_index < 0 || (i > 0 && row.step_index <= rows[i - 1].step_index))) return undefined
    return { rows, lines }
  } finally { if (fd !== undefined) closeSync(fd) }
}
// 原生导出可以原子替换文件或补齐token/status元数据；原有身份和正文不能改变。
const identity = row => sha(JSON.stringify([row.step_index, row.source, row.type, row.content ?? null, row.error ?? null]))

// Compaction can end without a response block or ACP status. Verify the actual
// new command and completed checkpoint in the owned conversation's transcript.
export function beginNativeCompactionWitness({ nativeSessionId, args = [], env = process.env }) {
  if (!UUID.test(nativeSessionId ?? '')) return undefined
  let file, anchor
  const startedAt = Math.floor(Date.now() / 1000) * 1000
  try {
    file = nativePath(nativeSessionId, args, env, false)
    if (file) anchor = snapshot(file, true)?.rows.at(-1)
  } catch { return undefined }
  if (!anchor) return undefined
  const prior = identity(anchor)
  const confirmed = () => {
    try {
      const rows = snapshot(file, true)?.rows
      const at = rows?.findIndex(row => row.step_index === anchor.step_index) ?? -1
      if (at < 0 || identity(rows[at]) !== prior) return false
      const later = rows.slice(at + 1)
      const inputs = later.filter(row => row.type === 'USER_INPUT')
      if (inputs.length !== 1) return false
      const input = inputs[0]
      if (input.source !== 'USER_EXPLICIT' || input.status !== 'DONE' || typeof input.content !== 'string') return false
      const command = input.content.match(/^<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/u)?.[1] ?? input.content
      const inputAt = Date.parse(input.created_at)
      if (command !== '/compact' || !(inputAt >= startedAt && inputAt <= Date.now())) return false
      const activity = later.filter(row => row.step_index > input.step_index)
      if (activity.some(row => row.type === 'ERROR_MESSAGE')) return false
      const checkpoints = activity.filter(row => row.type === 'CHECKPOINT')
      if (checkpoints.length !== 1) return false
      const checkpoint = checkpoints[0]
      return checkpoint.source === 'SYSTEM' && checkpoint.status === 'DONE'
        && typeof checkpoint.content === 'string' && checkpoint.content.startsWith('# Resuming from a compaction')
        && Date.parse(checkpoint.created_at) >= inputAt
    } catch { return false }
  }
  return async () => {
    // Allow the already-completed CLI to publish its local transcript.
    for (let attempt = 0; attempt < 6; attempt++) {
      if (confirmed()) return true
      if (attempt < 5) await new Promise(accept => setTimeout(accept, 40))
    }
    return false
  }
}

export function nativeReadPath(value) {
  try { if (typeof value === 'string') value = JSON.parse(value) } catch { return undefined }
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1
      || typeof value.Path !== 'string' || value.Path.includes(String.fromCharCode(0)) || !isAbsolute(value.Path)) return undefined
  const name = resolve(value.Path)
  return process.platform === 'win32' ? name.toLowerCase() : name
}

const nativeMetadata = row => (row.source === 'SYSTEM_SDK' && row.type === 'EPHEMERAL_MESSAGE')
  || (row.source === 'SYSTEM' && row.type === 'SYSTEM_MESSAGE')

// Match the completed ACP reads against the same input's native step structure.
// GENERIC tool records have no independent error provenance.
function afterReadTerminal(turn, completedReads, warning) {
  let reads, results = 0, explicitError = false
  for (const row of turn.active) {
    if ([row.content, row.thinking].some(v => typeof v === 'string' && v.includes(warning.message))) return undefined
    if (warning.providerError === true && results === completedReads.length) {
      if (nativeMetadata(row)) continue
      if ((row.source === 'SYSTEM' || row.source === 'SYSTEM_SDK')
          && row.type === 'ERROR_MESSAGE' && row.status === 'DONE' && typeof row.error === 'string' && row.error.length > 0) {
        const errorAt = Date.parse(row.created_at)
        if (!(errorAt >= Date.parse(turn.input.created_at) - 1000 && errorAt <= Date.now() + 1000)) return undefined
        explicitError = true
        continue
      }
      if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && row.status === 'ERROR') {
        explicitError = true
        continue
      }
    }
    if (row.status !== 'DONE') return undefined
    if (nativeMetadata(row)) continue
    if ((row.source === 'SYSTEM' || row.source === 'SYSTEM_SDK')
        && row.type === 'ERROR_MESSAGE' && row.error === warning.message && results === completedReads.length && !explicitError) {
      const errorAt = Date.parse(row.created_at)
      if (!(errorAt >= Date.parse(turn.input.created_at) && errorAt <= Date.now())) return undefined
      explicitError = true
      continue
    }
    if (explicitError || row.source !== 'MODEL') return undefined
    if (row.type === 'PLANNER_RESPONSE' && !reads && !row.content?.trim() && Array.isArray(row.tool_calls)) {
      reads = row.tool_calls.map(call => call?.name === 'read_file' ? nativeReadPath(call.args) : undefined)
      if (reads.length !== completedReads.length || reads.some((path, i) => path !== completedReads[i])) return undefined
      continue
    }
    if (!reads || row.type !== 'GENERIC' || typeof row.content !== 'string' || !row.content.trim() || ++results > reads.length) return undefined
  }
  if (!reads || results !== reads.length) return undefined
  return explicitError ? warning.code : 'AGY_NATIVE_TERMINAL_UNCONFIRMED'
}

export function beginNativeStatusWitness({ nativeSessionId, turnId, blocks, freshSession = false, args = [], env = process.env }) {
  if (!UUID.test(nativeSessionId ?? '') || !['string', 'number'].includes(typeof turnId) || !Array.isArray(blocks)) return undefined
  const texts = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0).map(block => block.text)
  if (texts.length === 0) return undefined
  let file, baseline
  try {
    file = nativePath(nativeSessionId, args, env, freshSession)
    if (!file) return undefined
    try { baseline = snapshot(file, true) } catch (error) { if (freshSession === true && error?.code === 'ENOENT') baseline = { rows: [] }; else return undefined }
    if (!baseline || (!baseline.rows.length && !freshSession)) return undefined
  } catch { return undefined }
  const priorByStep = new Map(baseline.rows.map(row => [row.step_index, identity(row)]))
  const last = baseline.rows.at(-1)?.step_index ?? -1
  const promptSHA256 = sha(JSON.stringify(texts))
  const startedAt = Math.floor(Date.now() / 1000) * 1000
  let consumedThrough = last, issued, retainedBytes = 0, retainAll = false
  const retained = new Set()
  const turnRows = () => {
    const current = snapshot(file, true)
    if (!current) return undefined
    if (last >= 0) {
      const lastIdx = current.rows.findIndex(row => row.step_index === last)
      if (lastIdx < 0) return undefined
      const firstCurStep = current.rows[0].step_index
      const expectedOverlap = baseline.rows.filter(row => row.step_index >= firstCurStep).length
      if (lastIdx + 1 !== expectedOverlap) return undefined
      for (let i = 0; i <= lastIdx; i++) {
        const expected = priorByStep.get(current.rows[i].step_index)
        if (expected === undefined || identity(current.rows[i]) !== expected) return undefined
      }
    }
    const rows = current.rows.filter(row => row.step_index > last)
    const inputs = rows.filter(row => row.type === 'USER_INPUT')
    if (inputs.length !== 1) return undefined
    const input = inputs[0]
    if (input.source !== 'USER_EXPLICIT' || input.status !== 'DONE' || typeof input.content !== 'string') return undefined
    let cursor = 0
    for (const value of texts) {
      const at = input.content.indexOf(value, cursor)
      if (at < cursor) return undefined
      cursor = at + value.length
    }
    return { current, input, active: rows.filter(row => row.step_index > input.step_index) }
  }
  return {
    // 仅在原生记录明确对应唯一输入且没有正文、思考或工具步骤时，才允许空回合恢复。
    emptyTurn() {
      try {
        const turn = turnRows()
        const entered = Date.parse(turn?.input.created_at)
        return Boolean(turn && Number.isFinite(entered) && entered >= startedAt && entered <= Date.now() + 1000 &&
          turn.active.every(nativeMetadata))
      } catch { return false }
    },
    terminalFailure(warning, { afterPublicationWindow = false } = {}) {
      try {
        const turn = turnRows()
        if (!turn || turn.input.content.includes(warning.message)) return false
        if (warning.providerError === true) {
          const inputAt = Date.parse(turn.input.created_at)
          const now = Date.now() + 1000
          let nativeErrors = 0, plannerErrors = 0
          for (const row of turn.active) {
            if (nativeMetadata(row)) {
              if (typeof row.content === 'string' && row.content.includes(warning.message)) return false
              continue
            }
            if ((row.source === 'SYSTEM' || row.source === 'SYSTEM_SDK')
                && row.type === 'ERROR_MESSAGE' && row.status === 'DONE' && typeof row.error === 'string' && row.error.length > 0) {
              const errAt = Date.parse(row.created_at)
              if (!Number.isFinite(errAt) || errAt < inputAt - 1000 || errAt > now) return false
              nativeErrors++
              continue
            }
            if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && row.status === 'ERROR') {
              plannerErrors++
              continue
            }
            return false
          }
          if (nativeErrors > 0 || plannerErrors > 0) return true
          return Boolean(warning.allowEmptyNativeTurn && afterPublicationWindow && inputAt >= startedAt && inputAt <= now)
        }
        let errors = 0
        for (const row of turn.active) {
          if (row.status !== 'DONE') return false
          // The native server can publish a restart notice after this input without running a model.
          if (nativeMetadata(row)) {
            if (typeof row.content === 'string' && row.content.includes(warning.message)) return false
            continue
          }
          if (row.type !== 'ERROR_MESSAGE' || row.error !== warning.message) return false
          if (warning.code === 'AGY_PROJECT_OPENING_REJECTED' ? row.source !== 'SYSTEM_SDK'
            : row.source !== 'SYSTEM' && row.source !== 'SYSTEM_SDK') return false
          errors++
        }
        if (errors !== 0 || warning.code === 'AGY_PROJECT_OPENING_REJECTED') return errors === 1
        // When the provider publishes no ERROR_MESSAGE, allow model rows time to arrive.
        const inputAt = Date.parse(turn.input.created_at)
        return afterPublicationWindow && warning.code === 'AGY_PROVIDER_THINKING_UNSUPPORTED'
          && inputAt >= startedAt && inputAt <= Date.now()
      } catch { return false }
    },
    terminalAfterReads(warning, completedReads, afterPublicationWindow) {
      try {
        const turn = turnRows()
        if (!turn || turn.input.content.includes(warning.message)) return undefined
        const started = Date.parse(turn.input.created_at)
        if (!(started >= startedAt && started <= Date.now())) return undefined
        const code = afterReadTerminal(turn, completedReads, warning)
        return code === warning.code || afterPublicationWindow ? code : undefined
      } catch { return undefined }
    },
    terminalAfterSteps(warning, { afterPublicationWindow = false } = {}) {
      try {
        const isQuotaOrAuth = warning?.providerError === true && (warning?.code === 'LOCAL_AGENT_QUOTA' || warning?.code === 'LOCAL_AGENT_SIGNIN')
        if (warning?.executorError !== true && !isQuotaOrAuth) return false
        const turn = turnRows()
        if (!turn || turn.input.content.includes(warning.message)) return false
        if (turn.active.some(row => [row.content, row.thinking].some(v => typeof v === 'string' && v.includes(warning.message)))) return false
        const meaningful = turn.active.filter(row => !nativeMetadata(row))
        if (meaningful.length === 0) {
          if (!isQuotaOrAuth || !warning?.allowEmptyNativeTurn || !afterPublicationWindow) return false
          const inputAt = Date.parse(turn.input.created_at)
          return Number.isFinite(inputAt) && inputAt >= startedAt && inputAt <= Date.now() + 1000
        }
        const tailRow = meaningful.at(-1)
        if (tailRow.source === 'MODEL' && tailRow.type === 'PLANNER_RESPONSE' && tailRow.status === 'ERROR') return true
        if ((tailRow.source === 'SYSTEM' || tailRow.source === 'SYSTEM_SDK')
            && tailRow.type === 'ERROR_MESSAGE' && tailRow.status === 'DONE'
            && typeof tailRow.error === 'string' && tailRow.error.length > 0) return true
        if (isQuotaOrAuth && warning?.allowEmptyNativeTurn && afterPublicationWindow) {
          const tailIsToolOrNoReply = tailRow.type === 'GENERIC'
            || (tailRow.source === 'MODEL' && tailRow.type === 'PLANNER_RESPONSE' && !String(tailRow.content ?? '').trim())
          if (tailIsToolOrNoReply) return true
        }
        return false
      } catch { return false }
    },
    transcriptFile() {
      return file
    },
    backgroundTaskDetails() {
      try {
        const turn = turnRows()
        if (!turn) return []
        const started = new Map()
        const finished = new Set()
        let stoppedAll = false
        let lastCommandSummary = ''
        const sanitizeCmd = (raw) => {
          const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
          if (!text) return ''
          // 脱敏：隐藏任何令牌/密钥片段，防止命令摘要泄露凭据
          return text
            .replace(/\bhf_[A-Za-z0-9_-]{6,}\b/g, 'hf_***')
            .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1***')
            .replace(/(--?(?:token|password|secret|key)\s*=?\s*)\S+/gi, '$1***')
            .slice(0, 80)
        }
        for (const row of turn.active) {
          const content = typeof row.content === 'string' ? row.content : ''
          const err = typeof row.error === 'string' ? row.error : ''
          if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
            for (const tc of row.tool_calls) {
              if (!tc || !/^(?:run_command|bash|exec|terminal)$/i.test(String(tc.name ?? ''))) continue
              let parsedArgs = tc.args
              if (typeof parsedArgs === 'string') {
                try { parsedArgs = JSON.parse(parsedArgs) } catch { parsedArgs = {} }
              }
              const summary = sanitizeCmd(parsedArgs?.toolSummary ?? parsedArgs?.CommandLine ?? parsedArgs?.command ?? '')
              if (summary) lastCommandSummary = summary
            }
          }
          if (row.type === 'GENERIC' && row.status === 'RUNNING') {
            const m = /Tool is running as a background task with task id:\s*([^\s\\"]+)/i.exec(content)
            if (m && !/Task Description:\s*(?:Timer|Cron):/i.test(content)) {
              const id = m[1]
              const shortId = String(id).split('/').pop() || id
              const descMatch = /Task Description:\s*([^\r\n]+)/i.exec(content)
              const cmdSummary = sanitizeCmd(descMatch?.[1] ?? lastCommandSummary)
              const createdMs = Date.parse(row.created_at)
              started.set(id, {
                id,
                shortId,
                commandSummary: cmdSummary || shortId,
                startedStep: row.step_index,
                startedAt: Number.isFinite(createdMs) ? createdMs : Date.now(),
              })
            }
          }
          if (row.type === 'SYSTEM_MESSAGE') {
            if (/All your subagents and background tasks have been stopped/i.test(content)) {
              stoppedAll = true
            }
            const sm = /sender=([^\s]+)\s+priority=/i.exec(content)
            if (sm) finished.add(sm[1])
          }
          if (row.type === 'GENERIC') {
            const combined = `${content}\n${err}`
            const km = /(?:cannot kill task|Killed background task)\s+"([^"]+)"/i.exec(combined)
            if (km && (/not running/i.test(combined) || /Killed background task/i.test(combined))) {
              finished.add(km[1])
            }
          }
        }
        if (stoppedAll) return []
        const latestRow = turn.active.at(-1)
        const latestAt = latestRow ? Date.parse(latestRow.created_at) : NaN
        return [...started.values()]
          .filter(item => !finished.has(item.id))
          .map(item => ({
            ...item,
            latestActivityAt: Number.isFinite(latestAt) ? latestAt : item.startedAt,
            latestNote: item.commandSummary,
          }))
      } catch { return [] }
    },
    activeBackgroundTasks() {
      try {
        const turn = turnRows()
        if (!turn) return []
        const started = new Map()
        const finished = new Set()
        let stoppedAll = false
        for (const row of turn.active) {
          const content = typeof row.content === 'string' ? row.content : ''
          const err = typeof row.error === 'string' ? row.error : ''
          if (row.type === 'GENERIC' && row.status === 'RUNNING') {
            const m = /Tool is running as a background task with task id:\s*([^\s\\"]+)/i.exec(content)
            if (m && !/Task Description:\s*(?:Timer|Cron):/i.test(content)) {
              started.set(m[1], row.step_index)
            }
          }
          if (row.type === 'SYSTEM_MESSAGE') {
            if (/All your subagents and background tasks have been stopped/i.test(content)) {
              stoppedAll = true
            }
            const sm = /sender=([^\s]+)\s+priority=/i.exec(content)
            if (sm) finished.add(sm[1])
          }
          if (row.type === 'GENERIC') {
            const combined = `${content}\n${err}`
            const km = /(?:cannot kill task|Killed background task)\s+"([^"]+)"/i.exec(combined)
            if (km && (/not running/i.test(combined) || /Killed background task/i.test(combined))) {
              finished.add(km[1])
            }
          }
        }
        if (stoppedAll) return []
        return [...started.keys()].filter(id => !finished.has(id))
      } catch { return [] }
    },
    statuses(text) {
      issued = undefined
      if (retainAll) return []
      if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BUFFER) return []
      try {
        const turn = turnRows()
        if (!turn) return undefined
        const { current, input, active } = turn
        const found = []
        for (const row of active) {
          if (row.step_index <= consumedThrough || row.source !== 'SYSTEM' || row.type !== 'ERROR_MESSAGE' || row.status !== 'DONE' || typeof row.error !== 'string') continue
          const rendered = `${PREFIX}${row.error}\n`, at = text.indexOf(rendered)
          if (Buffer.byteLength(rendered) > 16_384 || at < 0 || text.indexOf(rendered, at + 1) >= 0 || input.content.includes(row.error)) continue
          // 已发布的SYSTEM步号只消费一次；后来的同文SYSTEM重试必须有新步号。
          // 用户/模型/工具正文同文，或多个尚未消费的SYSTEM候选，仍保留原文。
          if ([...retained].some(value => value.includes(rendered) || rendered.startsWith(value))) continue
          if (active.some(other => other !== row && ((typeof other.content === 'string' && other.content.includes(row.error)) || (typeof other.error === 'string' && other.error === row.error && (other.source !== 'SYSTEM' || other.type !== 'ERROR_MESSAGE' || other.step_index > consumedThrough))))) continue
          found.push({ start: at, end: at + rendered.length, text: rendered, nativeStatus: {
            version: 1, source: 'native-transcript', nativeSessionId, turnId, promptSHA256,
            inputStep: input.step_index, step: row.step_index, type: 'SYSTEM/ERROR_MESSAGE',
            recordSHA256: sha(current.lines[current.rows.indexOf(row)]), bodySHA256: sha(rendered),
          } })
        }
        found.sort((a, b) => a.start - b.start)
        if (found.some((v, i) => i > 0 && (v.start < found[i - 1].end || v.nativeStatus.step <= found[i - 1].nativeStatus.step))) return []
        issued = Object.freeze(found.map(value => Object.freeze({ ...value, nativeStatus: Object.freeze(value.nativeStatus) })))
        return issued
      } catch { return undefined }
    },
    consume(statuses) {
      if (statuses !== issued || !statuses?.length || statuses.some(value => value.nativeStatus.step <= consumedThrough)) return false
      consumedThrough = statuses.at(-1).nativeStatus.step
      issued = undefined
      return true
    },
    retain(text) {
      issued = undefined
      if (typeof text !== 'string' || !text.includes(PREFIX)) return
      // 未能核实而已放回正文的候选，不得凭迟到旧记录在后面冒领。
      for (const value of new Set([text, text.slice(text.lastIndexOf(PREFIX))])) {
        if (retained.has(value)) continue
        retainedBytes += Buffer.byteLength(value)
        if (retainedBytes > MAX_BUFFER) { retainAll = true; retained.clear(); return }
        retained.add(value)
      }
    },
  }
}

// 只留两个前缀字符；已核实的原生状态及时发布。未核实正文最多等本地日志发布窗，随后原样放回。
export function createNativeStatusOutput({ witness, push, turnId }) {
  let tail = '', held, disabled = !witness, ended = false, publicationTimer
  let publicTail = ''
  const text = value => {
    if (!value) return
    const joined = publicTail + value
    witness?.retain?.(joined)
    publicTail = joined.slice(-PREFIX.length + 1)
    push({ type: 'text', text: value, turnId })
  }
  const clearPublication = () => { clearTimeout(publicationTimer); publicationTimer = undefined }
  const flush = options => {
    clearPublication()
    const keepWitness = options?.keepWitness === true && !ended
    if (keepWitness && held !== undefined && !disabled) publish()
    const pending = (held ?? '') + tail
    text(pending); held = undefined; tail = ''
    // 工具/审批和有界发布回退只是同一prompt的流边界；finish及容量上限仍关闭分类。
    disabled = !keepWitness || !witness
  }
  const publish = () => {
    if (held === undefined || disabled || ended) return false
    const statuses = witness.statuses(held)
    if (!statuses?.length || witness.consume?.(statuses) !== true) return false
    clearPublication()
    let at = 0
    for (const status of statuses) { text(held.slice(at, status.start)); push({ type: 'activity', text: status.text, nativeStatus: status.nativeStatus, turnId }); at = status.end }
    text(held.slice(at)); held = undefined; tail = ''
    return true
  }
  const awaitPublication = (attempt = 0) => {
    if (publish()) return
    // 本段缺证或冲突已原样发布并登记；后续新段仍须独立核实原生步号。
    if (attempt >= 5) { flush({ keepWitness: true }); return }
    publicationTimer = setTimeout(() => { publicationTimer = undefined; awaitPublication(attempt + 1) }, 40)
    publicationTimer.unref?.()
  }
  return {
    write(value) {
      if (typeof value !== 'string' || !value) return
      if (disabled || ended) { text(value); return }
      if (held !== undefined) held += value
      else {
        const combined = tail + value, at = combined.indexOf(PREFIX)
        if (at >= 0) { text(combined.slice(0, at)); held = combined.slice(at); tail = '' }
        else {
          const keep = combined.endsWith('\n⚠') ? 2 : (combined.endsWith('\n') ? 1 : 0)
          const end = combined.length - keep
          text(combined.slice(0, end))
          tail = combined.slice(end)
        }
      }
      if (held !== undefined) {
        if (Buffer.byteLength(held) > MAX_BUFFER) flush()
        else if (publicationTimer === undefined) awaitPublication()
      }
    },
    flush,
    async finish() {
      if (ended) return
      clearPublication()
      if (held === undefined || disabled) { flush(); ended = true; return }
      let statuses
      // 只等本地已有原生日志的有限发布窗；绝不发起或重试模型/工具。
      for (let attempt = 0; attempt < 6; attempt++) {
        statuses = witness.statuses(held)
        if (statuses?.length) break
        if (attempt < 5) await new Promise(accept => setTimeout(accept, 40))
      }
      if (!statuses?.length || witness.consume?.(statuses) !== true) flush()
      else {
        let at = 0
        for (const status of statuses) { text(held.slice(at, status.start)); push({ type: 'activity', text: status.text, nativeStatus: status.nativeStatus, turnId }); at = status.end }
        text(held.slice(at)); held = undefined; tail = ''
      }
      ended = true
    },
  }
}

const OPENING_WARNING = 'AGY 开场门闩未通过：当前主工作区原生日记缺段未确认'
const OPENING_RECOVERY_WARNING = OPENING_WARNING + '；请新建会话，让新请求重新完成必读门闩'
const SESSION_EFFORT_WARNINGS = Object.freeze({
  HIGH: 'AGY 开场门闩未通过：当前主工作区的这个原生会话已实际拒绝 Hydrogen High。请新建会话后提交新请求，或明确选用已验证的其他档位。',
  XHIGH: 'AGY 开场门闩未通过：当前主工作区的这个原生会话已实际拒绝 Hydrogen Xhigh。请新建会话后提交新请求，或明确选用已验证的其他档位。',
})
const PROVIDER_WARNING = /^INVALID_ARGUMENT \(code 400\): Thinking level is unsupported: THINKING_LEVEL_(MINIMAL|LOW|MEDIUM|HIGH|XHIGH|MAX)$/u
const AUTH_WARNING = /^UNAUTHENTICATED \(code 401\): .+$/su
const QUOTA_WARNING = /^(?:RESOURCE_EXHAUSTED \(code 429\): .+|Individual quota reached\b.+)$/su
const STATUS_WARNING = /^(?:DEADLINE_EXCEEDED|UNAVAILABLE|INTERNAL|PERMISSION_DENIED|NOT_FOUND|FAILED_PRECONDITION|ABORTED|CANCELLED|UNKNOWN|INVALID_ARGUMENT) \(code \d{3}\): .+$/su
const NETWORK_WARNING = 'There was a network issue connecting to the server, please try again.'
const EXECUTOR_WARNING = /^agent executor error:\s+[\s\S]+$/iu
const HARD_EXHAUSTED_EXECUTOR_RE = /Output retries exhausted after \d+ attempts/i

function terminalWarning(frame, effort) {
  if (!frame.startsWith(PREFIX) || !frame.endsWith('\n')) return undefined
  const message = frame.slice(PREFIX.length, -1)
  const selected = typeof effort === 'string' ? effort.replace(/^THINKING_LEVEL_/i, '').toUpperCase() : undefined
  if (message === OPENING_WARNING || message === OPENING_RECOVERY_WARNING || message === SESSION_EFFORT_WARNINGS[selected]) {
    return { message, code: 'AGY_PROJECT_OPENING_REJECTED' }
  }
  const rejected = PROVIDER_WARNING.exec(message)?.[1]
  if (rejected !== undefined && rejected === selected) return { message, code: 'AGY_PROVIDER_THINKING_UNSUPPORTED' }
  if (AUTH_WARNING.test(message)) return { message, code: 'LOCAL_AGENT_SIGNIN', providerError: true, allowEmptyNativeTurn: true }
  if (QUOTA_WARNING.test(message)) return { message, code: 'LOCAL_AGENT_QUOTA', providerError: true, allowEmptyNativeTurn: true }
  if (STATUS_WARNING.test(message)) return { message, code: 'LOCAL_AGENT_ERROR', providerError: true, allowEmptyNativeTurn: true }
  if (message === NETWORK_WARNING) return { message, code: 'LOCAL_AGENT_ERROR', providerError: true, allowEmptyNativeTurn: false }
  if (EXECUTOR_WARNING.test(message)) return { message, code: 'LOCAL_AGENT_ERROR', providerError: true, executorError: true, allowEmptyNativeTurn: false }
}

// ACP represents these AGY failures as one complete message chunk followed by end_turn.
// Delay only that exact chunk. Additional output or missing native evidence keeps the prior path.
export function createAntigravityPromptOutput({ witness, push, turnId, effort }) {
  const output = createNativeStatusOutput({ witness, push, turnId })
  let first = true, sawAnswer = false, held
  const ordinary = () => {
    first = false
    if (held) { output.write(held.frame); held = undefined }
  }
  return {
    write(frame) {
      if (typeof frame !== 'string' || !frame) return
      const warning = terminalWarning(frame, effort)
      const isQuotaOrAuth = warning?.providerError === true && (warning.code === 'LOCAL_AGENT_QUOTA' || warning.code === 'LOCAL_AGENT_SIGNIN')
      if (warning?.executorError === true || (isQuotaOrAuth && witness)) {
        ordinary()
        held = { frame, warning, hadActivity: !first || sawAnswer }
        sawAnswer = true
        first = false
        return
      }
      if (!sawAnswer && witness) {
        if (warning && (first || warning.code === 'AGY_PROVIDER_THINKING_UNSUPPORTED' || warning.providerError === true)) {
          held = { frame, warning, hadActivity: !first }
          sawAnswer = true
          first = false
          return
        }
      }
      sawAnswer = true
      ordinary()
      output.write(frame)
    },
    ordinary,
    flush(options) {
      ordinary()
      output.flush(options)
    },
    async finish({ stopReason, signal, noTools, completedReads = [] } = {}) {
      const isExec = held?.warning.executorError === true
      const isQuotaOrAuth = held?.warning.providerError === true && (held?.warning.code === 'LOCAL_AGENT_QUOTA' || held?.warning.code === 'LOCAL_AGENT_SIGNIN')
      const cleanTurn = held && (!held.hadActivity || held.warning.providerError === true) && noTools === true
      const afterReads = !isExec && (held?.warning.code === 'AGY_PROVIDER_THINKING_UNSUPPORTED' || held?.warning.providerError === true) && completedReads.length > 0
      const afterSteps = (isExec || isQuotaOrAuth) && noTools !== true && !afterReads
      if (held && stopReason === 'end_turn' && !signal?.aborted && (cleanTurn || afterReads || afterSteps)) {
        if (!witness && isExec && HARD_EXHAUSTED_EXECUTOR_RE.test(held.warning.message)) {
          const errMsg = held.warning.message
          const errCode = held.warning.code
          held = undefined
          await output.finish()
          return Object.assign(new Error(errMsg), { code: errCode, executorError: true, executorRecoveryEligible: !noTools })
        }
        if (witness) {
          for (let attempt = 0; attempt < 6; attempt++) {
            if (!held || signal?.aborted) break
            const afterPublicationWindow = attempt === 5
            const code = afterSteps
              ? (witness.terminalAfterSteps?.(held.warning, { afterPublicationWindow }) === true ? held.warning.code : undefined)
              : afterReads
                ? witness.terminalAfterReads?.(held.warning, completedReads, afterPublicationWindow)
                : witness.terminalFailure?.(held.warning, { afterPublicationWindow }) === true ? held.warning.code : undefined
            if (code !== undefined) {
              const message = code === 'AGY_NATIVE_TERMINAL_UNCONFIRMED'
                ? 'Antigravity reported an unsupported thinking level after the completed reads. The native final answer could not be confirmed. Completed tool results are retained.'
                : held.warning.message
              held = undefined
              await output.finish()
              return Object.assign(new Error(message), {
                code,
                ...(isExec ? { executorError: true, executorRecoveryEligible: !noTools } : {}),
              })
            }
            if (!afterPublicationWindow) await new Promise(accept => setTimeout(accept, 40))
          }
        }
      }
      ordinary()
      await output.finish()
    },
  }
}

