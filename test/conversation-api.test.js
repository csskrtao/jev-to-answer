import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

const adminToken = 'integration-admin-token-at-least-32-characters';
const conversationId = '11111111-1111-4111-8111-111111111111';
const versionId = '22222222-2222-4222-8222-222222222222';
const makePost = (path, body) => new Request(`http://localhost${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('业务接口记录问答事件，管理员列表和详情只返回受保护内容', async () => {
  const events = [];
  const bookService = {
    options: async () => ({ kind: 'direct', intent: 'fact', question: '天气如何？', supplements: [], title: '查看天气', answer: '请查看当地天气预报。' }),
    decide: async () => ({ choiceId: 'a', probabilities: { a: 1 }, explanation: '选择 A。' }),
    followUp: async () => '补充方案。',
    rewrite: async () => ({ style: 'gentle', answer: '重写方案。' }),
  };
  const analytics = {
    recordConversation: async (event) => events.push(structuredClone(event)),
    listConversations: async () => ({ conversations: [{ conversationId, question: '天气如何？' }], total: 1, page: 1, pageSize: 20, summary: { totalConversations: 1, failedConversations: 0, eventCount: events.length } }),
    conversationDetail: async (id) => id === conversationId ? { conversationId, events } : null,
  };
  const app = createApp({ adminToken, analytics, recordConversation: analytics.recordConversation, getClientIp: () => '2001:db8::10', readConfig: async () => ({ llm: { apiKey: 'x', baseURL: 'https://example.test', model: 'm' }, jev: { provider: 'vercel', vercel: { apiKey: 'x' } } }), bookService });
  const body = { conversationId, versionId, question: '天气如何？', category: '日常小事', style: 'gentle' };
  const generated = await app.fetch(makePost('/api/book/options', body));
  assert.equal(generated.status, 200);
  assert.equal(events[0].status, 'success');
  assert.equal(events[0].ip, '2001:db8::10');
  assert.equal(events[0].solution, '请查看当地天气预报。');
  const unauthorized = await app.fetch(new Request('http://localhost/api/admin/conversations?days=7'));
  assert.equal(unauthorized.status, 401);
  const listed = await app.fetch(new Request('http://localhost/api/admin/conversations?days=7', { headers: { Authorization: `Bearer ${adminToken}` } }));
  assert.deepEqual((await listed.json()).conversations[0].conversationId, conversationId);
  const detail = await app.fetch(new Request(`http://localhost/api/admin/conversations/${conversationId}`, { headers: { Authorization: `Bearer ${adminToken}` } }));
  assert.equal((await detail.json()).conversation.events.length, 1);
  assert.equal((await app.fetch(new Request('http://localhost/api/admin/conversations/not-a-uuid', { headers: { Authorization: `Bearer ${adminToken}` } }))).status, 404);
});

test('无有效会话 ID 的旧客户端不会把请求正文写入问答统计', async () => {
  let calls = 0;
  const app = createApp({ recordConversation: async () => { calls++; }, readConfig: async () => ({ llm: { apiKey: 'x', baseURL: 'https://example.test', model: 'm' }, jev: { provider: 'vercel', vercel: { apiKey: 'x' } } }), bookService: { options: async () => ({ kind: 'direct', intent: 'fact', question: '问题', supplements: [], title: '回答', answer: '方案' }) } });
  const response = await app.fetch(makePost('/api/book/options', { question: '问题', apiKey: 'do-not-store', style: 'gentle' }));
  assert.equal(response.status, 400);
  assert.equal(calls, 0);
});
