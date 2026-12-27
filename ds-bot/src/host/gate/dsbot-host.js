// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { readSnapshot } from './core.js';
import { buildManifest } from './reading-plan.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const deny = (detail) => { throw new Error(detail ? `DS Bot constitution gate: ${detail}` : 'DS Bot constitution gate: current complete rules are unavailable'); };
const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const syncSleepBuf = new Int32Array(new SharedArrayBuffer(4));
const withTransientFsRetry = (fn, attempts = 4, delayMs = 20) => {
  for (let i = 0; ; i++) {
    try { return fn(); }
    catch (err) {
      if (i + 1 >= attempts || !TRANSIENT_FS_CODES.has(err?.code)) throw err;
      Atomics.wait(syncSleepBuf, 0, 0, delayMs * (i + 1));
    }
  }
};
const canonical = value => {
  if (typeof value !== 'string' || !path.isAbsolute(value)) deny();
  const result = withTransientFsRetry(() => fs.realpathSync.native(value));
  return process.platform === 'win32' ? result.toLowerCase() : result;
};
const within = (value, root) => value === root || value.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const success = new Set(['stop', 'tool-calls', 'max-tokens']);
const HANDOFF_ACK = 'Noted. I have my handoff note and carry on from here.';
const HOST_DIRECT_GATES = Symbol.for('dsbot.host-direct-gate.v1');
const HOST_SESSION_OWNERS = Symbol.for('dsbot.host-session-owner.v1');
const configSnapshotCache = new Map();
const manifestPlanCache = new Map();

const isBareHandoffMessage = message => message?.role === 'user'
  && message.source?.kind === 'bot'
  && message.source.handoff === true
  && message.source.resume !== true;

const isSyntheticBareHandoffAck = (agent, turn) => {
  if (typeof agent?.session?.snapshotEvents === 'function') {
    const events = agent.session.snapshotEvents();
    let start = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'turn/start' && (turn === undefined || events[i].data?.turn === turn)) {
        start = i;
        break;
      }
    }
    if (start < 0) return false;
    const slice = events.slice(start + 1);
    if (slice.some(ev => ev?.type === 'tool/call' || ev?.type === 'tool/result')) return false;
    const opened = slice
      .filter(ev => ev?.type === 'user/message' && (ev.data?.source?.kind === 'user' || ev.data?.source?.kind === 'bot'))
      .map(ev => ev.data);
    if (opened.length === 0 || !opened.every(isBareHandoffMessage)) return false;
    const replies = slice.filter(ev => ev?.type === 'assistant/message' && ev.surfaceOp === 'append' && (turn === undefined || ev.data?.turn === turn));
    if (replies.length !== 1 || replies[0].data?.interrupted === true) return false;
    const content = replies[0].data?.message?.content;
    return Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' && content[0].text === HANDOFF_ACK;
  }
  if (typeof agent?.session?.deriveMessages === 'function') {
    const messages = agent.session.deriveMessages();
    if (!Array.isArray(messages) || messages.length < 2) return false;
    const last = messages.at(-1);
    const content = last?.content;
    if (last?.role !== 'assistant' || !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' || content[0].text !== HANDOFF_ACK) return false;
    const prior = messages.slice(0, -1);
    const since = prior.findLastIndex(m => m?.role === 'assistant' || m?.role === 'tool') + 1;
    const opened = prior.slice(since).filter(m => m?.role === 'user' && (m.source?.kind === 'user' || m.source?.kind === 'bot'));
    return opened.length > 0 && opened.every(isBareHandoffMessage);
  }
  return false;
};

