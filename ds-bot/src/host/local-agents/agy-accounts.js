// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Dual-account vault, zero-window CredMan hot-swap, external login sentinel, and
// serialized 429 quota auto-failover for native Antigravity (`local-antigravity`).
//
// Security & runtime invariants:
//  - Never stores plaintext OAuth tokens or unmasked emails in `state.json`, logs,
//    or diagnostics.
//  - Snapshots in `<home>/agy-accounts.dpapi.json` encrypt the raw CredMan payload
//    with Windows DPAPI (`CryptProtectData`, CurrentUser scope + app entropy).
//  - Uses a single lazy zero-window (`windowsHide: true`) Python ctypes stdio pipe
//    worker on Windows so Electron 40's V8 memory cage is never exposed to external
//    FFI buffers, while keeping per-check latency sub-millisecond with zero spawn churn.
//  - Account identity is derived via SHA-256 of normalized `id_token_email` so
//    routine OAuth token refreshes on the same account never trigger false swaps,
//    while refreshing the encrypted slot snapshot silently in the background.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { replaceFile } from '../files.js'
import { findEngineExecutable } from './discover.js'

const CRED_PERSIST_LOCAL_MACHINE = 2
const VAULT_FILE = 'agy-accounts.dpapi.json'
const SLOTS = ['A', 'B']
const DEFAULT_QUOTA_COOLDOWN_MS = 60_000
const MAX_PARSED_QUOTA_COOLDOWN_MS = 6 * 60 * 60_000

