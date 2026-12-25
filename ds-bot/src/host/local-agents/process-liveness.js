// 无头本地子进程与活跃度探针：在连续多分钟无可见输出时，区分“正常等待后台子进程”与“无子进程且零推进的真正卡死”。
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// 忽略操作系统纯宿主辅助壳进程，避免把空闲 conhost/OpenConsole 误判为活跃业务子进程。
const NOISE_CHILD_NAMES = new Set([
  'conhost.exe',
  'openconsole.exe',
  'wslhost.exe',
  'dllhost.exe',
])

// M-2：忽略常驻空闲 MCP/桥接包装进程（除非其自身下挂真实活跃业务子进程），避免把常驻桥误判为 normal_wait 掩盖真卡死。
export const PERSISTENT_WRAPPER_CMD_RE = /(?:ds-bot-mcp(?:\.m?js)?|mcp-stdio(?:\.m?js)?|acp-effort\.mjs|harness-launch\.mjs|zcode-launch\.mjs|zcode-acp-server|__zcode-plugin-host|minimax-entry\.mjs|cursor-entry\.mjs|codex-headless(?:\.exe)?)/i

export function isPersistentIdleWrapper(proc) {
  const cmd = String(proc?.cmd ?? '').trim()
  if (cmd && PERSISTENT_WRAPPER_CMD_RE.test(cmd)) return true
  const name = String(proc?.name ?? '').trim()
  if (name && /^(?:zcode-acp-server|codex-headless)(?:\.exe)?$/i.test(name)) return true
  return false
}

const parsePosixCpuSeconds = (raw) => {
  const s = String(raw ?? '').trim()
  if (!s) return 0
  let days = 0
  let rest = s
  const dash = rest.indexOf('-')
  if (dash > 0) {
    days = Number(rest.slice(0, dash)) || 0
    rest = rest.slice(dash + 1)
  }
  const parts = rest.split(':').map(Number)
  if (parts.some(v => !Number.isFinite(v))) return 0
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1]
  return parts[0] ?? 0
}

/**
 * 纯函数：从扁平进程快照中展开 rootPid 的全部后代进程树并统计业务子进程与总 CPU 时间。
 * @param {Array<{ pid: number, ppid: number, name: string, cpuSec?: number }>} processes
 * @param {number} rootPid
 * @param {{ ignoreNames?: Set<string>, excludePids?: Set<number> }} [options]
 */
export function classifyChildTree(processes, rootPid, { ignoreNames = NOISE_CHILD_NAMES, excludePids, expectedParentPid, rootSpawnedAtMs } = {}) {
  const numericRoot = Number(rootPid)
  if (!Number.isSafeInteger(numericRoot) || numericRoot <= 0 || !Array.isArray(processes)) {
    return { rootAlive: false, descendantCount: 0, childCount: 0, children: [], activeChildNames: [], totalCpuSec: 0 }
  }
  const byPid = new Map()
  const byParent = new Map()
  for (const proc of processes) {
    const pid = Number(proc?.pid)
    const ppid = Number(proc?.ppid)
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    if (excludePids?.has(pid)) continue
    const rawCreated = Number(proc?.createdAtMs)
    const entry = {
      pid,
      ppid: Number.isSafeInteger(ppid) ? ppid : 0,
      name: String(proc?.name ?? '').trim(),
      cmd: String(proc?.cmd ?? proc?.commandLine ?? '').trim(),
      cpuSec: Number.isFinite(Number(proc?.cpuSec)) ? Math.max(0, Number(proc.cpuSec)) : 0,
      ...(Number.isFinite(rawCreated) && rawCreated > 0 ? { createdAtMs: rawCreated } : {}),
    }
    byPid.set(pid, entry)
    let kids = byParent.get(entry.ppid)
    if (!kids) {
      kids = []
      byParent.set(entry.ppid, kids)
    }
    kids.push(entry)
  }

  const candidateRoot = byPid.get(numericRoot)
  const parentMismatch = candidateRoot !== undefined
    && Number.isSafeInteger(expectedParentPid)
    && expectedParentPid > 0
    && candidateRoot.ppid > 0
    && candidateRoot.ppid !== expectedParentPid
  const spawnTimeMismatch = candidateRoot !== undefined
    && Number.isFinite(rootSpawnedAtMs)
    && rootSpawnedAtMs > 0
    && Number.isFinite(candidateRoot.createdAtMs)
    && candidateRoot.createdAtMs > rootSpawnedAtMs + 10_000
  const pidReused = parentMismatch || spawnTimeMismatch
  if (pidReused || candidateRoot === undefined) {
    return {
      rootAlive: false,
      ...(pidReused ? { pidReused: true } : {}),
      descendantCount: 0,
      childCount: 0,
      children: [],
      activeChildNames: [],
      totalCpuSec: 0,
    }
  }
  const root = candidateRoot
  let totalCpuSec = root.cpuSec
  const visited = new Set([numericRoot])
  const queue = [...(byParent.get(numericRoot) ?? [])]
  const descendants = []
  while (queue.length > 0) {
    const node = queue.shift()
    if (visited.has(node.pid)) continue
    visited.add(node.pid)
    descendants.push(node)
    totalCpuSec += node.cpuSec
    for (const next of byParent.get(node.pid) ?? []) {
      if (!visited.has(next.pid)) queue.push(next)
    }
  }

  const meaningful = descendants.filter((proc) => {
    const lower = proc.name.toLowerCase()
    if (lower === '' || ignoreNames.has(lower)) return false
    if (isPersistentIdleWrapper(proc)) return false
    return true
  })
  // 优先展示叶子或靠后的业务执行命令名（例如 python.exe、ssh.exe）
  const activeChildNames = [...new Set(meaningful.map(p => p.name))].slice(0, 6)
  return {
    rootAlive: true,
    rootPpid: root.ppid,
    rootName: root.name,
    ...(Number.isFinite(root.createdAtMs) ? { rootCreatedAtMs: root.createdAtMs } : {}),
    descendantCount: descendants.length,
    childCount: meaningful.length,
    children: meaningful,
    activeChildNames,
    totalCpuSec: Number(totalCpuSec.toFixed(4)),
  }
}

