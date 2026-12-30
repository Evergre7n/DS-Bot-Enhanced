import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decide, approval, roomAssignments, canEnforce, continuationSource } from '../src/host/board-intake.js'

test('short resume: a new goal, an explicit card or discussion does not trigger an unqualified resume',()=>{
  const yes=['请继续','接着做','请继续。','继续上次的工作','继续刚才中断的任务','please continue!']
  for(const value of yes) assert.equal(decide(value).continuation,true,value)
  for(const value of ['继续吗？','请继续打包并交付安装程序','先不要继续','请继续上一轮的任务，但先别执行',
    '继续 T-111111111111','> 继续','“请继续”','继续，改一下目标','继续做第二项','继续处理这份报告']) {
    assert.equal(decide(value).continuation,undefined,value)
  }
  for(const source of [{kind:'schedule'},{kind:'bot',role:'reply'},{kind:'bot',role:'request'},{kind:'user',assignment:true}]) {
    assert.equal(decide('请继续',source).continuation,undefined)
  }
})

test('queue reminder: require a unique matching request with a single unchanged scope', () => {
  const row={role:'request',id:'order1',text:'【B→A｜执行 **`SIGN JOB-42 AAA`** 更新 `9→10` 重启 `5000` 回执 `CLOSED`｜req=publish-42】'}
  const text='【B→A｜请优先完成队列中的 `SIGN JOB-42`（`9→10`，`req=publish-42`）】'
  const note='\n提醒：重启 `5000` 前核对当前进程。完成后回执 `CLOSED`。'
  const find=(s,rows=[row])=>continuationSource(s,()=>rows)
  const detailed=text.replace('请优先','`JOB-47` 已因 `B` Wing A `1×P1` 退回 `C` 修 `r3`；请优先')+
    note.replace('核对当前进程','动态查当前监听 PID（`11:11:11` 起为 **`PID 345`**，非旧 `123`），仅停该进程后用 `worker -I` 无头重启（同步加载 `bundle 30`）')
  for(const s of [text,text+note,detailed]){
    assert.equal(find(s).id,row.id)
    assert.equal(find(s).queuedReminder,true)
    assert.equal(find(s,[]),undefined)
    assert.equal(find(s,[row,{...row,id:'extra'}]),undefined)
    for(const patch of [{role:'reply'},{files:['file']},{id:''},{text:row.text.replace('B→A','C→A')},
      {text:row.text.replace('更新','执行 **`SIGN JOB-44`**')},{text:row.text.replace('更新','更新 `8→9`')}])
      assert.equal(find(s,[{...row,...patch}]),undefined)
  }
  for(const changed of [note.replace('5000','5099'),note.replace('CLOSED','OTHER'),note.replace('前核对','前另请核对'),
    note.replace('当前进程','当前进程并部署新服务'),note+'\n再出一份新报告',note+'  ',note.replace('前核对','前先签发')])
    assert.equal(find(text+changed),undefined,changed)
  for (const prefix of ['另请提交其他交付；','已退回并部署新服务；','引用示例；']) {
    assert.equal(find(text.replace('请优先',prefix+'请优先')),undefined)
  }
})

test('recognize a deliverable, treat a sequence as steps, leave questions, reports and routine work alone', () => {
  for (const text of ['修复这个报错', '请核查日志，给出是否重启的结论', '帮我做一份对账单', '请在明天之前提交清单', 'Investigate the leak and report the cause', 'Please fix the build']) {
    assert.equal(decide(text).kind, 'assign', text)
  }
  const release = decide('查原因、修复、打包、重启、验收')
  assert.deepEqual(release.steps, ['查原因','修复','打包','重启','验收'])
  for (const text of ['你好', '怎么修复这个报错？', '为什么会重启？', '现在进度怎么样', '收到，完成了', '不用修复，解释一下即可', '只是问一下如何部署', 'What is this?', '好的', '能不能解释一下这个问题？']) {
    assert.equal(decide(text).kind, 'chat', text)
  }
  assert.equal(decide('看看这个报错').kind, 'clarify')
  assert.equal(decide('帮我处理一下').kind, 'clarify')
  assert.equal(decide('补充要求，还要验证升级包').kind, 'append')
  assert.equal(decide('修复并重启', { kind: 'schedule' }).kind, 'chat')
  assert.equal(decide('修复并重启', { kind: 'bot', role: 'reply' }).kind, 'chat')
  assert.equal(decide('结论见附件', { kind: 'bot', role: 'request', assignment: true }).kind, 'assign')
})

test('strictly bind approvals to the latest actual delivery', () => {
  const id = 'T-123456abcdef'
  const row = { id, status: 'review', deliveries: [{ id: 'd1', evidence: ['message:old'] }, { id: 'd2', messageId: 'reply2', evidence: ['message:new'] }] }
  assert.equal(approval([row], '可以了'), undefined)
  assert.equal(approval([row], '通过', 'old'), undefined)
  assert.equal(approval([row], '通过', 'reply2')?.deliveryId, 'd2')
  assert.equal(approval([row], id + ' 验收通过')?.id, id)
  assert.equal(approval([row], '同意通过 ' + id)?.id, id)
  assert.equal(approval([row], '通' + id + '过'), undefined)
  assert.equal(approval([row], '同意 ' + id + ' 通过')?.id, id)
  assert.equal(approval([row], '验收 ' + id + ' 了'), undefined)
  assert.equal(approval([row], id + '，可以了。')?.id, id)
  assert.equal(approval([row], id + ' 通过 ' + id), undefined)
  assert.equal(approval([row], '“' + id + ' 通过” 是他写的'), undefined)
  assert.equal(approval([row], '如果通过 ' + id + ' 呢？'), undefined)
  assert.equal(approval([row], id + ' 不通过'), undefined)
  assert.equal(approval([row], '可以了', 'reply2')?.id, id)
  assert.equal(approval([row], '通过', 'new')?.id, id)
})

test('a group uses verified mentions and explicit responsibility, never the history replay or other readers', () => {
  const a = { id: 'a', name: 'Ray' }
  const b = { id: 'b', name: 'Bo' }
  const both = [a,b]
  assert.deepEqual(roomAssignments('请修复错误', []), [])
  assert.deepEqual(roomAssignments('@Ray 你怎么看？', [a]), [])
  assert.equal(roomAssignments('@Ray 请修复错误', [a])[0].botId, 'a')
  const ambiguous = roomAssignments('@Ray @Bo 请修复这个报错', both)
  assert.ok(ambiguous.length && ambiguous.every(row => row.kind === 'clarify'))
  const lead = roomAssignments('@Ray 牵头修复登录，@Bo 协助复核', both)
  assert.deepEqual(lead.map(x => [x.botId, x.parentBotId]), [['a',undefined],['b','a']])
  const split = roomAssignments('@Ray 修复登录；@Bo 编写指南', both)
  assert.equal(split.length, 2)
  assert.ok(split.every(row => row.kind === 'assign' && !row.parentBotId))
  assert.equal(split[1].title, '编写指南')
})

test('verified routes are enumerated, unknown local engines cannot run explicit work', () => {
  for (const name of ['model-api','local-codex-cli','local-antigravity','local-acp-agent-zcode1','local-acp-agent-minimax1','local-cursor-cli','local-opencode','local-acp-agent-dsh1']) {
    assert.equal(canEnforce(name), true, name)
  }
  for (const name of ['',null,'local-unverified','local-acp-random','local-acp-agent-new']) assert.equal(canEnforce(name), false)
})

test('natural assignments survive preambles without converting receipt, advice, quotation or routine updates', () => {
  for (const text of ['这条消息似乎没有发给甲。彻查并修复，稍后再重启。','看起来有回归。\n请排查性能并提供复测数据。',
    '我希望给客户端增加一个列表', '请优化长会话的切换速度', '大量交互卡死，请在本周内解决。', '有个工单，处理完给我明确结论。',
    '收到，请再修复导出问题', 'Please optimize the client', 'Could you investigate and deliver a report?']) {
    assert.equal(decide(text).kind, 'assign', text)
  }
  for (const text of ['修复已完成，详情见附件。', '请问应该怎么修复？', '请不要重启，只说明原因', '部署状态如何？', '修复完成了吗？',
    '收到，已完成你要求的修复。', '报告：提供的文件已收到', '发布成功', '已提交结论，等待验收。', '结论：需要你修复这一点。',
    '例行巡检，检查无异常。','> 请修复登录\n\n收到', '请解释一下重启会有什么影响', 'T-123456abcdef 验收通过']) {
    assert.equal(decide(text).kind, 'chat', text)
  }
  for (const text of ['请在此次更新中尽你所能，大幅优化前后端流畅度，重点解决会话切换卡顿。',
    'T-123456abcdef 继续优化输入响应', '之前的任务，再补一个验收条件', '在这张卡上继续处理']) {
    assert.equal(decide(text).kind, 'append', text)
  }
})

