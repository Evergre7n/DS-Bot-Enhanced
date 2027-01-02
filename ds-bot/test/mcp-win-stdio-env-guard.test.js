import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { WINDOWS_STDIO_BASE_ENV_KEYS, windowsStdioBaseEnv } from '../src/host/local-agents/win-stdio-env.js'

test('windowsStdioBaseEnv forwards only minimal non-sensitive Windows system variables', () => {
  const env = {
    systemroot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    TEMP: 'C:\\Temp',
    TMP: '  ',
    PATH: 'C:\\secret\\bin',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    OPENAI_API_KEY: 'sk-secret',
  }
  const winEntries = windowsStdioBaseEnv({ platform: 'win32', env })
  assert.deepEqual(winEntries, [
    { name: 'SystemRoot', value: 'C:\\Windows' },
    { name: 'WINDIR', value: 'C:\\Windows' },
    { name: 'ComSpec', value: 'C:\\Windows\\system32\\cmd.exe' },
    { name: 'TEMP', value: 'C:\\Temp' },
  ])
  for (const e of winEntries) {
    assert.ok(WINDOWS_STDIO_BASE_ENV_KEYS.includes(e.name))
  }
  assert.deepEqual(windowsStdioBaseEnv({ platform: 'linux', env }), [])
  assert.deepEqual(windowsStdioBaseEnv({ platform: 'darwin', env }), [])
})

test('mcp-stdio.js exempts loopback URLs from proxy env vars before fetch', () => {
  const src = readFileSync(new URL('../src/host/local-agents/mcp-stdio.js', import.meta.url), 'utf8')
  assert.ok(src.includes('process.env.NO_PROXY = bypass'))
  assert.ok(src.includes("host.startsWith('127.')"))
})
