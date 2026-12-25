// Local runtime patch (not part of upstream Fei-Craft/DS-Bot plugin; see MODIFICATIONS.md).
import { completedDirectStep, directProviderTerminal, finishedDirectAttempt } from './completed-direct-step.js';


import { concurrentDirectHistory, hideConcurrentSurface } from "./direct-overlap-history.js";

import { FailedHumanHistory } from "./failed-human-history.js";

import { InferenceAudience, resolveJobNotice, isAttachedToolFeedback } from "./job-audience.js";

import { LegacyScheduleNoticeGuard, archiveLegacyNoticeInbox } from "./legacy-schedule-notice.js";

import { Service } from "@deepseek-ai/cordis";

import { randomUUID, createHash } from "node:crypto";
import { promptRequestVerdict } from "@deepseek-ai/dsh-api-session-controller";

import z from "@deepseek-ai/schemastery";

import { brandString } from "@deepseek-ai/dsh-brand";

import { AgentModel, agentEvents, assembleContextFor, modelSelectionProjectionDefinition } from "@deepseek-ai/dsh-agent";

import { AssistantStreamAccumulator, BlockAssembler, LlmAttemptId, LlmError, createAssistantMessage, createDeveloperMessage, createSystemMessage, createUserMessage, errorChain, markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import * as llmCapabilities from "@deepseek-ai/dsh-llm";

import { appendPluginRecord, SessionLogOffset, SessionPreparation, ToolCallRecovery, canonicalHeader, headerEquals, interruptedTurnClosers, isReplacementSurfaceEvent } from "@deepseek-ai/dsh-session";

import { SessionPersistenceNotFoundError } from "@deepseek-ai/dsh-session-persistence";

import { assertNever, deepFreeze } from "@deepseek-ai/dsh-util-values";

import { createScope } from "@deepseek-ai/dsh-scope";

import { joinContextSections, renderContextSections, renderPrompt } from "@deepseek-ai/dsh-system-prompt";

import { ToolActivationError, ToolBatchExecutionError } from "@deepseek-ai/dsh-tools";

import { z as z$1 } from "zod";

// 按真实持久领取和 Direct 身份关联巡检恢复；不读正文，不按标题猜同一发生。

const DIRECT_VISIBLE_REPLY_MISSING = "DIRECT_VISIBLE_REPLY_MISSING";

function visibleReplyMissingError(requestId) {
	return { message: "The model completed without a visible reply.", code: DIRECT_VISIBLE_REPLY_MISSING, requestId };
}

function reasoningWithoutVisibleContent(content) {
	return Array.isArray(content) && content.some(block => block.type === "reasoning")
		&& content.every(block => block.type === "reasoning"
			|| block.type === "text" && typeof block.text === "string" && block.text.trim() === "");
}

function directColdTurnClosers(events, sessionId) {
	const closers = interruptedTurnClosers(events);
	const terminal = closers.at(-1);
	if (terminal?.type !== "turn/end" || terminal.data.reason?.kind !== "interrupted"
		|| closers.some(event => event.type === "tool/result")) return closers;
	const turn = terminal.data.turn;
	const start = events.findLastIndex(event => event.type === "turn/start");
	if (start < 0 || events[start].data.turn !== turn) return closers;
	const requestId = missingDirectReplyRequestId(events.slice(start + 1), sessionId, turn);
	if (!requestId) return closers;
	return [...closers.slice(0,-1), { ...terminal,
		data: { ...terminal.data, reason: { kind: "error", error: visibleReplyMissingError(requestId) } },
	}];
}

// Entry for both journal terminalization and the host's independent restart note.
export function missingDirectReplyRequestId(window, sessionId, turn) {
	if (window.some(event => event.type === "tool/call" || event.type === "tool/result")) return undefined;
	const claims = window.filter(event => event.type === "user/message");
	const responses = window.filter(event => event.type === "assistant/message");
	const checkpoints = window.filter(event => event.type === "plugin:ds-bot/direct-checkpoint");
	if (claims.length !== 1 || responses.length !== 1 || checkpoints.length !== 2) return undefined;
	const [claim] = claims;
	const [response] = responses;
	const [attempt, settled] = checkpoints;
	const source = claim.data.source;
	const data = settled.data;
	if (source?.kind !== "user" || source.via !== undefined || source.dsbotAdmission?.version !== 1
		|| typeof source.rpcId !== "string" || source.rpcId === "" || !claim.data.content?.length
		|| claim.data.content.some(block => block.type !== "text")
		|| response.data.turn !== turn || response.data.step !== 1 || response.data.message?.source?.kind !== "model"
		|| !reasoningWithoutVisibleContent(response.data.message?.content)
		|| !(claim.seq < attempt.seq && attempt.seq < response.seq && response.seq < settled.seq)
		|| data.version !== 1 || data.sessionId !== sessionId || data.originTurn !== turn || data.originStep !== 1
		|| data.bucket !== "human" || data.lane !== "public" || data.tools !== "not-started"
		|| data.state !== "settled" || data.submission !== "assistant-committed" || data.outcome !== "visible-reply-missing"
		|| attempt.data.state !== "attempting" || attempt.data.sessionId !== sessionId || attempt.data.id !== data.id
		|| data.originalInputIds?.length !== 1 || data.originalInputIds[0] !== claim.data.id
		|| data.originalRpcIds?.length !== 1 || data.originalRpcIds[0] !== source.rpcId) return undefined;
	return source.rpcId;
}
function scheduleDirectRecoveryIndex(events, sessionId) {

	const messages = new Map(), inputs = new Map(), checkpoints = new Map(), queues = { "next-turn": [], "next-step": [] };

	let turn, provider;

	for (const event of events) {

		const data = event.data ?? {};

		if (event.type === "session/end-seed" && data.inherited === true) {
			queues["next-turn"] = [];
			queues["next-step"] = [];
			turn = undefined;
			continue;
		}

		if (event.type === "model/selection") provider = data.provider;

		if (event.type === "turn/start") turn = data.turn;

		if (event.type === "agent/inbox/spliced") {

			queues[data.target]?.splice(data.start, data.removedCount ?? 0, ...(data.inserted ?? []));

			for (const message of data.inserted ?? []) if (!messages.has(message.id)) messages.set(message.id, { message, provider });

		}

		if (event.type === "user/message") {

			const message = data.message ?? data;

			messages.set(message.id, { message, turn, provider, claimed: true });

			const claimed = inputs.get(turn) ?? []; claimed.push(message); inputs.set(turn, claimed);

			for (const target of ["next-turn", "next-step"]) queues[target] = queues[target].filter(item => item.id !== message.id);

		}

		if (event.type === "plugin:ds-bot/direct-checkpoint" && data.version === 1 && data.sessionId === sessionId && typeof data.id === "string") checkpoints.set(data.id, data);

		if (event.type === "turn/end") turn = undefined;

	}

	return { sessionId, messages, inputs, checkpoints, pending: [...queues["next-turn"], ...queues["next-step"]] };

}

function assessScheduleDirectRecovery(index, input) {

	const source = input?.source ?? {}, sid = index.sessionId;

	let prior = input;

	if (source.scheduleRecovery?.version === 1) {

		const recovery = source.scheduleRecovery;

		prior = (index.inputs.get(source.previousTurn) ?? []).find(item => item.id === recovery.previousInputMessageId);

		if (source.kind !== "dsbot-continuation" || source.sessionId !== sid || !prior) return { blocked: true, state: "identity-unverified", originalMessageIds: [], requestIds: [] };

	}

	const roots = new Set(), requestIds = new Set(), seen = new Set();

	const resolve = id => {

		if (typeof id !== "string" || seen.has(id) || seen.size >= 128) return;

		seen.add(id); const entry = index.messages.get(id), message = entry?.message, s = message?.source ?? {};

		if (s.kind === "schedule" && entry.claimed) { roots.add(id); return; }

		if (s.kind !== "dsbot-continuation" || s.version !== 1 || s.sessionId !== sid) return;

		const direct = s.directRequest;

		if (direct?.version === 1 && direct.sessionId === sid) {

			requestIds.add(direct.id);

			for (const original of index.checkpoints.get(direct.id)?.originalInputIds ?? direct.recovery?.originalInputIds ?? []) resolve(original);

			for (const original of index.inputs.get(direct.originTurn) ?? []) if (original.id !== id) resolve(original.id);

		}

		for (const original of [s.scheduleRecovery?.originMessageId, s.scheduleRecovery?.previousInputMessageId]) if (original !== id) resolve(original);

	};

	resolve(prior.id);

	if (!roots.size) return { blocked: true, state: "identity-unverified", originalMessageIds: [], requestIds: [...requestIds] };

	if (source.scheduleRecovery?.version === 1 && source.scheduleRecovery.originMessageId !== (prior.source?.scheduleRecovery?.originMessageId ?? prior.id)

		&& !roots.has(source.scheduleRecovery.originMessageId)) return { blocked: true, state: "identity-unverified", originalMessageIds: [...roots], requestIds: [...requestIds] };

	const intersects = ids => (ids ?? []).some(id => roots.has(id));

	const facts = new Map();

	for (const saved of index.checkpoints.values()) if (requestIds.has(saved.id) || intersects(saved.originalInputIds)) facts.set(saved.id, { id: saved.id, state: saved.state, submission: saved.submission, tools: saved.tools });

	const controls = [];

	for (const message of index.pending) {

		const direct = message.source?.directRequest;

		if (direct?.version !== 1 || direct.sessionId !== sid || !requestIds.has(direct.id) && !intersects(direct.recovery?.originalInputIds)) continue;

		controls.push(message.id);

		const previous = facts.get(direct.id);

		if (["cancelled", "retired", "settled"].includes(previous?.state)) continue;

		facts.set(direct.id, { id: direct.id, state: direct.state, submission: direct.recovery?.submission ?? previous?.submission ?? "attempted-unknown", tools: direct.recovery?.tools ?? previous?.tools ?? "unknown" });

	}

	const direct = prior.source?.directRequest;

	if (direct?.version === 1 && direct.sessionId === sid && !facts.has(direct.id)) facts.set(direct.id, { id: direct.id, state: direct.state, submission: direct.recovery?.submission ?? "attempted-unknown", tools: direct.recovery?.tools ?? "unknown" });

	const evidence = [...facts.values()];

	let state = "no-direct-evidence", blocked = false;

	if (evidence.length) {

		if (evidence.every(item => item.submission === "not-started" && !["cancelled", "retired", "settled"].includes(item.state))) state = "proven-not-started";

		else { blocked = true; state = evidence.every(item => ["cancelled", "retired"].includes(item.state)) ? "explicitly-retired" : "submitted-or-outcome-unknown"; }

	}

	return { blocked, state, originalMessageIds: [...roots], requestIds: [...new Set([...requestIds, ...facts.keys()])], heldControlIds: controls, evidence };

}

//#region lib/types/inbox.js

/**

* Driver-owned durable agent inbox projection and command facade.

*

* @module @deepseek-ai/dsh-agent-loop/inbox

*/

/** Wire validation for pending agent input reconstructed from durable inbox splices. */

const inboxProjectionSchema = z$1.object({

	"next-turn": z$1.array(z$1.custom()).readonly(),

	"next-step": z$1.array(z$1.custom()).readonly()

}).readonly();

/** Standard fold that reconstructs pending input and rejects invalid durable splice history. */

const inboxProjectionDefinition = {

	key: "inbox",

	stateSchema: inboxProjectionSchema,

	init: () => ({

		"next-turn": [],

		"next-step": []

	}),

	apply(state, event) {

		if (event.type === "session/end-seed" && event.data?.inherited === true) return {
			"next-turn": [],
			"next-step": []
		};

		// 输入写入会话才算消费；重放能关闭 user/message 与消费通知之间的崩溃窗口。

		if (event.type === "user/message" && typeof event.data?.id === "string") {

			const id = event.data.id;

			if (!state["next-turn"].some(message => message.id === id) && !state["next-step"].some(message => message.id === id)) return state;

			return {

				"next-turn": state["next-turn"].filter(message => message.id !== id),

				"next-step": state["next-step"].filter(message => message.id !== id)

			};

		}

		if (event.type !== "agent/inbox/spliced") return state;

		const splice = event.data;

		try {

			const inbox = state[splice.target];

			const removedCount = splice.removedCount ?? 0;

			if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > inbox.length || !Number.isSafeInteger(removedCount) || removedCount < 0 || splice.start + removedCount > inbox.length) throw new Error("invalid inbox splice");

			const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted);

			const ids = /* @__PURE__ */ new Set();

			for (const message of splice.target === "next-turn" ? [...next, ...state["next-step"]] : [...state["next-turn"], ...next]) {

				if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);

				ids.add(message.id);

			}

			return splice.target === "next-turn" ? {

				"next-turn": next,

				"next-step": state["next-step"]

			} : {

				"next-turn": state["next-turn"],

				"next-step": next

			};

		} catch (error) {

			throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error });

		}

	},

	wire: {

		viewSchema: inboxProjectionSchema,

		view: (state) => state

	},

	stateVersion: 2

};

/**

* Driver-owned durable Inbox implementation used by ReactLoopAgent and focused

* provider tests.

* @param readState - reader for the live Inbox projection state.

* @param session - session whose durable events store pending input.

* @param dispatch - agent-scoped notifications for Inbox lifecycle events.

*/

