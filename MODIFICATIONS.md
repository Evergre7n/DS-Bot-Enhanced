# Derivative Modifications Ledger (Apache-2.0 Section 4(b))

Evergre7n’s original modifications are licensed under [Banthropic 1.0](LICENSE-Banthropic.txt) as described in [ENHANCED-NOTICE.md](ENHANCED-NOTICE.md). Upstream and third-party notices remain in force. This release adds the scope notices and carries the applicable licenses in the distribution manifests.

Audited against upstream `Fei-Craft/DS-Bot` tag `v0.3.10` (`Apache-2.0`).

## v18.45.130 - ACP_UPSTREAM_TRANSPORT (MiniMax 500) automatic fallback wake-up & IM outbound displayItems session fix

- Extend `ds-bot/src/host/turns.js` (`UPSTREAM_RETRY_CODES`, `UPSTREAM_TRANSIENT_MESSAGE_RE`, `miniMaxSignIn`, `buildUpstreamContinueText`, and board-turn handling) so transient ACP/native upstream transport failures (e.g. `ACP_UPSTREAM_TRANSPORT` MiniMax 500) arm `upstreamRetry` automatic wake-up (including board-driven turns and bootstrap adoption) with `task_board get(id) -> resume(id)` guidance, while excluding auth errors and isolated seats.
- Fix `ds-bot/src/host/im/index.js` to pass `session` into `rt.displayItems(session.id, [event], session)` so private IM replies and workspace images are delivered reliably (`test/im-outbound-images.test.js` `12/12 PASS`).

## v18.45.129 - Fix 0-delivery done peerReplyState zombie pin & retire >72h resumed orphan recoveryTurns

- Fix `task-board.js::peerReplyState()` so `status === 'done'` cards without `deliveries[]` return `'submitted'` instead of `'restricted'`, and restrict `openPeerWork(cards, includeCancelled)` so `includeCancelled` yields only `cancelled` cards rather than all closed `done` cards.
- Retire `>=72h` already-`resumed` orphan `recoveryTurns` in `resume.js::referencedInflightWorkIds()` when unreferenced by `scheduleRecoveries`, `state.works`, running turns, and open board cards.

## v18.45.128 - Zombie recoveryTurns & peer wait reaping, blocked-card continuation hints, periodic orphan .tmp sweep & test debt cleanup

- Add read-only `isPeerWorkTerminal()` in `task-board.js` / `board-runtime.js` and wire silent reaping into `resume.js` and `handoffs.js` (`STALE_CANCELLED_WORK_TTL_MS = 24h`, `activeHeld` guard, and cancelled-card Phase-3 phantom-release block) so already-closed peer waits (`done` or `>=24h cancelled`) and ancient archived `recoveryTurns` retire cleanly with zero phantom replies while protecting active works, `<24h` cancelled drafts, and isolated seats.
- Add `continuationBlockedHint()` in `board-runtime.js` for host-interrupted blocked cards across Direct and all engines while keeping true `blocked` state and `get -> resume` flow.
- Run `sweepOrphanTempFiles` in the 30-minute periodic `state-gc.js` tick in addition to `+20s` boot; fix `test/diagnostics.test.js` (`21/21 PASS`) and remove 6 `oxlint` warnings in `dev/shots-local-agents.mjs` (`100 -> 94`).

## v18.45.127 - Safe idle-agent cold eviction, 49.5x board countsOnly speedup, models.js null-guard, one-off side-ask no-tools guard & upstream #4965

- Add `ds-bot/src/host/agent-evict.js` (wired via `state-gc.js` / `local-agents/index.js`) for 8-gate safe cold eviction of idle archived segments (>=5m) and cold non-main Bot sessions (>=45m) with post-flush `seq` race check and `DSBOT_DISABLE_AGENT_EVICT=1` kill switch.
- Prioritize verified board `review` submission replies (`boardReviewPriority` via `task-board.js::hasPendingReviewReply`, `delivery.js`, `resume.js::movePendingToIndex`, `board-flow.js::chooseWork`) ahead of queued schedules/reports/notices/ordinary peer traffic in the issuer's serial queue with a 3-turn anti-starvation cap, strictly below human & `mainBotPriority` tiers and excluding isolated seats.
- Skip closed/reminder cards in `ds-bot/src/host/task-board.js::withDeadlines()` for a 49.5x `countsOnly` P99 speedup (`50.985 ms -> 1.029 ms` on 2,504 cards).
- Guard `undefined` retry buckets in `ds-bot/src/host/models.js` (`!rl ||`, `!tr ||`, `!retries ||`) when `turn` and `step` are both `undefined`.
- Harden one-off side-channel asks (`adapter.js`, `acp.js`, `memory-copy.js`) with `ONE_OFF_NO_TOOLS_GUARD`, `pickLowestEffort`, and `ephemeral` ACP permission hard-reject; fix `preemptNativeTurnForHuman()` 12s idle settle stall.
- Extend `resume.js` `inflight.json` Windows `EPERM` backoff (6 attempts) + 600ms `.unref()` background retry; port upstream `#4965` (`browser_upload` button file-chooser + safe write-target check); resolve 5 historical test drifts (`history`, `earlier-body`, `dsh-update`, `doctor`, `feedback`).

## v18.45.126 - Suspended-turn preemption fix, IM/schedule/OAuth/MCP security hardening, office/schema ports & orphan `.tmp` sweeper

- Settle externally aborted `suspended` native turns in `ds-bot/src/host/local-agents/adapter.js` (`liveFor`, `streamOnLive` `openCall` restricted to interactive tools, `sendInput` orphaned non-interactive pending cleanup, `drain` ACP cancel-queue resumption) with 4-scenario regression coverage.
- Classify explicit no-reply one-way archive/record/addendum notices as `chat` in `ds-bot/src/host/board-intake.js` while keeping directive/action guards intact.
- Port upstream `#4907`/`#4957`/`#4962` (IM SSRF/3xx/filename/WS hardening), `#4908` (`schedule_delete` isolation & unowned fail-closed), `#4916` (Mail OAuth `userinfo` verification), `#4963` (Windows stdio MCP minimal env & loopback `NO_PROXY`), `#4992`/`#4994` (XLSX `<rPh>` & DOCX fields/`AlternateContent`, rebuilt `ds-bot/office.js`), and `#4993` (`tool-schema.js` local `$ref/$defs` inlining).
- Add startup allowlisted orphan `.tmp` sweeper (`ds-bot/src/host/orphan-tmp-sweep.js` + `state-gc.js`), support unpacked `ds-bot/office.js` updates in `scripts/windows/assemble.py`, align `memory-pending.test.js` with exported `MAX_BYTES`, and clear 56 `oxlint` warnings.

## v18.45.125 - Short-TTL cold-read memoization and archived resumed-turn zero-hydration guard

- Replace the `COLD_LOG_MEMO_MAX_EVENTS = 2500` exclusion in `optional-dsh-runtime-patches/patched-session-persistence-jsonl/index.js` with `COLD_LOG_MEMO_MAX_ENTRIES = 2` and a `15s` unref'd auto-eviction TTL (`coldLogMemoTimers`) so large multi-thousand-event logs decode once per paginated history scan instead of re-decompressing per page and timing out (`RESUME_HISTORY_UNKNOWN`), while still releasing 100% of cold heap shortly after reading.
- Extend `ds-bot/src/host/resume.js` cold archived-segment pre-checking to handle `yielded`, settled `recoveryLineage` (`stopped`/`claimed`), and ineligible or already-superseded `record.resumed` records without calling `rt.resolveAgent()` on archived past segments.
- Include `Object.keys(scheduleRecoveries)` in `resumeAll()` startup reconciliation ids so orphan archived schedule recoveries retire cleanly, and silence routine archived-segment retirement warnings.

## v18.45.124 - Host OOM elimination, deferred rework review, Antigravity login guard and narrow-window composer

- Replace `resolveAgent()` folder lookups in `ds-bot/src/host/learning.js` with `sessionPersistence.stat()` header reads, persist learning state incrementally per Bot, cap pending session depth, and bound `partLines` scan pages.
- Avoid cold-hydrating inactive sessions in `ds-bot/src/host/resume.js` startup running-state checks, retire stale `scheduleRecoveries`/`scheduleOrigin` entries deadlocked on archived past segments, and pre-check archived segments via disposable `sessionQuery.observeSession()` snapshots.
- Cap `coldLogMemo` in `optional-dsh-runtime-patches/patched-session-persistence-jsonl/index.js` at `2500` events, evict on write-open handoff, and clear `state.primed` once consumed by the initial write-handle read.
- Add `isLoginInProgress()` gating in `ds-bot/src/host/local-agents/agy-accounts.js` and `adapter.js` so `askModels()` defers during OAuth credential replacement and applies throttled sign-in failover outside login windows.
- Enable original-issuer follow-up review tickets for deferred required-child rework failures when the assignee has no configured department routing leader (`board-drive.js`, `board-pump.js`).
- Add explicitly configured immutable-ID coordinator Main Bot engine-switching support (`roster.js`, `tools.js`) preserving user-only boundaries for self-moves, other Main Bots, read-only seats, and protected/isolated seats, with `followEngine()` rejection logging.
- Apply narrow-viewport composer, `+` menu viewport bounds, and queue-dock container query fixes (`styles.js`, `composer.js`, `queue-dock.js`), rebuild `ds-bot/client.js`, and add dedicated regression tests (`learning-oom-guard.test.js`, `resume-oom-guard.test.js`, `agy-login-discovery-guard.test.js`, `board-drive.test.js`, `run-mode.test.js`).

## v18.45.121 - Memory retries and native tool feedback

- Return selected provider failures to the memory module before generic stream retries. Retain cancellation, transport retry handling and redaction checks.
- Extend the chat renderer to recognize repeated progress with inline labels during tool use. Keep the original notes available and leave standalone answers in the conversation.
- Preserve the configured line range in the compact description for the bundled file reader. Keep the original invocation and validation rules.
- Rebuild the chat bundle and add regression tests for all three changes.

## v18.45.120 - Separate progress notes from replies and check late recovery

- Update the chat renderer, history display and conversation preview for control receipts. Keep their original records, quoted text and attachments intact.
- Specify the language for progress updates across normal and compact team instructions. Recognize runs of short English progress messages interleaved with native activity in Chinese chats.
- Reconcile late group reminders against the original sender, membership, interruption, delivery, and acceptance. Verify the original host interruption separately from subsequent owner reports on private assignments.
- Rebuild the desktop chat bundle and add isolated checks for presentation, startup instructions, scope boundaries and recovery.

## v18.45.119 - Recheck peer reply history after a read timeout

- Allow a single fresh read of the same history segment on an explicit timeout. Dispose of the first snapshot before a second read and keep the original sender, sequence and receipt checks.
- Record the timeout without logging the request or session identifier. A canceled operation, read-only session or ambiguous reply does not authorize another delivery.
- Add isolated tests for shared reads, delayed receipts, cancellation, incomplete sequences and conflicting senders.

## v18.45.118 - Protect memory review diagnostics and clarify task submission

- Limit review warnings to predefined reasons, operation names and selected failure codes. Cover the diagnostic file, recent entries and exported reports with synthetic tests. This change leaves existing logs and memory records intact.
- Identify the Bot's own final reply as message evidence. Explain the scoring exception on the assignee's card only when a report is due. Show the action field for coordination decisions and distinguish references from permission to open other cards.
- Preserve existing delivery checks, original review authority, work queues and task scores.

## v18.45.117 - Capture desktop response errors and native tool failures

- Verify the API success flag and report a fixed error when decoding fails. A canceled read keeps its original cancellation and an outer handler can recognize a reported failure.
- Route native ACP failures to the local diagnostic log using a fixed category. Verify the active owner and session before recording a failure. Exclude tool arguments, output and credentials.
- Exercise malformed responses, cancellation, repeated receipts and the boundary between native and team tools in offline tests.

## v18.45.116 - Handle a queued rework request after acceptance

- Verify the original message and its route, the matching card history, the completed work turn and the issuer's acceptance before acknowledging a delayed rework message.
- Clarify the final state on the issuing Bot's task details. Preserve the existing review controls and the visibility of isolated evidence.

## v18.45.115 - Recognize a delivery made while recovery was queued

- Match the original request, conversation, issuer, interruption, successful tool receipts and the pending delivery before returning a status receipt.
- Leave the original review and rework permissions in place. Keep the existing checks for other messages, changed routes, unrelated work and missing evidence.

## v18.45.114 - Show valid task review options

- Check the current task and its dependencies before suggesting a retry or a request for user input. Check again when saving the decision.
- Give the original issuer the waiting category during review. Keep private details out of department coordination and preserve existing authority, pause and resume checks.

## v18.45.113 - Preserve background alert bodies

- Keep the full notification when delivering a single alert, including messages excluded from coalescing.
- Check the combined payload and source records before changing the queue. Keep overflow separate and preserve existing queue positions on recovery.

## v18.45.112 - Account for submissions made while a notice waits

- Match the original issuer, owner, private conversation, exact notice and a single task reference.
- Compare the notice timestamp with the latest delivery before giving the owner a short reminder. Keep ordinary messages and unrelated tasks unchanged.
- Preserve review permissions, the original queue and all delivery records. The check runs within the existing turn.

## v18.45.111 - Recover unclaimed task reviews

- Reconcile withdrawn review markers with the original private conversation when the host starts or the reviewer next becomes active.
- Require matching queue events, the original reviewer and an unchanged delivery. Keep the existing cooldown and remember the retry across restarts.
- Leave started reviews, completed tasks and unverified histories under their existing checks.

## v18.45.110 - Progress reports and connector recovery

- Accept a score alongside a valid progress report or completed step on a card awaiting that report. Keep standalone scoring and delivery checks in place.
- Retry eligible remote connections after a temporary startup failure using the existing backoff. Skip local commands, revoked access and invalid configurations. Clear pending retries on shutdown.
- Cover missed progress reports, disconnects and simultaneous manual and scheduled retries with offline tests.

## v18.45.109 - Connector sign-in and storage consistency

- Correlate asynchronous login, refresh and disconnect operations with the current connection before applying their results. Ignore stale completions during shutdown.
- Stage related credential writes and removals in the existing storage queue. Preserve existing permissions, check for cancellation before replacement, and publish changes only after the file is replaced.
- Track the active mount attempt and release obsolete retry state on credential removal. Allow a failed connector import to be retried manually.
- Exercise the browser callback lifecycle with a temporary store and synthetic responses. Reopen the store to verify cancellation, disconnection, account changes and duplicate callbacks.

## v18.45.108 - Voice input isolation and scoring after resumption

- Pin the native voice input change to the packaged component and its exact source and result hashes. Cancel a pending capture on a synchronous conversation switch. Check the active conversation again before requesting a microphone.
- Check the resumed task against the original card version when validating scores. Require a live turn with matching session and ownership. Keep the original acceptance, recovery and evidence checks.
- Cover a resumed assignment with fourteen evidence files and a separate active task. Reject an invalid score without changing either task.

## v18.45.107 - Draft ownership and stopped schedules

- Defer draft recovery until the native composer resolves its saved files. Ignore upload retries after the original attachment has moved to a different session.
- Tie speech callbacks to the recording session and respect a pause after a failed send. Defer long paste recovery while the composer is locked.
- Retain an explicit platform stop for review and preserve the distinction between a stop, a steer, a pending continuation and a normal shutdown.
- Test group delivery while sharing is allowed, then remove that permission before reconciliation. Assert that a new main-session delivery is refused after isolation.

## v18.45.106 - Task board follow-up instructions

- Keep an overdue check focused on its assigned card. Mention the dependency waiver only when the current turn includes eligible child tasks. This changes the instructions in `board-runtime.js` and preserves the access checks in the tool and store.
- Cover both cases in `board-continuation.test.js`.

## v18.45.105 - Task intake and progress on delayed recovery

- Recognize a narrowly specified file handoff in a private request to another bot. An explicit file write for the recipient and a subsequent numbered verification and return instruction are required. Quoted examples, acknowledgments and negative instructions retain their existing handling.
- Tell the original assignee which checklist indexes are already complete when a verified recovery arrives late. This uses the existing card without forwarding private outcomes, replaying tools or changing the assignment.

## v18.45.104 - Desktop error signals and cached conversation rendering

- The desktop main window forwards fixed error categories from its client and preload to the existing local log. The main process validates the sending frame, category and count. No raw error, stack, file path or message is transmitted by this channel.
- Keep the height variables used by conversation controls outside the cached chat column. This limits style recalculation after composer size changes.
- Treat a bare task board next request as a read-only nextTask query within the original turn and access checks. No card is selected or changed by this alias.

## v18.45.103 - Scroll from expanded work steps into the conversation

- Keep the work list independently scrollable. Pass vertical wheel movement to the conversation once the list has reached an edge.
- When a page contains a possible earlier message, give the view a bounded opportunity to render it before requesting another page. Release the observer, timeout and input listeners on completion or departure.

