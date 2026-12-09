// xAI Grok 用量适配器。
//
// 老接口 /rest/usage/free-usage-gates 返回的是「免费层门控」，用
// allowance: 5000000000 这类哨兵值表示不设上限，对 SuperGrok 订阅者没有意义。
// 新版真实额度来自 gRPC-web protobuf：
//   POST /grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig
//   GET  /prod_mc_billing.ConsumerUiSvc/GetRemainingResets
// 二进制没有 schema 无法反解，因此改为由后台打开 grok.com 的「使用量」面板
// 读取渲染结果，结果缓存在 chrome.storage.local.usageCache 里。
//
// 2026-11-13 下午：面板入口改版（设置分区 ?referrer=x&_s=usage），旧地址抓不到数时
// 会静默回落旧缓存。这里给过期数据加显式提示，并缩短过期后的重试冷却。
//
// 2026-11-13 晚：上一版放宽解析后，把「只有菜单文字」的页面上的任意百分比
// 当成额度写进缓存（70% / label=「每周限额」/ reset,detail 全空），还不断更新
// fetchedAt 让过期提示永远不触发。现在取数和渲染前都做完整性校验，假数据一律
// 当作「没有数据」。判据与 relay-grok.js / background.js 保持一致。

const GROK_STALE_MS = 15 * 60 * 1000;
const GROK_EXPIRED_MS = 2 * 60 * 60 * 1000;
const GROK_TITLE_RE = /(?:每周\s*(?:Premium\s*)?限额|Weekly\s*(?:Premium\s*)?Limit)/i;

function grokTrustworthy(data) {
  const w = data && data.weekly;
  if (!w || typeof w.pct !== 'number' || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return false;
  if (!GROK_TITLE_RE.test(String(w.label || ''))) return false;
  return !!(String(w.reset || '').trim() || String(w.detail || '').trim());
}

// 卡片里的「X 分钟前读取」已统一由 popup.js 的 stampHtml 输出，避免两行重复时间。
function grokUsageHtml(data) {
  if (!grokTrustworthy(data)) return '';
  const week = data.weekly || {};
  const rows = [metricHtml(week.label, week.pct, week.reset ? `重置 ${week.reset}` : '')];
  if (week.detail) rows.push(`<div class="metric-meta">${escapeHtml(week.detail)}</div>`);
  if (data.fetchedAt && Date.now() - data.fetchedAt > GROK_EXPIRED_MS) {
    rows.push('<div class="metric-meta">数据已过期：最近一次自动抓取未成功</div>');
  }
  return rows.join('');
}

AIUsageProviders.register({
  id: 'grok',
  label: 'xAI Grok',
  needs: 'session',
  openUrl: 'https://grok.com/?referrer=x&_s=usage',
  // 取数：缓存够新就直接用；过期时请后台开一个不可见标签页去读。
  async fetchData() {
    const { usageCache = {} } = await chrome.storage.local.get('usageCache');
    let cached = usageCache[this.id] || null;
    // 历史假数据一律当作没有缓存，否则会一直盖住真实面板读数。
    if (cached && !grokTrustworthy(cached)) cached = null;
    if (typeof document === 'undefined') return cached;
    if (cached && Date.now() - (cached.fetchedAt || 0) < GROK_STALE_MS) return cached;
    // 抓取会开标签页：缓存新鲜时 5 分钟内不重试；无缓存/已过期时缩短到 1 分钟。
    const attemptKey = `${this.id}ScrapeAttempt`;
    const attempt = await chrome.storage.local.get(attemptKey);
    const expired = !cached || Date.now() - (cached.fetchedAt || 0) > GROK_EXPIRED_MS;
    const cooldown = expired ? 60 * 1000 : 5 * 60 * 1000;
    if (Date.now() - (attempt[attemptKey] || 0) < cooldown) return cached;
    await chrome.storage.local.set({ [attemptKey]: Date.now() });
    const res = await chrome.runtime.sendMessage({ type: 'AI_USAGE_SCRAPE', target: this.id }).catch(() => null);
    const fresh = res && res.ok && res.data && grokTrustworthy(res.data) ? res.data : null;
    return fresh || cached;
  },
  renderHtml(data) {
    return grokUsageHtml(data);
  },
  settingsHtml() {
    return `<p>正常登录 <strong>grok.com</strong> 即可。扩展会打开「设置 → 使用量」面板读取每周额度，不会复制或保存这些会话 Cookie。</p>`;
  },
  async readSettings() {}
});
