/**
 * NotebookLM Link Collector - Content Script (ISOLATED world)
 * Injects a one-click collect button into the left "来源" / "Sources" panel
 * and renders a popover with deduplication + Plain URL / Markdown one-click copy.
 */
(function () {
  if (window.__NLC_CONTENT_LOADED__) return;
  window.__NLC_CONTENT_LOADED__ = true;

  const MSG_SOURCE = 'NLC_CONTENT_SCRIPT';
  const MSG_TARGET = 'NLC_MAIN_WORLD';

  const BTN_ID = 'nlc-trigger-btn';
  const POPOVER_ID = 'nlc-popover';

  let rawItems = [];
  let fetchedTitleMap = new Map();
  let fetchingTitles = false;
  let exportingAll = false;
  let cancelExportFlag = false;
  let titleFetchProgress = '';
  let dedupeUrlEnabled = true;
  let dedupeTitleEnabled = true;
  let onlyCheckedEnabled = false;
  let ytTimestampEnabled = false;
  let highlightDuplicatesEnabled = false;
  let filterType = 'all'; // 'all' | 'youtube' | 'web'
  let popoverOpen = false;
  let scanning = false;
  let stopScanFlag = false;
  let pendingRequests = new Map();
  let reqSeq = 1;
  let lastPathname = location.pathname;

  // --- Messaging with MAIN world ---
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== MSG_TARGET) return;
    const { type, requestId, items } = event.data;
    if (type === 'SOURCES_UPDATED') {
      if (Array.isArray(items)) {
        rawItems = items;
        updateButtonBadge();
        if (popoverOpen) renderPopoverBody();
      }
    } else if (type === 'SOURCES_RESPONSE') {
      const resolver = pendingRequests.get(requestId);
      if (resolver) {
        pendingRequests.delete(requestId);
        resolver(Array.isArray(items) ? items : []);
      }
    } else if (type === 'SOURCE_TEXT_RESPONSE') {
      const resolver = pendingRequests.get(requestId);
      if (resolver) {
        pendingRequests.delete(requestId);
        resolver(event.data.result || { ok: false, error: '无返回内容' });
      }
    }
  });

  function requestSourceTextFromMain(sourceId) {
    return new Promise((resolve) => {
      if (!sourceId) {
        resolve({ ok: false, error: '缺少来源 ID' });
        return;
      }
      const requestId = reqSeq++;
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        resolve({ ok: false, error: 'NotebookLM 正文请求超时' });
      }, 12000);

      pendingRequests.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });

      window.postMessage({ source: MSG_SOURCE, type: 'FETCH_SOURCE_TEXT', requestId, sourceId }, '*');
    });
  }

  function requestSourcesFromMain(type = 'GET_SOURCES') {
    return new Promise((resolve) => {
      const requestId = reqSeq++;
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        resolve(rawItems.slice());
      }, 1500);

      pendingRequests.set(requestId, (items) => {
        clearTimeout(timer);
        resolve(items);
      });

      window.postMessage({ source: MSG_SOURCE, type, requestId }, '*');
    });
  }

  // --- Helpers ---
  function isNotebookPage() {
    return /^\/notebook\/[^/]+/.test(location.pathname);
  }

  // Tracking / noise query params to ignore when comparing URLs for deduplication
  const IGNORED_QUERY_PARAMS = new Set([
    'spm', 'spm_id_from', 'from', 'from_spmid', 'ref', 'referrer', 'source',
    'fbclid', 'gclid', 'yclid', 'msclkid', 'igshid', 'si', 'pp', 'feature',
    'ab_channel', 't', 'time_continue', 'vd_source', 'share_source',
    'share_medium', 'share_plat', 'share_session_id', 'share_tag', 'share_times',
    'bbid', 'ts', 'isappinstalled', 'chksm', 'scene', 'subscene', 'poc_token',
    'clicktime', 'enterid', 'pass_ticket', 'wx_header', 'ascene', 'devicetype',
    'version', 'lang', 'nettype', 'fontscale', 'exportkey', 'acctmode',
    'wfr', 'for', 'logid', 'rid', 'request_id', 'trace_id', 'track_id',
    'client', 'platform', 'channel', 'app', '_t', '_r', '_'
  ]);

  function extractYouTubeId(u) {
    const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com') {
      if (u.pathname === '/watch') {
        const v = u.searchParams.get('v');
        return v && /^[A-Za-z0-9_-]{11}$/.test(v) ? v : null;
      }
      const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[2];
    }
    return null;
  }

  function canonicalizeUrlForDedupe(rawUrl) {
    const trimmed = String(rawUrl || '').trim().replace(/&amp;/g, '&');
    try {
      const u = new URL(trimmed);

      // 1. YouTube canonical ID (merges youtu.be, m.youtube.com, shorts, &t=, &si=, etc.)
      const ytId = extractYouTubeId(u);
      if (ytId) return `youtube:video:${ytId}`;

      // 2. Normalize host: lowercase, strip www. / m. / mobile. / wap.
      const host = u.hostname.toLowerCase().replace(/^(www|m|mobile|wap)\./, '');

      // 3. Bilibili canonical video ID
      if (host === 'bilibili.com') {
        const bvMatch = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
        if (bvMatch) {
          const p = u.searchParams.get('p');
          return `bilibili:${bvMatch[1].toLowerCase()}${p && p !== '1' ? `:p${p}` : ''}`;
        }
      }

      // 4. WeChat official account articles
      if (host === 'mp.weixin.qq.com') {
        const biz = u.searchParams.get('__biz');
        const mid = u.searchParams.get('mid');
        const idx = u.searchParams.get('idx');
        if (biz && mid) {
          return `weixin:${biz}:${mid}:${idx || '1'}`;
        }
        if (u.pathname.startsWith('/s/')) {
          return `weixin:${u.pathname.replace(/\/+$/, '')}`;
        }
      }

      // 5. Normalize pathname: collapse slashes, drop index.html and trailing slash
      let pathname = u.pathname
        .replace(/\/{2,}/g, '/')
        .replace(/\/index\.(html?|php|aspx?)$/i, '')
        .replace(/\/+$/, '');
      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        // keep as-is if malformed encoding
      }

      // 6. Strip hash & filter tracking query parameters, sort remaining params
      const keptParams = [];
      for (const [k, v] of u.searchParams.entries()) {
        const kl = k.toLowerCase();
        if (
          kl.startsWith('utm_') ||
          kl.startsWith('spm') ||
          kl.startsWith('share_') ||
          kl.startsWith('mc_') ||
          kl.startsWith('_hs') ||
          IGNORED_QUERY_PARAMS.has(kl)
        ) {
          continue;
        }
        keptParams.push([kl, v]);
      }
      keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
      const queryStr = keptParams.map(([k, v]) => `${k}=${v}`).join('&');

      return `${host}${pathname}${queryStr ? '?' + queryStr : ''}`;
    } catch {
      return trimmed.toLowerCase().replace(/#.*$/, '').replace(/\/+$/, '');
    }
  }

  function normalizeTitleForDedupe(title) {
    if (!title || typeof title !== 'string') return '';
    // Ignore if the title is just a raw URL
    if (/^https?:\/\//i.test(title.trim())) return '';
    const cleaned = title
      .toLowerCase()
      .replace(/[\s\u3000]+/g, '')
      .replace(/[《》「」『』【】\[\]()（）"'“”‘’.,，。!！?？:：;；\-—_·…|]/g, '');
    // Only dedupe by title when it's specific enough (>= 6 chars)
    return cleaned.length >= 6 ? cleaned : '';
  }

  function pickBetterItem(existing, candidate) {
    const existingHasTitle = existing.title && existing.title !== existing.url;
    const candidateHasTitle = candidate.title && candidate.title !== candidate.url;
    const existingHttps = existing.url.startsWith('https://');
    const candidateHttps = candidate.url.startsWith('https://');

    // Prefer real title, then https, then shorter (cleaner) URL
    let winner = existing;
    if (!existingHasTitle && candidateHasTitle) {
      winner = candidate;
    } else if (existingHasTitle === candidateHasTitle) {
      if (!existingHttps && candidateHttps) {
        winner = candidate;
      } else if (existingHttps === candidateHttps && candidate.url.length < existing.url.length) {
        winner = candidate;
      }
    }
    return {
      ...winner,
      title: (winner.title && winner.title !== winner.url)
        ? winner.title
        : (existingHasTitle ? existing.title : candidate.title)
    };
  }

  function getDeduplicatedItems() {
    let base = rawItems.slice();

    // Optional: filter to only sources currently checked in the left sidebar
    if (onlyCheckedEnabled) {
      const checkedInfo = getLeftSidebarCheckedState();
      if (checkedInfo.detected) {
        base = base.filter((item) => matchesCheckedSidebar(item, checkedInfo.checkedNormTitles));
      }
    }

    if (!dedupeUrlEnabled && !dedupeTitleEnabled) return base;

    const byUrl = new Map();
    const byTitle = new Map();
    const result = [];

    for (const item of base) {
      const urlKey = dedupeUrlEnabled ? canonicalizeUrlForDedupe(item.url) : null;
      const titleKey = dedupeTitleEnabled ? normalizeTitleForDedupe(getResolvedTitle(item)) : null;

      let existingIdx = -1;
      if (urlKey && byUrl.has(urlKey)) {
        existingIdx = byUrl.get(urlKey);
      } else if (titleKey && byTitle.has(titleKey)) {
        existingIdx = byTitle.get(titleKey);
      }

      if (existingIdx !== -1) {
        result[existingIdx] = pickBetterItem(result[existingIdx], item);
        if (urlKey && !byUrl.has(urlKey)) byUrl.set(urlKey, existingIdx);
        if (titleKey && !byTitle.has(titleKey)) byTitle.set(titleKey, existingIdx);
      } else {
        const idx = result.length;
        result.push(item);
        if (urlKey) byUrl.set(urlKey, idx);
        if (titleKey) byTitle.set(titleKey, idx);
      }
    }
    return result;
  }

  function getDisplayItems() {
    const deduped = getDeduplicatedItems();
    if (filterType === 'youtube') {
      return deduped.filter((item) => isYouTubeUrl(item.url));
    }
    if (filterType === 'web') {
      return deduped.filter((item) => !isYouTubeUrl(item.url));
    }
    return deduped;
  }

  // --- Left Sidebar Checkbox & Duplicate Highlight Helpers ---
  function normalizeSidebarRowTitle(text) {
    return String(text || '')
      .replace(/重复\s*#\d+/g, '')
      .replace(/\.{3,}$|…+$/g, '')
      .toLowerCase()
      .replace(/[\s\u3000]+/g, '')
      .replace(/[《》「」『』【】\[\]()（）"'“”‘’.,，。!！?？:：;；\-—_·…|]/g, '');
  }

  function getSidebarSourceRowInfos() {
    // Prefer dedicated source row containers; fallback to rows containing checkboxes on the left
    const rows = findSourceRowElements();
    const infos = [];
    const seenRows = new Set();

    function extractRowInfo(rowEl) {
      if (!rowEl || seenRows.has(rowEl)) return null;
      const rect = rowEl.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 18 || rect.height > 120 || rect.left > 440) return null;

      // Exclude "全选 / Select all" row
      const rawText = (rowEl.textContent || '').replace(/重复\s*#\d+/g, '').trim();
      if (!rawText || /^(全选|select\s*all|select\s*all\s*sources)$/i.test(rawText)) return null;

      const cbInput = rowEl.querySelector('input[type="checkbox"]');
      const cbRole = rowEl.querySelector('[role="checkbox"], mat-checkbox');
      let checked = null;
      if (cbInput) {
        checked = Boolean(cbInput.checked);
      } else if (cbRole) {
        checked =
          cbRole.getAttribute('aria-checked') === 'true' ||
          cbRole.classList.contains('mat-mdc-checkbox-checked') ||
          cbRole.classList.contains('mdc-checkbox--selected');
      }

      seenRows.add(rowEl);
      return {
        el: rowEl,
        rawTitle: rawText,
        normTitle: normalizeSidebarRowTitle(rawText),
        checked
      };
    }

    for (const r of rows) {
      const info = extractRowInfo(r);
      if (info) infos.push(info);
    }

    // Fallback: locate via left-side checkboxes if class names differ
    if (infos.length === 0) {
      const cbs = document.querySelectorAll('input[type="checkbox"], [role="checkbox"]');
      for (const cb of cbs) {
        if (cb.closest(`#${POPOVER_ID}`)) continue;
        const r = cb.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || r.left > 440 || r.top < 120) continue;
        let rowEl = cb.parentElement;
        for (let step = 0; step < 5 && rowEl; step++) {
          const rr = rowEl.getBoundingClientRect();
          if (rr.width >= 140 && rr.width <= 460 && rr.height >= 24 && rr.height <= 90) break;
          rowEl = rowEl.parentElement;
        }
        const info = extractRowInfo(rowEl);
        if (info) infos.push(info);
      }
    }

    return infos;
  }

  function getLeftSidebarCheckedState() {
    const infos = getSidebarSourceRowInfos().filter((x) => x.checked !== null);
    if (infos.length === 0) {
      return { detected: false, checkedNormTitles: [] };
    }
    const checkedNormTitles = infos
      .filter((x) => x.checked && x.normTitle.length >= 2)
      .map((x) => x.normTitle);
    return { detected: true, checkedNormTitles };
  }

  function matchesCheckedSidebar(item, checkedNormTitles) {
    if (!checkedNormTitles.length) return false;
    const candidates = [
      normalizeSidebarRowTitle(item.title || ''),
      normalizeSidebarRowTitle(getResolvedTitle(item))
    ].filter((s) => s.length >= 2);

    for (const c of candidates) {
      for (const rowNorm of checkedNormTitles) {
        // Handle truncated sidebar titles (e.g. "30岁成为清华最年轻博导37岁" vs full title)
        const minLen = Math.min(c.length, rowNorm.length);
        if (minLen >= 6 && (c.startsWith(rowNorm) || rowNorm.startsWith(c) || c.includes(rowNorm))) {
          return true;
        }
        if (c === rowNorm) return true;
      }
    }
    return false;
  }

  function clearSidebarDuplicateHighlights() {
    document.querySelectorAll('.nlc-dup-row').forEach((el) => el.classList.remove('nlc-dup-row'));
    document.querySelectorAll('.nlc-dup-badge').forEach((el) => el.remove());
  }

  function applySidebarDuplicateHighlights() {
    clearSidebarDuplicateHighlights();
    if (!highlightDuplicatesEnabled) return 0;

    const infos = getSidebarSourceRowInfos();
    const counts = new Map();
    let dupRows = 0;

    for (const info of infos) {
      if (!info.normTitle || info.normTitle.length < 4) continue;
      const seenCount = (counts.get(info.normTitle) || 0) + 1;
      counts.set(info.normTitle, seenCount);

      if (seenCount >= 2) {
        dupRows++;
        info.el.classList.add('nlc-dup-row');
        const badge = document.createElement('span');
        badge.className = 'nlc-dup-badge';
        badge.textContent = `重复 #${seenCount}`;
        badge.title = '左侧列表中存在相同标题的重复来源';
        info.el.appendChild(badge);
      }
    }
    return dupRows;
  }

  function getNotebookTitle() {
    const raw = (document.title || '')
      .replace(/\s*[-–|]\s*(Google\s+)?Notebook(LM)?.*$/i, '')
      .trim();
    return raw || 'NotebookLM_来源正文';
  }

  function sanitizeFilename(name) {
    return String(name || 'notebook')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 60);
  }

  function triggerMarkdownDownload(filename, content) {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function exportAllContentMarkdown() {
    if (exportingAll) {
      cancelExportFlag = true;
      return;
    }
    const items = getDisplayItems();
    if (!items.length) return;

    exportingAll = true;
    cancelExportFlag = false;
    const total = items.length;
    let done = 0;
    let okCount = 0;
    const results = new Array(total);

    titleFetchProgress = `正在打包正文 0/${total}…`;
    renderPopoverBody();

    const CONCURRENCY = 4;
    let cursor = 0;

    async function worker() {
      while (cursor < total && !cancelExportFlag) {
        const idx = cursor++;
        const item = items[idx];
        const title = getResolvedTitle(item);
        const res = await fetchBestContentForItem(item, title);
        results[idx] = { item, title, res };
        if (res && res.ok) okCount++;
        done++;
        titleFetchProgress = `正在打包正文 ${done}/${total}…`;
        updateStatusText();
        const exportBtn = document.getElementById('nlc-export-all-md');
        if (exportBtn) exportBtn.textContent = `停止导出 (${done}/${total})`;
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()));

    exportingAll = false;

    if (cancelExportFlag) {
      cancelExportFlag = false;
      titleFetchProgress = '已取消导出';
      if (popoverOpen) renderPopoverBody();
      return;
    }

    const nbTitle = getNotebookTitle();
    const now = new Date();
    const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;

    const tocLines = results.map((r, i) => `${i + 1}. [${escapeMarkdownTitle(r.title)}](${r.item.url})`);
    const sections = results.map((r, i) => {
      if (r.res && r.res.ok && r.res.content) {
        // Strip leading "# title" from individual content since we add "## N. title"
        const bodyWithoutH1 = r.res.content.replace(/^#\s+[^\n]+\n+/, '');
        return `## ${i + 1}. ${r.title}\n\n${bodyWithoutH1}`;
      }
      const errMsg = (r.res && r.res.error) || '提取失败';
      return `## ${i + 1}. ${r.title}\n\n链接：${r.item.url}\n\n> 正文提取失败：${errMsg}`;
    });

    const fullMd = [
      `# ${nbTitle} - 来源正文汇总`,
      '',
      `- 导出时间：${now.toLocaleString()}`,
      `- 来源数量：${total} 条（成功提取正文 ${okCount} 条）`,
      '',
      '## 目录',
      '',
      tocLines.join('\n'),
      '',
      '---',
      '',
      sections.join('\n\n---\n\n'),
      ''
    ].join('\n');

    const filename = `${sanitizeFilename(nbTitle)}_正文汇总_${dateStr}.md`;
    triggerMarkdownDownload(filename, fullMd);

    titleFetchProgress = `已导出 ${filename}（成功 ${okCount}/${total}）`;
    if (popoverOpen) renderPopoverBody();
  }

  function escapeMarkdownTitle(title) {
    return String(title || '')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\[/g, '\\[')
      .replace(/\]/g, '\\]')
      .trim();
  }

  function formatPlainLinks(items) {
    return items.map((item) => item.url).join('\n');
  }

  function formatMarkdownLinks(items) {
    return items
      .map((item, idx) => {
        const title = escapeMarkdownTitle(getResolvedTitle(item));
        return `${idx + 1}. [${title}](${item.url})`;
      })
      .join('\n');
  }

  function needsTitleFetch(item) {
    const t = (item.title || '').trim();
    if (!t) return true;
    if (t === item.url || /^https?:\/\//i.test(t)) return true;
    if (t.endsWith('...') || t.endsWith('…')) return true;
    return false;
  }

  function getResolvedTitle(item) {
    const fetched = fetchedTitleMap.get(item.url);
    if (fetched) return fetched;
    return (item.title || '').trim() || item.url;
  }

  function fetchContentFromBackground(url, title) {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
          resolve({ ok: false, error: '插件上下文不可用，请刷新页面' });
          return;
        }
        chrome.runtime.sendMessage(
          { type: 'FETCH_PAGE_CONTENT', url, title, includeTimestamps: ytTimestampEnabled },
          (resp) => {
            if (chrome.runtime.lastError || !resp) {
              resolve({ ok: false, error: '后台提取失败，请刷新插件后重试' });
            } else {
              resolve(resp);
            }
          }
        );
      } catch {
        resolve({ ok: false, error: '提取异常' });
      }
    });
  }

  function isYouTubeUrl(url) {
    try {
      return Boolean(extractYouTubeId(new URL(url)));
    } catch {
      return false;
    }
  }

  async function fetchBestContentForItem(item, resolvedTitle) {
    const yt = isYouTubeUrl(item.url);

    // If user explicitly wants YouTube timestamps [MM:SS], try YouTube direct caption API first
    if (yt && ytTimestampEnabled) {
      const ytRes = await fetchContentFromBackground(item.url, resolvedTitle);
      if (ytRes && ytRes.ok && ytRes.kind === 'youtube-transcript' && ytRes.content) {
        return ytRes;
      }
    }

    // Primary channel: NotebookLM's own stored full transcript / article body via hizoJc
    if (item.id) {
      const nbRes = await requestSourceTextFromMain(item.id);
      if (nbRes && nbRes.ok && nbRes.content) {
        const finalTitle = resolvedTitle || nbRes.title || item.url;
        return {
          ok: true,
          kind: yt ? 'notebooklm-yt' : 'notebooklm-article',
          content: `# ${finalTitle}\n链接：${item.url}\n\n${nbRes.content}`
        };
      }
    }

    // Fallback: background direct fetch (YouTube with cookies / webpage HTML)
    return await fetchContentFromBackground(item.url, resolvedTitle);
  }
  function fetchTitleFromBackground(url) {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
          resolve(null);
          return;
        }
        chrome.runtime.sendMessage({ type: 'FETCH_PAGE_TITLE', url }, (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.title) {
            resolve(null);
          } else {
            resolve(resp.title);
          }
        });
      } catch {
        resolve(null);
      }
    });
  }

  async function enrichPageTitles(forceAll = false) {
    if (fetchingTitles) return;
    const items = getDisplayItems();
    const targets = items.filter((item) => {
      if (fetchedTitleMap.has(item.url)) return false;
      return forceAll ? true : needsTitleFetch(item);
    });
    if (targets.length === 0) return;

    fetchingTitles = true;
    let done = 0;
    let updated = 0;
    const total = targets.length;
    titleFetchProgress = `正在获取网页标题 0/${total}…`;
    updateStatusText();

    const CONCURRENCY = 6;
    let cursor = 0;

    async function worker() {
      while (cursor < targets.length) {
        const idx = cursor++;
        const item = targets[idx];
        const title = await fetchTitleFromBackground(item.url);
        if (title) {
          fetchedTitleMap.set(item.url, title);
          // Also backfill rawItems so title-based dedupe benefits immediately
          for (const r of rawItems) {
            if (r.url === item.url && (forceAll || needsTitleFetch(r))) {
              r.title = title;
            }
          }
          updated++;
        } else {
          // Mark attempted so auto-enrich doesn't retry endlessly
          if (!forceAll) fetchedTitleMap.set(item.url, '');
        }
        done++;
        titleFetchProgress = `正在获取网页标题 ${done}/${total}…`;
        updateStatusText();
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()));

    fetchingTitles = false;
    titleFetchProgress = updated > 0 ? `已补全 ${updated} 条文章页标题` : '';
    updateButtonBadge();
    if (popoverOpen) renderPopoverBody();
  }

  function updateStatusText() {
    const statusEl = document.getElementById('nlc-status');
    if (statusEl && titleFetchProgress) {
      statusEl.textContent = titleFetchProgress;
    }
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback textarea copy
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    }
  }

  function getDomainLabel(url) {
    try {
      const u = new URL(url);
      return u.hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  }

  // --- Direct DOM anchor scan (supplementary) ---
  function scanSidebarAnchors() {
    const found = [];
    const anchors = document.querySelectorAll('a[href^="http://"], a[href^="https://"]');
    for (const a of anchors) {
      const rect = a.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.left > 480) continue;
      const href = a.href;
      if (
        href.includes('notebook.google.com') ||
        href.includes('notebooklm.google.com') ||
        href.includes('policies.google.com') ||
        href.includes('support.google.com') ||
        href.includes('accounts.google.com')
      ) {
        continue;
      }
      found.push({
        id: null,
        title: (a.textContent || a.getAttribute('aria-label') || href).trim(),
        url: href,
        via: 'dom'
      });
    }
    return found;
  }

  function mergeItems(base, extra) {
    const merged = base.slice();
    for (const item of extra) {
      if (!item || !item.url) continue;
      const exists = merged.some(
        (x) => (item.id && x.id === item.id && x.url === item.url) || (!item.id && x.url === item.url)
      );
      if (!exists) merged.push(item);
    }
    return merged;
  }

  // --- Optional active DOM click-through fallback ---
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function findSourceRowElements() {
    // Common NotebookLM source row selectors
    const selectors = [
      '.single-source-container',
      '[class*="source-item"]',
      '[class*="source-row"]'
    ];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 20 && r.left < 420;
      });
      if (els.length > 0) return els;
    }
    return [];
  }

  function findVisibleExternalLinkInLeftPanel() {
    const anchors = document.querySelectorAll('a[href^="http://"], a[href^="https://"]');
    for (const a of anchors) {
      const r = a.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.left > 560) continue;
      const href = a.href;
      if (
        href.includes('notebook.google.com') ||
        href.includes('notebooklm.google.com') ||
        href.includes('policies.google.com') ||
        href.includes('support.google.com') ||
        href.includes('accounts.google.com')
      ) {
        continue;
      }
      return href;
    }
    return null;
  }

  function findBackButtonInLeftPanel() {
    const buttons = document.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      const r = btn.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.left > 420 || r.top > 180) continue;
      const label = (btn.getAttribute('aria-label') || btn.textContent || '').toLowerCase();
      if (
        label.includes('返回') ||
        label.includes('关闭') ||
        label.includes('back') ||
        label.includes('close') ||
        label.includes('arrow_back')
      ) {
        return btn;
      }
    }
    return null;
  }

  async function runActiveDomScan(statusEl) {
    if (scanning) return;
    scanning = true;
    stopScanFlag = false;

    const rows = findSourceRowElements();
    if (rows.length === 0) {
      scanning = false;
      if (statusEl) statusEl.textContent = '未找到可点击的来源条目，建议点击「刷新页面自动捕获」';
      return;
    }

    const collected = [];
    for (let i = 0; i < rows.length; i++) {
      if (stopScanFlag) break;
      const currentRows = findSourceRowElements();
      const row = currentRows[i];
      if (!row) break;

      const title = (row.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (statusEl) statusEl.textContent = `正在扫描 ${i + 1} / ${rows.length}…`;

      row.scrollIntoView({ block: 'center' });
      const clickTarget = row.querySelector('[class*="title"], span, p') || row;
      clickTarget.click();
      await sleep(550);

      const url = findVisibleExternalLinkInLeftPanel();
      if (url) {
        collected.push({ id: null, title: title || url, url, via: 'scan' });
      }

      const backBtn = findBackButtonInLeftPanel();
      if (backBtn) {
        backBtn.click();
        await sleep(350);
      }
    }

    rawItems = mergeItems(rawItems, collected);
    scanning = false;
    updateButtonBadge();
    renderPopoverBody();
  }

  // --- UI: Locate left "来源" / "Sources" header ---
  function findSourcesHeaderContainer() {
    const targetLabels = new Set(['来源', 'Sources']);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.id === BTN_ID || node.closest(`#${POPOVER_ID}`)) continue;
      // Only inspect elements with short direct text
      if (node.children.length > 1) continue;
      const txt = (node.textContent || '').trim();
      if (!targetLabels.has(txt)) continue;

      const rect = node.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.left > 280 || rect.top > 180) continue;

      // Walk up to the flex/header row container
      let container = node.parentElement;
      for (let step = 0; step < 3 && container; step++) {
        const cr = container.getBoundingClientRect();
        if (cr.width >= 160 && cr.width <= 460 && cr.height >= 28 && cr.height <= 72) {
          return { container, labelEl: node };
        }
        container = container.parentElement;
      }
      return { container: node.parentElement, labelEl: node };
    }
    return null;
  }

  function createTriggerButton(isFloating = false) {
    const btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.className = isFloating ? 'nlc-trigger-btn nlc-floating' : 'nlc-trigger-btn';
    btn.title = '一键收集左侧所有来源链接';
    btn.innerHTML = `
      <svg class="nlc-icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
        <path fill="currentColor" d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/>
      </svg>
      <span class="nlc-btn-text">收集链接</span>
      <span class="nlc-badge" style="display:none;">0</span>
    `;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePopover();
    });
    return btn;
  }

  function updateButtonBadge() {
    const btn = document.getElementById(BTN_ID);
    if (!btn) return;
    const badge = btn.querySelector('.nlc-badge');
    if (!badge) return;
    const items = getDisplayItems();
    if (items.length > 0) {
      badge.textContent = String(items.length);
      badge.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
    }
  }

  function ensureButtonInjected() {
    if (!isNotebookPage()) {
      const existing = document.getElementById(BTN_ID);
      if (existing) existing.remove();
      closePopover();
      return;
    }

    const existing = document.getElementById(BTN_ID);
    const headerInfo = findSourcesHeaderContainer();

    if (headerInfo && headerInfo.container) {
      if (existing) {
        // If it was floating before and now the header is ready, relocate it cleanly
        if (existing.classList.contains('nlc-floating')) {
          existing.classList.remove('nlc-floating');
          insertIntoHeader(headerInfo.container, headerInfo.labelEl, existing);
        }
        return;
      }
      const btn = createTriggerButton(false);
      insertIntoHeader(headerInfo.container, headerInfo.labelEl, btn);
      updateButtonBadge();
    } else if (!existing) {
      // Fallback floating button if header not yet matched
      const btn = createTriggerButton(true);
      document.body.appendChild(btn);
      updateButtonBadge();
    }
  }

  function insertIntoHeader(container, labelEl, btn) {
    // Insert right after the "来源" label so it stays neatly between "来源" and the collapse icon
    if (labelEl && labelEl.parentElement === container) {
      labelEl.insertAdjacentElement('afterend', btn);
    } else {
      container.appendChild(btn);
    }
  }

  // --- Popover UI ---
  async function togglePopover() {
    if (popoverOpen) {
      closePopover();
      return;
    }
    popoverOpen = true;
    const mainItems = await requestSourcesFromMain('GET_SOURCES');
    const domItems = scanSidebarAnchors();
    rawItems = mergeItems(mainItems, domItems);
    updateButtonBadge();
    openPopover();
    // Auto-fetch real webpage titles for items missing/truncated titles
    enrichPageTitles(false);
  }

  function closePopover() {
    popoverOpen = false;
    stopScanFlag = true;
    const pop = document.getElementById(POPOVER_ID);
    if (pop) pop.remove();
  }

  function openPopover() {
    let pop = document.getElementById(POPOVER_ID);
    if (!pop) {
      pop = document.createElement('div');
      pop.id = POPOVER_ID;
      pop.className = 'nlc-popover';
      pop.addEventListener('click', (e) => e.stopPropagation());
      document.body.appendChild(pop);
    }

    // Position near the trigger button
    const btn = document.getElementById(BTN_ID);
    if (btn) {
      const r = btn.getBoundingClientRect();
      const top = Math.min(r.bottom + 8, window.innerHeight - 420);
      const left = Math.max(12, Math.min(r.left, window.innerWidth - 400));
      pop.style.top = `${Math.max(12, top)}px`;
      pop.style.left = `${left}px`;
    } else {
      pop.style.top = '110px';
      pop.style.left = '16px';
    }

    renderPopoverBody();
  }

  function showToast(el, msg) {
    if (!el) return;
    const original = el.dataset.origText || el.textContent;
    el.dataset.origText = original;
    el.textContent = msg;
    el.classList.add('nlc-btn-success');
    setTimeout(() => {
      el.textContent = original;
      el.classList.remove('nlc-btn-success');
    }, 1800);
  }

  function renderPopoverBody() {
    const pop = document.getElementById(POPOVER_ID);
    if (!pop) return;

    const dedupedAll = getDeduplicatedItems();
    const ytCount = dedupedAll.filter((x) => isYouTubeUrl(x.url)).length;
    const webCount = dedupedAll.length - ytCount;

    const displayItems = getDisplayItems();
    const totalCount = rawItems.length;
    const uniqueCount = displayItems.length;
    const removedCount = Math.max(0, totalCount - dedupedAll.length);

    const countText =
      removedCount > 0 && !onlyCheckedEnabled
        ? `${dedupedAll.length} 条（已去重 ${removedCount} 条）`
        : `当前 ${uniqueCount} 条`;

    pop.innerHTML = `
      <div class="nlc-header">
        <div class="nlc-title-wrap">
          <span class="nlc-title">左侧来源链接</span>
          <span class="nlc-count">${countText}</span>
        </div>
        <button type="button" class="nlc-close-btn" title="关闭">✕</button>
      </div>

      <div class="nlc-filter-bar">
        <div class="nlc-tabs">
          <button type="button" class="nlc-tab ${filterType === 'all' ? 'nlc-tab-active' : ''}" data-filter="all">
            全部 (${dedupedAll.length})
          </button>
          <button type="button" class="nlc-tab ${filterType === 'youtube' ? 'nlc-tab-active' : ''}" data-filter="youtube">
            YouTube (${ytCount})
          </button>
          <button type="button" class="nlc-tab ${filterType === 'web' ? 'nlc-tab-active' : ''}" data-filter="web">
            网页 (${webCount})
          </button>
        </div>
        <div class="nlc-toolbar-actions">
          <button type="button" class="nlc-link-btn" id="nlc-fetch-titles-btn" title="抓取每个链接文章页的真实标题" ${fetchingTitles || uniqueCount === 0 ? 'disabled' : ''}>
            ${fetchingTitles ? '获取中…' : '补全标题'}
          </button>
          <button type="button" class="nlc-link-btn" id="nlc-rescan-btn" title="重新从页面数据读取">刷新</button>
        </div>
      </div>

      <div class="nlc-toolbar">
        <div class="nlc-checkbox-group">
          <label class="nlc-checkbox-label" title="忽略追踪参数、#锚点、http/https、www/m 及 YouTube/B站/微信短长链差异">
            <input type="checkbox" id="nlc-dedupe-url" ${dedupeUrlEnabled ? 'checked' : ''} />
            <span>链接去重</span>
          </label>
          <label class="nlc-checkbox-label" title="合并标题完全相同的重复收录文章">
            <input type="checkbox" id="nlc-dedupe-title" ${dedupeTitleEnabled ? 'checked' : ''} />
            <span>同标题去重</span>
          </label>
          <label class="nlc-checkbox-label" title="只显示并导出 NotebookLM 左侧已勾选的来源">
            <input type="checkbox" id="nlc-only-checked" ${onlyCheckedEnabled ? 'checked' : ''} />
            <span>仅已勾选</span>
          </label>
          <label class="nlc-checkbox-label" title="提取 YouTube 字幕正文时保留 [02:15] 时间戳">
            <input type="checkbox" id="nlc-yt-ts" ${ytTimestampEnabled ? 'checked' : ''} />
            <span>YT时间戳</span>
          </label>
        </div>
      </div>

      <div class="nlc-copy-bar">
        <button type="button" class="nlc-primary-btn" id="nlc-copy-plain" ${uniqueCount === 0 ? 'disabled' : ''}>
          复制纯链接 (${uniqueCount})
        </button>
        <button type="button" class="nlc-secondary-btn" id="nlc-copy-md" ${uniqueCount === 0 ? 'disabled' : ''}>
          复制 Markdown (${uniqueCount})
        </button>
        <button type="button" class="nlc-export-btn" id="nlc-export-all-md" ${uniqueCount === 0 && !exportingAll ? 'disabled' : ''}>
          ${exportingAll ? '停止导出…' : `导出全部正文 .md (${uniqueCount})`}
        </button>
      </div>

      <div class="nlc-list" id="nlc-list"></div>

      <div class="nlc-footer">
        <span class="nlc-status" id="nlc-status">${titleFetchProgress}</span>
        <div class="nlc-footer-actions">
          <button type="button" class="nlc-link-btn ${highlightDuplicatesEnabled ? 'nlc-link-btn-active' : ''}" id="nlc-highlight-dup-btn" title="在左侧来源列表中用黄色标出重复条目，方便清理">
            ${highlightDuplicatesEnabled ? '取消重复高亮' : '高亮左侧重复'}
          </button>
          <button type="button" class="nlc-link-btn" id="nlc-dom-scan-btn">
            ${scanning ? '停止扫描' : '逐条扫描'}
          </button>
        </div>
      </div>
    `;

    // Bind header & filter tabs
    pop.querySelector('.nlc-close-btn').addEventListener('click', closePopover);

    pop.querySelectorAll('.nlc-tab').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        filterType = tabBtn.dataset.filter || 'all';
        renderPopoverBody();
      });
    });

    pop.querySelector('#nlc-dedupe-url').addEventListener('change', (e) => {
      dedupeUrlEnabled = e.target.checked;
      updateButtonBadge();
      renderPopoverBody();
    });

    pop.querySelector('#nlc-dedupe-title').addEventListener('change', (e) => {
      dedupeTitleEnabled = e.target.checked;
      updateButtonBadge();
      renderPopoverBody();
    });

    pop.querySelector('#nlc-only-checked').addEventListener('change', (e) => {
      onlyCheckedEnabled = e.target.checked;
      if (onlyCheckedEnabled) {
        const st = getLeftSidebarCheckedState();
        if (!st.detected) {
          titleFetchProgress = '未检测到左侧勾选框，已显示全部';
        }
      }
      updateButtonBadge();
      renderPopoverBody();
    });

    pop.querySelector('#nlc-yt-ts').addEventListener('change', (e) => {
      ytTimestampEnabled = e.target.checked;
      titleFetchProgress = ytTimestampEnabled
        ? '已开启 YouTube 字幕时间戳 [MM:SS]'
        : '已关闭 YouTube 字幕时间戳';
      updateStatusText();
    });

    pop.querySelector('#nlc-export-all-md').addEventListener('click', () => {
      exportAllContentMarkdown();
    });

    pop.querySelector('#nlc-highlight-dup-btn').addEventListener('click', () => {
      highlightDuplicatesEnabled = !highlightDuplicatesEnabled;
      const count = applySidebarDuplicateHighlights();
      titleFetchProgress = highlightDuplicatesEnabled
        ? count > 0
          ? `已在左侧高亮标出 ${count} 条重复来源`
          : '左侧当前未发现重复标题来源'
        : '已取消左侧重复高亮';
      renderPopoverBody();
    });

    pop.querySelector('#nlc-fetch-titles-btn').addEventListener('click', () => {
      // Clear empty sentinel markers so user can retry all
      for (const [k, v] of fetchedTitleMap.entries()) {
        if (!v) fetchedTitleMap.delete(k);
      }
      enrichPageTitles(true);
    });

    pop.querySelector('#nlc-rescan-btn').addEventListener('click', async () => {
      const mainItems = await requestSourcesFromMain('FORCE_RESCAN');
      const domItems = scanSidebarAnchors();
      rawItems = mergeItems(mainItems, domItems);
      updateButtonBadge();
      renderPopoverBody();
    });

    const plainBtn = pop.querySelector('#nlc-copy-plain');
    plainBtn.addEventListener('click', async () => {
      const items = getDisplayItems();
      if (!items.length) return;
      const ok = await copyToClipboard(formatPlainLinks(items));
      showToast(plainBtn, ok ? `已复制 ${items.length} 条！` : '复制失败');
    });

    const mdBtn = pop.querySelector('#nlc-copy-md');
    mdBtn.addEventListener('click', async () => {
      const items = getDisplayItems();
      if (!items.length) return;
      const ok = await copyToClipboard(formatMarkdownLinks(items));
      showToast(mdBtn, ok ? `已复制 ${items.length} 条！` : '复制失败');
    });

    const statusEl = pop.querySelector('#nlc-status');
    const domScanBtn = pop.querySelector('#nlc-dom-scan-btn');
    domScanBtn.addEventListener('click', () => {
      if (scanning) {
        stopScanFlag = true;
        domScanBtn.textContent = '逐条扫描兜底';
      } else {
        domScanBtn.textContent = '停止扫描';
        runActiveDomScan(statusEl);
      }
    });

    // Populate list or empty state
    const listEl = pop.querySelector('#nlc-list');
    if (displayItems.length === 0) {
      if (rawItems.length > 0 && (filterType !== 'all' || onlyCheckedEnabled)) {
        listEl.innerHTML = `
          <div class="nlc-empty">
            <p class="nlc-empty-title">当前筛选条件下暂无匹配链接</p>
            <p class="nlc-empty-desc">
              ${onlyCheckedEnabled ? '请确认左侧来源列表已勾选至少一条，或取消「仅已勾选」。' : '可切换上方「全部」查看其他类型的来源链接。'}
            </p>
          </div>
        `;
      } else {
        listEl.innerHTML = `
          <div class="nlc-empty">
            <p class="nlc-empty-title">暂未捕获到网页链接</p>
            <p class="nlc-empty-desc">
              如果此页面是在安装插件前打开的，刷新一次即可自动捕获左侧全部来源链接。
            </p>
            <button type="button" class="nlc-primary-btn nlc-reload-btn" id="nlc-reload-btn">
              刷新页面并自动捕获
            </button>
          </div>
        `;
        listEl.querySelector('#nlc-reload-btn').addEventListener('click', () => {
          location.reload();
        });
      }
    } else {
      const frag = document.createDocumentFragment();
      displayItems.forEach((item, idx) => {
        const row = document.createElement('div');
        row.className = 'nlc-item';

        const info = document.createElement('div');
        info.className = 'nlc-item-info';

        const resolvedTitle = getResolvedTitle(item);
        const yt = isYouTubeUrl(item.url);

        const titleLink = document.createElement('a');
        titleLink.className = 'nlc-item-title';
        titleLink.href = item.url;
        titleLink.target = '_blank';
        titleLink.rel = 'noopener noreferrer';
        if (yt) {
          const ytTag = document.createElement('span');
          ytTag.className = 'nlc-yt-tag';
          ytTag.textContent = 'YT';
          titleLink.appendChild(ytTag);
        }
        titleLink.appendChild(document.createTextNode(`${idx + 1}. ${resolvedTitle}`));
        titleLink.title = resolvedTitle;

        const urlSub = document.createElement('div');
        urlSub.className = 'nlc-item-url';
        urlSub.textContent = `${getDomainLabel(item.url)} · ${item.url}`;
        urlSub.title = item.url;

        info.appendChild(titleLink);
        info.appendChild(urlSub);

        const actionsWrap = document.createElement('div');
        actionsWrap.className = 'nlc-item-actions';

        const copyOneBtn = document.createElement('button');
        copyOneBtn.type = 'button';
        copyOneBtn.className = 'nlc-item-copy';
        copyOneBtn.textContent = '链接';
        copyOneBtn.title = '复制该链接';
        copyOneBtn.addEventListener('click', async () => {
          const ok = await copyToClipboard(item.url);
          showToast(copyOneBtn, ok ? '已复制' : '失败');
        });

        const copyBodyBtn = document.createElement('button');
        copyBodyBtn.type = 'button';
        copyBodyBtn.className = yt ? 'nlc-item-copy nlc-item-body nlc-item-yt' : 'nlc-item-copy nlc-item-body';
        copyBodyBtn.textContent = '复制正文';
        copyBodyBtn.title = yt ? '提取并复制 YouTube 字幕正文' : '提取并复制该文章页正文';
        copyBodyBtn.addEventListener('click', async () => {
          if (copyBodyBtn.disabled) return;
          copyBodyBtn.disabled = true;
          copyBodyBtn.textContent = '提取中…';
          const status = document.getElementById('nlc-status');
          if (status) status.textContent = yt ? '正在提取 YouTube 字幕…' : '正在提取文章正文…';

          const res = await fetchBestContentForItem(item, resolvedTitle);
          copyBodyBtn.disabled = false;
          copyBodyBtn.textContent = '复制正文';

          if (res && res.ok && res.content) {
            const ok = await copyToClipboard(res.content);
            if (ok) {
              const charCount = res.content.length;
              const label =
                res.kind === 'youtube-transcript'
                  ? 'YouTube 字幕正文'
                  : res.kind === 'notebooklm-yt'
                    ? 'NotebookLM YouTube 字幕正文'
                    : res.kind === 'notebooklm-article'
                      ? 'NotebookLM 来源正文'
                      : res.kind === 'youtube-description'
                        ? 'YouTube 视频简介（无字幕）'
                        : '文章正文';
              titleFetchProgress = `已复制${label}（${charCount} 字）`;
              updateStatusText();
              showToast(copyBodyBtn, '已复制');
            } else {
              showToast(copyBodyBtn, '复制失败');
            }
          } else {
            titleFetchProgress = (res && res.error) || '提取失败';
            updateStatusText();
            showToast(copyBodyBtn, '失败');
          }
        });

        actionsWrap.appendChild(copyOneBtn);
        actionsWrap.appendChild(copyBodyBtn);

        row.appendChild(info);
        row.appendChild(actionsWrap);
        frag.appendChild(row);
      });
      listEl.appendChild(frag);
    }
  }

  // Close popover when clicking outside
  document.addEventListener('click', (e) => {
    if (!popoverOpen) return;
    const pop = document.getElementById(POPOVER_ID);
    const btn = document.getElementById(BTN_ID);
    if (pop && !pop.contains(e.target) && btn && !btn.contains(e.target)) {
      closePopover();
    }
  });

  // Close popover on Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popoverOpen) {
      closePopover();
    }
  });

  // --- Observe SPA navigation & DOM updates ---
  function checkRouteChange() {
    if (location.pathname !== lastPathname) {
      lastPathname = location.pathname;
      rawItems = [];
      closePopover();
      setTimeout(async () => {
        ensureButtonInjected();
        if (isNotebookPage()) {
          rawItems = await requestSourcesFromMain('GET_SOURCES');
          updateButtonBadge();
        }
      }, 400);
    }
  }

  let injectTimer = null;
  const observer = new MutationObserver(() => {
    checkRouteChange();
    if (injectTimer) return;
    injectTimer = setTimeout(() => {
      injectTimer = null;
      ensureButtonInjected();
    }, 300);
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  // Initial mount
  setTimeout(async () => {
    ensureButtonInjected();
    if (isNotebookPage()) {
      rawItems = await requestSourcesFromMain('GET_SOURCES');
      updateButtonBadge();
    }
  }, 600);
})();
