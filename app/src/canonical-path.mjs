import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Workspace and data paths are real files, even when their names end in .asar.
export const disk = process.getBuiltinModule('original-fs') ?? process.getBuiltinModule('node:fs')
const { existsSync, realpathSync } = disk

export const within = (inner, outer) => {
  const path = relative(resolve(outer), resolve(inner))
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

export const overlaps = (a, b) => within(a, b) || within(b, a)

// Resolve links and junctions even when the path ends in a directory that has yet to be made.
export function real(path) {
  const rest = []
  let at = resolve(path)
  while (!existsSync(at)) {
    const up = dirname(at)
    if (up === at) return resolve(path)
    rest.unshift(basename(at))
    at = up
  }
  return join(realpathSync.native(at), ...rest)
}

// The path Windows hands the packaged app can carry 8.3 short names or junctions: the
// same exe then reads as a different path, so the single-instance lock compares unlike
// strings and every absolute path the Host builds (profile includes, plugin roots) mixes
// short and long forms. Callers relaunch on the returned path; undefined means execPath
// is already canonical (or cannot be resolved).
export function canonicalExecPath(execPath, realpath = realpathSync.native) {
  try {
    const real = realpath(execPath)
    return real === execPath ? undefined : real
  } catch {
    return undefined
  }
}
