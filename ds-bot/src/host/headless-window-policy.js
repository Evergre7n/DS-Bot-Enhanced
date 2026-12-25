// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Mechanical pre-execution Windows headless window policy for Bot shell tools.
// Blocks console-escaping launch primitives (such as `runas.exe`, unhidden `Start-Process`,
// `cmd /c start` without `/b`, and explicit terminal host binaries) both inline and inside
// referenced `.ps1` / `.cmd` / `.bat` scripts before any visible window can appear.
import { readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute, resolve } from 'node:path'

const SHELL_TOOL_NAMES = new Set([
  'pwsh', 'powershell', 'bash', 'sh', 'cmd', 'shell', 'terminal',
  'terminal_open', 'terminal_send', 'run_command', 'run_terminal_cmd', 'exec_command', 'execute_command',
])

const SCRIPT_EXTENSIONS = new Set(['.ps1', '.cmd', '.bat', '.vbs', '.py'])
const MAX_INSPECT_SCRIPT_BYTES = 131_072
const MAX_SCRIPT_DEPTH = 2

export const HEADLESS_WINDOW_POLICY_TAG = 'HEADLESS_WINDOW_POLICY_REQUIRED'

const HEADLESS_RECIPE_GUIDE = [
  `[${HEADLESS_WINDOW_POLICY_TAG}] Windows background commands must never spawn a visible console or terminal window:`,
  '1. Never invoke `runas` / `runas.exe` (Windows Secondary Logon `seclogon` always opens a visible console on `WinSta0\\Default`, even with `-WindowStyle Hidden`).',
  '   - To test a non-elevated standard-user token (`/trustlevel:0x20000`) with zero windows, call Win32 `advapi32.dll` `SaferCreateLevel(2, 0x20000, 1, ...)` + `SaferComputeTokenFromLevel` + `CreateProcessAsUserW` with `CREATE_NO_WINDOW (0x08000000)` and `STARTF_USESHOWWINDOW | SW_HIDE`.',
  '2. Never invoke `Start-Process` / `saps` without `-NoNewWindow` or `-WindowStyle Hidden`, never pass `-Verb RunAs`, and never launch terminal/GUI shell hosts (`wt.exe`, `WindowsTerminal.exe`, `OpenConsole.exe`, `conhost.exe`, `wscript.exe`, `cscript.exe`, `explorer.exe`). Prefer direct command execution, `System.Diagnostics.ProcessStartInfo` (`UseShellExecute = $false; CreateNoWindow = $true`), or Python `subprocess` with `creationflags=0x08000000` (`CREATE_NO_WINDOW`).',
  '3. Never invoke `cmd` `start` without `/b`.',
  '4. Never invoke WMI/CIM process creation (`Invoke-CimMethod` / `Invoke-WmiMethod` on `Win32_Process`, `[wmiclass]\'Win32_Process\'`, `wmic process call create`), COM shell launchers (`WScript.Shell` `.Run`/`.Exec`, `Shell.Application` `.ShellExecute`), or Win32 `AllocConsole()`: `WmiPrvSE.exe` and Explorer escape `backgroundDesktop` and pop up focus-stealing windows on `WinSta0\\Default`.',
  '   - Read-only `Get-CimInstance Win32_Process` / `Get-WmiObject Win32_Process` queries remain allowed.',
  '   - To simulate Task Scheduler `pythonw.exe` with no console and `sys.stdout is None` (no stream redirection), run Python `subprocess.run([pythonw_exe, ...], close_fds=True, creationflags=0x08000000)` (`CREATE_NO_WINDOW`, without `stdout`/`stderr` pipes).',
].join('\n')

function extractCommandString(input) {
  if (typeof input === 'string') return input
  if (!input || typeof input !== 'object') return ''
  for (const key of ['command', 'CommandLine', 'cmd', 'script', 'shell_command', 'code', 'text', 'input']) {
    if (typeof input[key] === 'string' && input[key].trim() !== '') return input[key]
  }
  return ''
}

function extractPowerShellSubexpressions(body) {
  const exprs = []
  let idx = 0
  while (idx < body.length) {
    if (body[idx] === '`' && idx + 1 < body.length) {
      idx += 2
      continue
    }
    if (body.startsWith('$(', idx)) {
      let depth = 1
      let cursor = idx + 2
      while (cursor < body.length && depth > 0) {
        if (body[cursor] === '`' && cursor + 1 < body.length) {
          cursor += 2
          continue
        }
        if (body[cursor] === '(') depth += 1
        else if (body[cursor] === ')') depth -= 1
        cursor += 1
      }
      exprs.push(body.slice(idx + 2, depth === 0 ? cursor - 1 : cursor))
      idx = cursor
      continue
    }
    idx += 1
  }
  return exprs
}

