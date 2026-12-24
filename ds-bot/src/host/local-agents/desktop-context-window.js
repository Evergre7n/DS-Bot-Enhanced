// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// 自动读取各处本地 Harness 桌面端/CLI 落盘的真实上下文档位与自动压缩阈值（30s 文件 mtime 缓存，纯只读、零硬编码盘符）。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isValidContextWindow, parseContextWindow } from '../../shared/context-window.js'

const CACHE_TTL_MS = 30_000
const fileCache = new Map()

function readCachedFile(filePath, parser) {
  if (!filePath || typeof filePath !== 'string') return undefined
  const now = Date.now()
  const cached = fileCache.get(filePath)
  if (cached !== undefined && now - cached.checkedAt < CACHE_TTL_MS) return cached.value
  try {
    if (!existsSync(filePath)) {
      fileCache.set(filePath, { checkedAt: now, mtimeMs: -1, value: undefined })
      return undefined
    }
    const mtimeMs = statSync(filePath).mtimeMs
    if (cached !== undefined && cached.mtimeMs === mtimeMs) {
      cached.checkedAt = now
      return cached.value
    }
    const raw = readFileSync(filePath, 'utf8')
    const value = parser(raw)
    fileCache.set(filePath, { checkedAt: now, mtimeMs, value })
    return value
  } catch {
    fileCache.set(filePath, { checkedAt: now, mtimeMs: -1, value: undefined })
    return undefined
  }
}

export function clearDesktopContextWindowCache() {
  fileCache.clear()
}

function normalizeModelLookup(rawModel) {
  const s = String(rawModel ?? '').trim()
  if (s === '' || s === 'default' || s === 'default[]') return ''
  // MiniMax ACP 编码形如 "m:minimax:MiniMax-M4:v:thinking"
  const mm = /^m:[^:]+:([^:]+)(?::|$)/i.exec(s)
  if (mm) return mm[1].trim()
  // ZCode 编码形如 "builtin:bigmodel-coding-plan\GLM-5.4" 或 "provider/model"
  const afterSlash = s.includes('\\') ? s.slice(s.lastIndexOf('\\') + 1) : s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s
  // Cursor 参数后缀形如 "grok-4.7[context=256k,effort=high]"，MiniMax 0.9.2 变体后缀形如 "minimax/MiniMax-M3#thinking"
  const bracket = afterSlash.indexOf('[')
  const noBracket = bracket >= 0 ? afterSlash.slice(0, bracket) : afterSlash
  const hash = noBracket.indexOf('#')
  return (hash >= 0 ? noBracket.slice(0, hash) : noBracket).trim()
}

// 1. Codex 桌面端 / CLI (~/.codex/config.toml + models_cache.json)
function parseCodexToml(raw) {
  const out = {}
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) break // 仅读取顶层全局配置，避免误读子表字段
    const mWin = /^model_context_window\s*=\s*(\d+)/.exec(trimmed)
    if (mWin) out.modelContextWindow = Number(mWin[1])
    const mCompact = /^model_auto_compact_token_limit\s*=\s*(\d+)/.exec(trimmed)
    if (mCompact) out.autoCompactLimit = Number(mCompact[1])
    const mModel = /^model\s*=\s*["']([^"']+)["']/.exec(trimmed)
    if (mModel) out.defaultModel = mModel[1].trim()
    const mCat = /^model_catalog_json\s*=\s*["']([^"']+)["']/.exec(trimmed)
    if (mCat) out.catalogPath = mCat[1].trim()
  }
  return out
}

