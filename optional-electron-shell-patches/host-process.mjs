// Local runtime patch (not part of upstream Fei-Craft/DS-Bot plugin; see MODIFICATIONS.md).
// Optional graceful drain module from optional-dsh-runtime-patches; falls back cleanly on vanilla DSH.
let shutdownDrainMod
try {
  shutdownDrainMod = await import('@deepseek-ai/dsh/lib/shutdown-drain.js')
} catch {
  shutdownDrainMod = null
}
const shutdownBudgets = shutdownDrainMod?.shutdownBudgets ?? (() => ({ totalMs: 12_000 }))
const emergencyFreeze = shutdownDrainMod?.emergencyFreeze ?? (() => false)
// Runs the Host in plain Node on Linux, Electron's Node mode elsewhere, and owns its lifetime.
// Follows DeepSeek Harness apps/desktop/src/host-process.ts (MIT); see NOTICE.
import childProcess, { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Preserve Node's native ChildProcess, stdio and IPC on cooperative workers.
const launchKey = Symbol.for('ds-bot.background-child')
const currentModule = fileURLToPath(import.meta.url)
const parentDirName = basename(dirname(dirname(currentModule))).toLowerCase()
const packaged = parentDirName === 'app.asar' || parentDirName === 'host-unpacked'

function installWindowsLaunchPolicy() {
  if (process.platform !== 'win32' || globalThis[launchKey]) return
  let interactive = false
  const hide = (options) => interactive ? options : { ...options, windowsHide: true }
  const originalSpawn = childProcess.ChildProcess.prototype.spawn
  childProcess.ChildProcess.prototype.spawn = function (options) {
    return originalSpawn.call(this, hide(options))
  }
  const validOptions = (options) => options == null || typeof options === 'object' && !Array.isArray(options)
  for (const name of ['spawnSync', 'execFileSync']) {
    const original = childProcess[name]
    childProcess[name] = function (file, args, options) {
      if (Array.isArray(args)) return original.call(this, file, args, validOptions(options) ? hide(options) : options)
      if (!validOptions(args)) return original.apply(this, arguments)
      return original.call(this, file, hide(args))
    }
  }
  const originalExecSync = childProcess.execSync
  childProcess.execSync = function (command, options) {
    return originalExecSync.call(this, command, validOptions(options) ? hide(options) : options)
  }
  syncBuiltinESMExports()

  globalThis[launchKey] = Object.freeze({
    interactive(action) {
      const previous = interactive
      interactive = true
      try { return action() } finally { interactive = previous }
    },
    opaque(file, args, options = {}) {
      if (!packaged) return { file, args, options: hide(options) }
      const helper = join(dirname(dirname(dirname(currentModule))), 'codex-headless.exe')
      if (!statSync(helper, { throwIfNoEntry: false })?.isFile()) {
        return { file, args, options: hide(options) }
      }
      if (options.shell || options.detached ||
          Array.isArray(options.stdio) && (options.stdio.length > 3 || options.stdio.includes('ipc'))) {
        throw Object.assign(new Error('This background command requires native ownership of its launch options.'), { code: 'DS_BOT_BACKGROUND_TRANSPORT' })
      }
      // The verified vendor shim sometimes requires verbatim cmd.exe arguments.
      // Run its unchanged argv on the helper's background desktop using our Node.
      if (options.windowsVerbatimArguments || !isAbsolute(file)) {
        const env = { ...options.env ?? process.env }
        const electronNode = env.ELECTRON_RUN_AS_NODE ?? ''
        if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
        else delete env.ELECTRON_RUN_AS_NODE
        return { file: helper, args: ['--stdio', process.execPath, '--expose-internals',
          currentModule, '--ds-bot-background-worker', electronNode, options.windowsVerbatimArguments ? 'verbatim' : 'lookup', file, ...args],
          options: { ...options, env, windowsVerbatimArguments: false, windowsHide: true } }
      }
      return { file: helper, args: ['--stdio', file, ...args], options: hide(options) }
    },
  })
}
installWindowsLaunchPolicy()

if (process.argv[1] && resolve(process.argv[1]) === resolve(currentModule) &&
    process.argv[2] === '--ds-bot-background-worker') {
  const [, , , electronNode, mode, file, ...args] = process.argv
  const env = { ...process.env }
  if (electronNode === '') delete env.ELECTRON_RUN_AS_NODE
  else env.ELECTRON_RUN_AS_NODE = electronNode
  const child = spawn(file, args, { env, stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: mode === 'verbatim' })
  child.once('error', (error) => { process.stderr.write(String(error.code ?? 'spawn failed') + '\n'); process.exitCode = 1 })
  child.once('close', (code) => { process.exitCode = code ?? 1 })
}

const STDERR_TAIL_CHARS = 8 * 1024

// Electron on Linux leaks system glib symbols into sharp's bundled libvips.
export function hostExecutable(runtimeDir, platform = process.platform) {
  return platform === 'linux'
    ? join(runtimeDir, 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
    : process.execPath
}

// The web server prints its launch URL, and the launch token in it opens the Host.
const redact = (text) => text.replace(/([?&]token=)[^&\s]+/gu, '$1<hidden>')

// The engine's own report of a failure is on the Host's stderr; the error box
// gets its tail with the message so the real cause reaches the user.
export const withLogTail = (message, stderr) => {
  const tail = redact(stderr.trim())
  return tail === '' ? message : `${message}:\n${tail}`
}

const settlesWithin = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(() => { resolve(false) }, ms)
  void promise.then(() => { clearTimeout(timer); resolve(true) })
})