var ReactLoopInbox = class {

	readState;

	session;

	dispatch;

	constructor(readState, session, dispatch) {

		this.readState = readState;

		this.session = session;

		this.dispatch = dispatch;

		this.legacyScheduleNotices = new LegacyScheduleNoticeGuard(session, data => appendPluginRecord(session, "plugin:ds-bot/legacy-schedule-notice", data));

	}

	/** Prompts awaiting individual turns. */

	get nextTurn() {

		return this.readState()["next-turn"];

	}

	/** Input awaiting the next step boundary. */

	get nextStep() {

		return this.readState()["next-step"];

	}

	/** Whether either pending-message list contains work. */

	get hasPending() {

		const state = this.readState();

		return state["next-turn"].length > 0 || state["next-step"].length > 0;

	}

	/** Durably cancel all pending input, clearing next-step before next-turn. */

	clear() {

		this.splice("next-step", 0, this.nextStep.length, []);

		this.splice("next-turn", 0, this.nextTurn.length, []);

	}

	/**

	* Remove and return the complete batch proposed for one step.

	* @param target - whether this boundary also consumes one queued turn.

	* @param turn - turn that will own the claimed batch.

	* @returns next-step input followed by the queued turn, when requested.

	*/

	// DS Bot 每个显式 work/exchange 各自拥有回合；异类输入留在原持久队列。

	routeLane(message) {

		const s = message?.source;

		if (s?.kind === "tool-jobs") return resolveJobNotice(this.session,message)?.lane ?? "job-review:"+message.id;

		if (s?.kind === "dsbot-continuation" && s.version === 1) return s.lane;

		return s?.kind === "bot" && s.audience !== "user"

			&& (s.work !== void 0 || ["request", "reply", "stopped"].includes(s.role))

			&& s.roomId === void 0 && s.senderRoomId === void 0

			? (s.work !== void 0 ? `work:${s.work}` : `exchange:${s.exchangeId ?? message.id}`) : "public";

	}

	// 来源轮换独立于物理队列；每类选最早消息，私有 lane 永不并入其它工作。

	failedIds = new Set();

	failedBeforeDurability = new Set();

	earlyDurablePromptRetries = new Set();

	reserved = [];

	sourceClasses = ["human", "schedule", "peer", "continuation"];

	sourceCursor = 0;

	// Execution reservation is independent of the rotating physical input class.

	turnDirectBucket = "other";
	turnInput;


	queueOrder;

	queueOrderCounter = 0;

	// 只索引真实领取事件；旧续件缺字段时不得由正文或公开 lane 猜来源。

	directOriginSeq = 0;

	directOriginTurn;

	directPresendCheckpointIds = new Set();

	directPresendOriginalIds = new Set();

	directPresendRpcIds = new Set();

	directPresendHistoryKnown = true;

	directOriginClaims = new Map();

	directOriginQueues = {"next-step": [], "next-turn": []};

	directOriginClaimed = new Set();

	legacyDirectBucket(source, seen = new Set()) {

		const origin = source?.originTurn ?? source?.routing?.originTurn;

		if (source?.kind !== "dsbot-continuation" || source.version !== 1 || source.sessionId !== this.session.id

			|| !Number.isSafeInteger(origin) || origin < 1 || seen.has(origin) || seen.size >= 64) return;

		seen = new Set(seen); seen.add(origin);

		const claims = this.directOriginClaims.get(origin);

		if (!claims?.length) return;

		let result;

		for (const claim of claims) {

			if (claim.lane !== source.lane) return;

			const kind = claim.source.kind;

			const bucket = kind === "dsbot-continuation" ? this.legacyDirectBucket(claim.source, seen)

				: kind === "user" || kind === "user-question-reply" ? "human" : kind === "schedule" ? "schedule" : "other";

			if (bucket === undefined || (result !== undefined && result !== bucket)) return;

			result = bucket;

		}

		return result;

	}

	executionBucket(message) {

		const source = message?.source;

		if (source?.kind === "dsbot-continuation") {

			if (source.version !== 1 || source.sessionId !== this.session.id) return "other";

			let bucket = source.directRequest?.bucket ?? source.directBucket;

			if (!source.directRequest && bucket !== "human" && this.legacyScheduleNotices.scheduledResume(message)) return "schedule";

			if (bucket === undefined) { this.ensureQueueOrder(); bucket = this.legacyDirectBucket(source); }

			return bucket === "human" || bucket === "schedule" ? bucket : "other";

		}

		const bucket = this.sourceClass(message);

		return bucket === "human" || bucket === "schedule" ? bucket : "other";

	}

	sourceClass(message) {

		const source = message?.source ?? {};

		if (source.kind === "tool-jobs") return resolveJobNotice(this.session,message)?.sourceClass === "schedule" ? "schedule" : "peer";

		if (this.legacyScheduleNotices.scheduledResume(message)) return "schedule";

		if (source.kind === "dsbot-continuation" && source.version === 1) {

			// 巡检让位后仍占巡检轮转份额；旧持久续件由已有私聊巡检标记兼容。

			return source.sourceClass === "schedule" || source.routing?.patrolQuiet === true ? "schedule" : "continuation";

		}

		if (source.kind === "user" || source.kind === "user-question-reply" || source.audience === "user") return "human";

		return source.kind === "schedule" ? "schedule" : "peer";

	}

	queueTimes = new Map();

	urgentHumanUsed = false;

	lastTurnSteerCut = false;

	overdueBurst = 0;

	scheduleRun = 0;

	admissionClock() { return Date.now(); }

	isOverduePatrol(message, now = this.admissionClock()) {

		if (this.sourceClass(message) !== "schedule") return false;

		const at = this.queueTimes.get(message.id);

		// 没有可信时间的旧输入沿用普通轮转，不凭ID/正文猜测到期时间。

		return Number.isFinite(at) && at > 0 && now - at >= 60000;

	}

	mainBotBurst = 0;

	accountAdmission(message, now, priority) {

		const kind = this.sourceClass(message);

		this.scheduleRun=kind==="schedule"?this.scheduleRun+1:0;

		if (priority === "main-bot") {

			this.mainBotBurst = (this.mainBotBurst ?? 0) + 1;

		} else {

			this.mainBotBurst = 0;

			if (priority === "human") this.urgentHumanUsed = true;

			else if (priority === "schedule") this.overdueBurst++;

			else {

				this.sourceCursor = (this.sourceClasses.indexOf(kind) + 1) % this.sourceClasses.length;

				this.urgentHumanUsed = false; this.overdueBurst = 0;

			}

		}

		if (kind === "schedule") this.lastScheduleWasResume = message.source?.kind === "dsbot-continuation";

	}

	ensureQueueOrder() {

		const initial = this.queueOrder === void 0;

		if (!initial && this.directOriginSeq >= this.session.seq) return;

		if (initial) { this.queueOrder = new Map(); this.queueTimes = new Map(); }

		const pendingIds=new Set([...this.nextStep,...this.nextTurn].map(message=>message.id));

		let legacyClass, decision;

		// 沿用队列扫描并只增量索引领取来源标量；不复制正文、不新增全日志反转。

		for (const event of this.session.snapshotEvents(this.directOriginSeq)) {

			if (event.seq !== this.directOriginSeq) this.directPresendHistoryKnown = false;

			this.directOriginSeq = event.seq + 1;

			if (event.type === "session/end-seed" && event.data?.inherited === true) {
				this.directOriginTurn = undefined;
				this.directOriginQueues["next-step"] = [];
				this.directOriginQueues["next-turn"] = [];
				this.directOriginClaimed.clear();
				this.directPresendHistoryKnown = true;
				this.directPresendCheckpointIds.clear();
				this.directPresendOriginalIds.clear();
				this.directPresendRpcIds.clear();
				continue;
			}

			if (event.type === "turn/start") this.directOriginTurn = event.data.turn;

			if (event.type === "turn/end") this.directOriginTurn = undefined;

			if (event.type === "agent/inbox/spliced") {

				const data = event.data;

				const removed = this.directOriginQueues[data.target].splice(data.start, data.removedCount ?? 0, ...(data.inserted ?? []).map(message => message.id));

				if (data.outcome === undefined && removed.length > 0) {

					const insertedIds = new Set((data.inserted ?? []).map(message => message.id));

					for (const rid of removed) if (!insertedIds.has(rid)) this.directOriginClaimed.add(rid);

				}

			}

			if (event.type === "user/message") {

				const id = event.data.id;

				const claimed = Object.values(this.directOriginQueues).some(queue => queue.includes(id)) || this.directOriginClaimed.delete(id);

				for (const target of ["next-step", "next-turn"]) this.directOriginQueues[target] = this.directOriginQueues[target].filter(item => item !== id);

				const source = event.data.source ?? {};

				if (claimed && Number.isSafeInteger(this.directOriginTurn)) {

					let claims = this.directOriginClaims.get(this.directOriginTurn);

					if (!claims) this.directOriginClaims.set(this.directOriginTurn, claims = []);

					claims.push({lane: this.routeLane(event.data), source: {kind: source.kind, version: source.version,

						sessionId: source.sessionId, originTurn: source.originTurn ?? source.routing?.originTurn, lane: source.lane}});

				}

			}

			if (event.type === "plugin:ds-bot/direct-checkpoint") {

				const d = event.data;

				if (d?.version !== 1 || d.sessionId !== this.session.id || typeof d.id !== "string"

					|| !Array.isArray(d.originalInputIds) || !Array.isArray(d.originalRpcIds)) this.directPresendHistoryKnown = false;

				else {

					this.directPresendCheckpointIds.add(d.id);

					for (const input of d.originalInputIds) this.directPresendOriginalIds.add(input);

					for (const rpc of d.originalRpcIds) this.directPresendRpcIds.add(rpc);

				}

			}

			if (!initial) continue;

			if (event.type === "agent/inbox/spliced") for (const message of event.data.inserted) {

				if(!pendingIds.has(message.id))continue;

				if (!this.queueOrder.has(message.id)) this.queueOrder.set(message.id,this.queueOrderCounter++);

				if (!this.queueTimes.has(message.id) && Number.isFinite(event.time) && event.time > 0) this.queueTimes.set(message.id,event.time);

			}

			if(event.type==="user/message"){

				const saved=event.data.source?.dsbotAdmission;

				const valid=saved?.version===1 && Number.isInteger(saved.cursor) && saved.cursor>=0 && saved.cursor<4 && Number.isInteger(saved.burst) && saved.burst>=0 && saved.burst<=2 && typeof saved.humanUsed==="boolean" && typeof saved.scheduleResume==="boolean" && Number.isInteger(saved.scheduleRun) && saved.scheduleRun>=0 && saved.scheduleRun<=2;

				const kind=event.data.source?.kind;

				if(["user","user-question-reply","schedule","bot","dsbot-continuation"].includes(kind)){legacyClass=this.sourceClass(event.data);decision=valid?saved:undefined;}

			}

		}

		if (!initial) return;

		if(decision){this.sourceCursor=decision.cursor;this.overdueBurst=decision.burst;this.urgentHumanUsed=decision.humanUsed;this.lastScheduleWasResume=decision.scheduleResume;this.scheduleRun=decision.scheduleRun;}

		else if(legacyClass){this.sourceCursor=(this.sourceClasses.indexOf(legacyClass)+1)%4;this.overdueBurst=2;this.urgentHumanUsed=true;}

		for (const message of [...this.nextStep, ...this.nextTurn]) if (!this.queueOrder.has(message.id)) this.queueOrder.set(message.id,this.queueOrderCounter++);

	}



	get hasRunnablePending() {

		return this.nextStep.some(message => !this.failedIds.has(message.id) && !this.blockedByContinuation(message))

			|| this.nextTurn.some(message => !this.failedIds.has(message.id) && this.continuationAdmission(message, true) !== "blocked");

	}

	// A retained stream owns its slot until it settles. At the first complete

	// tool boundary afterwards, let an original waiting for a new inference

	// compete before the current work can immediately renew the released slot.

	get hasWaitingAdmission() {

		for (const target of ["next-step", "next-turn"]) for (const message of this.readState()[target]) {

			if (this.failedIds.has(message.id) || this.continuationAdmission(message, target === "next-turn") === "blocked") continue;

			if (target === "next-step" && this.routeLane(message) === this.turnLane && this.sourceClass(message) === this.turnSourceClass) continue;

			const source = message.source;

			if (source?.kind === "dsbot-continuation" && source.version === 1 && (source.directRequest || source.routing?.nativeContext !== undefined)) continue;

			return true;

		}

		return false;

	}

	holdFailedReservation(preStepPersistenceFailed) {

		for (const message of this.reserved) {

			const location = this.locate(message.id);

			if (location === void 0) continue;

			this.failedIds.add(message.id);

			const pending = this.readState()[location.target][location.index];

			if (preStepPersistenceFailed && pending.source.kind === "user"

				&& typeof pending.source.rpcId === "string" && pending.source.rpcId === message.source.rpcId

				&& pending.content === message.content) {

				// A durable retry may reach us before this exact reservation reports its write failure.

				if (this.earlyDurablePromptRetries.has(message.id) && !this.blockedByContinuation(pending)) {

					this.failedIds.delete(message.id);

				} else {

					this.failedBeforeDurability.add(message.id);

				}

			}

		}

		this.earlyDurablePromptRetries.clear();

	}

	/** Release the exact still-unclaimed reservation once, without resetting other failure holds. */

	takeFailedPromptRetry(requestId, running) {

		const pending = [...this.nextTurn, ...this.nextStep].filter(message =>

			message.source.kind === "user" && message.source.rpcId === requestId);

		if (pending.length !== 1) return false;

		const [message] = pending;

		if (this.blockedByContinuation(message)) return false;

		if (!this.failedIds.has(message.id)) {

			if (running && this.reserved.some(item => item.id === message.id && item.content === message.content)) {

				this.earlyDurablePromptRetries.add(message.id);

			}

			return false;

		}

		if (!this.failedBeforeDurability.delete(message.id)) return false;

		this.failedIds.delete(message.id);

		return true;

	}

	get audience() {

		return this.audienceIndex ??= new InferenceAudience(this.session, message => this.routeLane(message));

	}

	plannedAudience(message) {

		this.audience.update();

		return this.audience.inputOwner(message) ?? "input:" + message.id;

	}

	// 本轮工具生成的补充上下文可以随结果继续，仍受原始路由、队列及受众约束。
	quietHolds(message, turn) {
		return this.quietStepBlocked?.() && !(this.toolInputs?.turn === turn && this.toolInputs.items.has(message));
	}

	pushToolContext(context, turn) {
		if (this.toolInputs?.turn !== turn) this.toolInputs = { turn, items: new WeakSet() };
		this.splice("next-step", this.nextStep.length, 0, [context]);
		const inserted = this.nextStep.at(-1);
		if (inserted && inserted.id === context.id) this.toolInputs.items.add(inserted);
	}

	stepCandidate(turn) {

		if (this.closedAdmissionTurn === turn) return -1;

		return this.nextStep.findIndex(message => !this.quietHolds(message, turn) && !this.failedIds.has(message.id) && !this.blockedByContinuation(message)

			&& (this.routeTurn !== turn || this.routeLane(message) === this.turnLane && this.plannedAudience(message) === this.turnAudience

				&& (this.sourceClass(message) === this.turnSourceClass)));

	}

	hasClaimableStep(turn) {

		return this.stepCandidate(turn) >= 0;

	}

	closeStepAdmission(turn) {

		this.closedAdmissionTurn = turn;

	}

	isHeldDirectControl(message) {

		const source = message?.source, saved = source?.directRequest;

		return source?.kind === "dsbot-continuation" && source.version === 1 && source.sessionId === this.session.id

			&& saved?.version === 1 && saved.sessionId === this.session.id

			&& ["crash-held", "shutdown-held", "response-ready", "response-tool-review", "response-commit-review"].includes(saved.state);

	}

	heldDirectIndexSeq = -1;

	heldDirectIndex;

	heldDirectCheckpointSeq = 0;

	heldDirectCheckpoints = new Map();

	heldDirectOwner(message) {

		if (this.heldDirectIndexSeq !== this.session.seq) {

			const inputs = new Map(), rpcs = new Map(), origins = new Map(), requests = new Map();

			for (const event of this.session.snapshotEvents(this.heldDirectCheckpointSeq)) {

				this.heldDirectCheckpointSeq = event.seq + 1;

				const saved = event.data;

				if (event.type !== "plugin:ds-bot/direct-checkpoint" || saved?.version !== 1 || saved.sessionId !== this.session.id || typeof saved.id !== "string") continue;

				if (["recovered-held", "cancelled", "retired", "response-ready", "response-tool-review", "response-commit-review"].includes(saved.state)) this.heldDirectCheckpoints.set(saved.id, {

					version: 1, id: saved.id, sessionId: saved.sessionId, state: saved.state, originTurn: saved.originTurn, originStep: saved.originStep,

					routing: { originTurn: saved.routing?.originTurn },

					originalInputIds: Array.isArray(saved.originalInputIds) ? saved.originalInputIds.filter(id => typeof id === "string") : [],

					originalRpcIds: Array.isArray(saved.originalRpcIds) ? saved.originalRpcIds.filter(id => typeof id === "string") : []

				});

				else this.heldDirectCheckpoints.delete(saved.id);

			}

			const held = [...this.nextStep, ...this.nextTurn].filter(pending => this.isHeldDirectControl(pending));

			// Removing a review control retires it; its attributed legacy aliases must

			// not silently become replacement requests after a cancel or cold start.

			for (const saved of this.heldDirectCheckpoints.values()) if (["recovered-held", "cancelled", "retired", "response-ready", "response-tool-review", "response-commit-review"].includes(saved.state)) held.push({ source: {

				originTurn: saved.routing?.originTurn ?? saved.originTurn, routing: saved.routing,

				directRequest: { ...saved, recovery: saved }

			} });

			for (const pending of held) {

				const control = pending.source, saved = control.directRequest, recovery = saved.recovery;

				for (const id of recovery?.originalInputIds ?? []) if (typeof id === "string") inputs.set(id, pending);

				for (const id of recovery?.originalRpcIds ?? []) if (typeof id === "string") rpcs.set(id, pending);

				for (const origin of [control.originTurn, control.routing?.originTurn, saved.originTurn])

					if (Number.isSafeInteger(origin) && origin > 0) origins.set(origin, pending);

				if (Number.isSafeInteger(saved.originTurn) && saved.originTurn > 0) requests.set(saved.originTurn, pending);

			}

			this.heldDirectIndex = { inputs, rpcs, origins, requests };

			this.heldDirectIndexSeq = this.session.seq;

		}

		const source = message?.source ?? {}, index = this.heldDirectIndex;

		const exact = index.inputs.get(message?.id) ?? (typeof source.rpcId === "string" ? index.rpcs.get(source.rpcId) : undefined);

		if (exact) return exact;

		// Legacy controls may lack a Direct ID. An exact original turn in this

		// session still identifies the held work; sharing a lane alone does not.

		if (source.kind !== "dsbot-continuation" || source.sessionId !== this.session.id) return;

		const origin = source.originTurn ?? source.routing?.originTurn;

		return index.origins.get(origin) ?? index.requests.get(source.previousTurn);

	}

	legacyToolFeedbackOnly(source, seen = new Set()) {

        if (source?.kind === "repeat-tool-reminder" || source?.kind === "harness-policy-gate") return true;

        if (source?.kind !== "dsbot-continuation" || source.version !== 1 || source.sessionId !== this.session.id) return false;

        const origin = source.originTurn ?? source.routing?.originTurn;

        if (!Number.isSafeInteger(origin) || origin < 1 || seen.has(origin) || seen.size >= 64) return false;

        this.ensureQueueOrder();

        const inputs = this.directOriginClaims.get(origin);

        if (!inputs?.length) return false;

        const ancestors = new Set(seen).add(origin);

        return inputs.every(input => this.legacyToolFeedbackOnly(input.source, ancestors));

    }

	continuationAudienceReview = new Set();

	continuationOwnerMissing(message) {

		if (message?.source?.kind !== "dsbot-continuation") return false;

		this.audience.update();

		return this.audience.inputOwner(message) == null;

	}

	retainUnownedContinuation(message) {

		const id = message?.id;

		if (typeof id !== "string" || !id || this.continuationAudienceReview.has(id)) return;

		const type = "plugin:ds-bot/continuation-audience-review";

		if (!this.session.snapshotEvents().some(event => event.type === type && event.data.sessionId === this.session.id && event.data.inputId === id)) {

			const originTurn = message.source.originTurn ?? message.source.routing?.originTurn;

			appendPluginRecord(this.session, type, { version: 1, sessionId: this.session.id, inputId: id,

				...(Number.isSafeInteger(originTurn) ? { originTurn } : {}), disposition: "held", reason: "unverified-original-audience" });

			this.dispatch.emit("agent/continuation-audience-review", { inputId: id });

		}

		this.continuationAudienceReview.add(id);

	}

    continuationAdmission(message, separateTurn = false) {

		if (this.continuationOwnerMissing(message)) {

			this.retainUnownedContinuation(message);

			return "blocked";

		}

        // Older versions turned diagnostic context into work. Retain that history without reissuing it.

        if (this.legacyToolFeedbackOnly(message?.source)) return "blocked";

		if (message?.source?.openingCompletion && this.openingCompletionAvailable?.(message.source.openingCompletion) !== true) return "blocked";

		if (this.legacyScheduleNotices.blocked(message)) return "blocked";

		if (this.shutdownAdmissionBlocked?.(message)) return "blocked";

		if (this.directAdmissionBlocked ? this.directAdmissionBlocked(message) : this.heldDirectOwner(message)) return "blocked";

		if (message?.source?.kind === "tool-jobs" && !resolveJobNotice(this.session,message)) return "blocked";

		if (message?.source?.kind === "dsbot-continuation") return "normal";

		const lane = this.routeLane(message);

		if (lane === "public") return "normal";

		const sameLane = [...this.nextTurn, ...this.nextStep].filter(pending =>

			pending.source?.kind === "dsbot-continuation" && pending.source.version === 1 && pending.source.lane === lane);

		const held = pending => this.isHeldDirectControl(pending) || this.heldDirectOwner(pending);

		if (!sameLane.some(pending => !held(pending) && !this.legacyToolFeedbackOnly(pending.source) && !this.continuationOwnerMissing(pending))) return "normal";

		if (separateTurn && !sameLane.some(held) && this.provePrivateWorkReplyTurn(message)) return "private-child";

		return "blocked";

	}	blockedByContinuation(message) {

		return this.continuationAdmission(message) === "blocked";

	}



	provePrivateWorkReplyTurn(message) {

		const source = message?.source;

		if (source?.kind !== "bot" || source.role !== "reply" || typeof source.work !== "string" || !source.work) return false;

		let verified = false;

		this.dispatch.emit("agent/verify-private-work-reply-turn", { message, confirm: () => { verified = true; } });

		return verified;

	}



	canCommitPrivateWorkReplyTurn(turn) {

		if (this.privateWorkReplyTurn?.turn !== turn) return true;

		const reserved = this.privateWorkReplyTurn.message;

		const message = this.nextTurn.find(row => row.id === reserved.id);

		return message?.source === reserved.source && message.content === reserved.content

			&& this.continuationAdmission(message, true) !== "blocked" && this.provePrivateWorkReplyTurn(message);

	}





	selectTurnCandidate() {

		this.ensureQueueOrder();

		const canDeferOwnResume = (message, separateTurn) => message.id !== this.lastYieldedContinuationId

			&& !this.failedIds.has(message.id) && this.continuationAdmission(message, separateTurn) !== "blocked";

		const deferOwnResume = this.nextStep.some(message => canDeferOwnResume(message, false))

			|| this.nextTurn.some(message => canDeferOwnResume(message, true));

		const choose = (kind, overdueOnly = false) => {

			let selected;

			for (const target of ["next-step","next-turn"]) for (let index=0;index<this.readState()[target].length;index++) {

				const message=this.readState()[target][index];

				if(this.failedIds.has(message.id)||this.sourceClass(message)!==kind||deferOwnResume&&message.id===this.lastYieldedContinuationId||overdueOnly&&!this.isOverduePatrol(message))continue;

				const admission = this.continuationAdmission(message, target === "next-turn");

				if (admission === "blocked") continue;

				const order=this.queueOrder.get(message.id)??Infinity;

				const preferred=kind==="schedule"&&(message.source?.kind==="dsbot-continuation")!==this.lastScheduleWasResume;

				if(!selected||preferred&&!selected.preferred||preferred===selected.preferred&&order<selected.order) selected={target,index,message,order,classIndex:this.sourceClasses.indexOf(kind),preferred,privateChild:admission==="private-child"};

			}

			return selected;

		};

		// 用户插话（含在独立回合暂存于 next-step 等待安全边界的插话，以及上一回合 STEER_CUT 挪入队首的插话）在下一回合立即认领。

		const steeredHuman = choose("human");

		if (steeredHuman && (this.lastTurnSteerCut || steeredHuman.target === "next-step" || steeredHuman.message?.source?.steered === true)) return { ...steeredHuman, priority: "steer" };

		// 主 Bot 插队（设置 -> 通用 -> 高级开启时携带 source.mainBotPriority === true）：排在普通同事与定时任务之前，仅次于真人直接消息（连续最多抢占 3 次防饿死）。
		if ((this.mainBotBurst ?? 0) < 3) {
			let mainBotCand;
			for (const target of ["next-step", "next-turn"]) for (let index = 0; index < this.readState()[target].length; index++) {
				const message = this.readState()[target][index];
				if (message?.source?.mainBotPriority !== true || this.failedIds.has(message.id) || (deferOwnResume && message.id === this.lastYieldedContinuationId)) continue;
				const admission = this.continuationAdmission(message, target === "next-turn");
				if (admission === "blocked") continue;
				const order = this.queueOrder.get(message.id) ?? Infinity;
				if (!mainBotCand || order < mainBotCand.order) {
					const kind = this.sourceClass(message);
					mainBotCand = { target, index, message, order, classIndex: this.sourceClasses.indexOf(kind), preferred: false, privateChild: admission === "private-child" };
				}
			}
			if (mainBotCand) {
				if (steeredHuman && steeredHuman.message?.source?.kind !== "dsbot-continuation") {
					return { ...steeredHuman, priority: "human" };
				}
				return { ...mainBotCand, priority: "main-bot" };
			}
		}

		// 最多1次真人优先和2次逾期巡检；其后必须给原四类游标一份。

		const scheduled=choose("schedule");

		const overdue=scheduled&&this.isOverduePatrol(scheduled.message)?scheduled:undefined;

		if(!this.urgentHumanUsed){const human=choose("human");if(human&&(overdue||human.message?.source?.kind!=="dsbot-continuation"))return {...human,priority:"human"};}

		if(this.scheduleRun>=2){for(let offset=0;offset<this.sourceClasses.length;offset++){const kind=this.sourceClasses[(this.sourceCursor+offset)%4];if(kind!=="schedule"){const other=choose(kind);if(other)return other;}}}

		if(this.overdueBurst<2&&overdue)return {...overdue,priority:"schedule"};

		for(let offset=0;offset<this.sourceClasses.length;offset++){

			const selected=choose(this.sourceClasses[(this.sourceCursor+offset)%this.sourceClasses.length]);

			if(selected)return selected;

		}

	}



	// 每次领取只给一个有限连续机会；旧积压不逐步重置这个机会。

	quantumStartedAt = 0;

	quantumSteps = 0;

	quantumProgress = false;

	quantumLastProgressAt = 0;

	quantumSeen = new Set();

	quantumCalls = new Map();

	quantumOldOverdue = new Set();

	quantumOldSchedules = new Set();

	quantumOldHumans = new Set();

	quantumOldMainBots = new Set();

	startQuantum() {

		this.quantumStartedAt = this.admissionClock();

		this.quantumSteps = 0; this.quantumProgress = false;

		this.quantumLastProgressAt = 0; this.quantumSeen.clear(); this.quantumCalls.clear();

		const schedules = [...this.nextStep, ...this.nextTurn].filter(message => this.sourceClass(message) === "schedule");

		this.quantumOldSchedules = new Set(schedules.map(message => message.id));

		this.quantumOldOverdue = new Set(schedules.filter(message => this.isOverduePatrol(message)).map(message => message.id));

		const humans = [...this.nextStep, ...this.nextTurn].filter(message => this.executionBucket(message) === "human");

		this.quantumOldHumans = new Set(humans.map(message => message.id));

		const mainBots = [...this.nextStep, ...this.nextTurn].filter(message => message?.source?.mainBotPriority === true);

		this.quantumOldMainBots = new Set(mainBots.map(message => message.id));

	}

	beginQuantumStep() { this.quantumStepProgress = false; this.quantumStepRepeated = false; }

	observeQuantumEvent(event) {

		const data = event.data ?? {};

		if (event.type === "tool/call") this.quantumCalls.set(data.callId, JSON.stringify([data.name, data.arguments]));

		if (event.type !== "tool/result") return;

		const message = data.message ?? data.result;

		const key = this.quantumCalls.get(message?.toolCallId);

		if (!key || message?.isError || data.isError) return;

		if (this.quantumSeen.has(key)) this.quantumStepRepeated = true;

		else { this.quantumSeen.add(key); this.quantumStepProgress = true; }

	}

	finishQuantumStep() {

		this.quantumSteps++;

		this.quantumProgress = this.quantumStepProgress === true && !this.quantumStepRepeated;

		if (this.quantumProgress) this.quantumLastProgressAt = this.admissionClock();

	}

	quantumUrgent() {

		if (this.turnDirectBucket !== "human" && this.nextStep.some(message => !this.failedIds.has(message.id) && !this.blockedByContinuation(message) && message.source?.kind !== "dsbot-continuation" && this.executionBucket(message) === "human")) return true;

		const canYieldToMainBot = this.turnDirectBucket !== "human" && this.turnInput?.source?.mainBotPriority !== true && (this.mainBotBurst ?? 0) < 3;

		if (canYieldToMainBot && this.nextStep.some(message => message?.source?.mainBotPriority === true && !this.failedIds.has(message.id) && !this.blockedByContinuation(message))) return true;

		return [...this.nextStep, ...this.nextTurn].some(message => !this.failedIds.has(message.id) && !this.blockedByContinuation(message)

			&& (this.turnDirectBucket !== "human" && message.source?.kind !== "dsbot-continuation" && this.executionBucket(message) === "human" && !this.quantumOldHumans.has(message.id)
				|| canYieldToMainBot && message?.source?.mainBotPriority === true && !this.quantumOldMainBots.has(message.id)
				|| this.sourceClass(message) === "schedule"

					&& (!this.quantumOldSchedules.has(message.id) || this.isOverduePatrol(message) && !this.quantumOldOverdue.has(message.id))));

	}

	usefulQuantum() {

		return !(this.quantumStepRepeated === true && this.quantumSteps >= 16);

	}

	shouldYieldNative() {
		if (this.quietStepBlocked?.()) return false;

		return this.quantumUrgent();

	}

	shouldYieldAtBoundary(turn) {

		// 插话可在当前公开回合下一步接入；平级待办按完整回合轮转，仅紧急输入可在安全边界让位。

		if (this.routeTurn !== turn || this.quietStepBlocked?.()) return false;

		if (!this.hasRunnablePending) return false;

		return this.quantumUrgent() || !this.usefulQuantum();

	}

	hasCompetingInput(lane, nativeContext) {

		return [...this.nextStep, ...this.nextTurn].some(message => !this.failedIds.has(message.id) && !this.blockedByContinuation(message)

			&& !(message.source?.kind === "dsbot-continuation" && message.source.version === 1 && message.source.routing?.nativeContext === nativeContext));

	}

	claim(target, turn, reserveOnly = false) {

		if (reserveOnly) this.earlyDurablePromptRetries.clear();

		const newTurn = this.routeTurn !== turn;

		let selected;

		if (newTurn) {

			selected = target === "next-turn" ? this.selectTurnCandidate() : void 0;

			if (selected === void 0) {

				const index = this.stepCandidate(turn);

				if (index >= 0) selected = { target:"next-step", index, message:this.nextStep[index], classIndex:this.sourceClasses.indexOf(this.sourceClass(this.nextStep[index])) };

			}

			this.routeTurn = turn;

			this.privateWorkReplyTurn = selected?.privateChild ? { turn, message: selected.message } : void 0;

			if (this.privateWorkReplyTurn) this.closeStepAdmission(turn);

			this.startQuantum();

			this.lastTurnSteerCut = false;

			if (selected === void 0) { if (reserveOnly) this.reserved = []; return []; }

			this.accountAdmission(selected.message,this.admissionClock(),selected.priority);

			this.lastYieldedContinuationId = undefined;

			this.turnSourceClass = this.sourceClass(selected.message);

			this.turnDirectBucket = this.executionBucket(selected.message);

			if (this.turnSourceClass === "schedule") this.lastScheduleWasResume = selected.message.source?.kind === "dsbot-continuation";

			this.turnLane = this.routeLane(selected.message);

			this.turnAudience = this.plannedAudience(selected.message);

			this.turnOriginTurn = selected.message.source?.kind === "dsbot-continuation" ? selected.message.source.originTurn ?? selected.message.source.routing?.originTurn : turn;

			this.turnHistory = selected.message.source?.kind === "dsbot-continuation" ? selected.message.source.history : void 0;

			this.nativeContext = selected.message.source?.kind === "dsbot-continuation" ? selected.message.source.routing?.nativeContext : void 0;

		} else {

			const index = this.stepCandidate(turn);

			if (index >= 0) selected = { target:"next-step", index, message:this.nextStep[index] };

		}

		const claimed = [];

		if (selected !== void 0) {

			let count = 1;

			if (selected.target === "next-step") while (selected.index + count < this.nextStep.length) {

				const message = this.nextStep[selected.index + count];

				if (this.quietHolds(message, turn) || this.failedIds.has(message.id) || this.blockedByContinuation(message) || this.routeLane(message) !== this.turnLane || this.plannedAudience(message) !== this.turnAudience || this.sourceClass(message) !== this.sourceClass(selected.message)) break;

				count++;

			}

			claimed.push(...(reserveOnly ? this.readState()[selected.target].slice(selected.index, selected.index + count) : this.mutate(selected.target, selected.index, count, [], false)));

		}

		if (newTurn && claimed.length) {


			claimed[0] = {...claimed[0], source: {...claimed[0].source, dsbotAdmission: {version: 1, cursor: this.sourceCursor, burst: this.overdueBurst, humanUsed: this.urgentHumanUsed, scheduleResume: this.lastScheduleWasResume === true, scheduleRun: Math.min(2, this.scheduleRun)}}};


			this.turnInput = {turn, source: claimed[0].source, originTurn: this.turnOriginTurn ?? turn};


		}


		if (reserveOnly) this.reserved = claimed;

		if (!reserveOnly) for (const message of claimed) this.dispatch.emit("agent/inbox/claimed", { message, turn });

		return claimed;

	}

	admitted(message, turn) {

		this.directAdmissionRetired?.(message.id);

		this.queueOrder?.delete(message.id); this.queueTimes.delete(message.id);

		// runtime-context 可被投影替换；只在实际写入之后移除其原 ID。

		const location = this.locate(message.id);

		if (location !== void 0) this.mutate(location.target, location.index, 1, [], false);

		// The exact receipt has already been appended. Keep turn isolation but stop

		// requiring the consumed input to stay in next-turn during later tool steps.

		if (this.privateWorkReplyTurn?.turn === turn && this.privateWorkReplyTurn.message.id === message.id) {

			this.privateWorkReplyTurn = void 0;

		}

		this.dispatch.emit("agent/inbox/claimed", { message, turn });

	}

	/**

	* Append one message to a pending list.

	* @param target - pending list to extend.

	* @param message - message to append.

	*/

	append(target, message) {

		this.splice(target, this.readState()[target].length, 0, [message]);

	}

	/**

	* Prepend one message to a pending list.

	* @param target - pending list to extend.

	* @param message - message to prepend.

	*/

	prepend(target, message) {

		this.splice(target, 0, 0, [message]);

	}

	/**

	* Replace one pending message in place.

	* @param messageId - identity of the pending message to replace.

	* @param newMessage - replacement message.

	* @returns whether the message was still pending.

	*/

	replace(messageId, newMessage) {

		const location = this.locate(messageId);

		if (location === void 0) return false;

		this.splice(location.target, location.index, 1, [newMessage]);

		return true;

	}

	/**

	* Remove one pending message.

	* @param messageId - identity of the pending message to remove.

	* @returns whether the message was still pending.

	*/

	remove(messageId) {

		const location = this.locate(messageId);

		if (location === void 0) return false;

		this.splice(location.target, location.index, 1, []);

		return true;

	}

	/**

	* Apply standard splice semantics and durably record the normalized result.

	* @param target - pending list to mutate.

	* @param start - splice position.

	* @param deleteCount - maximum number of messages to remove.

	* @param inserted - messages to insert at the resolved position.

	* @returns messages removed by the splice.

	*/

	splice(target, start, deleteCount, inserted) {

		return this.mutate(target, start, deleteCount, inserted, true);

	}

	/** Locate one pending identity across both owned lists. */

	locate(messageId) {

		const state = this.readState();

		for (const target of ["next-turn", "next-step"]) {

			const index = state[target].findIndex((message) => message.id === messageId);

			if (index >= 0) return {

				target,

				index

			};

		}

	}

	/** Commit one normalized mutation and publish its live events. */

	mutate(target, start, deleteCount, inserted, discardRemoved) {

		const state = this.readState();

		const inbox = state[target];

		const truncatedStart = Math.trunc(start);

		const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart;

		const actualStart = offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length);

		const truncatedDeleteCount = Math.trunc(deleteCount);

		const actualDeleteCount = Math.min(Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0), inbox.length - actualStart);

		if (actualDeleteCount === 0 && inserted.length === 0) return [];

		const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted);

		const ids = /* @__PURE__ */ new Set();

		for (const message of target === "next-turn" ? [...candidate, ...state["next-step"]] : [...state["next-turn"], ...candidate]) {

			if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);

			ids.add(message.id);

		}

		const removed = inbox.slice(actualStart, actualStart + actualDeleteCount);

		const preservedIds = new Set(inserted.map(message => message.id));

		const retired = removed.filter(message => !preservedIds.has(message.id));

		const outcome = discardRemoved && retired.length > 0 ? "canceled" : void 0;

		const splice = {

			target,

			start: actualStart,

			...actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount },

			inserted,

			...outcome === void 0 ? {} : { outcome }

		};

		const event = this.session.append("agent/inbox/spliced", splice);

		// Edits, moves and removals invalidate the retry marker of the preceding reservation.

		for (const message of removed) {

			this.failedBeforeDurability.delete(message.id);

			this.earlyDurablePromptRetries.delete(message.id);

		}

		// 同一 ID 的正文修改保留原到达顺序和投递回执。

		for (const message of retired) {

			this.queueOrder?.delete(message.id);

			this.queueTimes?.delete(message.id);

			this.directAdmissionRetired?.(message.id);

		}

		if (target === "next-step") for (const message of inserted) this.quantumOldHumans?.delete(message.id);

		if (this.queueOrder !== void 0) for (const message of inserted) if (!this.queueOrder.has(message.id)) this.queueOrder.set(message.id, this.queueOrderCounter++);

		if (this.queueOrder !== void 0 && Number.isFinite(event.time) && event.time > 0) for (const message of inserted) if (!this.queueTimes.has(message.id)) this.queueTimes.set(message.id,event.time);

		if (discardRemoved) for (const message of retired) this.dispatch.emit("agent/inbox/discarded", { message });

		for (const message of event.data.inserted) this.dispatch.emit("agent/inbox/inserted", { message });

		return removed;

	}

};

//#endregion

//#region lib/types/runtime-context.js

/**

* Durable projection state for the two loop-owned surface messages the system

* prompt plugin forms: the system prompt (surface node 0 and any in-history

* replacement) and the dynamic runtime-context snapshot.

* @module @deepseek-ai/dsh-agent-loop/runtime-context

*/

const SOURCE = "runtime-context";

const CLEARED = "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";

function isOwned(message) {

	return message.source.kind === SOURCE;

}

function textOf(message) {

	const [block] = message.content;

	return message.content.length === 1 && block?.type === "text" ? block.text : void 0;

}

/** Committed events from the newest backward; the restore scans stop at the first match. */

function eventsNewestFirst(session) {

	return session.snapshotEvents().toReversed();

}

/**

* Decides how a rendered system prompt reaches the surface without owning the

* commit. The first prompt, even empty, reserves surface node 0.

* A capable continuing series appends changed nonempty text after the

* cached history. An incapable route, a cleared prompt, or a new series whose

* effective text differs instead normalizes the first system node and empties

* later active nodes. A series start whose latest surviving node already holds

* the rendering emits nothing: moving the same text to node 0 would change the

* request prefix without changing the prompt. Dormant empty tails do not supply

* effective text or require repeated replacements.

*/

var SystemPromptProjection = class {

	session;

	constructor(session) {

		this.session = session;

	}

	/** The surviving `system/message` nodes in surface order. */

	systemNodes() {

		const nodes = [];

		for (const seq of this.session.surface.nodes) {

			const event = this.session.eventAt(seq);

			if (event?.type !== "system/message") continue;

			const text = event.data.message.content.length === 0 ? "" : textOf(event.data.message);

			nodes.push({

				seq,

				text

			});

		}

		return nodes;

	}

	/**

	* Reconcile effective text and retained nodes with the prepared route and series.

	* A series start re-baselines node 0 only when the effective text differs; a

	* capable continuing series keeps appended nodes in place to preserve the prefix.

	* @param rendered - the fully rendered system prompt; `''` when none is active.

	* @param input - the route capability and series facts for this step.

	* @returns ordered per-node updates; an empty list means no update is needed.

	*/

	project(rendered, input) {

		const nodes = this.systemNodes();

		const head = nodes[0];

		if (head === void 0) return [{

			message: createSystemMessage(rendered),

			intent: { surfaceOp: "append" }

		}];

		const latest = nodes.findLast((node) => node.text !== "") ?? head;

		if (!input.inHistory || rendered.length === 0 || input.startsSeries && latest.text !== rendered) {

			const updates = nodes.slice(1).filter((node) => node.text !== "").map((node) => this.replace(node.seq, ""));

			if (head.text !== rendered) updates.push(this.replace(head.seq, rendered));

			return updates;

		}

		if (latest.text === rendered) return [];

		return [{

			message: createSystemMessage(rendered),

			intent: { surfaceOp: "append" }

		}];

	}

	replace(seq, text) {

		return {

			message: createSystemMessage(text),

			intent: {

				surfaceOp: {

					op: "replace",

					startSeq: seq,

					endSeq: seq

				},

				sourceEventSeqs: [seq]

			}

		};

	}

};

/** Tracks the last retained runtime-context snapshot without owning its commit. */