function readCodexDesktopContext(model, { codexHome } = {}) {
  const home = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  const cfg = readCachedFile(join(home, 'config.toml'), parseCodexToml) ?? {}
  const catalogPath = cfg.catalogPath || join(home, 'models_cache.json')
  const catalog = readCachedFile(catalogPath, raw => JSON.parse(raw))
  const list = Array.isArray(catalog?.models) ? catalog.models : []
  const wanted = normalizeModelLookup(model) || cfg.defaultModel || ''
  const entry = wanted ? list.find(item => item?.slug === wanted || item?.id === wanted) : undefined
  const rawCapacity = isValidContextWindow(cfg.modelContextWindow)
    ? cfg.modelContextWindow
    : (Number.isInteger(entry?.context_window) && entry.context_window > 0 ? entry.context_window : undefined)
  if (rawCapacity === undefined) return undefined
  const pct = Number.isFinite(entry?.effective_context_window_percent)
    && entry.effective_context_window_percent > 0 && entry.effective_context_window_percent <= 100
    ? entry.effective_context_window_percent
    : 100
  const effectiveWindow = isValidContextWindow(cfg.modelContextWindow)
    ? cfg.modelContextWindow
    : Math.floor(rawCapacity * pct / 100)
  if (!isValidContextWindow(effectiveWindow)) return undefined
  return {
    contextWindow: effectiveWindow,
    rawContextWindow: rawCapacity,
    ...(isValidContextWindow(cfg.autoCompactLimit) ? { compactLimit: cfg.autoCompactLimit } : {}),
    source: 'codex-desktop',
  }
}

