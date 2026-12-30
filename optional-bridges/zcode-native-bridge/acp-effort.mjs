// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// DS Bot 桥：把原生 Harness（MiniMax Code、ZCode）用作自定义 ACP 代理：
// ① 每个 ACP 会话独立一个子进程（一个 Bot 卡死不会连累另一个，新建 Bot 也自动分开）；
// ② 补上「思考强度」（DS Bot 只下发 model，不下发 thought_level）；
// ③ v11 持续生产收敛：默认 MAX_SPARES = 0 消除空闲双栈预热，Windows 退出/回收走 taskkill /T /F 整树清理。
// 其余字节原样透传，不改协议、不改模型、不改权限。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

// Gracefully exit on broken stdout pipe when Host restarts instead of crashing with unhandled EPIPE.
process.stdout?.on?.('error', (err) => {
  if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') process.exit(0);
});
import { appendFileSync, existsSync } from 'node:fs';

const HARNESS = process.argv[2];
if (!HARNESS) throw new Error('acp-effort.mjs needs a harness id');
// MiniMax Code 0.9.2 模型标识统一改用 "minimax/<Model>[#variant]"，对旧版 "m:minimax:<Model>:v:[thinking]" 做兼容映射。
function normalizeMiniMaxModelId(value) {
  if (typeof value !== 'string') return value;
  const match = /^m:minimax:([^:]+):v:(.*)$/i.exec(value.trim());
  if (!match) return value;
  const model = match[1].trim();
  const variant = match[2].trim().toLowerCase();
  if (model === 'MiniMax-M3') {
    return variant === 'thinking' ? 'minimax/MiniMax-M3#thinking' : 'minimax/MiniMax-M3#none-thinking';
  }
  return `minimax/${model}`;
}
const EFFORT = process.env.ACP_EFFORT || 'max';
// v18.13：DS Bot 宿主已在 acp.js 原生按 UI 选定档位下发 ZCode 与 MiniMax 的 thought_level，
// 桥接层默认让渡控制权，不再强行覆写为硬编码 max（仅显式 ACP_EFFORT_FORCE=1 或 *_HOST_EFFORT=0 时回退注入）。
const hostAppliesEffort = process.env.ACP_EFFORT_FORCE !== '1' && (
  (HARNESS === 'zcode' && process.env.DSBOT_ZCODE_HOST_EFFORT !== '0')
  || (HARNESS === 'minimaxCode' && process.env.DSBOT_MINIMAX_HOST_EFFORT !== '0')
);
const hostSetEffort = new Set();
const LAUNCHER = process.env.DSBOT_HARNESS_LAUNCHER || (process.env.DSBOT_BRIDGES_DIR ? `${process.env.DSBOT_BRIDGES_DIR}/harness-launch.mjs` : './harness-launch.mjs');
// 会话刚建立时模型还没选，此时下发的强度会被拒：等一小会儿看客户端是否选模型。
const MODEL_WAIT_MS = 1500;
const DEBUG = process.env.ACP_EFFORT_DEBUG ? (...parts) => process.stderr.write(`${parts.join(' ')}\n`) : () => {};

// 临时抓包：存在 _probe/trace.on 时把双向原始报文追加到日志。
const TRACE_ON = process.env.DSBOT_ACP_TRACE_FLAG || '';
const TRACE_FILE = process.env.DSBOT_ACP_TRACE_FILE || './acp-trace.log';
const trace = (dir, line) => {
  if (!TRACE_ON || !existsSync(TRACE_ON)) return;
  try { appendFileSync(TRACE_FILE, `${Date.now()} ${dir} ${line}\n`); } catch {}
};

