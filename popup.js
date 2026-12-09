const $ = (id) => document.getElementById(id);

// Where this page lives: 'popup' (native action popup), 'window' (popup
// window), or 'tab'. The background appends ?container= when it opens the
// page as a window or tab; the native popup has no parameter.
const CONTAINER = new URLSearchParams(location.search).get('container') ?? 'popup';
document.body.classList.add(`container-${CONTAINER}`);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'AI_USAGE_PING') sendResponse({ ok: true });
});

// Pop out to a window or tab, then dismiss this page. The native popup
// must close itself (the background doesn't track it); when switching
// containers the background closes the window/tab it swaps out, so the
// page's window.close() is only the redundant path. Clicking the button
// for the container we're already in does nothing.
document.querySelector('.view-switcher').addEventListener('click', async (event) => {
  const btn = event.target.closest('.view-btn');
  if (!btn || !btn.dataset.openContainer) return;
  if (btn.dataset.openContainer === CONTAINER) return;
  const type = btn.dataset.openContainer === 'window' ? 'AI_USAGE_OPEN_WINDOW' : 'AI_USAGE_OPEN_TAB';
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type });
  } catch { /* view may already be switching */ }
  if (!response?.ok) return;
  window.close();
});

$('closeView').addEventListener('click', () => window.close());

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  chrome.windows.getCurrent().then((win) => {
    if (win?.type === 'popup') window.close();
  });
});

function providerCardHtml(p) {
  return `
    <section class="provider" id="card-${p.id}">
      <div class="provider-head">
        <div class="provider-title">
          <h2>${escapeHtml(p.label)}</h2>
          ${p.plan ? `<span id="card-${p.id}-plan" class="plan-badge">${escapeHtml(p.plan)}</span>` : ''}
        </div>
        ${p.openUrl ? `<button class="small-btn" data-open="${escapeHtml(p.openUrl)}">打开</button>` : ''}
      </div>
      <div id="card-${p.id}-body" class="body"><div class="loading">加载中…</div></div>
    </section>`;
}

let refreshing = false;
const USAGE_DATA_KEY = 'usageData';

function providerBody(p) {
  return document.getElementById(`card-${p.id}-body`);
}

