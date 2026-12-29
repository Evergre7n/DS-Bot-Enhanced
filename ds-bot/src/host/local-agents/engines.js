// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { minimaxSpec } from './native-project-registration.js'
import { isValidContextWindow, parseContextWindow } from '../../shared/context-window.js'
// The engines a local agent can run on. Each entry names its route, its display
// name, how it starts, and which driver speaks its protocol: 'acp' (Agent
// Client Protocol over stdio), 'codex' (the Codex app-server JSON-RPC), or
// 'claude' (Claude Code's stream-json).
import { win32 } from 'node:path'

export const KINDS = ['acp', 'codex', 'claude']

// `args` run verbatim (no shell). `env` merges over the sanitized environment.
// `signedIn` checks a CLI status command, a credential file (in the home
// directory or the per-user app data folder), or a Keychain item (see probeSignIn).
// Local-agent routes live under their own prefix. Before it they shared the
// provider namespace, so a CLI named like a provider DSH or another plugin
// ships (`opencode`) took that provider's name and the LLM service failed to
// load with a duplicate adapter.
export const ROUTE_PREFIX = 'local-'

const ANTIGRAVITY = {
  name: 'Antigravity',
  kind: 'acp',
  command: 'agy',
  // AntigravityEngine 已按 cwdPerProcess 为每个工作区维护独立进程；不再叠加 --process-per-session，
  // 使同工作区多席位共享同一进程内的沙箱互斥锁，避免多进程并发抢占目录句柄；同时锁定受管 CLI 版本禁静默自更。
  args: ['acp'],
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  version: ['--version'],
  signIn: 'agy acp --login',
  signedIn: { macKeychain: { service: 'gemini', account: 'antigravity' } },
  nativeAntigravity: true,
  cwdPerProcess: true,
  modes: {
    'read-only': ['plan', 'default'],
    'workspace-write': ['accept-edits'],
    'danger-full-access': ['accept-edits', 'default', 'auto'],
  },
}

// 已部署自定义 route/ID/command 保留，仅识别真正的 agy ACP 入口并统一禁静默自更、收敛同目录单进程模式。
export const antigravitySpec = spec => /(?:^|[\\/])agy(?:\.exe|\.cmd|\.bat)?$/i.test(spec.command ?? '') && spec.args?.[0] === 'acp'
  ? {
      ...ANTIGRAVITY,
      ...spec,
      args: (spec.args ?? ANTIGRAVITY.args).filter(arg => arg !== '--process-per-session'),
      env: { ...ANTIGRAVITY.env, ...spec.env },
      nativeAntigravity: true,
      cwdPerProcess: true,
      modes: ANTIGRAVITY.modes,
    }
  : spec

// Retain deployed custom route, command and arguments; only the trusted gate
// launcher's ZCode ACP route gets vendor-specific permission semantics.
const zcodeLauncher = (args) => {
  if (args.length === 2 && args[1] === 'zcode' && /(?:^|[\\/])acp-effort\.mjs$/i.test(args[0])) return true
  return args.some(arg => /(?:^|[\\/])zcode-launch(?:-strict)?\.mjs$/i.test(arg))
}
export const zcodeSpec = spec => /(?:^|[\\/])node(?:\.exe)?$/i.test(spec.command ?? '') && zcodeLauncher(spec.args ?? [])
  ? { ...spec, env: { ...spec.env, DSBOT_STRICT_NATIVE_TURN: '1', DSBOT_ZCODE_NATIVE_PROVIDER_RESOLUTION: '1' }, nativeZcode: true, modes: { 'read-only': ['plan'], 'workspace-write': ['edit'], 'danger-full-access': ['yolo'] } }
  : spec