/**
 * 纯函数：结合前后两次采样，判断属于“正常等待”还是“疑似真正卡死”。
 */
export function evaluateLivenessVerdict(curr, prev, { minCpuDeltaSec = 0.02 } = {}) {
  const sampledAt = Number.isFinite(curr?.sampledAt) ? curr.sampledAt : Date.now()
  const crossSamplePidReuse = Boolean(
    curr?.pidReused === true
    || (Number.isSafeInteger(prev?.rootPpid) && prev.rootPpid > 0 && Number.isSafeInteger(curr?.rootPpid) && curr.rootPpid > 0 && prev.rootPpid !== curr.rootPpid)
    || (typeof prev?.rootName === 'string' && prev.rootName !== '' && typeof curr?.rootName === 'string' && curr.rootName !== '' && prev.rootName.toLowerCase() !== curr.rootName.toLowerCase())
    || (Number.isFinite(prev?.rootCreatedAtMs) && Number.isFinite(curr?.rootCreatedAtMs) && Math.abs(curr.rootCreatedAtMs - prev.rootCreatedAtMs) > 5_000)
    || (Number.isFinite(prev?.sampledAt) && prev?.rootAlive === true && Number.isFinite(curr?.rootCreatedAtMs) && curr.rootCreatedAtMs > prev.sampledAt + 2_000)
  )
  const rootAlive = !crossSamplePidReuse && curr?.rootAlive !== false
  const childCount = rootAlive && Number.isSafeInteger(curr?.childCount) ? curr.childCount : 0
  const activeChildNames = rootAlive && Array.isArray(curr?.activeChildNames) ? curr.activeChildNames : []
  const totalCpuSec = rootAlive && Number.isFinite(curr?.totalCpuSec) ? curr.totalCpuSec : 0
  const prevCpuSec = Number.isFinite(prev?.totalCpuSec) ? prev.totalCpuSec : undefined
  const cpuDeltaSec = rootAlive && prevCpuSec !== undefined ? Number(Math.max(0, totalCpuSec - prevCpuSec).toFixed(4)) : 0

  const currBytes = Number.isFinite(curr?.transcriptBytes) ? curr.transcriptBytes : undefined
  const prevBytes = Number.isFinite(prev?.transcriptBytes) ? prev.transcriptBytes : undefined
  const currMtime = Number.isFinite(curr?.transcriptMtimeMs) ? curr.transcriptMtimeMs : undefined
  const prevMtime = Number.isFinite(prev?.transcriptMtimeMs) ? prev.transcriptMtimeMs : undefined

  const transcriptBytesDelta = (currBytes !== undefined && prevBytes !== undefined) ? Math.max(0, currBytes - prevBytes) : 0
  const transcriptMtimeDelta = (currMtime !== undefined && prevMtime !== undefined) ? Math.max(0, currMtime - prevMtime) : 0
  const transcriptAdvanced = transcriptBytesDelta > 0 || transcriptMtimeDelta > 0

  const verdict = (rootAlive && (childCount > 0 || cpuDeltaSec >= minCpuDeltaSec)) || transcriptAdvanced
    ? 'normal_wait'
    : 'stalled_suspect'

  return {
    sampledAt,
    rootAlive,
    ...(crossSamplePidReuse ? { pidReused: true } : {}),
    ...(rootAlive && Number.isSafeInteger(curr?.rootPpid) ? { rootPpid: curr.rootPpid } : {}),
    ...(rootAlive && typeof curr?.rootName === 'string' && curr.rootName !== '' ? { rootName: curr.rootName } : {}),
    ...(rootAlive && Number.isFinite(curr?.rootCreatedAtMs) ? { rootCreatedAtMs: curr.rootCreatedAtMs } : {}),
    childCount,
    activeChildNames,
    totalCpuSec,
    cpuDeltaSec,
    transcriptBytes: currBytes,
    transcriptMtimeMs: currMtime,
    transcriptBytesDelta,
    transcriptMtimeDelta,
    transcriptAdvanced,
    verdict,
  }
}

