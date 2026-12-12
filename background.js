/**
 * NotebookLM Link Collector - Background Service Worker
 * 1. Fetches webpage <title> / og:title across origins (UTF-8 / GBK / GB18030).
 * 2. Extracts full YouTube transcripts (manual/auto captions) or article body text.
 */

const titleCache = new Map();
const contentCache = new Map();

const BAD_TITLE_PATTERNS = [
  /^40[134]\b/i,
  /^50[0234]\b/i,
  /access\s+denied/i,
  /forbidden/i,
  /not\s+found/i,
  /just\s+a\s+moment/i,
  /attention\s+required/i,
  /cloudflare/i,
  /captcha/i,
  /robot\s+or\s+human/i,
  /^安全验证/,
  /^请完成.*验证/,
  /^环境异常/,
  /^访问受限/,
  /^页面不存在/,
  /^错误$/,
  /^Error$/i
];

function decodeHtmlEntities(str) {
  if (!str) return '';
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    mdash: '—',
    ndash: '–',
    hellip: '…',
    middot: '·',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”'
  };
  return str
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return _;
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return _;
      }
    })
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

function cleanTitle(raw) {
  const decoded = decodeHtmlEntities(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!decoded || decoded.length < 2) return null;
  if (BAD_TITLE_PATTERNS.some((re) => re.test(decoded))) return null;
  return decoded.slice(0, 200);
}

function detectCharset(contentType, latin1Snippet) {
  const headerMatch = (contentType || '').match(/charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i);
  if (headerMatch) return headerMatch[1].toLowerCase();

  const metaMatch =
    latin1Snippet.match(/<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i) ||
    latin1Snippet.match(/charset\s*=\s*([a-zA-Z0-9_-]+)/i);
  if (metaMatch) return metaMatch[1].toLowerCase();

  return 'utf-8';
}

