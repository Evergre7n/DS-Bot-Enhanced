import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(`DS Bot gate: ${message}`); };
const rangesFor = (seen, id) => Object.hasOwn(seen, id) ? seen[id] : [];
const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const syncSleepBuf = new Int32Array(new SharedArrayBuffer(4));
const withTransientFsRetry = (fn, attempts = 4, delayMs = 20) => {
  for (let i = 0; ; i++) {
    try { return fn(); }
    catch (err) {
      if (i + 1 >= attempts || !TRANSIENT_FS_CODES.has(err?.code)) throw err;
      Atomics.wait(syncSleepBuf, 0, 0, delayMs * (i + 1));
    }
  }
};
const canonical = file => {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('document path must be absolute');
  const resolved = withTransientFsRetry(() => fs.realpathSync.native(file));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const validFileCount = files => Array.isArray(files) && files.length >= 1 && files.length <= 32;
function normalizeManifest(manifest) {
  if (manifest?.version !== 1 || !validFileCount(manifest.files)) fail('manifest must specify version 1 and 1..32 files');
  const ids = new Set(), paths = new Set();
  const files = manifest.files.map(file => {
    if (typeof file?.id !== 'string' || !file.id || ids.has(file.id)) fail('manifest file IDs must be unique nonempty strings');
    const resolved = canonical(file.path);
    if (paths.has(resolved)) fail('manifest document paths must be unique');
    ids.add(file.id); paths.add(resolved);
    return { id: file.id, path: resolved };
  });
  return { version: 1, files };
}

export function loadManifest(manifestPath) {
  return normalizeManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
}

const snapshotFileCache = new Map();
const statStamp = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

export function readSnapshot(manifest) {
  const normalized = normalizeManifest(manifest);
  const now = Date.now();
  const files = normalized.files.map(file => {
    const documentPath = canonical(file.path);
    try {
      const pre = fs.statSync(documentPath, { bigint: true });
      const ageOk = now - Number(pre.mtimeMs) > 50 && now - Number(pre.ctimeMs) > 50;
      const key = statStamp(pre);
      const cached = ageOk ? snapshotFileCache.get(documentPath) : undefined;
      if (cached && cached.key === key) {
        return { id: file.id, path: documentPath, size: cached.size, hash: cached.hash, bytes: cached.bytes, text: cached.text };
      }
    } catch { /* fall through to authoritative fd check */ }
    const fd = withTransientFsRetry(() => fs.openSync(documentPath, 'r'));
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile()) fail('document must be a regular file');
      const bytes = withTransientFsRetry(() => fs.readFileSync(fd));
      if (!bytes.length) fail('document must not be empty');
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const digest = hash(bytes);
      if (snapshotFileCache.size > 128) snapshotFileCache.clear();
      snapshotFileCache.set(documentPath, { key: statStamp(st), size: bytes.length, hash: digest, bytes, text });
      return { id: file.id, path: documentPath, size: bytes.length, hash: digest, bytes, text };
    } finally { fs.closeSync(fd); }
  });
  return { files, fingerprint: hash(JSON.stringify(files.map(({ id, path: p, size, hash: h }) => [id, p, size, h]))) };
}

export function gateKey(scope) {
  if (typeof scope !== 'string' || !scope.trim()) fail('scope must be a nonempty stable string');
  return hash(scope);
}

function isPidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (err) { return err?.code === 'ESRCH'; }
}

export function tryBreakStaleDirLock(lock, bareMaxAgeMs = 30000) {
  const ownerFile = path.join(lock, 'owner.json');
  try {
    if (fs.existsSync(ownerFile)) {
      const meta = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
      if (isPidDead(meta?.pid) && Date.now() - Number(meta?.startedAtMs ?? 0) >= 50) {
        try { fs.unlinkSync(ownerFile); } catch {}
        try { fs.rmdirSync(lock); return true; } catch { return false; }
      }
      return false;
    }
    const st = fs.statSync(lock);
    if (Date.now() - st.mtimeMs >= bareMaxAgeMs) {
      try { fs.rmdirSync(lock); return true; } catch { return false; }
    }
  } catch {}
  return false;
}

export async function acquireDirLock(lock, timeoutMs = 2000, onTimeout = () => fail('state lock timeout; access denied')) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      try {
        fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAtMs: Date.now() }), { mode: 0o600 });
      } catch {}
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (tryBreakStaleDirLock(lock)) continue;
      if (Date.now() >= deadline) onTimeout(error);
      await delay(15);
    }
  }
}

export function releaseDirLock(lock) {
  try { fs.unlinkSync(path.join(lock, 'owner.json')); } catch {}
  try { fs.rmdirSync(lock); } catch {}
}

async function locked(stateDir, scope, operation) {
  const key = gateKey(scope);
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = path.join(stateDir, `${key}.lock`);
  const statePath = path.join(stateDir, `${key}.json`);
  await acquireDirLock(lock, 2000);
  try { return await operation(statePath); }
  finally { releaseDirLock(lock); }
}

