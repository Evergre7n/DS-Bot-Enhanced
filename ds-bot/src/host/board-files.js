// 看板记录交付时的文件标识和元数据。按需核验，既不读取文件内容，也不替用户启动程序。
import { stat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'

const inside = (dir, path) => {
  const rel = relative(dir, path)
  return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
const sameScope = (rt, { botId, roomId }, id) => {
  if (!id || !rt.botOf(botId) || rt.selfOf(id) !== botId) return false
  const group = rt.groupOwners?.get(id)?.roomId ?? rt.taskOwners?.get(id)?.roomId ?? rt.pastOwners?.get(id)?.roomId
  if (group && group !== roomId) return false
  return !roomId || rt.roomOf(roomId)?.members.includes(botId)
}
export async function boardFile(rt, who, session, input) {
  if (!sameScope(rt, who, session?.id)) return
  const base = rt.sessionFolder?.(session) ?? session.header?.cwd ?? rt.workDirOf?.(who)
  if (!base || !isAbsolute(base) || !input || input.includes('\0') || /[\r\n]/u.test(input) || /^[\\/]{2}/u.test(input)) return
  if (input.replace(/^[A-Za-z]:[\\/]/u, '').includes(':')) return
  try {
    const target = resolve(base, input)
    if (!inside(base, target)) return
    const [root, path] = await Promise.all([realpath(base), realpath(target)])
    if (!inside(root, path) || (rt.allowedBoardFile && !await rt.allowedBoardFile(path, who.botId, root))) return
    const info = await stat(path, { bigint:true })
    if (!info.isFile() || !sameScope(rt, who, session.id)) return
    const location = createHash('sha256').update(path).digest('hex')
    const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('.')
    return { path, meta: { location, stamp, bytes:Number(info.size), mtimeMs:Number(info.mtimeMs) } }
  } catch { return }
}

export async function checkEvidenceFile(rt, card, delivery, ref) {
  const missing = { available:false }
  const index = delivery.evidence.indexOf('file:' + ref)
  const old = delivery.files?.find(file => file.index === index)
  if (!old) return missing
  const id = delivery.sessionId
  const current = rt.ctx.get?.('agents')?.get?.(id)?.session
  const result = await boardFile(rt, card, current ?? { id }, ref)
  if (!result || result.meta.location !== old.location) return missing
  return {
    available:true, kind:'file', path:result.path, bytes:result.meta.bytes, mtimeMs:result.meta.mtimeMs,
    changed:result.meta.stamp !== old.stamp, original:{ bytes:old.bytes, mtimeMs:old.mtimeMs },
  }
}
