/**
 * 右键菜单入口 —— 在大肥鱼自己的右键菜单里插一行「附加包 · 设置…」。
 *
 * 为什么插菜单而不是放一个常驻齿轮：用户明确要的是"在鲸鱼上右键就能找到"，
 * 常驻按钮会一直占着角落、还可能挡住饭碗。齿轮只做**兜底**（上游改结构时仍然能进设置）。
 *
 * 上游结构（v0.3.18 / v0.4.2 实测一致）：
 *   `.dshwv-menu` = 菜单根容器
 *      ├─ `.dshwv-menuview`（各行都收在里面）
 *      ├─ 用量子视图
 *      └─ 版本行
 *   显示/隐藏靠 `.dshwv-menu-open` 类；收起时由祖先 `pointer-events:none` 挡点击。
 *
 * 所以：插到 `.dshwv-menu` 的**第一个子节点**（最上面），菜单一展开就看得见；
 * 上游若把行整体重绘掉，MutationObserver + 定时器会把它补回去。
 */

const FALLBACK_DELAY_MS = 10000;

/**
 * 装菜单行。
 *
 * @param options.onOpen - 点这一行时调用（打开设置窗口）
 * @param options.delay  - 多久没找到菜单就出兜底齿轮（测试可调小）
 * @returns `{ destroy }`
 */
export function installMenuEntry({ onOpen, delay = FALLBACK_DELAY_MS } = {}) {
  let destroyed = false;
  let menu = null;
  let fallbackTimer = null;
  let gear = null;

  const row = document.createElement('div');
  row.className = 'dshwp-menu-row';
  row.setAttribute('role', 'button');
  row.tabIndex = 0;
  const icon = document.createElement('span');
  icon.className = 'dshwp-menu-ico';
  icon.textContent = '🐟';
  const label = document.createElement('span');
  label.className = 'dshwp-menu-label';
  label.textContent = '附加包 · 设置…';
  row.appendChild(icon);
  row.appendChild(label);

  function fire(e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    try { onOpen && onOpen(); } catch { /* 打开失败不能影响菜单本身 */ }
    // 顺手把上游菜单收起来（只摘"展开"类，不改任何其它状态）
    try { document.querySelectorAll('.dshwv-menu-open').forEach((m) => m.classList.remove('dshwv-menu-open')); } catch { /* ignore */ }
  }

  row.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
  row.addEventListener('click', fire);
  row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') fire(e); });

  /** 找到菜单并把行放进去（已在原位则什么都不做）。 */
  function ensure() {
    if (destroyed) return;
    const found = document.querySelector('.dshwv-menu');
    if (!found) return;
    if (found !== menu) menu = found;
    if (row.parentElement !== menu || menu.firstElementChild !== row) {
      try { menu.insertBefore(row, menu.firstElementChild); } catch { /* 上游结构异常就放弃这一轮 */ }
    }
    if (gear) { gear.remove(); gear = null; }
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
  }

  /** 兜底：一直没找到菜单时，右下角挂一个小齿轮（点开同一窗口）。 */
  function showGear() {
    if (destroyed || gear) return;
    gear = document.createElement('button');
    gear.type = 'button';
    gear.className = 'dshwp-gear';
    gear.title = '大肥鱼附加包 · 设置';
    gear.textContent = '⚙';
    gear.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); fire(e); });
    gear.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
    (document.body || document.documentElement).appendChild(gear);
    if (menu) ensure();   // 万一菜单随后出现，把齿轮摘掉
  }

  // 上游重绘菜单行时会整块替换 innerHTML → 我们的行被删掉；观察 + 低速轮询双保险
  let mo = null;
  try {
    mo = new MutationObserver(() => { ensure(); });
    mo.observe(document.body, { childList: true, subtree: true });
  } catch { /* 没有 MutationObserver 就只靠定时器 */ }
  const timer = setInterval(ensure, 1500);
  ensure();
  fallbackTimer = setTimeout(() => { if (!menu) showGear(); }, delay);

  return {
    destroy() {
      destroyed = true;
      try { mo && mo.disconnect(); } catch { /* ignore */ }
      clearInterval(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      try { row.remove(); } catch { /* ignore */ }
      try { gear && gear.remove(); } catch { /* ignore */ }
      gear = null;
    },
  };
}