// 2. MiniMax 桌面端 / CLI (MINIMAX_DESKTOP_HOME / MINIMAX_HOME / MINIMAX_DATA_DIR / ~/.minimax/config.yaml)
function parseMiniMaxConfigYaml(raw) {
  const models = new Map()
  const modelLimitsOverride = new Map()
  const apiLimitsOverride = new Map()
  let defaultModel = ''
  let defaultModelContextWindow
  let inModels = false
  let modelsIndent = -1
  let currentModel = ''
  let modelIndent = -1
  let inLimit = false
  let limitIndent = -1
  let inTopOverrides = false
  let topOverridesIndent = -1
  let inMinimaxApi = false
  let minimaxApiIndent = -1
  let inApiOverrides = false
  let apiOverridesIndent = -1
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      const mDef = /^defaultModel\s*:\s*["']?([^"'\s#]+)["']?/.exec(trimmed)
      if (mDef) defaultModel = normalizeModelLookup(mDef[1])
      const mDefWin = /^defaultModelContextWindow\s*:\s*(\d+)/.exec(trimmed)
      if (mDefWin) {
        const val = Number(mDefWin[1])
        if (isValidContextWindow(val)) defaultModelContextWindow = val
      }
    }
    if (inTopOverrides && indent <= topOverridesIndent) inTopOverrides = false
    if (inApiOverrides && indent <= apiOverridesIndent) inApiOverrides = false
    if (inMinimaxApi && indent <= minimaxApiIndent) {
      inMinimaxApi = false
      inApiOverrides = false
    }
    if (indent === 0 && trimmed === 'minimaxModelContextLimits:') {
      inTopOverrides = true
      topOverridesIndent = indent
      continue
    }
    if (inTopOverrides) {
      const mOv = /^["']?([A-Za-z0-9._-]+)["']?\s*:\s*(\d+)/.exec(trimmed)
      if (mOv) {
        const val = Number(mOv[2])
        if (isValidContextWindow(val)) modelLimitsOverride.set(mOv[1].toLowerCase(), val)
      }
      continue
    }
    if (indent === 0 && trimmed === 'minimax_api:') {
      inMinimaxApi = true
      minimaxApiIndent = indent
      inApiOverrides = false
      continue
    }
    if (inMinimaxApi) {
      if (trimmed === 'modelContextLimits:') {
        inApiOverrides = true
        apiOverridesIndent = indent
        continue
      }
      if (inApiOverrides) {
        const mOv = /^["']?([A-Za-z0-9._-]+)["']?\s*:\s*(\d+)/.exec(trimmed)
        if (mOv) {
          const val = Number(mOv[2])
          if (isValidContextWindow(val)) apiLimitsOverride.set(mOv[1].toLowerCase(), val)
        }
        continue
      }
    }
    if (trimmed === 'models:') {
      inModels = true
      modelsIndent = indent
      currentModel = ''
      modelIndent = -1
      inLimit = false
      continue
    }
    if (!inModels) continue
    if (indent <= modelsIndent) {
      inModels = false
      currentModel = ''
      modelIndent = -1
      inLimit = false
      continue
    }
    if (modelIndent === -1 || indent === modelIndent) {
      const mKey = /^["']?([A-Za-z0-9._-]+)["']?\s*:\s*$/.exec(trimmed)
      if (mKey) {
        modelIndent = indent
        currentModel = mKey[1]
        inLimit = false
        continue
      }
    }
    if (!currentModel) continue
    if (indent <= modelIndent) {
      currentModel = ''
      inLimit = false
      continue
    }
    if (trimmed === 'limit:') {
      inLimit = true
      limitIndent = indent
      continue
    }
    if (inLimit && indent <= limitIndent) inLimit = false
    if (inLimit) {
      const mCtx = /^context\s*:\s*(\d+)/.exec(trimmed)
      if (mCtx) {
        const val = Number(mCtx[1])
        if (isValidContextWindow(val)) models.set(currentModel.toLowerCase(), val)
      }
    }
  }
  // 桌面端/CLI 显式选中的上下文档位优先覆盖目录基线 limit.context：
  // 1) defaultModelContextWindow 应用于 defaultModel（如 MiniMax Desktop 勾选 1M 写入该键）
  // 2) minimax_api.modelContextLimits / minimaxModelContextLimits 按模型粒度覆写
  if (defaultModel && isValidContextWindow(defaultModelContextWindow)) {
    models.set(defaultModel.toLowerCase(), defaultModelContextWindow)
  }
  for (const [k, v] of apiLimitsOverride) models.set(k, v)
  for (const [k, v] of modelLimitsOverride) models.set(k, v)
  return { models, defaultModel }
}

function readMiniMaxDesktopContext(model, { minimaxHomes } = {}) {
  const candidates = Array.isArray(minimaxHomes) && minimaxHomes.length > 0
    ? minimaxHomes
    : [
        process.env.DSBOT_MINIMAX_DESKTOP_HOME,
        process.env.MINIMAX_DESKTOP_HOME,
        process.env.MINIMAX_HOME,
        process.env.MINIMAX_DATA_DIR,
        join(homedir(), '.minimax'),
      ].filter(Boolean)
  for (const home of candidates) {
    const parsed = readCachedFile(join(home, 'config.yaml'), parseMiniMaxConfigYaml)
    if (!parsed || parsed.models.size === 0) continue
    const wanted = (normalizeModelLookup(model) || parsed.defaultModel || '').toLowerCase()
    const hit = (wanted && parsed.models.get(wanted))
      ?? (wanted ? [...parsed.models.entries()].find(([k]) => wanted.endsWith(k) || k.endsWith(wanted))?.[1] : undefined)
      ?? (parsed.defaultModel ? parsed.models.get(parsed.defaultModel.toLowerCase()) : undefined)
      ?? parsed.models.values().next().value
    if (isValidContextWindow(hit)) {
      return { contextWindow: hit, source: 'minimax-desktop' }
    }
  }
  return undefined
}

// 3. ZCode 桌面端 (~/.zcode/v2/provider_config.json)
function parseZCodeProviderConfig(raw) {
  const data = JSON.parse(raw)
  const models = new Map()
  const rules = data?.config?.modelConfigRules?.providerModelRules
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      const id = typeof rule?.modelId === 'string' ? rule.modelId.trim() : ''
      const cw = rule?.config?.properties?.contextWindow ?? rule?.config?.contextWindow
      if (id && isValidContextWindow(cw)) models.set(id.toLowerCase(), cw)
    }
  }
  const defaultModel = typeof data?.config?.defaultModelSelection?.modelId === 'string'
    ? data.config.defaultModelSelection.modelId.trim()
    : ''
  return { models, defaultModel }
}

