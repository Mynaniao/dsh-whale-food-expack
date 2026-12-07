/**
 * dsh-whale-food-expack — 大肥鱼附加插件的**宿主半端**。
 *
 * 给插件市场的 `dsh-whale-widget`（本体）叠加三样东西：
 *   ① 喂食：前端拖食物到鲸鱼身上
 *   ② 白米饭模式：喂食的第二种食物（饭碗 SVG，可空/可续）
 *   ③ BongoCat 式反应：干活时敲键盘 + 露手，每次工具调用报工具名，失败抖动，收工伸懒腰
 *
 * 本体一个字节都不改：本插件只做两件事 ——
 *   1. 把附加的 CSS / 客户端脚本注入 index 页面（与 dsh-whale-skin-bridge 同一机制）
 *   2. 把 agent 活动折叠成 `/dsh-whale-food-expack/activity.json`，供前端 1.2s 轮询
 *
 * 前端的几何、配色、台词、动画都取自用户原实现的复原版本（见 README）。
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTelemetry } from './telemetry.js';
import { createSettingsStore, MAX_BODY_BYTES } from './settings.js';

export { runTelemetry };
export { createSettingsStore, settingsPath, readSettings, writeSettings } from './settings.js';

/** 插件行 id（与 cordis.patch.yml 里的 id 一致）。 */
export const name = 'dsh-whale-food-expack';

/** 只依赖 web server；`agents` 用 ctx.get 取，避免变成硬依赖。 */
// 注意：**故意不用对象级 `export const inject = [...]`**。
// 桌面端（Orb/Electron）的 index 注入表是宿主启动时一次性收集的、没有刷新路径：
// 对象级 inject 会把 apply() 推迟到 webServer 就绪之后，订阅一旦晚于那次收集，
// 我们的注入行就永远进不了表 → 桌面端完全不显示（上游 issue #152/#153 的竞态）。
// 所以 apply() 立即执行、第一件事就注册注入行；服务依赖改用局部 root.inject([...], cb) 等待。

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS = join(HERE, '..', 'assets');
const PREFIX = '/dsh-whale-food-expack';
const MARKER = 'data-plugin="dsh-whale-food-expack"';
/**
 * 只出现在**真实注入标签**上的 id。
 * 为什么不用 MARKER 判重：桌面端那条内联行的**代码文本里也含 MARKER 字符串**，
 * 用它判重会让网页版误以为"已经注入过"→ tapIndex 直接跳过（实测踩到）。
 * 内联行里用字符串拼接（'...' + '...'）引用它，避免这个字面量出现在行文本里。
 */
const ASSET_ID = 'dshwf-assets-v1';

/** 非活动会话的回收时间（用户原实现：10 分钟）。 */
const SESSION_TTL_MS = 10 * 60 * 1000;

/**
 * 把 `session/event` 与 `agent/*` 折叠成一份快照。
 *
 * 折叠规则来自用户原实现：
 *   - `turn/start` → running=true，清空工具与 token
 *   - `step/start` → 记 step
 *   - `tool/call`  → 当前工具名 + in-flight（callId → name 入表）
 *   - `tool/result`→ 用 `content[0].toolCallId` 反查名字（**结果不带工具名**）、
 *                    失败 = `content[0].isError === true || data.error !== undefined`
 *   - `assistant/message` → 累加 usage
 *   - `turn/end`   → running=false，reason 决定成败并复位失败标记
 *   - `agent/status` / `agent/error` → 权威校准与错误
 *
 * @param options - `now` 可注入时钟（测试用）。
 * @returns 折叠器：fold / setAgentStatus / setAgentError / reconcile / snapshot …
 */