## v18.45.102 - Find earlier messages across folded work

- A single request to load earlier messages follows the visible conversation past runs of hidden tool events. Preserve event order, page anchors and the initial history budget. Stop the page chain on a session change, reader cancellation, error or stalled cursor.
- Keep the last visible input height when a conversation goes off screen. Avoid temporarily repositioning the composer on return and respect scrolling between frames. Reuse the source of the same question response while grouping steps.
- Preserve a failed ZCode request when the same input returns. Do not retry a structured terminal rejection or use partial text from a failed result as evidence of delivery.
- Allow only the original issuer to check an interrupted rework request whose assignment and returned delivery history match. Keep previous submissions and require fresh evidence for acceptance.

## v18.45.101 - Lighter task board, cleaner background replies and compact work steps

- Suppress malformed background acknowledgments in work notes. Check them before routing a response to a colleague, replaying a saved response or using a message as delivery evidence. A withheld acknowledgment cannot certify completion.
- Remove leftover line spacing below a collapsed block of work steps. Expanding the block still reveals the individual rows. Restart the board refresh clock after a change or a return to the window so a periodic poll does not immediately repeat the same read.

- A Bot can request `get` with `scope: "work"` for a compact view of its own active assignment. The timeline keeps the original order and text of updates. Omit the scope to read the full history. Review, control and recovery paths keep the full record.
- Shorten repeated guidance only while the same turn still contains the exact, successful read of an unchanged card. Restore full instructions after a context change. Keep the task ID, completion rules and evidence requirements visible.
- When the board is waiting for the current reply as evidence, remind the Bot to finish that reply without submitting a second time. Keep the existing evidence, issuer and dependency checks.

## v18.45.100 - Keep queued messages and handoffs in their original conversations

- Recheck ownership when restoring the queue and just before admission. Background work follows its task across session changes. Reports return to the conversation that requested them. An ambiguous destination leaves the original queued item available for review.
- Check saved inbox entries before waking a Bot during startup. A copy in the wrong conversation cannot trigger a recovery wake.
- Keep held drafts and child results from paused, blocked or cancelled assignments out of automatic replies. Recheck pending controls and wait for a cold board to load before deciding whether to send a new answer.
- Persist cancellation notices with the parent result, check the original receipt before recovery, and keep the parent draft local until a fresh answer arrives. Reconcile all registered goals from one dispatch before treating the entire request as cancelled.

## v18.45.99 - Verify the original session before retrying

- ZCode and MiniMax recheck the native session, current turn and active tools when a transport retry wakes up. If another session owns the connection or new activity makes a repeat unsafe, the retry stops.
- Cursor applies the same ownership check to transport errors returned by the request and errors delivered inside the response stream. A finished cancellation also triggers a fresh check before another ACP message can be written.
- Antigravity checks the original Bot, conversation and worker before network retries, reply recovery or cancellation. Only the current recovery can adopt a replacement session returned by its own reload.
- The checks preserve retries in a stable session and keep a partial reply separate from the original request. Provider outages and unconfirmed actions still require verification.

## v18.45.98 - Keep task recovery tied to the verified delivery

- In a private chat, a short request to continue can still identify an interrupted peer assignment after a coordinator referred a dependency. The reply explains the pending check and preserves the hold.
- A delayed recovery message can arrive after the original Bot resumed a returned assignment in a later turn. The board now checks both tool receipts, the matching delivery and the original request before reporting its status. The assigning Bot keeps the review decision.
- Resuming a task shows the submission rule. A peer assignment submitted with `complete:true` explains how to submit it for review and leaves the delivery unchanged.
- The original owner can correct an incomplete dependency hold after checking its scope. The board keeps the original condition and requires a separate release check.
- Routine cleanup preserves the minimal request identity needed to verify historical board links and distinguish conflicting receipts. This prevents cleanup alone from merging or splitting those records on restart. It cannot reconstruct previously deleted receipts.

## v18.45.97 - Separate conversation replay from new answers and keep review feedback

- Antigravity accepts reply content only within the current native prompt request. Restoring a session, rebinding its tool catalogue and recovering an evicted session preserve configuration updates without queuing old answers, thoughts or tool calls. Late output after an explicit refusal still prevents an automatic retry.
- ACP session reopen now isolates history for that session and leaves concurrent conversations active.
- For existing Antigravity records, the conversation view checks the original block sequence, timing and repeated activity. It folds only the matching prefix. The original chat can show its text on demand. This leaves stored messages, timestamps and later tool calls intact.

- The task board now accepts up to 6,000 UTF-16 units in a rework request, matching the submission summary. Progress updates and step outcomes retain their 2,048-unit limit.
- Reviewers can paste a longer draft into the board. The form keeps it, displays the length when it exceeds the limit and waits for an edit. Bot tools use the same limit for rework, including compact tool descriptions.
- The original reviewer, delivery ID and permission checks still apply. Returning a delivery records the reason on the original card.

## v18.45.96 - Resume a review after a foreground message

- If a new user message interrupts a read-only review in a private chat, the user gets the next turn. The board can then offer the same submission to the original reviewer when that seat is free. It checks the current version before the review starts and before a decision is recorded.
- On startup the host checks the receipts for interrupted reviews from an earlier process. It reads each relevant session once, releases the snapshot, and retries an unavailable read when that seat next receives a message. A normal shutdown also requires the corresponding saved turn.
- An explicit stop, a pause, an uncertain tool result, a changed submission or a different conversation prevents automatic recovery of that review. The host neither approves the delivery nor issues the original work again.

## v18.45.95 - Restore drafts without waiting for chat history

- The Enhanced desktop composer restores the local draft and releases the editor before checking for a delayed receipt. An explicit retry keeps the original request ID. Opening the conversation never submits that request.
- The authenticated Bot channel checks only the requested conversation. It compares matching messages with stored journal entries and returns their positions without sending the transcript to the composer.
- A late receipt can clear the original draft only while the conversation, text, files, reply audience and retry attempt are unchanged. A newer local draft takes precedence.

## v18.45.94 - Keep an assignment moving through successive restarts

- A private assignment can resume after a second or later normal shutdown. The host checks the original work, issuer, incoming message, receipt and interrupted turns before queuing one continuation. The same checks run again before work starts.
- The card keeps previous recovery receipts and completed steps. An earlier read of the same assignment no longer hides a different pending continuation. An expired inbox delivery window does not cancel work already received.
- In the working Bot's private chat, a short request to continue can pick up the interrupted assignment after a normal shutdown. An explicit stop, unresolved tool outcome or conflicting task record still needs review.

## v18.45.93 - Resume interrupted revisions and preserve accepted work

- A short continuation request in a private conversation can pick up a revision requested by another Bot. The original issuer, card, submitted versions and review history stay together.
- Reconcile the original return request with the owner's submission receipt and the issuer's acceptance before retiring an interrupted input at startup. An unrelated job or an unconfirmed session write keeps its recovery record.
- If a verified request arrives after submission, the board reports that review is pending. Once the issuer has accepted the revision, an old recovery message can finish silently without running another model step or sending an erroneous failure.

## v18.45.92 - Resume through failed retries and distinguish sign-in failures

- Follow the original interruption when an automatic retry failed before performing work. A model switch and a prior resume prompt can no longer hide an interrupted conversation. Preserve later actions, explicit stops and separate instructions.
- Accept 继续工作 and 继续执行 as standalone continuation requests. A new objective in the same message still goes through normal intake.
- Once MiniMax Code reports a terminal sign-in failure, surface the existing sign-in action for that Bot. Notify a waiting sender once and keep unrelated Bots available. Transient connection failures still use the existing retry policy.

## v18.45.91 - Keep replies, work and evidence together

- Recognize short requests to resume the previous interruption even with a polite prefix or extra punctuation. A separate request to add requirements explains what is missing if the host cannot identify the task.
- Preserve the task, the original issuer and the exact reply when a peer presents its submitted summary in a clearly labeled block. Recheck the conversation and cancellation state at the final write.
- Keep verified one-way updates from adding unnecessary dependencies. A decision or a new deliverable still goes through intake.
- Recognize native tool requests accidentally emitted as reply text. Keep the original event in the conversation and withhold unexecuted parameters from peer replies and evidence during both live delivery and recovery. A retry asks the Bot to check its earlier work first.

## v18.45.90 - Resume interrupted work and keep reviews moving

- A short request to continue now uses the current conversation and its previous turn. Unrelated open tasks and model notices no longer hide the interrupted task. A verified retry can pass through earlier attempts that stopped before any action.
- Show the owner's progress separately from subtask activity, submissions, acceptances and setbacks. The inactivity clock advances when a required result is accepted. Opening, planning or returning a subtask leaves that clock unchanged.
- Send an unreported peer order back to its issuer for review. Preserve a scheduled recheck when the issuer is also the department lead. The review does not authorize a replay.
- Respect dated Codex usage resets and confirm a saved retry before clearing a pending recovery. Check the current session and account again before delivery.
- Show model discovery and command results separately for custom ACP connections. Preserve the Windows launch error, keep the details collapsed and wrap the settings controls on narrow screens.

## v18.45.89 - Preserve final replies and stop work cleanly

- Read the final response before settling an exited native process. Keep a verified turn result when the process closes. A process that exits without a result still reports a failure.
- Let the ACP engine handle cancellation acknowledgements once. Keep a late response from the stopped turn separate from the next input.
- Share one local tool listener across concurrent opens. Release unused listeners on startup and unload failures. Preserve the saved session and protect pending approvals.
- A standalone stop notice now receives a platform acknowledgement. An authorized new assignment still starts separately. After a resumed assignment fails, the original issuer can verify the interruption without replaying the work.

## v18.45.88 - Keep eligible work moving after a restart

- Keep an in-progress review valid when the worker records its final receipt for the same submission. Continue to reject changes to evidence, instructions or ownership. Tell reviewers to inspect only the assigned card.
- Resume an authorized assignment when the only queued item is retained startup context and the engine confirms there is no runnable input. Keep the original instructions in place and recheck the inbox after the journal write.
- Restore the standalone desktop development build. Include settings icons, permission confirmation, keyboard focus return, link handling and image preview. The Windows distribution continues to use the pinned runtime.
- Leave an interrupted turn in recovery when there is no evidence that its input was received. A retained startup note alone no longer wakes the Bot.
- Preserve new user messages if they arrive as a review is being scheduled. Keep existing checks for pauses, access and handoff rights.

## v18.45.87 - Continue authorized tasks and verify handoffs

- Let an idle Bot take the highest scoring eligible task at a safe boundary. Record one claim per Bot and recheck it when the Bot starts. Keep human input separate during a handoff.
- Keep blocked steps separate from independent work. Require a release condition and a time to check again. Send unresolved issues only to the issuer or a configured coordinator within scope.
- Route a verified submission to the original issuer even after a private conversation changes parts. Recheck authority before recording a decision. Keep incomplete histories for review.
- Carry the urgent message count across restarts. Preserve ordinary queued work when a new burst arrives.
- Retry the connection that the user selected. Keep other connections and their retry delays unchanged.

## v18.45.86 - Keep pending assignments linked through cleanup and recovery

- Preserve pending requests while they are in a queue, awaiting a child result or recovering from an interrupted run. Load task references before retiring waits during startup.
- Verify the parent and recipient of a formal assignment before recording the send. A rejected assignment cannot be replayed into a closed task on restart.
- Recheck the recipient before sending an interrupted work alert. Restore a missing delivery mark from the original session without duplicating the alert.
- Keep progress text visible when tools run after it. Chat and folded steps reserve the reply label for the final response.

## v18.45.85 - Keep retry replies with the original request

- Match the exact retry, receiving session and sender before forwarding a recovered answer. Keep unrelated replies and decisions out of the original assignment. Retain the connection to the original task when the desktop restarts during a retry.
- Check the current local Codex login when a retired connection reports a late sign-in error. Keep the original thread and model selection.
- Support `mine`, `active` and `blocked` in the current conversation's task list with the existing visibility rules.

## v18.45.84 - Renew Codex connections after sign-in changes

- Reopen an idle Codex connection when its own login file changes. Resume the same thread and keep the chosen model. Let other seats finish their current work.
- Distinguish a sign-in failure from a model the account cannot use. A fresh local sign-in check can clear a matching sign-in block. It leaves quota and model restrictions in place and sends no messages.
- Keep the current native session attached during an in-flight model switch. Confirm child process exit on Windows and handle compaction reports that arrive without a turn start.
- Start Windows agent executables from full paths that contain spaces. Keep arguments separate and reject embedded options. A Codex startup cancelled during proxy discovery leaves no worker behind.
- Let a Bot list active, blocked and closed cards in the current scope with `task_board list(scope="all")`. Listing grants no new access or review authority.

## v18.45.83 - Keep priority changes at safe step boundaries

- Record a Bot's importance and urgency with a plan, progress update, step, block or submission. Commit both changes together after validation.
- Wait for the focused step and outstanding tool results. An unrelated card update or a repeated step cannot trigger an early switch.
- Check newly eligible work at the next saved step and retain user overrides when a Bot revises its estimate.

## v18.45.82 - Explicit completion for user assignments

- Added quantified task ordering to the board and the receiving Bot’s tools. Recalculation uses existing reads and saved step boundaries. Users may adjust either score or restore the Bot rating.
- A rename that conflicts with a reserved name can fail immediately while a Bot or group is being created. Copies of the same Bot can prepare their sessions together. Folder and privacy changes still wait for the preceding copies.
- The Windows installer now includes the current theme sheets for page cards and the start window.
- An owner may explicitly complete a verified delivery on a task assigned by the user. The board records the owner, submission ID and time separately from issuer acceptance. Rework keeps the previous versions and returns the same card to the owner once dispatch is confirmed.
- Ordinary peer reviews waiting at least a day can be expanded in the review column. Required dependencies, urgent work, deadlines and user decisions remain visible. Older decisions can be listed without waking a Bot.
- Native adapters distinguish a busy refusal from uncertain transport, repeated usage counters from progress, and a verified empty native turn from a missing reply. The desktop start page and card retain the selected theme colors.

## v18.45.81 - Resume verified private assignments after a yielded turn

- Follow the original assignment across a matched chain of session continuations when shutdown interrupts the later turn.
- Reject duplicate inputs and changes of sender, session, scope or assignment. Preserve completed work and user controls.
- On the next ordinary check, mark a previously refused continuation as interrupted only with matching session evidence. Preserve steps and do not dispatch new work.

## v18.45.79 - Browser form confirmation

- Check image submit labels and standalone scripted submit controls for payment, publishing and deletion.
- Reject typed delete submissions and require the same reviewed second click as keyboard activation.
- Exercise the controls with synthetic forms, including a positive check for the reviewed delete action.

## v18.45.78 · Interactive browsing, group conversations, approvals and Windows reliability

- Report the active browser tool mode from the host. Separate read-only access from interactive tools and shared control. Keep labelled publish, delete and payment actions behind their checks even when the form omits its method or handles submission with a script.

