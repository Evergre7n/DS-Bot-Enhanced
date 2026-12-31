<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="DS Bot" width="260"></picture></p>

# DS Bot Enhanced

**Production-grade multi-agent desktop orchestration for 20+ persistent Bots across heterogeneous model APIs and native local CLI harnesses.**

[**Windows x64 · Download v18.45.118**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.45.118/DS-Bot-Enhanced-18.45.118-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.45.118/SHA256SUMS.txt) · [Files-only upgrade for strict Defender ASR devices](docs/windows-release.md#upgrade-without-running-a-new-installer-strict-defender-asr)

English | [中文](README.zh.md) · [Modifications Ledger](MODIFICATIONS.md) · [Docs](docs/README.md) · [Vision](docs/vision.md) · [Known issues](docs/known-issues.md)

[![Upstream license](https://img.shields.io/badge/upstream_license-Apache_2.0-green)](LICENSE) [![Enhanced modifications](https://img.shields.io/badge/Enhanced-Banthropic_1.0-211F1C)](ENHANCED-NOTICE.md) ![upstream](https://img.shields.io/badge/upstream-Fei--Craft%2FDS--Bot-blue)

**DS Bot Enhanced** is an independently engineered, heavily hardened derivative of [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) (built on upstream `v0.3.10`, Apache-2.0), purpose-built for **24/7 autonomous multi-agent teams running 20+ long-lived seats concurrently**.

While upstream DS Bot provides a clean foundation for lightweight chat bots, real-world continuous operations quickly hit structural walls: split-brain sessions between private and group chats, stalled native CLI child processes, bloated ACP histories failing to deserialize, renderer freezes under 1.5-second multi-seat polling, Windows `EPERM` state-file lock collisions, and background tools stealing OS window focus. **DS Bot Enhanced systematically eliminates these failure modes** while unifying cloud/self-hosted model APIs (including 1M-context local inference clusters with native parallel tool calls) and local coding-agent CLIs under one cohesive runtime.

## Why DS Bot Enhanced — Key Advantages & Exclusive Capabilities

- **True Single-Brain Context & Configurable Seat Isolation** — Each Bot maintains **one unified working brain and native thread** across direct chats, internal group `@` mentions, colleague assignments, and scheduled patrols—eliminating split-personality races where a Bot thinks in private chat while spawning conflicting commands in a group. Privacy-enabled Bots and environment-designated sandboxed seats (`DSBOT_ISOLATED_SEAT_IDS` / `DSBOT_ISOLATED_SEAT_NAMES`) enforce strict context and workspace isolation for untrusted external inputs.
- **Deep Multi-Harness Native CLI Bridges & 20-Slot Account Switching** — First-class native integration for **Codex CLI, Claude Code, Antigravity (Gemini CLI), ZCode, MiniMax Code, Grok Build (formerly Cursor CLI), and OpenCode** alongside Direct APIs:
  - **Session-Isolated Managed stdio MCP Team Bridge**: Grants native CLIs full team-orchestration tools (creating Bots, delegating tasks, group messaging) even when the CLI lacks native HTTP MCP support—enforcing deterministic per-session `dsbot_<8hex>` tool scopes and fail-closed active-turn guards so seats sharing a workspace folder never suffer cross-session tool identity bleed.
  - **20-Slot Instant Account Switching**: Save, clear, and hot-swap up to 20 authenticated Antigravity account slots directly from the UI without restarting active teams.
  - **One-Shot All-Channel Catalog Refresh & 1M+ Context Sync**: Losslessly refresh model lists across all Direct API providers and local CLI harnesses in one action (`platform-refresh-models-outbox.json` / Settings UI), synchronize live desktop `model-catalog` context windows (up to 1M+ tokens), and preserve 100% of team tools with compact schema/description projection.
- **24/7 Self-Healing Runtime, Alert Queue Auto-Coalescing & Anti-Amnesia Compaction** — Engineered for unattended week-long runs without human babysitting:
  - **In-Queue Patrol Alert Auto-Coalescing & Backlog Self-Folding**: When a busy Bot receives burst monitoring/gateway alerts via `platform-alert-outbox`, DS Bot Enhanced coalesces them in place into a single structured summary item (preserving the first arrival's queue ID and priority timestamp, pinning `critical`/`P0` items to the top, deduplicating repeats as `[重复 ×N]`, capping payload size at `16 KB`, and automatically folding pre-existing multi-item backlogs on session open) without touching user messages, peer replies, or calendar schedules.
  - **Session Tool Circuit Breaker & Zero-Secret OTel Telemetry**: Isolates failing external tools per `(conversationId, toolName)` (`3` transient failures in `60s` → `45s` `OPEN` cooldown → single-flight `HALF_OPEN` probe) to stop runaway retry token burn, while permanently exempting critical reporting, alerting, team messaging, and scheduling tools and recording enum-only fail-closed telemetry (`logs/tool-telemetry.jsonl`).
  - **5-Slot Hard-Pointer Compaction & Prefix-Cache-Safe Tail Re-Anchoring**: Organizes context checkpoints around five mandatory retention slots (*Active Prohibitions, Hard Pointers [IDs, `path:line`, SHA-256, bytes], Falsified Attempts, Open Hazard Signals, Remaining Steps*) with a static 2-line `[Segment Tail Re-Anchor]` that prevents post-compaction amnesia with zero per-turn KV Prefix Cache churn.
  - **Authoritative ACP Liveness Heartbeats, Bloated-Session Rotation & Windows `EPERM` Hardening**: Bridges long CoT reasoning, large invisible tool-input delta streams, and background compaction waits via bounded `_zcode/turnState` / `usage_update` heartbeats (`authoritativeCapMs` hard ceiling) and `>4 MB` tail-window witnesses; auto-rotates unrecoverable or `240K+`-token bloated ZCode/MiniMax sessions with zero-progress session-busy backoff; silences benign peer-receipt retry loops; hardens Windows `state.json` atomic renames (60 jittered retries); and provides a tray **Quit after current turns** handshake.
- **Zero-Freeze React 19 + `RamDeck` Desktop UI, Smart Step Folding & File Capsules** — Re-architected transcript rendering for 20+ active seats and multi-hundred-turn histories:
  - `WeakMap`-cached roster equality selectors, single shared rAF-coalesced `MutationObserver` per chat flow, zero-noop theme/caption guards (eliminating 1.5s GPU readback and Electron `AXTree` IPC storms), `FreezeGate` slot lifecycle fixes that prevent blank panes when switching Bots rapidly, and **smart coalesced work-step folding** across background turns and `RamDeck` switches.
  - **Rich File Link Capsules**: Right-click context menus on inline file and line-range pills (*Reveal in File Explorer*, *Open with Default App*, *Copy Normalized Path*) plus direct workerless file upload and clipboard screenshot pasting.
- **Focus-Safe Headless Computer Use & Multi-Chief Preemption** — Supports Main Bot preemption, live mid-turn steering, and non-disruptive `/side` queries. On Windows, `background`-level computer-use (`cua-driver`) strictly blocks foreground focus-stealing actions, defaults `launch_app` to minimized/headless execution, and normalizes drive/slash paths so approved apps never re-prompt or interrupt your active desktop window.

## Task board

The board ranks work by importance (60%) and urgency (40%). Expand **Priority score** in the task details to see the calculation or adjust either value from 0 to 100. The deadline can increase urgency. Bots can rate a task in the same call that records a plan, progress or delivery. When another task moves ahead, the Bot saves the current step and waits for tracked tools to finish before switching. Changing the display order only affects your view.

Open **Task board** in the sidebar for the whole team or use the task shortcut in a chat. Choose a Bot, enter the goal and acceptance criteria, then preview and dispatch. Check a card's details for its source, required subtasks, evidence and previous deliveries. For tasks you assign, the responsible Bot can mark a verified delivery complete. The timeline identifies the Bot that closed it. You can request a revision from the closed task. For work assigned by another Bot, the original issuer still reviews the result. A pending control means the Bot still needs to save a safe checkpoint. Reminders never run on a timer.

An idle Bot can continue eligible work in priority order after the current step finishes safely. Open the card for the next action, blocking condition and review time. Independent steps can proceed while other steps wait. Pauses, permission requirements and external conditions remain in force. Older work requires a check of the original request, current authorization and delivery version.

Board checks and reminders run locally. Actual work and reviews may use the configured model. The original issuer reviews peer submissions. Only a configured coordinator can help with a stalled handoff.

Every Bot reads and registers its own assignments before work starts. Open **Report needed** to find cards that lack progress or delivery evidence. The owner receives a prompt during the next normal turn in the same conversation. This does not trigger a new model request or resend the assignment.

In a pending task, **Unread request expires** shows how long the original request can wait in the inbox. The task due date is separate. To review an older delivery, use the page controls in the task details. Return to the latest delivery before accepting or returning it.

See [how Bots register work and submit evidence](docs/plans/bot-task-board.md) for the tool contract and scope rules.

When messages are the only evidence, the Bot must give a conclusion. If an older summary contains only a receipt, open the cited messages before accepting. A task can explicitly request a particular acknowledgment as its result.

In private chats and groups, a Bot can report an observed state or a measured rate without starting new work. Include the actual instruction when the recipient has a follow-up. Use the assignment flag for a formal private order.

## Interrupted tasks

To resume interrupted work, send **continue** in the same private conversation. The host looks up the preceding turn and keeps the original issuer and progress, even when several tasks are open. If an automatic retry fails before it performs any work, the host can still find the interrupted turn. A revision requested by another Bot resumes on the same card and retains its original reviewer. If successive restarts interrupt a private assignment, the host verifies each interruption and carries forward the existing checklist. Paused, cancelled and approval-dependent actions retain their restrictions.

To add evidence to an interrupted private assignment, use the original task ID. Once the issuer has accepted a result, an old recovery request can confirm the saved decision. If the board cannot verify the original exchange, open the task to check its history.

Open a blocked task to check whether its recovery request was waiting in the Bot's inbox when the details loaded. The task stays blocked until work resumes. Bots can check unfinished steps in their tool responses before submitting a result.

After a restart, the Host checks interrupted work and queued messages before older records at the same priority. It preserves the priority of human requests, main Bots and current chats.

When a local session reloads, past replies and tool activity stay out of the incoming answer. In existing Antigravity chats, expand **Possible history replay** to read an affected passage. The label shows when the replay was recorded. Original messages and new work remain in place.

Rework reasons can be as long as submission summaries, up to 6,000 UTF-16 units. If a pasted reason is too long, the board keeps your text and shows the length so you can edit it before sending.

When a message interrupts a read-only review in a private chat, DS Bot handles the message first. The original reviewer can then return to the same submission. The board leaves explicit stops, pauses and uncertain tool outcomes in place.

You can edit a restored draft while DS Bot checks the delivery receipt. Reopening a chat never resends a message. Retrying an unchanged draft reuses its request ID. A late receipt leaves any edits, new attachments or changes to the recipients in place.

After a restart, a task whose turn ended during shutdown can still be waiting in the queue. The board checks the original session, turn and input before marking that task as blocked. The same card resumes when its verified continuation starts. Existing steps and delivery history stay on the card.

During startup, a card matching a saved turn shows **Recovery unverified** until the board can confirm its state. If the Bot submitted before shutdown, a matching tool receipt and delivery ID let the Bot return the existing task status. The issuer still decides whether to accept it.

A short repair instruction after a description of a fault now creates a task. When the object of a short instruction is unclear, the Bot asks what needs repair. When a step is blocked, the tool tells the owner to check the reason first.

Requesting rework sends the instructions on the same card. The board tool reports dispatch and receipt storage separately. If the receipt is missing, check the card and the recipient before taking further action. When a required subtask stops or is cancelled, the parent details flag it for review. The original issuer can mark it optional by providing a reason.

For a matching queue reminder, the board follows the original private request. If the issuer accepted the result before the reminder arrived, you can find a verified duplicate by its old ID and open the accepted task from its details.

## Attachments when switching chats

Only the visible composer for the selected chat accepts dropped, pasted or picked files. If you switch while choosing files, wait for the intended chat to open and add them there.

Older unsent attachments have no record of which composer received the file. They stay in a separate holding list. Open the list to add or remove each file. Files on hold stay out of uploads and outgoing messages. An earlier send awaiting confirmation keeps its original audience and request ID.

## How one Bot keeps context

Tell your analyst in a direct chat to count only paid orders this week. Mention the analyst in an internal group to request a weekly report. A teammate sends it the refund totals. When the scheduled report runs, the analyst can use both the rule and the totals. You can follow up in the direct chat to ask how much it deducted.

| Input | What carries over | Where the result goes |
| --- | --- | --- |
| Direct chat or internal group mention | The same Bot works in its primary session for the active conversation part. | Direct replies stay in the chat. Group replies return to the originating group. |
| Teammate request or receipt | Both enter the recipient’s working context. The queue tracks who requested the work. | Results go back to the requester. Tool calls remain searchable in the audit index. |
| Scheduled work | A job targeting the Bot’s current session can use its existing context. | The job’s destination and reporting settings control delivery. |
| A user interrupts | Background work can yield. Resumption matches tool results to their original turns. | The resumed work keeps its original audience. |

**Each Bot has its own context.** Private Bots, designated isolated Bots and groups containing either keep separate contexts. Independent background tasks keep their own session chains. Model context limits, compaction and conversation rollover still apply. To designate isolated Bots, set `DSBOT_ISOLATED_SEAT_IDS` or `DSBOT_ISOLATED_SEAT_NAMES` to a comma-separated list.

### Implementation and tests

- [Session ownership](ds-bot/src/host/store.js) determines which inputs can share context. [Groups](ds-bot/src/host/groups.js), [peer delivery](ds-bot/src/host/delivery.js) and [scheduled delivery](ds-bot/src/host/channel.js) route them. Scheduling priority, model history and chat visibility are separate decisions.
- [Direct API](ds-bot/src/host/dsh-compat/job-audience.js) selects the history visible to the model. The [local adapter](ds-bot/src/host/local-agents/adapter.js) reuses the native thread for the active conversation part. The Enhanced Windows installer includes the matching runtime components.
- The [eight-route regression suite](ds-bot/test/v18-43-true-single-brain-and-audit-index.test.js) covers Direct API, MiniMax Code, Codex, Antigravity, ZCode, DSH, Grok Build / Cursor and OpenCode. Additional suites verify [stall recovery & debloat](ds-bot/test/v18-45-stall-and-debloat.test.js), [Grok Build integration](ds-bot/test/v18-45-3-grok-build.test.js), [renderer freeze & blank-pane guards](ds-bot/test/v18-45-4-frontend-freeze.test.js), [bloated ACP rotation & Windows EPERM persistence](ds-bot/test/v18-45-5-consolidated-fixes.test.js), [per-session MCP identity isolation](ds-bot/test/v18-45-15-mcp-session-isolation.test.js), [smart work-step folding & multi-seat residency](ds-bot/test/v18-45-16-agy-stability-and-smart-step-fold.test.js), [authoritative ACP keep-alive, tool circuit breaker & 5-slot compaction](ds-bot/test/v18-45-17-host-5items-and-acp-keepalive.test.js), [in-queue alert auto-coalescing & ZCode busy retry](ds-bot/test/v18-45-18-alert-coalesce-and-zcode-busy.test.js), [sub-2s cold-start instant open](ds-bot/test/v18-45-20-cold-start-instant-open.test.js), [single-flight ACP preemption & busy guard](ds-bot/test/v18-45-22-acp-preempt-settle-and-busy-guard.test.js), and [breaker epoch isolation, handoff audience & header TDZ guards](ds-bot/test/v18-45-23-breaker-epoch-liveness-pulse-and-usage.test.js).

[Full Engineering Modifications Ledger](MODIFICATIONS.md) · [Windows Release & Quiet-Exit Guide](docs/windows-release.md) · [Release Notes & Checksums](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.45.118)

![Say one sentence to Chief, and it sets up the bots and the group chat](docs/images/team.png)

## Install

1. Get the installer and `SHA256SUMS.txt` from the same release. Check the SHA-256 before opening the unsigned installer.
2. Install for your Windows account. The Start menu and desktop shortcuts are named **DS Bot Enhanced**. Electron, DSH and the Enhanced plugin are included.
3. Open Settings and connect a model. Enhanced has its own profile. Import a team only if you want to copy it.

Quit from the tray before uninstalling. User data stays on disk. This release provides a Windows x64 installer only. For other systems, use the source checkout. The upstream npm package `ds-bot` does not include these fork changes.

**Docker (NAS, Linux server)**

See [`docker/README.md`](docker/README.md).

## Setup

Start with Chief. Describe which Bots you need, what each should do and who belongs in each group.

### Web search

DS Bot selects its `auto` search provider for the whole profile. If you disable `web-search-auto`, also select another registered search provider in that profile. See [Web search](ds-bot/README.md#web-search) and the [recovery steps](docs/known-issues.md#web-search-fails-everywhere-after-turning-off-web-search-auto).

## Features

### Bot

Open a Bot’s details to select its model and reasoning level, review usage and manage memory.

Each bot can have its own working folder and permission preset — just tell the bot when you want to switch folders. While a bot is working, you can send a message to steer it right away, or type `/side` to ask a side question without interrupting its task; it can also draw charts, tables and forms in its replies, or run scheduled tasks. In the sidebar, you can group bots and group chats into collapsible sections by work.

![Bot details: model, memory, usage](docs/images/details.png)

### Main bot

The main bot is your chief. It has very high rights: it manages the other bots and the group chats. The first time you open DS Bot, there is already a main bot called Chief. Talk to it, and it walks you through the setup.

In short: have a question? Ask the main bot.

### Group chats

DS Bot has group chats. A group chat is a great way to get several bots to work together, but it clearly costs more. So DS Bot does this: every group chat has an admin. The admin answers your messages by default and calls in the other bots for you. You can also @ a bot directly, and it answers you directly. To give the bots another chat as context, use + → Reference a chat in the message box.

Any bot can hand work to other bots with @, and those bots do the work on their own and post the results back to the group. A group chat has its own memory and working folder, invisible to bots outside the group. For larger work, a group chat can run a Goal: the admin aligns with you on what "done" means, splits the work into stages across members, and checks each stage before moving on.

![Group chat: the admin, Chief, hands the work to Writer and Coder](docs/images/group.png)

### Private bot

If you have private work that you only want to discuss with one bot, turn on Private in its settings and give it a separate working folder. Other bots cannot read its folder, memory or chat history, and sending messages to other bots or writing files outside its folder requires your approval. Even if you delete it, its folder and records stay protected until you release them in Settings.

Note that a private bot cannot be a main bot or join group chats. This boundary only isolates it from other bots in your team, not as an OS sandbox: if you give it shell or network access, its commands can still read and write system files or reach the network, and its model provider still receives the conversation.

### Local agents

Coding-agent CLIs you already use on your computer (**Claude Code, Codex CLI, Antigravity / Gemini CLI, ZCode, MiniMax Code, Grok Build / Cursor CLI, OpenCode**, and others) can be connected as Bots directly. Pick **Local agent** when creating a Bot (or switch in the Bot's settings), and it uses the CLI's own authentication, plan, and models while participating seamlessly in private chats, group chats, task handoffs, and persistent memory.

In **DS Bot Enhanced**, a managed loopback stdio MCP bridge automatically equips native CLIs with DS Bot's team-collaboration tools even when the CLI does not natively support HTTP MCP, while synchronizing desktop model catalogs, context windows, reasoning efforts, and account slots. Note that a local agent still runs its own built-in file/shell tools rather than DS Bot's shared Direct-API connectors, and switching a Bot's execution engine starts a fresh conversation part.

### Browser

Each bot has its own isolated browser with separate sign-ins, and can import cookies from a file or from your local browsers. Turn on a browser plugin in Settings → Browser to let bots open and operate web pages on their own; posting, uploading, downloading and deleting need your approval, and sign-in, captchas or payments hand back to you with a card so you can take over and hand back at any time.

The browser feature is available in the desktop app and DSH Desktop only (not in DSH Web), and only the desktop app keeps browser sign-ins after you quit and supports cookie import. On Windows, new Chrome and Edge cookies encrypted with v20 cannot be read directly — export them to a file with a browser extension first.

### Computer use

Turn on Settings → Computer use to let bots operate apps on your computer as far as you allow. You can set a level (view only, background, or foreground) and allowed apps for each bot, with a top bar showing when a bot is working so you can pause or take over at any time; apps like system settings and password managers are never given to a bot.

All bots share your desktop, so only one bot can use a given app or the foreground mouse at a time. On Windows, Chrome and Electron apps often ignore background input and need "foreground", and apps running as administrator cannot be controlled; macOS requires 14 or later with Accessibility and Screen Recording permissions; Linux supports X11, with limited Wayland support.

### IM

In Settings → IM, you can link a bot or group chat to WeChat, Feishu, DingTalk, WeCom, QQ, Telegram, Discord or Slack. Once paired, you can talk to your bots, @ them in groups, and answer question and approval cards directly from your chat app without a public IP or open port on your computer.

Messages only flow while your computer is awake and DS Bot is running. WeChat only supports private chat with the QR-paired account, not group chats; WeChat and QQ only allow replies within a platform time window after you send a message, and sending another message resumes it. WeChat, QQ and DingTalk do not have card buttons, so reply with the option number instead; for security, secret cards cannot be filled in from chat apps.

### Connectors and capabilities

In Settings → Connectors, you can sign in to GitHub, Gmail, QQ Mail, 163 and other mailboxes, and remote MCP servers, or import existing configs from Claude Desktop, Cursor and VS Code. Credentials stay in DS Bot's secrets so bots never see the raw values, and emails written by a bot wait for your confirmation by default.

In Settings → Capabilities, you can manage shared MCP servers, skills and packs for the team and enable them per bot; local commands added by a bot need your approval before they run.

### Office files

Bots can create, check and edit Word (`.docx`), PowerPoint (`.pptx`) and Excel (`.xlsx`) documents directly, and render pages to images to check layout. The desktop app includes the full runtime out of the box; DSH Web does not bundle this runtime, so it can only check and edit existing documents, while creating files from scratch and rendering pages require the desktop app or DSH Desktop.

### Usage

In **Settings** → **Usage**, you can see token usage by time, by bot and by model.

![Usage page](docs/images/usage.png)

## Data

The Enhanced desktop app uses a separate local profile. The plugin stores data in the `bot/` and `sessions/` directories under DSH home. Uninstalling keeps user data. Online models receive the requests sent to them.

## Development

The plugin source is in [`ds-bot/`](ds-bot/). For options and internals, see [`ds-bot/README.md`](ds-bot/README.md). For development, tests and how the team works, see [CONTRIBUTING.md](CONTRIBUTING.md). For changes between versions, see [CHANGELOG.md](CHANGELOG.md).

## Acknowledgments

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): DS Bot is built on the DSH plugin system. Every bot works in DSH sessions and uses the DSH tools and models.
- [esbuild](https://esbuild.github.io/): bundles the plugin's interface code.
- Thanks to these projects for the ideas they published. DS Bot learned from their designs and does not contain their code:
  - [AgentMemoryRepo](https://github.com/AgentMemoryRepo/agentmemoryrepo): the Markdown format of Bot memory.
  - [OpenAI Codex](https://github.com/openai/codex): checkpoints that keep the user's messages next to the summary, and message anchors for chat search.
  - [OpenMausBot](https://github.com/milind-soni/OpenMausBot): group chat rounds and @mention relays.
  - [Hermes Agent](https://github.com/NousResearch/hermes-agent) and [Hermes Bot Mode](https://github.com/NousResearch/Hermes-Bot-Mode): one session per member per group chat, and handoffs that carry the earlier user messages.
  - [OpenCode](https://github.com/sst/opencode), [goose](https://github.com/block/goose), [pi](https://github.com/badlogic/pi-mono) and [Gemini CLI](https://github.com/google-gemini/gemini-cli): when to condense a long chat, and what a handoff note holds.
  - [obelisk](https://github.com/tommy0103/obelisk): chat search with a SQLite full-text index.
- Everyone who tries DS Bot, asks questions and reports bugs.

## License

The upstream project retains the [Apache License 2.0](LICENSE). Evergre7n’s original Enhanced changes use [Banthropic 1.0](LICENSE-Banthropic.txt) ([中文](LICENSE-Banthropic.zh-CN.txt)). See the [scope and credits](ENHANCED-NOTICE.md), [modification ledger](MODIFICATIONS.md) and [upstream and third-party notices](NOTICE). Earlier grants remain in effect. Provided "as is", without any warranty.

## Disclaimer

DS Bot is an independent community project. **It is not an official DeepSeek product**, and it is not affiliated with, endorsed by or sponsored by DeepSeek. "DeepSeek", "DeepSeek Harness" and the other names are trademarks of their owners. They are used here only to say what this plugin works with.

Bots use your own model quota, and they read and write files and run commands when you ask them to. Check important actions yourself.