function resolveZCodeDataDirs(zcodeHome) {
  const primary = zcodeHome || process.env.ZCODE_HOME || join(homedir(), '.zcode')
  const dirs = [primary]
  const setting = readCachedFile(join(primary, 'v2', 'setting.json'), raw => JSON.parse(raw))
  const customBase = typeof setting?.dataBaseDir === 'string' ? setting.dataBaseDir.trim() : ''
  if (customBase) {
    const alt = join(customBase, '.zcode')
    if (!dirs.includes(alt)) dirs.unshift(alt)
  }
  return dirs
}

function readZCodeDesktopContext(model, { zcodeHome } = {}) {
  const wanted = normalizeModelLookup(model).toLowerCase()
  let fallbackHit
  for (const home of resolveZCodeDataDirs(zcodeHome)) {
    const parsed = readCachedFile(join(home, 'v2', 'provider_config.json'), parseZCodeProviderConfig)
    if (!parsed || parsed.models.size === 0) continue
    const w = wanted || (parsed.defaultModel || '').toLowerCase()
    const exact = (w && parsed.models.get(w))
      ?? (w ? [...parsed.models.entries()].find(([k]) => w.endsWith(k) || k.endsWith(w))?.[1] : undefined)
    if (isValidContextWindow(exact)) return { contextWindow: exact, source: 'zcode-desktop' }
    if (!isValidContextWindow(fallbackHit)) {
      fallbackHit = (parsed.defaultModel ? parsed.models.get(parsed.defaultModel.toLowerCase()) : undefined)
        ?? parsed.models.values().next().value
    }
  }
  return isValidContextWindow(fallbackHit) ? { contextWindow: fallbackHit, source: 'zcode-desktop' } : undefined
}

// 4. Grok Build / Cursor 桌面端与 CLI (~/.cursor/cli-config.json + ~/.grok/build-desktop/model-catalog.json)
function parseCursorCliConfig(raw) {
  const data = JSON.parse(raw)
  const models = new Map()
  const params = data?.modelParameters
  if (params && typeof params === 'object') {
    for (const [id, list] of Object.entries(params)) {
      if (!Array.isArray(list)) continue
      const ctxParam = list.find(item => item?.id === 'context' && typeof item?.value === 'string')
      if (!ctxParam) continue
      try {
        const parsed = parseContextWindow(ctxParam.value)
        if (isValidContextWindow(parsed)) models.set(id.toLowerCase(), parsed)
      } catch {}
    }
  }
  const defaultModel = typeof data?.model?.modelId === 'string' ? data.model.modelId.trim() : ''
  return { models, defaultModel, maxMode: data?.maxMode === true }
}

function parseGrokBuildCatalog(raw) {
  const data = JSON.parse(raw)
  const models = new Map()
  const accounts = data?.accounts
  if (!accounts || typeof accounts !== 'object') return models
  const newestAccount = Object.values(accounts)
    .filter(acc => acc && typeof acc === 'object')
    .sort((a, b) => Number(b?.usedAtMs ?? 0) - Number(a?.usedAtMs ?? 0))[0]
  const options = newestAccount?.slots?.catalog?.value?.options
  if (!Array.isArray(options)) return models
  for (const item of options) {
    const id = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : ''
    if (!id || id === 'default') continue
    const cw = item?.contextWindow
    const standard = Number.isInteger(cw?.standard) && isValidContextWindow(cw.standard) ? cw.standard : undefined
    const max = Number.isInteger(cw?.max) && isValidContextWindow(cw.max) ? cw.max : undefined
    if (standard !== undefined || max !== undefined) models.set(id, { standard, max })
  }
  return models
}

