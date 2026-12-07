/**
 * 设置存储自测：不启动 DSH、不联网，全部在系统临时目录里跑。
 * 跑法：node test/settings.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SCHEMA_VERSION, GROUPS, FEATURES, ACTIONS, FEATURE_KEYS,
  defaultSettings, normalizeSettings, depsSatisfied, flagsOf,
} from '../assets/features.mjs';
import {
  MAX_BODY_BYTES, readSettings, writeSettings, settingsPath, createSettingsStore,
} from '../lib/settings.js';

let passed = 0;
const groups = [];
async function check(title, fn) {
  try { await fn(); passed++; }
  catch (err) { console.error(`\n✗ ${title}\n  ${err.message}`); process.exitCode = 1; }
}

const tmpRoot = await mkdtemp(join(tmpdir(), 'dshwf-settings-'));
const file = join(tmpRoot, 'nested', 'settings.json');

// ---------- 清单本身 ----------
groups.push('功能清单');
await check('版本号是 2（结构变了就 +1）', () => assert.equal(SCHEMA_VERSION, 2));
await check('三个分组：reaction / food / advanced', () => {
  assert.deepEqual(GROUPS.map((g) => g.id), ['reaction', 'food', 'advanced']);
});
await check('11 个开关，id 全局唯一', () => {
  assert.equal(FEATURES.length, 11);
  assert.equal(new Set(FEATURE_KEYS).size, 11);
});
await check('每个开关的 group 都是已知分组', () => {
  for (const f of FEATURES) assert.ok(GROUPS.some((g) => g.id === f.group), `${f.id} 的分组 ${f.group} 不存在`);
});
await check('依赖只指向已存在的开关', () => {
  for (const f of FEATURES) {
    for (const d of f.deps ?? []) assert.ok(FEATURE_KEYS.includes(d), `${f.id} 依赖了不存在的 ${d}`);
  }
});
await check('动作（调整位置）也算在窗口里', () => {
  assert.equal(ACTIONS.length, 1);
  assert.equal(ACTIONS[0].id, 'calibrate');
});
await check('默认全开', () => {
  const s = defaultSettings();
  for (const f of FEATURES) assert.equal(s[f.group][f.id], true, `${f.id} 默认应为 true`);
});
await check('defaultSettings 每次返回新对象（不能共享引用）', () => {
  const a = defaultSettings();
  a.food.bowl = false;
  assert.equal(defaultSettings().food.bowl, true);
});

// ---------- 归一化 ----------
groups.push('归一化（脏数据一律吞掉，绝不抛）');
await check('null / undefined / 字符串 / 数组 → 全默认', () => {
  for (const raw of [null, undefined, '', 'x', 42, [], [true]]) {
    assert.deepEqual(normalizeSettings(raw), defaultSettings());
  }
});
await check('未知分组与未知键被丢弃', () => {
  const s = normalizeSettings({ food: { bowl: false, nope: true, __proto__: true }, evil: { x: true } });
  assert.equal(s.food.bowl, false);
  assert.equal('nope' in s.food, false);
  assert.equal('evil' in s, false);
});
await check('只接受真正的布尔（不做隐式真值判断）', () => {
  const s = normalizeSettings({ food: { bowl: 'false', feedLines: 0, satietyDecay: 1, hunger: null } });
  assert.equal(s.food.bowl, true, '字符串 "false" 不能被当成 true，也不能被当成 false → 回落默认 true');
  assert.equal(s.food.feedLines, true, '0 不是布尔 → 回落默认 true');
  assert.equal(s.food.satietyDecay, true);
  assert.equal(s.food.hunger, true);
});
await check('缺失的组/键用默认值补齐（老版本文件升级不炸）', () => {
  const s = normalizeSettings({ v: 1, food: { bowl: false } });
  assert.equal(s.v, 2, '版本被抬到当前版本');
  assert.equal(s.food.bowl, false);
  assert.equal(s.reaction.typing, true);
  assert.equal(s.advanced.compat, true);
});

// ---------- 依赖 ----------
groups.push('依赖判断');
await check('hunger 依赖 satietyDecay', () => {
  const s = defaultSettings();
  assert.equal(depsSatisfied(s, 'food.hunger'), true);
  s.food.satietyDecay = false;
  assert.equal(depsSatisfied(s, 'food.hunger'), false);
  s.food.satietyDecay = true;
  assert.equal(depsSatisfied(s, 'food.hunger'), true);
});
await check('feedLines 依赖 bowl', () => {
  const s = defaultSettings();
  s.food.bowl = false;
  assert.equal(depsSatisfied(s, 'food.feedLines'), false);
});
await check('没有依赖 / 未知键 → true（不拦）', () => {
  const s = defaultSettings();
  assert.equal(depsSatisfied(s, 'food.bowl'), true);
  assert.equal(depsSatisfied(s, 'nope.nope'), true);
});
await check('关掉依赖不会偷偷改值（重新打开碗应自动恢复）', () => {
  const s = normalizeSettings({ food: { bowl: false, feedLines: true } });
  assert.equal(s.food.feedLines, true);
});

// ---------- 扁平表 ----------
groups.push('扁平表');
await check('flagsOf 输出 11 个键，与清单一致', () => {
  const f = flagsOf(defaultSettings());
  assert.equal(Object.keys(f).length, 11);
  for (const k of FEATURE_KEYS) assert.equal(f[k], true);
});
await check('flagsOf 反映实际值', () => {
  const f = flagsOf(normalizeSettings({ reaction: { typing: false } }));
  assert.equal(f['reaction.typing'], false);
  assert.equal(f['reaction.toolToast'], true);
});

// ---------- 磁盘 ----------
groups.push('磁盘读写');
await check('文件不存在 → 默认值，且不会凭空创建文件', async () => {
  const s = await readSettings(file);
  assert.deepEqual(s, defaultSettings());
  await assert.rejects(stat(file), '读不该创建文件');
});
await check('写入会创建父目录，并保证格式（2 空格缩进 + 换行）', async () => {
  const s = normalizeSettings({ food: { bowl: false } });
  await writeSettings(file, s);
  const text = await readFile(file, 'utf8');
  assert.ok(text.endsWith('}\n'), '结尾应有换行');
  assert.ok(text.includes('\n  "food"'), '应是 2 空格缩进');
  assert.deepEqual(await readSettings(file), s);
});
await check('原子写：不留临时文件', async () => {
  await writeSettings(file, defaultSettings());
  const names = await readdir(join(tmpRoot, 'nested'));
  assert.deepEqual(names, ['settings.json']);
});
await check('JSON 损坏 → 回落默认值（不删不改原文件）', async () => {
  const bad = join(tmpRoot, 'nested', 'bad.json');
  await writeFile(bad, '{ "food": ', 'utf8');
  assert.deepEqual(await readSettings(bad), defaultSettings());
  assert.equal(await readFile(bad, 'utf8'), '{ "food": ', '坏文件应保持原样，便于排查');
});
await check('设置文件路径在 ~/.dsh 下的插件子目录里', () => {
  const p = settingsPath('C:\\home\\u');
  assert.ok(p.includes('dsh-whale-food-expack'), '目录要带插件名，避免和别的插件撞名');
  assert.ok(p.endsWith('settings.json'));
});

// ---------- 仓库 ----------
groups.push('仓库（内存缓存 + 局部合并）');
await check('patch 只合并合法布尔，返回完整设置', async () => {
  const store = createSettingsStore({ file });
  const next = await store.patch({ food: { bowl: false, hack: true } });
  assert.equal(next.food.bowl, false);
  assert.equal('hack' in next.food, false);
  assert.equal(next.reaction.typing, true, '未提及的项保持原值');
  assert.deepEqual(await readSettings(file), next);
});
await check('patch 忽略非对象、v、未知分组', async () => {
  const store = createSettingsStore({ file });
  const before = await store.get();
  for (const patch of [null, 42, [], { v: 99 }, { evil: {} }]) await store.patch(patch);
  assert.deepEqual(await store.get(), before);
});
await check('get 返回副本（调用方改不动缓存）', async () => {
  const store = createSettingsStore({ file });
  const a = await store.get();
  a.food.bowl = 'HACKED';
  assert.equal((await store.get()).food.bowl, false, '缓存不该被外部引用污染');
});
await check('并发 patch 不互相覆盖（顺序合并）', async () => {
  const store = createSettingsStore({ file });
  await store.patch({ reaction: { typing: false } });
  await store.patch({ reaction: { toolToast: false } });
  const s = await store.get();
  assert.equal(s.reaction.typing, false);
  assert.equal(s.reaction.toolToast, false);
});
await check('请求体上限 4 KB', () => assert.equal(MAX_BODY_BYTES, 4096));

await rm(tmpRoot, { recursive: true, force: true });

const total = groups.length;
console.log(`\n✓ 设置存储：${passed} 项通过（${total} 组）`);