// 宿主把上游错误归一化成 LlmError 时要一个「非空字符串 code」，而 ACP 子进程只给数字 -32603
// 加一句 message，宿主读不到字符串 code 就把整轮报成 “LlmError code must be a non-empty string”，
// 真因全被掩掉（超时、内容审核、会话忙看起来一模一样）。这里按 message 归类补 data.code（稳定串）
// 与 data.detail，数字 code 原样保留给协议侧，客户端仍能按 JSON-RPC 判。
const ERROR_CODES = [
  [/content review blocked/i, 'ACP_CONTENT_REVIEW_BLOCKED'],
  [/(?:already has an active turn|A prompt is already (?:running|active) for this session|zcode send failed:\s*backend (?:still busy|auto-compaction in progress|swallowed send)|backend (?:still busy|auto-compaction in progress|swallowed send))/i, 'ACP_SESSION_BUSY'],
  [/timed? ?out|timeout/i, 'ACP_UPSTREAM_TIMEOUT'],
  [/(?:UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|body_read_timeout|headers_timeout|model_request_failed|ECONNRESET|socket hang up|no healthy upstream|\b50[0234]\b|Service Unavailable|Bad Gateway|Gateway Timeout|\[code=upstream_error\]|"type"\s*:\s*"upstream_error"|请求参数未通过上游校验，请检查参数格式与取值：\s*(?:degraded|timeout[_\s-]*isolated|timeoutcool))/i, 'ACP_UPSTREAM_TRANSPORT'],
  [/failed to start|spawn|ENOENT/i, 'ACP_LAUNCH_FAILED'],
];
const normalizeError = (message) => {
  const error = message?.error;
  if (error === undefined || error === null || typeof error !== 'object') return;
  const text = String(error.message ?? '');
  const matchText = [
    text,
    error.data?.details,
    error.data?.detail,
    error.data?.message,
    typeof error.data === 'string' ? error.data : '',
  ].filter(v => typeof v === 'string' && v.trim() !== '').join('\n');
  const code = typeof error.data?.code === 'string' && error.data.code !== ''
    ? error.data.code
    : ERROR_CODES.find(([pattern]) => pattern.test(matchText))?.[1] ?? 'ACP_UPSTREAM_ERROR';
  if (error.data?.detail === undefined || error.data?.code !== code) {
    error.data = { ...(error.data ?? {}), code, detail: error.data?.details ?? text };
  }
  if (typeof error.code === 'number' && error.data.rpc_code === undefined) error.data.rpc_code = error.code;
  error.code = code;
};

function killChildTree(child, signal) {
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => { try { child.kill(signal); } catch {} });
      killer.unref?.();
      return;
    } catch {}
  }
  try { child.kill(signal); } catch {}
}

const children = new Set();     // 全部存活子进程
const bySession = new Map();    // sessionId -> 独占该会话的子进程
const rewrite = new Map();      // 旧 sessionId -> 新 sessionId（恢复失败后改写）
const stashed = new Map();      // sessionId -> 会话还没登记时先收着的报文
const opening = new Map();      // 正在创建会话的请求 id -> 子进程
const lazyFor = new Map();      // sessionId -> 替它开新会话的看门狗 timer
const childRequests = new Map(); // 代理 id -> 原 child、原 id
const requestNamespace = `acp-child-${randomUUID()}-`;
let childRequestSerial = 0;
let primary;                    // 无会话归属的报文走它（initialize 等）

const effortOf = new Map();     // sessionId -> 该会话思考强度项的 configId
const modelSet = new Map();     // 设置模型的请求 id -> sessionId
const injected = new Map();     // 本代理注入的请求 id -> 子进程
const waiting = new Set();      // 等客户端的模型选择，超时就自行注入
const pendingInitIds = new Set(); // 正在等待 primary 回复的 initialize 请求 id
let initParams;                 // 客户端 initialize 参数，用于给新子进程预热
let serial = 0;

