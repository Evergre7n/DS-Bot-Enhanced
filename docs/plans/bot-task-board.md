# A task board for the Bot team

The person who delegates work needs to see when a Bot accepted it, what remains, and which result is ready to review. A successful send establishes delivery. The receiving Bot registers the work under its own identity. The original issuer reviews a peer submission. The owner of a user assignment may also mark it complete once it has verified the result and recorded the evidence. The history distinguishes these actions.

## Continuing an assignment

The host checks for eligible work after startup recovery, when the board changes and while idle. Reading scores, registering tasks and displaying reminders are local operations. An actual continuation or review can use the assigned Bot’s configured model. Keep the desktop open to let the host run.

The owner can call `nextTask()` to inspect the current turn. A new claim waits for pending input, approval and active tools. The host checks the card version, owner, recipient and priority at consumption. A message that arrives at that boundary keeps its own identity. The task face still shows the title, owner and progress. Open its details to see the next action or the reason it is on hold.

Use `block` with a reason, `waitKind`, `releaseWhen`, `reviewInMinutes`, and either `blockedIndexes` or `allSteps`. Use zero-based indexes. A missing condition requires review. A review deadline by itself cannot clear an approval or external condition. The Bot can continue a separate step while some steps wait. A failed run with a verified host marker can go back to the issuer for a decision while the original task remains blocked.

Submit evidence for the current delivery. For peer work, omit `complete` and let the issuer verify the result. The owner sees the submission rule in the card details and after the last checklist step. An issuer can review a matching delivery from an earlier part of the owner’s own chat. An ambiguous part, missing evidence or changed version calls for a fresh check. Never infer receipt from a stop notice.

### Local routing and earlier assignments

The private board directory can contain `board-routing-v1.json`. Its version is 1. Each entry in `leaders` identifies a `botId`, a `leaderId` and their shared `sectionId`. Configure only confirmed relationships. A coordinator receives progress counts and a reason category. It cannot read the card or approve a delivery on another Bot’s behalf. Unavailable, frozen or unconfigured coordinators leave the assignment pending.

Each entry in `approvals` binds an existing card `id` to the exact `version` computed by the host for that card. Validate the original instruction, delivery, current authorization and dependencies before preparing an entry. A title match alone is insufficient. Older work stays available for manual review without a matching entry. The host rechecks local permissions on use. These settings belong to the local profile. Distribution packages contain no team mappings or approvals.

### Retained startup context

Some engines retain a startup note in the next-step queue. The host can resume eligible work only if the engine explicitly reports no runnable input and every queued entry matches the retained note format. It checks session identity, permissions and new arrivals again after the write. If another message arrived, the host withdraws only its own request. The original note stays in the queue.

A worker may record a final receipt after a review starts. For new assignments the host can carry the claim forward across that one write if the exact submission and its dependencies still match. Changes to the assignment or its evidence invalidate the review. Older assignments keep their individual approval checks.

An interrupted turn without a confirmed input stays in recovery. Check the original conversation and its delivery history before requesting a retry. Reading the board does not wake a Bot.

### Continuing work in a private conversation

Send **继续**, **请继续**, **接着做**, **继续处理**, **继续工作**, **继续执行** or **continue** to resume a conversation. The host matches a registered assignment using its original input, conversation, owner and turn. It can follow the most recent interruption even if the owner has other work. A time snapshot or a model selection notice does not change the recipient. A scheduled check or a peer reply can resume in the same conversation without creating a new order.

For peer work, the assignee verifies the saved steps and checks for side effects before using resume. The original Bot retains review authority. A pause, a cancellation, a waived dependency or a pending decision still applies. The host will not skip a retry that ran a tool or returned a business result.

A retry that failed before it produced output or called a tool can be traced back to the interrupted turn. The host verifies who sent the retry and checks the intervening events. A stop, a separate message or an executed action prevents this shortcut. For an interrupted scheduled conversation, resume in the same session without creating another schedule or choosing an unrelated task.

### Continuing after successive shutdowns

A host shutdown can interrupt the same private assignment more than once. For an open assignment on the current part of the conversation, verify the issuer, original request, outstanding work and each interrupted turn. Check that the board has the corresponding admission and the most recent block came from the host. User controls, external holds, unresolved tool outcomes, missing authorization and another claim on the same input prevent automatic continuation.

