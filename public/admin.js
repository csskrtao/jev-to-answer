// 后台只把令牌放在内存变量中，刷新页面后需要重新登录。
let adminToken = '';
let analytics = null;
let visitorPage = 1;
let pendingRequest = null;
let requestVersion = 0;
let conversationRequest = null;
let conversationVersion = 0;
let conversations = null;
let conversationPage = 1;
let detailRequest = null;
let detailVersion = 0;
let detailOpener = null;
let dashboardVersion = 0;
let conversationFilters = {};
const CONVERSATION_PAGE_SIZE = 20;
const PAGE_SIZE = 10;
const $ = (selector) => document.querySelector(selector);

function showLogin(message = '') {
  $('#login-view').hidden = false; $('#dashboard-view').hidden = true;
  $('#login-error').textContent = message; $('#login-error').hidden = !message;
  $('#token-input').focus();
}

function setLoading(active) {
  $('#dashboard-loading').hidden = !active;
  if (active) { $('#dashboard-content').hidden = true; $('#dashboard-empty').hidden = true; }
}

async function loadAnalytics() {
  // 切换范围和退出时取消旧请求，防止较慢的响应覆盖新数据或重新显示私密数据。
  pendingRequest?.abort();
  const controller = new AbortController(); pendingRequest = controller;
  const version = ++requestVersion;
  setLoading(true); $('#dashboard-error').hidden = true;
  const days = $('#days-select').value;
  try {
    const response = await fetch(`/api/admin/analytics?days=${days}`, { headers: { Authorization: `Bearer ${adminToken}` }, cache: 'no-store', signal: controller.signal });
    if (version !== requestVersion) return;
    if (response.status === 401) { clearSession(); showLogin('令牌无效或已过期，请重新登录。'); return; }
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || '统计接口暂时不可用');
    if (version !== requestVersion) return;
    analytics = data; visitorPage = 1; renderDashboard();
    $('#status-text').textContent = `访问数据更新于 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
    return true;
  } catch (error) {
    if (error.name === 'AbortError' || version !== requestVersion) return;
    $('#dashboard-error').textContent = error.message || '加载失败，请稍后重试'; $('#dashboard-error').hidden = false; $('#dashboard-content').hidden = true;
    $('#status-text').textContent = '访问数据加载失败';
    return false;
  } finally { if (version === requestVersion) $('#dashboard-loading').hidden = true; }
}

function clearSession() {
  dashboardVersion += 1; requestVersion += 1; conversationVersion += 1; pendingRequest?.abort(); conversationRequest?.abort(); pendingRequest = null; conversationRequest = null;
  adminToken = ''; analytics = null; conversations = null; $('#token-input').value = ''; $('#visitor-search').value = '';
  // 同时移除已经渲染的数据，退出后不能通过展开隐藏节点再次看到访问记录。
  ['#visitors-body', '#trend-chart', '#pages-list', '#sources-list', '#devices-list', '#browsers-list', '#countries-list', '#range-label', '#status-text', '#visitor-count'].forEach((selector) => { $(selector).textContent = ''; });
  ['#metric-views', '#metric-unique', '#metric-active'].forEach((selector) => { $(selector).textContent = '—'; });
  $('#dashboard-content').hidden = true; $('#dashboard-loading').hidden = true;
  // 问答正文和筛选条件一并清空，退出后 DOM 内不再残留私密内容。
  ['#conversations-body', '#conversation-count', '#conversation-error', '#dashboard-error'].forEach((selector) => { $(selector).textContent = ''; });
  ['#conversation-total', '#conversation-failed', '#conversation-events'].forEach((selector) => { $(selector).textContent = '—'; });
  $('#conversation-filter').reset(); conversationFilters = {}; conversationPage = 1;
  $('#conversation-results').hidden = true; $('#conversation-loading').hidden = true; $('#conversation-error').hidden = true;
  closeConversation();
}

// 筛选只在提交表单时生效；翻页和统一刷新沿用已提交条件。
function conversationQuery() {
  const params = new URLSearchParams({ days: $('#days-select').value, page: String(conversationPage), pageSize: String(CONVERSATION_PAGE_SIZE) });
  Object.entries(conversationFilters).forEach(([key, value]) => { if (value) params.set(key, value); });
  return params;
}

async function loadConversations() {
  conversationRequest?.abort();
  const controller = new AbortController(); conversationRequest = controller;
  const version = ++conversationVersion;
  $('#conversation-loading').hidden = false; $('#conversation-results').hidden = true; $('#conversation-error').hidden = true;
  try {
    const response = await fetch(`/api/admin/conversations?${conversationQuery()}`, { headers: { Authorization: `Bearer ${adminToken}` }, cache: 'no-store', signal: controller.signal });
    if (version !== conversationVersion) return;
    if (response.status === 401) { clearSession(); showLogin('令牌无效或已过期，请重新登录。'); return; }
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || '问答接口暂时不可用');
    if (version !== conversationVersion) return;
    conversations = data; renderConversations(); return true;
  } catch (error) {
    if (error.name === 'AbortError' || version !== conversationVersion) return;
    $('#conversation-error').textContent = error.message || '问答记录加载失败，请稍后重试'; $('#conversation-error').hidden = false; return false;
  } finally { if (version === conversationVersion) $('#conversation-loading').hidden = true; }
}

function statusLabel(status) { return status === 'failed' ? '失败' : '成功'; }
function stageLabel(stage) { return ({ options:'生成候选 / 直接回答', decide:'Jev 决策与解读', 'follow-up':'追问回答', rewrite:'重写回答', validation:'输入校验' })[stage] || '未知阶段'; }
// 错误仅映射服务端约定的安全枚举，绝不显示供应商原始错误字段。
function failureLabel(code) {
  return ({ validation_failed:'输入校验失败', options_failed:'选项生成失败', decision_failed:'Jev 决策失败', explanation_failed:'Jev 选择已保存，但 AI 解释生成失败。', follow_up_failed:'追问回答失败', rewrite_failed:'重写失败', configuration_unavailable:'服务配置不可用', quota_exceeded:'额度暂时用尽', timeout:'请求超时', unavailable:'服务暂时不可用' })[code] || '处理失败';
}
// 问题、方案和嵌套候选均使用文本节点，支持原样阅读而不解释 HTML。
function appendText(parent, label, value, className = '') {
  const row = document.createElement('div'); if (className) row.className = className;
  const heading = document.createElement('strong'); heading.textContent = label; row.append(heading);
  const text = document.createElement('p'); text.textContent = value == null || value === '' ? '—' : String(value); row.append(text); parent.append(row); return row;
}
function renderConversations() {
  const data = conversations || {}; const summary = data.summary || {};
  $('#conversation-total').textContent = Number(summary.totalConversations || 0).toLocaleString(); $('#conversation-failed').textContent = Number(summary.failedConversations || 0).toLocaleString(); $('#conversation-events').textContent = Number(summary.eventCount || 0).toLocaleString();
  const body = $('#conversations-body'); body.textContent = ''; const rows = Array.isArray(data.conversations) ? data.conversations : [];
  $('#conversation-results').hidden = false; $('#conversation-empty').hidden = rows.length !== 0;
  const total = Number(data.total || 0); const page = Number(data.page || conversationPage); const size = Number(data.pageSize || CONVERSATION_PAGE_SIZE); $('#conversation-count').textContent = total ? `${(page - 1) * size + 1}–${Math.min(page * size, total)} / ${total}` : '0 条'; $('#conversation-prev').disabled = page <= 1; $('#conversation-next').disabled = page * size >= total;
  rows.forEach((item) => {
    const row = document.createElement('tr');
    const question = document.createElement('td'); question.className = 'conversation-question'; const title = document.createElement('strong'); title.textContent = item.question || '未提供问题'; question.append(title); const meta = document.createElement('span'); meta.className = 'subcell'; meta.textContent = `${item.category || '未分类'} · ${item.style || '默认风格'}`; question.append(meta);
    const ip = document.createElement('td'); ip.className = 'visitor-id'; ip.textContent = item.ip || '未知';
    const times = document.createElement('td'); times.textContent = `${fmtDate(item.firstSeen, true)} / ${fmtDate(item.lastSeen, true)}`;
    const status = document.createElement('td'); status.className = item.status === 'failed' ? 'status-failed' : 'status-success'; status.textContent = item.status === 'failed' ? `${statusLabel(item.status)}${item.failureStage ? ` · ${stageLabel(item.failureStage)}` : ''}` : statusLabel(item.status);
    const count = document.createElement('td'); count.textContent = String(Number(item.eventCount) || 0);
    const action = document.createElement('td'); const button = document.createElement('button'); button.type = 'button'; button.className = 'outline-btn detail-btn'; button.textContent = '查看详情'; button.addEventListener('click', () => openConversation(item.conversationId, button)); action.append(button); row.append(question, ip, times, status, count, action); body.append(row);
  });
}
// 列表与详情拥有独立请求序号，关闭弹窗及退出都会阻止迟到响应重新填充正文。
function closeConversation() {
  detailVersion += 1; detailRequest?.abort(); detailRequest = null;
  $('#conversation-detail').textContent = ''; $('#conversation-dialog').close();
  const opener = detailOpener; detailOpener = null;
  if (adminToken && opener?.isConnected) opener.focus();
}
async function openConversation(id, opener) {
  detailOpener = opener;
  const dialog = $('#conversation-dialog'); $('#conversation-dialog-title').textContent = '问答详情'; const detail = $('#conversation-detail'); detail.textContent = ''; const loading = document.createElement('p'); loading.className = 'loading-state'; loading.textContent = '正在加载详情…'; detail.append(loading); if (!dialog.open) dialog.showModal();
  const controller = new AbortController(); const version = ++detailVersion; detailRequest?.abort(); detailRequest = controller;
  try {
    const response = await fetch(`/api/admin/conversations/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${adminToken}` }, cache: 'no-store', signal: controller.signal });
    if (version !== detailVersion) return; if (response.status === 401) { clearSession(); showLogin('令牌无效或已过期，请重新登录。'); return; }
    const data = await response.json(); if (!response.ok || !data.ok) throw new Error(data.error || '详情加载失败'); if (version !== detailVersion) return; renderConversationDetail(data.conversation);
  } catch (error) { if (error.name === 'AbortError' || version !== detailVersion) return; detail.textContent = ''; const p = document.createElement('p'); p.className = 'error-text'; p.textContent = error.message || '详情加载失败'; detail.append(p); }
}
function renderConversationDetail(conversation) {
  const detail = $('#conversation-detail'); detail.textContent = ''; if (!conversation) return;
  const intro = document.createElement('section'); intro.className = 'conversation-intro'; appendText(intro, '完整 IP', conversation.ip); appendText(intro, '原始问题', conversation.question); appendText(intro, '分类 / 风格', `${conversation.category || '未分类'} / ${conversation.style || '默认风格'}`); appendText(intro, '状态', `${statusLabel(conversation.status)} · ${conversation.eventCount || 0} 次请求`); detail.append(intro);
  const timeline = document.createElement('section'); timeline.className = 'conversation-timeline'; const heading = document.createElement('h3'); heading.textContent = '事件时间线'; timeline.append(heading);
  (conversation.events || []).forEach((event) => { const card = document.createElement('article'); card.className = `conversation-event ${event.status === 'failed' ? 'is-failed' : ''}`; const title = document.createElement('header'); const name = document.createElement('strong'); name.textContent = ({ options:'生成候选 / 直接回答', decide:'Jev 决策与解读', 'follow-up':'追问回答', rewrite:'重写回答' })[event.stage] || event.stage || '处理事件'; const time = document.createElement('time'); time.textContent = fmtDate(event.time, true); title.append(name, time); card.append(title); if (event.status === 'failed') appendText(card, '失败原因', failureLabel(event.failureCode)); if (event.question) appendText(card, '问题', event.question); if (event.supplements?.length) appendText(card, '补充信息', event.supplements.join('；'));
    if (event.options) { const options = document.createElement('div'); options.className = 'event-options'; const probabilities = event.decision?.probabilities || {}; if (event.options.kind === 'direct' || event.options.answer || event.options.title) appendText(options, '直接回答', event.options.answer || event.options.title || ''); else { const heading = document.createElement('strong'); heading.textContent = '候选选项'; options.append(heading); (event.options.choices || []).forEach((choice) => { const probability = probabilities[choice.id] ?? choice.probability; appendText(options, choice.title || choice.id, `${choice.description || ''}${probability == null ? '' : ` · 概率 ${Math.round(Number(probability) * 100)}%`}`); }); } card.append(options); }
    if (event.decision) { appendText(card, 'Jev 选择', event.decision.choiceId || event.decision.choice || '—'); if (event.decision.probabilities) appendText(card, '概率', Object.entries(event.decision.probabilities).map(([key, value]) => `${key}: ${Math.round(Number(value) * 100)}%`).join(' · ')); appendText(card, 'Jev 解读', event.decision.explanation || (event.decision.explanationUnavailable ? '选择已保存，但解释失败。' : '—')); }
    if (event.solution) appendText(card, 'AI 方案', event.solution); if (event.followUp) appendText(card, '追问', event.followUp); if (event.durationMs != null) appendText(card, '耗时', `${Number(event.durationMs)} ms`); timeline.append(card); }); detail.append(timeline);
}

// 所有 API 文本都先转义，来源域名与设备字段不能被当成 HTML 执行。
function escapeHtml(value) { return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[character])); }

function fmtDate(value, withTime = false) {
  if (!value) return '—';
  const date = new Date(value); if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', { timeZone:'UTC', ...(withTime ? { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false } : { month:'numeric', day:'numeric' }) }).format(date);
}

function renderBars(target, items) {
  const node = $(target); node.textContent = '';
  if (!items?.length) { node.innerHTML = '<p class="bar-empty">暂无数据</p>'; return; }
  const max = Math.max(...items.map((item) => Number(item.count) || 0), 1);
  items.slice(0, 8).forEach((item) => {
    const row = document.createElement('div'); row.className = 'bar-row';
    const name = document.createElement('span'); name.className = 'bar-name'; name.title = item.name || '未知'; name.textContent = item.name || '未知';
    const track = document.createElement('span'); track.className = 'bar-track'; const fill = document.createElement('span'); fill.className = 'bar-fill'; fill.style.width = `${Math.max(2, (Number(item.count) || 0) / max * 100)}%`; track.append(fill);
    const count = document.createElement('span'); count.className = 'bar-count'; count.textContent = Number(item.count) || 0; row.append(name, track, count); node.append(row);
  });
}

function renderTrend(items) {
  const node = $('#trend-chart'); node.textContent = '';
  if (!items?.length || !items.some((item) => item.pageViews)) { node.innerHTML = '<div class="empty-state">暂无访问趋势</div>'; return; }
  // 按实际容器宽度绘图，避免手机上整张 SVG 缩小后坐标文字难以阅读。
  const width = Math.max(280, node.clientWidth); const height = 220; const left = 34; const right = 20; const top = 18; const bottom = 32; const plotW = width - left - right; const plotH = height - top - bottom;
  const max = Math.max(...items.map((item) => Number(item.pageViews) || 0), 1); const x = (index) => left + (items.length === 1 ? plotW / 2 : index / (items.length - 1) * plotW); const y = (value) => top + plotH - (value / max * plotH);
  const points = items.map((item, index) => `${x(index)},${y(Number(item.pageViews) || 0)}`).join(' ');
  const svg = `<svg class="trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="页面访问趋势"><line class="chart-grid" x1="${left}" x2="${width-right}" y1="${top+plotH}" y2="${top+plotH}" /><line class="chart-grid" x1="${left}" x2="${width-right}" y1="${top}" y2="${top}" /><text class="chart-label" x="2" y="${top+4}">${max}</text><text class="chart-label" x="2" y="${top+plotH+4}">0</text><polyline class="chart-line" points="${points}" />${items.map((item,index) => `<circle class="chart-dot" cx="${x(index)}" cy="${y(Number(item.pageViews)||0)}" r="3.5"><title>${escapeHtml(item.date)}：${Number(item.pageViews)||0} 次访问，${Number(item.uniqueVisitors)||0} 个独立 IP</title></circle>`).join('')}${items.map((item,index) => index % Math.max(1, Math.ceil(items.length / 7)) === 0 ? `<text class="chart-label" x="${x(index)}" y="${height-10}" text-anchor="middle">${escapeHtml(String(item.date).slice(5))}</text>` : '').join('')}</svg>`;
  node.innerHTML = svg;
}

