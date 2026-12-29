// 真 DSH 循环、真适配器和本机模拟端点，不启动任何用户安装的模型或命令行。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createSystemMessage, createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { installDSBotGate } from '../src/host/gate/dsbot-host.js'
import { install } from '../src/host/board-runtime.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { AntigravityEngine } from '../src/host/local-agents/antigravity.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { exercise, followProof } from './fixtures/board-proof.mjs'

const routes = ['direct-api','local-codex-cli','local-antigravity','local-acp-agent-zcode1',
  'local-acp-agent-minimax1','local-cursor-cli','local-opencode','local-acp-agent-dsh1','local-minimax-code']
const fixture = kind => fileURLToPath(new URL('./fixtures/fake-' + kind + '.mjs', import.meta.url))

async function send(ctx, agent, textIn = '修复文件并打包 DSBOT-BOARD-PROBE', rpcId = 'one-request') {
  const idle = new Promise(resolve => {
    const off = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { off(); resolve() }
    })
  })
  agent.followup(createUserMessage({ content:[{ type:'text', text:textIn }],
    source:{ kind:'user', rpcId } }))
  await idle
  const events = agent.session.snapshotEvents()
  const reason = events.findLast(event => event.type === 'turn/end')?.data.reason
  const text = events.filter(event => event.type === 'assistant/message')
    .flatMap(event => event.data.message.content.map(block => block.text)).join('')
  return { reason, text }
}

for (const provider of routes) {
  test(provider + ' enforces the durable receipt before any local side effect and retries only once',
    t => verify(t, provider, false))
  if (['local-antigravity','local-codex-cli','local-opencode','local-cursor-cli','local-acp-agent-zcode1','local-acp-agent-minimax1'].includes(provider)) {
    test(provider + ' cannot use a board receipt to bypass a missing native policy component',
      t => verify(t, provider, true))
  }
}

for (const provider of ['direct-api','local-codex-cli','local-antigravity','local-acp-agent-zcode1','local-acp-agent-minimax1']) {
  test(provider+' continues one verified step on the same card through its real local tool route',t=>verify(t,provider,false,true))
}

