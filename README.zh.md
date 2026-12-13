<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="DS Bot" width="260"></picture></p>

# DS Bot Enhanced

**同一个 Bot，私聊、内部群、同事消息和定时任务共用一份上下文。**

[**Windows x64 · 下载 v18.44.4**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.4/DS-Bot-Enhanced-18.44.4-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.4/SHA256SUMS.txt)

[English](README.md) | 中文 · [修改台账](MODIFICATIONS.md) · [文档导航](docs/README.md) · [愿景](docs/vision.zh.md) · [已知问题](docs/known-issues.zh.md)

![许可](https://img.shields.io/badge/许可-Apache_2.0-green) ![上游基线](https://img.shields.io/badge/上游-Fei--Craft%2FDS--Bot-blue)

DS Bot Enhanced 是 [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) 的独立增强版，基于上游 v0.3.10。你可以让不同 Bot 分别使用模型 API 或本地编程助手，再通过私聊和群聊分工。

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
- [八路回归测试](ds-bot/test/v18-43-true-single-brain-and-audit-index.test.js)覆盖 Direct API、MiniMax Code、Codex、Antigravity、ZCode、DSH、Cursor 和 OpenCode，检查会话复用、隔离、插话续跑和聊天可见范围。在 `ds-bot/` 安装测试依赖后运行 `node --test test/v18-43-true-single-brain-and-audit-index.test.js`。

## v18.44.4 预发行版

重启续接后，如果 Bot 只返回静默回执 `[PASS]`，聊天和历史页会隐藏这条回执，侧栏保留最近一条可见答复或报告。原始会话记录照常保存。

## v18.44.3 本地模型列表

用环境变量 `DS_BOT_PREFETCH_LOCAL_MODELS=1` 启动应用，可逐个查询已安装和已配置的本地接入。某一路查询失败后会继续查询其他接入。Windows 版修复了部分启动脚本未执行环境设置就加载模型的问题。此操作保留 Bot 的选模与推理档位。[使用说明与结果](docs/windows-release.md#local-model-lists)

## v18.44.2 退出修复

**完成当前回合后退出** 修复了读取运行中代理列表时可能导致宿主异常退出的问题。桌面端暂停领取新回合，让已开始的工作收尾，确认会话和队列保存成功后再退出。等待期间可从托盘取消。若 15 分钟内仍无法确认安全退出，应用会继续运行。

桌面版运行时也可以调用 `"DS Bot Enhanced.exe" --ds-bot-quit-when-idle`。重复请求会保留原来的等待。更新程序前请确认原进程已经退出。

## v18.44.1 的委派与回执

私聊委派的普通文字进度随结单一次送达。子任务执行失败时，宿主立即通知派单方，其他分支继续工作。遇到重大阻断或需要裁决时，用 `message_bot` 并指定 `requires_reply=true`。[委派回归测试](ds-bot/test/bot-messages.test.js)覆盖了 17 条进度只唤醒一次的场景。

## 18.44 系列其他改进

- **会话与历史**　先加载可见内容。切换会话后停止旧页面的后台补读，跳转到指定消息时保留目标范围。
- **Codex CLI**　从本机可执行文件读取模型和支持的推理档位。Windows 上的模型发现和实际启动共用同一入口，仍可指定自定义命令。
- **重启续跑**　工具结果须匹配原调用。未确认的定时续跑保留复核记录，避免重复执行。

[版本变更与实现细节](MODIFICATIONS.md) · [历史和续跑测试](ds-bot/test/v18-44-history-and-recovery.test.js) · [发行说明与校验值](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.44.4)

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

[Apache License 2.0](LICENSE)。按“原样”提供，不附带任何担保。用到的第三方代码和它的许可见 [NOTICE](NOTICE)。

## 声明

ds bot 是独立的社区项目，**不是 DeepSeek 官方产品**，与 DeepSeek 没有隶属、认可或赞助关系。“DeepSeek”“DeepSeek Harness”等名称是各自所有者的商标，这里只用来说明本插件和什么一起用。

bot 会消耗你自己的模型额度，也会按你的要求读写文件、运行命令。重要的操作请自己检查。