import { randomUUID } from 'node:crypto'
// 只绑定当前已就绪的桌面宿主。检查模式和退役子进程不接受维护请求。
let quietHost
const progressStates = new Set(['waiting', 'saving', 'blocked'])
const progressReasons = new Set([
  'startup', 'active', 'native', 'persistence', 'readonly', 'approval', 'continuation',
  'agent-unavailable', 'turn-not-completed', 'check-failed', 'session-save', 'queue-save',
  'state-save', 'direct-request',
])

// 容许两进程的时间戳相差一个 Windows 标称时钟周期（15.625 ms 向上取整）。
const quietReadyClockToleranceMs = 16

export function requestQuietExit(onState) {
  const child = quietHost
  if (!child?.connected || child.exitCode !== null) throw new Error('Host unavailable')
  const id = randomUUID()
  let disposed = false
  let cancelAsked = false
  const current = () => child === quietHost && child.connected && child.exitCode === null
  const blocked = reason => onState({ state: 'blocked', remaining: null, reason })

  function dispose() {
    disposed = true
    child.off('message', receive)
    child.off('close', close)
    child.off('disconnect', close)
  }

  function receive(m) {
    if (disposed || m?.type !== 'ds-bot:quiet-state' || m.id !== id) return
    if (!current()) { close(); return }
    if (m.state === 'cancelled' && (cancelAsked || m.reason === 'user-input')) {
      dispose()
      onState({ state: 'cancelled', remaining: null, reason: cancelAsked ? 'user-cancelled' : 'user-input' })
    } else if (cancelAsked) {
      return
    } else if (m.state === 'ready') {
      const age = Number.isFinite(m.at) ? Date.now() - m.at : Infinity
      if (age >= -quietReadyClockToleranceMs && age < 5000) {
        onState({ state: 'ready', remaining: 0, reason: 'persisted' })
      } else {
        blocked('stale-ready')
      }
    } else if (progressStates.has(m.state)) {
      onState({
        state: m.state,
        remaining: Number.isSafeInteger(m.remaining) && m.remaining >= 0 ? m.remaining : null,
        reason: progressReasons.has(m.reason) ? m.reason : 'unknown',
      })
    } else if (m.state === 'busy') {
      blocked('another-request')
    }
  }

  function close() {
    if (disposed) return
    // 失去通道时收尾旧请求，任何迟到的就绪、进度或发送回调都必须失效。
    dispose()
    onState({ state: 'interrupted', remaining: null, reason: 'host-disconnected' })
  }

  function post(action) {
    if (!current()) { close(); return false }
    const failed = () => {
      if (disposed) return
      if (!current()) close()
      else blocked('ipc-send')
    }
    try {
      child.send({ type: 'ds-bot:quiet-exit', id, action }, error => { if (error) failed() })
      return true
    } catch {
      failed()
      return false
    }
  }

  child.on('message', receive)
  child.once('close', close)
  child.once('disconnect', close)
  post('prepare')
  return {
    cancel() {
      if (disposed) return
      cancelAsked = true
      post('cancel')
    },
    dispose,
  }
}

