import { createApp } from './src/app.js';
import { serve } from 'h3';
import { configFromEnv } from './src/runtime-config.js';
import { createMemoryQuota, quotaLimits } from './src/quota.js';
import { serveStatic } from './src/static.js';
import { createFileAnalytics } from './src/analytics-file.js';
import { visitFromRequest } from './src/analytics.js';
import { fileURLToPath } from 'node:url';

// 本地使用环境变量配置；不信任客户端自行设置的转发 IP 头。
const config = configFromEnv(process.env);
const check = createMemoryQuota(quotaLimits(process.env));
const port = Number(process.env.PORT) || 9001;
const analytics = createFileAnalytics(fileURLToPath(new URL('./data/analytics.json', import.meta.url)));
// 持续运行时也定期清理过期数据；不记录任何问题接口和后台自身的访问。
if (process.env.ADMIN_TOKEN?.length >= 32) {
  const prune = () => analytics.prune().catch(() => console.warn('访问统计清理暂不可用'));
  prune();
  setInterval(prune, 60 * 60 * 1000).unref();
}
const app = createApp({
  readConfig: async () => config,
  adminToken: process.env.ADMIN_TOKEN,
  analytics,
  getClientIp: (event) => event.req.runtime?.node?.req?.socket?.remoteAddress || 'unknown',
  recordConversation: (entry) => analytics.recordConversation(entry),
  serveStatic: async (event) => {
    const response = await serveStatic(event, new URL(event.req.url).pathname);
    if (response?.status === 200 && response.headers.get('content-type')?.includes('text/html') && process.env.ADMIN_TOKEN?.length >= 32) {
      try {
        const visit = await visitFromRequest(event.req, {
          ip: event.req.runtime?.node?.req?.socket?.remoteAddress,
        });
        if (visit) await analytics.record(visit);
      } catch { console.warn('访问统计暂不可用'); }
    }
    return response;
  },
  checkQuota: (event) => check(event.req.runtime?.node?.req?.socket?.remoteAddress || 'local'),
});

const server = serve(app, { port });
server.ready().then(() => {
  console.log(`答案之书已启动: http://localhost:${port}`);
});
