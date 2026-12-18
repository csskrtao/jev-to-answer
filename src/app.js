import { H3, readBody, assertBodySize } from 'h3';
import { DEFAULT_CONFIG } from './config.js';
import { isServiceReady } from './runtime-config.js';
import { createBookService } from './book.js';
import { publicResponseStyles, validateResponseStyle } from './response-styles.js';
import { authorizeAnalytics } from './analytics.js';

/** JSON 请求限制为 64 KiB，先限制字节数再进行字段校验。 */
async function readInput(event) {
  assertBodySize(event, 64 * 1024);
  let body;
  try {
    body = (await readBody(event, { type: 'json' })) ?? {};
  } catch (error) {
    if (error.status === 413 || error.statusCode === 413) throw error;
    throw Object.assign(new Error('请求内容不是有效的 JSON'), { status: 400 });
  }
  if (typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('请求内容必须为 JSON 对象'), { status: 400 });
  return body;
}

/** 统一错误包装:业务错误带 status 字段 → 对应 HTTP 状态码 */
function wrap(fn) {
  return async (event) => {
    try {
      const data = await fn(event);
      if (data instanceof Response) return data;
      return new Response(JSON.stringify({ ok: true, ...data }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    } catch (err) {
      const code = err?.status ?? err?.statusCode;
      const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
      // 上游异常可能携带响应正文，不把内部配置或服务细节回显到浏览器。
      const message = status >= 500 ? '服务暂时不可用，请稍后重试' : err?.message || '请求未完成';
      return new Response(JSON.stringify({ ok: false, error: message }), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
  };
}

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function secureUuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  if (!globalThis.crypto?.getRandomValues) return null;
  const bytes = new Uint8Array(16); globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 统计只接收已经限制长度的业务字段，绝不把原始错误、请求头或配置写入记录。 */
function conversationInput(body = {}) {
  const question = typeof body.question === 'string' && body.question.trim().length <= 1000 ? body.question.trim() : '';
  const supplements = Array.isArray(body.supplements) ? body.supplements.filter((item) => typeof item === 'string' && item.trim()).slice(0, 5).map((item) => item.trim().slice(0, 1000)) : [];
  const versionId = typeof body.versionId === 'string' && CONVERSATION_ID.test(body.versionId) ? body.versionId : undefined;
  const parentVersionId = typeof body.parentVersionId === 'string' && CONVERSATION_ID.test(body.parentVersionId) ? body.parentVersionId : undefined;
  return {
    conversationId: typeof body.conversationId === 'string' && CONVERSATION_ID.test(body.conversationId) ? body.conversationId : null,
    ...(versionId ? { versionId } : {}), ...(parentVersionId ? { parentVersionId } : {}),
    question, category: typeof body.category === 'string' ? body.category.trim().slice(0, 40) : '',
    style: typeof body.style === 'string' ? body.style : 'gentle', supplements,
    followUp: typeof body.followUp === 'string' ? body.followUp.trim().slice(0, 1000) : undefined,
  };
}

function compactOptions(options) {
  if (!options || typeof options !== 'object') return undefined;
  if (options.kind === 'direct') return { kind: 'direct', intent: options.intent, question: options.question, supplements: options.supplements || [], title: options.title, answer: options.answer };
  if (!Array.isArray(options.choices)) return undefined;
  return { question: options.question, supplements: options.supplements || [], state: options.state, choices: options.choices.map(({ id, title, description }) => ({ id, title, description })) };
}

function compactDecision(decision) {
  if (!decision || typeof decision !== 'object') return undefined;
  return { choiceId: decision.choiceId, probabilities: decision.probabilities || {}, ...(typeof decision.explanation === 'string' ? { explanation: decision.explanation } : {}), ...(decision.explanationUnavailable ? { explanationUnavailable: true } : {}) };
}

function failureCode(error, stage) {
  const status = Number(error?.status ?? error?.statusCode);
  if (status === 429) return 'quota_exceeded';
  if (status === 503) return 'configuration_unavailable';
  if (status === 504 || error?.name === 'TimeoutError') return 'timeout';
  return stage === 'options' ? 'options_failed' : stage === 'decide' ? 'decision_failed' : stage === 'follow-up' ? 'follow_up_failed' : 'rewrite_failed';
}

export function createApp(dependencies = {}) {
  const app = new H3();
  const getConfig = dependencies.readConfig ?? (async () => structuredClone(DEFAULT_CONFIG));
  const book = dependencies.bookService ?? createBookService();
  const staticHandler = dependencies.serveStatic;

  async function trackConversation(event, stage, body, task) {
    const input = conversationInput(body);
    if (!input.conversationId || typeof dependencies.recordConversation !== 'function') return task();
    const eventId = secureUuid();
    if (!eventId) return task();
    const startedAt = Date.now();
    const common = { ...input, ip: dependencies.getClientIp?.(event) || 'unknown', stage, eventId, time: startedAt };
    const save = (payload) => Promise.resolve(dependencies.recordConversation({ ...common, ...payload })).catch(() => console.warn('问答统计暂不可用'));
    try {
      const result = await task();
      const options = stage === 'options' ? compactOptions(result) : compactOptions(body.options);
      const decision = stage === 'decide' ? compactDecision(result.decision) : compactDecision(body.decision);
      const solution = stage === 'options' && result?.kind === 'direct' ? result.answer : stage === 'decide' ? result?.explanation : stage === 'follow-up' ? result : stage === 'rewrite' ? result?.answer : undefined;
      const explanationFailed = stage === 'decide' && result?.explanationUnavailable;
      await save({ status: explanationFailed ? 'failed' : 'success', durationMs: Date.now() - startedAt, ...(explanationFailed ? { failureStage: 'decide', failureCode: 'explanation_failed' } : {}), options, decision, solution });
      return result;
    } catch (error) {
      await save({ status: 'failed', durationMs: Date.now() - startedAt, failureStage: stage === 'follow-up' ? 'follow-up' : stage, failureCode: failureCode(error, stage), options: compactOptions(body.options), decision: compactDecision(body.decision) });
      throw error;
    }
  }

  async function trackLimited(event, stage, body, limited) {
    if (limited && typeof dependencies.recordConversation === 'function') {
      const input = conversationInput(body);
      const eventId = secureUuid();
      if (input.conversationId && eventId) await Promise.resolve(dependencies.recordConversation({ ...input, ip: dependencies.getClientIp?.(event) || 'unknown', stage, eventId, time: Date.now(), durationMs: 0, status: 'failed', failureStage: stage, failureCode: 'quota_exceeded' })).catch(() => console.warn('问答统计暂不可用'));
    }
    return limited;
  }

  // 访客只知道服务是否就绪，不接收服务地址、模型名称或任何凭据。
  app.get('/api/status', wrap(async () => ({ ready: isServiceReady(await getConfig()) })));
  app.get('/api/book/styles', wrap(async () => ({ styles: publicResponseStyles() })));

  // 先鉴权再读取统计；管理令牌未配置时默认关闭，响应始终禁止缓存。
  app.get('/api/admin/analytics', wrap(async (event) => {
    await authorizeAnalytics(event.req, dependencies.adminToken);
    const days = Number(new URL(event.req.url).searchParams.get('days') || 7);
    if (![7, 14, 30].includes(days)) throw Object.assign(new Error('统计范围仅支持 7、14 或 30 天'), { status: 400 });
    if (!dependencies.analytics) throw Object.assign(new Error('统计存储尚未配置'), { status: 503 });
    return dependencies.analytics.summary(days);
  }));

  app.get('/api/admin/conversations', wrap(async (event) => {
    await authorizeAnalytics(event.req, dependencies.adminToken);
    if (!dependencies.analytics?.listConversations) throw Object.assign(new Error('统计存储尚未配置'), { status: 503 });
    const url = new URL(event.req.url); const days = Number(url.searchParams.get('days') || 7);
    if (![7, 14, 30].includes(days)) throw Object.assign(new Error('统计范围仅支持 7、14 或 30 天'), { status: 400 });
    return dependencies.analytics.listConversations({ days, search: url.searchParams.get('search') || '', ip: url.searchParams.get('ip') || '', category: url.searchParams.get('category') || '', status: url.searchParams.get('status') || '', page: Number(url.searchParams.get('page') || 1), pageSize: Number(url.searchParams.get('pageSize') || 20) });
  }));

  app.get('/api/admin/conversations/:id', wrap(async (event) => {
    await authorizeAnalytics(event.req, dependencies.adminToken);
    if (!dependencies.analytics?.conversationDetail || !CONVERSATION_ID.test(event.context?.params?.id || '')) throw Object.assign(new Error('会话不存在'), { status: 404 });
    const conversation = await dependencies.analytics.conversationDetail(event.context.params.id);
    if (!conversation) throw Object.assign(new Error('会话不存在'), { status: 404 });
    return { conversation };
  }));

  async function prepare(event) {
    const body = await readInput(event);
    if (body.conversationId !== undefined && (typeof body.conversationId !== 'string' || !CONVERSATION_ID.test(body.conversationId))) throw Object.assign(new Error('conversationId 格式无效'), { status: 400 });
    body.style = validateResponseStyle(body.style);
    // 拒绝旧客户端的连接覆盖，防止把服务端密钥发送到访客指定的地址。
    if (['llm', 'jev', 'baseURL', 'apiKey', 'model'].some((key) => Object.hasOwn(body, key))) {
      throw Object.assign(new Error('访客不能修改模型连接配置'), { status: 400 });
    }
    const config = await getConfig();
    if (!isServiceReady(config)) throw Object.assign(new Error('服务暂未就绪，请稍后再试'), { status: 503 });
    const limited = await dependencies.checkQuota?.(event);
    return { body, config, limited };
  }

  // 两阶段接口用于展示选项生成进度，网页拿到候选后自动交给 Jev。
  app.post('/api/book/options', wrap(async (event) => {
    const { body, config, limited } = await prepare(event);
    if (limited) return await trackLimited(event, 'options', body, limited);
    return { style: body.style, options: await trackConversation(event, 'options', body, () => book.options(config, body)) };
  }));
  app.post('/api/book/decide', wrap(async (event) => {
    const { body, config, limited } = await prepare(event);
    if (limited) return await trackLimited(event, 'decide', body, limited);
    return { style: body.style, decision: await trackConversation(event, 'decide', body, () => book.decide(config, body)) };
  }));
  app.post('/api/book/follow-up', wrap(async (event) => {
    const { body, config, limited } = await prepare(event);
    if (limited) return await trackLimited(event, 'follow-up', body, limited);
    return { style: body.style, answer: await trackConversation(event, 'follow-up', body, () => book.followUp(config, body)) };
  }));
  app.post('/api/book/rewrite', wrap(async (event) => {
    const { body, config, limited } = await prepare(event);
    if (limited) return await trackLimited(event, 'rewrite', body, limited);
    return await trackConversation(event, 'rewrite', body, () => book.rewrite(config, body));
  }));

  // 旧配置、调试以及未知 API 一律关闭，不能落入静态页面。
  app.all('/api/**', () => new Response('Not Found', { status: 404 }));

  // 静态资源由本地 server 注入；Cloudflare 使用 Workers Assets，不必走这层。
  if (typeof staticHandler === 'function') {
    app.all('/**', async (event) => {
      const pathname = event.path || '/';
      const res = await staticHandler(event, pathname);
      if (res) return res;
      return new Response('Not Found', { status: 404 });
    });
  }

  return app;
}