Persist the session before scheduling. A continuation refers to the same assignment and the last interrupted turn. An older continuation already read for this assignment cannot consume the current one. At intake, check the owner, receipt and card state again before model execution. Preserve the earlier receipts, checked items and review rights on the same card. Only the original issuer can accept the result. If the record cannot be verified, retain the checkpoint for review.

### Returning to an interrupted revision

A return request has its own message ID on the same card. When a person asks to continue, match the last run with the return command, the rejected version and the original message in that private chat. Keep the checklist, issuer and review rights. A pause, cancellation, pending recovery or unresolved external condition still applies.

On startup, a saved optional-reply request can finish without another turn if the board, the message ledger and the original turn all agree on the returned version, its replacement and the issuer's acceptance. A successful submission tool result and an acknowledged session write are required. Recheck the evidence after the write. Preserve unrelated inputs and work still awaiting a result. A delayed request for a submitted revision may report the pending review, but only the issuer can accept it.

A late recovery request can refer to a revision the same Bot already resumed and submitted in a later completed turn. The host checks the recorded interruption, the owner's resume and submit receipts, and the exact delivery. A matching submission stays with its reviewer. Changed instructions and conflicting receipts still require inspection.

### Correcting an incomplete wait

Use `waitKind: dependency` for a required child and pass its exact `afterTaskId`. Use `external` for an outside condition. When an old whole-task hold lacks the child ID, the owner can inspect `waitRule` on the original card. To correct a misclassified hold with no outstanding required child, use `block` in the same session with `heldSince` from `blockage.at`, the same reason, release condition and scope, and a future review time. An external hold still needs a verified outcome on `resume`. User and approval holds need the user's decision.

### Confirming a peer reply

Put the submitted summary first in the final answer. Some adapters lead with the task identifier and a submission receipt, then quote the exact summary in a separate, labelled paragraph. For a peer assignment the board can bind that form to a single task. The final write verifies the task, current conversation and withdrawal state again. If a reply cannot be confirmed, the draft stays available for verification. Only the original issuer accepts the result.

A one-way progress report can reference its active parent without creating an additional dependency when the sender explicitly sets both assignment and requires_reply to false. Updates for an existing review also need a single matching child and the original private delivery record. A new action, an approval request or an ambiguous update keeps its normal intake checks.

### Reading progress

Expand the required subtask count in the parent details to see when the owner and the subtasks last made progress, when a result was submitted and accepted, and when an issue was reported. The count includes dependencies outside the visible page. Adding a child, returning a submission and updating an optional dependency do not refresh the parent inactivity clock. Historical delegated reviews have a separate attribution. They grant no authority over future submissions.

### Stop notifications and interrupted requests

A stop notice records why the previous turn was interrupted. When it arrives alone, the platform returns a receipt without asking the model to act. Send a separate assignment to request new work. Independent user messages keep their own intake and approval checks.

A resumed request can have a new message ID. The board verifies its original registration, session, read receipts and resume event before routing a later failure to the original issuer. The issuer can schedule a review or refer the blocker. A failed handoff does not grant permission to repeat the work. An older assignment still needs approval for its current version.

## Choosing the next task

Each Bot records an initial rating at registration. Both axes are whole numbers between 0 and 100. The low, normal, high and urgent presets start at 20/15, 50/40, 80/70 and 95/95. An explicit user prefix such as `[urgent]` or `【紧急】` selects an initial preset. Other text keeps the ordinary preset. The owner can refine the two numbers with `task_board score(id, importance, urgency)`. A user override takes precedence on its own axis until the user clears it. The priority menu applies both numbers together. A rating change leaves progress and the delivery history intact.

The score is 0.6 × importance + 0.4 × effective urgency. Effective urgency is the higher of the base value and a deadline floor. The floor rises from zero at seven days to 50 at 72 hours, 75 at 24 hours, 90 at six hours, 98 at one hour and 100 when due. Between these points the board interpolates linearly and rounds the floor down. A message expiry only governs delivery. Computing a score does not write the task file or call a model. Equal scores use the earlier deadline, earlier creation and then the stable card identifier.

