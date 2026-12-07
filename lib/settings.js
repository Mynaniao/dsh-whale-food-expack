/**
 * 设置存储 —— 宿主侧的**唯一落盘点**。
 *
 * 存在包外：`~/.dsh/dsh-whale-food-expack/settings.json`。
 *
 * 为什么不放 localStorage：桌面端的页面端口每次启动都可能变（实测 3080 → 58366 → 52277），
 * 而 localStorage 是按 origin 隔离的 —— 端口一换，用户设好的开关就"复位"了。
 * 放用户目录则跨端口、跨网页/桌面两种形态都一致。
 *
 * 为什么不放 profile 目录：插件可能以 `link:` 或 npm 包两种方式安装，
 * profile 的 node_modules 归 pnpm 管，不归我们写。
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { defaultSettings, normalizeSettings, cloneSettings } from '../assets/features.mjs';

/** 请求体上限：设置对象只有几十个布尔，4 KB 已经非常宽裕。 */
export const MAX_BODY_BYTES = 4096;

/**
 * 设置文件路径。
 *
 * @param home - 用户目录（测试可注入）
 * @returns 绝对路径
 */
export function settingsPath(home = homedir()) {
  return join(home, '.dsh', 'dsh-whale-food-expack', 'settings.json');
}

/**
 * 读设置：文件不存在 / 读不动 / JSON 坏了 → **一律回落默认值且不报错**。
 *
 * 绝不在读的时候顺手写盘：用户可能只是路过一次读请求（页面刷新），
 * 不该因为他还没改过任何东西就凭空生成一个文件。
 *
 * @param file - 设置文件绝对路径
 * @returns 归一化后的设置对象
 */
export async function readSettings(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return defaultSettings();
  }
}

/**
 * 写设置：先写临时文件再 `rename` 覆盖 —— 断电/崩溃时不会留下半截 JSON。
 *
 * 同目录临时文件是必须的（跨卷 rename 会退化成复制，失去原子性）。
 *
 * @param file     - 设置文件绝对路径
 * @param settings - 已归一化的完整设置
 * @returns 实际写下的内容（归一化后的）
 */
export async function writeSettings(file, settings) {
  const next = normalizeSettings(settings);
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.settings.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    try { await unlink(tmp); } catch { /* 临时文件可能压根没建出来 */ }
    throw err;
  }
  return next;
}

/**
 * 建一个带内存缓存的设置仓库（每个宿主进程一份）。
 *
 * 缓存的意义：`activity.json` 是 1.2 秒一次的高频轮询，设置文件却几乎不变 ——
 * 不能让每次 POST 都去读盘。写盘成功后立刻更新缓存，读永远命中内存。
 *
 * @param options.file - 设置文件路径（默认 `~/.dsh/dsh-whale-food-expack/settings.json`）
 * @returns `{ get, patch }`：`get()` 取当前设置，`patch(partial)` 合并保存
 */
export function createSettingsStore({ file = settingsPath() } = {}) {
  /** @type {null | object} */
  let cache = null;

  const load = async () => {
    if (!cache) cache = await readSettings(file);
    return cache;
  };

  return {
    /** 当前设置（首次调用会读盘）。返回副本，调用方改不动缓存。 */
    async get() {
      return cloneSettings(await load());
    },

    /**
     * 合并式保存：只认识 `{v?, group:{id:bool}}` 结构里的合法部分，其余丢弃。
     *
     * @param partial - 局部设置（可以是完整对象，也可以只带一组）
     * @returns 保存后的完整设置
     */
    async patch(partial) {
      const cur = await load();
      const merged = cloneSettings(cur);
      if (partial && typeof partial === 'object' && !Array.isArray(partial)) {
        for (const [group, values] of Object.entries(partial)) {
          if (group === 'v') continue;
          if (!merged[group] || !values || typeof values !== 'object' || Array.isArray(values)) continue;
          for (const [key, val] of Object.entries(values)) {
            if (typeof val === 'boolean' && key in merged[group]) merged[group][key] = val;
          }
        }
      }
      cache = await writeSettings(file, merged);
      return cloneSettings(cache);
    },

    /** 丢掉缓存（测试/调试用；正常流程用不到）。 */
    reset() { cache = null; },
  };
}
