import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ENGINES, acpMode } from '../src/host/local-agents/engines.js'
import { launchOf } from '../src/host/local-agents/discover.js'
import {
  clearDesktopContextWindowCache,
  externalHarnessConfigStamp,
  readDesktopContextWindow,
} from '../src/host/local-agents/desktop-context-window.js'

test('v18.45.3: Grok Build (local-cursor-cli) advertises agent/plan/ask mode mapping and agent alias', () => {
  const spec = ENGINES['local-cursor-cli']
  assert.equal(spec.name, 'Grok Build (Cursor CLI)')
  assert.deepEqual(spec.commands, ['cursor-agent', 'agent'])
  const advertised = [
    { id: 'agent', name: 'Agent' },
    { id: 'plan', name: 'Plan' },
    { id: 'ask', name: 'Ask' },
  ]
  assert.equal(acpMode('read-only', advertised, spec.modes), 'plan')
  assert.equal(acpMode('workspace-write', advertised, spec.modes), 'agent')
  assert.equal(acpMode('danger-full-access', advertised, spec.modes), 'agent')
  const grokSpec = ENGINES['local-grok-cli']
  assert.equal(grokSpec.name, 'Grok Build CLI')
  assert.equal(grokSpec.signIn, 'grok login')
  assert.deepEqual(grokSpec.signedIn, { args: ['status'] })
})

test('v18.45.3: desktop-context-window reads Grok Build model-catalog.json accurately without mis-inheriting defaultModel', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-grok-ctx-'))
  try {
    const cursorHome = join(root, '.cursor')
    const grokHome = join(root, '.grok')
    mkdirSync(cursorHome, { recursive: true })
    mkdirSync(join(grokHome, 'build-desktop'), { recursive: true })
    writeFileSync(join(cursorHome, 'cli-config.json'), JSON.stringify({
      model: { modelId: 'grok-4.7' },
      modelParameters: {
        'grok-4.7': [{ id: 'context', value: '256k' }],
        'composer-2.5': [{ id: 'fast', value: 'false' }],
      },
    }))
    writeFileSync(join(grokHome, 'build-desktop', 'model-catalog.json'), JSON.stringify({
      version: 1,
      accounts: {
        'acct-old': {
          usedAtMs: 1000,
          slots: { catalog: { value: { options: [{ id: 'composer-2.5', contextWindow: { standard: 128000 } }] } } },
        },
        'acct-new': {
          usedAtMs: 2000,
          slots: {
            catalog: {
              value: {
                options: [
                  { id: 'composer-2.5', contextWindow: { standard: 200000, max: 200000 } },
                  { id: 'gpt-6.2-sol', contextWindow: { standard: 272000, max: 1000000 } },
                  { id: 'grok-4.7', contextWindow: { standard: 256000, max: 500000 } },
                  { id: 'gemini-3.8-flash', contextWindow: { standard: 1000000, max: 1000000 } },
                ],
              },
            },
          },
        },
      },
    }))
    clearDesktopContextWindowCache()
    const dirs = { cursorHome, grokHome }
    assert.deepEqual(readDesktopContextWindow({ route: 'local-cursor-cli', model: 'default[]', dirs }), { contextWindow: 256000, source: 'cursor-desktop' })
    assert.deepEqual(readDesktopContextWindow({ route: 'local-cursor-cli', model: 'grok-4.7[context=500k,fast=true]', dirs }), { contextWindow: 500000, source: 'cursor-desktop' })
    assert.deepEqual(readDesktopContextWindow({ route: 'local-cursor-cli', model: 'composer-2.5', dirs }), { contextWindow: 200000, source: 'grok-build-desktop' })
    assert.deepEqual(readDesktopContextWindow({ route: 'local-cursor-cli', model: 'gpt-6.2-sol', dirs }), { contextWindow: 272000, source: 'grok-build-desktop' })
    assert.deepEqual(readDesktopContextWindow({ route: 'local-grok-cli', model: 'gemini-3.8-flash', dirs }), { contextWindow: 1000000, source: 'grok-build-desktop' })
    assert.equal(readDesktopContextWindow({ route: 'local-cursor-cli', model: 'unknown-model-xyz', dirs }), undefined)

    const stamp = externalHarnessConfigStamp({ route: 'local-cursor-cli', dirs })
    assert.ok(stamp.includes('cli-config.json:'))
    assert.ok(stamp.includes('model-catalog.json:'))
  } finally {
    clearDesktopContextWindowCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v18.45.3: launchOf unwraps both cursor-agent.cmd and agent.cmd while ignoring .previous directories', () => {
  const shim = '@echo off\r\n%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\r\n'
  const exists = (p) => [
    'C:\\Users\\demo\\AppData\\Local\\cursor-agent\\versions\\2026.12.10-bbb5732\\node.exe',
    'C:\\Users\\demo\\AppData\\Local\\cursor-agent\\versions\\2026.12.10-bbb5732\\index.js',
  ].includes(p)
  const readdir = () => [
    { name: '2026.10.22-27dcf5f', isDirectory: () => true },
    { name: '2026.12.10-bbb5732.previous', isDirectory: () => true },
    { name: '2026.12.10-bbb5732', isDirectory: () => true },
  ]
  for (const exe of [
    'C:\\Users\\demo\\AppData\\Local\\cursor-agent\\cursor-agent.cmd',
    'C:\\Users\\demo\\AppData\\Local\\cursor-agent\\agent.cmd',
  ]) {
    const res = launchOf(exe, ['acp'], {
      platform: 'win32',
      readFile: () => shim,
      exists,
      readdir,
    })
    assert.equal(res.file, 'C:\\Users\\demo\\AppData\\Local\\cursor-agent\\versions\\2026.12.10-bbb5732\\node.exe')
    assert.deepEqual(res.args, ['C:\\Users\\demo\\AppData\\Local\\cursor-agent\\versions\\2026.12.10-bbb5732\\index.js', 'acp'])
  }
})
