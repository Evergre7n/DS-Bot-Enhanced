// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Finding agent CLIs and the environment they run in: PATH plus the user's
// login-shell PATH plus the usual install folders, and an environment that
// keeps their own sign-in but leaks nothing of ours.
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, win32 } from 'node:path'

// The CLI signs in by itself; an API key or another agent's backend variable in
// our environment would shadow that or leak, so neither reaches the child.
const DROP_EXACT = new Set([
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'CUSTOM_GW_API_KEY', 'ELECTRON_RUN_AS_NODE',
])
const DROP_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_', 'SPARK_', 'TOKENRHYTHM_']

function isFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

export function cleanEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase()
    // Git's injected config is one group; dropping only KEY leaves COUNT/VALUE malformed.
    if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/.test(upper)
        || /^DSBOT_.*_(?:API_KEY|SECRET|TOKEN)$/.test(upper)
        || DROP_EXACT.has(upper)
        || DROP_PREFIX.some(prefix => upper.startsWith(prefix))) continue
    env[key] = value
  }
  // A CLI found outside our sparse PATH (a script with `#!/usr/bin/env node`)
  // needs the same folders to find its interpreter. Windows spells it `Path`.
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = searchDirs().join(delimiter)
  return { ...env, ...(process.platform === 'win32' ? { DSBOT_HEADLESS_SUBPROCESS: '1' } : {}), ...extra }
}

export function agentEnv(executable, env, { platform = process.platform, find = name => findExecutable(name, { platform, env }) } = {}) {
  if (platform !== 'win32' || !/^pi-acp(?:\.(?:cmd|bat|exe))?$/iu.test(win32.basename(executable)) || Object.keys(env).some(key => key.toUpperCase() === 'PI_ACP_PI_COMMAND')) return env
  const pi = find('pi')
  return pi === undefined ? env : { ...env, PI_ACP_PI_COMMAND: pi }
}

// A command's output, or undefined. Never synchronous: this runs inside the DSH
// host, and a blocking child process there freezes every Session.
const outputOf = (file, args) => new Promise((resolve) => {
  try {
    execFile(file, args, { encoding: 'utf8', timeout: 5_000, env: cleanEnv(), windowsHide: true }, (error, stdout) => resolve(error === null ? stdout : undefined))
  } catch { resolve(undefined) }
})

// macOS/Linux apps launched from a dock icon inherit a sparse PATH; the login
// shell knows where the user actually installed things, and so does npm's global
// prefix. Both are looked up in the background and kept for a minute.
let found = { at: 0, dirs: [] }
let looking
export function refreshSearchDirs() {
  if (Date.now() - found.at < 60_000) return Promise.resolve()
  const windows = process.platform === 'win32'
  looking ??= Promise.all([
    windows ? undefined : outputOf(process.env.SHELL ?? '/bin/sh', ['-l', '-c', 'printf %s "$PATH"']),
    // `npm bin -g` is gone since npm 9; the prefix holds the bin folder. Node starts
    // no `.cmd` without a shell, and npm's Windows prefix is fixed, so it is not asked.
    windows ? undefined : outputOf('npm', ['prefix', '-g']),
  ]).then(([loginPath, prefix]) => {
    const npmBin = windows ? (process.env.APPDATA ? join(process.env.APPDATA, 'npm') : undefined)
      : prefix?.trim() ? join(prefix.trim(), 'bin') : undefined
    found = { at: Date.now(), dirs: [...(loginPath ?? '').split(delimiter).filter(Boolean), ...(npmBin ? [npmBin] : [])] }
  }).finally(() => { looking = undefined })
  return looking
}

// Every folder a CLI may hide in, in lookup order.
function searchDirs() {
  const home = homedir()
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const extra of [
    ...found.dirs,
    join(home, '.local', 'bin'),
    join(home, '.grok', 'bin'),
    join(home, '.local', 'share', 'devin', 'cli', '_versions', 'current', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.npm-global', 'bin'),
    process.platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
    process.platform === 'win32' ? join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm') : '',
    process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'cursor-agent') : '',
    process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'agy', 'bin') : '',
    process.platform === 'win32' ? join(home, 'scoop', 'shims') : '',
    join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]) {
    if (extra !== '' && !dirs.includes(extra) && existsSync(extra)) dirs.push(extra)
  }
  return dirs
}

