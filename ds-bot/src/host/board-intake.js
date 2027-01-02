// 统一在原生引擎接收输入前拦截。新接入端先保留待登记，验证后再加入。
const supported = new Set(['local-codex-cli','local-antigravity','local-acp-agent-zcode1',
  'local-acp-agent-minimax1','local-minimax-code','local-cursor-cli','local-opencode','local-acp-agent-dsh1'])
// 复用宿主定义的物理隔离与私密席位边界，不依赖模型或名称约定。
export function boardIsolated(rt, id) {
  return rt.isPrivate?.(id) === true || rt.isIsolatedForUnify?.(rt.botOf?.(id)) === true
}
export function canEnforce(provider) {
  return typeof provider === 'string' && provider.trim() !== '' && (!provider.startsWith('local-') || supported.has(provider))
}

// 老会话的门闩说明会留在下一步队列，宿主仍在每次请求前独立执行准入检查。
// 必须由引擎确认无可运行输入。失败消息、待续工作和缺少能力的接入端仍然让行。
export function retainedGate(message) {
  const source=message?.source, content=message?.content
  return message?.role==='user' && typeof message.id==='string' && message.id!=='' &&
    source?.kind==='harness-policy-gate' && Object.keys(source).length===1 &&
    Array.isArray(content) && content.length===1 && content[0]?.type==='text' &&
    typeof content[0].text==='string' && content[0].text.length>0
}
export function onlyRetainedGates(inbox) {
  return Array.isArray(inbox?.nextTurn) && inbox.nextTurn.length===0 &&
    Array.isArray(inbox.nextStep) && inbox.nextStep.length>0 &&
    inbox.hasRunnablePending===false && inbox.nextStep.every(retainedGate)
}

// 宿主在真实输入后写入的时钟、记忆和技能目录不改变收件人。未知形状和路由信息仍按新输入处理。
export function boardContext(source) {
  if (!source) return false
  if (source.kind === 'skill-catalog') {
    return source.form === 'catalog' && Array.isArray(source.entries) &&
      Object.keys(source).every(k => ['kind','form','entries','update','incomplete'].includes(k))
  }
  return ['time-context','ds-bot-time-context','ds-bot-memory-recall'].includes(source.kind) &&
    source.form === 'snapshot' && Array.isArray(source.sections) &&
    Object.keys(source).every(k => ['kind','form','sections','ids'].includes(k))
}

// 只判断当前真正交付的原文。引用、历史、续跑标记和调度消息不构成新授权。
const ACTION = /^(?:翻译|译成|校对|润色|改写|归档|压缩|解压|编译|构建|导入|整理成|排版|绘制|画出|补测|核实|列明|跑一|重试|重建|替换|移除|回查|修补|编制|优化|提速|重构|解决|改造|梳理|复现|定位|排除|启动|整合|接入|评估|评审|审计|对账|汇总|收集|统计|写个|列一|输出|收尾|查原因|查明|调查|排查|核查|彻查|分析|修复|修好|修正|改进|改成|修改|更新|同步|调整|实现|执行|落实|制作|做一|做个|整理|完成|撰写|编写|开发|交付|提供|产出|提交|提交给|增加|添加|新增|设计|生成|发布|部署|上线|安装|打包|推送|合并|重启|重跑|验证|测试|复核|审核|审查|检查|验收|跟进|回填|回滚|迁移|排期|派发|负责|写出|写一|列出|导出|发送|通知|转发|创建|新建|删除|清理|开启|关闭|停止|配置|备份|监控|观察|给出|把|将|(?:translate|export|import|compile|convert|summari[sz]e|rewrite|package|archive|fix|optimi[sz]e|improve|refactor|resolve|build|make|investigate|review|run|test|update|write|prepare|verify|implement|publish|create|send|delete|change|draft|ship|deploy|check|complete|audit|produce|deliver|add|remove|restart|migrate)\b)/iu
const RESULT = /(?:给(?:我|出)|提交|交付|产出|形成|提供|汇报|回传|写出|输出|返回).{0,24}(?:结论|结果|清单|报告|方案|分析|证据|意见|判断|原因|文档|文件|总结|答复)|(?:要求|负责|务必|必须|需要你|请你|希望|帮我|请|麻烦你).{0,45}(?:优化|提速|整合|排查|定位|核实|修复|解决|完成|执行|提交|交付|部署|验证|打包|重启|同步|合并|开发|实现|增加|复核|检查|查明|调查|发布|整理|收集|审查)|\b(?:report (?:the|your)|return (?:a|the)|deliver (?:a|the))\b/iu
const QUESTION = /^(?:请问|想知道|告诉我|是否|什么|有无|你知道|怎么|谁|为何|为什么|在哪|如何|解释|讲解|你觉得|现在进度|进展如何|这个.*(?:是什么意思|是什么|怎么|为什么)|(?:what|who|how|when|where|why|is|are|does|do you know)\b)/iu
const ACK = /^(?:收到|已(?:收到|完成|处理|签收|通过|转发|提交|修复|关闭|更新|验收|记录|落地|同步|部署|确认|交付|发给|检查|核实|回复|登记|知悉)|回执|进度汇报|结论[：:]|完毕|谢谢|了解|noted\b|acknowledged\b|done\b|thanks?\b)/iu
// 引用中的命令和 @点名不能替用户派单。保留字符偏移，以便引用原文作标题。
const maskQuotes = (text, keepSubject = false) => text.replace(/“[^“”\n]*”|「[^「」\n]*」|『[^『』\n]*』|"[^"\n]*"|\x60[^\x60\n]*\x60/gu, part => (keepSubject ? part[0] : '').padEnd(part.length))
const asksAbout = /(?:要多久|多长时间|耗时多久|(?:需要|要|花)多少(?:时间|钱)|有(?:什么)?风险吗|(?:是否|会不会).{0,40}(?:安全|影响|风险)|会.{0,32}吗|的原理是什么|在哪[里儿]?|怎么样|[了过]吗)[？?。！!]*$/u
// 引文、粘贴的代码块和文件内指令都不属于当前派单。逐行过滤，避免长文本回溯。
export function requestText(value) {
  const lines = []
  let fence = ''
  for (const line of String(value ?? '').slice(0, 16000).split(/\r?\n/u)) {
    if (/^\s*>/u.test(line)) continue
    const mark = line.match(/^\s*(\x60{3,}|~{3,})/u)?.[1]
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = ''
    } else if (mark) fence = mark
    else lines.push(line)
  }
  return lines.join('\n').trim()
}
const clean = value => value.replace(/^\s*\[?T-[a-z0-9-]{8,36}\]?\s*[，,:：]?\s*/iu, '').trim()
const intro = /^(?:(?:麻烦|请|能否|可以|能不能|帮忙|帮我|请你|希望|我要|你来|你先|你|先|马上|尽快|立刻|立即|现在|继续|再|去|直接|开始|一起|正式派发|派单|任务|执行要求|委托|please\b|could you\b|can you\b|would you\b)[，,:：\s]*)+/iu
const strip = value => value.replace(intro, '').trim()
// “测试时只用…”和“每次发布后都要…”约束当前交付。区分时区、时间等名词和进度咨询。
function jobConstraint(text) {
  const phase = text.match(/^(?:请|麻烦)?(?:(?:每次|本次|这次|此次|本轮|这轮)?(?:测试|验证|验收|复核|调查|开发|实现|修复|交付|更新|发布|打包|编译|上线|合并|部署|安装|重启|运行|执行)(?:时(?:候)?(?!间|区|钟|序|长|限|差|段|效)|期间|之?[前后])|(?:每次|本次|这次|此次|本轮|这轮)(?:测试|验证|交付|开发|更新|发布|打包|上线|安装|部署|重启)|(?:when (?:testing|packaging|deploying)|for this (?:task|release|build|update))\b)[，,：:\s]*/iu)?.[0]
  if (!phase) return
  const rest = text.slice(phase.length)
  if (/[?？]$/u.test(rest) || /哪[个些里]|多少|多久|什么|如何|怎么|是否|吗[。！!]*$/u.test(rest) || QUESTION.test(rest)) return 'chat'
  if (/^(?:请|仅|只|必须|务必|都要|还要|都需|需要|不要|不用|不准|不得|不允许|禁止|别忘|记得|调用|使用|采用|改用|用|遵循|注意|一律|优先|only\b|always\b|also\b|use\b|do not\b|please\b)/iu.test(rest)
    || ACTION.test(strip(rest))) return 'append'
}
const refs = /\bT-[a-z0-9-]{8,36}\b/giu
export function taskReference(text) {
  const ids = [...new Set(String(text).match(refs) ?? [])]
  return ids.length === 1 ? ids[0] : undefined
}
// 普通编号或执行步骤不足以拆卡。派单方明确要求独立交付时才生成多个目标。
function independentGoals(text, source) {
  const intro = /^(?:(?:请|麻烦|给你|以下|有|这|完成|处理|负责|我有|[0-9一二三四五六七八九十两个项份件张条]|please|the\s+following|\s){1,40})?(?:(?:独立(?:任务|目标|交付物|工单)|分开交付|分别交付|分别建卡|分开验收|分别验收)(?:[，,]\s*分别验收)?|independent (?:tasks|goals|deliverables))\s*[：:\n]/iu
  // 换行后只向前匹配同一行的空白，避免长空行逐次重扫到文尾。
  const next = /(?:[。；;，,]\s*|\n[^\S\n]*)(?:另一个独立(?:任务|目标)|另一项独立(?:任务|目标)|另建(?:一张)?卡|另开(?:一个)?(?:独立)?任务|separate task)\s*[：:]\s*/iu
  const prefix = text.slice(0, 96).match(intro)?.[0]
  const parts = prefix ? text.slice(prefix.length).split(/(?:\n|[；;]|[，,]\s*(?=\d{1,2}[、.)）]))/u) : text.split(next)
  if (parts.length < 2 || parts.length > 26) return
  const normalized = parts.map(s => s.trim().replace(/^(?:[-*]\s+|[（(]?(?:\d{1,2}|[一二三四五六七八九十]+)[、.)）]\s*)/u, '')).filter(Boolean)
  if (normalized.length < 2 || normalized.length > 20 || new Set(normalized).size !== normalized.length) return
  const goals = normalized.map((part, i) => {
    const plan = decide(part, source, true)
    return plan.kind === 'assign' ? { goalKey: i ? 'goal:' + (i + 1) : 'primary', title: plan.title, steps: plan.steps } : undefined
  })
  if (goals.every(Boolean)) return goals
}