function save(file, state) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); fs.renameSync(temp, file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

const metadata = snapshot => snapshot.files.map(({ id, path: p, size, hash: h }) => ({ id, path: p, size, hash: h }));
function fresh(scope, snapshot, reason) {
  return { version: 1, scope, generation: crypto.randomUUID(), fingerprint: snapshot.fingerprint, files: metadata(snapshot), seen: {}, reason };
}
function readState(file, scope) {
  if (!fs.existsSync(file)) return null;
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('corrupt state; access denied'); }
  if (state?.version !== 1 || state.scope !== scope || typeof state.generation !== 'string' || !state.generation || !/^[0-9a-f]{64}$/.test(state.fingerprint) || !validFileCount(state.files) || !state.seen || typeof state.seen !== 'object' || Array.isArray(state.seen) || typeof state.reason !== 'string') fail('invalid state; access denied');
  const ids = new Set(), paths = new Set();
  for (const f of state.files) {
    if (typeof f?.id !== 'string' || !f.id || ids.has(f.id) || typeof f.path !== 'string' || !path.isAbsolute(f.path) || paths.has(f.path) || !Number.isSafeInteger(f.size) || f.size < 1 || !/^[0-9a-f]{64}$/.test(f.hash)) fail('invalid state document; access denied');
    ids.add(f.id); paths.add(f.path);
    const ranges = rangesFor(state.seen, f.id);
    if (!Array.isArray(ranges) || ranges.some(r => !Array.isArray(r) || r.length !== 2 || !r.every(Number.isSafeInteger) || r[0] < 0 || r[1] <= r[0] || r[1] > f.size)) fail('invalid state coverage; access denied');
  }
  if (Object.keys(state.seen).some(id => !ids.has(id))) fail('invalid state coverage; access denied');
  if (hash(JSON.stringify(state.files.map(f => [f.id, f.path, f.size, f.hash]))) !== state.fingerprint) fail('invalid state fingerprint; access denied');
  return state;
}

function merged(ranges) {
  const result = [];
  for (const range of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else result.push([...range]);
  }
  return result;
}
function report(state, snapshot, reason) {
  const missing = snapshot.files.flatMap(f => {
    const ranges = merged(state ? rangesFor(state.seen, f.id) : []);
    const coveredBytes = ranges.reduce((n, r) => n + r[1] - r[0], 0);
    return coveredBytes === f.size ? [] : [{ id: f.id, path: f.path, size: f.size, coveredBytes }];
  });
  return { generation: state?.generation ?? null, ready: !!state && missing.length === 0, missing, reason: reason ?? state?.reason ?? 'not_armed' };
}

export async function arm(manifestPath, stateDir, scope, reason = 'armed') {
  if (typeof reason !== 'string' || !reason) fail('arm reason must be nonempty');
  return locked(stateDir, scope, file => {
    const snapshot = readSnapshot(loadManifest(manifestPath));
    const state = fresh(scope, snapshot, reason);
    save(file, state);
    return report(state, snapshot);
  });
}

export async function status(manifestPath, stateDir, scope) {
  return locked(stateDir, scope, file => {
    const snapshot = readSnapshot(loadManifest(manifestPath));
    let state = readState(file, scope);
    if (state && state.fingerprint !== snapshot.fingerprint) {
      state = fresh(scope, snapshot, 'snapshot_changed'); save(file, state);
    }
    return report(state, snapshot);
  });
}

export async function recordRead(manifestPath, stateDir, scope, input) {
  return locked(stateDir, scope, file => {
    const snapshot = readSnapshot(loadManifest(manifestPath));
    let state = readState(file, scope);
    if (!state) fail('not armed; access denied');
    if (state.fingerprint !== snapshot.fingerprint) {
      state = fresh(scope, snapshot, 'snapshot_changed'); save(file, state);
      fail('snapshot changed; read again with current generation');
    }
    if (input?.generation !== state.generation) fail('stale generation; access denied');
    if (input.success !== true) fail('read did not succeed; access denied');
    const documentPath = canonical(input.path);
    const document = snapshot.files.find(f => f.path === documentPath);
    if (!document) fail('document is not in manifest');
    if (typeof input.unwrappedText !== 'string' || !input.unwrappedText.length) fail('actual returned text is required');
    const bytes = Buffer.from(input.unwrappedText, 'utf8');
    const offset = input.offsetBytes ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + bytes.length > document.size || !document.bytes.subarray(offset, offset + bytes.length).equals(bytes)) fail('returned text does not match document bytes');
    const ranges = rangesFor(state.seen, document.id);
    Object.defineProperty(state.seen, document.id, { value: merged([...ranges, [offset, offset + bytes.length]]), writable: true, enumerable: true, configurable: true });
    state.reason = 'reads_recorded';
    save(file, state);
    return report(state, snapshot);
  });
}