// The executable's full path, or undefined when the CLI is not installed. Only
// file checks: the folders from refreshSearchDirs() join once it has run.
export function findExecutable(name, { platform = process.platform, env = process.env, isFile: fileExists = isFile } = {}) {
  const windows = platform === 'win32'
  const pathJoin = windows ? win32.join : join
  const allowedExt = ['.cmd', '.exe', '.bat', '.com']
  const hasExtension = allowedExt.includes(win32.extname(name).toLowerCase())
  if (name.includes('/') || name.includes('\\')) {
    if (windows && !hasExtension) return undefined
    const path = name.startsWith('~') ? join(homedir(), name.slice(1)) : name
    return fileExists(path) ? path : undefined
  }
  const pathExt = env.PATHEXT === undefined ? allowedExt : env.PATHEXT.split(';').map(ext => ext.toLowerCase()).filter(ext => allowedExt.includes(ext))
  const extensions = windows && !hasExtension ? pathExt : ['']
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const dirs = windows ? [...(env[pathKey] ?? '').split(';').filter(Boolean), ...(platform === process.platform ? searchDirs() : [])] : searchDirs()
  for (const dir of dirs) {
    if (windows && !win32.isAbsolute(dir)) continue
    for (const ext of extensions) {
      const path = pathJoin(dir, `${name}${ext}`)
      if (fileExists(path)) return path
    }
  }
  return undefined
}

// 只选择系统应用目录中的官方包，目录不可读或卸载后沿用原有命令查找。
const systemPrograms = process.env.ProgramW6432 || process.env.ProgramFiles
const storeRoot = systemPrograms && win32.isAbsolute(systemPrograms) && !systemPrograms.startsWith('\\\\')
  ? win32.join(systemPrograms, 'WindowsApps') : undefined
const storePackage = /^OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(x64|arm64)__2p2nqsd0c76g0$/i

export function isStoreCodex(path, root = storeRoot, arch = process.arch) {
  if (!root || typeof path !== 'string') return false
  const [pkg, app, resources, exe, ...rest] = win32.relative(root, path).toLowerCase().split('\\')
  return !rest.length && storePackage.exec(pkg)?.[1] === arch &&
    app === 'app' && resources === 'resources' && exe === 'codex.exe'
}

const platformCodex = (() => {
  if (process.platform !== 'win32' || !storeRoot) return undefined
  try {
    return readdirSync(storeRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && storePackage.test(entry.name))
      .map(entry => win32.join(storeRoot, entry.name, 'app', 'resources', 'codex.exe'))
      .filter(path => isStoreCodex(path))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .find(isFile)
  } catch { return undefined }
})()

export function findEngineExecutable(spec, find = findExecutable) {
  for (const command of spec.commands ?? [spec.command]) {
    const path = find(command)
    // 只替换内置 Codex CLI 的默认 npm 入口。版本探测、模型清单和实际会话使用同一可执行文件。
    if (platformCodex && spec.id === 'codex-cli' && spec.kind === 'codex' && command === 'codex' &&
        path && process.env.APPDATA && win32.normalize(path).toLowerCase() === win32.join(process.env.APPDATA, 'npm', 'codex.cmd').toLowerCase()) {
      const bundled = find(platformCodex)
      if (bundled !== undefined) return bundled
    }
    if (path !== undefined) return path
  }
  return undefined
}

// npm's shims name their runner in _prog: "%dp0%\node.exe" when one lies beside them, else "node".
const SHIM_PROGRAM = /SET "_prog=(?:%dp0%\\)?([^"\\]+?)(?:\.exe)?"/iu
const CMD_SAFE = /^[\w\-.:/\\=@+,~ ]*$/u

// What a Windows shim starts: the quoted paths on its last line that passes the
// arguments on (%*), with the shim's folder (npm "%dp0%", pnpm "%~dp0") filled in.
function shimLaunch(shim, dir, { exists, find }) {
  const line = shim.split(/\r?\n/u).filter(text => text.includes('%*')).at(-1) ?? ''
  const paths = [...line.matchAll(/"([^"]+)"/gu)].map(match => match[1])
  if (paths.length === 0) return undefined
  const expand = path => win32.resolve(dir, path.replace(/^%~?dp0%?\\?/iu, ''))
  const target = expand(paths.at(-1))
  // 包装脚本自行设置变量时，保留它的环境和转发逻辑。
  if (/%[^%]+%/u.test(target)) return undefined
  if (paths.length === 1 && /\.exe$/iu.test(target)) return { file: target }
  const named = paths.length > 1 && paths[0] !== '%_prog%' ? expand(paths[0]) : undefined
  const program = SHIM_PROGRAM.exec(shim)?.[1] ?? 'node'
  const runner = named !== undefined && exists(named) ? named : exists(win32.join(dir, `${program}.exe`)) ? win32.join(dir, `${program}.exe`) : find(program)
  return runner !== undefined && /\.exe$/iu.test(runner) ? { file: runner, script: target } : undefined
}

