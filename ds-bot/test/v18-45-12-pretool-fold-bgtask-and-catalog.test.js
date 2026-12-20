// Regression tests for DS Bot v18.45.12:
// 1. Folding intermediate pre-tool commentary bubbles into StepActivityFold bgNotes (Agent7 17:18 5-bubble flood)
// 2. Witness activeBackgroundTasks() tracking running native CLI background tasks until SYSTEM_MESSAGE completion
// 3. AntigravityEngine.prompt() auto-retrying transient clean zero-output empty end_turn once
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginNativeStatusWitness } from '../src/host/local-agents/antigravity-status.js'
import { splitPreToolStepTexts } from '../src/client/text.js'

test('v18.45.12: splitPreToolStepTexts folds Agent7 5 pre-tool monologues into preToolBgTexts while preserving final verdict bubble', () => {
  const runningBlocks = [
    { kind: 'reasoning', text: 'Checking rules...' },
    { kind: 'text', text: '收到，开始 r1 隔离包独审。模型刚切换，先按门闩补读规约。' },
    { kind: 'reasoning', text: '▸ Read gemini.md\n▸ Read ds-bot.md' },
    { kind: 'text', text: 'Playwright 可用；现在写独立静态核验脚本。' },
    { kind: 'reasoning', text: '▸ Edit m7_static.py\n▸ Run python m7_static.py' },
    { kind: 'text', text: '渲染对拍脚本就绪：后台启动，约 4–6 分钟。' },
    { kind: 'reasoning', text: '▸ Run python m7_render.py\n▸ Waiting for background task (task-23)…' },
  ]
  const liveSplit = splitPreToolStepTexts(runningBlocks)
  assert.equal(liveSplit.preToolBgTexts.length, 3, 'All 3 superseded pre-tool monologues fold while tools continue')
  assert.deepEqual(liveSplit.tailTexts, [], 'Zero foreground bubble clutter while subsequent tools are active')

  // Settled turn ending with final verdict text block -> only the final verdict stays in tailTexts!
  const settledBlocks = [
    ...runningBlocks,
    { kind: 'text', text: '**判语：PASS（P0 0 / P1 0 / P2 0 / P3 3）**' },
  ]
  const settledSplit = splitPreToolStepTexts(settledBlocks, { preserveLastIfOnlyVisible: true })
  assert.equal(settledSplit.preToolBgTexts.length, 3)
  assert.deepEqual(settledSplit.tailTexts, ['**判语：PASS（P0 0 / P1 0 / P2 0 / P3 3）**'])

  // Edge case: closed user turn where model spoke answer then ran 1 trailing cleanup tool without speaking again -> preserves last text
  const trailingCleanupSplit = splitPreToolStepTexts(runningBlocks, { preserveLastIfOnlyVisible: true })
  assert.equal(trailingCleanupSplit.preToolBgTexts.length, 2)
  assert.deepEqual(trailingCleanupSplit.tailTexts, ['渲染对拍脚本就绪：后台启动，约 4–6 分钟。'])
})

