// Comprehensive tests for DS Bot v18.45.19:
// 1. Long-task progress display (waitingBg -> "等待后台命令", elapsed, last progress, active children)
// 2. Multi-minute liveness & stall detection (process-liveness.js normal_wait vs stalled_suspect -> EXECUTION_STALLED_TIMEOUT)
// 3. Explicit 4-way error classification (TURN_ABORTED_BY_USER / REMOTE_PROCESS_EXIT_NONZERO / LOCAL_AGENT_NETWORK_DISCONNECTED / EXECUTION_STALLED_TIMEOUT / ACP_PROGRESS_TIMEOUT)
// 4. Synchronous cleanup of residual bgWait/localDoing state on turn abort/end
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { classifyChildTree, evaluateLivenessVerdict, probeWorkerLiveness } from '../src/host/local-agents/process-liveness.js'
import { LocalAgentAdapter, toLlmError } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'

test('v18.45.19 [Liveness 1]: classifyChildTree & evaluateLivenessVerdict distinguish normal_wait (active child/CPU/transcript) from stalled_suspect (0 child & 0 delta)', () => {
  const procsWithChild = [
    { pid: 1000, ppid: 500, name: 'agy.exe', cpuSec: 12.5 },
    { pid: 1001, ppid: 1000, name: 'conhost.exe', cpuSec: 0.01 },
    { pid: 1002, ppid: 1000, name: 'python.exe', cpuSec: 4.2 },
    { pid: 1003, ppid: 1002, name: 'ssh.exe', cpuSec: 1.8 },
    { pid: 9999, ppid: 1, name: 'unrelated.exe', cpuSec: 99.0 },
  ]
  const treeActive = classifyChildTree(procsWithChild, 1000)
  assert.equal(treeActive.rootAlive, true)
  assert.equal(treeActive.childCount, 2, 'conhost.exe must be excluded while python.exe & ssh.exe are counted')
  assert.deepEqual(treeActive.activeChildNames, ['python.exe', 'ssh.exe'])

  const vActive = evaluateLivenessVerdict({ ...treeActive, sampledAt: 2000 }, { totalCpuSec: 18.0 })
  assert.equal(vActive.verdict, 'normal_wait')

  // No children, no CPU delta, no transcript growth -> stalled_suspect
  const procsEmpty = [
    { pid: 1000, ppid: 500, name: 'agy.exe', cpuSec: 12.5 },
    { pid: 1001, ppid: 1000, name: 'conhost.exe', cpuSec: 0.01 },
  ]
  const treeEmpty = classifyChildTree(procsEmpty, 1000)
  assert.equal(treeEmpty.childCount, 0)
  const vStall = evaluateLivenessVerdict(
    { ...treeEmpty, sampledAt: 3000, transcriptBytes: 4096, transcriptMtimeMs: 1000 },
    { totalCpuSec: treeEmpty.totalCpuSec, transcriptBytes: 4096, transcriptMtimeMs: 1000 },
  )
  assert.equal(vStall.verdict, 'stalled_suspect')

  // No children, but transcript grew -> normal_wait
  const vTranscript = evaluateLivenessVerdict(
    { ...treeEmpty, sampledAt: 4000, transcriptBytes: 5120, transcriptMtimeMs: 2000 },
    { totalCpuSec: treeEmpty.totalCpuSec, transcriptBytes: 4096, transcriptMtimeMs: 1000 },
  )
  assert.equal(vTranscript.verdict, 'normal_wait')
  assert.equal(vTranscript.transcriptAdvanced, true)
})

test('v18.45.19 [Liveness 2]: probeWorkerLiveness returns unknown on snapshot error (fail-safe against false stall kills)', async () => {
  const sample = await probeWorkerLiveness({
    rootPid: 1234,
    snapshotProcesses: async () => { throw new Error('WMI hiccup') },
  })
  assert.equal(sample.verdict, 'unknown')
  assert.equal(sample.probeError, true)
})

test('v18.45.19 [Liveness 3]: AcpEngine requestPrompt emits waitingBg status heartbeat, keeps alive on normal_wait, and aborts with EXECUTION_STALLED_TIMEOUT when confirmed 0-child stall', async () => {
  // Case A: normal_wait keeps request alive past timeoutMs while emitting waitingBg status
  const engineAlive = new AcpEngine('local-acp-test', { name: 'TestACP', kind: 'acp' })
  engineAlive.child = { pid: 4321 }
  engineAlive.acpStreamStallTimeoutMs = 120
  engineAlive.acpActiveToolStallTimeoutMs = 200
  engineAlive.acpLongWaitProbeAfterMs = 40
  engineAlive.acpLongWaitProbeIntervalMs = 40
  engineAlive.acpBgStatusHeartbeatMs = 30
  engineAlive.acpBgToolShowAfterMs = 20
  engineAlive.probeLivenessFn = async () => ({
    verdict: 'normal_wait',
    childCount: 1,
    activeChildNames: ['ssh.exe'],
    cpuDeltaSec: 0.5,
    transcriptAdvanced: false,
  })
  const pushedAlive = []
  const sessionAlive = { acpSessionId: 's-alive', push: ev => pushedAlive.push(ev) }
  const peerAlive = {
    notify() {},
    request(_m, _p, { signal }) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ stopReason: 'end_turn' }), 260)
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason) }, { once: true })
      })
    },
  }
  // Activate a native tool immediately after request starts
  setTimeout(() => {
    sessionAlive.acpPromptWatch?.toolStates.set('t1', 'in_progress')
    sessionAlive.acpPromptWatch?.toolNotes.set('t1', 'Run upload_moss_1214_to_hf.py')
  }, 10)
  const res = await engineAlive.requestPrompt(peerAlive, sessionAlive, [{ type: 'text', text: 'hi' }])
  assert.equal(res.stopReason, 'end_turn')
  const bgEvents = pushedAlive.filter(e => e.type === 'status' && e.waitingBg === true)
  assert.ok(bgEvents.length >= 1, 'Expected waitingBg status heartbeats')
  assert.ok(bgEvents.some(e => e.livenessVerdict === 'normal_wait' && e.activeChildren?.includes('ssh.exe')))
  assert.equal(pushedAlive.at(-1)?.waitingBg, false, 'Must clear waitingBg on completion')

  // Case B: 0 active children & 0 progress -> EXECUTION_STALLED_TIMEOUT
  const engineStall = new AcpEngine('local-acp-stall', { name: 'TestACP', kind: 'acp' })
  engineStall.child = { pid: 4322 }
  engineStall.acpStreamStallTimeoutMs = 150
  engineStall.acpLongWaitProbeAfterMs = 40
  engineStall.acpLongWaitProbeIntervalMs = 40
  engineStall.probeLivenessFn = async () => ({
    verdict: 'stalled_suspect',
    childCount: 0,
    activeChildNames: [],
    cpuDeltaSec: 0,
    transcriptAdvanced: false,
  })
  const sessionStall = { acpSessionId: 's-stall', push() {} }
  const peerStall = {
    notify() {},
    request(_m, _p, { signal }) {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  }
  await assert.rejects(
    () => engineStall.requestPrompt(peerStall, sessionStall, [{ type: 'text', text: 'hi' }]),
    err => err?.code === 'EXECUTION_STALLED_TIMEOUT',
    'Confirmed 0-child silent stall must fail with EXECUTION_STALLED_TIMEOUT',
  )
})

