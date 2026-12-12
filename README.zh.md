<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="DS Bot" width="260"></picture></p>

# DS Bot Enhanced

**面向 20+ 长驻智能体跨多后端混合接入的 7×24 协作增强版**

[**Windows x64 · 下载 v18.44.0**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.0/DS-Bot-Enhanced-18.44.0-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.44.0)

[English](README.md) | 中文 · [修改台账](MODIFICATIONS.md) · [文档导航](docs/README.md) · [愿景](docs/vision.zh.md) · [已知问题](docs/known-issues.zh.md)

![许可](https://img.shields.io/badge/许可-Apache_2.0-green) ![上游基线](https://img.shields.io/badge/上游-Fei--Craft%2FDS--Bot-blue)

本仓库基于 [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot)（Apache-2.0）构建并独立维护，专为 **20+ 长驻智能体同时接入多渠道模型与原生 CLI 后端** 的全天候协作场景打造。重点补齐了异构后端混跑时的协议兼容、流式断连自救、额度熔断与跨重启无损续接，并实现多主帅优先级调度、30 槽位瞬时切换、私聊与群聊双向记忆热同步及本地隐私加固。本项目与上游原作者团队无隶属或背书关系。

---

## 核心增强与修复全集

### 一、多渠道后端接入兼容与容灾修复

- **第三方 OpenAI / Anthropic 兼容推理路由**：
  - 修复未声明静态 `reasoning.efforts` 的推理模型在分段交接（`parts.js`）与上下文管家决策（`steward.js`）中默认深度思考耗尽 `8,192` 输出上限导致截断的缺陷；交接上限提升至 `16,384` tokens（输入预算按 `480k` 字符安全截断）并默认请求 `low` 思考强度，遇不支持该参数的非思考模型自动剥离参数无感回退；支持末次截断完整章节抢救与双通道 JSON 决策提取。
  - 修复长程多步工具回合偶遇网关瞬态报错（`PI_AI_ERROR` 上游超时、`502/503/504`、`ECONNRESET`）直接中断整轮任务的问题，新增最多 `3` 次指数退避（`5s → 12s → 25s`）原步自救重试；针对瞬态 `429`（`RATE_LIMIT` / 无可用健康节点）新增路线级 `15s → 30s → 60s` 冷却重试；新增全局 `normalizeToolCallStream` 归一化守卫，防止 OpenAI SSE 转换器漏发首帧或发送空 `id: ""` 冲掉工具调用 ID 引发 V4 落盘 `SessionFormatError` 毒丸死锁。
- **Antigravity CLI 原生 ACP 后端（`local-antigravity`）**：
  - 新增双账号槽位（Slot A / Slot B）Windows DPAPI 加密存储、一键热切换与 `429 RESOURCE_EXHAUSTED` 自动序列化故障转移（空闲进程即时轮转、在途繁忙进程待回合结案后平滑退役，跨账号无缝桥接会话，OAuth 令牌刷新保持身份 ID 稳定）。
  - 修复确定性会话（`deterministicKey`）闲置关闭重开时重复拉取 MCP 工具目录导致超时的缺陷，支持安全复用已验证目录缓存；按唯一 `live.contextKey` 隔离 Windows 确定性命名管道并在残留句柄碰撞（`EADDRINUSE`）时自动无感降级为随机管道；将全量 44 个团队 MCP 工具声明超紧凑压缩至 `~15 KB`（单工具 `<1.1 KB`，完整保留全部参数名/类型/枚举/必填约束并优先锁定核心工具），彻底免疫 Antigravity CLI 刷新切桥双服叠加触发的 `~20 KB` 大工具淘汰；新增零进展（`noActivityYet`）阶段网络抖动最多 2 次指数退避重试（`2.5 s → 6 s`，严排 `429`/鉴权与已产出内容回合）以及每 6 小时限频回收超过 24 小时孤儿 `dsbot_<8hex>` MCP 缓存目录；修复 `gemini-4-hydrogen` 在多步工具回合运行中途改名/改资料触发 `NATIVE_CONTINUATION_UNVERIFIED` 断流的问题（暂缓至 `idle` 首步送达）；修复 `danger-full-access` 下 `accept-edits` 映射与按席位隔离/共享工作目录逻辑。
- **Cursor CLI 原生 ACP 后端（`local-cursor-cli`）**：
  - 修复回合中途流式连接重置（`RetriableError: [aborted/canceled/unavailable]`）及 `session/prompt` 直接抛出的传输异常（`ECONNRESET`/5xx）导致的半截断流故障，校验已结案工具状态后自动注入恢复提示续传，双重失败不落残缺回复；临时偏好目录完整保留 `authInfo` 与模型缓存并软链共享 `acp-sessions`。
- **ZCode CLI 原生 ACP 后端（`nativeZcode`）**：
  - 放宽 Windows 模型切换与思考档位协商超时至 `90 s` 并支持瞬态超时重试；当前思考档位已匹配时幂等跳过冗余 `setOption`；新增瞬态连接中断（`ECONNRESET`、`Cannot connect to API`、`ERR_INVALID_STATE reader dead`、`5xx`）最多 2 次指数退避（`2.5 s → 6 s`）安全自救（0 进度原样重发、中途断连发续接提示，严排 `MODEL_TLS_VALIDATION_FAILED`/额度/鉴权与在途工具）；提供可选无头桥接器，在内存态同时屏蔽 `config.json` 与 `installed_plugins.json` 重型桌面插件而不改动磁盘原文件，消除数十个冗余插件子进程与 `conhost.exe` 对 Windows 桌面堆的消耗。
- **MiniMax Code CLI 原生 ACP 后端（`nativeMiniMax`）**：
  - 穿透通用 `ACP_UPSTREAM_ERROR` 壳码精准识别套餐额度触顶（`2056`）并归入 `LOCAL_AGENT_QUOTA` 立即挂起止损，消除多轮无效紧循环重试；为瞬态断流（`terminated`）、上游 `500/502/503/504` 以及零进展瞬态会话忙（`ACP_SESSION_BUSY`）新增最多 2 次指数退避（`2.5 s → 6 s` / `3 s → 6 s`）安全自动恢复（0 进度原样重发、回合中途断连发续接提示、严格排除 `2056`/内容审查/鉴权错、中段会话忙与未结案在途工具）；补齐受管单选问卷表单回读校验。
- **Codex CLI 原生 app-server 后端（`local-codex-cli`）**：
  - 直连原生二进制并启用 `directSpawn` 与 Windows Sandbox Service 兼容，传入 `-c notify=[]` 抑制桌面回合结束通知弹窗，自动注入 `DSBOT_HEADLESS_SUBPROCESS=1` 抑制后台子进程窗口；自动探测系统/本地代理并强制将回环地址纳入 `NO_PROXY` 以保证本地 `LoopbackMcp` 与门闩服务直连；将项目范围回环校验服务移入独立 `worker_threads` 线程并经 `SharedArrayBuffer` 原子同步，消除高并发状态落盘时的主线程事件循环阻塞超时，同时支持工作区子目录、未创建目标子路径与显式绑定根目录 `workdir` 校验；精准区分可恢复的 `PreToolUse` 清单下发/防扫重定向与致命策略拒绝，支持纯 `commentary` 阶段回复兜底与 `180 s` MCP 工具超时；当全局 `config.toml` 配置的模型或 `ultra` 思考档位不兼容时自动回退至服务端默认可用模型与 `defaultEffort`，并在探测与恢复异常分支立即回收闲置子进程，剥离宿主供应商密钥环境变量防泄漏。
- **全后端自定义上下文窗口 + 桌面端档位自动读取、单段会话无缝切后端与门闩降频（`v18.11` / `v18.12`）**：支持为全部 4 类后端接入方式及单模型/单席位配置可选上下文窗口（`128K`、`256K`、`1M` 或 `4,096–10,000,000`），并自动读取 Codex / MiniMax / ZCode / Cursor / Antigravity 各桌面端配置给定的真实上下文档位与压缩阈值（不再用 `380K` 顶棚截断桌面档位或显式自定义窗口，且在 Codex CLI 透传 `config.model_context_window`）；跨后端/换模型时在私聊与群聊中**保持同一个连续 DSH 会话不拆段**，仅在底层温和切换引擎并桥接近期上下文，长会话优先原地压缩（物理日志保险丝放宽至 `40 MB / 24,000` 事件）；同时将 CLI 空闲保活延长至 `60 min`、补齐同受众持久化续接与常规同事回执共享持久池，彻底消除每条同事消息裂变新 CLI 会话导致的门闩高频重锁风暴。
- **跨受众上下文连续性、全 Harness 工具桥接与稳定化（`v18.14`—`v18.32`）**：
  - **跨受众汇报投影与暖池复用**：为周期定时任务派生稳定 `schedule:task:<id>` 受众键，并将同事回执/巡检轮调用的 `report_to_user` 与公开汇报投影回 `'human'` 受众及暖态本地 CLI 会话；独立池化空闲同事派单 CLI 会话（`:pool:peer-requests`），自动侦测外部 CLI 配置文件 `mtime` 变更（`externalHarnessConfigStamp`），并为 Direct API 深思考压缩提供 `medium` 预算收敛与 `max-tokens` 自动降级重试（`executeCompactionSummaryWithFallback`）；修复本地 CLI 刚压缩或闲置时上下文面板虚高显示 `100%` 的缺陷。
  - **全本地 CLI 浏览器与桌面接力桥接**：为全部本地 CLI/ACP 后端自动桥接内置 12 个 `browser_*` 工具与 `computer_handoff`（隔离/只读席位默认物理屏蔽），并将紧凑工具槽位提升至 56/64；跨全部 ACP 后端推广零进展 `ACP_SESSION_BUSY` 与 ZCode `model_request_failed` 指数退避自救。
  - **Antigravity 持久 MCP 命名管道、`memory-tidy` 限流轮转与跨 Harness 目录隔离探测（`v18.32` / `v18.42`）**：对确定性持久管道（`DSBOT_MCP_PERSISTENT_PIPE=1`）禁止闲置自杀，跨全部 ACP 后端注入宿主 PID（`DSBOT_MCP_HOST_PID`）精准回收孤儿桥进程，遇到 `failedCount > 0 && hostCalls === 0` 假死桥自动清缓存退役，根治连续 `NATIVE_MCP_ACTION_UNCONFIRMED`；`memory-tidy.js` 引入单次 `<= 80` 条 / `<= 32 KB` 切片（`selectTidySlice`）、4 小时作用域级失败退避与轮转游标，彻底消除超大记忆文件超时造成的全局队头饥饿；`v18.42` 为全部按上下文隔离子进程的 ACP 后端（ZCode / MiniMax Code / OpenCode / Cursor）将顶级 `listModels()` 目录探测收口到一次性隔离 worker 并在 `finally` 严格发 `session/close` 后退出，彻底消除外部配置变动重探时的 `cwd !== scope.dir` 拒绝（模型目录丢失）与顶级探测进程泄露，同时联动 `AntigravityEngine.clearModelCache()`、在瞬态重探失败时保底旧目录并记入 `diagnostics.jsonl`、自动清理 `dsb-probe-*` 临时目录。
- **Loopback MCP、连接器与跨后端重启续接**：
  - 放宽慢冷启动下 Loopback MCP 工具目录等待窗口，并为 `mcp-stdio.js` 增加空闲死管道自检退出以防止常驻守护进程下累积孤儿桥进程；`replaceFile` 与门闩快照读取支持 Windows `EPERM` / `EBUSY` 并发文件锁退避重试；宿主重启后自动分层并行认领恢复未结案回合（`resumeAll`）；外部 MCP 连接器握手超时按 `15–60` 分钟指数退避并优先挂载本地 stdio 连接器。

### 二、多主帅调度与同事消息防串台修复

- **多主帅（Multi-Main-Bot）逐条可选插队抢占**：所有主帅席位可在 `message_bot` 与 `post_to_group` 中按消息显式传入 `priority: true`，排在普通同事消息与定时任务之前、真人直接消息之后，在安全步边界触发让路并带 3 回合防饿死上限。
- **真人对话保护与插话（Steer）修复**：阻止后台同事 `message_bot` 抢占插入正在进行的人类公开回合（防止发给同事的内容串入真人窗口或挤掉待答 `ask_user` 选项卡）；修复非人类回合转向时 `REPLY_KIND` 未定义异常；持久化跨重启 `openWork` 委托摘要并在 `statusOf` 中显式提示待回传欠账；在启动恢复完成后及运行期每 `5` 分钟自底向上自动对账回收既无活跃回合、无排队投递也无活跃后台任务的断链孤儿 `works`（带 `15` 分钟安全缓冲窗），消除侧边栏「等待交回」假死与 `botBusy` 误判。
- **滞留同事回复自动直投、队列机械 TTL 与静默巡检通道隔离（`v18.26`—`v18.31`）**：新增 `resolveStrandedColleagueReply` 自动拯救滞留在静默后台小结中忘记调用 `message_bot` 的实质性同事答复（支持显式交付头与 1 跳防乒乓回执救回，严守隔离闸）；普通同事派单默认注入 `120 min` 机械过期 TTL（`ttl_minutes=0` 可显式关闭），自动回收 `>2 h` 悬空叶子 `works` 并隔离无关同事插话；`parseQuotaResetAtMs` 仅落盘纯数字毫秒时间戳实现到期自动解冻；`platform-alert-outbox` 与 15 秒实时监听严禁占用用户 `sendUser` 对话发送通道，全部后台告警统一走原生 `source.kind === 'schedule'` 静默巡检通道（零伪造用户蓝泡，仅 Bot 显式调 `report_to_user` 时上主聊流）。
- **物理单大脑合一：跨全部 8 种 Harness 彻底消灭私聊/群聊双人格并发隐患（`v18.33` / `v18.35`—`v18.40`）**：内部非隔离群回合直接并入每个智能体唯一主 Session（`bot.sessionId`）与唯一 `'human'` 上下文/CLI 线程，覆盖 Direct API 与全部 7 种本地 CLI/ACP 后端，根治“私聊与群聊两套独立人格并行改同一工作区文件”的隐患并显著压低常驻进程数；内置严格隔离闸（`canUnifyGroupSession`），凡标记 `isPrivate` 或配置在 `DSBOT_ISOLATED_SEAT_IDS`/`DSBOT_ISOLATED_SEAT_NAMES` 的对外隔离席位及含该席位的外群一律保持物理独立会话且阻断 `soul-sync` 跨入；旧内部群会话无损归档至 `room.segments`；跨场回合强制 `steer=false` 串行排队，且 `steer.js`/`turns.js` 严禁真人私聊消息对进行中的单大脑内部群回合触发 `STEER_CUT` 或沿用群路由导致私聊回复藏进后台小结/误发进群；单大脑内部群回合允许直接调 `report_to_user` 向用户私聊汇报（配套 `groups.js`/`prompt.js` 引导），并在前端/历史层通过 `splitExplicitUserReport` 按分隔线精准拆分上浮 `**给用户**：` / `给用户：` / `[TO_USER]` 显式前缀段落；`delivery.js` 对延期/恢复/重试重投自动保真 `unifiedBrain: true`，`resume.js` 落盘并安全作用域内兜底恢复单大脑群回合 `roomId`（消除启动期 `QUEUE_RECOVERY_CHECK_FAILED`）；私聊折叠卡上的已发群回合改标为可点击跳转的 `群发言 · <群名>`。
- **「已回复」状态横幅真态门控、完整 Markdown 后台小结卡片与三层前台正文上浮机制**：严格仅在整轮回合正常完结的最终纯文本步渲染唯一一次「已回复：`<Bot>`」横幅；修复合并折叠栏（`StepActivityFold`）跟随项懒挂载空壳 Bug（分离持久化 `open` 与临时 `followerOpen` 状态，不污染折叠记忆），解除实时会话与「加载更早」历史分段中后台输出被砍成 `96/100` 字单行的截断限制，在展开「工作步骤」后以独立轻量 Markdown 卡片呈现完整后台小结（含复制、文件链接、`@Bot` 跳转与标题栏常驻「含小结」徽标及最新小结预览）；新增**三层直报上浮前台正文**：在私聊后台回执信封首行内联 `[Host note]` 提醒并补齐提示词规则（严守正文末尾原样后缀不变量，彻底消除 `NATIVE_PEER_FINALITY_HELD` / `PEER_REPLY_CORRECTION_FAILED`，并在各宿主回执校验点通过白名单剥离函数向后兼容历史旧版末尾脚注），无外部委托 `work` 且未调 `report_to_user` 的群回执（`role: 'report'`）自动上浮为前台主聊气泡并同步侧栏预览（静默裸 `[PASS]`、已调 `report_to_user` 零重复），并支持 `[TO_USER]` / `【向用户汇报】` 显式前缀作为 MCP 断连直报兜底，同时保留常规同事台账在后台小结、严格隔离同事派单请求（`role: 'request'`）；补齐四处 `ds-bot-soul-sync` 受众白名单；新增幽灵等待状态机与 `recoveryTurns` 回收机制及重启恢复无用户控制柄（`control === undefined`）空值守卫。

### 三、流隔离满帧前端与跨场双向灵魂同步

- **6 热数据槽 / 4 活跃 DOM 槽按需保活、非悬停 SVG 蒙版休眠与千步折叠 `O(1)` 缓存**：针对 20+ 席同时高速流式输出与百兆级超长 CLI 会话场景，关闭后台自动全员预拉取，按实际访问 MRU 保活 `6` 个热数据槽与 `4` 个活跃 DOM 槽，鼠标悬停 `140 ms` 仅预取内存数据而零 DOM 抖动，点击经 `React.startTransition` 即时响应；冻结侧边栏非悬停行的 `<svg><mask>` 内部变形动画消除高刷屏每帧千次 Skia 蒙版重光栅化；修复 `getCoalescedTurnStepItems` 流式期间缓存键失效导致的千步重排，并对 `>150` 步展开列表按需分页。
- **本地文件链接右键菜单、单大脑重复群胶囊去重与免 Worker 直连图片/文件上传（`v18.34` / `v18.41`）**：为正文下虚线本地文件链接、嵌入图片与反引号文件提及接入原生风格玻璃质感右键菜单（`FileLinkMenu`，`zIndex: 9999` 悬浮于图片预览之上，中英双语），经安全校验的 Electron IPC `ds-bot:local-file-action`（`fromWindow` 校验）支持「在文件资源管理器中显示」「用默认应用打开」「在侧边栏预览 / 大图查看」「复制完整路径 / 文件名 / 所在文件夹路径 / 复制图片」「另存为…」「在终端中打开所在文件夹」（自动适配 Windows Terminal / PowerShell / macOS Terminal）；同步为物理单大脑隐藏私聊底部重复悬浮群胶囊，在主状态行统一显示「在 `<群名>` · `<动作>`…」；`v18.41` 新增免 Blob Web Worker 直连 XHR + `30 s` 硬超时 + 自动 `fetch` 兜底上传传输器（`direct-file-upload.js`，并将全局上传并发下限由 `2` 提升至 `6`），彻底根治粘贴截图卡在 35% 进度条并锁死全站上传队列的问题，同时在有附件时保留发送按钮而非切换为语音按钮（`styles.js`），并在 `acp.js` 补齐 `A prompt is already active for this session` 跨全部 ACP Harness 零进展瞬态自救。
- **20,000 字符私聊 ↔ 群聊双向灵魂热同步（`soul-sync.js`）**：每个智能体在私聊与群聊进入新回合首步（`step === 1`）时，通过界面隐形 `snapshot` 自动增量同步另一侧最新对话（单次预算 `20,000` 字符，单条 `<=6,500` 字符无损保留，超长保头尾并附精确锚点；词边界精确识别 `@BotName` 并自动 `rt.save()` 持久化水印）。因 DSH `agent/pre-step` 的 `decision.messages` 仅承载追加在既有 `1..N-1` 轮历史最末尾的本轮新认领输入，既往轮次前缀 KV 缓存 100% 保持不变。

### 四、原版 DSH 跨平台直跑兼容、隐私安全门与 7×24 存储自维护

- **原版上游 DSH 与 macOS / Linux / CLI 开箱直跑兼容（`dsh-compat.js`）**：内置自包含兼容桥消除跨包相对引用与非上游私有导出依赖，兼容 macOS `.app`、Linux 与纯 CLI 启动，`replaceFileSync` 改用 `Atomics.wait` 内核零 CPU 休眠，桌面与 CLI 模式统一启用后台状态自维护。
- **纯本地诊断安全门**：彻底移除向公网 GitHub 自动创建 Issue 的外发链路与捆绑提单诱导技能，所有诊断报告仅脱敏保存至本机 `<home>/logs/local-issues/`；自动更新检查默认改为显式按需开启。
- **可选 Windows 12 GiB 原生 Node.js Host 桌面补丁**：补齐 `acp.js` / `native-project-registration.js` 对独立 `runtime/node.exe` 与 `DS_BOT_APP_EXEC` 的支持，并在 `optional-electron-shell-patches/`（含配套 `start-window.mjs`）提供 `--max-old-space-size=12288` 启动方案以绕过 Windows Electron V8 Pointer Compression 的 `4,192 MiB` 堆上限（缺省平滑回退 Electron）；`optional-dsh-runtime-patches/` 独立收录可选 DSH 流式解压让步与缓存调优补丁（`ZSTD_DECODE_YIELD_INTERVAL_MS` `500 ms → 15 ms`、`COLD_LOG_MEMO_MAX_ENTRIES` `2 → 4`、`PREPARED_SESSION_CACHE_SIZE` `1/5 → 6`、`MAX_CACHED_COLD_EVENTS` `4,000 → 8,000`，含完整同级模块）。
- **`state.json` 与 SQLite 全文索引自维护**：定时将 `>512 B` 的历史分段交接笔记外置至 `part-notes/`、剥离冗余继承字段、清理指向已删智能体的孤儿 `works` 与过期收据；`slimIndexEvent` / `slimUsageEvent` 在历史扫描时丢弃重型流块降内存；`chat-index.sqlite` 定期执行被动 WAL 检查点，体积超 `450 MB` 时自动分批裁剪 `>14` 天已封存同事刷屏索引行，同时 100% 永久保留用户私聊 `own_messages` 与原始 `.zstd` 会话日志。

---

![和 Chief 说一句话，它就把 bot 和群聊建好](docs/images/team.zh.png)

## 安装

[**Windows x64 · 下载 v18.44.0**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.0/DS-Bot-Enhanced-18.44.0-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.44.0) · [构建与验证](docs/windows-release.md)

1. 从同一版本下载安装程序和 `SHA256SUMS.txt`。安装包未签名，打开前请核对 SHA-256。
2. 安装到当前 Windows 账户。开始菜单和桌面的快捷方式均为 **DS Bot Enhanced**，已内置 Electron、DSH 和增强插件。
3. 打开设置接入模型。增强版与原版使用独立数据目录。需要复制已有团队时，再选择导入。

卸载前请从托盘退出。卸载会保留数据和工作区。本次提供 Windows x64 安装包，其他平台可使用源码。npm 上的同名 `ds-bot` 包不包含本仓库的增强改动。

**Docker（NAS、Linux 服务器）**

见 [`docker/README.md`](docker/README.md)。

## 配置

我强烈建议你直接通过和 bot 对话来配置其他 bot 和群聊。

### 网页搜索

DS Bot 会把 `auto` 搜索 provider 选为整个 profile 的后端。禁用 `web-search-auto` 时，也要为该 profile 选择另一个已注册的搜索 provider。详见[网页搜索说明](ds-bot/README.md#web-search)和[恢复步骤](docs/known-issues.zh.md#关掉web-search-auto后所有会话的网页搜索都失败)。

## 功能

### Bot

你可以在一个窗口中和一个 bot 完成所有对话和工作，你无需担心背后的上下文问题。你可以在 bot 详情页查看 bot 信息，也可以为 bot 选择你想使用的模型和思考强度。你可以随时切换模型，但我仍然建议你为一个 bot 长期保持一个模型，仅在真正必要的时刻切换。

另外，bot 拥有记忆，它会记住你的喜好并在下次的工作中应用。你可以在 bot 的详情页管理记忆，也可以直接和 bot 对话来进行管理。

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

你电脑上已经在用的编程 Agent CLI（Claude Code、Codex CLI、Cursor CLI、Devin CLI、OpenCode、Gemini CLI 等）可以直接接入当 bot 用。新建 bot 时选本地 Agent（或在 bot 设置里切换），它就会直接用 CLI 自己的登录、套餐和模型，同时照常参与私聊、群聊、派活和记忆。

不过有几点限制：本地 Agent 走的是 CLI 自己的工具和上下文，ds bot 里的共享能力和连接器不会传给它，切换运行方式也会新开一段对话；不支持 HTTP MCP 的自定义 CLI 拿不到建 bot、派活等团队工具。另外，Cursor CLI 会把最后一次切换的模型存成它自己的全局默认（`~/.cursor`），如果你在 ds bot 里给某个 Cursor bot 选了具体模型，其他用默认模型的 Cursor bot 和你终端里的 Cursor 都会跟着变，不想改全局默认的话保持“CLI 默认”即可（需要先登录 Cursor 才能看到模型列表）。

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

所有数据都在你自己的电脑上：桌面应用存在首次启动选定的位置（默认 `~/.ds-bot`），插件版存在 dsh 主目录（默认 `~/.dsh`）的 `bot/` 和 `sessions/` 里。卸载应用或插件不会删除这些数据。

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

[Apache License 2.0](LICENSE)。按“原样”提供，不附带任何担保。用到的第三方代码和它的许可见 [NOTICE](NOTICE)。

## 声明

ds bot 是独立的社区项目，**不是 DeepSeek 官方产品**，与 DeepSeek 没有隶属、认可或赞助关系。“DeepSeek”“DeepSeek Harness”等名称是各自所有者的商标，这里只用来说明本插件和什么一起用。

bot 会消耗你自己的模型额度，也会按你的要求读写文件、运行命令。重要的操作请自己检查。
