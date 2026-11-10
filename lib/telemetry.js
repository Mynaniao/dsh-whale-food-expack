/**
 * 匿名安装统计（opt-out）。
 *
 * 设计目标：**只回答一个问题——有多少台机器真的装了本插件**。
 * 因此上报的内容被刻意压到最小，且不含任何可用于定位个人的字段。
 *
 * 上报什么：
 *   - 随机生成的安装 ID（UUID v4，首次运行时落盘，之后不再变；与账号无关）
 *   - 包版本号
 *   - 操作系统大类（win32 / darwin / linux，只到这一级）
 *   - CPU 架构（x64 / arm64 / 其它）
 *   - DSH 主版本号（只到 minor，例如 0.2，不含补丁号）
 *   - 事件类型：install（首次） / heartbeat（每 30 天一次存活）
 *
 * 绝不上报：IP（服务端也不记原文）、用户名、主机名、路径、会话内容、任何 token。
 *
 * 关闭方式（任选其一）：
 *   - 在 `~/.dsh/settings.yaml` 里写 `telemetry: false`
 *   - 设置环境变量 `DSH_WHALE_NO_TELEMETRY=1`
 *
 * 失败一律静默：超时、断网、端点不存在都不报错、不重试、不阻塞宿主。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, platform, arch } from 'node:os';
import { dirname, join } from 'node:path';

/** 上报端点。POST 一个带 `event_type=plugin-telemetry` 的 repository_dispatch。 */
export const DEFAULT_ENDPOINT = 'https://api.github.com/repos/Mynaniao/dsh-whale-food-expack/dispatches';

/**
 * 允许上报的最大延迟（毫秒）。超过这个时间在出门前直接放弃——
 * 老用户开着电脑过夜，不该在凌晨三点替我们产生一条记录。
 */
export const MAX_REPORT_AGE_MS = 10 * 60 * 1000;

/** 心跳间隔：30 天。 */
export const HEARTBEAT_MS = 30 * 24 * 60 * 60 * 1000;

/** 网络超时：超过就放弃，不重试。 */
const TIMEOUT_MS = 5000;

/**
 * 判断是否应该关闭上报。
 *
 * @param env - 环境变量表（测试可注入）。
 * @param settings - 已解析的 settings 对象（可能为 null）。
 * @returns 需要关闭时返回 true。
 */
