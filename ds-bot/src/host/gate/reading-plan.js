import fs from 'node:fs';
import path from 'node:path';

const fail = message => { throw new Error(`DS Bot reading plan: ${message}`); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pathList = value => Array.isArray(value) && value.length <= 32 && value.every(p => typeof p === 'string' && path.isAbsolute(p));

// Only the JSON contract supplies document paths and profile membership.
// Realpath/stat validate selected documents without reading their bodies.
export function buildManifest(contractPath, profile, options) {
  if (typeof profile !== 'string' || !profile) fail('explicit profile is required');
  if (!object(options) || typeof options.omb !== 'boolean') fail('explicit boolean omb option is required');
  const bytes = fs.readFileSync(contractPath);
  const contract = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!object(contract) || contract.version !== 1 || !pathList(contract.common) || !contract.common.length || !object(contract.profiles) || !object(contract.overlays)) fail('invalid version 1 contract');
  if (!Object.keys(contract.profiles).length || !Object.entries(contract.profiles).every(([key, paths]) => key.length && pathList(paths))) fail('invalid profiles');
  if (!Object.entries(contract.overlays).every(([key, paths]) => key.length && pathList(paths))) fail('invalid overlays');
  if (!Object.hasOwn(contract.profiles, profile)) fail('unknown profile');
  if (profile === 'openai-compat' && !options.omb) fail('openai-compat requires omb');
  if (profile !== 'openai-compat' && !contract.profiles[profile].length) fail('profile reading list must not be empty');
  if (options.omb && (!Object.hasOwn(contract.overlays, 'omb') || !contract.overlays.omb.length)) fail('omb overlay is required');

  const seen = new Set(), files = [];
  const append = (paths, prefix) => paths.forEach((documentPath, index) => {
    let resolved = fs.realpathSync.native(documentPath);
    if (process.platform === 'win32') resolved = resolved.toLowerCase();
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size < 1) fail('selected document must be a nonempty regular file');
    if (!seen.has(resolved)) {
      seen.add(resolved);
      files.push({ id: `${prefix}-${index + 1}`, path: resolved });
    }
  });
  append(contract.common, 'common');
  append(contract.profiles[profile], 'profile');
  if (options.omb) append(contract.overlays.omb, 'overlay-omb');
  if (files.length < 1 || files.length > 32) fail('reading plan must contain 1..32 unique documents');
  return { version: 1, files };
}
