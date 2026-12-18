import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFileAnalytics } from '../src/analytics-file.js';

const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const event = (overrides = {}) => ({
  eventId: id('1'), conversationId: id('2'), time: Date.parse('2026-09-24T10:00:00Z'), ip: '2001:db8::42',
  stage: 'options', status: 'success', durationMs: 12, question: '如何安排今天？', category: '日常', style: 'gentle', supplements: [], ...overrides,
});

test('问答事件分块完整还原、重复 eventId 幂等并支持筛选分页', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'answer-conversations-')); const path = join(dir, 'analytics.json');
  try {
    const store = createFileAnalytics(path);
    await store.record({ id: '2001:db8::42', page: '/', device: '桌面', browser: 'Chrome', source: '直接访问', country: 'CN', time: Date.now() });
    await store.recordConversation(event({ solution: '方案'.repeat(30_000) }));
    await store.recordConversation(event({ solution: 'ignored duplicate' }));
    await store.recordConversation(event({ eventId: id('3'), stage: 'follow-up', followUp: '可以换一种方式吗？', solution: '另一种方案' }));
    const listed = await store.listConversations({ days: 7, search: '换一种', page: 1, pageSize: 1 });
    assert.equal(listed.total, 1); assert.equal(listed.summary.eventCount, 2); assert.equal(listed.conversations[0].eventCount, 2);
    const detail = await store.conversationDetail(id('2'));
    assert.equal(detail.events.length, 2); assert.equal(detail.events[0].solution.length, 60_000); assert.equal(detail.events[1].followUp, '可以换一种方式吗？');
    const rows = JSON.parse(await readFile(path, 'utf8'));
    assert.ok(rows.some(([key]) => key.startsWith('v:'))); assert.ok(rows.some(([key]) => key.startsWith('q:')));
  } finally { try { await unlink(path); } catch {} try { await rmdir(dir); } catch {} }
});

test('失败事件按枚举保存，过期事件按 UTC 日期清理且不被后续事件续期', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'answer-conversations-')); const path = join(dir, 'analytics.json');
  try {
    const store = createFileAnalytics(path);
    await store.recordConversation(event({ eventId: id('4'), time: Date.parse('2026-08-01T00:00:00Z'), status: 'failed', failureStage: 'decide', failureCode: 'decision_failed' }));
    await store.recordConversation(event({ eventId: id('5'), time: Date.parse('2026-09-24T00:00:00Z'), status: 'success' }));
    await store.prune();
    assert.equal((await store.listConversations({ days: 30 })).summary.eventCount, 1);
  } finally { try { await unlink(path); } catch {} try { await rmdir(dir); } catch {} }
});
