// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Connectors: outside services every Bot can use. One engine mounts each
// connected service's MCP server on the plugin context through the local
// gateway (gateway.js), so every Bot gets mcp__<id>__* tools while credentials
// stay DS Bot secrets that never reach the mcp-client config. OAuth sign-in is
// in oauth.js, the service list in catalog.js, mail in mail/.
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CATALOG, entryOf, customId, tokenSecretOf, refreshSecretOf, clientSecretOf, keySecretOf, envSecretOf } from './catalog.js'
import * as oauth from './oauth.js'
import { createGateway } from './gateway.js'
import { install as installMail } from './mail/index.js'
import { CONNECTOR_IDS } from '../capabilities.js'
import { output } from '../tools.js'

export const GITHUB = 'github'
export const GITHUB_SECRET = 'GITHUB_TOKEN'
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const CHECK_TIMEOUT_MS = 15_000
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const SECRET_REF = /\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g
const MAX_REQUESTS = 20
const GITHUB_API = 'https://api.github.com'

// Asks GitHub who the token belongs to. Any token GitHub accepts passes.
export async function signIn(token, { api = GITHUB_API, fetch: request = fetch } = {}) {
  let response
  try {
    response = await request(`${api.replace(/\/$/, '')}/user`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ds-bot', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
  } catch {
    throw new Error('Could not reach GitHub')
  }
  if (response.status === 401) throw new Error('GitHub did not accept this token')
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  const user = await response.json().catch(() => ({}))
  if (typeof user?.login !== 'string') throw new Error('GitHub did not say who this token belongs to')
  return { login: user.login }
}

export function install(rt) {
  const { ctx, state } = rt
  for (const entry of CATALOG) CONNECTOR_IDS.add(entry.id)
  const options = rt.config.github === false ? null : { api: GITHUB_API, ...rt.config.github }
  const insecure = (url) => !/^https:\/\//i.test(String(url))
  let stopped = false
  let queue = Promise.resolve()
  const mounts = new Map()
  const statuses = new Map()
  const pendings = new Map()
  const refreshes = new Map()
  const disconnecting = new Map()
  // 当前登录操作的身份由宿主持有，不能从用户请求中取得。先断开再连接时按原顺序完成删除。
  const signIns = new Map()
  const removals = new Map()
  function nextSignIn(id) {
    const nonce = {}
    signIns.set(id, nonce)
    return () => !stopped && signIns.get(id) === nonce
  }
  const refreshCooldownUntil = new Map()
  const gateways = { gw: null }
  const pluginP = { p: null }

  // An added remote server that signs in with OAuth takes the same shape as a
  // catalog OAuth entry, so credentials, mounts, refresh, and rows need no
  // separate path. Rows added before this have no `oauth` flag and stay as they were.
  const customEntry = (id, custom) => {
    const added = { id, name: custom.name, category: 'custom', about: custom.url ?? custom.command ?? '', auth: { kind: 'custom' }, custom }
    if (custom.oauth !== true || custom.url === undefined) return added
    return { ...added, auth: { kind: 'oauth' }, remote: { url: custom.url } }
  }
  const entries = () => {
    const list = [...CATALOG.filter(entry => entry.id !== 'github' || options !== null)]
    for (const [id, saved] of Object.entries(state.connectors ?? {})) {
      if (saved?.custom) list.push(customEntry(id, saved.custom))
    }
    return list
  }
  const entryFor = (id) => {
    const catalog = entryOf(id)
    // rt.config.github keeps its url/api overrides from the old single connector.
    if (catalog !== undefined && id === 'github' && options?.url !== undefined) {
      return { ...catalog, remote: { url: options.url } }
    }
    if (catalog !== undefined) return catalog
    const custom = state.connectors?.[id]?.custom
    if (custom !== undefined) return customEntry(id, custom)
    return undefined
  }
  const known = (id) => {
    const entry = entryFor(String(id ?? ''))
    if (entry === undefined || entry.id === 'github' && options === null) throw new Error('No such connector')
    return entry
  }
  const reason = (error) => rt.redactSecrets([error, error?.cause].filter(Boolean).map(part => String(part?.message ?? part)).join(': ') || 'error').slice(0, 300)

  // --- credentials ------------------------------------------------------

  const credentialOf = (id) => {
    const entry = entryFor(id)
    if (entry === undefined) return undefined
    if (entry.auth.kind === 'none') return {}
    if (entry.auth.kind === 'oauth') {
      const token = rt.secretValue(tokenSecretOf(id))
      return token === undefined ? undefined : { Authorization: `Bearer ${token}` }
    }
    if (entry.auth.kind === 'key') {
      const key = rt.secretValue(keySecretOf(id))
      return key === undefined ? undefined : { key }
    }
    return {}
  }
  const hasCredential = (id) => {
    const entry = entryFor(id)
    if (entry === undefined) return false
    if (entry.auth.kind === 'none') return state.connectors?.[id] !== undefined
    if (entry.auth.kind === 'oauth' && !entry.custom && state.connectors?.[id] === undefined) return false
    return credentialOf(id) !== undefined
  }

  // Header names are case-insensitive (RFC 9110 §5.1), but object keys are not:
  // a typed `authorization` must be replaced by the sign-in token, not kept next
  // to it. Replace by name ignoring case so exactly one auth header goes out.
  const setHeader = (headers, name, value) => {
    const lower = name.toLowerCase()
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === lower) delete headers[existing]
    }
    headers[name] = value
  }

  // What the gateway sends upstream for a connector.
  const upstreamOf = (id) => {
    const entry = entryFor(id)
    if (entry === undefined || !hasCredential(id)) return undefined
    let url = entry.custom?.url ?? entry.remote?.url
    if (url === undefined) return undefined
    const headers = { ...(entry.headers ?? {}) }
    // An added server keeps the headers the user typed; its sign-in token goes on top.
    for (const [name, raw] of Object.entries(entry.custom?.headers ?? {})) {
      headers[name] = String(raw).replace(SECRET_REF, (_m, n) => rt.secretValue(n) ?? '')
    }
    const cred = credentialOf(id)
    if (entry.auth.kind === 'oauth' && cred !== undefined) {
      for (const [name, value] of Object.entries(cred)) setHeader(headers, name, value)
    }
    if (entry.auth.kind === 'key' && cred !== undefined) {
      if (entry.auth.header) setHeader(headers, entry.auth.header, `${entry.auth.prefix ?? ''}${cred.key}`)
      else if (entry.auth.query) {
        const parsed = new URL(url)
        parsed.searchParams.set(entry.auth.query, cred.key)
        url = String(parsed)
      }
    }
    return { url, headers }
  }

  const gateway = async () => {
    gateways.gw ??= createGateway({
      credential: upstreamOf,
      readOnly: id => state.connectors?.[id]?.readOnly === true,
      onUnauthorized: id => refreshConnector(id),
      log: (...args) => rt.warn(...args),
    })
    await gateways.gw.listen()
    return gateways.gw
  }

  const loadMcpPlugin = async () => {
    pluginP.p ??= (async () => {
      const loader = ctx.get?.('loader')
      if (typeof loader?.import !== 'function') throw new Error('This DSH cannot load connectors')
      const mod = await loader.import(MCP_CLIENT)
      return loader.unwrapExports?.(mod) ?? mod?.default ?? mod
    })().catch(error => {
      pluginP.failed = true
      throw error
    })
    return pluginP.p
  }

  const resolveRefs = (value) => String(value).replace(SECRET_REF, (_m, name) => rt.secretValue(name) ?? '')

  async function configFor(id) {
    const entry = entryFor(id)
    if (entry?.custom !== undefined && entry.custom.command !== undefined) {
      const env = {}
      for (const [key, raw] of Object.entries(entry.custom.env ?? {})) env[key] = resolveRefs(raw)
      return { transport: 'stdio', serverName: id, command: entry.custom.command, args: entry.custom.args ?? [], env }
    }
    const gw = await gateway()
    return { transport: 'streamable-http', serverName: id, url: gw.urlFor(id), headers: gw.headers() }
  }

  // A mount fingerprint covers the config a change must re-mount for; access and
  // refresh tokens live in the gateway, so changing one never re-mounts.
  async function fingerprint(id) {
    const config = await configFor(id)
    return JSON.stringify(config)
  }

  const unmount = async (id) => {
    const mount = mounts.get(id)
    mounts.delete(id)
    if (mount?.fiber !== undefined) await Promise.resolve().then(() => mount.fiber.dispose()).catch(() => {})
  }

  const mountFailureBackoff = new Map()
  const retrying = new Map()
  const starting = new Map()
  // 断开或凭据被移除时，旧的挂载结果和退避均失效。登录流程独立维护的状态不能误删。
  const forgetAttempt = id => {
    const status = statuses.get(id)
    if (status && (status === starting.get(id) || status === mountFailureBackoff.get(id)?.status)) statuses.delete(id)
    starting.delete(id)
    clearTimeout(mountFailureBackoff.get(id)?.timer)
    mountFailureBackoff.delete(id)
  }
  // 配置成功不代表工具已经就绪。启动失败时只保留指纹用于退避。
  const stateFor = id => statuses.get(id)?.state ?? (!hasCredential(id) ? 'off'
    : mounts.get(id)?.ready ? 'ready' : mountFailureBackoff.has(id) ? 'error' : 'connecting')
  const ready = id => stateFor(id) === 'ready'
  const BACKOFF_BASE_MS = 15 * 60_000
  const BACKOFF_MAX_MS = 60 * 60_000

  // 只重试启动阶段可识别的暂时性故障，不能凭错误文案重启配置有误的命令。
  const transient = error => {
    for (let depth = 0; error && depth < 4; depth++, error = error.cause) {
      if (error.status !== undefined) return [502, 503, 504].includes(error.status)
      if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.code)) return true
    }
    return false
  }
  const canRetry = (id, failure) => {
    if (stopped || mountFailureBackoff.get(id) !== failure || statuses.get(id) !== failure.status ||
        removals.has(id) || disconnecting.has(id) || pendings.has(id) || refreshes.has(id) ||
        refreshCooldownUntil.has(id) || !hasCredential(id)) return false
    const saved = state.connectors?.[id]
    if (Number.isFinite(saved?.tokenExpiresAt) && saved.tokenExpiresAt <= Date.now()) return false
    const url = saved?.custom?.url ?? entryFor(id)?.remote?.url
    // 失败后仅重连已配置的远程工具。显式重试本地命令仍由用户决定。
    if (saved?.custom?.command !== undefined || !url || insecure(url) || !URL.canParse(url)) return false
    const endpoint = new URL(url)
    if (!endpoint.hostname || endpoint.username || endpoint.password) return false
    const bots = Object.keys(state.bots ?? {})
    return !bots.length || bots.some(bot => !isDisabledFor(id, bot))
  }

  async function mountOne(id, { force = false, failure } = {}) {
    if (failure && !canRetry(id, failure)) return
    const fp = await fingerprint(id)
    if (failure && (!canRetry(id, failure) || failure.fp !== fp)) return
    if (stopped || !hasCredential(id) || (!force && mounts.get(id)?.fp === fp && ready(id))) return
    if (!force) {
      const priorFail = mountFailureBackoff.get(id)
      if (priorFail && priorFail.fp === fp && Date.now() < priorFail.nextRetryAt) return
    }
    clearTimeout(mountFailureBackoff.get(id)?.timer)
    await unmount(id)
    if (stopped || !hasCredential(id) || (failure && !canRetry(id, failure))) return
    const attempt = { state: 'connecting' }
    starting.set(id, attempt)
    statuses.set(id, attempt)
    const stale = () => stopped || starting.get(id) !== attempt || !hasCredential(id) ||
      (statuses.has(id) && statuses.get(id) !== attempt)
    let timedOut = false
    try {
      const plugin = await loadMcpPlugin()
      if (stale()) return
      const config = { ...(await configFor(id)), failOnStartupError: true }
      if (stale()) return
      const fiber = ctx.plugin(plugin, config)
      const mount = { fp, fiber }
      mounts.set(id, mount)
      let mountTimer
      try {
        await Promise.race([
          fiber.await(),
          new Promise((_, reject) => {
            mountTimer = setTimeout(() => {
              timedOut = true
              reject(new Error('Connector startup timed out after 45s'))
            }, 45_000)
            mountTimer.unref?.()
          }),
        ])
      } finally {
        clearTimeout(mountTimer)
      }
      if (stopped || mounts.get(id) !== mount) return
      if (stale()) return unmount(id)
      mount.ready = true
      mountFailureBackoff.delete(id)
      statuses.delete(id)
      settleRequests(id)
    } catch (error) {
      await unmount(id)
      if (stale()) return
      mounts.set(id, { fp })
      const errText = reason(error)
      const status = { state: 'error', error: errText }
      statuses.set(id, status)
      const prev = mountFailureBackoff.get(id)
      const count = (prev && prev.fp === fp ? prev.count : 0) + 1
      const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * (2 ** Math.min(count - 1, 4)))
      const next = { fp, count, nextRetryAt: Date.now() + delay, lastError: errText, status }
      mountFailureBackoff.set(id, next)
      if (!pluginP.failed && (timedOut || transient(error)) && canRetry(id, next)) {
        next.timer = setTimeout(() => {
          if (canRetry(id, next)) void retry(id, next)
        }, delay)
        next.timer.unref?.()
      }
      if (!prev || prev.lastError !== errText || force) {
        rt.warn('ds-bot: connector %s failed (backoff %dm): %s', id, Math.round(delay / 60_000), errText)
      }
    } finally {
      if (starting.get(id) === attempt) starting.delete(id)
    }
  }

  async function reconcile() {
    for (const id of mounts.keys()) {
      if (!hasCredential(id)) {
        forgetAttempt(id)
        await unmount(id)
      }
    }
    const candidates = entries().filter(entry => entry.id !== 'mail' && hasCredential(entry.id))
    // Mount local stdio MCP connectors (e.g. playwright, zai-mcp-server) first so they never wait behind remote OAuth handshakes.
    candidates.sort((a, b) => Number(Boolean(b.custom?.command)) - Number(Boolean(a.custom?.command)))
    const concurrency = Math.min(4, candidates.length)
    let cursor = 0
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < candidates.length && !stopped) {
        const next = candidates[cursor++]
        await mountOne(next.id)
      }
    }))
  }
  const sync = (target, skipReady = false, failure) => {
    // 先记录凭据消失，再排队，避免等待旧启动时错过删除后立即重加。
    if (target === undefined) {
      for (const id of new Set([...starting.keys(), ...mountFailureBackoff.keys()])) {
        if (!hasCredential(id)) forgetAttempt(id)
      }
    }
    queue = queue.then(async () => {
      if (stopped) return
      if (target === undefined) return reconcile()
      // 重试、重新登录、导入仅调整指定项，避免打断其他席位正在使用的连接。
      for (const id of Array.isArray(target) ? target : [target]) {
        if (!stopped && hasCredential(id) && !(skipReady && ready(id))) await mountOne(id, { force: !failure, failure })
      }
    }).catch(error => rt.warn('ds-bot: connectors: %s', reason(error)))
    return queue
  }

  function retry(id, failure) {
    if (retrying.has(id)) return retrying.get(id)
    // 仅在明确重试时清除失败的导入，不让首次异常永久阻断恢复。
    if (!failure && pluginP.failed) {
      pluginP.p = null
      pluginP.failed = false
    }
    if (!failure) refreshCooldownUntil.delete(id)
    // 已有的全量同步若先行恢复了本项，不拆掉新挂载再重连。
    const job = sync(id, !ready(id), failure).finally(() => retrying.delete(id))
    retrying.set(id, job)
    return job
  }

  // --- secrets ----------------------------------------------------------

  const writeSecret = (name, value, purpose, current) =>
    rt.commitConnectorSecrets({ set: [{ name, value, purpose }] }, current)

  const dropSecrets = id => rt.commitConnectorSecrets({
    remove: [tokenSecretOf(id), refreshSecretOf(id), clientSecretOf(id), keySecretOf(id)],
  })
  const saveState = async (id, patch) => {
    state.connectors = { ...(state.connectors ?? {}), [id]: { ...state.connectors?.[id], ...patch } }
    await rt.save()
  }

  // --- OAuth sign-in ----------------------------------------------------

  // 新登录没有提供刷新凭据时，必须和写入一起移除旧值。正在续期的同一授权走独立路径。
  async function replaceLogin(id, entry, access, refresh, current) {
    if (!current()) return false
    const purpose = `${entry.name} connector`
    const set = [{ name: tokenSecretOf(id), value: access, purpose }]
    const remove = []
    if (typeof refresh === 'string' && refresh !== '') set.push({ name: refreshSecretOf(id), value: refresh, purpose })
    else remove.push(refreshSecretOf(id))
    const committed = await rt.commitConnectorSecrets({ set, remove }, current)
    return committed && current()
  }

  const finishTokens = async (id, entry, tokens, current) => {
    if (!await replaceLogin(id, entry, tokens.access_token, tokens.refresh_token, current)) return
    const account = await readAccount(id, entry, tokens.access_token).catch(() => undefined)
    if (!current()) return
    await saveState(id, { account, connectedAt: Date.now(), tokenExpiresAt: Number.isFinite(tokens.expires_in) ? Date.now() + tokens.expires_in * 1000 : undefined })
  }

  async function readAccount(id, entry, token) {
    if (entry.whoami === undefined) return undefined
    if (id === 'github') return (await signIn(token, { api: options.api })).login
    const response = await fetch(entry.whoami.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
    if (!response.ok) return undefined
    const body = await response.json().catch(() => ({}))
    return typeof body?.[entry.whoami.field] === 'string' ? body[entry.whoami.field] : undefined
  }

  // close() waits for the connections still open on the listener, and a browser
  // keeps one alive: the callback port would stay bound after the attempt ends.
  const closeListener = (listener) => new Promise(resolve => {
    if (listener?.listening !== true) { resolve(); return }
    for (const socket of listener.loopbackSockets ?? []) socket.destroy()
    listener.loopbackSockets?.clear()
    try { listener.close(() => resolve()) } catch { resolve() }
  })

  async function endPending(id, status) {
    const pending = pendings.get(id)
    pendings.delete(id)
    if (pending?.timer !== undefined) clearTimeout(pending.timer)
    await closeListener(pending?.listener)
    if (stopped || pendings.has(id)) return
    if (status !== undefined) statuses.set(id, status)
    else statuses.delete(id)
  }

  // The loopback server for the browser flow: fixed port first, else a random one.
  async function loopback(ready) {
    const listener = createServer((req, res) => {
      req.on('error', () => res.destroy())
      res.on('error', () => req.destroy())
      let url
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { res.writeHead(400); res.end(); return }
      if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><title>Signed in</title><p style="font-family:sans-serif;margin:3em;text-align:center">Signed in — you can close this tab and go back to DS Bot.</p>')
      void ready({ code: url.searchParams.get('code'), state: url.searchParams.get('state'), iss: url.searchParams.get('iss'), error: url.searchParams.get('error'), errorDescription: url.searchParams.get('error_description') }).catch(error => rt.warn('ds-bot: connector sign-in callback failed: %s', reason(error)))
    })
    const sockets = new Set()
    listener.loopbackSockets = sockets
    listener.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    listener.on('error', error => {
      if (listener.listening) rt.warn('ds-bot: connector sign-in listener failed: %s', error?.code ?? 'error')
    })
    const listen = port => new Promise((resolve, reject) => {
      const onError = error => { listener.off('listening', onOk); reject(error) }
      const onOk = () => { listener.off('error', onError); resolve() }
      listener.once('error', onError)
      listener.once('listening', onOk)
      listener.listen(port, '127.0.0.1')
    })
    try {
      await listen(oauth.FIXED_CALLBACK_PORT)
      return { listener, fixed: true, redirectUri: `http://127.0.0.1:${oauth.FIXED_CALLBACK_PORT}/callback` }
    } catch {
      await listen(0)
      const port = listener.address().port
      return { listener, fixed: false, redirectUri: `http://127.0.0.1:${port}/callback` }
    }
  }

  async function startBrowserFlow(id, entry, pending) {
    const bound = pending.listener === undefined
      ? await loopback(({ code, state, iss, error, errorDescription }) => completeBrowser(id, { code, state, iss, error, errorDescription }))
      : pending
    const { current } = pending
    const { listener, fixed, redirectUri } = bound
    if (!current()) { await closeListener(listener); return }
    // A reused listener arrives with the replaced attempt's timeout, which would
    // otherwise end this one when it fires.
    const { timer: previousTimer, ...rest } = pending
    if (previousTimer !== undefined) clearTimeout(previousTimer)
    pendings.set(id, { ...rest, listener, fixed, redirectUri })
    try {
      const saved = state.connectors?.[id]
      const persist = async (client) => {
        if (!current()) return
        const { clientSecret, ...rest } = client
        if (clientSecret !== undefined) await writeSecret(clientSecretOf(id), clientSecret, `${entry.name} connector`, current)
        if (!current()) return
        await saveState(id, { client: rest })
      }
      const resolved = await oauth.resolveClient(entry, pending.discovery, redirectUri, fixed, saved?.client ? { ...saved.client, clientSecret: rt.secretValue(clientSecretOf(id)) } : undefined, { persist })
      if (!current()) return
      if (resolved === null) {
        statuses.set(id, { state: 'needs-client' })
        return
      }
      // Refresh needs to know which client signed in; DCR already persisted its result.
      if (resolved.via !== 'dcr') await saveState(id, { client: { via: resolved.via, clientId: resolved.clientInformation.client_id } })
      if (!current()) return
      const stateParam = randomBytes(16).toString('base64url')
      const { url, codeVerifier } = await oauth.beginBrowser(pending.discovery, resolved.clientInformation, redirectUri, { state: stateParam })
      if (!current()) return
      pendings.set(id, {
        ...pending, kind: 'browser', listener, fixed, redirectUri, codeVerifier, expectedState: stateParam,
        clientInformation: resolved.clientInformation,
        row: { kind: 'browser', url },
        timer: setTimeout(() => { if (current()) void expire(id) }, SIGN_IN_TIMEOUT_MS),
      })
      statuses.set(id, { state: 'connecting' })
    } catch (error) {
      if (!current()) return
      await endPending(id, { state: 'error', error: reason(error) })
      throw error
    }
  }

  async function expire(id) {
    await endPending(id, { state: 'off', error: 'Sign-in timed out' })
  }

  async function completeBrowser(id, result) {
    const pending = pendings.get(id)
    if (pending === undefined || pending.kind !== 'browser' || stopped || removals.has(id) || pending.completing) return
    // 尚未分配连接标记的当前待登录项，首次处理时绑定，不能覆盖新的登录操作。
    if (pending.current === undefined && !signIns.has(id)) pending.current = nextSignIn(id)
    if (!pending.current?.()) return
    pending.completing = true
    try {
      if (result.error !== null && result.error !== undefined) throw new Error(result.errorDescription ?? result.error)
      if (result.state !== pending.expectedState) throw new Error('The sign-in answer did not match this attempt (state mismatch). Try again.')
      const entry = entryFor(id)
      const tokens = await oauth.exchange(pending.discovery, pending.clientInformation, { code: result.code, codeVerifier: pending.codeVerifier, redirectUri: pending.redirectUri, iss: result.iss ?? undefined })
      if (pendings.get(id) !== pending || !pending.current()) return
      await endPending(id)
      await finishTokens(id, entry, tokens, pending.current)
      if (pending.current()) await sync(id)
    } catch (error) {
      if (!pending.current()) return
      await endPending(id, { state: 'error', error: reason(error) })
    }
  }

  async function startDeviceFlow(id, entry, pending) {
    const clientId = entry.auth.client.id
    const device = await oauth.deviceBegin(clientId, (entry.auth.scopes ?? []).join(' '), { endpoints: rt.config.github?.endpoints })
    if (!pending.current()) return
    const poll = async () => {
      const current = pendings.get(id)
      if (current === undefined || current.kind !== 'device' || !pending.current()) return
      if (Date.now() >= current.device.expiresAt) { await expire(id); return }
      try {
        const step = await oauth.devicePoll(clientId, current.device, { endpoints: rt.config.github?.endpoints })
        if (pendings.get(id) !== current || !pending.current()) return
        if (step.state === 'done') {
          await endPending(id)
          if (!pending.current()) return
          if (!await replaceLogin(id, entry, step.token, undefined, pending.current)) return
          const account = await readAccount(id, entry, step.token).catch(() => undefined)
          if (!pending.current()) return
          await saveState(id, { account, login: account, connectedAt: Date.now(), tokenExpiresAt: undefined })
          if (pending.current()) await sync(id)
          return
        }
        if (step.state === 'error') { await endPending(id, { state: 'error', error: reason(step.error) }); return }
        if (step.state === 'slow_down') current.interval += 5
      } catch (error) {
        if (!pending.current()) return
        await endPending(id, { state: 'error', error: reason(error) })
        return
      }
      current.timer = setTimeout(() => void poll(), current.interval * 1000)
    }
    pendings.set(id, {
      ...pending, kind: 'device', device, interval: device.interval,
      row: { kind: 'device', userCode: device.userCode, verificationUri: device.verificationUri, expiresAt: device.expiresAt },
      timer: setTimeout(() => void poll(), device.interval * 1000),
    })
  }

  async function beginSignIn(id, current = nextSignIn(id)) {
    const entry = known(id)
    if (entry.auth.kind !== 'oauth') throw new Error('This connector does not sign in')
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    await rt.loadSecrets()
    if (!current()) return
    if (pendings.has(id)) await endPending(id)
    if (!current()) return
    statuses.set(id, { state: 'connecting' })
    try {
      // GitHub's own flow: device code through github.com, no discovery.
      if (entry.auth.client?.deviceFlow === true) {
        await startDeviceFlow(id, entry, { current })
        return
      }
      const remote = entry.remote?.url
      if (remote === undefined) throw new Error('This connector has no server address')
      if (insecure(remote)) throw new Error('Connector addresses must start with https://')
      const discovery = await oauth.discover(remote)
      if (!current()) return
      if (discovery.metadata === undefined) throw new Error('This service does not publish OAuth sign-in metadata')
      state.connectors = { ...(state.connectors ?? {}), [id]: { ...state.connectors?.[id], oauth: { authorizationServerUrl: discovery.authorizationServerUrl, resource: discovery.resource, scope: discovery.scope } } }
      await rt.save()
      if (current()) await startBrowserFlow(id, entry, { discovery, current })
    } catch (error) {
      if (!current()) return
      await endPending(id)
      if (!current()) return
      statuses.set(id, { state: 'error', error: reason(error) })
    }
  }

  // One refresh per connector at a time; read-only windows never write.
  function refreshConnector(id) {
    if (stopped || removals.has(id) || disconnecting.has(id)) return Promise.resolve(false)
    if (refreshes.has(id)) return refreshes.get(id)
    if ((refreshCooldownUntil.get(id) ?? 0) > Date.now()) return Promise.resolve(false)
    // 旧响应不得覆盖重新登录的同名连接器，也不能删除其新刷新任务。
    const saved = state.connectors?.[id]
    let expectedRow = saved
    const owns = () => !stopped && refreshes.get(id) === job && state.connectors?.[id] === expectedRow
    const job = Promise.resolve().then(async () => {
      if (!owns()) return false
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) {
        await rt.loadSecrets()
        return false
      }
      const refresh = rt.secretValue(refreshSecretOf(id))
      let expectedRefresh = refresh
      let expectedAccess = rt.secretValue(tokenSecretOf(id))
      const expectedClient = rt.secretValue(clientSecretOf(id))
      const current = () => owns() && rt.readOnly() === undefined &&
        rt.secretValue(refreshSecretOf(id)) === expectedRefresh &&
        rt.secretValue(tokenSecretOf(id)) === expectedAccess &&
        rt.secretValue(clientSecretOf(id)) === expectedClient
      let path = saved?.client?.via ?? 'inferred'
      if (refresh === undefined || saved?.oauth === undefined) {
        statuses.set(id, { state: 'needs-sign-in' })
        refreshCooldownUntil.set(id, Date.now() + 10 * 60_000)
        rt.warn('ds-bot: connector %s token refresh failed (client: %s; missing refresh token or OAuth metadata)', id, path)
        return false
      }
      try {
        const discovery = await oauth.rediscover(saved.oauth)
        if (!current()) return false
        // Refresh with the client that signed in: catalog → the current catalog id,
        // CIMD → the published document id, DCR/manual → the stored id (+ secret).
        // Rows signed in before clients were persisted have no `client`: fall back to
        // CIMD when the AS supports it, otherwise ask the user to sign in again.
        const via = saved.client?.via
        const clientId = via === 'catalog' ? entryFor(id)?.auth?.client?.id
          : via === 'cimd' ? oauth.CIMD_CLIENT_ID
          : saved.client?.clientId ?? (discovery.metadata?.client_id_metadata_document_supported === true ? oauth.CIMD_CLIENT_ID : undefined)
        const clientVia = via ?? (saved.client?.clientId ? 'manual' : 'cimd')
        if (via === undefined && clientId !== undefined) path = `inferred/${clientVia}`
        if (clientId === undefined) {
          statuses.set(id, { state: 'needs-sign-in' })
          refreshCooldownUntil.set(id, Date.now() + 10 * 60_000)
          rt.warn('ds-bot: connector %s token refresh failed (client: %s; no OAuth client)', id, path)
          return false
        }
        const secret = rt.secretValue(clientSecretOf(id))
        const client = { client_id: clientId, ...(secret !== undefined ? { client_secret: secret } : {}) }
        const tokens = await oauth.refreshTokens(discovery, client, refresh, { scope: saved.oauth.scope })
        if (!current()) return false
        const purpose = `${entryFor(id)?.name ?? id} connector`
        // 同次刷新返回的两个版本只提交一次，失败时不发布其中任何一项。
        const set = [{ name: tokenSecretOf(id), value: tokens.access_token, purpose }]
        const rotate = typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '' && tokens.refresh_token !== refresh
        if (rotate) set.push({ name: refreshSecretOf(id), value: tokens.refresh_token, purpose })
        if (!await rt.commitConnectorSecrets({ set }, current)) return false
        expectedAccess = tokens.access_token
        if (rotate) expectedRefresh = tokens.refresh_token
        if (!current()) return false
        const saving = saveState(id, {
          client: { ...saved.client, via: clientVia, clientId },
          tokenExpiresAt: Number.isFinite(tokens.expires_in) ? Date.now() + tokens.expires_in * 1000 : undefined,
        })
        expectedRow = state.connectors?.[id]
        await saving
        if (!current()) return false
        statuses.delete(id)
        refreshCooldownUntil.delete(id)
        rt.warn('ds-bot: connector %s token refresh succeeded (client: %s)', id, path)
        return true
      } catch (error) {
        if (!current()) return false
        if (oauth.invalidGrant(error)) {
          statuses.set(id, { state: 'needs-sign-in', error: 'Sign in again' })
          refreshCooldownUntil.set(id, Date.now() + 10 * 60_000)
        } else {
          statuses.set(id, { state: 'error', error: reason(error) })
          refreshCooldownUntil.set(id, Date.now() + 60_000)
        }
        rt.warn('ds-bot: connector %s token refresh failed (client: %s; %s)', id, path, oauth.invalidGrant(error) ? 'invalid_grant' : 'refresh error')
        return false
      }
    }).finally(() => {
      if (refreshes.get(id) === job) refreshes.delete(id)
    })
    refreshes.set(id, job)
    return job
  }

  // --- request cards (request_connector) ---------------------------------

  const requestsOf = (botId) => {
    const requests = (state.connectorRequests ??= {})
    if (!Object.hasOwn(requests, botId) && rt.botOf(botId) === undefined) return []
    return (requests[botId] ??= [])
  }
  const settleRequests = async (id) => {
    const notes = []
    for (const [botId, list] of Object.entries(state.connectorRequests ?? {})) {
      for (const request of list) {
        if (request.status !== 'pending' || request.connectorId !== id) continue
        request.status = 'connected'
        request.settledAt = Date.now()
        const entry = entryFor(id)
        notes.push([botId, `The user connected ${entry?.name ?? id}. Its tools are available as mcp__${id}__* now. Carry on with what you needed it for.`])
      }
    }
    if (notes.length === 0) return
    await rt.save()
    for (const [botId, text] of notes) {
      await rt.deliver({ toId: botId, role: 'connector', text }).catch(error => rt.warn('ds-bot: connector note to %s failed: %s', botId, error))
    }
  }

  rt.teamTools.push(defineTool({
    name: 'list_connectors',
    description: 'List the connectors the team can use: name, what it offers, whether it is connected, and whether you may use it. Connect one for yourself with request_connector.',
    parameters: {},
    output,
    async execute(_args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const bot = rt.botOf(self)
      if (!bot) return 'Only Bots on the team can use list_connectors.'
      const rows = entries().filter(entry => entry.id !== 'mail' || mailHasAccounts())
      if (rows.length === 0) return 'No connectors are set up.'
      const lines = rows.map((entry) => {
        const connected = entry.id === 'mail' ? mailHasAccounts() : ready(entry.id)
        const usable = !isDisabledFor(entry.id, bot.id)
        return `- ${entry.name} (${entry.id}) — ${entry.about} — ${connected ? 'connected' : 'not connected'}${usable ? '' : '; turned off for you'}`
      })
      return ['Connectors:', ...lines].join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'request_connector',
    description: 'Ask the user to connect an outside service through a card in your own chat, when you need a service that is not connected. The card shows a Connect button; your turn ends and a note arrives when the user connects or dismisses it. If the connector is already connected, this just tells you its tool prefix.',
    parameters: {
      id: { type: 'string', required: true, description: 'Connector id from list_connectors' },
      purpose: { type: 'string', required: true, description: 'One short line for the user: what you need it for' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = String(args.id ?? '').trim()
      const entry = id === 'mail' ? entryOf('mail') : entryFor(id)
      if (entry === undefined) return `No connector named ${id}.`
      const agentId = exec.agent?.id
      const bot = rt.botOf(rt.selfOf(agentId))
      if (bot === undefined) return 'Only Bots on the team can use request_connector.'
      const connected = id === 'mail' ? mailHasAccounts() : hasCredential(id)
      const signIn = statuses.get(id)?.state === 'needs-sign-in'
      if (connected && !signIn && id !== 'mail' && !isDisabledFor(id, bot.id) && !ready(id)) {
        return stateFor(id) === 'error'
          ? `${entry.name} is configured but unavailable. Try again in Connectors.`
          : `${entry.name} is still connecting. Wait for its tools to become available.`
      }
      if (connected && !signIn && !isDisabledFor(id, bot.id)) return `${entry.name} is already connected; use its tools (mcp__${id}__*).`
      if (isDisabledFor(id, bot.id)) return `${entry.name} is turned off for you. The user can turn it on in your details.`
      if (rt.taskOwners?.has(agentId)) return 'Background tasks cannot show connector cards. Finish or report back to your own chat so it can ask the user.'
      if (rt.groupOwners.has(agentId)) return 'Connector cards only work in your own chat. Tell the group you will ask the user in your own chat, and call request_connector there.'
      if (!rt.chatOwners.has(agentId)) return 'Connector cards only work in your current own chat.'
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) return `No card can be shown now. ${readOnly}`
      const list = requestsOf(bot.id)
      const now = Date.now()
      for (const request of list) if (request.status === 'pending' && request.connectorId === id) { request.status = 'canceled'; request.settledAt = now }
      list.push({
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        sessionId: agentId,
        connectorId: id,
        name: entry.name,
        purpose: String(args.purpose ?? '').trim().slice(0, 300),
        status: 'pending',
        askedAt: now,
      })
      while (list.length > MAX_REQUESTS) { const at = list.findIndex(entry => entry.status !== 'pending'); list.splice(at === -1 ? 0 : at, 1) }
      await rt.save()
      exec.concludeTurn?.()
      return `The card asking the user to connect ${entry.name} is on screen. A note arrives when the user connects or dismisses it.`
    },
  }))

  const offFor = id => state.connectors?.[id]?.offFor ?? []
  const isDisabledFor = (id, botId) => {
    if (offFor(id).includes(botId)) return true
    const allow = state.connectors?.[id]?.onFor
    return Array.isArray(allow) && !allow.includes(botId)
  }

  async function publishDsBotIssue() {
    // Hard-disabled by local privacy gate: never transmit DS Bot diagnostics or issue drafts to public GitHub.
    return undefined
  }

  // --- import -------------------------------------------------------------

  const importFiles = () => {
    const home = homedir()
    const appData = platform() === 'win32' ? (process.env.APPDATA ?? join(home, 'AppData', 'Roaming')) : null
    const files = [
      { source: 'claude', key: 'mcpServers', path: platform() === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json') : platform() === 'win32' ? join(appData, 'Claude', 'claude_desktop_config.json') : join(home, '.config', 'Claude', 'claude_desktop_config.json') },
      { source: 'cursor', key: 'mcpServers', path: join(home, '.cursor', 'mcp.json') },
      { source: 'vscode', key: 'servers', path: platform() === 'darwin' ? join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json') : platform() === 'win32' ? join(appData, 'Code', 'User', 'mcp.json') : join(home, '.config', 'Code', 'User', 'mcp.json') },
    ]
    return files
  }
  const importScan = async () => {
    const found = []
    for (const file of importFiles()) {
      let parsed
      try { parsed = JSON.parse(await readFile(file.path, 'utf8')) } catch { continue }
      const servers = parsed?.[file.key]
      if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) continue
      for (const [name, spec] of Object.entries(servers)) {
        if (spec === null || typeof spec !== 'object') continue
        const url = typeof spec.url === 'string' ? spec.url : typeof spec.serverUrl === 'string' ? spec.serverUrl : undefined
        const command = typeof spec.command === 'string' ? spec.command : undefined
        if (url === undefined && command === undefined) continue
        found.push({
          source: file.source,
          name,
          ...(url !== undefined ? { url } : { command, args: Array.isArray(spec.args) ? spec.args.filter(arg => typeof arg === 'string') : [] }),
          envNames: Object.keys(spec.env ?? {}),
          headersNames: Object.keys(spec.headers ?? {}),
        })
      }
    }
    return found
  }
  const importPick = async (items) => {
    const scanned = await importScan()
    const wanted = new Set((Array.isArray(items) ? items : []).map(item => `${item?.source ?? ''}:${item?.name ?? ''}`))
    const picked = []
    for (const file of importFiles()) {
      let parsed
      try { parsed = JSON.parse(await readFile(file.path, 'utf8')) } catch { continue }
      const servers = parsed?.[file.key] ?? {}
      for (const [name, spec] of Object.entries(servers)) {
        if (!wanted.has(`${file.source}:${name}`) || spec === null || typeof spec !== 'object') continue
        if (scanned.some(entry => entry.source === file.source && entry.name === name)) picked.push({ name, spec })
      }
    }
    return picked
  }

  // --- view & endpoints ---------------------------------------------------

  let toolCounts
  const rowFor = (entry) => {
    const saved = state.connectors?.[entry.id]
    const status = statuses.get(entry.id)
    const connected = hasCredential(entry.id)
    const remote = entry.custom === undefined || entry.custom.url !== undefined
    const state_ = stateFor(entry.id)
    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      about: entry.about,
      auth: entry.auth,
      state: state_,
      ...(status?.error !== undefined ? { error: status.error } : {}),
      account: saved?.account ?? (id => id === 'github' ? saved?.login : undefined)(entry.id) ?? null,
      // Signing in rewrites a row's auth to OAuth, so an added remote server asks about
      // read-only by what it has (an address) rather than by how it signs in; a catalog
      // entry with no sign-in keeps the switch off.
      ...(remote && connected && (entry.auth.kind === 'oauth' || entry.auth.kind === 'key' || (entry.custom !== undefined && entry.auth.kind === 'custom')) ? { readOnly: saved?.readOnly === true } : {}),
      offFor: saved?.offFor ?? [],
      tools: toolCounts !== undefined ? (toolCounts.get(entry.id) ?? 0) : (gateways.gw?.toolCount?.(entry.id) ?? 0),
      ...(entry.custom !== undefined ? { custom: true } : {}),
      ...(pendings.has(entry.id) ? { pending: pendings.get(entry.id).row } : {}),
      // The client form shows this address: the service's app must answer on it.
      ...(pendings.get(entry.id)?.redirectUri !== undefined ? { redirectUri: pendings.get(entry.id).redirectUri } : {}),
    }
  }

  const connectorsView = () => {
    const connectors = entries().filter(entry => entry.id !== 'mail')
    if (toolCounts === undefined && typeof ctx.tools?.definitions === 'function') {
      const prefixes = connectors.map(entry => [entry.id, `mcp__${entry.id}__`])
        .sort((a, b) => b[1].length - a[1].length)
      toolCounts = new Map()
      for (const tool of ctx.tools.definitions() ?? []) {
        if (!tool.name.startsWith('mcp__')) continue
        const owner = prefixes.find(([, prefix]) => tool.name.startsWith(prefix))
        if (owner) toolCounts.set(owner[0], (toolCounts.get(owner[0]) ?? 0) + 1)
      }
    }
    return {
      connectors: connectors.map(rowFor),
      mail: rt.mailView?.() ?? { accounts: [], google: false },
    }
  }

  const endpoints = {
    async 'connector-connect'(body, current) {
      const entry = known(body.id)
      if (pendings.has(entry.id)) await endPending(entry.id)
      if (!current()) return connectorsView()
      refreshes.delete(entry.id)
      refreshCooldownUntil.delete(entry.id)
      if (entry.id === 'github' && options === null) throw new Error('No such connector')
      if (entry.auth.kind === 'none') {
        await saveState(entry.id, { connectedAt: Date.now() })
        await sync()
        return connectorsView()
      }
      if (entry.auth.kind === 'key') {
        const key = typeof body.key === 'string' ? body.key.trim() : ''
        if (key === '') throw new Error('Paste a key first')
        const remote = entry.remote?.url
        if (remote !== undefined && insecure(remote)) throw new Error('Connector addresses must start with https://')
        await writeSecret(keySecretOf(entry.id), key, `${entry.name} connector`, current)
        if (!current()) return connectorsView()
        await saveState(entry.id, { connectedAt: Date.now() })
        await sync()
        return connectorsView()
      }
      const token = typeof body.token === 'string' ? body.token.trim() : ''
      if (token !== '') {
        const remote = entry.remote?.url
        if (remote !== undefined && insecure(remote)) throw new Error('Connector addresses must start with https://')
        if (entry.id === 'github' && options?.api !== undefined && insecure(options.api)) throw new Error('GitHub addresses must start with https://')
        await rt.loadSecrets()
        let account
        if (entry.id === 'github') account = (await signIn(token, { api: options.api })).login
        else if (entry.whoami !== undefined) account = await readAccount(entry.id, entry, token)
        if (!current()) return connectorsView()
        if (!await replaceLogin(entry.id, entry, token, undefined, current)) return connectorsView()
        await saveState(entry.id, { account, ...(entry.id === 'github' ? { login: account } : {}), connectedAt: Date.now(), tokenExpiresAt: undefined })
        await sync()
        return connectorsView()
      }
      if (entry.id === 'github' && (entry.auth.client?.id ?? '') === '') throw new Error('Paste a token first')
      await beginSignIn(entry.id, current)
      return connectorsView()
    },
    async 'connector-disconnect'(body) {
      const entry = known(body.id)
      refreshes.delete(entry.id)
      refreshCooldownUntil.delete(entry.id)
      disconnecting.set(entry.id, (disconnecting.get(entry.id) ?? 0) + 1)
      try {
        await endPending(entry.id)
        await dropSecrets(entry.id)
        if (state.connectors?.[entry.id] !== undefined) {
          delete state.connectors[entry.id]
          forgetAttempt(entry.id)
          await rt.save()
        }
        gateways.gw?.forget(entry.id)
        await sync()
        return connectorsView()
      } finally {
        const left = disconnecting.get(entry.id) - 1
        if (left) disconnecting.set(entry.id, left)
        else disconnecting.delete(entry.id)
      }
    },
    async 'connector-retry'(body) {
      const entry = known(body.id)
      await retry(entry.id)
      return connectorsView()
    },
    async 'connector-cancel'(body) {
      const entry = known(body.id)
      await endPending(entry.id, hasCredential(entry.id) ? undefined : { state: 'off' })
      return connectorsView()
    },
    async 'connector-sign-in-code'(body) {
      const entry = known(body.id)
      const pending = pendings.get(entry.id)
      if (pending === undefined || pending.kind !== 'browser') throw new Error('No sign-in is waiting')
      const input = String(body.input ?? body.code ?? '').trim()
      if (input === '') throw new Error('Paste the address or the code')
      let code = input, stateParam, iss
      if (/^https?:\/\//i.test(input)) {
        const url = new URL(input)
        code = url.searchParams.get('code') ?? ''
        stateParam = url.searchParams.get('state')
        iss = url.searchParams.get('iss') ?? undefined
        if (stateParam !== pending.expectedState) throw new Error('This address is not from this sign-in attempt (state mismatch). Copy the whole address again.')
      }
      if (code === '') throw new Error('The address has no code')
      await completeBrowser(entry.id, { code, state: pending.expectedState, iss })
      return connectorsView()
    },
    async 'connector-client'(body, current) {
      const entry = known(body.id)
      const clientId = String(body.clientId ?? '').trim()
      if (clientId === '') throw new Error('Enter the client ID')
      const clientSecret = typeof body.clientSecret === 'string' && body.clientSecret.trim() !== '' ? body.clientSecret.trim() : undefined
      if (clientSecret !== undefined) await writeSecret(clientSecretOf(entry.id), clientSecret, `${entry.name} connector`, current)
      if (!current()) return connectorsView()
      await saveState(entry.id, { client: { via: 'manual', clientId } })
      if (!current()) return connectorsView()
      const pending = pendings.get(entry.id)
      if (pending !== undefined && pending.discovery !== undefined) {
        await startBrowserFlow(entry.id, entry, { ...pending, current })
      }
      return connectorsView()
    },
    async 'connector-set'(body) {
      const entry = known(body.id)
      const patch = {}
      if (body.readOnly !== undefined) patch.readOnly = body.readOnly === true
      if (Array.isArray(body.offFor)) patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf(id) !== undefined))]
      await saveState(entry.id, patch)
      rt.reapplyToolMasks?.()
      return connectorsView()
    },
    async 'connector-add'(body) {
      const name = String(body.name ?? '').trim()
      if (name === '') throw new Error('Name the connector')
      const url = typeof body.url === 'string' ? body.url.trim() : undefined
      const command = typeof body.command === 'string' ? body.command.trim() : undefined
      if (url !== undefined && insecure(url) && !/^http:\/\/(localhost|127\.)/i.test(url)) throw new Error('Connector addresses must start with https://')
      if (url === undefined && command === undefined) throw new Error('Enter an address or a command')
      // An address can sign in with OAuth instead of a fixed header; commands cannot.
      const oauth = body.oauth === true && url !== undefined
      if (body.oauth === true && url === undefined) throw new Error('OAuth sign-in needs an address')
      const taken = new Set(Object.keys(state.connectors ?? {}))
      const id = customId(name, taken)
      CONNECTOR_IDS.add(id)
      const custom = url !== undefined
        ? { name, url, headers: body.headers && typeof body.headers === 'object' ? body.headers : {}, ...(oauth ? { oauth: true } : {}) }
        : { name, command, args: Array.isArray(body.args) ? body.args.map(String) : [], env: body.env && typeof body.env === 'object' ? body.env : {} }
      await saveState(id, { custom, connectedAt: Date.now() })
      await sync(id)
      return connectorsView()
    },
    async 'connector-remove'(body) {
      const entry = known(body.id)
      if (entry.custom === undefined) throw new Error('Only added connectors can be removed')
      await endpoints['connector-disconnect']({ id: entry.id })
      return connectorsView()
    },
    async 'connector-import-scan'() {
      return importScan()
    },
    async 'connector-import'(body) {
      const picked = await importPick(body.items)
      const created = []
      for (const { name, spec } of picked) {
        const taken = new Set(Object.keys(state.connectors ?? {}))
        const id = customId(name, taken)
        const custom = { name }
        if (typeof spec.url === 'string' || typeof spec.serverUrl === 'string') {
          custom.url = spec.url ?? spec.serverUrl
          custom.headers = {}
          for (const [header, raw] of Object.entries(spec.headers ?? {})) {
            const secretName = envSecretOf(id, `HEAD_${header}`)
            await writeSecret(secretName, String(raw), `${name} connector`)
            custom.headers[header] = `$DSH_SECRET_${secretName}`
          }
        } else if (typeof spec.command === 'string') {
          custom.command = spec.command
          custom.args = Array.isArray(spec.args) ? spec.args.map(String) : []
          custom.env = {}
          for (const [envName, raw] of Object.entries(spec.env ?? {})) {
            const secretName = envSecretOf(id, envName)
            await writeSecret(secretName, String(raw), `${name} connector`)
            custom.env[envName] = `$DSH_SECRET_${secretName}`
          }
        } else continue
        await saveState(id, { custom, connectedAt: Date.now() })
        created.push(id)
      }
      await sync(created)
      return { view: connectorsView(), created }
    },
    async 'connector-request-cancel'(body) {
      const found = (() => {
        for (const [botId, list] of Object.entries(state.connectorRequests ?? {})) {
          const request = list.find(entry => entry.id === String(body.requestId ?? ''))
          if (request !== undefined) return { botId, request }
        }
        return undefined
      })()
      if (found === undefined) throw new Error('This request is gone')
      if (found.request.status !== 'pending') throw new Error('This request was already answered')
      found.request.status = 'canceled'
      found.request.settledAt = Date.now()
      await rt.save()
      await rt.deliver({ toId: found.botId, role: 'connector', text: `The user dismissed your request to connect ${entryFor(found.request.connectorId)?.name ?? found.request.connectorId}. Carry on without it, or tell the user what you cannot do without it.` }).catch(() => {})
      return true
    },
  }

  const mailApi = installMail(rt, { entries: () => entries().find(e => e.id === 'mail'), offFor, secrets: { writeSecret, value: name => rt.secretValue(name) }, reason })
  const mailHasAccounts = () => mailApi.hasAccounts()
  rt.mailView = mailApi.mailView

  const connectorEndpoint = async (endpoint, body) => {
    if (endpoint === 'connector-connect' || endpoint === 'connector-disconnect' || endpoint === 'connector-cancel' || endpoint === 'connector-client') {
      const { id } = known(body?.id)
      if (endpoint === 'connector-client' && String(body.clientId ?? '').trim() === '') throw new Error('Enter the client ID')
      const old = removals.get(id)
      const current = nextSignIn(id)
      refreshes.delete(id)
      const apply = async () => {
        if (old) await old
        await rt.loadSecrets()
        if (stopped || (!current() && endpoint !== 'connector-disconnect')) return connectorsView()
        return endpoints[endpoint](body, current)
      }
      if (endpoint !== 'connector-disconnect') return apply()
      const result = apply()
      removals.set(id, result)
      try { return await result } finally {
        if (removals.get(id) === result) removals.delete(id)
        if (current()) signIns.delete(id)
      }
    }
    await rt.loadSecrets()
    if (endpoint.startsWith('mail-')) return mailApi.endpoint(endpoint, body)
    return endpoints[endpoint](body ?? {})
  }

  ctx.on?.('tools/change', () => {
    toolCounts = undefined
    rt.reapplyToolMasks?.()
  })

  ctx.effect(() => {
    stopped = false
    let bootSyncTimer
    void rt.load().then(() => rt.loadSecrets()).then(() => {
      if (stopped) return
      bootSyncTimer = setTimeout(() => { if (!stopped) void sync() }, 2500)
      bootSyncTimer.unref?.()
    })
    return () => {
      stopped = true
      refreshes.clear()
      signIns.clear()
      for (const id of mountFailureBackoff.keys()) forgetAttempt(id)
      if (bootSyncTimer !== undefined) clearTimeout(bootSyncTimer)
      const released = [...pendings.values()].map(pending => {
        if (pending.timer !== undefined) clearTimeout(pending.timer)
        return closeListener(pending.listener)
      })
      pendings.clear()
      const closing = [...mounts.values()].map(mount => Promise.resolve().then(() => mount.fiber?.dispose()).catch(() => {}))
      mounts.clear()
      const gw = gateways.gw
      gateways.gw = null
      return Promise.all([...released, ...closing, gw?.close(), mailApi.dispose()])
    }
  }, 'ds-bot: connectors')

  Object.assign(rt, {
    connectorsView,
    connectorEndpoint,
    publishDsBotIssue,
    connectorOffFor: (botId) => {
      const prefixes = []
      for (const entry of entries()) {
        if (!isDisabledFor(entry.id, botId)) continue
        if (entry.id === 'mail') prefixes.push('mail_')
        else prefixes.push(`mcp__${entry.id}__`)
      }
      return prefixes
    },
    connectorIsReadOnly: id => state.connectors?.[id]?.readOnly === true,
    connectorSettleRequests: settleRequests,
    secretsChanged: () => { refreshCooldownUntil.clear(); void sync() },
    connectorsInternals: { mounts, statuses, pendings, gateways, refreshConnector, upstreamOf },
  })
}