// Parse real quota reset duration (e.g. "Resets in 1h9m47s" / "Resets in 55m17s") so two
// concurrently exhausted slots do not ping-pong every 60s and disrupt active sibling seats.
const DURATION_CLAUSE_RE = /\b(?:resets|try again)\s+in\s+((?:\d+\s*(?:weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?)+)/i
const DURATION_PART_RE = /(\d+)\s*(weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi

function parseRelativeDurationMs(text) {
  const clause = DURATION_CLAUSE_RE.exec(text)
  if (!clause) return 0
  let totalMs = 0
  let matched = false
  DURATION_PART_RE.lastIndex = 0
  for (const part of clause[1].matchAll(DURATION_PART_RE)) {
    const qty = Number(part[1])
    if (!Number.isFinite(qty) || qty < 0) continue
    matched = true
    const u = part[2].toLowerCase()
    if (u.startsWith('w')) totalMs += qty * 7 * 86_400_000
    else if (u.startsWith('d')) totalMs += qty * 86_400_000
    else if (u.startsWith('h')) totalMs += qty * 3_600_000
    else if (u.startsWith('m')) totalMs += qty * 60_000
    else totalMs += qty * 1_000
  }
  return matched && Number.isFinite(totalMs) && totalMs > 0 ? totalMs : 0
}

export function parseQuotaCooldownMs(detail, fallbackMs = DEFAULT_QUOTA_COOLDOWN_MS) {
  if (typeof detail !== 'string' || !detail) return fallbackMs
  const totalMs = parseRelativeDurationMs(detail)
  if (totalMs <= 0) return fallbackMs
  return Math.max(fallbackMs, Math.min(totalMs, MAX_PARSED_QUOTA_COOLDOWN_MS))
}
const WATCH_INTERVAL_MS = 3_000

const sha16 = value => createHash('sha256').update(value).digest('hex').slice(0, 16)

export function maskAccountEmail(email, fallbackHash = '') {
  if (typeof email !== 'string' || !email.includes('@')) {
    return fallbackHash ? `#${String(fallbackHash).slice(0, 6)}` : ''
  }
  const [local, domain] = email.trim().split('@')
  if (!local || !domain) return fallbackHash ? `#${String(fallbackHash).slice(0, 6)}` : ''
  const maskedLocal = local.length <= 2
    ? `${local[0] ?? '*'}***`
    : `${local.slice(0, 2)}***${local.slice(-1)}`
  return `${maskedLocal}@${domain}`
}

function emailOf(blob) {
  try {
    const value = JSON.parse(blob.toString('utf8'))?.id_token_email
    if (typeof value === 'string') return value.trim().toLowerCase()
  } catch {
    // 旧格式不含可显示的邮箱，仍以原有摘要识别。
  }
  return ''
}

const validEmail = email => typeof email === 'string' && email.length <= 254 && /^[^\s@<>]+@[^\s@<>]+$/.test(email)

// 桌面退出后可能留下上次登录名。只认统一会话标记和已有槽位共同确认的身份。
export function desktopAccountReader(profile = homedir(), roaming = process.env.APPDATA) {
  if (!roaming || !isAbsolute(roaming)) return
  const marker = join(profile, '.gemini', 'antigravity-unified-session')
  const storage = join(roaming, 'Antigravity', 'app_storage.json')
  let cached
  return async () => {
    let session
    try { session = await stat(marker) } catch (error) {
      cached = undefined
      return { state: error.code === 'ENOENT' ? 'unavailable' : 'deferred' }
    }
    if (!session.isFile()) return { state: 'unavailable' }
    const info = await stat(storage)
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return { state: 'unavailable' }
    const key = [session.mtimeMs, info.mtimeMs, info.size].join('/')
    if (key === cached?.key) return cached.value
    const settings = JSON.parse(await readFile(storage, 'utf8'))
    const username = settings['agy.onboarding.lastLoginUsername']
    if (username === '' || username === null) return { state: 'signed-out' }
    if (!validEmail(username?.trim?.())) return { state: 'unavailable' }
    const accountId = sha16(`dsbot-agy-acct-v1:${username.trim().toLowerCase()}`)
    const value = { accountId, generation: session.mtimeMs }
    cached = { key, value }
    return value
  }
}

// Strip Desktop unified-login metadata when seeding or auto-enrolling from gemini:antigravity-unified
// into gemini:antigravity; DS Bot never writes back to gemini:antigravity-unified.
export function stripUnifiedCredFields(blob) {
  if (!Buffer.isBuffer(blob) || blob.length === 0) return blob
  try {
    const parsed = JSON.parse(blob.toString('utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && ('unified' in parsed || 'writer_id' in parsed)) {
      const clean = { ...parsed }
      delete clean.unified
      delete clean.writer_id
      return Buffer.from(JSON.stringify(clean), 'utf8')
    }
  } catch {}
  return blob
}

// v18.45.49: detect whether a gemini:antigravity blob carries the exact same OAuth token as the desktop
// unified credential (minted by the Desktop OAuth client, which cannot be refreshed under AGY_UNIFIED_LOGIN=0).
export function credMatchesUnifiedToken(credBlob, unifiedBlob) {
  if (!Buffer.isBuffer(credBlob) || !Buffer.isBuffer(unifiedBlob)) return false
  try {
    const a = JSON.parse(credBlob.toString('utf8'))?.token
    const b = JSON.parse(unifiedBlob.toString('utf8'))?.token
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
    if (typeof a.refresh_token === 'string' && a.refresh_token !== '' && a.refresh_token === b.refresh_token) return true
    if (typeof a.access_token === 'string' && a.access_token !== '' && a.access_token === b.access_token) return true
  } catch {}
  return false
}

// v18.45.51: check whether an Antigravity OAuth blob's access token has expired (within skewMs).
export function isAntigravityTokenExpired(blob, now = Date.now(), skewMs = 60_000) {
  if (!Buffer.isBuffer(blob) || blob.length === 0) return false
  try {
    const expiry = JSON.parse(blob.toString('utf8'))?.token?.expiry
    if (typeof expiry !== 'string' || expiry === '') return false
    const ts = Date.parse(expiry)
    return Number.isFinite(ts) && ts <= now + skewMs
  } catch {
    return false
  }
}

export function parseCredentialIdentity(blob) {
  if (!Buffer.isBuffer(blob) || blob.length === 0) return undefined
  const blobHash = sha16(blob)
  const email = emailOf(blob)
  const accountId = sha16(`dsbot-agy-acct-v1:${email || blobHash}`)
  const mask = maskAccountEmail(email, accountId)
  return { accountId, blobHash, mask, hasEmail: email !== '' }
}

const PYTHON_WIN32_WORKER = `
import base64, ctypes, ctypes.wintypes as wt, json, sys

TARGET = 'gemini:antigravity'
TARGET_UNIFIED = 'gemini:antigravity-unified'
ENTROPY = b'ds-bot-agy-account-slot-v1'

class FILETIME(ctypes.Structure):
    _fields_ = [('dwLowDateTime', wt.DWORD), ('dwHighDateTime', wt.DWORD)]

class CREDENTIALW(ctypes.Structure):
    _fields_ = [
        ('Flags', wt.DWORD),
        ('Type', wt.DWORD),
        ('TargetName', wt.LPWSTR),
        ('Comment', wt.LPWSTR),
        ('LastWritten', FILETIME),
        ('CredentialBlobSize', wt.DWORD),
        ('CredentialBlob', ctypes.POINTER(ctypes.c_ubyte)),
        ('Persist', wt.DWORD),
        ('AttributeCount', wt.DWORD),
        ('Attributes', ctypes.c_void_p),
        ('TargetAlias', wt.LPWSTR),
        ('UserName', wt.LPWSTR),
    ]

class DATA_BLOB(ctypes.Structure):
    _fields_ = [('cbData', wt.DWORD), ('pbData', ctypes.POINTER(ctypes.c_ubyte))]

adv = ctypes.WinDLL('advapi32', use_last_error=True)
cry = ctypes.WinDLL('crypt32', use_last_error=True)
k32 = ctypes.WinDLL('kernel32', use_last_error=True)

adv.CredReadW.argtypes = [wt.LPCWSTR, wt.DWORD, wt.DWORD, ctypes.POINTER(ctypes.POINTER(CREDENTIALW))]
adv.CredReadW.restype = wt.BOOL
adv.CredWriteW.argtypes = [ctypes.POINTER(CREDENTIALW), wt.DWORD]
adv.CredWriteW.restype = wt.BOOL
adv.CredFree.argtypes = [ctypes.c_void_p]
adv.CredDeleteW.argtypes = [wt.LPCWSTR, wt.DWORD, wt.DWORD]
adv.CredDeleteW.restype = wt.BOOL

cry.CryptProtectData.argtypes = [ctypes.POINTER(DATA_BLOB), wt.LPCWSTR, ctypes.POINTER(DATA_BLOB), ctypes.c_void_p, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(DATA_BLOB)]
cry.CryptProtectData.restype = wt.BOOL
cry.CryptUnprotectData.argtypes = [ctypes.POINTER(DATA_BLOB), ctypes.c_void_p, ctypes.POINTER(DATA_BLOB), ctypes.c_void_p, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(DATA_BLOB)]
cry.CryptUnprotectData.restype = wt.BOOL
k32.LocalFree.argtypes = [ctypes.c_void_p]
k32.LocalFree.restype = ctypes.c_void_p

def make_blob(raw):
    arr = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
    return DATA_BLOB(len(raw), ctypes.cast(arr, ctypes.POINTER(ctypes.c_ubyte))), arr

ent_blob, _ent_keep = make_blob(ENTROPY)

def do_read(target=TARGET):
    pcred = ctypes.POINTER(CREDENTIALW)()
    ok = adv.CredReadW(target, 1, 0, ctypes.byref(pcred))
    if not ok or not pcred:
        return None
    try:
        c = pcred.contents
        if c.CredentialBlobSize <= 0 or c.CredentialBlobSize > 65536 or not c.CredentialBlob:
            return None
        raw = ctypes.string_at(c.CredentialBlob, c.CredentialBlobSize)
        return {
            'blobB64': base64.b64encode(raw).decode('ascii'),
            'userName': c.UserName or 'antigravity',
            'persist': int(c.Persist) or 2,
        }
    finally:
        adv.CredFree(pcred)

def do_write(blob_b64, user_name, persist):
    raw = base64.b64decode(blob_b64)
    arr = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
    cred = CREDENTIALW()
    cred.Flags = 0
    cred.Type = 1
    cred.TargetName = TARGET
    cred.Comment = None
    cred.CredentialBlobSize = len(raw)
    cred.CredentialBlob = ctypes.cast(arr, ctypes.POINTER(ctypes.c_ubyte))
    cred.Persist = int(persist) or 2
    cred.AttributeCount = 0
    cred.Attributes = None
    cred.TargetAlias = None
    cred.UserName = user_name or 'antigravity'
    if not adv.CredWriteW(ctypes.byref(cred), 0):
        raise RuntimeError(f'CredWriteW failed ({ctypes.get_last_error()})')
    return True

def do_protect(plain_b64):
    raw = base64.b64decode(plain_b64)
    in_b, _keep = make_blob(raw)
    out_b = DATA_BLOB()
    if not cry.CryptProtectData(ctypes.byref(in_b), None, ctypes.byref(ent_blob), None, None, 1, ctypes.byref(out_b)):
        raise RuntimeError(f'CryptProtectData failed ({ctypes.get_last_error()})')
    try:
        cipher = ctypes.string_at(out_b.pbData, out_b.cbData)
        return base64.b64encode(cipher).decode('ascii')
    finally:
        k32.LocalFree(out_b.pbData)

def do_unprotect(cipher_b64):
    raw = base64.b64decode(cipher_b64)
    in_b, _keep = make_blob(raw)
    out_b = DATA_BLOB()
    if not cry.CryptUnprotectData(ctypes.byref(in_b), None, ctypes.byref(ent_blob), None, None, 1, ctypes.byref(out_b)):
        raise RuntimeError(f'CryptUnprotectData failed ({ctypes.get_last_error()})')
    try:
        plain = ctypes.string_at(out_b.pbData, out_b.cbData)
        return base64.b64encode(plain).decode('ascii')
    finally:
        k32.LocalFree(out_b.pbData)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req_id = None
    try:
        msg = json.loads(line)
        req_id = msg.get('id')
        op = msg.get('op')
        if op == 'read':
            res = do_read(TARGET)
        elif op == 'read_unified':
            res = do_read(TARGET_UNIFIED)
        elif op == 'write':
            res = do_write(msg['blobB64'], msg.get('userName') or 'antigravity', msg.get('persist') or 2)
        elif op == 'protect':
            res = do_protect(msg['dataB64'])
        elif op == 'unprotect':
            res = do_unprotect(msg['dataB64'])
        elif op == 'delete':
            res = bool(adv.CredDeleteW(TARGET, 1, 0))
        else:
            raise ValueError(f'Unknown op: {op}')
        sys.stdout.write(json.dumps({'id': req_id, 'ok': True, 'result': res}) + '\\n')
    except Exception as exc:
        sys.stdout.write(json.dumps({'id': req_id, 'ok': False, 'error': str(exc)}) + '\\n')
    sys.stdout.flush()
`

function resolvePythonExe() {
  for (const candidate of [process.env.PYTHON_EXE, 'C:/Python314/python.exe']) {
    if (typeof candidate === 'string' && isAbsolute(candidate) && existsSync(candidate)) return candidate
  }
  return findEngineExecutable({ command: 'python' }) ?? undefined
}

export function createWin32CredBackend(pythonExe = resolvePythonExe()) {
  if (process.platform !== 'win32' || !pythonExe) return null
  let child
  let rl
  let nextId = 1
  let disposed = false
  const pending = new Map()

  const failAll = (err) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    pending.clear()
  }

  const ensureChild = () => {
    if (disposed) throw new Error('Antigravity credential backend is disposed')
    if (child && child.exitCode === null && !child.killed && child.stdin?.writable) return child
    child = spawn(pythonExe, ['-I', '-B', '-u', '-c', PYTHON_WIN32_WORKER], {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    child.unref?.()
    rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      const entry = pending.get(msg?.id)
      if (!entry) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error || 'Credential bridge operation failed'))
    })
    const onGone = () => {
      if (rl) { try { rl.close() } catch {} rl = undefined }
      child = undefined
      failAll(new Error('Antigravity credential helper exited'))
    }
    child.once('exit', onGone)
    child.once('error', onGone)
    child.stdin.on('error', () => {})
    return child
  }

  const request = (payload, timeoutMs = 5_000) => new Promise((resolve, reject) => {
    let proc
    try { proc = ensureChild() } catch (err) { reject(err); return }
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Antigravity credential op ${payload.op} timed out`))
    }, timeoutMs)
    timer.unref?.()
    pending.set(id, { resolve, reject, timer })
    proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
  })

  return {
    async readCred() {
      const res = await request({ op: 'read' })
      if (!res || typeof res.blobB64 !== 'string') return null
      return {
        blob: Buffer.from(res.blobB64, 'base64'),
        userName: res.userName || 'antigravity',
        persist: Number(res.persist) || CRED_PERSIST_LOCAL_MACHINE,
      }
    },
    async readUnifiedCred() {
      const res = await request({ op: 'read_unified' })
      if (!res || typeof res.blobB64 !== 'string') return null
      return {
        blob: Buffer.from(res.blobB64, 'base64'),
        userName: res.userName || 'antigravity',
        persist: Number(res.persist) || CRED_PERSIST_LOCAL_MACHINE,
      }
    },
    async writeCred({ blob, userName = 'antigravity', persist = CRED_PERSIST_LOCAL_MACHINE }) {
      if (!Buffer.isBuffer(blob) || blob.length === 0) throw new Error('Invalid Antigravity credential payload')
      await request({ op: 'write', blobB64: blob.toString('base64'), userName, persist })
    },
    async deleteCred() {
      return Boolean(await request({ op: 'delete' }))
    },
    async protect(plainBuf) {
      const b64 = await request({ op: 'protect', dataB64: plainBuf.toString('base64') })
      return Buffer.from(b64, 'base64')
    },
    async unprotect(cipherBuf) {
      const b64 = await request({ op: 'unprotect', dataB64: cipherBuf.toString('base64') })
      return Buffer.from(b64, 'base64')
    },
    dispose() {
      disposed = true
      failAll(new Error('disposed'))
      if (rl) { try { rl.close() } catch {} rl = undefined }
      if (child) {
        try { child.stdin?.end() } catch {}
        try { child.kill() } catch {}
        child = undefined
      }
    },
  }
}

// v18.45.53: sign one Antigravity account into DS Bot's own CLI credential through the official ACP
// `authenticate` method. agy opens the system browser for Google sign-in; no console window is shown.
export function runAgyCliLogin({ bin, env, cwd, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!bin) { reject(new Error('Antigravity CLI (agy) is not installed')); return }
    let child
    try {
      child = spawn(bin, ['acp'], { cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (error) { reject(error); return }
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let done = false
    const stop = () => {
      try { rl.close() } catch {}
      try { child.stdin.end() } catch {}
      try { child.kill() } catch {}
    }
    const finish = (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (error) { stop(); reject(error); return }
      // Give agy a moment to flush the credential before the process is closed.
      setTimeout(() => { stop(); resolve() }, 750).unref?.()
    }
    const timer = setTimeout(() => finish(new Error('Antigravity sign-in timed out. Finish the browser sign-in within 3 minutes and try again.')), timeoutMs)
    timer.unref?.()
    child.once('error', error => finish(error))
    child.once('exit', () => finish(new Error('Antigravity CLI exited before sign-in completed')))
    child.stdin.on('error', () => {})
    rl.on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg?.id === 1) {
        if (msg.error) { finish(new Error(msg.error.message || 'Antigravity initialize failed')); return }
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'oauth-personal' } }) + '\n')
      } else if (msg?.id === 2) {
        if (msg.error) finish(new Error(msg.error.message || 'Antigravity sign-in failed'))
        else finish()
      }
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } }) + '\n')
  })
}

export class AgyAccountManager {
  constructor({
    home,
    backend = createWin32CredBackend(),
    desktopAccount,
    canFollow = () => true,
    onAccountChanged,
    onError,
    quotaCooldownMs = DEFAULT_QUOTA_COOLDOWN_MS,
    watchIntervalMs = WATCH_INTERVAL_MS,
    now = () => Date.now(),
    followDesktop = true,
    loginRunner,
  } = {}) {
    this.vaultPath = typeof home === 'string' && home ? join(home, VAULT_FILE) : undefined
    this.backend = backend
    this.desktopAccount = desktopAccount
    this.canFollow = canFollow
    this.onAccountChanged = onAccountChanged
    this.onError = onError
    this.quotaCooldownMs = quotaCooldownMs
    this.watchIntervalMs = watchIntervalMs
    this.now = now
    // v18.45.53: when false (DS Bot app), the account follows only Settings choices and quota failover.
    this.followDesktopLogin = followDesktop !== false
    this.loginRunner = loginRunner
    this.slots = { A: null, B: null }
    this.cooldownUntil = new Map() // accountId -> timestamp
    this.followedLogin = null
    this.manualOverrideDesktopId = null
    this.preferredSlot = null
    this.preferredAccountId = null
    this.activeAccountId = null
    this.activeMask = ''
    this.activeSlot = null
    this.signedIn = null
    this.initialized = false
    this.disposed = false
    this.opChain = Promise.resolve()
    this.savingVault = Promise.resolve()
    this.timer = undefined
    this.loadVaultSync()
  }

  supported() {
    return this.backend !== null && this.backend !== undefined
  }

  serialized(fn) {
    const run = this.opChain.then(fn, fn)
    this.opChain = run.then(() => undefined, () => undefined)
    return run
  }

  loadVaultSync() {
    if (!this.vaultPath || !existsSync(this.vaultPath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.vaultPath, 'utf8'))
      if (parsed?.version !== 1 || typeof parsed.slots !== 'object' || parsed.slots === null) return
      for (const slot of SLOTS) {
        const entry = parsed.slots[slot]
        if (entry && typeof entry.accountId === 'string' && typeof entry.dpapiB64 === 'string' && entry.dpapiB64 !== '') {
          this.slots[slot] = {
            slot,
            accountId: entry.accountId,
            blobHash: typeof entry.blobHash === 'string' ? entry.blobHash : '',
            mask: typeof entry.mask === 'string' ? entry.mask : `#${entry.accountId.slice(0, 6)}`,
            savedAt: Number.isFinite(entry.savedAt) ? entry.savedAt : 0,
            dpapiB64: entry.dpapiB64,
            ...(entry.tokenOrigin === 'cli' || entry.tokenOrigin === 'unified' ? { tokenOrigin: entry.tokenOrigin } : {}),
          }
        }
      }
      this.followedLogin = typeof parsed.followedLogin === 'string' && parsed.followedLogin ? parsed.followedLogin : null
      this.manualOverrideDesktopId = typeof parsed.manualOverrideDesktopId === 'string' && parsed.manualOverrideDesktopId
        ? parsed.manualOverrideDesktopId
        : null
      const prefSlot = SLOTS.includes(parsed.preferredSlot) ? parsed.preferredSlot : null
      const prefId = typeof parsed.preferredAccountId === 'string' && parsed.preferredAccountId ? parsed.preferredAccountId : null
      if (prefSlot && prefId && this.slots[prefSlot]?.accountId === prefId) {
        this.preferredSlot = prefSlot
        this.preferredAccountId = prefId
      } else {
        this.preferredSlot = null
        this.preferredAccountId = null
      }
      if (parsed.cooldowns && typeof parsed.cooldowns === 'object' && !Array.isArray(parsed.cooldowns)) {
        const now = this.now()
        for (const [accId, until] of Object.entries(parsed.cooldowns)) {
          if (typeof accId === 'string' && accId !== '' && Number.isFinite(until) && until > now) {
            this.cooldownUntil.set(accId, until)
          }
        }
      }
    } catch {
      // Corrupt vault file is ignored safely; fresh snapshots rebuild it.
    }
  }

  persistVault() {
    if (!this.vaultPath || this.disposed) return Promise.resolve()
    const now = this.now()
    const cooldowns = {}
    for (const [accId, until] of this.cooldownUntil) {
      if (typeof accId === 'string' && accId !== '' && Number.isFinite(until) && until > now) {
        cooldowns[accId] = until
      }
    }
    const snapshot = JSON.stringify({
      version: 1,
      updatedAt: now,
      slots: this.slots,
      preferredSlot: this.preferredSlot ?? null,
      preferredAccountId: this.preferredAccountId ?? null,
      followedLogin: this.followedLogin ?? null,
      manualOverrideDesktopId: this.manualOverrideDesktopId ?? null,
      ...(Object.keys(cooldowns).length > 0 ? { cooldowns } : {}),
    }, null, 2)
    const write = async () => {
      if (this.disposed) return
      mkdirSync(dirname(this.vaultPath), { recursive: true, mode: 0o700 })
      const temp = `${this.vaultPath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, snapshot, { encoding: 'utf8', mode: 0o600 })
        if (this.disposed) {
          await rm(temp, { force: true }).catch(() => {})
          return
        }
        await replaceFile(temp, this.vaultPath)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {})
        if (!this.disposed) this.onError?.('persistVault', error)
        throw error
      }
    }
    const next = this.savingVault.then(write, write).catch(() => {})
    this.savingVault = next
    return next
  }

  async encryptCredSnapshot(cred, identity, { tokenOrigin } = {}) {
    const envelope = Buffer.from(JSON.stringify({
      version: 1,
      userName: cred.userName || 'antigravity',
      persist: cred.persist || CRED_PERSIST_LOCAL_MACHINE,
      blobB64: cred.blob.toString('base64'),
    }), 'utf8')
    const cipher = await this.backend.protect(envelope)
    return {
      accountId: identity.accountId,
      blobHash: identity.blobHash,
      mask: identity.mask,
      savedAt: this.now(),
      dpapiB64: cipher.toString('base64'),
      ...(tokenOrigin === 'cli' || tokenOrigin === 'unified' ? { tokenOrigin } : {}),
    }
  }

  async decryptSlotSnapshot(entry) {
    const cipher = Buffer.from(entry.dpapiB64, 'base64')
    const plainBuf = await this.backend.unprotect(cipher)
    const plain = JSON.parse(plainBuf.toString('utf8'))
    if (plain?.version !== 1 || typeof plain.blobB64 !== 'string' || plain.blobB64 === '') {
      throw new Error('Stored Antigravity slot snapshot is invalid')
    }
    const blob = Buffer.from(plain.blobB64, 'base64')
    const identity = parseCredentialIdentity(blob)
    if (!identity || identity.accountId !== entry.accountId) {
      throw new Error('Stored Antigravity slot identity mismatch')
    }
    return {
      blob,
      userName: typeof plain.userName === 'string' ? plain.userName : 'antigravity',
      persist: Number(plain.persist) || CRED_PERSIST_LOCAL_MACHINE,
      identity,
    }
  }

  slotOfAccount(accountId) {
    if (!accountId) return null
    for (const slot of SLOTS) {
      if (this.slots[slot]?.accountId === accountId) return slot
    }
    return null
  }

  async syncFromSystemInternal({ notify = true } = {}) {
    if (!this.supported() || this.disposed) return this.statusView()
    let cred = null
    try {
      cred = await this.backend.readCred()
      this.readFailed = false
    } catch {
      this.readFailed = true
      this.desktopState = 'unavailable'
      return this.statusView()
    }
    if (this.disposed) return this.statusView()
    const prevAccountId = this.activeAccountId
    const wasInitialized = this.initialized
    this.initialized = true

    const unifiedCred = typeof this.backend.readUnifiedCred === 'function'
      ? await this.backend.readUnifiedCred().catch(() => null)
      : null
    // v18.45.48: remember which account the desktop unified login currently holds (null when there is none).
    if (typeof this.backend.readUnifiedCred === 'function') {
      this.unifiedAccountId = unifiedCred ? (parseCredentialIdentity(stripUnifiedCredFields(unifiedCred.blob))?.accountId ?? null) : null
    }
    if (!cred && unifiedCred && this.followDesktopLogin) {
      const cleanBlob = stripUnifiedCredFields(unifiedCred.blob)
      const unifiedIdentity = parseCredentialIdentity(cleanBlob)
      if (unifiedIdentity) {
        const seeded = {
          blob: cleanBlob,
          userName: 'antigravity',
          persist: Number(unifiedCred.persist) || CRED_PERSIST_LOCAL_MACHINE,
        }
        try {
          await this.backend.writeCred(seeded)
          cred = seeded
        } catch (error) {
          this.onError?.('seedFromUnified', error)
        }
      }
    }

    if (!cred) {
      this.signedIn = null
      this.activeAccountId = null
      this.activeMask = ''
      this.activeSlot = null
      return this.statusView()
    }

    let identity = parseCredentialIdentity(cred.blob)
    if (!identity) {
      this.readFailed = true
      this.signedIn = null
      return this.statusView()
    }

    let dirty = false
    let brandNewExternalLogin = false
    const credOrigin = unifiedCred && credMatchesUnifiedToken(cred.blob, unifiedCred.blob) ? 'unified' : 'cli'
    const canOverwriteSlot = (existingSlot, nextOrigin) => !existingSlot || !(existingSlot.tokenOrigin === 'cli' && nextOrigin === 'unified')
    const desktopUnifiedSwitchedHere = Boolean(
      this.followDesktopLogin
      && this.unifiedAccountId
      && this.unifiedAccountId === identity.accountId
      && this.manualOverrideDesktopId !== identity.accountId,
    )
    const preferredEntry = this.preferredSlot ? this.slots[this.preferredSlot] : null
    if (this.preferredSlot !== null && this.preferredAccountId !== null
      && preferredEntry?.accountId === this.preferredAccountId
      && identity.accountId !== this.preferredAccountId) {
      const incomingSlot = this.slotOfAccount(identity.accountId)
      if (desktopUnifiedSwitchedHere) {
        // v18.45.49: the user actively switched accounts in Antigravity Desktop (both gemini:antigravity-unified
        // and gemini:antigravity now carry the new account, and no manual override blocks it). Accept the switch
        // instead of overwriting gemini:antigravity back to an expired previous slot.
        brandNewExternalLogin = true
      } else if (incomingSlot !== null) {
        // Guard against retiring/in-flight agy.exe workers writing an inactive slot's refreshed
        // OAuth token back into gemini:antigravity (or CredMan drifting across restarts):
        // preserve the refreshed token in its own inactive slot, then immediately re-assert
        // the user's authoritative preferred slot without firing a spurious external-login switch.
        if (this.slots[incomingSlot].blobHash !== identity.blobHash && canOverwriteSlot(this.slots[incomingSlot], credOrigin)) {
          try {
            this.slots[incomingSlot] = { slot: incomingSlot, ...(await this.encryptCredSnapshot(cred, identity, { tokenOrigin: credOrigin })) }
            dirty = true
          } catch (error) {
            this.onError?.('encryptCredSnapshot', error)
          }
        }
        try {
          const restored = await this.decryptSlotSnapshot(preferredEntry)
          await this.backend.writeCred(restored)
          cred = { blob: restored.blob, userName: restored.userName, persist: restored.persist }
          identity = restored.identity
        } catch (error) {
          this.onError?.('restorePreferredSlot', error)
        }
      } else if (this.followDesktopLogin) {
        brandNewExternalLogin = true
      } else {
        // v18.45.53: manual-only mode never adopts an account written from outside DS Bot.
        try {
          const restored = await this.decryptSlotSnapshot(preferredEntry)
          await this.backend.writeCred(restored)
          cred = { blob: restored.blob, userName: restored.userName, persist: restored.persist }
          identity = restored.identity
        } catch (error) {
          this.onError?.('restorePreferredSlot', error)
        }
      }
    }

    this.signedIn = true
    this.activeAccountId = identity.accountId
    this.activeMask = identity.mask

    let matchedSlot = this.slotOfAccount(identity.accountId)
    if (matchedSlot !== null) {
      const existing = this.slots[matchedSlot]
      if (existing.blobHash !== identity.blobHash && canOverwriteSlot(existing, credOrigin)) {
        try {
          this.slots[matchedSlot] = { slot: matchedSlot, ...(await this.encryptCredSnapshot(cred, identity, { tokenOrigin: credOrigin })) }
          dirty = true
        } catch (error) {
          this.onError?.('encryptCredSnapshot', error)
        }
      }
    } else {
      const emptySlot = SLOTS.find(slot => this.slots[slot] === null)
      if (emptySlot !== undefined) {
        try {
          this.slots[emptySlot] = { slot: emptySlot, ...(await this.encryptCredSnapshot(cred, identity, { tokenOrigin: credOrigin })) }
          matchedSlot = emptySlot
          dirty = true
        } catch (error) {
          this.onError?.('encryptCredSnapshot', error)
        }
      }
    }
    if (brandNewExternalLogin) {
      this.preferredSlot = matchedSlot
      this.preferredAccountId = identity.accountId
      dirty = true
    }
    if (unifiedCred && this.followDesktopLogin) {
      const cleanUnifiedBlob = stripUnifiedCredFields(unifiedCred.blob)
      const unifiedIdentity = parseCredentialIdentity(cleanUnifiedBlob)
      if (unifiedIdentity) {
        const existingUnifiedSlot = this.slotOfAccount(unifiedIdentity.accountId)
        const unifiedSnap = {
          blob: cleanUnifiedBlob,
          userName: 'antigravity',
          persist: Number(unifiedCred.persist) || CRED_PERSIST_LOCAL_MACHINE,
        }
        if (existingUnifiedSlot === null) {
          const emptySlot = SLOTS.find(slot => this.slots[slot] === null)
          if (emptySlot !== undefined) {
            try {
              this.slots[emptySlot] = { slot: emptySlot, ...(await this.encryptCredSnapshot(unifiedSnap, unifiedIdentity, { tokenOrigin: 'unified' })) }
              dirty = true
            } catch (error) {
              this.onError?.('enrollUnifiedSlot', error)
            }
          }
        } else if (this.slots[existingUnifiedSlot].blobHash !== unifiedIdentity.blobHash
            && canOverwriteSlot(this.slots[existingUnifiedSlot], 'unified')) {
          // Keep a unified-origin slot fresh when Desktop refreshes/switches, while never overwriting a true CLI slot.
          try {
            this.slots[existingUnifiedSlot] = { slot: existingUnifiedSlot, ...(await this.encryptCredSnapshot(unifiedSnap, unifiedIdentity, { tokenOrigin: 'unified' })) }
            dirty = true
          } catch (error) {
            this.onError?.('refreshUnifiedSlot', error)
          }
        }
      }
    }
    this.activeSlot = matchedSlot
    if (dirty) await this.persistVault()

    if (notify && wasInitialized && prevAccountId !== identity.accountId) {
      this.cooldownUntil.delete(identity.accountId)
      try {
        await this.onAccountChanged?.({
          previousAccountId: prevAccountId,
          accountId: identity.accountId,
          slot: matchedSlot,
          reason: 'external-login',
        })
      } catch {}
    }
    return this.statusView()
  }

  async followDesktop() {
    if (!this.desktopAccount || this.disposed || this.readFailed) return
    const desktop = await this.desktopAccount().catch(() => ({ state: 'unavailable' }))
    const id = desktop.accountId
    const slot = this.slotOfAccount(id)
    this.desktopSlot = slot
    this.desktopState = desktop.state ?? (slot ? 'matched' : 'unmatched')
    if (!slot || this.disposed) {
      this.pendingLogin = null
      return
    }
    const login = id + '/' + desktop.generation
    if (id === this.activeAccountId) {
      const changed = this.followedLogin !== login || this.manualOverrideDesktopId !== null
      this.followedLogin = login
      this.manualOverrideDesktopId = null
      this.pendingLogin = null
      this.failedLogin = null
      if (changed) await this.persistVault()
      return
    }
    // 同一次登录或手动覆盖同一桌面账号期间（含桌面端重启刷新标记时间戳）持续生效；
    // 仅当 CLI 未登录或桌面端真正更换为另一账号时才跟随切换。
    if (this.activeAccountId && (this.followedLogin === login || this.manualOverrideDesktopId === id)) {
      if (this.followedLogin !== login) {
        this.followedLogin = login
        await this.persistVault()
      }
      this.pendingLogin = null
      return
    }
    if (this.failedLogin === login || (!this.activeAccountId && this.restoredLogin === login)) {
      this.desktopState = 'sign-in-required'
      return
    }
    const unifiedConfirmed = typeof this.unifiedAccountId === 'string' && this.unifiedAccountId === id
    if (this.pendingLogin !== login) {
      this.pendingLogin = login
      if (!unifiedConfirmed) {
        this.desktopState = 'switching'
        return
      }
    }
    if (!this.canFollow() || (this.cooldownUntil.get(id) ?? 0) > this.now()) {
      this.desktopState = 'deferred'
      return
    }
    try {
      await this.switchToSlotInternal(slot, { reason: 'desktop-login' })
      if (this.activeAccountId !== id) {
        this.desktopState = 'deferred'
        return
      }
      this.restoredLogin = login
      this.followedLogin = login
      this.manualOverrideDesktopId = null
      this.pendingLogin = null
      this.desktopState = 'matched'
      await this.persistVault()
    } catch {
      this.failedLogin = login
      this.desktopState = 'sign-in-required'
      this.onError?.('desktopLogin', new Error('Desktop account switch failed'))
    }
  }

  syncFromSystem(options) {
    return this.serialized(async () => {
      await this.syncFromSystemInternal(options)
      await this.followDesktop()
      return this.statusView()
    })
  }

  // 邮箱只加入本机设置页这一次响应，永远不回填到槽位或共享状态。
  settingsView() {
    return this.serialized(async () => {
      const view = this.statusView()
      for (const slot of view.slots) {
        if (!slot.saved) continue
        try {
          const snapshot = await this.decryptSlotSnapshot(this.slots[slot.slot])
          const email = emailOf(snapshot.blob)
          if (validEmail(email)) slot.email = email
        } catch {
          this.onError?.('slotIdentity', new Error('Could not verify the saved account'))
        }
      }
      return view
    })
  }

  saveCurrentToSlot(slot) {
    return this.serialized(async () => {
      if (!SLOTS.includes(slot)) throw new Error('Slot must be A or B')
      if (!this.supported()) throw new Error('Antigravity slot switching requires Windows Credential Manager')
      let cred = await this.backend.readCred()
      if (!cred && typeof this.backend.readUnifiedCred === 'function') {
        const unifiedCred = await this.backend.readUnifiedCred().catch(() => null)
        if (unifiedCred) {
          const cleanBlob = stripUnifiedCredFields(unifiedCred.blob)
          if (parseCredentialIdentity(cleanBlob)) {
            const seeded = {
              blob: cleanBlob,
              userName: 'antigravity',
              persist: Number(unifiedCred.persist) || CRED_PERSIST_LOCAL_MACHINE,
            }
            await this.backend.writeCred(seeded)
            cred = seeded
          }
        }
      }
      if (!cred) throw new Error('Antigravity is not currently signed in; run agy acp --login first')
      const identity = parseCredentialIdentity(cred.blob)
      if (!identity) throw new Error('Current Antigravity credential could not be parsed')
      const other = slot === 'A' ? 'B' : 'A'
      if (this.slots[other]?.accountId === identity.accountId) {
        this.slots[other] = null
      }
      this.slots[slot] = { slot, ...(await this.encryptCredSnapshot(cred, identity)) }
      this.signedIn = true
      this.activeAccountId = identity.accountId
      this.activeMask = identity.mask
      this.activeSlot = slot
      if (this.preferredAccountId === identity.accountId) {
        this.preferredSlot = slot
      }
      this.initialized = true
      await this.persistVault()
      return this.statusView()
    })
  }

  clearSlot(slot) {
    return this.serialized(async () => {
      if (!SLOTS.includes(slot)) throw new Error('Slot must be A or B')
      this.slots[slot] = null
      if (this.preferredSlot === slot) {
        this.preferredSlot = null
        this.preferredAccountId = null
      }
      if (this.activeSlot === slot) this.activeSlot = this.slotOfAccount(this.activeAccountId)
      await this.persistVault()
      return this.statusView()
    })
  }

  async switchToSlotInternal(slot, { reason = 'manual-switch' } = {}) {
    if (!SLOTS.includes(slot)) throw new Error('Slot must be A or B')
    if (!this.supported()) throw new Error('Antigravity slot switching requires Windows Credential Manager')
    await this.syncFromSystemInternal({ notify: false })
    const target = this.slots[slot]
    if (!target) throw new Error(`Slot ${slot} has no saved Antigravity account yet`)
    const prevAccountId = this.activeAccountId
    const decrypted = await this.decryptSlotSnapshot(target)
    if (reason === 'desktop-login') {
      const current = await this.desktopAccount()
      if (this.readFailed || this.disposed || !this.canFollow() || current.accountId !== target.accountId ||
          this.pendingLogin !== current.accountId + '/' + current.generation) return this.statusView()
    }
    await this.backend.writeCred(decrypted)
    if (reason === 'desktop-login') {
      const confirmed = await this.backend.readCred()
      if (parseCredentialIdentity(confirmed?.blob)?.accountId !== target.accountId) {
        throw new Error('Desktop sign-in was not confirmed')
      }
    }
    this.signedIn = true
    this.activeAccountId = decrypted.identity.accountId
    this.activeMask = decrypted.identity.mask
    this.activeSlot = slot
    this.preferredSlot = slot
    this.preferredAccountId = decrypted.identity.accountId
    this.initialized = true
    if (reason === 'manual-switch') {
      this.cooldownUntil.delete(this.activeAccountId)
    }
    if (prevAccountId !== this.activeAccountId) {
      try {
        await this.onAccountChanged?.({
          previousAccountId: prevAccountId,
          accountId: this.activeAccountId,
          slot,
          reason,
        })
      } catch {}
    }
    return this.statusView()
  }

  switchToSlot(slot, options) {
    return this.serialized(async () => {
      const reason = options?.reason ?? 'manual-switch'
      const result = await this.switchToSlotInternal(slot, options)
      if (this.desktopAccount && !this.disposed) {
        const desktop = await this.desktopAccount().catch(() => undefined)
        if (desktop?.accountId && desktop.generation !== undefined) {
          this.followedLogin = `${desktop.accountId}/${desktop.generation}`
          if (reason === 'manual-switch') {
            this.manualOverrideDesktopId = desktop.accountId !== this.activeAccountId ? desktop.accountId : null
          }
        } else if (reason === 'manual-switch') {
          this.manualOverrideDesktopId = null
        }
      } else if (this.pendingLogin) {
        this.followedLogin = this.pendingLogin
      }
      this.pendingLogin = null
      await this.persistVault()
      return result
    })
  }

  isLoginInProgress() {
    return this.loginInProgress === true
  }

  // v18.45.53: sign an account into a slot with DS Bot's own (refreshable) CLI credential. The previous
  // selection stays active unless it was missing or held an unrefreshable desktop token.
  loginSlot(slot) {
    return this.serialized(async () => {
      if (!SLOTS.includes(slot)) throw new Error('Slot must be A or B')
      if (!this.supported()) throw new Error('Antigravity slot sign-in requires Windows Credential Manager')
      if (typeof this.loginRunner !== 'function') throw new Error('Antigravity sign-in is not available')
      const previousSlot = this.preferredSlot
      const previousEntry = previousSlot ? this.slots[previousSlot] : null
      let restoreTarget = null
      try { restoreTarget = previousEntry ? await this.decryptSlotSnapshot(previousEntry) : null } catch {}
      const before = await this.backend.readCred().catch(() => null)
      const putBack = async () => {
        const target = restoreTarget ?? before
        if (target) await this.backend.writeCred(target).catch(() => {})
      }
      // 标记槽位登录进行中，覆盖 deleteCred() 到凭据写回/回滚全窗口，避免并发模型发现探测空 CredMan 误报 -32000。
      this.loginInProgress = true
      try {
        if (typeof this.backend.deleteCred === 'function') await this.backend.deleteCred().catch(() => {})
        let cred = null
        try {
          await this.loginRunner()
          cred = await this.backend.readCred()
        } catch (error) {
          await putBack()
          throw error
        }
        const identity = cred ? parseCredentialIdentity(cred.blob) : null
        if (!cred || !identity) {
          await putBack()
          throw new Error('Antigravity sign-in was not completed')
        }
        const other = slot === 'A' ? 'B' : 'A'
        if (this.slots[other]?.accountId === identity.accountId) this.slots[other] = null
        this.slots[slot] = { slot, ...(await this.encryptCredSnapshot(cred, identity, { tokenOrigin: 'cli' })) }
        this.cooldownUntil.delete(identity.accountId)
        const keepPrevious = Boolean(restoreTarget && previousSlot && previousSlot !== slot && this.slots[previousSlot]
          && this.slots[previousSlot].accountId === restoreTarget.identity.accountId
          && this.slots[previousSlot].tokenOrigin !== 'unified')
        const prevActive = this.activeAccountId
        if (keepPrevious) {
          await this.backend.writeCred(restoreTarget)
          this.activeAccountId = restoreTarget.identity.accountId
          this.activeMask = restoreTarget.identity.mask
          this.activeSlot = previousSlot
        } else {
          this.activeAccountId = identity.accountId
          this.activeMask = identity.mask
          this.activeSlot = slot
          this.preferredSlot = slot
          this.preferredAccountId = identity.accountId
        }
        this.signedIn = true
        this.initialized = true
        await this.persistVault()
        if (prevActive !== this.activeAccountId) {
          try {
            await this.onAccountChanged?.({ previousAccountId: prevActive, accountId: this.activeAccountId, slot: this.activeSlot, reason: 'manual-switch' })
          } catch {}
        }
        return this.statusView()
      } finally {
        this.loginInProgress = false
      }
    })
  }

  failoverFromAccount(failedAccountId, reasonCode = 'LOCAL_AGENT_QUOTA', detail = '') {
    return this.serialized(async () => {
      if (!this.supported()) return { switched: false, reason: 'unsupported' }
      await this.syncFromSystemInternal({ notify: false })
      const currentId = this.activeAccountId
      if (currentId && failedAccountId && currentId !== failedAccountId) {
        return {
          switched: true,
          alreadySwitched: true,
          accountId: currentId,
          slot: this.activeSlot,
        }
      }
      const now = this.now()
      const isolatedSigninFailure = reasonCode === 'LOCAL_AGENT_SIGNIN'
        && Boolean(currentId && (!this.followDesktopLogin || (this.unifiedAccountId && this.unifiedAccountId !== currentId)))
      if (currentId) {
        const cooldownMs = reasonCode === 'LOCAL_AGENT_QUOTA'
          ? parseQuotaCooldownMs(detail, this.quotaCooldownMs)
          : (reasonCode === 'LOCAL_AGENT_ACCOUNT_PERMISSION' || isolatedSigninFailure)
            ? Math.max(this.quotaCooldownMs, 30 * 60_000)
            : this.quotaCooldownMs
        this.cooldownUntil.set(currentId, now + cooldownMs)
        if (isolatedSigninFailure) {
          const failedSlot = this.slotOfAccount(currentId)
          if (failedSlot && this.slots[failedSlot]) {
            // Mark legacy-unrefreshable snapshot as unified-origin so future 429 failovers skip it while expired.
            this.slots[failedSlot] = { ...this.slots[failedSlot], tokenOrigin: 'unified' }
          }
        }
      }
      if (this.desktopAccount && !this.disposed) {
        const desktop = await this.desktopAccount().catch(() => undefined)
        if (desktop?.accountId && desktop.generation !== undefined) {
          this.followedLogin = `${desktop.accountId}/${desktop.generation}`
        }
      }
      let candidateSlot = null
      let skippedExpiredUnified = false
      for (const slot of SLOTS) {
        const entry = this.slots[slot]
        if (!entry || entry.accountId === currentId) continue
        const until = this.cooldownUntil.get(entry.accountId) ?? 0
        if (until > now) continue
        if (entry.tokenOrigin === 'unified' && (!this.followDesktopLogin || (this.unifiedAccountId && entry.accountId !== this.unifiedAccountId))) {
          try {
            const snap = await this.decryptSlotSnapshot(entry)
            if (isAntigravityTokenExpired(snap.blob, now)) {
              skippedExpiredUnified = true
              continue
            }
          } catch {}
        }
        candidateSlot = slot
        break
      }
      if (!candidateSlot) {
        // v18.45.51: if we failed over into an unrefreshable isolated slot (LOCAL_AGENT_SIGNIN) and the desktop
        // unified slot is still authenticated (only in quota cooldown), restore preferredSlot back to the
        // authenticated slot so seats do not stay stranded in permanent sign-in errors after quota resets.
        const restoreSlot = !isolatedSigninFailure ? null
          : this.followDesktopLogin ? (this.unifiedAccountId ? this.slotOfAccount(this.unifiedAccountId) : null)
            : (SLOTS.find(item => item !== this.activeSlot && this.slots[item] && this.slots[item].tokenOrigin !== 'unified') ?? null)
        if (restoreSlot) {
          const unifiedSlot = restoreSlot
          if (unifiedSlot && unifiedSlot !== this.activeSlot) {
            await this.switchToSlotInternal(unifiedSlot, { reason: 'auto-failover:restore-authenticated-slot' }).catch(() => {})
          }
        }
        await this.persistVault()
        return { switched: false, reason: skippedExpiredUnified ? 'alternate-slot-unified-token-expired' : 'no-healthy-alternate-slot' }
      }
      await this.switchToSlotInternal(candidateSlot, { reason: `auto-failover:${reasonCode}` })
      await this.persistVault()
      return {
        switched: true,
        alreadySwitched: false,
        accountId: this.activeAccountId,
        slot: candidateSlot,
      }
    })
  }

  async ensureCurrentAccountId() {
    await this.syncFromSystem({ notify: true })
    return this.activeAccountId
  }

  cachedAccountId() {
    return this.activeAccountId
  }

  // v18.45.48: isolate agy from the desktop unified login only when that login holds a different account than
  // DS Bot's active slot, or when it is unknown. For the same account the unified login is the one Antigravity
  // serves at full entitlement; forcing the legacy path on a desktop-minted token degrades the catalogue and
  // refuses conversations created before the re-login.
  shouldIsolateUnifiedLogin() {
    const active = this.cachedAccountId()
    if (!active) return false
    if (this.followDesktopLogin === false) return true
    if (typeof this.unifiedAccountId !== 'string' || this.unifiedAccountId === '') return true
    return this.unifiedAccountId !== active
  }

  statusView() {
    const now = this.now()
    return {
      supported: this.supported(),
      signedIn: this.signedIn,
      activeAccountId: this.activeAccountId,
      activeMask: this.activeMask || null,
      activeSlot: this.activeSlot,
      ...(this.followDesktopLogin ? {} : { manualOnly: true }),
      ...(this.desktopAccount ? { desktopState: this.desktopState, desktopSlot: this.desktopSlot } : {}),
      slots: SLOTS.map((slot) => {
        const entry = this.slots[slot]
        if (!entry) return { slot, saved: false }
        const cooldownRemainingMs = Math.max(0, (this.cooldownUntil.get(entry.accountId) ?? 0) - now)
        return {
          slot,
          saved: true,
          mask: entry.mask,
          active: this.activeAccountId !== null && entry.accountId === this.activeAccountId,
          savedAt: entry.savedAt,
          inCooldown: cooldownRemainingMs > 0,
          ...(!this.followDesktopLogin && entry.tokenOrigin === 'unified' ? { needsLogin: true } : {}),
        }
      }),
    }
  }

  startWatching() {
    if (!this.supported() || this.timer !== undefined) return
    void this.syncFromSystem({ notify: false })
    this.timer = setInterval(() => {
      void this.syncFromSystem({ notify: true })
    }, this.watchIntervalMs)
    this.timer.unref?.()
  }

  dispose() {
    this.disposed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.backend?.dispose?.()
  }
}
