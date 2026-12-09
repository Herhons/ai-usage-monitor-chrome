// Google Gemini 用量适配器。
//
// Gemini 没有可用的公开 JSON 用量接口：gemini.google.com/usage 走的 batchexecute
// 在实测中返回 `[]` / `[[null,null,null,null,true]]`，没有数字。用量数值画在
// 页面的进度条（DOM）上，由 relay-gemini.js 读取，缓存在
// chrome.storage.local.usageCache 里。
//
// 2026-11-13 晚修复：
//   - 旧版缓存 15 分钟 + 失败冷却 5 分钟，网页「刚刚更新」而弹窗能停在 20 分钟前；
//     改成 5 分钟新鲜度 + 1 分钟冷却，配合 relay 的被动缓存。
//   - 旧版读数没有来源标记（7% / 14% 来源不明），现在每条读数都带 source，
//     无来源的历史数据一律当作没有数据，不再显示没有依据的百分比。
//   - 卡片里的「X 分钟前读取」与弹窗的「更新于 HH:MM」重复，统一由弹窗显示一行。

const GEMINI_STALE_MS = 5 * 60 * 1000;
const GEMINI_EXPIRED_MS = 15 * 60 * 1000;

// 两张卡片都要完整。用 || 会放过「当前用量有值、每周限额整行消失」的残缺读数。
function geminiTrustworthy(data) {
  if (!data || !data.fetchedAt) return false;
  const ok = (m) => m
    && typeof m.source === 'string' && m.source.length > 0
    && typeof m.pct === 'number' && Number.isFinite(m.pct) && m.pct >= 0 && m.pct <= 100
    && String(m.reset || '').trim().length > 0;
  return ok(data.current) && ok(data.weekly);
}

function geminiUsageHtml(data) {
  if (!geminiTrustworthy(data)) return '';
  const cur = data.current || {};
  const week = data.weekly || {};
  const rows = [];
  if (cur.pct != null) {
    rows.push(metricHtml('当前用量', cur.pct, cur.reset ? `重置时间 ${cur.reset}` : ''));
  }
  if (week.pct != null) {
    rows.push(metricHtml('每周限额', week.pct, week.reset ? `重置时间 ${week.reset}` : ''));
  }
  if (!rows.length) return '';
  if (data.fetchedAt && Date.now() - data.fetchedAt > GEMINI_EXPIRED_MS) {
    rows.push('<div class="metric-meta">数据可能已过期：最近一次抓取未成功</div>');
  }
  return rows.join('');
}

AIUsageProviders.register({
  id: 'gemini',
  label: 'Google Gemini',
  needs: 'session',
  openUrl: 'https://gemini.google.com/usage',
  async fetchData() {
    const { usageCache = {} } = await chrome.storage.local.get('usageCache');
    let cached = usageCache[this.id] || null;
    // 无 source 的历史读数（旧的 7% / 14%）一律视为无效。
    if (cached && !geminiTrustworthy(cached)) cached = null;
    if (typeof document === 'undefined') return cached;
    if (cached && Date.now() - (cached.fetchedAt || 0) < GEMINI_STALE_MS) return cached;
    // 抓取会开一个隐藏标签页；失败后 1 分钟再试，别用 5 分钟把旧数据盖住。
    const attemptKey = `${this.id}ScrapeAttempt`;
    const attempt = await chrome.storage.local.get(attemptKey);
    if (Date.now() - (attempt[attemptKey] || 0) < 60 * 1000) return cached;
    await chrome.storage.local.set({ [attemptKey]: Date.now() });
    const res = await chrome.runtime.sendMessage({ type: 'AI_USAGE_SCRAPE', target: this.id }).catch(() => null);
    const fresh = res && res.ok && res.data && geminiTrustworthy(res.data) ? res.data : null;
    return fresh || cached;
  },
  renderHtml(data) {
    return geminiUsageHtml(data);
  },
  settingsHtml() {
    return `<p>正常登录 <strong>gemini.google.com</strong> 即可。扩展会读取「用量限额」页面进度条上的当前用量与每周限额，不会复制或保存这些会话 Cookie。</p>`;
  },
  async readSettings() {}
});
