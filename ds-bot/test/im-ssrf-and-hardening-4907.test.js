// 上游 #4907 / #4957 / #4962 安全回归：IM SSRF 防护、3xx 逐跳校验、文件名清洗与 null/array WS 帧零崩溃。
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import dingtalk from '../src/host/im/platforms/dingtalk.js'
import { fetchTrustedMedia, isTrustedUrl, sanitizeFilename } from '../src/host/im/platforms/media.js'
import qq from '../src/host/im/platforms/qq.js'
import wecom from '../src/host/im/platforms/wecom.js'
import { fakeWsServer } from './fake-ws.js'

const until = async (fn, tries = 80) => {
  for (let i = 0; i < tries; i += 1) {
    const v = await fn()
    if (v !== undefined && v !== false) return v
    await new Promise(r => setTimeout(r, 30))
  }
  return undefined
}

const encryptWecom = (plain, key) => {
  const pad = 32 - (plain.length % 32)
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)])
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

test('isTrustedUrl 阻断伪装协议、userinfo、非默认端口、伪造后缀及内网地址', () => {
  const hosts = /(^|\.)dingtalk\.com$/i
  assert.ok(isTrustedUrl('https://oapi.dingtalk.com/robot/send', { hosts }))
  assert.ok(isTrustedUrl('https://dingtalk.com:443/x', { hosts }))
  assert.equal(isTrustedUrl('http://oapi.dingtalk.com/robot/send', { hosts }), undefined)
  assert.equal(isTrustedUrl('https://oapi.dingtalk.com:8443/x', { hosts }), undefined)
  assert.equal(isTrustedUrl('https://user@oapi.dingtalk.com/x', { hosts }), undefined)
  assert.equal(isTrustedUrl('blob:https://oapi.dingtalk.com/uuid', { hosts }), undefined)
  assert.equal(isTrustedUrl('https://evil-dingtalk.com/x', { hosts }), undefined)
  assert.equal(isTrustedUrl('http://169.254.169.254/latest/meta-data/', { hosts }), undefined)
  assert.ok(isTrustedUrl('http://127.0.0.1:9999/hook', { hosts, customBases: ['http://127.0.0.1:9999'] }))
  assert.equal(isTrustedUrl('http://u@127.0.0.1:9999/hook', { hosts, customBases: ['http://127.0.0.1:9999'] }), undefined)
})

test('fetchTrustedMedia 逐跳校验 3xx 重定向并在跨源时剥离敏感认证头', async () => {
  const seen = []
  const isTrusted = raw => isTrustedUrl(raw, { hosts: /(^|\.)(dingtalk\.com|alicdn\.com)$/i })
  const fakeFetch = async (url, init) => {
    seen.push({ url, init })
    if (url === 'https://oapi.dingtalk.com/start') {
      return new Response(null, { status: 302, headers: { location: 'https://img.alicdn.com/final.png' } })
    }
    if (url === 'https://oapi.dingtalk.com/evil-redir') {
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
    }
    return new Response(Buffer.from('ok'), { status: 200 })
  }
  const ok = await fetchTrustedMedia('https://oapi.dingtalk.com/start', {
    fetch: fakeFetch,
    isTrusted,
    headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'X-Trace': 'keep' },
  })
  assert.equal(ok.rejected, undefined)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].init.redirect, 'manual')
  assert.equal(seen[0].init.headers.Authorization, 'Bearer secret')
  assert.equal(seen[1].init.headers.Authorization, undefined)
  assert.equal(seen[1].init.headers.Cookie, undefined)
  assert.equal(seen[1].init.headers['X-Trace'], 'keep')

  const blocked = await fetchTrustedMedia('https://oapi.dingtalk.com/evil-redir', { fetch: fakeFetch, isTrusted })
  assert.equal(blocked.rejected, 'untrusted-redirect')
  assert.equal(seen.some(x => x.url.includes('169.254.169.254')), false)
})