var RuntimeContextProjection = class {

	/** `undefined` means no snapshot ever existed; `null` means none is retained. */

	retained;

	/**

	* Restore projection state once, then follow authoritative session events.

	* @param ctx - agent-scoped event context.

	* @param session - session receiving projected messages.

	*/

	constructor(ctx, session) {

		const surface = new Set(session.surface.nodes);

		for (const event of eventsNewestFirst(session)) {

			if (event.type !== "user/message" || !isOwned(event.data)) continue;

			this.retained ??= null;

			if (surface.has(event.seq)) {

				this.retained = {

					seq: event.seq,

					text: textOf(event.data)

				};

				break;

			}

		}

		ctx.on("session/event", (subject, event) => {

			if (subject !== session) return;

			if (event.type === "user/message" && isOwned(event.data)) this.retained = {

				seq: event.seq,

				text: textOf(event.data)

			};

			else if (this.retained && isReplacementSurfaceEvent(event) && event.sourceEventSeqs?.includes(this.retained.seq) === true) this.retained = null;

		});

	}

	/**

	* Create an uncommitted snapshot only when the retained value differs.

	* @param current - fully rendered dynamic context.

	* @param sections - named contributions that formed the current snapshot.

	* @returns a candidate user message, or `undefined` when no update is needed.

	*/

	project(current, sections) {

		if (this.retained === void 0 && current.length === 0) return;

		const snapshot = current.length === 0 ? CLEARED : current;

		if (this.retained?.text === snapshot) return;

		return createUserMessage({

			content: [{

				type: "text",

				text: snapshot

			}],

			source: sections.length === 0 ? { kind: SOURCE } : {

				kind: SOURCE,

				form: "snapshot",

				sections

			}

		});

	}

};

//#endregion

//#region lib/types/assistant-stream.js

/** Process-local assistant attempt framing and durable stream accumulation. */

/** Folds one model attempt into one compact stream plus ordered transient frames. */

var AssistantStreamAttempt = class {

	nextRevision;

	turn;

	step;

	emit;

	accumulator = new AssistantStreamAccumulator();

	assembler = new BlockAssembler();

	index = 0;

	terminal = false;

	/** Attempt identity unique within this Agent lifecycle. */

	attemptId;

	/** Whether this started attempt has emitted its terminal frame. */

	get ended() {

		return this.terminal;

	}

	/**

	* @param sessionId - identity embedded only in the Agent-lifecycle-local attempt id.

	* @param attempt - attached-Session-local attempt counter.

	* @param nextRevision - allocates the next emitted frame revision.

	* @param turn - durable turn owning the request.

	* @param step - durable step owning the request.

	* @param emit - agent-scoped notification publisher.

	*/

	constructor(sessionId, attempt, nextRevision, turn, step, emit) {

		this.nextRevision = nextRevision;

		this.turn = turn;

		this.step = step;

		this.emit = emit;

		this.attemptId = LlmAttemptId(`${sessionId}:${attempt}`);

	}

	/** Publish the opening marker before the first delivered chunk. */

	start() {

		this.emit({

			type: "start",

			attemptId: this.attemptId,

			revision: this.nextRevision(),

			turn: this.turn,

			step: this.step

		});

	}

	/** Snapshot one chunk once, then feed durable compaction, assembly, and live publication. */

	push(chunk) {

		const timed = this.accumulator.push({

			time: Date.now(),

			chunk

		});

		this.assembler.push(timed.chunk);

		this.emit({

			type: "chunk",

			attemptId: this.attemptId,

			revision: this.nextRevision(),

			index: this.index++,

			time: timed.time,

			chunk: timed.chunk

		});

	}

	/**

	* Publish terminal settlement after the matching durable event commits.

	* @param eventType - durable settlement type.

	* @param append - synchronous durable append returning its committed seq.

	*/

	settle(eventType, append) {

		let seq;

		try {

			seq = append();

		} catch (error) {

			this.abandon();

			throw error;

		}

		this.terminal = true;

		this.emit({

			type: "end",

			attemptId: this.attemptId,

			revision: this.nextRevision(),

			index: this.index,

			outcome: {

				kind: "committed",

				eventType,

				seq

			}

		});

	}

	/** Publish abandonment when no durable attempt event can be committed. */

	abandon() {

		this.terminal = true;

		this.emit({

			type: "end",

			attemptId: this.attemptId,

			revision: this.nextRevision(),

			index: this.index,

			outcome: { kind: "abandoned" }

		});

	}

	/** Exact compact stream for the final durable event. */

	get stream() {

		return [...this.accumulator.snapshot()];

	}

	/** Canonical completed-message blocks from the same chunks. */

	blocks() {

		return this.assembler.blocks();

	}

	/** Safe visible prefix when cancellation interrupts the attempt. */

	interruptedBlocks() {

		return this.assembler.interruptedBlocks();

	}

	/** Latest adapter-reported usage in the stream. */

	get usage() {

		return this.assembler.usage;

	}

	/** Terminal reason, defaulting to stop when the stream omitted one. */

	get finish() {

		return this.assembler?.finish;

	}

	/** Replay state carried by the terminal finish record. */

	get replayState() {

		return this.assembler?.replayState;

	}

};

//#endregion

//#region lib/types/agent.js

/**

* Default Agent driver over queued turns and step-boundary input. Every request

* is derived from the session log.

* @module dsh-agent-loop/agent

*/

/** Remove adapter-derived values before plugins propose the next request config. */

function requestProposal(header) {

	if (header.adapterDefaults === void 0) return header.config;

	const proposal = { ...header.config };

	if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort;

	if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens;

	return proposal;

}

/**

* Read the cause `cancel()` passed when aborting a loop-owned signal, copying

* only the fields `turn/end` records. The live reason stays the caller's

* object, and Node's fetch assigns a `stack` onto it that `Session.append`

* would either log or reject as data JSON cannot hold.

* @param signal - a turn or maintenance signal this loop owns.

* @returns the copied cause, or undefined while the signal is still live.

*/

function abortedCancelCause(signal) {

	if (!signal.aborted) return void 0;

	const cause = signal.reason;

	switch (cause.kind) {

		case "user":

		case "parent":

		case "disposed": return { kind: cause.kind };

		case "hook": return {

			kind: "hook",

			reason: cause.reason

		};

		default: return cause && typeof cause === "object" && typeof cause.kind === "string"
			? { kind: "hook", reason: String(cause.reason ?? cause.kind) }
			: { kind: "disposed" };

	}

}

/** Drives one session through turn and step boundaries. */

