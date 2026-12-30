import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { matchesConclusion, verifiedHeadings } from '../src/host/board-evidence.js'
import { install } from '../src/host/board-runtime.js'
import { fakeContext } from './fake-ctx.js'

const summary = '模型：lab/m_7-v2.1 未通过。文件：C:\\audit\\a_b.txt，计数 11。'
const formatted = '- **模型**： `lab/m_7-v2.1` 未通过。\r\n- **文件**：`C:\\audit\\a_b.txt`，计数  11。'
const key = 'X-BUILD456-7\\ABC-X.2-RC'
const escaped = key.replace('\\','\\\\')
const mixed = '核验结果（测试）：' + escaped + ' 完成，模型 lab/m7，目录 C:\\out，编号 id_1。'
const first = '核验结果（测试）：`' + key + '` 完成，模型 `lab/m7`，目录 `C:\\out`，编号 `id_1`。'
const supplement = first + '\n\n补充：详见报告。'

test('reply layout: an escaped key in prose can match literal inline code only in a complete opening paragraph', () => {
  assert.equal(matchesConclusion({ summary:mixed }, supplement), true)
  for (const text of [
    '转述\n\n' + supplement, first + '已过期。', first.replace('id_1','id_2'), first.replace('完成','未完成'),
    first.replace(key, key.replace('\\','/')), first.replace(key, key.replace('\\','')),
    first.replace('`' + key + '`', key), first.replace('C:\\out','C:\\\\out'),
  ]) assert.equal(matchesConclusion({ summary:mixed }, text), false, text)
  for (const [original, reply] of [
    ['`' + escaped + '`', '`' + key + '`'],
    ['C:\\\\models\\\\v1', '`C:\\models\\v1`'],
    ['\\\\server\\share', '`\\server\\share`'],
    ['dir-x\\\\file-v2.txt', '`dir-x\\file-v2.txt`'],
    ['lab\\\\id', '`lab\\id`'],
    ['模型\\\\a_b', '`模型\\a_b`'],
  ]) assert.equal(matchesConclusion({ summary:original }, reply), false, reply)
})

test('reply layout: only complete matching content survives inline code, bold labels and unordered lists', () => {
  for (const [original, reply] of [
    [summary, formatted],
    ['复核 lab/m_7-v2.1 完成', '复核`lab/m_7-v2.1`完成'],
    ['核查 `lab/m_7-v2.1` 已完成', '核查 lab/m_7-v2.1 已完成'],
    ['正文核查\n路径 /opt/a/b.py 不存在', '**正文核查**\n路径 `/opt/a/b.py` 不存在'],
    ['复核完成。结果未通过。', '* 复核完成。\n* 结果未通过。'],
    ['Result: model-7 failed 5 tests.', '**Result:** `model-7` failed\n5 tests.'],
    ['Validated lab/m7.', 'Validated   `lab/m7`.'],
    ['核查结果\n路径 lab/m7 可用。', '**核查结果**\n路径  `lab/m7` 可用。'],
    ['完成 2 项复核\n结论为未通过，计数 11', '**完成 2 项复核**\n结论为未通过，计数 11\n证据另附'],
    ['编号 92 复核成功。', '编号 92 复核成功。\n证据另附'],
    ['通过', '通过'],
  ]) assert.equal(matchesConclusion({ summary:original }, reply), true, reply)
})

