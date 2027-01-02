// 端到端回归测试：验证空闲 Agent 安全冷卸载器（agent-evict.js）在真实 Cordis + AgentLoop + SessionPersistence 下的原子卸载、安全闸门保护与无缝重水合。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { installAgentEvict } from '../src/host/agent-evict.js'
import { fakeContext } from './fake-ctx.js'

test('安全闸门：主席、活跃CLI、在途恢复、运行中、未决提问卡、前台刚交互会话绝不被冷卸载', async () => {
  const liveAgents = new Map()
  const disposedIds = []
  const flushedIds = []
  const agents = {
    get: id => liveAgents.get(id),
    async resume(opts) {
      const id = opts.resumeSessionId
      const agent = {
        id,
        status: opts._status ?? 'idle',
        inbox: opts._inbox ?? { hasPending: false, nextStep: [], nextTurn: [] },
        session: { id, seq: 5 },
      }
      liveAgents.set(id, agent)
      return {
        agent,
        dispose: async () => {
          disposedIds.push(id)
          liveAgents.delete(id)
        },
      }
    },
  }
  const sessions = { flush: async s => { flushedIds.push(s.id); return true } }
  const ctx = fakeContext({ services: { agents, sessions } })
  ctx.agents = agents
  ctx.sessions = sessions

  const pastOwners = new Set(['seg-archived-old'])
  const botSessions = new Set(['sess-main', 'sess-cli', 'sess-pending', 'sess-running', 'sess-question', 'sess-cold'])
  const rt = {
    ctx,
    config: {},
    state: { questions: { 'sess-question': { id: 'q1' } }, switching: {}, views: {} },
    readOnly: () => undefined,
    isBotSession: id => botSessions.has(id),
    pastOwners,
    taskOwners: new Set(),
    selfOf: id => (id === 'sess-main' ? 'main-bot' : 'other-bot'),
    isMain: botId => botId === 'main-bot',
    hasActiveLocalAgent: id => id === 'sess-cli',
    resume: { pending: id => id === 'sess-pending' },
    lastInteractiveClientAt: 0,
    warn: () => {},
  }

  const { evictIdleAgents } = installAgentEvict(rt)

  for (const id of ['sess-main', 'sess-cli', 'sess-pending', 'sess-question', 'sess-cold', 'seg-archived-old']) {
    await ctx.agents.resume({ resumeSessionId: id })
  }
  await ctx.agents.resume({ resumeSessionId: 'sess-running', _status: 'running' })

  const t0 = Date.now()
  // 前台刚在 5 秒前交互过：全部暂缓
  rt.lastInteractiveClientAt = t0 + 10 * 60_000 - 5_000
  const quietSkip = await evictIdleAgents(t0 + 10 * 60_000)
  assert.equal(quietSkip.archived, 0)
  assert.equal(quietSkip.activeCold, 0)

  // 10 分钟后（>5m 归档线，<45m 现役冷线）：仅归档旧段卸载
  rt.lastInteractiveClientAt = t0
  const pass1 = await evictIdleAgents(t0 + 10 * 60_000)
  assert.deepEqual(pass1, { archived: 1, activeCold: 0, skipped: 6 })
  assert.deepEqual(disposedIds, ['seg-archived-old'])
  assert.ok(flushedIds.includes('seg-archived-old'))
  assert.equal(liveAgents.has('seg-archived-old'), false)

  // 60 分钟后（>45m 现役冷线）：仅 sess-cold 卸载，其余 5 个受保护会话纹丝不动
  const pass2 = await evictIdleAgents(t0 + 60 * 60_000)
  assert.equal(pass2.activeCold, 1)
  assert.deepEqual(disposedIds, ['seg-archived-old', 'sess-cold'])
  for (const kept of ['sess-main', 'sess-cli', 'sess-pending', 'sess-running', 'sess-question']) {
    assert.equal(liveAgents.has(kept), true, `${kept} 必须被保护不得卸载`)
  }
})