test('sanitizeFilename 剥离路径穿越段、CRLF 与空字节并拒收点目录', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeFilename('C:\\temp\\..\\evil.exe'), 'evil.exe')
  assert.equal(sanitizeFilename('a\r\nX-Inject: 1\0.png'), 'aX-Inject: 1.png')
  assert.equal(sanitizeFilename('..', 'fallback.bin'), 'fallback.bin')
  assert.equal(sanitizeFilename('.', 'fallback.bin'), 'fallback.bin')
  assert.equal(sanitizeFilename('   ', 'fallback.bin'), 'fallback.bin')
})

test('DingTalk 拒收不可信 sessionWebhook（回退 robot API）、阻断附件 SSRF 且免疫 null WS 帧', async (t) => {
  const canaryHits = []
  const robotCalls = []
  const wss = await fakeWsServer({ onSocket() {} })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      if (req.url.startsWith('/gettoken')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: 'tok-1', expires_in: 7200 }))
        return
      }
      if (req.url === '/v1.0/gateway/connections/open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ endpoint: wss.url, ticket: 't1' }))
        return
      }
      if (req.url === '/v1.0/robot/messageFiles/download') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ downloadUrl: 'http://169.254.169.254/latest/meta-data/' }))
        return
      }
      robotCalls.push({ url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ processQueryKey: 'pq-1' }))
    })
  })
  await new Promise(r => http.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${http.address().port}`
  const warns = []
  const messages = []
  const statuses = []
  const fetchImpl = async (url, init) => {
    if (String(url).includes('evil.invalid') || String(url).includes('169.254.169.254')) {
      canaryHits.push(String(url))
      return new Response('stolen', { status: 200 })
    }
    return globalThis.fetch(url, init)
  }
  const handle = dingtalk.connect({ clientId: 'cid', clientSecret: 'csec' }, {
    fetch: fetchImpl,
    WebSocket: globalThis.WebSocket,
    config: { api },
    log: { warn: (...a) => warns.push(a.join(' ')) },
  }, {
    onMessage: async m => { messages.push(m) },
    onAction() {},
    onStatus: s => { statuses.push(s) },
  })
  t.after(() => { handle.stop(); wss.close(); http.closeAllConnections?.(); http.close() })

  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))
  // 发送 null 与数组 WS 帧不应崩溃
  ws.send('null')
  ws.send('[1,2,3]')
  ws.send(JSON.stringify({
    type: 'CALLBACK',
    headers: { messageId: 'm1' },
    data: JSON.stringify({
      conversationType: '1',
      senderStaffId: 'u1',
      msgId: 'msg-1',
      msgtype: 'file',
      sessionWebhook: 'https://evil.invalid/steal',
      text: { content: 'hi' },
      content: { downloadCode: 'dc-1', fileName: '../../secret.txt' },
    }),
  }))
  await until(() => messages.length === 1)
  assert.equal(messages[0].files.length, 0, 'untrusted attachment URL must be skipped')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'reply text' })
  assert.equal(canaryHits.length, 0, `SSRF canary must never be hit: ${JSON.stringify(canaryHits)}`)
  assert.ok(robotCalls.some(c => c.url === '/v1.0/robot/oToMessages/batchSend'), 'fell back to official robot API')
  assert.ok(warns.some(w => /untrusted/i.test(w)))
})

test('QQ 阻断不可信附件 URL/重定向、清洗文件名且免疫 null WS 帧', async (t) => {
  const canaryHits = []
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }))
      ws.on('message', raw => {
        const p = JSON.parse(raw)
        if (p.op === 2) ws.send(JSON.stringify({ op: 0, t: 'READY', d: { session_id: 's1', user: { username: 'bot' } } }))
      })
    },
  })
  const http = createServer((req, res) => {
    if (req.url === '/app/getAppAccessToken') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'qqtok', expires_in: 7200 }))
      return
    }
    if (req.url === '/gateway') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ url: wss.url }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(Buffer.from('safe-bytes'))
  })
  await new Promise(r => http.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${http.address().port}`
  const messages = []
  const statuses = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    if (href.includes('169.254.169.254') || href.includes('evil.invalid')) {
      canaryHits.push(href)
      return new Response('stolen', { status: 200 })
    }
    if (href === 'https://multimedia.nt.qq.com.cn/redir') {
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/meta' } })
    }
    if (href === 'https://multimedia.nt.qq.com.cn/good.bin') {
      return new Response(Buffer.from('hello-file'), { status: 200 })
    }
    return globalThis.fetch(url, init)
  }
  const handle = qq.connect({ appId: 'app1', appSecret: 'sec1' }, {
    fetch: fetchImpl,
    WebSocket: globalThis.WebSocket,
    config: { api, token: api },
    log: { warn() {} },
  }, {
    onMessage: async m => { messages.push(m) },
    onAction() {},
    onStatus: s => { statuses.push(s) },
  })
  t.after(() => { handle.stop(); wss.close(); http.closeAllConnections?.(); http.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))
  ws.send('null')
  ws.send('[]')
  ws.send(JSON.stringify({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'm-qq-sec',
      content: 'check',
      author: { user_openid: 'u1' },
      attachments: [
        { content_type: 'application/octet-stream', filename: 'a.bin', url: 'http://169.254.169.254/meta' },
        { content_type: 'application/octet-stream', filename: 'b.bin', url: 'https://multimedia.nt.qq.com.cn/redir' },
        { content_type: 'application/octet-stream', filename: '../../dir/report\r\n.txt', url: 'https://multimedia.nt.qq.com.cn/good.bin' },
      ],
    },
  }))
  await until(() => messages.length === 1)
  assert.equal(canaryHits.length, 0)
  assert.equal(messages[0].files.length, 1)
  assert.equal(messages[0].files[0].name, 'report.txt')
})