function decodeBytes(bytes, charset) {
  const normalized = (charset || 'utf-8').toLowerCase();
  const label =
    normalized === 'gb2312' || normalized === 'gbk' || normalized === 'gb18030'
      ? 'gb18030'
      : normalized;
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function extractTitleFromHtml(html) {
  if (!html) return null;

  const metaPatterns = [
    /<meta[^>]+(?:property|name)\s*=\s*["']og:title["'][^>]+content\s*=\s*["']([^"']+)["']/i,
    /<meta[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:property|name)\s*=\s*["']og:title["']/i,
    /<meta[^>]+(?:property|name)\s*=\s*["']twitter:title["'][^>]+content\s*=\s*["']([^"']+)["']/i,
    /<meta[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:property|name)\s*=\s*["']twitter:title["']/i
  ];
  for (const re of metaPatterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const t = cleanTitle(m[1]);
      if (t) return t;
    }
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch && titleMatch[1]) {
    const t = cleanTitle(titleMatch[1]);
    if (t) return t;
  }

  return null;
}

async function readHeadBytes(response, maxBytes = 81920) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = await response.arrayBuffer();
    return new Uint8Array(buf.slice(0, maxBytes));
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
      if (total > 4096) {
        const probe = new TextDecoder('latin1').decode(value);
        if (probe.toLowerCase().includes('</head>')) break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const c of chunks) {
    const len = Math.min(c.byteLength, merged.byteLength - offset);
    if (len <= 0) break;
    merged.set(c.subarray(0, len), offset);
    offset += len;
  }
  return merged;
}

async function fetchSingleTitle(url) {
  if (titleCache.has(url)) {
    return titleCache.get(url);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);

  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      credentials: 'omit',
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
      }
    });

    if (!res.ok) {
      titleCache.set(url, null);
      return null;
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
      titleCache.set(url, null);
      return null;
    }

    const bytes = await readHeadBytes(res, 81920);
    const latin1 = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    const charset = detectCharset(contentType, latin1);
    const html = decodeBytes(bytes, charset);
    const title = extractTitleFromHtml(html);

    titleCache.set(url, title);
    return title;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// --- YouTube Transcript Extraction ---

function extractYouTubeVideoId(rawUrl) {
  try {
    const u = new URL(rawUrl);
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
  } catch {
    // ignore
  }
  return null;
}

/**
 * Safely extract a balanced JSON object assigned to a JS variable in HTML.
 */
function extractAssignedJson(html, marker) {
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf('{', idx + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else {
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function pickBestCaptionTrack(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;

  function score(t) {
    const lang = (t.languageCode || '').toLowerCase();
    const isAsr = t.kind === 'asr';
    let s = 0;
    if (lang === 'zh-hans' || lang === 'zh-cn') s += 100;
    else if (lang === 'zh' || lang === 'zh-hant' || lang === 'zh-tw' || lang === 'zh-hk') s += 90;
    else if (lang.startsWith('zh')) s += 85;
    else if (lang === 'en' || lang === 'en-us' || lang === 'en-gb') s += 60;
    else if (lang.startsWith('en')) s += 55;
    else s += 20;
    if (!isAsr) s += 10; // prefer manual captions over auto-generated
    return s;
  }

  return tracks.slice().sort((a, b) => score(b) - score(a))[0];
}

function formatTimestamp(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `[${h}:${mm}:${ss}]` : `[${mm}:${ss}]`;
}

function formatCaptionSegments(entries, includeTimestamps = false) {
  // entries: Array<{ text: string, startMs?: number }>
  const cleaned = entries
    .map((e) => ({
      startMs: typeof e.startMs === 'number' ? e.startMs : null,
      text: decodeHtmlEntities(e.text || '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
    }))
    .filter((e) => e.text.length > 0 && !/^\[.*\]$/.test(e.text));

  if (cleaned.length === 0) return '';

  const sample = cleaned.slice(0, 20).map((e) => e.text).join('');
  const cjkCount = (sample.match(/[\u4e00-\u9fff]/g) || []).length;
  const isCjk = cjkCount > sample.length * 0.25;

  if (includeTimestamps) {
    // Group segments into readable ~15-20s timestamped blocks
    const blocks = [];
    let blockStart = cleaned[0].startMs ?? 0;
    let buf = '';
    for (const seg of cleaned) {
      const elapsed = seg.startMs != null ? seg.startMs - blockStart : 0;
      const shouldStartNew =
        buf.length > 0 &&
        ((elapsed >= 18000 && (buf.length >= 40 || /[。！？.!?]$/.test(buf))) ||
          elapsed >= 30000 ||
          buf.length >= (isCjk ? 140 : 240));

      if (shouldStartNew) {
        blocks.push(`${formatTimestamp(blockStart)} ${buf.trim()}`);
        blockStart = seg.startMs ?? blockStart;
        buf = seg.text;
      } else if (!buf) {
        blockStart = seg.startMs ?? 0;
        buf = seg.text;
      } else {
        buf += (isCjk && /[。！？.!?]$/.test(buf) ? '' : ' ') + seg.text;
      }
    }
    if (buf.trim()) {
      blocks.push(`${formatTimestamp(blockStart)} ${buf.trim()}`);
    }
    return blocks.join('\n\n');
  }

  // Plain prose paragraphs (~180-260 chars or sentence endings)
  const paragraphs = [];
  let buf = '';
  for (const seg of cleaned) {
    if (!buf) {
      buf = seg.text;
    } else if (isCjk) {
      buf += (/[。！？.!?]$/.test(buf) ? '' : ' ') + seg.text;
    } else {
      buf += ' ' + seg.text;
    }

    const shouldBreak =
      (isCjk && buf.length >= 160 && /[。！？!?]$/.test(buf)) ||
      (isCjk && buf.length >= 260) ||
      (!isCjk && buf.length >= 320 && /[.!?]$/.test(buf)) ||
      (!isCjk && buf.length >= 500);

    if (shouldBreak) {
      paragraphs.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim()) paragraphs.push(buf.trim());
  return paragraphs.join('\n\n');
}

async function fetchCaptionText(baseUrl, includeTimestamps = false) {
  // Try json3 format first (cleanest, includes exact tStartMs)
  try {
    const u = new URL(baseUrl);
    u.searchParams.set('fmt', 'json3');
    const res = await fetch(u.toString(), { credentials: 'include' });
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.events)) {
        const entries = [];
        for (const ev of data.events) {
          if (!Array.isArray(ev.segs)) continue;
          const line = ev.segs.map((s) => s.utf8 || '').join('');
          if (line.trim()) {
            entries.push({
              startMs: typeof ev.tStartMs === 'number' ? ev.tStartMs : null,
              text: line
            });
          }
        }
        const formatted = formatCaptionSegments(entries, includeTimestamps);
        if (formatted) return formatted;
      }
    }
  } catch {
    // fallback to xml
  }

  // Fallback: standard XML captions (<text start="..."> or <p t="...">)
  try {
    const res = await fetch(baseUrl, { credentials: 'include' });
    if (res.ok) {
      const xml = await res.text();
      const entries = [];
      const textMatches = xml.matchAll(/<(text|p)\b([^>]*)>([\s\S]*?)<\/(?:text|p)>/gi);
      for (const m of textMatches) {
        const attrs = m[2] || '';
        const stripped = m[3].replace(/<[^>]+>/g, '');
        if (!stripped.trim()) continue;
        let startMs = null;
        const startAttr = attrs.match(/\bstart=["']([\d.]+)["']/i);
        const tAttr = attrs.match(/\bt=["'](\d+)["']/i);
        if (startAttr) startMs = Math.round(parseFloat(startAttr[1]) * 1000);
        else if (tAttr) startMs = parseInt(tAttr[1], 10);
        entries.push({ startMs, text: stripped });
      }
      const formatted = formatCaptionSegments(entries, includeTimestamps);
      if (formatted) return formatted;
    }
  } catch {
    // ignore
  }
  return '';
}

async function fetchYouTubePlayerViaInnertube(videoId) {
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId,
        context: {
          client: {
            clientName: 'ANDROID',
            clientVersion: '20.10.38',
            hl: 'zh-CN',
            gl: 'US'
          }
        }
      })
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function extractYouTubeContent(url, fallbackTitle, includeTimestamps = false) {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) return { ok: false, error: '无效的 YouTube 链接' };

  let playerResponse = null;

  // 1. Try Innertube Android API first (fast, reliable captionTracks)
  playerResponse = await fetchYouTubePlayerViaInnertube(videoId);
  let tracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;

  // 2. Fallback: fetch watch page HTML and parse ytInitialPlayerResponse
  if (!Array.isArray(tracks) || tracks.length === 0) {
    try {
      const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
        credentials: 'include',
        headers: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }
      });
      if (watchRes.ok) {
        const html = await watchRes.text();
        const parsed =
          extractAssignedJson(html, 'var ytInitialPlayerResponse =') ||
          extractAssignedJson(html, 'ytInitialPlayerResponse =');
        if (parsed) {
          playerResponse = parsed;
          tracks = parsed?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        }
      }
    } catch {
      // ignore
    }
  }

  const videoTitle = playerResponse?.videoDetails?.title || fallbackTitle || url;
  const author = playerResponse?.videoDetails?.author || '';
  const description = (playerResponse?.videoDetails?.shortDescription || '').trim();

  if (Array.isArray(tracks) && tracks.length > 0) {
    const bestTrack = pickBestCaptionTrack(tracks);
    if (bestTrack && bestTrack.baseUrl) {
      const transcript = await fetchCaptionText(bestTrack.baseUrl, includeTimestamps);
      if (transcript) {
        const langLabel = bestTrack.name?.simpleText || bestTrack.languageCode || '';
        const header = [
          `# ${videoTitle}`,
          author ? `作者：${author}` : '',
          `链接：https://www.youtube.com/watch?v=${videoId}`,
          langLabel ? `字幕语言：${langLabel}` : ''
        ]
          .filter(Boolean)
          .join('\n');
        return {
          ok: true,
          kind: 'youtube-transcript',
          content: `${header}\n\n${transcript}`
        };
      }
    }
  }

  // Fallback if video has no subtitles
  if (description) {
    const header = [
      `# ${videoTitle}`,
      author ? `作者：${author}` : '',
      `链接：https://www.youtube.com/watch?v=${videoId}`,
      '（注：该视频未提供字幕，以下为视频简介）'
    ]
      .filter(Boolean)
      .join('\n');
    return {
      ok: true,
      kind: 'youtube-description',
      content: `${header}\n\n${description}`
    };
  }

  return { ok: false, error: '该 YouTube 视频暂无可用字幕或简介' };
}

// --- Regular Webpage Article Extraction ---

function htmlToCleanParagraphs(fragment) {
  let s = fragment
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:nav|header|footer|aside|form|iframe)[\s\S]*?<\/(?:nav|header|footer|aside|form|iframe)>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|li|blockquote|section|tr)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  s = decodeHtmlEntities(s);

  const lines = s
    .split(/\n+/)
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line.length >= 2);

  return lines.join('\n\n');
}

function extractArticleFromHtml(html) {
  // Priority containers: WeChat (#js_content), <article>, <main>, common article body ids/classes
  const containerPatterns = [
    /<div[^>]+id=["']js_content["'][^>]*>([\s\S]*?)<\/div>\s*(?:<script|<div[^>]+class=["'](?:rich_media_tool|ct_mpda))/i,
    /<article\b[^>]*>([\s\S]*?)<\/article>/i,
    /<main\b[^>]*>([\s\S]*?)<\/main>/i
  ];

  for (const re of containerPatterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const text = htmlToCleanParagraphs(m[1]);
      if (text.length >= 120) return text;
    }
  }

  // Fallback: extract all <p> tags from <body>
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : html;
  const cleanedBody = bodyHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(?:nav|header|footer|aside)[\s\S]*?<\/(?:nav|header|footer|aside)>/gi, ' ');

  const pMatches = Array.from(cleanedBody.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi))
    .map((m) => decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim())
    .filter((t) => t.length >= 15);

  if (pMatches.length >= 3) {
    return pMatches.join('\n\n');
  }

  return htmlToCleanParagraphs(cleanedBody);
}

