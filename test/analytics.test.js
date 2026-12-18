import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/app.js';
import { visitFromRequest, updateVisitor, analyticsSummary, analyticsDayKey, isExpiredAnalytics, VisitAnalytics } from '../src/analytics.js';
import { createFileAnalytics } from '../src/analytics-file.js';
import worker from '../worker.js';

const token = 'test-admin-token-at-least-32-characters';
const now = Date.parse('2026-09-24T10:00:00Z');
const visit = (overrides = {}) => ({ id: '2001:db8::42', page: '/', device: '桌面', browser: 'Chrome', country: 'CN', source: '直接访问', time: now, ...overrides });

test('统计保留完整 IP，但丢弃 URL 查询、来源路径、UA 原文及提问请求体', async () => {
  const request = new Request('https://example.test/?question=private-question', { headers: { 'user-agent': 'Chrome private-question', referer: 'https://google.com/search?q=private-question', 'x-forwarded-for': 'forged' } });
  const result = await visitFromRequest(request, { ip: '2001:db8::42', country: 'CN', now });
  assert.deepEqual(result, visit({ source: 'google.com' }));
  assert.equal(JSON.stringify(result).includes('private-question'), false);
  for (const path of ['/api/book/options', '/admin.html', '/admin', '/styles.css', '/unknown']) {
    assert.equal(await visitFromRequest(new Request(`https://example.test${path}`), { ip: '1.2.3.4' }), null);
  }
  assert.equal(await visitFromRequest(new Request('https://example.test/', { method: 'POST', body: 'private-question' }), { ip: '1.2.3.4' }), null);
});

test('汇总跨日 IP 去重、累计访问量、活跃访客和完整日期趋势', () => {
  const entries = new Map();
  for (const item of [visit({ time: now - 86400000 }), visit(), visit(), visit({ id: '192.0.2.2', time: now - 600000 })]) {
    const key = analyticsDayKey(item); entries.set(key, updateVisitor(entries.get(key), item));
  }
  const result = analyticsSummary(entries, 7, now);
  assert.deepEqual(result.summary, { pageViews: 4, uniqueVisitors: 2, activeVisitors: 1 });
  assert.equal(result.visitors[0].visits, 3);
  assert.equal(result.trend.length, 7);
  assert.equal(result.trend.at(-1).uniqueVisitors, 2);
  assert.equal(result.pages[0].count, 4);
  assert.equal(isExpiredAnalytics('v:2026-08-25:any', now), true);
  assert.equal(isExpiredAnalytics('v:2026-08-26:any', now), false);
});

test('管理员接口默认关闭，错误令牌不可读，成功响应禁止缓存', async () => {
  let calls = 0;
  const analytics = { summary: async (days) => { calls++; return { days }; } };
  const app = createApp({ adminToken: token, analytics });
  const request = (suffix = '', auth = '') => new Request(`http://localhost/api/admin/analytics${suffix}`, { headers: { Authorization: auth } });
  assert.equal((await createApp({ analytics }).fetch(request())).status, 503);
  assert.equal((await app.fetch(request())).status, 401);
  assert.equal((await app.fetch(request('', 'Bearer wrong'))).status, 401);
  assert.equal(calls, 0);
  assert.equal((await app.fetch(request('?days=100', `Bearer ${token}`))).status, 400);
  const response = await app.fetch(request('?days=14', `Bearer ${token}`));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { ok: true, days: 14 });
});

test('本地并发写入不丢计数，重建存储后仍可读取且过期数据被清理', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'answer-analytics-'));
  const path = join(directory, 'analytics.json');
  try {
    const store = createFileAnalytics(path);
    await Promise.all(Array.from({ length: 12 }, () => store.record(visit({ time: Date.now() }))));
    assert.equal((await createFileAnalytics(path).summary(7)).summary.pageViews, 12);
    await store.record(visit({ time: Date.now() - 40 * 86400000 }));
    await store.prune();
    assert.equal(JSON.parse(await readFile(path, 'utf8')).length, 1);
  } finally {
    await unlink(path);
    await rmdir(directory);
  }
});

test('Worker 仅计数成功 HTML，信任 Cloudflare IP，API 与后台不采集', async () => {
  const rows = []; const pending = [];
  const env = { ADMIN_TOKEN: token, ASSETS: { fetch: async () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }) }, VISIT_ANALYTICS: { idFromName: (name) => name, get: () => ({ fetch: async (_, init) => { rows.push(JSON.parse(init.body)); return Response.json({ ok: true }); } }) } };
  const context = { waitUntil: (task) => pending.push(task) };
  for (const path of ['/', '/admin.html', '/styles.css', '/api/status']) await worker.fetch(new Request(`https://example.test${path}`, { headers: { 'CF-Connecting-IP': '192.0.2.3', 'X-Forwarded-For': 'forged' } }), env, context);
  await Promise.all(pending);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, '192.0.2.3');
});

test('Durable Object 统计持久化并通过定时任务清理过期记录', async () => {
  const data = new Map(); let alarm = null;
  const storage = { get: async (key) => data.get(key), put: async (key, value) => data.set(key, value), delete: async (key) => data.delete(key), getAlarm: async () => alarm, setAlarm: async (time) => { alarm = time; }, list: async ({ prefix, start, end }) => new Map([...data].filter(([key]) => key.startsWith(prefix) && (!start || key >= start) && (!end || key < end))), transaction: async (fn) => fn(storage) };
  const object = new VisitAnalytics({ storage });
  for (const time of [Date.now(), Date.now() - 40 * 86400000]) await object.fetch(new Request('https://internal/', { method: 'POST', body: JSON.stringify(visit({ time })) }));
  const result = await (await object.fetch(new Request('https://internal/?days=7'))).json();
  assert.equal(result.summary.pageViews, 1);
  await object.alarm();
  assert.equal(data.size, 1);
  assert.ok(alarm > Date.now());
});