// 所有许可仅在本实例内存中；文件正文不进入会话日志或可写状态接口。
export function installDSBotGate(rt, { createSystemMessage, isAgentLoopRequest, configPath = process.env.DSBOT_POLICY_GATE_CONFIG || '' } = {}) {
  const { ctx } = rt;
  if (typeof createSystemMessage !== 'function' || typeof isAgentLoopRequest !== 'function' || typeof ctx.llm?.adapterStream !== 'function' || typeof ctx.tools?.guard !== 'function' || typeof ctx.on !== 'function') deny();
  const boot = randomUUID(), records = new WeakMap(), latest = new Map();
  let active = true;
  const service = ctx.llm, originalDescriptor = Object.getOwnPropertyDescriptor(service, 'adapterStream');
  let cursor = service, original;
  while (cursor && !original) {
    original = Object.getOwnPropertyDescriptor(cursor, 'adapterStream')?.value;
    cursor = Object.getPrototypeOf(cursor);
  }
  if (typeof original !== 'function') deny();
  const liveAgent = id => (typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents)?.get?.(id);
  const routeOf = agent => agent?.model?.current?.();
  const resolveBotId = id => {
    if (!id) return undefined;
    return rt.selfOf?.(id) ?? rt.pendingTaskSessions?.get?.(id)?.botId ?? rt.taskOwners?.get?.(id)?.botId;
  };
  const isKnownBotSession = id => {
    if (!id) return false;
    return Boolean(rt.isBotSession?.(id) || rt.pendingTaskSessions?.has?.(id) || rt.taskOwners?.has?.(id));
  };
  const owner = (agent, provider) => {
    const id = agent?.session?.id;
    if (!id || agent.id !== id || !isKnownBotSession(id)) return undefined;
    const bot = rt.botOf?.(resolveBotId(id));
    // 换模型时 Bot 的 appliedModel 可能暂时滞后，以实际请求路由判定。
    if (!bot || rt.isLocalAgentRoute?.(provider)) return undefined;
    return bot;
  };
  const configuration = () => {
    const now = Date.now();
    const st = withTransientFsRetry(() => fs.statSync(configPath, { bigint: true }));
    const stampKey = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    const ageOk = now - Number(st.mtimeMs) > 50 && now - Number(st.ctimeMs) > 50;
    const cached = ageOk ? configSnapshotCache.get(configPath) : undefined;
    if (cached && cached.stampKey === stampKey) return cached.value;
    const bytes = withTransientFsRetry(() => fs.readFileSync(configPath)), config = JSON.parse(decode(bytes));
    if (config?.version !== 1 || !Array.isArray(config.boundBotIds) || config.boundBotIds.some(id => typeof id !== 'string' || !id) || !Number.isSafeInteger(config.limitBytes) || config.limitBytes < 1 || config.limitBytes > 192000 || (config.boundWorkspaceRoots !== undefined && !Array.isArray(config.boundWorkspaceRoots))) deny();
    const roots = [canonical(config.repositoryRoot), ...(config.boundWorkspaceRoots ?? []).map(canonical)];
    if (typeof config.contractPath !== 'string' || !path.isAbsolute(config.contractPath)) deny();
    const value = { ...config, roots, hash: digest(bytes) };
    if (configSnapshotCache.size > 16) configSnapshotCache.clear();
    configSnapshotCache.set(configPath, { stampKey, value });
    return value;
  };
  const inspect = (agent, route) => {
    if (!active || !route?.provider || !route.model) deny();
    const bot = owner(agent, route.provider);
    if (!bot) return undefined;
    const config = configuration();
    const folder = rt.sessionFolder?.(agent.session) ?? rt.workDirOf?.({ botId: bot.id, roomId: rt.groupOwners?.get(agent.session.id)?.roomId }) ?? agent.session.header?.cwd ?? bot.workDir ?? rt.teamFolder?.();
    if (!config.boundBotIds.includes(bot.id)) {
      // 非本项目的会话只判断目录，绝不打开契约或私密正文。
      if (!folder || !config.roots.some(root => within(canonical(folder), root))) return undefined;
    }
    const generation = agent.session.surface?.replaceGeneration;
    if (!Number.isSafeInteger(generation) || generation < 0) deny();
    let manifest;
    {
      const cst = withTransientFsRetry(() => fs.statSync(config.contractPath, { bigint: true }));
      const cKey = `${cst.dev}:${cst.ino}:${cst.size}:${cst.mtimeNs}:${cst.ctimeNs}`;
      const cAgeOk = Date.now() - Number(cst.mtimeMs) > 50 && Date.now() - Number(cst.ctimeMs) > 50;
      const mCached = cAgeOk ? manifestPlanCache.get(config.contractPath) : undefined;
      if (mCached && mCached.cKey === cKey) manifest = mCached.manifest;
      else {
        manifest = buildManifest(config.contractPath, 'openai-compat', { omb: true });
        if (manifestPlanCache.size > 16) manifestPlanCache.clear();
        manifestPlanCache.set(config.contractPath, { cKey, manifest });
      }
    }
    if (manifest.files.length !== 4) deny();
    const snapshot = readSnapshot(manifest);
    if (snapshot.files.some(file => !file.text.trim()) || snapshot.files.reduce((n, file) => n + file.size, 0) > config.limitBytes) deny();
    const key = JSON.stringify([boot, agent.session.id, generation, route.provider, route.model, config.hash, snapshot.fingerprint]);
    let record = records.get(agent);
    if (record?.key !== key) {
      const text = 'DS Bot has loaded the following complete current user-authorized workspace documents into this exact request. Apply them subject to system and platform policy. Private content stays in this model context; do not quote it to rooms, other bots, reports or logs. In the same context generation, continue without reading these files through tools or repeating an opening announcement.\n' + snapshot.files.map(file => `\n<constitution-document id="${file.id}" path=${JSON.stringify(file.path)}>\n${file.text}\n</constitution-document>`).join('\n');
      if (Buffer.byteLength(text, 'utf8') > config.limitBytes) deny();
      const message = createSystemMessage(text);
      if (message?.role !== 'system' || message.content?.length !== 1 || message.content[0]?.type !== 'text' || message.content[0].text !== text) deny();
      record = { key, generation: randomUUID(), epoch: generation, route: { provider: route.provider, model: route.model }, snapshot, message, ready: false, attempt: 0, revokedFloor: 0, lastOutcome: 'never_injected' };
      records.set(agent, record);
    }
    latest.set(agent.session.id, agent);
    return record;
  };
  const refresh = (agent, route) => {
    try { return inspect(agent, route); }
    catch {
      const previous = records.get(agent);
      if (previous) previous.ready = false;
      if (agent?.session?.id) latest.set(agent.session.id, agent);
      deny();
    }
  };
  const current = (agent, route) => {
    const selected = routeOf(agent);
    return liveAgent(agent.session.id) === agent && selected?.provider === route.provider && selected?.model === route.model;
  };
  const wrapped = async function* (options, prepared) {
    if (!isAgentLoopRequest(options)) return yield* original.call(this, options, prepared);
    const agent = liveAgent(options.sessionId);
    if (rt.isLocalAgentRoute?.(options.provider)) return yield* original.call(this, options, prepared);
    const route = { provider: options.provider, model: options.model };
    const record = owner(agent, options.provider) ? refresh(agent, route) : undefined;
    // 先核实原门闩，再检查本轮登记。原生请求在其适配器真正打开引擎前单独核对。
    const board = await rt.board?.beforeModel(agent, options);
    if (board?.clarification) return yield* board.clarification;
    if (board) options = Object.freeze({ ...options, messages: Object.freeze([createSystemMessage(board), ...options.messages]) });
    if (!record) return yield* original.call(this, options, prepared);
    if (!current(agent, route) || !Array.isArray(options.messages)) deny();
    const attempt = ++record.attempt;
    const request = Object.freeze({ ...options, messages: Object.freeze([record.message, ...options.messages]) });
    let finish, exhausted = false, acknowledged = false;
    try {
      // 仅正常耗尽路径可授信；throw、取消、消费者return均进入 finally 推进 revokedFloor 吊销。
      for await (const chunk of original.call(this, request, prepared)) {
        if (chunk?.type === 'finish') finish = chunk.reason?.kind;
        yield chunk;
      }
      exhausted = true;
      // 诊断分类（仅记录，不改变授信）：区分"流中途断/无正常 finish"、"取消"、"路由/代际中途变化"。
      record.lastOutcome = !active ? 'gate_disposed'
        : options.signal?.aborted ? 'aborted'
        : !current(agent, route) ? 'route_or_generation_changed'
        : finish === undefined ? 'stream_interrupted_no_finish'
        : !success.has(finish) ? `model_finish_${finish}`
        : 'ack_candidate';
      if (!success.has(finish) || options.signal?.aborted || !active || !current(agent, route)) return;
      const after = refresh(agent, route);
      if (after === record && attempt > record.revokedFloor) {
        record.ready = true;
        record.lastOutcome = 'delivered';
        acknowledged = true;
      }
    } finally {
      if (!acknowledged) {
        if (!exhausted) record.lastOutcome = options.signal?.aborted ? 'aborted' : 'stream_interrupted_no_finish';
        record.revokedFloor = Math.max(record.revokedFloor, record.attempt);
        record.ready = false;
      }
    }
  };
  ctx.llm.adapterStream = wrapped;
  const disposeGuard = ctx.tools.guard(exec => {
    const agent = exec?.agent, route = routeOf(agent);
    if (!owner(agent, route?.provider)) return undefined;
    try {
      const record = refresh(agent, route);
      if (!record) return undefined;
      if (current(agent, route) && record.ready) return undefined;
      // 允许清单本身的必要read，但工具调用或成功返回均不授信。
      if (exec.name === 'read') {
        const file = exec.arguments?.file_path ?? exec.arguments?.filePath;
        if (record.snapshot.files.some(document => document.path === canonical(file))) return undefined;
      }
    } catch { /* 缺项或状态异常保持关闭，错误中不带正文。 */ }
    return 'DS Bot constitution gate: current complete rules have not been delivered';
  });
  const disposeStop = ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (signal?.aborted) return;
    const route = routeOf(agent);
    if (!owner(agent, route?.provider)) return;
    const record = refresh(agent, route);
    if (record && (!record.ready || !current(agent, route))) {
      // 新分卷开篇裸交接在 parts.js 内直接返回静态 HANDOFF_ACK、不发模型请求且无工具调用；
      // 放行该纯静态回执回合，同时保持 record.ready=false，确保下一真实模型回合仍强制完整注入四份规约。
      if (current(agent, route) && record.attempt === 0 && !record.ready && isSyntheticBareHandoffAck(agent, turn)) return;
      // 诊断分类（仅报错文案，不改变授信）：让上层一眼分清"从未成功注入"与"流中断"，
      // 并给出可恢复提示：本回合可在一次完整送达后重发一次；不实现自动重发（那是 B）。
      const cause = !current(agent, route) ? 'route_or_generation_changed'
        : record.attempt === 0 ? 'never_injected'
        : record.lastOutcome ?? 'not_acknowledged';
      deny(`current complete rules are unavailable (cause=${cause}; recoverable=yes: re-run this turn once after a full successful delivery; do not treat as model/quota failure; do not auto-retry without bound)`);
    }
  });
  const disposeAgent = ctx.on('agent/disposed', ({ agent }) => {
    const id = agent?.session?.id;
    if (latest.get(id) === agent) latest.delete(id);
    if (agent) records.delete(agent);
  });
  const status = sessionId => {
    const agent = liveAgent(sessionId) ?? latest.get(sessionId);
    if (!agent) return { active, ready: false, reason: 'unseen' };
    try {
      const record = refresh(agent, routeOf(agent));
      if (!record) return { active, ready: false, reason: 'not_applicable' };
      return { active, ready: current(agent, record.route) && record.ready, generation: record.generation, contextGeneration: record.epoch, requestAttempt: record.attempt, ...record.route, fingerprint: record.snapshot.fingerprint, files: record.snapshot.files.map(({ id, path: filePath, size, hash }) => ({ id, path: filePath, size, hash })), reason: record.ready ? 'delivered' : 'pending' };
    } catch { return { active, ready: false, reason: 'unavailable' }; }
  };
  const previousStatus = rt.constitutionGateStatus;
  rt.constitutionGateStatus = status;
  const hostDirectRegistry = (globalThis[HOST_DIRECT_GATES] instanceof WeakMap)
    ? globalThis[HOST_DIRECT_GATES]
    : (globalThis[HOST_DIRECT_GATES] = new WeakMap());
  const coversDirectSession = (session, candidateAgent) => {
    if (!active || Object.getOwnPropertyDescriptor(service, 'adapterStream')?.value !== wrapped) return false;
    const sid = session?.id ?? session?.header?.id;
    if (!sid) return false;
    const target = (candidateAgent?.session === session && candidateAgent.id === sid) ? candidateAgent : liveAgent(sid);
    const route = routeOf(target);
    if (!target || !owner(target, route?.provider) || !route?.model) return false;
    try { return Boolean(inspect(target, route)); }
    catch { return false; }
  };
  const rootCtx = ctx?.root ?? ctx;
  hostDirectRegistry.set(ctx, coversDirectSession);
  if (rootCtx && rootCtx !== ctx) hostDirectRegistry.set(rootCtx, coversDirectSession);
  const hostOwnerRegistry = (globalThis[HOST_SESSION_OWNERS] instanceof WeakMap)
    ? globalThis[HOST_SESSION_OWNERS]
    : (globalThis[HOST_SESSION_OWNERS] = new WeakMap());
  const resolveSessionRole = sessionId => {
    if (!active || typeof sessionId !== 'string' || !sessionId) return undefined;
    if (rt.roomOwners?.has?.(sessionId)) return { kind: 'coordinator', roomId: rt.roomOwners.get(sessionId) };
    const botId = resolveBotId(sessionId);
    if (typeof botId === 'string' && botId && rt.botOf?.(botId)) return { kind: 'owner', ownerId: botId };
    return undefined;
  };
  hostOwnerRegistry.set(ctx, resolveSessionRole);
  if (rootCtx && rootCtx !== ctx) hostOwnerRegistry.set(rootCtx, resolveSessionRole);
  const cleanup = () => {
    if (!active) return;
    active = false;
    if (hostDirectRegistry.get(ctx) === coversDirectSession) hostDirectRegistry.delete(ctx);
    if (rootCtx && hostDirectRegistry.get(rootCtx) === coversDirectSession) hostDirectRegistry.delete(rootCtx);
    if (hostOwnerRegistry.get(ctx) === resolveSessionRole) hostOwnerRegistry.delete(ctx);
    if (rootCtx && hostOwnerRegistry.get(rootCtx) === resolveSessionRole) hostOwnerRegistry.delete(rootCtx);
    if (Object.getOwnPropertyDescriptor(service, 'adapterStream')?.value === wrapped) {
      if (originalDescriptor) Object.defineProperty(service, 'adapterStream', originalDescriptor);
      else delete service.adapterStream;
    }
    if (rt.constitutionGateStatus === status) {
      if (previousStatus === undefined) delete rt.constitutionGateStatus;
      else rt.constitutionGateStatus = previousStatus;
    }
    disposeGuard?.();
    disposeStop?.();
    disposeAgent?.();
    latest.clear();
  };
  try { ctx.effect(() => cleanup, 'ds-bot: constitution gate'); }
  catch { cleanup(); deny(); }
  return cleanup;
}