// 同一个词既可表示动作也可表示状态或栏目。只限制自动识别，不改变显式派单。
const nonAction = /^(?:转发箱|更新日志(?:在|里|显示|提到|中)|(?:提交|更新|交付|执行|部署|发布|安装|验证|重启|发送|转发|合并|打包|导出|上传|下载)(?:不了|不成|不上去|不出去|失败了|成功了|已完成|完了|过了|了(?:[，,。！!\s]|$)))/u
// “修”只在同一条交办中有明确问题描述时才单独构成命令。引文、条件句和咨询不提供这个依据。
const briefFix = /^修(?:一下|下)?吧?$/u
const concreteFix = /^修(?:一下|下)(?:这(?:个|处|条|里|些)?|那(?:个|处|条|里|些)?|上述|当前|刚才的)?(?:[\p{L}\d._-]{1,55})?(?:问题|报错|错误|故障|漏洞|缺陷|异常|输入框|对话框|图标|界面|页面|按钮|弹窗|附件|卡顿|崩溃|闪退|卡死|bug)$/iu
function repairOrder(pieces) {
  if (pieces.length < 2 || !briefFix.test(strip(pieces.at(-1)))) return false
  const prior = pieces.slice(0,-1).join('，')
  if (/[?？]|^(?:如果|假如|假设|若|当你|仅供|请勿|示例|举例|引用|有人|比如|例如)|(?:不必|不需|不要|不用|勿|暂不|先别|不许|禁止|无需)(?:再|你)?(?:修|处理|执行|动|改)/u.test(prior)) return false
  return /(?:异常|错[误位乱]|错了|串(?:图|到|聊天|会话|了)|重复|报错|失效|故障|失败|卡顿|卡死|卡住|卡了|闪退|崩溃|坏了|漏[发报单]|不响应|没反应|不工作|不见了|不正常|打不开|发不出|加载不[了动]|无法(?:加载|更新|登录|发送|保存|使用|操作)|丢失|出问题|有问题|bug\b)/iu.test(prior)
}
const actionOf = s => !nonAction.test(s) && (ACTION.test(s) || concreteFix.test(s))
const requestPrefix = /^(?:请(?!问|求|不要|不用|勿|解释)|烦请|麻烦|帮我|帮忙|先|还要|需要你|需你|下一步请|请你|务必|立即|立刻|must\b|please\b)/iu
const directWork = s => concreteFix.test(s) || /^(?:修复|修正|修补|解决|调查|排查|核查|验证|打包|重启|提交|发布|交付|执行|复核|审核|检查|生成|更新|部署|整理|归档(?:根)?目录|回传|输出|给出|转发|发给|把)(?!已|了|成功|失败|完成|完毕|结果|结论|状态|进度|报告见|[，,。：:；;\s]|$)/u.test(s) && !nonAction.test(s)
// 同事通报里的观测值不是命令。仅标记判断用的分句，保留原始标题、证据和后续要求。
const configEvidence = /^配置(?:和|与|及)(?!调整|设置|修改|更新|检查|验证|部署|重启).{1,32}(?:指向|均显示|一致表明).{1,48}$/u
const priorState = /^(?:复核|核查|检查|验证)时(?:该|本|其).{1,20}(?:无在途|无负载|未运行|已结束|已停止|无任务)$/u
const measuredRate = /^排除.{1,48}后\s*\d{1,12}\s*\/\s*\d{1,12}\s*=\s*\d{1,4}(?:\.\d{1,12})?\s*[%％]$/u
const archiveTotal = /^归档(?:根(?:目录)?|(?:文件|总)?数)[ \t：:]{0,12}(\*\*)?(\x60?)\d{1,12}[ \t]{0,8}(?:→|->)[ \t]{0,8}\d{1,12}\2\1[ \t]*(?=$|[。！!；;\n，,])/u
function peerNotice(signal, text) {
  const head = signal.slice(0,386).match(/^(?:【[^】\n]{1,380}】|\[[^\]\n]{1,380}\])/u)?.[0]
  if (!head) return signal
  // 归档也可能是统计字段。按引号遮盖前的原文核对数字，不能把同位置的文件名或后续要求当成计数。
  const totals = /免回知悉|仅知悉|快报|通报|进展|增量/u.test(head) && !/派单|交办|执行令/u.test(head) && signal.includes('归档')
  if (!totals && !/配置|复核时|核查时|检查时|验证时|排除|建议请|输出/u.test(signal)) return signal
  const measured = /前报|续报|通报|进展|增量/u.test(head) && /核得|实测|已核实|回执吻合/u.test(signal)
  const body = signal.slice(head.length).replace(/[^。！!；;\n，,]+/gu, (part, offset) => {
    const p = part.trim()
    if (totals && p.startsWith('归档')) {
      const start = head.length + offset + part.indexOf(p)
      if (archiveTotal.test(text.slice(start))) return '…' + part
    }
    if (priorState.test(p) || measuredRate.test(p) || (measured && /^输出\s*\d{1,12}\s*tokens?$/iu.test(p)) ||
        (configEvidence.test(p) && !/(?:请|并|务必|再|然后|修复|更新|调整|回传|提交|重启|执行|跟进|改为)/u.test(p))) return '…' + part
    // “请相关负责人核实”可以是派单。“建议请相关负责人核实”只转述建议。
    return part.replace(/^(\s*建议)请(?:对应|相关|所属)?(?:主管|负责人)(?=检查|核实|核查|复核)/u, '$1')
  })
  return head + body
}