The default board sorts within each lane. In the review lane, decisions awaiting the user stay together at the top. Closed work keeps its historical order. Display-only sorting by deadline or recent activity leaves execution unchanged. The compact task face retains the title, owner and progress. Expand the score in the details to see adjustments.

The receiving Bot can read the eligible queue using `task_board list(scope="next")` in the same session and room. The host selects the highest eligible score for the next step and supplies the selection in task context and tool results. It retains the current step through a priority change. A saved step, a block or a completed handoff allows the next selection. A change in score leaves running commands and queued messages intact. Earlier work can participate on a fresh assignment for the same audience when a verified turn reported progress and left concrete checklist work open. A new rating alone cannot start a turn.

Unregistered, paused, blocked, closed, isolated, unconfirmed, background and review tasks stay out of ordinary step selection. A task waiting only for required children cannot take the next step. A Bot must still use the original conversation for evidence and the original issuer for peer acceptance.

The receiving Bot can send both rating values with its first plan, progress update, step, block or submission. This saves a separate tool call. The board verifies the same identity and scope as a score action. The work and rating are committed together. If either fails validation, both changes are discarded. A delayed duplicate step cannot roll back a newer rating.

A step receipt for a different card cannot release the current step. With concurrent tools, the selection stays on the active card until all tracked calls in that turn have returned. The next safe selection checks eligibility again, including tasks that became available after the prompt. This also applies to local agents that only see tool results between prompts.

## Returning to a review

In a private chat, a new user message may interrupt the model while it is checking a submission. Once the user turn and any earlier queued work have finished, the original reviewer can pick up the same delivery. It competes with other eligible work under the usual 60/40 priority rule. The reviewer must check the delivery again. Restoring the review does not count as progress, acceptance or a new assignment.

The host checks that the earlier turn had only read the card, with every tool result accounted for. A change to the reviewer, conversation, delivery, authority or dependencies invalidates that claim. An explicit stop remains in effect. The board does not replay a write or a tool call whose outcome is unknown.

After a restart, the host checks unfinished private reviews against the earlier session events. A foreground interruption requires the matching user turn. A shutdown requires the matching saved turn. Missing or conflicting evidence leaves the card in review. If a session read fails, the next ordinary message to that seat gives the host another opportunity to check the receipt without a separate model call.

## Completing a user assignment

When a Bot finishes an assignment from the user, it may set `complete: true` in `task_board submit`. The board checks the same evidence, checklist and required child results as an ordinary submission. A pending `message:next` proposal stays open until the matching final message is recorded. Omitting the flag leaves the result available for user review.

For existing submissions, use `list(scope: "completions")` in the original scope, then `get(id)`. Only when `canComplete` is true and the original requirements are met, call `complete(id, deliveryId)` with the exact delivery ID or the short `reviewRef` returned by that lookup. The reference is scoped to one session, Bot, task and delivery. A stale or mixed reference cannot close the card.

A completion has its own timeline event. It does not record user acceptance or authorize another action. The user may request a revision from history with a reason. A successful dispatch reopens the same card. Earlier versions and their evidence remain available. Replies, reminders and the age of a card never complete work. The original issuer reviews peer assignments with `list(scope: "reviews")` and can look up closed work with `list(scope: "history")`.

## Independent assignments in a busy chat

An independent private assignment uses its own turn. The recipient registers it once against the original exchange. A request to prioritize the message changes its position in the queue. User messages, equal-priority work and single-flight providers can still delay it. Check the card for receipt and the recorded outcome for any stop instruction. Follow-ups to the same assignment can still steer the current turn.

## Replacing a request or asking for rework

Use `rework` with the current delivery ID and a reason of up to 6,000 UTF-16 units. Keep the reason focused on the problem and requested changes. The board preserves an overlong draft while you edit it. The host rejects an overlong reason before creating a command or sending a message. This action sends the request on the same card. Check `reworkSent` and `receiptSaved` separately. A missing receipt calls for verification with the recipient before further action. Sending a second message can duplicate the order.

With `supersede`, the host remembers the unread requests present before preparation and checks that they are still queued when it enqueues the replacement. A request read in the meantime stays with its recipient. A later arrival keeps its place.

A priority reminder that identifies a queued request can continue the original card only when the two private participants, single request reference, signed operation and count range match. An explicit new assignment, ambiguous match or change of scope retains normal intake. An accepted original cannot be run again by replaying its reminder.

