/**
 * 前端 DOM 自测：用 60 行假 DOM 跑通「设置窗口」与「右键菜单入口」，
 * 抓的是**真正的运行时错误**（选择器写错、null 解引用、事件没挂上），而不是文本对不上。
 *
 * 不装 jsdom（本机没有，也不想为一个 11 行的窗口引入依赖）。
 * 跑法：node test/ui.mjs
 */
import assert from 'node:assert/strict';

// ---------------- 假 DOM ----------------
const byClass = (node, cls) => (node.className || '').split(/\s+/).includes(cls);

function walk(node, fn) {
  for (const c of node.children) { fn(c); walk(c, fn); }
}

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this._cls = new Set();
    this.style = {};
    this.attrs = {};
    this.listeners = new Map();
    this.textContent = '';
    this.disabled = false;
    this.checked = false;
    this.type = '';
    this.title = '';
    this.tabIndex = 0;
  }
  get className() { return [...this._cls].join(' '); }
  set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get classList() {
    const s = this._cls;
    return {
      add: (...c) => c.forEach((x) => s.add(x)),
      remove: (...c) => c.forEach((x) => s.delete(x)),
      contains: (c) => s.has(c),
      toggle: (c, force) => { const on = force === undefined ? !s.has(c) : !!force; if (on) s.add(c); else s.delete(c); return on; },
    };
  }
  get firstElementChild() { return this.children[0] || null; }
  appendChild(n) { if (n.parentElement) n.remove(); n.parentElement = this; this.children.push(n); return n; }
  insertBefore(n, ref) {
    if (n.parentElement) n.remove();
    const i = ref ? this.children.indexOf(ref) : -1;
    n.parentElement = this;
    if (i < 0) this.children.push(n); else this.children.splice(i, 0, n);
    return n;
  }
  remove() {
    if (!this.parentElement) return;
    const a = this.parentElement.children;
    const i = a.indexOf(this);
    if (i >= 0) a.splice(i, 1);
    this.parentElement = null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
  removeEventListener(t, fn) { const a = this.listeners.get(t) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
  contains(n) { let p = n; while (p) { if (p === this) return true; p = p.parentElement; } return false; }
  closest(sel) { let p = this; while (p) { if (byClass(p, sel.replace(/^\./, ''))) return p; p = p.parentElement; } return null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) { const cls = sel.replace(/^\./, ''); const out = []; walk(this, (n) => { if (byClass(n, cls)) out.push(n); }); return out; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 400 }; }
  setPointerCapture() {}
  releasePointerCapture() {}
  get offsetWidth() { return 300; }
  get offsetHeight() { return 400; }
  set innerHTML(v) { if (v === '') { this.children.forEach((c) => { c.parentElement = null; }); this.children = []; } }
  get innerHTML() { return ''; }
}

const body = new El('body');
const doc = {
  body,
  documentElement: new El('html'),
  readyState: 'complete',
  listeners: new Map(),
  createElement: (t) => new El(t),
  addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); },
  removeEventListener(t, fn) { const a = this.listeners.get(t) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
  querySelector: (s) => body.querySelector(s),
  querySelectorAll: (s) => body.querySelectorAll(s),
};
doc.documentElement.appendChild(body);

const store = new Map();
const localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

class MutationObserver { observe() {} disconnect() {} takeRecords() { return []; } }

globalThis.document = doc;
globalThis.window = { innerWidth: 1280, innerHeight: 800, localStorage, addEventListener() {}, removeEventListener() {} };
globalThis.localStorage = localStorage;
globalThis.MutationObserver = MutationObserver;