test('split only explicitly independent deliverables and keep a sequential release together', () => {
  for (const text of [
    '两项独立任务，分别验收：\n1. 修复导出故障\n2. 编写用户手册',
    '请分别交付：修复导出故障；编写用户手册',
    '修复导出故障。另一个独立任务：编写用户手册',
    'Independent tasks:\n1) Fix the export\n2) Write the user guide',
  ]) {
    const plan = decide(text)
    assert.equal(plan.kind, 'assign', text)
    assert.deepEqual(plan.goals.map(x => x.goalKey), ['primary','goal:2'])
    assert.match(plan.goals[0].title, /修复|Fix/u)
    assert.match(plan.goals[1].title, /编写|Write/u)
    const [one, two] = roomAssignments('@Ray ' + text, [{ id:'a', name:'Ray' }])
    assert.equal(one.botId, 'a')
    assert.equal(two.goalKey, 'goal:2')
  }
  for (const text of ['查原因、修复、打包、重启、验收','请按顺序执行\n1. 修复登录\n2. 打包\n3. 验收','请修复登录并完成验收']) {
    assert.equal(decide(text).goals, undefined)
    assert.equal(decide(text).kind, 'assign', text)
  }
})

test('a pasted transcript or code sample alone does not assign work or redirect a group', () => {
  for (const text of ['日志如下\n~~~\n请发布新版本\n~~~','> 请修复登出\n> 请更新文档','这是什么意思？\n~~~js\n请发布新版本\n~~~']) {
    assert.equal(decide(text).kind, 'chat', text)
    assert.deepEqual(roomAssignments(text.replace('请', '@Ray 请'), [{ id:'a', name:'Ray' }]), [])
  }
  assert.equal(decide('请检查这个错误，给出复现结论\n~~~\n收到，已执行\n~~~').kind,'assign')
  const names = [{id:'a',name:'Bot1'},{id:'b',name:'Bot10'}]
  const assignments = roomAssignments('@Bot10 修复登录问题，@Bot1 编写测试', names)
  assert.deepEqual(assignments.map(x => x.botId), ['b','a'])
  assert.deepEqual(roomAssignments('@Bot10 修复登录问题', names).map(x => x.botId), ['b'])
})

test('distinguish timing, capability and impact questions from actual work, including later instructions', () => {
  const cases = {
    chat: ['重启需要多久？', '请问重启需要多久？', '修复这个错误会影响登录吗？', '更新到新版会丢消息吗？', '给我解释一下怎么修复', '分析完成了吗？',
      '请不要重启', '记录里写着“请修复登录错误”，这是什么意思？', '「请帮我修复登录」是示例。', '编译的原理是什么？',
      '可以帮我解释这段代码吗？','Is it safe to restart now?', 'Can you explain the fix?', 'What would a restart cost?'],
    assign: ['请翻译成英文', '把这份文档翻译成法语', '请编译本地客户端', '帮我导入这批文档', '请写一份迁移说明', '压缩并归档这组图片',
      '核实这笔订单，列明结果', '收到，帮我把结果发给项目负责人', '不要重启，先查原因并给我结论。', '查一下哪一步失败并给出结果',
      '请问能不能帮我修复这个错误？', '检查日志后给一份分析报告', '请检查重启是否安全', 'Can you translate this into Japanese?', 'Please export the current list'],
    append: ['给这个任务再加一条验收标准', 'T-123456abcdef，请在原任务上补充截图', '继续上次的任务，补测登录流程'],
  }
  const wrong = []
  for (const [kind, list] of Object.entries(cases)) for (const text of list) {
    const result = decide(text)
    if (result.kind !== kind) wrong.push({ text, kind, got:result.kind })
  }
  assert.deepEqual(wrong, [])
})

test('group roles with named deliverables survive punctuation without calling a status question an assignment', () => {
  const people = [{ id:'a', name:'甲' },{ id:'b', name:'乙' }]
  const plan = roomAssignments('@甲 负责数据表，@乙 负责封面图', people)
  assert.deepEqual(plan.map(x => [x.botId,x.kind]), [['a','assign'],['b','assign']])
  assert.deepEqual(roomAssignments('@甲 负责数据表吗？', people), [])
  const team = roomAssignments('完成验收报告，@甲 牵头，@乙 协助', people)
  assert.equal(team.length, 2)
  assert.equal(team[1].parentBotId, 'a')
  assert.match(team[0].title, /验收报告/u)
  assert.match(team[1].title, /验收报告/u)
  const uncertain = roomAssignments('@甲 牵头，@乙 配合', people)
  assert.ok(uncertain.length === 2 && uncertain.every(x => x.kind === 'clarify'))
})

test('constraints for the current job are additions and capability questions remain chat', () => {
  for (const text of [
    '测试时调用满足实验需求的最低档模型', '测试时只用本地服务，不要发外部消息',
    '每次更新后都要同步更新仓库与其中安装包', '每次发布都要附上校验值',
    '本次部署前先备份原配置', '打包时别忘了安装说明', '这次测试请用模拟接口',
    'For this release, also update the installer', 'When testing, only use a local model',
  ]) assert.equal(decide(text).kind, 'append', text)
  for (const text of [
    '测试时调用的是哪个模型？', '测试时需要多少内存？', '打包时遇到错误了吗？', '部署前要做什么？',
    '每次更新后都要重启吗？', '测试时怎么切换模型？', 'When testing, how much RAM is needed?',
  ]) assert.equal(decide(text).kind, 'chat', text)
  for (const text of ['测试时区转换', '测试时间格式', '测试时钟漂移', '打包当前版本', '编写测试时需要的数据脚本']) {
    assert.equal(decide(text).kind,'assign',text)
  }
})

test('recognize structured handoffs and numbered orders without treating the route as authority', () => {
  const peer = { kind:'bot', role:'request' }
  const wrong = []
  for (const text of [
    '【#32 终审（排队接当前工作，不打断前一任务） 甲→乙：组件 A】\n条件如下。',
    '【第一批第二轮复核（排队接 #7 后） 甲→乙：#8 组件 A】\n材料在附件。',
    '【审计续单（交叉检查） 甲→乙：启动 #28】\n仅对照原件。',
    '【甲→乙 正式执行令 DEP-12：启动 #18】\n范围见附件。',
    '【甲→乙 独立终审：包 A】\n期限明晚。',
    '【甲→乙：接手 #19 包 B】\n按已有条件。',
    '【甲→乙：接棒 #20】\n目标：对照两个版本。\n回报：附结论。',
    '【甲→乙：请优先快审补丁】\n说明附后。',
    '【甲→乙 第三轮复核（排队接 #5 后）】同事丙已完成第三版，材料见附件。',
    '【独立终审 甲→乙：#48】开发已完成第一轮。验收项见下。',
    '【甲→乙：接棒 #22】原负责人已完成第一阶段。',
    '【甲→乙 独立终审】前置任务已完成。',
    '【甲→乙 独立终审】`开发人员` 已完成初稿。',
    '【甲→乙 独立终审】“设计组”已完成 #13。',
    '【发布团队】请验证附件的版本号',
    '【任务 #12】核查缺少的图标',
    '[QA #8] Review the latest patch',
    '【回执】已收到。\n请修复另一处错误。',
  ]) {
    const result = decide(text, peer)
    if (result.kind !== 'assign') wrong.push([text,result.kind])
  }
  assert.deepEqual(wrong, [])
})

