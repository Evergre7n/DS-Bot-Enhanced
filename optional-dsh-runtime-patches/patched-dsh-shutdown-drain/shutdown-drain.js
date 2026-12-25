// Local runtime patch (not part of upstream Fei-Craft/DS-Bot plugin; see MODIFICATIONS.md).
import { existsSync, watch } from 'node:fs';
import { join, dirname, basename } from 'node:path';

// Official runProfile receives LaunchEnvironmentSnapshot; Electron receives env.
const environmentValue = (environment, name) => typeof environment?.get === 'function' ? environment.get(name)?.value : environment?.[name];
export function shutdownBudgets(environment = process.env) {
  const supplied = Number(environmentValue(environment, 'DSH_NORMAL_DRAIN_MS'));
  const drainMs = Number.isFinite(supplied) && supplied >= 0 && supplied <= 20000 ? supplied : 8000;
  return { drainMs, disposeMs: 9000, totalMs: drainMs + 9000 };
}
function freezePaths(environment) {
  if (environmentValue(environment, 'DSH_EMERGENCY_FREEZE_FILE')) return [environmentValue(environment, 'DSH_EMERGENCY_FREEZE_FILE')];
  const roots = [environmentValue(environment, 'DS_BOT_HOME')];
  if (environmentValue(environment, 'DS_BOT_HOME') && basename(environmentValue(environment, 'DS_BOT_HOME')).toLowerCase() === 'data') roots.push(dirname(environmentValue(environment, 'DS_BOT_HOME')));
  if (environmentValue(environment, 'DS_BOT_SHELL_DATA')) roots.push(dirname(environmentValue(environment, 'DS_BOT_SHELL_DATA')));
  return [...new Set(roots.filter(Boolean).map(root => join(root, 'maintenance-hold.json')))];
}
export function emergencyFreeze(environment = process.env) {
  return environmentValue(environment, 'DSH_SHUTDOWN_MODE') === 'freeze' || freezePaths(environment).some(file => existsSync(file));
}

/** Normal shutdown only. Fatal disposal never calls this coordinator. */
export function createShutdownDrain({ environment = process.env, now = Date.now, report = value => process.stderr.write('[dsh:shutdown-drain] ' + JSON.stringify(value) + '\n') } = {}) {
  const hooks = new Set(), budget = shutdownBudgets(environment), monitors = [];
  let pending, state, timer, emergencyResolve;
  const invoke = (hook, name) => { try { return hook[name]?.(state); } catch (error) { state.errors.push(String(error?.code ?? error?.name ?? 'shutdown-hook')); } };
  const freeze = () => {
    if (state?.mode === 'freeze') return;
    if (!state) begin('freeze');
    state.mode = 'freeze'; state.reason = 'emergency-freeze';
    for (const hook of hooks) invoke(hook, 'cancel');
    emergencyResolve?.();
  };
  const begin = mode => {
    state = { mode, reason: mode === 'freeze' ? 'emergency-freeze' : 'draining', startedAt: now(), deadline: now() + (mode === 'freeze' ? 0 : budget.drainMs), errors: [],
      get closing() { return true; },
      canContinue() { if (emergencyFreeze(environment)) freeze(); if (state.mode === 'normal' && now() >= state.deadline) state.reason = 'deadline'; return state.mode === 'normal' && now() < state.deadline; },
      emergency() { if (emergencyFreeze(environment)) freeze(); return state.mode === 'freeze'; }
    };
    for (const hook of hooks) invoke(hook, 'begin');
  };
  // Notifications shorten cancellation latency. They are asynchronous; the
  // synchronous checks at each model/tool admission remain authoritative.
  for (const file of freezePaths(environment)) {
    try { const monitor = watch(dirname(file), { persistent: false }, (_event, name) => {
      if ((!name || String(name).toLowerCase() === basename(file).toLowerCase()) && emergencyFreeze(environment)) freeze();
    }); monitor.on('error', () => {}); monitors.push(monitor); } catch {}
  }
  if (emergencyFreeze(environment)) freeze();
  return {
    get state() { return state; },
    get closing() { return state !== undefined; },
    canStart() { if (emergencyFreeze(environment)) freeze(); return state === undefined; },
    freeze,
    register(hook) { hooks.add(hook); if (state) { invoke(hook, 'begin'); if (state.mode === 'freeze') invoke(hook, 'cancel'); } return () => hooks.delete(hook); },
    stop({ mode } = {}) {
      if (mode === 'freeze' || emergencyFreeze(environment)) freeze();
      if (pending) return pending;
      if (!state) begin('normal');
      pending = (async () => {
        const emergency = new Promise(resolve => { emergencyResolve = resolve; });
        timer = setInterval(() => { if (emergencyFreeze(environment)) freeze(); }, 20);
        try {
          if (state.mode === 'normal') {
            let deadlineTimer;
            const deadline = new Promise(resolve => { deadlineTimer = setTimeout(() => { state.reason = 'deadline'; resolve(); }, Math.max(0, state.deadline - now())); });
            try { await Promise.race([Promise.allSettled([...hooks].map(hook => invoke(hook, 'drain'))).then(results => { for (const result of results) if (result.status === 'rejected') state.errors.push(String(result.reason?.code ?? result.reason?.name ?? 'drain-failed')); }), deadline, emergency]); }
            finally { clearTimeout(deadlineTimer); }
          }
          if (state.mode === 'normal' && state.reason !== 'deadline') state.reason = state.errors.length ? 'persistence-or-drain-error' : 'settled';
          // Close the budget before factory disposal; no new model/tool can start afterwards.
          state.deadline = Math.min(state.deadline, now());
          for (const hook of hooks) invoke(hook, 'cancel');
          // Wait up to a bounded grace for cancelled turns to persist interruptedBlocks() and flush journals before dispose().
          const settleMs = state.mode === 'freeze' ? 1200 : Math.min(3500, Math.max(1500, Math.floor(budget.disposeMs * 0.4)));
          let settleTimer;
          const settleDeadline = new Promise(resolve => { settleTimer = setTimeout(resolve, settleMs); });
          try {
            await Promise.race([
              Promise.allSettled([...hooks].map(hook => invoke(hook, 'settle'))).then(results => {
                for (const result of results) if (result.status === 'rejected') state.errors.push(String(result.reason?.code ?? result.reason?.name ?? 'settle-failed'));
              }),
              settleDeadline,
            ]);
          } finally { clearTimeout(settleTimer); }
        } finally { clearInterval(timer); for (const monitor of monitors) monitor.close(); report({ mode: state.mode, reason: state.reason, elapsedMs: now() - state.startedAt, errors: state.errors }); }
      })();
      return pending;
    }
  };
}
