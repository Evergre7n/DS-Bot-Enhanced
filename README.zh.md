<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="DS Bot" width="260"></picture></p>

# DS Bot Enhanced

**面向 20+ 长驻智能体、跨多渠道模型 API 与原生本地 CLI 后端的 7×24 生产级多智能体协作桌面平台。**

[**Windows x64 · 下载 v18.45.121**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.45.121/DS-Bot-Enhanced-18.45.121-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.45.121/SHA256SUMS.txt) · [安装包被 Defender ASR 拦截时的免安装升级](docs/windows-release.md#upgrade-without-running-a-new-installer-strict-defender-asr)

[English](README.md) | 中文 · [修改台账](MODIFICATIONS.md) · [文档导航](docs/README.md) · [愿景](docs/vision.zh.md) · [已知问题](docs/known-issues.zh.md)

[![上游许可](https://img.shields.io/badge/upstream_license-Apache_2.0-green)](LICENSE) [![增强版原创增量](https://img.shields.io/badge/Enhanced-Banthropic_1.0-211F1C)](ENHANCED-NOTICE.md) ![上游基线](https://img.shields.io/badge/上游-Fei--Craft%2FDS--Bot-blue)

**DS Bot Enhanced** 是基于 [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot)（上游 `v0.3.10`，Apache-2.0）深度重构并独立维护的增强发行版，专为 **20+ 常驻智能体全天候（7×24）异构模型与原生 CLI 混跑协作** 场景打造。

上游版本适合轻量级对话体验，但在长周期、高并发的多智能体生产运行中，极易遭遇「私聊与群聊双人格分裂」、原生 CLI 工具僵死挂起、超长会话反序列化超时雪崩、高频状态轮询引发的前端界面卡死、Windows 高并发写盘 `EPERM` 锁冲突以及后台工具抢占桌面窗口焦点等顽疾。**DS Bot Enhanced 从宿主调度内核、异构 CLI 协议桥到 React 桌面渲染层进行了系统性加固**，将云端/自建大模型 API（含 1M 上下文推理集群与原生并行工具调用）与本机主流编程 Agent CLI 统一纳入高可靠自治编排体系。

## 核心优势与独有特性

- **真·单脑统一上下文与可配置物理隔离沙盒** —— 同一 Bot 横跨私聊、内部群 `@` 点名、同事派单回执与定时巡检共享**唯一序列化工作脑与原生会话线程**，彻底根治「私聊还在思考、群聊另起分身跑命令」的双人格竞态；同时支持隐私 Bot 与环境变量级物理隔离席位（`DSBOT_ISOLATED_SEAT_IDS` / `DSBOT_ISOLATED_SEAT_NAMES`），将面向外部不可信输入的席位与内部团队上下文硬隔离。
- **全栈异构本地 CLI / ACP 深度桥接与 20 槽位账号秒切** —— 除标准 Direct API 外，原生深度打通 **Codex CLI、Claude Code、Antigravity（Gemini CLI）、ZCode、MiniMax Code、Grok Build（原 Cursor CLI）、OpenCode** 等本地编程 Agent 运行时：
  - **会话级严格隔离的受管 stdio MCP 团队桥**：即使本地 CLI 原生不支持 HTTP MCP，也能无缝获得建席、派单、群聊协同等完整团队编排工具；内置确定性 `dsbot_<8hex>` 会话级工具命名与活跃回合校验门禁，彻底根除多席位共享同一代码仓目录时的跨会话工具串号；
  - **20 槽位多账号瞬时热切换**：支持在界面内一键保存、清理与秒级热切换多达 20 个 Antigravity 登录账号槽位，无需重启团队即可平滑接力配额；
  - **全通道模型目录一键热刷新与百万上下文同步**：支持一键无损刷新全部 API 渠道与本地 CLI 可用模型及推理档位（`platform-refresh-models-outbox.json` / 设置界面）、动态同步桌面端 `model-catalog` 上下文窗口（最高达 1M+ tokens），并在全量保留团队工具的前提下自动压缩超长描述以兼容各通道 Schema 上限。
- **7×24 不死自愈运行时、后台告警队列自动合并与抗失忆压缩契约** —— 面向无人值守长跑构建多层抗熵增护栏：
  - **后台接警队列原位自动合并与存量积压自愈折叠**：席位繁忙期间到达的 `platform-alert-outbox` 实时监控/巡检告警自动在队列内原位合并为 **1 条** 结构化汇总待办（严格复用首条待办 ID 与排队优先级时间戳、高危 `critical / P0` 告警 100% 置顶、重复同文告警折叠为 `[重复 ×N]`、16 KB 安全封顶，并在会话打开时自动将历史多条积压收拢为 1 条），绝不触碰真人消息、同事点对点消息与日历定时任务；
  - **宿主级会话工具熔断器与零密钥枚举遥测**：按 `(conversationId, toolName)` 实施 60 秒滑窗 3 次外部瞬态失败自动熔断（`45s OPEN` → `HALF_OPEN` 单飞探测），阻断异常循环重试烧毁 Token；核心汇报、告警、同事通信与定时工具 100% 永久豁免，配合默认拒绝（Fail-Closed）枚举遥测（`logs/tool-telemetry.jsonl`）确保零 Prompt/密钥原文落盘；
  - **五槽位抗压缩硬指针留存与零前缀污染段落尾重锚定**：上下文压缩强制按五大槽位保留活跃禁令、精确硬指针（任务 ID、`path:line`、SHA-256、字节数）、已证伪路径与未决风险信号，并在压缩边界静态注入两行 `[Segment Tail Re-Anchor]`，在不产生任何每轮 KV Prefix Cache 失效的前提下根治长程压缩失忆；
  - **权威 ACP 存活心跳、臃肿会话自动轮转与 Windows 原子落盘强化**：通过受硬上限（`authoritativeCapMs`）约束的 `_zcode/turnState` / `usage_update` 存活心跳与 `>4 MB` 尾窗见证安全跨越超长推理、大文件隐形增量流与后台自动压缩静默期；原生支持 ZCode / MiniMax `240K+` 臃肿会话自动轮转与零进展忙锁多级退避重放，消除良性回执 100K-token 冗余重试风暴，配合 Windows `state.json` 60 次随机抖动原子替换与托盘 **完成当前回合后安全退出** 确保零丢单。
- **零卡顿 React 19 + `RamDeck` 桌面前端、智能步骤合并折叠与增强文件胶囊** —— 针对 20+ 活跃席位与数百轮长会话深度优化渲染链路：
  - 引入 `WeakMap` 席位名册等值选择器、单对话流共享 rAF `MutationObserver`、主题与标题栏采样幂等短路（消除每 1.5 秒一次的全局样式重算、GPU 读回与 Electron `AXTree` IPC 风暴）、`FreezeGate` 切席防白屏门闩，以及跨后台累积与切席瞬间的 **连续工作步骤智能合并折叠**；
  - **增强型文件链接胶囊**：对话内本地文件与代码行号胶囊支持右键快捷菜单（在文件资源管理器中定位、默认程序打开、复制规范路径等）、无 Worker 直连防卡死文件上传及剪贴板截图直传增强。
- **零抢焦点无头电脑操控与多主帅抢占调度** —— 支持多主帅（Main Bot）高优抢占、运行中实时插话转向与 `/side` 旁路提问；Windows 电脑操控（`cua-driver`）在 `background` 级别下强制拦截一切前台抢焦点操作、默认最小化无头拉起进程，并对盘符与斜杠路径做规范化授权继承，确保后台智能体群在同机办公时全程静默零黑窗、零弹窗打扰。

## 任务看板

从左侧「任务看板」查看整个团队，也可在私聊或群聊里查看相关任务。选择 Bot，填写目标和验收条件，预览后确认派发。接单 Bot 登记后开始工作。卡面显示标题、负责人和进度，详情保留来源、依赖、交付证据和历次验收意见。

任务登记后，空闲的 Bot 会在安全步骤结束后按分数接续仍可执行的工作。打开任务详情可查看下一步、等待原因和复查时间。部分步骤受阻时，其他独立步骤仍可推进。明确暂停、等待授权和外部条件继续生效。旧任务须先核实原指令、当前权限和交付版本。

看板检查、登记和提示本身不调用模型。实际续办与验收可能使用对应 Bot 的模型额度。原派单方负责审核同事交付，只有配置过的归口负责人才能协助协调。

每个 Bot 都用本席看板工具读卡、登记并在执行回合正常结束时核对进度。点 **待补报** 查看缺进度或缺交付的原卡。负责人下次在原会话正常唤醒时会收到提示。平台不会为此追加模型调用或重新派发。

待接单时，详情里的「未读请求失效时间」表示请求最晚能在收件箱里等到何时，与任务的截止时间分开显示。时间线和历次交付都可以翻页。查看旧交付后，请先回到最新交付再验收或打回。

看板按综合分从高到低排列，重要度占 60%，紧迫度占 40%。点击任务详情中的「综合分」可以看计算过程，单独改动 0 到 100 的分数，或恢复 Bot 评分。临近截止时间时，紧迫度自动提高。Bot 可以在记录计划、进度或交付时一并评分。出现分数更高的可执行任务时，Bot 会保存当前步骤，等本轮已跟踪的工具返回后再切换。筛选区的排序选项只改变你的视图。

你交办的任务，负责人提交证据并完成所有必需项后，可以自行标记完成。时间线显示「Bot 自行完成」。你仍可以从已结束任务中打开原卡并打回返工。Bot 之间的派单仍由原派单方验收。打回时填写原因，原负责人在同一卡上继续。暂停和取消只针对选中的任务。若尚不能安全停下，卡片会显示待确认。到期和进展提醒只在界面显示，不主动唤醒 Bot。

仅用消息作证据时，Bot 须给出实际结论。如果旧交付的摘要只有回执，详情会提醒你验收前核对引用消息。测试收件等任务可以明确要求原样回复指定回执。

同事私聊和群里点名都可以通报核查时的状态、已测比例和用量。通报中另有交办的，请写清下一步要做什么。Bot 正式私派可直接标记为任务。

## 中断任务与简短交办

工作刚被打断时，回到同一个私聊发「继续」「请继续」「接着做」或「继续工作」。平台会根据上一轮记录找到被打断的工作，保留原派单方和进度。多张卡同时打开时无需先找卡号。若系统自动重试时还未执行操作就失败了，平台会沿原会话查找中断位置。同事打回的任务也能在原卡继续，保留之前的交付和验收人。同一项私聊派单多次被重启打断时，系统会核对原始要求和每次接单记录，在原卡上继续未完成的步骤。已暂停、已撤销或仍需批准的操作会保留原状态。

私聊派单后需要补充证据时，派单 Bot 可用「【并案补充｜原卡编号】请将补充证据并入本次报告」这样的格式。把原卡编号换成详情里的完整编号。核对双方身份、原始派单和当前会话后，补充内容会记在原卡上。需要分别验收的工作请另行明确派发。

如果私聊派单中断，打开任务详情时能看到仍在接单 Bot 收件箱里排队的恢复请求。任务恢复执行后才离开「阻塞」列。Bot 更新清单时能直接看到尚未勾选的步骤和未通过的必需子任务数量。

重启后，宿主仍优先处理真人请求、主 Bot 和当前会话。同一优先级中，刚中断的工作和排队消息会先于只剩历史记录的会话接受核对。

恢复本地会话时，旧回复和工具记录不再混进新回复。对已保存的 Antigravity 异常记录，原私聊会显示“疑似历史回放”。点击可展开旧正文。标注的时间是回放记录写入的时间，原消息和本轮的新内容保留在各自的位置。

打回任务时，返工说明和交付摘要的上限统一为 6,000 个 UTF-16 单位。粘贴的说明过长时，看板会保留原文并显示长度，缩短后即可提交。

在私聊里，你的新消息会优先处理。如果这时 Bot 只是在读卡验收，等它空闲后，看板会把同一份交付交还原验收人复核。已暂停、已停止或工具结果不明的任务会保留原状。恢复验收不会自动点通过，也不会重新派发原任务。

重启后可以直接编辑未发送的内容。打开会话时，DS Bot 会在后台核对上次发送的状态。只有你再次发送才会重试，原样重试沿用原请求编号。核对期间改过文字、附件或收件范围，迟到的回执不会清空新内容。

如果宿主退出时来不及写回状态，重启恢复和下次正常唤醒时会核对原会话、回合和输入。确认中断且没有新操作的任务显示为「受阻」。核实的续办进入执行后沿用原卡，已完成的步骤保留。

当看板能匹配到重启时保存的原回合，且尚未核实续办时，卡片显示「恢复待核」。如果 Bot 在退出前已成功提交，平台会核对原卡号、交付编号和工具回执。核实后只回复交付状态，验收仍归原派单方。

描述具体故障后写“修一下”可直接建卡。只有简短指令、对象不明时，Bot 先澄清。处理受阻任务时，工具会提示先核对原因，确认恢复后再提交进展。清单尚未完成时会列出缺少的步骤编号。

返工会沿用原卡发送。看板工具会分别说明返工请求是否已发出、回执是否已保存。如果回执未确认，先核对原卡和接收方。必需子任务停止或取消后，主卡详情会提示派单方复核。只有原派单方明确说明原因，才能将该子任务改为非必需。

私聊里催办队列中的任务时，看板会按原请求编号、交付目标和范围核对原卡。如果派单方已在催办送达前验收，且历史记录能证实只是重复催办，原来的催办卡会退出待补报。搜索旧卡号仍可查看记录，并从详情打开已验收的原卡。

## 会话附件

拖入、粘贴或选择文件时，只有当前会话的输入框可以接收。切换会话时如果收件方尚未确定，文件不会附加。等目标会话显示后再添加一次。

升级前未发送的普通附件缺少接收时的会话标记，首次打开时放入「暂存附件」。打开列表可逐项选择「加入本会话」或「移除」。留在暂存区的文件不会上传或随正文发送。已提交、等待回执的发送请求保留原来的收件范围和请求编号。

## 同脑同上下文

例如，你私聊告诉分析员「本周只统计已付款订单」。随后在内部群里 @分析员 做周报，同事再把退款数发给它。到定时汇总时，分析员可以沿用先前的统计口径和收到的退款数。你回到私聊问「这次扣了多少退款」，仍由同一个分析员接着处理。

| 场景 | 上下文如何延续 | 结果出现在哪里 |
| --- | --- | --- |
| 私聊、内部群点名 | 同一 Bot 在当前会话段使用主会话处理输入 | 私聊回复留在私聊，群回复回到原群 |
| 同事派单、回执 | 请求和结果进入接收方的同一上下文，调度队列保留任务归属 | 按原请求返回，工具调用记录可查 |
| 定时任务 | 发给该 Bot 当前会话的任务沿用已有上下文 | 按任务的投递目标和汇报设置显示 |
| 真人插话 | 后台任务可以让出执行权，续跑时按原回合匹配工具结果 | 沿用原任务的接收范围 |

**共享范围限于同一个 Bot。** 设为隐私的 Bot、指定隔离的 Bot 和包含这些成员的群聊保留独立上下文。独立后台任务也保留自己的会话链。上下文仍受模型窗口、压缩和换段影响。管理员可用 `DSBOT_ISOLATED_SEAT_IDS` 或 `DSBOT_ISOLATED_SEAT_NAMES` 配置隔离名单，多个值用逗号分隔。

### 实现与验证

- [会话归属](ds-bot/src/host/store.js)决定哪些消息可合并。[群聊](ds-bot/src/host/groups.js)、[同事消息](ds-bot/src/host/delivery.js)和[定时投递](ds-bot/src/host/channel.js)负责路由。消息的执行顺序、模型可读范围和聊天窗口显示范围分别判断。
- [Direct API](ds-bot/src/host/dsh-compat/job-audience.js) 按统一标记选择模型可见的历史。[本地接入](ds-bot/src/host/local-agents/adapter.js)在同一活动会话段复用原生线程。需要配套运行时的功能已包含在 Windows 增强版中。
- [八路回归测试](ds-bot/test/v18-43-true-single-brain-and-audit-index.test.js)覆盖 Direct API、MiniMax Code、Codex、Antigravity、ZCode、DSH、Grok Build / Cursor 和 OpenCode，专项测试集同步覆盖[卡死自愈与降噪](ds-bot/test/v18-45-stall-and-debloat.test.js)、[Grok Build 通道集成](ds-bot/test/v18-45-3-grok-build.test.js)、[前端零卡顿与防白屏](ds-bot/test/v18-45-4-frontend-freeze.test.js)、[臃肿会话自动轮转与 Windows EPERM 持久化加固](ds-bot/test/v18-45-5-consolidated-fixes.test.js)、[会话级 MCP 身份严格隔离](ds-bot/test/v18-45-15-mcp-session-isolation.test.js)、[工作步骤智能合并折叠与多席驻留](ds-bot/test/v18-45-16-agy-stability-and-smart-step-fold.test.js)、[权威 ACP 存活心跳、工具熔断器与五槽位抗失忆压缩](ds-bot/test/v18-45-17-host-5items-and-acp-keepalive.test.js)、[后台告警队列自动合并与 ZCode 忙锁退避](ds-bot/test/v18-45-18-alert-coalesce-and-zcode-busy.test.js)、[冷启动秒开与持久化头缓存](ds-bot/test/v18-45-20-cold-start-instant-open.test.js)、[单飞 ACP 抢占隔离](ds-bot/test/v18-45-22-acp-preempt-settle-and-busy-guard.test.js)以及[熔断代际隔离、交互交回前台与顶栏 TDZ 守卫](ds-bot/test/v18-45-23-breaker-epoch-liveness-pulse-and-usage.test.js)。

[完整工程修改台账](MODIFICATIONS.md) · [Windows 发行与安全退出指南](docs/windows-release.md) · [发行说明与校验值](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.45.121)

![和 Chief 说一句话，它就把 bot 和群聊建好](docs/images/team.zh.png)

## 安装

1. 从同一版本下载安装程序和 `SHA256SUMS.txt`。安装包未签名，打开前请核对 SHA-256。
2. 安装到当前 Windows 账户。开始菜单和桌面的快捷方式均为 **DS Bot Enhanced**，已内置 Electron、DSH 和增强插件。
3. 打开设置接入模型。增强版与原版使用独立数据目录。需要复制已有团队时，再选择导入。

卸载前请从托盘退出。卸载会保留数据和工作区。本次提供 Windows x64 安装包，其他平台可使用源码。npm 上的同名 `ds-bot` 包不包含本仓库的增强改动。

**Docker（NAS、Linux 服务器）**

见 [`docker/README.md`](docker/README.md)。

## 配置

首次启动后，给 Chief 发一条消息，说明需要哪些 Bot、各自的工作和群聊成员。

### 网页搜索

DS Bot 会把 `auto` 搜索 provider 选为整个 profile 的后端。禁用 `web-search-auto` 时，也要为该 profile 选择另一个已注册的搜索 provider。详见[网页搜索说明](ds-bot/README.md#web-search)和[恢复步骤](docs/known-issues.zh.md#关掉web-search-auto后所有会话的网页搜索都失败)。

## 功能

### Bot

在详情页选择模型和推理强度，查看用量并管理记忆。

每个 bot 可以单独设置工作文件夹和权限，换文件夹直接和它说一声就行。它干活时你可以随时插话，或者输入 `/side` 开侧边对话顺手问一句而不打断它；它也能在回复里直接画图表、表格和表单，或者跑定时任务。侧边栏里还可以把 bot 和群聊按工作收进分组。

![bot 详情页：模型、记忆、用量](docs/images/details.zh.png)

### Main bot

这个 bot 作为你的 chief，它拥有非常高的权限，可以管理其他 bot 和群聊。第一次进入 ds bot 时，默认会有一个 main bot 叫 Chief。你可以直接和它对话，让它引导你完成配置。

总之，有问题，找 main bot。

### 群聊

ds bot 拥有群聊功能。群聊是非常好的多 bot 协作方式，但它会带来非常明显的费用问题。ds bot 为此特意做了优化：在一个群聊中，你需要设置一个管理员。你的消息默认由管理员回复，它会帮你调用其他 bot。你也可以直接 @ 你需要沟通的 bot，它会直接回应你。想让 bot 参考另一段对话，点输入框的 + → 引用对话就行。

任何 bot 都可以用 @ 把活派给其他 bot，接活的 bot 自己去做，做完把结果发回群里。群聊有自己独立的记忆和工作文件夹，群外的 bot 看不到。做大任务时，群聊可以设定目标（Goal），由管理员先和你对齐完成标准，再拆成阶段分给成员，逐段验收推进。

![群聊：管理员 Chief 把活派给写手和程序员](docs/images/group.zh.png)

### 隐私 bot

如果有些私密工作你只想和一个 bot 聊，可以在它的设置里打开隐私，并给它设一个独立的工作文件夹。其他 bot 读不到它的文件夹、记忆和聊天记录，它向其他 bot 发消息或写外部文件也必须先经你批准。就算删掉它，原来的内容也会继续受保护，直到你在设置里手动解除。

要注意，隐私 bot 不能作为 main bot，也不能进群聊。这道隔离只防团队里的其他 bot，不是系统沙箱：如果给了它终端命令或联网权限，它仍然能读写系统文件或联网，模型服务商也会收到对话内容。

### 本地 Agent

你电脑上已经在用的编程 Agent CLI（**Claude Code、Codex CLI、Antigravity / Gemini CLI、ZCode、MiniMax Code、Grok Build / Cursor CLI、OpenCode** 等）可以直接接入当 Bot 使用。新建 Bot 时选择本地 Agent（或在设置里切换），即可复用 CLI 自身的登录态、套餐与模型，同时照常参与私聊、群聊、派活和记忆。

在 **DS Bot Enhanced** 中，宿主内置了受管本地 stdio MCP 桥接器，使原生不支持 HTTP MCP 的本地 CLI 也能完整获得建 Bot、派活、群协作等团队工具，并自动同步桌面模型目录、上下文窗口、推理档位与多账号槽位（注：本地 Agent 仍使用其自带的文件与终端工具集，不共享 Direct API 专属连接器；切换运行引擎会开启新的对话分段）。

### 浏览器

每个 bot 有自己独立的浏览器，登录状态互不干扰，也支持从文件或本机浏览器导入 Cookie。在 设置 → 浏览器 里开启操作插件后，bot 可以自己打开和操作网页；发帖、上传、下载、删除需要你批准，遇到登录、验证码或付款会发卡片交给你处理，你随时可以接管再交还。

浏览器功能仅桌面应用和 dsh Desktop 可用（dsh Web 没有），且只有桌面应用在退出后会保留网页登录状态、支持导入 Cookie。Windows 上 Chrome 和 Edge 开启了 v20 加密的新 Cookie 无法直接读取，需要先用浏览器扩展导出成文件再导入。

### 电脑操控

在 设置 → 电脑操控 里打开开关后，bot 可以在你允许的范围内操作电脑上的应用。你可以给每个 bot 单独设档位（只看、后台操作、可以动前台）和允许使用的应用，操作时屏幕顶部有指示条，随时能暂停或接管；系统设置、密码管理这类应用永远不会交给 bot。

所有 bot 和你共用同一个桌面，同一个应用或前台鼠标同一时间只能有一个 bot 用。Windows 上 Chrome、Electron 这类应用在后台常收不到点击和输入，需要设为“可以动前台”，且无法操作管理员权限的应用；macOS 需要 14 及以上并开启辅助功能与屏幕录制权限；Linux 支持 X11，Wayland 受限。

### IM

在 设置 → IM 里，可以把 bot 或群聊连到微信、飞书、钉钉、企业微信、QQ、Telegram、Discord 或 Slack。配对账号后就能在聊天软件里直接对话、在群里 @ 机器人、回复提问卡和审批卡，电脑不需要公网地址或开放端口。

只有你的电脑开着、ds bot 在运行时才能收发消息。微信只支持和扫码账号私聊，不支持群聊；微信和 QQ 受平台限制，只有在你发消息后的一段时间内能回复，超时后你在聊天软件里再发一句就能恢复。微信、QQ、钉钉没有卡片按钮，直接回复数字编号来选择；出于安全，密钥卡不能在聊天软件里填。

### 连接器与能力

在 设置 → 连接器 里，可以登录 GitHub、Gmail、QQ 邮箱、163 等邮箱和远程 MCP 服务，也能从 Claude Desktop、Cursor、VS Code 导入已有配置。凭据保存在 ds bot 的密钥里，bot 看不到明文，写的邮件默认也要你确认后才发。

在 设置 → 能力 里，可以管理团队共享的 MCP 服务、技能和能力包，并在每个 bot 的设置里按需开启；bot 自己添加的本地命令需要先经你批准才能运行。

### Office 文件

bot 可以直接创建、检查和修改 Word（`.docx`）、PowerPoint（`.pptx`）和 Excel（`.xlsx`）文档，还能把页面渲染成图片来检查排版。桌面应用已经自带完整的运行环境，开箱即用；dsh Web 没有打包这套环境，只能检查和修改已有文档，从零建文件和渲染页面需要用桌面应用或 dsh Desktop。

### 用量

在 设置 → 用量 里，可以按时间、按 bot、按模型查看 Token 用量。

![用量页](docs/images/usage.zh.png)

## 数据

增强版桌面应用使用独立的本地数据目录。插件版将数据保存在 DSH 主目录的 `bot/` 和 `sessions/` 中。卸载会保留用户数据。使用联网模型时，请求内容会发送给所选服务。

## 开发

插件源码在 [`ds-bot/`](ds-bot/)。配置项和内部结构见 [`ds-bot/README.md`](ds-bot/README.md)，开发、测试和协作方式见 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md)，版本变化见 [CHANGELOG.md](CHANGELOG.md)。

## 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：ds bot 建在 dsh 的插件系统上。每个 bot 都在 dsh 会话里工作，用的是 dsh 的工具和模型。
- [esbuild](https://esbuild.github.io/)：用来打包插件的界面代码。
- 感谢下面这些项目公开的设计思路。ds bot 参考了它们的思路，没有使用它们的代码：
  - [AgentMemoryRepo](https://github.com/AgentMemoryRepo/agentmemoryrepo)：bot 记忆的 Markdown 格式。
  - [OpenAI Codex](https://github.com/openai/codex)：压缩时把用户原话留在摘要旁边，以及搜索聊天记录用的消息锚点。
  - [OpenMausBot](https://github.com/milind-soni/OpenMausBot)：群聊轮流发言和 @ 接力。
  - [Hermes Agent](https://github.com/NousResearch/hermes-agent) 和 [Hermes Bot Mode](https://github.com/NousResearch/Hermes-Bot-Mode)：每个成员在每个群里一个会话，以及交接时带上用户之前的原话。
  - [OpenCode](https://github.com/sst/opencode)、[goose](https://github.com/block/goose)、[pi](https://github.com/badlogic/pi-mono)、[Gemini CLI](https://github.com/google-gemini/gemini-cli)：长对话什么时候压缩，交接笔记写哪些内容。
  - [obelisk](https://github.com/tommy0103/obelisk)：用 SQLite 全文索引搜索聊天记录。
- 每一位试用 ds bot、提问题、报 bug 的人。

## 许可

上游项目沿用 [Apache License 2.0](LICENSE)。Evergre7n 的增强版原创增量采用 [Banthropic 1.0](LICENSE-Banthropic.zh-CN.txt)（[English](LICENSE-Banthropic.txt)）。详见[授权范围与署名](ENHANCED-NOTICE.md)、[修改台账](MODIFICATIONS.md)及[上游与第三方声明](NOTICE)。既有授权继续有效。按“原样”提供，不附带任何担保。

## 声明

ds bot 是独立的社区项目，**不是 DeepSeek 官方产品**，与 DeepSeek 没有隶属、认可或赞助关系。“DeepSeek”“DeepSeek Harness”等名称是各自所有者的商标，这里只用来说明本插件和什么一起用。

bot 会消耗你自己的模型额度，也会按你的要求读写文件、运行命令。重要的操作请自己检查。