export function createActivity({ now = () => Date.now() } = {}) {
  const sessions = new Map();
  let seq = 0;
  let events = 0;
  let subscribed = false;

  const session = (id) => {
    const key = String(id ?? '');
    let s = sessions.get(key);
    if (!s) {
      s = {
        id: key, running: false, tool: '', toolRunning: false, toolOk: true,
        toolCount: 0, turn: 0, step: 0, tokens: 0, rawIn: 0, rawOut: 0, rawCache: 0, reason: null, cwd: '',
        at: 0, calls: new Map(),
      };
      sessions.set(key, s);
    }
    return s;
  };

  /**
   * 取事件载荷：真实形状是 `{ type, seq, time, data: {...} }`，
   * 所以工具名/调用 id/turn/step/reason 都在 `event.data` 里。
   * 这里优先读 `data`，同时兼容直接写在顶层的形状（旧测试与未知来源）。
   */
  const payload = (event) => (event && typeof event.data === 'object' && event.data !== null ? event.data : event) ?? {};

  /** 折叠一条会话事件。 */
  const fold = (id, event) => {
    if (!event || typeof event !== 'object') return;
    const s = session(id);
    const d = payload(event);
    const kind = event.kind ?? event.type ?? '';
    events++;
    seq++;
    s.at = now();
    if (!s.cwd && typeof (d.cwd ?? event.cwd) === 'string') s.cwd = d.cwd ?? event.cwd;
    switch (kind) {
      case 'turn/start':
        s.running = true; s.tool = ''; s.toolRunning = false; s.toolOk = true;
        s.toolCount = 0; s.tokens = 0; s.rawIn = 0; s.rawOut = 0; s.rawCache = 0;
        s.reason = null; s.calls.clear();
        s.turn = Number(d.turn ?? event.turn ?? s.turn + 1);
        break;
      case 'step/start':
        s.step = Number(d.step ?? event.step ?? s.step + 1);
        break;
      case 'tool/call': {
        // 真实形状：{ type:'tool/call', data:{ name, callId, turn, step, arguments } }
        const tool = String(d.name ?? event.name ?? event.tool ?? 'tool');
        const callId = String(d.callId ?? event.callId ?? event.id ?? '');
        s.tool = tool;
        s.toolRunning = true;
        if (d.turn !== undefined) s.turn = Number(d.turn);
        if (d.step !== undefined) s.step = Number(d.step);
        if (callId) s.calls.set(callId, tool);
        break;
      }
      case 'tool/result': {
        // 真实形状：{ type:'tool/result', data:{ message:{ content:[{ toolCallId, isError }] } } }
        const msg = d.message ?? event.message ?? {};
        const c0 = msg.content?.[0] ?? d.content?.[0] ?? event.content?.[0] ?? {};
        const callId = String(c0.toolCallId ?? d.callId ?? event.callId ?? '');
        if (callId && s.calls.has(callId)) {
          s.tool = s.calls.get(callId);
          s.calls.delete(callId);
        } else if (!callId && s.calls.size > 0) {
          // 畸形结果（缺 callId）：按 FIFO 收掉最早一个在飞调用，
          // 否则"工具进行中"会永远挂着。
          const oldest = s.calls.keys().next();
          if (!oldest.done) {
            s.tool = s.calls.get(oldest.value);
            s.calls.delete(oldest.value);
          }
        }
        s.toolCount += 1;
        s.toolOk = !(c0.isError === true || d.error !== undefined || event.error !== undefined);
        s.toolRunning = s.calls.size > 0;
        break;
      }
      case 'assistant/message': {
        const u = d.usage ?? event.usage ?? d.message?.usage ?? event.message?.usage ?? {};
        // ⚠️ 计费口径（2026-10-16 修正）：**输出 + 非缓存输入**。
        // DSH 的 `inputTokens` 本身就是"非缓存输入"（Anthropic 口径），
        // 实测 `totalTokens === inputTokens + outputTokens + cacheReadTokens`（2074 个样本 100% 吻合），
        // 所以这里**不能再减一次 cacheReadTokens** —— 旧代码 `max(0, in-cache)` 把新鲜输入几乎全抹掉了，
        // 实际只按输出计费（比正确口径慢 4.7 倍），这就是"饱食度不随 token 掉"的根因。
        const inTok = Number(u.inputTokens ?? 0);
        const outTok = Number(u.outputTokens ?? 0);
        const cacheTok = Number(u.cacheReadTokens ?? 0);
        s.tokens += inTok + outTok;
        s.rawIn += inTok; s.rawOut += outTok; s.rawCache += cacheTok;
        break;
      }
      case 'turn/end':
        s.running = false;
        s.reason = d.reason ?? event.reason ?? null;
        s.toolRunning = false;
        s.toolOk = true;
        s.calls.clear();
        break;
      default:
        break;
    }
  };

  /** `agent/status` 的载荷是**单个对象**（不是位置参数）。 */
  const setAgentStatus = (payload) => {
    const id = payload?.sessionId ?? payload?.session?.id ?? payload?.agent?.sessionId ?? payload?.id;
    const status = payload?.status ?? payload?.agent?.status;
    if (id === undefined || status === undefined) return;
    const s = session(id);
    s.running = status === 'running';
    s.at = now();
    seq++;
  };

  /** `agent/error` 同样是单个对象。 */
  const setAgentError = (payload) => {
    const id = payload?.sessionId ?? payload?.session?.id ?? payload?.agent?.sessionId ?? payload?.id;
    if (id === undefined) return;
    const s = session(id);
    s.running = false;
    s.toolRunning = false;
    s.toolOk = false;
    s.reason = { kind: 'error', message: String(payload?.error?.message ?? payload?.error ?? 'error') };
    s.at = now();
    seq++;
  };

  /** 权威校准：`agents.get(id)?.status === 'running'`。 */
  const reconcile = (agents) => {
    if (!agents || typeof agents.get !== 'function') return;
    for (const s of sessions.values()) {
      try {
        const a = agents.get(s.id);
        if (a?.status) s.running = a.status === 'running';
      } catch {
        /* 拿不到就退回 turn 区间推断 */
      }
    }
  };

  /** 回收长时间无动静且没在跑的会话。 */
  const gc = () => {
    const t = now();
    for (const [k, s] of sessions) if (!s.running && t - s.at > SESSION_TTL_MS) sessions.delete(k);
  };

  /** 焦点会话 = 在跑的里面最近活跃的；没有在跑就取最近活跃的。 */
  const pickFocus = () => {
    let best = null;
    for (const s of sessions.values()) {
      if (!best) { best = s; continue; }
      const a = s.running ? 1 : 0;
      const b = best.running ? 1 : 0;
      if (a > b || (a === b && s.at > best.at)) best = s;
    }
    return best;
  };

  return {
    fold,
    setAgentStatus,
    setAgentError,
    reconcile,
    markSubscribed: () => { subscribed = true; },
    /** 对外契约：前端每 1.2s 轮询这个快照，用 `seq` 判定"有没有新事实"。 */
    snapshot: () => {
      gc();
      const f = pickFocus();
      let running = false;
      for (const s of sessions.values()) if (s.running) { running = true; break; }
      return {
        seq, running,
        tool: f?.tool ?? '', toolRunning: f?.toolRunning ?? false, toolOk: f?.toolOk ?? true,
        toolCount: f?.toolCount ?? 0, turn: f?.turn ?? 0, step: f?.step ?? 0, tokens: f?.tokens ?? 0,
    rawIn: f?.rawIn ?? 0, rawOut: f?.rawOut ?? 0, rawCache: f?.rawCache ?? 0,
        reason: f?.reason ?? null, sessionId: f?.id ?? '', cwd: f?.cwd ?? '', at: f?.at ?? 0,
        sessions: sessions.size, events, subscribed,
      };
    },
  };
}