var ReactLoopAgent = class {

	loopCtx;

	id;

	options;

	session;

	model;

	inbox;

	phase;

	activityDone = Promise.resolve();

	/** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */

	scope;

	ctx;

	/** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */

	dispatch;

	/** Whether this loop instance has appended its initial/resume request anchor. */

	requestHeaderLogged = false;

	/** Surface generation at attachment or the preceding built request. */

	requestSurfaceGeneration;

	runtimeContext;

	/** Process-local revision of assistant frames for this attached Session. */

	assistantStreamRevision = 0;

	assistantAttemptCounter = 0;

	systemPrompt;

	/** Identities fully frozen by this loop; weak references do not retain replaced history. */

	frozenMessages = /* @__PURE__ */ new WeakSet();

	constructor(loopCtx, id, options, session, projections, lastTurn) {

		this.loopCtx = loopCtx;

		this.id = id;

		this.options = options;

		this.session = session;

		this.requestSurfaceGeneration = session.surface.contentGeneration;

		this.dispatch = agentEvents(loopCtx, this);

		this.scope = createScope(loopCtx, this);

		this.ctx = this.scope.ctx;

		this.model = new AgentModel(projections.modelSelection, session, options);

		this.inbox = new ReactLoopInbox(projections.inbox, session, this.dispatch);

		this.inbox.directAdmissionBlocked = message => this.directAdmissionBlocked(message);
		// 已开始的回合仍可做后续推理和工具步骤，但不再并入新的输入。
		this.inbox.quietStepBlocked = () => !!globalThis[Symbol.for("ds-bot.quiet-exit.v1")] &&
			this.phase.kind === "running" && this.inbox.routeTurn === this.phase.turn;

		this.inbox.openingCompletionAvailable = meta => this.hasOpeningCompletion(meta);

		this.inbox.directAdmissionRetired = id => this.directLastBlocked.delete(id);

		this.phase = {

			kind: "idle",

			lastTurn

		};

		this.runtimeContext = new RuntimeContextProjection(this.ctx, session);

		this.systemPrompt = new SystemPromptProjection(session);

		this.shutdownCoordinator = loopCtx.get("shutdownDrain");

		if (this.shutdownCoordinator) this.ctx.effect(() => this.shutdownCoordinator.register({

			begin: state => this.beginShutdownDrain(state), drain: state => this.waitShutdownDrain(state),

			cancel: () => this.cancel({ kind: "disposed" }, { keepInbox: true }),

			settle: () => this.settleShutdownCancel()

		}), "agent.shutdownDrain");

	}

	shutdownCoordinator;

	shutdownState;

	shutdownCancelIssued = false;

	beginShutdownDrain(state) {

		this.shutdownState = state;

		// Exit never claims another queued original or continuation. Parked streams

		// are drained below without a turn, model factory, tool call or queue claim.

		this.inbox.shutdownAdmissionBlocked = () => true;

		appendPluginRecord(this.session, "plugin:ds-bot/shutdown-drain", { phase: "begin", mode: state.mode, deadline: state.deadline, direct: this.directRequests.size });

	}

	assertShutdownOperation() {

		if (!this.shutdownCoordinator || this.shutdownCoordinator.canStart()) return;

		if (!this.shutdownCoordinator.state.canContinue()) {

			this.cancel({ kind: "disposed" }, { keepInbox: true });

			this.phase.abort?.signal.throwIfAborted();

			throw new LlmError("Shutdown admission is closed; no new operation was started.", "SHUTDOWN_CLOSED");

		}

	}

	async drainParkedDirect(record, state) {

		if (record.consuming || record.cancelled || record.responseDurable || record.held || !record.requestStartedAt || !record.continuationId || !this.inbox.locate(record.continuationId)) return;

		while (state.canContinue() && !record.cancelled && !record.consuming) {

			this.directNext(record);

			let timer;

			const tick = new Promise(resolve => { timer = setTimeout(() => resolve(undefined), Math.min(20, Math.max(1, state.deadline - Date.now()))); });

			let outcome;

			try { outcome = await Promise.race([record.pending, tick]); } finally { clearTimeout(timer); }

			if (!outcome) continue;

			if (!state.canContinue() || record.cancelled) return;

			record.pending = undefined; record.ready = false;

			if (outcome.error) { record.held = true; this.directCheckpoint(record, "review-required", { evidence: "shutdown-stream-error" }); return; }

			if (outcome.value.done) {

				const finish = record.live.finish;

				if (!finish || finish.kind === "error" || finish.kind === "aborted") { record.held = true; return; }

				const continuationId = record.continuationId ?? record.claimedContinuationId ?? `dsbot-shutdown:${record.id}`;

				const payload = { version: 1, id: record.id, sessionId: this.session.id, continuationId, provider: record.request.provider, model: record.request.model,

					originTurn: record.originTurn, originStep: record.originStep, startedAt: record.startedAt, requestStartedAt: record.requestStartedAt, finish, content: record.live.blocks(), stream: record.live.stream,

					...(record.live.usage === undefined ? {} : { usage: record.live.usage }), ...(record.live.replayState === undefined ? {} : { replayState: record.live.replayState }) };

				record.responseSaved = { ...payload, sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };

				this.directCheckpoint(record, "response-ready", { response: record.responseSaved });

				if (await this.ctx.sessions.flush(this.session) !== true) throw new LlmError("Retained Direct response was not durably acknowledged.", "SHUTDOWN_NOT_DURABLE");

				record.responseDurable = true;

				if (!record.cancelled) this.directState(record, "response-ready");

				return;

			}

			record.chunks++; record.requestPhase = "response-received";

			record.bytes += JSON.stringify(outcome.value.value).length * 2;

			if (record.bytes > this.directBufferLimit) { record.held = true; record.outcome = outcome; return; }

			record.live.push(outcome.value.value);

		}

	}

	async waitShutdownDrain(state) {

		while (state.canContinue()) {

			const parked = [...this.directRequests.values()].filter(record => !record.consuming && !record.cancelled && !record.responseDurable && !record.held && record.requestStartedAt && record.continuationId && this.inbox.locate(record.continuationId));

			await Promise.all(parked.map(record => this.drainParkedDirect(record, state)));

			if (this.phase.kind !== "running" && ![...this.directRequests.values()].some(record => !record.responseDurable && !record.held && !record.cancelled)) break;

			await new Promise(resolve => setTimeout(resolve, Math.min(20, Math.max(1, state.deadline - Date.now()))));

		}

		appendPluginRecord(this.session, "plugin:ds-bot/shutdown-drain", { phase: "boundary", mode: state.mode, reason: state.reason, direct: this.directRequests.size });

		if (await this.ctx.sessions.flush(this.session) !== true) throw new LlmError("Shutdown journal persistence was not acknowledged.", "SHUTDOWN_NOT_DURABLE");

	}

	async settleShutdownCancel() {

		try { await this.whenIdle(); } catch {}

		try { await this.ctx.sessions.flush(this.session); } catch {}

	}

	get status() {

		return this.phase.kind === "idle" || this.phase.kind === "maintenance" ? "idle" : "running";

	}

	/** Commit a phase and publish its externally visible status transition. */

	setPhase(next) {

		const previousStatus = this.status;

		this.phase = next;

		const status = this.status;

		if (status !== previousStatus) this.dispatch.emit("agent/status", { status });

	}

	archiveLegacyScheduleNotices() {

		if (this.legacyNoticeArchival) return this.legacyNoticeArchival;

		const work = archiveLegacyNoticeInbox(this.inbox, () => this.ctx.sessions.flush(this.session)).finally(() => {

			if (this.legacyNoticeArchival === work) this.legacyNoticeArchival = undefined;

		});

		this.legacyNoticeArchival = work; return work;

	}

	queueLegacyScheduleArchive() {

		void this.archiveLegacyScheduleNotices().then(() => {

			if (this.inbox.legacyScheduleNotices.hasArchivable([...this.inbox.nextStep, ...this.inbox.nextTurn])) queueMicrotask(() => this.queueLegacyScheduleArchive());

		}, () => { /* Original journal and archive intent remain; retry only on the next real wake or cold start. */ });

	}

	send(message, target, wakeup) {

		const legacyNotice = this.inbox.legacyScheduleNotices.classify(message);

		if (legacyNotice) {

			const heldTarget = wakeup && this.phase.kind !== "idle" && this.phase.abort.signal.aborted ? "next-turn" : target;

			this.inbox.splice(heldTarget, Infinity, 0, [message]);

			this.queueLegacyScheduleArchive();

			return;

		}

		if (this.directReviewResume(message)) return;

		const wakingAfterAbort = wakeup && this.phase.kind !== "idle" && this.phase.abort.signal.aborted;

		const resolvedTarget = wakingAfterAbort ? "next-turn" : target;

		const splicedMessage = wakingAfterAbort && target === "next-step" && message?.source?.kind === "user"
			? { ...message, source: { ...message.source, steered: true } }
			: message;

		this.inbox.splice(resolvedTarget, Infinity, 0, [splicedMessage]);

		if (wakeup) this.wakeDriver(wakingAfterAbort);

	}

	followup(input) {

		this.send(input, "next-turn", true);

	}

	steer(input) {

		this.send(input, "next-step", true);

	}

	inject(input) {

		this.send(input, "next-step", false);

	}

	// 只保存本进程实际完成响应的收尾等待；冷开不从旧记录猜完成或重投。

	openingCompletions = new Map();

	openingCompletionRecord() {

		if (this.phase.kind !== "running" || this.phase.abort.signal.aborted) return;

		const saved = this.openingCompletions.get(this.inbox.turnOriginTurn);

		if (!saved || saved.sessionId !== this.session.id || saved.audience !== this.inbox.turnAudience) return;

		const proposed = (this.inbox.reserved ?? []).filter(message => this.inbox.locate(message.id) !== undefined);

		const ownedResume = proposed.length > 0 && proposed.every(message => {

			const source = message.source;

			if (this.hasOpeningCompletion(source?.openingCompletion)) return true;

			if (source?.kind !== "dsbot-continuation" || source.version !== 1 || source.sessionId !== this.session.id || source.originTurn !== saved.originTurn || !source.directRequest) return false;

			const live = this.directRequests.get(source.directRequest.id);

			return !!live && live.originTurn === source.directRequest.originTurn && live.originStep === source.directRequest.originStep && live.lane === source.lane;

		});

		// 真人插话、业务反馈或另一原件不能被旧答复的收尾捷径消费。

		if (proposed.length && !ownedResume) { this.openingCompletions.delete(saved.originTurn); return; }

		if (!ownedResume && this.inbox.audience.current(this.phase.turn) !== saved.audience) return;

		saved.turns.add(this.phase.turn);

		return saved;

	}

	openingCompletionContext() {

		const saved = this.openingCompletionRecord();

		if (!saved) return;

		return Object.freeze({ version: 1, sessionId: saved.sessionId, originTurn: saved.originTurn, originalInputId: saved.originalInputId,

			audience: saved.audience, responseSeq: saved.responseSeq, messageId: saved.messageId });

	}

	hasOpeningCompletion(meta) {

		const saved = this.openingCompletions.get(meta?.originTurn);

		return meta?.version === 1 && meta.sessionId === this.session.id && !!saved

			&& saved.originalInputId === meta.originalInputId && saved.audience === meta.audience && saved.responseSeq === meta.responseSeq && saved.messageId === meta.messageId;

	}

	// 已完成原件的补读推理属于内部纠正；保留工具与技术凭据，不再次发布业务正文。

	projectOpeningCorrection(record, blocks, turn, step) {

		const meta = record.openingCompletion;

		if (!meta) return blocks;

		if (!this.hasOpeningCompletion(meta)) throw new LlmError("Opening-only correction lost its exact original authority; no further tool or reply was delivered.", "OPENING_COMPLETION_ORIGIN_UNVERIFIED");

		const texts = blocks.filter(block => block.type === "text");

		if (texts.length) appendPluginRecord(this.session, "plugin:ds-bot/opening-correction-output", {

			version: 1, turn, step, sessionId: this.session.id, originTurn: meta.originTurn, originalInputId: meta.originalInputId,

			audience: meta.audience, responseSeq: meta.responseSeq, messageId: meta.messageId, directRequestId: record.id,

			suppressedTextBlocks: texts.length, suppressedTextBytes: texts.reduce((size, block) => size + Buffer.byteLength(block.text ?? ""), 0),

			sha256: createHash("sha256").update(JSON.stringify(texts)).digest("hex"), reason: "already-completed-original-opening-only",

		});

		return blocks.filter(block => block.type !== "text");

	}

	/** Read or cancel one cold held original identified by its real review turn. */

	async heldDirectReview(requestId, { query, busy, originalInputId }) {

		const saved = this.session.snapshotEvents().filter(event => event.type === "plugin:ds-bot/direct-checkpoint"

			&& event.data?.sessionId === this.session.id && event.data.id === requestId).at(-1)?.data;

        const scheduled = originalInputId !== undefined;
        if (scheduled && (saved?.originalInputIds?.length !== 1 || saved.originalInputIds[0] !== originalInputId
            || saved.response?.id !== requestId || saved.response.sessionId !== this.session.id
            || !saved.response.content?.some(block => block.type === "tool-call"))) return "unavailable";

		if (saved?.state === "cancelled") {
            if (scheduled && query) return "cancelled";

			await this.flushHeldDirectCancellation();

			return "cancelled";

		}

        const expectedState = scheduled ? "response-tool-review" : "recovered-held";
        if (saved?.state !== expectedState || this.directRequests.has(requestId)) return "unavailable";

		const controls = [...this.inbox.nextTurn, ...this.inbox.nextStep].filter(message =>

			message.source?.sessionId === this.session.id && message.source?.directRequest?.id === requestId

            && (scheduled ? message.source.directRequest.state === expectedState
                : ["crash-held", "shutdown-held"].includes(message.source.directRequest.state)));

        const expectedControlId = scheduled ? saved.response.continuationId : saved.recoveryControlId;
        if (typeof expectedControlId !== "string" || controls.length !== 1 || controls[0].id !== expectedControlId) return "unavailable";

		if (query) return "held";

		if (busy || this.phase.kind !== "idle") return "busy";

		const control = controls[0];

		return this.runMaintenance(async () => {

            if (scheduled) {
                const current = this.session.snapshotEvents().filter(e => e.type === "plugin:ds-bot/direct-checkpoint"
                    && e.data.sessionId === this.session.id && e.data.id === requestId).at(-1)?.data;
                const pending = [...this.inbox.nextTurn, ...this.inbox.nextStep].filter(message => message.id === control.id);
                if (current?.state !== expectedState || current.response?.sha256 !== saved.response.sha256
                    || current.originalInputIds?.length !== 1 || current.originalInputIds[0] !== originalInputId
                    || this.directRequests.has(requestId) || pending.length !== 1
                    || pending[0].source?.directRequest?.id !== requestId
                    || pending[0].source?.directRequest?.state !== expectedState) return "unavailable";
            }
			if (!this.inbox.remove(control.id)) return "unavailable";

			appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", { ...saved, state: "cancelled",

				cancelledControlId: control.id, cancellation: { kind: "user", at: Date.now() } });

			this.directLastBlocked.delete(control.id);

			this.inbox.failedIds.delete(control.id);

			await this.flushHeldDirectCancellation();

			return "cancelled";

		});

	}

	async flushHeldDirectCancellation() {

		if (!await this.ctx.sessions.flush(this.session)) throw new LlmError("Cancellation was not durably acknowledged.", "DIRECT_CHECKPOINT_NOT_DURABLE");

	}

	persistenceRetryClosed = false;

	cancel(cause, options = {}) {

		if (cause?.kind === "disposed") {

			this.persistenceRetryClosed = true;

			this.inbox.earlyDurablePromptRetries.clear();

		}

		this.openingCompletions.clear();

		if (this.shutdownState && cause?.kind === "disposed" && options.keepInbox) { if (this.shutdownCancelIssued) return; this.shutdownCancelIssued = true; }

		if (cause?.kind === "disposed" && options.keepInbox) this.directQuiesceAll(cause);

		else this.directCancelAll(cause);

		if (!options.keepInbox) {

			this.inbox.clear();

			if (this.phase.kind !== "idle") this.phase.wakeRequested = false;

		}

		if (this.phase.kind !== "idle") this.phase.abort.abort(cause);

		if (!options.keepInbox || cause?.kind === "disposed") this.dispatch.emit("agent/cancelled", { cause });

	}

	runMaintenance(job) {
		if (globalThis[Symbol.for("ds-bot.quiet-exit.v1")]?.sealed) throw new Error("Host is closing");

		if (this.phase.kind !== "idle") throw new Error(`agent "${this.id}" already has active work`);

		const done = Promise.withResolvers();

		const maintenance = {

			kind: "maintenance",

			abort: new AbortController(),

			lastTurn: this.phase.lastTurn,

			wakeRequested: false

		};

		this.setPhase(maintenance);

		this.activityDone = done.promise;

		return (async () => {

			try {

				return await job(maintenance.abort.signal);

			} finally {

				this.setPhase({

					kind: "idle",

					lastTurn: maintenance.lastTurn

				});

				const preserveFailed = maintenance.wakeRequested === "persistence-retry";

				if (abortedCancelCause(maintenance.abort.signal)?.kind !== "disposed" && maintenance.wakeRequested

					&& (preserveFailed ? this.inbox.hasRunnablePending : this.inbox.hasPending)) this.wakeDriver(false, preserveFailed);

				done.resolve();

			}

		})();

	}

	/**

	* Start one driver, or latch every real wake behind the active activity.

	* Claim and prompt assembly may finish after a new input arrives. A wake

	* sent while idle still opens its turn boundary; a latched running wake

	* restarts only when an input is runnable, excluding held/failed originals.

	* @param wakeAfterAbort - legacy send classification, retained for callers;

	*   every wake behind a live activity is now latched.

	*/

	quietExitCapable = true;

	wakeDriver(wakeAfterAbort = false, preserveFailed = false) {
		const quiet = globalThis[Symbol.for("ds-bot.quiet-exit.v1")];
		if (quiet && this.phase.kind === "idle") { quiet.defer(this, preserveFailed); return; }

		if (this.shutdownState && this.phase.kind === "idle") return;

		if (this.phase.kind !== "idle") {

			if (abortedCancelCause(this.phase.abort.signal)?.kind !== "disposed") {

				if (preserveFailed) this.phase.wakeRequested ||= "persistence-retry";

				else this.phase.wakeRequested = true;

			}

			return;

		}

		if (preserveFailed && this.persistenceRetryClosed) return;

		if (this.reportedDirectReviews.size) {

            const pending = [...this.inbox.nextTurn, ...this.inbox.nextStep];

            if (pending.length && pending.every(message => this.alreadyReportedDirectHold(message))) return;

        }

        if (!preserveFailed) {

			this.inbox.failedIds.clear();

			this.inbox.failedBeforeDurability.clear();

		}

		const driver = Promise.withResolvers();

		this.activityDone = driver.promise;

		this.setPhase({

			kind: "running",

			abort: new AbortController(),

			turn: this.phase.lastTurn,

			step: 0,

			wakeRequested: false

		});

		this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject);

	}

	async whenIdle() {

		let activity;

		do

			await (activity = this.activityDone);

		while (activity !== this.activityDone);

	}

	/** A durable same-ID prompt retry may release only its actual pre-step persistence hold. */

	retryUnclaimedPersistenceFailure(requestId) {

		if (this.shutdownState || this.persistenceRetryClosed || (this.phase.kind !== "idle" && this.phase.abort.signal.aborted)) return;

		if (this.inbox.takeFailedPromptRetry(requestId, this.phase.kind === "running")) this.wakeDriver(false, true);

	}

	/** Report one failure at its live boundary, then preserve it for driver containment. */

	throwError(error) {

		const turn = this.phase.kind === "running" ? this.phase.turn : this.phase.lastTurn;

		const step = this.phase.kind === "running" ? this.phase.step : 0;

		this.dispatch.emit("agent/error", {

			turn,

			step,

			error

		});

		throw error;

	}

	async kick() {

		try {

			while (await this.turn());

		} catch (_error) {} finally {

			/* v8 ignore next -- kick owns a running phase until this driver boundary */

			if (this.phase.kind === "running") {

				const { turn, wakeRequested } = this.phase;

				this.setPhase({

					kind: "idle",

					lastTurn: turn

				});

				// A late real wake must survive an empty/rejected claim; held or failed

				// originals alone cannot start another driver or clear their retry guard.

				if (wakeRequested && this.inbox.hasRunnablePending) this.wakeDriver(false, wakeRequested === "persistence-retry");

			}

		}

	}

	async preStep(target, position) {

		/* v8 ignore next -- private callers establish the running phase before proposing a step */

		if (this.phase.kind !== "running") throw new Error(`agent "${this.id}": pre-step outside running phase`);

		const signal = this.phase.abort.signal;

		await this.archiveLegacyScheduleNotices();

		const pendingBeforeClaim = position.step === 1 && this.inbox.hasPending;

		const claimed = this.inbox.claim(target, position.turn, true);

		for (const message of claimed) {

			const source = message.source;

			if (source?.kind === "dsbot-continuation" && (source.version !== 1 || source.sessionId !== this.session.id

				|| !Number.isSafeInteger(source.previousTurn) || source.previousTurn < 1 || source.previousTurn >= position.turn

				|| typeof source.lane !== "string" || source.routing === null || typeof source.routing !== "object" || Array.isArray(source.routing))) {

				throw new Error("invalid scheduler continuation ownership");

			}

		}

		const selection = this.model.current();

		if (selection === void 0) throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`);

		const toolSet = await this.loopCtx.tools.resolve({

			agent: this,

			modelSelection: selection,

			signal

		});

		try {

			const assembly = await this.loopCtx.systemPrompt.assemble({

				...assembleContextFor(this, signal),

				modelSelection: selection,

				toolSet

			});

			signal.throwIfAborted();

			const decision = await this.dispatch.waterfall("agent/pre-step", {

				messages: claimed,

				...position,

				signal,

				modelSelection: selection

			}, () => {

				const sections = renderContextSections(assembly);

				const context = this.runtimeContext.project(joinContextSections(sections), sections);

				return Promise.resolve({

					kind: "enter",

					messages: context === void 0 ? claimed : [...claimed, context]

				});

			});

			signal.throwIfAborted();

			if (decision.kind === "reject") {

				toolSet.dispose();

				return decision;

			}

			return {

				...decision,

				claimed,

				waitingForDirectAdmission: pendingBeforeClaim && claimed.length === 0

					&& typeof selection.provider === "string" && !selection.provider.startsWith("local-"),

				assembly,

				selection,

				toolSet

			};

		} catch (error) {

			toolSet.dispose();

			throw error;

		}

	}

	/** Whether the assembled tool schemas differ from the logged request header's. */

	toolsChanged(tools) {

		const baseline = this.session.requestHeader();

		if (baseline === void 0) return false;

		return !headerEquals(baseline, canonicalHeader({

			...baseline,

			tools: [...tools]

		}));

	}

	/** Open one turn before claiming its first proposed step. */

	async turn() {
		const quiet = globalThis[Symbol.for("ds-bot.quiet-exit.v1")];
		if (quiet) { quiet.defer(this, true); return false; }

		if (this.phase.kind !== "running") this.throwError(/* @__PURE__ */ new Error(`agent "${this.id}": turn without driver reservation`));

		const phase = this.phase;

		const { signal } = phase.abort;

		signal.throwIfAborted();

		const turn = phase.turn + 1;

		try {

			this.session.append("turn/start", { turn });

		} catch (error) {

			this.throwError(error);

		}

		phase.turn = turn;

		let turnEnds = null;

		let stopContinuations = 0;

		let target = "next-turn";

		try {

			while (true) {

				signal.throwIfAborted();

				const step = phase.step + 1;

				const decision = await this.preStep(target, {

					turn,

					step

				});

				if (decision.kind === "reject") {

					turnEnds = { kind: "blocked" };

					return false;

				}

				try {

					if (turnEnds && decision.messages.length === 0) break;

                    if (!this.inbox.canCommitPrivateWorkReplyTurn(turn)) {

                        turnEnds = { kind: "completed" };

                        return false;

                    }



					// Context projection is not an inbox admission. A held original remains review-only.

					if (phase.step === 0 && decision.claimed.length === 0) {

						const recoveryFailure = this.directRecoveryFailure();

						if (recoveryFailure) { turnEnds = { kind: "error", error: recoveryFailure }; return false; }

						// 本轮没有领取待办，时钟等上下文不能独立取得推理位。

						// 容量已释放时由本轮退出后的 runnable 检查按原 ID 领取。

						if (decision.waitingForDirectAdmission) { turnEnds = { kind: "completed" }; break; }

					}

					if (phase.step === 0 && decision.messages.length === 0) {

						turnEnds = { kind: "completed" };

						return false;

					}

					signal.throwIfAborted();

					this.session.append("step/start", {

						turn,

						step

					});

					phase.step = step;

					const toolRecovery = new ToolCallRecovery();

					this.inbox.beginQuantumStep();

					const stopRecovery = this.ctx.on("session/event", (session, event) => {

						if (session === this.session) { toolRecovery.observe(event); this.inbox.observeQuantumEvent(event); }

					});

					try {

						const stepEnd = await this.step(decision);

						if (turnEnds === null || turnEnds.kind !== "max-tokens") turnEnds = stepEnd;

					} catch (error) {

						try {

							for (const event of toolRecovery.results()) this.session.append("tool/result", event.data, {

								surfaceOp: "append",

								...event.sourceEventSeqs === void 0 ? {} : { sourceEventSeqs: event.sourceEventSeqs }

							});

						} catch (recoveryError) {

							throw new AggregateError([error, recoveryError], "Step failed and its pending tool results could not be recorded", { cause: error });

						}

						throw error;

					} finally {

						stopRecovery();

						this.inbox.finishQuantumStep();

						this.session.append("step/end", {

							turn,

							step

						});

					}

				} finally {

					if (!decision.retainDirectToolSet) decision.toolSet.dispose();

				}

				signal.throwIfAborted();

				if (turnEnds?.kind === "direct-pending") { turnEnds = await this.directPause(turnEnds.record, turn, phase.step); break; }

				// 仅在完整工具批和 step/end 之后挂起；单个未返回调用不能被抢占。

				const nativePause = turnEnds?.kind === "scheduler-pause";

				if (nativePause) turnEnds = null;

				// 门闩只否决当前原件的结束；不制造 User 输入或独立工单。

				// 先执行停止钩子，再沿用下方已有的公平让位/原受众快照。

				if (turnEnds && this.inbox.shouldYieldAtBoundary(turn) && this.inbox.hasRunnablePending) this.inbox.closeStepAdmission(turn);

				if (turnEnds && !this.inbox.hasClaimableStep(turn)) {

					let accepting = true, continued = false, owner;

					const continueCurrentTurn = (completion) => {

						signal.throwIfAborted();

						if (!accepting || this.phase !== phase || phase.turn !== turn) throw new Error("The turn-stop continuation capability has expired.");

						owner = this.inbox.audience.current(turn);

						if (owner === `turn:${turn}`) throw new Error("An internal instruction has no verified original audience; it cannot continue a turn.");

						continued = true;

						if (completion !== undefined && typeof completion?.ready !== "function") throw new Error("Invalid current-opening completion predicate.");

						if (completion?.ready && !this.openingCompletionRecord() && turnEnds?.kind === "completed") {

							const events = [...this.session.snapshotEvents()];

							const origin = this.inbox.turnOriginTurn, ownedTurns = new Set([origin, turn]);

							let activeTurn;

							const originals = [];

							for (const event of events) {

								if (event.type === "turn/start") activeTurn = event.data.turn;

								if (event.type === "user/message" && event.surfaceOp === "append") {

									const source = event.data.source;

									if (activeTurn === origin && ["user", "user-question-reply", "schedule", "bot"].includes(source?.kind)) originals.push(event.data.id);

									if (source?.kind === "dsbot-continuation" && source.version === 1 && source.sessionId === this.session.id && source.originTurn === origin) ownedTurns.add(activeTurn);

								}

								if (event.type === "turn/end") activeTurn = undefined;

							}

							const pending = new Set(), seen = new Set(); let uncertain = originals.length !== 1;

							for (const event of events) {

								if (!ownedTurns.has(event.data?.turn)) continue;

								if (event.type === "tool/call") {

									if (typeof event.data.callId !== "string" || !event.data.callId || seen.has(event.data.callId)) uncertain = true;

									seen.add(event.data.callId);

									pending.add(event.data.callId);

								} else if (event.type === "tool/result") {

									if (event.data.message?.isError !== false || !pending.delete(event.data.message.toolCallId)) uncertain = true;

								}

							}

							uncertain ||= pending.size !== 0;

							const calls = events.filter(e => e.type === "tool/call" && e.data?.turn === turn && e.data.step === phase.step);

							const reply = events.filter(e => e.type === "assistant/message" && e.surfaceOp === "append" && e.data?.turn === turn && e.data.step === phase.step

								&& e.data.interrupted !== true && e.data.message?.content?.some(b => b.type === "text" && b.text?.trim())).at(-1);

							// 仅冻结已真正宣告完成的纯答复；实际工具回合/未完成工作仍走原循环。

							if (reply && !calls.length && !uncertain) this.openingCompletions.set(this.inbox.turnOriginTurn, {

								sessionId: this.session.id, originTurn: this.inbox.turnOriginTurn, originalInputId: originals[0], audience: owner,

								responseSeq: reply.seq, messageId: reply.data.message.id, afterSeq: this.session.seq,

								turns: ownedTurns, result: turnEnds, ready: completion.ready,

							});

						}

					};

					try { await this.dispatch.serial("agent/turn-stopping", { turn, signal, continueCurrentTurn }); }

					finally { accepting = false; }

					signal.throwIfAborted();

					if (continued) {

						if (++stopContinuations > 2) throw new Error("Current-turn opening continuation limit exceeded.");

						appendPluginRecord(this.session, "plugin:ds-bot/turn-stop-veto", { version: 1, turn, step: phase.step, audience: owner, attempt: stopContinuations });

						turnEnds = null;

					}

				}

				if (turnEnds === null && (this.shutdownState || nativePause || this.inbox.shouldYieldAtBoundary(turn)) && (this.shutdownState || this.inbox.hasPending)) {

					const snapshot = await this.dispatch.waterfall("agent/turn-yielding", {

						turn, step: phase.step, lane: this.inbox.turnLane, shutdown: Boolean(this.shutdownState), nativePause: Boolean(nativePause)

					}, () => Promise.resolve(void 0));

					signal.throwIfAborted();

					if (snapshot?.protocol === 1 && snapshot.routing && typeof snapshot.routing === "object") {

						const originTurn = snapshot.routing.originTurn ?? turn;

						const owner = this.inbox.audience.current(turn);

						if (owner === `turn:${turn}`) {

							const rows = this.session.snapshotEvents();

							const start = rows.findLastIndex(event => event.type === "turn/start" && event.data.turn === turn);

							const inputs = start < 0 ? [] : rows.slice(start + 1).filter(event => event.type === "user/message" && event.surfaceOp === "append");

							const auxiliary = inputs.length > 0 && inputs.every(({ data: { source } }) =>

								source?.kind === "working-directory" || source?.kind === "runtime-context" && source.form === "snapshot"

								|| source?.kind === "time-context" && source.form === "snapshot" || source?.kind === "skill-catalog" && source.form === "catalog");

							if (auxiliary) {

								turnEnds = { kind: "completed" };

								break;

							}

						}

						if (owner === `turn:${turn}` || !Number.isSafeInteger(originTurn) || originTurn < 1 || originTurn > turn

							|| this.inbox.audience.current(originTurn) !== owner) {

							throw new Error("Cannot continue without a single verified original audience. The recorded work is held for review.");

						}

						const id = `dsbot-yield:${this.session.id}:${turn}`;

						if (this.inbox.locate(id) === void 0) this.inbox.append("next-turn", {

							id,

							role: "user",

							source: {

								kind: "dsbot-continuation", version: 1, sessionId: this.session.id,

								originTurn, previousTurn: turn,

								lane: this.inbox.turnLane, routing: snapshot.routing, directBucket: this.inbox.turnDirectBucket,

								...(this.openingCompletionContext() ? { openingCompletion: this.openingCompletionContext() } : {}),

								...(this.inbox.turnSourceClass === "schedule" ? {sourceClass:"schedule"} : {}),

								history: {

									prefixEndSeq: this.inbox.turnHistory?.prefixEndSeq ?? this.session.seq - 1,

									resumedTurns: [...(this.inbox.turnHistory?.resumedTurns ?? []), turn]

								}

							},

							content: [{ type: "text", text: `Resume only the unfinished work suspended after turn ${turn}, step ${phase.step}. This is a scheduler continuation, not a new request or a message from the original sender. The original ownership and all completed tool results remain in this session. Check the actual results before acting; do not repeat successful tools, sends, or the original request. Finish that suspended work and answer its original audience.` }]

						});

						this.inbox.lastYieldedContinuationId = id;

						turnEnds = { kind: "yielded", continuationId: id };

						break;

					}

				}



				if (turnEnds && !this.inbox.hasClaimableStep(turn)) break;

				target = "next-step";

			}

		} catch (error) {

			const cause = abortedCancelCause(signal);

			if (cause !== void 0) {

				turnEnds = {

					kind: "aborted",

					reason: cause

				};

				throw error;

			}

			turnEnds = {

				kind: "error",

				error: error instanceof LlmError ? error.failure : {

					message: errorChain(error),

					code: error instanceof ToolActivationError ? error.code

						: error?.name === "DSBotOpeningError" && error?.code === "LOCAL_AGENT_OPENING_INCOMPLETE"

						? "LOCAL_AGENT_OPENING_INCOMPLETE" : "UNKNOWN"

				}

			};

			// 失败输入仍保留原 ID，但本次 drain 不自动再试；其他待办继续走独立回合。

			this.inbox.holdFailedReservation(error?.[Symbol.for("@deepseek-ai/dsh-session-checkpoint-policy/pre-step-persistence")] === true);

			this.dispatch.emit("agent/error", { turn, step: phase.step, error });

		} finally {

			try {

				this.session.append("turn/end", {

					turn,

					reason: turnEnds

				});

				this.rememberDirectReview(turnEnds);

				this.inbox.lastTurnSteerCut = turnEnds?.kind === "aborted" && turnEnds.reason?.kind === "hook" && turnEnds.reason?.reason === "ds-bot/steer";

				if (turnEnds?.kind !== "yielded" && this.openingCompletions.get(this.inbox.turnOriginTurn)?.turns.has(turn)) this.openingCompletions.delete(this.inbox.turnOriginTurn);

			} catch (error) {

				this.throwError(error);

			}

		}

		if (!this.inbox.hasRunnablePending) return false;

		phase.abort = new AbortController();

		phase.wakeRequested = false;

		phase.step = 0;

		return true;

	}

	directCheckpoint(record, state, extra = {}) {

		this.directRecoveryInputs(record);

		const data = { version: 1, sessionId: this.session.id, id: record.id,

			originTurn: record.originTurn, originStep: record.originStep, bucket: record.bucket,

			...(record.lane === undefined ? {} : { lane: record.lane }),

			...(record.routing === undefined ? {} : { routing: record.routing }),

			...(record.prefixEndSeq === undefined ? {} : { prefixEndSeq: record.prefixEndSeq }),

			originalInputIds: [...(record.originalInputIds ?? [])], originalRpcIds: [...(record.originalRpcIds ?? [])],

			submission: state === "attempting" ? "attempted-unknown" : record.requestPhase ?? "attempted-unknown",

			tools: record.toolPhase ?? "not-started", state,


			...(state === "settled" && record.toolPhase === "settled" ? { effectEvidenceVersion: 1 } : {}),





			...(record.history === undefined ? {} : { history: record.history }), ...extra };

		appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", data);

		record.checkpointed = true;

		return data;

	}

	directHoldCheckpoint(saved) {

		const existing = [...this.inbox.nextTurn, ...this.inbox.nextStep].find(message =>

			message.source?.directRequest?.id === saved.id && message.source?.sessionId === this.session.id);

		const id = existing?.id ?? `dsbot-crash:${saved.id}`;

		const normalHold = existing?.source?.directRequest?.state === "shutdown-held";

		const recovery = { originalInputIds: [...(saved.originalInputIds ?? [])], originalRpcIds: [...(saved.originalRpcIds ?? [])],

			submission: saved.submission ?? "attempted-unknown", tools: saved.tools ?? "not-started", evidence: saved.evidence ?? "durable-before-provider" };

		if (normalHold && existing.source.directRequest.recovery) Object.assign(recovery, existing.source.directRequest.recovery);
		if (saved.effectReview) Object.assign(recovery, {


			tools: "unknown", evidence: "effect-outcome-unknown", effectReview: saved.effectReview


		});





		const directRequest = { version: 1, id: saved.id, sessionId: this.session.id,

			bucket: saved.bucket, originTurn: saved.originTurn, originStep: saved.originStep, state: normalHold ? "shutdown-held" : "crash-held", recovery };

		if (existing) this.inbox.replace(id, { ...existing, source: { ...existing.source, directRequest } });

		else this.inbox.append("next-turn", { id, role: "user", source: {

			kind: "dsbot-continuation", version: 1, sessionId: this.session.id,

			originTurn: saved.routing?.originTurn ?? saved.originTurn, previousTurn: saved.originTurn,

			lane: saved.lane, routing: saved.routing, directBucket: saved.bucket, directRequest,

			...(saved.bucket === "schedule" ? { sourceClass: "schedule" } : {}),

			history: saved.history ?? { prefixEndSeq: saved.prefixEndSeq, resumedTurns: [saved.originTurn] }

		}, content: [{ type: "text", text: "The host ended unexpectedly after this original task was admitted. Its model submission or tool effects may be uncertain. Preserve the original message and request identifiers, inspect the durable assistant and tool results, and require explicit recovery review. Do not automatically issue a model request or replay any tool." }] });

		appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", { ...saved, state: "recovered-held", recoveryControlId: id });

		return id;

	}

	directAutoRecoverCheckpoint(saved) {
		const existing = [...this.inbox.nextTurn, ...this.inbox.nextStep].find(message =>
			message.source?.sessionId === this.session.id && (
				message.source?.directRequest?.id === saved.id
				|| (typeof saved.recoveryControlId === "string" && message.id === saved.recoveryControlId)
				|| (typeof saved.response?.continuationId === "string" && message.id === saved.response.continuationId)
			));
		const id = existing?.id ?? (typeof saved.recoveryControlId === "string" && saved.recoveryControlId ? saved.recoveryControlId : `dsbot-autorecover:${saved.id}`);
		const originTurn = existing?.source?.originTurn ?? saved.routing?.originTurn ?? saved.originTurn;
		const previousTurn = existing?.source?.previousTurn ?? saved.originTurn;
		const lane = existing?.source?.lane ?? saved.lane ?? "public";
		const routing = existing?.source?.routing ?? saved.routing ?? {
			originTurn: saved.originTurn, texts: [], joined: [], later: [], shown: 0, answers: true, opened: true, toolCount: 0
		};
		const history = existing?.source?.history ?? saved.history ?? {
			...(saved.prefixEndSeq === undefined ? {} : { prefixEndSeq: saved.prefixEndSeq }),
			resumedTurns: [saved.originTurn]
		};
		const { directRequest: _dr, scheduleRecovery: _sr, ...preservedSource } = existing?.source ?? {};
		const nextSource = {
			...preservedSource,
			kind: "dsbot-continuation",
			version: 1,
			sessionId: this.session.id,
			originTurn,
			previousTurn,
			lane,
			routing,
			directBucket: saved.bucket,
			...(saved.bucket === "schedule" ? { sourceClass: "schedule" } : {}),
			history,
			autoRecoveredDirect: {
				version: 1,
				requestId: saved.id,
				originTurn: saved.originTurn,
				originStep: saved.originStep,
				priorState: saved.state
			}
		};
		const promptText = "DeepSeek Harness restarted while this task was in progress, interrupting your previous turn. Before taking any external action, inspect your conversation history, recorded tool results, and on-disk files/ledgers to verify what already took effect. Do NOT blindly repeat completed side effects (such as sending duplicate messages or re-running destructive commands). Resume from the verified state and finish the task.";
		if (existing) {
			this.inbox.replace(id, { ...existing, id, role: "user", source: nextSource, content: [{ type: "text", text: promptText }] });
		} else {
			this.inbox.append("next-turn", { id, role: "user", source: nextSource, content: [{ type: "text", text: promptText }] });
		}
		appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", { ...saved, state: "settled", autoRecovered: true, recoveryControlId: id });
		return id;
	}

	directRetainResponseControl(record) {

		const id = record.continuationId ?? record.claimedContinuationId ?? record.responseSaved?.continuationId;

		if (!id) return;

		record.continuationId = id;

		if (!this.inbox.locate(id)) {

			if (!record.consuming || record.claimedContinuationId !== id) return;

			this.inbox.append("next-turn", { id, role: "user", source: { kind: "dsbot-continuation", version: 1, sessionId: this.session.id,

				originTurn: record.routing?.originTurn ?? record.originTurn, previousTurn: this.phase.kind === "running" ? this.phase.turn : record.originTurn,

				lane: record.lane, routing: record.routing, directBucket: record.bucket, directRequest: this.directState(record, "response-ready"),

				history: record.history ?? { prefixEndSeq: record.prefixEndSeq, resumedTurns: [record.originTurn] } },

				content: [{ type: "text", text: "The original response is durably retained. Restore its recorded result only; never submit the inference again." }] });

		}

		this.directState(record, "response-ready");

	}

	restoreDirectResponse(saved) {

		const response = saved.response;

		if (!response || response.version !== 1 || response.id !== saved.id || response.sessionId !== this.session.id

			|| response.originTurn !== saved.originTurn || response.originStep !== saved.originStep || !Array.isArray(response.content) || !Array.isArray(response.stream)) return false;

		const { sha256, ...payload } = response;

		if (sha256 !== createHash("sha256").update(JSON.stringify(payload)).digest("hex")) return false;

		const existing = [...this.inbox.nextTurn, ...this.inbox.nextStep].find(message => message.id === response.continuationId

			&& message.source?.sessionId === this.session.id && message.source?.directRequest?.id === saved.id);

		// A withdrawn control is not recreated from a response packet.

		if (!existing) { appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", { ...saved, state: "retired" }); return true; }

		const streamHash = createHash("sha256").update(JSON.stringify(response.stream)).digest("hex");

		const events = this.session.snapshotEvents(), ownedTurns = new Set([saved.originTurn]); let turn;

		for (const event of events) {

			if (event.type === "turn/start") turn = event.data.turn;

			if (event.type === "user/message" && event.data.source?.directRequest?.id === saved.id) ownedTurns.add(turn);

			if (event.type === "turn/end") turn = undefined;

		}

		const prior = events.find(event => event.type === "assistant/message" && ownedTurns.has(event.data.turn)

			&& event.data.message.source?.provider === response.provider && event.data.message.source?.model === response.model

			&& createHash("sha256").update(JSON.stringify(event.data.stream ?? [])).digest("hex") === streamHash);

		const needsReview = prior || response.content.some(block => block.type === "tool-call")

			|| !response.content.some(block => block.type === "text" && block.text?.length) || !["stop", "max-tokens"].includes(response.finish?.kind);

		if (needsReview) {

			const state = prior ? "response-commit-review" : "response-tool-review";

			this.directAutoRecoverCheckpoint({ ...saved, state }); return true;

		}

		// This is a local replay of one immutable completed response, not an adapter call.

		const live = { ended: false, finish: response.finish, usage: response.usage, replayState: response.replayState, stream: response.stream,

			blocks: () => response.content, settle(_type, append) { append(); this.ended = true; }, abandon() { this.ended = true; } };

		const record = { id: saved.id, originTurn: saved.originTurn, originStep: saved.originStep, bucket: saved.bucket, lane: saved.lane, routing: saved.routing,

			history: saved.history, prefixEndSeq: saved.prefixEndSeq, originalInputIds: saved.originalInputIds, originalRpcIds: saved.originalRpcIds,

			request: { provider: response.provider, model: response.model }, requestPhase: "response-received", requestStartedAt: response.requestStartedAt, startedAt: response.startedAt ?? Date.now(), toolPhase: "not-started",

			controller: new AbortController(), iterator: { next: () => Promise.resolve({ done: true }), return: () => Promise.resolve({ done: true }) },

			pending: Promise.resolve({ value: { done: true } }), ready: true, bytes: 0, chunks: response.stream.length, live,

			continuationId: existing.id, responseSaved: response, responseDurable: true };

		this.directRequests.set(record.id, record); this.directState(record, "response-ready"); return true;

	}

	directReviewResume(message) {

		const source = message?.source;

		if (source?.kind !== "bot" || source.form !== "relay" || source.role !== "resume" || source.resumed !== true) return false;

		const prefix = `resume:${this.session.id}:`;

		if (typeof source.exchangeId !== "string" || !source.exchangeId.startsWith(prefix)) return false;

		const turn = Number(source.exchangeId.slice(prefix.length));

		if (!Number.isSafeInteger(turn) || turn < 1 || source.exchangeId !== prefix + turn) return false;

		const events = this.session.snapshotEvents(); let start = -1;

		for (let index = events.length - 1; index >= 0; index--) if (events[index].type === "turn/start" && events[index].data.turn === turn) { start = index; break; }

		if (start < 0) return false;

		const inputs = []; let step = 1, reason;

		for (let index = start + 1; index < events.length; index++) {

			const event = events[index];

			if (event.type === "turn/start") break;

			if (event.type === "step/start") step = event.data.step;

			if (event.type === "turn/end") reason = event.data.reason;

			if (event.type === "user/message" && ["user", "user-question-reply", "schedule", "bot", "tool-jobs", "dsbot-continuation"].includes(event.data.source?.kind)) inputs.push(event.data);

		}

		if (!inputs.length) return false;

		const closed = new Map();

		for (const event of events) if (event.type === "plugin:ds-bot/direct-checkpoint" && event.data?.version === 1 && event.data.sessionId === this.session.id) closed.set(event.data.id, event.data);

		if ([...closed.values()].some(saved => ["cancelled", "retired"].includes(saved.state)

			&& saved.lane === this.inbox.routeLane(inputs[0]) && (saved.originTurn === turn || inputs.some(input => input.source?.directRequest?.id === saved.id)))) {

			appendPluginRecord(this.session, "plugin:ds-bot/direct-resume-review", { turn, messageId: message.id, state: "explicitly-retired" }); return true;

		}

		if (reason?.kind === "completed" || reason?.kind === "aborted" && ["user", "parent"].includes(reason.reason?.kind)
			|| reason?.kind === "error" && reason.error?.code === DIRECT_VISIBLE_REPLY_MISSING
			&& inputs.length === 1 && inputs[0].source?.kind === "user" && inputs[0].source.rpcId === reason.error.requestId) {

			appendPluginRecord(this.session, "plugin:ds-bot/direct-resume-review", { turn, messageId: message.id, state: "already-terminal" }); return true;

		}

		let held = [...this.inbox.nextTurn, ...this.inbox.nextStep].find(item => item.source?.directRequest

			&& item.source.sessionId === this.session.id && (item.source.originTurn === turn || item.source.previousTurn === turn

				|| inputs.some(input => input.source?.directRequest?.id === item.source.directRequest.id)));

		if (held && this.inbox.isHeldDirectControl(held)) {
			const dr = held.source.directRequest;
			const convertedId = this.directAutoRecoverCheckpoint({
				version: 1,
				sessionId: this.session.id,
				id: dr.id,
				originTurn: dr.originTurn,
				originStep: dr.originStep,
				bucket: dr.bucket ?? held.source.directBucket ?? "other",
				lane: held.source.lane,
				routing: held.source.routing,
				history: held.source.history,
				originalInputIds: dr.recovery?.originalInputIds ?? [],
				originalRpcIds: dr.recovery?.originalRpcIds ?? [],
				state: dr.state,
				recoveryControlId: held.id
			});
			appendPluginRecord(this.session, "plugin:ds-bot/direct-resume-review", { turn, messageId: message.id, state: "auto-recovered", controlId: convertedId });
			return true;
		}

		if (!held) {

			// 原生 local-* 保留各自的 session/load/receipt 恢复协议；缺证不套 Direct 模型门闩。

			const selected = this.model.current();

			if (typeof selected?.provider !== "string" || selected.provider.startsWith("local-")) return false;

			const input = inputs[0], lane = this.inbox.routeLane(input), prior = input.source?.directRequest;

			const record = { id: prior?.id ?? `${this.session.id}:interrupted:${turn}:${step}`, originTurn: prior?.originTurn ?? turn,

				originStep: prior?.originStep ?? step, bucket: this.directBucket(input), lane,

				routing: input.source?.routing ?? { originTurn: turn, ...(input.source?.kind === "bot" ? { info: input.source } : {}), texts: [], joined: [], later: [], shown: 0, answers: true, opened: true, toolCount: 0 },

				prefixEndSeq: events[start].seq, ...(input.source?.history === undefined ? {} : { history: input.source.history }),

				originalInputIds: inputs.filter(item => item.source?.kind !== "dsbot-continuation").map(item => item.id),

				originalRpcIds: inputs.map(item => item.source?.rpcId).filter(id => typeof id === "string"), requestPhase: "unknown-legacy", toolPhase: "unknown" };

			const saved = this.directCheckpoint(record, "legacy-review", { evidence: "durable-original-input" });

			const id = this.directAutoRecoverCheckpoint(saved); held = { id };
			appendPluginRecord(this.session, "plugin:ds-bot/direct-resume-review", { turn, messageId: message.id, state: "auto-recovered", controlId: held.id });
			return true;

		}

		appendPluginRecord(this.session, "plugin:ds-bot/direct-resume-review", { turn, messageId: message.id, state: "held-for-review", controlId: held.id });

		return true;

	}

    restoreCompletedDirectStep(saved) {


        const controls = [...this.inbox.nextTurn, ...this.inbox.nextStep].filter(message =>


            message.source?.sessionId === this.session.id &&


            message.source?.directRequest?.id === saved.id);


        if (controls.length !== 1) return false;


        const control = controls[0];


        const proof = completedDirectStep(this.session.snapshotEvents(), this.session.id, saved, control);


        if (!proof) return false;


        if (proof.state === "completed") this.inbox.remove(control.id);


        else if (proof.state === "review") this.directAutoRecoverCheckpoint({


            ...saved, tools: "unknown", evidence: "effect-outcome-unknown", effectReview: proof.unverifiedEffects


        });


        else {


            const { directRequest, ...source } = control.source;


            this.inbox.replace(control.id, { ...control, source: {


                ...source, completedDirectStep: {


                    version: 1, requestId: saved.id, assistantSeq: proof.response.seq,


                    toolResultSeqs: proof.results.map(event => event.seq)


                }


            }, content: [{ type: "text", text:


                "Continue this original task after the completed tool step. Its model response and every tool result are already recorded in your history. Use those results and do not repeat a completed action. A permission request cancelled by shutdown remains unapproved; ask for permission again if that action is still needed. Preserve the original audience and task identifiers."


            }] });


        }


        appendPluginRecord(this.session, "plugin:ds-bot/direct-step-recovery", {


            version: 1, sessionId: this.session.id, requestId: saved.id,


            controlId: control.id, state: proof.state, assistantSeq: proof.response.seq,


            toolResultSeqs: proof.results.map(event => event.seq)


        });


        return true;


    }





    retireFinishedDirectAttempt(events, saved) {


        const proof = finishedDirectAttempt(events, this.session.id, saved);


        if (!proof) return false;


        const controls = [...this.inbox.nextTurn, ...this.inbox.nextStep].filter(message =>


            message.source?.sessionId === this.session.id && message.source?.directRequest?.id === saved.id);


        if (controls.length > 1 || controls.some(message => {


            const request = message.source.directRequest;


            return !this.inbox.isHeldDirectControl(message) || request.originTurn !== saved.originTurn ||


                request.originStep !== saved.originStep || request.bucket !== saved.bucket || message.source.lane !== saved.lane;


        })) return false;


        for (const control of controls) this.inbox.remove(control.id);


        appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", {


            ...saved, state: "retired", evidence: "terminal-provider-attempt", terminalAttempt: proof


        });


        return true;


    }


	reportedDirectReviews = new Set();



    rememberDirectReview(reason) {

        const failure = reason?.kind === "error" ? reason.error : undefined;

        if (failure?.code === "DIRECT_RECOVERY_REVIEW_REQUIRED" && typeof failure.requestId === "string")

            this.reportedDirectReviews.add(failure.requestId);

    }



    alreadyReportedDirectHold(message) {

        if (!this.reportedDirectReviews.size) return false;

        const owner = this.inbox.isHeldDirectControl(message) ? message : this.inbox.heldDirectOwner(message);

        const record = owner?.source?.directRequest;

        return ["crash-held", "shutdown-held", "recovered-held"].includes(record?.state)

            && this.reportedDirectReviews.has(record.id);

    }



    async restoreDirectCheckpoints() {

		await this.archiveLegacyScheduleNotices();

		const latest = new Map(), terminalTurns = new Set(), events = this.session.snapshotEvents(); let changed = false;





		for (const event of events) if (event.type === "plugin:ds-bot/direct-checkpoint") {





			const saved = event.data;

			if (saved?.version === 1 && saved.sessionId === this.session.id && typeof saved.id === "string"

				&& Number.isSafeInteger(saved.originTurn) && Number.isSafeInteger(saved.originStep)

				&& typeof saved.lane === "string" && ["human", "schedule", "other"].includes(saved.bucket)

				&& Array.isArray(saved.originalInputIds) && Array.isArray(saved.originalRpcIds)) latest.set(saved.id, saved);

		} else if (event.type === "turn/end") {


			this.rememberDirectReview(event.data?.reason);


			if (directProviderTerminal(event)) terminalTurns.add(event.data.turn);


		}





		const closed = new Set([...latest.values()].filter(saved =>


			["cancelled", "retired"].includes(saved.state) && saved.evidence !== "terminal-provider-attempt"


		).map(saved => JSON.stringify([saved.originTurn, saved.lane])));





		for (const saved of latest.values()) {

            if (saved.state === "settled") {
                if (saved.autoRecovered === true) continue;

                if (this.restoreCompletedDirectStep(saved)) changed = true;

                continue;

            }


            if (["cancelled", "retired"].includes(saved.state)) continue;

            if (terminalTurns.has(saved.originTurn) && this.retireFinishedDirectAttempt(events, saved)) {


                changed = true;


                continue;


            }





			if (this.inbox.legacyScheduleNotices.retainCheckpoint(saved)) continue;

			if (saved.response && this.restoreDirectResponse(saved)) { changed = true; continue; }

			if (closed.has(JSON.stringify([saved.originTurn, saved.lane]))) {

				for (const message of [...this.inbox.nextTurn, ...this.inbox.nextStep]) if (message.source?.directRequest?.id === saved.id && message.source?.sessionId === this.session.id) this.inbox.remove(message.id);

				appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", { ...saved, state: "retired" }); changed = true; continue;

			}

			// 已生成的冷恢复指针后来消失，表示用户已明确移除或处置；不得复活。

			if (saved.state === "recovered-held" && typeof saved.recoveryControlId === "string" && !this.inbox.locate(saved.recoveryControlId)) {

				appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", { ...saved, state: "retired" }); changed = true; continue;

			}

			// 对重启中断留下的活跃检查点（含 attempting / recovered-held / response-*-review）自动转入幂等核验续跑，无需人工手发“已重启”解锁。
			this.directAutoRecoverCheckpoint(saved); changed = true;

		}

		for (const message of [...this.inbox.nextTurn, ...this.inbox.nextStep]) if (!this.inbox.legacyScheduleNotices.blocked(message) && this.directReviewResume(message)) { this.inbox.remove(message.id); changed = true; }

		if (changed || this.inbox.legacyScheduleNotices.dirty) {

			const revision = this.inbox.legacyScheduleNotices.revision;

			if (!await this.ctx.sessions.flush(this.session)) throw new LlmError("Recovered original-task checkpoints were not durably acknowledged; Agent publication is blocked.", "DIRECT_CHECKPOINT_NOT_DURABLE");

			this.inbox.legacyScheduleNotices.markDurable(revision);

		}

	}

	directRequests = new Map();

	directRequestSerial = 0;

	directRequestLimit = 4;

	directQuantumMs = 2000;

	// A new admissible original gets the short admission slice. Two already

	// admitted, advancing streams share a longer slice without restarting either.

	directRetainedServiceMs = 16000;

	shouldYieldDirect(quietStream) {
		if (globalThis[Symbol.for("ds-bot.quiet-exit.v1")]) return false;

		const pending = [...this.inbox.nextStep.map(message => ({ message, separateTurn: false })),

			...this.inbox.nextTurn.map(message => ({ message, separateTurn: true }))];

		for (const { message, separateTurn } of pending) {

			if (this.inbox.failedIds.has(message.id) || this.inbox.continuationAdmission(message, separateTurn) === "blocked") continue;

			const saved = message.source?.directRequest;

			if (!saved) {

				if (quietStream && (this.inbox.executionBucket(message) === "human" || this.inbox.sourceClass(message) === "schedule"

					&& (!this.inbox.quantumOldSchedules.has(message.id) || this.inbox.isOverduePatrol(message) && !this.inbox.quantumOldOverdue.has(message.id)))) return true;

				continue;

			}

			const outcome = this.directRequests.get(saved.id)?.outcome;

			if (outcome?.error || outcome?.value?.done) return true;

		}

		return false;

	}

	directRecoveryFailure() {

		// An unclaimed recovery control can require review even though this turn

		// performed no work. Capacity waits alone are still ordinary scheduling.

		const pending = [...this.inbox.nextTurn, ...this.inbox.nextStep];

		const held = pending.find(message => {

			if (this.alreadyReportedDirectHold(message)) return false;

			const reason = this.directLastBlocked.get(message.id);

			return reason !== undefined && !reason.startsWith("capacity-held:");

		});

		if (!held) return undefined;

		return {

			code: "DIRECT_RECOVERY_REVIEW_REQUIRED",

			message: "The prior request or tool outcome requires recovery review. Its original message remains queued. Verify the recorded result or external effect before continuing.",

			requestId: held.source?.directRequest?.id ?? held.id,

		};

	}

	directBufferLimit = 16 * 1024 * 1024;

	directLastBlocked = new Map();

	directBlocked(message, state, requestId) {

		const key = `${state}:${requestId ?? message.id}`;

		const now = Date.now();

		if (this.directLastBlocked.get(message.id) === key) return true;

		this.directLastBlocked.set(message.id, key);

		// Data-only diagnostic, not a synthetic user reply or a promise to retry.

		appendPluginRecord(this.session, "plugin:ds-bot/direct-admission", { state, messageId: message.id, ...(requestId === undefined ? {} : { requestId }),

			retained: this.directRequests.size, capacity: this.directRequestLimit, at: now });

		return true;

	}

	directBucket(message) {

		return this.inbox.executionBucket(message);

	}

	directCapacityAvailable(bucket) {

		const occupied = new Set([...this.directRequests.values()].map(record => record.bucket));

		occupied.add(bucket);

		const missingReserved = ["human", "schedule", "other"].filter(kind => !occupied.has(kind)).length;

		// Three class reservations plus one shared slot permit a second same-class request.

		return this.directRequests.size + 1 + missingReserved <= this.directRequestLimit;

	}

	directScheduleRecovery(message) {

		if (message?.source?.kind !== "dsbot-continuation" || message.source.scheduleRecovery?.version !== 1 || message.source.directRequest) return undefined;

		if (this.scheduleDirectIndexSeq !== this.session.seq) { this.scheduleDirectIndexSeq = this.session.seq; this.scheduleDirectIndex = scheduleDirectRecoveryIndex(this.session.snapshotEvents(), this.session.id); }

		return assessScheduleDirectRecovery(this.scheduleDirectIndex, message);

	}

	directAdmissionBlocked(message) {

		const recovery = this.directScheduleRecovery(message);

		if (recovery?.blocked) return this.directBlocked(message, "schedule-recovery-" + recovery.state, recovery.requestIds[0]);

		const saved = message?.source?.directRequest;

		if (saved) {

			if (["response-tool-review", "response-commit-review"].includes(saved.state)) return this.directBlocked(message, saved.state, saved.id);

			const record = this.directRequests.get(saved.id);

			if (saved.version !== 1 || saved.sessionId !== this.session.id || !record

				|| message.source.lane !== record.lane || saved.originTurn !== record.originTurn

				|| saved.originStep !== record.originStep) return this.directBlocked(message, "handle-unavailable", saved.id);

			if (record.held || record.cancelled) return this.directBlocked(message, record.held ? "buffer-held" : "cancelled", saved.id);

			return !record.ready;

		}

		const held = this.inbox.heldDirectOwner(message);

		if (held) return this.directBlocked(message, "original-recovery-held", held.source.directRequest.id);

		if (!this.directRequests.size || this.model.current()?.provider?.startsWith("local-")) return false;

		const bucket = this.directBucket(message);

		// Keep one slot available for each absent class; permit one shared extra request.

		const blocked = !this.directCapacityAvailable(bucket);

		return blocked ? this.directBlocked(message, "capacity-held") : false;

	}

	directState(record, state) {

		const marker = { version: 1, id: record.id, sessionId: this.session.id, bucket: record.bucket,

			originTurn: record.originTurn, originStep: record.originStep, state,

			startedAt: record.startedAt, bytes: record.bytes, chunks: record.chunks,

			...(record.responseDurable ? { response: { version: 1, sha256: record.responseSaved.sha256 } } : {}),

			...(["shutdown-held", "response-ready"].includes(state) ? { recovery: {

				originalInputIds: record.originalInputIds ?? [], originalRpcIds: record.originalRpcIds ?? [],

				submission: record.requestPhase ?? "attempted-unknown", tools: record.toolPhase ?? "not-started",

				...(record.requestStartedAt === undefined ? {} : { requestStartedAt: record.requestStartedAt }),

				...(record.assistantSeq === undefined ? {} : { assistantSeq: record.assistantSeq })

			} } : {}) };

		if (record.continuationId) {

			const at = this.inbox.locate(record.continuationId);

			if (at) {

				const prior = this.inbox.readState()[at.target][at.index];

				this.inbox.replace(record.continuationId, { ...prior, source: { ...prior.source, directRequest: marker } });

			}

		}

		return marker;

	}

	directNext(record) {

		if (record.pending || record.held || record.cancelled) return;

		record.ready = false;

		// The sole iterator.next survives every turn slice. Never create a second reader or a second request.

		record.pending = Promise.resolve().then(() => record.iterator.next()).then(

			value => ({ value }), error => ({ error })

		).then(result => {

			record.outcome = result; record.ready = true;

			if (record.continuationId && this.directRequests.get(record.id) === record && !record.cancelled) {

				this.directState(record, "ready");

				if (!this.shutdownState) this.wakeDriver(true);

			}

			return result;

		});

	}

	directCancelAll(cause) {

		for (const record of this.directRequests.values()) {

			record.cancelled = true;

			if (record.checkpointed) this.directCheckpoint(record, "cancelled");

			record.controller.abort(cause);

			this.directState(record, "cancelled");

			if (record.continuationId) this.inbox.remove(record.continuationId);

			try { Promise.resolve(record.iterator.return?.()).catch(() => {}); } catch {}

			// 活动分片在 consumeDirect 的 catch 中按当前回合落账。已让出的分片没有开放的步骤。

			if (!record.consuming) {

				if (!record.live.ended) record.live.abandon();

				if (record.ownsToolSet && !record.toolSetDisposed) { record.toolSetDisposed = true; record.toolSet.dispose(); }

			}

		}

		for (const message of [...this.inbox.nextTurn, ...this.inbox.nextStep]) {

			const source = message.source, saved = source?.directRequest;

			if (saved?.version !== 1 || saved.sessionId !== this.session.id || !["crash-held", "shutdown-held"].includes(saved.state)) continue;

			this.inbox.remove(message.id);

			appendPluginRecord(this.session, "plugin:ds-bot/direct-checkpoint", { version: 1, sessionId: this.session.id,

				id: saved.id, originTurn: saved.originTurn, originStep: saved.originStep, bucket: saved.bucket,

				lane: source.lane, routing: source.routing, prefixEndSeq: source.history?.prefixEndSeq ?? this.session.seq,

				originalInputIds: saved.recovery?.originalInputIds ?? [], originalRpcIds: saved.recovery?.originalRpcIds ?? [], state: "cancelled" });

		}

		this.directRequests.clear();

		this.directLastBlocked.clear();

	}

	directRecoveryInputs(record) {

		if (record.originalInputIds?.length) return;

		const owned = new Set([record.originTurn, record.routing?.originTurn, ...(record.history?.resumedTurns ?? [])].filter(Number.isSafeInteger));

		const oldest = Math.min(...owned);

		let turn = this.phase.kind === "running" ? this.phase.turn : record.originTurn;

		const events = this.session.snapshotEvents(), ids = [], rpcIds = [];

		// 只向后读取到已证属主的最早回合；不反转或复制完整日志，也不携带正文。

		for (let index = events.length - 1; index >= 0; index--) {

			const event = events[index];

			if (event.type === "turn/end") turn = event.data.turn;

			if (event.type === "user/message" && owned.has(turn)

				&& ["user", "user-question-reply", "schedule", "bot", "tool-jobs"].includes(event.data.source?.kind)

				&& this.inbox.routeLane(event.data) === record.lane) {

				ids.push(event.data.id);

				if (typeof event.data.source?.rpcId === "string") rpcIds.push(event.data.source.rpcId);

			}

			if (event.type === "turn/start" && event.data.turn <= oldest) break;

		}

		record.originalInputIds = [...new Set(ids)]; record.originalRpcIds = [...new Set(rpcIds)];

	}

	directQuiesceAll(cause) {

		for (const record of this.directRequests.values()) {

			if (record.responseDurable) {

				record.cancelled = true; this.directRetainResponseControl(record);

				if (!record.live.ended) record.live.abandon();

				if (record.ownsToolSet && !record.toolSetDisposed) { record.toolSetDisposed = true; record.toolSet.dispose(); }

				continue;

			}

			// 宿主销毁终止本机句柄，原业务并未获知远端完成或显式撤销。

			// 先封住迟到回调；活动请求可能尚未让位，必须先建立原任务恢复指针。

			record.cancelled = true;

			this.directRecoveryInputs(record);

			if (!record.continuationId || !this.inbox.locate(record.continuationId)) {

				const turn = this.phase.kind === "running" ? this.phase.turn : record.originTurn;

				const id = record.continuationId ?? record.claimedContinuationId ?? `dsbot-shutdown:${record.id}`;

				record.continuationId = id;

				this.inbox.append("next-turn", { id, role: "user", source: {

					kind: "dsbot-continuation", version: 1, sessionId: this.session.id,

					originTurn: record.routing?.originTurn ?? record.originTurn, previousTurn: turn,

					lane: record.lane, routing: record.routing, directBucket: record.bucket,

					directRequest: this.directState(record, "shutdown-held"),

					...(record.bucket === "schedule" ? { sourceClass: "schedule" } : {}),

					history: { prefixEndSeq: record.history?.prefixEndSeq ?? record.prefixEndSeq,

						resumedTurns: [...new Set([...(record.history?.resumedTurns ?? []), record.originTurn, turn])] }

				}, content: [{ type: "text", text: "The host stopped while this original direct task was active. Preserve its original input and request identifiers. Submission and tool effects may be uncertain; review the recorded checkpoint and actual results before explicit recovery. Do not issue a new model request or repeat any tool automatically." }] });

			} else this.directState(record, "shutdown-held");

			record.controller.abort(cause);

			try { Promise.resolve(record.iterator.return?.()).catch(() => {}); } catch {}

			if (!record.consuming) {

				if (!record.live.ended) record.live.abandon();

				if (record.ownsToolSet && !record.toolSetDisposed) { record.toolSetDisposed = true; record.toolSet.dispose(); }

			}

		}

		this.directRequests.clear();

		this.directLastBlocked.clear();

	}

	async directPause(record, turn, step) {

		const snapshot = await this.dispatch.waterfall("agent/turn-yielding", { turn, step, lane: record.lane }, () => Promise.resolve(void 0));

		// A user may cancel while an asynchronous routing hook is preparing the durable marker.

		this.phase.abort.signal.throwIfAborted();

		const routing = snapshot?.protocol === 1 && snapshot.routing && typeof snapshot.routing === "object" ? snapshot.routing : record.routing;

		const id = `dsbot-yield:${this.session.id}:${turn}`;

		record.continuationId = id;

		const source = { kind: "dsbot-continuation", version: 1, sessionId: this.session.id,

			originTurn: routing.originTurn ?? record.originTurn, previousTurn: turn,

			lane: record.lane, routing, directBucket: record.bucket, directRequest: this.directState(record, record.held ? "buffer-held" : record.ready ? "ready" : "waiting"),

			...(record.bucket === "schedule" ? { sourceClass: "schedule" } : {}),

			history: { prefixEndSeq: record.history?.prefixEndSeq ?? record.prefixEndSeq,

				resumedTurns: [...new Set([...(record.history?.resumedTurns ?? []), record.originTurn, turn])] } };

		this.inbox.append("next-turn", { id, role: "user", source, content: [{ type: "text", text:

			"Continue the same retained direct inference request only. Its original iterator, partial output and unexecuted tools are retained in this process. Do not start a new request or repeat any tool. If the live handle is unavailable after restart, keep this input held for explicit recovery review." }] });

		this.inbox.lastYieldedContinuationId = id;

		return { kind: "yielded", continuationId: id };

	}

	directOwnedFirstStepClaim(record, turn, step, forEmptyReply, content) {
		if (step !== 1 || record.originStep !== step || record.originTurn !== turn
			|| record.bucket !== "human" || record.lane !== "public" || record.openingCompletion
			|| record.toolPhase !== "not-started" || record.originalInputIds.length !== 1
			|| record.originalRpcIds.length !== 1) return;
		if (forEmptyReply && !reasoningWithoutVisibleContent(content)) return;
		const events = forEmptyReply ? this.session.snapshotEvents()
			: this.session.snapshotEvents(Math.max(0, this.session.seq - 128));
		// Use the physical first-step claim. Neither an audience label nor a blank rendered row proves that a reply is due.
		let original;
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index];
			if (event.type === "turn/start") {
				if (event.data.turn === turn && original) return original.data;
				return;
			}
			if (event.type === "tool/call" || event.type === "tool/result") return;
			if (event.type !== "user/message") continue;
			const { id, source, content: input } = event.data;
			if (!original && source?.kind === "time-context" && source.form === "snapshot") continue;
			if (original || id !== record.originalInputIds[0] || source?.kind !== "user"
				|| source.rpcId !== record.originalRpcIds[0] || !source.rpcId || source.via !== undefined
				|| source.dsbotAdmission?.version !== 1 || !input.length
				|| input.some(block => block.type !== "text" && (forEmptyReply || block.type !== "image"))) return;
			original = event;
		}
	}
	directOwnedReadOnlyFollowupClaim(record, turn, step, admission) {
		const source = admission?.source;
		if (step <= 1 || record.originStep !== step || record.originTurn !== turn
			|| record.bucket !== "human" || record.lane !== "public" || record.openingCompletion
			|| record.toolPhase !== "not-started" || source?.kind !== "user"
			|| source.principal !== undefined || typeof source.rpcId !== "string" || !source.rpcId
			|| source.via !== undefined || source.dsbotAdmission?.version !== 1) return false;
		const events = this.session.snapshotEvents(Math.max(0, this.session.seq - 256));
		let original, sawTurnStart = false, callCount = 0;
		const resultIds = new Set();
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index];
			if (event.type === "turn/start") {
				if (event.data.turn === turn) { sawTurnStart = true; break; }
				return false;
			}
			if (event.type === "turn/end") return false;
			if (event.type === "tool/result") {
				const tid = event.data?.message?.toolCallId;
				if (typeof tid !== "string" || resultIds.has(tid)) return false;
				resultIds.add(tid);
				continue;
			}
			if (event.type === "tool/call") {
				const cid = event.data?.callId, tname = event.data?.name;
				if (typeof cid !== "string" || typeof tname !== "string" || !resultIds.has(cid)) return false;
				if (!(tname === "read" || tname === "glob" || tname === "grep" || tname === "read_image"
					|| /(?:^|__|\/)(?:read_own_chat|list_capabilities)$/.test(tname))) return false;
				resultIds.delete(cid);
				callCount++;
				continue;
			}
			if (event.type !== "user/message") continue;
			const { id, source: evSource, content: input } = event.data;
			if (evSource?.kind === "time-context" && evSource.form === "snapshot") continue;
			if (original || typeof id !== "string" || evSource?.kind !== "user"
				|| evSource.rpcId !== source.rpcId || !evSource.rpcId || evSource.via !== undefined
				|| evSource.principal !== undefined || evSource.dsbotAdmission?.version !== 1
				|| !Array.isArray(input) || !input.length
				|| input.some(block => block.type !== "text" && block.type !== "image")) return false;
			original = event.data;
		}
		if (!sawTurnStart || !original || callCount < 1 || resultIds.size !== 0) return false;
		if (promptRequestVerdict([original], source.rpcId, source.promptIdentity) !== "same"
			|| promptRequestVerdict([original], source.rpcId, source.clientIntentIdentity, "clientIntentIdentity") !== "same") return false;
		this.inbox.ensureQueueOrder();
		return this.inbox.directPresendHistoryKnown && !this.inbox.directPresendCheckpointIds.has(record.id);
	}
	directMissingVisibleReply(record, turn, step, finish, content) {
		if (finish.kind !== "stop") return;
		return this.directOwnedFirstStepClaim(record, turn, step, true, content)?.source.rpcId;
	}
	qualifyFirstGatewayPresend(record, request, decision, turn, step) {
		const admission = this.inbox.turnInput;
		if (request.provider !== (process.env.DSBOT_PRESEND_PROVIDER || "custom-gateway") || request.model !== "deepseek-v4.1-flash"
			|| request.sessionId !== this.session.id || !record.id.startsWith(this.session.id + ":direct:")
			|| request.schedulerQueued || record.history !== undefined || record.requestPhase !== "not-started"
			|| record.chunks !== 0 || record.toolPhase !== "not-started" || record.originTurn !== turn
			|| record.originStep !== step || record.bucket !== "human" || record.lane !== "public"
			|| record.openingCompletion || admission?.turn !== turn || admission.originTurn !== turn) return false;
		if (step > 1) {
			if (decision.claimed.length !== 0) return false;
			return this.directOwnedReadOnlyFollowupClaim(record, turn, step, admission);
		}
		const input = decision.claimed[0], source = input?.source;
		if (decision.claimed.length !== 1 || admission.source !== source || source?.kind !== "user"
			|| source.principal !== undefined) return false;
		// Positive proof of the physical same-turn human claim and first tool-free step.
		// Refuse if the complete claim does not occur within this bounded current-turn tail.
		const original = this.directOwnedFirstStepClaim(record, turn, step, false);
		const rpc = source.rpcId;
		if (original?.id !== input.id || original?.source.principal !== undefined || !rpc
			|| promptRequestVerdict([original], rpc, source.promptIdentity) !== "same"
			|| promptRequestVerdict([original], rpc, source.clientIntentIdentity, "clientIntentIdentity") !== "same") return false;
		this.inbox.ensureQueueOrder();
		// Evaluate before writing our checkpoint, so even an identical old checkpoint ID
		// disqualifies. The existing queue reader indexes only its incremental suffix.
		return this.inbox.directPresendHistoryKnown && !this.inbox.directPresendCheckpointIds.has(record.id)
			&& !this.inbox.directPresendOriginalIds.has(input.id) && !this.inbox.directPresendRpcIds.has(rpc);
	}
	async consumeDirect(record, decision, turn, step, signal) {

		record.consuming = true;

		const began = Date.now();

		let lastProgress = began;

		let nextPoll = began + this.directQuantumMs;

		const shouldYield = () => {

			const now = Date.now();

			if (now < nextPoll) return false;

			nextPoll = now + this.directQuantumMs;

			return this.shouldYieldDirect(now - lastProgress >= this.directQuantumMs);

		};

		const onAbort = () => record.controller.abort(signal.reason);

		signal.addEventListener("abort", onAbort, { once: true });

		const aborted = new Promise((_, reject) => {

			record.abortReject = () => reject(signal.reason);

			signal.addEventListener("abort", record.abortReject, { once: true });

		});

		let retained = false;

		try {

			signal.throwIfAborted();

			record.live.turn = turn; record.live.step = step;

			let finish;

			retryLoop: while (true) {

				let streamError;

				while (true) {

					if (record.held) { retained = true; return { kind: "direct-pending", record }; }

					this.directNext(record);

					let timer;

					const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ slice: true }), Math.max(1, nextPoll - Date.now())); });

					let outcome;

					try { outcome = await Promise.race([record.pending, timeout, aborted]); }

					finally { clearTimeout(timer); }

					signal.throwIfAborted();

					if (outcome.slice) {

						if (shouldYield()) { retained = true; return { kind: "direct-pending", record }; }

						continue;

					}

					record.pending = undefined; record.ready = false;

					if (outcome.error) {

						if (outcome.error instanceof LlmError && !signal.aborted && !record.cancelled && !this.shutdownState && record.toolPhase === "not-started" && typeof record.resetAttempt === "function") {

							streamError = outcome.error;

							break;

						}

						throw outcome.error;

					}

					if (outcome.value.done) break;

					record.chunks++;

					record.requestPhase = "response-received";

					// Two bytes per UTF-16 code unit is conservative for the retained JS representation.

					record.bytes += JSON.stringify(outcome.value.value).length * 2;

					if (record.bytes > this.directBufferLimit) {

						// Preserve the one pending chunk and diagnostic marker without growing an unbounded buffer.

						record.held = true; record.outcome = outcome;

						retained = true; return { kind: "direct-pending", record };

					}

					record.live.push(outcome.value.value);

					lastProgress = Date.now();

					if (shouldYield()) {

						this.directNext(record); retained = true; return { kind: "direct-pending", record };

					}

				}

				finish = streamError ? undefined : record.live.finish;

				if (streamError || finish.kind === "error" || finish.kind === "aborted") {

					const failure = streamError ? streamError.failure : finish.failure;

					if (!signal.aborted && !record.cancelled && !this.shutdownState && record.toolPhase === "not-started" && typeof record.resetAttempt === "function") {

						if (!record.live.ended) record.live.settle("assistant/attempt", () => this.session.append("assistant/attempt", { turn, step, stream: record.live.stream }).seq);

						const action = await this.dispatch.waterfall("agent/request-error", {

							agent: this,

							turn,

							step,

							provider: record.request.provider,

							failure,

							retryPolicy: record.retryPolicy,

							signal

						}, () => Promise.resolve(void 0));

						signal.throwIfAborted();

						if (action?.kind === "retry" && !record.cancelled && !this.shutdownState && (!this.shutdownCoordinator || this.shutdownCoordinator.canStart())) {

							await record.resetAttempt(turn, step, signal);

							signal.throwIfAborted();

							lastProgress = Date.now();

							nextPoll = lastProgress + this.directQuantumMs;

							continue retryLoop;

						}

					}

					throw streamError ?? new LlmError(finish.failure.message, finish.failure.code, finish.failure);

				}

				break;

			}

			const rawContent = record.live.blocks();

			const message = createAssistantMessage({ content: this.projectOpeningCorrection(record, rawContent, turn, step), source: { provider: record.request.provider,

				model: record.request.model, ...(record.live.replayState === void 0 ? {} : { replayState: record.live.replayState }) } });

			record.live.settle("assistant/message", () => record.assistantSeq = this.session.append("assistant/message", {

				turn, step, message, ...(record.live.usage === undefined ? {} : { usage: record.live.usage }), stream: record.live.stream

			}, { surfaceOp: "append" }).seq);

			record.requestPhase = "assistant-committed";

			if (finish.kind === "max-tokens") { this.directCheckpoint(record, "settled"); return { kind: "max-tokens" }; }

			const calls = message.content.filter(block => block.type === "tool-call");

			if (!calls.length) {
				const requestId = this.directMissingVisibleReply(record, turn, step, finish, rawContent);
				this.directCheckpoint(record, "settled", requestId ? { outcome: "visible-reply-missing" } : undefined);
				if (requestId) {
					const { message, code } = visibleReplyMissingError(requestId);
					throw new LlmError(message, code, { requestId });
				}
				return { kind: "completed" };
			}

			try {

				this.assertShutdownOperation();

				record.toolPhase = "executing-or-unknown";

				const result = await this.executeRequestTools(record.request, { calls, signal, agent: this, log: { turn, step },

					maxParallelToolCalls: this.loopCtx.agentLoop.config.maxParallelToolCalls.get(), toolSet: record.toolSet });

				record.toolPhase = "settled";

				this.directCheckpoint(record, "settled");

				for (const context of result.additionalContexts) this.inbox.pushToolContext(context, turn);

				return result.concluded ? { kind: "completed" } : null;

			} catch (error) {

				if (!(error instanceof ToolBatchExecutionError)) throw error;

				for (const context of error.partial.additionalContexts) this.inbox.pushToolContext(context, turn);

				throw error.cause;

			}

		} catch (error) {

			if (!record.live.ended) record.live.settle("assistant/attempt", () => this.session.append("assistant/attempt", { turn, step, stream: record.live.stream }).seq);

			throw error;

		} finally {

			signal.removeEventListener("abort", onAbort);

			signal.removeEventListener("abort", record.abortReject);

			record.consuming = false;

			if (retained) { record.ownsToolSet = true; decision.retainDirectToolSet = record.toolSet === decision.toolSet; }

			else {

				this.directRequests.delete(record.id);

				if (record.ownsToolSet && !record.toolSetDisposed) { record.toolSetDisposed = true; record.toolSet.dispose(); }

			}

		}

	}

	async beginDirect(request, preparedCall, live, decision, turn, step, signal, opening) {

		for (const message of decision.claimed) {

			const recovery = this.directScheduleRecovery(message);

			if (recovery?.blocked) throw new LlmError("Scheduled recovery points to an already submitted or unverified original Direct task; no replacement inference was admitted. Review the original message and held request.", "DIRECT_SCHEDULE_RECOVERY_REVIEW_REQUIRED");

		}

		for (const message of decision.claimed) this.directLastBlocked.delete(message.id);

		const input = decision.claimed[0];

		// Tool follow-ups can have no new input. Keep the source of this physical turn for the Direct routing fallback.


		const turnInput = this.inbox.turnInput?.turn === turn ? this.inbox.turnInput : undefined;


		const routingSource = input?.source ?? turnInput?.source;


		const bucket = input ? this.directBucket(input) : this.inbox.turnDirectBucket ?? (this.inbox.turnSourceClass === "human" || this.inbox.turnSourceClass === "schedule" ? this.inbox.turnSourceClass : "other");

		if (!this.directCapacityAvailable(bucket)) {

			throw new LlmError("Direct admission capacity changed before request creation; no upstream request was started. Inspect the original committed input before explicit recovery.", "DIRECT_REQUEST_CAPACITY_CHANGED");

		}

		const controller = new AbortController();

		const wrapped = markAgentLoopRequest(Object.freeze({ ...request, signal: controller.signal }));

		// Delay the single factory call into the owned record so a synchronous provider throw is also settled.

		let delegate;

		let attemptStarted = false;

		let activePreparedCall = preparedCall;

		const iterator = {

			next: () => Promise.resolve().then(() => {

				// 只证明进入供应商边界；在真实 I/O 回执前不得把此阶段当成未发出。

				if (!attemptStarted && this.shutdownCoordinator && !this.shutdownCoordinator.canStart()) throw new LlmError("Shutdown closed new model admission; this request was not submitted.", "SHUTDOWN_NO_NEW_MODEL");

				attemptStarted = true;

				record.requestPhase = "attempted-unknown";

				record.requestStartedAt ??= Date.now();

				delegate ??= (activePreparedCall?.stream(record.request) ?? this.loopCtx.llm.stream(record.request))[Symbol.asyncIterator]();

				return delegate.next();

			}),

			return: () => delegate?.return?.() ?? Promise.resolve({ done: true })

		};

		const record = { id: `${this.session.id}:direct:${++this.directRequestSerial}:${turn}:${step}`,

			originTurn: turn, originStep: step, startedAt: Date.now(), bucket,

			originalInputIds: decision.claimed.filter(message => ["user", "user-question-reply", "schedule", "bot", "tool-jobs"].includes(message.source?.kind)).map(message => message.id),

			originalRpcIds: decision.claimed.filter(message => ["user", "user-question-reply", "schedule", "bot", "tool-jobs"].includes(message.source?.kind)).map(message => message.source?.rpcId).filter(id => typeof id === "string"),

			requestPhase: "not-started", toolPhase: "not-started",

			request: wrapped, controller, iterator, live, retryPolicy: activePreparedCall?.retryPolicy, toolSet: decision.toolSet,

			resetAttempt: async (retryTurn, retryStep, retrySignal) => {

				try { Promise.resolve(delegate?.return?.()).catch(() => {}); } catch {}

				delegate = undefined;

				attemptStarted = false;

				if (activePreparedCall !== void 0) {

					const refreshed = await this.prepareRequest(retryTurn, retryStep, decision.selection, retrySignal);

					retrySignal?.throwIfAborted?.();

					activePreparedCall = refreshed.preparedCall;

					record.retryPolicy = activePreparedCall?.retryPolicy;

				}

				const nextController = new AbortController();

				const nextWrapped = markAgentLoopRequest(Object.freeze({ ...request, signal: nextController.signal }));

				const nextLive = new AssistantStreamAttempt(this.session.id, ++this.assistantAttemptCounter, () => ++this.assistantStreamRevision, retryTurn, retryStep, (frame) => {

					if (!opening) this.dispatch.emit("agent/assistant-stream", { frame });

				});

				record.controller = nextController;

				record.request = nextWrapped;

				record.live = nextLive;

				record.bytes = 0;

				record.chunks = 0;

				record.pending = undefined;

				record.ready = false;

				record.outcome = undefined;

				record.requestPhase = "not-started";

				nextLive.start();

			},

			...(opening ? { openingCompletion: Object.freeze({ version: 1, sessionId: opening.sessionId, originTurn: opening.originTurn,

				originalInputId: opening.originalInputId, audience: opening.audience, responseSeq: opening.responseSeq, messageId: opening.messageId }) } : {}),

			lane: this.inbox.turnLane, history: this.inbox.turnHistory, prefixEndSeq: this.session.seq,

			routing: routingSource?.routing ?? { originTurn: turnInput?.originTurn ?? turn, ...(routingSource?.kind === "bot" ? { info: routingSource } : {}),


				texts: [], joined: [], later: [], shown: 0, answers: true, opened: true, toolCount: 0 }, bytes: 0, chunks: 0, ready: false };

		this.directRequests.set(record.id, record);

		try {

			// 原正文、原领取与“可能提交”身份必须先一起获得持久化确认，才可进入供应商。

			if (record.openingCompletion) appendPluginRecord(this.session, "plugin:ds-bot/opening-correction-start", {

				...record.openingCompletion, turn, step, directRequestId: record.id, preview: "internal-only",

			});

			const eligibleGatewayPresend = this.qualifyFirstGatewayPresend(record, request, decision, turn, step);

			this.directCheckpoint(record, "attempting");

			if (!await this.ctx.sessions.flush(this.session)) throw new LlmError("Direct request checkpoint persistence was not acknowledged; no provider call was admitted.", "DIRECT_CHECKPOINT_NOT_DURABLE");

			if (eligibleGatewayPresend && typeof llmCapabilities.markGatewayPresendRequest === "function") llmCapabilities.markGatewayPresendRequest(record.request,

				() => !signal.aborted && !record.controller.signal.aborted

					&& this.directRequests.get(record.id) === record && record.consuming && !record.held

					&& record.chunks === 0 && record.toolPhase === "not-started" && record.requestPhase === "attempted-unknown"

					&& (!this.shutdownCoordinator || this.shutdownCoordinator.canStart()));

			signal.throwIfAborted(); live.start();

			return await this.consumeDirect(record, decision, turn, step, signal);

		} catch (error) {

			if (!record.requestStartedAt && !record.cancelled) {

				const saved = this.directCheckpoint(record, "review-required", { submission: "not-started" });

				this.directHoldCheckpoint(saved);

			}

			this.directRequests.delete(record.id);

			throw error;

		}

	}



	async step(decision) {

		/* v8 ignore next -- private callers establish the running phase before executing a step */

		if (this.phase.kind !== "running") throw new Error(`agent "${this.id}": step outside running phase`);

		const { turn, step, abort: { signal } } = this.phase;

		signal.throwIfAborted();

		const opening = this.openingCompletionRecord();

		if (opening && !decision.claimed?.some(message => message.source?.directRequest)) {

			const proof = Object.freeze({ originTurn: opening.originTurn, afterSeq: opening.afterSeq, turns: Object.freeze([...opening.turns]) });

			if (await opening.ready(proof) === true) {

				signal.throwIfAborted();

                if (!this.inbox.canCommitPrivateWorkReplyTurn(turn)) return { kind: "completed" };



				// 正常领取原本的恢复指针，不重新发模型，不生成额外结尾或重新执行工具。

				for (const message of decision.claimed ?? []) {

					this.inbox.admitted(message, turn);

					this.session.append("user/message", message, { surfaceOp: "append" });

				}

				appendPluginRecord(this.session, "plugin:ds-bot/opening-completion-settled", { version: 1, turn, step,

					originTurn: opening.originTurn, originalInputId: opening.originalInputId, audience: opening.audience, responseSeq: opening.responseSeq, messageId: opening.messageId });

				return opening.result;

			}

		}

		const directControl = decision.claimed?.find(message => message.source?.directRequest)?.source.directRequest;

		if (directControl) {

			const record = this.directRequests.get(directControl.id);

			if (!record || directControl.sessionId !== this.session.id || directControl.version !== 1 || directControl.originTurn !== record.originTurn || directControl.originStep !== record.originStep || decision.claimed.find(m => m.source?.directRequest)?.source.lane !== record.lane) throw new LlmError("Retained direct request handle is unavailable or belongs to another lane; original input remains in its durable continuation. Explicit recovery review is required; no upstream request was repeated.", "DIRECT_REQUEST_HANDLE_LOST");

			record.claimedContinuationId = decision.claimed.find(message => message.source?.directRequest)?.id;

			record.continuationId = undefined;

			for (const message of decision.messages) { if (decision.claimed.some(p => p.id === message.id)) this.inbox.admitted(message, turn); this.session.append("user/message", message, { surfaceOp: "append" }); }

			return this.consumeDirect(record, decision, turn, step, signal);

		}

		const { assembly } = decision;

		const renderedPrompt = renderPrompt(assembly);

		let firstAttempt = true;

		while (true) {

			const { config, preparedCall } = await this.prepareRequest(turn, step, decision.selection, signal);

			const sections = renderContextSections(this.loopCtx.systemPrompt.refreshContext(assembly, {

				...assembleContextFor(this, signal),

				modelSelection: decision.selection

			}));

			const context = this.runtimeContext.project(joinContextSections(sections), sections);

			signal.throwIfAborted();

			const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true;

			const commits = this.systemPrompt.project(renderedPrompt, {

				inHistory: preparedCall?.systemPromptUpdate === "in-history",

				startsSeries: startsRequestSeries || this.requestSurfaceGeneration !== this.session.surface.contentGeneration || preparedCall?.toolUpdate === void 0 && this.toolsChanged(assembly.tools)

			});

			for (const { message, intent } of commits) this.session.append("system/message", {

				turn,

				step,

				message

			}, intent);

			let contextAdmitted = false;

			if (firstAttempt) for (const message of decision.messages) {

                if (this.inbox.privateWorkReplyTurn?.turn === turn

                    && this.inbox.privateWorkReplyTurn.message.id === message.id

                    && !this.inbox.canCommitPrivateWorkReplyTurn(turn)) return { kind: "completed" };



				if (decision.claimed.some(pending => pending.id === message.id)) this.inbox.admitted(message, turn);

				if (message.source.kind === "runtime-context") {

					if (context !== void 0 && !contextAdmitted) {

						this.session.append("user/message", context, { surfaceOp: "append" });

						contextAdmitted = true;

					}

				} else this.session.append("user/message", message, { surfaceOp: "append" });

			}

			if (context !== void 0 && !contextAdmitted) this.session.append("user/message", context, { surfaceOp: "append" });

			firstAttempt = false;

			const lane = this.inbox.turnLane;

			const resolveWorkContext = !config.provider?.startsWith("local-") && lane?.startsWith("work:") && this.inbox.audience.current(turn) === lane

				? await this.dispatch.waterfall("agent/private-work-inference-context", { turn, lane }, () => Promise.resolve(void 0)) : void 0;

			signal.throwIfAborted();

			const request = this.buildRequest(config, preparedCall, assembly.tools, {

				turn,

				step

			}, startsRequestSeries, signal, resolveWorkContext);

			const live = new AssistantStreamAttempt(this.session.id, ++this.assistantAttemptCounter, () => ++this.assistantStreamRevision, turn, step, (frame) => {

				if (!opening) this.dispatch.emit("agent/assistant-stream", { frame });

			});

			if (typeof request.provider === "string" && !request.provider.startsWith("local-")) return this.beginDirect(request, preparedCall, live, decision, turn, step, signal, opening);

			let started = false;

			try {

				const streamRequest = request;

				if (this.shutdownCoordinator && !this.shutdownCoordinator.canStart() && this.inbox.nativeContext === undefined) return { kind: "scheduler-pause" };

				this.assertShutdownOperation();

				streamRequest.signal.throwIfAborted();

				const stream = preparedCall?.stream(streamRequest) ?? this.loopCtx.llm.stream(streamRequest);

				signal.throwIfAborted();

				live.start();

				started = true;

				for await (const chunk of stream) {

					streamRequest.signal.throwIfAborted();

					live.push(chunk);

				}

				streamRequest.signal.throwIfAborted();

			} catch (error) {

				// 不进入 provider 的自动 request-error 重试回路；原 ID 与结果仍保留在会话账中。

				if (!started) throw error;

				try {

					if (signal.aborted) {

						const content = live.interruptedBlocks();

						if (content.length > 0) live.settle("assistant/message", () => this.session.append("assistant/message", {

							turn,

							step,

							message: createAssistantMessage({

								content,

								source: {

									provider: request.provider,

									model: request.model,

									...live.replayState === void 0 ? {} : { replayState: live.replayState }

								}

							}),

							interrupted: true,

							...live.usage === void 0 ? {} : { usage: live.usage },

							stream: live.stream

						}, { surfaceOp: "append" }).seq);

						else live.settle("assistant/attempt", () => this.session.append("assistant/attempt", {

							turn,

							step,

							stream: live.stream

						}).seq);

					} else if (!await this.retainMiniMaxQuestionOutput(request, live, turn, step, error)) {

						live.settle("assistant/attempt", () => this.session.append("assistant/attempt", {

							turn, step, stream:live.stream

						}).seq);

					}



				} catch (settlementError) {



					if (!live.ended) live.abandon();

					throw new AggregateError([error, settlementError], "Assistant stream failed and its durable settlement was rejected", { cause: error });

				}

				throw error;

			}

			try {

				const finish = live.finish;

				if (finish.kind === "error" || finish.kind === "aborted") {

					live.settle("assistant/attempt", () => this.session.append("assistant/attempt", {

						turn,

						step,

						stream: live.stream

					}).seq);

					const action = await this.dispatch.waterfall("agent/request-error", {

						turn,

						step,

						provider: request.provider,

						failure: finish.failure,

						retryPolicy: preparedCall?.retryPolicy,

						signal

					}, () => Promise.resolve(void 0));

					signal.throwIfAborted();

					if (action?.kind !== "retry") throw new LlmError(finish.failure.message, finish.failure.code, finish.failure);

					continue;

				}

				if(live.replayState?.dsbotNativeAlreadyDelivered) {

                    assertNativeToolsDelivered(live.replayState.dsbotNativeAlreadyDelivered);

                    return {kind:"completed"};

                }

				const message = createAssistantMessage({

					content: live.blocks(),

					source: {

						provider: request.provider,

						model: request.model,

						...live.replayState !== void 0 ? { replayState: live.replayState } : {}

					}

				});

				live.settle("assistant/message", () => this.session.append("assistant/message", {

					turn,

					step,

					message,

					...live.usage === void 0 ? {} : { usage: live.usage },

					stream: live.stream

				}, { surfaceOp: "append" }).seq);

				await request.nativeDelivery?.commit();

                assertNativeToolsDelivered(live.replayState?.dsbotNativeDelivery);

				if (live.replayState?.dsbotSchedulerPause) return { kind: "scheduler-pause" };

				if (finish.kind === "max-tokens") return { kind: "max-tokens" };

				const toolCalls = message.content.filter((block) => block.type === "tool-call");

				if (toolCalls.length === 0) return { kind: "completed" };

				const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get();

				try {

					this.assertShutdownOperation();

					const result = await this.executeRequestTools(request, {

						calls: toolCalls,

						signal,

						agent: this,

						log: {

							turn,

							step

						},

						maxParallelToolCalls,

						toolSet: decision.toolSet

					});

					for (const context of result.additionalContexts) this.inbox.pushToolContext(context, turn);

					return result.concluded ? { kind: "completed" } : null;

				} catch (error) {

					if (!(error instanceof ToolBatchExecutionError)) throw error;

					for (const context of error.partial.additionalContexts) this.inbox.pushToolContext(context, turn);

					throw error.cause;

				}

			} catch (error) {

				if (!live.ended) live.abandon();

				throw error;

			}

		}

	}

	// The adapter has received real ordinary output but cannot prove the question's continuation.
	// Persist only the current private original's ordinary text, then let the original error end the turn.
	async retainMiniMaxQuestionOutput(request, live, turn, step, error) {
		const receipt = error?.[Symbol.for("dsbot.retain-minimax-question-output")];
		if (error?.code !== "MINIMAX_QUESTION_CONTINUATION_UNCONFIRMED" || !receipt || live.ended
			|| request.signal.aborted || request.sessionId !== this.session.id || receipt.hostPart !== this.session.id
			|| receipt.route !== request.provider || receipt.turn !== turn || request.nativeDelivery?.turn !== turn
			|| request.schedulerAudience !== "human" || (request.schedulerLane ?? "public") !== "public"
			|| request.schedulerContext !== void 0 || request.nativeDelivery.control !== void 0
			|| !Array.isArray(request.nativeDelivery.admittedIds)
			|| request.nativeDelivery.admittedIds.length !== 1 || request.nativeDelivery.admittedIds[0] !== receipt.originalId)
			return false;
		const received = live.blocks().filter(block => block.type === "text");
		if (!received.some(block => block.text.trim() !== "")) return false;
		const separated = receipt.ordinaryBlocks;
		// Conserve the observed text exactly. If the available message IDs do not
		// agree with the emitted blocks, retain the observed ordinary blocks.
		const content = Array.isArray(separated) && separated.every(text => typeof text === "string")
			&& separated.join("") === received.map(block => block.text).join("")
			? separated.map(text => ({type:"text",text})) : received;
		const event = this.session.append("assistant/message", {
			turn, step, message:createAssistantMessage({
				content, source:{provider:request.provider, model:request.model}
			}), interrupted:true,
			...live.usage === void 0 ? {} : {usage:live.usage}
		}, {surfaceOp:"append"});
		if (await this.ctx.sessions.flush(this.session) !== true)
			throw new LlmError("The received MiniMax text could not be durably acknowledged.", "NATIVE_JOURNAL_UNACKNOWLEDGED");
		live.settle("assistant/message", () => event.seq);
		return true;
	}

	/** Resolve request config for the step's selection and bind its adapter before admitting model-visible input. */

	async prepareRequest(turn, step, selection, signal) {

		const { session } = this;

		const maxTokens = this.options.maxTokens;

		const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = this.requestHeaderLogged ? requestProposal(session.requestHeader()) : maxTokens === void 0 ? {} : { maxTokens };

		const seedConfig = deepFreeze(structuredClone({

			...controls,

			...selection

		}));

		const proposedConfig = await this.dispatch.waterfall("agent/request", {

			turn,

			step,

			signal

		}, () => Promise.resolve(seedConfig));

		signal.throwIfAborted();

		if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model) throw new Error(`agent "${this.id}": agent/request proposed "${proposedConfig.provider}/${proposedConfig.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`);

		if (proposedConfig.reasoningEffort !== selection.reasoningEffort) throw new Error(`agent "${this.id}": agent/request proposed reasoning effort "${proposedConfig.reasoningEffort ?? "adapter default"}" after step preparation fixed "${selection.reasoningEffort ?? "adapter default"}"; use agent.model.select() before step preparation`);

		let config;

		let preparedCall;

		try {

			preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, signal);

			config = preparedCall.config;

		} catch (error) {

			if (!(error instanceof LlmError) || error.code !== "NO_ADAPTER") throw error;

			config = proposedConfig;

		}

		signal.throwIfAborted();

		return {

			config,

			...preparedCall === void 0 ? {} : { preparedCall }

		};

	}



	// Native output is an outbox until its exact assistant body is durable in this journal.

	nativeDeliveryBridge(position) {

		const tail=this.session.snapshotEvents();

		const admittedIds=[];let activeInput;

		// Sibling threads may complete in a different order from the input journal.

		// Only the originals admitted to this turn are new native instructions.

		for(let index=tail.length-1,scanned=0;index>=0 && scanned<4096;index--,scanned++){

			const event=tail[index];

			if(event.type==='turn/start' && event.data.turn===position.turn) break;

			if(event.type!=='user/message' || !['user','user-question-reply','schedule','bot','tool-jobs','repeat-tool-reminder','dsbot-continuation'].includes(event.data?.source?.kind)) continue;

			if (event.data.source?.kind === 'repeat-tool-reminder') continue;

			activeInput ??= event.data;

			if(typeof event.data.id==='string') admittedIds.push(event.data.id);

		}

		if(!activeInput)return void 0;

		const control = activeInput?.source?.kind==='dsbot-continuation' ? activeInput.source : undefined;

		let pending;

		const hold=checkpoint=>{

			const cp=checkpoint ?? pending?.checkpoint ?? control?.nativeDelivery;

			const recovery=cp?.recovery ?? (activeInput?.source?.nativeDelivery ? activeInput : undefined);

			if(!recovery || recovery.id!=='dsbot-native-delivery:'+this.session.id+':'+cp.receipt.id)return;

			if(!this.inbox.locate(recovery.id))this.inbox.append('next-turn',{...recovery,source:{...recovery.source,nativeDelivery:cp}});

			// A failed persistence boundary is held until an external wake or restart, never a polling loop.

			this.inbox.failedIds.add(recovery.id);

		};

		const hash = message=>createHash('sha256').update(message.content.filter(block=>block.type==='text').map(block=>block.text ?? '').join('')).digest('hex');

		const durable=async(label,checkpoint)=>{

			try{if(await this.loopCtx.sessions.flush(this.session)!==true)throw new Error('durability listener did not acknowledge')}

			catch(error){hold(checkpoint);throw Object.assign(new LlmError(label+' persistence was not acknowledged: '+String(error?.code ?? error?.message ?? error),'NATIVE_JOURNAL_UNACKNOWLEDGED'),{cause:error})}

		};

		const validate = receipt=>{if(receipt?.version!==1 || receipt.sessionId!==this.session.id || receipt.lane!==this.inbox.turnLane || !/^[a-f0-9]{64}$/.test(receipt.id ?? ''))throw new Error('invalid native journal receipt ownership')};

		const find = async receipt=>{

			validate(receipt);

			await durable('native journal receipt');

			const matches=this.session.snapshotEvents().filter(event=>event.type==='assistant/message' && event.data?.message?.source?.replayState?.dsbotNativeDelivery?.id===receipt.id);

			if(matches.length>1)throw new Error('duplicate native journal receipt');

			const event=matches[0];if(!event)return undefined;

			if(hash(event.data.message)!==receipt.bodySha256)throw new Error('native journal body differs from receipt');

            if (JSON.stringify(event.data?.message?.source?.replayState?.dsbotNativeDelivery?.nativeToolOutcome) !== JSON.stringify(receipt.nativeToolOutcome)) throw new Error('native journal tool outcome differs from receipt');

			return {version:1,durable:true,receiptId:receipt.id,sessionId:this.session.id,seq:event.seq,messageId:event.data.message.id,bodySha256:receipt.bodySha256};

		};

		const finish = async (receipt,ack)=>{

			const proof=await find(receipt);if(!proof)throw new Error('native assistant body has no durable journal receipt');

			const handoff=await this.dispatch.waterfall('agent/native-delivery-committing',{receipt,proof},()=>Promise.resolve(void 0));

			const id='dsbot-native-delivery:'+this.session.id+':'+receipt.id;

			const at=this.inbox.locate(id),held=at?this.inbox.readState()[at.target][at.index]:undefined;

			if(at)this.inbox.remove(id);

			try{await durable('native receipt control')}catch(error){if(held&&!this.inbox.locate(id))this.inbox.append('next-turn',held);hold();throw error}

			await ack({...proof,...(handoff?.handoff?{handoff:handoff.handoff}:{})});

		};

		const prepare=async receipt=>{

			validate(receipt);

			const snapshot=await this.dispatch.waterfall('agent/turn-yielding',{turn:position.turn,step:position.step,lane:this.inbox.turnLane,nativeReceiptOrigin:receipt.originTurn},()=>Promise.resolve(void 0));

			if(snapshot?.protocol!==1 || !snapshot.routing)throw new Error('native delivery routing is unavailable');

			const routing={...snapshot.routing,nativeContext:receipt.contextKey};

			return {id:'dsbot-native-delivery:'+this.session.id+':'+receipt.id,role:'user',source:{kind:'dsbot-continuation',version:1,sessionId:this.session.id,originTurn:receipt.originTurn,previousTurn:position.turn,lane:receipt.lane,routing,

				...(this.inbox.turnSourceClass==='schedule'?{sourceClass:'schedule'}:{}),

				history:{prefixEndSeq:this.inbox.turnHistory?.prefixEndSeq ?? this.session.seq-1,resumedTurns:[...new Set([...(this.inbox.turnHistory?.resumedTurns ?? []),position.turn])]}},

				content:[{type:'text',text:'Recover the same native delivery receipt only. Its original model and tools already ended. Verify the original journal receipt; emit retained text only when absent. Never repeat a model prompt or tool.'}]};

		};

		return {version:1,turn:position.turn,admittedIds:Object.freeze(admittedIds),control,resume:control?.nativeDelivery,find,confirm:finish,prepare,

			stage:async(checkpoint,ack)=>{

				const receipt=checkpoint.receipt;validate(receipt);pending={receipt,ack,checkpoint};

				const id='dsbot-native-delivery:'+this.session.id+':'+receipt.id;

				if(!this.inbox.locate(id)){

					const recovery=checkpoint.recovery;

					if(recovery?.id!==id || recovery.source?.routing?.nativeContext!==receipt.contextKey)throw new Error('native recovery control is missing or mismatched');

					this.inbox.append('next-turn',{...recovery,source:{...recovery.source,nativeDelivery:checkpoint}});

				}

				await durable('native output staging',checkpoint);

			},

			commit:async()=>{if(pending)await finish(pending.receipt,pending.ack)}

		};

	}



	// 续件只恢复自己的原始输入与执行证据；权威投影保留附件和后续修改。

	continuationMessages(messages, audience, provenance, direct, finalize = view => view) {

		const history = this.inbox.turnHistory;

		if (!history) {

			const visible = this.inbox.audience.visible(messages, audience, provenance);

			if (!direct || ![...this.inbox.nextStep, ...this.inbox.nextTurn].some(item => item.source?.kind === "dsbot-continuation")) return finalize(visible);

			const events = this.session.snapshotEvents();

			const scope = concurrentDirectHistory(events, this.session.seq, this.session.id, new Set([this.phase.turn]));

			return finalize(hideConcurrentSurface(visible, events, scope, event => this.session.deriveEventMessage(event)));

		}

		if (!Number.isSafeInteger(history.prefixEndSeq)) throw new Error("invalid continuation history boundary");

		const events = this.session.snapshotEvents();

		const currentTurn = this.phase.turn;

		let controlEvent;

		let turn;

		const eventTurns = new Map(), lanes = new Map(), bySeq = new Map();

		for (const event of events) {

			bySeq.set(event.seq, event);

			if (event.type === "turn/start") turn = event.data.turn;

			eventTurns.set(event.seq, event.data?.turn ?? turn);

			if (event.type === "user/message" && event.surfaceOp === "append") {

				const source = event.data.source;

				if (["user", "user-question-reply", "schedule", "bot", "dsbot-continuation", "tool-jobs"].includes(source?.kind)) {

					const lane = this.inbox.routeLane(event.data);

					lanes.set(turn, lanes.has(turn) && lanes.get(turn) !== lane ? null : lane);

					if (turn === currentTurn && source.kind === "dsbot-continuation") controlEvent = event;

				}

			}

		}

		const control = controlEvent?.data.source;

		if (!control || control.version !== 1 || control.sessionId !== this.session.id || control.lane !== this.inbox.turnLane

			|| !Number.isSafeInteger(control.previousTurn) || control.previousTurn >= currentTurn

			|| history.prefixEndSeq < 0 || (history.resumedTurns ?? []).some(value => !Number.isSafeInteger(value) || value >= currentTurn)) throw new Error("invalid continuation context ownership");

		const lane = control.lane;

		const originTurn = control.originTurn ?? control.routing?.originTurn ?? control.previousTurn;

		const turns = new Set([originTurn, ...(history.resumedTurns ?? []), control.previousTurn, currentTurn]);

		const concurrent = direct ? concurrentDirectHistory(events, history.prefixEndSeq, this.session.id, turns) : undefined;

		const sameLane = event => {

			if (!this.inbox.audience.allows(event.seq, audience, provenance)) return false;

			if (event.type === "system/message" || event.type === "developer/message" && event.data.message.source?.kind === "tool-registry") return true;

			const owner = eventTurns.get(event.seq);

			if (concurrent?.turns.has(owner) || concurrent?.inputs.has(event.data?.id)) return false;

			return (lanes.has(owner) ? lanes.get(owner) : "public") === lane && (event.seq <= history.prefixEndSeq || turns.has(owner));

		};

		const messageOf = event => this.session.deriveEventMessage(event);

		const isCompact = event => event.type === "user/message" && event.data.source?.kind === "compact-checkpoint";

		const replacements = new Map();

		for (const event of events) if (isReplacementSurfaceEvent(event)) {

			for (const seq of event.sourceEventSeqs ?? []) {

				const source = bySeq.get(seq);

				if (source?.surfaceOp !== void 0 && seq >= event.surfaceOp.startSeq && seq <= event.surfaceOp.endSeq) replacements.set(seq, event);

			}

		}

		// 摘要不能仅凭产生它的回合归属：其中任何来源属于别的 lane 即不能进入。

		const safeMemo = new Map();

		const safe = event => {

			if (safeMemo.has(event.seq)) return safeMemo.get(event.seq);

			let ok = sameLane(event);

			if (isReplacementSurfaceEvent(event)) {

				const sources = (event.sourceEventSeqs ?? []).map(seq => bySeq.get(seq)).filter(source => source?.surfaceOp !== void 0 && source.seq < event.seq);

				ok = sources.length > 0 && sources.every(source => safe(source)) && (!isCompact(event) || this.inbox.audience.allows(event.seq, audience, provenance));

			}

			safeMemo.set(event.seq, ok);

			return ok;

		};

		const surfaceIds = new Set(messages.map(message => message.id));

		const surfaceSeqs = new Set(this.session.surface.nodes);

		// Pre-index inbox splices and completed tool calls in O(N) to avoid O(N^3) scans on long histories.
		const splicesByMessageId = new Map();
		const pendingCallsById = new Map();
		const earliestCompletedSeqByToolLane = new Map();
		for (const ev of events) {
			if (ev.type === "agent/inbox/spliced" && Array.isArray(ev.data?.inserted)) {
				for (const item of ev.data.inserted) {
					if (!item?.id) continue;
					let list = splicesByMessageId.get(item.id);
					if (!list) { list = []; splicesByMessageId.set(item.id, list); }
					list.push({ seq: ev.seq, item });
				}
			} else if (ev.type === "tool/call" && ev.data?.callId && ev.data?.name) {
				const callLane = lanes.has(eventTurns.get(ev.seq)) ? lanes.get(eventTurns.get(ev.seq)) : "public";
				pendingCallsById.set(ev.data.callId, { seq: ev.seq, name: ev.data.name, lane: callLane });
			} else if (ev.type === "tool/result") {
				const cid = ev.data?.message?.source?.callId ?? ev.data?.message?.toolCallId ?? ev.data?.callId;
				const call = cid ? pendingCallsById.get(cid) : void 0;
				if (call && ev.seq > call.seq) {
					const key = `${call.lane}\0${call.name}`;
					const prev = earliestCompletedSeqByToolLane.get(key);
					if (prev === void 0 || ev.seq < prev) earliestCompletedSeqByToolLane.set(key, ev.seq);
				}
			}
		}

		// 原生动态通知只能恢复本会话已入箱并实际进入所属回合的原件。
		const dynamicOrigin = event => {
			const message = event.data, source = message.source;
			if (!["tool-jobs", "repeat-tool-reminder"].includes(source?.kind) || source.form !== "notice" || typeof source.summary !== "string") return false;
			if (source.toolFeedback) return isAttachedToolFeedback(event, eventTurns.get(event.seq), this.session, bySeq);
			const candidates = splicesByMessageId.get(message.id);
			if (!candidates) return false;
			const contentJson = JSON.stringify(message.content);
			const insertion = candidates.find(c => c.seq < event.seq
				&& c.item.source?.kind === source.kind && c.item.source.form === source.form
				&& c.item.source.summary === source.summary && JSON.stringify(c.item.content) === contentJson);
			if (!insertion) return false;
			if (source.kind === "tool-jobs") return resolveJobNotice(this.session, message)?.lane === lane;
			const reminder = /^(.+) × ([0-9]+)$/.exec(source.summary);
			if (reminder === null || Number(reminder[2]) < 2) return false;
			const firstDoneSeq = earliestCompletedSeqByToolLane.get(`${lane}\0${reminder[1]}`);
			return firstDoneSeq !== void 0 && firstDoneSeq < insertion.seq;
		};

		const targetInputs = events.filter(event => event.type === "user/message" && event.surfaceOp === "append" && turns.has(eventTurns.get(event.seq)) && sameLane(event)

			&& (["user", "user-question-reply", "schedule", "bot"].includes(event.data.source?.kind) || dynamicOrigin(event)));

		if (targetInputs.length === 0) throw new Error("continuation original input is unavailable in its audience lane; refusing replay");

		const audienceIndex = this.inbox.audience;
		const crossAudienceReport = event => event.type === "tool/result"
			&& audienceIndex.isUserReportVisibleToHuman(audienceIndex.nodes.get(event.seq), audience);
		const targetEvidence = events.filter(event => event.surfaceOp === "append" && turns.has(eventTurns.get(event.seq)) && sameLane(event)

			&& (event.type === "tool/result" || event.type === "assistant/message" && event.data.message.content.some(block => block.type === "tool-call")));

		if (targetEvidence.some(crossAudienceReport)) throw new Error("continuation tool evidence belongs to another audience");
		const needsRecovery = [...targetInputs, ...targetEvidence].some(event => !surfaceIds.has(messageOf(event)?.id));

		const recoveredSeqs = new Set(), entries = new Map();

		// 非压缩替换是编辑/撤回的权威结果，绝不越过它复活旧正文。

		const effectiveOrigin = original => {

			let event = original;

			let compacted = false;

			const seenWalk = new Set([event.seq]);

			for (let next; (next = replacements.get(event.seq));) {

				if (seenWalk.has(next.seq)) { if (compacted) break; return; }

				seenWalk.add(next.seq);

				if (isCompact(next)) { compacted = true; event = next; continue; }

				const before = messageOf(event), after = messageOf(next);

				if (compacted || !after || after.id !== before?.id) return;

				event = next;

			}

			// 穿过纯压缩链后仍用最后一个非压缩版本；摘要后的编辑/撤回已在上面拒绝。

			if (compacted) {

				event = original;

				const seenSeq = new Set();

				while (replacements.has(event.seq) && !isCompact(replacements.get(event.seq)) && !seenSeq.has(event.seq)) { seenSeq.add(event.seq); event = replacements.get(event.seq); }

			}

			return event;

		};

		if (targetInputs.some(event => effectiveOrigin(event) === void 0)) throw new Error("continuation origin was removed or replaced; refusing replay");

		if (needsRecovery) for (const original of events) {

			if (original.surfaceOp !== "append" || !turns.has(eventTurns.get(original.seq)) || !sameLane(original) || !["user/message", "assistant/message", "tool/result"].includes(original.type)) continue;

			const event = effectiveOrigin(original);

			if (!event) continue;

			let message = messageOf(event);

			if (!message || isCompact(event) || ["runtime-context", "skill-catalog", "time-context"].includes(message.source?.kind)) continue;

			if (message.role === "assistant") {

				// 历史推理与 provider replayState 可能包含隐藏内容，不参与续件复原。

				const { replayState, ...source } = message.source ?? {};

				message = { ...message, source, content: message.content.filter(block => block.type !== "reasoning") };

				if (message.content.length === 0) continue;

			}

			entries.set(message.id, { seq: original.seq, message, recovered: !surfaceIds.has(message.id) });

			recoveredSeqs.add(original.seq);

		}

		const reportRows = new Map();
		const overlapsRecovery = (event, seen = new Set()) => {
			if (!event || seen.has(event.seq)) return false;
			seen.add(event.seq);
			return (event.sourceEventSeqs ?? []).some(seq => recoveredSeqs.has(seq) || bySeq.get(seq) && isCompact(bySeq.get(seq)) && overlapsRecovery(bySeq.get(seq), seen));
		};

		for (const event of events) {

			if (!surfaceSeqs.has(event.seq) || !safe(event)) continue;

			let message = messageOf(event);

			if (!message || !surfaceIds.has(message.id) || isCompact(event) && needsRecovery && overlapsRecovery(event)) continue;

			if (message.role === "assistant") {

				const { replayState, ...source } = message.source ?? {};

				message = { ...message, source, content: message.content.filter(block => block.type !== "reasoning") };

				if (message.content.length === 0) continue;

			}

			// 已核准的跨受众报告只沿用普通请求的可见文本，不携带原始工具结果。
			if (crossAudienceReport(event)) {
				if (turns.has(eventTurns.get(event.seq))) throw new Error("continuation tool evidence belongs to another audience");
				reportRows.set(`user-report:${message.id}`, { seq: event.seq, message });
				continue;
			}
			if (!entries.has(message.id)) entries.set(message.id, { seq: event.seq, message, recovered: false });

		}

		if (reportRows.size > 0) {
			const rawReports = [...reportRows.values()].map(row => row.message);
			for (const report of audienceIndex.visible(rawReports, audience, provenance)) {
				const row = reportRows.get(report.id);
				if (!row || report.role !== "assistant" || entries.has(report.id)) throw new Error("invalid continuation report projection");
				entries.set(report.id, { seq: row.seq, message: report, recovered: false });
			}
		}
		let ordered = [...entries.values()].sort((a, b) => a.seq - b.seq);



		const calls = new Set(), results = new Set();

		for (const { message } of ordered) {

			if (message.role === "assistant") for (const block of message.content) if (block.type === "tool-call") {

				if (calls.has(block.id)) throw new Error("duplicate continuation tool call");

				calls.add(block.id);

			}

			if (message.role === "tool") {

				if (!calls.has(message.toolCallId) || results.has(message.toolCallId)) throw new Error("unpaired continuation tool result");

				results.add(message.toolCallId);

			}

		}

		if ([...calls].some(id => !results.has(id))) throw new Error("continuation tool outcome is not recorded; refusing replay");

		// 原始配对先验证，之后才构造只在本次请求中使用的受控结果视图。

		const size = value => Buffer.byteLength(JSON.stringify(value), "utf8");

		const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

		const budget = () => {

			const restored = ordered.filter(entry => entry.recovered);

			return restored.length <= 256 && restored.reduce((sum, entry) => sum + size(entry.message), 0) <= 262144;

		};

		const receipt = entry => entry.originalReceipt ?? ({sessionId:this.session.id,seq:entry.seq,messageId:entry.message.id,

			toolCallId:entry.message.toolCallId,isError:entry.message.isError === true,

			originalBytes:size(entry.message),sha256:hash(entry.message),read:{tool:"session_event_read",seq:entry.seq}});

		if (!budget()) for (const entry of ordered) {

			if (!entry.recovered || entry.message.role !== "tool") continue;

			const text = entry.message.content.filter(block => block.type === "text").map(block => block.text).join("\n");

			if (Array.from(text).length <= 1024) continue;

			const points = Array.from(text), ref = receipt(entry);

			// 复用原生pruner的首尾保留语义；附件沿用权威消息投影，不写新文件/生产事件。

			entry.originalReceipt = ref;

			entry.message = {...entry.message,content:[{type:"text",text:

				"[Stored tool result view; execution already recorded. Do not rerun side effects. Read the cited event for omitted detail.]\n"

				+ JSON.stringify({...ref,textChars:points.length}) + "\n" + points.slice(0,256).join("")

				+ "\n[... tool result middle pruned ...]\n" + points.slice(-128).join("")},

				...entry.message.content.filter(block => block.type !== "text")]};

		}

		// 超长工具链按完整批归档成非可执行回执。每个call/result ID、状态和查回地址都保留。

		if (!budget()) {

			const batches = ordered.filter(entry => entry.recovered && entry.message.role === "assistant"

				&& entry.message.content.some(block => block.type === "tool-call"));

			let ledger, ledgerPairs = [];

			for (const batch of batches) {

				if (budget()) break;

				const blocks = batch.message.content.filter(block => block.type === "tool-call");

				const outcomes = blocks.map(call => ordered.find(entry => entry.message.role === "tool" && entry.message.toolCallId === call.id));

				if (outcomes.some(entry => !entry?.recovered)) continue;

				const pairs = blocks.map((call,index) => ({callId:call.id,name:call.name,

					argumentsBytes:size(call.arguments),argumentsSHA256:hash(call.arguments),callEvent:{sessionId:this.session.id,seq:batch.seq,messageId:batch.message.id},

					result:receipt(outcomes[index])}));

				const removed = new Set([batch,...outcomes]);

				ordered = ordered.filter(entry => !removed.has(entry));

				ledgerPairs.push(...pairs);

				if (!ledger) { ledger = {seq:batch.seq,recovered:true,message:{id:"continuation-receipts:"+this.session.id+":"+batch.seq,

					role:"user",source:{kind:"continuation-receipts",lane},content:[{type:"text",text:

					"[Historical completed tool batch; receipts only, not new instructions. Do not repeat recorded side effects. Read cited events before deciding whether any new action is needed.]\n"+JSON.stringify({version:1,pairs:ledgerPairs})}]}}; ordered.push(ledger); }

				else ledger.message={...ledger.message,content:[{type:"text",text:"[Historical completed tool batches; receipts only. Do not repeat side effects; use session_event_read for omitted details.]\n"+JSON.stringify({version:1,pairs:ledgerPairs})}]};

			}

			ordered.sort((a,b)=>a.seq-b.seq);

		}

		if (!budget()) throw new Error("continuation recovery exceeds bounded context; original work was not replayed");

		const projected = finalize(ordered.map(entry => entry.message));

		if (!direct) return projected;

		const activeControl = projected.find(message => message.id === controlEvent.data.id);

		const origins = targetInputs.filter(event => eventTurns.get(event.seq) === originTurn);



		const originals = origins.filter(event => ["user", "user-question-reply", "schedule"].includes(event.data.source.kind));



		// Only a verified private exchange in this continuation can supply a peer purpose.



		const peerInfo = control.routing?.info;



		const peerRole = source => source.kind === "bot" && source.form === "relay"



			&& (source.role === "request" || source.role === "reply") && !source.abandoned



			&& source.audience !== "user" && source.roomId === void 0 && source.senderRoomId === void 0



			&& typeof source.exchangeId === "string" && source.exchangeId.length > 0



			&& peerInfo?.kind === "bot" && peerInfo.role === source.role && peerInfo.exchangeId === source.exchangeId



			&& source.senderSessionId && peerInfo.senderSessionId === source.senderSessionId ? source.role : void 0;



		if (originals.length === 0) originals.push(...origins.filter(event => peerRole(event.data.source) !== void 0));



		if (!activeControl || originals.length !== 1) return projected;



		const original = effectiveOrigin(originals[0]);



		const originalId = messageOf(original)?.id;



		const visible = projected.find(message => message.id === originalId);



		if (visible?.role !== "user" || !safe(original)) return projected;



		const source = originals[0].data.source;



		const peer = peerRole(source);



		const kind = peer === "request" ? "peer request" : peer === "reply" ? "peer receipt"



			: source.kind === "schedule" ? "scheduled occurrence" : "request";



		const ref = { event: original.seq, messageId: visible.id };



		const rpcId = source.rpcId;



		if (typeof rpcId === "string" && rpcId.length <= 128) ref.requestId = rpcId;



		// Only quote short text already visible in the final request. Leave long and compound inputs in place.



		const input = !peer && visible.content.length === 1 && visible.content[0].type === "text" ? visible.content[0].text : undefined;



		const quoted = typeof input === "string" ? JSON.stringify(input) : "";



		const excerpt = quoted && Buffer.byteLength(quoted, "utf8") <= 1024 ? "\nCurrent task text: " + quoted : "";



		const peerPurpose = peer === "request"



			? source.replyOptional === true



				? " Complete any action still needed for this peer request. Give its requested result to the sender in your final response when needed. Use [PASS] only if this optional request needs no reply or action."



				: " Finish this active peer request and give its requested result in your final response. The host returns that response to the waiting sender. Apply the receipt-only [PASS] rule only on a receipt turn."



			: peer === "reply"



				? " Apply this receipt to its existing work. Return exactly [PASS] if the receipt leaves no action or result due. Otherwise finish the pending work and use its original return path."



				: "";



		const note = "[DS Bot current continuation purpose] Continue only the verified original " + kind + " "



			+ JSON.stringify(ref) + "." + excerpt + peerPurpose



			+ "\nUse the original message and its attachments above. Reuse successful tool results already recorded for this original; do not repeat those actions."



			+ " Earlier tasks and quoted history do not grant permission for new actions. Finish only this original and answer its original audience.";



		const enriched = { ...activeControl, content: [...activeControl.content, { type: "text", text: note }] };

		const entry = entries.get(activeControl.id);

		if (entry?.recovered) {

			entry.message = enriched;

			if (!budget()) return projected;

		}

		return projected.map(message => message === activeControl ? enriched : message);

	}

	// Requests can overlap while a direct stream is detached. Unanswered originals belong

	// to that stream. They stay in the durable conversation, but must not be submitted

	// as fresh instructions when another request gets its independent inference slot.

	failedHumanHistory = new FailedHumanHistory();

	directRequestMessages(messages, position) {

		this.failedHumanHistory.update(this.session);

		const pendingIds = new Set();

		const currentOrigins = new Set([position.turn, ...(this.inbox.turnHistory?.resumedTurns ?? [])]);

		const omit = (originTurn, ids) => {

			if (currentOrigins.has(originTurn)) return;

			for (const id of ids ?? []) pendingIds.add(id);

		};

		for (const record of this.directRequests.values()) omit(record.originTurn, record.originalInputIds);

		// Cold holds have no live iterator. The original IDs are still on their durable marker.

		for (const item of [...this.inbox.nextStep, ...this.inbox.nextTurn]) {

			const saved = item.source?.directRequest;

			if (saved?.version === 1 && saved.sessionId === this.session.id) {

				omit(saved.originTurn, saved.recovery?.originalInputIds);

			}

		}

		return messages.filter(message => {

			if (pendingIds.has(message.id)) return false;

			const control = message.source;

			if (control?.kind !== "dsbot-continuation" || control.sessionId !== this.session.id) return true;

			return this.inbox.turnHistory !== undefined && currentOrigins.has(control.originTurn);

		}).map(message => this.failedHumanHistory.project(message, currentOrigins));

	}






	#activeAttachmentReads = new Set();





	readAttachmentReferences(callId, turn, step, name) {


		const matches = [...this.#activeAttachmentReads].filter(scope =>


			scope.turn === turn && scope.step === step && scope.callNames.has(callId) && scope.callNames.get(callId) === name);


		return matches.length === 1 ? matches[0].references[name] : [];


	}





	async executeRequestTools(request, options) {


		const callNames = new Map(options.calls.filter(call => call.name === "read" || call.name === "read_image")


			.map(call => [call.id, call.name]));


		if (callNames.size === 0) return this.loopCtx.tools.execute(options);


		// buildRequest already filters continuations, concurrent work, edits and history


		// for this inference. Use the exact frozen request that produced these calls.


		const files = [], images = [];


		for (const message of request.messages) {


			const input = message.role === "user";


			if (!input && !(message.role === "tool" && message.isError === false)) continue;


			for (const block of message.content) {


				if (block.type === "image") images.push(block.attachment);


				else if (input && block.type === "file") files.push(block.attachment);


			}


		}


		if (files.length === 0 && images.length === 0) return this.loopCtx.tools.execute(options);


		const references = { read: Object.freeze(files), read_image: Object.freeze(images) };


		const scope = { ...options.log, callNames, references };


		this.#activeAttachmentReads.add(scope);


		try {


			return await this.loopCtx.tools.execute(options);


		} finally {


			this.#activeAttachmentReads.delete(scope);


		}


	}





	/** Log the resolved envelope and derive a frozen request from the admitted surface. */

	buildRequest(config, preparedCall, tools, position, startsRequestSeries, signal, resolveWorkContext) {

		const { session } = this;

		const surfaceGeneration = session.surface.contentGeneration;

		const header = canonicalHeader({

			config,

			...preparedCall === void 0 ? {} : { adapterDefaults: preparedCall.adapterDefaults },

			...tools.length > 0 ? { tools } : {}

		});

		const baseline = this.session.requestHeader();

		const startsSeries = startsRequestSeries || this.requestSurfaceGeneration !== surfaceGeneration;

		let headerSeq;

		if (!this.requestHeaderLogged) {

			headerSeq = this.session.append("request/header", {

				header,

				reason: baseline === void 0 ? "initial" : "resume",

				...startsSeries ? { startsSeries: true } : {}

			}).seq;

			this.requestHeaderLogged = true;

		} else if (baseline === void 0 || !headerEquals(baseline, header)) headerSeq = this.session.append("request/header", {

			header,

			reason: "change",

			...startsSeries ? { startsSeries: true } : {}

		}).seq;

		else if (startsSeries) this.session.append("request/header", {

			header,

			reason: "series"

		});

		if (baseline !== void 0 && headerSeq !== void 0) {

			const previousNames = new Set(baseline.tools?.map((tool) => tool.name));

			const currentNames = new Set(tools.map((tool) => tool.name));

			const additions = tools.filter((tool) => !previousNames.has(tool.name)).map((tool) => ({

				type: "tool-addition",

				toolName: tool.name

			}));

			const removals = (baseline.tools ?? []).filter((tool) => !currentNames.has(tool.name)).map((tool) => ({

				type: "tool-removal",

				toolName: tool.name

			}));

			if (additions.length > 0 || removals.length > 0) session.append("developer/message", {

				...position,

				message: createDeveloperMessage({

					source: { kind: "tool-registry" },

					content: [...additions, ...removals]

				}),

				...additions.length > 0 ? { headerSeq } : {}

			}, { surfaceOp: "append" });

		}

		this.requestSurfaceGeneration = surfaceGeneration;

		const contextWindow = preparedCall?.context?.contextWindow;

		const systemPromptUpdate = preparedCall?.systemPromptUpdate;

		const requestContext = {

			provider: config.provider,

			model: config.model,

			...contextWindow === void 0 ? {} : { contextWindow },

			...systemPromptUpdate === void 0 ? {} : { systemPromptUpdate }

		};

		const previousContext = session.requestContext();

		if (previousContext?.provider !== requestContext.provider || previousContext.model !== requestContext.model || previousContext.contextWindow !== requestContext.contextWindow || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate) session.append("request/context", requestContext);

		signal.throwIfAborted();

		deepFreeze(header);

		const audience = this.inbox.audience.current(position.turn);

		const direct = !config.provider?.startsWith("local-");

		let boundaryMessages = this.continuationMessages(session.deriveMessages(), audience, new Map(), direct,

			direct ? view => this.directRequestMessages(view, position) : undefined);

		const workContext = typeof resolveWorkContext === "function" ? resolveWorkContext() : void 0;

		if (workContext?.version === 1 && typeof workContext.text === "string" && typeof workContext.replyId === "string") {

			const owned = boundaryMessages.filter(message => message.id === workContext.replyId && message.role === "user"

				&& message.source?.kind === "bot" && message.source.role === "reply"

				&& `work:${message.source.work}` === audience);

			if (owned.length === 1) boundaryMessages = boundaryMessages.map(message => message === owned[0]

				? { ...message, content: [{ type: "text", text: workContext.text }, ...message.content] } : message);

		}

		for (const message of boundaryMessages) {

			if (this.frozenMessages.has(message)) continue;

			deepFreeze(message);

			this.frozenMessages.add(message);

		}

		Object.freeze(boundaryMessages);

		const nativeDelivery = config.provider?.startsWith("local-") ? this.nativeDeliveryBridge(position) : void 0;

		return markAgentLoopRequest(Object.freeze({

			...header.config,

			messages: boundaryMessages,

			toolHistory: session.toolHistory(),

			...header.tools !== void 0 ? { tools: header.tools } : {},

			sessionId: this.session.id,

			...(nativeDelivery !== void 0 ? {nativeDelivery} : {}),

			schedulerLane: this.inbox.turnLane,

			schedulerAudience: audience,

			schedulerQueued: this.inbox.nextTurn.some(message => message.source?.kind === "dsbot-continuation") || this.inbox.turnHistory !== void 0,

			...this.inbox.nativeContext === void 0 ? {} : { schedulerContext: this.inbox.nativeContext },

			signal

		}));

	}

};