For old cards, the board checks the sender’s delivery receipt, original acceptance, pickup order and absence of separate progress or dependencies. A confirmed duplicate remains searchable by ID and links to the accepted delivery. Its stored events and status are preserved. Only the displayed phase, active counts and requests for missing reports change. If proof is incomplete, the card stays separate.

An active parent can report `stoppedRequired` to the issuer for visible requirements that ended or were cancelled. Read the dependencies on the parent card. If another delivery has satisfied the requirement, the issuer may use `waive` with the child ID and a reason. A new message never counts as acceptance or a waiver.

## Notices that were registered as tasks

A waiver removes a dependency. The task remains open until an explicit decision. In a private conversation an issuer may also identify the handoff as a notice that requires no submission. If the title, issuer waiver and final owner update agree and there is no active run, delivery or outstanding work, the user can check the original message in the confirmation column. New activity supersedes that hint. The host derives this view without rewriting the task.

Step and progress outcomes can contain up to 2,048 UTF-16 units. A submission summary can contain up to 6,000. Keep the summary short and put the details in the evidence. The host checks the summary before loading evidence and checks again before saving.

For message-only submissions, the owner supplies an outcome. The board recognizes a small set of stand-alone receipts and the reserved pass marker. It checks the summary and the cited replies. A task title or criterion can explicitly ask for that exact receipt. A one-word verdict or a number can be a real result. Interrupted assistant messages and messages that invoke tools cannot serve as final answers. Older submissions stay on the card with their original review rights. Receipt-only summaries with message evidence carry a warning in the detail view.

A request such as “请签 SIGN PACK-27” asks for a decision on a specific item. The board records that work when the request comes from a supported source. The item may appear in inline code. Instructions inside a quotation, a receipt such as “请签收”, and an example of the format do not establish a signoff task. A reviewer can decline the request. Registering the card cannot sign the item or approve a delivery.

In a Bot progress report, an archive count can start with the same word as an instruction to archive files. Check the original numeric change before setting aside that field. Keep explicit assignments and instructions elsewhere in the message, including requests for a signoff decision. This applies to private requests and addressed room messages.

Bot notices can contain measurements and suggestions for a third party. The board checks the sender on both group delivery passes and uses the same intent rules for private Bot messages. It only discounts the reported clause. An explicit assignment, a separate follow-up or a direct instruction to the recipient still counts. The stored text and any prior review decisions stay intact.

## Replies and deadlines

A pending conclusion can use the next reply as evidence only while the original request still owns the reply. If a different sender or request takes over, the Bot can submit a verified file or a message from the original assignment. It should keep unrelated results out of the reply. A separated historical reply can support the original request when its opening summary and both submission receipts match. Only the original issuer can approve it.

The board can recognize a direct instruction to lead a dated deliverable. A previous instruction needs confirmation before backfill. A task title with an explicitly labeled date, time and Beijing time zone supplies a default due date. Editing or clearing it takes precedence. A dispatch expiration only limits delivery.

## A single deliverable

The board keeps one card per deliverable. A request to diagnose, repair, package and verify a change belongs on one checklist. Explicitly independent deliverables get separate cards. The source message and goal key allow a replay to find its existing record. Additional requirements extend that record. If several cards could match, the Bot asks which one to continue.

For example, a user asks the lead to fix an import failure. The lead assigns a separate compatibility review to another Bot. That Bot registers a child card and submits evidence. The lead reviews the child. Acceptance advances one checklist item on the parent. The user still reviews the lead's final delivery. A required dependency must pass or its issuer must explicitly waive the requirement and record a reason.

## Intake and execution

