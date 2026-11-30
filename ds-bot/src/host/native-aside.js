// Private host contract for a side panel's independent native generation.
// A side receipt is proved by its own files, never by a main-session journal seq.
import { mkdir, readFile, writeFile, unlink, readdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { replaceFile } from './files.js'

const contracts = new WeakSet()
const INTERNAL = Symbol('dsbot-native-aside-inner')
export const NATIVE_SIDE_RECOVERY = Symbol('dsbot-native-side-recovery')
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
const sessionId = value => typeof value === 'string' && value.length <= 200 && /^[a-z0-9_-]+$/i.test(value)
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = (message, code = 'NATIVE_SIDE_RECEIPT_INVALID') => Object.assign(new Error(message), { code })
const bodyOf = events => events.filter(event => event.type === 'text').map(event => event.text ?? '').join('')
const scopeOf = value => ({ botId: value.botId, chatId: value.chatId, entryId: value.entryId, attempt: value.attempt, createdAt: value.createdAt })
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const validateIdentity = value => {
  if (!sessionId(value.sessionId) || !sessionId(value.botId) || !uuid(value.chatId) || !uuid(value.entryId)
      || !Number.isSafeInteger(value.createdAt) || ![0, 1].includes(value.attempt)) throw fail('Invalid side delivery identity')
}
const directory = (rt, botId) => {
  if (typeof rt.home !== 'string' || !sessionId(botId)) throw fail('Side delivery has no durable owning host', 'NATIVE_SIDE_STORAGE_UNAVAILABLE')
  return join(rt.home, 'side', 'native', botId)
}
const fileOf = (rt, value) => join(directory(rt, value.botId), `${value.chatId}.${value.entryId}.${value.attempt}.json`)

function resultOf(checkpoint) {
  const events = checkpoint?.events
  if (!Array.isArray(events) || events.length > 4096 || !events.every(e => ['text', 'thought', 'activity', 'usage', 'done'].includes(e.type))
      || events.reduce((n, e) => n + (e.text?.length ?? 0), 0) > 1048576 || events.at(-1)?.type !== 'done'
      || checkpoint.pendingCalls?.length || checkpoint.queuedInputs) throw fail('Native side output is not safely complete')
  const text = bodyOf(events).trim(), reason = events.at(-1).reason
  if (!['stop', 'end_turn', 'completed'].includes(reason)) return { status: 'failed', error: 'The native side answer did not end normally.', answer: '', finishedAt: Date.now() }
  return text ? { status: 'done', answer: text, finishedAt: Date.now() }
    : { status: 'failed', error: 'The model wrote nothing.', answer: '', finishedAt: Date.now() }
}

function validateSaved(saved, expected) {
  const receipt = saved?.checkpoint?.receipt
  validateIdentity(expected)
  if (saved.version !== 1 || saved.kind !== 'dsbot-side-native' || !same(saved.identity, expected)
      || receipt?.kind !== 'side' || receipt.sessionId !== expected.sessionId
      || !same(receipt.side, scopeOf(expected)) || !/^[a-f0-9]{64}$/.test(receipt.id ?? '')
      || typeof receipt.nativeSessionId !== 'string' || !receipt.nativeSessionId
      || !(receipt.inputTurnId == null || typeof receipt.inputTurnId === 'string' || Number.isSafeInteger(receipt.inputTurnId))
      || receipt.bodySha256 !== hash(bodyOf(saved.checkpoint.events))) throw fail('Side native receipt belongs to another input')
  const derived = resultOf(saved.checkpoint)
  if (saved.result?.status !== derived.status || saved.result?.answer !== derived.answer) throw fail('Side receipt result bytes differ')
  return receipt
}

async function readCommitted(rt, identity, saved) {
  const receipt = validateSaved(saved, identity)
  const primary = join(rt.home, 'side', `${identity.botId}.json`)
  let destination, bytes, entry
  try {
    bytes = await readFile(primary); const chats = JSON.parse(bytes)
    entry = chats.find(chat => chat.id === identity.chatId)?.entries?.find(e => e.id === identity.entryId)
    destination = primary
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (entry?.createdAt !== identity.createdAt || entry.status !== saved.result.status || entry.answer !== saved.result.answer) {
    destination = join(rt.home, 'side', `${identity.botId}.terminal.${identity.entryId}.json`)
    bytes = await readFile(destination); const terminal = JSON.parse(bytes)
    if (terminal.version !== 1 || terminal.bot !== identity.botId || terminal.chat !== identity.chatId
        || terminal.entry !== identity.entryId || terminal.createdAt !== identity.createdAt) throw fail('Side terminal identity differs')
    entry = terminal.result
  }
  if (entry.status !== saved.result.status || entry.answer !== saved.result.answer || entry.nativeDelivery?.receiptId !== receipt.id) throw fail('No durable side destination proved this native answer')
  return { durable: true, kind: 'side', receiptId: receipt.id, sessionId: identity.sessionId,
    contextKey: receipt.contextKey, bodySha256: receipt.bodySha256, nativeSessionId: receipt.nativeSessionId,
    inputTurnId: receipt.inputTurnId, side: scopeOf(identity),
    destination: { path: destination, sha256: hash(bytes) }, nativeRecord: { path: fileOf(rt, identity) } }
}

export function makeNativeAside(rt, identity, { alive, publish, canRetain = () => false }) {
  validateIdentity(identity)
  const frozen = Object.freeze({ ...identity }), contextKey = `${identity.sessionId}:aside:${identity.entryId}:${identity.attempt}`
  const contract = Object.freeze({ identity: frozen, contextKey, inputId: identity.entryId + (identity.attempt ? ':retry' : ''),
    async stage(checkpoint) {
      if (!alive() || rt.readOnly?.() !== undefined) throw fail('Side destination closed before native delivery', 'NATIVE_SIDE_DESTINATION_CLOSED')
      const result = resultOf(checkpoint), receipt = checkpoint.receipt
      const pointer = { version: 1, kind: 'side', receiptId: receipt.id, contextKey, nativeSessionId: receipt.nativeSessionId,
        inputTurnId: receipt.inputTurnId, bodySha256: receipt.bodySha256, side: scopeOf(frozen), path: fileOf(rt, frozen) }
      const saved = { version: 1, kind: 'dsbot-side-native', identity: frozen, checkpoint, result: { ...result, nativeDelivery: pointer } }
      validateSaved(saved, frozen)
      const file = fileOf(rt, frozen), temp = `${file}.${process.pid}.${randomUUID()}.tmp`
      await mkdir(directory(rt, frozen.botId), { recursive: true })
      try {
        const handle = await open(temp, 'wx', 0o600)
        try { await handle.writeFile(JSON.stringify(saved)); await handle.sync() } finally { await handle.close() }
        await replaceFile(temp, file)
      } finally { await unlink(temp).catch(() => {}) }
      const readback = JSON.parse(await readFile(file, 'utf8')); validateSaved(readback, frozen)
      if (!alive() || rt.readOnly?.() !== undefined) {
        // Normal shutdown keeps an answering entry and this already completed
        // native response. Explicit cancel/close/delete has no such destination.
        if (!canRetain()) await unlink(file).catch(() => {})
        throw fail('Side destination closed before publication', 'NATIVE_SIDE_DESTINATION_CLOSED')
      }
      await publish(readback.result)
      return readCommitted(rt, frozen, readback)
    },
  })
  contracts.add(contract)
  return contract
}

export const nativeAsideFor = options => contracts.has(options?.nativeAside) ? options.nativeAside : undefined
export const nativeAsideInternal = options => options?.[INTERNAL] === true
export function nativeAsideOptions(options, contract) {
  if (!contracts.has(contract) || options.sessionId !== contract.identity.sessionId) throw fail('Native side owner differs')
  return { ...options, [INTERNAL]: true, tools: [], nativeAside: contract,
    schedulerContext: contract.contextKey, schedulerAudience: `side:${contract.identity.chatId}:${contract.identity.entryId}`,
    schedulerLane: 'side', nativeDelivery: { admittedIds: [contract.inputId] } }
}

export async function recoverNativeAside(rt, identity) {
  for (const attempt of [1, 0]) {
    const wanted = { ...identity, attempt }
    try { const saved = JSON.parse(await readFile(fileOf(rt, wanted), 'utf8')); validateSaved(saved, wanted); return saved.result }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export async function findNativeAsideProof(rt, checkpoint) {
  const receipt = checkpoint?.receipt
  if (receipt?.kind !== 'side') throw fail('Not a side receipt')
  const identity = { sessionId: receipt.sessionId, ...receipt.side }
  validateIdentity(identity)
  const saved = JSON.parse(await readFile(fileOf(rt, identity), 'utf8'))
  const actual = validateSaved(saved, identity)
  if (!same(actual, receipt)) throw fail('Retained side checkpoint differs from its native file')
  return readCommitted(rt, identity, saved)
}

export async function clearNativeAsides(rt, botId, chatId) {
  if (chatId !== undefined && !uuid(chatId)) throw fail('Invalid side cleanup identity')
  let files
  try { files = await readdir(directory(rt, botId)) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  for (const file of files) {
    if (!/^[a-f0-9-]{36}\.[a-f0-9-]{36}\.[01]\.json$/i.test(file) || chatId !== undefined && !file.startsWith(chatId + '.')) continue
    await unlink(join(directory(rt, botId), file))
  }
}