function stripPowerShellHeredocs(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const open = text.startsWith("@'", i) ? "@'" : (text.startsWith('@"', i) ? '@"' : null)
    if (open !== null) {
      const closeToken = open === "@'" ? "'@" : '"@'
      const re = new RegExp(`(?:^|\\r?\\n)${closeToken}(?=\\s|$|[|;)])`, 'g')
      re.lastIndex = i + 2
      const match = re.exec(text)
      if (match !== null) {
        if (open === '@"') {
          const body = text.slice(i + 2, match.index)
          const subexprs = extractPowerShellSubexpressions(body)
          if (subexprs.length > 0) out += `\n${subexprs.join('\n')}\n`
        }
        i = match.index + match[0].length
        out += ' '
        continue
      }
    }
    out += text[i]
    i += 1
  }
  return out
}

function normalizeScriptBody(raw, isBatch = false) {
  const withoutHeredoc = isBatch ? raw : stripPowerShellHeredocs(raw)
  // Fold line continuations (` in PowerShell, ^ in Batch) before per-statement checks.
  const folded = isBatch
    ? withoutHeredoc.replace(/\^[ \t]*\r?\n[ \t]*/g, ' ')
    : withoutHeredoc.replace(/`[ \t]*\r?\n[ \t]*/g, ' ')
  return folded
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      if (!trimmed) return false
      if (!isBatch && trimmed.startsWith('#')) return false
      if (isBatch && /^(?:rem(?:\s|$)|::)/i.test(trimmed)) return false
      return true
    })
    .join('\n')
}

function hasUnsafeWmiCreate(cleaned) {
  if (/\bwmic(?:\.exe)?\b[^\r\n;|&]*\bprocess\b[^\r\n;|&]*\bcall\b[^\r\n;|&]*\bcreate\b/iu.test(cleaned)
    || /\[wmiclass\]\s*['"][^'"]*Win32_Process['"]/iu.test(cleaned)) {
    return true
  }
  const hasCim = /(?:Invoke-CimMethod|Invoke-WmiMethod)\b[^\r\n;|&}]*\bWin32_Process\b/iu.test(cleaned)
    || /\bWin32_Process\b[^\r\n;|&]*\.Create\s*\(/iu.test(cleaned)
  if (!hasCim) return false
  const hasHiddenStartup = /\bWin32_ProcessStartup\b/iu.test(cleaned)
    && /\bShowWindow\s*=\s*(?:\[uint16\])?\s*0\b/iu.test(cleaned)
    && /\bProcessStartupInformation\b/iu.test(cleaned)
  const targetsPythonwOnly = /\bpythonw(?:\.exe)?\b/iu.test(cleaned)
    && !/\b(?:cmd|powershell|pwsh|wscript|cscript|wt|conhost)(?:\.exe)?\b/iu.test(cleaned)
  return !(hasHiddenStartup && targetsPythonwOnly)
}

function findPythonViolation(rawText) {
  const lines = rawText
    .split(/\r?\n/)
    .filter(line => {
      const t = line.trim()
      return t !== '' && !t.startsWith('#')
    })
    .join('\n')
  if (!lines) return null
  if (/(?<![~\w.])CREATE_NEW_CONSOLE\b/u.test(lines)) {
    return 'Blocked explicit `CREATE_NEW_CONSOLE` flag inside Python script.'
  }
  if (/(?:\bwindll\.kernel32\.AllocConsole|\bAllocConsole\s*\()/u.test(lines)) {
    return 'Blocked Win32 `AllocConsole()` call inside Python script.'
  }
  if (hasUnsafeWmiCreate(lines)) {
    return 'Blocked WMI/CIM `Win32_Process.Create` launch inside Python script (escapes backgroundDesktop via WmiPrvSE.exe).'
  }
  if (/\b(?:WScript\.Shell|Shell\.Application)\b[\s\S]{0,300}?\.(?:Run|Exec|ShellExecute)\s*\(/iu.test(lines)) {
    return 'Blocked COM `WScript.Shell` / `Shell.Application` process launch inside Python script.'
  }
  return null
}

function findDirectViolation(rawText, { isBatch = false, isPython = false, depth = 0 } = {}) {
  if (isPython) return findPythonViolation(rawText)
  const cleaned = normalizeScriptBody(rawText, isBatch)
  if (!cleaned) return null

  // 1. Direct statement-head invocation of `runas` / `wt` / `WindowsTerminal` / `OpenConsole` / `wscript` / `cscript` / `explorer`.
  const directHeadRe = /(?:^|[;|&(\r\n]\s*|&\s+)(?:['"]?(?:[a-z]:[\\/][^'"]*?[\\/])?)?(runas|wt|windowsterminal|openconsole|wscript|cscript|explorer)(?:\.exe)?['"]?(?=\s|$|[;|&)])/iu
  const headMatch = directHeadRe.exec(cleaned)
  if (headMatch) {
    return `Blocked direct console/GUI-spawning executable "${headMatch[1]}".`
  }

  // 1b. WMI / CIM `Win32_Process.Create` & `wmic process call create` & COM `WScript.Shell` / `Shell.Application` & `AllocConsole()`.
  if (hasUnsafeWmiCreate(cleaned)) {
    return 'Blocked WMI/CIM `Win32_Process` creation (`WmiPrvSE.exe` escapes `backgroundDesktop` and spawns visible foreground-stealing windows).'
  }
  if (/\b(?:WScript\.Shell|Shell\.Application)\b[\s\S]{0,400}?\.(?:Run|Exec|ShellExecute)\s*\(/iu.test(cleaned)) {
    return 'Blocked COM `WScript.Shell` / `Shell.Application` process launch (spawns visible windows on `WinSta0\\Default`).'
  }
  if (/\bAllocConsole\s*\(/u.test(cleaned)) {
    return 'Blocked Win32 `AllocConsole()` call.'
  }

  // 2. `Start-Process` / `saps` checks (statement head, pipeline, or `$p = Start-Process ...`).
  const startProcRe = /(?:^|[;|&({\r\n]\s*|\$[a-zA-Z0-9_:]+\s*=\s*)(?:Start-Process|saps)\b([^\r\n;|&}]*)/giu
  let spMatch
  while ((spMatch = startProcRe.exec(cleaned)) !== null) {
    const seg = spMatch[1] ?? ''
    if (/-Verb\s+['"]?RunAs\b/iu.test(seg)) {
      return 'Blocked `Start-Process -Verb RunAs` (interactive UAC / visible console launch).'
    }
    if (/(?:^|[\s"'\\/])(runas|wt|windowsterminal|openconsole|conhost|wscript|cscript|explorer)(?:\.exe)?(?=$|[\s"'])/iu.test(seg)) {
      return 'Blocked `Start-Process` targeting a console-escaping binary (`runas` / terminal / shell host).'
    }
    const hasNoNewWindow = /-(?:NoNewWindow|NoNewWin|nnw)\b/iu.test(seg)
    const hasHiddenStyle = /-(?:WindowStyle|WindowS|ws)\s+['"]?Hidden\b/iu.test(seg)
    if (!hasNoNewWindow && !hasHiddenStyle) {
      return 'Blocked `Start-Process` without `-NoNewWindow` or `-WindowStyle Hidden`.'
    }
  }

  // 3. Explicit `CREATE_NEW_CONSOLE` creation flag (excluding bitwise negation `~CREATE_NEW_CONSOLE`).
  if (/(?<![~\w.])CREATE_NEW_CONSOLE\b/u.test(cleaned)) {
    return 'Blocked explicit `CREATE_NEW_CONSOLE` process creation flag.'
  }

  // 4. `cmd` `start` without `/b` inside batch scripts.
  if (isBatch) {
    const batchStartRe = /(?:^|[&|(\r\n]\s*)start\b(?![-a-zA-Z0-9_.])([^\r\n&|)]*)/giu
    let stMatch
    while ((stMatch = batchStartRe.exec(cleaned)) !== null) {
      const rest = stMatch[1] ?? ''
      if (!/(?:^|\s)\/b(?=\s|$|\/|")/iu.test(rest)) {
        return 'Blocked Batch `start` command without `/b` (spawns a new visible console window).'
      }
    }
  }

  // 5. Unwrap nested shell strings (`cmd /c "..."`, `pwsh -c "..."`, `powershell -Command "..."`).
  if (depth < 2) {
    const nestedShellRe = /\b(cmd|pwsh|powershell)(?:\.exe)?\b[^\r\n;|&]*?\s(\/c|-c|-command)\s+(['"])([\s\S]+?)\3/giu
    let nested
    while ((nested = nestedShellRe.exec(cleaned)) !== null) {
      const shellBin = nested[1].toLowerCase()
      const innerBody = nested[4]
      const violation = findDirectViolation(innerBody, { isBatch: shellBin === 'cmd', depth: depth + 1 })
      if (violation) return violation
    }
    // Unquoted `cmd /c start ...`
    const unquotedCmdRe = /\bcmd(?:\.exe)?\b[^\r\n;|&]*?\s\/c\s+([^\r\n;|&]+)/giu
    let uq
    while ((uq = unquotedCmdRe.exec(cleaned)) !== null) {
      const inner = uq[1].trim().replace(/^["']|["']$/g, '')
      const violation = findDirectViolation(inner, { isBatch: true, depth: depth + 1 })
      if (violation) return violation
    }
  }

  return null
}

function extractReferencedScriptPaths(rawText, baseCwd) {
  const results = []
  const seen = new Set()
  const addCandidate = (rawToken) => {
    const token = String(rawToken ?? '').trim().replace(/^['"]+|['"]+$/g, '')
    if (!token || token.includes('\0') || token.startsWith('-')) return
    const ext = extname(token).toLowerCase()
    if (!SCRIPT_EXTENSIONS.has(ext)) return
    let full
    try {
      full = isAbsolute(token) ? resolve(token) : resolve(baseCwd, token)
    } catch {
      return
    }
    const key = full.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      results.push({ path: full, ext })
    }
  }

  // Quoted paths ending in .ps1 / .cmd / .bat / .vbs / .py
  for (const match of rawText.matchAll(/(['"])([^'"\r\n]+?\.(?:ps1|cmd|bat|vbs|py))\1/giu)) {
    addCandidate(match[2])
  }
  // Unquoted tokens ending in .ps1 / .cmd / .bat / .vbs / .py
  for (const match of rawText.matchAll(/(?:^|[\s;|&(])([^\s'"`|;&()]+\.(?:ps1|cmd|bat|vbs|py))(?=$|[\s;|&)])/giu)) {
    addCandidate(match[1])
  }
  return results
}