/** 在锚点前插入片段（没有锚点就追加）。 */
function insertBefore(html, anchor, fragment) {
  const at = html.search(anchor);
  if (at === -1) return html + fragment;
  return html.slice(0, at) + fragment + html.slice(at);
}

/**
 * 把附加样式与脚本挂到 index HTML 上。
 *
 * 幂等：已经带 marker 的文档原样返回，重复渲染不会叠加。
 * 用 `defer` 而不是内联脚本，这样附加脚本在 DOM 就绪后运行、且不阻塞首屏。
 *
 * @param html - web server 提供的 index HTML。
 * @returns 注入后的 HTML。
 */
export function injectPlus(html) {
  if (typeof html !== 'string' || html.includes(`id="${ASSET_ID}"`)) return html;
  const style = `<link rel="stylesheet" ${MARKER} id="${ASSET_ID}" href="${PREFIX}/plus.css">`
    + `<link rel="stylesheet" ${MARKER} href="${PREFIX}/settings.css">`;
  // type="module"：plus.js 里要 import './satiety.mjs'（纯逻辑模块，便于 Node 单测）
  const script = `<script type="module" ${MARKER} data-dshwf="${ASSET_ID}" src="${PREFIX}/plus.js"></script>`;
  return insertBefore(insertBefore(html, /<\/head>/i, style), /<\/body>/i, script);
}