test('a receipt, instruction excerpt, routine check or pending approval is not a new numbered assignment', () => {
  const peer = { kind:'bot', role:'request', independentRequest:true }
  const wrong = []
  for (const text of [
    '【#31 复核】为什么没有执行？',
    '【甲→乙 独立终审】现在进度如何？',
    '【甲→乙 正式执行令】这个命令是谁发的？',
    '【甲→乙 #31 终审】回执，审核通过。',
    '【甲→乙 #31 终审】已按要求执行，检查无异常。',
    '【#31 复核】请问更新后会丢失记录吗？',
    '【#31 复核】补充说明，任务已完成。',
    '【#31 复核】续单样例，供讨论。',
    '【甲→乙 #31 终审】仅同步旧版结果，不需要你执行。',
    '【甲→乙 #9 审计进度】新版本已有改动。',
    '【甲→乙 #9 复核】\n~~~\n请发布新版本\n~~~\n只想问一下这句话的意思。',
    '【部署检查 #8】更新已完成。',
    '【发送通知】执行成功，检查通过。',
    '【甲→乙 #9 复核】已收到。',
    '【甲→乙】收到，谢谢。',
    '【甲→乙 回执】终审已通过，提交结果见上一条。',
    '【交付回执 #8】已按要求执行，检查通过。',
    '【审计续单 #27 已完成】审核通过，无需回复。',
    '【甲→乙 结案通知】复核已完成。归档成功。',
    '【甲→乙 同步】终审完成，等下一轮。',
    '【甲→乙 例行巡检】检查无异常。',
    '【甲→乙 独立终审结果】已完成。',
    '【甲→乙 正式执行令 #42 作废】不要执行。',
    '【甲→乙 请勿执行】核查任务已经撤回。',
    '【甲→乙】终审需要多久？',
    '【甲→乙：独立终审完成了吗？】',
    '【甲→乙：已通过独立终审】仅供参考。',
    '【#10 终审】仅转发备查，不用执行。',
    '【甲→乙：接手 #18 的回执】收到，已完成。',
    '【甲→乙：请解释一下什么是终审】',
    '【甲→乙：启动流程示例】仅供参考。',
    '【甲→乙：收到】\n> 【正式执行令 #12】请修复登录',
    '“【正式执行令 #12】请修复登录”是什么？',
  ]) {
    const result = decide(text,peer)
    if (result.kind !== 'chat') wrong.push([text,result.kind])
  }
  assert.deepEqual(wrong, [])
  for (const source of [{kind:'schedule'}, {kind:'bot',role:'reply'}, {...peer,workAlert:true}, {...peer,handoff:true}]) {
    assert.equal(decide('【正式执行令 #12】请修复登录',source).kind,'chat')
  }
})

test('audit: distinguish status from an actual deliverable in any line', () => {
  const peer = { kind:'bot', role:'request' }
  for (const raw of [
    '材料还在等审批，提交不了。我把另一份材料提交了。\n\n现在能怎样维护权益？',
    '当前状态，提交失败了。为什么会这样？',
    '提交不了，怎么处理', '转发箱里有一封通知', '更新日志在哪儿？',
    '【甲→乙｜A 轮独立终审结论（受丙委托，审单直报你）】\n【结论】通过。检查项见附件。',
    '【甲→乙｜批次 2 跨组独立终审结论（审单直报你）】\n【须补正】输出的试验计数来自旧报告。',
    '【甲→乙｜双份报告落产完成】\n1. 执行，已按说明完成。免回。',
    '测试 B 已完成：未通过，交付：文件见附件。整改建议见正文。',
    '【告警后另计｜影响增量】时间窗内三笔，合并清单未发现重复项。建议保持观察。',
    '【核查延期新增影响】监控另两笔是同类请求，合并记录零丢失。',
    '【增量说明，修正昨日孤立单笔】时间窗共两次，新增一例。建议关注。',
    '【甲→乙 协同提示｜无需回复】当前短时拥堵，烦请团队侧暂缓给甲派新单。恢复后我会同步。',
    '【维护窗预告｜无需回复】网关将进行维护，烦请团队侧短时错峰。恢复后我会同步。',
    '巡邮安全提醒，转发箱里有可疑通知。仅供内部风险识别，不对外操作。',
  ]) {
    assert.equal(decide(raw,peer).kind,'chat',raw)
    assert.equal(decide(raw).kind,'chat',raw)
    assert.equal(decide(raw,{...peer,assignment:true}).kind,'assign',raw)
  }
  for (const raw of [
    '上一笔是我本人操作\n把第二份提交页面填好，发我链接我来提交',
    '提交不了，请排查并给出修复方案。', '提交不了，修复这个问题。',
    '【甲→乙 独立终审】开发已完成。验收项见下。',
    '【独立终审结论】结果见上。请复核新的附件并提交结论。',
    '【甲→乙｜独立终审结论】请核查第二版并回传报告。',
    '【结果回传】已收到旧结论。\n修复第一项缺陷并打包。',
    '【执行通知｜无需回复】请在窗口内执行切换，留存结果。',
    '【维护预告｜无需回复】窗口结束后，请验证可用性。',
    '【协同提示】请暂缓发布并提供评估结论。', '转发报告给团队',
    '【影响增量】调查告警原因并提交结论。', '【批次收尾】请把页码修正。',
    '【甲→乙｜告警】当前待核实，需你复核数据并给出结论。',
    '【甲→乙 正式执行令】团队已完成前序工作。按要求执行切换。',
  ]) assert.equal(decide(raw,peer).kind,'assign',raw)
})

// 通报中的统计事实和转述建议不能替代发给接收方的明确任务。
const notices = [
  '【重复项说明】有两条记录。配置和日志指向同一批次，建议请对应主管检查来源。',
  '【批次归属】有三条记录，配置与时间戳均指向第二批。建议保留快照。',
  '【设备状态】设备已下线，复核时该设备无负载。建议与主管协调后续排期。',
  '【交付数量】两组共十条，排除样例后 8/10=80.0%。建议后续关注。',
  '【统计】总量三十。排除重复后 10 / 20 = 50%，建议谨慎解释。',
  '【异常情况】没有额外动作。建议请相关负责人核实失败原因。',
  '【排队情况】复核时该队列无任务。',
  '【汇总】排除样例后 8/10=80.0%。',
  '【设备状态】配置和日志均指向甲区，没有额外报错。',
  '[网络通报] 复核时该作业已停止，建议稍后查看。',
  '【夜间处理】准备就绪。检查时该队列无任务。',
  '【前报补证】核得一次恢复，输出 83 tokens，回执与记录吻合。',
  '【处理进展】本次实测两轮，输出 125 token。没有其他变更。',
]
for (const [i, raw] of notices.entries()) test('peer advisory: observed facts ' + i, () => {
  for (const role of ['request','room']) {
    const source = { kind:'bot', role }
    assert.equal(decide(raw,source).kind,'chat',raw)
    assert.equal(decide(raw,{ ...source, assignment:true }).kind,'assign',raw)
  }
})
for (const [i, raw] of [
  ...notices.map(note => note+'\n请核查上一批并回传证据。'),
  notices[0]+'修复导出错误。',
  notices[1]+'配置和检查服务。',
  notices[2]+'复核时提交结果。',
  notices[3]+'排除样例后重新计算并输出报告。',
  notices[4]+'排除异常值后重跑。',
  notices[5]+'今天必须提交结论。',
  '【部署】配置和调整服务指向甲区。建议精简组件。',
  '【核实】昨晚曾拥堵，复核时该队列无任务就重启。建议今早完成。',
  '【统计】昨晚有波动。排除样例后 8/10=80%，回传证据。建议午后完成。',
  '【测试条件】仅限英文，输出 256 tokens。',
  '【前报补证】核得一次恢复，请输出 128 tokens。',
  '【首次处理进展】昨日已完成。输出 8 tokens 并回报。',
  '【监测】请检查时该设备无负载的原因。',
  '【正式派单】情况已说明。建议请主管核实失败原因。',
  '【批次归属】需要查证。建议请你核实失败原因。',
  '【交办】批次有疑问。请对应主管检查来源。',
  '【告警】数量未明。建议请主管检查后，由你负责核实并提交报告。',
].entries()) test('peer advisory: keep concrete instructions ' + i, () => {
  for (const role of ['request','room']) assert.equal(decide(raw,{ kind:'bot',role }).kind,'assign',raw)
})
test('peer advisory: preserve direct user instructions', () => {
  assert.equal(decide('【设备状态】建议请主管检查来源。').kind,'assign')
  assert.equal(decide('【设备状态】有异常，复核时给出结论。').kind,'assign')
})

