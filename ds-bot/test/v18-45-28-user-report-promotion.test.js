// Regression tests for DS Bot v18.45.28:
// Automatically promote substantive user-facing scheduled reports and direct user-addressed summaries
// out of background notes when a Bot omits report_to_user, while keeping silent patrol closeouts,
// watchdog alerts, drafts, internal audits, and colleague notes folded.
import test from 'node:test'
import assert from 'node:assert/strict'
import { isImplicitUserFacingReport } from '../src/shared/user-report-promotion.js'
import { previewOf, promoteOwnTurnTexts, splitPreToolStepTexts } from '../src/client/text.js'

const DAILY_SCHED_INPUT = [{
  source: { kind: 'schedule' },
  content: [{
    type: 'text',
    text: '[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ' + JSON.stringify([{
      schedule_id: 'schedule-daily-ops',
      occurrence_at: '2026-12-24T01:00:00.000Z',
      reminder_prompt: '出一页每日健康与运营日报（补盲升级版），只发用户本人，不进告警通道。严守面向用户大白话铁律。\n\n一、数据源\n二、输出五段',
    }]),
  }],
}]

const DAILY_REPORT_TEXT = [
  '# 平台每日健康与运营日报｜2026-12-24（09:00）',
  '',
  '> **今日最急提示**：年付主号的临期赠金截至早间 `08:07` 仅剩 `$26.63`，按当前燃速最快上午 `10:30` 触及 `$5` 底线。管理后台决策栏当前仅此 **1 项待您拍板**，详见第五段。',
  '',
  '### 一、昨日服务健康与全池水位',
  '- 全站 46 款服务健康在线，零报错。',
].join('\n')

test('v18.45.28: scheduled daily report without report_to_user promotes to foreground and sidebar preview', () => {
  for (const onlyExplicit of [false, true]) {
    const res = promoteOwnTurnTexts({
      rawTexts: [DAILY_REPORT_TEXT],
      isNonUserOwnTurn: true,
      ownBotChat: true,
      inputs: DAILY_SCHED_INPUT,
      sessionId: 'agent1',
      turnHasUserReport: false,
      running: false,
      onlyExplicit,
    })
    assert.deepEqual(res.visibleTexts, [DAILY_REPORT_TEXT], `onlyExplicit=${onlyExplicit} should promote scheduled daily report`)
    assert.deepEqual(res.bgTexts, [])
  }

  // previewOf surfaces the promoted report even if state.exchangeTurns still lists turn 2217
  const list = {
    projectionsBySession: {
      agent1: {
        values: {
          turnOutline: [
            { turn: 2216, seq: 100, prompt: '', response: 'old' },
            { turn: 2217, seq: 200, prompt: '', response: '' },
          ],
        },
      },
    },
    byId: {},
  }
  const preview = previewOf(list, 'agent1', [2216, 2217], [], (_id, turn) => (
    turn === 2217 ? { response: DAILY_REPORT_TEXT, seq: 205, prompt: '' } : { response: '', seq: 100, prompt: '' }
  ))
  assert.match(preview, /平台每日健康与运营日报/)
})