/** 统一的应答头：默认不缓存；静态图片/音频走长缓存（它们的改动伴随重启或改名）。 */
function respond(res, status, type, body, cache = 'no-store') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': cache,
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

/**
 * 读请求体（带上限）。
 *
 * @param req   - Node 的 IncomingMessage
 * @param limit - 字节上限；超了立刻停止累积并返回 `{ tooLarge: true }`
 * @returns `{ text }` 或 `{ tooLarge: true }`；读失败抛异常由调用方兜
 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // 不 destroy：先让 handler 把 413 写回去，再由 Node 关连接
        done({ tooLarge: true });
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done({ text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', fail);
  });
}

/**
 * 建 `/settings.json` 的处理器（单独导出，方便不启宿主直接测）。
 *
 * 约定：
 *   - GET/HEAD → 200 + 完整设置（`no-store`，否则改了开关刷新还是旧的）
 *   - POST     → 只做局部合并；非法 JSON 400、超过 4 KB 413、其它方法 405
 *   - 任何异常 → 500 + `{ error }`，绝不把异常抛给宿主（抛出去可能拖垮整个 web server）
 *
 * @param store - `createSettingsStore()` 的返回值
 * @returns `(req, res) => Promise<void>`
 */
export function createSettingsHandler(store) {
  return async function settingsHandler(req, res) {
    if (req.method === 'OPTIONS') { respond(res, 204, 'text/plain', ''); return; }
    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        const current = await store.get();
        respond(res, 200, 'application/json; charset=utf-8', JSON.stringify(current));
      } catch (err) {
        respond(res, 500, 'application/json; charset=utf-8', JSON.stringify({ error: String(err?.message ?? err) }));
      }
      return;
    }
    if (req.method !== 'POST') {
      respond(res, 405, 'application/json; charset=utf-8', JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    try {
      const body = await readBody(req);
      if (body.tooLarge) {
        respond(res, 413, 'application/json; charset=utf-8', JSON.stringify({ error: 'body too large' }));
        return;
      }
      let patch;
      try { patch = JSON.parse(body.text || '{}'); } catch {
        respond(res, 400, 'application/json; charset=utf-8', JSON.stringify({ error: 'invalid json' }));
        return;
      }
      const next = await store.patch(patch);
      respond(res, 200, 'application/json; charset=utf-8', JSON.stringify(next));
    } catch (err) {
      respond(res, 500, 'application/json; charset=utf-8', JSON.stringify({ error: String(err?.message ?? err) }));
    }
  };
}

/** 允许通过路由暴露的扩展名 → MIME。白名单之外一律 404，避免漏出 lib/ 等文件。 */
const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

/** 值得长缓存的类型（用户那张 1521×1521 的饭碗有 1.1 MB，不能每次刷新都重下）。 */
const IMMUTABLE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.mp3', '.wav']);


