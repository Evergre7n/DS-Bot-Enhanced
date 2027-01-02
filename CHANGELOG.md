# Changelog

All notable changes to DS Bot are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/). Before 1.0, a minor version can contain breaking changes.

## [18.45.130] - 2027-01-03

### Fixed

- Add automatic fallback wake-up for transient ACP/native/DSH upstream transport failures (`ACP_UPSTREAM_TRANSPORT`, `ACP_UPSTREAM_TIMEOUT`, `UPSTREAM_TIMEOUT`, `TRANSPORT`, `SERVER`, `NATIVE_TIMEOUT`, `NATIVE_FIRST_TOKEN_FAILED`, and generic `Internal server error` payloads such as MiniMax Code Runtime 500) in `ds-bot/src/host/turns.js`—covering peer requests, user turns, board-driven turns, and post-restart bootstrap adoption (`30s -> 60s -> 120s -> 5m -> 10m -> 15m` exponential backoff, single-flight pool probe, and host-blocked card `get(id) -> resume(id)` guidance) while continuing to exclude MiniMax auth/OAuth errors and physically isolated seats.
- Fix `ds-bot/src/host/im/index.js` (`session/event` outbound listener) omitting the `session` argument when calling `rt.displayItems(session.id, [event], session)`, which caused ordinary private IM replies and outbound workspace images to be silently dropped; resolve `test/im-outbound-images.test.js` (`12/12 PASS`).

## [18.45.129] - 2027-01-03

### Fixed

- Fix `ds-bot/src/host/task-board.js` (`peerReplyState` & `openPeerWork`): treat closed `status === 'done'` cards with zero `deliveries` (e.g. directly closed or state-cleaned cards) as `'submitted'` rather than `'restricted'`, and only yield `cancelled` cards when `includeCancelled: true` is requested instead of re-scanning all closed `done` cards—eliminating the last class of permanent `等 XXX 交回` zombie waits (e.g. `AGY0 -> DS5`) on closed peer cards.
- Retire ancient (`>=72h`) already-`resumed` orphan `inflight.json.recoveryTurns` entries in `ds-bot/src/host/resume.js::referencedInflightWorkIds()` when they have no `scheduleRecoveries`, no active `state.works`, no running same turn, and no open board card, eliminating recurring multi-minute startup `tier2` log rescans.

## [18.45.128] - 2027-01-03

### Fixed

- Retire zombie `inflight.json` `recoveryTurns` and dead `state.works` peer waits (`等 XXX 交回`) when all associated non-isolated board cards are already closed (`done` or `>=24h cancelled` without active attachments/notices) across `task-board.js` (`isPeerWorkTerminal`), `board-runtime.js`, `resume.js`, and `handoffs.js`, eliminating immortal stale waits without ever sending phantom replies while protecting active works, `<24h` cancelled drafts, and isolated seats.
- Add Layer-1 host-interrupted blocked-card continuation hints (`board-runtime.js::continuationBlockedHint`) so Direct and all-engine Bots receive explicit recovery guidance on blocked cards while preserving true `status='blocked'` and `get -> resume` semantics.
- Run periodic orphan `.tmp` sweeps inside the 30-minute `state-gc.js` tick (not only at `+20s` boot) so dead-PID `.tmp` files created during graceful shutdown clean up automatically after 10 minutes without requiring another restart.
- Resolve historical `test/diagnostics.test.js` drift (`21/21 PASS`) and clean 6 `eslint(no-unused-expressions)` warnings in `dev/shots-local-agents.mjs` (`oxlint`: `100 -> 94 warnings / 0 errors`).

## [18.45.127] - 2027-01-02

### Added

- Add safe idle-agent cold eviction module (`ds-bot/src/host/agent-evict.js`, wired via `state-gc.js` and `local-agents/index.js`) that captures native `ctx.agents.create`/`resume` `{ agent, dispose }` handles without patching upstream DSH packages, evicting idle archived segments (>=5m) and cold non-main Bot sessions (>=45m) behind 8 safety gates plus a post-flush `seq` race check (permanently protects Main Bots; instant kill switch via `DSBOT_DISABLE_AGENT_EVICT=1`).
- Add verified board `review` submission queue priority (`boardReviewPriority` in `delivery.js`, `task-board.js::hasPendingReviewReply`, `resume.js::movePendingToIndex`, and `board-flow.js::chooseWork`): pending worker `review` replies jump ahead of queued schedules, group reports, one-way notices, and ordinary peer messages in the issuer's serial queue with a 3-turn/item anti-starvation cap, while strictly staying behind human messages and `mainBotPriority` and excluding isolated seats.

### Fixed

- Optimize `ds-bot/src/host/task-board.js` (`withDeadlines()`) to skip closed/archived and reminder cards before regex deadline parsing and parent-activity aggregation (49.5x faster `countsOnly` P99 on 2,504 production cards: `50.985 ms -> 1.029 ms`).
- Fix `ds-bot/src/host/models.js` (`agent/request-error`) latent `TypeError: Cannot read properties of undefined (reading 'count')` across 429, upstream timeout, and `MALFORMED_RESPONSE` retry buckets when `turn` and `step` are both `undefined`.
- Fix one-off side-channel text asks (`memory tidy` / `review` / `summary`) in `adapter.js`, `acp.js`, and `memory-copy.js`: inject `ONE_OFF_NO_TOOLS_GUARD`, pick lowest reasoning effort via `pickLowestEffort`, and hard-reject ACP permission requests on `ephemeral` sessions (eliminating 360s timeouts and QuickJS crashes).
- Fix `ds-bot/src/host/local-agents/adapter.js` (`preemptNativeTurnForHuman()`) 12-second settle stall when the underlying engine is already idle (`12,015 ms -> 6.99 ms`).
- Extend `ds-bot/src/host/resume.js` `inflight.json` transient Windows `EPERM` rename backoff to 6 attempts and schedule a 600ms `.unref()` background retry cleared cleanly on stop.
- Port upstream `#4965` (`ds-bot/src/host/browser/session.js` & `refs.js`) for button-triggered `filechooser` uploads in `browser_upload`, write-target re-inspection before click, unexpected download cancellation, and `unknownByOrigin` lock.
- Resolve 5 historical test drifts (`history.test.js`, `earlier-body.test.js` Windows CRLF, `dsh-update.test.js` dynamic version/repo slug, `doctor.test.js` cross-platform fake pnpm, and `feedback.test.js` local-only privacy diagnostics verification).

## [18.45.126] - 2027-01-02

### Fixed

- Fix suspended-turn `STEER_CUT` preemption message loss in `ds-bot/src/host/local-agents/adapter.js`: settle externally aborted `suspended` native turns in `liveFor()` before entering the next turn so delayed `TURN_ABORTED_BY_USER` errors cannot kill a new user message, restrict non-Codex `openCall` user-reply matching strictly to interactive tools (`ask_user`, `show_view`, `browser_handoff`, `computer_handoff`) so ordinary host MCP calls (`task_board`, `read_own_chat`, etc.) cannot swallow a new user message, clear orphaned non-interactive pending entries on ACP preemption in `sendInput()`, and broaden `drain()` cancelled-turn queue resumption across all ACP adapters.
- Fix `ds-bot/src/host/board-intake.js` (`informational()`) so explicit no-reply one-way archive/record/addendum notices classify as `chat` instead of creating zombie task cards while preserving all directive and action-sentence guards.
- Port upstream `Fei-Craft/DS-Bot` security and stability fixes (`#4907`/`#4957`/`#4962` IM platform SSRF allowlist, hop-by-hop 3xx redirect validation, cross-origin sensitive-header stripping, filename traversal/CRLF sanitization, and `null`/array WS frame immunity across DingTalk/QQ/WeCom; `#4908` `schedule_delete` same-owner isolation & unowned Bot fail-closed; `#4916` Google Mail OAuth fail-closed `userinfo` verification; `#4963` Windows stdio MCP minimal system env & loopback `NO_PROXY`; `#4992` XLSX `<rPh>` skipping; `#4994` DOCX field/AlternateContent deduplication; `#4993` `plainToolSchema` local `$ref/$defs` inlining).
- Add allowlisted, `lstat`-guarded, dead-PID-verified startup orphan `.tmp` sweeper (`orphan-tmp-sweep.js` via `state-gc.js`), fix `scripts/windows/assemble.py` unpacked `ds-bot/office.js` integrity updates, export `MAX_BYTES` to fix legacy `memory-pending.test.js`, and clear 56 zero-risk `oxlint` warnings (`160 -> 100`, `0 errors`).

## [18.45.125] - 2027-01-02

### Fixed

- Fix large-session paginated cold-read regression introduced in `18.45.124` (`RESUME_HISTORY_UNKNOWN` timeouts): replace the `2500`-event `coldLogMemo` exclusion in `dsh-session-persistence-jsonl` with a bounded `2`-entry LRU cache and `15s` unref'd auto-eviction TTL, preserving single-decode pagination while guaranteeing zero resident heap retention after cold scans.
- Prevent `resume.js` startup recovery from cold-hydrating archived past segments on historical `disposed` + `resumed` records whose subsequent turns or board-restart preconditions prove no re-delivery can occur, include orphan `scheduleRecoveries` keys in startup reconciliation so deadlocked archived schedule entries retire cleanly without noisy `warn` logs, and expand regression coverage.

## [18.45.124] - 2027-01-02

### Fixed

- Eliminate two P0 host JS-heap OOM paths: `learning.js` now resolves session folders via zero-decompression `sessionPersistence.stat()` instead of permanently hydrating historical sessions with `resolveAgent()`, caps per-Bot pending history, bounds `partLines` scan pages, and persists progress incrementally per Bot; `resume.js` no longer cold-hydrates inactive sessions solely to check `status === 'running'`, breaks the archived-segment `scheduleRecoveries`/`scheduleOrigin` deadlock, and pre-checks archived segments via disposable cold snapshots.
- Bound `dsh-session-persistence-jsonl` `coldLogMemo` by event count (`<= 2500`), drop cached entries on write-open handoff, and release the write handle's `primed` reference after the initial full read.
- Guard `local-antigravity` model discovery during `loginSlot()` OAuth windows so concurrent probes do not read an empty Credential Manager and emit spurious `-32000: Authentication required` errors, and add throttled sign-in failover inside `askModels()`.
- Allow an original issuer to receive one follow-up review ticket after a deferred required-child rework failure when no department routing leader is assigned (`board-drive.js` / `board-pump.js`).
- Add opt-in, immutable-ID-based coordinator Main Bot engine switching (`coordinatorEngineSwitchIds` / `DSBOT_COORDINATOR_ENGINE_SWITCH_IDS`) keeping self-moves, other Main Bots, read-only seats, and protected/isolated seats strictly user-only, and guard `followEngine()` async rejections.
- Fix narrow-viewport composer toolbar crowding, 16-member `+` menu top clipping, and queue-dock file preview sizing (`styles.js`, `composer.js`, `queue-dock.js`, rebuilt `client.js`).

## [18.45.121] - 2026-12-31

### Fixed

- Let memory operations handle empty replies and provider failures through their own retry and fallback policy. Avoid retrying the same failed response in two layers.
- Keep short progress updates with inline labels in the expandable work log of Chinese chats. Preserve the full original text, failure notices and explicit language requests.
- Show the file reader's line limit and starting offset in the compact native tool list.

## [18.45.120] - 2026-12-31

### Fixed

- Keep a standalone `[PASS]` receipt in the background notes of a direct chat. Preserve the last visible reply in the conversation list.
- Ask Bots to match the user's language throughout a task. Group repeated English progress lines between native actions in Chinese conversations. Keep the original text available.
- Check accepted group deliveries before handling late restart reminders. Preserve evidence of an earlier interruption when a Bot later reports and resolves another blocker.

## [18.45.119] - 2026-12-31

### Fixed

- Retry a timed-out history read once when checking whether a Bot has already answered an interrupted request. Share the read across simultaneous checks. Retain the checkpoint when history is still incomplete or conflicting.

## [18.45.118] - 2026-12-31

### Fixed

- Keep model output, proposed memory text, chat names and raw exceptions out of new memory review diagnostics. Retain the operation and actionable failure reason when available.
- Tell Bots which messages qualify as delivery evidence, how to report an existing delivery without changing its ratings, and which card they may update in a continuation.

## [18.45.117] - 2026-12-31

### Fixed

- Report incomplete or malformed API responses in desktop diagnostics even when a background refresh handles the error. Keep the response body out of the report.
- Record failed native tools, commands that could not start and nonzero exits from active ACP sessions. A repeated receipt for the same call no longer needs a separate report.

## [18.45.116] - 2026-12-31

### Fixed

- Recognize a late private rework request when the original issuer has already accepted the exact replacement. Verify the saved request and the worker's tool results before closing the redundant turn.
- Tell the issuing Bot when a delivery is already accepted, including for isolated orders. Keep duplicate approvals blocked.

## [18.45.115] - 2026-12-31

### Fixed

- Recognize a verified submission made after a private request was interrupted, even when the request requires a reply. Confirm the submission to the original issuer without repeating the work.

## [18.45.114] - 2026-12-31

### Fixed

- Offer only applicable decisions during task reviews. Do not suggest retrying work on hold or asking for a new decision when the original external condition still applies.

## [18.45.113] - 2026-12-31

### Fixed

- Preserve long alert bodies in background notifications. Start a separate queue item when combining alerts would lose text or source references.

## [18.45.112] - 2026-12-31

### Fixed

- When a private notice from the task issuer arrives after a newer submission, show the current delivery status to its owner. Keep the full notice and prevent stale reminders from prompting duplicate submissions.

## [18.45.111] - 2026-12-31

### Fixed

- Recover a pending review when the original review notification was withdrawn before the reviewer picked it up. Verify the original queue events, owner and delivery before allowing one retry.

## [18.45.110] - 2026-12-31

### Fixed

- Allow the assigned Bot to include priority scores when reporting missing progress in the original chat. Required dependencies still gate delivery.
- Reconnect remote tools after a temporary connection failure. Retrying one tool leaves the other connections in place.

## [18.45.109] - 2026-12-31

### Fixed

- Ignore late login and refresh callbacks after the user cancels or disconnects. A manual sign-in can no longer reuse a previous account's refresh grant.
- Save connector credentials together and confirm the write before updating the in-memory values or closing a request card. Report storage failures to the user.
- Keep a manual retry from tearing down a newly recovered connection. Clear obsolete retry state on disconnect.

## [18.45.108] - 2026-12-31

### Fixed

- Cancel pending microphone access, recording and transcription in the native voice input when switching conversations. A click from a hidden composer can no longer start a recording.
- Let the owner of an interrupted assignment resume it and submit the result with its scores in the same turn. Unrelated tasks keep their original owner and progress.

## [18.45.107] - 2026-12-31

### Fixed

- Prevent the draft cache and native restore from attaching two copies of the same file.
- Ignore late dictation results from another conversation and keep voice mode paused if a previously submitted message fails.
- Keep delayed paste recovery out of a locked composer. Reject stale retries for files that were rebound to another session.
- Record an explicitly stopped schedule for review once, without replaying the work at the next startup.

## [18.45.106] - 2026-12-31

### Fixed

- Stop suggesting a dependency waiver on a task review with no eligible children. The bot now knows which card it can inspect and when it may act on a stopped child task.

## [18.45.105] - 2026-12-31

### Fixed

- Let intake and backfill recognize private file assignments that previously appeared in the backlog and then failed confirmation.
- Include saved checklist progress when a delayed private recovery arrives after work has already advanced. Closed-task and permission checks remain in force.

## [18.45.104] - 2026-12-31

### Changed

- Write fixed, local error markers for the desktop chat window. Repeated signals of the same class are counted together. A crash before the buffered count is written can lose that count.
- Reduce style recalculation when switching cached chats after resizing the composer.
- A bare next query now uses the same read-only path as nextTask. Review and assignment boundaries still apply.

## [18.45.103] - 2026-12-31

### Fixed

- Continue scrolling the conversation when an expanded work list reaches its edge.
- Avoid unnecessary history requests while earlier messages are still being rendered.

## [18.45.102] - 2026-12-31

### Fixed

- Continue loading earlier conversation text past folded work steps in a single action.
- Reduce layout work when switching Bots and keep the reader’s scroll position.
- Preserve rejected ZCode input status and reopen issuer review for verifiable interrupted rework.

See [the modification ledger](MODIFICATIONS.md) for prior Enhanced releases.

## [18.45.82] - 2026-12-29

### Added

- The board and Bot tools share a 60% importance and 40% urgency ranking. The task details show deadline adjustments and allow the user to override each rating.
- The Bot responsible for a user assignment can mark it complete after submitting evidence. The user can reopen it for revision. Tasks assigned by Bots still require the original issuer's acceptance.
- The review column groups older pending Bot decisions. Closed tasks keep their full delivery history.

