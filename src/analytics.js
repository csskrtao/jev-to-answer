// 访问统计只使用白名单页面和有限分类；问答内容另存 q: 事件并由管理员鉴权读取。
export const RETENTION_DAYS = 30;
const DAY = 86_400_000;
const PAGES = new Map([
  ['/', '/'], ['/index.html', '/'], ['/index', '/'],
  ['/playground.html', '/playground.html'], ['/playground', '/playground.html'],
  ['/random-preview.html', '/random-preview.html'], ['/random-preview', '/random-preview.html'],
]);
const dimensions = ['pages', 'devices', 'browsers', 'sources', 'countries'];
const date = (time) => new Date(time).toISOString().slice(0, 10);
const cutoff = (now) => date(now - (RETENTION_DAYS - 1) * DAY);

export async function authorizeAnalytics(request, token) {
  if (!token || token.length < 32) throw Object.assign(new Error('后台尚未配置，请设置至少 32 位的 ADMIN_TOKEN'), { status: 503 });
  // 固定长度摘要比较，避免逐字符比较管理员令牌；令牌不写入任何统计数据。
  const hash = (text) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const [actual, expected] = await Promise.all([hash(request.headers.get('authorization') || ''), hash(`Bearer ${token}`)]);
  const a = new Uint8Array(actual), b = new Uint8Array(expected);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  if (difference) throw Object.assign(new Error('管理员令牌无效，请重新登录'), { status: 401 });
}

export async function visitFromRequest(request, { ip, country = '', now = Date.now() }) {
  const page = PAGES.get(new URL(request.url).pathname);
  if (request.method !== 'GET' || !page || !ip) return null;
  // 管理员明确需要按 IP 查看访问量，因此这里保存原始网络地址；绝不读取请求体。
  const id = String(ip).slice(0, 128);
  const ua = request.headers.get('user-agent') || '';
  const device = /bot|crawler|spider/i.test(ua) ? '机器人' : /ipad|tablet/i.test(ua) ? '平板' : /mobile|iphone|android/i.test(ua) ? '手机' : '桌面';
  const browser = /edg/i.test(ua) ? 'Edge' : /firefox/i.test(ua) ? 'Firefox' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : '其他';
  let source = '直接访问';
  try {
    const host = new URL(request.headers.get('referer')).hostname;
    const own = new URL(request.url).hostname;
    // 来源仅保存已知站点分类，丢弃路径、查询参数和任意用户提供的域名。
    source = host === own ? '站内访问' : ['google.com', 'bing.com', 'baidu.com', 'github.com', 'linux.do'].find((name) => host === name || host.endsWith(`.${name}`)) || '其他来源';
  } catch { /* 无来源或来源无效时归入直接访问。 */ }
  return { id, page, device, browser, source, country: /^[A-Z]{2}$/.test(country) ? country : '未知', time: now };
}

export function updateVisitor(previous, visit) {
  const { id, time, ...metadata } = visit;
  const row = previous || { id, firstSeen: time, visits: 0, counts: Object.fromEntries(dimensions.map((name) => [name, {}])) };
  row.visits++;
  row.firstSeen = Math.min(row.firstSeen, time);
  // 后台异步写入可能乱序到达，最近访问不能被较早的请求覆盖。
  if (!row.lastSeen || time >= row.lastSeen) { row.lastSeen = time; Object.assign(row, metadata); }
  const values = [visit.page, visit.device, visit.browser, visit.source, visit.country];
  dimensions.forEach((name, i) => { row.counts[name][values[i]] = (row.counts[name][values[i]] || 0) + 1; });
  return row;
}