function readCursorDesktopContext(model, { cursorHome, grokHome } = {}) {
  const rawModel = String(model ?? '')
  // 优先解析 Grok Build / Cursor 模型串里显式带的参数，如 grok-4.7[context=256k,effort=high]
  const inline = /\[[^\]]*\bcontext=([0-9.]+[km]?)\b/i.exec(rawModel)
  if (inline) {
    try {
      const val = parseContextWindow(inline[1])
      if (isValidContextWindow(val)) return { contextWindow: val, source: 'cursor-desktop' }
    } catch {}
  }
  const home = cursorHome || process.env.CURSOR_HOME || join(homedir(), '.cursor')
  const gHome = grokHome || process.env.GROK_HOME || join(homedir(), '.grok')
  const parsed = readCachedFile(join(home, 'cli-config.json'), parseCursorCliConfig)
  const catalog = readCachedFile(join(gHome, 'build-desktop', 'model-catalog.json'), parseGrokBuildCatalog)
  const explicitModel = normalizeModelLookup(model).toLowerCase()
  const isDefaultRef = explicitModel === ''
  const targetModel = explicitModel || (parsed?.defaultModel ?? '').toLowerCase()
  const useMax = /\bmax=true\b/i.test(rawModel) || (isDefaultRef && parsed?.maxMode === true)

  if (targetModel !== '') {
    const fromCli = parsed?.models?.get(targetModel)
    if (isValidContextWindow(fromCli)) return { contextWindow: fromCli, source: 'cursor-desktop' }
    const fromCatalog = catalog?.get(targetModel)
    const catalogHit = useMax ? (fromCatalog?.max ?? fromCatalog?.standard) : (fromCatalog?.standard ?? fromCatalog?.max)
    if (isValidContextWindow(catalogHit)) return { contextWindow: catalogHit, source: 'grok-build-desktop' }
  }
  // 仅当调用方未指定具体模型（或指向 default）时，才回退到 cli-config 默认模型的窗口，避免把 grok-4.7 的 256K 错套给 composer-2.5 / gpt-6.2-sol 等其他模型
  if (isDefaultRef && parsed?.defaultModel) {
    const defKey = parsed.defaultModel.toLowerCase()
    const defCli = parsed.models?.get(defKey)
    if (isValidContextWindow(defCli)) return { contextWindow: defCli, source: 'cursor-desktop' }
    const defCat = catalog?.get(defKey)
    const defHit = useMax ? (defCat?.max ?? defCat?.standard) : (defCat?.standard ?? defCat?.max)
    if (isValidContextWindow(defHit)) return { contextWindow: defHit, source: 'grok-build-desktop' }
  }
  return undefined
}

// 5. Antigravity 桌面端默认上下文档位（运行时 ACP usage_update 上报优先，冷启前由此兜底，不再回退 200K）
function readAntigravityDesktopContext(model) {
  const m = normalizeModelLookup(model).toLowerCase()
  if (m === '' || m.includes('gemini-4') || m.includes('gemini-2.5') || m.includes('gemini-3')) {
    return { contextWindow: 1_048_576, source: 'antigravity-desktop' }
  }
  if (m.includes('claude')) return { contextWindow: 1_000_000, source: 'antigravity-desktop' }
  if (m.includes('gpt-oss')) return { contextWindow: 131_072, source: 'antigravity-desktop' }
  return undefined
}

/**
 * 按接入路由与模型名自动读取对应本地 Harness 桌面端给定的上下文档位。
 * 优先级位于「用户显式自定义覆盖」之后、「硬编码 200K 兜底」之前。
 */
export function readDesktopContextWindow({ route, spec, model, dirs } = {}) {
  const r = String(route ?? '')
  if (spec?.kind === 'codex' || r === 'local-codex-cli') {
    return readCodexDesktopContext(model, dirs)
  }
  if (spec?.nativeMiniMax === true || r === 'local-minimax-code') {
    return readMiniMaxDesktopContext(model, dirs)
  }
  if (spec?.nativeZcode === true) {
    return readZCodeDesktopContext(model, dirs)
  }
  if (r === 'local-cursor-cli' || r === 'local-grok-cli') {
    return readCursorDesktopContext(model, dirs)
  }
  if (spec?.nativeAntigravity === true || r === 'local-antigravity') {
    return readAntigravityDesktopContext(model)
  }
  return undefined
}

