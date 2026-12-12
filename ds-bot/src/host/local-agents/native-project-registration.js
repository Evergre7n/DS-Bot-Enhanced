// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectScopeError } from './native-project-identity.js'

const canonical = (name) => {
  const value = fs.realpathSync.native(name)
  return process.platform === 'win32' ? value.toLowerCase() : value
}

// Recognizes both `<root>/app/DS Bot/DS Bot.exe` and `<root>/app/DS Bot 0.3.10/DS Bot.exe`.
export const isHostAppDirName = name => /^ds bot(?:\s|$|[-_.])/i.test(String(name ?? ''))

// 名字/命令行后缀不授予宿主身份；只认当前安装自己的 canonical 配置及入口。
export function zcodeProjectRoot(engine, installationRoot, findExecutable) {
  if (engine?.nativeZcode !== true || !installationRoot) return undefined
  try {
    const root = canonical(installationRoot)
    const config = JSON.parse(fs.readFileSync(path.join(root, 'config/harnesses.json'), 'utf8'))
    const entry = config.version === 1 && config.instances?.zcode
    if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args) || !entry.args.length) return undefined
    const command = findExecutable(engine.command)
    if (!command || canonical(command) !== canonical(entry.command)) return undefined
    const args = engine.args ?? []
    const managed = args.length === 2 && args[1] === 'zcode'
      && canonical(args[0]) === canonical(path.join(root, 'bridges/acp-effort.mjs'))
    const direct = args.length === entry.args.length && args.every((arg, i) => i === 0 ? canonical(arg) === canonical(entry.args[i]) : arg === entry.args[i])
    return managed || direct ? root : undefined
  } catch { return undefined }
}

// canonical raw entry 与 managed bridge 使用同一安装的既有运行环境；不增加权限。
export function zcodeProjectEnvironment(engine, verifiedRoot) {
  if (!verifiedRoot) return {}
  try {
    const entry = JSON.parse(fs.readFileSync(path.join(verifiedRoot, 'config/harnesses.json'), 'utf8')).instances.zcode
    const args = engine.args ?? []
    const direct = args.length === entry.args.length && args.every((arg, i) => i === 0 ? canonical(arg) === canonical(entry.args[i]) : arg === entry.args[i])
    if (!direct) return {}
    if (!entry.environment || typeof entry.environment !== 'object' || Array.isArray(entry.environment)
      || !Object.values(entry.environment).every(value => typeof value === 'string')) throw unverifiedProject()
    return { ...entry.environment }
  } catch { throw unverifiedProject() }
}

export const unverifiedProject = () => Object.assign(new Error('The native ZCode entry has no verified installation, project binding or current Host owner. No project documents or business prompt were submitted.'), { code: 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED' })

// MiniMax只识别当前DS Bot安装的真实注册链；名称、env、相似文件名均不授予身份。
function minimaxRegistration(engine, installationRoot, resolveCommand = command => (path.isAbsolute(command ?? '') ? command : undefined)) {
  try {
    const root = canonical(installationRoot)
    const config = JSON.parse(fs.readFileSync(path.join(root, 'config/harnesses.json'), 'utf8'))
    const entry = config.version === 1 && config.instances?.minimaxCode
    if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args) || !entry.args.length) return undefined
    const command = resolveCommand(engine.command)
    if (!command || canonical(command) !== canonical(entry.command)) return undefined
    const args = engine.args ?? []
    const managed = args.length === 2 && args[1] === 'minimaxCode' && canonical(args[0]) === canonical(path.join(root, 'bridges/acp-effort.mjs'))
    const direct = args.length === entry.args.length && args.every((arg, i) => (i === 0 ? canonical(arg) === canonical(entry.args[i]) : arg === entry.args[i]))
    return managed || direct ? root : undefined
  } catch { return undefined }
}