function hhmm(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// 一行把「绝对时间 + 距今多久」说完。provider 不再自己输出「X 分钟前读取」，
// 免得同一张卡片出现两行含义重复、还容易互相矛盾的时间。
function stampHtml(meta) {
  if (!meta || !meta.fetchedAt) return '';
  const minutes = Math.max(0, Math.round((Date.now() - meta.fetchedAt) / 60000));
  const ago = minutes <= 0 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : `${Math.round(minutes / 60)} 小时前`;
  return `<div class="hint">更新于 ${hhmm(meta.fetchedAt)} · ${ago}</div>`;
}

const NO_DATA_HINT = {
  grok: '<div class="hint">未读到有效用量数据。请在 grok.com 打开「设置 → 使用量」，数值会自动记录。</div>',
  gemini: '<div class="hint">未读到有效用量数据。请打开 gemini.google.com/usage 用量限额页，数值会自动记录。</div>',
  muse: '<div class="hint">未读到 Muse 用量。扩展会自动在后台打开 muse.ai 读取（需已登录）；若一直没有数，点卡片的「打开」手动进一次设置 → 通用 → 使用情况。</div>'
};
function noDataHtml(id) {
  return NO_DATA_HINT[id] || notAvailableHtml('暂不可用');
}

function paintProvider(p, data, error, meta) {
  const body = providerBody(p);
  if (!body) return false;
  if (error) {
    body.innerHTML = errorHtml(`加载失败：${error.message}`, error.hint || '');
    return false;
  }
  if (!data) {
    body.innerHTML = noDataHtml(p.id);
    return false;
  }
  const html = typeof p.renderHtml === 'function' ? p.renderHtml(data) : '';
  if (!html) {
    // grok / gemini 适配器会拒绝来源不明的读数，这时明确告诉用户去哪儿开面板，
    // 而不是显示一个看似正常的百分比或干巴巴的「暂不可用」。
    body.innerHTML = noDataHtml(p.id);
    return false;
  }
  body.innerHTML = html + stampHtml(meta);
  return true;
}

// 首屏：先用上一次存下来的数据秒开，不等网络。
// 返回缓存里最新的时间戳，让顶部状态一开始就有内容，而不是一直「尚未刷新」。
async function paintFromCache(providers) {
  const stored = await chrome.storage.local.get(USAGE_DATA_KEY);
  const cache = stored[USAGE_DATA_KEY] || {};
  let latest = 0;
  for (const p of providers) {
    const entry = cache[p.id];
    if (!entry || !entry.data) continue;
    paintProvider(p, entry.data, null, { fetchedAt: entry.fetchedAt });
    if (entry.fetchedAt > latest) latest = entry.fetchedAt;
  }
  return latest;
}

async function refreshOne(p, silent, collected) {
  const body = providerBody(p);
  if (!body) return false;
  try {
    if (typeof p.fetchData === 'function') {
      if (!silent) body.innerHTML = '<div class="loading">加载中…</div>';
      const data = await p.fetchData();
      if (data) collected[p.id] = { data, fetchedAt: Date.now() };
      return paintProvider(p, data, null, data ? { fetchedAt: data.fetchedAt || Date.now() } : null);
    }
    // 尚未迁移到 fetchData/renderHtml 的服务商，沿用旧的 refresh
    if (typeof p.refresh === 'function') return await p.refresh(silent);
    return false;
  } catch (error) {
    const stored = await chrome.storage.local.get(USAGE_DATA_KEY);
    const entry = (stored[USAGE_DATA_KEY] || {})[p.id];
    if (entry && entry.data) {
      paintProvider(p, entry.data, null, { fetchedAt: entry.fetchedAt, failed: true });
      return false;
    }
    return paintProvider(p, null, error);
  }
}

async function refreshAll(silent = false) {
  if (refreshing) return;
  refreshing = true;
  const button = $('refreshAll');
  const spinning = !silent;
  if (spinning) {
    button.classList.add('spinning');
    button.disabled = true;
  }
  try {
    const prefs = await loadProviderPrefs();
    const providers = AIUsageProviders.enabledIds(prefs.enabled);
    const collected = {};
    const results = await Promise.all(providers.map((p) => refreshOne(p, silent, collected)));
    if (Object.keys(collected).length) {
      const stored = await chrome.storage.local.get(USAGE_DATA_KEY);
      const cache = stored[USAGE_DATA_KEY] || {};
      Object.assign(cache, collected);
      await chrome.storage.local.set({ [USAGE_DATA_KEY]: cache });
    }
    const label = $('updatedAt');
    if (results.includes(true)) {
      label.textContent = `更新于 ${hhmm(Date.now())}`;
    } else if (!/^缓存于|^更新于/.test(label.textContent)) {
      label.textContent = '刷新未完成';
    } else if (!/刷新未完成/.test(label.textContent)) {
      label.textContent += ' · 刷新未完成';
    }
  } finally {
    // 放在 finally：任何一步抛错也要把按钮恢复，不能留下一个永远转圈的刷新键。
    if (spinning) {
      button.classList.remove('spinning');
      button.disabled = false;
    }
    refreshing = false;
  }
}

async function render() {
  const prefs = await loadProviderPrefs();
  const providers = AIUsageProviders.enabledIds(prefs.enabled);
  $('providers').innerHTML = providers.map(providerCardHtml).join('');
  $('emptyState').hidden = providers.length > 0;
  document.body.classList.toggle('empty-popup', providers.length === 0);
  if (providers.length) {
    const latest = await paintFromCache(providers);   // 先用上次的数据秒开
    if (latest) $('updatedAt').textContent = `缓存于 ${hhmm(latest)}`;
    await refreshAll(true);                          // 再取最新
  }
}

$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
// 手动刷新必须是非静默的：按钮要转圈、要禁用，顶层状态要如实反映结果。
$('refreshAll').addEventListener('click', () => { safeRefreshAll(false); });
$('emptySettings')?.addEventListener('click', () => chrome.runtime.openOptionsPage());
// Cards render dynamically after load — delegate the Open buttons
document.querySelector('.shell').addEventListener('click', (event) => {
  const open = event.target.closest('[data-open]');
  if (!open) return;
  try {
    const p = chrome.tabs.create({ url: open.dataset.open });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* 上下文失效时静默忽略 */ }
});

// 所有刷新入口都吞掉 rejection：扩展 Reload 期间 storage/runtime 调用可能失效，
// 未处理的 Promise rejection 会被 Chrome 记成扩展错误。
function safeRefreshAll(silent) {
  try {
    const p = refreshAll(silent);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* 上下文失效时静默忽略 */ }
}

render().catch(() => {});
setInterval(() => { if (!document.hidden) safeRefreshAll(true); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) safeRefreshAll(true); });

async function fitWindowToContent() {
  const win = await chrome.windows.getCurrent();
  if (CONTAINER !== 'window' || !win || win.state !== 'normal' || win.type !== 'popup') return;
  const shell = document.querySelector('.shell');
  const docHeight = Math.ceil(shell?.getBoundingClientRect().height || document.documentElement.scrollHeight);
  const frame = Math.max(0, (window.outerHeight || 0) - (window.innerHeight || 0));
  const target = {
    width: 400,
    height: Math.min(docHeight + frame, Math.floor(screen.availHeight))
  };
  if (win.width === target.width && win.height === target.height) return;
  try {
    await chrome.windows.update(win.id, target);
  } catch { /* bounds may be mid-drag; re-check on the next tick */ }
}

// Auto-fit only matters in the popup window, the one container the
// extension can resize. In the native popup (and tab) observing the body
// would only echo content growth back into a ResizeObserver that can't
// act on it, producing a "loop completed with undelivered notifications"
// warning. The native popup is sized to a fixed height in CSS instead.
if (CONTAINER === 'window') {
  new ResizeObserver(() => fitWindowToContent()).observe(document.body);
  setInterval(() => fitWindowToContent(), 500);
}