// 轻通报只排除完整的状态字段。正文中另有要求、疑问或无法辨认的行时继续按原规则判断。
function statusLines(signal) {
  if (signal.length > 420) return false
  const label = signal.match(/^(?:【(?:[A-Za-z0-9_→ -]{1,64}[｜|])?(?:工作进度|进度通报|进度|进展|进度更新|状态通报|进展通报)】|(?:进度|进展|工作进度|进度通报)[：:])/u)
  if (!label || /(?:请|派单|交办|任务指令|执行令|要求|需要你|务必|必须|接手|签发)/u.test(label[0])) return false
  const fields = signal.slice(label[0].length).split(/[。\n，,；;！!]/u).map(s=>s.trim()).filter(Boolean)
  if (!fields.length || fields.length > 10) return false
  const count = /^(?:本轮|本次|已完成|进度)?\s*\d{1,8}\s*\/\s*\d{1,8}$/u
  const state = /^(?:已|正在)?(?:检查|核实|打包|修复|归档|更新|部署|同步|回传|验证|复核|测试|发布)(?:工作)?(?:已?完成|已?结束|已?通过|成功|完毕|中|待审批|进行中|进度[：:]\s*\d{1,3}%|结果[：:]\s*(?:正常|通过|无异常))$/u
  const report = /^(?:(?:提交|交付|回传)(?:结果(?:已归档|见附件)|时间[：:]\s*(?:今晚|明早|今日|明天|(?:[01]?\d|2[0-3]):[0-5]\d))|(?:无需|不用|不必)回复|仅供参考|仅知会)$/u
  return fields.every(p=>count.test(p) || state.test(p) || report.test(p) ||
    /^已完成(?:打包|修复|归档|更新|部署|同步|回传|验证|复核|测试|发布)$/u.test(p))
}

function informational(signal) {
  const heading = signal.slice(0,386).match(/^(?:【([^】\n]{1,380})】|\[([^\]\n]{1,380})\])/u)
  const subject = (heading?.[1] ?? heading?.[2] ?? '').trim()
  const body = signal.slice(heading?.[0].length ?? 0).trim()
  const lead = body.split(/[\n。；;]/u,1)[0].slice(0,128)
  // “无需回复”单独出现时不影响派单。结果回传、例行提醒和进度增量也可能带下一项要求。
  const result = /(?:复核|审核|评审|审计|终审|核查|检查|验证)(?:结论|结果|报告回传)|(?:落产|交付|部署|审查|执行)完成|结果回传|审单直报/u.test(subject)
    || (!heading && /^[^，,。；;！!\n]{1,76}已(?:经)?完成[：:，,。！!\s]/u.test(body))
    || (!heading && /^通知[：:，,]\s*原单(?:请签|签审)[^。！？；;\n，,]{0,180}已(?:经)?(?:处理|签发|完成|结束)[。！!]*$/u.test(lead))
  // 覆盖明确单向留底、只读备案、精度补注与已结案通报（仍受下方 subject 派单词与 body 行动句双重守卫约束，避免漏建真派单）。
  const info = /(?:提示|预告|知会|提醒|通知|通报|单向留底|留底|单向核备|核备|单向备案|只读备案|精度补注|补注|已结案|根因已定位)/u.test(subject + lead) &&
    /(?:无需回复|不必回复|免回|仅供|仅通知|无需行动|无需处理|单向留底|只读备案)/u.test(signal)
  const delta = /(?:告警后|影响增量|增量说明|新增.{0,8}影响|增量[，,｜】]|原告警|增量$)/u.test(subject) &&
    /(?:另计|建议|单笔|监控|时间窗|新增|已确认|已核实|已发生|数据更新)/u.test(body)
  if (!(result || info || delta) || /(?:正式(?:派单|交办|派发)|执行令|新增任务|新派单|请(?:你|先|立即)?(?:做|查|审|核|修|验|接|给|提|把|将))/u.test(subject)) return false
  const clauses = body.split(/[。！!；;\n，,]+/u)
  return !clauses.some(part => {
    const p = part.trim()
    if (!p || QUESTION.test(p) || ACK.test(p)) return false
    if (requestPrefix.test(p)) {
      const task = p.replace(/^(?:烦请|需你)/u,'请')
      if (actionOf(strip(task)) || RESULT.test(task) || /(?:交付|输出|汇报|回传|核实|裁决|给出|提交)/u.test(task)) return true
    }
    // 报告中的单个统计字段不能派单。无“请”字的后续明确命令也要保留。
    if (/^(?:提交|输出|交付|验证|复核|执行|检查|更新|监控|合并)(?:的|项|记录|文件已|数|另|清单|日志|[：:]|[ \t]+[A-Z]{2,}[\s，,]|无异常)/u.test(p)) return false
    return directWork(p) && !/^(?:给出|提供|输出|提交|回传)(?:的|了|过)/u.test(p) &&
      !/(?:已(?:核|通过|完成|发生)|为零|零(?:扣|改|写)|无(?:扣|误|新增)|见附件|见上|见下|来[自源]|为[：:]|是同类)/u.test(p)
  })
}

// 目标在前、动作在末尾的短令。单独确认、引用、条件、进度和建议都不构成开工。
function handoffOrder(piece, context) {
  const s = piece.trim()
  if (!s || s.length > 160 || /[?？:：]|^(?:如果|假如|等到|比如|例如|示例|转述|建议|通知|他说|你说|有人说|听说|不用|不要|无需|请勿|我将|我已|我会)/u.test(s)) return false
  if (/^(?:请你?|麻烦你?)?给我(?:一份|一套|一个)?(?:明确|具体|完整|详细|可执行)的?(?:选择|操作|处理|执行|核查|核对|验收|实施|排查|整改|修复|解决)?(?:路径|选项|清单|步骤|方案|表)(?:选项)?$/u.test(s)) return true
  if (/^(?:请你?|你|由你|交由你)?(?:自行|直接|马上|尽快|立即)?(?:安排|分派|分配|派发)下去(?:开工|执行|落实|开工执行)吧?$/u.test(s)) return true
  if (context && /^(?:你|请你|交由你|由你|你来)(?:自行|直接|马上|尽快|立即)?(?:安排|分派|分配|派发)下去吧?$/u.test(s)) return true
  if (/(?:已|未|不|没|勿|别|禁止|无需|是否|如何|怎么|为何|能否|能不能|可以|正在|打算|应该|希望能|待定|暂缓|刚刚|可能|什么时候|如果|进度|建议|计划要|预计)/u.test(s)) return false
  return /^.{0,96}(?:工作|事项|任务|项目|测试|联测|评测|考试|报告|验收|复核|调查|检查|版本|发布|部署|审计|评审|结果)(?:请你?|由你|你来)?(?:现在|尽快|立即|直接|统一|集中|全部)?收口吧?$/u.test(s)
    || /^.{0,96}(?:工作|事项|任务|项目|报告|内容|发布|交付|验收|设计|复核|审核|收尾|维护|页面|部署)(?:就|都|全部|全权)?交给你(?:负责|处理|跟进|完成|落实|安排)?了?$/u.test(s)
}

// 牵头安排须同时包含明确负责人和带期限的交付要求。单独的“你盯着”、时间和讨论均不足以派单。
function timedOrder(pieces) {
  const lead = /^(?:请)?(?:你来|由你|交给你|你负责)(?:统筹|牵头|指挥|协调|督办|跟进|组织|负责)(?:盯着|跟进|落实|推进)?$/u
  const deadline = /^(?:(?:20\d\d[-./年])?\d{1,2}[-./月]\d{1,2}[号日]?|今天|今日|今|明天|明日|明|后天|周[一二三四五六日天]|本周[一二三四五六日天])\s*(?:早上?|上午|中午|下午|晚上?|凌晨)?\s*(?:\d{1,2}[:：]\d{2}|[\d一二三四五六七八九十两]{1,3}[点时](?:半|\d{1,2}分)?)\s*(?:之)?前\s*(?:要|必须|务必|需要|须)(?:完成|交付|提交|提供|产出|交出)(?!的|了|过|情况|状态)(.{1,128})$/u
  const index = pieces.findIndex(piece=>lead.test(piece))
  if (index < 0) return false
  return pieces.slice(index+1,index+5).some(p => deadline.test(p) &&
    !/(?:[?？]|(?:吗|么|如何|好吗|行不行|能否|可否|行吗)$|已完成|已经|暂缓|取消|延期|如果|假如|建议|举例|例如|转述)/u.test(p))
}

