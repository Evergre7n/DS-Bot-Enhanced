// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function projectScopeError(changed = false) {
  return Object.assign(new Error(changed ? 'The native project binding changed; the old session was not resumed or replayed.'
    : 'Native project binding or current session ownership could not be verified; no project documents or business prompt were submitted.'),
  { code: changed ? 'LOCAL_AGENT_PROJECT_SCOPE_CHANGED' : 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED' });
}
const fail = () => { throw projectScopeError(); };
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
export function canonicalDirectory(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.isAbsolute(value)) fail();
  const name = fs.realpathSync.native(value);
  if (!fs.statSync(name).isDirectory()) fail();
  return process.platform === 'win32' ? name.toLowerCase() : name;
}
export function resolveScopeDirectory(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.isAbsolute(value)) fail();
  const normalized = path.resolve(value);
  try {
    return canonicalDirectory(normalized);
  } catch {
    let cursor = path.dirname(normalized);
    const tail = [path.basename(normalized)];
    while (cursor && cursor !== path.dirname(cursor)) {
      try {
        const base = canonicalDirectory(cursor);
        const joined = path.join(base, ...tail.reverse());
        return process.platform === 'win32' ? joined.toLowerCase() : joined;
      } catch {
        tail.push(path.basename(cursor));
        cursor = path.dirname(cursor);
      }
    }
    fail();
  }
}
const directory = canonicalDirectory;
export function inside(root, cwd) {
  const relative = path.relative(root, cwd);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}
export function ownerOf(sessionId, state) {
  const matches = new Set();
  const bots = state?.bots;
  if (!isObject(bots)) fail();
  for (const [id, bot] of Object.entries(bots)) {
    if (!isObject(bot) || (bot.id !== undefined && bot.id !== id)) continue;
    if (id === sessionId || bot.sessionId === sessionId || bot.segments?.some(segment => segment?.sessionId === sessionId)) matches.add(JSON.stringify([id, 'bot']));
    for (const task of Array.isArray(bot.tasks) ? bot.tasks : []) {
      if (!isObject(task)) continue;
      if (task.sessionId === sessionId || (Array.isArray(task.segments) && task.segments.some(segment => segment?.sessionId === sessionId))) {
        matches.add(JSON.stringify([id, typeof task.roomId === 'string' && task.roomId ? 'room:' + task.roomId : 'bot']));
      }
    }
  }
  for (const [key, room] of Object.entries(state.rooms || {})) {
    if (!isObject(room) || (room.id !== undefined && room.id !== key) || !isObject(room.sessions)) continue;
    for (const [id, session] of Object.entries(room.sessions)) {
      if (session !== sessionId) continue;
      if (!Array.isArray(room.members) || !room.members.includes(id) || !Object.hasOwn(bots, id) ||
          !isObject(bots[id]) || (bots[id].id !== undefined && bots[id].id !== id)) fail();
      matches.add(JSON.stringify([id, 'room:' + key]));
    }
  }
  if (matches.size !== 1) fail();
  return JSON.parse([...matches][0])[0];
}
function isIsolatedSideProbe(meta, dir, rawCwd) {
  if (typeof meta?.contextKey !== 'string' || !/^dsbot-side-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(meta.contextKey)) return false;
  if (!/^dsb-probe-[a-z0-9]+$/i.test(path.basename(dir))) return false;
  try {
    if (fs.lstatSync(rawCwd).isSymbolicLink()) return false;
    return directory(path.dirname(dir)) === directory(os.tmpdir());
  } catch {
    return false;
  }
}
// config/state/meta 由可信宿主取得，不能取自模型正文。此纯判定可供其他原生路由复用。
export function classifyHostProjectScope(config, state, meta, cwd) {
  if (!isObject(meta) || typeof meta.hostSessionId !== 'string' || !meta.hostSessionId || typeof meta.contextKey !== 'string' || !meta.contextKey
    || config?.version !== 1 || !Array.isArray(config.boundWorkspaceRoots) || !Array.isArray(config.boundBotIds)
    || !config.boundBotIds.every(id => typeof id === 'string')) fail();
  const dir = directory(cwd), owner = ownerOf(meta.hostSessionId, state);
  const roots = [config.repositoryRoot, ...config.boundWorkspaceRoots].map(directory);
  const sideProbe = isIsolatedSideProbe(meta, dir, cwd);
  const bound = !sideProbe && (config.boundBotIds.includes(owner) || config.boundBotIds.includes(meta.hostSessionId) || roots.some(base => inside(base, dir)));
  const scope = { kind: bound ? 'bound' : 'outside', owner, hostSessionId: meta.hostSessionId, contextKey: meta.contextKey, dir };
  Object.defineProperty(scope, 'allowedDirs', {
    value: bound ? [...new Set([dir, ...roots])] : [dir],
    enumerable: false,
  });
  if (bound) {
    if (typeof config.contractPath !== 'string' || !path.isAbsolute(config.contractPath)) fail();
    const contract = fs.realpathSync.native(config.contractPath);
    scope.policy = createHash('sha256').update(JSON.stringify([roots[0], process.platform === 'win32' ? contract.toLowerCase() : contract])).digest('hex');
  }
  return scope;
}

export const sameScope = (a, b) => ['kind', 'owner', 'hostSessionId', 'contextKey', 'dir', 'policy'].every(key => a?.[key] === b?.[key]);
