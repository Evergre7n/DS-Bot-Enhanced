import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  extractPeerReplyRecipient,
  isPeerRequestInputs,
  promoteOwnTurnTexts,
} from '../src/client/text.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

test('extractPeerReplyRecipient resolves upstream asker on multi-hop role=reply turns and folds text out of visible bubbles', () => {
  const rosterById = {
    'sid-moss2': { id: 'sid-moss2', name: 'MOSS2', color: 'blue' },
    'sid-moss7': { id: 'sid-moss7', name: 'MOSS7', color: 'pink' },
  }
  const multiHopInputs = [{
    role: 'user',
    source: {
      kind: 'bot',
      form: 'relay',
      role: 'reply',
      senderName: 'MOSS7',
      senderSessionId: 'sid-moss7',
    },
    content: [{
      type: 'text',
      text: '[Reply from MOSS7 · for the work MOSS2 asked you for; your answer goes to MOSS2 once everything you handed on is back]\nAudit passed 26/26.',
    }],
  }]

  const recipient = extractPeerReplyRecipient(multiHopInputs, rosterById)
  assert.ok(recipient, 'multi-hop reply must resolve upstream asking Bot')
  assert.equal(recipient.id, 'sid-moss2')
  assert.equal(recipient.name, 'MOSS2')
  assert.equal(isPeerRequestInputs(multiHopInputs), true)

  const promoted = promoteOwnTurnTexts({
    rawTexts: ['MOSS7 passed your 26 items; please finalize the supplemental package.'],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: multiHopInputs,
    sessionId: 'sid-moss1',
    isPeerRequestReply: Boolean(recipient),
    turnHasUserReport: false,
    running: false,
  })
  assert.deepEqual(promoted.visibleTexts, [])
  assert.equal(promoted.bgTexts.length, 1)

  // Negative control: closed internal peer receipt must NOT falsely claim a peer reply recipient
  const closedReceiptInputs = [{
    role: 'user',
    source: {
      kind: 'bot',
      form: 'relay',
      role: 'reply',
      senderName: 'MOSS5',
      senderSessionId: 'sid-moss5',
    },
    content: [{
      type: 'text',
      text: '[Internal peer receipt from MOSS5 · the original exchange is closed. If nothing else is requested, return only [PASS].]',
    }],
  }]
  assert.equal(extractPeerReplyRecipient(closedReceiptInputs, rosterById), undefined)
})

test('host-process.mjs unpackedFresh accepts decoupled shell vs ds-bot plugin versions when app.asar and host-unpacked match peer-to-peer', () => {
  const hpSrc = readFileSync(join(REPO_ROOT, 'optional-electron-shell-patches/host-process.mjs'), 'utf8')
  const checkFresh = new Function(
    'statSync', 'readFileSync', 'dirname', 'join', 'resourcesDir', 'entry', 'unpackedEntry',
    `${hpSrc.slice(hpSrc.indexOf('const readManifestVersion ='), hpSrc.indexOf('const useNativeNode ='))}\nreturn unpackedFresh;`,
  )
  const tmp = mkdtempSync(join(tmpdir(), 'v40-unpacked-'))
  try {
    const resourcesDir = join(tmp, 'resources')
    const asarSrc = join(resourcesDir, 'app.asar', 'src')
    const asarPlugin = join(resourcesDir, 'app.asar', 'node_modules', 'ds-bot')
    const unpSrc = join(resourcesDir, 'host-unpacked', 'src')
    const unpPlugin = join(resourcesDir, 'host-unpacked', 'node_modules', 'ds-bot')
    for (const d of [asarSrc, asarPlugin, unpSrc, unpPlugin]) mkdirSync(d, { recursive: true })
    const entry = join(asarSrc, 'host.mjs')
    const unpackedEntry = join(unpSrc, 'host.mjs')
    writeFileSync(entry, 'export {}\n')
    writeFileSync(unpackedEntry, 'export {}\n')

    // Decoupled shell 0.3.10 + plugin 18.45.40 matching across app.asar and host-unpacked -> true
    writeFileSync(join(resourcesDir, 'app.asar', 'package.json'), JSON.stringify({ version: '0.3.10' }))
    writeFileSync(join(resourcesDir, 'host-unpacked', 'package.json'), JSON.stringify({ version: '0.3.10' }))
    writeFileSync(join(asarPlugin, 'package.json'), JSON.stringify({ version: '18.45.40' }))
    writeFileSync(join(unpPlugin, 'package.json'), JSON.stringify({ version: '18.45.40' }))
    assert.equal(checkFresh(statSync, readFileSync, dirname, join, resourcesDir, entry, unpackedEntry), true)

    // Stale unpacked plugin 18.45.39 vs asar plugin 18.45.40 -> false
    writeFileSync(join(unpPlugin, 'package.json'), JSON.stringify({ version: '18.45.39' }))
    assert.equal(checkFresh(statSync, readFileSync, dirname, join, resourcesDir, entry, unpackedEntry), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