// v11：默认 MAX_SPARES = 0，消除每个 cwd wrapper 常驻多养一套空闲进程栈的内存放大；主进程空闲时直接复用 primary。
const configuredSpares = Number(process.env.DSBOT_ACP_MAX_SPARES);
const MAX_SPARES = Number.isFinite(configuredSpares) && configuredSpares >= 0 ? Math.floor(configuredSpares) : 0;
// v18.45.31：默认空闲兜底改为 8 分钟（晚于宿主 6 分钟 HEAVY_ACP_IDLE_CLOSE_MS + 30s 复查），避免桥接先于宿主退出造成竞态。
const configuredBridgeIdleMs = Number(process.env.DSBOT_ACP_BRIDGE_IDLE_MS);
const BRIDGE_IDLE_EXIT_MS = Number.isFinite(configuredBridgeIdleMs) && configuredBridgeIdleMs >= 0
  ? Math.floor(configuredBridgeIdleMs)
  : 8 * 60_000;
const spares = [];
const spareReady = new Set();
let replenishTimer;
let closing = false;
const activePrompts = new Map(); // prompt rpc id -> child
let bridgeIdleTimer;
function touchBridgeActivity() {
  if (closing || BRIDGE_IDLE_EXIT_MS <= 0) return;
  clearTimeout(bridgeIdleTimer);
  bridgeIdleTimer = setTimeout(() => {
    if (closing) return;
    if (activePrompts.size > 0 || opening.size > 0 || childRequests.size > 0 || pendingInitIds.size > 0) {
      touchBridgeActivity();
      return;
    }
    closeChildren();
    setTimeout(() => process.exit(0), 500).unref?.();
  }, BRIDGE_IDLE_EXIT_MS);
  bridgeIdleTimer.unref?.();
}
touchBridgeActivity();
function replenish() {
  if (closing || spares.length >= MAX_SPARES || !initParams) return;
  clearTimeout(replenishTimer);
  replenishTimer = setTimeout(() => {
    if (closing || spares.length >= MAX_SPARES) return;
    spares.push(startChild());
  }, 400);
  replenishTimer.unref?.();
}
function takeChild() {
  for (let i = spares.length - 1; i >= 0; i -= 1) if (spares[i].exitCode !== null) { spareReady.delete(spares[i]); spares.splice(i, 1); }
  const ready = spares.findIndex(candidate => spareReady.has(candidate));
  if (ready >= 0) {
    const [spare] = spares.splice(ready, 1);
    spareReady.delete(spare);
    replenish();
    return spare;
  }
  const idlePrimary = primary !== undefined && ![...bySession.values()].includes(primary) &&
    ![...opening.values()].some(pending => pending.child === primary);
  const child = idlePrimary ? primary : startChild();
  replenish();
  return child;
}