### Fixed

- A rename that conflicts with a reserved name can fail immediately while a Bot or group is being created. Copies of the same Bot can prepare their sessions together. Folder and privacy changes still wait for the preceding copies.
- The Windows installer now includes the current theme sheets for page cards and the start window.
- A separate status update in an assignment no longer hides supported instructions for delegated work, a guide or a compatibility fix.
- Native agent recovery checks for an explicit refusal or a verified empty turn. Repeated usage totals cannot keep an idle request alive indefinitely.

## [18.45.55] - 2026-12-28

### Added

- The Task board shows assignments across Bots and groups. A Bot registers a recognized assignment before starting it. Cards include checklists, linked dependencies, verifiable deliveries and a review history. The original issuer can accept a result or return it with a reason.
- Dispatch, reminder, pause and cancellation have separate controls. Unconfirmed pauses and cancellations remain visible until the executing Bot can safely stop that card. Badges and filters are passive.

### Changed

- Long chats reuse stable conversation panels, defer inactive controls and release idle data. The host shares repeated history reads, bounds long-lived caches and sends only changed roster rows to compatible clients.

### Fixed

- Native ACP and Antigravity waits now respect the existing upper limit. Background probes cannot reset the last progress time solely because a child process is present, or restore a waiting indicator after a turn ends.
- Group background results reach the originating group after rechecking the task owner, membership and isolation settings.
- Context summaries request a reasoning level supported by the current route. If a provider rejects the optional setting, the summary can retry once without it.
- A pending return keeps its own delivery identity across later reminders. A failed receipt write after a successful send is reported without prompting another send.
- Unread peer requests that passed their deadline are retired before a restart can wake the recipient. Work that has started keeps its original recovery path.
- Follow-up requirements attach to the intended assignment across queued batches and restarts. A cancelled assignment cannot redirect those requirements to another card.
- The embedded browser yields to chat menus. Settled reasoning can be quoted, and ordinary message updates skip idle overlay measurements.
- Long handoff results stay available through a skipped shutdown save or a deferred Windows write. Cleanup checks both the committed snapshot and current references.
- Test hosts skip native Antigravity account discovery. A local test server can select the same isolation with `DS_BOT_NO_SYSTEM_ACCOUNTS=1`.

## [18.45.54] - 2026-12-27

### Fixed

MiniMax now takes project startup checks from the current native hook. A replayed reminder alone does not request another read. When verification is pending, the required checks still apply.

MiniMax and ZCode can resume an idle native session below its reported or configured capacity, even after three compactions or 240,000 tokens. Opening a fresh native session clears the previous usage measurement. The cumulative compaction count stays available for diagnostics.

## [18.45.53] - 2026-12-26

### Changed (DS Bot Enhanced `v18.45.53`)

- **Antigravity accounts follow only the DS Bot Settings choice** (`ds-bot/src/host/local-agents/agy-accounts.js`, `index.js`, `channel.js`, `src/client/local-agents-page.js`):
  - The desktop app is no longer followed: Antigravity Desktop logins neither switch nor enroll accounts, and an account written to the CLI credential from outside DS Bot is restored to the chosen slot. agy always runs isolated (`AGY_UNIFIED_LOGIN=0`) on DS Bot's own CLI credential. Quota (429) failover between slots stays.
  - Each slot card has **Sign in**: DS Bot starts a hidden `agy acp` and calls the official ACP `authenticate` method (`oauth-personal`), the user finishes Google sign-in in the browser, and the resulting refreshable CLI token is stored in that slot. A slot that still holds an unrefreshable desktop token is marked **Sign-in needed**.
  - The credential helper gains a `delete` operation limited to DS Bot's own `gemini:antigravity` target.

## [18.45.52] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.52`)

- **Sign-in failures during capability lookup now reach the Antigravity account failover** (`ds-bot/src/host/local-agents/adapter.js`, `agy-accounts.js`):
  - A `LOCAL_AGENT_SIGNIN` raised while resolving the model happens before `stream()`, so `tryAgyFailover()` never ran and seats on an unrefreshable slot failed every turn. `resolveModel()` now calls `failoverAgyAccount(…, 'LOCAL_AGENT_SIGNIN')` (throttled to once per 60 s per route) and re-probes when the active account changed.
  - Restoring the authenticated Desktop slot now uses an `auto-failover:` reason so blocked seats are unblocked and resume automatically.

## [18.45.51] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.51`)

- **429 auto-failover no longer strands seats on an expired desktop-unified alternate slot** (`ds-bot/src/host/local-agents/agy-accounts.js`):
  - `failoverFromAccount()` now checks whether a `unified`-origin alternate slot that differs from the Desktop unified login has an expired access token (which always fails with `oauth2: "unauthorized_client"` under `AGY_UNIFIED_LOGIN=0`) and skips it instead of dropping seats from recoverable quota cooldown into permanent `LOCAL_AGENT_SIGNIN`.
  - If an older untagged slot hits `LOCAL_AGENT_SIGNIN` in isolated mode while the Desktop unified slot is only in quota cooldown, the failing slot is tagged `tokenOrigin: 'unified'` with a 30-minute cooldown and the authenticated Desktop slot is restored as active/preferred so seats recover automatically once quota resets.

## [18.45.50] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.50`)

- **Upstream auto-continuation covers stream-reader death & empty-response wrappers** (`ds-bot/src/host/turns.js`):
  - Classify `ERR_INVALID_STATE` when paired with stream-abort / reader-dead / Cloudflare 52x messages (such as `ZCode turn failed: ERR_INVALID_STATE reader dead` triggered by an upstream Cloudflare 5xx HTML page), as well as `LOCAL_AGENT_EMPTY_RESPONSE`, `ERR_STREAM_PREMATURE_CLOSE`, and Undici socket/body/headers/connect timeouts as recoverable upstream failures.
  - Unrelated `ERR_INVALID_STATE` errors without transient stream indicators and non-retryable auth/policy errors remain excluded.

## [18.45.49] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.49`)

- **Seamless Antigravity Desktop account switching and accurate auth-failure propagation** (`ds-bot/src/host/local-agents/agy-accounts.js`, `index.js`, `adapter.js`):
  - `syncFromSystemInternal()` now distinguishes an active Desktop unified account switch (`gemini:antigravity-unified` already switched to the same account without a manual override) from a retiring worker writing back to `gemini:antigravity`, instead of reverting the switch back to the previous slot's expired unified token (which failed with `oauth2: "unauthorized_client"` under `AGY_UNIFIED_LOGIN=0`).
  - Vault slots now track `tokenOrigin` (`cli` vs `unified`) so Desktop unified copies never overwrite an existing independent CLI token, while unified-origin slots stay refreshed.
  - `index.js:canFollow()` no longer blocks desktop-account follow behind a single busy Antigravity seat because `onAgyAccountChanged()` already marks in-flight workers with `closeAfterTurnForAccountSwap=true`.
  - `adapter.js:resolveModel()` no longer disguises `-32000 Authentication required` during capability lookup as `LOCAL_AGENT_MODEL` (`Native saved thinking-level capability lookup failed`); it triggers one account sync + fresh probe retry and otherwise surfaces `LOCAL_AGENT_SIGNIN`.

## [18.45.48] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.48`)

- **Antigravity unified-login isolation is decided per account** (`ds-bot/src/host/local-agents/agy-accounts.js`, `index.js`):
  - DS Bot launched agy with `AGY_UNIFIED_LOGIN=0` whenever it managed an account. After the desktop re-logged into the same account, the credential was desktop-minted; forced through the legacy login path it got a degraded catalogue (no Helium, fewer thinking levels) and conversations created before the re-login were refused with `403`.
  - The account manager now remembers which account the desktop unified login holds, and isolation applies only when that account differs from the active slot or is unknown.

## [18.45.47] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.47`)

- **Antigravity catalogue refresh probes on a fresh worker** (`ds-bot/src/host/local-agents/antigravity.js`, `adapter.js`):
  - A worker that resumed a conversation created under a previous login switches to that conversation's project and can advertise a stale catalogue (a saved thinking level missing), so the v18.45.46 re-probe kept failing every turn before reaching the fresh-conversation path.
  - The bounded re-probe now uses `listModels({ fresh: true })`, which skips the cached catalogue and any active worker and asks a temporary worker instead. Ordinary listings are unchanged.

## [18.45.46] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.46`)

- **Antigravity seats recover by themselves after the same account logs in again** (`ds-bot/src/host/local-agents/adapter.js`):
  - A desktop re-login rewrites the credential for the same account. Resuming a native conversation created under the previous login was then refused on every turn with `403 PERMISSION_DENIED` or `Select an available model`, although a fresh conversation on the same token worked.
  - With no native side effect yet, the adapter now retires that conversation once, drops the cached catalogue and replays the turn on a fresh conversation (single-shot, never after tool calls or progress).
  - When a saved thinking level is missing from the cached Antigravity catalogue, the catalogue is re-probed once (at most every 60 s per route, 30 s bound) before the strict check; efforts are never clamped or aliased.

## [18.45.45] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.45`)

- **Stopped background tasks no longer leave ghost running turns** (`ds-bot/src/host/resume.js`):
  - A stopped or settled task leaves `chatOwners` before its final `turn/end` lands; the session-event handler returned early for non-Bot sessions, so the task's last running-turn note stayed in `inflight.json` indefinitely (read as a 40-minute stall and offered to restart recovery).
  - The non-Bot branch now drops the note for a matching final `turn/end`, while shutdown disposals (`aborted/disposed`) and interrupted schedule turns stay noted exactly as before.

## [18.45.44] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.44`)

- **Host no longer exits when the built-in browser hits a duplicate iframe attach** (`optional-dsh-runtime-patches/patched-playwright-core/coreBundle.host-guard.patch.json`, applied by `scripts/windows/assemble.py`):
  - A duplicate child `Page.frameAttached` CDP event made `FrameManager.frameAttached` assert; the error escaped `CRSession` event dispatch as an unhandled rejection and the Host's fail-loud handler exited the whole process, restarting every Bot.
  - Child frame attach is now idempotent (returns the known frame), and CDP event listener failures are logged as `[playwright-guard]` instead of escaping as unhandled rejections.
  - The patch is pinned to the exact upstream `playwright-core 1.64.1` base hash and result hash; any drift fails the build.

## [18.45.43] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.43`)

- **Per-model upstream recovery pool isolation for multi-model ACP gateways** (`ds-bot/src/host/turns.js`):
  - Key `upstreamPoolKeyOf()` by normalized `(provider, scope, modelId)` (`${base}::${modelId}`) and recompute pool keys dynamically during `unblockUpstreamPoolSiblings()` and the `15s` recovery sweep so healthy turn completions on unrelated models behind the same multi-model gateway (e.g., DeepSeek/Kimi/GLM vs. Gemini) never prematurely wake failing models out of exponential backoff (`30s -> 60s -> 2m -> 5m -> 10m -> 15m`), while seats sharing the exact same failing model still coordinate via one single-flight canary and `800 ms` staggered sibling wakeup.

## [18.45.42] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.42`)

- **Authoritative Antigravity `preferredSlot` persistence & CredMan self-healing against retiring-worker token writebacks** (`ds-bot/src/host/local-agents/agy-accounts.js`, `adapter.js`):
  - Persist opaque `preferredSlot` (`'A'`|`'B'`) and `preferredAccountId` (SHA-256 hash, zero PII) in `agy-accounts.dpapi.json` whenever a slot is activated (`switchToSlot`, `failoverFromAccount`, or `desktop-login`).
  - In `syncFromSystemInternal()`, detect when an inactive already-enrolled slot overwrites `gemini:antigravity` (e.g., an in-flight retiring `agy.exe` worker refreshing its old OAuth token mid-turn or during shutdown drain): preserve the refreshed token inside that inactive slot's DPAPI snapshot, immediately write the authoritative `preferredSlot` back into `gemini:antigravity`, and never emit a spurious `'external-login'` switch. Brand-new unseen external logins still enroll normally.
  - Restrict `LocalAgentAdapter.tryAgyFailover()` strictly to `LOCAL_AGENT_QUOTA` (429/5h quota) and `LOCAL_AGENT_SIGNIN` so transient `403 PERMISSION_DENIED` responses never silently move DS Bot off the user's selected account.

## [18.45.41] - 2026-12-26

### Added & Fixed (DS Bot Enhanced `v18.45.41`)

- **Upstream continuous auto-continuation engine (Option 2 peer-hold + single-flight canary + sibling wakeup)** (`ds-bot/src/host/turns.js`, `roster.js`, `channel.js`):
  - Classify transient upstream failures (numeric HTTP status codes like ZCode `code: "503"`, HTTP `408/409/425/429/5xx`, network disconnects, ACP progress/stall timeouts, empty responses, and unexpected CLI exits) via `isUpstreamRecoverableFailure()` while strictly excluding permanent/auth/policy/permission/context/user-abort/quota errors.
  - Drive continuous exponential backoff (`30s -> 60s -> 2m -> 5m -> 10m -> 15m` cap) on a `15s` sweep with single-flight canary probing per upstream `(provider, sub-channel)` pool, `800 ms` staggered sibling wakeup upon canary recovery (`unblockUpstreamPoolSiblings()`), and side-effect-safe continuation prompts (`buildUpstreamContinueText()`).
  - Hold `peerRequest` / `work` parent failure notices across the first 2 short retries (`30s`, `60s`), deliver the real completed answer directly to waiting parents if attempt 1 or 2 succeeds, and notify waiting parents once if attempt 3 (`2m`) still fails while continuing background recovery probes.
  - Reset upstream backoff immediately when switching a Bot to another model (`roster.js`) and flush pending held peers cleanly when the user clicks Stop (`stopChat`).
- **Persist Antigravity account slot switches across DS Bot & Desktop restarts + 403 account-permission auto-failover** (`ds-bot/src/host/local-agents/agy-accounts.js`, `adapter.js`, `index.js`):
  - Persist opaque `followedLogin`, `manualOverrideDesktopId`, and unexpired `cooldowns` in `agy-accounts.dpapi.json` (zero PII) so manually selected A/B slots survive both DS Bot restarts and Antigravity Desktop restarts on the same Desktop account without `followDesktop()` snapping back, while still following genuine Desktop account changes and empty CLI logins.
  - Detect Antigravity `PERMISSION_DENIED (code 403): The caller does not have permission` as `LOCAL_AGENT_ACCOUNT_PERMISSION`, apply a persisted 30-minute cooldown, transparently hot-swap and replay zero-progress turns on the alternate slot, and auto-resume blocked sibling Antigravity seats on `auto-failover:*` account swaps.

## [18.45.40] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.40`)

- **Full-stack adversarial audit hardening (24 findings across P0/P1/P2) & multi-hop peer reply UI display fix**:
  - **Multi-hop parent-handoff `Replied to <Bot>` rendering** (`ds-bot/src/client/text.js`, `ds-bot/src/client/cells.js`, `ds-bot/client.js`): add `extractPeerReplyRecipient()` so turns triggered by a child `role === 'reply'` / `report` that automatically route the consolidated answer back to an upstream asking Bot (`your answer goes to <Bot>`) render as clickable `Replied to: <Bot>` (`已回复：<Bot>`) lines instead of being mislabeled as `Background note` (`后台小结`).
  - **Host & runtime cycle/freeze/timeout hardening** (`optional-electron-shell-patches/host.mjs`, `optional-dsh-runtime-patches/patched-agent-loop/index.js`, `optional-dsh-runtime-patches/patched-conversation/client.js`, `ds-bot/src/host/usage.js`, `ds-bot/src/host/parts.js`): keep the event-loop watchdog Worker thread alive by removing inner `timer.unref()`, guard the first `replacements` loop and `overlapsRecovery()` against cycles, bound all 4 remaining `session.prompt()` call sites to 30s and guard `nativeSendDB()` `onblocked` races, stream corrupt `.zstd` usage recovery asynchronously, fix `parts.js` `rootOf`/`flush(true)` history truncation, and switch cold frame offsets to `Float64Array`.
  - **Handoff finality, isolated-seat privacy & Windows/ACP process hardening** (`ds-bot/src/host/handoffs.js`, `turns.js`, `privacy.js`, `adapter.js`, `acp.js`, `agy-accounts.js`, `antigravity.js`, `claude.js`, `jsonrpc.js`, `lines.js`, `process-liveness.js`, `chat-index.js`, `diagnostics.js`, `tool-circuit-breaker.js`, `dsh-update.js`, `resume.js`, `headless-window-policy.js`, `optional-bridges/zcode-native-bridge/*`, `optional-electron-shell-patches/host-process.mjs`, `scripts/scan.mjs`, `scripts/windows/setup.nsi`): settle waiting parent works via `expireWork()` -> `abandonWork('ttl-expired')` on inbox TTL expiry; wire `DSBOT_ISOLATED_SEAT_IDS/NAMES` into `isProtectedBot()` across all privacy/group/MCP/task surfaces; fix turn-1 `tryAgyFailover` `hasHandedBefore` rollback, `steeredPreempt` block closure & Hydrogen queue dispatch, multi-day quota duration parsing, `acp.js` `promptTurn` cleanup, ZCode `acp-effort.mjs` `rejectHeld`/`activePrompts`/EPIPE guards, Windows `taskkill.exe /T` root-kill races, PID-reuse creation-time checks, decoupled `host-unpacked` shell/plugin version validation, `SQLITE_BUSY` index protection, `lineSplitter.flush()`, expanded log/scanner redaction, and PowerShell expandable Here-String subexpression checks.