test('v18.45.12: witness.activeBackgroundTasks detects running native background tasks and clears them upon SYSTEM_MESSAGE completion', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-agy-bgtask-'))
  try {
    const sid = '3b64deb8-acbb-4071-b2a4-c58d81d1d63f'
    const logDir = join(root, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const tf = join(logDir, 'transcript_full.jsonl')
    const nowIso = new Date().toISOString()
    const base = [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: 'ready' }),
    ]
    writeFileSync(tf, base.join('\n') + '\n', 'utf8')

    const witness = beginNativeStatusWitness({
      nativeSessionId: sid,
      turnId: 2,
      blocks: [{ type: 'text', text: '请继续' }],
      freshSession: false,
      args: ['--gemini-dir', root],
      env: {},
    })
    assert.ok(witness)

    const runningRows = [
      ...base,
      JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\n请继续\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${sid}/task-23\nTask Description: python m7_render.py` }),
      JSON.stringify({ step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${sid}/task-29\nTask Description: Timer: 1s, Prompt: dummy` }),
    ]
    writeFileSync(tf, runningRows.join('\n') + '\n', 'utf8')
    assert.deepEqual(witness.activeBackgroundTasks(), [`${sid}/task-23`], 'Tracks command task-23 while ignoring Timer task-29')

    const finishedRows = [
      ...runningRows,
      JSON.stringify({ step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: nowIso, content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${sid}/task-23 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>` }),
    ]
    writeFileSync(tf, finishedRows.join('\n') + '\n', 'utf8')
    assert.deepEqual(witness.activeBackgroundTasks(), [], 'Clears task-23 once completion SYSTEM_MESSAGE arrives')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

import { install as installProviders } from '../src/host/providers.js'

test('v18.45.12: refreshAllProvidersModels merges upstream models losslessly while keeping legacy aliases and custom contextWindows', async () => {
  const savedStore = {
    providers: {
      'relay-api': {
        displayName: 'Relay API',
        api: 'openai-completions',
        baseURL: 'https://api.example/v1',
        apiKeyEnv: 'RELAY_API_KEY',
        models: [
          { id: 'deepseek-v41-flash-1017-unc', contextWindow: 1048576 },
          { id: 'glm-5.1', contextWindow: 200000 },
        ],
      },
      'temp-down': {
        displayName: 'Temp Down',
        api: 'openai-completions',
        baseURL: 'https://down.example/v1',
        apiKeyEnv: 'DOWN_API_KEY',
        models: [{ id: 'keep-me-on-error' }],
      },
    },
  }
  const settings = {
    describe: () => [{
      ns: 'llm-pi-ai',
      revision: 1,
      value: savedStore,
      user: savedStore,
      base: {},
    }],
    mutate: async (_ns, ops) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path[0] === 'providers' && op.path[2] === 'models') {
          savedStore.providers[op.path[1]].models = op.value
        }
      }
    },
  }
  const credentials = {
    describe: async () => ({ configured: true, writable: true }),
  }
  const ctx = {
    get: name => (name === 'settings' ? settings : name === 'credentials' ? credentials : undefined),
    llm: {
      listProviders: () => [{ id: 'relay-api' }, { id: 'temp-down' }],
      listConfigurableProviders: () => [
        { provider: 'relay-api', displayName: 'Relay API', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'relay-api'], declared: true },
        { provider: 'temp-down', displayName: 'Temp Down', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'temp-down'], declared: true },
      ],
      discoverModels: async (_ns, req) => {
        if (req.provider === 'temp-down') throw new Error('upstream 502')
        return [
          { id: 'custom/deepseek-v4.1-flash-1214', name: 'Custom 1214', contextWindow: 1048576 },
          { id: 'glm-5.1', name: 'GLM 5.1' },
        ]
      },
    },
  }
  const rt = {
    ctx,
    state: { prefs: {} },
    dropCatalog: () => {},
    catalog: async () => [
      ...savedStore.providers['relay-api'].models.map(m => ({ id: m.id, ref: `relay-api/${m.id}`, name: m.name ?? m.id, provider: 'relay-api' })),
      ...savedStore.providers['temp-down'].models.map(m => ({ id: m.id, ref: `temp-down/${m.id}`, name: m.id, provider: 'temp-down' })),
    ],
  }
  installProviders(rt)
  const report = await rt.refreshAllProvidersModels()
  assert.equal(report.available, true)
  const relayRes = report.results.find(r => r.id === 'relay-api')
  assert.equal(relayRes.status, 'refreshed')
  assert.deepEqual(relayRes.models, ['custom/deepseek-v4.1-flash-1214', 'glm-5.1', 'deepseek-v41-flash-1017-unc'])
  const preservedAlias = savedStore.providers['relay-api'].models.find(m => m.id === 'deepseek-v41-flash-1017-unc')
  assert.equal(preservedAlias.contextWindow, 1048576, 'Preserves saved custom contextWindow on legacy alias')
  const downRes = report.results.find(r => r.id === 'temp-down')
  assert.equal(downRes.status, 'kept_existing_on_error')
  assert.deepEqual(savedStore.providers['temp-down'].models.map(m => m.id), ['keep-me-on-error'])
})