// 签审要形成具体结论。签收通知、引用或已签的回执不能转成新任务。
const reviewTarget = '**\x60SIGN PACK-27 ABCD1234567890EF\x60**'
for (const [i,raw] of [
  '【甲→乙｜高优请签：'+reviewTarget+'（本批候选）｜req=example】\n- 作者包与清单各一份。',
  '【甲→乙｜请签 '+reviewTarget+'】',
  '【甲→乙｜呈签：离线包双审齐绿，请签 '+reviewTarget+'】',
  '【甲→乙｜呈签：预演已通过，请签 '+reviewTarget+'】',
  '【甲→乙｜呈签：预演齐备（建议保留纸本，免重复核对），请签 '+reviewTarget+'】',
  '【甲→乙｜里程碑请签：'+reviewTarget+'】\n本批已齐备（含两种版本！）请批签 '+reviewTarget+'。',
  '【甲→乙｜第二批】条件已满足（已核完毕）请签 '+reviewTarget+'。',
  '【甲→乙｜呈签：预演齐备(建议保留纸本)，请签 '+reviewTarget+'】',
  '【甲→乙｜进展及签审】第三组已齐备。请批签 '+reviewTarget+'。',
  '【甲→乙｜①原单归档；②其他批次排队；③ 请签 '+reviewTarget+'】',
  '【甲→乙｜新批请签：'+reviewTarget+'】\n请批签 **\x60SIGN PACK-27\x60**。',
  '【甲→乙｜请签收官小补丁 '+reviewTarget+'】\n齐备！请批签 **\x60SIGN PACK-27\x60**。',
  '[B | 请签 SIGN PACK-27]',
  '请签 '+reviewTarget,
  '请您签发 \x60SIGN QA-2-R2\x60',
  '请签署 SIGN PACK-27。',
  '请审签 '+reviewTarget+'。无需单独回执。',
  '请批签 **\x60SIGN PACK-27\x60**。',
  '【甲→乙｜请签 '+reviewTarget+'】已收到两份材料。',
  '【甲→乙｜请签 '+reviewTarget+'】请复核后给出结论。',
].entries()) test('signoff request: seek a decision on a named item ' + i, () => {
  for (const source of [{kind:'bot',role:'request'},{kind:'bot',role:'room'},{kind:'user'}]) {
    const plan=decide(raw,source)
    assert.equal(plan.kind,'assign')
    assert.equal(plan.goals,undefined)
    assert.equal(approval([],raw),undefined)
    assert.equal(roomAssignments('@B '+raw,[{id:'peer',name:'B'}],source)[0]?.kind,'assign')
  }
})
for (const [i,raw] of [
  '请签收 '+reviewTarget,
  '【甲→乙｜请签收 '+reviewTarget+'】',
  '请签收回执，'+reviewTarget,
  '【甲→乙｜呈签结果已回传】'+reviewTarget,
  '【甲→乙｜已签 '+reviewTarget+'】',
  '【甲→乙｜通知】收到，原单已签 '+reviewTarget,
  '【甲→乙｜转述原文】请签 '+reviewTarget,
  '【甲→乙｜流程示例：请签 '+reviewTarget+'】',
  '【甲→乙｜请签 '+reviewTarget+'】仅供参考，不用执行。',
  '【甲→乙｜请签 '+reviewTarget+'】此单作废。',
  '【甲→乙｜请签 '+reviewTarget+'】本单已撤回，请勿执行。',
  '【甲→乙｜请签 '+reviewTarget+'？】',
  '【甲→乙｜进度汇报】原文如下：请签 '+reviewTarget,
  '请签 '+reviewTarget+' 吗？',
  '请签 '+reviewTarget+' 的意思是什么？',
  '请签 '+reviewTarget+' 已经撤回。',
  '请签 '+reviewTarget+' 已处理。',
  '【甲→乙｜请签 '+reviewTarget+' 已处理】',
  '签审通知，'+reviewTarget+' 已签发。',
  '通知：原单请签 '+reviewTarget+' 已经完成。',
  '通知，原单签审 '+reviewTarget+' 已结束。',
  '请签 '+reviewTarget+' 的状态',
  '请签 '+reviewTarget+' 有进度吗？',
  '请签 '+reviewTarget+' 只是举例。',
  '请签说明',
  '请签 \x60旧通知\x60',
  '请签 \x60SIGN\x60',
  '请签 \x60SIGN 这不是编号\x60',
  '请签 SIGN PACK-27是否可行？',
  '不要请签 '+reviewTarget,
  '建议请签 '+reviewTarget,
  '【甲→乙｜若后续通过，请签 '+reviewTarget+'】',
  '【甲→乙｜如果后续通过（另议），请签 '+reviewTarget+'】',
  '【甲→乙｜请签 '+reviewTarget+'】仅是示例。',
  '【甲→乙｜请签 '+reviewTarget+'】本条仅演示格式。',
  '收到消息（举例）请签 '+reviewTarget,
  '通知，原单请签 '+reviewTarget+' 已处理。',
  '【甲→乙｜已签回执】新单号 '+reviewTarget+' 已完成。',
  '【甲→乙｜往期回顾】\n请签 '+reviewTarget,
  '【甲→乙｜原文如下】\n请签 '+reviewTarget,
  '【甲→乙｜本周小结】\n历史记录：\n请签 '+reviewTarget,
  '如有需要，请签 '+reviewTarget,
  '请问是否需要请签 '+reviewTarget,
  '请问请签 '+reviewTarget+' 的历史状态？',
  '回执，已核对。请签 '+reviewTarget+' 是旧消息。',
  '示例：请签 '+reviewTarget,
  '“请签 '+reviewTarget+'”',
  '【甲→乙｜“请签 '+reviewTarget+'”】',
  '【甲→乙｜例行提醒】\n> 请签 '+reviewTarget,
  '\x60\x60\x60text\n请签 '+reviewTarget+'\n\x60\x60\x60',
  '【甲→乙｜仅转发】\n请批签 '+reviewTarget,
  '【甲→乙｜请签 '+reviewTarget+'】\n仅转发，下批再议。',
  '【甲→乙｜请签 '+reviewTarget+'】\n以下是示例：签审格式。',
  '【甲→乙｜请签 '+reviewTarget+'】\n撤回本次请签。',
].entries()) test('signoff request: keep read receipts and examples out ' + i, () => {
  for (const source of [{kind:'bot',role:'request'},{kind:'bot',role:'room'},{kind:'user'}]) {
    assert.equal(decide(raw,source).kind,'chat')
    assert.deepEqual(roomAssignments('@B '+raw,[{id:'peer',name:'B'}],source),[])
  }
})
test('signoff request: still deliver a new instruction after a closed notice', () => {
  for (const source of [{kind:'user'},{kind:'bot',role:'request'}]) {
    const note='通知，原单请签 '+reviewTarget+' 已处理。'
    assert.equal(decide(note+'请核实下一版并提交结论。',source).kind,'assign')
    assert.equal(decide(note+'请签 **\x60SIGN PACK-28\x60**。',source).kind,'assign')
    assert.equal(decide('通知甲组该批签审结果。',source).kind,'assign')
    assert.equal(decide(note,{...source,assignment:true}).kind,'assign')
  }
})
test('signoff request: do not infer an owner or elevate a reply', () => {
  const raw='请签 '+reviewTarget, seats=[{id:'a',name:'A'},{id:'b',name:'B'}]
  for (const role of ['reply','continue']) assert.equal(decide(raw,{kind:'bot',role}).kind,'chat')
  for (const flag of ['abandoned','handoff','workAlert']) assert.equal(decide(raw,{kind:'bot',role:'request',[flag]:true}).kind,'chat')
  assert.equal(decide(raw,{kind:'schedule'}).kind,'chat')
  assert.deepEqual(roomAssignments(raw,seats),[])
  assert.deepEqual(roomAssignments('@A @B '+raw,seats).map(row=>row.kind),['clarify','clarify'])
  assert.deepEqual(roomAssignments('“@A 请签 '+reviewTarget+'”',seats),[])
})

test('audit: the title reflects a later user instruction instead of an unrelated preamble', () => {
  const raw = '那条记录是我本人操作\n把入库表填好，发我链接我来提交'
  assert.equal(decide(raw).title,'把入库表填好，发我链接我来提交')
  assert.equal(decide('请修复导出功能\n然后验证两个附件').title,'请修复导出功能')
  assert.equal(decide('【发布任务】\n请修复导出').title,'【发布任务】')
  assert.equal(decide('材料暂时提交不了。\n请排查上传失败原因。').title,'请排查上传失败原因。')
  assert.equal(decide('关于窗口\n> 请回滚\n请验证“发布实例”').title,'请验证“发布实例”')
})

test('intake intent: a brief repair request tied to the described defect is an assignment', () => {
  for (const s of [
    '切换到其他会话时输入框错误保留附件，修', '换个会话，预览重复了，修一下',
    '附件串了，麻烦修下。', '切换后会卡死。帮我修一下！', '修一下这个报错', '请修下输入框',
    '界面闪退，先修好', '文件上传失败，帮我修一下吧', '通知栏重复提醒\n修一下',
  ]) assert.equal(decide(s).kind, 'assign', s)
})

test('intake intent: no invented assignment for quotes, hypothetical fixes or pure status', () => {
  for (const s of [
    '切回来还会卡，这是怎么修的？','界面闪退，先别修', '有人问“切换后卡死，修”', '附件串了，修了吗？',
    '如果切换后卡死，修一下就好了', '附件错了，修过了', '状态同步，已经修了', '卡住了，修一下要多久？',
    '界面闪退，修一下？', '【工作通报】已完成，修补已结束', '【提醒】仅供参考，无需处理，修补已完成',
    '【复核结论】已完成。修补已落地。', '【终审结论】修补方案见附件。', '仅供参考，界面卡死，修一下',
    '引用内容如下\n> 这个控件坏了，修一下','【请勿执行】修一下这个报错',
  ]) assert.equal(decide(s).kind,'chat',s)
  for (const s of ['修一下','帮忙修下','修']) assert.equal(decide(s).kind,'clarify',s)
})