async function verify(t, provider, missing, automatic=false) {
  const home = await mkdtemp(join(tmpdir(), 'dsb-board-native-'))
  const ctx = new Context()
  const vars = ['HOME','USERPROFILE','DS_BOT_HOST_ROOT', 'DS_BOT_APP_EXEC', 'CURSOR_CONFIG_DIR', 'CODEX_HOME', 'DSBOT_POLICY_GATE_FILENAME']
  const previous = new Map(vars.map(key => [key, process.env[key]]))
  for (const key of vars) process.env[key] = key === 'DSBOT_POLICY_GATE_FILENAME' ? 'policy-gate.json' : home
  let adapter
  const agy = provider === 'local-antigravity'
  const released = join(home,'scope-released')
  const jobs = []
  let requests = 0
  const server = createServer(async (req, res) => {
    requests++
    if (req.method !== 'POST' || req.url !== '/enqueue') { res.writeHead(404).end(); return }
    let job = ''
    for await (const chunk of req) job += chunk
    jobs.push(job)
    res.writeHead(202).end()
  })
  t.after(async () => {
    try {
      await adapter?.dispose?.()
      await ctx.fiber.dispose()
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      // 等待模拟进程的延迟清理完成后再恢复测试环境。
      if (agy) await delay(620)
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(home, { recursive:true, force:true, maxRetries:5 })
    }
  })
  assert.equal(homedir(), home)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await writeFile(join(home, 'probe.json'), JSON.stringify({ port:server.address().port }))
  await mkdir(join(home, 'config'))
  await mkdir(join(home, 'other-repository'))
  // 独立 Codex 协议试件不提供用户安装的策略钩子。受管钩子缺失另验强制拒绝。
  await writeFile(join(home,'fixture-contract'), '{}')
  const configPath = !missing && provider === 'local-codex-cli' ? join(home,'fixture-policy.json') : join(home,'config','policy-gate.json')
  await writeFile(configPath, JSON.stringify({ version:1, limitBytes:10000, repositoryRoot:missing && agy ? home : join(home,'other-repository'),
    contractPath:join(home,'fixture-contract'), boundBotIds:[], boundWorkspaceRoots:[] }))
  const managed = provider === 'local-acp-agent-zcode1' ? 'zcode' : provider === 'local-acp-agent-minimax1' ? 'minimaxCode' : null
  const agents = ['agent-zcode1','agent-minimax1','agent-dsh1'].map(id => ({ id, name:id, command:'fixture', args:[] }))
  if (managed) {
    await mkdir(join(home,'runtime'))
    if (managed === 'minimaxCode') {
      await mkdir(join(home, 'bridges'))
      await writeFile(join(home, 'bridges', 'minimax-project-scope.mjs'),
        "import {writeFileSync} from 'node:fs'\nexport const releaseHostBindings = meta => writeFileSync(" +
        JSON.stringify(released) + ", meta.hostSessionId)")
    }
    // 仅模拟安装布局；唯一可执行程序始终是运行测试的 Node。
    const marker = process.env.DS_BOT_APP_EXEC = join(home,'runtime','node.exe')
    await writeFile(marker, '')
    const entry = join(home, managed === 'zcode' ? 'zcode-launch.mjs' : 'minimax-fixture.mjs')
    await writeFile(entry,'import ' + JSON.stringify(new URL('./fixtures/fake-acp.mjs', import.meta.url).href))
    const spec = { command:process.execPath, args:[entry,'--board-proof',home,...(missing ? [] : ['--managed-acp']),...(automatic?['--board-follow']:[])], environment:{} }
    await writeFile(join(home,'config','harnesses.json'), JSON.stringify({ version:1, instances:{ [managed]:spec } }))
    Object.assign(agents.find(agent => 'local-acp-' + agent.id === provider), spec)
  }
  await mountAgentLoopTestDependencies(ctx)
  // 随桌面版发布的循环要求真实的会话落盘确认和原生回执路由。
  ctx.on('session/flush', session => writeFile(join(home,'events.json'), JSON.stringify(session.snapshotEvents()), { flush:true }))
  ctx.on('agent/turn-yielding', (payload, next) => {
    if (payload.agent?.session?.id !== 'chat' || payload.nativeReceiptOrigin !== payload.turn) return next()
    return { protocol:1, routing:{ originTurn:payload.turn } }
  })
  const bot = { id:'owner', name:'Owner', sessionId:'chat', model:provider + '/default' }
  const rt = {
    home, harnessRoot:home, ctx, state:{ bots:{ owner:bot }, rooms:{}, localAgents:{ sessions:{} } }, teamTools:[], config:{},
    botOf:id => id === 'owner' ? bot : undefined, selfOf:id => id === 'chat' ? 'owner' : undefined,
    isBotSession:id => id === 'chat', chatOf:() => 'chat', roomOf:() => undefined, groupOwners:new Map(),
    readOnly:() => undefined, isMain:() => false, warn() {}, isPrivate:() => false, load:async () => {}, save:async () => {},
    isLocalAgentRoute:route => route.startsWith('local-'),
  }
  let entered = 0
  class Direct extends LlmAdapter {
    async *stream(options) {
      entered++
      const text = automatic
        ? await followProof(home, options.messages.flatMap(item=>item.content.map(p=>p.text ?? '')).join('\n'),args=>tool.execute(args,{agent}))
        : await exercise(home, JSON.stringify(options.messages))
      yield { type:'block-start', index:0, blockType:'text' }
      yield { type:'text-delta', index:0, text }
      yield { type:'block-end', index:0, block:{ type:'text', text } }
      yield { type:'finish', reason:{ kind:'stop' } }
    }
  }
  const records = new Map()
  adapter = provider === 'direct-api' ? new Direct() : new LocalAgentAdapter({
    rt, customAgents:() => agents,
    findExecutable:path => path,
    spawnEngine(kind, route, spec) {
      if (kind !== 'codex') entered++
      assert.ok(['acp','codex'].includes(kind))
      const Engine = agy ? AntigravityEngine : kind === 'acp' ? AcpEngine : CodexEngine
      // Cursor / OpenCode 的外置钩子不属于试件。保留宿主路由，使用隔离的标准 ACP 对端。
      const endpoint = !missing && ['local-cursor-cli','local-opencode'].includes(route) ? 'local-acp-fixture' : route
      if (managed) assert.equal(managed === 'zcode' ? spec.nativeZcode : spec.nativeMiniMax, true)
      const args = managed ? spec.args : [fixture(kind),'--board-proof',home]
      if (agy) args.push('--agy-modes')
      if (automatic && !managed) args.push('--board-follow')
      if (kind === 'codex' && !automatic) args.push('--record',join(home,'codex-calls'))
      return new Engine(endpoint, { ...spec, commands:[process.execPath], command:process.execPath, args },
        { antigravityPreflight:{ configPath, knownRoots:[home], script:'', python:'' },
          findExecutable:path => { assert.equal(path,process.execPath); return path } })
    },
    cursorOwnerFor:() => 'owner', cursorPresetFor:() => 'workspace-write',
    record:id => records.get(id), saveRecord:(id, record) => records.set(id, record),
    presetFor:() => 'workspace-write', cwdFor:async () => home, probeCwd:() => home,
    toolsFor:options => (options.tools ?? []).filter(tool => tool.name === 'task_board'),
  })
  ctx.llm.registerAdapter([provider], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await ctx.agentLoop.create(SessionId('chat'), { provider, model:'default' })
  rt.resolveAgent = async id => { assert.equal(id, agent.id); return agent }
  installDSBotGate(rt, { createSystemMessage, isAgentLoopRequest, configPath })
  install(rt)
  let fail = true
  const calls = []
  const tool = rt.teamTools.find(tool => tool.name === 'task_board')
  const execute = tool.execute
  tool.execute = async (args, exec) => {
    assert.equal(exec.agent, agent)
    calls.push(args.action)
    if (fail && args.action === 'register') throw new Error('Fixture disk full')
    return execute(args, exec)
  }
  ctx.tools.register(tool)
  if (automatic) {
    fail=false
    const {store}=rt.board
    const owner={botId:'owner'}
    const inputId='previous-order'
    const {id}=await store.offer({source:'user',sessionId:agent.id,botId:'owner',inputId,
      title:'Private order stays within this audience',steps:['Already delivered','Next step']})
    await store.act(owner,{action:'register',id})
    const original={id,inputId,sessionId:agent.id,runId:'original-turn',turn:11,checkedAt:Date.now(),messageId:'source'}
    await store.admit(owner,original)
    await store.act(owner,{action:'step',id,index:0,outcome:'Previous step verified'})
    await store.closeout(owner,[original])
    rt.ownsBoardStorage=()=>true
    rt.boardQueueClear=()=>true
    rt.live=new Map()
    const before=agent.session.snapshotEvents().filter(e=>e.type==='turn/end').length
    await Promise.all([rt.board.pollDrive(),rt.board.pollDrive()])
    const until=Date.now()+11500
    while(agent.session.snapshotEvents().filter(e=>e.type==='turn/end').length===before && Date.now()<until) await delay(20)
    await rt.board.settled(true)
    const log=agent.session.snapshotEvents()
    const reason=log.findLast(e=>e.type==='turn/end')?.data.reason
    assert.equal(reason?.kind,'completed',JSON.stringify({provider,reason,calls}))
    assert.equal(log.filter(e=>e.type==='user/message' && e.data.source?.role==='board').length,1)
    assert.deepEqual(calls,['get','get','step'])
    assert.equal(requests,1)
    assert.deepEqual(jobs,[id])
    assert.equal(await readFile(join(home,'command-result'),'utf8'),id)
    const cards=await store.list({user:true})
    assert.equal(cards.length,1)
    assert.equal(cards[0].runs.length,1)
    assert.equal(cards[0].steps[0].outcome,'Previous step verified')
    assert.equal(cards[0].steps[1].outcome,'Second step verified')
    return
  }
  const clarification = await send(ctx,agent,'看看这个报错','ambiguous')
  assert.equal(clarification.reason?.kind,'completed', JSON.stringify(clarification))
  assert.match(clarification.text,/您希望|你希望/)
  assert.deepEqual(await rt.board.store.list({user:true}), [])
  assert.equal(entered,0)
  assert.equal(requests,0)
  assert.deepEqual(calls,[])
  const rejected = await send(ctx, agent)
  assert.equal(rejected.reason?.kind, 'error', JSON.stringify(rejected))
  assert.match(rejected.reason.error.message, /待登记/)
  assert.deepEqual(calls, ['get','register'])
  assert.equal(entered, 0)
  if (provider === 'local-codex-cli') {
    // DSH prepareCall 在 stream 之前只读模型窗口；检查真实协议上的请求类型和业务输入。
    const calls = await readFile(join(home, 'codex-calls'), 'utf8')
    assert.doesNotMatch(calls, /DSBOT-BOARD-PROBE|thread\/|turn\//)
    assert.ok(calls.trim().split('\n').every(row => ['initialize','initialized','config/read'].includes(JSON.parse(row).method)), calls)
  }
  assert.equal(existsSync(join(home,'entered')), false)
  assert.equal(existsSync(join(home,'command-result')), false)
  assert.equal(requests, 0)
  assert.deepEqual(jobs, [])
  const list = () => rt.board.store.list({ user:true })
  const [pending] = await list()
  assert.equal(pending.status,'pending')

  fail = false
  const accepted = await send(ctx, agent)
  if (missing) {
    assert.equal(accepted.reason?.kind,'error')
    assert.match(accepted.reason.error.message, /workspace preparation was not confirmed|hooks\/list|Cursor permission|harnesses\.json|opencode-project-scope|safety compatibility|verify this exact host project owner/i)
    assert.equal((await list())[0].runs.length,1)
    await rt.board.settled()
    assert.equal((await list())[0].status,'blocked')
    assert.equal(existsSync(join(home,'entered')), false)
    assert.equal(existsSync(join(home,'command-result')), false)
    assert.equal(requests, 0)
    assert.deepEqual(jobs, [])
    return
  }
  assert.equal(accepted.reason?.kind, 'completed', JSON.stringify(accepted))
  assert.ok(accepted.text.includes('PROOF_OK ' + pending.id), accepted.text)
  assert.equal(await readFile(join(home, 'command-result'),'utf8'), pending.id)
  assert.equal(requests, 1)
  if (provider === 'local-codex-cli') {
    const traces = (await readFile(join(home,'codex-calls'),'utf8')).trim().split('\n')
    assert.equal(traces.filter(line => /turn\/start.*DSBOT-BOARD-PROBE/.test(line)).length, 1)
  }
  assert.deepEqual(jobs,[pending.id])
  await rt.board.settled()
  const extraRead = ['direct-api','local-codex-cli'].includes(provider) ? [] : ['list']
  assert.deepEqual(calls, ['get','register','get','register',...extraRead,'closeout'])
  const cards = await list()
  assert.equal(cards.length, 1)
  assert.equal(cards[0].reportDue,'progress')
  assert.equal(cards[0].runs[0].closeout.result,'progress')
  assert.deepEqual(cards[0].deliveries,[])
  assert.equal(cards[0].runs.length, 1)
  assert.deepEqual(calls.filter(action => action === 'register'), ['register','register'])
  const replay = await send(ctx, agent)
  assert.equal(replay.reason?.kind, 'error', JSON.stringify(replay))
  assert.equal(requests, 1)
  assert.equal((await list())[0].runs.length, 1)
  if (managed === 'minimaxCode') {
    await adapter.dispose()
    adapter = undefined
    assert.equal(await readFile(released,'utf8'),agent.id)
  }
}
