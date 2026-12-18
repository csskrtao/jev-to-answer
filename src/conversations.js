// 问答统计的纯数据层：v: 访问记录与 q: 问答事件严格分开。
// 每个事件单独保存，正文按 UTF-8 字节分块，避免 Durable Object 单值大小限制。
export const CONVERSATION_RETENTION_DAYS = 30;
export const CONVERSATION_CHUNK_BYTES = 32 * 1024;
const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAGES = new Set(['options', 'decide', 'follow-up', 'rewrite']);
const STATUSES = new Set(['success', 'failed']);
const FAILURE_STAGES = new Set(['options', 'decide', 'follow-up', 'rewrite', 'validation']);
export const FAILURE_CODES = new Set([
  'validation_failed', 'options_failed', 'decision_failed', 'explanation_failed',
  'follow_up_failed', 'rewrite_failed', 'configuration_unavailable',
  'quota_exceeded', 'timeout', 'unavailable',
]);

const date = (time) => new Date(time).toISOString().slice(0, 10);
const cutoff = (now) => date(now - (CONVERSATION_RETENTION_DAYS - 1) * DAY);
const assertString = (value, name, max, optional = false) => {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string' || value.length > max) throw Object.assign(new Error(`${name}格式无效`), { status: 400 });
  return value;
};
const cloneJson = (value, name) => {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); }
  catch { throw Object.assign(new Error(`${name}格式无效`), { status: 400 }); }
};

/** 只接受业务层已校验的数据，并再次筛选写入统计的字段。 */
export function normalizeConversationEvent(input) {
  if (!input || typeof input !== 'object') throw Object.assign(new Error('问答事件格式无效'), { status: 400 });
  const eventId = assertString(input.eventId, 'eventId', 64)?.toLowerCase();
  const conversationId = assertString(input.conversationId, 'conversationId', 64)?.toLowerCase();
  if (!UUID.test(eventId) || !UUID.test(conversationId)) throw Object.assign(new Error('会话标识格式无效'), { status: 400 });
  if (!Number.isFinite(input.time)) throw Object.assign(new Error('事件时间无效'), { status: 400 });
  const durationMs = input.durationMs === undefined ? 0 : input.durationMs;
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 86_400_000) throw Object.assign(new Error('生成耗时无效'), { status: 400 });
  for (const key of ['versionId', 'parentVersionId']) if (input[key] !== undefined && (!UUID_V4.test(input[key]))) throw Object.assign(new Error('版本标识格式无效'), { status: 400 });
  if (!STAGES.has(input.stage) || !STATUSES.has(input.status)) throw Object.assign(new Error('事件阶段或状态无效'), { status: 400 });
  if (input.failureStage !== undefined && !FAILURE_STAGES.has(input.failureStage)) throw Object.assign(new Error('失败阶段无效'), { status: 400 });
  // 未识别的失败代码直接丢弃，避免把模型/上游原始错误写进统计；阶段仍保留用于后台定位。
  const safeFailureCode = input.failureCode !== undefined && FAILURE_CODES.has(input.failureCode) ? input.failureCode : undefined;
  if (input.status === 'failed' && !input.failureStage) throw Object.assign(new Error('失败事件缺少失败阶段'), { status: 400 });
  if (input.status === 'success' && (input.failureStage !== undefined || input.failureCode !== undefined)) throw Object.assign(new Error('成功事件不能包含失败信息'), { status: 400 });
  const supplements = input.supplements === undefined ? [] : cloneJson(input.supplements, '补充信息');
  if (!Array.isArray(supplements) || supplements.some((item) => typeof item !== 'string' || item.length > 10_000) || supplements.length > 20) throw Object.assign(new Error('补充信息格式无效'), { status: 400 });
  const event = {
    eventId, conversationId, time: input.time, ip: assertString(input.ip ?? '', 'IP', 128),
    stage: input.stage, status: input.status, durationMs,
    question: assertString(input.question ?? '', '问题', 20_000),
    style: assertString(input.style ?? '', '回答风格', 200), supplements,
  };
  for (const key of ['versionId', 'parentVersionId']) if (input[key] !== undefined) event[key] = input[key];
  for (const key of ['failureStage', 'category', 'solution', 'followUp']) {
    const max = key === 'solution' ? 500_000 : key === 'followUp' ? 20_000 : key === 'category' ? 200 : 64;
    const value = assertString(input[key], key, max, true);
    if (value !== undefined) event[key] = value;
  }
  if (safeFailureCode !== undefined) event.failureCode = safeFailureCode;
  if (input.options !== undefined) event.options = cloneJson(input.options, '选项');
  if (input.decision !== undefined) event.decision = cloneJson(input.decision, '决策');
  return event;
}

// 逐个 Unicode 码点累积，保证切块不会把多字节字符拆成替换字符。
export function splitConversationPayload(payload, maxBytes = CONVERSATION_CHUNK_BYTES) {
  const encoder = new TextEncoder();
  const chunks = []; let current = ''; let size = 0;
  for (const character of payload) {
    const bytes = encoder.encode(character).byteLength;
    if (current && size + bytes > maxBytes) { chunks.push(current); current = ''; size = 0; }
    current += character; size += bytes;
  }
  if (current || !chunks.length) chunks.push(current);
  return chunks;
}

