import { createApp } from './src/app.js';
import { configFromEnv } from './src/runtime-config.js';
import { quotaLimits } from './src/quota.js';
import { visitFromRequest } from './src/analytics.js';
export { UsageQuota } from './src/quota.js';
export { VisitAnalytics } from './src/analytics.js';

/** 持久化对象在多个 Worker 实例之间共享额度，重启不会清零。 */
async function checkQuota(request, env) {
  if (!env.USAGE_QUOTA) throw new Error('缺少额度存储绑定');
  const limits = quotaLimits(env);
  // 只采用 Cloudflare 提供的客户端 IP，忽略访客可伪造的 X-Forwarded-For。
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
  const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  async function consume(name, perMinute, perDay) {
    const stub = env.USAGE_QUOTA.get(env.USAGE_QUOTA.idFromName(name));
    const response = await stub.fetch('https://quota.internal/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ perMinute, perDay }),
    });
    if (response.status === 429) return response;
    if (!response.ok) throw new Error('额度校验失败');
    return null;
  }
  const personal = await consume(`visitor:${key}`, limits.perMinute, limits.perDay);
  if (personal) return personal;
  // 全站按日计数；每分钟阈值设为日阈值，避免额外限制。
  return consume('global', limits.globalPerDay, limits.globalPerDay);
}

export default {
  async fetch(request, env, context) {
    const pathname = new URL(request.url).pathname;
    const stub = () => env.VISIT_ANALYTICS.get(env.VISIT_ANALYTICS.idFromName('site'));
    if (!pathname.startsWith('/api/')) {
      const response = await env.ASSETS.fetch(request);
      if (response.status === 200 && response.headers.get('content-type')?.includes('text/html') && env.ADMIN_TOKEN?.length >= 32 && env.VISIT_ANALYTICS) {
        // 只在成功加载白名单 HTML 页面时计数，不统计静态资源、接口或管理页。
        context.waitUntil((async () => {
          const visit = await visitFromRequest(request, {
            ip: request.headers.get('CF-Connecting-IP'),
            country: request.cf?.country,
          });
          if (visit) {
            const saved = await stub().fetch('https://analytics.internal/', { method: 'POST', body: JSON.stringify(visit) });
            if (!saved.ok) throw new Error('统计存储失败');
          }
        })().catch(() => console.warn('访问统计暂不可用')));
      }
      return response;
    }
    const app = createApp({
      readConfig: async () => configFromEnv(env),
      checkQuota: () => checkQuota(request, env),
      adminToken: env.ADMIN_TOKEN,
      getClientIp: () => request.headers.get('CF-Connecting-IP') || 'unknown',
      recordConversation: env.VISIT_ANALYTICS ? async (entry) => {
        const response = await stub().fetch('https://analytics.internal/conversations', { method: 'POST', body: JSON.stringify(entry) });
        if (!response.ok) throw new Error('问答统计写入失败');
      } : undefined,
      analytics: env.VISIT_ANALYTICS ? { summary: async (days) => {
        const response = await stub().fetch(`https://analytics.internal/?days=${days}`);
        if (!response.ok) throw new Error('统计读取失败');
        return response.json();
      }, listConversations: async (params) => {
        const query = new URLSearchParams(params); const response = await stub().fetch(`https://analytics.internal/conversations?${query}`);
        if (!response.ok) throw new Error('问答统计读取失败'); return response.json();
      }, conversationDetail: async (id) => {
        const response = await stub().fetch(`https://analytics.internal/conversations/${id}`);
        if (response.status === 404) return null; if (!response.ok) throw new Error('问答详情读取失败'); const data = await response.json(); return data.conversation || data;
      } } : undefined,
    });
    return app.fetch(request);
  },
};
