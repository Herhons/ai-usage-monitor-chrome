(() => {
  if (globalThis.__aiUsageMuseRelayInstalled) return;
  globalThis.__aiUsageMuseRelayInstalled = true;

  // muse.ai「设置」顶部 Subscription 卡片的用量条读数（被动）。
  // 已知文案（来自 Muse 自身状态输出，网页 DOM 未实测）：
  //   "30% of free weekly limit" / "Weekly limit resets Nov 30 at 11:06 PM"
  //   "Additional tokens: 0% used (1B tokens left)"
  // 网页可能是中文界面，所以中英文都认。只在出现「weekly/每周/本周 + 限额/limit」
  // 和重置时间时才写缓存，绝不从整页随便抓一个百分比。
  // 只读页面文字，不碰 Cookie，不发任何请求，不开标签页。
  // 扩展后台开的不可见标签页里，读不到时最多补点「设置」「通用」两个入口。

  let contextDead = false;
  function contextAlive() {
    if (contextDead) return false;
    try { void chrome.runtime.id; return true; } catch { contextDead = true; return false; }
  }

  // 2026-11-25 修 bug：旧版从整页文字里抓「含 % 的行」，聊天记录里的数字（如 85%）
  // 和句子（「重置 11月30日」，和我……」）被当成用量存了进去。
  // 新版只认设置页「使用情况」里那几行固定格式的整行文字，聊天句子不可能整行匹配：
  //   中文：「已使用 46%」「周限额重置时间：11月30日」「额外的使用额度」「已使用 0%（剩余 10 亿个口令）」
  //   英文：「30% of free weekly limit」「Weekly limit resets Nov 30 at 11:06 PM」
  //         「Additional tokens: 0% used (1B tokens left)」
  const RESET_OK_RE = /^(?:\d{1,2}\s*月\s*\d{1,2}\s*日|[A-Z][a-z]{2,8}\.?\s+\d{1,2})(?:[^，,。」"\n]{0,24})$/;
  const L_PCT_ZH = /^已使用\s*(\d{1,3}(?:\.\d+)?)\s*%$/;
  const L_PCT_EN = /^(\d{1,3}(?:\.\d+)?)\s*%\s*of\s*(?:your\s*)?free\s*weekly\s*limit$/i;
  const L_RESET_ZH = /^周限额重置时间\s*[：:]\s*(.{3,30})$/;
  const L_RESET_EN = /^weekly\s*limit\s*resets?\s+(?:on\s+)?(.{3,40})$/i;
  const L_EXTRA_HEAD = /^(?:额外的?使用额度|additional\s*usage)$/i;
  const L_EXTRA_ZH = /^已使用\s*(\d{1,3}(?:\.\d+)?)\s*%\s*(?:[（(]\s*(?:剩余|剩下)?\s*([^）)]{1,30})[）)])?$/;
  const L_EXTRA_EN = /^additional\s*tokens?\s*:?\s*(\d{1,3}(?:\.\d+)?)\s*%\s*used\s*(?:\(([^)]{1,30})\))?$/i;

  function resetOk(r) { return RESET_OK_RE.test(String(r || '').trim()); }

  function trustworthy(data) {
    const w = data && data.weekly;
    if (!w || typeof w.pct !== 'number' || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return false;
    return resetOk(w.reset);
  }

  function linesOf(root) {
    const t = root && root.innerText ? root.innerText : '';
    return t.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  function parseLines(lines) {
    let ri = -1; let reset = '';
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(L_RESET_ZH) || lines[i].match(L_RESET_EN);
      if (m && resetOk(m[1])) { ri = i; reset = m[1].trim(); break; }
    }
    if (ri < 0) return null;
    let xi = lines.length;
    for (let i = ri + 1; i < lines.length; i++) { if (L_EXTRA_HEAD.test(lines[i])) { xi = i; break; } }
    // 百分比只在重置行前后 4 行内、且在「额外额度」标题之前找，取离重置行最近的一行。
    let pct = null; let best = 99;
    for (let i = Math.max(0, ri - 4); i < Math.min(xi, ri + 5); i++) {
      if (i === ri) continue;
      const m = lines[i].match(L_PCT_ZH) || lines[i].match(L_PCT_EN);
      if (m && Math.abs(i - ri) < best) { best = Math.abs(i - ri); pct = Number(m[1]); }
    }
    if (pct == null || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    const data = { weekly: { pct: Math.round(pct * 10) / 10, reset, label: '每周免费额度' }, source: 'page', fetchedAt: Date.now() };
    for (let i = xi + 1; i < Math.min(lines.length, xi + 4); i++) {
      const m = lines[i].match(L_EXTRA_ZH);
      if (m) { data.extra = { pct: Number(m[1]), left: (m[2] || '').trim(), label: '额外额度' }; break; }
    }
    if (!data.extra) {
      for (const l of lines) {
        const m = l.match(L_EXTRA_EN);
        if (m) { data.extra = { pct: Number(m[1]), left: (m[2] || '').replace(/tokens?\s*left/i, '').trim(), label: '额外 token' }; break; }
      }
    }
    return trustworthy(data) ? data : null;
  }

  function parse() {
    // 先找设置弹窗，找不到再看整页（整页里也只认上面那些整行格式）。
    const roots = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]'));
    if (document.body) roots.push(document.body);
    for (const r of roots) { const d = parseLines(linesOf(r)); if (d) return d; }
    return null;
  }

  function setStorage(obj) {
    try { const r = chrome.storage.local.set(obj); if (r && r.catch) r.catch(() => {}); } catch { /* 上下文失效 */ }
  }

  let lastPct = null;
  let lastSave = 0;
  function maybeSave(data) {
    const stable = lastPct != null && Math.abs(lastPct - data.weekly.pct) < 0.01; // 连续两次一致才采纳
    lastPct = data.weekly.pct;
    if (!stable || Date.now() - lastSave < 30000) return;
    lastSave = Date.now();
    try {
      chrome.storage.local.get('usageCache', (prev) => {
        try {
          const cache = (prev && prev.usageCache) || {};
          cache.muse = data;
          setStorage({ usageCache: cache });
        } catch { /* 上下文失效 */ }
      });
    } catch { /* 上下文失效 */ }
  }

  // ===== 后台按需读取（和 relay-grok.js 同一套协议）=====
  // 只在扩展自己开的不可见标签页里补点「设置」「通用」把用量显示出来；
  // 绝不碰用户正在看的标签页，8 秒内最多点一次，只认这两个精确文字，
  // 其它按钮（升级、退出等）一律不点。
  let lastMenuClick = 0;
  let clickStep = 0;
  function tryOpenUsage() {
    if (document.visibilityState !== 'hidden') return false;
    if (Date.now() - lastMenuClick < 8000) return false;
    const wanted = clickStep === 0 ? ['设置', 'Settings'] : ['通用', 'General'];
    const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="menuitem"], [role="tab"]'));
    const hit = nodes.find((n) => {
      const t = String(n.innerText || n.textContent || '').trim();
      const aria = (n.getAttribute && n.getAttribute('aria-label')) || '';
      return wanted.includes(t) || wanted.includes(aria.trim());
    });
    if (!hit) { clickStep = (clickStep + 1) % 2; return false; }
    lastMenuClick = Date.now();
    clickStep = (clickStep + 1) % 2;
    try { hit.click(); return true; } catch { return false; }
  }

  let readLastPct = null;
  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || message.type !== 'AI_USAGE_READ') return;
      try {
        const data = parse();
        if (!data) { tryOpenUsage(); readLastPct = null; sendResponse({ ok: true, data: null }); return true; }
        const stable = readLastPct != null && Math.abs(readLastPct - data.weekly.pct) < 0.01;
        readLastPct = data.weekly.pct;
        sendResponse({ ok: true, data: stable ? data : null });
      } catch (error) {
        try { sendResponse({ ok: false, error: String(error) }); } catch { /* 上下文已失效 */ }
      }
      return true;
    });
  } catch { /* 上下文失效 */ }

  const timer = setInterval(() => {
    if (!contextAlive()) { try { clearInterval(timer); } catch {} return; }
    try { const d = parse(); if (d) maybeSave(d); } catch { /* 页面结构异常 */ }
  }, 3000);
})();