// The program and arguments that start `executable`. Node starts no `.cmd` or
// `.bat` without a shell (spawn EINVAL), and a shell would mangle a system prompt
// with quotes or line breaks. The shims that npm and pnpm install for a CLI only
// start a script with Node or a program beside them, so that runs directly.
export function launchOf(executable, args, { platform = process.platform, readFile = readFileSync, exists = existsSync, find = findExecutable, readdir = readdirSync } = {}) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(executable)) return { file: executable, args }
  let shim = ''
  try { shim = readFile(executable, 'utf8') } catch { /* started through cmd.exe below */ }
  // Cursor's official Windows dispatcher selects the newest date-stamped
  // distribution. Spawn its Node directly so close() owns the ACP process.
  if (['cursor-agent.cmd', 'agent.cmd'].includes(win32.basename(executable).toLowerCase()) &&
      /^\s*%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe\s+-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%SCRIPT_DIR%\\cursor-agent\.ps1"\s+%\*\s*$/imu.test(shim)) {
    const dir = win32.dirname(executable)
    let root = dir
    if (!exists(win32.join(root, 'node.exe'))) {
      const versions = win32.join(dir, 'versions')
      const releases = readdir(versions, { withFileTypes: true }).filter(entry => entry.isDirectory())
        .map(entry => ({ name: entry.name, date: /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-\d{2}-\d{2}-\d{2})?-[a-f\d]+$/iu.exec(entry.name) }))
        .filter(entry => entry.date !== null)
      const stamp = entry => Number(entry.date[1]) * 10000 + Number(entry.date[2]) * 100 + Number(entry.date[3])
      const newest = releases.sort((a, b) => stamp(b) - stamp(a))[0]
      if (!newest) throw new Error('Cursor CLI has no installed Windows release')
      root = win32.join(versions, newest.name)
    }
    const file = win32.join(root, 'node.exe')
    const script = win32.join(root, 'index.js')
    if (!exists(file) || !exists(script)) throw new Error('Cursor CLI installation is incomplete')
    return { file, args: [script, ...args] }
  }
  const shimmed = shimLaunch(shim, win32.dirname(executable), { exists, find })
  if (shimmed !== undefined) return { file: shimmed.file, args: shimmed.script === undefined ? args : [shimmed.script, ...args] }
  // Another kind of batch file goes through cmd.exe, which only passes plain arguments intact.
  if (![executable, ...args].every(arg => CMD_SAFE.test(arg))) {
    throw new Error(`${win32.basename(executable)} is a batch file that DS Bot cannot start with these arguments. Point the agent at its .exe or Node script instead.`)
  }
  const line = [executable, ...args].map(arg => (arg === '' || arg.includes(' ') ? `"${arg}"` : arg)).join(' ')
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } }
}

export function terminateChild(child) {
  if (child === undefined) return
  if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    try { child.stdin?.end?.() } catch {}
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
      killer.unref?.()
    } catch {}
    setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL') } catch {} }, 1_500).unref?.()
    return
  }
  try { child.kill('SIGTERM') } catch {}
  setTimeout(() => {
    if (child.exitCode !== null) return
    try { child.kill('SIGKILL') } catch {}
  }, 5_000).unref?.()
}

function backgroundAgent(executable, args, options) {
  const launch = launchOf(executable, args)
  const { directSpawn, ...restOptions } = options ?? {}
  const defaults = {
    ...restOptions,
    ...launch.options,
    env: agentEnv(executable, restOptions.env ?? process.env),
    windowsHide: true,
  }
  if (directSpawn === true) return { file: launch.file, args: launch.args, options: defaults }
  return globalThis[Symbol.for('ds-bot.background-child')]?.opaque(launch.file, launch.args, defaults)
    ?? { file: launch.file, args: launch.args, options: defaults }
}

// spawn() for an agent CLI, also when Windows found it as a `.cmd` shim.
export function spawnAgent(executable, args, options) {
  const launch = backgroundAgent(executable, args, options)
  return spawn(launch.file, launch.args, launch.options)
}

function execBackgroundAgent(executable, args, options, result) {
  const launch = backgroundAgent(executable, args, options)
  return execFile(launch.file, launch.args, launch.options, result)
}

// One `--version` call, bounded; the version line is for display only.
export function probeVersion(executable, args, env) {
  return new Promise((resolve) => {
    try {
      execBackgroundAgent(executable, args, { encoding: 'utf8', timeout: 10_000, env }, (error, stdout, stderr) => {
        const text = `${stdout ?? ''}${stderr ?? ''}`.split('\n').map(line => line.trim()).find(Boolean)
        resolve({ ok: error === null, version: text })
      })
    } catch { resolve({ ok: false, version: undefined }) }
  })
}