test('reply layout: changes to evidence, paths, negation, numbers or markup are never a match', () => {
  for (const reply of [
    formatted.replace('m_7', 'm_8'), formatted.replace('m_7', 'm7'), formatted.replace('m_7', 'm\\_7'),
    formatted.replace('v2.1', 'v21'), formatted.replace('m_7', 'M_7'), formatted.replace('m_7', 'm_ 7'),
    formatted.replace('a_b', 'a-b'), formatted.replace('\\audit', '\\\\audit'), formatted.replace('\\audit', '/audit'),
    formatted.replace('未通过', '通过'), formatted.replace('未通过', '未未通过'), formatted.replace('11', '119'),
    formatted.replace('11', '-11'), formatted.replace('11', '1 1'), formatted.replace('。', '，'),
    formatted.replace('`lab', '\\`lab'), formatted.replace('`lab', '``lab'), formatted.replace('`lab', 'lab'),
    formatted.replace('**模型**', '*模型**'), '引用\n' + formatted, '> ' + formatted, formatted + '已撤回',
    '收到。', '完全无关的最终消息。', ' ', undefined,
  ]) assert.equal(matchesConclusion({ summary }, reply), false, reply)
  for (const [original, reply] of [
    ['完成 2 项复核\n结论为未通过，计数 11', '**完成 2 项复核**\n结论为**未通过**，计数 11'],
    ['完成 2 项复核\n结论为未通过，计数 11', '**完成** 2 项复核\n结论为未通过，计数 11'],
    ['版本为 lab/m7.1', '版本为 `lab/m7`.1'],
    ['实际完成项目计数 11', '实际完成项目计数 119'],
    ['完成了所有测试项目', '未完成了所有测试项目'],
    ['核对通过编号 A-7', '> 核对通过编号 A-7'],
    ['核对通过编号 A-7', '核对通过编号 A-79'],
    ['核对通过编号 A-7', '核对通过编号 A-7。已作废'],
    ['复核结果为 3', '复核结果为\n- 3'],
    ['复核结果为 3', '- 复核结果为\n- `3`'],
    ['确认算式 x2y', '确认算式 x**2**y'],
    ['已复核 1234', '已复核 12`3`4'],
    ['检查 C:\\a b\\p.txt 完成', '检查 `C:\\a  b\\p.txt` 完成'],
    ['检查 C:\\资料1\\p.txt 完成', '检查 `C:\\资料 1\\p.txt` 完成'],
    ['检查 C:\\资料1\\p.txt 完成', '检查 C:\\资料 1\\p.txt 完成'],
    ['命令 tool -m ok', '命令 `tool  -m ok`'],
    ['检查结果为否', '```\n检查结果为否\n```'],
    ['11', '11\n说明'],
  ]) assert.equal(matchesConclusion({ summary:original }, reply), false, reply)
})

function quotedResult(id) {
  return '**FAIL** 已完成对照，板 `' + id + '` 已 submit（2/2 步勾毕，awaitingConclusion）。' +
    '\n\n以下为提交给任务板的 summary 原文：\n\n> ' + summary + '\n\n## 复核记录\n保持原判。'
}

test('reply layout: a single labelled peer submission pins both the exact task and the whole literal result', () => {
  const id = 'T-abcdef123456', text = quotedResult(id)
  const proof = { summary, evidence:['file:report.md','message:next'] }
  assert.equal(matchesConclusion(proof,text,id), true)
  assert.equal(matchesConclusion(proof,text.replaceAll('\n','\r\n'),id), true)
  assert.equal(matchesConclusion(proof,text), false)
  assert.equal(matchesConclusion(proof,text,'T-abcdef000000'), false)
  assert.equal(matchesConclusion({ ...proof, complete:true },text,id), false)
  assert.equal(matchesConclusion({ ...proof, evidence:['file:report.md'] },text,id), false)
  for (const other of [
    '转述如下\n\n' + text, '> ' + text, '请勿提交，以下是示例。' + text,
    text.replace(id, id + '1'), text.replace('已 submit', '未 submit'),
    text.replace('2/2', '1/2'), text.replace('2/2', '0/0'),
    text.replace('awaitingConclusion', 'cancelled'),
    text.replace('summary 原文','上一次的摘要'),
    text.replace('未通过', '通过'), text.replace('11', '12'), text.replace('a_b.txt', 'a-b.txt'),
    text.replace('> ', ''), text.replace(summary, summary + '（已撤回）'), text.replace(summary,summary + '\n补充'),
    text + '\n\n> 另一个结论', text + '\n\n---\n\n下一单', text + '\n\n' + summary,
    text + '\n\n板 `T-000000000000` 已提交', text + '\n\n' + text,
    text + 'x'.repeat(65537),
  ]) assert.equal(matchesConclusion(proof,other,id), false, other.slice(0,160))
})

