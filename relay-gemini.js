(() => {
  if (globalThis.__aiUsageGeminiRelayInstalled) return;
  globalThis.__aiUsageGeminiRelayInstalled = true;

  // gemini.google.com/usage 的「当前用量 / 每周限额」读数。
  //
  // 2026-11-13 晚修复：旧版只从 innerText 里找「已使用 X%」，但用量页实际把
  // 数值画在进度条上（截图里页面上根本没有百分比文字），于是写进缓存的
  // 7% / 14% 来源不明，而且「每周限额」卡片连进度条都没有却也给出了数字。
  // 同时旧版只在后台隐藏标签里被问一次，缓存 15 分钟 + 冷却 5 分钟，导致
  // 网页写着「刚刚更新」、弹窗却一直停在 20:58。
  //
  // 现在：
  //   1. 百分比优先读卡片里明确的「已使用 X%」文本（带语义、锚定在区块内）；
  //      DOM 只作兜底，且只认 --x-width / aria / progress 这些真正的进度条属性；
  //   2. 重置时间从卡片文本里取；每条读数都带 source 溯源；
  //   3. 两张卡片必须都读到完整读数才采纳，残缺数据一律不写缓存；
  //   4. 解析失败写一份只读 DOM 快照到 __geminiDiag，方便下次精确定位；
  //   5. 用户自己打开用量页时被动写缓存，不必等后台开标签。
  // background.js / providers/gemini.js 里有一份同样的完整性判据，三处必须同步。
  //
  // 2026-11-15 修复：旧版 BAR_SEL 里的 [style*="width"] 会把页面上任意
  // `style="width: 100%"` 的布局元素当成进度条，DOM 又优先于文本，于是间歇性
  // 写出「当前用量 100% / 每周限额整行消失」；完整性判据用 || 更放过了这种
  // 残缺数据。实测 11-15 05:11 起反复出现，05:16 又自行恢复正常。

  const DIAG_KEY = '__geminiDiag';
  // 扩展 Reload 后旧页面里的这份 content script 会失去扩展上下文，检测到就停掉
  // 定时器，不再访问 chrome.*，避免「Extension context invalidated」被记成错误。
  let contextDead = false;
  function contextAlive() {
    if (contextDead) return false;
    try { void chrome.runtime.id; return true; }
    catch { contextDead = true; return false; }
  }
  // 不能用 [style*="width"]：页面上有大量 width:100% 的布局/侧栏元素，
  // 会把它们误当成用量进度条。Gemini 实际用的是 CSS 变量 --x-width。
  const BAR_SEL = '[role="progressbar"],[aria-valuenow],[aria-valuetext],progress,[style*="--x-width"]';
  let lastDiagAt = 0;
  let lastSave = 0;

  // 两张卡片都必须有「明确来源 + 合法百分比 + 重置时间」，否则不采纳。
  // 用 && 而不是 ||：只要有一张卡片没读到，就宁可保留上一条完整数据，
  // 也不要把「当前用量 100% / 每周限额消失」这种残缺读数画给用户。
  function trustworthy(data) {
    if (!data || !data.fetchedAt) return false;
    const ok = (m) => m
      && typeof m.source === 'string' && m.source.length > 0
      && typeof m.pct === 'number' && Number.isFinite(m.pct) && m.pct >= 0 && m.pct <= 100
      && String(m.reset || '').trim().length > 0;
    return ok(data.current) && ok(data.weekly);
  }

  function readPct(node) {
    const now = node.getAttribute && node.getAttribute('aria-valuenow');
    if (now != null && now !== '' && Number.isFinite(Number(now))) {
      return { pct: Number(now), source: 'aria-valuenow' };
    }
    for (const key of ['aria-valuetext', 'aria-label', 'title']) {
      const v = (node.getAttribute && node.getAttribute(key)) || '';
      const m = String(v).match(/([\d.]+)\s*%/);
      if (m) return { pct: Number(m[1]), source: key };
    }
    const style = (node.getAttribute && node.getAttribute('style')) || '';
    // 只认 Gemini 用量条专用的 --x-width，绝不把通用 width:100% 布局样式当读数。
    const sw = String(style).match(/--x-width\s*:\s*([\d.]+)%\s*;?/i);
    if (sw) return { pct: Number(sw[1]), source: 'style.--x-width' };
    if (node.tagName === 'PROGRESS' && node.max > 0) {
      return { pct: Math.round(node.value / node.max * 1000) / 10, source: 'progress' };
    }
    return null;
  }

  function collectBars() {
    const out = [];
    for (const node of document.querySelectorAll(BAR_SEL)) {
      const r = readPct(node);
      if (!r || r.pct < 0 || r.pct > 100) continue;
      // 同一个进度条的父子节点会重复命中，数值相同就只留外层那个
      if (out.length && out[out.length - 1].node.contains(node)
          && Math.abs(out[out.length - 1].pct - r.pct) < 0.01) continue;
      out.push({ node, pct: r.pct, source: r.source });
    }
    return out;
  }

  function headingEl(label) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const t = (n.textContent || '').trim();
      if (t.includes(label) && t.length <= label.length + 8) return n.parentElement;
    }
    return null;
  }

  // 文本兜底：必须在对应卡片区块内出现「已使用 X%」，且不能越到推广卡片里。
  function textPct(block) {
    const clean = block.split('\n')
      .filter((l) => !/AI Ultra|US\$|用量设置|额外用量|5 倍|订阅|升级/.test(l))
      .join('\n');
    const m = clean.match(/已使用\s*([\d.]+)\s*%/);
    return m ? { pct: Number(m[1]), source: 'text:已使用' } : null;
  }

  function resetOf(block) {
    const m = block.match(/重置时间[：:]\s*([^\n]+)/);
    return m ? m[1].trim() : '';
  }

  function parseUsage() {
    const text = (document.body && document.body.innerText) || '';
    const start = text.indexOf('当前用量');
    if (start < 0) return null;
    const rest = text.slice(start);
    const splitAt = rest.indexOf('每周限额');
    const curBlock = splitAt >= 0 ? rest.slice(0, splitAt) : rest;
    const weekBlock = splitAt >= 0 ? rest.slice(splitAt) : '';

    const bars = collectBars();
    const nodes = Array.from(document.body.querySelectorAll('*'));
    const order = new Map(nodes.map((n, i) => [n, i]));
    const curEl = headingEl('当前用量');
    const weekEl = headingEl('每周限额');
    const curIdx = curEl ? (order.get(curEl) ?? -1) : -1;
    const weekIdx = weekEl ? (order.get(weekEl) ?? Infinity) : Infinity;

    const curBars = [];
    const weekBars = [];
    for (const bar of bars) {
      const i = order.get(bar.node) ?? -1;
      if (curIdx >= 0 && i > curIdx && i < weekIdx) curBars.push(bar);
      else if (weekIdx < Infinity && i > weekIdx) weekBars.push(bar);
    }

    // 文本「已使用 X%」优先：它带语义、锚定在各自卡片区块内，实测最可靠。
    // DOM 进度条只在文本缺失时兜底，避免布局元素的宽度覆盖真实读数。
    const curText = textPct(curBlock);
    const weekText = splitAt >= 0 ? textPct(weekBlock) : null;
    const curPct = curText
      || (curBars.length ? { pct: curBars[0].pct, source: curBars[0].source } : null);
    const weekPct = weekText
      || (weekBars.length ? { pct: weekBars[0].pct, source: weekBars[0].source } : null);

    const data = {
      current: {
        pct: curPct ? curPct.pct : null,
        source: curPct ? curPct.source : '',
        reset: resetOf(curBlock)
      },
      weekly: {
        pct: weekPct ? weekPct.pct : null,
        source: weekPct ? weekPct.source : '',
        reset: weekBlock ? resetOf(weekBlock) : ''
      },
      fetchedAt: Date.now()
    };
    return trustworthy(data) ? data : null;
  }

  // ===== 现场诊断：只留与用量相关的行和控件，不落整页文本（避免带出聊天内容）=====
  function probe() {
    const text = (document.body && document.body.innerText) || '';
    const relevant = text.split('\n').map((s) => s.trim()).filter(Boolean)
      .filter((s) => /%|用量|限额|重置|已使用|Ultra|额外/i.test(s))
      .slice(0, 60).join(' | ').slice(0, 2000);
    const bars = Array.from(document.querySelectorAll(BAR_SEL))
      .slice(0, 25).map((n) => String(n.outerHTML || '').slice(0, 300));
    const pctNodes = Array.from(document.querySelectorAll('*'))
      .filter((n) => !['SCRIPT', 'STYLE'].includes(n.tagName)
        && n.children.length === 0 && /%/.test(n.textContent || ''))
      .slice(0, 20)
      .map((n) => ({
        tag: n.tagName,
        txt: (n.textContent || '').trim().slice(0, 80),
        html: String(n.outerHTML || '').slice(0, 250)
      }));
    return {
      url: String(location.href), title: document.title, at: Date.now(),
      text: relevant, bars, pctNodes
    };
  }

  // chrome.storage.local.set 在 MV3 里返回 Promise。扩展 Reload 之后，旧页面里
  // 残留的 content script 再调它会 reject「Extension context invalidated」，
  // 未处理的 rejection 会被 Chrome 记进扩展的「错误」列表。统一包一层。
  function setStorage(obj) {
    try {
      const r = chrome.storage.local.set(obj);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* 上下文失效时静默忽略 */ }
  }

  function saveDiag(reason, extra) {
    const now = Date.now();
    if (now - lastDiagAt < 4000) return;
    lastDiagAt = now;
    try {
      setStorage({ [DIAG_KEY]: Object.assign({ reason }, probe(), extra || {}) });
    } catch { /* 页面结构异常时不影响读数 */ }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    if (message.type === 'AI_USAGE_READ') {
      try {
        const data = parseUsage();
        if (!data) saveDiag('parse_null');
        else saveDiag('parsed', { current: data.current, weekly: data.weekly });
        sendResponse({ ok: true, data });
      } catch (error) {
        try { sendResponse({ ok: false, error: String(error) }); } catch { /* 上下文已失效 */ }
      }
      return true;
    }
    if (message.type !== 'AI_USAGE_GEMINI') return;
    let sameExt = false;
    try { sameExt = sender?.id === chrome.runtime.id; } catch { return; }
    if (!sameExt) return;
    try { sendResponse({ ok: false, error: 'gemini 无公开用量接口' }); } catch { /* 上下文已失效 */ }
    return true;
  });

  // 被动缓存：用户自己打开用量页时直接记录，弹窗不必等后台开隐藏标签。
  // 1 分钟最多写一次；上下文失效后 clearInterval 自停。
  const passiveTimer = setInterval(() => {
    if (!contextAlive()) {
      try { clearInterval(passiveTimer); } catch { /* 定时器已不存在 */ }
      return;
    }
    try {
      const data = parseUsage();
      if (!data || Date.now() - lastSave < 60 * 1000) return;
      lastSave = Date.now();
      chrome.storage.local.get('usageCache', (prev) => {
        try {
          const cache = (prev && prev.usageCache) || {};
          cache.gemini = data;
          setStorage({ usageCache: cache });
        } catch { /* 上下文失效时静默忽略 */ }
      });
    } catch { /* 上下文失效时静默忽略 */ }
  }, 5000);
})();