//#endregion

// Keep the actual assistant answer and its durable receipt. A native response can finish

// normally even when none of its attempted DS Bot actions reached the host.

function assertNativeToolsDelivered(receipt) {

    const outcome = receipt?.nativeToolOutcome;

    if (outcome?.failedCount > 0 && outcome.failedCount === outcome.attempted && outcome.hostCalls === 0) {

        throw new LlmError('原生客户端报告平台工具调用失败，DS Bot 未收到本次调用。已保留本轮回复和调用记录。', 'NATIVE_MCP_ACTION_UNCONFIRMED');

    }

}



//#region lib/types/constants.js

/** Shared agent-loop scheduler defaults.

* @module dsh-agent-loop/constants

*/

/** Default maximum in-flight parallel-safe calls per agent step. */

const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10;

//#endregion

//#region lib/types/index.js

var __addDisposableResource = function(env, value, async) {

	if (value !== null && value !== void 0) {

		if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");

		var dispose, inner;

		if (async) {

			if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");

			dispose = value[Symbol.asyncDispose];

		}

		if (dispose === void 0) {

			if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");

			dispose = value[Symbol.dispose];

			if (async) inner = dispose;

		}

		if (typeof dispose !== "function") throw new TypeError("Object not disposable.");

		if (inner) dispose = function() {

			try {

				inner.call(this);

			} catch (e) {

				return Promise.reject(e);

			}

		};

		env.stack.push({

			value,

			dispose,

			async

		});

	} else if (async) env.stack.push({ async: true });

	return value;

};