export function analyticsSummary(entries, days, now = Date.now()) {
  const end = date(now), start = date(now - (days - 1) * DAY);
  const trend = Array.from({ length: days }, (_, i) => ({ date: date(now - (days - 1 - i) * DAY), pageViews: 0, uniqueVisitors: 0 }));
  const buckets = new Map(trend.map((item) => [item.date, item]));
  const visitors = new Map();
  const totals = Object.fromEntries(dimensions.map((name) => [name, new Map()]));
  let pageViews = 0;
  for (const [key, row] of entries) {
    // 问答事件使用 q: 命名空间，不能混入访问量汇总。
    if (!key.startsWith('v:')) continue;
    const day = key.slice(2, 12);
    if (day < start || day > end) continue;
    buckets.get(day).pageViews += row.visits;
    buckets.get(day).uniqueVisitors++;
    pageViews += row.visits;
    for (const name of dimensions) for (const [label, count] of Object.entries(row.counts[name])) totals[name].set(label, (totals[name].get(label) || 0) + count);
    const previous = visitors.get(row.id);
    const latest = !previous || row.lastSeen > previous.lastSeen ? row : previous;
    const { counts, ...publicRow } = latest;
    visitors.set(row.id, { ...publicRow, firstSeen: Math.min(row.firstSeen, previous?.firstSeen ?? Infinity), visits: row.visits + (previous?.visits || 0) });
  }
  const list = [...visitors.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  return {
    range: { days, start, end }, retentionDays: RETENTION_DAYS,
    summary: { pageViews, uniqueVisitors: list.length, activeVisitors: list.filter((row) => row.lastSeen >= now - 300_000).length },
    trend, visitors: list,
    ...Object.fromEntries(dimensions.map((name) => [name, [...totals[name]].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)])),
  };
}

// Cloudflare 使用独立 Durable Object，逐日逐 IP 存储，避免单条大 JSON 的大小限制。
export class VisitAnalytics {
  constructor(state) { this.storage = state.storage; }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/conversations') {
      const { recordConversationStorage } = await import('./conversations.js');
      await recordConversationStorage(this.storage, await request.json());
      if (!await this.storage.getAlarm()) await this.storage.setAlarm(Date.now() + DAY);
      return Response.json({ ok: true });
    }
    if (request.method === 'GET' && url.pathname.startsWith('/conversations')) {
      const { listConversationsFromEntries, conversationDetailFromEntries } = await import('./conversations.js');
      const entries = await this.storage.list({ prefix: 'q:' });
      if (url.pathname.startsWith('/conversations/')) {
        const id = decodeURIComponent(url.pathname.slice('/conversations/'.length));
        const result = conversationDetailFromEntries(entries, id);
        return result ? Response.json({ conversation: result }) : new Response('Not Found', { status: 404 });
      }
      const params = url.searchParams;
      const result = listConversationsFromEntries(entries, {
        days: Number(params.get('days') || 7), search: params.get('search') || '', ip: params.get('ip') || '',
        category: params.get('category') || '', status: params.get('status') || '',
        page: Number(params.get('page') || 1), pageSize: Number(params.get('pageSize') || 20),
      });
      return Response.json(result);
    }
    if (request.method === 'POST') {
      const visit = await request.json();
      await this.storage.transaction(async (txn) => {
        const key = `v:${date(visit.time)}:${visit.id}`;
        await txn.put(key, updateVisitor(await txn.get(key), visit));
      });
      if (!await this.storage.getAlarm()) await this.storage.setAlarm(Date.now() + DAY);
      return Response.json({ ok: true });
    }
    const days = Number(url.searchParams.get('days'));
    if (![7, 14, 30].includes(days)) return new Response('Bad Request', { status: 400 });
    return Response.json(analyticsSummary(await this.storage.list({ prefix: 'v:', start: `v:${cutoff(Date.now())}` }), days));
  }

  async alarm() {
    const entries = await this.storage.list({ prefix: 'v:', end: `v:${cutoff(Date.now())}` });
    // 自动过期仅删除统计记录，不操作用户文件。
    for (const key of entries.keys()) await this.storage.delete(key);
    const { isExpiredConversationKey } = await import('./conversations.js');
    const conversations = await this.storage.list({ prefix: 'q:' });
    for (const [key, value] of conversations) if (isExpiredConversationKey(key, Date.now(), value)) await this.storage.delete(key);
    await this.storage.setAlarm(Date.now() + DAY);
  }
}

export function analyticsDayKey(visit) { return `v:${date(visit.time)}:${visit.id}`; }
export function isExpiredAnalytics(key, now = Date.now()) { return key.slice(2, 12) < cutoff(now); }
