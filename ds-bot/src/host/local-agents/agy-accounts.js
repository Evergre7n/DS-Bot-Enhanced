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
import { rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { replaceFile } from '../files.js'
import { findEngineExecutable } from './discover.js'

const CRED_PERSIST_LOCAL_MACHINE = 2
const VAULT_FILE = 'agy-accounts.dpapi.json'
const SLOTS = ['A', 'B']
const DEFAULT_QUOTA_COOLDOWN_MS = 60_000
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

export function parseCredentialIdentity(blob) {
  if (!Buffer.isBuffer(blob) || blob.length === 0) return undefined
  const blobHash = sha16(blob)
  let email = ''
  try {
    const parsed = JSON.parse(blob.toString('utf8'))
    if (typeof parsed?.id_token_email === 'string') {
      email = parsed.id_token_email.trim().toLowerCase()
    }
  } catch {
    // Opaque binary credential payload; fall back to blob digest.
  }
  const accountId = sha16(`dsbot-agy-acct-v1:${email || blobHash}`)
  const mask = maskAccountEmail(email, accountId)
  return { accountId, blobHash, mask, hasEmail: email !== '' }
}

const PYTHON_WIN32_WORKER = `
import base64, ctypes, ctypes.wintypes as wt, json, sys

TARGET = 'gemini:antigravity'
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

def do_read():
    pcred = ctypes.POINTER(CREDENTIALW)()
    ok = adv.CredReadW(TARGET, 1, 0, ctypes.byref(pcred))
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
            res = do_read()
        elif op == 'write':
            res = do_write(msg['blobB64'], msg.get('userName') or 'antigravity', msg.get('persist') or 2)
        elif op == 'protect':
            res = do_protect(msg['dataB64'])
        elif op == 'unprotect':
            res = do_unprotect(msg['dataB64'])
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
    async writeCred({ blob, userName = 'antigravity', persist = CRED_PERSIST_LOCAL_MACHINE }) {
      if (!Buffer.isBuffer(blob) || blob.length === 0) throw new Error('Invalid Antigravity credential payload')
      await request({ op: 'write', blobB64: blob.toString('base64'), userName, persist })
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

export class AgyAccountManager {
  constructor({
    home,
    backend = createWin32CredBackend(),
    onAccountChanged,
    onError,
    quotaCooldownMs = DEFAULT_QUOTA_COOLDOWN_MS,
    watchIntervalMs = WATCH_INTERVAL_MS,
    now = () => Date.now(),
  } = {}) {
    this.vaultPath = typeof home === 'string' && home ? join(home, VAULT_FILE) : undefined
    this.backend = backend
    this.onAccountChanged = onAccountChanged
    this.onError = onError
    this.quotaCooldownMs = quotaCooldownMs
    this.watchIntervalMs = watchIntervalMs
    this.now = now
    this.slots = { A: null, B: null }
    this.cooldownUntil = new Map() // accountId -> timestamp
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
          }
        }
      }
    } catch {
      // Corrupt vault file is ignored safely; fresh snapshots rebuild it.
    }
  }

  persistVault() {
    if (!this.vaultPath || this.disposed) return Promise.resolve()
    const snapshot = JSON.stringify({
      version: 1,
      updatedAt: this.now(),
      slots: this.slots,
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

  async encryptCredSnapshot(cred, identity) {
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
    } catch {
      cred = null
    }
    if (this.disposed) return this.statusView()
    const prevAccountId = this.activeAccountId
    const wasInitialized = this.initialized
    this.initialized = true

    if (!cred) {
      this.signedIn = null
      this.activeAccountId = null
      this.activeMask = ''
      this.activeSlot = null
      return this.statusView()
    }

    const identity = parseCredentialIdentity(cred.blob)
    if (!identity) {
      this.signedIn = null
      return this.statusView()
    }

    this.signedIn = true
    this.activeAccountId = identity.accountId
    this.activeMask = identity.mask

    let matchedSlot = this.slotOfAccount(identity.accountId)
    let dirty = false
    if (matchedSlot !== null) {
      const existing = this.slots[matchedSlot]
      if (existing.blobHash !== identity.blobHash) {
        try {
          this.slots[matchedSlot] = { slot: matchedSlot, ...(await this.encryptCredSnapshot(cred, identity)) }
          dirty = true
        } catch (error) {
          this.onError?.('encryptCredSnapshot', error)
        }
      }
    } else {
      const emptySlot = SLOTS.find(slot => this.slots[slot] === null)
      if (emptySlot !== undefined) {
        try {
          this.slots[emptySlot] = { slot: emptySlot, ...(await this.encryptCredSnapshot(cred, identity)) }
          matchedSlot = emptySlot
          dirty = true
        } catch (error) {
          this.onError?.('encryptCredSnapshot', error)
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

  syncFromSystem(options) {
    return this.serialized(() => this.syncFromSystemInternal(options))
  }

  saveCurrentToSlot(slot) {
    return this.serialized(async () => {
      if (!SLOTS.includes(slot)) throw new Error('Slot must be A or B')
      if (!this.supported()) throw new Error('Antigravity slot switching requires Windows Credential Manager')
      const cred = await this.backend.readCred()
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
      this.initialized = true
      await this.persistVault()
      return this.statusView()
    })
  }

  clearSlot(slot) {
    return this.serialized(async () => {
      if (!SLOTS.includes(slot)) throw new Error('Slot must be A or B')
      this.slots[slot] = null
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
    await this.backend.writeCred(decrypted)
    this.signedIn = true
    this.activeAccountId = decrypted.identity.accountId
    this.activeMask = decrypted.identity.mask
    this.activeSlot = slot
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
    return this.serialized(() => this.switchToSlotInternal(slot, options))
  }

  failoverFromAccount(failedAccountId, reasonCode = 'LOCAL_AGENT_QUOTA') {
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
      if (currentId) {
        this.cooldownUntil.set(currentId, now + this.quotaCooldownMs)
      }
      const candidateSlot = SLOTS.find((slot) => {
        const entry = this.slots[slot]
        if (!entry || entry.accountId === currentId) return false
        const until = this.cooldownUntil.get(entry.accountId) ?? 0
        return until <= now
      })
      if (!candidateSlot) {
        return { switched: false, reason: 'no-healthy-alternate-slot' }
      }
      await this.switchToSlotInternal(candidateSlot, { reason: `auto-failover:${reasonCode}` })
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

  statusView() {
    const now = this.now()
    return {
      supported: this.supported(),
      signedIn: this.signedIn,
      activeAccountId: this.activeAccountId,
      activeMask: this.activeMask || null,
      activeSlot: this.activeSlot,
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