async function snapshotProcessesWindows(timeoutMs) {
  // 通过无头 powershell 读取 Win32_Process 快照（windowsHide: true 保证零黑窗；附带 CommandLine 供 M-2 过滤常驻 MCP/桥接包装进程）
  const script = '$p=Get-CimInstance Win32_Process | ForEach-Object {[pscustomobject]@{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;name=[string]$_.Name;cmd=[string]$_.CommandLine;cpuSec=[math]::Round(([double]$_.KernelModeTime+[double]$_.UserModeTime)/1e7,4);createdAtMs=$(if($_.CreationDate){[long]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{$null})}}; $p | ConvertTo-Json -Compress'
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
  )
  const raw = String(stdout ?? '').trim()
  if (!raw) return []
  const parsed = JSON.parse(raw)
  return Array.isArray(parsed) ? parsed : [parsed]
}

async function snapshotProcessesPosix(timeoutMs) {
  const nowMs = Date.now()
  const { stdout } = await execFileAsync(
    'ps',
    ['-eo', 'pid=,ppid=,etimes=,cputime=,comm=,args='],
    { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
  )
  const out = []
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/u.exec(line)
    if (!m) continue
    const etimes = Number(m[3])
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      ...(Number.isFinite(etimes) && etimes >= 0 ? { createdAtMs: nowMs - etimes * 1000 } : {}),
      cpuSec: parsePosixCpuSeconds(m[4]),
      name: m[5].trim(),
      cmd: (m[6] ?? '').trim(),
    })
  }
  return out
}

/**
 * 对本地代理 CLI worker 执行一次非阻塞、无头存活与进度探测。
 * 探测命令失败时返回 verdict='unknown'，绝不因 WMI/ps 瞬态抖动误杀正常任务。
 */
export async function probeWorkerLiveness({
  rootPid,
  expectedParentPid,
  rootSpawnedAtMs,
  transcriptPath,
  prevSample,
  timeoutMs = 3_000,
  platform = process.platform,
  snapshotProcesses,
} = {}) {
  const sampledAt = Date.now()
  let transcriptBytes
  let transcriptMtimeMs
  if (typeof transcriptPath === 'string' && transcriptPath) {
    try {
      const st = await stat(transcriptPath)
      transcriptBytes = st.size
      transcriptMtimeMs = st.mtimeMs
    } catch {}
  }

  let processes = null
  try {
    if (typeof snapshotProcesses === 'function') {
      processes = await snapshotProcesses()
    } else if (Number.isSafeInteger(Number(rootPid)) && Number(rootPid) > 0) {
      processes = platform === 'win32'
        ? await snapshotProcessesWindows(timeoutMs)
        : await snapshotProcessesPosix(timeoutMs)
    }
  } catch {
    return {
      sampledAt,
      rootAlive: true,
      childCount: 0,
      activeChildNames: [],
      totalCpuSec: prevSample?.totalCpuSec ?? 0,
      cpuDeltaSec: 0,
      transcriptBytes,
      transcriptMtimeMs,
      transcriptBytesDelta: 0,
      transcriptMtimeDelta: 0,
      transcriptAdvanced: false,
      probeError: true,
      verdict: 'unknown',
    }
  }

  if (processes === null) {
    // 无 rootPid 时仅按 transcript 推进判定，若无 transcript 则标 unknown 不误杀
    if (transcriptBytes === undefined && transcriptMtimeMs === undefined) {
      return {
        sampledAt,
        rootAlive: true,
        childCount: 0,
        activeChildNames: [],
        totalCpuSec: 0,
        cpuDeltaSec: 0,
        transcriptAdvanced: false,
        verdict: 'unknown',
      }
    }
    return evaluateLivenessVerdict(
      { sampledAt, rootAlive: true, childCount: 0, activeChildNames: [], totalCpuSec: 0, transcriptBytes, transcriptMtimeMs },
      prevSample,
    )
  }

  const tree = classifyChildTree(processes, rootPid, { excludePids: new Set([process.pid]), expectedParentPid, rootSpawnedAtMs })
  return evaluateLivenessVerdict(
    { ...tree, sampledAt, transcriptBytes, transcriptMtimeMs },
    prevSample,
  )
}
