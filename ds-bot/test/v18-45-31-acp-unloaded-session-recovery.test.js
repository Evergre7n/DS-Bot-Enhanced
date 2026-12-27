// v18.45.31 regression tests:
// 1. isUnloadedNativeAcpSessionError classifies raw JSON-RPC -32602, wrapped LlmError, and nested causes while rejecting unrelated errors.
// 2. acp-effort.mjs immediately exits when an isolated zcode/minimaxCode native child exits after loading a session (preventing a 5-minute zombie bridge returning -32602),
//    and immediately rejects in-flight prompts with ACP_UPSTREAM_TRANSPORT instead of hanging until ACP_PROGRESS_TIMEOUT.
// 3. LocalAgentAdapter.stream() self-heals a zero-progress -32602 unloaded native ACP session error by rolling back handed, closing the stale live worker (preserving cliSessionId),
//    and transparently reloading via session/load once (RESUME_RETRIED), while bounding retries to at most 1 attempt.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { LocalAgentAdapter, isUnloadedNativeAcpSessionError } from '../src/host/local-agents/adapter.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const BRIDGE_SCRIPT = path.join(REPO_ROOT, 'optional-bridges', 'zcode-native-bridge', 'acp-effort.mjs')

test('v18.45.31: isUnloadedNativeAcpSessionError accurately identifies unloaded session errors', () => {
  assert.equal(isUnloadedNativeAcpSessionError({ code: -32602, message: 'Load the existing native session before using its id.' }), true)
  assert.equal(isUnloadedNativeAcpSessionError({ code: 'LOCAL_AGENT_ERROR', message: 'Load the existing native session before using its id. (JSON-RPC -32602)' }), true)
  assert.equal(isUnloadedNativeAcpSessionError({ code: 'ACP_UPSTREAM_ERROR', data: { rpc_code: -32602, detail: 'Load the existing native session before using its id.' } }), true)
  assert.equal(isUnloadedNativeAcpSessionError({ message: 'wrapped', cause: { message: 'native session is not loaded' } }), true)

  assert.equal(isUnloadedNativeAcpSessionError(null), false)
  assert.equal(isUnloadedNativeAcpSessionError({ code: -32602, message: 'Invalid model value' }), false)
  assert.equal(isUnloadedNativeAcpSessionError({ code: 'LOCAL_AGENT_PERMISSION', message: 'ZCode permission selection was not confirmed' }), false)
  assert.equal(isUnloadedNativeAcpSessionError({ code: 'ACP_SESSION_BUSY', message: 'A prompt is already running for this session' }), false)
})