test('intake intent: a report may contain a direct new repair instruction', () => {
  for (const s of [
    '【维护提醒｜无需回复】修补输入框漏洞，完成后提交报告。',
    '【复核结论】已完成。修补这个问题并回传报告。', '【工作通报】无需回复。请修复附件泄漏。',
    '【复核结论】已完成。请修补这个问题。', '【复核结论】已完成，修一下这个报错。',
  ]) assert.equal(decide(s,{kind:'bot',role:'request'}).kind,'assign',s)
})

test('delegation: short closeout orders, direct handoffs, approved starts and named outputs are assignments', () => {
  for (const text of ['三组联测收口。','本轮评测收口','把这轮验收收口','这批报告请尽快收口',
    '报告要按维度改成图表。你自行安排下去','图表重新制作，交由你分派下去','按你的来，自行派发下去开工吧',
    '按刚才的方案，直接分派下去开工','新栏目有三个部分，页面设计就交给你了','入口需整合。发布内容交给你负责',
    '请同事逐项比对，给我明确选择路径选项','我们要留档，给我一份完整的核对表']) {
    assert.equal(decide(text).kind,'assign',text)
  }
  assert.equal(decide('标题示意\n这两轮评测请收口').title,'这两轮评测请收口')
})

test('delegation: preserve questions, commentary, status, quotes, refusals, and non-business input', () => {
  for (const text of ['几轮评测做得如何了','考试收口了吗','什么时候可以收口','三路考试能否收口？','报告是否已经收口',
    '发布工作尚未收口','这周报告已收口','这次评测不再收口','不用给我明确的选择路径','无需分派下去',
    '按你的来','可以了','通过','这两个图你觉得如何？','学术编辑风，极简','我要确认一下负责人',
    '这项任务你自行安排下去了吗','这个方案还未交给你负责','其他人说的“报告交给你了”是什么意思？',
    '他说：三路考试收口','已收到，给我明确选项的同事已下班','我把资料交给你了','示例：下一版发布请收口',
    '通知：我已经自行派发下去开工了','> 三路考试收口','“三路考试收口”','不要派发，陈述思路即可',
    '议题是按你的来，分派下去开工吗？','如果通过就自行派发下去开工','手工测试结果已给出，未交给你负责']) {
    assert.equal(decide(text).kind,'chat',text)
  }
  for (const source of [{kind:'schedule'},{kind:'bot',role:'reply'},{kind:'bot',role:'continue'},{kind:'bot',role:'request',handoff:true}]) {
    assert.equal(decide('本次评测收口',source).kind,'chat')
  }
  assert.equal(decide('补充要求，报告内容交给你负责').kind,'append')
})

test('accountable order: named lead and a dated deliverable form a single task',async()=>{
  const {priorHandoff}=await import('../src/host/board-intake.js')
  const orders=[
    '1.新课程的难度要分布均匀，不能一味增加题量。你来指挥盯着。12.29号早8点前要完成符合要求的新课程。随后分批验证。',
    '新版指南要精炼。你来统筹，明早九点前必须交付终稿。',
    '各组报告统一格式。由你牵头，周五下午三点前要提交完整清单。',
    '首批资料按两组归档，你负责跟进。2027-01-10 09:00 前务必完成交付包。',
    '你来指挥盯着。明天早上八点前要完成新课件的定稿。',
  ]
  for(const text of orders) {
    const plan=decide(text)
    assert.equal(plan.kind,'assign',text)
    assert.equal(plan.goals,undefined)
    assert.equal(priorHandoff(text,{kind:'user'}),true)
    assert.equal(decide(text,{kind:'bot',role:'request'}).kind,'assign')
  }
})

test('accountable order: questions, quotes and examples cannot authorize the work',async()=>{
  const {priorHandoff}=await import('../src/host/board-intake.js')
  const example='你来指挥盯着。明早八点前要完成新课件。'
  for(const line of [
    '你来指挥盯着。',
    '课程的难度要合适。你来指挥盯着。进度怎么样？',
    '你来统筹吗？明早八点前要完成新课件吗？',
    '你来牵头，明早八点前要完成新课件吗？',
    '你来指挥盯着。明早八点前不要完成新课件。',
    '如果'+example,'例如，'+example,'只是转述，'+example,
    '“'+example+'”是什么意思？','> '+example,
    '你来牵头。明早八点前要完成的报告已经交了。',
    '你来盯着，原来要求明早八点前要完成的工作暂缓。',
  ]){
    assert.equal(decide(line).kind,'chat',line)
    assert.equal(priorHandoff(line,{kind:'user'}),false,line)
  }
  for (const source of [{kind:'schedule'},{kind:'bot',role:'reply'},{kind:'bot',role:'continue'},{kind:'user',handoff:true}]) {
    assert.equal(decide(example,source).kind,'chat')
    assert.equal(priorHandoff(example,source),false)
  }
})