/** 触发事件（不细分捕获/冒泡顺序，够本文件用）。 */
function fire(node, type, extra = {}) {
  const ev = { type, target: node, preventDefault() {}, stopPropagation() {}, button: 0, clientX: 10, clientY: 20, pointerId: 1, key: '', ...extra };
  for (const fn of [...(node.listeners.get(type) || [])]) fn(ev);
  return ev;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- 被测模块 ----------------
const { createSettingsWindow } = await import('../assets/window.mjs');
const { installMenuEntry } = await import('../assets/menu.mjs');
const { defaultSettings, FEATURE_KEYS } = await import('../assets/features.mjs');

let passed = 0;
const groups = [];
async function check(title, fn) {
  try { await fn(); passed++; }
  catch (err) { console.error(`\n✗ ${title}\n  ${err.message}`); process.exitCode = 1; }
}
const rowByName = (label) => body.querySelectorAll('.dshwp-win-row')
  .find((r) => r.querySelector('.dshwp-win-name') && r.querySelector('.dshwp-win-name').textContent === label);

// ---------------- 设置窗口 ----------------
groups.push('设置窗口');
let changes = [];
let failNext = false;
const win = createSettingsWindow({
  settings: defaultSettings(),
  version: '1.8.0',
  onChange: async (key, value) => {
    changes.push([key, value]);
    if (failNext) throw new Error('网络断了');
    return defaultSettings();
  },
  onAction: () => {},
});

await check('未打开时窗口没进 DOM', () => {
  assert.equal(body.querySelector('.dshwp-win'), null);
  assert.equal(win.isOpen(), false);
});

await check('open() 后窗口出现，且 11 个开关全部渲染', () => {
  win.open();
  const w = body.querySelector('.dshwp-win');
  assert.ok(w, '窗口应在 body 里');
  assert.equal(w.style.display, 'block');
  assert.equal(body.querySelectorAll('.dshwp-win-row').length, FEATURE_KEYS.length, '行数必须等于开关数');
  assert.equal(body.querySelectorAll('.dshwp-win-check').length, FEATURE_KEYS.length);
  assert.equal(body.querySelectorAll('.dshwp-win-group').length, 3, '三组：反应 / 喂饭 / 高级');
  const ver = body.querySelector('.dshwp-win-ver');
  assert.equal(ver.textContent, 'v1.8.0');
  assert.equal(win.isOpen(), true);
});

await check('依赖不满足的行被禁用并写明原因', () => {
  // 只关「干活掉饱食度」，看「饿了喊话」是否被拦
  const s = defaultSettings();
  s.food.satietyDecay = false;
  win.update(s);
  const row = rowByName('饿了喊话');
  assert.ok(row, '应有「饿了喊话」这一行');
  const box = row.querySelector('.dshwp-win-check');
  assert.equal(box.disabled, true, '依赖没满足时必须禁用');
  const desc = row.querySelector('.dshwp-win-desc').textContent;
  assert.match(desc, /需要先打开/, `提示要说明依赖，实际是「${desc}」`);
  win.update(defaultSettings());
  assert.equal(rowByName('饿了喊话').querySelector('.dshwp-win-check').disabled, false, '改回来要能再勾');
});

await check('勾选 → 回调收到 (组.项, 新值)', async () => {
  changes = [];
  const box = rowByName('敲键盘 + 露手').querySelector('.dshwp-win-check');
  assert.equal(box.checked, true, '默认应为开');
  box.checked = false;
  fire(box, 'change');
  await sleep(5);
  assert.deepEqual(changes, [['reaction.typing', false]]);
});

await check('保存失败时窗口里能看到原因（不能静默吞掉）', async () => {
  failNext = true;
  const box = rowByName('工具名提示').querySelector('.dshwp-win-check');
  box.checked = false;
  fire(box, 'change');
  await sleep(5);
  assert.match(body.querySelector('.dshwp-win-err').textContent, /没保存上/);
  failNext = false;
});

await check('Esc 关闭窗口（并摘掉 keydown 监听）', () => {
  const before = (doc.listeners.get('keydown') || []).length;
  assert.equal(before, 1, '打开时应挂一个 keydown');
  const ev = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
  for (const fn of [...doc.listeners.get('keydown')]) fn(ev);
  assert.equal(win.isOpen(), false);
  assert.equal(body.querySelector('.dshwp-win').style.display, 'none');
  assert.equal((doc.listeners.get('keydown') || []).length, 0, '关闭后必须解绑');
});

await check('点遮罩关闭；点窗口内部不关闭', () => {
  win.open();
  fire(body.querySelector('.dshwp-win'), 'pointerdown');
  assert.equal(win.isOpen(), true, '点窗口内部不能关');
  assert.equal(win.isOpen(), true);
  // 遮罩自己收到 pointerdown（target 是遮罩 → 不在 win 里）
  const backdrop = body.querySelector('.dshwp-win-backdrop');
  const ev = { target: backdrop, preventDefault() {}, stopPropagation() {} };
  for (const fn of [...(backdrop.listeners.get('pointerdown') || [])]) fn(ev);
  assert.equal(win.isOpen(), false, '点外面应关闭');
});

await check('重开不会重复插节点（只 build 一次）', () => {
  win.open();
  assert.equal(body.querySelectorAll('.dshwp-win').length, 1);
  assert.equal(body.querySelectorAll('.dshwp-win-backdrop').length, 1);
  win.close();
});

// ---------------- 右键菜单 ----------------
groups.push('右键菜单');

await check('菜单已在时：行插到第一个子节点', () => {
  const menu = new El('div');
  menu.className = 'dshwv-menu';
  const first = new El('div');
  first.className = 'dshwv-menuview';
  body.appendChild(menu);
  menu.appendChild(first);
  let opened = 0;
  const entry = installMenuEntry({ onOpen: () => { opened++; }, delay: 50 });
  assert.ok(menu.firstElementChild, '菜单应有个子节点');
  assert.ok(byClass(menu.firstElementChild, 'dshwp-menu-row'), '我们的行必须排在第一个');
  fire(menu.firstElementChild, 'click');
  assert.equal(opened, 1, '点这一行应打开设置');
  entry.destroy();
  assert.equal(menu.children.some((c) => byClass(c, 'dshwp-menu-row')), false, 'destroy 要摘掉这一行');
  menu.remove();
});

await check('菜单晚出现：轮询把它补上（不依赖 MutationObserver）', async () => {
  let opened = 0;
  const entry = installMenuEntry({ onOpen: () => { opened++; }, delay: 200 });
  await sleep(30);
  const menu = new El('div');
  menu.className = 'dshwv-menu';
  body.appendChild(menu);
  await sleep(1700);   // 轮询间隔 1.5s
  assert.ok(byClass(menu.firstElementChild || new El('x'), 'dshwp-menu-row'), '轮询应把行插进去');
  assert.equal(body.querySelector('.dshwp-gear'), null, '找到菜单后不该再出齿轮');
  entry.destroy();
  menu.remove();
  assert.equal(opened, 0);
});

await check('一直找不到菜单：到点出兜底齿轮，点了也能打开设置', async () => {
  let opened = 0;
  const entry = installMenuEntry({ onOpen: () => { opened++; }, delay: 60 });
  await sleep(120);
  const gear = body.querySelector('.dshwp-gear');
  assert.ok(gear, '应出现兜底齿轮');
  fire(gear, 'click');
  assert.equal(opened, 1);
  entry.destroy();
  assert.equal(body.querySelector('.dshwp-gear'), null, 'destroy 要摘掉齿轮');
});

console.log(`\n✓ 前端 UI：${passed} 项通过（${groups.length} 组）`);