test('reply layout: a prior formatted answer requires the original request, arguments, proof and final in order', () => {
  const id = 'T-abcdef123456', turn = 7
  const proposal = { at:30, summary, evidence:['file:result.md','message:next'] }
  const row = { id, turn, source:'bot', issuerId:'lead', inputId:'order', messageId:'input', proposal }
  const event = (type, time, data) => ({ type, time, data:{ turn, ...data } })
  const history = () => [
    event('turn/start', 10, {}),
    event('user/message', 15, { id:'input', source:{ kind:'bot', role:'request', form:'relay', exchangeId:'order', senderSessionId:'lead' } }),
    event('tool/call', 20, { name:'task_board', callId:'c', arguments:{ action:'submit', id, summary, evidence:[...proposal.evidence] } }),
    event('tool/result', 31, { message:{ role:'tool', toolCallId:'c',
      content:[{ type:'text', text:JSON.stringify({ id, status:'doing', awaitingConclusion:true }) }] } }),
    event('assistant/message', 35, { message:{ role:'assistant', id:'answer', content:[{type:'text', text:formatted}] } }),
    event('turn/end', 40, { reason:{ kind:'completed' } }),
  ]
  const prove = events => verifiedHeadings(events, [row])
  assert.deepEqual(prove(history()), [{ ...row, messageId:'answer' }])
  const labelled = history()
  labelled[4].data.message.content[0].text = quotedResult(id)
  assert.deepEqual(prove(labelled), [{ ...row, messageId:'answer' }])
  for (const change of [
    h => { h[1].data.source.senderSessionId = 'other' },
    h => { h[1].data.source.exchangeId = 'other' },
    h => { h[1].data.source.abandoned = true },
    h => { h[2].data.arguments.summary += ' 已更改' },
    h => { h[2].data.arguments.evidence[0] = 'file:other.md' },
    h => { h[3].data.message.isError = true },
    h => { h[4].data.message.content[0].text = quotedResult('T-abcdef123455') },
    h => { h[5].data.reason.kind = 'aborted' },
  ]) {
    const current = structuredClone(labelled)
    change(current)
    assert.deepEqual(prove(current), [], String(change))
  }
  assert.deepEqual(verifiedHeadings(labelled, [{ ...row, source:'user', issuerId:undefined }]), [])
  for (const body of [
    ']<]minimax[>[<invoke name="probe">]<]minimax[>[<code>PRIVATE_FIXTURE]<]minimax[>[</code>]<]minimax[>[</invoke>',
    '<tool_call><function=probe><parameter=source>PRIVATE_FIXTURE</parameter></function></tool_call>',
  ]) {
    const mixedOutput = history()
    const value = summary + '\n\n' + body
    mixedOutput[4].data.message.content[0].text = value
    assert.equal(matchesConclusion(proposal,value),false)
    assert.deepEqual(prove(mixedOutput),[])
  }
  const previous = history(), mixedRow = { ...row, proposal:{ ...proposal, summary:mixed } }
  previous[2].data.arguments.summary = mixed
  previous[4].data.message.content[0].text = supplement
  assert.deepEqual(verifiedHeadings(previous, [mixedRow]), [{ ...mixedRow, messageId:'answer' }])
  for (const separator of ['---', ' --- ', '***', '___']) {
    const multiple = history()
    multiple[4].data.message.content[0].text += '\n\n' + separator + '\n\n另一项任务的回报。'
    assert.deepEqual(prove(multiple), [])
  }
  assert.deepEqual(verifiedHeadings(history(), [row, { ...row, id:'T-000000000000' }]), [])
  for (const change of [
    h => { h[1].data.source.senderSessionId = 'other' },
    h => { h[1].data.source.exchangeId = 'other' },
    h => { h[1].time = 25 },
    h => { h[2].time = 14 },
    h => { h.splice(2, 0, h[2], event('tool/result', 21, { message:{ role:'tool', toolCallId:'c', isError:true } })) },
    h => { h[2].data.arguments.summary = formatted },
    h => { h[2].data.arguments.evidence.reverse() },
    h => { h[2].data.arguments.evidence[0] = 'file:other.md' },
    h => { h[3].data.message.toolCallId = 'other' },
    h => { h[3].data.message.source = { kind:'tool', callId:'other' } },
    h => { h[3].data.callId = 'c'; h[3].data.message.toolCallId = 'other' },
    h => { h[3].data.message.content[0].text = JSON.stringify({ id, status:'done', awaitingConclusion:true }) },
    h => { h[3].data.message.isError = true },
    h => { h[3].time = 29 },
    h => { h[4].time = 30 },
    h => { h[4].time = 41 },
    h => { h[4].data.turn++ },
    h => { h[4].data.message.content[0].text = formatted.replace('未通过','通过') },
    h => { h[4].data.message.content.push({ type:'tool-call' }) },
    h => { h[4].data.interrupted = true },
    h => { h.splice(4, 0, h[4]) },
    h => { h[5].data.reason.kind = 'aborted' },
  ]) {
    const events = history()
    change(events)
    assert.deepEqual(prove(events), [], String(change))
  }
})