for (const [kind, samples] of Object.entries({
  assign: [
    '【A→B｜补齐报表】本周滚单令高优派单！\n1. 归档器含六个分组。\n2. 每组一份校核表。\n3. 交付：`核验.zip`。',
    '【A→B｜标准中文同义词】`上级` 纠偏令高优派单！\n1. 中文入口与别称合流。\n2. 以离线变更集交回。',
    '【A→B｜数据补全】样本就绪。\n1. 限候选目录。\n2. 两组对照，各跑一遍。\n3. 交付：`result.zip`。\n回执写明完整目录路径。',
    '【A→B｜候选档校验】预演只读，现盘前像重算。\n1. 每份一组对照。\n2. 全程保留原始记录。\n3. 交付：差异表及候选清单。',
    '【A→B｜样本二版】请原地更新 `资料包`，保留昨日的原始数据。',
    '【A→B｜第一批】请顺手接力收尾 `样例包`，两项校核一起做完。',
    '【A→B｜名单变更】三份样本已验。请在 `新目录` 构建最小候选包。',
    '【A→B｜双路增量】已验收旧包。请顺排接入 `本批` 并行实测并回传单维评判卡。',
    '【A→B｜末批已全部验收就绪】请顺排纳入双路实测队列，每完一组即刻回传评判卡。',
    '【A→B｜多路排程】背景不变。\n### 请你即刻调整当前实测优先级。\n1. 新版优先。',
    '【A→B｜重判依据】\n- 旧卷已齐。\n- 请对 `本批次` 原始答卷直接用 `新版` 纯离线重判出卡。',
    '【A→B｜派发修订】\n1. 原始表封存。\n2. 请立刻把全部并发集中跑完其余维度。',
    '【A→B｜短时止损】\n1. 立刻停跑 `当前批次` 剩余未发题位。\n2. 保全结果。',
    '【A→B｜更新批次】• 请立即新开冻结目录 `目标` 推进样本补充。',
    '【A→B｜补做作业】沿用基线，现有输出勿动。请纯只读起草上次遗留的三处差异表。',
    '【A→B｜两批对照】\n1. 历史包已保留。\n2. 请推进 `下批` 隔离预演，附上各项记录。',
    '【A→B｜数据窗口】回执另存。\n1. 请用新样本复核第一批。\n2. 交付：对比表和结论。',
    '【A→B｜前序已通过】1. 请立刻在候选目录修正两处格式错误。\n2. 交付：样本和说明。',
    '【A→B｜补做只读草案】先行版本已就绪！趁机请纯只读起草遗漏的三处改动。',
    '请原地更新样例库，保留修改前的对照组。',
    '请立即新开冻结目录推进余下两组预演。',
    '【A→B｜末批复核】1. 保留原始版本。\n2. 请把当前样本指向刚验收的改版，实测结束立即回传我单维评判卡。',
    '【A→B｜置换确认】请待各维满 20 份后立刻把完整评判卡回传我逐维裁定。',
    '【A→B｜换卷】原始卷已归档。1. 置换当前卷：请把原目录指向刚验收的加固版。\n2. 双路实测满额后立即回传我单维评判卡。',
    '【A→B｜接力】\n**1.** 预演不动基础数据。\n**2. 交付物：** 两版对照表。',
    '【A→B｜紧急】正式派单！请原地更新两份配置，完成后交回校核表。'
  ],
  chat: [
    '【A→B｜通知】上周高优派单已完成，今天没有新任务。',
    '【A→B｜抄送】高优派单！\n1. 旧版本归档。\n2. 交付：`旧包.zip`。',
    '【A→B｜样例】例如，高优派单！\n1. 一份样例。\n2. 交付：`旧包.zip`。',
    '【A→B｜旧记录】高优派单是什么？',
    '【A→B｜请问】请问能否原地更新后再接入？',
    '【A→B｜已通过】已原地更新 `资料包`，保留了上一版。',
    '【A→B｜候选包】不要原地更新 `资料包`，无需处理。',
    '【A→B｜说明】原文是“请原地更新候选包”。',
    '【A→B｜回执】1. 之前两处都已改完。\n2. 交付：最终版。',
    '【A→B｜进度汇报】1. 已收到两份数据。\n2. 交付：`旧表`。',
    '【A→B｜阶段清单】1. 入口说明。\n2. 交付：未定。',
    '【A→B｜请核准】1. 预算不变。\n2. 交付：能否稍后？',
    '【A→B｜交付回传】已完成。1. 原稿。\n2. 交付：`终稿`。\n回执写明了完整目录路径。',
    '【A→B｜考场】请核定是否允许此类中断补测，未获批不重发。',
    '【A→B｜联调】请勿调整优先级，等待审批。',
    '【A→B｜联调】请你即刻调整当前优先级吗？',
    '【A→B｜联调】如果发生错误，请原地更新缓存。',
    '【A→B｜联调】仅供参考，请立刻停跑这批数据。',
    '【A→B｜通知】`请新开冻结目录推进样本`。',
    '【A→B｜答复】\n> 1. 立刻停跑后续订单。\n> 2. 交付：记录。\n收到。',
    '【A→B｜答复】\n~~~\n1. 高优派单！\n2. 交付：记录。\n~~~\n仅核阅。',
    '【A→B｜考场】若仍在跑请直接继续，若中断请补齐第 2 项并交卡。',
    '【A→B｜协同提示】请顺排纳入考虑，无需回复。',
    '【A→B｜评审反馈】1. 旧卡进展可查。\n2. 我已把资料交付：清单另附。',
    '【A→B｜考场】排入本轮的候选第一组就绪。过审后我即发放行令供你重判。',
    '【A→B｜审单直报】通过。\n1. 一处样例变化。\n2. 交付：记录见附表。',
    '【A→B｜回执】我已记录，后续按原约定执行。无需回复。',
    '【A→B｜试验】1. 方案还在讨论。\n2. 交付：待确认。',
    '【A→B｜通知】高优派单已撤回，请勿执行。',
    '【A→B｜联调】请原地更新是什么意思？',
    '【A→B｜乙组】高优派单！已撤回，无需执行。',
    '【A→B｜乙组】高优派单！审批结果尚未出来，请等候。',
    '【A→B｜历史】高优派单！这是上次的提醒，仅供参考。',
    '【A→B｜乙组】高优派单！我已提交替代版，原单关闭。',
    '【A→B｜旧档】仅同步历史清单。\n1. 来源说明。\n2. 交付：旧表。',
    '【A→B｜说明】以下是样例。\n1. 轻量预演。\n2. 交付：校核表。',
    '【A→B｜讨论】建议后续考虑。\n1. 样本处理。\n2. 交付：校核表。',
    '【A→B｜复盘】上次的要求如下。\n1. 缺项补齐。\n2. 交付：对照表。',
    '【A→B｜阶段清单】1. 示意。\n2. 交付：暂无。',
    '【A→B｜阶段清单】1. 预备。\n2. 交付：无。',
    '【A→B｜阶段清单】1. 卷面就绪。\n2. 交付：取消。',
    '【A→B｜阶段清单】1. 未执行。\n2. 交付：待审批。',
    '【A→B｜排查】1. 历史处理记录。\n2. 交付：已发给负责人。',
    '【A→B｜交接】1. 原版本说明。\n2. 交付：两张差异表已发出。',
    '【A→B｜仅供参考】1. 第三方示意。\n2. 请立刻停跑本轮。',
    '【A→B｜解释】请勿停跑，原计划不变。',
    '【A→B｜解释】请立刻停跑其他计划吗？',
    '【A→B｜说明】背景是旧版。比如，请顺手接力收尾这份文件。',
    '【A→B｜同步】已完成原始数据更新。请问可以原地更新了吗？',
    '【A→B｜回顾】上一次的流程如下。请原地更新基线。',
    '【A→B｜检查】请在候选包中核实是否需要复核？',
    '【A→B｜咨询】正式派单！能否先确认谁来接？',
    '【A→B｜通知】请待审批通过后再考虑是否回传评判卡。',
    '【A→B｜讨论】请顺排纳入当前实测是否可行？',
    '【A→B｜新采购】请原地更新的意思是沿用目录吗？'
  ]
})) {
  for (const [i,text] of samples.entries()) test('structured request: ' + kind + ' ' + (i + 1) + ' ' + text.split('\n')[0].slice(0,30), () => {
    assert.equal(decide(text,{kind:'bot',role:'request',assignment:false}).kind,kind)
    for (const route of [{kind:'schedule'},{kind:'bot',role:'reply'},{kind:'bot',role:'request',handoff:true}]) {
      assert.equal(decide(text,route).kind,'chat')
    }
  })
}

const numberedPlan = '样本就绪。\n1. 只计算新批次。\n2. 每份计算两次。\n3. 交付：原始记录与差异表。'
for (const [name,kind,text] of [
  ['明确处置', 'assign', '【甲→乙｜正式裁定停发旧版】现下达明确处置令：\n1. 正式停发旧卷，保留旧版汇总。\n2. 立即释放余量，优先跑完新卷。'],
  ['改派优先级', 'assign', '【甲→乙｜关键排程提效令】余量允许。\n1. 第 0 优（立即收尾）：继续收齐原件并交回评判卡。\n2. 第 1 波新样本并行。满一维立即回传完整评判卡。'],
  ['无标题', 'assign', numberedPlan],
  ['结论清单', 'assign', '【甲→乙｜备选方案】（1）核对旧档。\n（2）交付物：变更记录。'],
  ['分条不拆卡', 'assign', '【甲→乙｜增量说明】全程保留样本。\n1. 归档准备。\n2. 请立刻在隔离区修正清单。'],
  ['正文内的例子', 'chat', '例如，下达处置令：\n1. 正式停发旧卷。\n2. 请原地更新数据。'],
  ['撤单不执行', 'chat', '【甲→乙｜候选袋】原派单已撤回，请勿执行。\n1. 正式停发。\n2. 交付：差异表。'],
  ['存量记录', 'chat', '【甲→乙｜历史资料】1. 原要求。\n2. 交付：旧版。'],
  ['仅有调度标题', 'chat', '【甲→乙｜排程提效令】1. 准备开始讨论。\n2. 列席者待定。'],
  ['结果转述', 'chat', '【甲→乙｜验收报告】1. 只计算新批次。\n2. 交付：差异表。'],
  ['不具备执行条件', 'chat', '【甲→乙｜处理】暂不执行。\n1. 保留用户版本。\n2. 交付：变更表。'],
  ['无关任务引用', 'chat', '【甲→乙｜提示】这是历史派单，禁止执行。\n1. 旧版修订。\n2. 交付：差异表。'],
  ['过早安排', 'chat', '【甲→乙｜安排】尚待审批。\n1. 正式停发旧版。\n2. 交付：差异表。'],
  ['纯问题', 'chat', '【甲→乙｜复核说明】请在新样本中复核有什么风险吗？'],
  ['建议', 'chat', '【甲→乙｜方案】仅供参考，尚未下达处置令。\n1. 停发旧版。\n2. 立即释放余量。'],
  ['强提示无任务', 'chat', '【甲→乙｜候选批次】高优派单！目前只做说明。\n1. 仍待授权。\n2. 还没有排期。'],
  ['编号版本', 'chat', '【甲→乙｜快讯】1.2 版已发布。\n2. 交付：旧版。'],
  ['转述历史', 'chat', '【甲→乙｜参考】原文如下。\n1. 请立刻停跑旧卷。\n2. 交付：清单。'],
]) test('structured routing: ' + name, () => {
  for (const source of [{kind:'user'},{kind:'bot',role:'request'},{kind:'bot',role:'room'}]) {
    const answer = decide(text,source)
    assert.equal(answer.kind,kind)
    assert.equal(answer.goals,undefined)
  }
  assert.equal(decide(text,{kind:'bot',role:'request',assignment:true}).kind,'assign')
  assert.deepEqual(roomAssignments('@乙 ' + text,[{id:'dest',name:'乙'}]).map(x=>x.botId),kind==='assign'?['dest']:[])
})

test('structured routing: one lead and one assistant, no inferred identity from headers', () => {
  const people=[{id:'a',name:'甲'},{id:'b',name:'乙'}]
  const text='【丙→丁｜核算】' + numberedPlan
  assert.deepEqual(roomAssignments(text,people),[])
  const lead=roomAssignments('@甲 牵头' + text + '，@乙 协助',people)
  assert.deepEqual(lead.map(x=>[x.botId,x.parentBotId]),[['a',undefined],['b','a']])
  assert.deepEqual(roomAssignments('@甲 @乙 ' + text,people).map(x=>x.kind),['clarify','clarify'])
  assert.deepEqual(roomAssignments('> @甲 ' + text,people),[])
  assert.equal(decide('补充 T-abcdef123456 的要求，' + text).kind,'append')
})

