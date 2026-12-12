// Compatibility identifiers are kept here so released installs can upgrade in place.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const PRODUCT_NAME = 'DS Bot Enhanced'
export const APP_ID = 'io.github.evergre7n.dsbotenhanced'
export const LEGACY_PRODUCT_NAME = 'DeepSeek Bot'
export const LEGACY_ENGINE = 'deepseek-bot-engine'
export const LEGACY_ARTIFACT_PREFIX = 'DeepSeek-Bot'

// Enhanced owns its Chromium profile even if upstream has already been installed.
export function configureIdentity(app, { env = process.env, platform = process.platform, mkdir = mkdirSync } = {}) {
  const userData = env.DS_BOT_SHELL_DATA || join(app.getPath('appData'), PRODUCT_NAME)
  mkdir(userData, { recursive: true })
  app.setName(PRODUCT_NAME)
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
  if (platform === 'win32') app.setAppUserModelId(APP_ID)
  return { userData, legacy: false }
}
