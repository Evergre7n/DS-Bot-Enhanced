// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { mkdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

// 独立配置只含启动参数；凭据继续由各原生 Harness 的密钥管理提供。
const id = process.argv[2];
const allowed = new Set(['dsh', 'zcode', 'minimaxCode', 'codex', 'cursor']);
if (!allowed.has(id)) throw new Error('Unsupported harness');
const config = JSON.parse(readFileSync(process.env.DSBOT_HARNESSES_CONFIG || './harnesses.json', 'utf8'));
const entry = config.version === 1 && config.instances?.[id];
if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args) ||
    entry.args.some(value => typeof value !== 'string') ||
    !entry.environment || typeof entry.environment !== 'object') {
  throw new Error('DS Bot harness configuration is invalid');
}
if (/\.openmausbot/i.test(JSON.stringify(entry))) throw new Error('Retired runtime dependency rejected');
// 凭据最小化：provider-accounts.py 注入的外部账号引用默认不传给任何子进程，
// 启动器自身也不再保留这些值。某个实例确需某一把时，在 harnesses.json 的
// 该实例写 accountEnv: ["变量名"]——只给名字，值仍从继承环境取，不落任何配置文件。
const ACCOUNT_ENV = [
  'DSBOT_OCG_API_KEY', 'DSBOT_ODC_API_KEY',
  'DSBOT_MINIMAX_A_API_KEY', 'DSBOT_MINIMAX_B_API_KEY', 'DSBOT_OPENAI_API_KEY',
];
if (entry.accountEnv !== undefined &&
  (!Array.isArray(entry.accountEnv) || entry.accountEnv.some(value => typeof value !== 'string'))) {
  throw new Error('DS Bot harness configuration is invalid');
}
for (const key of Object.keys(entry.environment)) {
  if (ACCOUNT_ENV.includes(key)) throw new Error('Account credentials must not be stored in the harness configuration');
}
const keepAccountEnv = new Set(entry.accountEnv ?? []);
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('OMB_') || key.startsWith('HARNESS_')) { delete env[key]; continue; }
  if (ACCOUNT_ENV.includes(key) && !keepAccountEnv.has(key)) { delete env[key]; delete process.env[key]; }
}
Object.assign(env, entry.environment);
// v18.45.7：预创建位于数据盘的持久化临时目录并通过 DSBOT_MANAGED_HARNESS_TMP 传给内层运行时，
// 同时保持外层门闩进程 os.tmpdir() 与宿主一致（确保 catalog dsb-probe-* 作用域核验 100% 兼容）。
const managedTmp = env.DSBOT_MANAGED_HARNESS_TMP || (process.env.DSBOT_HOME ? `${process.env.DSBOT_HOME}/runtime/tmp/${id}` : '');
try {
  if (env.TEMP) mkdirSync(env.TEMP, { recursive: true });
  if (managedTmp) { mkdirSync(managedTmp, { recursive: true });
  env.DSBOT_MANAGED_HARNESS_TMP = managedTmp; }
} catch {}
const child = spawn(entry.command, [...entry.args, ...process.argv.slice(3)], {
  env, stdio: 'inherit', windowsHide: true,
});
child.on('error', () => { console.error('Native harness failed to start: ' + id); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