for (const [name,space] of [['space',' '],['line','\n'],['both','\t\n '],['full width','　']]) {
  test('bounded intake: preserve review scope, punctuation, assignments and mentions with ' + name, () => {
    const gap = space.repeat(Math.floor(5000/space.length))
    const id = 'T-0123456789ab'
    const card = { id, status:'review', deliveries:[{id:'d', messageId:'r', evidence:[]}] }
    assert.equal(approval([card],'同意' + gap + '，' + id + '：通过。！')?.deliveryId,'d')
    assert.equal(approval([card],id + '：' + gap + '通过吗？'),undefined)
    assert.equal(approval([card],'通过！' + gap + '。','r')?.deliveryId,'d')
    assert.equal(approval([card],'通过' + gap + '未确认','r'),undefined)
    assert.equal(decide('观察第一组。' + gap + '另一个独立任务：核查第二组').goals?.length,2)
    const order = '【甲→乙｜当批】' + gap + '1. 所有分组单列。\n2. 交付：分组差异表。'
    const [assigned] = roomAssignments('@乙：' + order + '；',[{id:'seat',name:'乙'}])
    assert.equal(assigned?.botId,'seat')
    assert.equal(assigned?.kind,'assign')
    assert.equal(decide('请问' + gap + '原地更新是什么意思？').kind,'chat')
    assert.deepEqual(decide('核查当前样本' + gap + '然后修复错误').steps,['核查当前样本','修复错误'])
  })
}
test('bounded intake: retain English steps without splitting ordinary words', () => {
  for (const word of ['then','and then','AND THEN']) {
    assert.deepEqual(decide('Fix the log' + ' '.repeat(5100) + word + ' verify the log').steps,['Fix the log','verify the log'])
  }
  assert.equal(decide('Fix the logthenship this').steps.length,0)
  assert.equal(decide('Fix a   b   c').steps.length,0)
})

const digest = '【甲→乙｜\x60SIGN REP-12\x60 已归档｜免回知悉】\n1. 本轮已验收，归档根 **\x6012 → 13\x60**，记录与原包相符。\n2. 后续在排队，齐备后再呈 \x60SIGN REP-13\x60。'
for (const [i, raw] of [
  digest,
  '【汇总快报｜免回知悉】本批完成，归档根 12 → 13。',
  '【日报｜仅知悉】合计三件。归档数 3→6',
  '【验收进展】落盘确认，归档根目录 2 -> 4。数量一致。',
  '[状态通报] 条目已核对；归档总数 \x608 → 11\x60',
  '【增量】本次完成三件，归档文件数 **5→8**，其余未变化。',
  '【本轮进展】先前七件。归档根：\x607→8\x60。无新增。',
  '【同步快报】第一组，归档根 0→3；第二组，归档数 2→6。',
  '【免回知悉】归档根 **\x6099 → 102\x60**',
  '【进展】上一轮 **\x60A 后台\x60** 完成，归档根 13→14。建议稍后核实。',
].entries()) test('status digest: ignore measured archive totals ' + i, () => {
  for (const role of ['request','room']) {
    const source = { kind:'bot', role }
    assert.equal(decide(raw,source).kind,'chat',raw)
    assert.equal(decide(raw,{ ...source, assignment:true }).kind,'assign',raw)
  }
})
for (const [i, raw] of [
  digest + '请检查未归档的两项，给出结论。',
  digest + '请签 \x60SIGN REP-13\x60。',
  digest + '归档根目录下的文件。',
  digest + '修复导出错误。',
  '【归档进展】剩两件，归档根目录并提交清单。',
  '【进展】进度正常，归档根 \x60config.txt\x60。',
  '【进展】剩两件，归档根 1→2 并提交报告。',
  '【进展】归档根 \x601→2\x60 后回传结果。',
  '【进展】待交付。归档根 \x601→2 目录下所有记录\x60。',
  '【快报】请归档根目录下的日志。',
  '【正式派单】归档根 3→5。',
  '归档根目录下的文件。',
  '【快报】本批已核对。归档根 1→3，立即重启服务。',
  '【通知】免回。归档根目录内容。',
  '【更新进展】归档根 123→124。请把这份报告发给审核人。',
].entries()) test('status digest: keep instructions ' + i, () => {
  for (const role of ['request','room']) assert.equal(decide(raw,{ kind:'bot',role }).kind,'assign',raw)
})
test('status digest: user input and the original heading stay intact', () => {
  assert.equal(decide(digest).kind,'assign')
  assert.equal(decide(digest + '请检查记录。',{kind:'bot',role:'request'}).title,digest.split('\n')[0])
})

test('brief delivery: a peer reporting progress has no new assignment unless the message also asks for one',()=>{
  const sender = {kind:'bot',role:'request'}
  for (const text of [
    "【进度通报】\n修复已完成\n验证通过\n部署进行中",
    "【进度通报】\n验证结果：全通过\n输出文件已归档\n待复核",
    "【进度】归档完成\n更新完成\n提交结果见附件。",
    "【工作进度】\n同步已完成，提交结果已归档。",
    "【状态同步】核查完成。\n提交结果见附件。",
    "进度：已完成验证。\n打包中。\n部署待审批。",
    "进展：已完成 2/3。\n提交时间：今晚。\n无需回复。",
    "【进度通报】本轮 2/3。\n打包进度：80%。\n提交时间：今晚。",
    "【进度通报】第一阶段已结束。\n检查结果：正常。\n下一轮继续。"
  ]) {
    assert.equal(decide(text,sender).kind,'chat',text)
    assert.equal(decide(text,{...sender,assignment:true}).kind,'assign',text)
  }
  for (const text of [
    "【进度通报】已交付。\n请核实附件，给出结论。",
    "【进度通报】正在部署。\n回传回执并检查文件。",
    "【进度通报】本轮 2/3。\n提交时间：今晚。\n请重新打包。",
    "【进度通报】本轮 2/3。\n请打包进度报告。"
  ]) {
    assert.equal(decide(text,sender).kind,'assign',text)
  }
})

test('new direct deliverables survive a receipt or separate coverage question in the same message', () => {
  for (const [text, goal] of [
    ['批准使用演示区。导出工具出操作手册', '导出工具出操作手册'],
    ['资料已收到。客户端出一份用户指南。', '客户端出一份用户指南'],
    ['登记表也让项目组自行填写，我登录好了。之前的单都登记了吗？', '登记表也让项目组自行填写'],
    ['示范页让设计部自填。现在任务都在看板上吗', '示范页让设计部自填'],
    ['我测试过了。请让测试组填写反馈表，结果要留档。', '请让测试组填写反馈表'],
    ['用方案三，用备用桌面。且确保我能切换过去看见操作窗口。', '用方案三，用备用桌面。且确保我能切换过去看见操作窗口。'],
    ['部署指引不适用了，请重新适配一下', '部署指引不适用了，请重新适配一下'],
    ['报表模板有问题，重新适配一下。', '报表模板有问题，重新适配一下。'],
  ]) {
    const found = decide(text)
    assert.equal(found.kind, 'assign', text)
    assert.equal(found.title, goal, text)
    assert.equal(found.goals, undefined)
  }
})

test('a quoted, reported, tentative or denied deliverable cannot authorize work', () => {
  for (const text of [
    '客户端出用户手册了吗？', '是否让项目组自行填写', '客户端要不要出手册？', '你觉得客户端出手册怎么样？',
    '已让项目组自行填写', '我让运营组自填', '我准备让设计组填写反馈表', '建议。让运营组自行填写',
    '对方说，客户端出手册', '只是转述。导出工具出用户手册', '收到，客户端已经出手册',
    '不要让设计组自填', '不要执行。工具出手册', '如果发布，工具出使用手册',
    '例如“工具出手册”', '> 工具出手册', '工具出手册，仅举例', '任务描述如下：工具出手册',
    '登录好了。', '已提交留档。', '已提交，留档备查', '仅作记录，客户端出手册',
    '部署指引有问题，是否重新适配一下？', '我已重新适配了一下', '重新适配一下',
    '方案三可以看到窗口吗', '用默认方案，我可以切换到左侧窗口了。',
  ]) assert.notEqual(decide(text).kind, 'assign', text)
  for (const source of [{kind:'schedule'}, {kind:'bot',role:'reply'}, {kind:'bot',role:'request'}]) {
    assert.equal(decide('资料出手册',source).kind, 'chat')
  }
})