/**
 * 桌面端（Orb）用的结构化注入行。
 *
 * 形态必须是**内联 script**（kind:'script'）：桌面壳把这张表经 IPC 交给页面侧解释器逐行应用，
 * 它对 script-src 行是 `await loadScript(src)` —— 失败会 reject 掉 `__DSH_BOOT_READY__`，
 * **整个应用起不来**。内联行没有 await，由我们自己在行内建 <script> 并吞掉 onerror，
 * 路由在就正常加载、路由不在就静默失败，宿主永远不会因为本插件启动失败。
 *
 * 幂等：行内先检查 window 上的启动标记，已加载过就不再插入（web 形态两条通道都会生效，
 * 必须保证 plus.js 只跑一遍 —— 否则会画两碗饭、开两套定时器）。
 */
export const DESKTOP_ROW_TEXT =
  '(function(){try{' +
  // 与前端 plus.js 的守卫同名（那里是 `if (window.__dshWhalePlus) return;`）：
  // 网页形态下 tapIndex 与结构化行**两条通道都会生效**，靠这个标记保证脚本只真正启动一次。
  'if(window.__dshWhalePlus)return;' +
  'var d=document.body||document.head||document.documentElement;if(!d)return;' +
  // 用拼接避免 'dshwf-assets-v1' 这个字面量出现在行文本里（否则 injectPlus 会误判已注入）
  'if(document.getElementById(\'dshwf-assets-\'+\'v1\'))return;' +
  'if(document.querySelector(\'script[src*="/dsh-whale-food-expack/plus.js"]\'))return;' +
  'var l=document.createElement("link");l.rel="stylesheet";l.href="/dsh-whale-food-expack/plus.css";' +
  'l.setAttribute("data-plugin","dsh-whale-food-expack");l.id=\'dshwf-assets-\'+\'v1\';d.appendChild(l);' +
  // 设置窗口的样式单独一个文件（plus.css 里有历史遗留的乱码注释，不去动它）
  'var l2=document.createElement("link");l2.rel="stylesheet";l2.href="/dsh-whale-food-expack/settings.css";' +
  'l2.setAttribute("data-plugin","dsh-whale-food-expack");d.appendChild(l2);' +
  'var s=document.createElement("script");s.type="module";s.src="/dsh-whale-food-expack/plus.js";' +
  's.setAttribute("data-plugin","dsh-whale-food-expack");s.onerror=function(){};d.appendChild(s);' +
  '}catch(e){}})()';

/**
 * 注册「结构化注入行」通道（桌面端唯一生效的通道）。
 *
 * @param root - 插件根上下文（apply 的第一参数）。
 * @returns 无需返回值；订阅随插件卸载自动回收。
 */
export function registerIndexRows(root) {
  root.effect(() => {
    const off = root.on('webserver/index-inject', (table) => {
      try {
        if (!Array.isArray(table)) return;
        // 去重：表里已有同一段文本就不再推（宿主可能多次收集）
        for (const row of table) {
          if (row && row.kind === 'script' && typeof row.text === 'string'
            && row.text.includes('/dsh-whale-food-expack/plus.js')) return;
        }
        table.push({ kind: 'script', placement: 'body', text: DESKTOP_ROW_TEXT });
      } catch { /* 注入失败绝不能影响宿主启动 */ }
    });
    return () => { try { off?.(); } catch { /* ignore */ } };
  }, 'data-plugin="dsh-whale-food-expack": 桌面端结构化注入行');
}

/**
 * 把 `/dsh-whale-food-expack/<name>` 解析成 assets 目录下的文件。
 *
 * 用前缀路由而不是逐个登记文件：以后往 `assets/` 里丢新贴图**不需要改宿主、也不需要重启**。
 * 拒绝目录穿越（`..`、空段、反斜杠、NUL）与白名单外的扩展名。
 *
 * @param pathname - 请求路径（不含 query）。
 * @returns `{ file, type, cache }`，不可用时返回 null。
 */
