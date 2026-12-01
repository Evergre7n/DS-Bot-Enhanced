# Derivative Modifications Ledger (Apache-2.0 Section 4(b))

Based on upstream `Fei-Craft/DS-Bot` `v0.3.10` (`Apache-2.0`).

## 1. Plugin Enhancements (`ds-bot/`)
- **30-Slot Warm RAM Deck & 8-Slot DOM Viewport Cap** (`src/client/ram-deck.js`, `src/client/sidebar.js`, `src/client/styles.js`): eliminates blank history flashes, caps active DOM subtrees to 8, debounces hover prewarm (90 ms), wraps sidebar rows in `React.memo`, and buckets session timestamps (3 s).
- **20,000-Char Bidirectional Continuity-of-Soul Sync** (`src/host/soul-sync.js`, `src/host/chat-index.js`): injects incremental invisible `snapshot` updates (`<= 20,000` chars total, `<= 6,500` chars unclipped per message) across each Bot's private DM and group sessions at `step === 1` without invalidating Prefix KV Cache.
- **Local-Only Diagnostic Privacy Gate** (`src/host/diagnostics.js`, `src/host/issue-report.js`, `src/host/goal-skills.js`, `src/host/connectors/index.js`, `src/client/feedback.js`): disables outbound public GitHub issue creation and saves sanitized diagnostic reports strictly to `<home>/logs/local-issues/`. Auto-update polling defaults to opt-in (`config.updateCheck === true`).
- **16,384-Token Low-Effort Handoff & Context Steward Resilience** (`src/host/parts.js`): raises `NOTE_MAX_TOKENS` to `16,384` and defaults custom reasoning routes to `reasoningEffort: 'low'` with automatic fallback when unsupported.
- **Quota & 429 Circuit Breakers + Connector Exponential Backoff** (`src/host/local-agents/adapter.js`, `src/host/models.js`, `src/host/connectors/index.js`): unwraps generic `ACP_UPSTREAM_ERROR` quota exhaustion (`2056` / `LOCAL_AGENT_QUOTA`), adds `15s -> 30s -> 60s` transient `429` route cooldown, and backs off failing MCP connectors (`15m -> 60m`).
- **Periodic State & SQLite FTS5 Cold-Index Maintenance** (`src/host/state-gc.js`, `src/host/chat-index.js`): trims stale `state.json` metadata, prunes orphan `works`, runs passive WAL checkpoints, and prunes >14-day sealed colleague chatter when `chat-index.sqlite` exceeds `450 MB` while preserving 100% of `own_messages`.
- **Native Node.js 12 GiB Host Compatibility** (`src/host/local-agents/acp.js`, `src/host/local-agents/native-project-registration.js`): supports running the DS Bot Host process under standalone `runtime/node.exe` via `DS_BOT_APP_EXEC` so Windows deployments can escape Electron's 4,192 MiB V8 Pointer Compression heap ceiling.

## 2. Optional Local Packaging Layers (Kept Separate Per Upstream Rule #1)
- Upstream `CONTRIBUTING.md` Rule #1 states: *"Build on DSH; never patch it."*
- Accordingly, optional Electron shell tweaks (`optional-electron-shell-patches/`, including the Windows native Node.js `--max-old-space-size=12288` Host launcher `host-process.mjs` / `host.mjs`) and local DSH runtime cold-cache slimming (`optional-dsh-runtime-patches/`, trimming `coldLogMemo` `30 -> 4`, `SessionObservationReader` `30 -> 6`, and `MAX_CACHED_COLD_EVENTS` `30,000 -> 8,000`) are isolated outside `ds-bot/` for standalone offline desktop packaging only and must never be submitted to upstream `Fei-Craft/DS-Bot`.