var __disposeResources = (function(SuppressedError) {

	return function(env) {

		function fail(e) {

			env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;

			env.hasError = true;

		}

		var r, s = 0;

		function next() {

			while (r = env.stack.pop()) try {

				if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);

				if (r.dispose) {

					var result = r.dispose.call(r.value);

					if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) {

						fail(e);

						return next();

					});

				} else s |= 1;

			} catch (e) {

				fail(e);

			}

			if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();

			if (env.hasError) throw env.error;

		}

		return next();

	};

})(typeof SuppressedError === "function" ? SuppressedError : function(error, suppressed, message) {

	var e = new Error(message);

	return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;

});

/** Fiber states that cannot own or serve a new lifecycle. */

const INACTIVE_STATES = new Set([

	5,

	4,

	3

]);

/** Re-throw one collected failure as itself, or several as one `AggregateError`. */

function throwCollectedFailures(failures, message) {

	if (failures.length === 1) throw failures[0];

	if (failures.length > 1) throw new AggregateError(failures, message);

}

/** Factory-level ownership: live agent teardowns plus config startup work. */

var FactoryOwnership = class {

	fiber;

	accepting = true;

	teardown = new AbortController();

	inactive = Promise.withResolvers();

	liveAgents = /* @__PURE__ */ new Set();

	startupTasks = /* @__PURE__ */ new Set();

	constructor(fiber) {

		this.fiber = fiber;

	}

	/** Aborts (reason: `agent loop is not active` error) when factory teardown begins. */

	get signal() {

		return this.teardown.signal;

	}

	isActive() {

		return this.accepting && !INACTIVE_STATES.has(this.fiber.state);

	}

	/** Track one live agent's shared teardown until it has run. */

	track(dispose) {

		this.liveAgents.add(dispose);

		return () => {

			this.liveAgents.delete(dispose);

		};

	}

	/** Join config startup work that begins before an agent exists. */

	trackStartup(job) {

		this.startupTasks.add(job);

		const forget = () => {

			this.startupTasks.delete(job);

		};

		job.then(forget, forget);

	}

	/** Join one public create/resume continuation; factory dispose awaits its settlement. */

	trackWrapper(job) {

		this.trackStartup(job.then(() => void 0, () => void 0));

	}

	/** Resolve `task`, or stop waiting when factory teardown begins. */

	async waitWhileActive(job) {

		await Promise.race([job, this.inactive.promise]);

	}

	async dispose() {

		this.accepting = false;

		this.teardown.abort(/* @__PURE__ */ new Error("agent loop is not active"));

		this.inactive.resolve();

		const settlements = await Promise.allSettled([...[...this.liveAgents].map((dispose) => dispose()), ...this.startupTasks]);

		const failures = [];

		for (const result of settlements) if (result.status === "rejected") failures.push(result.reason);

		throwCollectedFailures(failures, "agent loop disposal failed");

	}

};

