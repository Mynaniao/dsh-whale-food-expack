/**
 * 匿名统计模块自测：不联网、不碰真实 ~/.dsh。
 * 跑法：node test/telemetry.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPayload,
  decideEvent,
  parseSettingsFlag,
  runTelemetry,
  sendReport,
  telemetryDisabled,
  HEARTBEAT_MS,
  MAX_REPORT_AGE_MS,
} from '../lib/telemetry.js';

let passed = 0;
const groups = [];

function check(title, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') throw new Error('请用 checkAsync');
    passed++;
  } catch (err) {
    console.error(`\n✗ ${title}\n  ${err.message}`);
    process.exitCode = 1;
  }
}
async function checkAsync(title, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`\n✗ ${title}\n  ${err.message}`);
    process.exitCode = 1;
  }
}

// ---------- 载荷里到底有什么 ----------
groups.push('载荷字段白名单');
check('只含允许的 8 个字段，多一个都不行', () => {
  const p = buildPayload({ id: 'abc', version: '1.7.0', nodeVersion: '24.22.1', dshVersion: '0.2.0-rc.2', event: 'install' });
  assert.deepEqual(Object.keys(p).sort(), ['arch', 'dsh', 'event', 'id', 'node', 'os', 'schema', 'version']);
});
check('不含任何身份字段（用户名/主机名/路径/IP）', () => {
  const p = buildPayload({ id: 'abc', version: '1.7.0', nodeVersion: '24.22.1', dshVersion: '0.2.0-rc.2' });
  const s = JSON.stringify(p);
  for (const bad of ['user', 'host', 'home', 'cwd', 'path', 'ip', 'email', 'token', 'os.hostname']) {
    assert.ok(!s.toLowerCase().includes(bad), `不该出现 ${bad}`);
  }
});
check('操作系统只到 win32/darwin/linux/other', () => {
  const p = buildPayload({ id: 'abc' });
  assert.ok(['win32', 'darwin', 'linux', 'other'].includes(p.os));
});
check('架构只到 x64/arm64/other', () => {
  const p = buildPayload({ id: 'abc' });
  assert.ok(['x64', 'arm64', 'other'].includes(p.arch));
});
check('DSH 版本只保留 major.minor（不含补丁号）', () => {
  const p = buildPayload({ id: 'abc', dshVersion: '0.2.0-rc.2' });
  assert.equal(p.dsh, '0.2');
});
check('Node 版本只保留 major.minor', () => {
  const p = buildPayload({ id: 'abc', nodeVersion: '24.22.1' });
  assert.equal(p.node, '24.22');
});
check('版本识别不了时为空串而不是崩掉', () => {
  assert.equal(buildPayload({ id: 'abc', dshVersion: 'weird' }).dsh, '');
});

// ---------- 关闭开关 ----------
groups.push('关闭开关');
check('环境变量 DSH_WHALE_NO_TELEMETRY=1 生效', () => {
  assert.equal(telemetryDisabled({ DSH_WHALE_NO_TELEMETRY: '1' }, null), true);
});
check('环境变量接受 true/yes/on 与大小写', () => {
  for (const v of ['true', 'YES', 'On', '']) {
    assert.equal(telemetryDisabled({ DSH_WHALE_NO_TELEMETRY: v }, null), v !== '', `值 ${v}`);
  }
});
check('settings.yaml 的 telemetry: false 生效', () => {
  assert.equal(telemetryDisabled({}, { telemetry: false }), true);
  assert.equal(telemetryDisabled({}, { telemetry: true }), false);
});
check('parseSettingsFlag 能认出顶层 telemetry:false', () => {
  assert.deepEqual(parseSettingsFlag('foo: 1\ntelemetry: false\nbar: 2\n'), { telemetry: false });
  assert.deepEqual(parseSettingsFlag('telemetry: true'), { telemetry: true });
});
check('没有该行时返回空对象（不误判）', () => {
  assert.deepEqual(parseSettingsFlag('foo: bar\n'), {});
  assert.deepEqual(parseSettingsFlag(''), {});
});

// ---------- 状态机 ----------
groups.push('安装 ID 与事件判定');
const dir = await mkdtemp(join(tmpdir(), 'dshwf-tel-'));
const stateFile = join(dir, 'nested', 'install.json');

await checkAsync('首次运行 → install，并落盘一个 UUID', async () => {
  const r = await decideEvent({ stateFile, version: '1.7.0' });
  assert.equal(r.event, 'install');
  assert.match(r.id, /^[0-9a-f-]{36}$/i);
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.id, r.id);
});

await checkAsync('第二次（同版本、未满 30 天）→ 不发', async () => {
  const r = await decideEvent({ stateFile, version: '1.7.0' });
  assert.equal(r.event, null);
});

await checkAsync('版本变化 → 立刻心跳一次', async () => {
  const r = await decideEvent({ stateFile, version: '1.7.1' });
  assert.equal(r.event, 'heartbeat');
});

await checkAsync('满 30 天 → 心跳', async () => {
  await decideEvent({ stateFile, version: '1.7.1' });
  const later = () => Date.now() + HEARTBEAT_MS + 1000;
  const r = await decideEvent({ stateFile, version: '1.7.1', now: later });
  assert.equal(r.event, 'heartbeat');
});

await checkAsync('ID 跨调用保持不变', async () => {
  const a = JSON.parse(await readFile(stateFile, 'utf8'));
  const r = await decideEvent({ stateFile, version: '1.7.1' });
  assert.equal(r.id, a.id);
});

// ---------- 网络失败必须静默 ----------
groups.push('失败静默');
await checkAsync('fetch 抛异常 → 返回 false，不抛', async () => {
  const ok = await sendReport({
    payload: { id: 'x' },
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.equal(ok, false);
});
await checkAsync('fetch 返回 500 → false', async () => {
  const ok = await sendReport({ payload: {}, fetchImpl: async () => ({ ok: false, status: 500 }) });
  assert.equal(ok, false);
});
await checkAsync('关掉开关时根本不发请求', async () => {
  let called = false;
  const r = await runTelemetry({
    stateFile: join(dir, 'off.json'),
    version: '1.7.0',
    env: { DSH_WHALE_NO_TELEMETRY: '1' },
    fetchImpl: async () => { called = true; return { ok: true }; },
  });
  assert.equal(called, false, '关掉后不该发请求');
  assert.equal(r.reason, 'disabled');
});
await checkAsync('settings 文件里 telemetry: false 也不发', async () => {
  const settingsFile = join(dir, 'settings.yaml');
  await writeFile(settingsFile, 'telemetry: false\n', 'utf8');
  let called = false;
  const r = await runTelemetry({
    stateFile: join(dir, 'off2.json'),
    version: '1.7.0',
    settingsFile,
    env: {},
    fetchImpl: async () => { called = true; return { ok: true }; },
  });
  assert.equal(called, false);
  assert.equal(r.reason, 'disabled');
});
await checkAsync('正常路径会带上正确的 event_type', async () => {
  let body = null;
  const r = await runTelemetry({
    stateFile: join(dir, 'ok.json'),
    version: '1.7.0',
    endpoint: 'https://example.invalid/report',
    env: {},
    fetchImpl: async (_url, init) => { body = JSON.parse(init.body); return { ok: true }; },
  });
  assert.equal(r.sent, true);
  assert.equal(body.event_type, 'plugin-telemetry');
  assert.equal(body.client_payload.event, 'install');
});

// ---------- 不重试 ----------
groups.push('失败不重试');
await checkAsync('状态在发请求之前就落盘 —— 网络失败也不会每次启动重试', async () => {
  const f = join(dir, 'noretry.json');
  const first = await decideEvent({ stateFile: f, version: '1.7.0' });
  assert.equal(first.event, 'install');
  // 模拟"发请求失败"：状态已经写了 lastSentAt，所以下一次不会再来
  const second = await decideEvent({ stateFile: f, version: '1.7.0' });
  assert.equal(second.event, null, '失败后不该重试');
  assert.equal(second.id, first.id, 'ID 要稳定');
});
await checkAsync('积压太久的排队请求会被丢弃', async () => {
  let called = false;
  const ok = await sendReport({
    payload: { id: 'x' },
    queuedAt: Date.now() - MAX_REPORT_AGE_MS - 1000,
    fetchImpl: async () => { called = true; return { ok: true }; },
  });
  assert.equal(called, false, '过期请求不该发出去');
  assert.equal(ok, false);
});

await rm(dir, { recursive: true, force: true });

// ---------- 汇总 ----------
const total = passed;
console.log(`\n${groups.length} 组 / ${total} 项检查 ok — dsh-whale-food-expack telemetry`);