- The draft editor keeps text local through preview. Confirming a dispatch creates a pending offer and calls the ordinary authenticated message channel with a stable request ID.
- Formal peer requests can set `assignment` and `task_parent` on `message_bot`. In groups, a lead and its explicitly named collaborators receive linked work. Separate assignments stay independent. Ambiguous responsibility requires clarification.
- The intake rules inspect the current request, excluding quoted messages, status acknowledgements and routine schedules. They recognize common Chinese and English requests, including requests for a written investigation result. Use the board or explicit tool fields for unambiguous assignments.
- Numbered requests can specify a delivery in a later item. For example, a request to compare two batches can end with a numbered requirement for a comparison table. The host reserves one card and the receiving Bot reads and registers that card before starting. A group assignment still requires an actual mention. A title, number, or quoted command alone carries no authority.
- Each receiving Bot invokes its own scoped `task_board` tool before transmitting a recognized task to its provider. Existing host policy checks still apply. The receipt must identify the correct saved card. The host binds the source and execution turn before work starts. A pending registration blocks host tools as well as the first native business request. The host can return a fixed clarification without starting a model.
- A refused or stopped offer shows a reason. An unverified local adapter or unavailable registration tool leaves work pending. A receipt write failure after a send is reported separately. The board does not automatically resend tasks.
- On a normal wake a Bot may inspect unresolved linked work and explicitly confirm backfill. A short instruction to conclude a named task or to start an approved delegation also creates a card. On a fresh private assignment, a Bot can receive up to three message references for previously unlinked handoffs in its own supplied context. The owner verifies that each one is distinct and unfinished before using `backfill` with `confirmed=true`, `record_kind=message` and the original `record_id`. No reference starts execution or creates a card by itself. The board never wakes every Bot to reconstruct a team's past. Existing group tasks, group to-dos, background jobs and schedules keep their original controls.

A saved turn may still be waiting for startup reconciliation. The board matches the saved session, owner, turn, start time and source before presenting **Recovery unverified**. This user view reads a small index of the existing startup records. It leaves the task ledger, inbox and approvals intact. An interrupt or continuation on the card supersedes the hint. This includes a manual resume verified against the current version of that card and the same owner session. The queued request is still checked separately.

For a single private restart request, the owner rereads the original card. The interruption and delivery must match that session. A later submission requires a host block followed by owner resumption or a turn log proving that the previous run ended before submission. If the Bot instead submitted in that turn before shutdown, the log must contain a successful task_board submit call and result for the exact task, turn, call and delivery. Missing, ambiguous or conflicting evidence keeps the replay guard active. A failed attempt before a corrected submission must have its own tool error receipt. Its call ID cannot be reused, and that failure must precede the durable submission. A verified recovery uses the original reply route to return only the card number and status. The issuer retains acceptance authority.

An explicit assignment or child link from the sender takes precedence. For inferred work, a report of completed work, an informational alert or a handoff of an existing verdict has no independent deliverable by itself. A separate instruction can still follow a report. For a multiline user assignment the first instruction can supply the title when the first line is background.

If a submit attempt hits a blocked card, the owner checks its state and explicitly resumes it once the blocker is cleared. A repeated submission during review leaves the current delivery with the issuer. Neither condition grants completion or approval.

### Shared queues and restarts

A private request may already be in the inbox when the board first starts. If its first normal admission creates a card, the card keeps the original delivery expiry for reference. This date limits delivery only. It cannot set a task due date, extend the original delivery period, or override an existing card.

A Bot with a busy private conversation can receive a group assignment in the same session. The group waits for that member until the relevant call is consumed and the work settles, or the member withdraws. Only the same room and recipient count. A different call queued in the same room cannot replace an explicitly requested report.

A continuation may reuse the original exchange ID. Its earlier interrupted turn does not acknowledge the pending continuation. Preserve the unread reference while the verified message is in the receiving session. Older installations can lack this reference, so the status check can match the original recovery record against the current inbox without scheduling a replay. Taking the message clears the unread count and continues on the same card.

A shutdown can persist the session before the board receives its final event. At startup use the same session snapshot already loaded by recovery. Verify the saved turn number, start time, sequence and owner. At a later normal wake, check only missing closeouts in that owner and room. Match the last bound input to exactly one message between the start and a disposal end. If an open card has no newer activity, record the block without advancing its last progress time. Keep controls, owner decisions and newer runs intact. Verification never schedules work or sends a message.

## Reporting at the end of a turn

For every supported route, the receiving Bot uses its scoped `task_board` tool to read each card before it registers the task. An incorrect or missing receipt stops intake. A successful read records `checkedAt` in the execution record. An internal closeout checks the bound execution after a normal completion, including turns where the model did not call any board tools. It cannot manufacture progress, evidence or approval. An old completion cannot overwrite a newer execution.