export class HostProcess {
  #options
  #platform
  #child
  #ready
  #exit
  #stderr = ''
  #stopping = false
  #failed = false
  #messageListeners = new Set()

  /**
   * @param {{ entry: string, cwd: string, env: NodeJS.ProcessEnv, pnpm: string, onFailure: (error: Error) => void, output?: (stream: 'stdout' | 'stderr', text: string) => void }} options
   *   `onFailure` receives the first unexpected failure, also after the Host was ready. `output`
   *   takes the Host's output with the launch token hidden; by default it goes to this process's.
   */
  constructor(options, platform = process.platform) { this.#options = options; this.#platform = platform }

  /**
   * @returns {Promise<{ url: string, injections: unknown[] } | { unreadable: string[] }>} the Host's launch URL
   *   and index injections; for the first-run check, the Sessions it cannot read
   */
  start() {
    this.#ready ??= new Promise((resolve, reject) => {
      const { entry, cwd, env, pnpm, output = (stream, text) => { process[stream].write(text) } } = this.#options
      // On Windows, Electron compiles V8 with Pointer Compression (hard 4 GiB heap cap even with --max-old-space-size).
      // Prefer standalone Node.js + unpacked host directory when present so Host can scale up to 12 GiB V8 heap cleanly.
      const resourcesDir = dirname(dirname(dirname(entry)))
      const unpackedEntry = join(resourcesDir, 'host-unpacked', 'src', 'host.mjs')
      const unpackedPnpm = join(resourcesDir, 'host-unpacked', 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
      const nativeNodeCandidates = [
        env.DS_BOT_HOST_NODE,
        join(dirname(dirname(dirname(process.execPath))), 'runtime', 'node.exe'),
        env.DS_BOT_RUNTIME_DIR ? join(env.DS_BOT_RUNTIME_DIR, 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe') : undefined,
      ]
      const nativeNode = this.#platform === 'win32'
        ? nativeNodeCandidates.find(p => typeof p === 'string' && p.length > 0 && statSync(p, { throwIfNoEntry: false })?.isFile())
        : undefined
      const readManifestVersion = (pkgFile) => {
        try {
          const parsed = JSON.parse(readFileSync(pkgFile, 'utf8'))
          return typeof parsed?.version === 'string' && parsed.version !== '' ? parsed.version : undefined
        } catch {
          return undefined
        }
      }
      const unpackedFresh = (() => {
        if (!statSync(unpackedEntry, { throwIfNoEntry: false })?.isFile()) return false
        const asarRoot = dirname(dirname(entry))
        const unpackedRoot = join(resourcesDir, 'host-unpacked')
        const expectedVer = readManifestVersion(join(asarRoot, 'package.json'))
        const unpackedVer = readManifestVersion(join(unpackedRoot, 'package.json'))
        if (!expectedVer || unpackedVer !== expectedVer) return false
        const asarPluginVer = readManifestVersion(join(asarRoot, 'node_modules', 'ds-bot', 'package.json'))
        const unpackedPluginVer = readManifestVersion(join(unpackedRoot, 'node_modules', 'ds-bot', 'package.json'))
        return !unpackedPluginVer || unpackedPluginVer === (asarPluginVer ?? expectedVer)
      })()
      const useNativeNode = Boolean(nativeNode && unpackedFresh)
      const configuredMb = Number(env.DS_BOT_HOST_MAX_OLD_SPACE_MB)
      const maxOldSpaceMb = Number.isFinite(configuredMb) && configuredMb >= 4096 ? Math.floor(configuredMb) : 12288
      const spawnExe = useNativeNode ? nativeNode : hostExecutable(env.DS_BOT_RUNTIME_DIR, this.#platform)
      const spawnArgs = useNativeNode
        ? [
            `--max-old-space-size=${maxOldSpaceMb}`,
            '--expose-internals',
            unpackedEntry,
            statSync(unpackedPnpm, { throwIfNoEntry: false })?.isFile() ? unpackedPnpm : pnpm,
          ]
        : ['--expose-internals', entry, pnpm]
      const baseHeadlessEnv = this.#platform === 'win32'
        ? { DSBOT_HEADLESS_SUBPROCESS: '1', UV_THREADPOOL_SIZE: env.UV_THREADPOOL_SIZE || '16' }
        : { UV_THREADPOOL_SIZE: env.UV_THREADPOOL_SIZE || '16' }
      const spawnEnv = useNativeNode
        ? { ...baseHeadlessEnv, ...env, DS_BOT_APP_EXEC: process.execPath }
        : { ...baseHeadlessEnv, ...env, ELECTRON_RUN_AS_NODE: '1' }
      if (useNativeNode) delete spawnEnv.ELECTRON_RUN_AS_NODE
      const child = spawn(spawnExe, spawnArgs, {
        cwd, env: spawnEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: this.#platform === 'win32',
      })
      this.#child = child
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { output('stdout', redact(chunk)) })
      child.stderr.on('data', (chunk) => {
        output('stderr', redact(chunk))
        this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_CHARS)
      })
      child.on('message', (message) => {
        for (const listener of this.#messageListeners) listener(message)
        if (message?.type === 'ready') {
          if (!this.#stopping && !this.#failed && !env.DS_BOT_CHECK && child.connected && child.exitCode === null) {
            quietHost = child
          }
          resolve({ url: message.url, injections: message.injections })
        }
        else if (message?.type === 'checked') resolve({ unreadable: message.unreadable })
        else if (message?.type === 'fatal') this.#fail(new Error(withLogTail(message.message, this.#stderr)), reject)
      })
      child.once('disconnect', () => {
        if (quietHost === child) quietHost = undefined
      })
      child.once('error', (error) => { this.#fail(error, reject) })
      this.#exit = new Promise((done) => {
        child.once('close', (code) => {
          if (quietHost === child) quietHost = undefined
          this.#fail(new Error(withLogTail(`The DSH Host stopped (exit ${String(code)})`, this.#stderr)), reject)
          done()
        })
      })
    })
    return this.#ready
  }

  onMessage(listener) { this.#messageListeners.add(listener); return () => this.#messageListeners.delete(listener) }

  send(message) {
    if (!this.#child?.connected) throw new Error('The DSH Host IPC channel is closed')
    this.#child.send(message)
  }

  /**
   * Ask the Host to shut down, then end it if it does not exit in time. With `now`, it is ended
   * at once instead: a start that goes on in another folder has no use for this Host's boot or
   * for an orderly shutdown of its data, which goes away with it.
   */
  #killProcessTree(child, force = false) {
    if (!child || child.exitCode !== null) return
    const fallbackKill = () => {
      if (child.exitCode !== null) return
      try { child.kill(force ? 'SIGKILL' : undefined) } catch {}
    }
    if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        killer.once('error', fallbackKill)
        killer.once('exit', (code) => { if (code !== 0) fallbackKill() })
        killer.unref?.()
        return
      } catch {}
    }
    fallbackKill()
  }

  async stop({ now = false, mode } = {}) {
    const child = this.#child
    if (child === undefined) return
    this.#stopping = true
    if (quietHost === child) quietHost = undefined
    if (now) this.#killProcessTree(child, false)
    else {
      mode ??= emergencyFreeze(this.#options.env) ? 'freeze' : 'normal'
      if (child.connected) child.send({ type: 'shutdown', mode }, (error) => { if (error) console.error(error) })
      const grace = mode === 'freeze' ? 5000 : shutdownBudgets(this.#options.env).totalMs + 2000
      if (!await settlesWithin(this.#exit, grace)) this.#killProcessTree(child, true)
    }
    if (!await settlesWithin(this.#exit, 5_000)) this.#killProcessTree(child, true)
    this.#child = undefined
  }

  #fail(error, reject) {
    reject(error)
    if (this.#failed || this.#stopping) return
    this.#failed = true
    this.#options.onFailure(error)
  }
}
