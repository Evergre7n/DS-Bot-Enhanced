// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const IDS = ['common-1', 'common-2', 'common-3', 'profile-1', 'overlay-omb-1']
const fold = value => process.platform === 'win32' ? value.toLowerCase() : value
const absolute = value => typeof value === 'string' && value.length > 0 && !value.includes('\0') && path.isAbsolute(value)
const real = value => fold(fs.realpathSync.native(path.resolve(value)))
const inside = (root, value) => {
  const rel = path.relative(root, value)
  return rel === '' || rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// 只绑定宿主已经创建的专属 OpenCode 上下文；不为未知目录建立许可。
export function bindOpenCodeOpening({ hostSessionId, contextKey, nativeSessionId, cwd,
  scopePath = process.env.DSBOT_POLICY_GATE_CONFIG || '',
  manifestPath = process.env.DSBOT_GATE_MANIFEST || path.join(path.dirname(path.dirname(scopePath)), 'constitution', 'opencode.json'),
  currentProjectScope }) {
  try {
    if (![hostSessionId, contextKey, nativeSessionId].every(value => typeof value === 'string' && value.length > 0)
        || !absolute(cwd) || !absolute(manifestPath) || !absolute(scopePath)) return undefined
    const directory = real(cwd)
    if (!fs.statSync(directory).isDirectory()) return undefined
    const project = currentProjectScope?.()
    if (currentProjectScope && (project?.kind !== 'bound' || project.hostSessionId !== hostSessionId || project.contextKey !== contextKey || project.dir !== directory)) return undefined
    const scopeBytes = fs.readFileSync(scopePath), manifestBytes = fs.readFileSync(manifestPath)
    const scope = JSON.parse(scopeBytes), manifest = JSON.parse(manifestBytes)
    const roots = [scope.repositoryRoot, ...(Array.isArray(scope.boundWorkspaceRoots) ? scope.boundWorkspaceRoots : [])]
      .filter(absolute).flatMap(value => { try { const root = real(value); return fs.statSync(root).isDirectory() ? [root] : [] } catch { return [] } })
    if (!(project?.kind === 'bound' || roots.some(root => inside(root, directory))) || manifest.version !== 1
        || !Array.isArray(manifest.files) || manifest.files.length !== IDS.length) return undefined
    const files = manifest.files.map(file => {
      if (!IDS.includes(file.id) || !absolute(file.path)) throw new Error('Unknown required file')
      const named = fold(path.resolve(file.path)), target = real(file.path)
      if (!fs.statSync(target).isFile()) throw new Error('Required source is not a file')
      return Object.freeze({ id: file.id, named, target })
    })
    if (new Set(files.map(file => file.id)).size !== IDS.length || new Set(files.map(file => file.named)).size !== IDS.length) return undefined
    return Object.freeze({ hostSessionId, contextKey, nativeSessionId, directory, manifestPath, scopePath,
      manifestSHA256: digest(manifestBytes), scopeSHA256: digest(scopeBytes), files: Object.freeze(files), ...(currentProjectScope ? {currentProjectScope} : {}) })
  } catch { return undefined }
}

// OpenCode 1.18 的 external_directory 询问使用父目录通配符。这里只答复当前
// read 对应的那一个 once；永不记录目录规则，也不代替门闩的完整读取回执。
export function openCodeOpeningOnce({ owner, session, request, options }) {
  try {
    const policy = session?.openCodeOpening
    if (!policy || !owner?.openCodeIsolated || session.dead || !owner.peer || !owner.child || owner.child.exitCode !== null
        || owner.openCodeContext !== policy.contextKey || real(owner.openCodeWorkspace) !== policy.directory
        || session.dshSessionId !== policy.contextKey || session.acpSessionId !== policy.nativeSessionId
        || request?.sessionId !== policy.nativeSessionId || owner.sessions.get(policy.contextKey) !== session) return undefined
    if (digest(fs.readFileSync(policy.manifestPath)) !== policy.manifestSHA256
        || digest(fs.readFileSync(policy.scopePath)) !== policy.scopeSHA256 || real(policy.directory) !== policy.directory) return undefined
    if (policy.currentProjectScope) {
      const scope = policy.currentProjectScope()
      if (scope?.kind !== 'bound' || scope.hostSessionId !== policy.hostSessionId || scope.contextKey !== policy.contextKey || scope.dir !== policy.directory) return undefined
    }
    const call = request.toolCall, id = call?.toolCallId, known = session.toolCalls.get(id)
    const raw = call?.rawInput, input = known?.rawInput
    if (typeof id !== 'string' || !id || known?.kind !== 'read' || known.status !== 'in_progress'
        || call.kind !== 'other' || call.status !== 'pending' || !raw || typeof raw !== 'object' || Array.isArray(raw)
        || Object.keys(raw).sort().join(',') !== 'filepath,parentDir' || !input || !absolute(input.filePath)
        || !absolute(raw.filepath) || !absolute(raw.parentDir)) return undefined
    const requested = fold(path.resolve(raw.filepath))
    if (requested !== fold(path.resolve(input.filePath)) || fold(path.dirname(requested)) !== fold(path.resolve(raw.parentDir))) return undefined
    const file = policy.files.find(file => file.named === requested)
    if (!file || real(raw.filepath) !== file.target || !fs.statSync(file.target).isFile()) return undefined
    const once = options.find(option => option.kind === 'allow_once' && typeof option.optionId === 'string')
    return once?.optionId
  } catch { return undefined }
}