## [18.45.39] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.39`)

- **Wake idle agents on in-place patrol alert coalescing & prioritize active bot own-chats on startup recovery**:
  - In `coalesceOrEnqueuePatrolWake()` (`ds-bot/src/host/channel.js`), call `agent.wakeDriver()` whenever a live incoming patrol alert coalesces in-place via `agent.inbox.replace()` into a sitting `next-turn` item while the agent is idle (keeping fold-only `incoming === null` non-waking so user-stopped sessions are never woken on open).
  - In `resumeAll()` (`ds-bot/src/host/resume.js`), prioritize active bot own-chat sessions (`currentBotChats`) ahead of archived segments and room sessions in Tier 1 recovery so queued messages drain immediately after restart.

## [18.45.38] - 2026-12-26

### Fixed (DS Bot Enhanced `v18.45.38`)

- **Antigravity 1.6.4+ unified-keyring failover isolation & mid-turn quota proactive switch**:
  - Pass explicit `AGY_UNIFIED_LOGIN=0` from managed `AntigravityEngine` workers (`ds-bot/src/host/local-agents/antigravity.js`, `index.js`) when the Windows dual-slot credential vault is active so `agy.exe 1.6.4+` honors DS Bot's `gemini:antigravity` slot target instead of being overridden by Antigravity Desktop's `gemini:antigravity-unified` credential, while leaving Desktop credentials completely untouched.
  - Add read-only `readUnifiedCred()` bootstrap and empty-slot auto-enrollment (`stripUnifiedCredFields()`) in `ds-bot/src/host/local-agents/agy-accounts.js` so users who sign in via Antigravity 1.6.4+ Desktop or CLI unified login seamlessly seed `gemini:antigravity` and populate empty A/B slots without writing back to `gemini:antigravity-unified`.
  - Allow `LocalAgentAdapter.tryAgyFailover()` (`ds-bot/src/host/local-agents/adapter.js`) to proactively switch slots, record parsed `Resets in ...` cooldowns, and recycle exhausted workers even when `LOCAL_AGENT_QUOTA` / `LOCAL_AGENT_SIGNIN` occurs mid-turn (`nativeProgress === true`) or on a retried alternate slot, while strictly never replaying side-effectful turns.

## [18.45.37] - 2026-12-25

### Fixed (DS Bot Enhanced `v18.45.37`)

- **Prevent permanent composer `sending` freeze, guard host cycle loops & add event-loop watchdog**: wrap `session.prompt()` inside `sendNativeIntent()` (`optional-dsh-runtime-patches/patched-conversation/client.js`) with a bounded `30s` timeout that abandons stalled RPCs and unlocks the composer with a clear error while retaining the draft and idempotent `requestId` in IndexedDB; add cycle guards to `rootOf()` in `ds-bot/src/host/parts.js` and the `replacements` chain walk in `optional-dsh-runtime-patches/patched-agent-loop/index.js`; and add an unref'd Worker-thread event-loop watchdog in `optional-electron-shell-patches/host.mjs` that logs `HOST_EVENT_LOOP_FROZEN` diagnostics if the host main thread stalls for `>=30s`.

## [18.45.36] - 2026-12-25

### Fixed (DS Bot Enhanced `v18.45.36`)

- **Display full Antigravity A/B slot account addresses in local desktop Settings**: update `isLocalAccountSettings(request)` in `ds-bot/src/host/channel.js` to recognize DSH's local HTTP bridge placeholder URL (`http://dsh.internal/api/bot`) and verify the real `Host` / `Origin` headers strictly against loopback (`127.0.0.1`, `[::1]`, `localhost`) while hard-rejecting `liveshare.internal`, remote hosts, and cross-origin requests; plain addresses remain confined to the local Settings response and are never persisted to `state.json` or logs.
- **Prevent 60s dual-exhausted Antigravity quota failover ping-pong**: add `parseQuotaCooldownMs()` in `ds-bot/src/host/local-agents/agy-accounts.js` (wired from `adapter.js` and `local-agents/index.js`) to parse actual `Resets in ...` cooldown durations (clamped to `[fallback, 6h]`) when `LOCAL_AGENT_QUOTA` fires, stopping minute-by-minute slot thrashing that previously disrupted active sibling turns (`LOCAL_AGENT_RESUME_UNVERIFIED` / `MCP_SESSION_CLOSED`) when both slots hit their 5h cap.

## [18.45.35] - 2026-12-25

### Fixed (DS Bot Enhanced `v18.45.32–v18.45.35`)

- **Graceful-shutdown mid-step durability & parallel adapter teardown (`v18.45.35`)**: add a bounded post-`cancel` `settle` phase (`3.5s` normal / `1.2s` freeze, `disposeMs` raised `5s -> 9s`) in `optional-dsh-runtime-patches/patched-dsh-shutdown-drain/shutdown-drain.js` paired with `Agent.settleShutdownCancel()` in `patched-agent-loop/index.js` so interrupted steps always persist streamed `interruptedBlocks()` (`assistant/message`, `interrupted: true`) and flush session journals before disposal; parallelize `LocalAgentAdapter.dispose()` with `Promise.allSettled` so closing many local engines never starves shutdown flush; and align `resume.js` `peerRequest` and `work` recovery branches to resume cleanly flushed `aborted(disposed)` turns identically to `interrupted`.
- **Steer preemption race, Antigravity 5h quota banner, terminal `ACP_SESSION_BUSY` recycle & host recovery fixes (`v18.45.34`)**: add a `drain()` `finally` fallback `stopTurn`, `case 'error'` `steeredPreempt` queue dispatch on `TURN_ABORTED_BY_USER`/`ABORTED`, `liveFor()` `stopping` anti-hang & stale-turnId cleanup, `ACP_SESSION_BUSY` terminal live recycling (preserving persisted `cliSessionId` for clean `session/load`), and `markShutdownYieldCheckpoint()` (`turns.js` + `adapter.js` + `local-agents/index.js`) so shutdown-yielded native turns resume without `NATIVE_CONTINUATION_UNVERIFIED`; detect Antigravity `Individual quota reached` 5h banners on both clean turns and post-tool turns in `antigravity-status.js` (with strict transcript witness anti-false-positive checks); remap room-scoped `botShot()` calls in `memory.js` to the keeper Bot's chat session ID; deduplicate per-boot `SCHEDULE_RECOVERY_UNKNOWN` warnings and retry `logOf()` once on concurrent history cut changes in `resume.js`; and classify `500/502/503/504` / `no healthy upstream` as retriable `ACP_UPSTREAM_TRANSPORT` in `optional-bridges/zcode-native-bridge/acp-effort.mjs`.
- **Native ACP maximum context-window negotiation & per-worker ZCode model isolation (`v18.45.32–v18.45.33`)**: add `maximumAcpContext()` / `selectMaximumAcpContext()` and isolated per-worker `DSBOT_ZCODE_SESSION_MODEL` env scoping in `ds-bot/src/host/local-agents/acp.js`, and preserve compaction summary headroom when trigger ratio reaches `1.0` in `ds-bot/src/host/parts.js`.

## [18.45.31] - 2026-12-25

### Fixed (DS Bot Enhanced `v18.45.1–v18.45.31`)