An unfinished card with no progress shows `reportDue: "progress"`. A finished checklist or a pending conclusion without proof shows `reportDue: "delivery"`. The owner can use `step(id,index,outcome)` for an item or `progress(id,outcome)` for other verifiable work. Progress alone cannot clear missing delivery evidence. A blocker requires a reason. The Report needed filter excludes paused tasks and pending control requests.

The next normal turn for that Bot includes only task IDs and the type of missing report. It includes at most six IDs plus a count. When more reports are due, the next normal turn starts with the first omitted ID. This position stays fixed within a turn and is scoped to the Bot and room. Use `list` to find the rest and `get(id)` to check each task. Permissions are checked again. A scheduled check does not receive private reminders. On upgrade, a missing completion check requires the same session, turn and input followed by a successful end event. No extra model call, business replay or automatic approval is involved.

For a text delivery, begin the reply with the submitted short summary. The board accepts an exact first paragraph with limited layout changes, including inline code, bold labels, list markers and spacing. It checks identifiers, values and the start of the conclusion. A later occurrence in an unrelated answer is insufficient. A supplemental explanation may follow. The owner, session and message reference must still match.

For a short private request to send one result, the Bot can use submit directly after its own automatic read and registration. It still has to supply evidence. A request with a checklist or required children keeps the usual progress checks. A short Bot report consisting entirely of status fields remains informational unless the sender explicitly assigns it or asks for further work.

An ordinary private notice with requires_reply set to false travels independently of work awaiting a reply. A real assignment or follow-up retains its normal intake. An overdue handoff and a board submission have separate lifecycles. For a late retry the host verifies the original envelope, run, accepted delivery and any outstanding work before it can suppress the duplicate.

A permitted assignment to a physically isolated recipient stays separate from the sender's parent task. The board checks group membership and the sender's authority on access. The issuer sees a limited view and must review the result through the authorized channel before explicitly accepting that delivery. The board grants no new messaging rights.

For an older private submission left pending by that formatting change, use the owner's next normal wake to check its original turn in the same session. Require the original input, an explicit submit call with the identical arguments, a successful receipt, a unique final message and a completed turn. Leave ambiguous, changed, interrupted or inaccessible records for the owner. Recheck the proposal and current card before writing the original message reference. Keep the original file metadata and require the issuer's review. No wake, message replay or automatic acceptance is involved.

An issuer receiving a matching private reply can open the original card with `task_board get`. This link is available only during the live reply, for one unambiguous first submission in the same conversation. It carries no evidence or approval ID. The issuer checks the criteria and evidence and uses the current delivery ID to decide. Revisions and ambiguous replies remain available through the board. No message is sent and no Bot is woken by the link.

## Progress and controls

Bots report steps with outcomes, blocking reasons, recovery and submissions. A child counts as one required step until approved. Without a checklist the face shows the current stage. The last progress timestamp changes with actual work. Editing notes or sending reminders leaves that timestamp alone.

The owner can edit priority, due date and notes. Dispatch, reminder, return, pause and cancel are separate actions. If an active run cannot be safely stopped at card scope, control remains pending until the executing Bot records a checkpoint. A request never clears another card, a Bot's inbox or the whole Bot. A resume releases the card's hold.

Submission requires a summary, completed items and verifiable evidence. A Bot can use `message:next` to cite its next matching final conclusion. A failed or interrupted turn cannot supply this proof. A return requires a reason and a confirmed send, retains prior evidence, and reopens the same card. Each action has a separate identifier so a later reminder cannot replace a queued return. Acceptance is bound to the latest delivery ID. A chat verdict must name the card or respond directly to that delivery.

## Scope and storage

The authenticated owner can see the whole team. Bots see work they participate in. A group view is scoped to its own room. Cross-scope dependencies expose only necessary progress. A background report in a shared session is returned to the group only after checking the task, its owner, the originating room, current membership and isolation settings. File references are checked against current workspace permissions and the recorded file identity. Message evidence must resolve to its recorded session and author. Missing references show as unavailable.

The host serializes writes to `task-board-v1.json` and a matching `task-board-v1.json.delta` file in its Bot data directory. The storage owner is checked again during replacement. The board keeps submission history and original references. Closed cards are collapsed by default and remain searchable. Back up the Bot data directory together with the session store. A downgrade can leave both files in place for a later upgrade.

