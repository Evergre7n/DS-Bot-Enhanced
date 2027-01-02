// Minimal non-sensitive Windows system variables required by Node/Electron
// networking (WinSock / mswsock.dll / DNS / crypto) and runtime temp/shell
// helpers when an ACP/MCP client launches mcp-stdio.js with a replacement
// environment instead of inheriting the parent process environment (upstream #4931/#4963).
// Deliberately omits PATH, user-profile paths, proxies, and host secrets.
export const WINDOWS_STDIO_BASE_ENV_KEYS = Object.freeze([
  'SystemRoot',
  'WINDIR',
  'SystemDrive',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
])

function readCaseInsensitiveNonEmpty(env, canonicalName) {
  if (env === undefined || env === null || typeof env !== 'object') return undefined
  if (Object.hasOwn(env, canonicalName)) {
    const exact = env[canonicalName]
    if (typeof exact === 'string' && exact.trim() !== '') return exact
  }
  const target = canonicalName.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && typeof value === 'string' && value.trim() !== '') {
      return value
    }
  }
  return undefined
}

export function windowsStdioBaseEnv(options = {}) {
  const { platform = process.platform, env = process.env } = options ?? {}
  if (platform !== 'win32') return []
  const entries = []
  for (const name of WINDOWS_STDIO_BASE_ENV_KEYS) {
    const value = readCaseInsensitiveNonEmpty(env, name)
    if (value !== undefined) entries.push({ name, value })
  }
  return entries
}