test('flush 期间若有新事件到达（seq 推进），二次复核立即放弃卸载避免竞态', async () => {
  const liveAgents = new Map()
  let disposed = 0
  const agents = {
    get: id => liveAgents.get(id),
    async resume(opts) {
      const id = opts.resumeSessionId
      const agent = { id, status: 'idle', inbox: { hasPending: false, nextStep: [], nextTurn: [] }, session: { id, seq: 10 } }
      liveAgents.set(id, agent)
      return { agent, dispose: async () => { disposed += 1; liveAgents.delete(id) } }
    },
  }
  const sessions = {
    async flush(s) {
      s.seq += 1
      return true
    },
  }
  const ctx = fakeContext({ services: { agents, sessions } })
  ctx.agents = agents
  ctx.sessions = sessions
  const rt = {
    ctx,
    config: {},
    state: { questions: {}, switching: {}, views: {} },
    readOnly: () => undefined,
    isBotSession: () => false,
    pastOwners: new Set(['seg-race']),
    taskOwners: new Set(),
    lastInteractiveClientAt: 0,
  }
  const { evictIdleAgents } = installAgentEvict(rt)
  await ctx.agents.resume({ resumeSessionId: 'seg-race' })
  const res = await evictIdleAgents(Date.now() + 10 * 60_000)
  assert.equal(res.archived, 0)
  assert.equal(disposed, 0)
  assert.equal(liveAgents.has('seg-race'), true)
})

test('真实 Cordis + AgentLoop 端到端：冷卸载原子脱离 ctx.agents & ctx.sessions，零多余事件且支持无缝恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-evict-e2e-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })

  const storedEvents = new Map()
  const storedHeaders = new Map()
  const persistence = {
    async create(header) {
      storedHeaders.set(header.id, structuredClone(header))
      storedEvents.set(header.id, [])
      return {
        header: structuredClone(header),
        inheritedEventCount: 0,
        async append(evs) { storedEvents.get(header.id).push(...structuredClone(evs)) },
        async close() {},
      }
    },
    async open(id) {
      const header = storedHeaders.get(id)
      if (!header) throw new Error(`missing ${id}`)
      return {
        header: structuredClone(header),
        inheritedEventCount: 0,
        async read() { return { events: structuredClone(storedEvents.get(id) ?? []), eventState: undefined } },
        async append(evs) { storedEvents.get(header.id).push(...structuredClone(evs)) },
        async close() {},
      }
    },
  }
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  ctx.provide('sessionPersistence', persistence)
  await ctx.plugin(AgentLoop, { agents: [] })

  const sid = SessionId('sess-cold-e2e')
  const rt = {
    ctx,
    config: {},
    state: { questions: {}, switching: {}, views: {} },
    readOnly: () => undefined,
    isBotSession: id => id === sid,
    pastOwners: new Set(),
    taskOwners: new Set(),
    selfOf: () => 'cold-bot',
    isMain: () => false,
    hasActiveLocalAgent: () => false,
    resume: { pending: () => false },
    lastInteractiveClientAt: 0,
    warn: () => {},
  }
  const { evictIdleAgents } = installAgentEvict(rt)

  // 1) 通过真实 ctx.agents.create 创建 Agent（被 agent-evict 透明捕获 dispose 句柄）
  const created = await ctx.agents.create({ sessionId: sid, meta: { cwd: dir }, agentOptions: {} })
  assert.equal(ctx.agents.get(sid), created.agent)
  assert.ok(ctx.sessions.get(sid))
  const eventsBefore = (storedEvents.get(sid) ?? []).length

  // 2) 空闲 50 分钟后触发冷卸载
  const res = await evictIdleAgents(Date.now() + 50 * 60_000)
  assert.equal(res.activeCold, 1)
  assert.equal(ctx.agents.get(sid), undefined, '卸载后 ctx.agents 必须释放引用以便 V8 GC')
  assert.equal(ctx.sessions.get(sid), undefined, '卸载后 ctx.sessions 必须释放事件数组以便 V8 GC')
  assert.equal((storedEvents.get(sid) ?? []).length, eventsBefore, '空闲冷卸载不得向磁盘追加任何虚假 turn/end 事件')

  // 3) 再次通过 ctx.agents.resume 无缝恢复
  const resumed = await ctx.agents.resume({ resumeSessionId: sid, agentOptions: {} })
  assert.equal(ctx.agents.get(sid), resumed.agent)
  assert.equal(resumed.agent.status, 'idle')
})
