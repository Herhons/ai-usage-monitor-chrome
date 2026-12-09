const POPUP_URL = chrome.runtime.getURL('popup.html');
const WINDOW_URL = `${POPUP_URL}?container=window`;
const TAB_URL = `${POPUP_URL}?container=tab`;
const WINDOW_KEY = 'popupWindowId';
const TAB_KEY = 'popupTabId';

// Pings the tracked tab; only our popup.html page answers, so this tells us
// whether the tab is still ours or the user navigated it somewhere else.
// A rejection can also mean the tab is still loading (no listener yet), so
// retry while the tab exists instead of declaring it foreign immediately.
async function isPopupTab(tabId) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { type: 'AI_USAGE_PING' });
      return response?.ok === true;
    } catch {
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return false; // tab no longer exists
      }
      if (tab.status !== 'loading') return false; // loaded but has no listener — not ours
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return false;
}

async function focusOrCreateWindow() {
  const { [WINDOW_KEY]: storedId } = await chrome.storage.session.get(WINDOW_KEY);
  if (storedId != null) {
    try {
      const win = await chrome.windows.get(storedId);
      if (win && win.type === 'popup') {
        await chrome.windows.update(storedId, { focused: true });
        return;
      }
    } catch { /* window no longer exists */ }
    await chrome.storage.session.remove(WINDOW_KEY);
  }
  const win = await chrome.windows.create({
    url: WINDOW_URL,
    type: 'popup',
    width: 400,
    height: 720
  });
  await chrome.storage.session.set({ [WINDOW_KEY]: win.id });
}