export const conversationIndexKey = (event) => `q:${date(event.time)}:${event.conversationId}:${event.eventId}`;
export const conversationChunkKey = (event, index) => `${conversationIndexKey(event)}:c${String(index).padStart(6, '0')}`;
export const conversationPointerKey = (eventId) => `q:e:${eventId}`;
export const isConversationIndexKey = (key) => /^q:\d{4}-\d{2}-\d{2}:[0-9a-f-]+:[0-9a-f-]+$/.test(key);
export const isConversationChunkKey = (key) => /^q:\d{4}-\d{2}-\d{2}:[0-9a-f-]+:[0-9a-f-]+:c\d{6}$/.test(key);
export const conversationKeyDate = (key) => key.startsWith('q:') && !key.startsWith('q:e:') ? key.slice(2, 12) : '';
export const isExpiredConversationKey = (key, now = Date.now(), value) => {
  const day = conversationKeyDate(key) || (key.startsWith('q:e:') ? value?.day : '');
  return Boolean(day && day < cutoff(now));
};

const indexValue = (event, chunkCount) => ({
  kind: 'conversation-event', eventId: event.eventId, conversationId: event.conversationId,
  time: event.time, ip: event.ip, stage: event.stage, status: event.status,
  ...(event.failureStage ? { failureStage: event.failureStage } : {}),
  ...(event.failureCode ? { failureCode: event.failureCode } : {}),
  chunkCount, day: date(event.time),
});

/** 写入单个事件；eventId 指针使重复投递保持幂等。 */
export async function recordConversationStorage(storage, rawEvent) {
  const event = normalizeConversationEvent(rawEvent);
  const payload = JSON.stringify(event);
  const chunks = splitConversationPayload(payload);
  const indexKey = conversationIndexKey(event);
  await storage.transaction(async (txn) => {
    if (await txn.get(conversationPointerKey(event.eventId))) return;
    await txn.put(indexKey, indexValue(event, chunks.length));
    for (let i = 0; i < chunks.length; i++) await txn.put(conversationChunkKey(event, i), chunks[i]);
    await txn.put(conversationPointerKey(event.eventId), { kind: 'conversation-pointer', key: indexKey, day: date(event.time), conversationId: event.conversationId });
  });
  return { ok: true };
}

function mapEvent(entries, key, index) {
  try {
    let payload = '';
    for (let i = 0; i < index.chunkCount; i++) payload += entries.get(`${key}:c${String(i).padStart(6, '0')}`) || '';
    const event = JSON.parse(payload);
    return event?.eventId && event?.conversationId ? event : null;
  } catch { return null; }
}

function eventsFromEntries(entries, now = Date.now(), days = 30) {
  const start = date(now - (days - 1) * DAY); const end = date(now);
  const events = [];
  for (const [key, index] of entries) {
    if (!isConversationIndexKey(key) || !index || typeof index !== 'object') continue;
    const day = conversationKeyDate(key); if (day < start || day > end) continue;
    const event = mapEvent(entries, key, index); if (event) events.push(event);
  }
  return events;
}

function aggregateConversation(events) {
  events.sort((a, b) => a.time - b.time || a.eventId.localeCompare(b.eventId));
  const first = events[0]; const latest = events.at(-1);
  const failure = [...events].reverse().find((event) => event.status === 'failed');
  return {
    conversationId: first.conversationId, ip: latest.ip || first.ip,
    firstSeen: first.time, lastSeen: latest.time, status: latest.status,
    ...(latest.status === 'failed' && latest.failureStage ? { failureStage: latest.failureStage } : {}),
    question: first.question, ...(first.category !== undefined ? { category: first.category } : {}),
    style: first.style, eventCount: events.length, events,
    hasFailure: Boolean(failure),
  };
}

/** 列表与汇总均在服务端完成，文本筛选只影响 conversations 不影响 summary。 */
export function listConversationsFromEntries(entries, { days = 7, search = '', ip = '', category = '', status = '', page = 1, pageSize = 20 } = {}, now = Date.now()) {
  if (![7, 14, 30].includes(Number(days))) throw Object.assign(new Error('days 必须是 7、14 或 30'), { status: 400 });
  const all = new Map();
  for (const event of eventsFromEntries(entries, now, Number(days))) {
    const list = all.get(event.conversationId) || []; list.push(event); all.set(event.conversationId, list);
  }
  const aggregates = [...all.values()].map(aggregateConversation);
  const summary = {
    totalConversations: aggregates.length,
    failedConversations: aggregates.filter((item) => item.status === 'failed').length,
    eventCount: aggregates.reduce((sum, item) => sum + item.eventCount, 0),
  };
  const text = String(search || '').trim().toLocaleLowerCase();
  const filtered = aggregates.filter((item) => {
    if (ip && !String(item.ip).includes(String(ip))) return false;
    if (category && item.category !== category) return false;
    if (status && item.status !== status) return false;
    if (text && !item.events.some((event) => `${event.question}\n${event.followUp || ''}`.toLocaleLowerCase().includes(text))) return false;
    return true;
  }).sort((a, b) => b.lastSeen - a.lastSeen);
  const safePage = Math.max(1, Number(page) || 1); const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const conversations = filtered.slice((safePage - 1) * safeSize, safePage * safeSize).map(({ events, hasFailure, ...item }) => item);
  return { conversations, total: filtered.length, page: safePage, pageSize: safeSize, summary };
}

export function conversationDetailFromEntries(entries, conversationId, now = Date.now()) {
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;
  const events = eventsFromEntries(entries, now, CONVERSATION_RETENTION_DAYS).filter((event) => event.conversationId === conversationId);
  if (!events.length) return null;
  const { events: ordered, hasFailure, ...conversation } = aggregateConversation(events);
  // 数据层返回会话本体；HTTP 适配层再包装为 { conversation }，便于本地与 DO 一致。
  return { ...conversation, events: ordered };
}

export function conversationCutoff(now = Date.now()) { return cutoff(now); }