const injectEffort = (sessionId, child) => {
  if (hostAppliesEffort || typeof sessionId !== 'string' || sessionId === '' || hostSetEffort.has(sessionId)) return;
  const configId = effortOf.get(sessionId);
  if (configId === undefined) return;
  if (!child?.stdin.writable) return;
  const id = `acp-effort-${++serial}`;
  injected.set(id, child);
  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'session/set_config_option',
    params: { sessionId, configId, value: EFFORT },
  })}\n`);
};

const holdForModel = (sessionId, child) => {
  waiting.add(sessionId);
  const timer = setTimeout(() => {
    if (waiting.delete(sessionId)) injectEffort(sessionId, child);
  }, MODEL_WAIT_MS);
  timer.unref?.();
};

function replyError(id, error) {
  if (id !== undefined && id !== null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\n');
}
function rejectHeld(sessionId, error) {
  for (const line of stashed.get(sessionId) ?? []) replyError(JSON.parse(line).id, error);
  stashed.delete(sessionId);
}
const unknownSession = { code: -32602, message: 'Load the existing native session before using its id.' };

function abandonOpening(child) {
  if (child === primary && pendingInitIds.size > 0) {
    const initErr = { code: 'ACP_LAUNCH_FAILED', message: 'Native ACP exited during initialization.',
      data: { code: 'ACP_LAUNCH_FAILED', rpc_code: -32603 } };
    for (const id of [...pendingInitIds]) {
      pendingInitIds.delete(id);
      replyError(id, initErr);
    }
  }
  for (const [id, pending] of opening) {
    if (pending.child !== child) continue;
    opening.delete(id);
    const error = { code: 'ACP_LAUNCH_FAILED', message: 'Native ACP exited before confirming the session.',
      data: { code: 'ACP_LAUNCH_FAILED', rpc_code: -32603 } };
    if (!pending.fallback) replyError(id, error);
    if (pending.sessionId) {
      const timer = lazyFor.get(pending.sessionId);
      if (timer !== undefined) { clearTimeout(timer); lazyFor.delete(pending.sessionId); }
      rejectHeld(pending.sessionId, error);
    }
  }
}

function releaseChildIfIdle(child) {
  if (!child || child === primary || spares.includes(child)) return;
  const stillUsed = [...bySession.values()].includes(child) ||
    [...opening.values()].some(pending => pending.child === child);
  if (stillUsed) return;
  const closeGrace = setTimeout(() => {
    if ([...bySession.values()].includes(child) || [...opening.values()].some(pending => pending.child === child)) return;
    try { child.stdin.end(); } catch {}
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) killChildTree(child);
    }, 1500);
    killTimer.unref?.();
  }, 300);
  closeGrace.unref?.();
}

// 启动器可先于原生进程留下的输出管道退出。等最后一行解析后，再拒绝尚无响应的请求。
// 继承管道的其他进程可能长期不退出。启动器退出且连续五秒没有输出才结束收尾。
function afterOutput(child, reader, finish) {
  let drained = false;
  reader.once('close', () => { drained = true; });
  child.once('exit', (code) => {
    if (drained) return finish(code);
    const expiry = setTimeout(() => {
      reader.close();
      child.stdout.destroy();
    }, 5000);
    expiry.unref?.();
    const activity = () => expiry.refresh();
    child.stdout.on('data', activity);
    reader.once('close', () => {
      clearTimeout(expiry);
      child.stdout.off('data', activity);
      finish(code);
    });
  });
}

const startChild = (prime = true) => {
  const child = spawn(process.execPath, [LAUNCHER, HARNESS], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.add(child);
  child.stdin.on('error', () => {});
  child.stderr.pipe(process.stderr);
  child.on('error', () => { abandonOpening(child); children.delete(child); if (primary === child) primary = undefined; process.stderr.write(`${HARNESS} ACP failed to start.\n`); });
  const reader = createInterface({ input: child.stdout });
  afterOutput(child, reader, (code) => {
    children.delete(child);
    abandonOpening(child);
    const exitErr = {
      code: 'ACP_UPSTREAM_TRANSPORT',
      message: `${HARNESS} native ACP child exited (${code ?? 1}).`,
      data: { code: 'ACP_UPSTREAM_TRANSPORT', rpc_code: -32603 },
    };
    for (const [id, ownerChild] of [...activePrompts.entries()]) {
      if (ownerChild !== child) continue;
      activePrompts.delete(id);
      replyError(id, exitErr);
    }
    for (const [id, pending] of childRequests) if (pending.child === child) childRequests.delete(id);
    let droppedOwnedSessions = 0;
    for (const [sessionId, owner] of [...bySession.entries()]) {
      if (owner === child) {
        bySession.delete(sessionId);
        droppedOwnedSessions += 1;
      }
    }
    if (primary === child) primary = undefined;
    process.stderr.write(`${HARNESS} ACP child exited (${code ?? 1}).\n`);
    // v18.45.31：隔离桥接持有的原生子进程退出后若已无任何活跃会话/在途请求，立即退出桥接进程让宿主感知断连并在下一轮走 session/load，
    // 根治子进程退出后桥接空壳滞留 5 分钟反复返回 JSON-RPC -32602 (Load the existing native session before using its id.)。
    if (!closing && (HARNESS === 'zcode' || HARNESS === 'minimaxCode') && droppedOwnedSessions > 0
        && bySession.size === 0 && opening.size === 0 && activePrompts.size === 0 && childRequests.size === 0) {
      closeChildren();
      setTimeout(() => process.exit(code ?? 0), 30).unref?.();
      return;
    }
    touchBridgeActivity();
  });

  reader.on('line', (line) => {
    if (activePrompts.size > 0 || opening.size > 0 || childRequests.size > 0) touchBridgeActivity();
    trace('>', line);
    let message;
    try { message = JSON.parse(line); } catch {
      process.stdout.write(`${line}\n`);
      return;
    }
    if (typeof message?.method === 'string' &&
        (typeof message.id === 'string' || (typeof message.id === 'number' && Number.isFinite(message.id)))) {
      const id = `${requestNamespace}${++childRequestSerial}`;
      childRequests.set(id, { child, originalId: message.id });
      DEBUG('CHILD_REQUEST', child.pid, String(message.id), id, message.method);
      process.stdout.write(`${JSON.stringify({ ...message, id })}\n`);
      return;
    }
    normalizeError(message);
    if (message?.error !== undefined) trace('!', JSON.stringify(message));
    if (message?.id === 'init' && message.result !== undefined) {
      if (spares.includes(child)) spareReady.add(child);
      replenish();
    }
    if (injected.has(message?.id)) {
      DEBUG('EFFORT', JSON.stringify(message).slice(0, 300));
      injected.delete(message.id);
      return;
    }
    if (child === primary && message?.id !== undefined && pendingInitIds.has(message.id)) {
      pendingInitIds.delete(message.id);
    }
    if (opening.has(message.id)) {
      const pending = opening.get(message.id);
      if (HARNESS === 'minimaxCode' && pending.method === 'session/load') {
        const different = message.result?.sessionId !== undefined && message.result.sessionId !== pending.sessionId;
        const error = message.error ?? (different ? { code: -32603, message: 'MiniMax returned a different native session id.' } : undefined);
        if (error) {
          opening.delete(message.id);
          replyError(message.id, error);
          rejectHeld(pending.sessionId, error);
          return;
        }
      }
      if (message.error !== undefined) {
        opening.delete(message.id);
        if (pending.sessionId && ![...opening.values()].some(other => other.sessionId === pending.sessionId)) {
          rejectHeld(pending.sessionId, message.error);
        }
      }
      if (message.result !== undefined) {
        const sessionId = message.result?.sessionId ??
          (pending.method === 'session/load' ? pending.sessionId : undefined);
        opening.delete(message.id);
        if (pending.fallback && pending.sessionId && typeof sessionId === 'string' && sessionId) {
          rewrite.set(pending.sessionId, sessionId);
        }
        if (typeof sessionId === 'string' && sessionId) {
          bySession.set(sessionId, child);
          if (pending.sessionId) bySession.set(pending.sessionId, child);
          for (const key of [sessionId, pending.sessionId]) {
            const timer = lazyFor.get(key);
            if (timer !== undefined) { clearTimeout(timer); lazyFor.delete(key); }
            for (const line of stashed.get(key) ?? []) {
              let item = line;
              try {
                const held = JSON.parse(line);
                const heldId = held?.params?.sessionId;
                if (typeof heldId === 'string' && rewrite.has(heldId)) {
                  held.params.sessionId = rewrite.get(heldId);
                  item = JSON.stringify(held);
                }
                if (held?.method === 'session/prompt' && held.id !== undefined && held.id !== null) {
                  activePrompts.set(held.id, child);
                }
              } catch {}
              child.stdin.write(`${item}\n`);
            }
            stashed.delete(key);
          }
        }
        rememberEffortOption(sessionId, message.result?.configOptions);
        process.stdout.write(`${JSON.stringify(pending.fallback ? { ...message, id: pending.originalId ?? message.id } : message)}\n`);
        holdForModel(sessionId, child);
        return;
      }
    }
    if (message?.id !== undefined && (message?.result !== undefined || message?.error !== undefined)) {
      activePrompts.delete(message.id);
    }
    process.stdout.write(`${JSON.stringify(message)}\n`);
    if (message?.error !== undefined) { modelSet.delete(message.id); return; }
    if (message?.result === undefined) return;
    rememberEffortOption(message.result?.sessionId, message.result?.configOptions);
    if (modelSet.has(message.id)) {
      const sessionId = modelSet.get(message.id);
      modelSet.delete(message.id);
      if (sessionId !== undefined) waiting.delete(sessionId);
      injectEffort(sessionId, bySession.get(sessionId) ?? child);
    }
  });

  if (prime && initParams) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: initParams })}\n`);
  return child;
};