- Dual-layer fix for isolated native ACP `Load the existing native session before using its id. (JSON-RPC -32602)` session-desync failures (`v18.45.31`): exit the isolated `optional-bridges/zcode-native-bridge/acp-effort.mjs` wrapper immediately when its owned `zcode`/`minimaxCode` child dies (and fail any in-flight prompt fast with `ACP_UPSTREAM_TRANSPORT`), align bridge idle timeout to 8 min (after Host's 6-min graceful close), and add `isUnloadedNativeAcpSessionError` in `ds-bot/src/host/local-agents/adapter.js` to evict stale bridges, roll back `handed` on zero progress, and transparently reload via `session/load` once (`RESUME_RETRIED`).
- Multi-step user-facing report foreground promotion (`v18.45.29–v18.45.30`): scan all settled turn text segments (`allTurnTexts`) in `src/host/turns.js` and `src/client/text.js` so substantive reports addressed to the user are promoted out of background notes even when a colleague receipt lands later in the same turn.

## [18.45.28] - 2026-12-24

### Fixed (DS Bot Enhanced `v18.45.1–v18.45.28`)

- Automatically promote substantive user-facing scheduled reports (daily/weekly/formal summaries) and direct user-addressed summaries out of background notes into foreground chat bubbles and sidebar previews when a Bot omits `report_to_user`, via shared classifier `ds-bot/src/shared/user-report-promotion.js` wired consistently into `src/client/text.js`, `src/host/parts.js`, and `src/host/turns.js`, while preserving strict folding for silent patrol closeouts, 0-Token watchdog alerts, colleague messages, and in-progress streaming steps.

## [18.45.27] - 2026-12-23

### Fixed (DS Bot Enhanced `v18.45.1–v18.45.27`)

- Fix `TypeError: Assignment to constant variable.` in `ds-bot/src/host/local-agents/adapter.js` (`drain()`) where `const event` was reassigned on filtered text chunks (`let event`); add full-host `esbuild` static bundle verification across `plugin.js` and an end-to-end `LocalAgentAdapter.drain()` streaming unit test to prevent runtime `const`-reassignment regressions.

## [18.45.26] - 2026-12-23

### Added (DS Bot Enhanced `v18.45.1–v18.45.26`)

- Native Antigravity session quarantine, 260K proactive rotation & replay scrubbing (`v18.45.26`): extend `runaway-turn-guard.js` to catch direct `\n<USER_REQUEST>\n[Message|Private progress update|...` envelopes across chunk boundaries; quarantine any native `cliSessionId` whose stream triggers runaway truncation (`runawayPoisonedCliSessionId`) and proactively rotate native Antigravity sessions at `AGY_ROTATE_TOKENS = 260,000` tokens (`DSBOT_AGY_ROTATE_TOKENS`) at idle boundaries with seamless single-chat 24-message/48KB bridged replay; and scrub assistant tails via `stripRunawayRoleBoundary` inside `renderReplayText` and `digestChunks` so historical runaway tails never re-enter fresh native sessions.

## [18.45.25] - 2026-12-23

### Added (DS Bot Enhanced `v18.45.1–v18.45.25`)

- Local-agent picker polish, HMR locale self-healing & runaway role-boundary guard (`v18.45.25`): deduplicate custom MiniMax Code ACP routes against built-in `local-minimax-code` with the official MiniMax icon; add official 64x64 icons for custom `DSH` and `ZCode` ACP routes across cards, settings, sidebar badges, and `HeaderPill`; strip raw local command/file paths from custom agent cards and remove the parenthetical suffix from `Gemini CLI`; add `ds-bot/src/shared/runaway-turn-guard.js` streaming/display truncation to block long-context models from persisting hallucinated `\nuser\n<USER_REQUEST>` turns after `[PASS]`; add browser locale fallback plus `ds-bot:locale-ready` step-fold resync so collapsed work-step labels stay localized across client HMR reloads; and whitelist `node_modules/@deepseek-ai/dsh/lib/` in `scripts/windows/assemble.py` for clean `shutdown-drain.js` Windows overlay packaging.

- Header TDZ hotfix & full Windows overlay packaging (`v18.45.24`): hoist `const tool = tools.at(-1)` above `M-1` pulse tracking in `src/client/activity-row.js` to prevent `ReferenceError` unmounting `HeaderPill` during running turns, add source+bundle TDZ regression guards, and map all 17 `optional-dsh-runtime-patches` modules (including `dsh-sandbox`, `dsh-tool-fs-search`, and `shutdown-drain`) in `scripts/windows/assemble.py`.

- Tool circuit-breaker epoch isolation (`H4`), interactive handoff/question-reply audience restoration (`Problem A`), long-turn step pulse (`M-1`), wrapper-aware child liveness filtering (`M-2`), and ACP `usage_update` fallback + `usageView()` `asOf`/`watermark` completeness metadata (`M-3`) (`v18.45.23`): stamp `breakerEpoch` on breaker tickets to eliminate stale-epoch clears (`C6`) and half-open `403` floodgates (`C5`) while separating `parent_span_id` from `tool_call_id`; subscribe to `'user-question-reply'` turn nodes so foreground replies after `browser_handoff`/`computer_handoff`/`ask_user` completions never fold into `Background note`; add `>=15s` turn step-progress pulses via zero-dep `src/shared/turn-pulse.js`; exclude idle persistent MCP/bridge wrappers via `CommandLine` in `process-liveness.js`; extend `ZCODE_BUSY_RETRY_DELAYS_MS` to `186s` across 8 backoff steps.
- Single-flight ACP preemption isolation, deterministic orphan watch abort & zero-progress busy guard (`v18.45.22`): block `mainBotPriority` mid-turn preemption on single-flight native ACP seats (preserving urgent human preemption), extend ACP preemption settle timeout to `12s` with mid-window `session/cancel` and deterministic `acpPromptWatch.abortForPreempt()` cleanup, include `acpPromptWatch` in `isNativeEngineActive`, wait for recently cancelled watches and retry zero-progress local `ACP_SESSION_BUSY` rejections cleanly (`6` backoff steps / `101s`), and inspect `error.data.details` / `detail` / `message` in `acp-effort.mjs` `normalizeError`.
- Active-part `read_own_chat` recall & disguised HTTP 400 ZCode upstream transport resilience (`v18.45.21`): allow `read_own_chat({ part: currentPart })` to return recent active-part lines (respecting schedule `prefixEndSeq`) and classify disguised `400` upstream transient faults (`upstream_error`, `degraded`, `timeout_isolated`) as retriable `ACP_UPSTREAM_TRANSPORT`.
- Sub-2s cold-start instant conversation opening (`v18.45.20`): persistent atomic `.jsonl.zstd` header cache (`../cache/jsonl-header-cache-v1.json`) with 16-way list concurrency and `UV_THREADPOOL_SIZE=16`, UI-first startup barrier deferring `resume.js` / `dsh-schedule` cold hydration until after the initial main chat opens, `ClientSessions.seedKnownSession()` instant direct `session.follow`, idempotent `listedOpener`, and poll-stable `useLandOnMainBot`.
- Long-task background progress badges, 180s headless child-process liveness probes (`process-liveness.js`), and four-class turn error classification (`TURN_ABORTED_BY_USER`, `REMOTE_PROCESS_EXIT_NONZERO`, `LOCAL_AGENT_NETWORK_DISCONNECTED`, `EXECUTION_STALLED_TIMEOUT`) (`v18.45.19`).
- In-queue `platform-alert-outbox` patrol alert auto-coalescing and legacy multi-item backlog self-folding in `channel.js` (preserving original queue arrival ID and priority order, pinning `critical`/`P0` alerts, deduplicating repeated bursts, capping merged payloads at `16 KB`, and isolating human, peer, and calendar turns).
- Host-level session tool circuit breaker (`tool-circuit-breaker.js`) with permanent critical-tool exemptions (`report_to_user`, `message_bot`, `post_to_group`, `schedule_*`, interactive handoffs, local file primitives) and fail-closed enum-only OpenTelemetry GenAI telemetry (`logs/tool-telemetry.jsonl`).
- 5-slot hard-pointer compaction retention contract (`CHECKPOINT_PROMPT`) and prefix-cache-safe static 2-line `[Segment Tail Re-Anchor]` in `steward.js`, plus a `200K`-window cold-start memory budget fallback in `memory.js`.
- Lossless all-channel model catalog refresh endpoint, UI trigger, and `platform-refresh-models-outbox.json` consumer across Direct API providers and local CLI harnesses.

### Changed

- Strict per-session `dsbot_<8hex>` MCP identity isolation and per-seat Antigravity worker residency (`cap = 10`, `120m` idle keep-alive, `maxWorkerMcpOpens = 64`), alongside `MAX_IDLE_HEAVY_ACP = 3` LRU hibernation and Windows `taskkill /T /F` subtree reaping for heavy ACP routes.
- Smart coalesced work-step folding across background turns, settled thinking rows, and multi-phase `RamDeck` switches, plus `WeakMap`-cached roster selectors and shared rAF `MutationObserver` rendering optimizations.

### Fixed

- Bounded authoritative `_zcode/turnState` and `usage_update` ACP liveness heartbeats (preventing false `360s` `ACP_PROGRESS_TIMEOUT` kills during long CoT reasoning, large invisible delta streams, or background compaction waits) and zero-progress ZCode/MiniMax session-busy backoff retries.
- `>4 MB` tail-window Antigravity transcript witness, 2-char CJK tail flush, automatic handoff turn release, DSH v4 `tool/result` status clearing, `240K+` bloated ZCode/MiniMax session rotation, raw `.zstd` token-usage recovery, Grok Build / Cursor mode & catalog discovery, and Windows `state.json` 60-retry jittered atomic replacement. See [MODIFICATIONS.md](MODIFICATIONS.md) for the full module-by-module ledger.

## [0.3.2] - 2026-11-09

### Added

- You can organize the sidebar into collapsible sections: create sections, drag Bots and groups between them, or let the Main Bot organize the team for you. ([#836](https://github.com/Fei2411/DS-Bot/issues/836), [#875](https://github.com/Fei2411/DS-Bot/pull/875), [#1176](https://github.com/Fei2411/DS-Bot/pull/1176))
- Creating or editing a Bot puts its runtime (DeepSeek Harness model or a local agent CLI) in one selector, and you can set the reasoning effort of a Codex CLI Bot. ([#916](https://github.com/Fei2411/DS-Bot/issues/916), [#1059](https://github.com/Fei2411/DS-Bot/issues/1059), [#1087](https://github.com/Fei2411/DS-Bot/pull/1087), [#1088](https://github.com/Fei2411/DS-Bot/issues/1088), [#1135](https://github.com/Fei2411/DS-Bot/pull/1135), [#1137](https://github.com/Fei2411/DS-Bot/pull/1137))
- Memory layers and tidy: entries carry an id, an optional end date and a pin; `MEMORY.md` writes spill to topic files when full instead of failing; changes reach a running conversation without invalidating its prompt cache; related topic entries are recalled at the start of a turn; automatic reviews write team learnings to topic files until you add them to every Bot; changed memories are tidied once a day with one-click undo; you can move an entry to another scope from the memory panel; and Bots can read a public Bot's memory on demand. ([#214](https://github.com/Fei2411/DS-Bot/issues/214), [#453](https://github.com/Fei2411/DS-Bot/issues/453), [#797](https://github.com/Fei2411/DS-Bot/issues/797), [#925](https://github.com/Fei2411/DS-Bot/issues/925), [#1185](https://github.com/Fei2411/DS-Bot/issues/1185), [#1202](https://github.com/Fei2411/DS-Bot/pull/1202), [#1205](https://github.com/Fei2411/DS-Bot/pull/1205)–[#1213](https://github.com/Fei2411/DS-Bot/pull/1213), [#1220](https://github.com/Fei2411/DS-Bot/pull/1220), [#1229](https://github.com/Fei2411/DS-Bot/pull/1229), [#1232](https://github.com/Fei2411/DS-Bot/pull/1232))
- When a Bot is waiting on a delegated Bot, group or subagent that never answers, you can give up on that wait from the right-click menu so the Bot can go on. ([#919](https://github.com/Fei2411/DS-Bot/issues/919), [#1198](https://github.com/Fei2411/DS-Bot/pull/1198))

### Changed

- Settings opens in a single two-column dialog across General, Models, Local agents, Connectors, IM, Computer use, Secrets and Usage, and model providers fold by default with a search box. ([#1038](https://github.com/Fei2411/DS-Bot/issues/1038), [#1049](https://github.com/Fei2411/DS-Bot/pull/1049), [#1136](https://github.com/Fei2411/DS-Bot/pull/1136))
- On macOS, the desktop app draws its window without the system title bar, with native window controls and vibrancy in the sidebar, and full-height panes start at the left column's edge. ([#1230](https://github.com/Fei2411/DS-Bot/pull/1230), [#1231](https://github.com/Fei2411/DS-Bot/pull/1231))
- Word, Excel and PowerPoint creation supports rich document blocks (callouts, code blocks, page breaks, headers and footers), number formats and column widths in spreadsheets, and two-column, stat and frame slides in presentations. ([#613](https://github.com/Fei2411/DS-Bot/issues/613), [#1180](https://github.com/Fei2411/DS-Bot/pull/1180))

### Fixed

- On Windows, Computer use turns on again instead of failing to load its native driver with `os error 126`, and Bots get Windows-specific input guidance. ([#1025](https://github.com/Fei2411/DS-Bot/issues/1025), [#1035](https://github.com/Fei2411/DS-Bot/pull/1035), [#1175](https://github.com/Fei2411/DS-Bot/pull/1175))
- On macOS, the packaged desktop app runs the signed Computer use helper from outside the app bundle (with retry from Settings) so macOS attributes Screen Recording and Accessibility permissions to `DSH Computer Use`, and Computer use recognizes MCP structured tool results and leaves DeepSeek Harness's own Computer use alone in ordinary Sessions. ([#1050](https://github.com/Fei2411/DS-Bot/issues/1050), [#1066](https://github.com/Fei2411/DS-Bot/issues/1066), [#1070](https://github.com/Fei2411/DS-Bot/pull/1070), [#1100](https://github.com/Fei2411/DS-Bot/issues/1100), [#1101](https://github.com/Fei2411/DS-Bot/issues/1101), [#1112](https://github.com/Fei2411/DS-Bot/pull/1112), [#1174](https://github.com/Fei2411/DS-Bot/pull/1174), [#1175](https://github.com/Fei2411/DS-Bot/pull/1175), [#1178](https://github.com/Fei2411/DS-Bot/pull/1178), [#1224](https://github.com/Fei2411/DS-Bot/pull/1224))
- On Windows, Bots that run on an agent CLI installed with npm or pnpm (OpenCode, Claude Code, Codex and others) start again instead of stopping with `spawn EINVAL`, and Settings → Local agents finds CLIs installed outside the default PATH and confirms when a sign-in command is copied. ([#1033](https://github.com/Fei2411/DS-Bot/issues/1033), [#1036](https://github.com/Fei2411/DS-Bot/pull/1036), [#1057](https://github.com/Fei2411/DS-Bot/issues/1057), [#1083](https://github.com/Fei2411/DS-Bot/issues/1083), [#1133](https://github.com/Fei2411/DS-Bot/pull/1133), [#1197](https://github.com/Fei2411/DS-Bot/pull/1197))
- Local agent fixes for Claude Code startup, Codex thread parameters and MCP tool approvals, Cursor ACP flags, and ACP team tool approvals. ([#1061](https://github.com/Fei2411/DS-Bot/issues/1061), [#1069](https://github.com/Fei2411/DS-Bot/pull/1069), [#1089](https://github.com/Fei2411/DS-Bot/issues/1089), [#1132](https://github.com/Fei2411/DS-Bot/pull/1132), [#1134](https://github.com/Fei2411/DS-Bot/pull/1134), [#1144](https://github.com/Fei2411/DS-Bot/issues/1144), [#1145](https://github.com/Fei2411/DS-Bot/pull/1145), [#1159](https://github.com/Fei2411/DS-Bot/pull/1159), [#1169](https://github.com/Fei2411/DS-Bot/pull/1169), [#1177](https://github.com/Fei2411/DS-Bot/pull/1177))
- Browser plugin tools such as `browser_exec` start in the desktop app; they failed with "Cannot find package 'playwright'". ([#1034](https://github.com/Fei2411/DS-Bot/issues/1034), [#1037](https://github.com/Fei2411/DS-Bot/pull/1037))
- IM connection fixes for WeChat QR login and expired sessions, Feishu, WeCom, and initial connection retries on Telegram, QQ, DingTalk and Feishu. ([#1023](https://github.com/Fei2411/DS-Bot/issues/1023), [#1026](https://github.com/Fei2411/DS-Bot/issues/1026), [#1080](https://github.com/Fei2411/DS-Bot/issues/1080), [#1092](https://github.com/Fei2411/DS-Bot/issues/1092), [#1096](https://github.com/Fei2411/DS-Bot/pull/1096), [#1097](https://github.com/Fei2411/DS-Bot/pull/1097), [#1119](https://github.com/Fei2411/DS-Bot/issues/1119), [#1123](https://github.com/Fei2411/DS-Bot/pull/1123), [#1124](https://github.com/Fei2411/DS-Bot/pull/1124), [#1153](https://github.com/Fei2411/DS-Bot/pull/1153))
- Reloading the plugin while a Bot is working keeps its running turn and restores team tools ([#976](https://github.com/Fei2411/DS-Bot/issues/976), [#1143](https://github.com/Fei2411/DS-Bot/pull/1143)); a turn that hits the output limit mid-tool-call or mid-sentence continues instead of stopping or leaking raw tool tags ([#960](https://github.com/Fei2411/DS-Bot/issues/960), [#1046](https://github.com/Fei2411/DS-Bot/pull/1046), [#1104](https://github.com/Fei2411/DS-Bot/issues/1104), [#1109](https://github.com/Fei2411/DS-Bot/pull/1109)); and a group's goal panel stays reachable after the group moves to a fresh part ([#909](https://github.com/Fei2411/DS-Bot/issues/909), [#1048](https://github.com/Fei2411/DS-Bot/pull/1048)).
- A `show_view` card closed from the dock keeps its answered or dismissed state ([#1154](https://github.com/Fei2411/DS-Bot/issues/1154), [#1155](https://github.com/Fei2411/DS-Bot/pull/1155)); multiple approval cards in a batch stay open until each is decided ([#619](https://github.com/Fei2411/DS-Bot/issues/619), [#1181](https://github.com/Fei2411/DS-Bot/pull/1181)); and Copy on a folded code block inside an attached file card copies the full block ([#718](https://github.com/Fei2411/DS-Bot/issues/718), [#1183](https://github.com/Fei2411/DS-Bot/pull/1183)).

## [0.3.1] - 2026-11-07

### Fixed

- Opening Settings → Local agents no longer stops Bot settings and other DS Bot dialogs from opening until the window reloads. ([#1016](https://github.com/Fei2411/DS-Bot/issues/1016), [#1017](https://github.com/Fei2411/DS-Bot/pull/1017))

### Changed

- The Docker image runs DeepSeek Harness 0.2.2-rc.1. ([#983](https://github.com/Fei2411/DS-Bot/pull/983))

## [0.3.0] - 2026-11-07

### Added

- Bots can use the apps on your computer, as far as you allow: turn it on in Settings → Computer use, give each Bot a level and its apps, and take over or hand back at any time. ([#917](https://github.com/Fei2411/DS-Bot/issues/917), [#918](https://github.com/Fei2411/DS-Bot/pull/918))
- Talk to your Bots from WeChat, Feishu, DingTalk, WeCom, QQ, Telegram, Discord and Slack, with pairing, group chats, approval cards and replies (Settings → IM). ([#904](https://github.com/Fei2411/DS-Bot/issues/904), [#910](https://github.com/Fei2411/DS-Bot/pull/910), [#967](https://github.com/Fei2411/DS-Bot/pull/967))
- Connectors: connect services from a catalog with one sign-in, add your own or import them from other apps, connect QQ Mail, 163, Gmail and other mailboxes, and choose which Bots use each connector. ([#905](https://github.com/Fei2411/DS-Bot/issues/905), [#906](https://github.com/Fei2411/DS-Bot/pull/906))
- A local agent CLI (Devin CLI, Claude Code, Codex CLI, OpenCode, Cursor, Gemini, Grok, Cline, Qwen Code, Goose or a custom ACP agent) can run a Bot with the CLI's own sign-in and models, and the Bot works with the rest of the team. ([#916](https://github.com/Fei2411/DS-Bot/issues/916), [#920](https://github.com/Fei2411/DS-Bot/pull/920), [#1000](https://github.com/Fei2411/DS-Bot/pull/1000))
- Local agent Bots show each command they run and what an approval is for, and carry their agent's logo. ([#1009](https://github.com/Fei2411/DS-Bot/pull/1009))
- The model menu keeps a stepped thinking-level slider at its bottom while you scroll through models. ([#898](https://github.com/Fei2411/DS-Bot/pull/898))

### Changed

- DS Bot tracks DeepSeek Harness 0.2.2-rc.1. ([#908](https://github.com/Fei2411/DS-Bot/pull/908))
- Question, view and skill proposal cards stay in the chat after you answer, dismiss or approve them, folded to a short line with the result. ([#971](https://github.com/Fei2411/DS-Bot/issues/971), [#972](https://github.com/Fei2411/DS-Bot/pull/972), [#981](https://github.com/Fei2411/DS-Bot/pull/981))
- `browser_exec` scripts run in a separate process without access to the host or the network, and a script past its 20-second limit is stopped. ([#1005](https://github.com/Fei2411/DS-Bot/pull/1005))
- Models on a custom OpenAI-compatible gateway get system instructions as `system`, and take the known context window and image support of their model. ([#982](https://github.com/Fei2411/DS-Bot/issues/982), [#989](https://github.com/Fei2411/DS-Bot/pull/989))
- The IM settings page is redesigned: setup steps for each platform, pairing requests on top, and a detail view for each IM bot. ([#1006](https://github.com/Fei2411/DS-Bot/pull/1006))
- Bots no longer start Agent Teams teammates that you cannot see or stop; they do the work themselves or hand it to another Bot. ([#973](https://github.com/Fei2411/DS-Bot/issues/973), [#996](https://github.com/Fei2411/DS-Bot/pull/996))
- Classic Agent mode is only in Settings → General → Mode; the entry in the bottom-left menu is gone. ([#933](https://github.com/Fei2411/DS-Bot/pull/933))
- The start window and the app's own cards use the same rounded buttons as the team view. ([#886](https://github.com/Fei2411/DS-Bot/pull/886))

### Fixed

- Bots in a group chat see images sent to the group and can read their saved copy, as in private chats. ([#955](https://github.com/Fei2411/DS-Bot/issues/955), [#956](https://github.com/Fei2411/DS-Bot/pull/956))
- A Bot's messages to another Bot no longer appear in your queued-message bar as if you had typed them. ([#663](https://github.com/Fei2411/DS-Bot/issues/663), [#1001](https://github.com/Fei2411/DS-Bot/pull/1001))
- When a Bot in a group stops because its model call failed, the group keeps a line that says so and how to go on. ([#974](https://github.com/Fei2411/DS-Bot/issues/974), [#1010](https://github.com/Fei2411/DS-Bot/pull/1010))
- A Bot no longer stops answering after you open one of its earlier sessions, and a current session that DSH archived is taken back out of the archive. ([#1008](https://github.com/Fei2411/DS-Bot/pull/1008))
- With DeepSeek Harness 0.2.2, Bot replies no longer fail with "Cannot read properties of undefined (reading 'filter')", and scheduled tasks keep working when a Bot's chat goes on in a fresh part. ([#908](https://github.com/Fei2411/DS-Bot/pull/908))
- Switching a Bot to another model no longer fails with `context compaction failed` when the conversation is too large for the new model or the old model is out of quota. ([#965](https://github.com/Fei2411/DS-Bot/pull/965))
- Stopping a group's work or deleting a Bot no longer fails with `cannot get property "subagents"`, and the other members stop even when one does not. ([#930](https://github.com/Fei2411/DS-Bot/pull/930))
- Importing a team or moving the data no longer fails on `.asar` files, which are copied whole, and a download no longer overwrites an existing `.asar` file. ([#894](https://github.com/Fei2411/DS-Bot/pull/894), [#896](https://github.com/Fei2411/DS-Bot/pull/896))
- On Linux, the import checks whether the chats were written by a newer DSH before it copies them. ([#897](https://github.com/Fei2411/DS-Bot/pull/897))
- At startup the whale again leaps out and lands on the Main Bot's avatar, and the close button of a new chat lines up with the list below it. ([#885](https://github.com/Fei2411/DS-Bot/pull/885), [#895](https://github.com/Fei2411/DS-Bot/pull/895))
- Conversations and the message box stay visible when a narrow host collapses its sidebars. ([#844](https://github.com/Fei2411/DS-Bot/pull/844))
- After an update, DS Bot offers a newer release in the same check. ([#914](https://github.com/Fei2411/DS-Bot/pull/914))
- Docker profiles keep their bundled DS Bot archive for later dependency installs, also on the old archive path. ([#879](https://github.com/Fei2411/DS-Bot/pull/879))

## [0.2.7] - 2026-11-03

### Added

- A group's admin can set a goal with you, split it into checked stages for its members and run it to the end; the header shows the current stage and who is working on it, and you can pause, resume, stop or clear the goal. ([#791](https://github.com/Fei2411/DS-Bot/issues/791), [#795](https://github.com/Fei2411/DS-Bot/pull/795))
- The desktop app opens a start window while it starts up: a ring of three arcs around the Main Bot's whale shows real startup progress, first-run setup shows where your data lives and lets you pick another folder, folder pickers and imports use the app's own cards instead of system dialogs, and every startup error page says what happened and what to do. ([#559](https://github.com/Fei2411/DS-Bot/issues/559), [#702](https://github.com/Fei2411/DS-Bot/pull/702), [#856](https://github.com/Fei2411/DS-Bot/pull/856)–[#867](https://github.com/Fei2411/DS-Bot/pull/867))
- The memory panel lists each memory's change history and lets you restore a single change from the journal. ([#464](https://github.com/Fei2411/DS-Bot/issues/464), [#822](https://github.com/Fei2411/DS-Bot/pull/822))
- You can set a default model for new Bots in Settings without changing existing Bots. ([#227](https://github.com/Fei2411/DS-Bot/issues/227), [#823](https://github.com/Fei2411/DS-Bot/pull/823))
- You can choose whether Enter sends a message or inserts a new line in Bot chats, and while a Bot is working, pressing Enter again on an empty message box sends your queued messages into the running turn right away. ([#680](https://github.com/Fei2411/DS-Bot/issues/680), [#816](https://github.com/Fei2411/DS-Bot/pull/816), [#839](https://github.com/Fei2411/DS-Bot/issues/839), [#841](https://github.com/Fei2411/DS-Bot/pull/841))

### Changed

- The sidebar slides in and out smoothly with more room between icons in the folded rail, the Bot avatar flies between details and a side chat, consecutive group messages from the same Bot chain together, and floating surfaces use frosted glass. ([#502](https://github.com/Fei2411/DS-Bot/issues/502), [#802](https://github.com/Fei2411/DS-Bot/pull/802), [#805](https://github.com/Fei2411/DS-Bot/pull/805), [#806](https://github.com/Fei2411/DS-Bot/pull/806), [#819](https://github.com/Fei2411/DS-Bot/pull/819))
- Private chats show when messages were sent, the reply button stays at the bottom of long messages, and a Bot's scheduled tasks show their status, next run and full prompt. ([#391](https://github.com/Fei2411/DS-Bot/issues/391), [#533](https://github.com/Fei2411/DS-Bot/issues/533), [#590](https://github.com/Fei2411/DS-Bot/issues/590), [#817](https://github.com/Fei2411/DS-Bot/pull/817), [#820](https://github.com/Fei2411/DS-Bot/pull/820), [#821](https://github.com/Fei2411/DS-Bot/pull/821))
- Group memory keeps only what outlasts the current task and is passed as a message so group turns share the Bot's prompt cache; skill proposals stay free of file names from that task, and AGENTS.md proposals tolerate small format slips. ([#797](https://github.com/Fei2411/DS-Bot/issues/797), [#827](https://github.com/Fei2411/DS-Bot/pull/827), [#828](https://github.com/Fei2411/DS-Bot/pull/828), [#830](https://github.com/Fei2411/DS-Bot/pull/830), [#832](https://github.com/Fei2411/DS-Bot/pull/832))
- DS Bot tracks DeepSeek Harness 0.2.1-rc.5 and hides leading reasoning signature blocks in Bot chats. ([#812](https://github.com/Fei2411/DS-Bot/pull/812))

### Fixed

- In group chats, a Bot that asked another Bot gets the result even while it is still in its own turn, the admin is no longer called by a text match, and a reply that already answers is not asked for again. ([#872](https://github.com/Fei2411/DS-Bot/issues/872), [#873](https://github.com/Fei2411/DS-Bot/pull/873))
- A group chat no longer goes silent after DeepSeek Harness restarts; if a message cannot be passed on, the group says so. ([#826](https://github.com/Fei2411/DS-Bot/issues/826), [#840](https://github.com/Fei2411/DS-Bot/pull/840))
- Word, Excel and PowerPoint previews work again in the desktop app on Windows and macOS. ([#679](https://github.com/Fei2411/DS-Bot/issues/679), [#705](https://github.com/Fei2411/DS-Bot/pull/705))
- Quitting during first-run setup exits even if the folder picker stops answering, and button focus rings and long model names are no longer clipped by their containers. ([#401](https://github.com/Fei2411/DS-Bot/issues/401), [#824](https://github.com/Fei2411/DS-Bot/pull/824), [#847](https://github.com/Fei2411/DS-Bot/pull/847))
- Linux hosts with an older glibc have documented Docker fallback and compatibility guidance. ([#683](https://github.com/Fei2411/DS-Bot/issues/683), [#825](https://github.com/Fei2411/DS-Bot/pull/825))

## [0.2.6] - 2026-11-02

### Fixed

- In the desktop app, group chats in a team imported by 0.2.2 or earlier open again: the app copies their missing conversations from the DSH home the team came from. ([#551](https://github.com/Fei2411/DS-Bot/issues/551))

## [0.2.5] - 2026-11-01

### Changed

- The desktop app and its downloads are now called DS Bot. Your team, chats, settings and browser data carry over when you update. ([#793](https://github.com/Fei2411/DS-Bot/issues/793), [#794](https://github.com/Fei2411/DS-Bot/pull/794))
- Group chats no longer stop after a fixed number of Bot-to-Bot calls, and the relay-limit setting is gone. If Bots only say "Got it" back and forth without using tools, the group pauses after 6 turns until you write. ([#634](https://github.com/Fei2411/DS-Bot/issues/634), [#655](https://github.com/Fei2411/DS-Bot/issues/655), [#725](https://github.com/Fei2411/DS-Bot/pull/725), [#746](https://github.com/Fei2411/DS-Bot/pull/746))
- In a group chat, `@` calls in one message start all the named members at once. When a Bot calls several members, it waits until all of them finish before it speaks again; a member that only says it is starting goes straight on to its tools. ([#469](https://github.com/Fei2411/DS-Bot/issues/469), [#619](https://github.com/Fei2411/DS-Bot/issues/619), [#726](https://github.com/Fei2411/DS-Bot/issues/726), [#727](https://github.com/Fei2411/DS-Bot/pull/727), [#746](https://github.com/Fei2411/DS-Bot/pull/746))
- Bots hand parallel work to other Bots instead of starting DeepSeek Harness subagents or workflows. ([#798](https://github.com/Fei2411/DS-Bot/issues/798), [#800](https://github.com/Fei2411/DS-Bot/pull/800))
- In a Bot's chat, a message you send while the Bot is working reaches it right away. ([#723](https://github.com/Fei2411/DS-Bot/issues/723), [#728](https://github.com/Fei2411/DS-Bot/pull/728))
- Remote access sends much less data while nothing is happening, so switching chats feels faster. ([#532](https://github.com/Fei2411/DS-Bot/issues/532), [#766](https://github.com/Fei2411/DS-Bot/pull/766))

### Fixed

- The Linux desktop app no longer crashes when a Bot reads an image. ([#662](https://github.com/Fei2411/DS-Bot/issues/662), [#747](https://github.com/Fei2411/DS-Bot/pull/747))
- When a model request keeps failing, the Bot stops opening fresh parts in a loop and shows the error instead. ([#485](https://github.com/Fei2411/DS-Bot/issues/485), [#748](https://github.com/Fei2411/DS-Bot/pull/748))
- Bot-to-Bot messages survive a restart or a failed delivery, and the sending Bot is told when a reply could not be delivered. ([#506](https://github.com/Fei2411/DS-Bot/issues/506), [#668](https://github.com/Fei2411/DS-Bot/issues/668), [#752](https://github.com/Fei2411/DS-Bot/pull/752))
- Outside changes to `state.json` are no longer overwritten; DS Bot saves its own copy as `state.json.replaced-<time>`. ([#513](https://github.com/Fei2411/DS-Bot/issues/513), [#774](https://github.com/Fei2411/DS-Bot/pull/774))
- Data folders stay protected even when they sit inside the team workspace, and working outside the workspace always asks for approval. ([#508](https://github.com/Fei2411/DS-Bot/issues/508), [#754](https://github.com/Fei2411/DS-Bot/pull/754))
- Saved secrets stay in a Bot's shell after a restart, and a tool result containing a secret no longer errors when logged. ([#669](https://github.com/Fei2411/DS-Bot/issues/669), [#670](https://github.com/Fei2411/DS-Bot/issues/670), [#761](https://github.com/Fei2411/DS-Bot/pull/761))
- A group's file panel shows the group's folder, and a member changing folder in a group no longer moves its private chat or other groups. ([#277](https://github.com/Fei2411/DS-Bot/issues/277), [#775](https://github.com/Fei2411/DS-Bot/pull/775))
- Groups follow the team workspace when it moves; a missing group folder warns once instead of failing every round, and an overlong group notice is rejected instead of cut off. ([#710](https://github.com/Fei2411/DS-Bot/issues/710), [#749](https://github.com/Fei2411/DS-Bot/pull/749))
- A group shows only the work running in that group, and a rejected message shows the real reason instead of "agent-busy". ([#424](https://github.com/Fei2411/DS-Bot/issues/424), [#473](https://github.com/Fei2411/DS-Bot/issues/473), [#753](https://github.com/Fei2411/DS-Bot/pull/753))
- A group post sent during a round no longer stays stuck in the queue ([#663](https://github.com/Fei2411/DS-Bot/issues/663), [#746](https://github.com/Fei2411/DS-Bot/pull/746)); `report_back` returns to the chat the post came from ([#507](https://github.com/Fei2411/DS-Bot/issues/507), [#756](https://github.com/Fei2411/DS-Bot/pull/756)); `@Name` works anywhere in a long group post ([#198](https://github.com/Fei2411/DS-Bot/issues/198), [#776](https://github.com/Fei2411/DS-Bot/pull/776)); a Bot's thinking effort applies in its groups too ([#706](https://github.com/Fei2411/DS-Bot/issues/706), [#772](https://github.com/Fei2411/DS-Bot/pull/772)); quick permission changes keep the last choice ([#509](https://github.com/Fei2411/DS-Bot/issues/509), [#773](https://github.com/Fei2411/DS-Bot/pull/773)).
- A bad entry no longer makes memory review reread the same conversation over and over, and `recall` matches continuous Chinese phrases. ([#454](https://github.com/Fei2411/DS-Bot/issues/454), [#455](https://github.com/Fei2411/DS-Bot/issues/455), [#672](https://github.com/Fei2411/DS-Bot/issues/672), [#740](https://github.com/Fei2411/DS-Bot/issues/740), [#750](https://github.com/Fei2411/DS-Bot/pull/750), [#755](https://github.com/Fei2411/DS-Bot/pull/755))
- Bot tools no longer show up in ordinary DSH chats or collide with another plugin's `recall` tool. ([#521](https://github.com/Fei2411/DS-Bot/issues/521), [#703](https://github.com/Fei2411/DS-Bot/issues/703), [#779](https://github.com/Fei2411/DS-Bot/pull/779))
- Deleting a Bot removes any unapproved local MCP server that only that Bot requested ([#631](https://github.com/Fei2411/DS-Bot/issues/631), [#777](https://github.com/Fei2411/DS-Bot/pull/777)); quoted Bot names work in tools ([#715](https://github.com/Fei2411/DS-Bot/issues/715), [#757](https://github.com/Fei2411/DS-Bot/pull/757)); a broken model route switches the Bot to a working model ([#637](https://github.com/Fei2411/DS-Bot/issues/637), [#765](https://github.com/Fei2411/DS-Bot/pull/765)).
- Voice input works in the desktop app, and voice mode reads the full reply instead of a preview. ([#414](https://github.com/Fei2411/DS-Bot/issues/414), [#739](https://github.com/Fei2411/DS-Bot/issues/739), [#758](https://github.com/Fei2411/DS-Bot/pull/758))
- Startup shows the real error instead of spinning forever when a session is broken ([#516](https://github.com/Fei2411/DS-Bot/issues/516), [#760](https://github.com/Fei2411/DS-Bot/pull/760)); Usage no longer times out on large histories ([#654](https://github.com/Fei2411/DS-Bot/issues/654), [#767](https://github.com/Fei2411/DS-Bot/pull/767)); on macOS, Bot commands can reach the local network ([#504](https://github.com/Fei2411/DS-Bot/issues/504), [#759](https://github.com/Fei2411/DS-Bot/pull/759)).
- Chat and window fixes: no blank gaps in history ([#210](https://github.com/Fei2411/DS-Bot/issues/210), [#445](https://github.com/Fei2411/DS-Bot/issues/445), [#667](https://github.com/Fei2411/DS-Bot/issues/667), [#751](https://github.com/Fei2411/DS-Bot/pull/751)); Copy on a folded code block copies the whole block ([#718](https://github.com/Fei2411/DS-Bot/issues/718), [#762](https://github.com/Fei2411/DS-Bot/pull/762)); the `+` menu in a Bot chat stays visible ([#665](https://github.com/Fei2411/DS-Bot/issues/665), [#764](https://github.com/Fei2411/DS-Bot/pull/764)); smooth sidebar drag ([#692](https://github.com/Fei2411/DS-Bot/issues/692), [#769](https://github.com/Fei2411/DS-Bot/pull/769)); macOS header drag ([#298](https://github.com/Fei2411/DS-Bot/issues/298), [#770](https://github.com/Fei2411/DS-Bot/pull/770)); model picker card and narrow phone layout ([#666](https://github.com/Fei2411/DS-Bot/issues/666), [#682](https://github.com/Fei2411/DS-Bot/issues/682), [#768](https://github.com/Fei2411/DS-Bot/pull/768), [#771](https://github.com/Fei2411/DS-Bot/pull/771)).

## [0.2.4] - 2026-10-29

### Added

- A Bot can be marked private: other Bots cannot read its folder, memory or chats, and sharing anything with the team needs your approval. A private Bot you delete stays protected until you release it entry by entry. ([#597](https://github.com/Fei2411/DS-Bot/issues/597), [#602](https://github.com/Fei2411/DS-Bot/pull/602))
- Bots can read, check and edit Word, PowerPoint and Excel documents; the desktop app ships the Office runtime they need. ([#613](https://github.com/Fei2411/DS-Bot/issues/613), [#624](https://github.com/Fei2411/DS-Bot/pull/624))
- After long work a Bot can propose a new skill, applied only when you approve. ([#628](https://github.com/Fei2411/DS-Bot/pull/628))
- A Bot working on a project can propose updates to its AGENTS.md, written only when you approve. ([#629](https://github.com/Fei2411/DS-Bot/pull/629))
- All work in a group can be stopped at once from its details, beside the member list; each working member keeps its own Stop. ([#592](https://github.com/Fei2411/DS-Bot/issues/592), [#616](https://github.com/Fei2411/DS-Bot/pull/616))
- Bot views run on the shared Deep View package, so DS Bot can be installed together with the Deep View plugin. ([#635](https://github.com/Fei2411/DS-Bot/pull/635))

### Changed

- The sidebar edge can be dragged to resize it or folded to an avatar rail, and on a narrow window the Bot panel folds first. ([#612](https://github.com/Fei2411/DS-Bot/issues/612), [#617](https://github.com/Fei2411/DS-Bot/pull/617))
- DS Bot tracks DeepSeek Harness 0.2.1-rc.4. ([#625](https://github.com/Fei2411/DS-Bot/pull/625))

### Fixed

- The full group name shows on hover when the sidebar truncates it, in both the wide sidebar and the avatar rail. ([#593](https://github.com/Fei2411/DS-Bot/issues/593), [#615](https://github.com/Fei2411/DS-Bot/pull/615))
- Reading a group chat no longer fails on rows without text, such as member notices. ([#618](https://github.com/Fei2411/DS-Bot/issues/618), [#671](https://github.com/Fei2411/DS-Bot/pull/671))
- The Windows installer checks the chosen folder can be written to and lets you pick another instead of failing midway. ([#626](https://github.com/Fei2411/DS-Bot/issues/626), [#630](https://github.com/Fei2411/DS-Bot/pull/630))

## [0.2.3] - 2026-10-27

### Added

- The desktop app keeps running in the system tray when you close its window, so Bots go on with their work. Click the tray icon to open the window again, or choose Quit there to end the app. ([#500](https://github.com/Fei2411/DS-Bot/issues/500), [#549](https://github.com/Fei2411/DS-Bot/pull/549))
- An avatar library in Bot settings and New Bot: import several photos at once and reuse them for any Bot. If some files fail, the others are still imported. ([#484](https://github.com/Fei2411/DS-Bot/issues/484), [#491](https://github.com/Fei2411/DS-Bot/pull/491))
- When a Bot hands its browser to you for a sign-in, a payment or a check, a card in the chat lets you take over, skip it, or tell the Bot you're done. ([#591](https://github.com/Fei2411/DS-Bot/pull/591))
- A message you steer into a running turn shows "Not read yet" under it until the Bot reads it. ([#581](https://github.com/Fei2411/DS-Bot/issues/581), [#598](https://github.com/Fei2411/DS-Bot/pull/598))
- Old `/btw` cards left by 0.2.1 can be deleted from the chat. ([#550](https://github.com/Fei2411/DS-Bot/issues/550), [#555](https://github.com/Fei2411/DS-Bot/pull/555))

### Changed

- Long replies are easier to read: in the desktop app, Chinese text uses the system font, lines are a little looser and stay even around inline code, and list items have room between them. The body font you set in DSH still comes first. ([#601](https://github.com/Fei2411/DS-Bot/issues/601), [#607](https://github.com/Fei2411/DS-Bot/pull/607))
- Attached images and files sit on their own row above the text in the message box. ([#565](https://github.com/Fei2411/DS-Bot/issues/565), [#566](https://github.com/Fei2411/DS-Bot/pull/566))
- When you steer a queued message into the running turn, the working indicator starts its clock again. ([#580](https://github.com/Fei2411/DS-Bot/issues/580), [#587](https://github.com/Fei2411/DS-Bot/pull/587))
- A change to a Bot's role or instructions takes effect on its next reply: the Bot is told about it. ([#535](https://github.com/Fei2411/DS-Bot/issues/535), [#584](https://github.com/Fei2411/DS-Bot/pull/584))
- A new Bot starts on the thinking level of the default model you set in DSH. ([#525](https://github.com/Fei2411/DS-Bot/issues/525), [#586](https://github.com/Fei2411/DS-Bot/pull/586))
- A group member that is busy reads your correction at its next step, and the answer to a later call still goes back to the one who asked. ([#534](https://github.com/Fei2411/DS-Bot/issues/534), [#585](https://github.com/Fei2411/DS-Bot/pull/585))
- In an admin-led group, if the only admin who speaks first passes without an answer, the group tells you to call a member with @Name. ([#512](https://github.com/Fei2411/DS-Bot/issues/512), [#605](https://github.com/Fei2411/DS-Bot/pull/605))
- The Connect plugins button is no longer in the Bot sidebar. Manage connectors in Settings or the account menu. ([#452](https://github.com/Fei2411/DS-Bot/issues/452), [#570](https://github.com/Fei2411/DS-Bot/pull/570))
- The Bot tool that lists models is now `list_bot_models`, so DS Bot installs together with plugins that have their own `list_models`. ([#568](https://github.com/Fei2411/DS-Bot/issues/568), [#575](https://github.com/Fei2411/DS-Bot/pull/575))
- Buttons on question, secret, approval and model key cards show a focus ring when you move to them with the keyboard. ([#614](https://github.com/Fei2411/DS-Bot/pull/614))

### Fixed

- The Linux desktop packages can read images. ([#542](https://github.com/Fei2411/DS-Bot/issues/542), [#544](https://github.com/Fei2411/DS-Bot/pull/544))
- A browser screenshot no longer breaks the Bot's conversation, and a conversation that an earlier screenshot broke works again. ([#560](https://github.com/Fei2411/DS-Bot/issues/560), [#578](https://github.com/Fei2411/DS-Bot/pull/578))
- The first-run import copies each group's own conversation, so imported groups open. ([#551](https://github.com/Fei2411/DS-Bot/issues/551), [#567](https://github.com/Fei2411/DS-Bot/pull/567))
- When a Bot moves to a fresh part, a scheduled task no longer stays in both parts and runs twice. ([#511](https://github.com/Fei2411/DS-Bot/issues/511), [#604](https://github.com/Fei2411/DS-Bot/pull/604))
- If a message to a group member fails, the member gets the lines it missed on its next turn. ([#510](https://github.com/Fei2411/DS-Bot/issues/510), [#569](https://github.com/Fei2411/DS-Bot/pull/569))
- Earlier parts of a Bot's conversation are stopped and archived when it moves to a fresh part, so they no longer show as active in DSH's Agent mode. ([#571](https://github.com/Fei2411/DS-Bot/issues/571), [#573](https://github.com/Fei2411/DS-Bot/pull/573))
- Earlier parts of a Bot's conversation stay readable when their agent is gone. ([#537](https://github.com/Fei2411/DS-Bot/issues/537), [#583](https://github.com/Fei2411/DS-Bot/pull/583))
- Opening a subagent's Session no longer reports a false error in Feedback. ([#540](https://github.com/Fei2411/DS-Bot/issues/540), [#582](https://github.com/Fei2411/DS-Bot/pull/582))
- In the bubble layout, the end of a one-line reply can be selected and its links clicked. ([#563](https://github.com/Fei2411/DS-Bot/issues/563), [#572](https://github.com/Fei2411/DS-Bot/pull/572))
- The Bot list shows in the sidebar when the window opens in Bot mode on a cold start. ([#559](https://github.com/Fei2411/DS-Bot/issues/559), [#574](https://github.com/Fei2411/DS-Bot/pull/574))
- A group chat no longer shows a blank turn when an old reply was removed by compaction. ([#557](https://github.com/Fei2411/DS-Bot/issues/557), [#576](https://github.com/Fei2411/DS-Bot/pull/576))
- A long message that starts with a code block folds to a real preview, and Show all shows it. ([#520](https://github.com/Fei2411/DS-Bot/issues/520), [#579](https://github.com/Fei2411/DS-Bot/pull/579))
- The sidebar scrollbar no longer touches the highlighted row. ([#595](https://github.com/Fei2411/DS-Bot/issues/595), [#596](https://github.com/Fei2411/DS-Bot/pull/596))

## [0.2.2] - 2026-10-25

### Added

- Bots can drive a browser: one Playwright profile per Bot, with sign-ins kept between runs. Posting, uploading, downloading and deleting need your approval first, and payments always go back to you. In the desktop app the Bot's browser shows as a panel you can take over, stop, or give back at any time. ([#417](https://github.com/Fei2411/DeepSeek-Bot/pull/417), [#528](https://github.com/Fei2411/DeepSeek-Bot/pull/528))
- `/btw` is now Side chat: type `/side` or pick Side chat from the Bot panel's ··· menu and ask follow-ups in the side panel. The panel menu also opens a terminal or the file tree. ([#489](https://github.com/Fei2411/DeepSeek-Bot/issues/489), [#522](https://github.com/Fei2411/DeepSeek-Bot/pull/522))
- The desktop app's About page shows whether DS Bot is up to date, downloading or ready to restart, with a Check for updates button. ([#499](https://github.com/Fei2411/DeepSeek-Bot/issues/499), [#519](https://github.com/Fei2411/DeepSeek-Bot/pull/519))

### Fixed

- Complete results from delegated Bot work stay available after a restart, including nested handoffs. ([#479](https://github.com/Fei2411/DeepSeek-Bot/issues/479), [#487](https://github.com/Fei2411/DeepSeek-Bot/pull/487))
- A delegated reply missed while the plugin restarts is delivered or explained, instead of leaving the wait hanging. ([#483](https://github.com/Fei2411/DeepSeek-Bot/issues/483), [#497](https://github.com/Fei2411/DeepSeek-Bot/pull/497))
- Bots can safely retry a named `message_bot` request without sending the same work twice. ([#480](https://github.com/Fei2411/DeepSeek-Bot/issues/480), [#488](https://github.com/Fei2411/DeepSeek-Bot/pull/488))
- An interrupted memory save is recovered together with its topic links and change history. ([#481](https://github.com/Fei2411/DeepSeek-Bot/issues/481), [#492](https://github.com/Fei2411/DeepSeek-Bot/pull/492))
- A failed `remember` or `forget` shows a notice in the chat with a route to memory management. ([#482](https://github.com/Fei2411/DeepSeek-Bot/issues/482), [#495](https://github.com/Fei2411/DeepSeek-Bot/pull/495))
- In DSH Desktop, Update installs the new version of an already-installed DS Bot instead of failing with "already-installed". ([#423](https://github.com/Fei2411/DeepSeek-Bot/issues/423), [#505](https://github.com/Fei2411/DeepSeek-Bot/pull/505))
- Cookie imports from Chrome or Edge explain that the browser locks its cookies and suggest a cookie file, instead of silently importing nothing. ([#490](https://github.com/Fei2411/DeepSeek-Bot/issues/490), [#503](https://github.com/Fei2411/DeepSeek-Bot/pull/503))
- Switching a Bot's working folder shows a short "Switching working folder" status line while the conversation moves to a fresh part. ([#486](https://github.com/Fei2411/DeepSeek-Bot/issues/486), [#493](https://github.com/Fei2411/DeepSeek-Bot/pull/493))
- The release attaches the Linux packages again; a missing attached file now fails the release instead of shipping without it. ([#496](https://github.com/Fei2411/DeepSeek-Bot/pull/496))

## [0.2.1] - 2026-10-23

### Added

- **Desktop app for Linux**: one AppImage that runs on every distribution and updates itself, and a deb for Debian and Ubuntu (x64). See [Install](README.md#install). ([#410](https://github.com/Fei2411/DeepSeek-Bot/issues/410), [#412](https://github.com/Fei2411/DeepSeek-Bot/pull/412))
- **Side questions with `/btw`**: in a Bot's own chat, type `/btw <question>` to ask while it works. The Bot answers from the conversation so far, without stopping its task or running any tool, and the answer stays out of its history. The question and the answer stay as a card in the chat, which you can cancel while it is being answered. ([#407](https://github.com/Fei2411/DeepSeek-Bot/issues/407), [#413](https://github.com/Fei2411/DeepSeek-Bot/pull/413))
- **Message layout** in Settings → General → Appearance: a Bubble width slider (50–100%), and a flat layout that shows a Bot's words without a bubble, under its avatar, name and time, with a Text width of its own. ([#380](https://github.com/Fei2411/DeepSeek-Bot/issues/380), [#446](https://github.com/Fei2411/DeepSeek-Bot/issues/446), [#447](https://github.com/Fei2411/DeepSeek-Bot/pull/447), [#448](https://github.com/Fei2411/DeepSeek-Bot/pull/448))
- The desktop app has the Bot browser too. Each Bot's sign-ins stay after you quit. ([#449](https://github.com/Fei2411/DeepSeek-Bot/issues/449), [#451](https://github.com/Fei2411/DeepSeek-Bot/pull/451))
- In the desktop app you can import cookies into a Bot's browser from a file or from an installed Chrome, Edge or Firefox profile. ([#458](https://github.com/Fei2411/DeepSeek-Bot/issues/458), [#461](https://github.com/Fei2411/DeepSeek-Bot/pull/461))
- Bot mode's account menu has a Sign out item for the DeepSeek account. ([#398](https://github.com/Fei2411/DeepSeek-Bot/issues/398), [#425](https://github.com/Fei2411/DeepSeek-Bot/pull/425))
- A saved key's purpose can be edited or cleared in Settings → Secrets. ([#387](https://github.com/Fei2411/DeepSeek-Bot/issues/387), [#435](https://github.com/Fei2411/DeepSeek-Bot/pull/435))
- Bots can draw charts, small calculators whose numbers update as you drag, and custom sandboxed views in their replies. ([#468](https://github.com/Fei2411/DeepSeek-Bot/issues/468), [#471](https://github.com/Fei2411/DeepSeek-Bot/pull/471))

### Changed

- Chat bubbles widen with the window instead of stopping at a fixed width. ([#380](https://github.com/Fei2411/DeepSeek-Bot/issues/380), [#447](https://github.com/Fei2411/DeepSeek-Bot/pull/447))
- A Bot's thinking is hidden by default; turn on **Show thinking** in Settings → General → Appearance to see it above the reply. Bot chats no longer show lines such as "Tools updated". ([#465](https://github.com/Fei2411/DeepSeek-Bot/issues/465), [#466](https://github.com/Fei2411/DeepSeek-Bot/pull/466))
- Only one right panel opens at a time, and the Bot drawer has a New terminal button in place of the header's right-sidebar toggle. ([#456](https://github.com/Fei2411/DeepSeek-Bot/issues/456), [#470](https://github.com/Fei2411/DeepSeek-Bot/pull/470))
- In the desktop app, a file you download from the window, such as a chart image, asks where to save it. ([#476](https://github.com/Fei2411/DeepSeek-Bot/issues/476), [#477](https://github.com/Fei2411/DeepSeek-Bot/pull/477))
- Groups no longer drop a Bot's or your @ calls. Bot-to-Bot relays pause at the group's limit and go on when you press Continue or write. ([#395](https://github.com/Fei2411/DeepSeek-Bot/issues/395), [#433](https://github.com/Fei2411/DeepSeek-Bot/pull/433))
- On phone-width screens the details panel covers the chat instead of crushing it, and settings fill the screen. ([#438](https://github.com/Fei2411/DeepSeek-Bot/pull/438))
- On touch screens a tap on a message opens its tools. ([#439](https://github.com/Fei2411/DeepSeek-Bot/pull/439))
- On phones, menus stay above the on-screen keyboard, controls stay clear of the home indicator, and focusing a field no longer zooms the page. ([#315](https://github.com/Fei2411/DeepSeek-Bot/issues/315), [#440](https://github.com/Fei2411/DeepSeek-Bot/pull/440))

### Fixed

- The Windows app saves its settings when it is started through a short path. ([#378](https://github.com/Fei2411/DeepSeek-Bot/issues/378), [#426](https://github.com/Fei2411/DeepSeek-Bot/pull/426))
- The team no longer stays read-only after a crash when Windows reuses the old process id. ([#428](https://github.com/Fei2411/DeepSeek-Bot/issues/428), [#431](https://github.com/Fei2411/DeepSeek-Bot/pull/431))
- An unreadable memory or secrets file is no longer overwritten by the next change. ([#409](https://github.com/Fei2411/DeepSeek-Bot/issues/409), [#430](https://github.com/Fei2411/DeepSeek-Bot/pull/430))
- When a window can only view the team, a Bot's key request shows why no card appears. ([#429](https://github.com/Fei2411/DeepSeek-Bot/issues/429), [#432](https://github.com/Fei2411/DeepSeek-Bot/pull/432))
- The activity row under a Bot's chat and the sidebar preview show what a Bot is doing again on DSH 0.2.1. ([#349](https://github.com/Fei2411/DeepSeek-Bot/issues/349), [#434](https://github.com/Fei2411/DeepSeek-Bot/pull/434))
- The desktop app keeps web search working after web-search-auto is turned off, from its next start. ([#128](https://github.com/Fei2411/DeepSeek-Bot/issues/128), [#436](https://github.com/Fei2411/DeepSeek-Bot/pull/436))
- An earlier part of a Bot's chat shows the view cards the Bot displayed there again. ([#415](https://github.com/Fei2411/DeepSeek-Bot/issues/415), [#418](https://github.com/Fei2411/DeepSeek-Bot/pull/418))
- A question card and a view card open together no longer both answer the same letter key. ([#404](https://github.com/Fei2411/DeepSeek-Bot/issues/404), [#405](https://github.com/Fei2411/DeepSeek-Bot/pull/405))
- The activity row no longer disappears and comes back while a Bot works through several steps. ([#465](https://github.com/Fei2411/DeepSeek-Bot/issues/465), [#466](https://github.com/Fei2411/DeepSeek-Bot/pull/466))
- The highlight under the Bot's tab in the side panel covers the whole tab again after you come back from a browser tab. ([#472](https://github.com/Fei2411/DeepSeek-Bot/issues/472), [#474](https://github.com/Fei2411/DeepSeek-Bot/pull/474))

## [0.2.0] - 2026-10-21

### Added

- **Desktop app for Windows and macOS**: DeepSeek Bot runs on its own, with its own DeepSeek Harness 0.2.1-rc.2 and its own data, so it does not depend on the DSH you have. You can sign in with your DeepSeek account in it. Windows gets an installer for your user only (x64); macOS gets a zip for Apple chips and one for Intel. On the first open on macOS, allow it in System Settings → Privacy & Security → Open Anyway. See [Install](README.md#install). ([#303](https://github.com/Fei2411/DeepSeek-Bot/pull/303), [#323](https://github.com/Fei2411/DeepSeek-Bot/pull/323), [#334](https://github.com/Fei2411/DeepSeek-Bot/pull/334), [#336](https://github.com/Fei2411/DeepSeek-Bot/pull/336), [#351](https://github.com/Fei2411/DeepSeek-Bot/issues/351), [#377](https://github.com/Fei2411/DeepSeek-Bot/pull/377))
- At its first start the desktop app asks where to keep its data and the Bots' files, and offers to copy your Bot team from DeepSeek Harness; your DSH data is only read. Before the copy it reads each chat once and asks you to update DeepSeek Bot when a newer DeepSeek Harness wrote one. Quitting before the first start is finished saves nothing, and the next start asks again. Links that npm or pnpm left in the old team workspace are copied too. ([#324](https://github.com/Fei2411/DeepSeek-Bot/pull/324), [#340](https://github.com/Fei2411/DeepSeek-Bot/pull/340), [#353](https://github.com/Fei2411/DeepSeek-Bot/issues/353), [#375](https://github.com/Fei2411/DeepSeek-Bot/pull/375))
- The Windows desktop app updates itself: it downloads a new release in the background and asks whether to restart now, or installs it at the next quit. The macOS app tells you when a new version is ready to download. ([#329](https://github.com/Fei2411/DeepSeek-Bot/pull/329), [#334](https://github.com/Fei2411/DeepSeek-Bot/pull/334))
- On Windows the desktop app's window has no system frame: the title bar dims with the page under a dialog, and the Bot details panel reaches the top under the window buttons. On Windows 11 its sidebar shows the Mica material. On macOS, Cmd+W closes the window (File → Close Window). ([#362](https://github.com/Fei2411/DeepSeek-Bot/issues/362), [#352](https://github.com/Fei2411/DeepSeek-Bot/issues/352), [#377](https://github.com/Fei2411/DeepSeek-Bot/pull/377), [#392](https://github.com/Fei2411/DeepSeek-Bot/pull/392), [#396](https://github.com/Fei2411/DeepSeek-Bot/pull/396))
- **Locations in Settings → General**: change the team workspace, where Bots and groups without a folder of their own work; they go on in a fresh part in the new folder. In the desktop app, the data location moves there too. The old folders stay as they were. ([#364](https://github.com/Fei2411/DeepSeek-Bot/issues/364))
- A Main Bot can set a Bot's thinking level, and is told when the model has no such level. ([#99](https://github.com/Fei2411/DeepSeek-Bot/issues/99))
- Every Bot in a group chat can post into it from its own chat; its post calls only the members it @-mentions. ([#318](https://github.com/Fei2411/DeepSeek-Bot/pull/318))
- Docker: tested images on GHCR, and a startup that reuses the saved profile without upgrading plugins by itself. ([#273](https://github.com/Fei2411/DeepSeek-Bot/pull/273))
- **Group memory**: a group chat keeps its own memory. Only its members read it, in that group, and a Bot outside the group no longer gets what the group learned. It shows in the group's details. ([#151](https://github.com/Fei2411/DeepSeek-Bot/issues/151), [#300](https://github.com/Fei2411/DeepSeek-Bot/pull/300))
- **View cards**: in its own chat a Bot can show a card with `show_view`: text, metrics, a table, progress, choices, a confirmation or a short form. A card with choices, a confirmation or a form waits for your answer. ([#386](https://github.com/Fei2411/DeepSeek-Bot/issues/386), [#388](https://github.com/Fei2411/DeepSeek-Bot/pull/388))
- `create_bot` and `update_bot` can set a Bot's profile photo, from a local image file or a data URL. A photo that does not load shows the Bot's character. ([#320](https://github.com/Fei2411/DeepSeek-Bot/issues/320), [#343](https://github.com/Fei2411/DeepSeek-Bot/pull/343))
- Group chat messages show when they were posted, and each Bot reply shows how long its turn ran. ([#254](https://github.com/Fei2411/DeepSeek-Bot/issues/254), [#342](https://github.com/Fei2411/DeepSeek-Bot/pull/342))

### Changed

- When a Bot changes to a folder outside its working folder, that folder becomes its working folder (with your approval when needed) and it goes on in a fresh part there. ([#345](https://github.com/Fei2411/DeepSeek-Bot/pull/345))
- The work clock counts from the start of the Bot's turn and reads `8s`, then `1m 8s`. ([#286](https://github.com/Fei2411/DeepSeek-Bot/pull/286), [#302](https://github.com/Fei2411/DeepSeek-Bot/pull/302))
- The install commands use DeepSeek Harness 0.2.1-rc.2. ([#293](https://github.com/Fei2411/DeepSeek-Bot/pull/293))
- In the Chinese interface the team workspace is called 总工作区. ([#364](https://github.com/Fei2411/DeepSeek-Bot/issues/364))
- The reasoning above a Bot's answer starts folded; open it to read its last lines, which scroll for the rest. While the Bot thinks it shows **Thinking** with a running clock, afterwards how long the Bot thought. It stays right above the answer, under the turn's tool lines. ([#381](https://github.com/Fei2411/DeepSeek-Bot/pull/381), [#383](https://github.com/Fei2411/DeepSeek-Bot/pull/383), [#392](https://github.com/Fei2411/DeepSeek-Bot/pull/392))
- A Bot exchange opens at the newest messages and follows new replies while you stay at the end. ([#370](https://github.com/Fei2411/DeepSeek-Bot/pull/370))
- In a window narrower than 1024 px, choosing a conversation in the open sidebar closes the sidebar. ([#374](https://github.com/Fei2411/DeepSeek-Bot/pull/374))

### Fixed

- Opening a Bot's chat right after start no longer fails with a page error on slow machines. ([#333](https://github.com/Fei2411/DeepSeek-Bot/issues/333))
- On Windows, a Bot's work is no longer lost now and then when another program reads DS Bot's files at the same moment, and a failed save while a Bot moves to a fresh part no longer stops DeepSeek Harness. ([#328](https://github.com/Fei2411/DeepSeek-Bot/pull/328))
- A Bot no longer loses its waiting messages when DS Bot reloads or updates while the Bot moves to a fresh part of its chat. ([#280](https://github.com/Fei2411/DeepSeek-Bot/issues/280))
- A Bot's post into a group chat shows at once, also while the group is busy. ([#310](https://github.com/Fei2411/DeepSeek-Bot/pull/310))
- A group member that waits for your approval can be stopped from the group's details. ([#156](https://github.com/Fei2411/DeepSeek-Bot/issues/156))
- Clicking permission presets quickly no longer makes the picker jump back to an older choice. ([#266](https://github.com/Fei2411/DeepSeek-Bot/issues/266))
- The DS Bot whale and the return button keep their look when other plugins load or reload. ([#228](https://github.com/Fei2411/DeepSeek-Bot/issues/228))
- Usage totals no longer miss calls when a Session list serves a cached projection watermark. ([#295](https://github.com/Fei2411/DeepSeek-Bot/pull/295))
- Secret references in the arguments of a stdio MCP server are replaced with their values. ([#305](https://github.com/Fei2411/DeepSeek-Bot/pull/305))
- Ids and names such as `__proto__` are treated as unknown everywhere instead of being read as an existing Bot or group. ([#290](https://github.com/Fei2411/DeepSeek-Bot/issues/290))
- A Bot opened in another conversation view has a **Back to chat** button again, and your draft stays. ([#371](https://github.com/Fei2411/DeepSeek-Bot/pull/371))
- Pending questions and key requests stay usable while the chat history loads, and keep what you were typing. ([#372](https://github.com/Fei2411/DeepSeek-Bot/pull/372))
- Bot and group names with brackets no longer leave parts of the name in group messages, replayed requests or chat previews. ([#369](https://github.com/Fei2411/DeepSeek-Bot/pull/369))
- An ordinary DSH session that tries the Bot question tool is told to use a question tool it has, or to ask in plain text. ([#368](https://github.com/Fei2411/DeepSeek-Bot/pull/368))
- The **Connect plugins** button no longer shows a warning badge all the time. ([#381](https://github.com/Fei2411/DeepSeek-Bot/pull/381))

### Known limitations

- The desktop app is not signed: at the first start Windows SmartScreen warns, and macOS asks you to allow it in Privacy & Security, which needs an administrator password.
- On macOS the desktop app's window keeps the system title bar.
- In Bot mode there is no **Sign out** for a DeepSeek account; sign out in classic Agent mode. ([#398](https://github.com/Fei2411/DeepSeek-Bot/issues/398))
- When the desktop app's first-run copy puts the team in a new team workspace, each Bot that works in the team workspace goes on in a fresh part there first, so its first reply takes longer. ([#384](https://github.com/Fei2411/DeepSeek-Bot/issues/384))
- Memory that group chats saved before this version stays in the members' own memory or the team memory. Delete it in the memory panel if a Bot outside the group should not read it. ([#300](https://github.com/Fei2411/DeepSeek-Bot/pull/300))

## [0.1.7] - 2026-10-16

### Added

- **Bots see what their teammates are doing**: `list_bots` says what each other Bot is doing now: waiting for your approval, moving to a fresh conversation, working (in its own chat or which group, for how long, for whom, on which tool), or waiting for teammates to hand back work, and whether a question card waits for you or messages wait unread. `message_bot` says the same about the Bot it messages. ([#262](https://github.com/Fei2411/DeepSeek-Bot/issues/262))
- **Hand-offs that come back**: a Bot that hands part of a request on to other Bots, or posts in a group and asks for the replies, answers the Bot that asked only once all of it is back, and its answer carries what came back. A Bot can take part in the same work more than once, for example one designs, another builds, a third reviews and the first accepts. ([#262](https://github.com/Fei2411/DeepSeek-Bot/issues/262))
- A Bot's character shows when it waits for teammates to hand back work: it sways with its eyes circling, without the working dot, and its sidebar row says whom it waits for. ([#262](https://github.com/Fei2411/DeepSeek-Bot/issues/262))
- **Docker image**: run DS Bot on a NAS or another always-on machine, with a Compose file you configure inline, a Linux start script, and a setting to change who owns the data. See `docker/README.md`.

### Changed

- Bots are no longer stopped by counts: a chain of six forwarded messages, 10 unread messages, three rounds a Bot starts in one group, and 40 Bot messages since you last wrote no longer apply. The only message refused is one to the Bot that waits for the result of the current work, since the result goes to it by itself. Messages a Bot has not read yet from the same Bot, for the same work, join into one message that it answers once. ([#262](https://github.com/Fei2411/DeepSeek-Bot/issues/262))
- Work handed out in a group chat stays in that group: Bots called there with `message_bot` work in the group, as with @Name, and Bots outside the group are no longer pulled in through their own chats. ([#165](https://github.com/Fei2411/DeepSeek-Bot/issues/165))
- Long messages: a Bot's message or group post past 20,000 characters goes as a file the other Bots read; long messages in the chat fold to their first lines with **Show all**, also in the Bot exchange dialog; and they no longer make the team file grow and slow down every save. ([#206](https://github.com/Fei2411/DeepSeek-Bot/issues/206))
- The reasoning above a Bot's answer shows its last five lines and scrolls for the rest, instead of opening the whole chain of thought.
- The settings dialog keeps one size on every page, the Usage page's, so it no longer grows when you open Usage.
- Unread dots, the "New" divider and the new-messages pill take your accent color, and text on the accent turns dark when that reads better.
- Danger actions and error messages use one red.

### Fixed

- Files you send in a group chat, such as PDFs, now reach the Bots there, and they can read them as in a private chat. ([#176](https://github.com/Fei2411/DeepSeek-Bot/issues/176))
- A Bot that asks a group member for work now always hears when the work is done, also when the member's result came out as its first message. ([#185](https://github.com/Fei2411/DeepSeek-Bot/issues/185))
- Deleting a Bot while it works no longer leaves it shown as thinking, and Bots that were waiting for its reply are told it was deleted. ([#124](https://github.com/Fei2411/DeepSeek-Bot/issues/124))
- A group member whose conversation in the group cannot be opened now shows "could not answer" in the group and gets a new conversation there, instead of staying silent. ([#163](https://github.com/Fei2411/DeepSeek-Bot/issues/163))
- Deleting a Bot while a group is made or changed no longer leaves it in the group; two changes to one group at once no longer drop each other's members; a group left with one Bot can still change its settings. ([#200](https://github.com/Fei2411/DeepSeek-Bot/issues/200), [#205](https://github.com/Fei2411/DeepSeek-Bot/issues/205))
- Bots and group chats created at the same time can no longer end up with the same name. ([#148](https://github.com/Fei2411/DeepSeek-Bot/issues/148), [#199](https://github.com/Fei2411/DeepSeek-Bot/issues/199))
- A Bot can no longer be named "User" or "You", which group chats use for you. ([#178](https://github.com/Fei2411/DeepSeek-Bot/issues/178))
- A model you pick for a Bot while it starts a new part of its conversation now applies to that part and every part after it. ([#159](https://github.com/Fei2411/DeepSeek-Bot/issues/159))
- When a Bot's or a group's working folder is deleted or renamed, the Bot goes on in the team workspace instead of falling silent, and a group round no longer waits minutes for a member whose turn failed before it started. ([#209](https://github.com/Fei2411/DeepSeek-Bot/issues/209))
- A relative file link that a Bot posts in a group chat with a working folder, or sends to another Bot, now opens. ([#217](https://github.com/Fei2411/DeepSeek-Bot/issues/217))
- A reaction on a message in a group chat now stays on that message only. ([#212](https://github.com/Fei2411/DeepSeek-Bot/issues/212))
- Reactions and unread marks set in one DSH tab or window now stay when you use another one, and show there at once. ([#215](https://github.com/Fei2411/DeepSeek-Bot/issues/215))
- `web_search` uses the model's own search again on OpenCode and OpenCode Go routes, instead of always falling back to the keyless results page. ([#184](https://github.com/Fei2411/DeepSeek-Bot/issues/184))
- Switching to classic Agent mode now removes the whole Bot skin even when another plugin shadows the same controls, such as dsh-codex-subscription's model picker. ([#149](https://github.com/Fei2411/DeepSeek-Bot/issues/149))
- The right sidebar (workspace files, terminals) has a button in Bot mode again, at the right of the conversation header. ([#172](https://github.com/Fei2411/DeepSeek-Bot/issues/172))
- In Bot mode, the sidebar can be collapsed with a button and brought back after a narrow window collapses it, also under the Windows title bar. ([#211](https://github.com/Fei2411/DeepSeek-Bot/issues/211))
- In Bot mode, entries that other plugins add to the sidebar footer get a row each, instead of squeezing Connect plugins. ([#164](https://github.com/Fei2411/DeepSeek-Bot/issues/164))
- **Report on GitHub** in Settings → Feedback opens the new issue in your browser from DSH Desktop too. ([#182](https://github.com/Fei2411/DeepSeek-Bot/issues/182))
- Preset accent colors use their dark shade in dark mode, so Charcoal, Graphite and Cobalt stay visible.
- DS Bot no longer writes its diagnostics log after it stops. ([#226](https://github.com/Fei2411/DeepSeek-Bot/issues/226))

## [0.1.6] - 2026-10-15

### Added

- **Group permissions**: a group chat can run all its members with one permission preset (Read only, Workspace or Full access) in place of each member's own. Turn on **Same for every member** under Permissions in the group's settings; the group's details show the preset while it is on. Members' conversations in the group change at once, and a member's later conversations there start on it. Turned off, each member works with its own preset again.

### Changed

- A Bot at work in a group chat no longer stays silent until it is done: it says what it will do, keeps the group posted as it goes, and ends with the result.
- The work status in the group, the sidebar and a Bot's own chat says what the Bot is doing, instead of only "On it", also while it moves to a fresh conversation.

### Fixed

- In a group chat, what a Bot did after one of its background jobs finished, or after it moved to a fresh conversation, never reached the group. It now does.
- Bots could keep messaging each other for a long time without you, for example by forwarding a request from Bot to Bot or through group posts. Every forwarded message and group post now counts toward the limit on how long a chain of Bot messages can get, and after 40 Bot messages since you last wrote, answered a question card or a scheduled task ran, `message_bot` and `post_to_group` fail and tell the Bot to report to you. Bots are also told not to send thanks or acknowledgements, and not to answer a reply. ([#129](https://github.com/Fei2411/DeepSeek-Bot/issues/129))
- An HTTP MCP capability with `$DSH_SECRET_<NAME>` in its URL sent the reference itself to the server and showed ready until the first tool call failed. The URL now gets the secret's value, URL-encoded, and a capability whose Bot may not use the secret shows an error. ([#125](https://github.com/Fei2411/DeepSeek-Bot/issues/125))
- Group chats now relay messages to their Bots with the `ptc` agent preset, DSH Desktop's default. New Bot chats, group chats and conversation parts use the `standard` preset. A group chat made under `ptc` still relays, but each of its rounds is limited by DSH's time limit for a program run, about 10 minutes. ([#37](https://github.com/Fei2411/DeepSeek-Bot/issues/37))
- Bot chats and group chats no longer run DeepSeek Harness goals. A goal started there with `/goal` is stopped at once with a short note, so a group chat no longer runs round after round, and the chat shows no goal rounds. ([#133](https://github.com/Fei2411/DeepSeek-Bot/issues/133))
- With a plugin that re-skins DSH's composer or sidebar installed alongside, such as `@michengai/dsh-codex-ui`, a Bot chat's message box keeps its one-line height, its button spacing and its "Message <Bot>" placeholder, and the sidebar footer keeps the account button and Connect plugins on one row. ([#127](https://github.com/Fei2411/DeepSeek-Bot/issues/127))
- Opening and closing the details panel no longer stutters in a long chat, most of all in a group chat. On every frame of the glide the whole conversation was styled again, because of a width that DSH writes on the conversation at every resize and that Bot chats do not use. The conversation still glides with the panel, and each frame now restyles only what changes.
- In a group chat, each member at work had a row of its own above the message box, which ran over the messages behind it. One capsule above the message box now says who waits for your approval and who is at work, and opens the group's details. A Bot's own chat shows the groups it works in the same way.
- A group's details panel no longer puts badges on the members' marks or a member's work on a loose line under its row. Each member has one row with its mark, name, Admin tag and what it is doing, Stop beside it while it works in the group, and the approvals it waits on below. The group shows its first members side by side, and the tab row that only held Details is gone.

## [0.1.5] - 2026-10-13

### Added

- **Working folder**: a Bot can work directly in a folder you choose instead of the team workspace. Set it in the Bot's settings or details panel: type a path, pick one of your DSH projects, or browse. A group chat can set one folder for all its members there. You can also ask a Bot to change its own folder, or a Main Bot to change any Bot's or group's folder. A Bot that sets a folder outside the team workspace, or adds a Bot to a group that works in one, asks for your approval first when those Bots can only write in their folder. After a change, the Bot's chat goes on in a fresh part that starts in the new folder.

### Fixed

- A new Bot asks where to start in its first reply instead of on a question card, and follows its own instructions where they say otherwise.
- Bots no longer use DeepSeek Harness's own question card, which held the Bot until you answered it while messages from other Bots waited.
- A Bot that messaged a Bot stuck on earlier work was told "Delivered" every time, with no sign that nothing was read. It is now told how many earlier messages wait unread and when the other Bot waits for your approval, and after 10 unread messages `message_bot` fails and tells it to report the stuck Bot to you.
- On model providers that need every request to name its conversation, such as OpenCode Go, the memory panel, automatic memory updates, the context check of long chats and image reading for text-only models failed. They now work there too.
- The memory panel's summary, its "ask or update" and the memory review no longer stop when the Bot's model refuses the call or runs out of output budget: they try once more on the profile's default model. After you change the Bot's model, a failed summary is written again automatically. ([#116](https://github.com/Fei2411/DeepSeek-Bot/issues/116))
- With the `ptc` agent preset, the team view and a Bot's character show the tool the Bot runs from its code, an approval card says what that tool does, and a question card asked from code is kept in chat search and in the next part of the chat. In a group chat, a member that only reads the chat or checks the team no longer leaves the round as if it had gone off to work.
- Switching from Bot mode back to Agent mode no longer leaves parts of the Bot interface on screen, such as the chat header or Bot messages without their styles, when one part fails to close. The other parts still close, and Bot mode opens normally again.
- DS Bot no longer sets DeepSeek Harness's work-details mode (Settings → General) to the most detailed one, and no longer hides that setting. Bot chats stay flat in every mode, and your choice applies again outside them. If you had chosen another mode before, choose it again once: DS Bot cannot tell which one it was.
- Your own messages in a Bot chat stay readable under dark skins that recolor message bubbles.
- A Bot chat now shows the cards of the files a Bot hands over with DeepSeek Harness's `present` tool, and of the files a turn changed, as DSH's own chat does. A file path in the reply links to the file when the turn made or delivered it.
- With the `ptc` agent preset, the chat shows the tools a Bot runs from its code again: group replies, question and key cards, and the lines for messages, Bots, groups and memory.
- A question or key card whose call is not on screen, such as one asked in an earlier part of the chat or in a Bot-to-Bot turn, waits above the message box. A card shows in one place only.
- With `DSH_HOME` empty or starting with `~`, DS Bot now keeps its data in `bot/` inside the folder dsh uses. Before, it used a folder relative to the one dsh was started in; to keep a team made that way, close dsh and move that `bot/` folder into dsh's folder.

## [0.1.4] - 2026-10-13

### Added

- Settings → **Capabilities**: share MCP servers and skills with the team, group them into packs, and choose which capabilities each Bot can use.
- A Bot that was working when DeepSeek Harness closed or restarted picks its work back up when DS Bot starts again. A group chat shows which member was cut off, and a Bot that was answering another Bot still sends its answer.
- The sidebar marks a Bot or group chat that waits for your approval. Where the system allows notifications, a notification also names the Bot.
- In a group chat, any Bot can hand work to another with @Name. The Bot does the work without holding up the group, and the group, the sidebar and the Bot's own chat show what it is doing. When it is done, it posts the result in the group. You can stop the work in the group's details.

### Changed

- What a group member posts after its round moved on is answered by the Bot that asked for the work, and no longer by the admin. Work you asked for yourself is left for you to read.

### Fixed

- When a model wrote its tool call as text instead of making it, nothing ran and the Bot stopped as if it were done. The Bot is now asked once to make the call, and the text of the call is kept out of group chats.

## [0.1.3] - 2026-10-12

### Added

- In a Bot's chat or a group chat, `@` lists the Bots you can mention first: a group's members and **Everyone**, or the other Bots. Picking one writes `@Name`.
- **Reference a chat** in the composer's **+** menu adds another Bot's chat, or a recent conversation outside the team, to your message as context.
- A Main Bot can stop another Bot's running turn. The Bot is told why, and its reply goes back to the Main Bot.
- In a group chat, a member that asks for an approval no longer holds up the round. You allow or reject the request in the group's details panel, and a line above the composer names the members who are waiting or at work. What a member says after the round moved on is posted in the group.

### Changed

- When a Bot messages another Bot that is working, the message reaches it at its next step instead of waiting until its current work is done. It answers once that work is done, and the reply comes back. A Bot can still queue a separate task behind the current work.
- Bots give a brief progress message when starting a multi-step task in their own chat with the user, and at meaningful milestones on long tasks.
- Every Bot can change its own name, role, color, model and instructions; only a Main Bot changes other Bots.
- Updating a copy installed from GitHub uses the repository's current address.
- The Usage page groups its statistics, chart, rankings and activity into one panel.
- Hover over an Activity day to see its token count.

### Fixed

- When DS Bot cannot save the Bot team, the change now fails with an error instead of being lost silently.
- A Bot team file that cannot be read is no longer replaced by an empty team; a damaged file is kept as a backup.
- Warnings in the host log hide keys and tokens.
- Bots receive the current time on their first model step and refresh it after ten minutes, even when their DSH preset does not supply a clock.
- In a group chat, a conversation referenced in a message reached none of the members, and a reference whose title started with a member's name called that member. Now the members who answer the message get the referenced conversation.
- In a group chat, typing `@` and a Bot's name and pressing Enter inserted a conversation reference instead of the Bot's name.
- Deleting a Bot or group chat also removes its scheduled tasks, including ones left on the Bot's earlier chat parts. Before, armed tasks stayed active and kept running the deleted Session; the archive that would have stopped them was refused and the failure was silent.
- A long conversation's fresh part keeps the Bot's model and thinking level. Before, the new part fell back to the default model.
- A provider adapter that cannot measure tokens no longer fails every turn. The context size is estimated instead, with one warning in the log.
- When the recent errors were too long for **Report on GitHub**, the new issue got no diagnostics at all. Now it keeps the versions, the system and the models, and only the errors go by the clipboard.
- The memory panel's summary works on models that think by default. The call asks for the model's lowest thinking level, and when the answer is cut off at the output limit it is written once more with a larger budget instead of failing or being saved half-written.
- A message sent to a group chat while a round is running joins that round before the next member speaks. Everyone still to speak sees it, and the members it is for answer it in the same round. Before, it waited for the whole round to end. A message with images or a referenced conversation still waits for its own round.
- In your own messages, `@Name` of a Bot shows as that Bot and opens its chat, instead of a file named after the first word. A group chat calls exactly the Bots a message shows as called: code, links, web addresses and file references such as `@docs/guide.md` call nobody.
- A Bot chat no longer stays stuck when the model keeps turning down its requests, for example over an image it cannot read. Images from finished turns are no longer sent with every later request. When a request is turned down on two turns in a row, the Bot moves on to a fresh conversation part and tells you that the last message could not be sent.

## [0.1.2] - 2026-10-11

### Added

- Settings → About DS Bot: the DS Bot and DSH versions, **Check for updates** and the update buttons, and links to the source code, the release notes and the feedback page. A **Star** button opens the GitHub repository and shows its star count.

### Fixed

- The update card offers a DSH update only when a DS Bot release names a verified DSH version. DS Bot 0.1.1 offered DSH `0.2.1-alpha.1`, which was not verified. In DSH Desktop the card shows a DSH update only when the update the app offers is the verified version.

## [0.1.1] - 2026-10-11

Tested with DeepSeek Harness `0.2.1-alpha.1` (DSH Desktop and DSH Web).

### Added

- Voice chat uses the local speech recognition of the official DSH Voice Input plugin (SenseVoice) when the plugin is on, and the browser's speech recognition otherwise. When the plugin has no speech model yet, the voice panel opens its settings.
- The update card also offers DSH updates, but only the DSH version that the newest DS Bot release was verified with (`dsBot.verifiedDsh`). A DSH installed with npm updates in one click; DSH Desktop opens its own update panel.
- Each Bot can pick a thinking level with its model, in the model menu or when the Bot is created. **Default** uses the model's own level.
- A permission setting in each Bot's details panel: **Read only**, **Workspace** or **Full access**, from the presets DSH offers. The Bot keeps it in its own chat, its group chats and its new conversation parts.

### Fixed

- A handoff note whose headings the model translated (for example `## 目标`) is kept, with the headings put back in English, instead of being written again. A note with a repeated or missing heading is still written again. Handoff notes keep file paths in full.
- Group the first model choices by provider, so models with the same name can be distinguished. Providers with the same display name also show their provider IDs.
- A turn with many steps shows one "Thought it through" row instead of one per step. The row holds the thinking of every step in order.
- The Usage page counts the calls of subagent Sessions too. Before, each scan skipped them and wrote one warning per subagent Session to the terminal.

## [0.1.0] - 2026-10-10

The first public preview. Tested with DeepSeek Harness `0.2.1-alpha.1` (DSH Desktop and DSH Web).

### Added

- A team of long-lived Bots. Each Bot is a DSH Session with its own name, role label, instructions, model and character. Every Bot runs on one model of its own, chosen from the models configured in DSH (the `list_models` tool lists them). Creating a Bot opens a form: pick its look, its model (the DSH default model comes first) and its name.
- Main Bots that create, change and remove other Bots. You can have more than one Main Bot, change the Main Bot in one step on Settings → Bots, and move one to the front; there is always at least one. A Main Bot wears a large star on its avatar.
- Messages between Bots, questions to you that do not stop the other Bots, and a view of what each Bot is doing.
- Group chats in which members speak in turn, can be called with `@name` and stay silent when they have nothing new to add. A new group chat starts with its admin, who wears a small star and manages the group. Every group chat has its own settings page: name, notice, who answers, members and admin, pin and hide, and delete.
- The DSH Agent: one plain DSH entry in the sidebar beside the Bots, with its own Sessions on the native DSH conversation page and none of the team tools.
- Long conversations that stay inside the model's window. The context lines follow the model's `contextWindow` (500,000 tokens when a model reports none), and the check line is a share of it (`checkRatio`, default 0.8). When a turn ends past the check line, a small separate model call decides once: condense the conversation in place into a checkpoint (a handoff summary plus the user's recent messages word for word) while the work is under way, or let the Bot write a handoff note and continue in a new part when the work has reached a stopping point. Neither leaves a marker in the chat. DSH's own compaction does not run on Bot conversations. Earlier parts and condensed messages stay in a local full-text index that the Bot can search.
- Memory. Each Bot keeps notes across all its conversations (`MEMORY.md` and topic files in the Agent Memory Repo format), and the team shares one more memory that Main Bots and group admins write. Bots use the `remember`, `forget` and `recall` tools, and after each turn the Bot's model reviews what is new and keeps, updates or removes entries itself (`memoryReview: false` turns this off). Each conversation reads the memory once, when it starts, so the prompt cache holds. Sizes are fixed, keys and tokens are refused, and `memory/journal.jsonl` keeps every change. `memory: false` turns memory off.
- The memory panel, opened from the Memory row in a Bot's details panel or settings, or from "Memory updated" in its chat: a summary that the Bot's model writes from the entries, every entry with remove, and "Ask or update" to ask about the memory or change it in plain words.
- Scheduled tasks for Bots and group chats: once, every day, every week on chosen days, or every so many minutes, hours or days. Add them from Settings → Scheduled tasks or from **Scheduled task** in the composer's **+** menu. A task sends its message to the chat when it is due. The tasks run on DSH's Automation tasks.
- A Usage page in Settings: token usage over the last 24 hours, 7 days, 30 days, 12 weeks or 12 months, or over days picked on a calendar, with the change from the period before, a chart by Bot or by model, a ranking of Bots and models, and a year of daily activity. Each Bot and each model opens its own page. The counts are kept in `usage.sqlite`. Tokens only, no cost.
- A Connectors page in Settings, with GitHub as the first connector: paste a GitHub token to use GitHub's tools for repositories, issues and pull requests. The token is kept as the `GITHUB_TOKEN` secret. `github: false` hides it.
- The `auto` web-search provider: the native search of the current model route, with a keyless fallback to public results pages.
- A Bot browser in DSH Desktop: each Bot has its own browser with tabs and its own storage partition, in the same side panel as the Bot's details. The Bot reads the open page as structured Markdown (headings, lists, tables, code blocks, open Shadow DOM, same-origin frames) and never reads password, card or one-time-code values.
- Secret cards: a Bot asks for an API key or token in its own chat, you choose which Bots may use it, and the Bot gets it only as a shell environment variable. Saved values are hidden as `[secret:<NAME>]` in tool results and model requests. Settings → Secrets manages them.
- Text descriptions of images for models that cannot read images, made by a configured model that declares image input.
- Customization of the name, role label, instructions, model, character, theme and accent color. The first Main Bot is a whale in DeepSeek blue.
- Avatar animation in three levels (Settings → Bots → Animation): **Quiet**, **Normal** (the default) and **Lively**. Panels, menus and controls move on springs.
- Settings with pages for General, Bots, Group chats, Connectors, Scheduled tasks, Usage, Secrets and Feedback.
- The interface follows the DSH language (English or Chinese).
- **Classic Agent mode** (Settings → General) gives the window back to the native DSH interface; the **DS Bot** button at the bottom of the sidebar brings the team view back.
- Settings → Feedback: the DS Bot and DSH versions, the system and the recent errors, with **Report on GitHub**, **Copy**, **Download** and **Clear**. Keys, tokens, saved secrets and the home folder are removed from the text. Errors are also written to `<home>/logs/diagnostics.jsonl` (`diagnosticsFile: false` keeps them in memory only), and a failed request shows a short notice with a **Details** link.
- Update checks: DS Bot looks for a newer release where it was installed from (the npm registry, or GitHub for a versioned git install) and shows a cloud button at the sidebar's top right when one exists. One click installs it; the new version runs from the next DSH start. `updateCheck: false` turns the checks off.
- One writer per team: when DSH Web and DSH Desktop share a DSH home, the second one opens the team read-only, says why, and takes over when the first one quits.

If you used the legacy `dsh-bot` package, remove it before you install `ds-bot`. The team data stays in `<DSH_HOME>/bot`, and the theme, Bot colors and browser settings move over the first time DS Bot opens.

### Known limitations

- Tested with DSH `0.2.1-alpha.1`, mainly on Linux and in DSH Web. DSH is an alpha, and a newer DSH can break the plugin.
- The Bot browser is in DSH Desktop only, and Bots can only read pages ([Bot browser](ds-bot/README.md#bot-browser)).
- Secrets are stored without encryption, and only exact copies of a value are hidden ([Secrets](ds-bot/README.md#secrets)).
- Only one DSH can change a team at a time; a second DSH on the same DSH home opens it read-only ([Data and backups](ds-bot/README.md#data-and-backups)).
- Group chats use many tokens: each member reads the group and answers in turn.

[Unreleased]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.7...v0.2.0
[0.1.7]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Fei2411/DeepSeek-Bot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Fei2411/DeepSeek-Bot/releases/tag/v0.1.0