async function extractWebArticleContent(url, fallbackTitle) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      credentials: 'omit',
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
      }
    });
    if (!res.ok) {
      return { ok: false, error: `页面请求失败 (HTTP ${res.status})` };
    }
    const contentType = res.headers.get('content-type') || '';
    if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml') && !contentType.includes('text/plain')) {
      return { ok: false, error: '该链接不是网页文档（如 PDF/文件）' };
    }

    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const latin1 = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    const charset = detectCharset(contentType, latin1);
    const html = decodeBytes(bytes, charset);

    const pageTitle = extractTitleFromHtml(html) || fallbackTitle || url;
    const articleText = extractArticleFromHtml(html);

    if (!articleText || articleText.length < 30) {
      return { ok: false, error: '未能提取到有效正文（可能需要登录或动态渲染）' };
    }

    return {
      ok: true,
      kind: 'article',
      content: `# ${pageTitle}\n链接：${url}\n\n${articleText}`
    };
  } catch {
    return { ok: false, error: '提取超时或被目标网站拦截' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPageContent(url, fallbackTitle, includeTimestamps = false) {
  const isYouTube = Boolean(extractYouTubeVideoId(url));
  const cacheKey = isYouTube ? `${url}|ts:${includeTimestamps ? 1 : 0}` : url;
  if (contentCache.has(cacheKey)) {
    return contentCache.get(cacheKey);
  }
  const result = isYouTube
    ? await extractYouTubeContent(url, fallbackTitle, includeTimestamps)
    : await extractWebArticleContent(url, fallbackTitle);

  if (result.ok) {
    contentCache.set(cacheKey, result);
  }
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.url) return;

  if (msg.type === 'FETCH_PAGE_TITLE') {
    fetchSingleTitle(msg.url)
      .then((title) => sendResponse({ ok: true, url: msg.url, title }))
      .catch(() => sendResponse({ ok: false, url: msg.url, title: null }));
    return true;
  }

  if (msg.type === 'FETCH_PAGE_CONTENT') {
    fetchPageContent(msg.url, msg.title || '', Boolean(msg.includeTimestamps))
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, error: '提取失败' }));
    return true;
  }
});
