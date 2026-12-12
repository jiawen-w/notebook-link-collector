/**
 * NotebookLM Link Collector - MAIN world script
 * Runs at document_start to intercept batchexecute / API responses
 * and also supports reading Angular component state on demand.
 */
(function () {
  if (window.__NLC_INJECTED__) return;
  window.__NLC_INJECTED__ = true;

  const MSG_SOURCE = 'NLC_MAIN_WORLD';
  const MSG_TARGET = 'NLC_CONTENT_SCRIPT';

  // Store captured sources keyed by notebookId (or '__default__')
  const storeByNotebook = new Map();
  // Store full source text keyed by sourceId
  const sourceTextCache = new Map();
  // Captured NotebookLM batchexecute session parameters
  let capturedApiMeta = {
    bl: '',
    fSid: '',
    hl: 'zh-CN',
    at: ''
  };

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const URL_RE = /^https?:\/\/[^\s"'<>]+$/i;

  // Domains that are internal Google/app assets rather than user sources
  const IGNORED_HOST_PATTERNS = [
    /(^|\.)notebook\.google\.com$/i,
    /(^|\.)notebooklm\.google\.com$/i,
    /(^|\.)gstatic\.com$/i,
    /(^|\.)googleapis\.com$/i,
    /(^|\.)googleusercontent\.com$/i,
    /(^|\.)ggpht\.com$/i,
    /(^|\.)accounts\.google\.com$/i,
    /(^|\.)policies\.google\.com$/i,
    /(^|\.)support\.google\.com$/i,
    /(^|\.)play\.google\.com$/i,
    /(^|\.)w3\.org$/i,
    /(^|\.)schema\.org$/i,
    /(^|\.)doubleclick\.net$/i,
    /(^|\.)google-analytics\.com$/i,
    /(^|\.)googletagmanager\.com$/i,
    /(^|\.)ytimg\.com$/i
  ];

  function getNotebookKey() {
    const match = location.pathname.match(/\/notebook\/([^/?#]+)/);
    return match ? match[1] : '__default__';
  }

  function getBucket(key = getNotebookKey()) {
    if (!storeByNotebook.has(key)) {
      storeByNotebook.set(key, []);
    }
    return storeByNotebook.get(key);
  }

  function isExternalSourceUrl(str) {
    if (typeof str !== 'string') return false;
    const trimmed = str.trim();
    if (!URL_RE.test(trimmed)) return false;
    if (trimmed.length > 2048) return false;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const host = u.hostname;
      if (IGNORED_HOST_PATTERNS.some((re) => re.test(host))) return false;
      // Ignore Google favicon proxy URLs
      if (host === 'www.google.com' && u.pathname.startsWith('/s2/favicons')) return false;
      if (host === 't0.gstatic.com' || host === 't1.gstatic.com' || host === 't2.gstatic.com' || host === 't3.gstatic.com') return false;
      // Ignore direct image/font/js/css asset URLs unless they look like pages
      if (/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|css|js)(\?.*)?$/i.test(u.pathname)) return false;
      return true;
    } catch {
      return false;
    }
  }

  function isLikelyTitle(str) {
    if (typeof str !== 'string') return false;
    const s = str.trim();
    if (s.length < 2 || s.length > 300) return false;
    if (UUID_RE.test(s)) return false;
    if (URL_RE.test(s)) return false;
    // Exclude mime types, locale tags, base64-like tokens, pure numbers
    if (/^[a-z]+\/[a-z0-9.+-]+$/i.test(s)) return false;
    if (/^[a-z]{2}(-[A-Z]{2})?$/.test(s)) return false;
    if (/^\d+$/.test(s)) return false;
    if (/^[A-Za-z0-9_-]{32,}$/.test(s) && !s.includes(' ')) return false;
    if (s.startsWith('http://') || s.startsWith('https://')) return false;
    return true;
  }

  function addCapturedItem(notebookKey, item) {
    if (!item || !item.url) return;
    const bucket = getBucket(notebookKey);
    // Avoid exact duplicate of same sourceId + url
    const existing = bucket.find(
      (x) => (item.id && x.id === item.id && x.url === item.url) || (!item.id && !x.id && x.url === item.url && x.title === item.title)
    );
    if (existing) {
      if ((!existing.title || existing.title === existing.url) && item.title) {
        existing.title = item.title;
      }
      return;
    }
    bucket.push({
      id: item.id || null,
      title: (item.title || '').trim() || item.url,
      url: item.url.trim(),
      via: item.via || 'network'
    });
  }

  /**
   * Collect all external URLs nested inside a value (bounded depth & cycle-safe).
   */
  function findUrlsDeep(value, maxDepth = 8, seen = new WeakSet()) {
    const urls = [];
    function walk(node, depth) {
      if (depth > maxDepth || node == null) return;
      if (typeof node === 'string') {
        if (isExternalSourceUrl(node)) {
          urls.push(node.trim());
        }
        return;
      }
      if (typeof node !== 'object') return;
      if (seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1);
        }
      } else {
        const keys = Object.keys(node);
        for (let i = 0; i < keys.length; i++) {
          walk(node[keys[i]], depth + 1);
        }
      }
    }
    walk(value, 0);
    return urls;
  }

  /**
   * Recursively parse NotebookLM data structures (batchexecute JSON or Angular objects).
   * Pattern 1 (Primary): NotebookLM source tuple: [[sourceUuid], titleString, metadataArray, ...]
   * Pattern 2 (Fallback): Objects with { url / sourceUrl / uri, title / name }
   */
  function extractSourcesFromData(root, notebookKey, via = 'network') {
    const seen = new WeakSet();
    const matchedUrls = new Set();
    let foundCount = 0;

    function walk(node, depth, ancestors) {
      if (depth > 25 || node == null) return;

      // Sometimes batchexecute nests JSON strings inside arrays
      if (typeof node === 'string') {
        const t = node.trim();
        if ((t.startsWith('[') && t.endsWith(']')) || (t.startsWith('{') && t.endsWith('}'))) {
          if (t.length > 20) {
            try {
              const parsed = JSON.parse(t);
              walk(parsed, depth + 1, ancestors);
            } catch {
              // ignore non-JSON strings
            }
          }
        }
        return;
      }

      if (typeof node !== 'object') return;
      if (seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        // Pattern 1: [[uuid], title, metadata...]
        if (
          node.length >= 3 &&
          Array.isArray(node[0]) &&
          typeof node[0][0] === 'string' &&
          UUID_RE.test(node[0][0]) &&
          typeof node[1] === 'string' &&
          isLikelyTitle(node[1])
        ) {
          const sourceId = node[0][0];
          const title = node[1].trim();
          const urls = findUrlsDeep(node[2], 6);
          if (urls.length > 0) {
            // Take the first external URL (primary source URL)
            const primaryUrl = urls[0];
            addCapturedItem(notebookKey, { id: sourceId, title, url: primaryUrl, via });
            matchedUrls.add(primaryUrl);
            foundCount++;
            return; // Already extracted this source tuple
          }
        }

        // Pattern 1b: [uuid, title, metadata...] (flat variant)
        if (
          node.length >= 3 &&
          typeof node[0] === 'string' &&
          UUID_RE.test(node[0]) &&
          typeof node[1] === 'string' &&
          isLikelyTitle(node[1])
        ) {
          const sourceId = node[0];
          const title = node[1].trim();
          const urls = findUrlsDeep(node[2], 6);
          if (urls.length > 0) {
            const primaryUrl = urls[0];
            addCapturedItem(notebookKey, { id: sourceId, title, url: primaryUrl, via });
            matchedUrls.add(primaryUrl);
            foundCount++;
            return;
          }
        }

        ancestors.push(node);
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1, ancestors);
        }
        ancestors.pop();
      } else {
        // Plain object: check for url + title fields (common in Angular component models)
        const urlCandidate =
          node.url || node.sourceUrl || node.uri || node.href || node.originalUrl || node.webUrl || node.youtubeUrl;
        if (typeof urlCandidate === 'string' && isExternalSourceUrl(urlCandidate)) {
          const titleCandidate = node.title || node.name || node.displayName || node.label || '';
          const idCandidate = node.id || node.sourceId || null;
          addCapturedItem(notebookKey, {
            id: typeof idCandidate === 'string' ? idCandidate : null,
            title: isLikelyTitle(titleCandidate) ? titleCandidate : '',
            url: urlCandidate,
            via
          });
          matchedUrls.add(urlCandidate.trim());
          foundCount++;
        }

        ancestors.push(node);
        const keys = Object.keys(node);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          // Skip DOM/window references on Angular objects
          if (k.startsWith('__') || k === 'window' || k === 'document' || k === 'parentNode' || k === 'ownerDocument') {
            continue;
          }
          try {
            const val = node[k];
            if (val instanceof Node || val === window) continue;
            walk(val, depth + 1, ancestors);
          } catch {
            // ignore getter errors
          }
        }
        ancestors.pop();
      }
    }

    walk(root, 0, []);
    return foundCount;
  }

  /**
   * Parse Google batchexecute response text (XSSI prefix + length-prefixed JSON chunks).
   */
  function parseBatchExecuteText(text, notebookKey) {
    if (!text || typeof text !== 'string') return 0;
    if (!text.includes('http://') && !text.includes('https://')) return 0;

    let cleaned = text;
    if (cleaned.startsWith(")]}'")) {
      cleaned = cleaned.replace(/^\)\]\}'\s*/, '');
    }

    let total = 0;
    const lines = cleaned.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || /^\d+$/.test(line)) continue;
      if (line.startsWith('[') || line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line);
          total += extractSourcesFromData(parsed, notebookKey, 'network');
        } catch {
          // ignore unparseable line
        }
      }
    }

    // Fallback: try parsing the whole payload as JSON
    if (total === 0) {
      try {
        const parsed = JSON.parse(cleaned);
        total += extractSourcesFromData(parsed, notebookKey, 'network');
      } catch {
        // ignore
      }
    }

    if (total > 0) {
      notifyContentScript();
    }
    return total;
  }

  function captureRequestMeta(url, body) {
    try {
      const u = new URL(url, location.origin);
      const bl = u.searchParams.get('bl');
      const fSid = u.searchParams.get('f.sid');
      const hl = u.searchParams.get('hl');
      if (bl) capturedApiMeta.bl = bl;
      if (fSid) capturedApiMeta.fSid = fSid;
      if (hl) capturedApiMeta.hl = hl;
    } catch {
      // ignore
    }
    if (typeof body === 'string') {
      const m = body.match(/(?:^|&)at=([^&]+)/);
      if (m && m[1]) {
        try {
          capturedApiMeta.at = decodeURIComponent(m[1]);
        } catch {
          capturedApiMeta.at = m[1];
        }
      }
    }
  }

  function getWizApiMeta() {
    const wiz = window.WIZ_global_data || {};
    return {
      at: capturedApiMeta.at || wiz.SNlM0e || '',
      bl: capturedApiMeta.bl || wiz.cfb2h || '',
      fSid: capturedApiMeta.fSid || wiz.FdrFJe || '',
      hl: capturedApiMeta.hl || document.documentElement.lang || 'zh-CN'
    };
  }

  /**
   * Extract clean full text paragraphs from NotebookLM hizoJc (GetSource) payload.
   */
  function extractTextFromHizoJc(parsed) {
    if (!parsed) return '';

    // Typically parsed[3] holds the structured content blocks: parsed[3][0] = array of blocks
    const contentRoot = Array.isArray(parsed) && parsed.length > 3 && parsed[3] ? parsed[3] : parsed;
    const chunks = [];
    const seen = new WeakSet();

    function isContentString(s) {
      if (typeof s !== 'string') return false;
      const t = s.trim();
      if (t.length === 0) return false;
      if (UUID_RE.test(t)) return false;
      if (URL_RE.test(t)) return false;
      if (/^[a-z]+\/[a-z0-9.+-]+$/i.test(t)) return false;
      if (/^[a-z]{2}(-[A-Z]{2})?$/.test(t)) return false;
      return true;
    }

    function walk(node, depth) {
      if (depth > 20 || node == null) return;
      if (typeof node === 'string') {
        if (isContentString(node)) {
          chunks.push(node.trim());
        }
        return;
      }
      if (typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        // In NotebookLM passage blocks, a node often has [startOffset, endOffset, "text", ...]
        // or [metaArray, "full paragraph text"]. Prefer direct strings in this node before recursing
        // into word-level sub-arrays if a long string is already present at this level.
        const directStrings = node.filter((x) => typeof x === 'string' && isContentString(x));
        const hasSubstantialDirect = directStrings.some((s) => s.trim().length >= 20);
        if (hasSubstantialDirect) {
          for (const s of directStrings) {
            chunks.push(s.trim());
          }
          return;
        }
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1);
        }
      }
    }

    walk(contentRoot, 0);

    // Deduplicate adjacent identical chunks and join cleanly
    const deduped = [];
    for (const c of chunks) {
      if (deduped.length === 0 || deduped[deduped.length - 1] !== c) {
        deduped.push(c);
      }
    }
    if (deduped.length === 0) return '';

    // Check if chunks are short tokens/phrases vs full paragraphs
    const avgLen = deduped.reduce((sum, s) => sum + s.length, 0) / deduped.length;
    if (avgLen < 25) {
      const sample = deduped.slice(0, 30).join('');
      const cjkCount = (sample.match(/[\u4e00-\u9fff]/g) || []).length;
      const isCjk = cjkCount > sample.length * 0.25;
      return isCjk ? deduped.join('') : deduped.join(' ');
    }
    return deduped.join('\n\n');
  }

  function parseHizoJcResponseText(text) {
    if (!text || typeof text !== 'string') return null;
    let cleaned = text;
    if (cleaned.startsWith(")]}'")) {
      cleaned = cleaned.replace(/^\)\]\}'\s*/, '');
    }
    const lines = cleaned.split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^\d+$/.test(line) || !line.startsWith('[')) continue;
      try {
        const frame = JSON.parse(line);
        if (!Array.isArray(frame)) continue;
        for (const entry of frame) {
          if (Array.isArray(entry) && entry[0] === 'wrb.fr' && entry[1] === 'hizoJc' && typeof entry[2] === 'string') {
            const inner = JSON.parse(entry[2]);
            const sourceId = Array.isArray(inner?.[0]?.[0]) ? inner[0][0][0] : inner?.[0]?.[0];
            const title = typeof inner?.[0]?.[1] === 'string' ? inner[0][1] : '';
            const content = extractTextFromHizoJc(inner);
            if (sourceId && content) {
              sourceTextCache.set(sourceId, { title, content });
            }
            return { sourceId, title, content };
          }
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  async function fetchNotebookSourceText(sourceId) {
    if (!sourceId) return { ok: false, error: '缺少来源 ID' };
    if (sourceTextCache.has(sourceId)) {
      const cached = sourceTextCache.get(sourceId);
      if (cached && cached.content) {
        return { ok: true, kind: 'notebooklm', title: cached.title, content: cached.content };
      }
    }

    const meta = getWizApiMeta();
    if (!meta.at) {
      return { ok: false, error: '未获取到 NotebookLM 会话令牌，请刷新页面后重试' };
    }

    const qs = new URLSearchParams();
    qs.set('rpcids', 'hizoJc');
    qs.set('source-path', location.pathname);
    if (meta.bl) qs.set('bl', meta.bl);
    if (meta.fSid) qs.set('f.sid', meta.fSid);
    if (meta.hl) qs.set('hl', meta.hl);
    qs.set('rt', 'c');

    const rpcPayload = JSON.stringify([[sourceId], [2], [2]]);
    const fReq = JSON.stringify([[['hizoJc', rpcPayload, null, 'generic']]]);
    const body = `f.req=${encodeURIComponent(fReq)}&at=${encodeURIComponent(meta.at)}&`;

    try {
      const res = await origFetch.call(window, `/_/LabsTailwindUi/data/batchexecute?${qs.toString()}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
        },
        body
      });
      if (!res.ok) {
        return { ok: false, error: `NotebookLM 接口返回 HTTP ${res.status}` };
      }
      const txt = await res.text();
      const parsed = parseHizoJcResponseText(txt);
      if (parsed && parsed.content) {
        return {
          ok: true,
          kind: 'notebooklm',
          title: parsed.title || '',
          content: parsed.content
        };
      }
      return { ok: false, error: 'NotebookLM 未返回该来源的正文内容' };
    } catch {
      return { ok: false, error: '调用 NotebookLM 正文接口失败' };
    }
  }

  function isTargetApiUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return (
      url.includes('batchexecute') ||
      url.includes('/_/LabsTailwindUi/') ||
      url.includes('notebook')
    );
  }

  // 1. Intercept window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const req = args[0];
      const init = args[1];
      const reqUrl = typeof req === 'string' ? req : req && req.url ? req.url : '';
      const notebookKey = getNotebookKey();
      if (isTargetApiUrl(reqUrl)) {
        captureRequestMeta(reqUrl, init && typeof init.body === 'string' ? init.body : '');
      }
      const promise = origFetch.apply(this, args);
      if (isTargetApiUrl(reqUrl)) {
        promise
          .then((res) => {
            try {
              const cloned = res.clone();
              cloned
                .text()
                .then((txt) => {
                  parseBatchExecuteText(txt, notebookKey);
                  if (txt.includes('"hizoJc"')) parseHizoJcResponseText(txt);
                })
                .catch(() => {});
            } catch {
              // ignore
            }
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // 2. Intercept XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__nlcUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (isTargetApiUrl(this.__nlcUrl)) {
      captureRequestMeta(this.__nlcUrl, typeof args[0] === 'string' ? args[0] : '');
      const notebookKey = getNotebookKey();
      this.addEventListener('load', function () {
        try {
          if (this.responseType === '' || this.responseType === 'text') {
            parseBatchExecuteText(this.responseText, notebookKey);
            if (this.responseText && this.responseText.includes('"hizoJc"')) {
              parseHizoJcResponseText(this.responseText);
            }
          }
        } catch {
          // ignore
        }
      });
    }
    return origSend.apply(this, args);
  };

  // 3. Scan inline scripts (AF_initDataCallback) if present
  function scanInlineScripts(notebookKey) {
    let found = 0;
    const scripts = document.querySelectorAll('script');
    for (const script of scripts) {
      const txt = script.textContent;
      if (!txt || (!txt.includes('http://') && !txt.includes('https://'))) continue;
      if (txt.includes('AF_initDataCallback')) {
        const matches = txt.matchAll(/data\s*:\s*(\[[\s\S]*?\])\s*,\s*sideChannel/g);
        for (const m of matches) {
          try {
            const parsed = JSON.parse(m[1]);
            found += extractSourcesFromData(parsed, notebookKey, 'inline');
          } catch {
            // ignore
          }
        }
      }
    }
    return found;
  }

  // 4. Inspect Angular __ngContext__ on sidebar elements (zero-reload fallback)
  function scanAngularState(notebookKey) {
    let found = 0;
    const candidates = document.querySelectorAll(
      'source-picker, source-list, .source-panel, .single-source-container, [class*="source"], aside, mat-sidenav, nav'
    );
    const seenCtx = new WeakSet();
    for (const el of candidates) {
      const ctx = el.__ngContext__;
      if (!ctx || typeof ctx !== 'object' || seenCtx.has(ctx)) continue;
      seenCtx.add(ctx);
      try {
        found += extractSourcesFromData(ctx, notebookKey, 'angular');
      } catch {
        // ignore
      }
      if (found > 200) break;
    }
    return found;
  }

  function notifyContentScript() {
    const key = getNotebookKey();
    const items = getBucket(key);
    window.postMessage(
      {
        source: MSG_SOURCE,
        type: 'SOURCES_UPDATED',
        notebookKey: key,
        items: items.slice()
      },
      '*'
    );
  }

  // Listen for requests from content.js
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== MSG_TARGET) return;
    const { type, requestId } = event.data;
    if (type === 'GET_SOURCES') {
      const key = getNotebookKey();
      let items = getBucket(key);
      if (items.length === 0) {
        scanInlineScripts(key);
        scanAngularState(key);
        items = getBucket(key);
      }
      window.postMessage(
        {
          source: MSG_SOURCE,
          type: 'SOURCES_RESPONSE',
          requestId,
          notebookKey: key,
          items: items.slice()
        },
        '*'
      );
    } else if (type === 'FORCE_RESCAN') {
      const key = getNotebookKey();
      scanInlineScripts(key);
      scanAngularState(key);
      const items = getBucket(key);
      window.postMessage(
        {
          source: MSG_SOURCE,
          type: 'SOURCES_RESPONSE',
          requestId,
          notebookKey: key,
          items: items.slice()
        },
        '*'
      );
    } else if (type === 'FETCH_SOURCE_TEXT') {
      const sourceId = event.data.sourceId;
      fetchNotebookSourceText(sourceId).then((result) => {
        window.postMessage(
          {
            source: MSG_SOURCE,
            type: 'SOURCE_TEXT_RESPONSE',
            requestId,
            result
          },
          '*'
        );
      });
    }
  });
})();
