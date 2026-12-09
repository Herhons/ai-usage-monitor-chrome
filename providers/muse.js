// Muse（Meta）用量适配器。
//
// Muse 没有公开的用量 JSON 接口（2026-11-24 查过：文档里只有网页「设置」顶部的
// Subscription 卡片带用量条）。所以和 grok 一样走「页面读数」：
//   来源 1（主）：relay-muse.js 在 muse.ai 页面里被动读用量条，写进
//                 chrome.storage.local.usageCache.muse。用户自己打开设置页时自动记录；
//                 缓存过期且弹窗打开时，和 grok 一样请后台开不可见标签页读一次。
//   来源 2（备）：扩展目录里的 muse-usage.json（可由 Muse 那边的定时任务经 SSH 写入）。
//                 文件不存在就忽略。
// 两个来源都有时，取 fetchedAt 更新的那份。
//
// 完整性判据：必须有 0–100 的百分比 + 重置时间文字，否则当作没有数据。
// relay-muse.js 里有同一份判据，两处要同步。

const MUSE_STALE_MS = 15 * 60 * 1000;
const MUSE_EXPIRED_MS = 2 * 60 * 60 * 1000;

function museTrustworthy(data) {
  const w = data && data.weekly;
  if (!w || typeof w.pct !== 'number' || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return false;
  // 2026-11-25：重置时间必须是「11月30日」或「Nov 30 …」这种短格式，聊天句子一律不收。
  return /^(?:\d{1,2}\s*月\s*\d{1,2}\s*日|[A-Z][a-z]{2,8}\.?\s+\d{1,2})(?:[^，,。」\"\n]{0,24})$/.test(String(w.reset || '').trim());
}

async function museFromFile() {
  try {
    const res = await fetch(chrome.runtime.getURL('muse-usage.json'), { cache: 'no-store' });
    if (!res.ok) return null;
    const json = await res.json();
    return museTrustworthy(json) ? json : null;
  } catch { return null; }   // 文件不存在 / 格式坏 都静默
}

function museUsageHtml(data) {
  if (!museTrustworthy(data)) return '';
  const w = data.weekly;
  const rows = [metricHtml(w.label || '每周免费额度', w.pct, w.reset ? `重置 ${w.reset}` : '')];
  if (data.extra && typeof data.extra.pct === 'number') {
    rows.push(metricHtml(data.extra.label || '额外 token', data.extra.pct, data.extra.left ? `剩余 ${data.extra.left}` : ''));
  }
  if (data.source) rows.push(`<div class="metric-meta">来源：${data.source === 'file' ? 'Muse 定时推送' : 'muse.ai 设置页'}</div>`);
  if (data.fetchedAt && Date.now() - data.fetchedAt > MUSE_EXPIRED_MS) {
    rows.push('<div class="metric-meta">数据已过期：最近一次自动读取未成功</div>');
  }
  return rows.join('');
}

AIUsageProviders.register({
  id: 'muse',
  label: 'Muse',
  needs: 'session',
  // Muse 文档：https://muse.ai/subscriptions 打开网页版的订阅设置（用量条所在处）。
  openUrl: 'https://muse.ai/subscriptions',
  // 取数：和 grok 一样。缓存够新就直接用；过期时请后台开一个不可见标签页去读，
  // 读到或 25 秒超时后立刻关掉。冷却：有新鲜缓存 5 分钟、无缓存/已过期 1 分钟。
  async fetchData() {
    const { usageCache = {} } = await chrome.storage.local.get('usageCache');
    let page = usageCache[this.id] || null;
    if (page && !museTrustworthy(page)) page = null;
    const file = await museFromFile();
    let cached = page && file ? ((file.fetchedAt || 0) > (page.fetchedAt || 0) ? file : page) : (page || file);
    if (typeof document === 'undefined') return cached;   // 后台 service worker 不抓
    if (cached && Date.now() - (cached.fetchedAt || 0) < MUSE_STALE_MS) return cached;
    const attemptKey = `${this.id}ScrapeAttempt`;
    const attempt = await chrome.storage.local.get(attemptKey);
    const expired = !cached || Date.now() - (cached.fetchedAt || 0) > MUSE_EXPIRED_MS;
    const cooldown = expired ? 60 * 1000 : 5 * 60 * 1000;
    if (Date.now() - (attempt[attemptKey] || 0) < cooldown) return cached;
    await chrome.storage.local.set({ [attemptKey]: Date.now() });
    const res = await chrome.runtime.sendMessage({ type: 'AI_USAGE_SCRAPE', target: this.id }).catch(() => null);
    const fresh = res && res.ok && res.data && museTrustworthy(res.data) ? res.data : null;
    return fresh || cached;
  },
  renderHtml(data) {
    return museUsageHtml(data);
  },
  settingsHtml() {
    return `<p>正常登录 <strong>muse.ai</strong> 即可。打开 <strong>muse.ai/subscriptions</strong>（订阅/用量设置），打开扩展面板且数据超过 15 分钟时，扩展会在后台开一个不可见的 muse.ai 标签页读取用量，读完即关；不读取或保存 Cookie。</p>`;
  },
  async readSettings() {}
});