const CLIS = {
  'devin-cli': { name: 'Devin CLI', kind: 'acp', command: 'devin', args: ['acp'], version: ['--version'], signIn: 'devin auth login', signedIn: { args: ['auth', 'status'] } },
  'claude-code': { name: 'Claude Code', kind: 'claude', command: 'claude', args: [], version: ['--version'], signIn: 'claude auth login', signedIn: { args: ['auth', 'status'], jsonField: 'loggedIn', fallback: { file: ['.claude', '.credentials.json'] } } },
  'codex-cli': { name: 'Codex CLI', kind: 'codex', command: 'codex', args: ['app-server', '--listen', 'stdio://', '-c', 'notify=[]', '-c', 'plugins."dodopayments@dodopayments".enabled=false', ...(process.platform === 'win32' ? ['-c', 'features.prefer_mxc=true'] : [])], version: ['--version'], signIn: 'codex login', signedIn: { args: ['login', 'status'] } },
  'cursor-cli': {
    name: 'Grok Build (Cursor CLI)',
    kind: 'acp',
    command: 'cursor-agent',
    commands: ['cursor-agent', 'agent'],
    args: ['acp'],
    version: ['--version'],
    signIn: 'cursor-agent login',
    signedIn: { args: ['status'] },
    modes: { 'read-only': ['plan', 'ask'], 'workspace-write': ['agent'], 'danger-full-access': ['agent'] },
  },
  'copilot-cli': { name: 'GitHub Copilot', kind: 'acp', command: 'copilot', args: ['--acp'], version: ['--version'], signIn: 'copilot' },
  'gemini-cli': { name: 'Gemini CLI', kind: 'acp', command: 'gemini', args: ['--acp'], version: ['--version'], signIn: 'gemini', signedIn: { file: ['.gemini', 'oauth_creds.json'] } },
  'antigravity': ANTIGRAVITY,
  'opencode': { name: 'OpenCode', kind: 'acp', command: 'opencode', args: ['acp'], version: ['--version'], signIn: 'opencode auth login' },
  'cline': { name: 'Cline', kind: 'acp', command: 'cline', args: ['--acp'], version: ['--version'], signIn: 'cline auth', env: { CLINE_SESSION_BACKEND_MODE: 'local' } },
  'kilo': { name: 'Kilo CLI', kind: 'acp', command: 'kilo', commands: ['kilo', 'kilocode'], args: ['acp'], version: ['--version'], signIn: 'kilo auth' },
  'goose': { name: 'Goose', kind: 'acp', command: 'goose', args: ['acp'], version: ['--version'], signIn: 'goose configure' },
  'grok-cli': { name: 'Grok Build CLI', kind: 'acp', command: 'grok', args: ['agent', 'stdio'], version: ['--version'], signIn: 'grok login', signedIn: { args: ['status'] } },
  'kimi-cli': { name: 'Kimi CLI', kind: 'acp', command: 'kimi', args: ['acp'], version: ['--version'], signIn: 'kimi login' },
  'qwen-code': { name: 'Qwen Code', kind: 'acp', command: 'qwen', args: ['--acp'], version: ['--version'], signIn: 'qwen', signedIn: { file: ['.qwen', 'oauth_creds.json'] } },
  'codebuddy': {
    name: 'CodeBuddy Code', kind: 'acp', command: 'codebuddy', commands: ['codebuddy', 'codebuddy-code'], args: ['--acp'], version: ['--version'], signIn: 'codebuddy',
    // CodeBuddy has no status command. Its OAuth session file stays in place
    // until logout renames it and leaves a `.logged-out` marker beside it; it
    // only accepts a file with a token and an account (the values may be encrypted).
    signedIn: { appDataFile: { path: ['CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'], loggedOut: '.logged-out', has: [['auth', 'accessToken'], ['account']] } },
  },
  'qoder': { name: 'Qoder CLI', kind: 'acp', command: 'qodercli', commands: ['qodercli', 'qoder', 'qoderclicn', 'qodercn', 'qoder-cn'], args: ['--acp'], version: ['--version'], signIn: 'qodercli', signInBy: { qoderclicn: 'qoderclicn', qodercn: 'qoderclicn', 'qoder-cn': 'qoderclicn' } },
  'minimax-code': { name: 'MiniMax Code', kind: 'acp', command: 'mcode', args: ['acp'], version: ['--version'], signIn: 'mcode' },
  'glm-cli': { name: 'GLM Agent', kind: 'acp', command: 'glm-acp-agent', args: [], version: ['--version'], signIn: 'glm-acp-agent --setup' },
  'kiro-cli': { name: 'Kiro CLI', kind: 'acp', command: 'kiro-cli', args: ['acp'], version: ['--version'], signIn: 'kiro-cli login' },
  'factory-droid': { name: 'Factory Droid', kind: 'acp', command: 'droid', args: ['exec', '--output-format', 'acp-daemon'], version: ['--version'], signIn: 'droid' },
  'auggie': { name: 'Auggie CLI', kind: 'acp', command: 'auggie', args: ['--acp'], version: ['--version'], signIn: 'auggie login' },
  'mistral-vibe': { name: 'Mistral Vibe', kind: 'acp', command: 'vibe-acp', args: [], version: ['--version'], signIn: 'vibe' },
  'junie': { name: 'Junie', kind: 'acp', command: 'junie', args: ['--acp=true'], version: ['--version'], signIn: 'junie' },
  'iflow': { name: 'iFlow CLI', kind: 'acp', command: 'iflow', args: ['--experimental-acp'], version: ['--version'], signIn: 'iflow' },
}

// route -> engine, e.g. 'local-codex-cli'. `id` is the CLI's name without the prefix.
export const ENGINES = Object.fromEntries(Object.entries(CLIS).map(([id, spec]) => [`${ROUTE_PREFIX}${id}`, { ...spec, id }]))

// An engine found under another product's command (Qoder CN) signs in through that command.
export function signInFor(spec, path) {
  const command = typeof path === 'string' ? win32.basename(path).replace(/\.(cmd|exe|bat|com)$/i, '') : undefined
  return spec?.signInBy?.[command] ?? spec?.signIn
}