On Windows both the full snapshot and its delta use the same bounded file replacement path. A retry reuses the flushed draft and checks both ownership and the current generation. If the reader remains active beyond the retry budget, callers see the failure, the last committed revision stays visible, and the next command can retry.

The tray's optional wait for idle yields to a user message or a question reply until the Host seals its exit. Peer work remains queued during the wait. Cancelling reopens the original queues with their retry policies intact.

## Supplemental evidence in a private assignment

A private Bot request with an explicit merge heading, one task ID and a direct instruction to combine the evidence can continue a child task. The original requester, recipient, session and request must match. The board commits the extra message at intake, rechecks the task and its parent, and keeps the original checklist and reviewer. A separate assignment, a stale session or an ambiguous reference cannot use that shortcut.

Older pairs are linked for the user only when the sender receipt, both private requests and shared file evidence agree. The board keeps both submissions visible for review. After each delivery has a matching issuer approval, the default archive shows one entry. Details retain both sets of evidence. No stored review or assignment is rewritten.

Clock and memory snapshots and skill catalogs have known host formats. They can accompany a task without changing the reply recipient. A competing business message still invalidates a pending reply. A delayed recovery of an already submitted task must match the interrupted turn and the recorded submission.

## Interaction and performance

For a checklist in the same conversation scope, the owner's `plan`, `step` and `resume` responses include the saved zero-based `openIndexes`, a preview of the first open step and a count of unfinished required subtasks. A step response also identifies the checked step. Each preview is limited to 96 Unicode code points. These values come from the committed card, so the Bot needs no extra read to see what remains. Subtask acceptance still belongs to the original issuer. The block on checklist updates applies in every view of a blocked task.

When a user opens a private assignment interrupted by the Host, the detail view checks that Bot's live inbox for a recovery request from the same issuer with the original exchange ID. A match adds a hint for that snapshot only. This leaves the board counts, queue, card and review decisions unchanged.

Startup workers check whether a session is still available after yielding to the UI. For sessions at the same priority, work interrupted by the last exit and pending deliveries take precedence over the number of retained records. The Host can use one history read to identify a request and check its outcome. This ordering leaves the task status and the authority to accept results unchanged.

The intake parser trims separators from the ends of a message. When it splits goals and steps, it checks for a delimiter at the line or word boundary. This avoids repeatedly searching the same whitespace when a long paste contains blank lines.

The sidebar opens a team board or compact list. Conversation shortcuts narrow the scope. Faces contain only title, owner and progress. Filters, details and review controls carry the remaining information. Overdue, stalled, blocked and review counts are passive. They produce no messages or model calls.

The host publishes compact rows and a version. Badge reads do not include card bodies. Chat updates reuse unchanged roster rows, and bounded history caches evict older content. Inactive conversation panels release retained data over time. Drafts, mid-scroll panels and pending submissions receive separate protection.

A board version belongs to one storage generation and one view. Clients that opt in receive the latest row for each changed card, including affected parents. Up to 128 revision steps are retained by row index. A missed base, scope change or larger patch triggers a full refresh. Reads of an unchanged board keep the same card references. Background tabs suspend polling. A slow read has a 60-second deadline independent of the refresh interval.

The detail view reads at most 40 events, four deliveries, 20 requirements and 24 dependencies per page. It checks visibility before counting or slicing, and gates acceptance on the most recent delivery. For Bot calls, `list` returns up to 48 open cards. When the last row carries `next`, pass its `after` value to the next `list` call. Access is checked on every page.

An unread peer request can expire before intake. New requests carry their actual inbox expiry in the detail view when the sender or platform sets one. The due date controls deadline displays separately. The existing receipt, stop and expiry rules still apply. Several expirations in the same sweep share one write per recipient and reason.

A host preparing to quit waits for board writes and any follow-on work they enqueue. It checks for changes across two observations. Disposal keeps the storage lock through the last accepted write. Group messages can prove a pending conclusion only in the original turn or its final reply before another turn starts.

## Reading the current state

A registration receipt puts the task in Registered. It enters In progress after work starts. When a completed turn owes progress or delivery evidence, the board shows Report needed until a valid update arrives. An unconfirmed pause or cancellation stays in Awaiting confirmation. Only nonempty auxiliary columns appear. These display decisions leave the underlying task history and authorization rules intact.