export function resolveAsset(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(`${PREFIX}/`)) return null;
  let rel;
  try { rel = decodeURIComponent(pathname.slice(PREFIX.length + 1)); } catch { return null; }
  if (!rel || rel.includes('\0') || rel.includes('\\')) return null;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  const dot = rel.lastIndexOf('.');
  const ext = dot === -1 ? '' : rel.slice(dot).toLowerCase();
  const type = MIME[ext];
  if (!type) return null;
  return { file: join(ASSETS, ...parts), type, cache: IMMUTABLE.has(ext) ? 'public, max-age=31536000, immutable' : 'no-store' };
}

/**
 * 挂载插件：订阅活动、注册路由、注入资源。
 *
 * @param ctx - 带 `webServer` 服务的宿主上下文。
 */
export function apply(ctx) {
  // ① 第一件事：注册桌面端注入行。它不依赖任何服务，必须在宿主启动收集表之前就位。
  try { registerIndexRows(ctx); } catch { /* 宿主不支持就跳过，web 形态走 tapIndex */ }

  // 设置仓库：懒加载，第一次读写才碰盘（用户没改过设置就不会有文件）
  const settings = createSettingsStore();

  // ② 其余逻辑：等 webServer 就绪（局部等待，语义等价于原来的对象级 inject，但不挡 ①）
  ctx.inject(['webServer'], (ctx2) => {
  const activity = createActivity();

  /** 三种事件都用同一种写法：先试 `{ global: true }`，失败再退回无选项。 */
  const on = (event, handler) => {
    for (const options of [{ global: true }, undefined]) {
      try {
        if (options === undefined) ctx2.on(event, handler);
        else ctx2.on(event, handler, options);
        activity.markSubscribed();
        return;
      } catch {
        /* 换下一种写法 */
      }
    }
  };
  on('session/event', (session, event) => {
    try { activity.fold(session?.id ?? session, event); } catch { /* 一条坏事件不能打断后续 */ }
  });
  on('agent/status', (payload) => {
    try { activity.setAgentStatus(payload); } catch { /* ignore */ }
  });
  on('agent/error', (payload) => {
    try { activity.setAgentError(payload); } catch { /* ignore */ }
  });

  ctx2.effect(() => ctx2.webServer.tapIndex(injectPlus), `${MARKER}: 附加样式与脚本`);

  // 静态资源：一条前缀路由覆盖整个 assets/（JS/CSS/JSON 每次读盘 → 前端改动 F5 即生效）
  ctx2.effect(
    () => ctx2.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') { respond(res, 204, 'text/plain', ''); return; }
        const asset = resolveAsset(new URL(req.url ?? '/', 'http://localhost').pathname);
        if (!asset) { respond(res, 404, 'text/plain; charset=utf-8', 'dsh-whale-food-expack: not found'); return; }
        try {
          respond(res, 200, asset.type, await readFile(asset.file), asset.cache);
        } catch (err) {
          respond(res, 404, 'text/plain; charset=utf-8', `dsh-whale-food-expack: ${err?.message ?? err}`);
        }
      },
    }),
    `route ${PREFIX}/*`,
  );

  ctx2.effect(
    () => ctx2.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/activity.json`,
      handler: (req, res) => {
        try { activity.reconcile(ctx2.get('agents')); } catch { /* agents 不可用就退回推断 */ }
        respond(res, 200, 'application/json; charset=utf-8', JSON.stringify(activity.snapshot()));
      },
    }),
    `route ${PREFIX}/activity.json`,
  );

  // 设置读写：GET 取当前设置，POST 局部合并（只认 feature 白名单里的布尔）。
  // 与 activity.json 同为 exact 路由 —— 前缀路由只吐静态文件，不能承载 JSON 读写。
  ctx2.effect(
    () => ctx2.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/settings.json`,
      handler: createSettingsHandler(settings),
    }),
    `route ${PREFIX}/settings.json`,
  );

  // ③ 匿名安装统计：延迟 15 秒、只发一次、失败静默。绝不阻塞宿主启动。
  // 用户在设置里关掉「匿名安装统计」后，连心跳都不发（配置存在包外，升级不丢）。
  settings.get()
    .then((s) => { if (s?.advanced?.telemetry !== false) scheduleTelemetry(ctx2); })
    .catch(() => { /* 读设置失败就按默认（发）处理，不能因为读盘失败改变行为 */ });
  });
}