/**
 * 计算各本地 Harness 外部供应商/模型配置文件的实时 mtime:size 指纹，
 * 用于在外部桌面端增删改模型后自动使 DS Bot 内存 modelCache 失效重探（遵守缓存比 mtime 铁律）。
 */
export function externalHarnessConfigStamp({ route, spec, dirs } = {}) {
  const r = String(route ?? '')
  const home = homedir()
  const files = []
  if (spec?.nativeZcode === true || r.includes('zcode')) {
    const zHome = dirs?.zcodeHome || process.env.ZCODE_HOME || join(home, '.zcode')
    files.push(join(zHome, 'v2', 'provider_config.json'), join(zHome, 'v2', 'config.json'), join(zHome, 'v2', 'setting.json'))
    try {
      const settingPath = join(zHome, 'v2', 'setting.json')
      if (existsSync(settingPath)) {
        const stObj = JSON.parse(readFileSync(settingPath, 'utf8'))
        if (typeof stObj?.dataBaseDir === 'string' && stObj.dataBaseDir.trim() !== '') {
          files.push(join(stObj.dataBaseDir.trim(), '.zcode', 'v2', 'provider_config.json'))
        }
      }
    } catch {}
  } else if (spec?.nativeMiniMax === true || r === 'local-minimax-code' || r.includes('minimax')) {
    const mmHomes = Array.isArray(dirs?.minimaxHomes) && dirs.minimaxHomes.length > 0
      ? dirs.minimaxHomes
      : [process.env.DSBOT_MINIMAX_DESKTOP_HOME, process.env.MINIMAX_DESKTOP_HOME, process.env.MINIMAX_HOME, process.env.MINIMAX_DATA_DIR, join(home, '.minimax')].filter(Boolean)
    for (const mh of mmHomes) files.push(join(mh, 'config.yaml'))
  } else if (spec?.kind === 'codex' || r === 'local-codex-cli') {
    const cHome = dirs?.codexHome || process.env.CODEX_HOME || join(home, '.codex')
    files.push(join(cHome, 'config.toml'), join(cHome, 'models_cache.json'))
  } else if (r === 'local-cursor-cli' || r === 'local-grok-cli' || r.includes('cursor') || r.includes('grok')) {
    const curHome = dirs?.cursorHome || process.env.CURSOR_HOME || join(home, '.cursor')
    const grokHome = dirs?.grokHome || process.env.GROK_HOME || join(home, '.grok')
    files.push(join(curHome, 'cli-config.json'), join(grokHome, 'build-desktop', 'model-catalog.json'))
  } else if (spec?.kind === 'opencode' || r.includes('opencode')) {
    files.push(join(home, '.config', 'opencode', 'opencode.json'), join(home, '.local', 'share', 'opencode', 'auth.json'))
  } else if (spec?.nativeAntigravity === true || r === 'local-antigravity') {
    files.push(join(home, '.gemini', 'settings.json'), join(home, '.gemini', 'oauth_creds.json'))
  } else if (spec?.nativeDsh === true || r.includes('dsh')) {
    files.push(join(home, '.dsh', 'config.json'))
  }
  if (files.length === 0) return ''
  const parts = []
  for (const fp of files) {
    try {
      if (existsSync(fp)) {
        const st = statSync(fp)
        parts.push(`${fp}:${Math.trunc(st.mtimeMs)}:${st.size}`)
      } else {
        parts.push(`${fp}:missing`)
      }
    } catch {
      parts.push(`${fp}:err`)
    }
  }
  return parts.join('|')
}