test('v18.45.28: 11:15 formal summary, periodic precision report, and direct user synthesis promote without duplicating report_to_user', () => {
  const deadlineInputs = [{
    source: { kind: 'schedule' },
    content: [{
      type: 'text',
      text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "【12:00 硬死线终验卡口 #3 · 11:15 CST 全盘验收与 12:00 前正式总汇报】\\n核查全部改动并汇总。"',
    }],
  }]
  const deadlineBody = [
    '全部两波线上改动已于 11:12 完成独立终审与公网实景验收，现呈交总汇报：',
    '',
    '1. 官网新版转化页与百余静态页零重启上线验收全绿；',
    '2. 后端智能轮换与限额保护全量通过压测，零付费报错；',
    '3. 待办清单已全部清零，当前无需额外人工介入。',
  ].join('\n')
  const rDeadline = promoteOwnTurnTexts({
    rawTexts: [deadlineBody],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: deadlineInputs,
    sessionId: 'agent1',
    turnHasUserReport: false,
    running: false,
  })
  assert.deepEqual(rDeadline.visibleTexts, [deadlineBody])
  assert.deepEqual(rDeadline.bgTexts, [])

  const precisionInputs = [{
    source: { kind: 'schedule' },
    content: [{
      type: 'text',
      text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "【系统每日运营与精度日报 · 09:00 CST】\\n汇总昨日数据并汇报。"',
    }],
  }]
  const precisionBody = [
    '### 系统每日运营与精度日报（09:00）',
    '',
    '1. 在工席位 8/11 全链路正常，守护进程与本地内存索引零报错，昨日小时合成全量连续；',
    '2. 昨日核心预测任务完成率 100%，夜间晚报预检已就绪，待您确认两项资源预算调配方案。',
  ].join('\n')
  const rNoTool = promoteOwnTurnTexts({
    rawTexts: [precisionBody],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: precisionInputs,
    sessionId: 'lead1',
    turnHasUserReport: false,
    running: false,
  })
  assert.deepEqual(rNoTool.visibleTexts, [precisionBody])

  // When report_to_user WAS already called, trailing text stays in bgTexts (no duplicate bubble)
  const rWithTool = promoteOwnTurnTexts({
    rawTexts: [precisionBody],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: precisionInputs,
    sessionId: 'lead1',
    turnHasUserReport: true,
    running: false,
  })
  assert.deepEqual(rWithTool.visibleTexts, [])
  assert.deepEqual(rWithTool.bgTexts, [precisionBody])

  // Direct user-addressed background completion synthesis promotes cleanly
  const directSynthesis = '已核实链上转账成功到账！以太坊主网已确认实收 100.00 USDT（共扣 100.40 USDT，含网络手续费 0.40 USDT）。我已同步安排书面确认回信与本月记账，接下来无需您再操心，回信发出后立刻同步您一声。'
  const rDirect = promoteOwnTurnTexts({
    rawTexts: [directSynthesis],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: [{ source: { kind: 'bot', role: 'reply', senderSessionId: 'agent4' } }],
    sessionId: 'agent1',
    turnHasUserReport: false,
    running: false,
  })
  assert.deepEqual(rDirect.visibleTexts, [directSynthesis])
  assert.deepEqual(rDirect.bgTexts, [])
})