/** Await `operation`, or throw the signal's reason as soon as it aborts. */

async function raceAbort(operation, signal, id) {

	const toAbortError = () => signal.reason instanceof Error ? signal.reason : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });

	if (signal.aborted) throw toAbortError();

	const aborted = Promise.withResolvers();

	const listener = () => {

		aborted.reject(toAbortError());

	};

	signal.addEventListener("abort", listener, { once: true });

	try {

		return await Promise.race([Promise.resolve(operation), aborted.promise]);

	} finally {

		signal.removeEventListener("abort", listener);

	}

}

/** Start an abortable operation and release a value that arrives after cancellation. */

async function raceAbortCall(operation, signal, id, releaseAbandoned) {

	if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });

	const pending = Promise.resolve().then(operation);

	try {

		return await raceAbort(pending, signal, id);

	} catch (error) {

		if (signal.aborted && releaseAbandoned !== void 0) pending.then(releaseAbandoned, () => void 0);

		throw error;

	}

}

/** Reject an output-token cap that cannot be represented exactly on the request wire. */

function assertAgentOptions(options) {

	if (options.maxTokens !== void 0 && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) throw new TypeError("agent maxTokens must be a positive safe integer");

}

/**

* Context key a launcher sets before any Loader entry mounts

* (`ctx.provide(CONFIGURED_AGENT_IDENTITIES_KEY, identities)`) to fix

* configured agents' session identities without a config key, so an overlay

* repointing the row's model route cannot drop them.

*/

