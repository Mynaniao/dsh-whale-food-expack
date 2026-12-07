/**
 * 设置窗口 —— 从大肥鱼右键菜单那一行点开的小卡片。
 *
 * 设计约束（都是踩过的坑）：
 *   - **不能刷新页面**：勾一下就地生效，所以开关只回调给 plus.js，由它 mount/unmount。
 *   - **不能挡住鲸鱼**：宽 300px、右下角附近、点外面就关；Esc 也关。
 *   - **依赖不满足要看得见**：置灰 + 写明"需要先打开 X"，而不是悄悄隐藏（用户会找不到功能）。
 *   - **不许把上游菜单的右键劫走**：窗口内的 contextmenu / pointerdown 一律 stopPropagation，
 *     否则上游在 document 捕获阶段的监听器会弹出鲸鱼菜单（实测会盖住窗口）。
 */
import { GROUPS, FEATURES, ACTIONS, depsSatisfied } from './features.mjs';

const WIN_KEY = 'dshwp-win';

/** 读窗口位置（拖过一次就记住；端口换了 localStorage 会丢，只是回到默认位，无妨）。 */
function loadPos() {
  try {
    const raw = JSON.parse(localStorage.getItem(WIN_KEY) || 'null');
    if (raw && typeof raw.x === 'number' && typeof raw.y === 'number') return raw;
  } catch { /* 坏存档当作没存过 */ }
  return null;
}

function savePos(x, y) {
  try { localStorage.setItem(WIN_KEY, JSON.stringify({ x, y })); } catch { /* 隐私模式 */ }
}

/** 依赖链上第一个被关掉的开关名（用来写"需要先打开…"）。 */
function missingDepName(settings, key) {
  const dot = key.indexOf('.');
  const f = FEATURES.find((x) => x.group === key.slice(0, dot) && x.id === key.slice(dot + 1));
  if (!f || !f.deps) return '';
  for (const dep of f.deps) {
    const d = settings[dep.slice(0, dep.indexOf('.'))]?.[dep.slice(dep.indexOf('.') + 1)];
    if (d !== true) {
      const df = FEATURES.find((x) => `${x.group}.${x.id}` === dep);
      return df ? df.label : dep;
    }
  }
  return '';
}

/**
 * 建窗口（不自动打开）。
 *
 * @param options.settings - 当前设置（normalize 过的）
 * @param options.version  - 版本号文字（窗口底部显示）
 * @param options.onChange - `(key, value) => Promise<settings>`：切换开关，返回宿主确认后的设置
 * @param options.onAction - `(actionId) => void`：点底部动作按钮
 * @returns `{ open, close, update, isOpen }`
 */