test('v18.45.28: silent patrol closeouts, watchdogs, drafts, audits, colleague replies, and streaming stay folded', () => {
  const negativeCases = [
    {
      label: 'silent deadline checkpoint closeout',
      inputs: [{
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "【12:00 硬死线督办卡口 #2】"' }],
      }],
      text: '[12:00 硬死线督办卡口 #2 · 2026-12-24 07:33 CST 静默结单]\n\n1. 全员态（零卡死、零阻塞）：各席位正按节奏推进，本跳静默收口。',
    },
    {
      label: 'heartbeat silent closeout mentioning daily report in prompt body',
      inputs: [{
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "Agent1 轻量行政心跳（白天 3 跳）。\\n注：无异常对用户静默，不要替 09:00 运营日报发长文。"' }],
      }],
      text: '已完成 21:56 行政心跳四项快检与覆盖面对账（对用户静默）：\n1. 核心席位全活无僵死；\n2. 已知事项均在正常闭环链中。',
    },
    {
      label: '0-Token watchdog alert outbox',
      inputs: [{
        source: { kind: 'schedule', via: 'platform-alert-outbox' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "【0-Token 预检红灯唤醒 · 在途回合快哨】"' }],
      }],
      text: '已只读复核并结单（零打扰用户、零打断在途施工）：Agent8 实为单回合持续活跃运行预检，属长回合误报，非挂死，无需干预。',
    },
    {
      label: 'worker daily digest initial draft',
      inputs: [{
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "【Agent5 巡检】每日价目漂移 + 运营日报初稿（每日 08:11，赶 Agent1 09:00 日报前）"' }],
      }],
      text: '### 运营日报初稿（供 Agent1 09:00 汇总使用）\n\n1. 昨日价目基线无漂移；\n2. 漏斗数据已写入共享目录等待主控汇总。',
    },
    {
      label: 'worker audit verdict mentioning evening edition',
      inputs: [{ source: { kind: 'bot', role: 'reply', senderSessionId: 'agent0' } }],
      text: '**22:00 晚报最终验收：PASS**（Agent0 口径更正后复核，已更新隔离目录验收单，哈希与行号全部一致，无阻断项）。',
    },
    {
      label: 'interim waiting-for-colleague note on weekly review',
      inputs: [{
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "周一每周复盘与执行链审计，只发用户本人"' }],
      }],
      text: '周一 09:30 周复盘前五段一手数据已采集核清，已向 Agent7 派发独立复核单，待 Agent7 回执后再呈报完整复盘。',
    },
    {
      label: 'colleague-addressed message',
      inputs: [{ source: { kind: 'bot', role: 'reply', senderSessionId: 'agent4' } }],
      text: '【Agent1→Agent2｜请立即出微修包】\n\n1. 窗内实测全功能 PASS，仅量具旧断言漂移；\n2. 请你 10 分钟内补交微修包并请您确认不误判。',
    },
    {
      label: 'peer request turn',
      inputs: [{ source: { kind: 'bot', role: 'request', senderSessionId: 'agent5' } }],
      text: DAILY_REPORT_TEXT,
    },
  ]

  for (const tc of negativeCases) {
    const res = promoteOwnTurnTexts({
      rawTexts: [tc.text],
      isNonUserOwnTurn: true,
      ownBotChat: true,
      inputs: tc.inputs,
      sessionId: 'agent1',
      turnHasUserReport: false,
      running: false,
    })
    assert.deepEqual(res.visibleTexts, [], `Negative case "${tc.label}" MUST NOT promote to foreground`)
    assert.deepEqual(res.bgTexts, [tc.text], `Negative case "${tc.label}" must remain in bgTexts`)
  }

  // Streaming turn must NOT promote prematurely (prevents flash-retract)
  const streamingRes = promoteOwnTurnTexts({
    rawTexts: [DAILY_REPORT_TEXT],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: DAILY_SCHED_INPUT,
    sessionId: 'agent1',
    turnHasUserReport: false,
    running: true,
  })
  assert.deepEqual(streamingRes.visibleTexts, [])
  assert.equal(isImplicitUserFacingReport({ text: '太短了', inputs: DAILY_SCHED_INPUT }), false)
})

test('v18.45.30: plain second-person 你 user decision report promotes even when a later colleague reply steers into the same turn', () => {
  const peerReplyInputs = [{ source: { kind: 'bot', role: 'reply', senderSessionId: 'agent7' } }]
  const decisionReportText = [
    '刚说到的 Mattermost（Jira 插件）漏洞报告，独立终审结果刚回来了——已通过终审，没有严重或中等缺陷，全程尚未对外发送。',
    '',
    '### 你提交前需要知道的事实边界',
    '- 目前验证方式为源码审查加本地离线单元测试。',
    '',
    '### 材料直达（你审阅后由本人决定是否提交）',
    '- 中文审阅与核对清单（仅供你本人看，千万不要上传）',
    '',
    '### 请你拍板怎么走',
    '- A（推荐）：先补完润色，你通读没问题后再提交。',
    '- B：维持现版，审阅后直接提交。',
  ].join('\n')

  // Same-turn steered colleague reply sets hasLaterStepWork=true on the earlier settled step
  const splitSettled = splitPreToolStepTexts(
    [
      { kind: 'text', text: '我先读取一下终审摘要和哈希清单。' },
      { kind: 'tool-call', text: '' },
      { kind: 'text', text: decisionReportText },
    ],
    {
      hasLaterStepWork: true,
      suppressNonUserPass: true,
      allowImplicitReport: true,
      inputs: peerReplyInputs,
    },
  )
  assert.deepEqual(splitSettled.preToolBgTexts, ['我先读取一下终审摘要和哈希清单。'])
  assert.deepEqual(splitSettled.tailTexts, [decisionReportText])

  // Works both in active flow (onlyExplicit=false) and historical exchangeTurns sidebar preview (onlyExplicit=true)
  for (const onlyExplicit of [false, true]) {
    const promoted = promoteOwnTurnTexts({
      rawTexts: splitSettled.tailTexts,
      isNonUserOwnTurn: true,
      ownBotChat: true,
      inputs: peerReplyInputs,
      sessionId: 'agent1',
      turnHasUserReport: false,
      running: false,
      onlyExplicit,
    })
    assert.deepEqual(promoted.visibleTexts, [decisionReportText], `onlyExplicit=${onlyExplicit} should promote plain-你 decision report`)
    assert.deepEqual(promoted.bgTexts, [])
  }

  // While still streaming (allowImplicitReport=false), must NOT promote early
  const splitStreaming = splitPreToolStepTexts(
    [{ kind: 'text', text: decisionReportText }],
    { hasLaterStepWork: true, suppressNonUserPass: true, allowImplicitReport: false, inputs: peerReplyInputs },
  )
  assert.deepEqual(splitStreaming.tailTexts, [])
  assert.deepEqual(splitStreaming.preToolBgTexts, [decisionReportText])

  // Comma-addressed colleague directive using 你 must stay folded
  const colleagueComma = 'Agent4，请你确认一下刚才那份测试脚本的哈希，同时复核一下线上的 nginx 日志有没有 502，确认后回我一声，感谢。'
  const colRes = promoteOwnTurnTexts({
    rawTexts: [colleagueComma],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: peerReplyInputs,
    sessionId: 'agent1',
    turnHasUserReport: false,
    running: false,
  })
  assert.deepEqual(colRes.visibleTexts, [])
  assert.deepEqual(colRes.bgTexts, [colleagueComma])
})