Private assignments can include a separate reminder of up to two unresolved submissions that the same Bot issued at least 30 minutes earlier. A rotating cursor covers the issuing Bot's own tasks. Each issuing Bot shares one six-hour cooldown across reminders during the session. After 24 hours, the submissions remain available through list and on the board, without an automatic reminder. Ordinary questions, schedules, replies, group turns and background tasks cannot trigger this reminder. It creates no turn, transmits no new message and grants no permission. The issuer must still verify the work and use the exact delivery identifier. A delivery may be valid even when its linked acknowledgement arrived earlier.

Stopping a room round explicitly prevents a late assignment from reaching a member. Closing the application preserves resumable work. The host coordinates group writes with the normal store lock and drains in-flight group activity during shutdown.

## Follow-up requests and older tasks

When the owner has one active task, a new assignment can create a required child. The host checks the current version while reserving the new task. If the original is already awaiting acceptance or accepted, a new request without an explicit parent starts separately. An explicit parent must still be eligible. A stopped or paused task cannot grant permission to send.

A previous execution with a known message and turn but no intake receipt, closeout or subsequent owner progress appears as Closeout unverified under Awaiting confirmation. The owner can reconcile it during a normal turn. Opening the board does not wake an agent or change the original record.

A Bot may receive many delivery replies without a new user message. During a private review the host can point the issuer to earlier user assignments that may need backfill. It requires a matching sender, session, input and pending delivery, and rechecks those conditions after looking up existing cards. Only message identifiers from the same conversation enter the reminder. The receiving Bot confirms that the original work is still open before recording it. The reply and the earlier task keep separate review rights.

When an owner manually resumes a blocked card in a later turn of the same session, the host associates that version of the card with the new turn. An error or abort marks the card blocked and preserves completed steps. Progress from the same turn keeps the association. A later edit, a different session or a linked background job prevents that error from overwriting newer work. The original registration and reply destination stay intact.

After startup, the board also flags an older manual resume for confirmation if it followed a host interruption or a recorded owner blocker with a matching closeout and left no later activity or linked work. This label is visible to the user. The stored state stays unchanged until there is new evidence.

A private continuation can name an interrupted delivery by its original request key. The host checks the current sender and recipient sessions, the exact request heading, the work label and any branch marker. It requires one earlier request and one eligible primary card. A reference elsewhere in the message or a similar title is insufficient. An explicit new assignment or an explicit parent keeps its own reservation. A timestamped restart handoff with a numeric range also needs the original target as its first work label and matching start and end counts.

The receiving Bot checks the original card with its own tool before continuing. A successful handoff adds the new message to that card. Replaying the saved message retains the first registration, including after a restart between recording the addition and starting work. An existing blocker still needs an explicit resume. A delayed request for work already submitted or closed cannot reopen the delivery. Other eligible assignments in the same batch can proceed.

In the user view, a pair of older private cards with the same verified handoff may share one place on the board. This requires an earlier host interruption superseded by a submission or matching evidence files from the same workspace. Both records remain accessible by ID and in task details. They keep their own histories and issuer decisions. A conflicting change such as a return, a separate deadline or a new dependency brings both back into view. If the host cannot check the original exchange, it displays both records separately.

A workspace file can be referenced with file:reports/result.md, a plain path, or a local file URL. Each entry is checked under the same session and workspace rules. The host records file identity and metadata. A health endpoint alone can support a health check. Other work needs the delivered result, such as a file or a conclusion message. Past submissions remain available for the original issuer to review. The host does not contact links.

## Verification

Run the board, delivery, interaction, history and compaction tests on an isolated profile. Start the test server with a disposable data directory and `DS_BOT_NO_SYSTEM_ACCOUNTS=1` to disable the native Antigravity account watcher. Run `dev/smoke.mjs` against the local mock provider. Check the authenticated channel, the receiving Bot's tool calls, refusal before registration, duplicate dispatch, evidence, return, stale approval and final approval. Verify the same admission sequence on every enabled adapter before rollout. Include membership changes, control checkpoints, restarts, ordinary chat, long conversations and repeated switching. Keep performance measurements separate from claims about a particular user's live machine.