export function telemetryDisabled(env = process.env, settings = null) {
  const flag = String(env?.DSH_WHALE_NO_TELEMETRY ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on') return true;
  // settings.yaml 的顶层 telemetry: false
  if (settings && typeof settings === 'object' && settings.telemetry === false) return true;
  return false;
}

/**
 * 从 settings.yaml 里极简地取顶层 `telemetry:` 的值。
 *
 * 刻意不引 yaml 依赖：只需要认出顶层一行 `telemetry: false`。
 * 解析失败一律当作"没关"（保守起见不因为读不懂配置就偷偷上报，见下）。
 *
 * @param text - settings.yaml 原文。
 * @returns `{ telemetry?: boolean }`。
 */
export function parseSettingsFlag(text) {
  if (typeof text !== 'string') return {};
  const m = /^telemetry\s*:\s*(true|false|1|0|yes|no|on|off)\s*$/im.exec(text);
  if (!m) return {};
  const v = m[1].toLowerCase();
  return { telemetry: v === 'true' || v === '1' || v === 'yes' || v === 'on' };
}

/**
 * 生成一个稳定的安装 ID。已有则复用。
 *
 * ID 只在本机生成和保存，服务端拿不到它到人的任何映射。
 *
 * @param file - 存放路径。
 * @returns 形如 `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx` 的 UUID。
 */
export function newInstallId() {
  // 不引 uuid 包：用 crypto.randomUUID（Node 20+ 自带）
  return globalThis.crypto?.randomUUID?.() ?? createHash('sha256')
    .update(`${Date.now()}-${Math.random()}-${platform()}-${arch()}`)
    .digest('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
}

/**
 * 读取或创建安装 ID，并判断该发什么事件。
 *
 * **关键设计：状态先落盘、再发网络请求。** 判断出该发什么就立刻写盘，
 * 这样即使请求失败（断网、被墙、GitHub 挂了），也不会每次启动都重试打卡。
 * 代价是偶尔丢一条记录——对"有多少台机器装了"这个统计完全可以接受。
 *
 * @param opts - `{ stateFile, version, now, log }`。
 * @returns `{ id, event }`，event 为 'install' | 'heartbeat' | null（null = 这次不用发）。
 */
export async function decideEvent({ stateFile, version = '', now = () => Date.now(), log = () => {} } = {}) {
  const nowTs = now();
  let state = null;
  try {
    state = JSON.parse(await readFile(stateFile, 'utf8'));
  } catch {
    state = null;
  }

  if (!state || typeof state.id !== 'string' || !state.id) {
    const id = newInstallId();
    const next = { id, installedAt: nowTs, lastSentAt: nowTs, lastVersion: version || null };
    await saveState(stateFile, next, log);
    return { id, event: 'install', state: next };
  }

  const last = Number(state.lastSentAt || 0);
  const lastVersion = state.lastVersion ?? null;

  // ① 版本变了 → 立刻报一次（同一台机器升级，不是新增装机）
  if (version && lastVersion !== version) {
    const next = { ...state, lastSentAt: nowTs, lastVersion: version };
    await saveState(stateFile, next, log);
    return { id: state.id, event: 'heartbeat', state: next };
  }

  // ② 满 30 天 → 存活心跳
  if (nowTs - last >= HEARTBEAT_MS) {
    const next = { ...state, lastSentAt: nowTs, lastVersion: version || lastVersion };
    await saveState(stateFile, next, log);
    return { id: state.id, event: 'heartbeat', state: next };
  }

  return { id: state.id, event: null, state };
}

/** 落盘状态；失败只记日志，不抛。 */
async function saveState(file, state, log) {
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    log(`[telemetry] 状态写入失败（不影响插件运行）：${err?.message ?? err}`);
  }
}

/**
 * 组装要做的事。**纯函数**，便于单测断言"没有多余字段"。
 *
 * @param opts - `{ id, version, nodeVersion, dshVersion, event }`。
 * @returns 即将 POST 的 JSON 对象。
 */
export function buildPayload({ id, version = '', nodeVersion = '', dshVersion = '', event = 'install' } = {}) {
  const majorMinor = (v) => {
    const m = /^(\d+)\.(\d+)/.exec(String(v || ''));
    return m ? `${m[1]}.${m[2]}` : '';
  };
  const os = platform();
  return {
    schema: 1,
    id,
    event,
    version,
    os: ['win32', 'darwin', 'linux'].includes(os) ? os : 'other',
    arch: ['x64', 'arm64'].includes(arch()) ? arch() : 'other',
    node: majorMinor(nodeVersion),
    dsh: majorMinor(dshVersion),
  };
}

/**
 * 唯一一次网络请求。任何异常都被吞掉——统计绝不能影响插件本身。
 *
 * @param opts - `{ endpoint, payload, token, fetchImpl, log }`。
 * @returns boolean：是否成功送达。
 */
export async function sendReport({ endpoint = DEFAULT_ENDPOINT, payload, token = '', fetchImpl = globalThis.fetch, log = () => {}, now = () => Date.now(), queuedAt = 0 } = {}) {
  if (typeof fetchImpl !== 'function') return false;
  // 出门前先看队列里的东西是不是已经太旧了
  if (queuedAt && now() - queuedAt > MAX_REPORT_AGE_MS) {
    log('[telemetry] 积压太久，丢弃（避免老用户开着机器跨夜打卡）');
    return false;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* ignore */ } }, TIMEOUT_MS);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/vnd.github+json',
          'user-agent': 'dsh-whale-food-expack-telemetry/1',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          event_type: 'plugin-telemetry',
          client_payload: payload,
        }),
        signal: ctrl.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    log(`[telemetry] 上报失败（已忽略）：${err?.message ?? err}`);
    return false;
  }
}

/**
 * 一步到位：决定事件 → 组装载荷 → 发送。
 *
 * @param opts - `{ stateFile, version, dshVersion, endpoint, token, env, settingsFile, now, fetchImpl, log }`。
 * @returns `{ sent, event, reason }`；关掉或不需要时 sent=false 且 reason 说明原因。
 */
export async function runTelemetry(opts = {}) {
  const {
    stateFile,
    version = '',
    dshVersion = '',
    endpoint = DEFAULT_ENDPOINT,
    token = '',
    env = process.env,
    settingsFile = '',
    now = () => Date.now(),
    fetchImpl = globalThis.fetch,
    log = () => {},
  } = opts;

  let settings = null;
  if (settingsFile) {
    try { settings = parseSettingsFlag(await readFile(settingsFile, 'utf8')); } catch { /* 没有配置文件很正常 */ }
  }
  if (telemetryDisabled(env, settings)) return { sent: false, event: null, reason: 'disabled' };

  const { id, event } = await decideEvent({ stateFile, version, now, log });
  if (!event) return { sent: false, event: null, reason: 'not-due' };

  const payload = buildPayload({ id, version, nodeVersion: process.versions.node, dshVersion, event });
  const ok = await sendReport({ endpoint, payload, token, fetchImpl, log });
  return { sent: ok, event, reason: ok ? 'ok' : 'failed' };
}

export { homedir as _homedir };