test('交给明确团队的收尾指令保留执行条件，不把前面的进度反馈写进标题', () => {
  for (const [message, title] of [
    ['那边办好了。让项目组把已经留档、交接的记录后清理对应标签页', '让项目组把已经留档、交接的记录后清理对应标签页'],
    ['我看过了。让文档组清理已经归档的旧标签页。现在还缺什么？', '让文档组清理已经归档的旧标签页'],
    ['让测试组核对本次交付清单', '让测试组核对本次交付清单'],
    ['让 QA2 汇总这次结果', '让 QA2 汇总这次结果'],
  ]) {
    const result = decide(message)
    assert.equal(result.kind, 'assign', message)
    assert.equal(result.title, title)
  }
})

test('委派的转述、否定、询问、未满足的假设都不触发接单', () => {
  for (const message of [
    '已让测试组核对清单', '之前我让文档组清理标签页', '让测试组核对清单了吗？',
    '不要让项目组清理标签页', '让测试组不要清理缓存', '让项目组先别清理标签页',
    '示例。让文档组清理标签页', '别人说让文档组清理标签页', '请问让项目组清理标签页合适吗',
    '如果可以，让运营组清理历史记录', '让项目组清理标签页只是个建议', '有人问，是否让测试组汇总报告',
    '让项目组清理标签页的建议已撤回', '让测试组汇总报告。只是举例', '让测试组清理完成后再说',
  ]) assert.notEqual(decide(message).kind, 'assign', message)
})

test('a requested delivery after a review is one job with an explicit prerequisite, not blanket permission',()=>{
  for (const text of [
    '新版考卷经过你仔细审核评判过关后给甲和乙开跑去重全套',
    '新方案经你复核通过后，安排两组运行全部测试',
    '请将验收用例交由你审核，确认合格后再交付报告',
    '这份报告经你审核通过后再提交结果。',
  ]) {
    const order=decide(text)
    assert.equal(order.kind,'assign',text)
    assert.equal(order.reviewFirst,true,text)
    assert.equal(order.steps.length,2)
    assert.ok(order.steps[0].includes('核'))
    assert.ok(/开跑|运行|交付|提交/u.test(order.steps[1]))
  }
  for (const text of [
    '新版考卷经过你审核过关后给甲和乙开跑去重全套吗？',
    '举例，新版考卷经过你审核过关后给甲开跑全套',
    '报告经过你审核通过后已经提交结果',
    '新版考卷经过你审核过关后不要开跑',
    '如果新版考卷经过你审核通过后再提交报告',
    '仅引用「新版考卷经过你审核过关后给甲开跑全套」',
    '听说考卷经你审核通过后给班组开跑测评',
    '考卷审核尚未通过',
  ]) assert.notEqual(decide(text).reviewFirst,true,text)
  for (const source of [{kind:'bot',role:'reply'},{kind:'schedule'},{kind:'user',handoff:true}]) {
    assert.equal(decide('新版考卷经过你审核过关后给甲和乙开跑全套',source).kind,'chat')
  }
  for(const text of ['网关后','等网关上线后','等维护完成后再执行。']) {
    const order=decide(text)
    assert.equal(order.kind,'chat')
    assert.ok(order.laterCondition)
  }
  for(const text of ['网关后面是什么','上线后会自动开始吗？','网关后门','网关后台','刚才已执行','等我批准后发给你','测试结束后不用继续']) {
    assert.equal(decide(text).laterCondition,undefined,text)
  }
})

test('private file order needs both the delivery and a later instruction to verify and return', () => {
  const request = { kind:'bot', role:'request' }
  const forms = [request, { ...request, form:'relay' }]
  const file = '1. 你的 \x60example.md\x60 落盘。'
  const confirm = '2. 验证后返回。'
  const ordered = file + '\n' + confirm
  const heading = '**第一部分由你负责** \x60notes/part-2.md\x60 单独落盘。'
  const check = '2) 由你对清单逐项验证后回传。'
  const structured = heading + '\n1) 参考附表。\n' + check
  const cases = [
    ['普通编号', ordered],
    ['单独加粗的交付段和后续编号', structured],
    ['前文提到已收上一份回执，另有交付', '【第二轮】\n上轮回执已收。\n' + structured],
    ['全角序号、工作区子目录', '（1）由你将 \x60draft/my-file_2.txt\x60 落盘；（2）验证后回传。'],
    ['正文加粗编号', '**1. 你的** \x60example.md\x60 落盘。\n**2.** 验证后返回。'],
    ['标题和引用背景不遮蔽正文新指令', '【第二轮】\n> 上次的历史通知。\n' + ordered],
  ]
  const controls = [
    ['普通收件确认','收到，谢谢。'],
    ['仅供参考','仅供参考\n' + ordered],
    ['已完成','已完成\n' + ordered],
    ['整段引用','> ' + ordered.replace('\n','\n> ')],
    ['禁止落盘',ordered.replace('落盘','禁止落盘')],
    ['否定验证',ordered.replace('验证','不验证')],
    ['仅单独文件',file],
    ['只有回传',confirm],
    ['仅回执', '【同事回执】\n' + structured],
    ['仅通知','【通知】\n' + structured],
    ['仅转发','仅转发供参考\n' + structured],
    ['建议','建议如下\n' + structured],
    ['咨询','以下操作可行吗？\n' + structured],
    ['请问','请问是否需要下面操作\n' + ordered],
    ['示例','以下是示例\n' + ordered],
    ['转述','转述同事的原话\n' + ordered],
    ['暂缓','暂缓当前事项\n' + structured],
    ['撤回','已撤回\n' + ordered],
    ['没有授权','尚未授权\n' + structured],
    ['禁止执行','禁止执行以下内容\n' + structured],
    ['尾部禁止操作',ordered + '\n不允许实际操作。'],
    ['已撤销',ordered + '\n当日撤销。'],
    ['尾部禁止开工',ordered + '\n严禁开工。'],
    ['尾部取消',ordered + '\n该单已取消。'],
    ['无需处理',ordered + '\n无需处理。'],
    ['已回传',ordered.replace('验证后返回','验证后已返回')],
    ['文件已落盘',ordered.replace('落盘','已落盘')],
    ['否定回传',structured.replace('回传','不必回传')],
    ['行内引用动作',ordered.replace('落盘','“落盘”')],
    ['引用主体',ordered.replace('你的','「你的」')],
    ['引号跨行','“' + structured + '”'],
    ['引号包含多句', '“说明。' + ordered.replace('\n','') + '”'],
    ['引用完整交付段', '“背景。' + file + '”\n' + confirm],
    ['引用完整回传段', file + '\n「参考。' + confirm + '」'],
    ['他人复述','同事说：\n' + structured],
    ['代码围栏','~~~\n' + structured + '\n~~~'],
    ['无主语',ordered.replace('你的','附件')],
    ['第三人执行',ordered.replace('你的','同事的')],
    ['仅文件名提及主体',ordered.replace('你的','').replace('example','你的example')],
    ['无有效文件名',ordered.replace('example.md','example')],
    ['无文件序号或加粗交付段',ordered.slice(3)],
    ['缺回传编号且无独立明令',ordered.replace('2. ','后续由你')],
    ['同事回执标题','同事回执\n' + ordered],
    ['仅做存档','仅做资料存档\n' + ordered],
    ['本轮反馈','本轮反馈\n' + structured],
    ['不再执行','不用再执行\n' + ordered],
    ['召回','召回\n' + ordered],
    ['第三人转述',ordered.replace('你的','他交给你的')],
    ['第三人给出',ordered.replace('你的','他给你')],
    ['替收件人执行',ordered.replace('你的','我替你')],
    ['群体主语',ordered.replace('你的','你们的')],
    ['转述收件人',ordered.replace('你的','你说的')],
    ['已落盘成功',ordered.replace('落盘','落盘成功')],
    ['回传已结束',ordered.replace('返回','返回完毕')],
    ['末尾否定',ordered + '\n没有必要继续执行。'],
    ['重复序号',ordered.replace('2. ','1. ')],
    ['顺序颠倒',confirm + '\n' + file],
    ['正文仅提到收到','收到同事回执。\n' + structured],
    ['无验证动作',ordered.replace('验证后','')],
    ['无返回要求',ordered.replace('返回','记录')],
    ['他人建议',structured.replace('由你','建议你')],
    ['假设条件', '如果获准\n' + ordered],
    ['长文边界','背景'.repeat(3000) + '\n' + ordered],
  ]
  for (const src of forms) {
    for (const [label, text] of cases) {
      const plan = decide(text, src)
      assert.equal(plan.kind, 'assign', label)
      assert.ok(plan.title.length && plan.title.length <= 120)
      assert.equal(plan.goals, undefined)
    }
    for (const [label, text] of controls) assert.equal(decide(text, src).kind, 'chat', label)
  }
})
