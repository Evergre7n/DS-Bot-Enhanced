<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="DS Bot" width="260"></picture></p>

# DS Bot Enhanced

**7×24 Reliability Fork for 20+ Persistent Agents Across Heterogeneous API & CLI Backends**

[**Windows x64 · Download v18.44.0**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.0/DS-Bot-Enhanced-18.44.0-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.44.0)

English | [中文](README.zh.md) · [Modifications Ledger](MODIFICATIONS.md) · [Docs](docs/README.md) · [Vision](docs/vision.md) · [Known issues](docs/known-issues.md)

![license](https://img.shields.io/badge/license-Apache_2.0-green) ![upstream](https://img.shields.io/badge/upstream-Fei--Craft%2FDS--Bot-blue)

An independently maintained Apache-2.0 fork of [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot), engineered for running **20+ persistent agents concurrently across mixed model APIs and native CLI harnesses**. It resolves cross-backend protocol edge cases, mid-stream disconnects, quota retry storms, and across-restart turn recovery, while adding multi-Main-Bot priority preemption, 30-slot instant switching, 20,000-char bidirectional private/group soul sync, and local-only diagnostics. Not affiliated with or endorsed by Fei-Craft or DeepSeek.

---

## Comprehensive Enhancements & Fixes

### 1. Multi-Backend Compatibility & Failover Suite

- **Custom OpenAI / Anthropic Compatible Reasoning Routes**:
  - Fixes `8,192`-token truncation in handoff notes (`parts.js`) and context-steward decisions (`steward.js`) for reasoning models without static `reasoning.efforts` metadata; raises `NOTE_MAX_TOKENS` to `16,384` (with `480k`-char input safety cap) and defaults to `reasoningEffort: 'low'`, automatically stripping unsupported parameters on fallback and salvaging completed sections on final `max-tokens`.
  - Rescues long multi-step tool turns from transient gateway errors (`PI_AI_ERROR` upstream timeouts, `502/503/504`, `ECONNRESET`) via up to `3` exponential-backoff step retries (`5s → 12s → 25s`), plus route-level `15s → 30s → 60s` cooldowns for transient `429` rate limits; guards every stream via `normalizeToolCallStream` so dropped SSE header chunks or trailing empty `id: ""` deltas never poison V4 `tool/result` persistence.
- **Antigravity CLI Native ACP Backend (`local-antigravity`)**:
  - Dual-account slots (Slot A / Slot B) backed by Windows DPAPI encryption, 1-click hot-swap, and serialized `429 RESOURCE_EXHAUSTED` auto-failover (closing idle workers immediately while retiring busy workers gracefully after turn settlement, preserving stable account IDs across OAuth refreshes).
  - Reuses verified MCP tool catalogues across deterministic session idle re-opens (preventing `LOCAL_AGENT_TOOL_CATALOGUE_UNAVAILABLE` timeouts), isolates Windows deterministic MCP named pipes per `live.contextKey` with automatic random-pipe fallback on lingering `EADDRINUSE` collisions, ultra-compacts all 44 DS Bot MCP tool schemas to `~15 KB` (`<1.1 KB` max/tool, retaining every parameter name/type/enum/required constraint) to prevent Antigravity CLI's ~20 KB overflow eviction from dropping core Main-Bot tools across worker refreshes, adds `noActivityYet` exponential-backoff network retry (`2.5 s -> 6 s`, excluding `429`/auth/post-activity turns) plus throttled 6h garbage collection of stale `>24h` `dsbot_<8hex>` MCP cache directories, defers mid-turn profile/instruction diffs on `gemini-4-hydrogen` until `idle` to avoid `NATIVE_CONTINUATION_UNVERIFIED` queue collisions, and maps `danger-full-access` cleanly to `accept-edits`.
- **Cursor CLI Native ACP Backend (`local-cursor-cli`)**:
  - Recovers both streamed `RetriableError` and thrown transport `ECONNRESET`/5xx disconnects after checking settled tool states without emitting truncated partial replies, while preserving `authInfo` and model caches in isolated preference directories.
- **ZCode CLI Native ACP Backend (`nativeZcode`)**:
  - Extends Windows model/thought-level negotiation timeout to `90 s` with transient retry, skips redundant `setOption` calls idempotently, adds exponential-backoff (`2.5 s -> 6 s`) auto-recovery for transient `ECONNRESET` / `Cannot connect to API` / `ERR_INVALID_STATE reader dead` / 5xx disconnects (strictly excluding `MODEL_TLS_VALIDATION_FAILED`, quota, auth, and unsettled tools), and provides an optional headless bridge that masks heavy desktop plugins across both `config.json` and `installed_plugins.json` in memory without touching disk files (preventing dozens of child `conhost.exe` allocations from exhausting Windows Desktop Heap).
- **MiniMax Code CLI Native ACP Backend (`nativeMiniMax`)**:
  - Unwraps generic `ACP_UPSTREAM_ERROR` envelopes to classify token-plan quota exhaustion (`2056`) as `LOCAL_AGENT_QUOTA`, halting tight retry loops immediately, and adds up to 2 exponential-backoff (`2.5 s -> 6 s` / `3 s -> 6 s`) auto-recovery retries for transient `terminated`/5xx disconnects and zero-progress `ACP_SESSION_BUSY` turn-handover races (replaying verbatim on zero progress and sending continuation guidance on mid-turn progress while strictly excluding `2056` quota, content-review, auth, mid-turn busy, and unsettled-tool turns).
- **Codex CLI Native App-Server Backend (`local-codex-cli`)**:
  - Resolves native Windows vendor `codex.exe` directly with `directSpawn`, Windows Sandbox Service compatibility, `-c notify=[]`, and `DSBOT_HEADLESS_SUBPROCESS=1`; auto-resolves local/system HTTP(S) proxies while preserving `127.0.0.1,localhost,::1` in `NO_PROXY` for `LoopbackMcp`; isolates project-scope loopback HTTP verification onto a dedicated `worker_threads` server with `SharedArrayBuffer` atomics (immune to main-thread event-loop stalls across 25+ concurrent agents) and accepts subdirectory, non-existent child, and bound-root `workdir` paths; distinguishes recoverable `PreToolUse` checklist/index redirects from fatal policy refusals, promotes trailing `commentary` messages when no `final_answer` block is emitted, configures `180 s` MCP tool timeouts, falls back cleanly when global `config.toml` specifies an unavailable model or unsupported `ultra` effort, reaps idle probe/recovery processes immediately, and strips host provider API keys in `cleanEnv`.
- **Universal Custom Context Window + Desktop Harness Tier Auto-Reader, Single-Session Switching & Gate-Storm Reduction (`v18.11` / `v18.12`)**: Supports optional custom context windows (`128K`, `256K`, `1M`, or `4,096–10,000,000`) across all 4 backend access types plus per-model and per-Bot overrides, and automatically reads real desktop harness context-window tiers from Codex (`config.toml` + `models_cache.json`), MiniMax (`config.yaml`), ZCode (`v2/provider_config.json`), Cursor (`cli-config.json`), and Antigravity without clamping desktop tiers or explicit custom windows at `380K` (while forwarding `config.model_context_window` to Codex CLI); keeps a **single continuous DSH session** across backend/model switches in both private and group chats (bridging recent history into the new CLI in-place instead of splitting `part` segments, prioritizing in-place compaction, and raising physical `.zstd` fuses to `40 MB / 24,000` events); eliminates policy-gate re-read storms via `60 min` CLI idle keepalive, resumable audience reuse, and persistent peer-receipt pooling for routine colleague replies/reports while preserving full isolation for colleague work requests.
- **Cross-Audience Context Continuity, Full-Harness Tool Bridging & Stability Hardening (`v18.14`–`v18.32`)**:
  - **Cross-Audience Report Projection & Warm CLI Pooling**: Derives stable `schedule:task:<id>` keys for recurring ticks, projects `report_to_user` and public scheduled reports into the `'human'` audience and warm Native CLI sessions, pools idle peer-request CLI sessions (`:pool:peer-requests`), detects live external CLI config edits via `externalHarnessConfigStamp` `mtime` stamps, fixes false `100%` context percentage displays on freshly compacted/idle CLI sessions, and adds `executeCompactionSummaryWithFallback` (`medium` effort cap + automatic no-think retry on `max-tokens`) for Direct API deep-reasoning compaction.
  - **Cross-Harness Browser & Computer-Use Bridging**: Bridges built-in `browser_*` (12 tools) and `computer_handoff` into all local CLI/ACP Harnesses (strictly gated off for isolated/read-only seats) with 56/64 compact slot prioritization, and generalizes zero-progress `ACP_SESSION_BUSY` and ZCode `model_request_failed` backoff recovery across all ACP Harnesses.
  - **Antigravity Persistent MCP Pipe, Bounded Round-Robin `memory-tidy` & Isolated Cross-Harness Catalog Probing (`v18.32` / `v18.42`)**: Keeps `DSBOT_MCP_PERSISTENT_PIPE=1` deterministic named pipes alive across idle gaps (eliminating consecutive `NATIVE_MCP_ACTION_UNCONFIRMED` `hostCalls=0` loops), reaps orphan bridges across all ACP Harnesses via `DSBOT_MCP_HOST_PID` liveness checks, and auto-retires wedged zero-`hostCalls` workers; bounds `memory-tidy.js` per-run payloads via `selectTidySlice` (`<= 80` entries / `<= 32 KB`) with 4-hour per-scope failure backoff and a round-robin cursor to prevent oversized memory files from starving all other scopes; `v18.42` isolates top-level `AcpEngine.listModels()` onto ephemeral per-probe workers across all per-context isolated ACP Harnesses (ZCode, MiniMax Code, OpenCode, Cursor) with guaranteed `session/close` + worker shutdown in `finally` (eliminating `LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED` catalog loss on config-change re-probes and top-level probe process leaks), clears `AntigravityEngine.cachedModels` on `dropModelCache()`, preserves prior `modelCache` fallback while logging `rt.warn` diagnostics on transient failures, and reaps temporary `dsb-probe-*` directories.
- **Loopback MCP, Connectors & Across-Restart Turn Recovery**:
  - Widens cold-start Loopback MCP catalogue windows and auto-reaps idle `mcp-stdio.js` bridges once their session pipe closes, hardens `replaceFile` against Windows `EPERM`/`EBUSY` lock contention, resumes all interrupted Direct API & CLI turns across restarts (`resumeAll`), and applies `15–60 min` exponential backoff to unreachable external MCP connectors while mounting local stdio connectors first.

### 2. Multi-Main-Bot Scheduling & Peer Routing Integrity

- **Multi-Main-Bot Opt-In Queue Preemption**: Any Main Bot can pass `priority: true` per `message_bot` or `post_to_group` call to jump ahead of routine colleague messages and scheduled patrols (behind direct human input), yielding at safe step boundaries with a 3-turn anti-starvation cap.
- **Human Turn Protection, Live Steer & Stale Work Reconciliation**: Prevents colleague `message_bot` deliveries from steering into active human public turns (protecting open `ask_user` cards and preventing colleague replies from leaking into user chat), fixes missing `REPLY_KIND` bindings on colleague/patrol steer checks, persists `openWork` summaries across restarts, and automatically reconciles orphaned leaf/parent `works` bottom-up after startup recovery and every `5` minutes (preserving all live, queued, active-task, and `<15 min` recent entries) to eliminate phantom "Waiting for …" sidebar states.
- **Stranded Colleague Reply Rescue, Mechanical Queue TTL & Quiet Patrol Channel Isolation (`v18.26`–`v18.31`)**: Adds `resolveStrandedColleagueReply` (1-hop anti-ping-pong rescue of substantive colleague answers stranded in quiet background notes), mechanical `120 min` default peer queue TTL (`DEFAULT_PEER_QUEUE_TTL_MIN`, `ttl_minutes=0` opt-out), `2 h` abandoned-leaf `works` GC, cross-colleague steer isolation, and `parseQuotaResetAtMs` automatic unblocking (persisting only numeric timestamps); enforces strict quiet patrol lane isolation in `channel.js` so `platform-alert-outbox` never calls `sendUser` (zero fake user bubbles; all alerts enter native `source.kind === 'schedule'` quiet patrol wakes).
- **Physical Single-Brain Unification Across All 8 Harnesses (`v18.33`, hardened in `v18.35`–`v18.40`)**: Eliminates split-personality dual sessions between private chats and internal group rooms by unifying internal room turns into each Bot's single primary session (`bot.sessionId`) and primary `'human'` audience/CLI `contextKey` across Direct API and all 7 local CLI/ACP Harnesses—preventing concurrent DM/room workspace races and slashing idle CLI process count. Enforces a hard isolation gate (`canUnifyGroupSession`) keeping `isPrivate` Bots, env-configured `DSBOT_ISOLATED_SEAT_IDS`/`DSBOT_ISOLATED_SEAT_NAMES` external seats, and any room containing them in independent sessions (blocking `soul-sync` leakage into isolated external rooms); archives legacy internal group sessions losslessly to `room.segments`; prevents direct user DM messages from firing `STEER_CUT` against in-flight unified room turns (`steer.js`) or inheriting room routing/`exchangeTurns` hiding (`turns.js`); enables `report_to_user` inside unified internal group turns (`v18.35`) with explicit prompt guidance and delimiter-aware `splitExplicitUserReport` foreground promotion for explicit user-addressed prefixes (`v18.37`); auto-preserves `unifiedBrain: true` across deferred/resumed/retried deliveries (`delivery.js`, `v18.38`) and preserves `roomId` across restart recovery (`resume.js`, `v18.39`–`v18.40`, fixing `segmentRoomSource` block scope to eliminate startup `QUEUE_RECOVERY_CHECK_FAILED`); and renders unified group turns in DM folds with a clickable `Group post · <room>` badge (`v18.38`).
- **Truthful "Replied to" Banner Gating, Full Markdown Background Summary Cards & 3-Layer Foreground User-Report Promotion**: Renders `Replied to <Bot>` strictly once on the final completed non-error text step; fixes empty follower shells in coalesced `StepActivityFold` runs via transient `followerOpen` synchronization (without polluting `stepFoldViews`), eliminates 96/100-char single-line truncation in both live turns and earlier-part history (`parts.js`), pins a summary badge + latest preview on collapsed step headers, and renders independent full Markdown background summary cards when expanded; adds **3-layer foreground user-report promotion**: places inline Line-1 `[Host note]` guidance on own-chat `internalReceipt` / `role: 'report'` / non-user `role: 'reply'` envelopes with updated prompts (preserving verbatim raw-payload suffix invariants to prevent `NATIVE_PEER_FINALITY_HELD` / `PEER_REPLY_CORRECTION_FAILED`, with strict-prefix `stripLegacyUserReportFooter` backward compatibility across `delivery.js`, `peer-finality.js`, `peer-audience.js`, and `turns.js`), auto-promotes non-`[PASS]` own-chat group reports (`role: 'report'`, `work === undefined`) into foreground chat bubbles & sidebar previews when `report_to_user` was not called (zero duplicates when `report_to_user` ran), and supports `[TO_USER]` / `【向用户汇报】` outage-fallback prefixes when MCP tools are unavailable while keeping routine colleague ledger notes in `BackgroundNoteCard` and strictly isolating colleague `role: 'request'` turns; adds ghost-wait `works` + `recoveryTurns` reconciliation, post-reboot `control === undefined` recovery guards, and `ds-bot-soul-sync` audience whitelists across client and host.

### 3. Stream-Isolated Instant UI & Bidirectional Continuity of Soul

- **On-Demand 6-Slot Data MRU / 4-Slot DOM Cap, Idle SVG Mask Freeze & `O(1)` 1,000-Step Coalesce Cache**: Disables unsolicited background session auto-pumping (protecting the Renderer heap against 10 MB+ compressed `.zstd` sessions) while keeping `6` MRU data slots and `4` mounted DOM subtrees; stationary `140 ms` hover prefetches data without mounting/unmounting React trees, freezes non-hovered sidebar `<svg><mask>` sub-animations to eliminate 20-seat per-frame Skia mask re-rasterization, stabilizes `getCoalescedTurnStepItems` cache keys during streaming (`0% -> 99.9%` hit rate on 1,000+ step turns), and coalesces control-plane list frames at `200 ms`.
- **Native-Style Local File-Link Right-Click Context Menu, Unified-Brain Group Pill Dedup & Direct Workerless File Upload (`v18.34`, `v18.41`)**: Adds a glass-styled `.bt-menu` right-click menu (`FileLinkMenu`, `zIndex: 9999` above hover preview, bilingual EN/ZH) on Markdown file links, embedded images, and inline-code file mentions, backed by `fromWindow`-guarded Electron IPC `ds-bot:local-file-action` (`Show in File Explorer`, `Open with default app`, `Preview in sidebar` / `View full image`, `Copy full path` / `Copy file name` / `Copy folder path` / `Copy image`, `Save as…`, and `Open folder in terminal` with `wt.exe` / PowerShell / macOS Terminal fallback); suppresses the duplicate bottom floating group capsule when a unified single-brain Bot runs a group turn in its own session and displays `in <room> · <action>…` directly on the primary activity row; replaces upstream Blob Web Worker upload transport with a direct same-origin XHR + 30 s timeout + automatic `fetch` fallback (`direct-file-upload.js`) and raises `maxConcurrentFileUploads` floor to `6` to eliminate silent 35% upload hangs and global queue deadlocks across all 8 Harnesses, keeps the disabled Send button visible while attachments are uploading instead of swapping to the voice icon (`styles.js`), and expands `MINIMAX_BUSY_RE` (`acp.js`) to retry zero-progress `A prompt is already active for this session` races.
- **20,000-Char Bidirectional Private ↔ Group Soul Sync (`soul-sync.js`)**: Automatically injects incremental cross-surface updates as invisible `snapshot` messages at `step === 1` (`<= 20,000` chars total, `<= 6,500` chars unclipped per message, word-bounded `@BotName` matching, and durable `rt.save()` watermarks). Because DSH `agent/pre-step` `decision.messages` holds only the newly claimed turn-entry input appended after all `1..N-1` historical messages, prior-turn Prefix KV Cache remains 100% intact.

### 4. Vanilla DSH Cross-Platform Compatibility, Privacy Gate & 7×24 Hygiene

- **Vanilla Upstream DSH & macOS / Linux / CLI Compatibility (`dsh-compat.js`)**: Self-contained compatibility layer with zero cross-package relative imports or non-upstream symbol dependencies; supports macOS `.app`, Linux, Windows, and plain CLI runs out of the box, uses `Atomics.wait` zero-CPU sleep in `replaceFileSync`, and retains upstream `'background'` computer-use default (overridable via `DSBOT_DEFAULT_COMPUTER_LEVEL=off`).
- **Local-Only Diagnostic Privacy Gate**: Disables public GitHub issue submission and unsolicited bug-report skills, saving redacted diagnostic reports strictly to `<home>/logs/local-issues/`; makes update polling opt-in.
- **Optional Windows 12 GiB Native Node.js Host & DSH Runtime Patches**: Supports standalone `runtime/node.exe` + `DS_BOT_APP_EXEC` in `acp.js` and `native-project-registration.js`, accompanied by complete optional shell patches (`optional-electron-shell-patches/`, including `start-window.mjs`, `--max-old-space-size=12288` with graceful Electron fallback) and complete optional DSH runtime patches (`optional-dsh-runtime-patches/`: `ZSTD_DECODE_YIELD_INTERVAL_MS` `500 ms -> 15 ms`, `COLD_LOG_MEMO_MAX_ENTRIES` `2 -> 4`, `PREPARED_SESSION_CACHE_SIZE` `1/5 -> 6`, `MAX_CACHED_COLD_EVENTS` `4,000 -> 8,000`, with all sibling modules included).
- **Automated `state.json` & SQLite FTS5 Maintenance**: Externalizes `>512 B` segment notes to `part-notes/`, prunes orphan `works` from deleted Bots and stale receipts, slims event projections during history/usage scans, runs passive SQLite WAL checkpoints, and trims `>14`-day sealed colleague chatter above `450 MB` while preserving 100% of user `own_messages` and `.zstd` logs.

---

![Say one sentence to Chief, and it sets up the bots and the group chat](docs/images/team.png)

## Install

[**Windows x64 · Download v18.44.0**](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/download/v18.44.0/DS-Bot-Enhanced-18.44.0-win-x64-Setup.exe) · [SHA-256](https://github.com/Evergre7n/DS-Bot-Enhanced/releases/tag/v18.44.0) · [Build and verification](docs/windows-release.md)

1. Get the installer and `SHA256SUMS.txt` from the same release. Check the SHA-256 before opening the unsigned installer.
2. Install for your Windows account. The Start menu and desktop shortcuts are named **DS Bot Enhanced**. Electron, DSH and the Enhanced plugin are included.
3. Open Settings and connect a model. Enhanced has its own profile. Import a team only if you want to copy it.

Quit from the tray before uninstalling. User data stays on disk. This release provides a Windows x64 installer only. For other systems, use the source checkout. The upstream npm package `ds-bot` does not include these fork changes.

**Docker (NAS, Linux server)**

See [`docker/README.md`](docker/README.md).

## Setup

I strongly recommend that you set up your other bots and group chats by just talking to a bot.

### Web search

DS Bot selects its `auto` search provider for the whole profile. If you disable `web-search-auto`, also select another registered search provider in that profile. See [Web search](ds-bot/README.md#web-search) and the [recovery steps](docs/known-issues.md#web-search-fails-everywhere-after-turning-off-web-search-auto).

## Features

### Bot

You can do all your talking and work with one bot, in one window. You don't need to worry about the context behind it. The bot's details page shows its info, and there you can pick the model and thinking level you want it to use. You can switch models at any time, but I still recommend that you keep one model for a bot for a long time, and switch only when you really need to.

Bots also have memory. A bot remembers what you like and uses it in later work. You can manage its memory on the bot's details page, or just tell the bot.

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

All data stays on your own computer: in the folder you chose on first start in the desktop app (`~/.ds-bot` by default), or in `bot/` and `sessions/` in the DSH home folder (`~/.dsh` by default) for the plugin. Uninstalling the app or the plugin does not delete this data.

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
