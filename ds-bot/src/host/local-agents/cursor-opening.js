// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const pins = {
  'cursor-hook.mjs': new Set([
    '0dad76896d825efc848eed464be42f74b9f287673ab0846e0d36483632995ce6',
    '19074bdf289d2b85c7b168c0d5ddb14a26cb6847d25707bd97d2e70e30fc3b8f',
    '262c2dd5b0b8cbe64380853136bb2dc56601eff79dc24624542ac30b44b066b3',
    '417dd932a4092a96756294db892227e403f596322dbb68aecf1fa06314a4febf',
    '257ef95cc771f8ea710d82d9c4ae31fc9f4e9ed8c6e82d9e5762ed9d02d2a95c',
    'e4b12cd23b56f76e9924ce2fe7d99d3e9b12ba0b4b217707c5326ece01f03d72',
  ]),
  'core.mjs': new Set([
    'f423db0b0c79dad157000ce65ab0105a186cfa2a9e707f2b4cad809c8afc402f',
    '6271525301bf0e0f57401f49703d023c62581a6ea21c31265c82208a75148062',
    '658058234aade3615138c8c60ea56f7dbe6a214ac8eb11e9e0d53ad8754f07ec',
  ]),
  'reading-plan.mjs': new Set(['1364ccca1d282898ebadf5e479fbf7c24e63b6515283950762756f64555aba4e', '8a66150851b198bb0eac8da1f6a6c1762563f87a52f8f08d8779b229d1468d22']),
}
const openingFailure = message => Object.assign(new Error(message), { code: 'LOCAL_AGENT_OPENING_INCOMPLETE' })

function verifiedModules(root) {
  const config = JSON.parse(readFileSync(join(root, 'config', 'harnesses.json'), 'utf8'))
  const entry = config.instances?.cursor
  if (!isAbsolute(entry?.args?.[0] ?? '')) throw openingFailure('Cursor opening configuration is unavailable.')
  const folder = dirname(entry.args[0])
  for (const [name, expectedSet] of Object.entries(pins)) {
    const actual = createHash('sha256').update(readFileSync(join(folder, name))).digest('hex')
    if (!expectedSet.has(actual)) throw openingFailure('The managed Cursor reading policy has changed.')
  }
  const url = name => pathToFileURL(join(folder, name)).href
  return Promise.all([import(url('core.mjs')), import(url('cursor-hook.mjs'))]).then(([core, hook]) => ({
    core, hook, env: entry.environment,
  }))
}

const OPENING_PROMPT_TIMEOUT_MS = 180_000
const MAX_OPENING_ATTEMPTS = 4
const TRANSIENT_SETTLE_MS = 1200

function buildOpeningGuidance(missing, attempt) {
  if (attempt === 0) {
    return 'DS Bot private session initialization. Use native Read to read each listed document completely from line 1 to its final line, in chunks if needed. Do not quote or summarize the documents. Only use Read. The user request will arrive separately.\n'
      + missing.map(file => file.path).join('\n')
  }
  const lines = missing.map(file => (file.coveredBytes > 0
    ? `${file.path} (${file.coveredBytes}/${file.size} bytes read — use Read to read the remaining uncovered lines through the end of the file)`
    : `${file.path} (0/${file.size} bytes read — use Read to read the entire file completely)`))
  return 'DS Bot private session initialization is still incomplete. Read only the remaining uncovered documents/sections listed below completely using native Read. Do not quote or summarize them.\n'
    + lines.join('\n')
}

export async function ensureCursorOpening(engine, session, peer, signal, { timeoutMs = OPENING_PROMPT_TIMEOUT_MS, maxAttempts = MAX_OPENING_ATTEMPTS } = {}) {
  try {
    return await open(engine, session, peer, signal, { timeoutMs, maxAttempts })
  } catch (error) {
    if (signal?.aborted || String(error?.code).startsWith('LOCAL_AGENT_')) throw error
    throw openingFailure('Cursor could not verify its private opening documents. The business request was not sent.')
  }
}

async function open(engine, session, peer, signal, { timeoutMs, maxAttempts }) {
  const binding = session.cursorHostProject
  if (!binding) throw openingFailure('Cursor has no verified DS Bot project binding.')
  binding.verify()
  if (binding.scope.kind === 'outside') return
  if (binding.scope.kind !== 'bound' || !engine.cursorGateBoot) throw openingFailure('Cursor project identity is incomplete.')
  const { core, hook, env } = await verifiedModules(engine.harnessRoot)
  const context = hook.context({
    ...env, HARNESS_GATE_BOOT_ID: engine.cursorGateBoot,
    DSBOT_CURSOR_GATE_BINDING: '1', DSBOT_CURSOR_CONTEXT_BOOT: engine.cursorGateBoot,
  }, { conversation_id: session.acpSessionId })
  if (!context) throw openingFailure('Cursor has no reading manifest for its bound project.')
  const { manifest, dir, scope } = context
  const model = session.configOptions?.find(option => option.category === 'model')?.currentValue
  if (!model) throw openingFailure('Cursor has not confirmed the model for this session.')
  let state = await core.status(manifest, dir, scope)
  if (session.cursorOpeningModel !== undefined && session.cursorOpeningModel !== model) {
    state = await core.arm(manifest, dir, scope, 'confirmed-model-change')
  }
  session.cursorOpeningModel = model
  const verifyCompletion = async () => {
    binding.verify()
    try {
      if ((await core.status(manifest, dir, scope)).ready) return
    } catch { /* The native turn cannot certify a missing or changed source. */ }
    throw openingFailure('Cursor opening verification changed during the native turn. Its final answer was withheld; check the original tool effects before resuming.')
  }
  if (state.ready) return verifyCompletion
  signal?.throwIfAborted()
  session.cursorOpeningActive = true
  let stop
  try {
    stop = () => peer.notify('session/cancel', { sessionId: session.acpSessionId })
    signal?.addEventListener('abort', stop, { once: true })
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      signal?.throwIfAborted()
      binding.verify()
      const guidance = buildOpeningGuidance(state.missing, attempt)
      try {
        await peer.request('session/prompt', { sessionId: session.acpSessionId, prompt: [{ type: 'text', text: guidance }] }, { timeout: timeoutMs })
      } catch (promptError) {
        if (signal?.aborted || String(promptError?.code).startsWith('LOCAL_AGENT_')) throw promptError
        if (engine.peer === peer && attempt + 1 < maxAttempts) {
          try { peer.notify('session/cancel', { sessionId: session.acpSessionId }) } catch {}
          await new Promise(resolve => setTimeout(resolve, TRANSIENT_SETTLE_MS))
          signal?.throwIfAborted()
          binding.verify()
          state = await core.status(manifest, dir, scope)
          if (state.ready) return verifyCompletion
          if (engine.peer === peer) continue
        }
        throw promptError
      }
      signal?.throwIfAborted()
      binding.verify()
      state = await core.status(manifest, dir, scope)
      if (state.ready) return verifyCompletion
    }
    throw openingFailure('Cursor did not finish the required private opening reads. The business request was not sent.')
  } catch (error) {
    if (engine.peer === peer && !signal?.aborted && error.code !== 'LOCAL_AGENT_OPENING_INCOMPLETE') {
      // An ambiguous native termination must not overlap a later user request.
      await engine.close()
    }
    throw error
  } finally {
    if (stop) signal?.removeEventListener('abort', stop)
    session.cursorOpeningActive = false
  }
}
