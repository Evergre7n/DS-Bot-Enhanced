import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'vite'

test('standalone desktop resolves the shared settings and conversation views', async () => {
  // 走桌面实际入口和别名，不写入用户目录或覆盖已有构建。
  const result = await build({
    configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)),
    build: { write: false },
    logLevel: 'silent',
  })
  const files = [result].flat().flatMap(bundle => bundle.output)
  assert.ok(files.some(file => file.type === 'asset' && file.fileName === 'index.html'))
  assert.ok(files.some(file => file.type === 'chunk' && file.isEntry && file.code.length > 0))
})