test('v18.45.19 [Error Classification]: toLlmError & client turn-error/diagnostics/i18n distinguish all 4 failure categories cleanly', () => {
  const eAbort = toLlmError(Object.assign(new Error('killed by SIGTERM'), { code: 'REMOTE_ABORTED_BY_SIGNAL' }))
  assert.equal(eAbort.code, 'TURN_ABORTED_BY_USER')

  const eExit = toLlmError(Object.assign(new Error('remote python exited 2'), { code: 'REMOTE_PROCESS_EXIT_NONZERO' }))
  assert.equal(eExit.code, 'REMOTE_PROCESS_EXIT_NONZERO')

  const eNet = toLlmError(Object.assign(new Error('Connection reset by peer (ECONNRESET)'), { code: 'SSH_NETWORK_DISCONNECTED' }))
  assert.equal(eNet.code, 'LOCAL_AGENT_NETWORK_DISCONNECTED')

  const eStall = toLlmError(Object.assign(new Error('0 active children'), { code: 'EXECUTION_STALLED_TIMEOUT' }))
  assert.equal(eStall.code, 'EXECUTION_STALLED_TIMEOUT')

  const turnErrSrc = readFileSync(join(import.meta.dirname, '../src/client/turn-error.js'), 'utf8')
  const diagSrc = readFileSync(join(import.meta.dirname, '../src/client/diagnostics.js'), 'utf8')
  const i18nSrc = readFileSync(join(import.meta.dirname, '../src/client/i18n.js'), 'utf8')
  for (const code of ['TURN_ABORTED_BY_USER', 'REMOTE_PROCESS_EXIT_NONZERO', 'LOCAL_AGENT_NETWORK_DISCONNECTED', 'EXECUTION_STALLED_TIMEOUT', 'ACP_PROGRESS_TIMEOUT']) {
    assert.ok(turnErrSrc.includes(code), `turn-error.js missing ${code}`)
    assert.ok(diagSrc.includes(code), `diagnostics.js missing ${code}`)
  }
  assert.ok(i18nSrc.includes("'Waiting for background command': '等待后台命令'"))
  assert.ok(i18nSrc.includes("'This task was stopped before it finished.': '任务已被主动终止。'"))
  assert.ok(i18nSrc.includes("'The remote or background process exited with an error.': '远端或后台子进程异常退出（连接未断开）。'"))
  assert.ok(i18nSrc.includes("'The network connection was lost while running this task.': '网络连接断开，进程通信中断。'"))
})

test('v18.45.19 [UI & State Cleanup]: activity-row, cells, sidebar, turns, and antigravity-status wire bgWait cleanly and clear on abort/end', () => {
  const rowSrc = readFileSync(join(import.meta.dirname, '../src/client/activity-row.js'), 'utf8')
  const cellsSrc = readFileSync(join(import.meta.dirname, '../src/client/cells.js'), 'utf8')
  const sideSrc = readFileSync(join(import.meta.dirname, '../src/client/sidebar.js'), 'utf8')
  const turnsSrc = readFileSync(join(import.meta.dirname, '../src/host/turns.js'), 'utf8')
  const statusSrc = readFileSync(join(import.meta.dirname, '../src/host/local-agents/antigravity-status.js'), 'utf8')

  assert.match(cellsSrc, /export function bgWaitLabel\(/)
  assert.match(cellsSrc, /doing\.waitingBg === true/)
  assert.match(rowSrc, /bgWaitLabel\(botWork/)
  assert.match(rowSrc, /isBgWaiting \? \{ key: `bg:\$\{bgLabel\}`/)
  assert.match(sideSrc, /botWork\?\.waitingBg === true/)
  assert.match(turnsSrc, /event\.type === 'status' && event\.waitingBg === true/)
  assert.match(turnsSrc, /entry\.bgWait = undefined/)
  assert.match(statusSrc, /backgroundTaskDetails\(\)/)
  assert.match(statusSrc, /transcriptFile\(\)/)
  assert.equal(typeof AntigravityEngine, 'function')
  assert.equal(typeof LocalAgentAdapter, 'function')
})