test('v18.45.31: acp-effort.mjs exits immediately when owned zcode child dies (no -32602 zombie shell) and fails in-flight prompt fast', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-v184531-bridge-'))
  const fakeLauncher = path.join(tmpDir, 'fake-launcher.mjs')
  fs.writeFileSync(fakeLauncher, `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
    return;
  }
  if (msg.method === 'session/load') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [] } }) + '\\n');
    if (process.env.FAKE_EXIT_AFTER_LOAD_MS) {
      setTimeout(() => process.exit(0), Number(process.env.FAKE_EXIT_AFTER_LOAD_MS));
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    if (process.env.FAKE_EXIT_DURING_PROMPT === '1') {
      setTimeout(() => process.exit(1), 40);
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`, 'utf8')

  try {
    // Subcase A: inner child exits while idle after session/load -> bridge exits promptly instead of staying alive 5 min
    {
      const launched = Date.now()
      const child = spawn(process.execPath, [BRIDGE_SCRIPT, 'zcode'], {
        env: { ...process.env, DSBOT_HARNESS_LAUNCHER: fakeLauncher, FAKE_EXIT_AFTER_LOAD_MS: '80', DSBOT_ACP_BRIDGE_IDLE_MS: '60000' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      t.after(() => { if (child.exitCode === null && child.stdin.writable) child.stdin.end() })
      const replies = []
      const rl = createInterface({ input: child.stdout })
      const loaded = new Promise(resolve => {
        rl.on('line', ln => {
          try {
            const msg = JSON.parse(ln)
            replies.push(msg)
            if (msg.id === 2 && msg.result?.sessionId === 'sess-step0') resolve(Date.now())
          } catch {}
        })
      })
      const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'sess-step0', cwd: tmpDir, mcpServers: [] } }) + '\n')

      // 分开约束进程启动和子进程退出。计时从确认加载开始，仍包含模拟进程退出前的 80 ms。
      const t0 = await Promise.race([
        loaded,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Bridge startup did not complete')), 10000).unref()),
      ])
      const exitCode = await Promise.race([
        exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Bridge stayed alive as zombie after owned child exited!')), 2500).unref()),
      ])
      const dt = Date.now() - t0
      t.diagnostic(`Load ${t0 - launched}ms, idle exit ${dt}ms`)
      assert.equal(exitCode, 0)
      assert.ok(dt < 2000, `Expected bridge to exit promptly, took ${dt}ms`)
      assert.ok(replies.some(r => r.id === 2 && r.result?.sessionId === 'sess-step0'))
    }

    // Subcase B: inner child crashes mid-prompt -> bridge sends fast ACP_UPSTREAM_TRANSPORT error and exits
    {
      const launched = Date.now()
      const child = spawn(process.execPath, [BRIDGE_SCRIPT, 'zcode'], {
        env: { ...process.env, DSBOT_HARNESS_LAUNCHER: fakeLauncher, FAKE_EXIT_DURING_PROMPT: '1', DSBOT_ACP_BRIDGE_IDLE_MS: '60000' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      t.after(() => { if (child.exitCode === null && child.stdin.writable) child.stdin.end() })
      const replies = []
      let onLoadReply
      const loadReplied = new Promise((resolve) => { onLoadReply = resolve })
      const rl = createInterface({ input: child.stdout })
      const rlClosed = new Promise((resolve) => rl.once('close', resolve))
      rl.on('line', (ln) => {
        try {
          const obj = JSON.parse(ln)
          replies.push(obj)
          if (obj.id === 2) onLoadReply?.()
        } catch {}
      })
      const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'sess-step0-crash', cwd: tmpDir, mcpServers: [] } }) + '\n')
      await Promise.race([
        loadReplied,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for session/load reply')), 10000).unref()),
      ])
      const submitted = Date.now()
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess-step0-crash', prompt: [{ type: 'text', text: 'hi' }] } }) + '\n')

      const exitCode = await Promise.race([
        exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Bridge did not exit after mid-prompt child crash!')), 2500).unref()),
      ])
      t.diagnostic(`Load ${submitted - launched}ms, prompt crash ${Date.now() - submitted}ms`)
      await rlClosed
      assert.equal(exitCode, 1)
      const promptErr = replies.find(r => r.id === 3)
      assert.ok(promptErr?.error, 'Expected fast JSON-RPC error reply for crashed in-flight prompt')
      assert.equal(promptErr.error.code, 'ACP_UPSTREAM_TRANSPORT')
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v18.45.31: LocalAgentAdapter.stream() transparently reloads via session/load on zero-progress -32602 and bounds retries', async () => {
  const makeHarness = ({ failCount }) => {
    const records = new Map([
      ['s-step0', { route: 'local-devin-cli', cliSessionId: 'native-step0-1', handedId: 'm0', cwd: process.cwd(), model: 'glm-5', promptHash: 'h0' }],
    ])
    let openCalls = []
    let promptCalls = 0
    let forgetCalls = 0
    const promptInputs = []
    const engine = {
      caps: { image: false },
      supportsImages: () => false,
      async open(contextKey, openArgs) {
        openCalls.push({ contextKey, resumeId: openArgs.resumeId })
        const events = []
        const waiters = []
        const push = (ev) => {
          if (waiters.length) waiters.shift()(ev)
          else events.push(ev)
        }
        return {
          dshSessionId: contextKey,
          acpSessionId: openArgs.resumeId ?? 'native-new',
          dead: false,
          push,
          next: () => (events.length ? Promise.resolve(events.shift()) : new Promise(r => waiters.push(r))),
        }
      },
      async prompt(session, blocks) {
        promptCalls += 1
        const text = blocks.map(b => b.text).join('')
        promptInputs.push(text)
        if (promptCalls <= failCount) {
          throw Object.assign(new Error('Load the existing native session before using its id.'), { code: -32602 })
        }
        session.push({ type: 'text', text: `recovered:${text.slice(-12)}` })
        session.push({ type: 'done', reason: 'end_turn' })
      },
      async forget() { forgetCalls += 1 },
      async close() {},
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      spawnEngine: () => engine,
      record: key => records.get(key),
      saveRecord: (key, rec) => records.set(key, rec),
      flushRecords: async () => {},
      cwdFor: () => process.cwd(),
      presetFor: () => 'full',
      probeCwd: () => process.cwd(),
      toolsFor: () => [],
      report: () => {},
      rt: { state: { bots: {} }, chatOwners: new Map(), groupOwners: new Map(), chatOf: () => 's-step0', warn: () => {}, noteLocalAgentEvent: () => {} },
    })
    return { adapter, records, getStats: () => ({ openCalls, promptCalls, forgetCalls, promptInputs }) }
  }

  // Subcase A: single -32602 on stale live -> closes stale live, rolls back handed, re-opens with session/load (resumeId='native-step0-1'), succeeds cleanly!
  {
    const { adapter, records, getStats } = makeHarness({ failCount: 1 })
    try {
      const opts = {
        provider: 'local-devin-cli',
        model: 'glm-5',
        sessionId: 's-step0',
        system: '',
        messages: [
          { id: 'm0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'earlier' }] },
          { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'check-step0!' }] },
        ],
        tools: [],
        signal: new AbortController().signal,
      }
      const chunks = []
      for await (const chunk of adapter.stream(opts)) chunks.push(chunk)
      const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      const st = getStats()
      assert.equal(st.openCalls.length, 2, 'Expected initial open + 1 transparent reload')
      assert.equal(st.openCalls[1].resumeId, 'native-step0-1', 'Reload MUST preserve original native cliSessionId')
      assert.equal(st.forgetCalls, 1, 'Expected stale live to be closed before reload')
      assert.equal(st.promptCalls, 2)
      assert.deepEqual(st.promptInputs, ['check-step0!', 'check-step0!'])
      assert.match(text, /recovered:.*check-step0!/)
      assert.equal(records.get('s-step0').handedId, 'm1')
      assert.equal(records.get('s-step0').cliSessionId, 'native-step0-1')
    } finally {
      await adapter.dispose()
    }
  }

  // Subcase B: persistent -32602 -> stops after 1 bounded retry (no infinite loop) and leaves stale live closed
  {
    const { adapter, getStats } = makeHarness({ failCount: 5 })
    try {
      const opts = {
        provider: 'local-devin-cli',
        model: 'glm-5',
        sessionId: 's-step0',
        system: '',
        messages: [
          { id: 'm0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'earlier' }] },
          { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fail-bounded' }] },
        ],
        tools: [],
        signal: new AbortController().signal,
      }
      await assert.rejects(async () => {
        for await (const chunk of adapter.stream(opts)) { void chunk }
      }, /Load the existing native session before using its id/)
      const st = getStats()
      assert.equal(st.openCalls.length, 2, 'Retry must be strictly bounded to 1 reload')
      assert.equal(st.promptCalls, 2)
      assert.equal(adapter.live.size, 0, 'Stale live MUST be evicted even after bounded retry fails')
    } finally {
      await adapter.dispose()
    }
  }
})
