(() => {
  if (globalThis.__aiUsageGrokRelayInstalled) return;
  globalThis.__aiUsageGrokRelayInstalled = true;

  // grok.com「设置 → 使用量」面板读数。
  //
  // 真实面板长这样（2026-11-13 实测）：
  //   每周 Premium 限额
  //   100% 已使用                    重置2026年11月13日 19:48
  //   Grok Bot 91% · 聊天 9%
  //   额外使用积分 / 余额: US$0.00
  //
  // 2026-11-13 晚修复：上一版把「页面里出现『使用量』字样」当作面板已渲染，
  // 并从整页 innerText 抓第一个百分数当额度，于是在只有侧边栏菜单的页面上
  // 写入 70% / label=「每周限额」/ reset,detail,credits 全空的假数据，还用
  // Date.now() 伪装成刚读到，把真数据覆盖掉。现在改为：
  //   1. 只认「每周 … 限额 / Weekly … Limit」这个面板标题；
  //   2. 百分比只在标题之后的面板片段里取，优先「X% 已使用」；
  //   3. 必须同时拿到「重置…」或分项明细，否则判为面板未就绪，不写缓存；
  //   4. label 一律用页面上真实读到的标题，绝不用兜底字符串。
  // background.js / providers/grok.js 里有一份同样的完整性判据，三处必须同步。

  const DIAG_KEY = '__grokDiag';
  // 扩展 Reload 后，已打开页面里的这份旧 content script 会失去扩展上下文。
  // 检测到就停掉被动缓存定时器，彻底不再碰任何 chrome.* API —— 这正是
  // Chrome 错误列表里「Uncaught Error: Extension context invalidated」的来源。
  let contextDead = false;
  function contextAlive() {
    if (contextDead) return false;
    try { void chrome.runtime.id; return true; }
    catch { contextDead = true; return false; }
  }
  const PANEL_TITLE_RE = /(?:每周\s*(?:Premium\s*)?限额|Weekly\s*(?:Premium\s*)?Limit)/i;
  // 只用于决定「要不要留一份诊断快照」，绝不用于判定面板已就绪。
  const CONTEXT_RE = /已使用|限额|使用量|Premium|Usage|额度/i;
  let lastDiagAt = 0;
  let lastMenuClick = 0;

  // 完整的面板读数必须有真实标题 + 至少一个面板级证据（重置时间或分项明细）。
  // 只有 pct 和兜底 label 的一律判为假数据。
  function trustworthy(data) {
    const w = data && data.weekly;
    if (!w || typeof w.pct !== 'number' || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return false;
    if (!PANEL_TITLE_RE.test(String(w.label || ''))) return false;
    return !!(String(w.reset || '').trim() || String(w.detail || '').trim());
  }

  function pctOf(label) {
    const m = String(label == null ? '' : label).trim().match(/^([\d.]+)\s*%$/);
    return m ? Number(m[1]) : null;
  }

  function addPct(out, value) {
    const v = pctOf(value);
    if (v != null && Number.isFinite(v)) out.push(v);
  }

  // 按 DOM 序收集百分比：先看旧版数字组件，再看所有带 aria-label 的元素。
  function domPercents() {
    const out = [];
    for (const node of document.querySelectorAll('number-flow-react')) {
      addPct(out, node.getAttribute && node.getAttribute('aria-label'));
      addPct(out, node.textContent);
    }
    for (const node of document.querySelectorAll('[aria-label]')) {
      addPct(out, node.getAttribute('aria-label'));
    }
    return out;
  }

  function textPercents(text) {
    const out = [];
    const re = /(?:^|[\s(（])([\d.]+)\s*%/gm;
    let m;
    while ((m = re.exec(text)) !== null && out.length < 20) {
      const v = Number(m[1]);
      if (Number.isFinite(v)) out.push(v);
    }
    return out;
  }

  function creditsLabel() {
    for (const node of document.querySelectorAll('[aria-label]')) {
      const label = (node.getAttribute('aria-label') || '').trim();
      if (/^US\$/i.test(label)) return label;
    }
    // 新版「余额: US$0.00」是普通文本，不再带 aria-label
    const m = String(document.body ? document.body.innerText : '').match(/US\$\s*[\d,.]+/i);
    return m ? m[0] : '';
  }

  function joinPairs(tokens) {
    const out = [];
    let prev = null;
    for (const token of tokens) {
      if (/^\d+(\.\d+)?%$/.test(token)) {
        if (prev != null) {
          out.push(`${prev} ${token}`);
          prev = null;
        } else {
          out.push(token);
        }
      } else {
        if (prev != null) out.push(prev);
        prev = token;
      }
    }
    if (prev != null) out.push(prev);
    return out.join(' · ');
  }

  // 只取面板标题之后、到「额外 / Manage / …」为止的片段。
  // 整页 innerText 里有侧边栏、聊天记录等大量无关百分比，绝不能拿来兜底。
  function panelSegment(text, titleIndex) {
    const tail = text.slice(titleIndex);
    let end = tail.length;
    for (const marker of ['额外', 'Manage', '管理积分', '自动充值']) {
      const i = tail.indexOf(marker);
      if (i > 0 && i < end) end = i;
    }
    return tail.slice(0, Math.min(end, 900));
  }

  function parseUsage() {
    const text = document.body ? document.body.innerText : '';
    if (!text) return null;

    const titleMatch = PANEL_TITLE_RE.exec(text);
    if (!titleMatch) return null;               // 面板没渲染出来，就不猜
    const label = titleMatch[0].trim();         // 真实标题，不用兜底字符串
    const segment = panelSegment(text, titleMatch.index);

    let pct = null;
    const used = segment.match(/([\d.]+)\s*%\s*已使用/);
    if (used) pct = Number(used[1]);
    if (pct == null) {
      const dom = domPercents();
      if (dom.length) pct = dom[0];
    }
    if (pct == null) {
      const inPanel = textPercents(segment);
      if (inPanel.length) pct = inPanel[0];
    }
    if (pct == null || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;

    const resetMatch = segment.match(/重置\s*([0-9]{4}年[0-9]{1,2}月[0-9]{1,2}日[^\n]*)/)
      || segment.match(/重置\s*([0-9]{1,2}月[0-9]{1,2}日[^\n]*)/)
      || segment.match(/(?:Resets?|Next reset)\s*[:：]?\s*([^\n]{4,40})/i);
    const reset = resetMatch ? resetMatch[1].trim() : '';

    let detail = '';
    const startAt = segment.indexOf('Grok Bot');
    if (startAt >= 0) {
      const parts = segment.slice(startAt, Math.min(startAt + 200, segment.length))
        .split('\n').map((s) => s.trim()).filter(Boolean);
      detail = joinPairs(parts);
    }

    // 既没有重置时间也没有分项明细 = 只看到了菜单文字，不是真面板。
    if (!reset && !detail) return null;

    const data = {
      weekly: {
        pct: Math.round(pct * 10) / 10,
        reset,
        detail,
        label,
        credits: creditsLabel()
      },
      fetchedAt: Date.now()
    };
    return trustworthy(data) ? data : null;
  }

  // 新版面板可能要点击「设置 → 使用量」才渲染。只在后台隐藏标签页里补点，
  // 绝不碰用户正在看的标签页；8 秒内最多一次。
  function tryOpenUsagePanel() {
    if (document.visibilityState !== 'hidden') return false;
    if (Date.now() - lastMenuClick < 8000) return false;
    const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="menuitem"], [tabindex]'));
    const hit = nodes.find((n) => {
      const t = String(n.innerText || n.textContent || '').trim();
      if (t === '使用量' || t === 'Usage') return true;
      const aria = n.getAttribute && n.getAttribute('aria-label');
      return /使用量|Usage/i.test(aria || '');
    });
    if (!hit) return false;
    lastMenuClick = Date.now();
    try { hit.click(); return true; } catch { return false; }
  }

  // ===== 现场诊断：解析不出来时留一份只读快照 =====
  function probe() {
    const text = document.body ? document.body.innerText : '';
    const snap = (n, len) => String(n.outerHTML || '').slice(0, len);
    const flows = Array.from(document.querySelectorAll('number-flow-react'))
      .slice(0, 12).map((n) => snap(n, 400));
    const ariaPct = Array.from(document.querySelectorAll('[aria-label]'))
      .filter((n) => /%/.test(n.getAttribute('aria-label') || ''))
      .slice(0, 15).map((n) => snap(n, 300));
    const leafPct = Array.from(document.querySelectorAll('*'))
      .filter((n) => n.children.length === 0 && /^\s*[\d.]+\s*%\s*$/.test(n.textContent || ''))
      .slice(0, 15).map((n) => snap(n, 300));
    const customTags = Array.from(new Set(Array.from(document.querySelectorAll('*'))
      .map((n) => String(n.tagName || '').toLowerCase())
      .filter((t) => t.includes('-')))).slice(0, 40);
    // 只留与用量面板相关的行：整页 innerText 会带出聊天标题等私人内容，不落盘。
    const relevant = text.split('\n').map((s) => s.trim()).filter(Boolean)
      .filter((s) => /%|限额|使用量|已使用|重置|Premium|Usage|额度|Grok Bot|余额|积分|Manage|充值/i.test(s));
    return {
      url: String(location.href),
      title: document.title,
      at: Date.now(),
      text: relevant.slice(0, 60).join(' | ').slice(0, 2000),
      flows, ariaPct, leafPct, customTags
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
    const text = document.body ? document.body.innerText : '';
    if (!CONTEXT_RE.test(text + ' ' + String(location.href))) return;
    lastDiagAt = now;
    try {
      setStorage({
        [DIAG_KEY]: Object.assign({
          reason,
          // panelMatch 现在表示「找到了真正的面板标题」，不再是宽松的菜单文字匹配
          panelMatch: PANEL_TITLE_RE.test(text),
          domPcts: domPercents().slice(0, 10),
          textPcts: textPercents(text).slice(0, 10)
        }, probe(), extra || {})
      });
    } catch { /* 页面结构异常时不影响读数 */ }
  }

  let lastSave = 0;
  // 数字滚动动画中间采样会得到错误数字，要求连续两次读数一致才采纳。
  let lastPct = null;
  function stableEnough(pct) {
    const stable = lastPct != null && Math.abs(lastPct - pct) < 0.01;
    lastPct = pct;
    return stable;
  }

  function saveCache(data) {
    if (!trustworthy(data)) {
      saveDiag('untrustworthy', { weekly: data && data.weekly });
      return;
    }
    if (Date.now() - lastSave < 5000) return;
    lastSave = Date.now();
    try {
      chrome.storage.local.get('usageCache', (prev) => {
        try {
          const cache = (prev && prev.usageCache) || {};
          const old = cache.grok;
          // 旧缓存若是假数据，立刻允许覆盖；真数据 60 秒内不重复写。
          if (old && trustworthy(old) && old.fetchedAt && Date.now() - old.fetchedAt < 60000) return;
          cache.grok = data;
          setStorage({ usageCache: cache });
        } catch { /* 上下文失效时静默忽略 */ }
      });
    } catch { /* 上下文失效时静默忽略 */ }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    if (message.type === 'AI_USAGE_READ') {
      try {
        const data = parseUsage();
        if (!data) {
          const clicked = tryOpenUsagePanel();
          const text = document.body ? document.body.innerText : '';
          saveDiag(PANEL_TITLE_RE.test(text) ? 'panel_title_but_incomplete' : 'no_panel_title', { clicked });
        }
        const ok = data && stableEnough(data.weekly.pct);
        if (ok) saveCache(data);
        else if (data) saveDiag('unstable', { pct: data.weekly.pct });
        sendResponse({ ok: true, data: ok ? data : null });
      } catch (error) {
        try { sendResponse({ ok: false, error: String(error) }); } catch { /* 上下文已失效 */ }
      }
      return true;
    }
    if (message.type !== 'AI_USAGE_GROK') return;
    let sameExt = false;
    try { sameExt = sender?.id === chrome.runtime.id; } catch { return; }
    if (!sameExt) return;
    try { sendResponse({ ok: false, error: 'grok 已改用页面读数' }); } catch { /* 上下文已失效 */ }
    return true;
  });

  // 被动缓存：只要面板出现（用户自己打开也行）就记录，绝不由这里打开标签页。
  // 上下文一旦失效就 clearInterval 自停，旧脚本不会再每 3 秒空转一次。
  const passiveTimer = setInterval(() => {
    if (!contextAlive()) {
      try { clearInterval(passiveTimer); } catch { /* 定时器已不存在 */ }
      return;
    }
    try {
      const data = parseUsage();
      if (!data) { saveDiag('passive_parse_null'); return; }
      if (!stableEnough(data.weekly.pct)) return;
      saveCache(data);
    } catch { /* 上下文失效时静默忽略 */ }
  }, 3000);
})();
