// OpenCode 1.18.30 stores authoritative mutable parts; ACP only exposes deltas.
// Read the exact owned session at its native terminal boundary. Never replay it.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'

const digest = text => createHash('sha256').update(text).digest('hex')
const fail = () => Object.assign(new Error('The completed OpenCode native text could not be bound to this exact input and owned session. Native records were retained; no draft or original was replayed.'), { code: 'LOCAL_AGENT_NATIVE_TEXT_UNVERIFIED' })
const same = (a,b) => {
  try {
    const fold = value => process.platform === 'win32' ? realpathSync.native(value).toLowerCase() : realpathSync.native(value)
    return fold(a) === fold(b)
  } catch { return false }
}

export function openCodeDatabase(env = process.env) {
  const data = env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), '.local', 'share')
  if (!isAbsolute(data)) throw fail()
  return join(data, 'opencode', 'opencode.db')
}

function readSnapshot(database, sessionId, cwd, floor = 0) {
  let db
  try {
    db = new DatabaseSync(database, { readOnly: true, allowExtension: false })
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN')
    const session = db.prepare('SELECT id,directory FROM session WHERE id=?').get(sessionId)
    if (!session || !same(session.directory,cwd)) throw fail()
    const messages = db.prepare('SELECT id,session_id,time_created,data FROM message WHERE session_id=? AND time_created>=? ORDER BY time_created,id').all(sessionId,floor)
      .map(row => ({...row,info:JSON.parse(row.data)}))
    const parts = db.prepare('SELECT id,message_id,session_id,time_created,data FROM part WHERE session_id=? AND time_created>=? ORDER BY time_created,id').all(sessionId,floor)
      .map(row => ({...row,part:JSON.parse(row.data)}))
    db.exec('COMMIT')
    return { messages, parts }
  } catch (cause) { throw Object.assign(fail(), { cause }) }
  finally { db?.close() }
}

export function canonicalOpenCodeText(snapshot, beforeUsers) {
  const users = snapshot.messages.filter(row => row.info.role === 'user' && !beforeUsers.has(row.id))
  if (users.length !== 1) throw fail()
  const user = users[0]
  const messages = snapshot.messages.filter(row => row.info.role === 'assistant' && row.info.parentID === user.id)
  if (!messages.length || messages.at(-1).info.finish !== 'stop'
      || messages.some(row => row.info.error || !Number.isFinite(row.info.time?.completed)
        || row.info.time.completed < row.info.time.created || !['stop','tool-calls'].includes(row.info.finish))) throw fail()
  const ids = new Set(messages.map(row => row.id))
  const parts = snapshot.parts.filter(row => ids.has(row.message_id) && row.part.type === 'text')
  if (parts.some(row => typeof row.part.text !== 'string')) throw fail()
  // Identity/order and final retained bytes determine the result, never similarity.
  const text = parts.map(row => row.part.text).join('')
  return { text, proof: { version:1, nativeUserId:user.id, nativeMessageIds:messages.map(row => row.id),
    nativeTextParts:parts.map(row => ({messageId:row.message_id,partId:row.id,bytes:Buffer.byteLength(row.part.text),sha256:digest(row.part.text)})),
    finalTextSHA256:digest(text), source:'opencode-1.18.30-native-terminal-parts' } }
}

export function beginOpenCodeTerminal({ database, sessionId, cwd, caps, verify }) {
  if (caps?.agentName !== 'OpenCode' || caps.agentVersion !== '1.18.30' || typeof sessionId !== 'string' || !sessionId || typeof verify !== 'function') throw fail()
  verify()
  const before = readSnapshot(database, sessionId, cwd)
  const beforeUsers = new Set(before.messages.filter(row => row.info.role === 'user').map(row => row.id))
  const floor = before.messages.at(-1)?.time_created ?? 0
  return {
    readPlainText(expected) {
      verify()
      const final = readSnapshot(database, sessionId, cwd, floor)
      const answer = canonicalOpenCodeText(final, beforeUsers)
      const input = final.parts.filter(row => row.message_id === answer.proof.nativeUserId)
      if (input.length !== 1 || input[0].part.type !== 'text' || input[0].part.text !== expected) return
      if (!answer.text.trim() || answer.proof.nativeMessageIds.length !== 1) return
      const id = answer.proof.nativeMessageIds[0]
      const parts = final.parts.filter(row => row.message_id === id)
      if (parts.some(row => !['step-start','reasoning','text','step-finish'].includes(row.part.type))
          || parts.at(-1)?.part.type !== 'step-finish' || parts.at(-1)?.part.reason !== 'stop') return
      verify()
      return answer
    },
    finish() {
      verify()
      const final = readSnapshot(database, sessionId, cwd)
      const result = canonicalOpenCodeText(final, beforeUsers)
      verify()
      return result
    },
  }
}

// Canonical plaintext can precede the ACP reply. Give the normal reply priority
// while requiring two matching committed reads and no outstanding host action.
export async function waitForOpenCodeText({ terminal, expected, isBusy, signal, now = () => performance.now(), sleep = wait }) {
  const deadline = now() + 120_000
  let observed
  try {
    await sleep(7_000, undefined, { signal })
    while (!signal.aborted && now() < deadline) {
      if (isBusy() === false) {
        let final
        try { final = terminal.readPlainText(expected) }
        catch (error) { if (error?.code !== 'LOCAL_AGENT_NATIVE_TEXT_UNVERIFIED') throw error }
        if (final) {
          const identity = JSON.stringify(final.proof)
          if (identity === observed && isBusy() === false) return final
          observed = identity
        } else observed = undefined
      } else observed = undefined
      await sleep(2_000, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
  }
}