- Integrate the twelve contributions from xinyao8282 (#11–#20, #22, #24). Preserve cross-part group history, resolve group work in unified sessions and report failed todo writes accurately. Restore the previous state on a failed save.
- Show the reason and truncation state of approval requests. Retain the matching receipt across a new input, keep checks in place for shared skills and surface a missing description before activation.
- Clarify browser selection and ACP command failures. Isolate failed Windows pipe writes, include the new log module in packaged builds and support explicit years in the offline Crashpad log correlator. Temporal proximity alone cannot diagnose a crash.
- Verify the pinned connection bundle when building a published source snapshot without the connection sources.

## v18.45.77 · Preserve an input refused during cancellation and reduce task board interruptions

- Retry an explicit Antigravity cancellation refusal within the same active conversation only before progress. Show an unreceived message when the wait expires.
- Separate one-way notifications from outstanding handoffs. Keep ordinary progress reports off the board and allow direct submission for a single written result.
- Check an authorized isolated assignment separately and limit the review view. Keep the original messaging restrictions.
- Verify formatted conclusions and suppress proven duplicate requests for accepted work. Limit reminders of earlier reviews per issuer.

## v18.45.76 · Distinguish archive counts from requests to archive files

- Recognize numeric archive changes in Bot progress reports, including inline code and bold formatting.
- Preserve direct instructions, signoff requests and explicit assignments in private chats and rooms. Keep prior deliveries and decisions unchanged.

## v18.45.75 · Track requests for a decision on a named item

- Register direct requests to review a named SIGN item, even when the identifier appears in inline code. Use the same rule in private messages and addressed group messages.
- Keep acknowledgement requests, examples and withdrawn requests out of the signoff path. A card records the review work. It grants no authority and leaves approval with the original issuer.
- Cover dispatch, registration, replay, room scope and missing reports across the supported connectors. Existing records remain unchanged.

## v18.45.74 · Distinguish Bot notices from assignments

- Check the sender when a group message mentions a Bot. Keep the same sender during group dispatch and delivery.
- Recognize reported configuration findings, past queue states, measured rates, token counts and recommendations for a third party in a titled Bot notice. Preserve direct requests, explicit assignments and follow-up work.
- Keep existing tasks, reviews and evidence intact.
- Tests cover [intent and follow-ups](ds-bot/test/board-intake.test.js) and [private and group delivery](ds-bot/test/board-runtime.test.js).

## v18.45.73 · Check conclusions in message evidence

- The board checks message-only deliveries for stand-alone receipts. Explicit tests can request the exact reply. Short verdicts and numerical answers remain valid.
- A direct message reference now follows the same final-answer checks as a pending reply. The board excludes interrupted responses and messages with tool calls.
- The detail view flags older receipt-only summaries for the reviewer. No extra model requests or background messages are needed.
- [Tests](ds-bot/test/board-runtime.test.js) cover direct and group replies, retained drafts, issuer review, and the shared intake routes.

## v18.45.72 · Keep supplemental evidence with the original assignment

- A private follow-up can name the original task and explicitly ask to combine evidence. The board checks the two participants, chat, original request and task before recording the supplement. Existing dependencies and review authority stay in place.
- When an older pair of deliveries can be verified, both records remain accessible. Each needs its own review. Only after both approvals can the board fold the supplement into the original in the default view.
- A time snapshot or skill catalog can arrive between a request and its reply. The board keeps track of the actual recipient and checks any queued recovery against the saved delivery.
- [Regression tests](ds-bot/test/board-runtime.test.js) cover ambiguous references, separate assignments, missing evidence, competing replies and interrupted work.

## v18.45.71 · Check unfinished steps before handing in work

- A Bot that plans, completes a step or resumes work can check the saved step numbers in the same tool response. Required subtasks have a separate count. Each still needs its issuer's decision.
- A private view of a group task respects the same block on checklist updates as the group view.
- For an interrupted private assignment, task details can show that a matching recovery request was waiting in the Bot's inbox. The task stays blocked until work resumes.
- Tests cover [checklist receipts](ds-bot/test/board-runtime.test.js), [inbox matching](ds-bot/test/board-api.test.js) and [the two card layouts](ds-bot/test/board-ui.test.js).

## v18.45.70 · Pick up interrupted work earlier after a restart

- Keep human requests, main Bots and current chats in their existing priority order. Within each priority level, check interrupted work and queued messages before sessions with only older records.
- Recheck the queue after each worker yields. A malformed entry can no longer stop recovery of the remaining sessions.
- Use the same session history for matching the sender and checking the outcome of an exchange. A different exchange or a later recovery attempt still reads its own history.
- [Startup tests](ds-bot/test/resume-startup.test.js) cover ordering, retained records, delivery deduplication, malformed entries and repeated history reads.

## v18.45.69 · Preserve unread requests until their replacements enter the queue

- Keep unread orders available if preparing or enqueuing the replacement fails. Preserve requests that arrive during preparation. If the recipient reads an earlier message while the host is combining replies, prepare the new content separately.
- Tell the issuer whether a rework order went out and whether the board saved its receipt. Warn about an unconfirmed receipt on the original card.
- Show a stopped or cancelled requirement in the parent details and in the issuing Bot’s task list, subject to the existing visibility rules. Keep the decision to waive a dependency with its issuer.
- Link verified queue reminders to the original request. Keep a redundant historical reminder searchable after acceptance and exclude it from missing progress reports. Preserve both source records.

## v18.45.68 · Identify numbered assignments and handle long messages efficiently

- Recognize direct requests embedded in lists and explicit handoffs with numbered deliverables. Preserve one card per goal.
- Keep historical examples, withdrawn orders and progress receipts out of the assignment flow. A message heading never sets the assignee.
- Process long runs of spaces or blank lines without repeated scans during approval, task splitting and group mention checks.

## v18.45.67 · Reconcile corrected submissions and manual progress after a restart

- Verify a corrected submission even if the same Bot received an earlier tool rejection. Check both calls and their results in order. Preserve the original acceptance decision.
- Clear the recovery hint for a card version that its owner resumed in a later turn of the same session.
- Reuse the original card for a timestamped private continuation with a matching request key, work label and batch range. Keep independent assignments separate.

## v18.45.66 · Keep private continuations on the original task

- Verify the original request key, work label and private conversation before continuing a task. Keep the original registration, checklist, evidence and approval rights. A delayed continuation cannot reopen a submitted task.
- Check saved additions when delivery resumes. Preserve other assignments arriving in the same batch.
- Count older verified pairs once in the user view. Keep each record searchable by ID and link both histories from task details.
- Flag an unconfirmed manual resume after an owner-reported blocker for review when its recorded closeout still matches.

## v18.45.65 · Track interruptions after a manual resume

- Let an issuer handling a verified private delivery check for missed user assignments in the current conversation. Keep the reminder private. Backfill requires confirmation that the original task remains open.
- Link a successful manual resume to the current turn in the original session. If that turn fails, mark the affected card blocked and keep the original registration and completed steps.
- Preserve independent background work and newer updates. A late failure cannot overwrite them.
- Show an older manual recovery after a host interruption under Awaiting confirmation when no subsequent action is recorded. The check leaves stored cards untouched.

## v18.45.64 · Identify waived notices and guide task reports

- Deliver independent Bot assignments in their own turn to avoid a second admission when the preceding turn finishes. Confirm priority without promising that another task has been interrupted.
- Show a notice that both parties have explicitly exempted from submission in the confirmation column. Keep the original record and approval rights. An optional dependency alone leaves the existing task state unchanged.
- Include outcome and summary limits in the normal intake and follow-up instructions, even on clients that compress tool descriptions.
- Validate the summary before opening evidence files or reading session history. Keep the storage check and reject overlong input without dropping text.

## v18.45.63 · Keep task results with the original request

- Bind a pending conclusion to the intended reply. Recheck the assignment before saving it and before linking the final message.
- Verify the exact opening summary and both receipts before recovering the original request from an older reply that contains two separated results.
- Recognize a lead assignment with a dated deliverable. Show explicitly labeled Beijing deadlines on new and existing cards while preserving manual changes and cleared dates.

## v18.45.62 · Verify submissions made before shutdown

- Match a successful submit call and its structured result to the original card, turn and delivery before returning a status receipt. Preserve the registration guard on missing or inconsistent evidence.
- Show saved work awaiting startup checks in the confirmation column. Reuse existing recovery records without waking a Bot or scanning conversation history from the user interface.
- Separate recovery warnings from registration failures. Translate both in the task board and retire a verified recovery warning for that card only.

## v18.45.61 · Track direct assignments and verify follow-up work

- A private restart request that was interrupted and then completed by its owner in a later turn can report the existing delivery status without launching the model again. Mixed, unverified and cross-session inputs cannot return this receipt.
- Recognize short user instructions to wrap up a deliverable or start delegated work. On a fresh private assignment, the receiving Bot can confirm an earlier missed handoff from its own context. No automatic replay or historical card edits.

- Recheck an inferred parent inside the serialized task reservation. A new request sent after submission or acceptance can be delivered independently without changing that submission. Keep explicit parent, ownership and stop checks.
- Normalize local evidence paths, keep the workspace and permission checks on every file, and flag unrelated health endpoints used as the sole proof. Reconcile an exact conclusion on the next normal turn only if the corresponding input, call and successful receipt match.
- Show older tasks missing both a check-in and a closeout under Awaiting confirmation. Keep their original state until the owner reports on the task. The view does not write task history or generate a wake-up.

## v18.45.60 · Distinguish task stages and protect drafts

- Separate registration, missing reports and pending controls from active work. Keep progress counts on compact cards. Report the current task state to the owner when a submission or progress update can no longer proceed.
- Surface older unresolved deliveries to their original issuing Bot during normal private assignment intake. Check the active session, visibility and exact delivery. Preserve manual acceptance and task history.
- Stop outstanding group offers only for an explicitly stopped round. Drain group work on shutdown and avoid delivering a late assignment after a stop.
- Move held attachments into the add menu. Compare small files before grouping previews, keep every original and allow only an explicit selection to join the current draft.

## v18.45.59 · Reconcile tasks after a shutdown

- Verify the interrupted turn against its original session and input before changing a stale task status. Keep existing steps and progress timestamps. Resume at most once for the same proven continuation.
- Recognize short repair requests with a concrete fault description. Ask for clarification when the object is missing. Preserve questions, quotations and status updates.
- Explain when a blocker prevents reporting progress. List unfinished step indices when a submission is incomplete.
- Check multi-restart delivery, stale history and late events. Update the release links in both readmes and the documentation index.

## v18.45.58 · Keep attachments in the intended chat

- Check the selected conversation and the visible composer before accepting files. Reject mismatched attachment owners before preparing a message.
- Keep ordinary unscoped draft files for individual review across restarts. A pending send retains its original identity and audience.
- Recognize informational updates, completed reports and consultation after a status message. Use the actual instruction for a multiline task title. Give the owner a precise recovery step for a blocked submission.
- Exercise the document drop handler with retained composers and check attachment scope, status, evidence and task intake.

## v18.45.57 · Keep queued work visible across restarts

- Release a pending tray wait when the user sends input or answers a question before shutdown is sealed. Resume deferred drivers once. The desktop checks the request and live Host before clearing the wait.
- Retry short Windows sharing conflicts on the board snapshot or delta for about one second. Recheck ownership before each replacement and publish the saved revision only once.

- Preserve a queued request's original delivery expiry when the recipient first registers it after an upgrade. The task due date remains independent.
- Keep a shared-session group batch open while the assigned Bot is still waiting to read its group call. Check the room, the recipient and the current round before suppressing a duplicate report.
- Distinguish an interrupted request's original receipt from its later continuation. Count an older queued continuation from the inbox only when the sender, session and saved recovery record agree. This check never dispatches work.
- When a private peer reply arrives after submission, link the original issuer to the matching card. Verify the current session, reply and submission before showing the link. Acceptance still requires the exact delivery ID.
- Rotate the six follow-up slots across normal turns so old pending reports cannot hide the rest of the queue.
- Bind a final message to an explicit submission when only the first line has been set in bold. At the next normal wake, a verified match from a prior private turn can return to review. The original issuer still decides whether to accept it.
- Cover the group and restart paths with tests for receipt, withdrawal, handoff, review, preserved progress and delivery to the original issuer.

## v18.45.56 · Track every assignment, recover work and review deliveries

- Route intake reads, registration and end-of-turn checks through each Bot's own board tool. Flag missing progress or delivery on the same card. Include a scoped follow-up at the next normal turn without scheduling a model call.
- Add a Report needed filter, progress notes, and timestamps for the latest intake and completion check. Recheck room membership before each follow-up.

- Send scoped changes for recent board versions. Bound the refresh queue, drop late results and stop hidden tabs from polling. Page long card histories and open-task lists.
- Show the inbox expiry of new peer requests separately from task due dates. Batch same-seat removals by reason, preserve registered work and retire obsolete session guards and pending conclusion references.
- Drain board writes before releasing the state lock. Include board changes in both idle exit checks.
- Keep peer work open and suppress the terminal stop reply when the host disposes a running turn for recovery.
- Retain held upstream requests and defer additional private inputs by their original exchange IDs. User stops keep their existing notification behavior.
- Reconnect a verified restart to the original card and its checklist. Recover the outstanding parent work after an interrupted child reply and retain conflicting work or sender records for review.
- Show the current delivery ID to the issuing Bot. Distinguish a missing ID, a changed submission and a permission error without accepting unreviewed deliveries.
- Add two-boot and event tests. Use current work timestamps, real recipient events and a valid user-owned root in the handoff fixtures so orphan cleanup and missing-history protections stay active.

## v18.45.55 · Task board and long-running sessions

### Added

- The Task board shows assignments across Bots and groups. A Bot registers a recognized assignment before starting it. Cards include checklists, linked dependencies, verifiable deliveries and a review history. The original issuer can accept a result or return it with a reason.
- Dispatch, reminder, pause and cancellation have separate controls. Unconfirmed pauses and cancellations remain visible until the executing Bot can safely stop that card. Badges and filters are passive.

### Changed

- Long chats reuse stable conversation panels, defer inactive controls and release idle data. The host shares repeated history reads, bounds long-lived caches and sends only changed roster rows to compatible clients.

### Fixed

- Group background results reach the originating group after rechecking the task owner, membership and isolation settings.
- Context summaries request a reasoning level supported by the current route. If a provider rejects the optional setting, the summary can retry once without it.
- A pending return keeps its own delivery identity across later reminders. A failed receipt write after a successful send is reported without prompting another send.
- Unread peer requests that passed their deadline are retired before a restart can wake the recipient. Work that has started keeps its original recovery path.
- Follow-up requirements attach to the intended assignment across queued batches and restarts. A cancelled assignment cannot redirect those requirements to another card.
- The embedded browser yields to chat menus. Settled reasoning can be quoted, and ordinary message updates skip idle overlay measurements.
- Long handoff results stay available through a skipped shutdown save or a deferred Windows write. Cleanup checks both the committed snapshot and current references.
- Test hosts skip native Antigravity account discovery. A local test server can select the same isolation with `DS_BOT_NO_SYSTEM_ACCOUNTS=1`.

The [design note](docs/plans/bot-task-board.md) describes the registration gate, conversation scopes and evidence checks.

## v18.45.54 · Native session continuity

MiniMax now takes project startup checks from the current native hook. A replayed reminder alone does not request another read. When verification is pending, the required checks still apply.

MiniMax and ZCode can resume an idle native session below its reported or configured capacity, even after three compactions or 240,000 tokens. Opening a fresh native session clears the previous usage measurement. The cumulative compaction count stays available for diagnostics.

The installer includes the host adapter changes. Project-specific hooks and private rules remain local to each installation.

## v18.45.53 · Manual-only Antigravity account slots

- **Settings decide the account; per-slot browser sign-in** (`ds-bot/src/host/local-agents/agy-accounts.js`, `index.js`, `channel.js`, `src/client/local-agents-page.js`, locales): independent of Antigravity Desktop, with quota failover kept.
- [Manual-only account tests](ds-bot/test/v18-45-53-agy-manual-only-accounts.test.js) · [Slot sign-in UI test](ds-bot/test/v18-45-53-agy-slot-sign-in-ui.test.mjs)

## v18.45.52 · Capability-lookup sign-in failover

- **Route lookup-time `LOCAL_AGENT_SIGNIN` into AGY failover** (`ds-bot/src/host/local-agents/adapter.js`, `agy-accounts.js`): unrefreshable slots are retired and the authenticated slot restored with auto-resume instead of an endless sign-in failure loop.
- [Capability-lookup sign-in failover tests](ds-bot/test/v18-45-52-agy-signin-lookup-failover.test.js)

## v18.45.51 · Guard AGY 429 failover against expired unified-origin slots

- **Skip expired unified-origin alternate slots & restore authenticated slot on isolated `LOCAL_AGENT_SIGNIN`** (`ds-bot/src/host/local-agents/agy-accounts.js`): prevents 429 auto-failover from stranding `preferredSlot` on a legacy-unrefreshable desktop token.
- [AGY failover expired-unified guard tests](ds-bot/test/v18-45-51-agy-failover-expired-unified-guard.test.js)

## v18.45.50 · Stream reader-dead & empty-response auto-continuation

- **Expand recoverable upstream stream failures** (`ds-bot/src/host/turns.js`): `ERR_INVALID_STATE` with transient stream/reader-dead messages, `LOCAL_AGENT_EMPTY_RESPONSE`, `ERR_STREAM_PREMATURE_CLOSE`, and Undici stream timeouts now enter exponential-backoff auto-continuation instead of stranding the seat.
- [Upstream stream reader-dead retry tests](ds-bot/test/v18-45-50-upstream-stream-reader-dead-retry.test.js)

## v18.45.49 · Seamless Antigravity desktop account switching

- **Desktop switch recognition, CLI-token protection & `LOCAL_AGENT_SIGNIN` propagation** (`ds-bot/src/host/local-agents/agy-accounts.js`, `index.js`, `adapter.js`): desktop unified account switches are followed without stalling behind long-running seats or reverting to expired tokens, independent CLI slot tokens are protected from unified-token overwrite, and `-32000` discovery failures surface as `LOCAL_AGENT_SIGNIN` after a one-shot account sync.
- [Antigravity desktop switch & signin propagation tests](ds-bot/test/v18-45-49-agy-desktop-switch-and-signin-propagation.test.js)

## v18.45.48 · Per-account Antigravity unified-login isolation

- **`shouldIsolateUnifiedLogin()`** (`ds-bot/src/host/local-agents/agy-accounts.js`, `index.js`): agy runs on the desktop unified login when it holds the same account as the active slot, and stays isolated (`AGY_UNIFIED_LOGIN=0`) otherwise.
- [Per-account unified-login isolation tests](ds-bot/test/v18-45-48-agy-unified-isolation-per-account.test.js)

## v18.45.47 · Fresh-worker Antigravity catalogue refresh

- **`listModels({ fresh: true })`** (`ds-bot/src/host/local-agents/antigravity.js`, `adapter.js`): the stale-catalogue re-probe bypasses the cache and active workers so a worker switched into an old conversation's project cannot block a saved thinking level.
- [Fresh catalogue probe tests](ds-bot/test/v18-45-47-agy-fresh-catalogue-probe.test.js)

## v18.45.46 · Antigravity same-account re-login recovery

- **Fresh conversation on a refused resume** (`ds-bot/src/host/local-agents/adapter.js`): `403 PERMISSION_DENIED` / `Select an available model` on a resumed Antigravity conversation retires it once and replays the turn on a fresh conversation before any side effect; stale catalogues are re-probed once instead of failing every turn.
- [Antigravity re-login recovery tests](ds-bot/test/v18-45-46-agy-relogin-stale-conversation.test.js)

## v18.45.45 · Stopped tasks leave no ghost running turns

- **Drop the inflight note on a stopped task's final turn/end** (`ds-bot/src/host/resume.js`): background tasks that already left `chatOwners` still clear their running-turn note, so `inflight.json` cannot keep ghost turns that look like stalls or get offered to restart recovery.
- [Stopped-task inflight cleanup tests](ds-bot/test/v18-45-45-stopped-task-inflight-cleanup.test.js)

## v18.45.44 · Built-in browser cannot crash the Host

- **playwright-core Host guard** (`optional-dsh-runtime-patches/patched-playwright-core/coreBundle.host-guard.patch.json`): duplicate child `frameAttached` is idempotent and CDP listener failures stay inside Playwright, so a `browser_open` on a page with racing iframes no longer kills the whole Host through the fail-loud `unhandledRejection` handler.
- [playwright-core Host guard tests](ds-bot/test/v18-45-44-playwright-host-guard.test.js)

## v18.45.43 · Per-model upstream recovery pool isolation

- **Isolate multi-model ACP gateway upstream recovery pools per model ID** (`ds-bot/src/host/turns.js`): include the normalized model ID in `upstreamPoolKeyOf()` and refresh pool keys dynamically in `unblockUpstreamPoolSiblings()` and the `15s` sweep so healthy completions on unrelated models behind the same gateway never prematurely wake failing models out of exponential backoff.
- [Per-model pool isolation & upstream auto-continue tests](ds-bot/test/v18-45-41-upstream-auto-continue-and-agy-restart-persist.test.js)

## v18.45.42 · Authoritative Antigravity preferred-slot self-healing against retiring-worker writebacks

- **Prevent retiring `agy.exe` OAuth token refreshes & restarts from flipping active account slots** (`ds-bot/src/host/local-agents/agy-accounts.js`, `adapter.js`): persist authoritative `preferredSlot` / `preferredAccountId` in `agy-accounts.dpapi.json`; when `gemini:antigravity` is overwritten by an inactive saved slot (e.g., a retiring worker refreshing its old OAuth token mid-turn or during shutdown), preserve the refreshed token inside the inactive slot and immediately restore `preferredSlot` in Windows Credential Manager without emitting a spurious `'external-login'` swap; keep `tryAgyFailover()` strictly scoped to `LOCAL_AGENT_QUOTA` and `LOCAL_AGENT_SIGNIN`.
- [Authoritative slot self-healing & upstream auto-continue tests](ds-bot/test/v18-45-41-upstream-auto-continue-and-agy-restart-persist.test.js)

## v18.45.41 · Upstream continuous auto-continuation engine & persistent Antigravity slot switching

- **Upstream continuous auto-continuation engine (Option 2)** (`ds-bot/src/host/turns.js`, `roster.js`, `channel.js`): classify transient upstream failures (`503`/HTTP `5xx`/`429`/network/timeout/stall/exit) with exponential backoff (`30s -> 60s -> 2m -> 5m -> 10m -> 15m` cap), single-flight canary probing per upstream `(provider, sub-channel)` pool, `800 ms` staggered sibling wakeup, side-effect-safe continuation prompts, and Option 2 `heldPeers` (hold parent failure notices for attempts 1–2, deliver the real answer on recovery, notify parent once on attempt 3 while continuing background probes).
- **Persistent Antigravity A/B slot switching & 403 account-tier failover** (`ds-bot/src/host/local-agents/{agy-accounts,adapter,index}.js`): persist opaque `followedLogin`, `manualOverrideDesktopId`, and unexpired `cooldowns` in `agy-accounts.dpapi.json` so manual switches survive both DS Bot restarts and Antigravity Desktop restarts; detect Antigravity 403 `PERMISSION_DENIED` (`LOCAL_AGENT_ACCOUNT_PERMISSION`) with 30-minute persisted cooldown failover and enable `auto-failover:*` sibling auto-resume.
- [Upstream auto-continue & AGY restart persistence tests](ds-bot/test/v18-45-41-upstream-auto-continue-and-agy-restart-persist.test.js)

## v18.45.40 · Full-stack 24-item adversarial audit hardening & multi-hop peer reply UI fix

- **Multi-hop peer reply display (`Replied to <Bot>`)** (`ds-bot/src/client/text.js`, `ds-bot/src/client/cells.js`, `ds-bot/client.js`): recognize upstream parent-handoff recipients (`extractPeerReplyRecipient()`) on `role === 'reply'` turns so delivered multi-hop answers render as `Replied to: <Bot>` rather than `Background note`.
- **24-item full-stack audit remediation** (`ds-bot/src/host/**`, `optional-dsh-runtime-patches/**`, `optional-electron-shell-patches/**`, `optional-bridges/**`, `scripts/**`): keep watchdog Worker alive, close remaining cycle/timeout/IndexedDB races, settle parent works on child TTL expiry (`expireWork`), enforce `DSBOT_ISOLATED_SEAT_IDS/NAMES` across `privacy.js`/MCP/groups/tasks, stream `.zstd` usage recovery asynchronously, fix turn-1 `tryAgyFailover` rollback & `steeredPreempt` block closure, harden ZCode ACP bridge, eliminate Windows `taskkill /T` & PID-reuse races, validate `host-unpacked` shell/plugin manifest freshness independently, protect `chat-index.sqlite` on `SQLITE_BUSY`, flush non-newline EOF JSON-RPC frames, and harden `diagnostics.js` + `scripts/scan.mjs`.
- [Stage 2 adversarial audit regression suite](ds-bot/test/v18-45-38-stage2-adversarial-audit-fixes.test.js) · [Multi-hop peer reply & unpacked guard tests](ds-bot/test/v18-45-40-multihop-peer-reply-and-unpacked-guard.test.js)

## v18.45.39 · Wake idle agents on in-place patrol coalesce & prioritize active bot startup recovery

- **Wake idle agents after in-place patrol alert merge** (`ds-bot/src/host/channel.js`): when a live incoming patrol reminder merges via `agent.inbox.replace()` into an already-queued `next-turn` item while the agent is idle, call `agent.wakeDriver()` immediately so the bottom queue bar never stays stalled; preserve non-waking behavior for fold-only (`incoming === null`) open sweeps.
- **Tier 1 own-chat recovery priority** (`ds-bot/src/host/resume.js`): sort active bot own-chat sessions ahead of archived segments and room sessions in Tier 1 startup recovery so pending queues are not delayed behind slow historical sessions.
- [Idle-wake patrol coalescing regression tests](ds-bot/test/v18-45-39-patrol-coalesce-wake-idle.test.js)

## v18.45.38 · Antigravity 1.6.4 unified-keyring failover isolation & mid-turn quota switch

- **Unified-keyring isolation for A/B slot switching** (`ds-bot/src/host/local-agents/antigravity.js`, `index.js`): allow `antigravityEnv()` to preserve an explicit `AGY_UNIFIED_LOGIN=0` passed by managed `AntigravityEngine` instances (blocking inherited `process.env` smuggling) and propagate `isolateUnifiedLogin` through `spawnWorker(cwd)` so `agy.exe 1.6.4+` always honors DS Bot's active `gemini:antigravity` slot without being hijacked by Desktop's `gemini:antigravity-unified` token or disturbing Desktop sessions.
- **Read-only unified credential bootstrap & empty-slot auto-enroll** (`ds-bot/src/host/local-agents/agy-accounts.js`): add read-only `read_unified` support in the Windows CredMan worker and `stripUnifiedCredFields()` to bootstrap an empty `gemini:antigravity` entry and auto-enroll newly signed-in unified accounts into an empty slot without modifying `gemini:antigravity-unified`.
- **Proactive failover on mid-turn quota exhaustion** (`ds-bot/src/host/local-agents/adapter.js`): extend `tryAgyFailover(..., { allowReplay })` to trigger slot failover, record parsed cooldowns, and recycle exhausted workers even after mid-turn progress (`nativeProgress === true`), while strictly preventing duplicate replay of side-effectful turns.
- [Unified-keyring isolation & mid-turn failover regression tests](ds-bot/test/v18-45-38-agy-unified-isolation-and-midturn-failover.test.js)

## v18.45.37 · Bounded composer send timeout, cycle guards & Worker event-loop freeze watchdog

- **30s bounded composer send timeout** (`optional-dsh-runtime-patches/patched-conversation/client.js`): guard `sendNativeIntent()`'s `session.prompt()` with a 30s `AbortController` deadline so a wedged host or dropped RPC never freezes the composer permanently in `sending`, while keeping the original draft and `requestId` intact in IndexedDB for idempotent retry.
- **Host cycle guards & Worker event-loop watchdog** (`ds-bot/src/host/parts.js`, `optional-dsh-runtime-patches/patched-agent-loop/index.js`, `optional-electron-shell-patches/host.mjs`): add `seen`-set cycle guards to `partLines()` `rootOf()` and `effectiveOrigin()` `replacements` traversal, and start an unref'd Worker-thread heartbeat watchdog in `host.mjs` that appends `HOST_EVENT_LOOP_FROZEN` to `diagnostics.jsonl` and `stderr` whenever the main thread stalls for `>=30s`.
- [Anti-freeze, cycle-guard & send-timeout regression tests](ds-bot/test/v18-45-37-antifreeze-watchdog-and-send-timeout.test.js)

## v18.45.36 · Full Antigravity A/B slot display in local Settings & parsed quota-reset cooldown

- **Local desktop Settings full slot address display** (`ds-bot/src/host/channel.js`): allow `isLocalAccountSettings(request)` to accept DSH's `http://dsh.internal` local HTTP bridge requests after strictly validating `Host` and `Origin` against loopback (`127.0.0.1` / `[::1]` / `localhost`), while rejecting `liveshare.internal`, missing/non-loopback `Host`, and cross-origin callers so A/B account cards display complete email addresses without leaking them into shared state or logs.
- **Parsed quota reset cooldown** (`ds-bot/src/host/local-agents/{agy-accounts,index,adapter}.js`): forward `LOCAL_AGENT_QUOTA` message detail into `failoverFromAccount()` and parse `Resets in ...` intervals via `parseQuotaCooldownMs()` (clamped up to `6h`) so two exhausted slots stop ping-ponging every `60s` and killing active sibling Antigravity sessions.
- [Antigravity A/B slot Settings & quota-cooldown tests](ds-bot/test/v18-45-36-agy-slots-and-quota-cooldown.test.js)

## v18.45.32–v18.45.35 · Graceful-shutdown mid-step durability, steer/quota/busy self-healing & ACP max-context negotiation

- **Graceful-shutdown mid-step text durability & parallel local-agent teardown (`v18.45.35`)** (`optional-dsh-runtime-patches/patched-dsh-shutdown-drain/shutdown-drain.js`, `optional-dsh-runtime-patches/patched-agent-loop/index.js`, `ds-bot/src/host/local-agents/adapter.js`, `ds-bot/src/host/resume.js`): run a bounded post-`cancel` `settle` hook (`3.5s` normal / `1.2s` freeze, `disposeMs` `5s -> 9s`) so cancelled turns finish committing streamed `interruptedBlocks()` (`assistant/message` with `interrupted: true`) and `ctx.sessions.flush(session)` before `dispose()`; close all active lives and engines concurrently via `Promise.allSettled` in `adapter.js:dispose()`; and treat cleanly flushed `aborted(disposed)` turns symmetrically with `interrupted` across `resume.js` `peerRequest` and `work` recovery.
- **Steer preemption race, Antigravity 5h quota interception, terminal `ACP_SESSION_BUSY` recycling & host recovery hardening (`v18.45.34`)** (`ds-bot/src/host/local-agents/{adapter,antigravity-status,index}.js`, `ds-bot/src/host/{turns,memory,resume}.js`, `optional-bridges/zcode-native-bridge/acp-effort.mjs`): add `drain()` `finally` fallback `stopTurn`, `case 'error'` `steeredPreempt` queue resume, `liveFor()` `stopping` idle escape + stale turnId cleanup, `ACP_SESSION_BUSY` terminal live recycling (retaining disk `cliSessionId`), and `markShutdownYieldCheckpoint()` for shutdown-yielded continuations; detect `Individual quota reached` 5h quota banners on clean and post-tool Antigravity turns while guarding against quoted-text false positives via `transcript_full.jsonl` witness; remap room-scoped `memory.js` `botShot()` calls to the keeper Bot's chat session ID; deduplicate per-boot `SCHEDULE_RECOVERY_UNKNOWN` diagnostics and retry `logOf()` once on concurrent history cut changes; and normalize `500/502/503/504` / `no healthy upstream` to `ACP_UPSTREAM_TRANSPORT` in `acp-effort.mjs`.
- **Native ACP maximum context-window negotiation & per-worker ZCode model isolation (`v18.45.32–v18.45.33`)** (`ds-bot/src/host/local-agents/acp.js`, `ds-bot/src/host/parts.js`): negotiate the highest advertised numeric context-window option via `maximumAcpContext()` / `selectMaximumAcpContext()` with fail-closed confirmation, scope `DSBOT_ZCODE_SESSION_MODEL` per worker without mutating shared parent engine env, and preserve summary headroom at `ratio === 1` in `parts.js`.
- [Panoramic reliability & shutdown-durability regression tests](ds-bot/test/v18-45-35-panoramic-fixes-and-shutdown-durability.test.js)

## v18.45.31 · Eliminate native ACP `-32602` unloaded-session lockout & multi-step report promotion

- **Isolated bridge child-exit propagation** (`optional-bridges/zcode-native-bridge/acp-effort.mjs`): when an isolated `zcode` or `minimaxCode` native child exits and drops all owned sessions (`bySession.size === 0`), fail any in-flight prompt immediately with `ACP_UPSTREAM_TRANSPORT` and exit the bridge process instead of lingering 5 minutes as an empty shell returning JSON-RPC `-32602`; align default `BRIDGE_IDLE_EXIT_MS` to 8 minutes (after Host's 6-minute `HEAVY_ACP_IDLE_CLOSE_MS`).
- **Host zero-progress transparent `session/load` self-healing** (`ds-bot/src/host/local-agents/adapter.js`): classify unloaded native ACP session errors via `isUnloadedNativeAcpSessionError()`, evict the stale bridge via `closeLive(live, { idle: true })` (preserving persisted `cliSessionId`), roll back `handed` on zero progress, and trigger one bounded transparent `RESUME_RETRIED` `session/load` reload.
- **Multi-step user-report promotion (`v18.45.29–v18.45.30`)** (`ds-bot/src/shared/user-report-promotion.js`, `ds-bot/src/client/{text,cells}.js`, `ds-bot/src/host/turns.js`): promote substantive user-facing reports even when later colleague receipt steps overwrite `lastText` in the same turn.
- [ACP unloaded-session & bridge exit regression tests](ds-bot/test/v18-45-31-acp-unloaded-session-recovery.test.js)

## v18.45.28 · Auto-promote stranded user-facing scheduled reports out of background notes

- **Shared user-report classifier** (`ds-bot/src/shared/user-report-promotion.js`): identifies substantive user-facing scheduled digests/summaries and direct user-addressed reports while explicitly excluding silent patrol closeouts, 0-Token alert outbox wakes, initial drafts, internal audit verdicts, and colleague-addressed messages.
- **End-to-end client, history, and host parity** (`ds-bot/src/client/text.js`, `ds-bot/src/host/parts.js`, `ds-bot/src/host/turns.js`): promotes matching settled replies out of `后台小结` into foreground chat bubbles, surfaces them in sidebar previews (`previewOf`), unmarks `exchangeTurns` and updates `userAnswered` on turn completion, and avoids duplication when `report_to_user` was called.

## v18.45.27 · Fix `drain()` `const event` hotfix & full-host `esbuild` static verification gate

- **Streaming `drain()` hotfix** (`ds-bot/src/host/local-agents/adapter.js`): change `const event` to `let event` in `LocalAgentAdapter.drain()` so runaway-guard text filtering never throws `TypeError: Assignment to constant variable.` on local-agent text chunks.
- **Full-host static & streaming gate** (`ds-bot/test/v18-45-25-local-agent-ui-polish.test.js`): run `esbuild` static analysis across `plugin.js` (`packages: 'external'`) plus an end-to-end `LocalAgentAdapter.drain()` streaming + runaway-quarantine test.

## v18.45.26 · Native Antigravity runaway-session quarantine, 260K seamless bridge rotation & replay scrubbing

- **Direct envelope runaway truncation** (`ds-bot/src/shared/runaway-turn-guard.js`): extend streaming & static role-boundary detection to also catch direct `\n<USER_REQUEST>\n[Message|Private progress update|Group message|Scheduled task from/on ...` continuations without a preceding `user` line.
- **Poisoned native session quarantine & proactive 260K rotation** (`ds-bot/src/host/local-agents/adapter.js`): persist `runawayPoisonedCliSessionId` immediately when runaway truncation fires in `drain()`, force idle-boundary native `cliSessionId` rotation for poisoned sessions or native Antigravity sessions at `>= 260,000` tokens (`AGY_ROTATE_TOKENS`, override via `DSBOT_AGY_ROTATE_TOKENS`), clear stale `context` and `agySessionsByAccount` pointers on reset, and bridge cleanly in a single continuous chat without splitting or archiving.
- **Historical replay & digest scrubbing** (`ds-bot/src/host/local-agents/adapter.js`): apply `stripRunawayRoleBoundary()` to assistant messages in `renderReplayText` and `digestChunks` so previously persisted runaway tails replay cleanly without re-seeding fresh native sessions.
- [Runaway guard, 260K rotation & replay scrubbing tests](ds-bot/test/v18-45-25-local-agent-ui-polish.test.js)

## v18.45.25 · Local-agent icon & card polish, HMR locale self-healing, runaway role-boundary guard & Windows `shutdown-drain` overlay

- **Local-agent picker polish & custom ACP official icons** (`ds-bot/src/client/{agent-logos,agent-routes,agent-badge,agent-cards,local-agents-page,sources}.js`, `ds-bot/src/host/local-agents/engines.js`): embed official 64x64 `DSH` and `ZCode` icons, map custom ACP routes (`MiniMax Code`, `DSH`, `ZCode`) via `inferCustomCli` / `rememberCustomAgentClis` (fed from `indexRoster` and `local-agents`) across picker cards, Settings, Sidebar badges, and `HeaderPill` while preserving the generic `['AC', 'rose']` monogram for unknown custom routes; merge built-in `local-minimax-code` into the user's custom MiniMax Code route when configured; strip raw command/file paths from custom agent cards; and normalize `Gemini CLI` display name.
- **Runaway `<USER_REQUEST>` role-boundary truncation guard** (`ds-bot/src/shared/runaway-turn-guard.js`, `ds-bot/src/host/local-agents/adapter.js`, `ds-bot/src/client/text.js`): zero-buffering streaming suffix detector that truncates long-context post-`[PASS]` runaway `\nuser\n<USER_REQUEST>` hallucinations before persistence or UI rendering.
- **HMR locale fallback & step-fold resync** (`ds-bot/src/client/{i18n,cells}.js`): fall back to `document.documentElement.lang` / `navigator.language` during brief HMR rebind gaps and dispatch `ds-bot:locale-ready` to immediately re-localize mounted `details[data-steps-fold]` headers.
- **Windows overlay packager whitelist** (`scripts/windows/assemble.py`): permit `node_modules/@deepseek-ai/dsh/lib/` additions so `shutdown-drain.js` packages cleanly into `DS-Bot-Enhanced-18.45.25-win-x64-Setup.exe`.
- [Local-agent UI polish, runaway-turn guard & HMR locale resync tests](ds-bot/test/v18-45-25-local-agent-ui-polish.test.js)

## v18.45.23–v18.45.24 · Breaker epoch isolation, user-question-reply audience restore, long-turn pulse, HeaderPill TDZ fix & liveness/usage hardening

- **HeaderPill `ActivityIndicator` TDZ fix & full runtime-patch installer mapping (`v18.45.24`)** (`ds-bot/src/client/activity-row.js`, `ds-bot/client.js`, `scripts/windows/{assemble,test_release_inputs}.py`): hoist `const tool = tools.at(-1)` strictly before `M-1` pulse tracking so running turns never throw a JavaScript TDZ `ReferenceError` into the conversation header ErrorBoundary; map nested `patched-dsh-sandbox/lib/index.js`, `patched-dsh-tool-fs-search/lib/index.js`, and `patched-dsh-shutdown-drain/shutdown-drain.js` inside the Windows x64 overlay installer.

- **Breaker epoch isolation & span separation (`H4`)** (`ds-bot/src/host/tool-circuit-breaker.js`): add per-bucket monotonic `breakerEpoch` stamped into `beforeCall()` tickets so pre-open late successes cannot wipe an `open`/`half_open` bucket (`C6`) and stale-epoch failures cannot unlock `halfOpenInFlight`; converge non-countable `403` half-open probes cleanly back to `closed` (`C5`); keep turn/step `parent_span_id` distinct from `tool_call_id` in enum-only telemetry.
- **Interactive handoff / question-reply foreground audience fix (`Problem A`)** (`ds-bot/src/client/{text,index,cells,turn-error}.js`, `ds-bot/client.js`): subscribe to DSH's exclusive `'user-question-reply'` turn node bucket (`turnQuestionReply` / `useTurnQuestionReply`) and synthesize `{ kind: 'user-question-reply', callId, outcome }` provenance when DSH projects question/handoff replies without `.source`, preventing foreground replies after `browser_handoff`/`computer_handoff`/`ask_user` completions from being folded into `Background note`.
- **Long-turn live step pulse (`M-1`), persistent wrapper liveness filtering (`M-2`), ACP usage fallback & watermark metadata (`M-3`), and extended ZCode busy backoff** (`ds-bot/src/shared/turn-pulse.js`, `ds-bot/src/client/activity-row.js`, `ds-bot/src/host/local-agents/{process-liveness,acp}.js`, `ds-bot/src/host/usage.js`): display step-count & recency pulse on `>=15s` non-background turns; capture `CommandLine` in `process-liveness.js` to exclude idle persistent MCP/bridge wrappers while still counting active business leaf children; fall back to structured `usage_update` counts once per ACP attempt and expose `asOf`/`watermark` completeness metadata in `usageView()`; expand `ZCODE_BUSY_RETRY_DELAYS_MS` to 8 steps (`186s`) for slow remote compactions.
- [Breaker epoch, liveness, long-turn pulse, usage & handoff-audience tests](ds-bot/test/v18-45-23-breaker-epoch-liveness-pulse-and-usage.test.js)

## v18.45.22 · Single-flight ACP preemption isolation, orphan watch abort & ZCode busy-storm guard

- **Single-flight ACP preemption isolation & deterministic orphan `acpPromptWatch` cleanup** (`ds-bot/src/host/local-agents/adapter.js`): disable `mainBotPriority` mid-turn preemption on single-flight native ACP routes (`unifiedBrain`, `nativeZcode`, `nativeMiniMax`, `local-opencode`) while preserving urgent human `user` / `user-question-reply` preemption; include `engineSession.acpPromptWatch` in `isNativeEngineActive` and `quietNativeBusy`; raise default ACP preemption settle window to `12s` with a mid-window `session/cancel` retry and deterministically invoke `acpPromptWatch.abortForPreempt()` before forcing `live.state = 'idle'` so no lingering watch causes `360s` `ACP_SESSION_BUSY` cascades.
- **Post-cancel watch settlement grace, zero-progress local busy backoff & bridge error-detail normalization** (`ds-bot/src/host/local-agents/acp.js`, `optional-bridges/zcode-native-bridge/acp-effort.mjs`): attach `settledPromise` and `abortForPreempt()` to `acpPromptWatch`, mark `cancelledOrPreempted` on `cancel()`, await brief settle grace before raising `ACP_SESSION_BUSY`, allow zero-progress local `ACP_SESSION_BUSY` backoff retries across a 6-step `101s` schedule (`3s -> 6s -> 12s -> 20s -> 30s -> 30s`), extend `extractAcpErrorDetail` with `data.code`/`data.detail`, and match `acp-effort.mjs` `ERROR_CODES` across `error.message` plus `error.data.details`/`detail`/`message`.
- [Single-flight ACP preemption, orphan watch cleanup & busy-guard tests](ds-bot/test/v18-45-22-acp-preempt-settle-and-busy-guard.test.js)

## v18.45.21 · Active-part `read_own_chat` recall & disguised HTTP 400 ZCode transport resilience

- **Current-part transcript recall & disguised 400 upstream classification** (`ds-bot/src/host/groups.js`, `ds-bot/src/host/local-agents/acp.js`, `optional-bridges/zcode-native-bridge/acp-effort.mjs`): allow `read_own_chat({ part: currentPart })` on rotated/model-switched CLI/ACP seats to fetch recent lines of the active part while honoring schedule `prefixEndSeq` isolation, and classify disguised HTTP `400` upstream transient faults (`upstream_error`, `degraded`, `timeout_isolated`) as retriable `ACP_UPSTREAM_TRANSPORT`.
- [ZCode disguised-400 & active-part recall tests](ds-bot/test/v18-45-21-zcode-resilience-and-current-part.test.js)

## v18.45.20 · Sub-2s cold-start instant conversation opening, persistent JSONL header cache & UI-first startup barrier

- **UI-first startup barrier & cold-hydration storm elimination** (`ds-bot/src/host/channel.js`, `ds-bot/src/host/resume.js`, `optional-dsh-runtime-patches/patched-api-session-controller-server/index.js`): initialize `globalThis.__dsbotBootAt` and `globalThis.__dsbotLastInteractiveAt` at host startup so `dsh-schedule` cold audits defer immediately from `t = 0 ms`; gate `resume.js` background recovery behind the first main-pane `WebController.follow()` open (with a `1.5s` settle grace and `12s` headless fallback cap), pace production `runTier` concurrency (`tier1 = 2`, `tier2 = 1`, `40 ms` interactive yield), coalesce `coldInboxKnownEmpty` single-flight, and skip cold full-log hydration in `recoverMemberInbox` for non-running (`status !== 'running'`) `bot.tasks` with no active recovery/upgrade.
- **Persistent debounced JSONL header cache, 16-thread libuv pool & cold-summary memoization** (`optional-dsh-runtime-patches/patched-session-persistence-jsonl/index.js`, `optional-dsh-runtime-patches/patched-api-session-controller-server/index.js`, `optional-electron-shell-patches/host-process.mjs`): raise `UV_THREADPOOL_SIZE` to `16` and `DEFAULT_LIST_CONCURRENCY` to `16`, cache `.jsonl.zstd` headers by `(file, size, mtimeMs)` in memory and on disk at `../cache/jsonl-header-cache-v1.json` (strictly outside `sessions/`), coalesce concurrent un-signalled `list()` calls single-flight, and memoize `ApiSessionList.summarizeCold()` keyed by `cache.table.get(header.id)` identity.
- **Cold-start instant session open & idempotent landing** (`optional-dsh-runtime-patches/patched-session-controller/client.js`, `ds-bot/src/client/{open-listed,sidebar,index}.js`, `ds-bot/client.js`): add `ClientSessions.seedKnownSession(sessionId, opts)` while `listPhase === 'pending'` so roster-known chats open directly via `session.follow` without waiting for full `session.list`, make `listedOpener.show(target)` idempotent for an already-waiting identical target, stabilize `useLandOnMainBot` dependencies against 1.5s roster polls with rotated-part matching and `0 ms` cold-boot landing.
- [Cold-start instant open, persistent header cache & UI-first recovery tests](ds-bot/test/v18-45-20-cold-start-instant-open.test.js)

## v18.45.19 · Long-task progress reporting, 180s headless liveness probes & four-class error taxonomy

- **Structured long-task progress & 180s headless subprocess liveness probes** (`ds-bot/src/host/{turns,local-agents/process-liveness,local-agents/antigravity,local-agents/antigravity-status,local-agents/acp,local-agents/adapter}.js`, `ds-bot/src/client/{cells,activity-row,sidebar,diagnostics,turn-error,i18n}.js`): surface active background-command elapsed time, last progress note, and live child processes instead of reverting to generic thinking status; probe child process trees headlessly every `60s` after `180s` of silence to separate genuine background waits (`normal_wait`) from true stalls (`EXECUTION_STALLED_TIMEOUT`); classify `TURN_ABORTED_BY_USER`, `REMOTE_PROCESS_EXIT_NONZERO`, `LOCAL_AGENT_NETWORK_DISCONNECTED`, and timeout stalls cleanly and clear `bgWait`/`localDoing` on turn termination.
- [Long-task liveness & four-class error regression tests](ds-bot/test/v18-45-19-long-task-liveness-and-error-class.test.js)

## v18.45.18 · In-queue patrol alert auto-coalescing, backlog folding & ZCode zero-progress busy backoff

- **In-queue `platform-alert-outbox` patrol alert auto-coalescing & legacy backlog folding** (`ds-bot/src/host/channel.js`): when a busy Bot already has an unclaimed `platform-alert-outbox` patrol message in `agent.inbox.nextTurn`, coalesce incoming alerts in place via `agent.inbox.replace(primary.id, mergedMessage)` (strictly preserving the original `primary.id`, arrival `queueOrder`, and `queueTimes` priority without triggering `canceled`/`droppedUnrun`); deduplicate repeated identical alerts with `[重复 ×N]` badges, pin `critical`/`P0` items first, cap non-critical active details to the 10 most recent/frequent items while folding older entries into a digest (`<= 16,000` chars), fold pre-existing multi-item patrol backlogs automatically on `agent/created` without waking cold sessions, and keep `user` messages, `bot` peer deliveries, calendar schedules, `noCoalesce: true` administrative broadcasts, and isolated seats 100% untouched.
- **ZCode zero-progress transient session-busy backoff & optional bridge error normalization** (`ds-bot/src/host/local-agents/acp.js`, `optional-bridges/zcode-native-bridge/acp-effort.mjs`): add `isZcodeTransientBusyError` and `ZCODE_BUSY_RETRY_DELAYS_MS` (`3s -> 6s -> 12s -> 20s -> 30s`) to safely replay rejected zero-progress prompts when a prior ZCode turn or background auto-compaction is still releasing its session lock (never replaying once any tool or text progress has occurred); align `acp-effort.mjs` `ACP_SESSION_BUSY` and `ACP_UPSTREAM_TRANSPORT` classifications.
- [Alert queue auto-coalescing, backlog fold & ZCode busy retry regression tests](ds-bot/test/v18-45-18-alert-coalesce-and-zcode-busy.test.js)

## v18.45.17 · Authoritative ACP liveness heartbeats, session tool circuit breaker, 5-slot hard-pointer compaction & cold-start memory cap

- **Bounded authoritative ACP liveness heartbeats** (`ds-bot/src/host/local-agents/acp.js`): extend `acpPromptWatch` with `keepAlive()` bounded by `authoritativeCapMs` (`ACP_ACTIVE_TOOL_STALL_MS`), refreshing stream-idle deadlines on `_zcode/turnState` (`running: true`) and `usage_update` notifications so long CoT reasoning, large invisible delta streams, or background auto-compaction waits do not trip false `360s` `ACP_PROGRESS_TIMEOUT` kills while permanently wedged turns still terminate at the hard ceiling.
- **Host-level session tool circuit breaker & fail-closed enum-only OTel telemetry** (`ds-bot/src/host/tool-circuit-breaker.js`, `ds-bot/index.js`): isolate transient external tool failures per `(conversationId, toolName)` (`3` transient failures in `60s` -> `45s` `OPEN` cooldown -> single-flight `HALF_OPEN` probe) to prevent retry token burn; permanently exempt critical alerting, reporting, team messaging, scheduling, handoffs, secret cards, and deterministic local file tools (`EXEMPT_CRITICAL_TOOLS`); write minimal OTel GenAI-aligned enum telemetry (`logs/tool-telemetry.jsonl`, `2 MB` rotation, `parent_span_id` dedup, canary secret scrub, zero prompt/argument payloads).
- **5-slot hard-pointer compaction contract & static segment-tail re-anchoring** (`ds-bot/src/host/steward.js`): structure `CHECKPOINT_PROMPT` into five mandatory retention slots (`Active Goal & Hard Prohibitions`, `Hard Pointers & Verified Results`, `Falsified & Failed Attempts`, `Open Questions & Hazard Signals`, `Remaining Steps`) with a deterministic trim order, and append a static 2-line `[Segment Tail Re-Anchor]` at compaction boundaries (`0` per-turn dynamic mutation, `0` KV Prefix Cache churn).
- **Cold-start memory token budget fallback & Codex default plugin hygiene** (`ds-bot/src/host/memory.js`, `ds-bot/src/host/local-agents/codex.js`): default `windowTokens(bot)` to `DEFAULT_MEMORY_FALLBACK_WINDOW = 200_000` (`4,000`-token memory share) when model metadata has not resolved yet on cold start; pass `-c plugins."dodopayments@dodopayments".enabled=false` by default in `applyManagedCodexSpawnArgs` (opt-in via `DSBOT_ALLOW_CODEX_DODOPAYMENTS=1`) to suppress unauthenticated startup noise.
- [ACP keep-alive, tool circuit breaker, 5-slot compaction & cold-start memory tests](ds-bot/test/v18-45-17-host-5items-and-acp-keepalive.test.js)

## v18.45.16 · Antigravity multi-seat residency, smart work-step folding, DSH v4 tool-status clearing & schema-preserving MCP compaction

- **Antigravity multi-seat worker residency** (`ds-bot/src/host/local-agents/adapter.js`, `antigravity.js`): decouple Antigravity worker keep-alive (`AGY_IDLE_CLOSE_MS = 120m`, `MAX_IDLE_AGY_WORKERS = 10`) from heavy ACP eviction and raise `maxWorkerMcpOpens` default from `6` to `64` so concurrent active Antigravity seats stay warm without worker-recycle churn.
- **Smart coalesced work-step folding across `RamDeck` switches & settled thinking rows** (`ds-bot/src/client/cells.js`, `ram-deck.js`, `ds-bot/client.js`): emit multi-phase `dsbot-deck-switch` (`sync`, `raf1`, `raf2`, `settled`), mark background mutations with `data-steps-dirty` and flush immediately on deck activation, observe `data-live-think` transitions, and auto-close settled `.bt-think` rows unless explicitly pinned by the user.
- **Accurate DSH v4 MCP status clearing, activity pulse & full-list MCP description compaction** (`ds-bot/src/host/turns.js`, `handoffs.js`, `local-agents/mcp.js`, `local-agents/acp.js`): pass resolved `callId` to `endCall` on DSH v4 `tool/result` events, emit `{ type: 'idle' }` when native ACP tools finish, surface `[active Xs ago, steps=N]` pulses in `list_bots` / handoff status lines, add `compactToolsPreserveAll` (`compactDescriptions: true`) preserving 100% of team tools while shrinking descriptions below OpenAI's 1024-char cap, classify ZCode `body_read_timeout`/`headers_timeout` (~2 MB upload timeouts) as retriable transport errors, and deduplicate same-turn dual-listener ZCode text echoes.
- [Antigravity residency, smart step-fold, status pulse & MCP compaction tests](ds-bot/test/v18-45-16-agy-stability-and-smart-step-fold.test.js)

## v18.45.15 · Strict per-session MCP identity isolation across shared-workspace workers

- **Per-seat worker isolation & session-scoped `dsbot_<8hex>` MCP registration** (`ds-bot/src/host/local-agents/adapter.js`, `antigravity.js`, `mcp.js`, `acp.js`, `cursor-policy.js`, `ds-bot/src/host/turns.js`): propagate `ownerBotId` and `hostContextKey` across `stream()`/`compact()` and `AntigravityEngine` worker pools so seats sharing a workspace `cwd` never share an Antigravity worker; derive deterministic session-scoped `dsbot_<8hex>` MCP server names so unsuffixed `mcp_dsbot_*` tools cannot bleed across sessions, enforce a fail-closed active-turn guard on `LoopbackMcp` `onCall`, and normalize `dsbot_<8hex>` prefixes across host audit and policy parsers.
- [Cross-session MCP identity isolation regression tests](ds-bot/test/v18-45-15-mcp-session-isolation.test.js)

## v18.45.13–v18.45.14 · Direct user-turn bubble preservation, 2-char tail flush & interactive handoff turn release

- **Eliminate 2-char tail truncation & release interactive handoff turns** (`ds-bot/src/host/local-agents/antigravity-status.js`, `antigravity.js`): hold trailing characters in `createNativeStatusOutput` only when ending on `\n` or `\n⚠` so CJK/punctuation endings flush immediately; flush buffered text before `session/cancel` and auto-release `browser_handoff` / `computer_handoff` / `ask_user` turns once visible reply text settles.
- **Keep direct user-turn foreground replies intact across subsequent tool calls** (`ds-bot/src/client/cells.js`, `text.js`, `ds-bot/client.js`): restrict `splitPreToolStepTexts` folding strictly to background non-user turns (`isNonUserOwnTurn === true`), preventing initial foreground replies in direct user chats from flashing and retracting into background notes when followed by tool calls.
- [User-turn foreground preservation tests](ds-bot/test/v18-45-13-user-turn-no-flash-retract.test.js) · [Tail flush & handoff release tests](ds-bot/test/v18-45-14-no-tail-truncation-and-handoff-release.test.js)

## v18.45.10–v18.45.12 · Pre-tool monologue folding, >4 MB Antigravity witness, post-tool executor recovery & all-channel model refresh

- **Pre-tool monologue folding, native background-task tracking & all-channel model catalog refresh** (`ds-bot/src/client/{cells,text,turn-reasoning,providers-page,team-actions}.js`, `ds-bot/src/host/{channel,providers}.js`, `ds-bot/src/host/local-agents/{antigravity,antigravity-status,index}.js`): fold superseded pre-tool commentary in background turns into `StepActivityFold` notes, track active CLI background tasks in the Antigravity witness, retry transient zero-output `end_turn` once, and add a lossless all-channel model catalog refresh endpoint/UI action & `platform-refresh-models-outbox.json` consumer.
- **4 MB tail-window witness, post-tool `agent executor error` continuation & raw `.zstd` usage fallback** (`ds-bot/src/host/local-agents/{antigravity,antigravity-status}.js`, `ds-bot/src/host/usage.js`, `ds-bot/src/client/{cells,text}.js`): verify `>4 MB` Antigravity transcripts via tail-window overlap, auto-issue one side-effect-free final-reply continuation on post-tool `agent executor error`, and recover token usage via Node `zstdDecompressSync` when cold `.v4.jsonl.zstd` logs hit empty-call-id format errors.
- **Release in-turn native timers & fold post-report meta notes** (`ds-bot/src/host/local-agents/antigravity.js`, `ds-bot/src/host/delivery.js`, `ds-bot/src/client/cells.js`): prevent native CLI timer waits from wedging turn queues and fold redundant post-`report_to_user` meta notes cleanly.
- [Timer release & report fold tests](ds-bot/test/v18-45-10-agy-timer-and-report-fold.test.js) · [>4 MB witness & zstd usage tests](ds-bot/test/v18-45-11-agy-executor-and-zstd-usage.test.js) · [Pre-tool fold & all-channel catalog refresh tests](ds-bot/test/v18-45-12-pretool-fold-bgtask-and-catalog.test.js)

## v18.45.7–v18.45.9 · Patrol compaction continuation fix, Windows process-tree reaping & ZCode bloated-session rotation

- **Retire fragile patrol follow-up bypass after in-turn compaction/prune** (`ds-bot/src/host/local-agents/adapter.js`, `ds-bot/src/host/resume.js`): route `platform-alert-outbox` schedule turns through the unified `admittedIds` + same-brain continuation path so in-turn compaction tool-result replacements never deadlock with `Patrol follow-up has no matching tool result`.
- **Unblock heavy-ACP idle eviction & Windows process-tree reaping** (`ds-bot/src/host/local-agents/adapter.js`, `discover.js`, `optional-bridges/zcode-native-bridge/acp-effort.mjs`): ignore trailing post-turn `session/update` telemetry events in `isPureIdleLive`, use `taskkill /T /F` in `terminateChild` on Windows to reap multi-layer Node/MCP subtrees cleanly, and keep heartbeat lines from resetting the `acp-effort.mjs` idle timer.
- **Thought-only premature `end_turn` continuation, ZCode 240K rotation & raw-page usage fallback** (`ds-bot/src/host/local-agents/{acp,adapter,native-terminal-review}.js`, `ds-bot/src/host/{memory,memory-tidy,usage}.js`, `optional-bridges/zcode-native-bridge/harness-launch.mjs`): auto-continue thought-only premature `end_turn` responses on native Antigravity/ACP routes, extend `>= 240K` proactive session rotation and `90s` `session/load` recovery to ZCode, fall back to raw event page scanning in `usage.js`, bound local-agent `memory-tidy` to `48` entries / `18 KB` (`360s` timeout), and provision persistent runtime temp directories in `harness-launch.mjs`.
- [Consolidated v18.45.7–v18.45.9 reliability regression tests](ds-bot/test/v18-45-7-gap-consolidated-fixes.test.js)

## Unreleased · v18.45.6 Idle ACP worker hibernation, heavy-ACP LRU cap & dead-driver reaping

- **Idle isolated heavy-ACP LRU cap (`MAX_IDLE_HEAVY_ACP = 3`) & shortened idle TTL** (`ds-bot/src/host/local-agents/adapter.js`): lower general idle worker keep-alive from `60m` to `12m` (`10m` for isolated heavy ACP routes `nativeZcode`, `nativeMiniMax`, and `local-opencode`, whose persistent opening gates and session records survive PID rotation on disk), re-arm `armIdleClose` with a `30s` recheck instead of dropping the timer when a turn is briefly non-idle, and evict excess oldest pure-idle heavy-ACP workers via `closeLive(victim, { idle: true })` upon turn completion (`onLiveTurnSettled`) while preserving `cliSessionId` for transparent `session/load` wake-up.
- **Reap exited isolated `openCodeDrivers` shells before re-opening** (`ds-bot/src/host/local-agents/acp.js`): when an isolated driver's underlying process has already exited during idle hibernation (`!existing.peer && !existing.starting && (!existing.child || existing.child.exitCode !== null)`), clean up the stale driver entry in `openOpenCode` instead of throwing a false `LOCAL_AGENT_BUSY` error, while retaining strict `LOCAL_AGENT_BUSY` / `LOCAL_AGENT_CONTEXT_MISMATCH` protection for live processes.
- [Idle ACP hibernation, LRU cap & dead-driver reaping regression tests](ds-bot/test/v18-45-6-acp-idle-eviction.test.js)

## Unreleased · v18.45.5 MiniMax bloated-session rotation, peer-receipt noise suppression & Windows EPERM hardening

- **Auto-rotate unrecoverable/bloated MiniMax ACP sessions across colleague, schedule & user turns** (`ds-bot/src/host/local-agents/acp.js`, `adapter.js`): extend `onMiniMaxMissingResume` recovery beyond interactive public-lane user prompts to cover `user-question-reply`, `bot`, and `schedule` turns whenever no active prompt or uncertain outbox is pending; classify `session/load timed out` and corrupted/bloated history deserialization failures alongside `-32002 Resource not found`, issue `session/close` before rotating via `session/new` with durable `'confirmed-unrecoverable' -> 'replacement-opened'` receipts and bridged transcript context, and proactively rotate cold MiniMax sessions when `context.used >= 240,000` or `compactions >= 3`.
- **Extend MiniMax busy/OAuth retry resilience** (`ds-bot/src/host/local-agents/acp.js`): expand `MINIMAX_BUSY_RETRY_DELAYS_MS` to 6 backoff steps (`67s` total budget) for active background sub-turns and treat zero-progress `managed OAuth bearer is not synced` failures as transient retryable errors.
- **Eliminate benign peer-receipt `PEER_REPLY_UNROUTED` warnings & redundant 100K-token retry turns** (`ds-bot/src/host/turns.js`): restrict `peerReplyUnrouted` (`retryReason: 'peer-routing'`) to turns where an attempted peer receipt send remained unresolved (`peerReceiptSendUnresolved === true`), preventing local progress notes on colleague reply receipts from triggering wasteful forced `[PASS]` retry turns while `resolveStrandedColleagueReply` handles actual unrouted replies.
- **Harden Windows `state.json` atomic rename against transient `EPERM`/`EACCES`/`EBUSY` locks** (`ds-bot/src/host/files.js`, `store.js`): double `replaceFile` retry attempts to 60 with `0–25 ms` random jitter, and defer non-required/non-targeted `EPERM`/`EACCES`/`EBUSY` state saves onto a `600 ms` background retry timer instead of crashing completed Bot turns as `UNKNOWN`.
- [Consolidated host recovery & persistence regression tests](ds-bot/test/v18-45-5-consolidated-fixes.test.js)

## Unreleased · v18.45.4 Renderer freeze, 1.5s re-render cascade & blank-pane race remediation

- **Eliminate 1.5s global `body.style` mutation, GPU readback & AXTree IPC storms** (`ds-bot/src/client/index.js`, `skin.js`, `header.js`, `optional-electron-shell-patches/preload.cjs`, `app/src/preload.cjs`): short-circuit `installTheme` on unchanged theme key before writing `document.body.dataset.*` / `--bt-msg-w` / `--bt-flat-w`, rAF-coalesce `installTheme`'s `MutationObserver`, reuse a single 1×1 sampling canvas and skip no-op `removeProperty` calls in `skin.js`, guard `--bt-first-sep`/`--bt-placeholder`/`--bt-steer-unread` writes in `header.js`, align `app/src/preload.cjs` `captionColors` to `subtree: false`, and filter irrelevant body/head mutations before scheduling `elementsFromPoint` + `getImageData` caption sampling.
- **Isolate transcript cells from unrelated 1.5s roster polls & consolidate DOM observers** (`ds-bot/src/client/cells.js`, `user-message.js`, `btw.js`, `learning-card.js`, `bot-markdown.js`): add WeakMap-cached `sameChatRoster` / `useChatRoster` equality selectors across `AssistantCell`, `TriggerCell`, `ToolCell`, `TurnTailCell`, `UserMessageCell`, `BotMention`, `BtwTurnTail`, and `LearningTurnTail` so unrelated team polls and sibling turns no longer trigger full-transcript re-render cascades; wrap `BotMarkdown` in `memo` and memoize `linkMentions(normalizeFileLinks(...))` in `Bubble` / `BackgroundNoteCard`; drain `observer.takeRecords()` in `syncOwnChatStepFolds` before clearing `syncingStepFlow` and skip inactive `RamDeck` slots; collapse per-`ToolCell` `useShownCards` observers into a single shared rAF-coalesced observer per `[data-chat-flow]` (0 observers for non-card tools); pause `Elapsed` and `GroupReplies` polling timers while `FreezeGate` is frozen and resume on unfreeze.
- **Fix Bot-switch blank center pane & React 19 render-phase unfreeze race** (`optional-dsh-runtime-patches/patched-conversation/client.js`, `ds-bot/src/client/index.js`): move `gateRef.current.setFrozen(frozen)` out of `RamDeckSlotInner`'s render body into `useLayoutEffect`, wait for `session.openState === 'open' | 'error'` (with 2s cap) and populated `[data-chat-flow]` children before warming-to-frozen transitions, harden `observeControlRow` with a re-entrancy guard and inactive-deck / zero-width skips, and remove `startTransition` around synchronous `openSession` store switches.
- [Frontend freeze & blank-pane regression tests](ds-bot/test/v18-45-4-frontend-freeze.test.js)

## Unreleased · v18.45.3 Grok Build (formerly Cursor) channel remediation

- **Updated `cursor-hook.mjs` opening-gate SHA pin** (`src/host/local-agents/cursor-opening.js`): admit the scan-policy & persistent-reuse `cursor-hook.mjs` fingerprint (both LF and CRLF) so bound workspace sessions pass `ensureCursorOpening` instead of failing with `LOCAL_AGENT_OPENING_INCOMPLETE`.
- **Grok Build mode mapping, brand alignment & CLI discovery** (`src/host/local-agents/engines.js`, `discover.js`): map `read-only -> plan/ask` and `workspace-write`/`danger-full-access -> agent` on `local-cursor-cli` (preventing sessions from getting stuck in read-only mode after `aside`/resume); recognize `agent.cmd` alongside `cursor-agent.cmd` and add `~/.grok/bin` & `%LOCALAPPDATA%/cursor-agent` to `searchDirs()`.
- **Grok Build desktop model-catalog context window integration** (`src/host/local-agents/desktop-context-window.js`): parse `~/.grok/build-desktop/model-catalog.json` (by newest `usedAtMs` account) for both `local-cursor-cli` and `local-grok-cli`, watch it in `externalHarnessConfigStamp`, and avoid mis-applying `defaultModel`'s context size to unrelated models (`composer-2.5`, `gpt-6.2-sol`, `gemini-4-*`).
- [Grok Build channel regression tests](ds-bot/test/v18-45-3-grok-build.test.js)

## Unreleased · v18.45.2 Windows computer-use grant normalization & foreground-steal guard

- **Case/slash-normalized Windows app grant matching & `launch_app` identity carry-over** (`src/host/computer/index.js`): normalize Windows drive/UNC executable paths (`/` vs `\`, case-insensitive) in `grantFor` and `revokeApp`, and propagate `launch_app` argument `path`/`launch_path`/`aumid` into `recordAppResult` so subsequent `get_window_state`/`click` calls on the launched PID no longer re-prompt for an already-approved app (while keeping different paths with the same display name isolated).
- **Strict `background`-level foreground-steal guard for `cua-driver`** (`src/host/computer/catalog.js`, `src/host/computer/index.js`): classify `delivery_mode: 'foreground'`, `scope: 'desktop'`, `target.kind: 'desktop'`, and explicit `launch_app({ start_minimized: false })` as `foreground` so `background`-level Bots cannot steal OS window focus; default `launch_app` to `start_minimized: true` on Windows at `background` level when omitted.
- [Computer-use Windows grant & foreground guard tests](ds-bot/test/computer.test.js)

## Unreleased · v18.45.1 ghost-state deadlock recovery & v18.45 stall watchdog / debloat

- **Ghost non-idle state & drain orphan deadlock fix** (`src/host/local-agents/adapter.js`, `acp.js`): add `isNativeEngineActive(live)` (backed by `promptInFlight` + engine `running`/`promptPending`/`activePrompt`) so early-stop paths and `sendInput()` reset stale ghost `suspended`/`running` states instead of queueing new input behind an idle native engine forever; discard stale orphan MCP calls/events accumulated while idle before launching a fresh ACP/Antigravity prompt; add a 15 s orphan-idle self-healing watchdog inside `drain()` (auto-draining queued input or timing out cleanly); include underlying error details in `LOCAL_AGENT_PERMISSION` ZCode mode failures.
- **Bounded native-tool stall recovery across ACP & Antigravity** (`src/host/local-agents/acp.js`, `antigravity.js`, `adapter.js`): separate real protocol/host activity from stuck `pending`/`in_progress` tool states (`ACP_ACTIVE_TOOL_STALL_MS = 20m` for ACP routes; `AGY_STREAM_IDLE_STALL_MS = 8m` / `AGY_ACTIVE_TOOL_STALL_MS = 20m` for Antigravity) so missed terminal tool updates can no longer hang a seat indefinitely; on `ACP_PROGRESS_TIMEOUT`, settle pending calls and recycle the stalled worker while preserving the persisted `cliSessionId`.
- **Post-cancel MiniMax `ACP_SESSION_BUSY` race recovery** (`src/host/local-agents/acp.js`, `adapter.js`): track recent `session/cancel` timestamps and host-side MCP dispatches (`hostToolCalls`) so explicit active-turn refusals immediately after a user steer/cancel still execute backoff retries (`1.5s -> 3.5s -> 7s -> 14s`) instead of failing immediately on stale tail notifications from the cancelled turn.
- **Shutdown & patrol debloat** (`src/host/local-agents/adapter.js`, `resume.js`, `channel.js`): remove read-only model probes, parked seats, and persisted `startUncertain`/`nativeOutbox` history markers from `quietNativeBusy`; log blocking seat names during `quiet-exit` waits; allow zero-progress `resumeLost`/AGY failover before patrol error wrapping and preserve underlying error codes/details in `NATIVE_DISPATCH_UNCONFIRMED`; accept loopback desktop settings requests without requiring a `sec-fetch-site` header.
- [Stall, busy-retry and debloat regression tests](ds-bot/test/v18-45-stall-and-debloat.test.js)

## Unreleased · Desktop shutdown

- Keep intake paused through long turns and temporary save failures. Check every in-progress delivery, session flush, queue write and state save before exiting.
- Show progress and cancellation in the tray. Report scripted requests with an instance-specific receipt. Block competing exit paths until the user cancels or the host confirms persistence.
- [Host tests](ds-bot/test/quiet-exit.test.js) · [Desktop tests](ds-bot/test/quiet-shell.test.js)

## v18.44.4 · Silent restart receipts

- Keep a standalone `[PASS]` acknowledgement out of chat bubbles, history and sidebar previews when a resumed turn ends silently. The original event stays in the session log.
- Keep actual replies, images and messages that discuss the marker. The preview falls back to the last visible reply or report.
- [Restart and preview tests](ds-bot/test/restart-pass.test.js) · [Host history tests](ds-bot/test/native-human-restart-projection.test.js)

## v18.44.3 · Local model discovery

- Added optional startup discovery for registered local agents. The menu and the startup pass share in-flight requests. Shutdown waits for active probes.
- Windows command dispatchers can resolve their own environment variables before invoking the CLI.
- [Tests for discovery, cancellation and dispatcher behavior](ds-bot/test/model-catalog-refresh.test.js)

## v18.44.2 · Desktop maintenance

- The desktop host lists the active agents through the registry and checks their identity individually when releasing a cancelled wait. An unavailable registry rejects the request.
- The agent loop tracks session restoration through writer cleanup. The native adapter accounts for maintenance and asynchronous close operations.
- The desktop accepts `--ds-bot-quit-when-idle` through the existing tray handshake. The standard quit action is unchanged.
- Includes the group queue disposal, ACP busy response and Codex diagnostic fixes on the main branch. The four new test files cover host, shell, session setup and native work.

## v18.44.1 · Delegated work and recovery

- The host saves intermediate text on the private assignment, deduplicates identical updates and includes the notes with the final answer. Long notes use the existing result files. Explicit text progress to the current assigning Bot follows the same path. Attachments and group messages retain their delivery routes.
- Use `message_bot` with `requires_reply=true` for an immediate decision. When tools are unavailable, a waiting worker can start a progress note with `[BLOCKED]`, `[DECISION_REQUIRED]` or `[FAILED]`. A failed or stopped child sends an immediate alert while the parent assignment stays open.
- A failed delivery notice stays in the restart queue. The desktop build also includes the following changes since v18.44.0.

- Conversation switches cancel stale loading indicators. The chat list retains up to six warm sessions and mounts up to four views. Opening history no longer starts a background sweep of other conversations.
- Stopping a group member checks the active turn and keeps unrelated private or group input. Group tasks forward new input to the current part of their own chain. A schedule move checks for remaining targets before the old conversation part can be archived.
- The error card distinguishes confirmed user reports from unconfirmed tool calls. A content review block ends automatic transport retries. The CLI adapter shares project preparation and settles outstanding RPC calls on disconnect.
- Windows packaging reads one Git revision, checks desktop dependencies and verifies staged payload hashes before building the installer.

## v18.44 · History loading, Codex discovery and interrupted work

- **History.** Interactive reads start with smaller pages. The client stops fetching hidden pages after the active conversation changes or visible rows appear. Direct jumps retain their original range. The plugin batches reads of adjacent compressed frame headers and limits the time spent crossing conversation parts.
- **Codex CLI.** On Windows, the default npm shim can use the official Codex desktop executable on the matching architecture. Discovery and launch use the same executable. Explicit custom commands and the CLI fallback remain available. The model list comes from the local CLI, including the Persistent effort label when supported.
- **Recovery.** Match resumed tool results to their original calls and keep audience checks on user reports. Failed scheduled continuations retain a review record without copying raw errors or automatically sending the request again. The optional agent loop detects whether its provider supports the gateway pre-send hook.
- **Desktop.** The optional tray adds **Quit after current turns** with cancellation and a final readiness check. The ordinary Quit command is unchanged. Closing or losing the host during preparation does not trigger a second quit.

The plugin changes are in `ds-bot/`. The optional runtime and Electron overlays stay separate from stock DSH and the upstream desktop sources. For a custom build, use the matching controller client and server together. The client overlay is `patched-session-controller/client.js` and the server overlay is `patched-api-session-controller-server/index.js`. Pair the optional agent loop with the updated plugin and all three desktop files in `optional-electron-shell-patches/` (`host-process.mjs`, `shell.mjs`, `tray.mjs`) for the coordinated exit path. These overlays are version-specific and do not install themselves. Local deployment scripts, conversation data and machine settings are excluded.

Run `node --test test/v18-44-history-and-recovery.test.js` from `ds-bot/` to check package selection, checkpoint handling and the review record.

## 1. Plugin Enhancements (`ds-bot/`)

### 1.1 Vanilla Upstream DSH & Cross-Platform Standalone Compatibility
- **Self-Contained DSH Compatibility Bridge** (`src/host/dsh-compat.js`, `src/host/dsh-compat/job-audience.js`, `src/host/dsh-compat/peer-reply-intent.js`): eliminates all cross-package relative imports (`../../../@deepseek-ai/*`) and non-upstream named symbol imports. Uses ESM namespace probing (`import * as ...`) with built-in pure-JS fallbacks so `ds-bot/` runs unmodified on vanilla upstream `@deepseek-ai/dsh-*` across macOS, Linux, Windows, and CLI modes.
- **Cross-Platform Host Root & Native Node Resolution** (`src/host/local-agents/acp.js`, `src/host/local-agents/native-project-registration.js`): supports Windows (`DS Bot.exe` & `runtime/node.exe` via `DS_BOT_APP_EXEC`), macOS (`DS Bot.app/Contents/MacOS/DS Bot`), Linux (`ds-bot` & `primary-runtime`), and plain CLI Node invocations (`nativeHarnessRoot()` safely returns `undefined` instead of throwing `INVALID_HARNESS_ROOT`).
- **Non-Blocking Windows File Replacement** (`src/host/files.js`): replaces main-thread busy spin in `replaceFileSync` with zero-CPU kernel sleep via `Atomics.wait`, alongside 30-attempt async backoff in `replaceFile`.

### 1.2 Multi-Backend Protocol Compatibility & Failover
- **Custom OpenAI / Anthropic Reasoning Routes** (`src/host/parts.js`, `src/host/steward.js`, `src/host/models.js`): raises handoff `NOTE_MAX_TOKENS` from `8,192` to `16,384` (`480k`-char input cap), defaults custom reasoning routes to `reasoningEffort: 'low'` with automatic parameter-stripping fallback, salvages completed sections on `max-tokens`, retries transient `PI_AI_ERROR` / `502/503/504` / `ECONNRESET` up to `3x` (`5s -> 12s -> 25s`), and cools down transient `429` routes (`15s -> 30s -> 60s`). Includes explicit handshake handling for `gemini-4-hydrogen` (`xhigh` variant negotiation) in `models.js` and `antigravity.js`.
- **Antigravity CLI Native ACP Backend** (`src/host/local-agents/antigravity.js`, `antigravity-status.js`, `agy-accounts.js`, `agy-question-handoff.js`, `mcp.js`, `mcp-pipe-acl.js`): adds dual-account DPAPI slots with serialized `429 RESOURCE_EXHAUSTED` failover, reuses verified MCP catalogues across idle re-opens, keys deterministic Windows named pipes per unique `live.contextKey` with automatic random-pipe fallback on `EADDRINUSE`, maps `danger-full-access` to `accept-edits`, compresses all 44 DS Bot MCP tool declarations to `~15 KB` (`<1.1 KB` max per tool, prioritizing core collaboration tools while preserving every parameter name/type/enum/required field) so Antigravity CLI's ~20 KB overflow eviction never drops core Main-Bot tools across worker refreshes, adds `noActivityYet` exponential-backoff network retry (`2.5 s -> 6 s`, strictly excluding `429`/auth/post-activity turns), and throttles background cleanup (every 6h) of stale `>24h` `dsbot_<8hex>` MCP cache directories.
- **Cursor, ZCode, MiniMax Code, Codex & OpenCode Harnesses** (`src/host/local-agents/adapter.js`, `acp.js`, `codex.js`, `codex-native-recovery.js`, `codex-project-binding.js`, `discover.js`, `cursor-opening.js`, `cursor-policy.js`, `opencode-*.js`, `native-*.js`): recovers Cursor both streamed `RetriableError` and thrown transport `ECONNRESET`/5xx errors, adds MiniMax Code transient `terminated`/5xx and zero-progress `ACP_SESSION_BUSY` exponential-backoff auto-recovery (`2.5 s -> 6 s` / `3 s -> 6 s`, replaying verbatim on zero progress and issuing continuation guidance on mid-turn progress while never retrying `2056` quota, content-review, auth, or unsettled-tool turns), adds ZCode transient `ECONNRESET`/`Cannot connect to API`/`ERR_INVALID_STATE reader dead` exponential-backoff auto-recovery (`2.5 s -> 6 s`, strictly excluding `MODEL_TLS_VALIDATION_FAILED`, quota, and auth), extends ZCode Windows negotiation to `90 s`, unwraps MiniMax `2056` quota exhaustion into `LOCAL_AGENT_QUOTA`, isolates Codex scope HTTP verification onto an off-main-thread `worker_threads` server with `SharedArrayBuffer` atomics (accepting subdirectory & bound-root `workdir` paths, recoverable `PreToolUse` checklist/index redirects, commentary-only fallback, `180 s` MCP tool timeout, and `DSBOT_HEADLESS_SUBPROCESS=1`), tracks peer audience/origin/cancellation (`peer-audience.js`, `peer-origin.js`, `peer-cancellation.js`, `peer-finality.js`, `human-reply-intent.js`, `canceled-direct-work.js`, `native-aside.js`), and resumes interrupted turns across restarts (`resume.js`, `turns.js`, `schedule-lineage.js`, `schedules.js`).
- **Universal Custom Context Window (`v18.11`) + Desktop Harness Tier Auto-Reader, Single-Session Switching & Gate-Storm Reduction (`v18.12`)** (`src/shared/context-window.js`, `src/host/local-agents/desktop-context-window.js`, `src/host/models.js`, `src/host/providers.js`, `src/host/parts.js`, `src/host/steward.js`, `src/host/memory.js`, `src/host/roster.js`, `src/host/channel.js`, `src/host/local-agents/{engines,index,adapter,codex}.js`, `src/client/{providers-page,local-agents-page,bot-settings,team-actions,i18n}.js`): (1) adds optional decimal-SI (`128K`, `256K`, `1M`, or `4,096–10,000,000`) custom context window configuration across all 4 backend access types plus per-model and per-Bot overrides (`Bot > provider/model > provider/CLI > custom ACP > desktop tier / runtime reported > 200K`); (2) automatically reads live desktop harness context-window tiers from Codex (`config.toml` + `models_cache.json`, including `model_auto_compact_token_limit`), MiniMax (`config.yaml`), ZCode (`v2/provider_config.json`), Cursor (`cli-config.json`), and Antigravity without imposing the `380K` soft-check ceiling on desktop-tier or explicitly customized windows; (3) keeps a single continuous DSH session across backend/model switches in both private and group chats (detaching old local CLI handles in-place and bridging recent context into the new engine instead of tearing apart `part` segments, while prioritizing in-place compaction and raising the physical `.zstd` fuse to `40 MB / 60 MB / 24,000 events`); (4) prevents native CLI session fragmentation & policy-gate re-read storms via `60 min` idle keepalive, resumable audience persistence, and persistent peer-receipt pooling across routine colleague replies/reports while keeping work requests strictly isolated.
- **Context Continuity, Cross-Audience Report Projection & Warm CLI Pooling (`v18.14–v18.18.1`)** (`src/host/dsh-compat/job-audience.js`, `src/host/local-agents/{adapter,acp,index,codex-project-binding,cursor-opening}.js`, `src/host/{turns,resume,channel,memory-entries}.js`, `src/host/connectors/index.js`): (1) derives stable `schedule:task:<id>` / `schedule:batch:<ids>` audience keys across recurring schedule ticks and projects both public schedule reports and cross-audience `report_to_user` calls (from colleague-receipt, background, or scheduled turns) into the `'human'` audience and warm Native CLI sessions (`slice(-4)` bridge with synthetic `'user-report:<id>'` assistant messages); (2) pools idle peer-request Native CLI sessions (`:pool:peer-requests`) separately from peer-receipt pools, guards `preempted-idle` checkpoints against cross-audience leakage, and retires stale `:queue:`, legacy `:direct:`, and orphan `dsbot-yield` records without killing warm sessions; (3) supports MiniMax `0.7.4` formal-mode question continuation, auto-recovers transient `terminated`/5xx turn interruptions, raises `MEMORY_LIMITS.entry` to `1,000` chars, and adds an atomic one-shot `platform-broadcast-outbox.json` consumer.
- **Cross-Harness Browser/Computer Bridging, Config-Stamp Hot Reload, Antigravity Persistent MCP Pipe & Bounded `memory-tidy` (`v18.19–v18.32`)** (`src/host/local-agents/{index,mcp,mcp-stdio,antigravity,acp,desktop-context-window,adapter,native-project-identity}.js`, `src/host/{channel,parts,tools,turns,state-gc,memory-tidy,memory-pending,resume,schedules,handoffs}.js`): (1) bridges built-in `browser_*` (12 tools) and `computer_handoff` into all local CLI Harnesses (strictly gated off for isolated/read-only seats) with 56/64 compact slot prioritization; (2) detects live external CLI config edits via `externalHarnessConfigStamp` `mtime` stamps, fixes false `100%` context percentage readouts on freshly compacted/idle native CLI sessions, adds `executeCompactionSummaryWithFallback` for Direct API deep-reasoning compaction (`medium` effort cap + automatic no-think retry on `max-tokens`), and generalizes zero-progress `ACP_SESSION_BUSY` / ZCode `model_request_failed` backoff recovery across all ACP Harnesses; (3) adds `resolveStrandedColleagueReply` (1-hop anti-ping-pong rescue of substantive colleague answers stranded in quiet background notes), mechanical `120 min` default peer queue TTL (`DEFAULT_PEER_QUEUE_TTL_MIN`, `ttl_minutes=0` opt-out), `2 h` abandoned-leaf `works` GC, cross-colleague steer isolation, and `parseQuotaResetAtMs` automatic unblocking (persisting only numeric timestamps); (4) enforces strict quiet patrol channel isolation in `channel.js` (`consumeOutboxSpecFile` & 15s `platform-alert-outbox` watcher route exclusively through native `source.kind === 'schedule'` quiet patrol wakes and NEVER invoke `sendUser`); (5) fixes Antigravity `NATIVE_MCP_ACTION_UNCONFIRMED` (`hostCalls=0`) by keeping `DSBOT_MCP_PERSISTENT_PIPE=1` deterministic named pipes alive across idle gaps while reaping orphan bridges via `DSBOT_MCP_HOST_PID` across all ACP Harnesses and auto-retiring wedged zero-`hostCalls` workers; (6) bounds `memory-tidy.js` per-run input via `selectTidySlice` (`<= 80` entries / `<= 32 KB`) with 4-hour per-scope failure backoff and a round-robin cursor to eliminate head-of-line starvation.
- **Physical Single-Brain Unification Across All 8 Harnesses (`v18.33`, hardened in `v18.35–v18.40`)** (`src/host/{store,groups,delivery,turns,tools,steer,approvals,handoffs,memory,bot-tasks,resume,soul-sync,prompt,parts}.js`, `src/host/dsh-compat/job-audience.js`, `src/host/local-agents/{adapter,index}.js`, `src/client/{cells,text,i18n}.js`): eliminates split-personality dual sessions between private chats and internal group rooms by running internal group turns directly inside each Bot's single primary session (`bot.sessionId`) and primary `'human'` audience/CLI `contextKey` across Direct API and all 7 local CLI/ACP Harnesses (`local-antigravity`, `local-codex-cli`, `local-acp-agent-zcode1`, `local-acp-agent-minimax1`, `local-cursor-cli`, `local-opencode`, `local-dsh`). Enforces a strict isolation gate (`canUnifyGroupSession`) keeping `isPrivate` Bots, env-configured `DSBOT_ISOLATED_SEAT_IDS`/`DSBOT_ISOLATED_SEAT_NAMES` external seats, and any room containing them in independent sessions (blocking `soul-sync` injection into isolated external rooms); losslessly archives legacy internal group sessions to `room.segments` (`unifiedToOwn: true`); queues cross-surface room/DM turns cleanly (`steer=false`, `steer.js::isIndependentTurn` + `maybeCut` never `STEER_CUT`s an in-flight unified room turn and `turns.js` never carries room routing into a direct human DM turn or hides a direct user DM turn in `exchangeTurns`); enables `report_to_user` directly inside unified internal group turns (`v18.35`) with matching prompt guidance (`v18.37`); auto-preserves `unifiedBrain: true` on all `deferred`/`resumed`/`retried` internal room deliveries in `delivery.js` (`v18.38`) and preserves `roomId` across restart recovery in `resume.js` (`v18.39`, with `segmentRoomSource` scoped safely inside `if (start >= 0)` in `v18.40` to eliminate startup `QUEUE_RECOVERY_CHECK_FAILED`); promotes explicit user-addressed plain-text prefixes (`**给用户**：`, `给用户：`, `【给用户】`, `[TO_USER]`, `【向用户汇报】`) cleanly before section delimiters (`splitExplicitUserReport`) while keeping internal memos in background notes (`v18.37`); badges unified group turns in DM folds as clickable `Group post · <room>` cards (`v18.38`); and keeps orphan unified own-chat resumes visible to the user (`v18.39`).
- **Native-Style Local File-Link Right-Click Context Menu, Unified-Brain Group Pill Dedup, Direct Workerless File Upload & Isolated Cross-Harness Catalog Probing (`v18.34`, `v18.41`, `v18.42`)** (`src/client/{context-menu,bot-markdown,cells,activity-row,member-status,i18n,direct-file-upload,styles,index}.js`, `src/host/turns.js`, `src/host/local-agents/{acp,adapter,antigravity}.js`, `optional-electron-shell-patches/{main.mjs,preload.cjs}`): wires Markdown file links, embedded images, and inline-code file mentions to a native glass `.bt-menu` context menu (`zIndex: 9999` above hover preview, bilingual EN/ZH) backed by hardened Electron IPC `ds-bot:local-file-action` (`fromWindow` check) supporting `Show in File Explorer` (`shell.showItemInFolder`), `Open with default app` (`shell.openPath`), `Preview in sidebar` / `View full image`, `Copy full path` / `Copy file name` / `Copy folder path` / `Copy image` (`clipboard.writeImage`), `Save as…` (`dialog.showSaveDialog`), and `Open folder in terminal` (`wt.exe` / PowerShell / macOS Terminal fallback); hides the duplicate bottom floating group capsule when a unified single-brain Bot runs a group turn in its own session and displays `in <room> · <action>…` directly on the primary activity row; replaces upstream `dsh-client-file-upload` Blob Web Worker transport (which could stall indefinitely at 35% indeterminate progress and deadlock the global 2-slot `fileUploadQueue` when `URL.revokeObjectURL` raced or XHR aborted without timeout) with a direct same-origin XHR + 30 s timeout + automatic single `fetch` fallback (`direct-file-upload.js`), raises `maxConcurrentFileUploads` floor to `6`, keeps the disabled Send button visible while attachments are uploading instead of swapping to the voice-chat icon (`styles.js`), and expands `MINIMAX_BUSY_RE` in `acp.js` to auto-retry zero-progress `A prompt is already active for this session` across all ACP Harnesses; isolates top-level `AcpEngine.listModels()` onto ephemeral per-probe workers (`usesIsolatedCatalogWorker` / `spawnCatalogWorker`) for all per-context isolated ACP routes (ZCode, MiniMax Code, OpenCode, Cursor) so re-probes after external config edits always match `cwd === scope.dir` without tripping `LOCAL_AGENT_PROJECT_SCOPE_UNVERIFIED`, always send `session/close` and close the probe worker in `finally` (eliminating leaked top-level catalog peers), clears `AntigravityEngine.cachedModels` on `dropModelCache()`, preserves prior `modelCache` fallback while keeping the old config stamp and logging `rt.warn` diagnostics on transient discovery failures, and cleans up temporary `dsb-probe-*` directories.
- **Full-Channel Single-Brain Unification (Peer Requests/Receipts + Schedules) & Outbound Tool-Call Audit Index (`v18.43`)** (`src/host/{store,delivery,channel,parts,chat-index}.js`, `src/host/dsh-compat/job-audience.js`, `src/host/local-agents/{adapter,index,peer-cancellation}.js`, `optional-dsh-runtime-patches/patched-agent-loop/job-audience.js`): eliminates same-Bot context forks and left-brain/right-brain amnesia across all 8 Harnesses (Direct API + all 7 local CLI/ACP Harnesses) by decoupling scheduling priority/UI fold visibility (`routeLane` / `jobVisibility`) from continuous model memory (`audience` / `cliSessionId`). Adds `canUnifyPeerBrain` and `canUnifyScheduleBrain` isolation gates in `store.js` (strictly keeping `isPrivate` and configured isolated seats separate), stamps `unifiedBrain: true` on all non-isolated internal peer requests/replies/reports and patrol wakes in `delivery.js` and `channel.js`, merges those internal turns into the single `'human'` continuous context in both `InferenceAudience` copies, and routes all 7 local CLI/ACP Harnesses onto one serialized primary brain per active part (retiring split `:queue:peer-requests-*` / `:queue:peer-receipts-*` pools for unified Bots while preserving instant human preemption + per-`originTurn` `preemptedContinuations` lossless resume on the same brain, plus `/compact` and `peer-cancellation` compatibility). Upgrades `chat-index.js` (`INDEX_VERSION = 8`) and `parts.js` (`outboundToolCallText`) to index outbound `message_bot` and `post_to_group` tool calls into full audit search (`messages`/`lines`) without polluting the human transcript (`own_messages`), and orders multi-part `readBotChat` queries newest-part-first by default when `part`/`seq` are omitted so recent events are never truncated behind older parts.
- **MCP Connectors Backoff** (`src/host/connectors/index.js`, `gateway.js`, `mail/transport.js`): mounts local stdio connectors first and applies `15m -> 60m` exponential backoff to failing remote MCP connectors.

### 1.3 Earlier scheduling, UI caching and context synchronization
- **Multi-Main-Bot Queue Preemption & Peer Steer Guards** (`src/host/tools.js`, `src/host/steer.js`, `src/host/groups.js`, `src/host/handoffs.js`, `src/host/prompt.js`, `src/host/resume.js`, `src/host/local-agents/adapter.js`, `src/client/cells.js`): per-message `priority: true` opt-in preemption for Main Bots, blocks colleague `message_bot` from steering into active human turns, fixes `REPLY_KIND` bindings, persists `openWork` summaries, reconciles ghost-wait orphan `works` (auto-releasing `parent.held` on timed-out orphan children, waking non-held parents via `abandonWork`, and retiring superseded/consumed `recoveryTurns`), guards `control === undefined` post-reboot recovery turns against optional-chaining `TypeError`, and gates `Replied to <Bot>` banners strictly to final completed non-error text cells.
- **Full Markdown Background Summary Cards & Step-Fold Sync** (`src/client/cells.js`, `src/client/user-message.js`, `src/client/styles.js`, `src/client/i18n.js`, `src/host/parts.js`, `src/host/delivery.js`): fixes lazy-mount empty follower shells in coalesced `StepActivityFold` runs via transient `followerOpen` sync (never polluting `stepFoldViews`), removes 96/100-char single-line truncation in both live turns and earlier-part history (`parts.js`), deduplicates `reasoning`/`response` splits via `relayPart` and aligned `ToolCell` `turnClosed`/`turnFailed` cache keys, pins a summary badge + latest summary preview on collapsed headers, locks `<EarlierParts>` strictly to Turn 1 across `TriggerCell` and `UserMessageCell` while gating concurrent peer delivery behind `waitOpeningHandoff` (preventing late `turn > 1` handoffs after model/engine switches from inserting historical segments mid-transcript above newer turns), and renders full Markdown background summary cards with copy and clickable file links without polluting sidebar previews.
- **3-Layer Foreground User-Report Promotion (`v18.5` / `v18.10`)** (`src/host/text.js`, `src/host/delivery.js`, `src/host/local-agents/peer-finality.js`, `src/host/peer-audience.js`, `src/host/turns.js`, `src/host/prompt.js`, `src/client/text.js`, `src/client/cells.js`, `src/client/index.js`, `src/host/parts.js`): (1) places explicit `[Host note]` user-report guidance inline on Line 1 (before the first `\n`) of own-chat `internalReceipt`, `role: 'report'` (without external `work`), and non-user `role: 'reply'` envelopes alongside updated `TEAM_RULES` / `NATIVE_TEAM_RULES` / `HYDROGEN_OPENING_TEAM`, preserving exact raw-payload suffix invariants (`endsWith('\n' + text)` and `body.slice(body.indexOf('\n') + 1) === text`) and clean client `HEADER` stripping, while applying strict-prefix `stripLegacyUserReportFooter` across all host receipt verifiers (`delivery.js`, `peer-finality.js`, `peer-audience.js`, `turns.js`) so legacy trailing-footer receipts self-heal without accepting tampered payloads; (2) automatically promotes own-chat group-report replies (`role: 'report'`, `work === undefined`, non-`[PASS]`) straight into foreground `Bubbles`, sidebar previews (`publicTurnContent` + `parts.js`), and earlier-part history when `report_to_user` was not called (suppressing bare `[PASS]` and preventing duplicate bubbles when `report_to_user` ran); (3) supports explicit plain-text `[TO_USER]` / `【向用户汇报】` outage-fallback prefixes stripped into foreground bubbles when MCP tools are unavailable, while keeping routine colleague-receipt ledger notes in `BackgroundNoteCard` and strictly isolating colleague `role: 'request'` turns.
- **Earlier 30-slot cache and UI updates** (`src/client/ram-deck.js`, `sidebar.js`, `styles.js`, `bot-markdown.js`, `model-menu.js`, `draft-keep.js`, `details-drawer.js`, `locales/{de,es,fr,ja,ko}.js`): 30 warm sessions / 8 active DOM cap, `React.memo` sidebar rows, `3 s` timestamp bucketing, `90 ms` hover prewarm debounce, `earlierPage` fast-skipping (`history-data.js`, `group-log.js`), normalized `file:///` Markdown links, and additional UI locales.
- **20,000-Char Bidirectional Soul Sync** (`src/host/soul-sync.js`, `src/host/chat-index.js`): injects incremental cross-surface updates (`<= 20,000` chars total, `<= 6,500` unclipped/msg) at `agent/pre-step` (`step === 1`). Because DSH `agent/pre-step` `decision.messages` carries only the newly claimed turn-entry input appended after all `1..N-1` historical messages, prior-turn Prefix KV Cache remains intact. Uses word-bounded `@BotName` matching and persists watermarks via `rt.save()`.

### 1.4 Privacy Gate, Storage Hygiene & Parameter Adjustments
- **Local-Only Diagnostic Privacy Gate** (`src/host/diagnostics.js`, `issue-report.js`, `goal-skills.js`, `skills/report-ds-bot-issue/SKILL.md`, `update.js`, `dsh-update.js`, `privacy.js`, `src/client/feedback.js`): disables public GitHub issue creation (reports saved locally under `<home>/logs/local-issues/`) and defaults `updateCheck` to opt-in (`config.updateCheck === true`).
- **Automated `state.json` & SQLite FTS5 Maintenance** (`src/host/state-gc.js`, `src/host/chat-index.js`, `src/host/usage.js`): enabled in both desktop and CLI modes (disable via `DSBOT_DISABLE_STATE_GC=1`), externalizing `>512 B` segment notes to `part-notes/`, pruning orphan `works`, running passive WAL checkpoints, and trimming `>14`-day sealed colleague index rows above `450 MB` while preserving 100% of `own_messages`.
- **Memory & Computer-Use Defaults + Optional Policy Hooks**:
  - `src/host/memory-entries.js`: increases `MEMORY_LIMITS.entry` from `300` to `1,000` chars.
  - `src/host/computer/index.js`: retains upstream `'background'` default level, with optional `DSBOT_DEFAULT_COMPUTER_LEVEL=off` override for headless-strict deployments.
  - `src/host/gate/{core,dsbot-host,reading-plan}.js`, `cursor-policy.js`, `opencode-opening-policy.js`, `native-terminal-review.js`: optional workspace policy-gate hooks; strictly dormant (`no-op`) unless explicitly configured via `DSBOT_POLICY_GATE_CONFIG`.

## 2. Optional Local Desktop Packaging Layers (Kept Separate Per Upstream Rule #1)
- Upstream `CONTRIBUTING.md` Rule #1 states: *"Build on DSH; never patch it."*
- Optional standalone desktop shell files (`optional-electron-shell-patches/`: `main.mjs`, `start-window.mjs`, `preload.cjs`, `host-process.mjs`, `host.mjs` for Windows native `runtime/node.exe --max-old-space-size=12288` 12 GiB Host support with graceful Electron fallback, plus hardened `ds-bot:local-file-action` Electron IPC for the v18.34 local file-link right-click menu) and optional DSH bundle tweaks (`optional-dsh-runtime-patches/`, complete with all sibling modules and zero `.orig` backups) are isolated outside `ds-bot/`.
- Exact DSH runtime cache/decode/safety adjustments relative to upstream DSH baseline:
  - `patched-agent-loop`: cross-audience `report_to_user` synthetic assistant projection + v18.33 `unifiedBrain` room-to-`human` audience unification in `job-audience.js`, and null-safe `message.source ?? {}` continuation replay in `index.js`.
  - `patched-dsh-sandbox`: Windows `ERROR_NO_UNICODE_TRANSLATION` (`0x459`) `execve` guard & UTF-8 environment hygiene.
  - `patched-dsh-tool-fs-search`: Windows `EINVAL` drive/named-pipe exclusion & bounded candidate fallback for `glob`/`grep`.
  - `patched-session-persistence-jsonl`: `COLD_LOG_MEMO_MAX_ENTRIES` `2 -> 4`, `ZSTD_DECODE_YIELD_INTERVAL_MS` `500 ms -> 15 ms`, plus `sessionDirCache` directory lookup memoization.
  - `patched-session-query`: `SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE` `1/5 -> 6`, `SESSION_QUERY_MAX_CACHED_COLD_EVENTS` `4,000 -> 8,000`.
