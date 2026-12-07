/**
 * 功能清单 —— **宿主与浏览器共用的唯一一份定义**。
 *
 * 谁在用：
 *   - `lib/settings.js`（宿主）用它做校验/清洗，写盘前把未知键一律丢掉；
 *   - `assets/plus.js`（浏览器）用它决定挂载哪些行为；
 *   - `assets/window.mjs`（浏览器）用它渲染设置窗口里的分组与开关。
 *
 * 为什么放在 assets/ 而不是 lib/：这份数据必须能同时被 Node 与浏览器 import，
 * 而 `assets/` 本来就会被前缀路由当作静态资源暴露给页面。放两份一定会漂移
 * （默认值改了忘改另一份 → 开关看起来点了却没生效），所以只留这一份。
 *
 * 纯数据 + 纯函数，无 DOM、无 node 内置模块 → 可以直接在 Node 里单测。
 */

/** 设置文件的结构版本。改结构就 +1，旧文件会自动补默认值（不做破坏性迁移）。 */
export const SCHEMA_VERSION = 2;

/**
 * 功能分组（窗口里的分区顺序）。
 * `id` 同时是设置对象里的**顶层键**。
 */
export const GROUPS = [
  { id: 'reaction', label: '反应', hint: '干活时的动作与提示' },
  { id: 'food', label: '喂饭', hint: '饭碗、饱食度与饿话' },
  { id: 'advanced', label: '高级', hint: '出问题时才需要动' },
];

/**
 * 全部可开关的功能。
 *
 * 字段：
 *   - `id`     设置对象里的键名（在所属分组内唯一）
 *   - `group`  所属分组
 *   - `label`  开关显示名
 *   - `desc`   一句话说明（窗口里显示在名字下面）
 *   - `def`    默认值
 *   - `deps`   依赖的其它功能（`group.id` 形式）；依赖关掉时本项置灰但仍可见
 *   - `warn`   关掉以后用户会失去什么（置灰/关闭时的提示）
 */
export const FEATURES = [
  // ── 反应 ────────────────────────────────────────────────────────────
  {
    id: 'typing', group: 'reaction', label: '敲键盘 + 露手', def: true,
    desc: '干活时鲸鱼低头敲键盘、露出两只手',
  },
  {
    id: 'toolToast', group: 'reaction', label: '工具名提示', def: true,
    desc: '每次调用工具，在头顶飘一行当前工具名',
  },
  {
    id: 'failShake', group: 'reaction', label: '失败抖动', def: true,
    desc: '工具报错时抖一下并提示失败',
  },
  {
    id: 'workToast', group: 'reaction', label: '开工 / 收工播报', def: true,
    desc: '开工喊一声；收工报本轮 token 与饱食度变化',
  },

  // ── 喂饭 ────────────────────────────────────────────────────────────
  {
    id: 'bowl', group: 'food', label: '饭碗与喂饭', def: true,
    desc: '右下角出现饭碗，拖饭到嘴边喂它',
    warn: '关掉后饭碗、拖拽投喂一起消失（饱食度仍可单独保留）',
  },
  {
    id: 'feedLines', group: 'food', label: '吃完说话', def: true,
    deps: ['food.bowl'],
    desc: '喂完随机说一句台词',
  },
  {
    id: 'satietyBubble', group: 'food', label: '饱食度气泡', def: true,
    desc: '在饭碗上方显示饱食度进度条与百分比',
  },
  {
    id: 'satietyDecay', group: 'food', label: '饱食度消耗', def: true,
    deps: [],
    desc: '空闲每秒 -1%、干活时更快地掉饱食度',
    warn: '关掉后饱食度不再变化，喂饭只加不减',
  },
  {
    id: 'hunger', group: 'food', label: '饿了喊话', def: true,
    deps: ['food.satietyDecay'],
    desc: '饱食度低于 50% 时，隔一会儿喊一句饿',
  },

  // ── 高级 ────────────────────────────────────────────────────────────
  {
    id: 'compat', group: 'advanced', label: '皮肤 / 全屏兼容层', def: true,
    desc: '让附加层压在 macOS 皮肤之上、全屏时也跟着走',
    warn: '关掉后若你装了皮肤插件，附加层可能被壁纸盖住',
  },
  {
    id: 'telemetry', group: 'advanced', label: '匿名安装统计', def: true,
    desc: '每次启动发一次匿名心跳（只有版本号，不含任何会话内容）',
  },
];

/** 分组内置顶的动作（不是开关，点了立刻执行）。 */
export const ACTIONS = [
  { id: 'calibrate', group: 'food', label: '调整位置…', desc: '进入拖拽校准模式（Ctrl+Alt+M）' },
];

/** 全部开关的 `group.id` 列表，如 `['reaction.typing', ...]`。 */
export const FEATURE_KEYS = FEATURES.map((f) => `${f.group}.${f.id}`);

/** 建一份全默认的设置对象（每次都新建，避免共享引用被改）。 */
export function defaultSettings() {
  const out = { v: SCHEMA_VERSION };
  for (const g of GROUPS) out[g.id] = {};
  for (const f of FEATURES) out[f.group][f.id] = f.def;
  return out;
}

/**
 * 把任意输入洗成合法设置。
 *
 * 规则（宁可保守，绝不抛异常）：
 *   - 不是对象 / 数组 / null → 全部默认值
 *   - 未知分组、未知开关 → 丢弃（老版本写进来的键不会污染新版本）
 *   - 值只接受真正的布尔；`"false"`、`0` 这类一律按默认值处理（不做隐式真值判断）
 *   - 依赖不满足 → **不强制改值**，只由 UI 置灰。理由：用户先关碗、后开"吃完说话"时，
 *     再打开碗应该自动恢复，而不是被悄悄写死成 false。
 *
 * @param raw - 任意输入（通常来自 JSON.parse，可能是 null / 字符串 / 数组）。
 * @returns 完整、可直接写盘的设置对象。
 */
export function normalizeSettings(raw) {
  const out = defaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const g of GROUPS) {
    const src = raw[g.id];
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const f of FEATURES) {
      if (f.group !== g.id) continue;
      const val = src[f.id];
      if (typeof val === 'boolean') out[g.id][f.id] = val;
    }
  }
  return out;
}

/** 深拷贝（设置对象只有两层，够用；避免把内部引用交给调用方）。 */
export function cloneSettings(s) {
  return JSON.parse(JSON.stringify(s));
}

/**
 * 依赖是否满足。
 *
 * @param settings - 当前设置（normalize 过的）
 * @param key      - `group.id`
 * @returns 依赖全部打开时为 true；未知键返回 true（不拦）。
 */
export function depsSatisfied(settings, key) {
  const dot = key.indexOf('.');
  const f = FEATURES.find((x) => x.group === key.slice(0, dot) && x.id === key.slice(dot + 1));
  if (!f || !f.deps || f.deps.length === 0) return true;
  for (const dep of f.deps) {
    const d = settings[dep.slice(0, dep.indexOf('.'))]?.[dep.slice(dep.indexOf('.') + 1)];
    if (d !== true) return false;
  }
  return true;
}

/**
 * 把当前设置折成一张 `{ 'food.bowl': true, ... }` 的扁平表 —— 前端判断开关时最顺手。
 *
 * @param settings - normalize 过的设置
 * @returns 扁平布尔表（**不含依赖判断**，依赖用 `depsSatisfied`）
 */
export function flagsOf(settings) {
  const out = {};
  for (const g of GROUPS) {
    for (const f of FEATURES) {
      if (f.group === g.id) out[`${g.id}.${f.id}`] = settings[g.id][f.id] === true;
    }
  }
  return out;
}