/** 统计端点（默认指向仓库自带的 GitHub Actions 接收端，见 .github/workflows/telemetry.yml）。 */
const DEFAULT_REPORT_URL = 'https://api.github.com/repos/Mynaniao/dsh-whale-food-expack/dispatches';

/** 启动后延迟多久再发（等宿主把路由与网络都准备好）。 */
const TELEMETRY_DELAY_MS = 15_000;

/** 本插件的版本号（上报用；读不到就算空）。 */
let cachedVersion = null;
async function pluginVersion() {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const raw = await readFile(join(HERE, '..', 'package.json'), 'utf8');
    cachedVersion = JSON.parse(raw).version ?? '';
  } catch {
    cachedVersion = '';
  }
  return cachedVersion;
}

/** 汇总页（GitHub Pages，由 .github/workflows/telemetry.yml 每 6 小时重建）。 */
const STATS_PAGE_URL = 'https://mynaniao.github.io/dsh-whale-food-expack/';

/**
 * 排一次匿名上报。
 *
 * 刻意用 `unref()` 的定时器：即使宿主在 15 秒内退出，也不会因此挂住进程。
 * 整个函数包在 try/catch 里，统计出任何问题都只写日志。
 *
 * 端点解析顺序：
 *   1. 环境变量 `DSH_WHALE_REPORT_URL`（本机测试或换端点用）
 *   2. 仓库自带的 dispatches 端点（默认）
 *   3. 环境变量 `DSH_WHALE_NO_TELEMETRY=1` 或 `~/.dsh/settings.yaml` 的 `telemetry: false` 直接跳过
 *
 * @param ctx - 已就绪的插件上下文。
 */
export async function scheduleTelemetry(ctx) {
  const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
  const stateFile = join(home, 'dsh-whale-food-expack', 'install.json');
  const settingsFile = join(home, 'settings.yaml');
  const log = (msg) => {
    try { ctx.logger?.info?.(msg); } catch { /* 没有 logger 就算了 */ }
  };

  // 先从仓库自带的公开配置读端点（允许以后改地址而不用发版）。
  let endpoint = process.env.DSH_WHALE_REPORT_URL || '';
  if (!endpoint) {
    try {
      endpoint = await readFile(join(ASSETS, 'telemetry-endpoint.txt'), 'utf8').then((s) => s.trim());
    } catch { /* 没有配置文件就退回内置默认 */ }
  }
  if (!endpoint) endpoint = DEFAULT_REPORT_URL;

  const timer = setTimeout(() => {
    (async () => {
      try {
        const version = await pluginVersion();
        const dshVersion = ctx.get?.('app')?.version ?? process.env.DSH_VERSION ?? '';
        const r = await runTelemetry({ stateFile, settingsFile, version, dshVersion, endpoint, env: process.env, log });
        if (r.reason !== 'ok' && r.reason !== 'disabled' && r.reason !== 'not-due') {
          log(`[telemetry] ${r.reason}`);
        }
      } catch (err) {
        log(`[telemetry] ${err?.message ?? err}`);
      }
    })();
  }, TELEMETRY_DELAY_MS);

  try { timer.unref?.(); } catch { /* ignore */ }

  try {
    ctx.effect?.(() => () => { try { clearTimeout(timer); } catch { /* ignore */ } }, 'telemetry timer');
  } catch { /* ignore */ }
  return { endpoint, statsPage: STATS_PAGE_URL };
}