export function minimaxSpec(spec, { execPath = process.env.DS_BOT_APP_EXEC || process.execPath } = {}) {
  try {
    const executable = canonical(execPath)
    const base = path.basename(executable).toLowerCase()
    const installed = path.dirname(executable)
    let root
    if (base === 'node.exe' && path.basename(installed).toLowerCase() === 'runtime') {
      root = path.dirname(installed)
    } else if (base === 'ds bot.exe' || base === 'ds bot enhanced.exe') {
      root = isHostAppDirName(path.basename(installed)) && path.basename(path.dirname(installed)).toLowerCase() === 'app'
        ? path.dirname(path.dirname(installed))
        : installed
    } else {
      return spec
    }
    return minimaxRegistration(spec, root)
      ? { ...spec, nativeMiniMax: true, modes: { 'read-only': ['plan'], 'workspace-write': ['default'], 'danger-full-access': ['default'] } }
      : spec
  } catch { return spec }
}

export const minimaxProjectRoot = (engine, root, findExecutable) => (engine?.nativeMiniMax === true ? minimaxRegistration(engine, root, findExecutable) : undefined)

export function minimaxProjectEnvironment(engine, root) {
  if (!root) return {}
  try {
    const entry = JSON.parse(fs.readFileSync(path.join(root, 'config/harnesses.json'), 'utf8')).instances.minimaxCode
    const args = engine.args ?? []
    const direct = args.length === entry.args.length && args.every((arg, i) => (i === 0 ? canonical(arg) === canonical(entry.args[i]) : arg === entry.args[i]))
    if (!direct) return {}
    if (!entry.environment || typeof entry.environment !== 'object' || Array.isArray(entry.environment) || !Object.values(entry.environment).every(value => typeof value === 'string')) throw unverifiedMiniMaxProject()
    return { ...entry.environment }
  } catch { throw unverifiedMiniMaxProject() }
}

export const unverifiedMiniMaxProject = () => Object.assign(new Error('The native MiniMax entry has no verified installation, project binding or current Host owner. No project documents or business prompt were submitted.'), { code: 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED' })

export async function releaseMiniMaxProject(root, meta) {
  if (!root || meta?.purpose !== 'session' || meta.hostPid !== process.pid) return
  const api = await import(pathToFileURL(path.join(root, 'bridges', 'minimax-project-scope.mjs')).href)
  api.releaseHostBindings(meta)
}

// 只认本安装的真实登记与canonical入口；昵称、agentInfo和任意环境标志不授予宿主身份。
export function dshProjectRoot(engine, installationRoot, findExecutable) {
  try {
    if (engine?.kind !== 'acp' || !installationRoot) return undefined
    const root = canonical(installationRoot)
    const config = JSON.parse(fs.readFileSync(path.join(root, 'config/harnesses.json'), 'utf8'))
    const entry = config.version === 1 && config.instances?.dsh
    if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args) || !entry.args.length) return undefined
    const bin = findExecutable(engine.command)
    if (!bin || canonical(bin) !== canonical(entry.command)) return undefined
    const args = engine.args ?? []
    const tail = ['--profile', 'acp']
    const managed = args.length === 4 && args[1] === 'dsh' && args[2] === tail[0] && args[3] === tail[1]
      && canonical(args[0]) === canonical(path.join(root, 'bridges/harness-launch.mjs'))
    const direct = args.length === entry.args.length + 2 && args.every((arg, i) => (i === 0 ? canonical(arg) === canonical(entry.args[0]) : i < entry.args.length ? arg === entry.args[i] : arg === tail[i - entry.args.length]))
    if (!managed && !direct) return undefined
    // 已确认的DS Bot DSH登记必须接齐作用域证明；部分部署不能退回全目录门闩。
    const expected = {
      HARNESS_GATE_SCOPE_CONFIG: path.join(root, 'config/' + (process.env.DSBOT_POLICY_GATE_FILENAME || 'policy-gate.json')),
      HARNESS_GATE_RELAY_ROOMS: path.join(root, 'data/bot/state.json'),
      HARNESS_GATE_NATIVE_BINDINGS: path.join(root, 'gate-state/dsh/session-bindings'),
    }
    const normalized = value => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value))
    if (!entry.environment || Object.entries(expected).some(([key, value]) => typeof entry.environment[key] !== 'string' || !path.isAbsolute(entry.environment[key]) || normalized(entry.environment[key]) !== normalized(value))) throw projectScopeError()
    return root
  } catch (error) {
    if (error?.code === 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED') throw error
    return undefined
  }
}