test('reply layout: a completed turn records the original summary and actual reply once, without a delivery reminder', async t => {
  const home = await mkdtemp(join(tmpdir(), 'board-reply-'))
  t.after(() => rm(home, { recursive:true, force:true }))
  const agents = new Map(), ctx = fakeContext({ services:{ agents } })
  const agent = { id:'s', session:{ id:'s' }, ctx:{ tools:{ get:(name, scope) => scope === agent && ctx.registeredTools.get(name) } } }
  agents.set(agent.id, agent)
  const bots = { owner:{ id:'owner', name:'Owner' } }
  const rt = {
    home, ctx, state:{ bots, rooms:{} }, live:new Map(), teamTools:[], groupOwners:new Map(),
    selfOf:id => id === agent.id ? 'owner' : undefined, botOf:id => bots[id], chatOf:() => agent.id,
    isBotSession:id => id === agent.id, activeRoomOf:() => undefined, roomOf:() => undefined,
    readOnly:() => undefined, isPrivate:() => false, load:async () => {},
  }
  install(rt)
  for (const tool of rt.teamTools) ctx.tools.register(tool)
  const emit = (type, data) => {
    for (const listen of ctx.listeners.get('session/event') ?? []) listen(agent.session, { type, data, time:Date.now() })
  }
  const begin = (turn, text) => {
    const input = { role:'user', id:'m' + turn, content:[{ type:'text', text }], source:{ kind:'user', rpcId:'in' + turn } }
    emit('turn/start', { turn })
    emit('user/message', input)
    return rt.board.beforeModel(agent, { sessionId:agent.id, provider:'direct-api', messages:[input] })
  }
  const end = async turn => {
    emit('turn/end', { turn, reason:{ kind:'completed' } })
    await rt.board.settled()
  }
  await begin(1, '调查并给出结论')
  const [{ id }] = await rt.board.store.list({ user:true })
  const read = () => rt.board.store.get({ user:true }, id)
  const response = await ctx.registeredTools.get('task_board').execute({ action:'submit', id, summary, evidence:['message:next'] }, { agent })
  assert.equal(JSON.parse(response).awaitingConclusion, true)
  emit('assistant/message', { turn:1, message:{ role:'assistant', id:'final', content:[{ type:'text', text:formatted }] } })
  assert.equal((await read()).status, 'doing')
  await end(1)
  const card = await read()
  assert.equal(card.status, 'review')
  assert.equal(card.reportDue, undefined)
  assert.equal(card.deliveries[0].summary, summary)
  assert.deepEqual(card.deliveries[0].evidence, ['message:final'])
  const notice = await begin(2, '你好')
  assert.ok(!notice?.includes(id))
  await end(2)
  assert.equal((await read()).deliveries.length, 1)
})