function parseJsonSignIn(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (trimmed === '') return null
  const candidate = trimmed.startsWith('{') ? trimmed : trimmed.match(/\{[\s\S]*\}$/u)?.[0]
  if (!candidate) return null
  try {
    const parsed = JSON.parse(candidate)
    if (parsed === null || typeof parsed !== 'object') return null
    for (const key of ['loggedIn', 'logged_in', 'authenticated', 'signedIn', 'signed_in']) {
      if (typeof parsed[key] === 'boolean') return parsed[key]
    }
  } catch {}
  return null
}

function classifySignIn(error, stdout, stderr, check) {
  const fromJson = parseJsonSignIn(stdout)
  if (fromJson !== null) return fromJson
  const text = `${stdout ?? ''}${stderr ?? ''}`
  if (/not (?:logged|signed) in|not authenticated|unauthenticated|no (?:active )?(?:account|credentials|token)|please (?:log ?in|sign ?in|authenticate)/iu.test(text)) {
    return false
  }
  if (/(?:logged|signed) in/iu.test(text) || /^authenticated(?:\s|$|[:.,])/imu.test(text)) {
    return true
  }
  if (check.nonEmpty === true && error === null && String(stdout ?? '').trim() !== '') return true
  return null
}

const SIGN_IN_TIMEOUT_MS = 3_000
const structuredSignInProbes = new Map()

function probeMacKeychain({ service, account }, spawnKeychain) {
  return new Promise((resolve) => {
    try {
      // Without -g or -w this looks up metadata only. A miss proves nothing:
      // the CLI may be using a fallback credential store.
      const child = spawnKeychain('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account], {
        env: cleanEnv(), stdio: 'ignore', windowsHide: true, signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS), killSignal: 'SIGKILL',
      })
      child.once('error', () => resolve(null))
      child.once('close', (code) => resolve(code === 0 ? true : null))
    } catch { resolve(null) }
  })
}

// The per-user data folder as CodeBuddy resolves it from the home directory
// (it ignores XDG_DATA_HOME and LOCALAPPDATA).
const APP_DATA = { darwin: ['Library', 'Application Support'], win32: ['AppData', 'Local'] }

function hasJsonPaths(file, paths) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return paths.every((path) => Boolean(path.reduce((value, key) => value?.[key], data)))
  } catch {
    return false
  }
}

function probeAppDataFile({ path, loggedOut, has = [] }, home, platform) {
  const file = join(home, ...(APP_DATA[platform] ?? ['.local', 'share']), ...path)
  if (!isFile(file) || (loggedOut !== undefined && isFile(`${file}${loggedOut}`))) return null
  return has.length === 0 || hasJsonPaths(file, has) ? true : null
}

// true, false, or null when the check cannot tell. Only a CLI's status command
// can say false; a missing credential in one store proves nothing.
export function probeSignIn(executable, check, { home = homedir(), platform = process.platform, spawnKeychain = spawn } = {}) {
  if (check === undefined) return Promise.resolve(null)
  if (check.macKeychain !== undefined) {
    return platform === 'darwin' ? probeMacKeychain(check.macKeychain, spawnKeychain) : Promise.resolve(null)
  }
  if (check.file !== undefined) return Promise.resolve(isFile(join(home, ...check.file)) ? true : null)
  if (check.appDataFile !== undefined) return Promise.resolve(probeAppDataFile(check.appDataFile, home, platform))
  const structured = check.jsonField !== undefined
  const running = structured ? structuredSignInProbes.get(executable) : undefined
  if (running !== undefined) return running
  const probe = new Promise((resolve) => {
    try {
      const timeout = check.jsonField === undefined ? SIGN_IN_TIMEOUT_MS : 8_000
      execBackgroundAgent(executable, check.args, { encoding: 'utf8', timeout, env: cleanEnv() }, (error, stdout, stderr) => {
        let result
        if (check.jsonField !== undefined) {
          // Claude status reports signed-out JSON with exit 1. A timed-out or
          // malformed probe leaves the state unknown.
          if (error !== null && (error.code !== 1 || error.killed || error.signal)) result = null
          else {
            try {
              const value = JSON.parse(stdout ?? '')?.[check.jsonField]
              result = typeof value === 'boolean' && value === (error === null) ? value : null
            } catch { result = null }
          }
        } else {
          result = classifySignIn(error, stdout, stderr, check)
        }
        if (result !== null || check.fallback === undefined) {
          resolve(result)
          return
        }
        void probeSignIn(executable, check.fallback, { home, platform, spawnKeychain }).then(resolve, () => resolve(null))
      })
    } catch { resolve(null) }
  })
  if (structured) {
    structuredSignInProbes.set(executable, probe)
    void probe.finally(() => structuredSignInProbes.delete(executable))
  }
  return probe
}
