// Local runtime patch (not part of upstream Fei-Craft/DS-Bot plugin; see MODIFICATIONS.md).
// The Host: the shell runs this file in plain Node on Linux and Electron's Node mode elsewhere.
// It boots the app's own `ds-bot` profile
// on a loopback port and reports the launch URL over IPC. With DS_BOT_CHECK, the path of a JSON list
// of Session ids, it boots the first-run check's profile instead and reports which of them it cannot read.
// Follows DeepSeek Harness apps/desktop-host/src/index.ts (MIT); see NOTICE.
import './host-process.mjs'
import { readFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'

// Unref Worker-thread event-loop watchdog: logs HOST_EVENT_LOOP_FROZEN if the main host thread stops ticking for >=30s.
function installEventLoopWatchdog() {
  if (process.env.DS_BOT_CHECK || process.env.DSBOT_DISABLE_WATCHDOG === '1') return
  try {
    const sab = new SharedArrayBuffer(8)
    const heartbeat = new BigInt64Array(sab)
    Atomics.store(heartbeat, 0, BigInt(Date.now()))
    const tick = setInterval(() => {
      Atomics.store(heartbeat, 0, BigInt(Date.now()))
    }, 3_000)
    tick.unref?.()
    const diagPath = process.env.DS_BOT_HOME ? `${process.env.DS_BOT_HOME}/bot/logs/diagnostics.jsonl` : ''
    const workerCode = `
      const { workerData } = require('node:worker_threads');
      const fs = require('node:fs');
      const path = require('node:path');
      const hb = new BigInt64Array(workerData.sab);
      let reportedForBeat = 0n;
      const timer = setInterval(() => {
        const last = Atomics.load(hb, 0);
        const lagMs = Date.now() - Number(last);
        if (lagMs >= 30_000 && reportedForBeat !== last) {
          reportedForBeat = last;
          const line = JSON.stringify({
            time: Date.now(),
            level: 'error',
            source: 'host',
            code: 'HOST_EVENT_LOOP_FROZEN',
            text: 'Host main event loop stopped responding for ' + Math.round(lagMs / 1000) + 's (pid=' + workerData.pid + ').',
          });
          try { process.stderr.write('[ds-bot-watchdog] ' + line + '\n'); } catch {}
          if (workerData.diagPath) {
            try {
              fs.mkdirSync(path.dirname(workerData.diagPath), { recursive: true });
              fs.appendFileSync(workerData.diagPath, line + '\n', 'utf8');
            } catch {}
          }
        }
      }, 5_000);
      timer.unref?.();
    `
    const worker = new Worker(workerCode, { eval: true, workerData: { sab, diagPath, pid: process.pid } })
    worker.unref?.()
    worker.on('error', () => {})
  } catch {}
}
import { inspect } from 'node:util'
import { loadLayeredEnv, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { writeAppPatch } from './app-patch.mjs'
import { CHECK_PROFILE, INSTALL_ANCHOR, loadAppProfile, loadCheckProfile, PROFILE } from './profile.mjs'
import { reconcileGoal } from './goal-patch.mjs'
import { reconcileOfficeRuntime } from './office-patch.mjs'
import { reconcileSearchSelector } from './search-patch.mjs'
import { unreadableSessions } from './session-check.mjs'

const MAX_FATAL_DIAGNOSTIC_CHARS = 64 * 1024

const send = (message) => new Promise((resolve, reject) => {
  if (!process.connected || process.send === undefined) { resolve(); return }
  process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
})

async function main() {
  installEventLoopWatchdog()
  const pnpm = process.argv[2]
  const check = process.env.DS_BOT_CHECK || undefined
  const profile = check === undefined ? loadAppProfile() : loadCheckProfile()
  reportSkippedBundles('dsh', profile)
  // The Office payload is the app's own, for the team profile; the first-run check reads
  // chats without it.
  const office = check === undefined ? reconcileOfficeRuntime(profile) : { patchFiles: [] }
  // ds-bot reads the payload's Node for the Office commands it runs itself.
  if (office.node !== undefined) process.env.DS_BOT_OFFICE_NODE = office.node
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: check === undefined ? PROFILE : CHECK_PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: check === undefined ? [...writeAppPatch(profile), ...reconcileSearchSelector(profile), ...reconcileGoal(profile), ...office.patchFiles] : [],
    args: ['--no-open', '--port', process.env.DS_BOT_PORT || '0'],
    ...(pnpm === undefined ? {} : {
      packageManager: {
        command: process.execPath,
        args: ['--expose-internals', pnpm],
        env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      },
    }),
  })
  let stopping
  const stop = (mode) => {
    if (mode === "freeze") void application.then(running => running.shutdown.shutdown(0, { mode })).catch(() => {});
    return stopping ??= (async () => {
    // A Host that failed to boot has nothing to shut down; the shell already has the failure.
    const running = await application.catch(() => undefined)
    await running?.shutdown.shutdown(0, { mode })
    await send({ type: 'shutdown-complete' })
    if (process.connected) process.disconnect()
  })()
  }
  process.on('message', (message) => { if (message?.type === 'shutdown') void stop(message.mode) })
  process.once('disconnect', () => { void stop() })
  const { ctx } = await application
  if (check !== undefined) {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) throw new Error(`The profile in ${profile.dir} does not store Sessions.`)
    await send({ type: 'checked', unreadable: await unreadableSessions(persistence, JSON.parse(readFileSync(check, 'utf8'))) })
    return
  }
  const [webServer, connection] = [ctx.get('webServer'), ctx.get('connection')]
  // A profile patch can turn these rows off; then the window has nothing to talk to.
  if (webServer === undefined || connection === undefined) throw new Error(`The profile in ${profile.dir} does not start the engine's web server and connection`)
  // ds-bot waits on these before it registers its API. A Session-store failure
  // must reach the shell's error box here, not read as an endless
  // "Setting up your Main Bot…" in a window that looks ready (#516). The Host
  // process attaches the engine log tail — the real cause — to this message.
  const missing = ['sessionController', 'workspaceRegistry'].filter(name => ctx.get(name) === undefined)
  if (missing.length > 0) throw new Error(`The profile in ${profile.dir} did not start ${missing.join(', ')}; the engine log has the cause`)
  const url = connection.authenticatedUrl(`http://127.0.0.1:${String(webServer.port)}`)
  // The window is the owner's page; DSH 0.2.2 builds the injections for the Peer they serve.
  await send({ type: 'ready', url, injections: webServer.collectIndexInjections(connection.browserPeer) })
}

main().catch(async (error) => {
  console.error(error)
  process.exitCode = 1
  const message = error instanceof Error ? error.message : String(error)
  const diagnostic = inspect(error, { depth: 4, maxArrayLength: 50 }).slice(0, MAX_FATAL_DIAGNOSTIC_CHARS)
  await send({ type: 'fatal', message, diagnostic }).catch(() => undefined)
  if (process.connected) process.disconnect()
})
