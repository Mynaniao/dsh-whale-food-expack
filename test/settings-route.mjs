/**
 * `/settings.json` 路由自测：直接调处理器，不起 DSH、不联网、不碰真实 ~/.dsh。
 * 跑法：node test/settings-route.mjs
 */
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSettingsHandler } from '../lib/index.js';
import { createSettingsStore } from '../lib/settings.js';
import { defaultSettings, FEATURE_KEYS } from '../assets/features.mjs';

let passed = 0;
const groups = [];
async function check(title, fn) {
  try { await fn(); passed++; }
  catch (err) { console.error(`\n✗ ${title}\n  ${err.message}`); process.exitCode = 1; }
}

const tmp = await mkdtemp(join(tmpdir(), 'dshwf-route-'));
const file = join(tmp, 'settings.json');
const handler = createSettingsHandler(createSettingsStore({ file }));

/** 极简 res：只记录 writeHead/end（够断言状态码与响应体）。 */
function makeRes() {
  return {
    status: 0, headers: {}, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
    end(body) { this.body = body == null ? '' : String(body); },
  };
}

/** 极简 req：Readable + method。 */
function makeReq(method, body) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  stream.method = method;
  return stream;
}

const call = async (method, body) => {
  const res = makeRes();
  await handler(makeReq(method, body), res);
  return res;
};

// ---------- 读 ----------
groups.push('读设置');
await check('GET → 200 且是完整设置（11 个开关）', async () => {
  const r = await call('GET');
  assert.equal(r.status, 200);
  const s = JSON.parse(r.body);
  assert.deepEqual(s, defaultSettings());
  for (const k of FEATURE_KEYS) {
    const [g, id] = k.split('.');
    assert.equal(typeof s[g][id], 'boolean');
  }
});
await check('响应头：必须 no-store（否则改完开关刷新还是旧的）', async () => {
  const r = await call('GET');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.headers['content-type'], /application\/json/);
});
await check('HEAD 也走读路径（不读 body，但状态码要 200）', async () => {
  const r = await call('HEAD');
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).v, 3);
});

// ---------- 写 ----------
groups.push('写设置');
await check('POST 合法局部 → 200，只改那一项', async () => {
  const r = await call('POST', JSON.stringify({ food: { bowl: false } }));
  assert.equal(r.status, 200);
  const s = JSON.parse(r.body);
  assert.equal(s.food.bowl, false);
  assert.equal(s.reaction.typing, true, '没提到的项不能被改');
  const again = await call('GET');
  assert.equal(JSON.parse(again.body).food.bowl, false, '写要真的落盘');
});
await check('POST 未知键被静默丢弃（不 500、不写坏文件）', async () => {
  const r = await call('POST', JSON.stringify({ food: { nope: true }, evil: { x: 1 } }));
  assert.equal(r.status, 200);
  const s = JSON.parse(r.body);
  assert.equal('nope' in s.food, false);
  assert.equal('evil' in s, false);
});
await check('POST 非布尔值被忽略（字符串 "false" 不会把开关关掉）', async () => {
  const r = await call('POST', JSON.stringify({ food: { bowl: 'false' } }));
  const s = JSON.parse(r.body);
  assert.equal(s.food.bowl, false, '此时上一项测试已把它关掉了');
  const r2 = await call('POST', JSON.stringify({ food: { bowl: 'true' } }));
  assert.equal(JSON.parse(r2.body).food.bowl, false, '字符串不能打开');
});
await check('POST 空 body 视为无改动', async () => {
  const before = JSON.parse((await call('GET')).body);
  const r = await call('POST', '');
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), before);
});

// ---------- 错误路径 ----------
groups.push('错误路径');
await check('非法 JSON → 400 + error（绝不能 500）', async () => {
  const r = await call('POST', '{ "food": ');
  assert.equal(r.status, 400);
  assert.equal(JSON.parse(r.body).error, 'invalid json');
});
await check('超过 4 KB → 413', async () => {
  const big = '{"food":{"bowl":' + ' '.repeat(5000) + 'true}}';
  assert.ok(big.length > 4096);
  const r = await call('POST', big);
  assert.equal(r.status, 413);
  assert.equal(JSON.parse(r.body).error, 'body too large');
});
await check('PUT / DELETE → 405', async () => {
  for (const m of ['PUT', 'DELETE']) {
    const r = await call(m);
    assert.equal(r.status, 405, `${m} 应 405`);
  }
});
await check('OPTIONS → 204（预检）', async () => {
  const r = await call('OPTIONS');
  assert.equal(r.status, 204);
});

// ---------- 设置文件坏掉时的韧性 ----------
groups.push('坏文件韧性');
await check('设置文件是垃圾内容时，GET 仍 200 且回落默认值', async () => {
  const bad = join(tmp, 'bad');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(bad, '\u0000not json', 'utf8');
  const h = createSettingsHandler(createSettingsStore({ file: bad }));
  const r = makeRes();
  await h(makeReq('GET'), r);
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), defaultSettings());
});

await rm(tmp, { recursive: true, force: true });

console.log(`\n✓ 设置路由：${passed} 项通过（${groups.length} 组）`);