function renderVisitors() {
  const body = $('#visitors-body'); body.textContent = '';
  const query = $('#visitor-search').value.trim().toLowerCase(); const list = (analytics?.visitors || []).filter((visitor) => Object.values(visitor).some((value) => String(value ?? '').toLowerCase().includes(query)));
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE)); visitorPage = Math.min(visitorPage, pages); const rows = list.slice((visitorPage - 1) * PAGE_SIZE, visitorPage * PAGE_SIZE);
  $('#visitors-empty').hidden = list.length !== 0; $('#visitor-count').textContent = list.length ? `${(visitorPage-1)*PAGE_SIZE+1}–${Math.min(visitorPage*PAGE_SIZE,list.length)} / ${list.length}` : '';
  $('#prev-page').disabled = visitorPage <= 1; $('#next-page').disabled = visitorPage >= pages;
  rows.forEach((visitor) => { const row = document.createElement('tr'); const id = String(visitor.id || '未知'); row.innerHTML = `<td class="visitor-id">${escapeHtml(id)}</td><td>${fmtDate(visitor.firstSeen, true)}</td><td>${fmtDate(visitor.lastSeen, true)}</td><td>${Number(visitor.visits)||0}</td><td>${escapeHtml(visitor.device || '未知')}<br><span class="subcell">${escapeHtml(visitor.browser || '未知')}</span></td><td>${escapeHtml(visitor.country || '未知')}<br><span class="subcell">${escapeHtml(visitor.source || '直接访问')}</span></td><td>${escapeHtml(visitor.page || '未知')}</td>`; body.append(row); });
}

