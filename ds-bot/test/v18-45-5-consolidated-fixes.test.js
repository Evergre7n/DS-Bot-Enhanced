// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AcpEngine,
  isMiniMaxTransientBusyError,
  isRetriableMiniMaxTransportError,
} from '../src/host/local-agents/acp.js'

test('v18.45.5: classifies MiniMax OAuth sync jitter as retriable transport while preserving quota/auth blocks', () => {
  assert.equal(
    isRetriableMiniMaxTransportError({
      code: 'ACP_UPSTREAM_ERROR',
      message: 'Internal error: MiniMax Code Runtime failed: LocalModelResolver: managed OAuth bearer is not synced for provider "minimax".',
    }),
    true,
  )
  assert.equal(
    isRetriableMiniMaxTransportError({
      code: 'ACP_UPSTREAM_ERROR',
      message: 'Internal error: MiniMax Code Runtime failed: usage limit reached (2056)',
    }),
    false,
  )
  assert.equal(
    isRetriableMiniMaxTransportError({
      code: 'ACP_UPSTREAM_ERROR',
      message: 'invalid api key (401)',
    }),
    false,
  )
  assert.equal(
    isMiniMaxTransientBusyError({
      code: 'ACP_SESSION_BUSY',
      message: 'Internal error: MiniMax Code Runtime failed: Session already has an active Turn.',
    }),
    true,
  )
})

test('v18.45.5: rotates unrecoverable timed-out MiniMax session via session/close + session/new and refuses scope/auth bypass', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-mm-rot-'))
  try {
    const calls = []
    const statuses = []
    const fakePeer = {
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'session/load') {
          throw Object.assign(new Error('session/load timed out after 60000ms'), {
            code: 'ACP_UPSTREAM_TIMEOUT',
            data: { rpc_code: -32603 },
          })
        }
        if (method === 'session/close') return {}
        if (method === 'session/new') {
          return {
            sessionId: 'mvs_fresh_rotated_001',
            configOptions: [
              { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
            ],
          }
        }
        if (method === 'session/set_config_option') {
          return {
            configOptions: [
              { id: 'mode', category: 'mode', type: 'select', currentValue: params.value, options: [{ value: params.value, name: params.value }] },
            ],
          }
        }
        return {}
      },
    }

    const eng = Object.create(AcpEngine.prototype)
    Object.assign(eng, {
      route: 'local-acp-agent-minimax1',
      engine: { name: 'MiniMax Code', kind: 'acp', nativeMiniMax: true, modes: { 'danger-full-access': ['default'] } },
      minimaxScopeRoot: workDir,
      openCodeIsolated: true,
      openCodeContext: 'ctx-peer-01',
      peer: fakePeer,
      caps: { agentName: 'minimax-code', agentVersion: '0.7.4', mcpHttp: false },
      sessions: new Map(),
      defaultEfforts: new Map(),
      sessionEfforts: new Map(),
      listed: { configOptions: [], modes: [], models: [] },
      hasModelConfig: true,
      ensure: async () => fakePeer,
    })

    const sess = await eng.open('ctx-peer-01', {
      cwd: workDir,
      mcp: undefined,
      resumeId: 'mvs_oversized_legacy_001',
      preset: 'danger-full-access',
      model: 'default',
      hostSessionId: 'session-bot-peer-01',
      onMiniMaxMissingResume: async st => { statuses.push(st) },
    })

    assert.equal(sess.acpSessionId, 'mvs_fresh_rotated_001')
    assert.equal(sess.miniMaxReplacementFor, 'mvs_oversized_legacy_001')
    assert.deepEqual(calls.map(c => c.method), ['session/load', 'session/close', 'session/new'])
    assert.equal(statuses.length, 2)
    assert.equal(statuses[0].state, 'confirmed-unrecoverable')
    assert.equal(statuses[1].state, 'replacement-opened')
    assert.equal(statuses[1].newNativeSessionId, 'mvs_fresh_rotated_001')

    const scopePeer = {
      async request(method) {
        if (method === 'session/load') {
          throw Object.assign(new Error('Project scope mismatch'), { code: 'LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED' })
        }
        return {}
      },
    }
    eng.peer = scopePeer
    eng.ensure = async () => scopePeer
    await assert.rejects(
      eng.open('ctx-peer-02', {
        cwd: workDir,
        mcp: undefined,
        resumeId: 'mvs_untrusted_001',
        preset: 'danger-full-access',
        model: 'default',
        hostSessionId: 'session-bot-peer-01',
        onMiniMaxMissingResume: async () => {},
      }),
      { code: 'LOCAL_AGENT_RESUME_UNVERIFIED' },
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
