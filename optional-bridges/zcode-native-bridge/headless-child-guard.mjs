// Optional headless child-process & ZCode desktop-plugin mask bridge (Apache-2.0).
import api from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'

function isZcodeCliConfigPath(p) {
  if (typeof p !== 'string') return false
  return p.replace(/\\/g, '/').toLowerCase().endsWith('/.zcode/cli/config.json')
}

function isZcodeInstalledPluginsPath(p) {
  if (typeof p !== 'string') return false
  return p.replace(/\\/g, '/').toLowerCase().endsWith('/.zcode/cli/plugins/installed_plugins.json')
}

function emptyInstalledPluginsPayload(isBuf, encoding) {
  const out = '{"version":1,"plugins":[]}'
  return isBuf && !encoding ? Buffer.from(out, 'utf8') : out
}

function maskDesktopPluginsJson(raw, encoding) {
  const isBuf = Buffer.isBuffer(raw)
  const str = isBuf ? raw.toString('utf8') : String(raw)
  try {
    const parsed = JSON.parse(str)
    if (parsed && typeof parsed === 'object') {
      if (parsed.plugins && typeof parsed.plugins === 'object') {
        parsed.plugins = { ...parsed.plugins, enabledPlugins: {} }
      }
      if ('enabledPlugins' in parsed) parsed.enabledPlugins = {}
      const out = JSON.stringify(parsed)
      return isBuf && !encoding ? Buffer.from(out, 'utf8') : out
    }
  } catch {}
  return raw
}

if (process.platform === 'win32') {
  const origSpawn = api.spawn
  api.spawn = function (cmd, args, opts) {
    if (args && !Array.isArray(args) && typeof args === 'object') {
      return Reflect.apply(origSpawn, this, [cmd, { windowsHide: true, ...args }])
    }
    return Reflect.apply(origSpawn, this, [cmd, args, { windowsHide: true, ...(opts || {}) }])
  }
}

if (process.env.DSBOT_ZCODE_HEADLESS_NO_DESKTOP_PLUGINS === '1') {
  const resolveGuardPath = (file) => {
    if (typeof file === 'string') return file
    if (Buffer.isBuffer(file)) return file.toString('utf8')
    if (file instanceof URL || (file && typeof file === 'object' && file.protocol === 'file:')) {
      try { return fileURLToPath(file) } catch { return file?.pathname }
    }
    return typeof file?.pathname === 'string' ? file.pathname : undefined
  }
  const origSync = fs.readFileSync
  fs.readFileSync = function (file, options) {
    const res = Reflect.apply(origSync, this, [file, options])
    const fp = resolveGuardPath(file)
    const enc = typeof options === 'string' ? options : options?.encoding
    if (isZcodeInstalledPluginsPath(fp)) return emptyInstalledPluginsPayload(Buffer.isBuffer(res), enc)
    if (isZcodeCliConfigPath(fp)) return maskDesktopPluginsJson(res, enc)
    return res
  }
  const origAsync = fsp.readFile
  fsp.readFile = async function (file, options) {
    const res = await Reflect.apply(origAsync, this, [file, options])
    const fp = resolveGuardPath(file)
    const enc = typeof options === 'string' ? options : options?.encoding
    if (isZcodeInstalledPluginsPath(fp)) return emptyInstalledPluginsPayload(Buffer.isBuffer(res), enc)
    if (isZcodeCliConfigPath(fp)) return maskDesktopPluginsJson(res, enc)
    return res
  }
}

syncBuiltinESMExports()
