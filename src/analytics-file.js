import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { analyticsDayKey, analyticsSummary, isExpiredAnalytics, updateVisitor } from './analytics.js';
import { conversationDetailFromEntries, isExpiredConversationKey, listConversationsFromEntries } from './conversations.js';

// 本地单进程采用串行、原子替换文件；线上多实例使用 Durable Object。
export function createFileAnalytics(path) {
  let queue = Promise.resolve();
  const run = (fn) => {
    const result = queue.then(async () => {
      let entries;
      try { entries = new Map(JSON.parse(await readFile(path, 'utf8'))); }
      catch (error) { if (error.code !== 'ENOENT') throw error; entries = new Map(); }
      // 每次串行操作都清理两类记录；q: 事件按事件日期过期，不会因后续追问续期。
      for (const [key, value] of entries) if (isExpiredAnalytics(key) || isExpiredConversationKey(key, Date.now(), value)) entries.delete(key);
      const output = await fn(entries);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, JSON.stringify([...entries]), { encoding: 'utf8', mode: 0o600 });
      await rename(`${path}.tmp`, path);
      return output;
    });
    queue = result.catch(() => {});
    return result;
  };
  return {
    record: (visit) => run((entries) => { const key = analyticsDayKey(visit); entries.set(key, updateVisitor(entries.get(key), visit)); }),
    summary: (days) => run((entries) => analyticsSummary(entries, days)),
    recordConversation: (event) => run(async (entries) => {
      // 与 Durable Object 使用相同的分块键格式；本地 Map 的 run 已提供串行与原子替换。
      const { normalizeConversationEvent, conversationIndexKey, conversationChunkKey, conversationPointerKey, splitConversationPayload } = await import('./conversations.js');
      const normalized = normalizeConversationEvent(event);
      if (entries.has(conversationPointerKey(normalized.eventId))) return;
      const chunks = splitConversationPayload(JSON.stringify(normalized));
      const indexKey = conversationIndexKey(normalized);
      entries.set(indexKey, { kind: 'conversation-event', eventId: normalized.eventId, conversationId: normalized.conversationId, time: normalized.time, ip: normalized.ip, stage: normalized.stage, status: normalized.status, ...(normalized.failureStage ? { failureStage: normalized.failureStage } : {}), ...(normalized.failureCode ? { failureCode: normalized.failureCode } : {}), chunkCount: chunks.length, day: new Date(normalized.time).toISOString().slice(0, 10) });
      chunks.forEach((chunk, index) => entries.set(conversationChunkKey(normalized, index), chunk));
      entries.set(conversationPointerKey(normalized.eventId), { kind: 'conversation-pointer', key: indexKey, day: new Date(normalized.time).toISOString().slice(0, 10), conversationId: normalized.conversationId });
      return { ok: true };
    }),
    listConversations: (options) => run((entries) => listConversationsFromEntries(entries, options)),
    conversationDetail: (conversationId) => run((entries) => conversationDetailFromEntries(entries, conversationId)),
    prune: () => run(() => {}),
  };
}
