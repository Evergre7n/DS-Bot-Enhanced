import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hostRootFromExecutable, preferredNodeExecutable } from '../src/host/local-agents/acp.js'

function install(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsbot-acp-layout-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const executable = (...parts) => {
    const dir = join(root, ...parts.slice(0, -1))
    mkdirSync(dir, { recursive: true })
    const path = join(dir, parts.at(-1))
    writeFileSync(path, '')
    return path
  }
  return { root, executable }
}

test('ACP finds the Enhanced install root in flat and versioned desktop layouts', t => {
  const { root, executable } = install(t)
  for (const base of ['DS Bot.exe','DS Bot Enhanced.exe','dsbot-enhanced']) {
    assert.equal(hostRootFromExecutable(executable(base)), root)
    assert.equal(hostRootFromExecutable(executable('app','DS Bot 0.4.15',base)), root)
  }
  for (const name of ['DS Bot Enhanced extra.exe', 'DS Bot Enhanced.exe.bak', 'unrelated.exe']) {
    assert.throws(() => hostRootFromExecutable(executable(name)), { code: 'INVALID_HARNESS_ROOT' })
  }
})

test('ACP uses a known native runtime for stdio even with a branded app path', t => {
  const { executable } = install(t)
  const desktop = executable('DS Bot Enhanced.exe')
  const runtime = process.platform === 'win32' ? executable('runtime','node.exe') : executable('runtime','bin','node')
  assert.deepEqual(preferredNodeExecutable(desktop), { command:runtime, isElectron:false })
})

test('a native Node host never launches the desktop shell for its stdio bridges', t => {
  const { executable } = install(t)
  const old = process.env.DS_BOT_APP_EXEC
  try {
    process.env.DS_BOT_APP_EXEC = executable('DS Bot Enhanced.exe')
    assert.deepEqual(preferredNodeExecutable(), { command:process.execPath, isElectron:false })
  } finally {
    if (old === undefined) delete process.env.DS_BOT_APP_EXEC
    else process.env.DS_BOT_APP_EXEC = old
  }
})

test('Electron mode stays enabled on the Enhanced application fallback', t => {
  const { executable } = install(t)
  const file = executable('DS Bot Enhanced.exe')
  const before = Object.getOwnPropertyDescriptor(process.versions,'electron')
  try {
    Object.defineProperty(process.versions, 'electron', { value:'fixture', configurable:true })
    assert.deepEqual(preferredNodeExecutable(file), { command:file, isElectron:true })
  } finally {
    if (before) Object.defineProperty(process.versions, 'electron', before)
    else delete process.versions.electron
  }
})
