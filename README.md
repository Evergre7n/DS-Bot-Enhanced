<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="DS Bot" width="260"></picture></p>

# DS Bot Enhanced

**One Bot, one working context across direct chats, internal groups, teammate requests and scheduled work.**

[**Windows x64 · Download v18.44.4**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.4/DS-Bot-Enhanced-18.44.4-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.4/SHA256SUMS.txt)

English | [中文](README.zh.md) · [Modifications Ledger](MODIFICATIONS.md) · [Docs](docs/README.md) · [Vision](docs/vision.md) · [Known issues](docs/known-issues.md)

![license](https://img.shields.io/badge/license-Apache_2.0-green) ![upstream](https://img.shields.io/badge/upstream-Fei--Craft%2FDS--Bot-blue)

DS Bot Enhanced is an independently maintained fork of [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot), based on upstream v0.3.10. Each Bot can use a model API or a local coding agent. You can work with them individually or bring them together in a group.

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
- The [eight-route regression suite](ds-bot/test/v18-43-true-single-brain-and-audit-index.test.js) covers Direct API, MiniMax Code, Codex, Antigravity, ZCode, DSH, Cursor and OpenCode. It checks session reuse, isolation, interruption, resumption and chat visibility. With the test dependencies installed, run `node --test test/v18-43-true-single-brain-and-audit-index.test.js` from `ds-bot/`.

## Windows preview v18.44.4

When a resumed turn ends with only `[PASS]`, chat and history stay quiet. The sidebar keeps the most recent visible answer or report. You can still find the original receipt in the session log.

## Local model discovery in v18.44.3

To refresh installed local model lists at startup, launch the app with `DS_BOT_PREFETCH_LOCAL_MODELS=1`. It queries registered local agents one at a time. A failed lookup leaves the remaining routes available. Windows launchers that set their own variables now run their setup before forwarding commands. [Setup and results](docs/windows-release.md#local-model-lists)

## Safe shutdown in v18.44.2

**Quit after current turns** fixes a crash when the desktop host listed active agents. The app pauses new turns, lets current work finish and checks that sessions and queues are saved before quitting. Cancel the wait from the tray at any time. If the host cannot confirm readiness within 15 minutes, the app stays open.

To request the same operation from a script, use `"DS Bot Enhanced.exe" --ds-bot-quit-when-idle`. Repeated requests leave the original wait in place. Check that the running instance has exited before installing an update.

## Assignment progress in v18.44.1

Private assignments now collect routine text updates and send one final answer. A failed subtask alerts the assigning Bot while the remaining work continues. For a decision or a serious blocker, use `message_bot` with `requires_reply=true`. The [handoff tests](ds-bot/test/bot-messages.test.js) include an assignment with 17 updates and one delivery.

## Also in the 18.44 series

- **Chat history** loads the visible range first and stops fetching hidden pages when you switch chats. Jumping to a specific message preserves the requested range.
- **Codex CLI** lists models and reasoning levels from the local executable. On Windows, discovery and launch use the same executable. Custom commands are supported.
- **Recovery** matches tool results to their original calls. Interrupted scheduled work with an uncertain outcome stays available for review to prevent duplicate execution.

[Implementation notes](MODIFICATIONS.md) · [History and recovery tests](ds-bot/test/v18-44-history-and-recovery.test.js) · [Release notes and checksums](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.44.4)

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

Coding-agent CLIs you already use on your computer (Claude Code, Codex CLI, Cursor CLI, Devin CLI, OpenCode, Gemini CLI and others) can be connected as bots directly. Pick Local agent when creating a bot (or switch in the bot's settings), and it will use the CLI's own sign-in, plan and models while working like any other bot in private chats, group chats, handoffs and memory.

There are a few limits to keep in mind: a local agent uses the CLI's own tools and context, so shared capabilities and connectors in DS Bot are not passed to it, and switching how a bot runs starts a fresh conversation part; custom CLIs without HTTP MCP support do not get team tools such as creating bots or handing off work. Also, Cursor CLI saves the last selected model as its own global default (`~/.cursor`), so if you pick a specific model for a Cursor bot in DS Bot, other Cursor bots on the default model and Cursor in your terminal will switch to it too — keep "CLI default" if you don't want to change your global default (sign in to Cursor first so the model list loads).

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

[Apache License 2.0](LICENSE). Provided "as is", without any warranty. Third-party code and its license are listed in [NOTICE](NOTICE).

## Disclaimer

DS Bot is an independent community project. **It is not an official DeepSeek product**, and it is not affiliated with, endorsed by or sponsored by DeepSeek. "DeepSeek", "DeepSeek Harness" and the other names are trademarks of their owners. They are used here only to say what this plugin works with.

Bots use your own model quota, and they read and write files and run commands when you ask them to. Check important actions yourself.