async function focusOrCreateTab() {
  const { [TAB_KEY]: storedId } = await chrome.storage.session.get(TAB_KEY);
  if (storedId != null) {
    if (await isPopupTab(storedId)) {
      try {
        const tab = await chrome.tabs.get(storedId);
        await chrome.tabs.update(storedId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        return;
      } catch { /* tab or window no longer exists */ }
    }
    await chrome.storage.session.remove(TAB_KEY);
  }
  const tab = await chrome.tabs.create({ url: TAB_URL });
  await chrome.storage.session.set({ [TAB_KEY]: tab.id });
}

async function closeTrackedTab() {
  const { [TAB_KEY]: tabId } = await chrome.storage.session.get(TAB_KEY);
  if (tabId == null) return;
  await chrome.storage.session.remove(TAB_KEY);
  if (!(await isPopupTab(tabId))) return; // user navigated it elsewhere — leave it
  try {
    await chrome.tabs.remove(tabId);
  } catch { /* tab no longer exists */ }
}

async function openWindow() {
  const { [TAB_KEY]: tabId } = await chrome.storage.session.get(TAB_KEY);
  if (tabId != null) await closeTrackedTab();
  return focusOrCreateWindow();
}

async function openTab() {
  const { [WINDOW_KEY]: winId } = await chrome.storage.session.get(WINDOW_KEY);
  await chrome.storage.session.remove(WINDOW_KEY);
  if (winId != null) {
    try { await chrome.windows.remove(winId); } catch { /* window no longer exists */ }
  }
  return focusOrCreateTab();
}

// View opens go through this single chain so rapid switches cannot
// interleave — e.g. a tab switch removing a window a window switch is
// about to focus.
let queue = Promise.resolve();

function enqueue(task) {
  const run = queue.then(task);
  queue = run.catch(() => { /* next task still runs */ });
  return run;
}

// Grok 面板完整性判据。与 relay-grok.js / providers/grok.js 保持一致：
// 必须有真实的「每周 … 限额 / Weekly … Limit」标题，且带有「重置…」或分项
// 明细。只有 pct + 兜底 label 的，是「页面只渲染了侧边栏菜单」时抓到的假百分比。
function isTrustworthyGrokData(data) {
  const w = data && data.weekly;
  if (!w || typeof w.pct !== 'number' || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return false;
  if (!/(?:每周\s*(?:Premium\s*)?限额|Weekly\s*(?:Premium\s*)?Limit)/i.test(String(w.label || ''))) return false;
  return !!(String(w.reset || '').trim() || String(w.detail || '').trim());
}

// Gemini 读数完整性判据。与 relay-gemini.js / providers/gemini.js 保持一致：
// 至少一条读数必须有来源标记（从进度条 DOM 或明确的「已使用 X%」文本读出）、
// 合法百分比和重置时间。旧版留下的 7% / 14% 没有 source，一律判为无效。
function isTrustworthyGeminiData(data) {
  if (!data || !data.fetchedAt) return false;
  const ok = (m) => m
    && typeof m.source === 'string' && m.source.length > 0
    && typeof m.pct === 'number' && Number.isFinite(m.pct) && m.pct >= 0 && m.pct <= 100
    && String(m.reset || '').trim().length > 0;
  // 两张卡片都要完整；残缺读数（如 current=100% / weekly 全空）不允许写入或覆盖缓存。
  return ok(data.current) && ok(data.weekly);
}

// Muse 读数完整性判据。与 relay-muse.js / providers/muse.js 保持一致：
// 0–100 的百分比 + 重置时间文字。
function isTrustworthyMuseData(data) {
  const w = data && data.weekly;
  if (!w || typeof w.pct !== 'number' || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return false;
  // 2026-11-25：重置时间必须是「11月30日」或「Nov 30 …」这种短格式，聊天句子一律不收。
  return /^(?:\d{1,2}\s*月\s*\d{1,2}\s*日|[A-Z][a-z]{2,8}\.?\s+\d{1,2})(?:[^，,。」\"\n]{0,24})$/.test(String(w.reset || '').trim());
}

function isTrustedUsage(target, data) {
  if (!data) return false;
  if (target === 'grok') return isTrustworthyGrokData(data);
  if (target === 'gemini') return isTrustworthyGeminiData(data);
  if (target === 'muse') return isTrustworthyMuseData(data);
  return true;
}

// ===== 用量页读取（仅按需）=====
// Gemini / Grok 没有可用的公开 JSON 用量接口（batchexecute 空返回 / gRPC-web protobuf），
// 只能打开用量页读渲染结果。开页会在标签栏里闪现，所以：
//   - 后台定时刷新（headlessRefresh）完全不调用这里，浏览器启动时零弹窗
//   - 只在「打开面板且缓存过期」时，由 provider 发 AI_USAGE_SCRAPE 触发一次
const USAGE_PAGES = {
  // 用量页是异步渲染的，1.5 秒经常还没画出进度条，给足 2.5 秒 + 40 秒轮询。
  gemini: { urls: ['https://gemini.google.com/usage'], active: false, settleMs: 2500, timeoutMs: 40000 },
  // 2026-11-13：Grok 把用量挪进设置分区（?referrer=x&_s=usage），
  // 旧地址 ?usage=&_s=usage 已不稳定。依次试三个入口，命中即返回；
  // 全部用不可见标签页，抓完立刻关掉，不抢焦点。
  grok: {
    urls: [
      'https://grok.com/?referrer=x&_s=usage',
      'https://grok.com/?usage=&_s=usage',
      'https://grok.com/?usage='
    ],
    active: false, settleMs: 2500, perUrlMs: 20000, timeoutMs: 60000
  },
  // 2026-11-24：Muse 用量在「设置 → 通用 → 使用情况」。和 Grok 一样用不可见
  // 标签页打开订阅设置，读到即关；读不到 25 秒后也关。只有这一个入口。
  muse: { urls: ['https://muse.ai/subscriptions'], active: false, settleMs: 2500, perUrlMs: 25000, timeoutMs: 25000 }
};

async function scrapeUsage(target) {
  const cfg = USAGE_PAGES[target];
  if (!cfg) throw new Error(`unknown target: ${target}`);
  const urls = cfg.urls || (cfg.url ? [cfg.url] : []);
  const deadline = Date.now() + cfg.timeoutMs;
  const perUrlMs = cfg.perUrlMs || Math.ceil(cfg.timeoutMs / Math.max(urls.length, 1));
  const attempts = [];
  for (const url of urls) {
    if (Date.now() >= deadline) break;
    const until = Math.min(deadline, Date.now() + perUrlMs);
    let tab;
    let polls = 0;
    let lastRes = null;
    let urlError = '';
    try {
      tab = await chrome.tabs.create({ url, active: cfg.active !== false });
      await new Promise((resolve) => setTimeout(resolve, cfg.settleMs));
      while (Date.now() < until) {
        try {
          polls += 1;
          const res = await chrome.tabs.sendMessage(tab.id, { type: 'AI_USAGE_READ' });
          lastRes = res ? {
            ok: !!res.ok,
            hasData: !!(res.data),
            trusted: isTrustedUsage(target, res.data)
          } : null;
          // 旧版 relay 可能还在返回无来源/假数据，这里再挡一道，继续等真面板渲染。
          if (res && res.ok && res.data && isTrustedUsage(target, res.data)) {
            const { usageCache = {} } = await chrome.storage.local.get('usageCache');
            usageCache[target] = res.data;
            await chrome.storage.local.set({ usageCache });
            if (target === 'grok' || target === 'muse') {
              try {
                await chrome.storage.local.set({
                  [`__${target}ScrapeDiag`]: { at: Date.now(), ok: true, url, data: res.data }
                });
              } catch { /* 诊断写失败不影响主流程 */ }
            }
            return res.data;
          }
        } catch (error) { urlError = String(error); /* 页面尚未注入或尚未渲染出面板 */ }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } finally {
      attempts.push({ url, polls, lastRes, urlError });
      if (tab && tab.id != null) {
        try { await chrome.tabs.remove(tab.id); } catch { /* 已关闭 */ }
      }
    }
  }
  if (target === 'grok' || target === 'muse') {
    try {
      await chrome.storage.local.set({
        [`__${target}ScrapeDiag`]: { at: Date.now(), ok: false, urls, attempts, timeoutMs: cfg.timeoutMs }
      });
    } catch { /* 诊断写失败不影响主流程 */ }
  }
  return null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'AI_USAGE_SCRAPE') {
    scrapeUsage(message.target)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message?.type === 'AI_USAGE_OPEN_WINDOW' || message?.type === 'AI_USAGE_OPEN_TAB') {
    const task = message.type === 'AI_USAGE_OPEN_WINDOW' ? openWindow : openTab;
    enqueue(task)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message?.type === 'AI_USAGE_PING') {
    sendResponse({ ok: true });
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const { [WINDOW_KEY]: storedId } = await chrome.storage.session.get(WINDOW_KEY);
  if (storedId === windowId) await chrome.storage.session.remove(WINDOW_KEY);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { [TAB_KEY]: storedId } = await chrome.storage.session.get(TAB_KEY);
  if (storedId === tabId) await chrome.storage.session.remove(TAB_KEY);
});

// ===== 临时抓取代码已移除 =====
try {
  const r = chrome.storage.local.remove(['__netLog', '__probe', '__snap']);
  if (r && typeof r.catch === 'function') r.catch(() => {});
} catch { /* 忽略存储清理失败，不影响主流程 */ }

// ===== 后台定时刷新 =====
// service worker 没有 DOM，所以只调用各服务商的 fetchData()（纯取数），
// 结果写进 storage，弹窗打开时直接用。Grok 无法后台刷新（面板必须人工打开过）。
const USAGE_DATA_KEY = 'usageData';
const ALARM_NAME = 'ai-usage-refresh';
const REFRESH_MINUTES = 15;

try {
  importScripts('providers.js', 'providers/chatgpt.js', 'providers/gemini.js', 'providers/grok.js');
} catch (error) {
  console.warn('provider 脚本加载失败', error);
}

async function headlessRefresh() {
  try {
    const prefs = await loadProviderPrefs();
    const providers = AIUsageProviders.enabledIds(prefs.enabled);
    const collected = {};
    for (const provider of providers) {
      if (typeof provider.fetchData !== 'function') continue;
      // 方案 A：Gemini / Grok 只能靠打开网页读渲染结果，后台开页会在标签栏闪一下。
      // 所以后台定时刷新完全不碰它们，改由「打开面板时按需抓取」。
      if (provider.id === 'gemini' || provider.id === 'grok' || provider.id === 'muse') continue;
      try {
        const data = await provider.fetchData();
        if (data) collected[provider.id] = { data, fetchedAt: Date.now() };
      } catch { /* 单个失败不影响其它 */ }
    }
    if (Object.keys(collected).length) {
      const stored = await chrome.storage.local.get(USAGE_DATA_KEY);
      const cache = stored[USAGE_DATA_KEY] || {};
      Object.assign(cache, collected);
      await chrome.storage.local.set({ [USAGE_DATA_KEY]: cache });
    }
  } catch { /* 静默失败，不影响下次 */ }
}

function ensureAlarm() {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: REFRESH_MINUTES, delayInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  headlessRefresh();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  headlessRefresh();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) headlessRefresh();
});

ensureAlarm();

// 2026-11-13 晚：service worker 每次启动自检 + 清掉历史无效读数。
// 旧版 Grok relay 写过「70% / 每周限额 / reset 空」；旧版 Gemini relay 写过
// 没有来源标记的 7% / 14%。不清掉的话即使换了新解析，弹窗首屏仍会用缓存
// 把旧数字画出来。boot 标记用来确认新代码真的被加载了（unpacked 扩展改文件
// 后不 Reload 会一直跑缓存里的旧脚本）。
(async () => {
  try {
    await chrome.storage.local.set({
      __usageBootDiag: { at: Date.now(), tag: 'usage-fix-20261113-c' }
    });
    const { usageCache = {}, usageData = {} } = await chrome.storage.local.get(['usageCache', 'usageData']);
    let changed = false;
    for (const [id, valid] of [
      ['grok', isTrustworthyGrokData],
      ['gemini', isTrustworthyGeminiData]
    ]) {
      if (usageCache[id] && !valid(usageCache[id])) {
        delete usageCache[id];
        changed = true;
      }
      if (usageData[id] && !valid(usageData[id].data)) {
        delete usageData[id];
        changed = true;
      }
    }
    if (changed) {
      await chrome.storage.local.set({ usageCache, usageData, __usageCacheCleanup: { at: Date.now() } });
    }
  } catch { /* 诊断/清洗失败不影响主流程 */ }
})();