// 先按整条消息排除转述、条件与否定，再从独立短句取交付目标。后面的进度问句不抵消前面的派单。
function directDeliverable(signal, pieces) {
  if (signal.length > 1200 || /^(?:【|\[|请问|想知道|你觉得|(?:仅|只是)?(?:建议|通知|举例|示例|转述|引用|供参考|作记录)|例如|比如|对方说|有人说|据说|听说|如果|假如|假设|等到|若|不要|请勿|不用|无需|暂不|先别|禁止|不必)/u.test(signal) ||
      /(?:只是|仅作?|纯属)(?:举例|示例|转述|引用|说明|讨论|供参考|记录)|(?:无需|不用|不必|不要|禁止)(?:处理|执行|派单|开工|填写|出手册)/u.test(signal)) return
  const safe = piece => !/[?？:：]|^(?:我|他们|她|他|上次|以前|建议|例如|根据|听说|有人|对方|转述|希望以后)|(?:已|未|没|不|勿|别|禁止|是否|能否|怎么|如何|为什么|可以|也许|或许|应该|正在|打算|暂缓|可能|如果|建议|计划|准备|刚刚|希望能|你觉得|预计)/u.test(piece)
  for (const piece of pieces) {
    // “已留档”等可以修饰待整理的对象。“已让某组处理”则是在报告过去的操作。
    const delegated = /^(?:请你?|麻烦你?)?让\s*(?:[\p{Script=Han}]{1,12}(?:组|队|部|部门|同事|负责人)|[A-Za-z][A-Za-z0-9._-]{0,23})\s*(.{1,100})$/u.exec(piece)
    if (delegated && safe(piece.replace(/已(?:经)?(?=留档|归档|交接|接档|确认|验收|登记|提交)/gu, '')) &&
        !/(?:吗|呢|么|待定|应该|撤回|再说|完成后|完毕后|可否|合适|只是|反馈|了吗|了吧|要求已|的是|的意思|的原因|的事|没问题|(?:了|过)$)/u.test(delegated[1]) &&
        /^(?:立即|先|尽快|直接|统一|负责|去)?(?:(?:把|将)[\p{L}\d._、 -]{1,56})?(?:清理|关闭|归档|整理|核对|复核|汇总|更新|导出|补齐|提交)[\p{L}\d._、 -]{1,64}$/u.test(delegated[1])) return piece
    if (!safe(piece)) continue
    if (/^(?:请你?|麻烦你?)?(?:给|为)?[\p{L}\d._ -]{1,60}出(?:一份|一个|一套)?(?:用户|操作|使用|安装|部署|接入|运维|维护|排障)?(?:手册|指南|指引|说明书)$/u.test(piece) ||
        /^(?:请你?|麻烦你?)?[\p{L}\d._ -]{0,48}(?:也|再)?让[\p{L}\d._ -]{1,32}(?:自填|自行填(?:写|表|好)|填写(?:登记|反馈|申请|调查)?表|预填(?:表单|登记表))$/u.test(piece)) return piece
  }
  if (pieces.length < 2) return
  // “重新适配”须与有问题的对象同在，浏览环境的选择须同时明确验证目标。
  if (/^(?:请你?|麻烦你?)?重新适配(?:一下|下)?吧?$/u.test(pieces.at(-1)) &&
      pieces.slice(0,-1).some(p => /^(?!我|他|你说|.*[?？:：]).{1,72}(?:有问题|出错了|失效了?|不适用了?|不兼容了?|有误)$/u.test(p))) return signal
  if (/^(?:用|按|采用|使用)(?:方案|第).{1,12}$/u.test(pieces[0]) &&
      pieces.some(p => /^(?:用|使用|选用).{0,16}(?:窗口|桌面|工作区)$/u.test(p)) &&
      pieces.some(p => /^(?:且|并|请)?确保我(?:可以|能|能够)切换.{0,20}(?:看到|看见|操作|使用).{0,18}(?:窗口|页面|界面)(?:来登录)?$/u.test(p))) return signal
}

function hasHandoff(signal, pieces) {
  return !/^(?:如果|假如|等到|例如|比如|示例|仅供参考|(?:只是)?转述|以下是|有人说|听说|他说|她说|我说|建议|假设)/u.test(signal) &&
    (pieces.some(piece => handoffOrder(piece, pieces.length > 1)) || timedOrder(pieces))
}

// 只提示本次新增识别的交办句式，历史消息本身不能授权开工。
export function priorHandoff(raw, source) {
  const signal = maskQuotes(clean(requestText(raw))).trim()
  const pieces = signal.split(/[。！!；;\n，,]+/u).map(s => s.trim()).filter(Boolean)
  return Boolean(hasHandoff(signal,pieces) || (source?.kind === 'user' && directDeliverable(signal,pieces))) &&
    decide(raw, source).kind === 'assign'
}

function taskTitle(text, source) {
  const lines = text.split(/\r?\n/u)
  const first = lines[0].slice(0,120)
  if (source.kind !== 'user' || source.assignment || lines.length < 2 || /^(?:【|\[)/u.test(first) ||
      actionOf(strip(maskQuotes(first).trim())) || requestPrefix.test(first)) return first
  for (const line of lines.slice(1)) {
    const s = maskQuotes(line).trim()
    if (!s || ACK.test(s) || QUESTION.test(s) || asksAbout.test(s)) continue
    if (actionOf(strip(s)) || handoffOrder(s,true) || (requestPrefix.test(s) && RESULT.test(s))) return line.trim().slice(0,120)
  }
  return first
}

// 编号和路由标题本身不能派单。只认正文中的直接要求，或有实质内容的分项交付清单。
const itemPrefix = /^(?:[-*•]\s+|#{1,6}\s+|[（(]?([0-9]{1,2})[、.）)](?![0-9])\s*)/u
const example = /^(?:如果|假如|若|仅供参考|例如|比如|示例|举例|转述|以下是样例|原文如下|上(?:一)?次的|建议|仅同步|仅通知|仅抄送)/u
const taskVerb = /^(?:原地更新|接力收尾|新开(?:冻结)?目录|(?:纯)?只读起草|停跑|调整当前|把.{1,64}集中跑完|顺排(?:纳入|接入).{0,80}(?:实测|重测)|推进.{0,80}(?:预演|隔离预备)|(?:在|对|用).{1,80}(?:构建|修正|复核|重判出卡)|待.{1,70}满.{1,60}(?:后|时)(?:立即|立刻)把.{0,20}(?:报告|评判卡|结果)回传)/u

// 同事私聊须同时有指向收件人的文件落盘项和后续编号验证回传项。
// 行内代码只能提供文件名，不能提供动作、主体或授权。
function numberedFileOrder(text, source) {
  if (source.kind !== 'bot' || source.role !== 'request' || source.roomId || source.senderRoomId ||
      !text.includes('落盘') || !text.includes('验证') || !/(?:返回|回传)/u.test(text)) return false
  const signal = maskQuotes(text)
  if (/^.{0,100}(?:回执|存档|备忘|汇报|进度|进展|收悉|说[：:]|原单|回放|复盘|日志摘录)|[?？“”「」『』"‘’]|通知|通报|抄送|转述|转发|引用|原文如下|原话|示例|样例|举例|例如|比如|模板|仅供|仅作|仅做|知悉|供参考|仅参考|备查|建议|如果|若|假设|讨论|咨询|请问|能否|是否|如何|历史|旧单|回顾|上次|反馈/u.test(signal) ||
      /已(?:完成|提交|交付|通过|处理|执行|落盘|回传|验证)|完毕|召回|撤销|撤回|撤单|取消|暂停|作废|暂缓|未授权|待批|没有必要|(?:禁止|请勿|切勿|无须|无需|不要|不用|不必|不得|不能|不可|不再|暂不|尚未|先别|不需要|严禁|不允许|不准)(?:再|你|继续|实际|任何)?(?:执行|落盘|回传|返回|验证|处理|开工|操作|行动)/u.test(signal)) return false
  let delivery = false
  // 先在掩码后划分分句，避免带标点的整段引文被拆成独立指令。
  for (const part of signal.matchAll(/[^。！!；;\n]+/gu)) {
    if (!/落盘|验证/u.test(part[0])) continue
    const raw = text.slice(part.index,part.index + part[0].length).trim()
    const item = raw.replaceAll('**','')
    const prefix = itemPrefix.exec(item)
    const index = Number(prefix?.[1])
    const body = item.slice(prefix?.[0].length ?? 0).trim()
    const visible = maskQuotes(body)
    if (example.test(visible) || /已|未|不|勿|没|禁|待|如|可以|准备|打算|可能|曾经|希望|了|回执|进度|成功|我|他|她|替你|给你|帮你|你们|你说/u.test(visible)) continue
    if (delivery && index > 1 && /^(?:验证|.{0,12}你.{0,130}验证).{0,52}(?:返回|回传)/u.test(visible)) return true
    if ((index === 1 || raw.startsWith('**')) && visible.includes('落盘') && /^.{0,12}(?:由你|请你|你(?:的|来|负责|需|须|现|独立|执行|完成|在|对|把|将|本轮|本次))/u.test(visible) &&
        /^[^\x60]{0,12}你[^\x60]{0,28}\x60[\p{L}\d./\\_ -]{1,180}\.[a-z0-9]{1,8}\x60[^\x60]{0,32}落盘/iu.test(body)) delivery = true
  }
  return false
}

function structuredIntent(heading, body) {
  if (!/(?:请|务必|立即|立刻|派单|交付|交办|处置令)/u.test(body)) return
  if (/(?:仅供参考|回执|抄送|进度汇报|巡检结果|结案|样例|示例|转述|历史记录|历史资料|验收报告|请问|请核准|审单直报|无需行动|复盘|回顾)/u.test(heading) ||
      example.test(body) || /^(?:请勿|请不要|无需执行|暂不执行|尚待审批|这是历史派单)/u.test(body)) return
  const text = body.replaceAll('**','')
  let first = false, item = false, receipt = false, order = false, redirect = false
  for (const part of text.split(/[\n。！!；;]+/u)) {
    const raw = part.trim()
    const row = raw.replace(itemPrefix,'').trim()
    if (!row || example.test(row) || /[?？]|是什么|什么意思|了吗|吗$/u.test(row)) continue
    const index = Number(itemPrefix.exec(raw)?.[1])
    if (index === 1) first = true
    if (index > 1 && first && (order || /^交付(?:物)?\s*[：:]\s*\S/u.test(row)) &&
        !/待定|未定|待确认|待审批|已交付|已提交|已发|另附|见上|见附件|暂停|取消|暂无|[：:]\s*无$/u.test(row)) item = true
    if (/^(?:我|我们|本席)?已(?:经|把|将|完成|提交|验收|交付)/u.test(row)) receipt = true
    if (/^(?:(?:\x60\s*)?(?:纠偏令|滚单令)?(?:高优|正式|加急|紧急)(?:派单|交办)|现下达(?:明确)?(?:执行|处置|调度)令[：:]?)$/u.test(row)) order = true
    if (index && /(?:^|[：:])\s*请把.{1,70}指向刚验收的/u.test(row)) redirect = true
    for (const piece of row.split(/[，,]/u)) {
      const s = piece.trim()
      const request = s.match(/^(?:(?:趁机)?请[你您]?|务必|立即|立刻)(?:即刻|马上|立即|立刻|先|优先|顺手|直接)?/u)
      if (!request) continue
      const action = s.slice(request[0].length).trim()
      if (taskVerb.test(action) && !/取消|作废|不用|不要|不必|无需|暂缓|暂不|不再|是否|能否|想问/u.test(action)) return 'assign'
    }
  }
  if (first && (redirect || /排程.{0,6}令/u.test(heading)) &&
      /(?:立即|立刻)回传(?:我)?(?:完整)?(?:单维)?(?:评判卡|报告|结果)/u.test(text)) return 'assign'
  if (item && !receipt && !/(?:已完成|已提交|已通过|回传|通报|总结|反馈|通知|审批|已验收)/u.test(heading) &&
      !/(?:只做说明|尚未授权|待授权|没有排期|禁止执行|请勿执行|已撤回)/u.test(text)) return 'assign'
  if (receipt && /(?:评审反馈|交付反馈)/u.test(heading) && !/请|务必/u.test(text)) return 'chat'
}

// 只有引号外的明确请签才是任务。SIGN 后的对象可以是行内代码，不能从代码中提取指令。
// 此处只登记签审工作，不把请求、对象或回执当成验收意见。
const signingRequest = /(?:^|[【[｜|，,；;。！!＋+）)\n】\]])[ \t]{0,16}(?:[①-⑳][ \t]{0,4})?(?:高优|紧急|加急)?请[你您]?(?:签发|签署|审签|批签|签)[ \t：:]{0,12}(?:\*\*)?/gu
const signingItem = /^(\x60?)SIGN [A-Z][A-Z0-9_]{0,20}(?:-[A-Z0-9_]{1,32}){1,6}(?: [A-Fa-f0-9]{8,64}){0,8}\1(?:\*\*)?(?=$|[ \t\n，,。；;！!（(：:｜|＋+】\]])/u
function signoffOrder(text) {
  if (!text.includes('SIGN ') || !text.includes('请')) return false
  const visible = maskQuotes(text, true)
  if (/(?:请问|转述|转发备查|仅转发|原文如下|示例|样例|举例|仅演示|往期回顾|仅供参考|历史记录|上次的|无需行动)/u.test(visible) ||
      /(?:撤回|作废|取消请签|暂不签|无需签|请勿签|暂缓签|不必签|请勿执行)/u.test(visible)) return false
  for (const match of visible.matchAll(signingRequest)) {
    const at = match.index + match[0].length
    const item = signingItem.exec(text.slice(at))
    if (!item) continue
    const prefix = visible.slice(Math.max(0,at-128),at).split(/[。；;！!\n]/u).at(-1)
    if (/(?:若|如果|如有|假如|比如|例如|待定|待批|是否|历史派单|请勿|不用|无需)/u.test(prefix)) continue
    // 括号里的建议可以是背景，括号外的“建议请签”仍只算建议。
    if (prefix.includes('建议') && prefix.replace(/（[^（）]*）|\([^()]*\)/gu, '').includes('建议')) continue
    const tail = visible.slice(at + item[0].length).split(/[。；;！!\n】\]]/u,1)[0]
    if (!/[?？]|什么意思|的意思|是否|如何|是旧|的进度|的状态|已(?:经)?(?:处理|签发|完成|结束)/u.test(tail)) return true
  }
  return false
}

// 派单可能把目标放在首行标题里。编号、箭头或独立请求号本身都不能代表派单。
// 只在当前正文取有界标题，绝不从标题提取身份、验收人或路由。
function headingIntent(signal, explicitLater, signoff) {
  const match = signal.slice(0, 386).match(/^(?:【([^】\n]{1,380})】|\[([^\]\n]{1,380})\])/u)
  if (!match) {
    if (signoff) return 'assign'
    if (/^(?:[-*•]\s+|#{1,6}\s+|请|务必|立即|立刻)/u.test(signal) || /(?:^|\n)[ \t]*[（(]?1[、.）)]/u.test(signal)) return structuredIntent('',signal)
    return
  }
  const heading = (match[1] ?? match[2]).trim()
  const body = signal.slice(match[0].length).trim()
  const next = explicitLater || (/^(?:请(?!问|勿|不要|解释)|麻烦|帮我|please\b)/iu.test(body) && ACTION.test(strip(body)))
  const closed = /(?:请勿执行|禁止执行|不得执行|作废|撤回|取消派单|仅供参考|流程示例|转发备查)/u
  if (closed.test(heading) || /^(?:仅转发|仅供参考|不用执行|无需执行|不要执行|请勿执行|此单作废)/u.test(body)) return 'chat'
  if (!next && /^(?:原文如下|旧单如下|以下是(?:样例|示例)|这是历史派单)[，,。！!：:\s]/u.test(body)) return 'chat'
  if (!next && /(?:已撤回|已作废|已取消).{0,20}(?:请勿执行|不再执行|无需执行)/u.test(body)) return 'chat'
  if (!next && /^请[^。；;\n！!？?]{0,90}(?:是否|能否|有什么|什么风险)[^。；;\n！!？?]{1,90}[?？]$/u.test(body)) return 'chat'
  if (signoff) return 'assign'
  const structured = structuredIntent(heading,body)
  if (structured === 'assign' || (structured === 'chat' && !next)) return structured
  const statusBody = /^(?:只想问|仅同步|仅通知|仅抄送|(?:续单|派单|任务|指令)(?:样例|示例)|(?:补充说明[，,：: ]*)?(?:(?:我|我方|本次|本单|任务|原单|更新|审核|终审|复核|检查|执行|修复)?已(?:经|按|完成|提交|收到|通过|签收)|(?:检查|验证|分析|审计|复核|修复|部署|执行|提交|更新)(?:完毕|通过|完成|结果|成功|失败|无异常)))/u
  if (!next && (QUESTION.test(body) || ACK.test(body) || statusBody.test(body) ||
      (/^[^。\n]{1,90}[？?]$/u.test(body) && !/^(?:请|麻烦|帮我|能否|可以|can you|could you)/iu.test(body)))) return 'chat'
  const status = heading.replace(/(?:无须|无需|不用|免|不必|不需)(?:单独)?回执/gu, '')
  if (/(?:回执|结案|抄送|例行巡检|进度汇报|工作小结|验收结果|(?:复核|审计|审核|终审|检查|核查)(?:结果|已完成|完成情况|进度)|已(?:通过|完成|签收|收到|验收)|同步$)/u.test(status)
    && !next && !/(?:继续验证|转交|接手新|正式.{0,8}令|新派单)/u.test(heading)) return 'chat'
  if (/[?？]$/u.test(heading) || /(?:请解释|请问|是什么意思|如何操作)/u.test(heading)) return next ? 'assign' : 'chat'
  const order = /(?:正式(?:派发|派单|交办|任务|[^，,。；;：:]{0,12}令(?!牌))|执行令|审计续单|独立(?:终审|复核|审计)|请(?:你|立即|优先|尽快|先)?(?:快审|终审|核查|复核|接手)|排队(?:接续|衔接)|(?:接手|接棒|启动)\s*#\d)/u
  const work = /(?:终审|快审|复核|审计|核查|独审|联审|验证|接手|接棒|接力|启动|执行|衔接)/u
  const directive = /(?:排队|紧急|审计续|轮换|交付|(?:目标|回报|要求)\s*[：:]|第.{1,8}轮|#\d+|请.{0,8}(?:审|查|接手|执行))/u
  if (order.test(heading) || (work.test(heading) && directive.test(heading + '\n' + body.slice(0,256)))) return 'assign'
  // 消息主题或团队标签不影响跟在后面的直接指令。
  if (body && !QUESTION.test(body) && !asksAbout.test(body) && !ACK.test(body) &&
      !/^(?:请勿|请不要|不要|不用|禁止|无需)/u.test(body) && actionOf(strip(body))) return 'assign'
}

// 明确要求本人先验后做的任务保留两步。否定、引述、讨论和既成事实不能给出这种授权。
function reviewedOrder(text) {
  if (text.length > 160 || /[？?「」“”"<>【】\n：:]|^(?:仅|请问|举例|例如|如果|假如|据说|听说|转述|有人|你说|他|我|她|建议|假设|假定|是否|若)|(?:过去|已经?|尚未|不|别|避免|禁止|暂停|暂缓|考虑|计划|建议|可能|应该|能否|是否|如何|怎么|可否|可以|要不要)|(?:了|过|吗|呢|吧吗)[。！!]?$/u.test(text)) return
  const parts = /^(.{1,80}?(?:经过你|经你|交由你|由你|请你)(?:亲自|先|仔细|独立|认真|严格|再次|进行){0,3}(?:审核|复核|核验|检查)(?:评判|评估|并评判)?[，, ]*(?:确认)?(?:合格|过关|通过))后[，, ]*(?:再|才)?(.{2,96}?)[。！!]?$/u.exec(text)
  if (!parts || !/^(?:(?:给|交给|为|安排|让|把|将)[\p{L}\d._、+ /-]{1,48}?)?(?:开跑|执行|启动|运行|提交|交付|生成|汇总|部署|发布|上线|打包|导出|整理|重启|安排测试).{1,72}$/u.test(parts[2])) return
  return { kind:'assign', title:text.slice(0,120), steps:[parts[1],parts[2]], reviewFirst:true }
}

const resumeInstruction = /^(?:(?:(?:请|麻烦)[ \t]*)?(?:继续(?:做|处理|工作|执行)?|接着做)(?:(?:上次|刚才|刚刚|上一轮)(?:被?(?:打断|中断))?的(?:任务|工作))?|(?:please\s+)?continue)[。.!！…]{0,4}$/iu

export function decide(raw, source = { kind: 'user' }, single = false) {
  const chat = { kind: 'chat' }
  if (source.kind !== 'user' && !(source.kind === 'bot' && ['request', 'room'].includes(source.role))) return chat
  if (source.abandoned || source.handoff || source.workAlert || source.role === 'continue') return chat
  const withoutQuotes = requestText(raw)
  const text = clean(withoutQuotes).slice(0, 6000)
  if (!text) return chat
  if (verdictText(text)) return chat
  const title = taskTitle(text, source)
  if (!single) {
    const goals = independentGoals(text, source)
    if (goals) return { kind:'assign', title:goals[0].title, steps:goals[0].steps, goals }
  }
  if (!source.assignment) {
    // 只认完整的短指令。不能去掉引用、任务编号或后续要求再把它当成无条件续接。
    if (source.kind === 'user' && raw.length <= 96 && resumeInstruction.test(raw.trim())) {
      return { kind:'append', continuation:true, title }
    }
    const named = taskReference(withoutQuotes)
    if (source.kind === 'user' && !source.roomId && !named && text === raw.trim()) {
      const job = reviewedOrder(text)
      if (job) return job
      // 只有原会话能核对到上一项附条件的交付时，才把简短的时间限制关联到那项工作。
      if (/^(?:等|待)?(?:网关|维护|升级|更新|部署|发布|迁移|测试环境|服务)(?:上线|落地|完成|恢复|就绪|切换|结束)?(?:之|以)?后(?:再(?:执行|做|开始|开跑|运行|安排))?[。！!]?$/.test(text)) {
        return { kind:'chat', laterCondition:text }
      }
    }
    // 标题后保留引号占位，避免把「其他人」已完成误当作本单回执。引文内容仍全部屏蔽。
    const masked = maskQuotes(text, /^(?:【|\[)/u.test(text)).trim().replace(/^请问(?:能否|可否|可以|能不能)(?=帮我|帮忙|请你)/u, '')
    const signal = source.kind === 'bot' ? peerNotice(masked, text) : masked
    const pieces = signal.split(/[。！!；;\n，,]+/u).map(s => s.trim()).filter(Boolean)
    const request = requestPrefix
    const signoff = signoffOrder(text)
    if (source.kind === 'user' && !named) {
      const goal = directDeliverable(signal, pieces)
      if (goal) return { kind:'assign', title:goal.slice(0,120), steps:[] }
      if (/^(?:只是|仅作?)?(?:转述|引用)[。；，,\s]/u.test(signal) && !pieces.slice(1).some(p=>request.test(p))) return chat
      if (pieces.length === 2 && /(?:有问题|不适用|不兼容)了?$/u.test(pieces[0]) &&
          /^(?:是否|能否|需不需要|要不要|可以|如何|怎么)重新适配/u.test(pieces[1])) return chat
    }
    if (!signoff && (informational(signal) || (source.kind === 'bot' && statusLines(masked)))) return chat
    if (/^(?:请)?(?:你来|由你|你负责)(?:牵头|跟进|盯着|指挥|统筹)[，,。 ]*(?:原来|此前|之前)要求[^。！？\n]{1,100}(?:暂缓|取消|不用再做)[。！!]*$/u.test(signal)) return chat
    const report = /^(?:结论|报告|验收结果|回执|巡检结果|例行巡检|进度汇报|status|report)[：:\s，,]/iu
    const question = /^(?:(?:请|麻烦你?)?(?:不要|不用|无需|勿|不必|不需要|暂不|别|只想问|只是问|仅咨询|仅供参考|解释|说明一下)|请问|do not\b|don.t\b|for information\b)/iu
    const completed = /^(?:修复|验证|优化|检查|测试|调查|部署|接单|发布|更新|打包|重启|合并|同步|回滚|安装|复核|任务)(?:工作)?(?:已|未|正在|成功|失败|完毕|完成|结果|进度|状态)/u
    const repair = repairOrder(pieces)
    const explicitLater = pieces.slice(1).some(p => request.test(p) && !question.test(p) && (actionOf(strip(p)) || RESULT.test(p)))
    const followUp = explicitLater || pieces.slice(1).some(p => concreteFix.test(strip(p)) || directWork(p) && /(?:并|然后|再)(?:打包|修复|重启|验证|提交|发布|交付|执行|核查|回传)/u.test(p))
    const heading = headingIntent(signal, followUp, signoff)
    if (heading === 'chat') return chat
    if (!explicitLater && (question.test(signal) || report.test(signal) || ACK.test(signal) || completed.test(signal))) return chat
    if (!explicitLater && asksAbout.test(signal) && !RESULT.test(signal)) return chat
    const constraint = jobConstraint(signal)
    if (constraint === 'append') return { kind:'append', title }
    if (constraint === 'chat' && !explicitLater) return chat
    if (named && /^(?:继续|补充|追加|返工|请继续|再)/u.test(text)) return { kind: 'append', title }
    if (/^(?:(?:请)?在(?:此次|这次|本次|这张|原有|原)(?:更新|修复|升级|任务|卡|单)|之前的任务|给(?:这|原来那)个任务再|继续(?:做|处理)?(?:上次|刚才|上一轮)的(?:任务|工作)|补充(?:要求|说明)?|追加(?:要求|条件)?|还有一点|同时还要|顺便|沿用原卡|接着做|继续(?:做|处理|上次|刚才)?[。！!]?($|，)|返工|also\b|in addition\b|continue\b)/iu.test(text)) {
      return { kind: 'append', title, deliverable: RESULT.test(signal) || pieces.some(p => ACTION.test(strip(p))) }
    }
    if (pieces.length === 1 && briefFix.test(strip(pieces[0])) && !/[?？]/u.test(signal)) return { kind:'clarify' }
    const delegated = hasHandoff(signal, pieces)
    if (!delegated && !explicitLater && !followUp &&
        /^(?:通知[：:]\s*(?:我|我们|本席)?已|(?:发布|验收|测试|部署)工作(?:尚未|已经?|正在)收口)/u.test(signal)) return chat
    const outcome = repair || delegated || heading === 'assign' || explicitLater || RESULT.test(signal) || pieces.slice(1).some(p => !completed.test(p)
      && !QUESTION.test(p) && !question.test(p) && !/[?？]$/u.test(p) && actionOf(strip(p)))
    if (!outcome && (QUESTION.test(signal) || ACK.test(signal))) return chat
    if (!outcome && /^(?:看一下|看看|瞅瞅|处理一下|看下|再看看|take a look\b|look into this\b)/iu.test(strip(signal))) return { kind: 'clarify' }
    if (!outcome && !actionOf(strip(signal)) && !/^(?:任务|正式派发|派单|委托|交办|assignment|task)[：:\s]/iu.test(text) &&
        !numberedFileOrder(text,source)) return chat
    if (!outcome && /(?:如何|怎么|为什么|是吗|了吗|了没|了吗[？?]|了[？?]|的原因[？?])/u.test(text)) return chat
  }
  const parts = text.split(/(?:[、，；;。\n]|,\s+|(?:然后|接着|再把|之后再|最后)|(?<=\s)(?:and then|then)\s+)/iu).map(s => strip(s.trim())).filter(Boolean)
  const steps = parts.length >= 2 && parts.length <= 20 && parts.every(s => s.length <= 120 && ACTION.test(s)) ? parts : []
  return { kind: 'assign', title, steps }
}

// 只处理明确标注的单向通报。裁定、指令和一般“无需回执”仍按派单处理。
export function parentNotice(text) {
  if (typeof text !== 'string' || text.length > 6000 || !text.startsWith('【') ||
      /另派|另做|另行|另建|单独交付|独立交付|单独提交|派单令|执行令|请签|请批|请审|请核|请执行|请提交|请交付|请回传|请处理|返工|改派|撤回|示例|转述/u.test(text) ||
      decide(text,{ kind:'bot',role:'request' }).kind !== 'chat') return
  const head = /^【[^｜】\r\n]{1,96}｜([^】\r\n]{1,320})】/u.exec(text)?.[1]
  if (!head) return
  if (/^[\p{Script=Han}]{0,10}(?:战报|喜报|进展通报|进度通报|告警同步)[：:｜]/u.test(head) &&
      /无需回复[。！!]?\s*$/u.test(text)) return { report:true }
  const update = /^同步\s*\x60([A-Z][A-Z0-9]{1,15}-[A-Z0-9-]{1,40})\x60\s*(?:原地更新|最终封板|最终加固|更新)?锚/u.exec(head)
  if (update && /无需单独回复此通知[，,]\s*随原(?:审|工|派)单回报[。！!]?\s*$/u.test(text)) return { label:update[1] }
}

// “续接”只引用原目标。只能在同一对私聊已投递的请求中核对，不能从正文引用或相似标题猜测。
const resumeHeading = /^【[^｜】\r\n]{1,104}｜(?:轻询)?续接[：:]([^】\r\n]{1,160})】/u
// 重启后的续接有时附带时刻和同一批次的起止数量。只有原请求号、首个目标和两端数量都吻合才沿用。
const restartHeading = /^【[^｜】\r\n]{1,104}｜\x60(?:[01]\d|2[0-3]):[0-5]\d\x60 (?:服务)?重启后接续[：:]\*\*(\x60[A-Z][A-Z0-9]{1,15}-[A-Z0-9][A-Z0-9-]{0,40}\x60（\x60\d{1,9} *→ *\d{1,9}\x60）)\*\*】/u
const stableLabel = /\x60([A-Z][A-Z0-9]{1,15}-[A-Z0-9][A-Z0-9-]{0,40})\x60/gu
const wing = /\bWing\s+([A-Z])\b/u
// 私聊催办只有在原请求号、交付标识和数量范围都唯一吻合时才续用原单。
// 后续独立要求、其他语境和无法核验的引用继续走正常登记。
const queueHeading = /^【([^｜】\r\n]{1,104})｜(?:([^；】\r\n]{1,110})；)?请(?:\*\*)?(?:立即)?优先完成队列中的 */u
function queuedReminder(text, delivered) {
  const heading = queueHeading.exec(text)
  if (!heading || (heading[2] &&
      !/^(?:\x60[A-Z][A-Z0-9-]{1,56}\x60 *)?已(?:因 [\x60A-Za-z0-9*+×_ -]{1,74})?(?:退回|打回) *(?:其他同事|\x60[A-Za-z0-9_-]{1,32}\x60(?: *修 *\x60r\d{1,4}\x60)?)$/u.test(heading[2]))) return
  const body = text.slice(heading[0].length)
  const match = /^\x60SIGN ([A-Z][A-Z0-9]{1,15}-[A-Z0-9][A-Z0-9-]{0,40})\x60（\x60(\d{1,9} *→ *\d{1,9})\x60，\x60req=([A-Za-z0-9][A-Za-z0-9._-]{7,95})\x60）(?:\*\*)?[！!。]?】(?:\r?\n提醒[：:]([^\r\n]{1,520}))?$/u.exec(body)
  if (!match || text.match(/\breq\s*=/giu)?.length !== 1) return
  const [, label, count, request, note] = match
  const receipt = note && /^重启 *\x60(\d{1,5})\x60 *前([^。]{1,420})。完成后回执 *\x60([A-Z][A-Z0-9_]{1,40})\x60。$/u.exec(note)
  if (note) {
    if (!receipt) return
    const [check, instruction, extra] = receipt[2].split('，仅停该进程后用 ')
    if (extra !== undefined ||
        !/^(?:动态)?(?:查|核对|确认)当前(?:进程|监听 PID)(?:（[\x600-9:]{1,14} 起为 [*\x60PID 0-9]{1,32}，非旧 [\x600-9]{1,16}）)?$/u.test(check)) return
    if (instruction !== undefined &&
        !/^\x60[A-Za-z0-9_| .-]{1,120}\x60 (?:无头)?重启(?:（同步加载 \x60[A-Za-z0-9_, .-]{1,64}\x60）)?$/u.test(instruction)) return
  }
  let found
  for (const row of delivered()) {
    if (row.role !== 'request' || typeof row.text !== 'string') continue
    const prior = /^【([^｜】\r\n]{1,104})｜([^】\r\n]{1,340})｜req=([A-Za-z0-9][A-Za-z0-9._-]{7,95})】/u.exec(row.text)
    if (!prior || prior[3] !== request) continue
    if (found || !row.id || prior[1] !== heading[1] || row.files?.length) return
    const actions = [...prior[2].matchAll(/执行 *\*\*\x60SIGN ([A-Z][A-Z0-9-]{1,56})(?: +[A-Za-z0-9_-]{1,72}){0,4}\x60\*\*/gu)]
    if (actions.length !== 1 || actions[0][1] !== label) return
    const after = prior[2].slice(actions[0].index + actions[0][0].length).replaceAll(' ','')
    const ranges = after.match(/\x60\d{1,9}→\d{1,9}\x60/gu)
    if (ranges?.length !== 1 || ranges[0] !== '\x60'+count.replaceAll(' ','')+'\x60') return
    if (receipt && (!after.includes('重启\x60'+receipt[1]+'\x60') || !after.includes('\x60'+receipt[3]+'\x60'))) return
    found = row
  }
  return found && { ...found, queuedReminder:true }
}
export function continuationSource(text, delivered) {
  if (typeof text === 'string' && text.length <= 1600 && queueHeading.test(text)) return queuedReminder(text, delivered)
  if (typeof text !== 'string' || text.length > 1600 || /[\r\n]|另建|另开|单独交付|独立交付|分别交付|另一个|另一项|新任务|撤回|取消原|不再续|不要续|示例|样例|引用|转述|[「」“”"『』]/u.test(text)) return
  const restart = restartHeading.exec(text)
  if (restart && (/再做|另做|另派|顺接|再交|再加|另审|另外|独立处理|追加任务|新增任务/u.test(text) ||
      text.match(stableLabel)?.length !== 1)) return
  const head = restart ?? resumeHeading.exec(text)
  if (!head || !/接续完成/u.test(text.slice(head[0].length)) || text.match(/\breq\s*=/giu)?.length !== 1) return
  const key = /[（(]\s*\x60req=([A-Za-z0-9][A-Za-z0-9._-]{7,95})\x60(?:[，,][^（）()\r\n]{1,120})?[）)][。.]?$/u.exec(text)
  const labels = [...head[1].matchAll(stableLabel)]
  if (!key || labels.length !== 1) return
  let found
  for (const row of delivered()) {
    if (row.role !== 'request' || typeof row.text !== 'string') continue
    const prior = /^【([^】\r\n]{1,380})｜req=([A-Za-z0-9][A-Za-z0-9._-]{7,95})】/u.exec(row.text)
    if (!prior || prior[2] !== key[1]) continue
    if (found || !row.id || !prior[1].includes(labels[0][0]) ||
        wing.exec(prior[1])?.[1] !== wing.exec(head[1])?.[1]) return
    if (restart) {
      const targets = prior[1].match(stableLabel)
      const [label] = labels[0]
      if (targets?.[0] !== label || targets.lastIndexOf(label) !== 0) return
      const batch = restart[1].slice(0,-1).replaceAll(' ','')
      if (!prior[1].slice(prior[1].indexOf(label)).replaceAll(' ','').startsWith(batch)) return
    }
    found = row
  }
  return found
}
// 只有标题点名一张卡、正文明确要求并入同一交付时，才尝试核对原始派单。
const supplementHeading = /^【(?:[A-Za-z0-9_-]{1,32} +(?:(?:[01]\d|2[0-3]):[0-5]\d +)?)?(?:重启唤醒[＋+])?并案补充[｜|](T-[0-9a-f]{12})】/u
export function supplementTarget(text) {
  if (typeof text !== 'string' || text.length > 6000) return
  const head = supplementHeading.exec(text)
  if (!head || taskReference(text) !== head[1] || requestText(text) !== text ||
      /另建|另开|另派|另交|另做|另行|再交|再执行|新卡|新单|新任务|新增任务|拆卡|单独|独立(?:交付|报告|提交|处理)|分别(?:交付|提交)|撤回|取消原|返工|示例|样例|转述|(?:禁止|不要|不应|不用|不可|无需|请勿|不|勿)(?:并入|合入)|改派|不再续/u.test(text)) return
  const body = maskQuotes(text.slice(head[0].length))
  if (/(?:^|[\s。；，])(?:同时)?请(?:把|将)[^。；！？\r\n]{1,500}(?:并入|合入)(?:本次|本单|原单|原卡|原任务)/u.test(body)) return head[1]
}
export const potentialContinuation = title => resumeHeading.test(title) || restartHeading.test(title) || queueHeading.test(title) || supplementHeading.test(title)

// 仅从两端跳过分隔符。用未锚定的尾部正则会在大段空白上反复回溯。
function stripEdges(text, mark, both = true) {
  let start = 0, end = text.length
  if (both) while (start < end && mark.test(text[start])) start++
  while (end > start && mark.test(text[end - 1])) end--
  return text.slice(start,end)
}

export function verdictText(raw) {
  const text = stripEdges(String(raw ?? '').trim(), /[。.！!\s]/u, false)
  const named = taskReference(text)
  const trim = value => stripEdges(value, /[，,:：\s]/u)
  const parts = named ? text.split(named).map(trim) : [trim(text)]
  if (parts.length > 2 || (parts[0] && parts[1] && parts[0] !== '同意')) return
  const verdict = parts.join('')
  if (!/^(?:(?:同意)?(?:验收)?通过|验收合格|可以了|确认验收|accepted|approved|approve|accept)$/iu.test(verdict)) return
  return { named }
}
export function approval(cards, raw, replyId) {
  const verdict = verdictText(raw)
  if (!verdict || (!verdict.named && !replyId)) return
  const { named } = verdict
  const matches = cards.filter(row => {
    const d = row.deliveries.at(-1)
    if (!d || row.status !== 'review' || row.command) return false
    if (named && row.id.toLowerCase() !== named.toLowerCase()) return false
    return !replyId || d.messageId === replyId || d.evidence.includes('message:' + replyId)
  })
  if (matches.length === 1) return { action: 'accept', id: matches[0].id, deliveryId: matches[0].deliveries.at(-1).id }
}

export function roomAssignments(raw, mentioned, source = undefined) {
  const text = requestText(raw)
  // 精确使用群聊已解析的点名。长名字优先，避免 @Bot10 同时命中 @Bot1。
  const names = [...new Map(mentioned.map(bot => [bot.id, bot])).values()].sort((a,b) => b.name.length - a.name.length)
  const people = []
  for (const at of maskQuotes(text).matchAll(/@/gu)) {
    const begin = at.index + 1
    const bot = names.find(b => b.name && text.startsWith(b.name, begin) && !/[A-Za-z0-9_-]/u.test(text[begin + b.name.length] ?? ''))
    if (bot && !people.some(row => row.bot.id === bot.id)) people.push({ bot, pos: at.index })
  }
  if (!people.length) return []
  const stripPunct = s => stripEdges(s, /[，,：:、；;。\s]/u)
  const segments = people.map(({ bot, pos }, i) => ({
    botId: bot.id, part: stripPunct(text.slice(pos + bot.name.length + 1, people[i + 1]?.pos)),
  }))
  const head = stripPunct(text.slice(0, people[0].pos))
  const full = stripPunct([head, ...segments.map(s => s.part)].filter(Boolean).join('，'))
  const duty = /^(?:牵头|负责|协助|配合|主导|lead\b|assist\b)\s*/iu
  const goal = part => stripPunct(part.replace(duty, ''))
  const classify = part => {
    const target = goal(part)
    const plan = decide(target, source)
    if (target && part.startsWith('负责') && plan.kind === 'chat' && !QUESTION.test(target)
        && !ACK.test(target) && !/(?:[?？]|吗|什么|哪[个项些]|进度|如何|情况)/u.test(target)) {
      return { kind:'assign', title:target.slice(0,120), steps:[] }
    }
    return plan
  }
  if (segments.length === 1) {
    const entry = classify(segments[0].part || head)
    if (entry.goals) return entry.goals.map(goal => ({ ...goal, kind:'assign', botId:segments[0].botId }))
    return entry.kind === 'chat' ? [] : [{ ...entry, botId: segments[0].botId }]
  }
  const lead = segments.filter(s => /^(?:牵头|主导|lead\b)/iu.test(s.part))
  const explicit = segments.map(s => ({ ...classify(s.part), botId: s.botId }))
  if (lead.length === 1 && (explicit.some(r => r.kind === 'assign') || classify(full).kind === 'assign')) {
    const leader = lead[0].botId
    const shared = head || explicit.find(entry => entry.kind === 'assign')?.title || full
    return [lead[0], ...segments.filter(s => s.botId !== leader)].map(s => ({
      botId: s.botId, title: (goal(s.part) || shared).slice(0,120), kind: 'assign', parentBotId: s.botId === leader ? undefined : leader,
    }))
  }
  if (explicit.every(r => r.kind === 'assign')) return explicit
  if (classify(full).kind === 'chat' && explicit.every(r => r.kind === 'chat') &&
      !segments.every(s => duty.test(s.part) && !goal(s.part))) return []
  return segments.map(s => ({ botId: s.botId, kind: 'clarify' }))
}