export const CUSTOM_PREFIX = `${ROUTE_PREFIX}acp-`

// LEGACY: the route a ref saved before the prefix names, or undefined when its
// provider was never a local-agent route. Some of those names are also provider
// ids DSH or another plugin ships, so an old `<name>/...` ref is ambiguous: the
// caller decides on evidence. `qoder` is one too — dsh-connect-qoder registers a
// provider called `qoder` for the same models the Qoder CLI offers. `antigravity`
// is one too — dsh-llm-antigravity-acp registers a provider called `antigravity`
// for the same models the Antigravity CLI offers.
const OLD_CUSTOM_PREFIX = 'acp-'
export const AMBIGUOUS_OLD_ROUTES = new Set(['opencode', 'qoder', 'antigravity'])
export const legacyRoute = (provider) => {
  if (typeof provider !== 'string') return undefined
  if (CLIS[provider] !== undefined) return `${ROUTE_PREFIX}${provider}`
  if (provider.startsWith(OLD_CUSTOM_PREFIX)) return `${ROUTE_PREFIX}${provider}`
  return undefined
}

// A custom ACP agent's route id from its list position (stable across edits).
export const customRoute = id => `${CUSTOM_PREFIX}${id}`

export function engineOf(route, custom = []) {
  if (typeof route !== 'string') return undefined
  if (ENGINES[route] !== undefined) return ENGINES[route]
  if (route.startsWith(CUSTOM_PREFIX)) {
    const entry = custom.find(agent => agent.id === route.slice(CUSTOM_PREFIX.length))
    if (entry !== undefined) return minimaxSpec(zcodeSpec(antigravitySpec({
      name: entry.name,
      kind: 'acp',
      command: entry.command,
      args: entry.args ?? [],
      custom: true,
      ...(isValidContextWindow(entry.contextWindow) ? { contextWindow: entry.contextWindow } : {}),
    })))
  }
  return undefined
}

export const isLocalAgentRoute = route => typeof route === 'string' && (ENGINES[route] !== undefined || route.startsWith(CUSTOM_PREFIX))

// A custom agent the user typed: a bare command name, an absolute path or
// ~/path; args without NUL or newlines (they would smuggle extra arguments).
export function validateCustom({ name, command, args, contextWindow }) {
  const clean = {
    name: String(name ?? '').trim().slice(0, 40),
    command: String(command ?? '').trim(),
    args: (Array.isArray(args) ? args : String(args ?? '').split(' ')).map(arg => String(arg).trim()).filter(Boolean),
  }
  const parsedWindow = parseContextWindow(contextWindow)
  if (parsedWindow !== undefined) clean.contextWindow = parsedWindow
  if (clean.name === '') throw new Error('Name is required')
  // Windows 的完整 exe 路径作为一个文件名直接启动，不能把参数或批处理解释器拼入命令字段。
  const spacedExe = /^[A-Za-z]:[\\/][^:"<>|?*\r\n]+\.exe$/iu.test(clean.command)
    && !/\.(?:bat|cmd|com|exe)\s/iu.test(clean.command)
  if (clean.command === '' || /[\0\r\n\t]/u.test(String(command ?? '')) ||
      (/\s/u.test(clean.command) && !spacedExe) ||
      !(clean.command.startsWith('/') || clean.command.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(clean.command) || /^[\w.-]+$/.test(clean.command))) {
    throw new Error('Command must be a program name, an absolute path, or a ~/path')
  }
  if (clean.args.some(arg => arg.includes('\0') || /[\r\n]/.test(arg))) throw new Error('Arguments must not contain newlines')
  return clean
}

// The permission preset DS Bot gives the Bot, mapped to each driver's mode.
// An ACP agent that lists its modes gets one of them or none: an agent with no
// matching mode keeps its own (see acp.js).
export const MODES = {
  'read-only': { acp: ['ask', 'plan', 'read-only', 'readonly'], claude: 'plan', codex: 'read-only' },
  'workspace-write': { acp: ['accept-edits', 'accept_edits', 'acceptEdits', 'build'], claude: 'acceptEdits', codex: 'workspace-write' },
  'danger-full-access': { acp: ['bypass', 'bypassPermissions', 'bypass-permissions', 'yolo', 'full-access', 'auto-approve', 'build'], claude: 'bypassPermissions', codex: 'danger-full-access' },
}
export const acpMode = (preset, advertised, modes) => {
  const wanted = modes?.[preset] ?? MODES[preset]?.acp ?? []
  const ids = (advertised ?? []).map(option => option.id ?? option.value ?? option)
  return ids.length === 0 ? wanted[0] : wanted.find(id => ids.includes(id))
}
// Codex and Claude take a fixed mode; an ACP engine maps the preset itself once
// its session lists the modes (acpMode).
export const cliMode = (kind, preset) => (kind === 'acp' ? undefined : MODES[preset]?.[kind])