export function createSettingsWindow({ settings, version = '', onChange, onAction }) {
  let current = settings;
  let open = false;
  let busy = false;
  /** 上一次保存失败的原因（要留在窗口里让人看见；渲染时不能清掉） */
  let lastError = '';
  /** @type {HTMLElement | null} */
  let backdrop = null;
  let win = null;
  let bar = null;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /** 整块重绘（只有 11 行，重绘比局部更新好维护）。 */
  function render() {
    if (!win) return;
    const body = win.querySelector('.dshwp-win-body');
    body.innerHTML = '';
    for (const g of GROUPS) {
      const sec = el('div', 'dshwp-win-group');
      sec.appendChild(el('div', 'dshwp-win-glabel', g.label));
      for (const f of FEATURES.filter((x) => x.group === g.id)) {
        const key = `${f.group}.${f.id}`;
        const row = el('label', 'dshwp-win-row');
        const on = current[g.id][f.id] === true;
        const blocked = !depsSatisfied(current, key);

        const box = el('input', 'dshwp-win-check');
        box.type = 'checkbox';
        box.checked = on;
        box.disabled = blocked || busy;
        box.addEventListener('change', () => { void toggle(key, box.checked); });

        const txt = el('span', 'dshwp-win-txt');
        txt.appendChild(el('span', 'dshwp-win-name', f.label));
        const hint = blocked ? `需要先打开「${missingDepName(current, key)}」` : (on ? f.desc : (f.warn || f.desc));
        txt.appendChild(el('span', 'dshwp-win-desc', hint));

        row.appendChild(box);
        row.appendChild(txt);
        row.classList.toggle('dshwp-win-row-off', blocked || !on);
        sec.appendChild(row);
      }
      for (const a of ACTIONS.filter((x) => x.group === g.id)) {
        const btn = el('button', 'dshwp-win-action', a.label);
        btn.type = 'button';
        btn.title = a.desc;
        btn.addEventListener('click', () => { try { onAction && onAction(a.id); } catch { /* 动作失败不影响窗口 */ } });
        sec.appendChild(btn);
      }
      body.appendChild(sec);
    }
    const err = win.querySelector('.dshwp-win-err');
    err.textContent = busy ? '保存中…' : lastError;
  }

  /** 切换一个开关：先禁掉这一行（防连点），拿到宿主结果再重绘。 */
  async function toggle(key, value) {
    if (busy) return;
    busy = true;
    render();
    try {
      const next = await onChange(key, value);
      if (next) current = next;
      lastError = '';
    } catch (err) {
      lastError = `没保存上：${err && err.message ? err.message : err}`;
    } finally {
      busy = false;
      render();
    }
  }

  function onDocPointer(e) {
    if (!win || win.contains(e.target)) return;
    close();
  }
  function onKey(e) {
    if (e.key === 'Escape' && open) { e.stopPropagation(); close(); }
  }

  function place() {
    const pos = loadPos();
    if (pos) {
      win.style.left = pos.x + 'px';
      win.style.top = pos.y + 'px';
      win.style.right = 'auto';
      win.style.bottom = 'auto';
    } else {
      // 默认贴着右下角（饭碗上方），留 16px 呼吸
      win.style.right = '16px';
      win.style.bottom = '96px';
      win.style.left = 'auto';
      win.style.top = 'auto';
    }
  }

  function makeDraggable() {
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('.dshwp-win-x')) return;
      dragging = true;
      const r = win.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      win.style.left = r.left + 'px';
      win.style.top = r.top + 'px';
      win.style.right = 'auto';
      win.style.bottom = 'auto';
      bar.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
    });
    bar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const maxX = window.innerWidth - win.offsetWidth - 4;
      const maxY = window.innerHeight - win.offsetHeight - 4;
      const x = Math.min(Math.max(4, ox + e.clientX - sx), Math.max(4, maxX));
      const y = Math.min(Math.max(4, oy + e.clientY - sy), Math.max(4, maxY));
      win.style.left = x + 'px';
      win.style.top = y + 'px';
    });
    bar.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try { bar.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      savePos(parseInt(win.style.left, 10) || 0, parseInt(win.style.top, 10) || 0);
    });
  }

  function build() {
    backdrop = el('div', 'dshwp-win-backdrop');
    backdrop.addEventListener('pointerdown', onDocPointer, true);
    backdrop.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); }, true);

    win = el('div', 'dshwp-win');
    win.setAttribute('role', 'dialog');
    win.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
    win.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); }, true);

    bar = el('div', 'dshwp-win-bar');
    bar.appendChild(el('span', 'dshwp-win-title', '🐟 大肥鱼附加包'));
    if (version) bar.appendChild(el('span', 'dshwp-win-ver', 'v' + version));
    const x = el('button', 'dshwp-win-x', '×');
    x.type = 'button';
    x.title = '关闭（Esc）';
    x.addEventListener('click', () => close());
    bar.appendChild(x);

    win.appendChild(bar);
    win.appendChild(el('div', 'dshwp-win-body'));
    const foot = el('div', 'dshwp-win-foot');
    foot.appendChild(el('span', 'dshwp-win-err', ''));
    win.appendChild(foot);

    (document.body || document.documentElement).appendChild(backdrop);
    (document.body || document.documentElement).appendChild(win);
    place();
    makeDraggable();
  }

  function openWin() {
    if (open) return;
    if (!win) build();
    open = true;
    backdrop.style.display = 'block';
    win.style.display = 'block';
    render();
    document.addEventListener('keydown', onKey, true);
    // 打开时把上游菜单收起来（我们不改变它的状态，只摘掉"展开"这个类）
    try {
      document.querySelectorAll('.dshwv-menu-open').forEach((m) => m.classList.remove('dshwv-menu-open'));
    } catch { /* ignore */ }
  }

  function close() {
    if (!open) return;
    open = false;
    if (backdrop) backdrop.style.display = 'none';
    if (win) win.style.display = 'none';
    document.removeEventListener('keydown', onKey, true);
  }

  return {
    open: openWin,
    close,
    isOpen: () => open,
    /** 外部（其它窗口广播 / 校准后）同步设置 */
    update(next) { current = next; if (open) render(); },
  };
}