const rememberEffortOption = (sessionId, configOptions) => {
  const option = (configOptions ?? []).find(entry =>
    entry?.category === 'thought_level' || entry?.id === 'thinkingEffort' || entry?.id === 'thought');
  if (sessionId === undefined || option?.id === undefined) return;
  effortOf.set(sessionId, option.id);
};

createInterface({ input: process.stdin }).on('line', (line) => {
  touchBridgeActivity();
  trace('<', line);
  let message;
  try { message = JSON.parse(line); } catch {
    (primary ??= startChild()).stdin.write(`${line}\n`);
    return;
  }
  if (message?.method === undefined && message?.id !== undefined &&
      (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
    const pending = childRequests.get(message.id);
    if (!pending) { DEBUG('UNKNOWN_CHILD_RESPONSE', String(message.id)); return; }
    childRequests.delete(message.id);
    if (children.has(pending.child) && pending.child.stdin.writable && !pending.child.stdin.destroyed) {
      DEBUG('CHILD_RESPONSE', pending.child.pid, String(pending.originalId), String(message.id));
      pending.child.stdin.write(`${JSON.stringify({ ...message, id: pending.originalId })}\n`);
    }
    return;
  }
  const method = message?.method;
  let sessionId = message?.params?.sessionId;
  if (typeof sessionId === 'string' && rewrite.has(sessionId)) {
    sessionId = rewrite.get(sessionId);
    message.params.sessionId = sessionId;
  }
  if (HARNESS === 'minimaxCode' && message?.params) {
    if (method === 'session/set_config_option' && message.params.configId === 'model' && typeof message.params.value === 'string') {
      message.params.value = normalizeMiniMaxModelId(message.params.value);
    } else if (method === 'session/set_model' && typeof message.params.modelId === 'string') {
      message.params.modelId = normalizeMiniMaxModelId(message.params.modelId);
    }
  }
  const payload = JSON.stringify(message);

  if (method === 'initialize') {
    initParams = message.params;
    if (message.id !== undefined && message.id !== null) pendingInitIds.add(message.id);
    (primary ??= startChild(false)).stdin.write(`${payload}\n`);
    return;
  }
  if (method === 'session/load') {
    const child = takeChild();
    opening.set(message.id, { child, id: message.id, method, params: message.params, sessionId });
    child.stdin.write(`${payload}\n`);
    return;
  }
  if (method === 'session/new') {
    const child = takeChild();
    opening.set(message.id, { child, id: message.id, method, params: message.params, sessionId: message.params?.sessionId });
    child.stdin.write(`${payload}\n`);
    return;
  }
  if (method === 'session/close' && (bySession.has(sessionId) || [...opening.values()].some(op => op.sessionId === sessionId))) {
    const child = bySession.get(sessionId);
    bySession.delete(sessionId);
    for (const [openId, op] of [...opening.entries()]) {
      if (op.sessionId === sessionId) {
        opening.delete(openId);
        if (op.child && op.child !== child) killChildTree(op.child);
      }
    }
    effortOf.delete(sessionId);
    hostSetEffort.delete(sessionId);
    waiting.delete(sessionId);
    const timer = lazyFor.get(sessionId);
    if (timer !== undefined) { clearTimeout(timer); lazyFor.delete(sessionId); }
    stashed.delete(sessionId);
    for (const [oldId, newId] of rewrite) {
      if (oldId === sessionId || newId === sessionId) {
        rewrite.delete(oldId);
        bySession.delete(oldId);
      }
    }
    if (child) {
      if (child.stdin.writable && !child.stdin.destroyed) child.stdin.write(`${payload}\n`);
      releaseChildIfIdle(child);
    } else if (message.id !== undefined && message.id !== null) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`);
    }
    return;
  }
  if (method === 'session/cancel') {
    const owner = bySession.get(sessionId) ?? [...opening.values()].find(pending => pending.sessionId === sessionId)?.child;
    if (owner?.stdin.writable && !owner.stdin.destroyed) owner.stdin.write(`${payload}\n`);
    else if (message.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id,
      error: { code: 'ACP_SESSION_NOT_FOUND', message: 'No native session owns this cancellation.' } })}\n`);
    return;
  }
  if (method === 'session/set_config_option' && message.params?.configId === 'model') {
    waiting.delete(sessionId);
    modelSet.set(message.id, sessionId);
  }
  if (method === 'session/set_config_option' && typeof sessionId === 'string' && sessionId && (
    message.params?.configId === 'thought_level' || message.params?.configId === 'thinkingEffort'
    || message.params?.configId === 'thought' || message.params?.configId === effortOf.get(sessionId)
  )) {
    waiting.delete(sessionId);
    hostSetEffort.add(sessionId);
  }
  if (typeof sessionId === 'string' && sessionId && !bySession.has(sessionId)) {
    if (HARNESS === 'minimaxCode' || HARNESS === 'zcode') {
      const loading = [...opening.values()].some(op => op.method === 'session/load' && op.sessionId === sessionId);
      if (loading) stashed.set(sessionId, [...(stashed.get(sessionId) ?? []), payload]);
      else replyError(message.id, unknownSession);
      return;
    }
    stashed.set(sessionId, [...(stashed.get(sessionId) ?? []), payload]);
    if (!lazyFor.has(sessionId)) {
      const child = takeChild();
      const lazyId = `lazy-${++serial}`;
      opening.set(lazyId, { child, id: lazyId, method: 'session/new', sessionId, fallback: true });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: lazyId, method: 'session/new',
        params: { cwd: process.env.DSBOT_DEFAULT_WORKDIR || process.env.DS_BOT_WORKSPACE || process.cwd(), mcpServers: [] } })}\n`);
      const timer = setTimeout(() => {
        lazyFor.delete(sessionId);
        if (bySession.has(sessionId)) return;
        const queued = stashed.get(sessionId);
        if (!queued) return;
        stashed.delete(sessionId);
        const target = primary ?? (primary = startChild());
        for (const item of queued) {
          try {
            const held = JSON.parse(item);
            if (held?.method === 'session/prompt' && held.id !== undefined && held.id !== null) {
              activePrompts.set(held.id, target);
            }
          } catch {}
          target.stdin.write(`${item}\n`);
        }
      }, 20000);
      timer.unref?.();
      lazyFor.set(sessionId, timer);
    }
    return;
  }
  const target = (sessionId !== undefined && bySession.get(sessionId)) || primary || (primary = startChild());
  if (method === 'session/prompt' && message?.id !== undefined && message?.id !== null) {
    activePrompts.set(message.id, target);
  }
  target.stdin.write(`${payload}\n`);
});

function closeChildren(signal) {
  if (closing) return;
  closing = true;
  clearTimeout(bridgeIdleTimer);
  activePrompts.clear();
  childRequests.clear();
  opening.clear();
  clearTimeout(replenishTimer);
  for (const timer of lazyFor.values()) clearTimeout(timer);
  for (const child of [...children]) {
    if (signal) {
      killChildTree(child, signal);
    } else {
      try { child.stdin.end(); } catch {}
      const timer = setTimeout(() => {
        if (child.exitCode === null) killChildTree(child);
      }, 1500);
      timer.unref?.();
    }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => closeChildren(signal));
process.stdin.on('end', () => closeChildren());