const CONFIGURED_AGENT_IDENTITIES_KEY = "configuredAgentIdentities";

/**

* Apply launcher-owned identities over the configured agents, replacing both

* identity keys for every entry the launcher named so a config-supplied

* identity can never survive alongside a launcher-supplied one.

* @param agents - the configured agent entries.

* @param identities - launcher identities keyed by configured agent `id`, or `undefined`.

* @returns the entries with launcher-owned identities applied.

*/

function applyLauncherIdentities(agents, identities) {

	if (identities === void 0) return agents;

	return agents.map((agent) => {

		const identity = identities[agent.id];

		if (identity === void 0) return agent;

		const { sessionId: _sessionId, resumeSessionId: _resumeSessionId, ...rest } = agent;

		return identity.resume ? {

			...rest,

			resumeSessionId: identity.id

		} : {

			...rest,

			sessionId: identity.id

		};

	});

}

/** Reject self-contained identity conflicts before any configured agent starts. */

function validateConfiguredAgents(agents) {

	const exactIdentities = /* @__PURE__ */ new Map();

	for (const { id, sessionId, resumeSessionId } of agents) {

		const hasResumeId = resumeSessionId !== void 0 && resumeSessionId !== "";

		if (sessionId !== void 0 && hasResumeId) throw new Error(`agent "${id}": sessionId and resumeSessionId are mutually exclusive`);

		const exactIdentity = hasResumeId ? resumeSessionId : sessionId;

		if (exactIdentity === void 0) continue;

		const firstId = exactIdentities.get(exactIdentity);

		if (firstId !== void 0) throw new Error(`agents "${firstId}" and "${id}" use duplicate exact session identity "${exactIdentity}"`);

		exactIdentities.set(exactIdentity, id);

	}

}

/** Concrete agent factory and driver service. */

var AgentLoop = class extends Service {

	static inject = [

		"agents",

		"sessions",

		"llm",

		"tools",

		"systemPrompt",

		"sessionProjections"

	];

	/** Runtime schema for declarative agents. */

	static Config = z.object({

		maxParallelToolCalls: z.number().step(1).min(1).default(10).volatile(),

		agents: z.array(z.object({

			id: z.string().required(),

			sessionId: z.string().min(1),

			provider: z.string(),

			model: z.string(),

			reasoningEffort: z.string().min(1),

			maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),

			cwd: z.string(),

			resumeSessionId: z.string()

		})).default([])

	});

	/** Validated configuration owned by the agent-loop service. */

	config;

	ownership;

	/** Plain holder prevents Cordis from re-tracing the factory's dependency context through a caller shadow. */

	runtime;

	modelProjectionHandle;

	inboxProjectionHandle;

	constructor(ctx, config) {

		super(ctx, "agentLoop");

		this.config = {

			agents: applyLauncherIdentities(config.agents, ctx.get(CONFIGURED_AGENT_IDENTITIES_KEY)),

			maxParallelToolCalls: config.maxParallelToolCalls

		};

		validateConfiguredAgents(this.config.agents);

		this.ownership = new FactoryOwnership(ctx.fiber);

		this.runtime = { ctx };

	}

	async [Service.init]() {

		const ctx = this.runtime.ctx;

		const ownership = this.ownership;

		const shutdown = ctx.get("shutdownDrain");

		if (shutdown) ctx.effect(() => shutdown.register({ begin: () => { ownership.accepting = false; } }), "agentLoop.shutdownAdmission");

		ctx.effect(() => () => ownership.dispose(), "agentLoop.transactions()");

		this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition);

		this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition);

		ctx.effect(() => ctx.agents.setFactory(this), "agentLoop.setFactory()");

		ctx.systemPrompt.variable("provider", (context) => context.modelSelection?.provider ?? context.agent?.options.provider);

		ctx.systemPrompt.variable("model", (context) => context.modelSelection?.model ?? context.agent?.options.model);

		for (const { id, sessionId, cwd, resumeSessionId, ...options } of this.config.agents) {

			const meta = cwd === void 0 ? {} : { cwd };

			if (resumeSessionId === void 0 || resumeSessionId === "") {

				const configuredId = sessionId ?? brandString(`${id}-session-${randomUUID()}`);

				const persistence = sessionId === void 0 ? void 0 : ctx.get("sessionPersistence");

				if (persistence === void 0) {

					const startup = this.create(configuredId, options, meta).then(() => void 0, (error) => {

						this.reportConfiguredStartupFailure(id, "restore", configuredId, error);

					});

					this.ownership.trackStartup(startup);

				} else {

					const startup = this.restoreOrCreateConfigured(ctx, persistence, configuredId, options, meta).catch((error) => {

						this.reportConfiguredStartupFailure(id, "restore", configuredId, error);

					});

					this.ownership.trackStartup(startup);

				}

				continue;

			}

			ctx.effect(() => {

				return ctx.inject(["sessionPersistence"], (childCtx) => {

					this.resumeWith(ctx, childCtx.sessionPersistence, {

						resumeSessionId,

						agentOptions: options,

						setup: (_agentCtx, agent) => {

							this.applyConfiguredRoute(agent, options);

						}

					}).catch((error) => {

						this.reportConfiguredStartupFailure(id, "resume", resumeSessionId, error);

					});

				}).dispose;

			}, `agentLoop.resume(${id})`);

		}

	}

	applyConfiguredRoute(agent, options) {

		const { provider, model, reasoningEffort } = options;

		if (!provider || !model) return;

		const previous = agent.model.current();

		const selection = {

			provider,

			model,

			...reasoningEffort === void 0 ? {} : { reasoningEffort }

		};

		if (selection.reasoningEffort === void 0 && previous !== void 0 && previous.provider === selection.provider && previous.model === selection.model && previous.reasoningEffort !== void 0) selection.reasoningEffort = previous.reasoningEffort;

		agent.model.select(selection);

	}

	/** Report a contained declarative-start failure to identity-bound consumers. */

	reportConfiguredStartupFailure(configId, action, sessionId, error) {

		if (!this.ownership.isActive()) return;

		this.ctx.logger.warn(`agent "${configId}": config-driven ${action} of "${sessionId}" failed: ${errorChain(error)}`);

		const args = ["agent-loop/config-start-failed", {

			sessionId,

			error

		}];

		for (const callback of this.ctx.events.dispatch("emit", args)) try {

			const returned = callback(...args);

			Promise.resolve(returned).catch((listenerError) => {

				this.ctx.logger.warn(`agent "${configId}": config-start-failed listener rejected: ${errorChain(listenerError)}`);

			});

		} catch (listenerError) {

			this.ctx.logger.warn(`agent "${configId}": config-start-failed listener threw: ${errorChain(listenerError)}`);

		}

	}

	/** Restore a materialized exact config identity on remount, or create it on first use. */

	async restoreOrCreateConfigured(ownerCtx, persistence, sessionId, agentOptions, meta) {

		await this.waitForDrainingConfiguredIdentity(ownerCtx, sessionId);

		if (!this.ownership.isActive()) return;

		try {

			await this.resumeWith(ownerCtx, persistence, {

				resumeSessionId: sessionId,

				agentOptions,

				setup: (_agentCtx, agent) => {

					this.applyConfiguredRoute(agent, agentOptions);

				}

			});

			return;

		} catch (error) {

			if (!this.ownership.isActive()) return;

			if (!(error instanceof SessionPersistenceNotFoundError)) throw error;

		}

		await this.create(sessionId, agentOptions, meta);

	}

	/** Wait for a draining same-id lifecycle to finish registry teardown. */

	async waitForDrainingConfiguredIdentity(ownerCtx, sessionId) {

		if (ownerCtx.agents.get(sessionId) === void 0 && ownerCtx.sessions.get(sessionId) === void 0) return;

		const released = Promise.withResolvers();

		const checkReleased = () => {

			if (ownerCtx.agents.get(sessionId) === void 0 && ownerCtx.sessions.get(sessionId) === void 0) released.resolve();

		};

		const disposeAgentListener = ownerCtx.on("agent/disposed", () => {

			checkReleased();

		});

		const disposeSessionListener = ownerCtx.on("session/disposed", checkReleased);

		try {

			checkReleased();

			await this.ownership.waitWhileActive(released.promise);

		} finally {

			disposeAgentListener();

			disposeSessionListener();

		}

	}

	/**

	* Own initialization and teardown from an acquired Session to a published Agent.

	* Registers factory teardown and caller cancellation before constructing the scope.

	* Failed initialization drains cleanup while retaining stored events and inbox input.

	* @param ownerCtx - caller context that owns the Agent lifecycle.

	* @param options - acquired Session/write handle, loop options, start source, parent Agent, setup, and cancellation.

	* @returns the initialized Agent and its shared disposer.

	*/

	async initializeAgent(ownerCtx, options) {
		if (globalThis[Symbol.for("ds-bot.quiet-exit.v1")]?.sealed) throw new Error("Host is closing");
		const key = Symbol.for("ds-bot.agent-setup.v1");
		globalThis[key] = (globalThis[key] ?? 0) + 1;
		try { return await this.trackedinitializeAgent(ownerCtx, options); }
		finally { globalThis[key]--; }
	}

	async trackedinitializeAgent(ownerCtx, options) {

		const { session, agentOptions, source, stored, setup, signal: callerSignal, parentAgent } = options;

		const id = session.id;

		const loopCtx = this.runtime.ctx;

		const abort = new AbortController();

		const onCallerAbort = () => {

			abort.abort(callerSignal?.reason instanceof Error ? callerSignal.reason : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }));

		};

		const onFactoryTeardown = () => {

			abort.abort(this.ownership.signal.reason);

		};

		callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

		this.ownership.signal.addEventListener("abort", onFactoryTeardown, { once: true });

		let machine;

		let detachSession;

		let detachAgent;

		let disposing;

		let publication;

		let ready = false;

		const machineReady = Promise.withResolvers();

		const teardown = () => disposing ??= (async () => {

			abort.abort(/* @__PURE__ */ new Error(this.ownership.isActive() ? `agent "${id}" lifecycle disposed` : "agent loop is not active"));

			callerSignal?.removeEventListener("abort", onCallerAbort);

			this.ownership.signal.removeEventListener("abort", onFactoryTeardown);

			const failures = [];

			try {

				if (publication !== void 0) await publication.promise;

				/* v8 ignore next -- Cordis effect teardown waits for synchronous setup before observing the machine slot. */

				if (machine === void 0) await machineReady.promise;

				/* v8 ignore next -- setup failure untracks this disposer before resolving without a machine. */

				if (machine !== void 0) {

					machine.cancel({ kind: "disposed" }, { keepInbox: true });

					await machine.whenIdle();

				}

			} catch (error) {

				failures.push(error);

			}

			try {

				await machine?.scope.dispose();

			} catch (error) {

				failures.push(error);

			}

			try {

				await stored?.handle.close();

			} catch (error) {

				failures.push(error);

			}

			try {

				detachAgent?.();

				detachSession?.();

			} finally {

				untrack();

			}

			throwCollectedFailures(failures, `agent "${id}" disposal failed`);

		})();

		let unfollowScope;

		let unfollowOwner;

		const dispose = async () => {

			try {

				await teardown();

			} finally {

				await Promise.all([unfollowOwner(), unfollowScope?.()]);

			}

		};

		const untrack = this.ownership.track(dispose);

		try {

			assertAgentOptions(agentOptions);

			ownerCtx.fiber.assertActive();

			/* v8 ignore next -- unreachable backstop for factory ownership */

			if (!this.ownership.isActive()) throw new Error("agent loop is not active");

			if (callerSignal?.aborted) throw callerSignal.reason instanceof Error ? callerSignal.reason : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason });

			const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn;

			const projections = {

				modelSelection: this.modelProjectionHandle.readerFor(session),

				inbox: this.inboxProjectionHandle.readerFor(session)

			};

			unfollowOwner = ownerCtx.effect(function* () {

				const created = machine = new ReactLoopAgent(loopCtx, id, agentOptions, session, projections, lastTurn);

				machineReady.resolve();

				if (!INACTIVE_STATES.has(loopCtx.fiber.state)) unfollowScope = loopCtx.effect(function* () {

					yield created.scope.rawDispose;

					yield () => teardown();

				}, `agentLoop.scope(${id})`);

				yield async () => {

					abort.abort(/* @__PURE__ */ new Error(`agent "${id}" setup aborted: owner disposed during setup`));

					try {

						await teardown();

					} finally {

						await unfollowScope?.();

					}

				};

			}, `agentLoop.lifecycle(${id})`);

		} catch (error) {

			machineReady.resolve();

			untrack();

			callerSignal?.removeEventListener("abort", onCallerAbort);

			this.ownership.signal.removeEventListener("abort", onFactoryTeardown);

			await stored?.handle.close().catch((_closeError) => {});

			throw error;

		}

		const assertLive = () => {

			if (!abort.signal.aborted) return;

			/* v8 ignore next -- unreachable String() arm, see above */

			throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason));

		};

		try {

			/* v8 ignore next -- a synchronous effect exhausts the generator before returning */

			if (machine === void 0) throw new Error(`agent "${id}" lifecycle did not construct its driver`);

			const agent = machine;

			assertLive();

			return await agent.runMaintenance(async () => {

				publication = Promise.withResolvers();

				try {

					assertLive();

					await this.appendUnstoredSuffix(stored, session);

					assertLive();

					detachSession = agent.ctx.sessions.enter(session);

					agent.ctx.sessions.announce(session);

					await agent.restoreDirectCheckpoints();

					assertLive();

					const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id);

					assertLive();

					setupCommit?.commit();

					assertLive();

					detachAgent = loopCtx.agents.enter(agent, parentAgent);

					await loopCtx.agents.announce(agent, source, abort.signal);

					assertLive();

					ready = true;

					return {

						agent,

						dispose

					};

				} catch (error) {

					agent.cancel({ kind: "disposed" }, { keepInbox: true });

					throw error;

				} finally {

					publication.resolve();

					publication = void 0;

				}

			});

		} catch (error) {

			await dispose().catch((_disposeError) => {});

			throw error;

		}

	}

	/**

	* Create an agent and session under one caller-supplied identity, owned by

	* the accessing fiber. Constructor-driven config calls mint a fresh combined

	* id before entering this boundary. When a persistence backend is mounted,

	* the session's durable identity and any seed are stored before publication.

	* @param id - shared agent/session identity.

	* @param options - concrete loop options.

	* @param meta - optional fresh-session workspace metadata.

	* @returns the published running agent.

	*/

	async create(id, options = {}, meta = {}) {
		if (globalThis[Symbol.for("ds-bot.quiet-exit.v1")]?.sealed) throw new Error("Host is closing");
		const key = Symbol.for("ds-bot.agent-setup.v1");
		globalThis[key] = (globalThis[key] ?? 0) + 1;
		try { return await this.trackedcreate(id, options, meta); }
		finally { globalThis[key]--; }
	}

	async trackedcreate(id, options = {}, meta = {}) {

		const env_1 = {

			stack: [],

			error: void 0,

			hasError: false

		};

		try {

			const preparation = __addDisposableResource(env_1, SessionPreparation.create(this.runtime.ctx.sessions.prepare(id, { meta })), false);

			const stored = await this.createStoredSession(preparation.session);

			return (await this.initializeAgent(this.ctx, {

				session: preparation.session,

				stored,

				agentOptions: options,

				source: "startup"

			})).agent;

		} catch (e_1) {

			env_1.error = e_1;

			env_1.hasError = true;

		} finally {

			__disposeResources(env_1);

		}

	}

	/**

	* Take a fresh session's write ownership when persistence is mounted.

	* The constructor seed is stored before Session store entry. Setup then

	* appends through the live event feed; creation failure retains any events

	* already written to the handle.

	* @param session - the unpublished session to store.

	* @param signal - optional cancellation forwarded to the backend create.

	* @returns the owned handle and stored cursor, or `undefined` without a backend.

	*/

	async createStoredSession(session, signal) {

		const persistence = this.runtime.ctx.get("sessionPersistence");

		if (persistence === void 0) return void 0;

		return {

			handle: await persistence.create(session.header, {

				inheritedEventCount: session.inheritedEventCount,

				...signal === void 0 ? {} : { signal }

			}),

			storedCount: 0

		};

	}

	/**

	* Durably store the session events appended since the last stored cursor.

	* @param stored - the session's owned handle and stored cursor, if any.

	* @param session - the unpublished session whose suffix is stored.

	*/

	async appendUnstoredSuffix(stored, session) {

		if (stored === void 0) return;

		const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount));

		if (suffix.length > 0) await stored.handle.append(suffix);

		stored.storedCount += suffix.length;

	}

	/**

	* Create an owned agent on a caller-supplied session id.

	* @param ownerCtx - caller context that structurally owns the lifecycle.

	* @param options - identities, optional live parent, session seed/metadata, loop options, setup, and cancellation.

	* @returns the published handle.

	*/

	async createAgent(ownerCtx, options) {
		if (globalThis[Symbol.for("ds-bot.quiet-exit.v1")]?.sealed) throw new Error("Host is closing");
		const key = Symbol.for("ds-bot.agent-setup.v1");
		globalThis[key] = (globalThis[key] ?? 0) + 1;
		try { return await this.trackedcreateAgent(ownerCtx, options); }
		finally { globalThis[key]--; }
	}

	async trackedcreateAgent(ownerCtx, options) {

		const preparation = SessionPreparation.create(this.runtime.ctx.sessions.prepare(options.sessionId, {

			...options.seed === void 0 ? {} : { seed: options.seed },

			...options.meta === void 0 ? {} : { meta: options.meta },

			...options.inheritedEventCount === void 0 ? {} : { inheritedEventCount: options.inheritedEventCount }

		}));

		const published = (async () => {

			const env_2 = {

				stack: [],

				error: void 0,

				hasError: false

			};

			try {

				const ownedPreparation = __addDisposableResource(env_2, preparation, false);

				const stored = options.signal === void 0 ? await this.createStoredSession(ownedPreparation.session) : await raceAbortCall(() => this.createStoredSession(ownedPreparation.session, options.signal), options.signal, options.sessionId, (abandoned) => {

					abandoned?.handle.close().catch(() => {});

				});

				return await this.initializeAgent(ownerCtx, {

					session: ownedPreparation.session,

					stored,

					agentOptions: options.agentOptions ?? {},

					setup: options.setup,

					signal: options.signal,

					source: "startup",

					parentAgent: options.parentAgent

				});

			} catch (e_2) {

				env_2.error = e_2;

				env_2.hasError = true;

			} finally {

				__disposeResources(env_2);

			}

		})();

		this.ownership.trackWrapper(published);

		return published;

	}

	/**

	* Resume an owned agent from the configured persistence service.

	* @param ownerCtx - caller context that owns load, setup, and the live lifecycle.

	* @param options - persisted identity, optional live parent, loop options, setup, and cancellation.

	* @returns the published handle.

	*/

	async resume(ownerCtx, options) {

		const persistence = this.runtime.ctx.get("sessionPersistence");

		if (persistence === void 0) throw new Error("cannot resume: session persistence is not configured (load a dsh-session-persistence backend)");

		return this.resumeWith(ownerCtx, persistence, options);

	}

	/** Resume through an explicit persistence handle used by the deferred config path. */

	resumeWith(ownerCtx, persistence, options) {

		if (globalThis[Symbol.for("ds-bot.quiet-exit.v1")]?.sealed) return Promise.reject(new Error("Host is closing"));
		const id = options.resumeSessionId;
		// 冷恢复从首次打开可写日志起，到发布或关闭句柄为止，均占用退出等待。
		const setupKey = Symbol.for("ds-bot.agent-setup.v1");
		globalThis[setupKey] = (globalThis[setupKey] ?? 0) + 1;

		const published = (async () => {

			const ownerAbort = new AbortController();

			const unfollowOwner = ownerCtx.effect(() => () => {

				ownerAbort.abort(/* @__PURE__ */ new Error(`agent "${id}" setup aborted: owner disposed during setup`));

			}, `agentLoop.resume-load(${id})`);

			const fused = AbortSignal.any([

				...options.signal === void 0 ? [] : [options.signal],

				ownerAbort.signal,

				this.ownership.signal

			]);

			let handle;

			let stored;

			let preparation;

			try {

				try {

					fused.throwIfAborted();
					const opening = Promise.resolve().then(() => persistence.open(id, "write", { signal: fused }));
					try {
						handle = await raceAbort(opening, fused, id);
					} catch (error) {
						if (fused.aborted) {
							// 调用者立即收到取消。底层若稍后才返回写句柄，关闭完成前仍须阻止封口。
							globalThis[setupKey]++;
							void opening.then(abandoned => abandoned.close(), () => {}).catch(() => {
								const quiet = globalThis[Symbol.for("ds-bot.quiet-exit.v1")];
								if (quiet) quiet.failed = true;
								this.runtime.ctx.logger?.warn("Could not close the abandoned resume writer.");
							}).finally(() => { globalThis[setupKey]--; });
						}
						throw error;
					}

					const coldRead = await handle.read(0, void 0, { signal: fused });

					fused.throwIfAborted();

					const persisted = coldRead.events;

					const closers = directColdTurnClosers(persisted, id);

					if (closers.length > 0) await handle.append(closers);

					preparation = SessionPreparation.create(this.runtime.ctx.sessions.prepare(id, {

						seed: [...persisted, ...closers],

						meta: structuredClone(handle.header),

						inheritedEventCount: handle.inheritedEventCount,

						eventState: coldRead.eventState

					}));

					stored = {

						handle,

						storedCount: persisted.length + closers.length

					};

					await this.appendUnstoredSuffix(stored, preparation.session);

				} finally {

					await unfollowOwner();

				}

				ownerCtx.fiber.assertActive();

				if (!this.ownership.isActive()) throw new Error("agent loop is not active");

				const owned = stored;

				handle = void 0;

				return await this.initializeAgent(ownerCtx, {

					session: preparation.session,

					stored: owned,

					agentOptions: options.agentOptions ?? {},

					setup: options.setup,

					signal: options.signal,

					source: "resume",

					parentAgent: options.parentAgent

				});

			} finally {

				preparation?.[Symbol.dispose]();

				await handle?.close().catch(() => {});

			}

		})().finally(() => { globalThis[setupKey]--; });

		this.ownership.trackWrapper(published);

		return published;

	}

};

//#endregion

export { AgentLoop, AgentLoop as default, ReactLoopAgent, ReactLoopInbox, CONFIGURED_AGENT_IDENTITIES_KEY, DEFAULT_MAX_PARALLEL_TOOL_CALLS, scheduleDirectRecoveryIndex, assessScheduleDirectRecovery };

