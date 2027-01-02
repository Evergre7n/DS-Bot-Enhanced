// 启动期安全孤儿 .tmp 文件清扫器：
// 仅在非只读单实例宿主启动后扫描白名单顶层目录（home 与 home/learning），
// 严格匹配已知原子写临时文件名格式，且必须同时满足“普通文件 + 超过最小滞留时长 + 若带 PID 则原进程已退出”。
import { lstat, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_MIN_AGE_MS = 10 * 60_000
const DEFAULT_MAX_DELETE = 200

const ORPHAN_TMP_PATTERNS = [
  /^(?:state\.json|inflight\.json)\.(?:(\d+)\.)?[0-9a-f-]{8,}\.tmp$/i,
  /^task-board-v1\.json(?:\.delta)?\.(?:(\d+)\.)?[0-9a-f-]{8,}\.tmp$/i,
]

export function defaultIsPidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

export function matchOrphanTempName(name) {
  if (typeof name !== 'string' || !name.endsWith('.tmp')) return null
  for (const re of ORPHAN_TMP_PATTERNS) {
    const m = re.exec(name)
    if (m) return { pid: m[1] ? Number(m[1]) : undefined }
  }
  return null
}

/**
 * 安全清扫 home 及 home/learning 顶层中已失主的原子写孤儿 .tmp 文件。
 * 绝不递归、绝不触碰符号链接/子目录/正式数据文件/活跃进程或新鲜临时文件。
 */
export async function sweepOrphanTempFiles(
  home,
  { now = Date.now(), minAgeMs = DEFAULT_MIN_AGE_MS, maxDelete = DEFAULT_MAX_DELETE, isPidDead = defaultIsPidDead } = {},
) {
  const stats = { scanned: 0, removed: 0, bytesReclaimed: 0, skippedLive: 0, skippedFresh: 0 }
  if (typeof home !== 'string' || home.trim() === '') return stats
  const dirs = [home, join(home, 'learning')]
  for (const dir of dirs) {
    if (stats.removed >= maxDelete) break
    let names
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (stats.removed >= maxDelete) break
      const matched = matchOrphanTempName(name)
      if (!matched) continue
      stats.scanned += 1
      if (matched.pid !== undefined && !isPidDead(matched.pid)) {
        stats.skippedLive += 1
        continue
      }
      const full = join(dir, name)
      let st
      try {
        st = await lstat(full)
      } catch {
        continue
      }
      if (!st.isFile() || st.isSymbolicLink()) continue
      if (now - st.mtimeMs < minAgeMs) {
        stats.skippedFresh += 1
        continue
      }
      try {
        await unlink(full)
        stats.removed += 1
        stats.bytesReclaimed += st.size
      } catch {
        // 并发释放或文件被占用时静默跳过，绝不阻断宿主运行。
      }
    }
  }
  return stats
}