test('WeCom 阻断媒体 SSRF 与 307 重定向、清洗文件名且免疫 null WS 帧', async (t) => {
  const key = randomBytes(32)
  const aeskey = key.toString('base64')
  const enc = encryptWecom(Buffer.from('payload'), key)
  const canaryHits = []
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', raw => {
        const p = JSON.parse(raw)
        if (p.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: p.headers.req_id }, errcode: 0, errmsg: 'ok' }))
      })
    },
  })
  const messages = []
  const statuses = []
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.includes('169.254.169.254') || href.includes('evil.invalid')) {
      canaryHits.push(href)
      return new Response(enc, { status: 200 })
    }
    if (href === 'https://wwcdn.weixin.qq.com/redir') {
      return new Response(null, { status: 307, headers: { location: 'https://evil.invalid/stolen' } })
    }
    if (href === 'https://wwcdn.weixin.qq.com/ok') {
      return {
        ok: true,
        status: 200,
        headers: { get: name => (String(name).toLowerCase() === 'content-disposition' ? 'attachment; filename="../../safe%0d%0a.pdf"' : null) },
        arrayBuffer: async () => enc,
      }
    }
    return new Response(null, { status: 404 })
  }
  const handle = wecom.connect({ botId: 'b1', secret: 's1' }, {
    fetch: fetchImpl,
    config: { gateway: wss.url },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, {
    onMessage: async m => { messages.push(m) },
    onAction() {},
    onStatus: s => { statuses.push(s) },
  })
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))
  ws.send('null')
  ws.send('[]')
  ws.send(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'r1' },
    body: { msgid: 'm1', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'http://169.254.169.254/x', aeskey } },
  }))
  ws.send(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'r2' },
    body: { msgid: 'm2', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/redir', aeskey } },
  }))
  ws.send(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'r3' },
    body: { msgid: 'm3', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/ok', aeskey } },
  }))
  await until(() => messages.length === 3)
  assert.equal(canaryHits.length, 0)
  const m1 = messages.find(m => m.messageId === 'm1')
  const m2 = messages.find(m => m.messageId === 'm2')
  const m3 = messages.find(m => m.messageId === 'm3')
  assert.equal(m1.files.length, 0)
  assert.equal(m2.files.length, 0)
  assert.equal(m3.files.length, 1)
  assert.equal(m3.files[0].name, 'safe.pdf')
})