function inspectCommandOrScript(rawText, baseCwd, { isBatch = false, isPython = false, scriptDepth = 0, visited = new Set() } = {}) {
  const direct = findDirectViolation(rawText, { isBatch, isPython })
  if (direct) return direct
  if (scriptDepth >= MAX_SCRIPT_DEPTH) return null

  const candidates = isPython ? [] : extractReferencedScriptPaths(rawText, baseCwd)
  for (const { path: scriptPath, ext } of candidates) {
    const key = scriptPath.toLowerCase()
    if (visited.has(key)) continue
    visited.add(key)
    let st
    try {
      st = statSync(scriptPath, { throwIfNoEntry: false })
    } catch {
      continue
    }
    if (!st?.isFile() || st.size <= 0 || st.size > MAX_INSPECT_SCRIPT_BYTES) continue
    let body
    try {
      body = readFileSync(scriptPath, 'utf8')
    } catch {
      continue
    }
    const childViolation = inspectCommandOrScript(body, resolve(scriptPath, '..'), {
      isBatch: ext === '.cmd' || ext === '.bat',
      isPython: ext === '.py',
      scriptDepth: scriptDepth + 1,
      visited,
    })
    if (childViolation) {
      return `${childViolation} (found in referenced script: ${scriptPath})`
    }
  }
  return null
}

export function evaluateWindowsHeadlessCommandPolicy(toolName, rawArgs, { cwd = '', platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32' || env?.DSBOT_ALLOW_VISIBLE_CONSOLE === '1') return undefined
  if (typeof toolName !== 'string' || !SHELL_TOOL_NAMES.has(toolName.trim().toLowerCase())) return undefined
  const command = extractCommandString(rawArgs)
  if (!command || !command.trim()) return undefined
  const baseCwd = typeof cwd === 'string' && cwd.trim() !== ''
    ? cwd
    : (typeof rawArgs?.cwd === 'string' && rawArgs.cwd.trim() !== '' ? rawArgs.cwd : process.cwd())
  const isCmdTool = toolName.trim().toLowerCase() === 'cmd'
  const violation = inspectCommandOrScript(command, baseCwd, { isBatch: isCmdTool })
  if (!violation) return undefined
  return `${HEADLESS_RECIPE_GUIDE}\nReason: ${violation}`
}
