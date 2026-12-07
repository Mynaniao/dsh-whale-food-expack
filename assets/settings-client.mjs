/**
 * 设置客户端 —— 浏览器侧读写宿主提供的 `${PREFIX}/settings.json`。
 *
 * 只做三件事：
 *   1. 读：GET 一次，缓存起来（页面里所有判断都走内存）
 *   2. 写：POST 局部合并，**以宿主返回值为准**（宿主会丢弃非法键，不能拿本地值自欺）
 *   3. 同步：多标签页 / 多窗口用 BroadcastChannel 广播，谁的设置变了别人立刻跟上
 *
 * 宿主路由不在时（旧版本、或插件被市场重装成旧版）→ 全部回落默认值，绝不抛错、绝不卡页面。
 */
import { defaultSettings, normalizeSettings } from './features.mjs';

const PREFIX = '/dsh-whale-food-expack';
const CHANNEL = 'dshwf-settings';

/** 当前设置（惰性初始化；失败即默认值）。 */
let cache = null;
/** 上一次写盘失败的原因（窗口用来提示"没保存上"）。 */
let lastError = '';

/** @returns 当前设置（一定是完整对象） */
export function current() {
  return cache || defaultSettings();
}

/** 宿主侧最近一次读写的错误信息（空串表示没出错）。 */
export function lastWriteError() { return lastError; }

/**
 * 读设置。失败不抛错 —— 宁可用默认值，也不能让设置接口把整个插件拖黑。
 *
 * @param options.force - true 时忽略缓存重新拉取
 * @returns 归一化后的设置
 */
export async function load({ force = false } = {}) {
  if (cache && !force) return cache;
  try {
    const res = await fetch(`${PREFIX}/settings.json`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    cache = normalizeSettings(await res.json());
    lastError = '';
  } catch (err) {
    lastError = String(err && err.message ? err.message : err);
    cache = cache || defaultSettings();
  }
  return cache;
}

/**
 * 局部保存（只发改动的那个分组）。
 *
 * @param partial - `{ food: { bowl: false } }` 形式
 * @returns 宿主确认后的完整设置
 */
export async function patch(partial) {
  try {
    const res = await fetch(`${PREFIX}/settings.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(partial),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    cache = normalizeSettings(await res.json());
    lastError = '';
    broadcast(cache);
  } catch (err) {
    lastError = String(err && err.message ? err.message : err);
    throw err;   // 由窗口决定怎么提示；本地缓存**不改**，避免界面显示成功但实际没存
  }
  return cache;
}

/** 广播设置（多窗口同步）。BroadcastChannel 不可用时静默降级为不同步。 */
function broadcast(settings) {
  try {
    const bc = new BroadcastChannel(CHANNEL);
    bc.postMessage(settings);
    bc.close();
  } catch { /* 老浏览器没有 BroadcastChannel：只是不同步，不影响本窗口 */ }
}

/**
 * 订阅其它窗口的设置变更。
 *
 * @param fn - 收到新设置时调用
 * @returns 取消订阅函数
 */
export function subscribe(fn) {
  let bc = null;
  try {
    bc = new BroadcastChannel(CHANNEL);
    bc.onmessage = (e) => { try { fn(normalizeSettings(e.data)); } catch { /* 别让回调打断通道 */ } };
  } catch { /* 不支持就返回空取消函数 */ }
  return () => { try { bc && bc.close(); } catch { /* ignore */ } };
}