function renderDashboard() {
  const { range, summary, trend, pages, devices, browsers, sources, countries } = analytics; $('#dashboard-content').hidden = false; $('#dashboard-empty').hidden = Boolean(summary?.pageViews);
  $('#retention-days').textContent = `${Number(analytics.retentionDays) || 30} 天`;
  $('#metric-views').textContent = Number(summary?.pageViews || 0).toLocaleString(); $('#metric-unique').textContent = Number(summary?.uniqueVisitors || 0).toLocaleString(); $('#metric-active').textContent = Number(summary?.activeVisitors || 0).toLocaleString();
  $('#range-label').textContent = range ? `${fmtDate(range.start)} – ${fmtDate(range.end)}` : ''; renderTrend(trend); renderBars('#pages-list', pages); renderBars('#sources-list', sources); renderBars('#devices-list', devices); renderBars('#browsers-list', browsers); renderBars('#countries-list', countries); renderVisitors();
}

async function refreshAll() {
  conversationPage = 1;
  // 两个模块并行但互不覆盖错误状态，访问接口失败时问答仍可用，反之亦然。
  await Promise.allSettled([loadAnalytics(), loadConversations()]);
}
$('#login-form').addEventListener('submit', async (event) => { event.preventDefault(); const token = $('#token-input').value.trim(); if (!token) return; adminToken = token; $('#token-input').value = ''; $('#login-error').hidden = true; $('#login-view').hidden = true; $('#dashboard-view').hidden = false; await refreshAll(); });
$('#days-select').addEventListener('change', refreshAll); $('#refresh-btn').addEventListener('click', refreshAll); $('#logout-btn').addEventListener('click', () => { clearSession(); showLogin(); }); $('#visitor-search').addEventListener('input', () => { visitorPage = 1; renderVisitors(); }); $('#prev-page').addEventListener('click', () => { visitorPage -= 1; renderVisitors(); }); $('#next-page').addEventListener('click', () => { visitorPage += 1; renderVisitors(); });
$('#conversation-filter').addEventListener('submit', (event) => { event.preventDefault(); conversationFilters = { search: $('#conversation-search').value.trim(), ip: $('#conversation-ip').value.trim(), category: $('#conversation-category').value.trim(), status: $('#conversation-status').value }; conversationPage = 1; loadConversations(); });
$('#conversation-reset').addEventListener('click', () => { $('#conversation-filter').reset(); conversationFilters = {}; conversationPage = 1; loadConversations(); }); $('#conversation-prev').addEventListener('click', () => { conversationPage -= 1; loadConversations(); }); $('#conversation-next').addEventListener('click', () => { conversationPage += 1; loadConversations(); }); $('#conversation-close').addEventListener('click', closeConversation); $('#conversation-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeConversation(); }); $('#conversation-dialog').addEventListener('click', (event) => { if (event.target === $('#conversation-dialog')) closeConversation(); });

// 窗口尺寸变化时只重画图表，不重新请求数据或丢失搜索条件。
window.addEventListener('resize', () => { if (analytics && !$('#dashboard-content').hidden) renderTrend(analytics.trend); });
