'use strict';

const { isGarbageUrl, isAiModeTitle } = require('./resultFilter');

const JUNK_KEY =
  /^(?:utm_[a-z0-9_]+|gclid|dclid|fbclid|yclid|msclkid|igshid|mc_cid|mc_eid|ref|ref_src|ved|usg|sa|sxsrf|ei|gs_lcp|sourceid|ie|oe)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .trim();
}

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (!/^https?:$/i.test(u.protocol)) return '';
    u.hash = '';
    const drop = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (JUNK_KEY.test(k)) drop.push(k);
      else if (k === 't' && UUID_RE.test(String(v))) drop.push(k);
      else if (k === 'param' && /^\d{1,6}$/.test(String(v))) drop.push(k);
    }
    for (const k of drop) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return String(url || '');
  }
}

function isGoogleHost(host) {
  const h = String(host || '').toLowerCase();
  return h === 'google.com' || h.endsWith('.google.com');
}

function unwrapGoogleHref(href) {
  let url = decodeEntities(String(href || '').trim());
  if (!url) return '';
  if (url.startsWith('//')) url = `https:${url}`;
  for (let i = 0; i < 4; i++) {
    let next = '';
    try {
      const rel = url.startsWith('/url?') || url.startsWith('/goto?');
      const abs = rel ? new URL(url, 'https://www.google.com') : new URL(url);
      const path = abs.pathname || '';
      if (rel || (isGoogleHost(abs.hostname) && /^\/(?:url|goto)\/?$/i.test(path))) {
        next = abs.searchParams.get('url') || abs.searchParams.get('q') || abs.searchParams.get('u') || '';
      }
    } catch {
      break;
    }
    if (!next) break;
    try {
      next = decodeURIComponent(next);
    } catch {
      /* keep */
    }
    next = decodeEntities(next).trim();
    if (next.startsWith('//')) next = `https:${next}`;
    if (!next || next === url) break;
    url = next;
  }
  return url;
}

function decodeGoogleHref(href) {
  let url = unwrapGoogleHref(href);
  try {
    url = decodeURIComponent(url);
  } catch {
    /* keep */
  }
  if (!/^https?:\/\//i.test(url)) return '';
  try {
    const h = new URL(url).hostname;
    if (
      isGoogleHost(h) ||
      /googleusercontent\.com$|gstatic\.com$|googleadservices\.com$/i.test(h)
    ) {
      return '';
    }
  } catch {
    return '';
  }
  return cleanUrl(url);
}

function hostLooksReal(host) {
  const h = String(host || '')
    .replace(/^www\./i, '')
    .toLowerCase();
  return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(h) && !/\s/.test(h) && h.length < 80;
}

// Modern Google SERP links are encrypted: the anchor points at
// "/goto?url=CAES..." and the destination only appears in the Location header
// of the redirect. Such a link has to be kept as a relative redirect so the
// caller can resolve it, instead of being thrown away.
function googleRedirectHref(href) {
  const raw = decodeEntities(String(href || '').trim());
  if (!raw) return '';
  if (/^\/(?:goto|url)\?/i.test(raw)) return raw;
  try {
    const u = new URL(raw, 'https://www.google.com');
    const host = String(u.hostname || '').toLowerCase();
    if ((host === 'google.com' || host.endsWith('.google.com')) && /^\/(?:goto|url)\/?$/i.test(u.pathname)) {
      return `${u.pathname}${u.search}`;
    }
  } catch {
    /* not a URL */
  }
  return '';
}

function indexOfPath(title) {
  const m = String(title || '').match(/^index\s+of\s+(\/[\w.~+/-]*)/i);
  if (!m) return '';
  let path = m[1].replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path;
}

function expandIndexOfUrl(url, title) {
  const path = indexOfPath(title);
  if (!url || !path) return url;
  try {
    const u = new URL(url);
    if (!/^https?:$/i.test(u.protocol)) return url;
    u.pathname = path;
    u.search = '';
    u.hash = '';
    return cleanUrl(u.toString()) || url;
  } catch {
    return url;
  }
}

function pickBestUrl(candidates) {
  let best = '';
  for (const raw of candidates || []) {
    const parts = String(raw || '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      const url = decodeGoogleHref(part);
      if (!url || skipHost(url) || isGarbageUrl(url)) continue;
      if (!best || url.length > best.length) best = url;
    }
  }
  return best;
}

function citeToUrl(cite) {
  let t = decodeEntities(stripTags(cite)).replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (/^https?:\/\//i.test(t) && !/[›>]/.test(t)) {
    const direct = decodeGoogleHref(t) || cleanUrl(t);
    if (direct && !skipHost(direct)) return direct;
  }
  const truncated = /\.{3}|…/.test(t);
  const raw = t.split(/\s*[›>]\s*/).map((s) => s.trim());
  // An elided segment in the middle ("host › … › tail") means that the
  // visible segments are the tail of the path, not its beginning: they cannot
  // be used as a prefix.
  const elidedAt = raw.findIndex((s, i) => i > 0 && (s === '...' || s === '…') && i < raw.length - 1);
  const parts = raw.filter((s) => s && s !== '...' && s !== '…');
  let hostPart = parts[0] || '';
  if (!hostPart) return '';
  const hostHasScheme = /^https?:\/\//i.test(hostPart);
  if (hostHasScheme && parts.length === 1) {
    const direct = decodeGoogleHref(hostPart) || cleanUrl(hostPart);
    if (direct && !skipHost(direct)) return direct;
  }
  hostPart = hostPart.replace(/^https?:\/\//i, '').split('/')[0];
  if (!hostLooksReal(hostPart)) return '';
  let pathParts = parts.slice(1).map((p) => p.replace(/^\/+/, '')).filter(Boolean);
  if (elidedAt >= 0) pathParts = [];
  // The display URL is cut on the last segment only, so the segments before it
  // are still exact and worth keeping.
  if (truncated && pathParts.length) pathParts = pathParts.slice(0, -1);
  const path = pathParts.length ? `/${pathParts.join('/')}` : '/';
  try {
    const u = new URL(`https://${hostPart.replace(/^\/+/, '')}`);
    return cleanUrl(`${u.origin}${path}`);
  } catch {
    return '';
  }
}

function displayedFromCite(cite) {
  return decodeEntities(stripTags(cite)).replace(/\s+/g, ' ').trim();
}

function skipHost(url) {
  try {
    const h = new URL(url).hostname;
    return (
      h === 'google.com' ||
      h.endsWith('.google.com') ||
      /googleusercontent\.com$|gstatic\.com$|googleadservices\.com$/i.test(h)
    );
  } catch {
    return true;
  }
}

function extractFromHtml(html) {
  const raw = String(html || '');
  const results = [];
  const seen = new Set();
  function sitelinksFrom(html) {
    const out = [];
    const seenSl = new Set();
    const re = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let sm;
    while ((sm = re.exec(html || ''))) {
      const link = decodeGoogleHref(sm[1]);
      const title = decodeEntities(stripTags(sm[2]));
      if (!link || !title || seenSl.has(link)) continue;
      seenSl.add(link);
      out.push({ title, link });
    }
    return out.slice(0, 6);
  }
  function attrOf(tag, name) {
    const re = new RegExp('\\b' + name + '="([^"]+)"', 'i');
    const m = String(tag || '').match(re);
    return m ? m[1] : '';
  }
  function push(title, href, snippet, cite, date, slHtml, extraHrefs) {
    title = decodeEntities(stripTags(title));
    if (!title || title.length < 3 || title.length > 200) return;
    if (isAiModeTitle(title)) return;
    const displayedLink = displayedFromCite(cite);
    let url = pickBestUrl([href].concat(extraHrefs || []));
    if (!url && displayedLink) url = citeToUrl(displayedLink);
    url = expandIndexOfUrl(url, title) || url;
    if (!url || isGarbageUrl(url) || skipHost(url) || seen.has(url)) return;
    seen.add(url);
    const item = { title, url, snippet: decodeEntities(stripTags(snippet || '')) };
    if (displayedLink) item.displayedLink = displayedLink;
    const dt = decodeEntities(stripTags(date || ''));
    if (dt && dt.length > 2 && dt.length < 40) item.date = dt;
    const sl = sitelinksFrom(slHtml);
    if (sl.length) item.sitelinks = sl;
    // Explicit rank: the Custom Search JSON API returns an ordered item list,
    // so callers should not have to infer position from array order.
    item.rank = results.length + 1;
    results.push(item);
  }
  const blockRe =
    /<div[^>]*class="[^"]*\bg\b[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*\bg\b|$)/gi;
  let bm;
  let usedBlock = false;
  while ((bm = blockRe.exec(raw))) {
    const block = bm[1];
    const a = block.match(/<(a\b[^>]*href="([^"]+)"[^>]*)>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/i)
      || block.match(/<h3[^>]*>[\s\S]*?<(a\b[^>]*href="([^"]+)"[^>]*)>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    usedBlock = true;
    const cite = ((block.match(/<cite[^>]*>([\s\S]*?)<\/cite>/i) || [])[1]) || '';
    const sn = ((block.match(/<(?:div|span)[^>]*class="[^"]*(?:VwiC3b|aCOpRe|MUxGbd|IsZvec)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span)>/i) || [])[1]) || '';
    const date = ((block.match(/<span[^>]*class="[^"]*LEwnzc[^"]*"[^>]*>([\s\S]*?)<\/span>/i) || [])[1]) || '';
    const slHtml = ((block.match(/<div class="HiHjCd">([\s\S]*?)<\/div>/i) || [])[1]) || '';
    const tag = a[1];
    push(a[3], a[2], sn, cite, date, slHtml, [
      attrOf(tag, 'ping'),
      attrOf(tag, 'data-href'),
      attrOf(tag, 'data-url'),
      attrOf(tag, 'data-lpage'),
    ]);
  }
  if (!usedBlock) {
    const re =
      /<h3[^>]*>[\s\S]*?<(a\b[^>]*href="([^"]+)"[^>]*)>([\s\S]*?)<\/a>|<(a\b[^>]*href="([^"]+)"[^>]*)>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/gi;
    let m;
    while ((m = re.exec(raw))) {
      if (m[0] === "") re.lastIndex++;  // zero-length match would loop forever
      const tag = m[1] || m[4] || '';
      const href = m[2] || m[5] || '';
      const title = m[3] || m[6] || '';
      const after = raw.slice(m.index, m.index + 2200);
      const cite = ((after.match(/<cite[^>]*>([\s\S]*?)<\/cite>/i) || [])[1]) || '';
      const sn = ((after.match(/<(?:div|span)[^>]*class="[^"]*(?:VwiC3b|aCOpRe|MUxGbd|IsZvec)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span)>/i) || [])[1]) || '';
      const date = ((after.match(/<span[^>]*class="[^"]*LEwnzc[^"]*"[^>]*>([\s\S]*?)<\/span>/i) || [])[1]) || '';
      const slHtml = ((after.match(/<div class="HiHjCd">([\s\S]*?)<\/div>/i) || [])[1]) || '';
      push(title, href, sn, cite, date, slHtml, [
        attrOf(tag, 'ping'),
        attrOf(tag, 'data-href'),
        attrOf(tag, 'data-url'),
        attrOf(tag, 'data-lpage'),
      ]);
    }
  }
  if (results.length === 0) {
    const h3re = /<h3[^>]*>([\s\S]*?)<\/h3>/gi;
    let m;
    while ((m = h3re.exec(raw))) {
      if (m[0] === "") h3re.lastIndex++;  // zero-length match would loop forever
      const after = raw.slice(m.index, m.index + 1800);
      const href = ((after.match(/href="([^"]+)"/i) || [])[1]) || '';
      const cite = ((after.match(/<cite[^>]*>([\s\S]*?)<\/cite>/i) || [])[1]) || '';
      push(m[1], href, '', cite);
    }
  }
  return results;
}

function parseExtras(html) {
  const m = String(html || '').match(/<!--gsearch-extras:([\s\S]*?)-->/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function extrasComment(extras) {
  if (!extras || typeof extras !== 'object') return '';
  try {
    return `<!--gsearch-extras:${JSON.stringify(extras)}-->`;
  } catch {
    return '';
  }
}

function itemsToHtml(items) {
  return (items || [])
    .map((i) => {
      const href = String(i.url || '').replace(/"/g, '');
      const title = String(i.title || '').replace(/</g, '');
      const sn = i.snippet
        ? `<div class="VwiC3b">${String(i.snippet).replace(/</g, '')}</div>`
        : '';
      const cite = `<cite>${String(i.displayedLink || i.url || '').replace(/</g, '')}</cite>`;
      const date = i.date ? `<span class="LEwnzc">${String(i.date).replace(/</g, '')}</span>` : '';
      const sl = Array.isArray(i.sitelinks) && i.sitelinks.length
        ? `<div class="HiHjCd">${i.sitelinks
            .map((s) => `<a href="${String(s.link || s.url || '').replace(/"/g, '')}">${String(s.title || '').replace(/</g, '')}</a>`)
            .join('')}</div>`
        : '';
      return `<div class="g"><a href="${href}"><h3>${title}</h3></a>${cite}${date}${sn}${sl}</div>`;
    })
    .join('');
}

function pagePack() {
  const VIDEO_HOST =
    /(?:^|\.)(?:youtube\.com|youtu\.be|ytimg\.com|googlevideo\.com|ggpht\.com|youtube-nocookie\.com)$/i;
  const AI_PREFIX = /^(?:ai\s+(?:mode|overview)\b|try\s+ai\s+mode\b)/i;
  const NAV = new Set([
    'ai mode',
    'ai overview',
    'ai overviews',
    'try ai mode',
    'search labs',
    'show more',
    'show all',
    'all',
    'images',
    'videos',
    'news',
    'web',
    'maps',
    'shopping',
    'more',
    'tools',
    'settings',
    'sign in',
  ]);
  const JUNK =
    /^(?:utm_[a-z0-9_]+|gclid|dclid|fbclid|yclid|msclkid|igshid|mc_cid|mc_eid|ref|ref_src|ved|usg|sa|sxsrf|ei|gs_lcp|sourceid|ie|oe)$/i;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function clean(url) {
    try {
      const u = new URL(url);
      if (!/^https?:$/i.test(u.protocol)) return '';
      u.hash = '';
      const drop = [];
      for (const [k, v] of u.searchParams.entries()) {
        if (JUNK.test(k)) drop.push(k);
        else if (k === 't' && UUID.test(String(v))) drop.push(k);
        else if (k === 'param' && /^\d{1,6}$/.test(String(v))) drop.push(k);
      }
      for (const k of drop) u.searchParams.delete(k);
      return u.toString();
    } catch {
      return url || '';
    }
  }

  function decodeHref(href) {
    let url = String(href || '').trim().replace(/&amp;/g, '&');
    if (url.startsWith('//')) url = `https:${url}`;
    for (let i = 0; i < 4; i++) {
      let next = '';
      try {
        const rel = url.startsWith('/url?') || url.startsWith('/goto?');
        const abs = rel ? new URL(url, 'https://www.google.com') : new URL(url);
        const path = abs.pathname || '';
        const host = String(abs.hostname || '').toLowerCase();
        const google = host === 'google.com' || host.endsWith('.google.com');
        if (rel || (google && /^\/(?:url|goto)\/?$/i.test(path))) {
          next = abs.searchParams.get('url') || abs.searchParams.get('q') || abs.searchParams.get('u') || '';
        }
      } catch {
        break;
      }
      if (!next) break;
      try {
        next = decodeURIComponent(next);
      } catch {
        /* keep */
      }
      next = String(next || '').trim().replace(/&amp;/g, '&');
      if (next.startsWith('//')) next = `https:${next}`;
      if (!next || next === url) break;
      url = next;
    }
    try {
      url = decodeURIComponent(url);
    } catch {
      /* keep */
    }
    if (!/^https?:\/\//i.test(url)) return '';
    try {
      const h = new URL(url).hostname;
      if (
        h === 'google.com' ||
        h.endsWith('.google.com') ||
        /googleusercontent\.com$|gstatic\.com$|googleadservices\.com$/i.test(h) ||
        VIDEO_HOST.test(h)
      ) {
        return '';
      }
    } catch {
      return '';
    }
    return clean(url);
  }

  function hostLooksReal(host) {
    const h = String(host || '').replace(/^www\./i, '').toLowerCase();
    return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(h) && !/\s/.test(h) && h.length < 80;
  }

  // Modern Google SERP links are encrypted: the anchor points at
  // "/goto?url=CAES..." and the destination only appears in the Location header
  // of the redirect. Such a link has to be kept as a relative redirect so the
  // caller can resolve it, instead of being thrown away.
  function googleRedirectHref(href) {
    const raw = String(href || '').trim();
    if (!raw) return '';
    if (/^\/(?:goto|url)\?/i.test(raw)) return raw;
    try {
      const u = new URL(raw, 'https://www.google.com');
      const host = String(u.hostname || '').toLowerCase();
      if ((host === 'google.com' || host.endsWith('.google.com')) && /^\/(?:goto|url)\/?$/i.test(u.pathname)) {
        return `${u.pathname}${u.search}`;
      }
    } catch {
      /* not a URL */
    }
    return '';
  }

  function citeToUrl(cite) {
    const t = String(cite || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    if (/^https?:\/\//i.test(t) && !/[›>]/.test(t)) {
      const direct = decodeHref(t) || clean(t);
      if (direct) return direct;
    }
    const truncated = /\.{3}|…/.test(t);
    const raw = t.split(/\s*[›>]\s*/).map((s) => s.trim());
    // An elided segment in the middle ("host › … › tail") means that the
    // visible segments are the tail of the path, not its beginning: they cannot
    // be used as a prefix.
    const elidedAt = raw.findIndex((s, i) => i > 0 && (s === '...' || s === '…') && i < raw.length - 1);
    const parts = raw.filter((s) => s && s !== '...' && s !== '…');
    if (!parts[0]) return '';
    if (/^https?:\/\//i.test(parts[0]) && parts.length === 1) {
      const direct = decodeHref(parts[0]) || clean(parts[0]);
      if (direct) return direct;
    }
    const host = parts[0].replace(/^https?:\/\//i, '').split('/')[0];
    if (!hostLooksReal(host)) return '';
    let pathParts = parts.slice(1).map((p) => p.replace(/^\/+/, '')).filter(Boolean);
    if (elidedAt >= 0) pathParts = [];
    // The display URL is cut on the last segment only, so the segments before it
    // are still exact and worth keeping.
    if (truncated && pathParts.length) pathParts = pathParts.slice(0, -1);
    const path = pathParts;
    try {
      const u = new URL(`https://${host}`);
      return clean(`${u.origin}${path.length ? `/${path.join('/')}` : '/'}`);
    } catch {
      return '';
    }
  }

  function expandIndexOf(url, title) {
    const m = String(title || '').match(/^index\s+of\s+(\/[\w.~+/-]*)/i);
    if (!url || !m) return url;
    try {
      const u = new URL(url);
      u.pathname = m[1].replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
      u.search = '';
      u.hash = '';
      return clean(u.toString()) || url;
    } catch {
      return url;
    }
  }

  function pickUrl(cands) {
    let best = '';
    for (const raw of cands || []) {
      String(raw || '').split(/\s+/).forEach((part) => {
        const url = decodeHref(part);
        if (url && url.length > best.length) best = url;
      });
    }
    return best;
  }

  function snippetElOf(el) {
    if (!el || !el.querySelector) return null;
    return el.querySelector(
      'div.VwiC3b, span.aCOpRe, div.IsZvec, span.st, div[data-sncf], div[data-content-feature="1"]'
    );
  }

  // Google moved the snippet out of the title block: the heading sits in one
  // grid cell and the snippet in a sibling one. Looking only at the closest
  // "div.g" therefore loses the snippet, so walk up until the container also
  // holds one - but stop as soon as the container turns into a list of several
  // results, otherwise the snippet of a neighbouring result gets picked up.
  function cardOf(h) {
    let el = h.parentElement;
    let fallback = null;
    for (let i = 0; i < 10 && el && el !== document.body; i += 1) {
      fallback = el;
      const heads = el.querySelectorAll ? el.querySelectorAll('h3').length : 0;
      if (heads > 2) return fallback;
      if (snippetElOf(el)) return el;
      el = el.parentElement;
    }
    return fallback || h.parentElement;
  }

  // The container can hold the blocks of more than one result, so take the
  // snippet that follows the heading closest to it.
  function nearestSnippet(container, h) {
    const all = container.querySelectorAll(
      'div.VwiC3b, span.aCOpRe, div.IsZvec, span.st, div[data-sncf], div[data-content-feature="1"]'
    );
    for (const el of all) {
      if (el === h) continue;
      if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) return el;
    }
    return all[0] || null;
  }

  function snippetOf(container, heading) {
    if (!container) return '';
    const s = heading ? nearestSnippet(container, heading) : snippetElOf(container);
    if (!s) return '';
    const t = (s.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > 12 ? t.slice(0, 400) : '';
  }

  function dateOf(container) {
    if (!container) return '';
    const s = container.querySelector('span.LEwnzc, span.MUxGbd.wuQ4Ob, span.YrbPuc');
    const t = s ? (s.textContent || '').replace(/\s+/g, ' ').trim() : '';
    return t.length > 2 && t.length < 40 ? t : '';
  }

  function sitelinksOf(container) {
    if (!container) return [];
    const out = [];
    const seen = new Set();
    container.querySelectorAll('.HiHjCd a[href], .St0YAf a[href], div.O1MEtf a[href], a.fl[href]').forEach((a) => {
      const title = (a.textContent || '').replace(/\s+/g, ' ').trim();
      const url = decodeHref(a.getAttribute('href') || '');
      if (!title || title.length < 2 || !url || seen.has(url)) return;
      seen.add(url);
      out.push({ title, link: url });
    });
    return out.slice(0, 6);
  }

  const region = document.querySelector('#search, #rso, #center_col, #res, #main') || document;
  const results = [];
  const seen = new Set();
  const nodes = region.querySelectorAll('h3');
  for (const h of nodes) {
    const title = (h.textContent || '').replace(/\s+/g, ' ').trim();
    if (!title || title.length < 3 || title.length > 200) continue;
    if (NAV.has(title.toLowerCase()) || AI_PREFIX.test(title)) continue;
    // Some cards use the destination URL as the heading. That is never a
    // useful title and it breaks the result.
    if (/^https?:\/\//i.test(title)) continue;
    if (h.closest('.HiHjCd, .St0YAf, div.O1MEtf, .related-question-pair, nav, header, div.OSJXUb, div[jsname="Cpkphb"]')) continue;
    const card = cardOf(h);
    const wrap = h.closest('div.g, div.MjjYud, div[data-sokoban-container]') || card;
    const citeEl =
      (wrap && wrap.querySelector('cite, span.qLRx3b, cite.tjvcx, span.ylcaW')) ||
      (card && card.querySelector('cite, span.qLRx3b, cite.tjvcx, span.ylcaW'));
    const a =
      h.closest('a[href]') ||
      (wrap && wrap.querySelector('div.yuRUbf > a[href], a[jsname="UWckNb"], a[jsname][href], a[data-ved][href]')) ||
      (card && card.querySelector('div.yuRUbf > a[href], a[jsname="UWckNb"], a[jsname][href], a[data-ved][href]'));
    const href = a ? a.getAttribute('href') || '' : '';
    const ping = a ? a.getAttribute('ping') || '' : '';
    const dataHref = a
      ? a.getAttribute('data-href') || a.getAttribute('data-url') || a.getAttribute('data-lpage') || ''
      : '';
    const displayedRaw = citeEl ? (citeEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    // Google sometimes reuses the cite slot for the date ("1 year ago"). That
    // is not a display URL, and treating it as one produces junk results.
    const dateLike =
      /^\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago$/i.test(displayedRaw) ||
      /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}$/i.test(displayedRaw);
    const displayedLink = dateLike ? '' : displayedRaw;
    const fallback = displayedLink ? citeToUrl(displayedLink) : '';
    let url = pickUrl([href, ping, dataHref]);
    // An encrypted "/goto?url=..." link cannot be decoded from the markup, but
    // it resolves to the real destination through a plain 302. Keep it so the
    // caller can resolve it instead of falling back to a truncated display URL.
    const redirect = url ? '' : googleRedirectHref(href);
    if (!url && redirect) url = redirect;
    if (!url && fallback) url = fallback;
    url = expandIndexOf(url, title) || url;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const item = { title, url, snippet: snippetOf(card, h) };
    if (displayedLink) item.displayedLink = displayedLink;
    if (redirect && fallback) item.fallbackUrl = fallback;
    // A display URL that is cut short is only the beginning of the address.
    // A complete one is the address itself, so the hit is not lossy.
    if (displayedLink) item.citeTruncated = /\.{3}|…/.test(displayedLink);
    const dt = dateOf(card) || dateOf(wrap) || (dateLike ? displayedRaw : '');
    if (dt) item.date = dt;
    const sl = sitelinksOf(card);
    if (sl.length) item.sitelinks = sl;
    // A card that carries a snippet or a source line is an organic hit. Cards
    // without either are usually sitelinks or AI-mode chrome.
    item.organic = Boolean(item.snippet || displayedLink);
    results.push(item);
  }

  // Keep only the organic cards when there are clearly enough of them,
  // otherwise keep everything so a page without snippets does not come back
  // empty.
  const organic = results.filter((r) => r.organic);
  const kept = organic.length >= 5 ? organic : results;
  kept.forEach((r, i) => {
    delete r.organic;
    r.rank = i + 1;
  });

  const extras = {};
  const kg = {};
  const kgTitle = document.querySelector('[data-attrid="title"] span, [data-attrid="title"], .qrShPb span');
  if (kgTitle) kg.title = (kgTitle.textContent || '').replace(/\s+/g, ' ').trim();
  const kgType = document.querySelector('[data-attrid="subtitle"] span, .wwUB2c span');
  if (kgType) kg.type = (kgType.textContent || '').replace(/\s+/g, ' ').trim();
  const kgDesc = document.querySelector('.kno-rdesc span, [data-attrid="description"] span');
  if (kgDesc) kg.description = (kgDesc.textContent || '').replace(/\s+/g, ' ').trim();
  const kgImg = document.querySelector('#rhs img[src^="http"], .kp-wholepage img[src^="http"]');
  if (kgImg && kgImg.src) kg.imageUrl = kgImg.src;
  const attributes = {};
  document.querySelectorAll('.rVusze, [data-attrid^="kc:/"], [data-attrid^="hw:/"]').forEach((el) => {
    const label = (el.querySelector('.w8qArf') || el.querySelector('.TQkS9') || {}).textContent || '';
    const val = (el.querySelector('.LrzXr') || el.querySelector('.kno-fv') || el.querySelector('.Z0LcW') || {}).textContent || '';
    const k = label.replace(/\s+/g, ' ').replace(/[:\s]+$/, '').trim();
    const v = val.replace(/\s+/g, ' ').trim();
    if (k && v && k.length < 60 && v.length < 200) attributes[k] = v;
  });
  if (Object.keys(attributes).length) kg.attributes = attributes;
  if (kg.title) extras.knowledgeGraph = kg;

  const ab =
    document.querySelector('.IZ6rdc') ||
    document.querySelector('.hgKElc') ||
    document.querySelector('[data-attrid="wa:/description"] .Z0LcW') ||
    document.querySelector('.vk_bk.doxD0d') ||
    document.querySelector('.kp-header .Z0LcW');
  if (ab) {
    const answer = (ab.textContent || '').replace(/\s+/g, ' ').trim();
    if (answer && answer.length > 2 && answer.length < 800) {
      const answerBox = { answer };
      const abTitle = document.querySelector('.kp-header [data-attrid="title"] span, .dI3qF');
      if (abTitle) answerBox.title = (abTitle.textContent || '').replace(/\s+/g, ' ').trim();
      extras.answerBox = answerBox;
    }
  }

  const paa = [];
  const paaSeen = new Set();
  document.querySelectorAll('.related-question-pair, [jsname="yEVEwb"], div.wQiwMc').forEach((el) => {
    const q = (el.getAttribute('data-q') || (el.querySelector('span') && el.querySelector('span').textContent) || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!q || q.length < 8 || q.length > 180 || paaSeen.has(q.toLowerCase())) return;
    paaSeen.add(q.toLowerCase());
    paa.push({ question: q });
  });
  if (paa.length) extras.peopleAlsoAsk = paa.slice(0, 8);

  const related = [];
  const relSeen = new Set();
  document.querySelectorAll('#botstuff a[href*="/search?"], a.k8XOCe, div.s75CSd a, div.y6Uyqe a').forEach((a) => {
    if (a.closest('nav, header, [role="navigation"]')) return;
    const q = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!q || q.length < 2 || q.length > 80 || relSeen.has(q.toLowerCase())) return;
    if (NAV.has(q.toLowerCase())) return;
    relSeen.add(q.toLowerCase());
    related.push({ query: q });
  });
  if (related.length) extras.relatedSearches = related.slice(0, 12);

  return { results: kept, extras: Object.keys(extras).length ? extras : null };
}

function formatTbsDate(raw) {
  const s = String(raw || '').trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(4, 6)}/${s.slice(6, 8)}/${s.slice(0, 4)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-');
    return `${m}/${d}/${y}`;
  }
  if (/^\d{4}-\d{2}$/.test(s)) {
    const [y, m] = s.split('-');
    return `${m}/01/${y}`;
  }
  if (/^\d{4}$/.test(s)) return `01/01/${s}`;
  return '';
}

function buildTbs({ tbs, before, after } = {}) {
  const given = String(tbs || '').trim();
  if (given) return given.slice(0, 120);
  const b = formatTbsDate(before);
  const a = formatTbsDate(after);
  if (!a && !b) return '';
  const parts = ['cdr:1'];
  if (b) parts.push(`cd_min:${b}`);
  if (a) parts.push(`cd_max:${a}`);
  return parts.join(',');
}

// ---------------------------------------------------------------------------
// Plaintext URLs in the SERP payload
// ---------------------------------------------------------------------------
//
// Modern Google hides the destination of every result behind an encrypted
// "/goto?url=..." link, and the display URL is often cut down to the host.
// The page payload still carries a few of the destinations in clear text
// (AI answers, image results, knowledge panels), each next to its title.
// Those links are exact, so they are harvested and used to replace a lossy
// display URL whenever the title matches.

const PLAIN_URL_RE = /"(https?:\/\/[^"\s]{4,400})",(?:"([^"]{0,300}?)"|null)/g;
// The modern result page keeps the destination of every hit in its inline
// data, right next to the title of the hit: [title, null, icon, host, [source],
// destination]. The pairing is exact, so it replaces the encrypted redirect
// link without asking Google for it.
const INLINE_RESULT_RE =
  /"((?:[^"\\]|\\.){3,250})",null,"(?:[^"\\]|\\.){0,800}","(https?:\/\/(?:[^"\\]|\\.)+)",\[[^\]]{0,400}\],"(https?:\/\/(?:[^"\\]|\\.)+)"/g;
const NOT_TARGET_HOST =
  /(^|\.)(google|googleusercontent|googleadservices|gstatic|googleapis|schema|w3|youtube|ytimg|ggpht|blogger|blogspot|goo)\./i;

function titleTokens(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2);
}

// The inline data of the result page is escaped as JavaScript, so the unicode
// escapes have to be turned back into their characters.
function decodeJsEscapes(s) {
  return String(s || '')
    .replace(/\\\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"');
}

// Reads the destinations that the inline data of the result page carries
// together with the title of the hit they belong to.
function harvestInlineDestinations(html) {
  const text = decodeEntities(String(html || ''));
  const out = [];
  const seen = new Set();
  if (!text) return out;
  INLINE_RESULT_RE.lastIndex = 0;
  let m;
  while ((m = INLINE_RESULT_RE.exec(text)) !== null) {
    const title = decodeEntities(decodeJsEscapes(m[1])).trim();
    const url = decodeJsEscapes(m[3]);
    if (!title || !/^https?:\/\//i.test(url)) continue;
    let host = '';
    let pathname = '';
    try {
      const u = new URL(url);
      host = u.hostname.toLowerCase();
      pathname = u.pathname || '/';
    } catch {
      continue;
    }
    if (!host || NOT_TARGET_HOST.test(host)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({
      url,
      host,
      pathname,
      title,
      tokens: titleTokens(title),
      slugTokens: titleTokens(pathname.replace(/[-_/.]+/g, ' ')),
    });
  }
  return out;
}

function normalizeTitle(title) {
  return titleTokens(title).join(' ');
}

// The host that the result page displays for a hit.
function citeHost(result) {
  const fallback = String((result && result.fallbackUrl) || '');
  if (fallback) {
    try {
      return new URL(fallback).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  const shown = String((result && result.displayedLink) || '');
  const m = shown.match(/^([^\s›>]+)/);
  if (!m) return '';
  try {
    const raw = /^https?:\/\//i.test(m[1]) ? m[1] : `https://${m[1]}`;
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Picks the inline destination that belongs to a hit. The match has to be
// unambiguous: a wrong destination is worse than a truncated one.
function matchInlineDestination(result, inline, used) {
  const list = Array.isArray(inline) ? inline : [];
  if (!list.length || !result) return '';
  const rTitle = normalizeTitle(result.title);
  if (!rTitle) return '';
  const host = citeHost(result);
  const rTokens = titleTokens(result.title);
  const key = stopTokens(rTokens);
  const scored = [];
  for (const h of list) {
    if (used && used.has(h.url)) continue;
    if (host && h.host !== host) continue;
    const hTitle = normalizeTitle(h.title);
    let score = 0;
    if (hTitle === rTitle) score = 1;
    else if (hTitle.startsWith(rTitle) || rTitle.startsWith(hTitle)) score = 0.92;
    else {
      const hits = tokenHits(key.length ? key : rTokens, h.tokens);
      if (hits >= 3) score = titleSimilarity(key.length ? key : rTokens, h.tokens) * 0.9;
    }
    if (score < 0.6) continue;
    scored.push({ url: h.url, score });
  }
  if (!scored.length) return '';
  scored.sort((a, b) => b.score - a.score);
  if (scored.length > 1 && scored[0].score - scored[1].score < 0.08) return '';
  return scored[0].url;
}

// The display URL of a hit is cut short, so the exact destination is longer.
function isPrefixUrl(shorter, longer) {
  const a = String(shorter || '');
  const b = String(longer || '');
  if (!a || !b || a === b) return false;
  if (!b.startsWith(a)) return false;
  return /[/:?&=.]/.test(a.slice(-1)) || b.length > a.length + 4;
}

// A display URL that is not cut short is the address of the hit itself, so the
// hit is exact even when the redirect link behind it is still open.
function isCompleteCite(result) {
  return Boolean(result && result.fallbackUrl && result.citeTruncated === false);
}

// Replaces the encrypted redirect links with the destinations that the inline
// data of the result page already carries.
function applyInlineDestinations(results, inline) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length || !Array.isArray(inline) || !inline.length) return list;
  const used = new Set();
  return list.map((r) => {
    if (!r) return r;
    const current = String(r.url || '');
    const hit = matchInlineDestination(r, inline, used);
    if (!hit) return r;
    if (current === hit) return r;
    // Only a lossy URL is replaced: a redirect link or a display URL that is
    // the beginning of the exact destination.
    const lossy =
      !/^https?:\/\//i.test(current) ||
      (current === r.fallbackUrl && !isCompleteCite(r)) ||
      isPrefixUrl(current, hit);
    if (!lossy) return r;
    used.add(hit);
    const { gotoHref, ...rest } = r;
    return { ...rest, url: hit, resolved: true, plainUrl: true };
  });
}

function stopTokens(tokens) {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'how', 'why', 'what', 'when',
    'are', 'was', 'were', 'you', 'your', 'its', 'has', 'have', 'not', 'but', 'all',
    'can', 'will', 'does', 'into', 'out', 'about', 'more', 'most', 'some', 'any',
    'here', 'they', 'them', 'their', 'there', 'then', 'than', 'also', 'just', 'like',
    'part', 'using', 'use', 'used', 'make', 'made', 'get', 'got', 'new', 'one',
  ]);
  return tokens.filter((t) => !stop.has(t));
}

// Collects the clear-text destinations of a SERP payload.
function harvestPlainUrls(html) {
  const out = [];
  const seen = new Set();
  const text = decodeEntities(String(html || ''));
  if (!text) return out;
  PLAIN_URL_RE.lastIndex = 0;
  let m;
  while ((m = PLAIN_URL_RE.exec(text)) !== null) {
    const url = decodeEntities(m[1]);
    if (!url || seen.has(url)) continue;
    let host = '';
    let pathname = '';
    try {
      const u = new URL(url);
      host = u.hostname.toLowerCase();
      pathname = u.pathname || '/';
    } catch {
      continue;
    }
    if (!host || NOT_TARGET_HOST.test(host)) continue;
    if (!/\.[a-z]{2,}$/i.test(host)) continue;
    seen.add(url);
    const rawTitle = m[2] ? decodeEntities(stripTags(m[2])) : '';
    out.push({
      url,
      host,
      pathname,
      title: rawTitle,
      tokens: titleTokens(rawTitle),
      slugTokens: titleTokens(pathname.replace(/[-_/.]+/g, ' ')),
    });
  }
  return out;
}

function titleSimilarity(aTokens, bTokens) {
  if (!aTokens.length || !bTokens.length) return 0;
  const b = new Set(bTokens);
  let hit = 0;
  for (const t of new Set(aTokens)) if (b.has(t)) hit += 1;
  return hit / aTokens.length;
}

function tokenHits(aTokens, bTokens) {
  const b = new Set(bTokens);
  let hit = 0;
  for (const t of new Set(aTokens)) if (b.has(t)) hit += 1;
  return hit;
}

function pathSegments(pathname) {
  return String(pathname || '')
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((s) => s.replace(/\.(html?|php|aspx?|md)$/i, ''));
}

// Picks the harvested URL that belongs to a result. The match has to be
// unambiguous: a wrong destination is worse than a truncated one.
function matchPlainUrl(result, harvested, used) {
  const list = Array.isArray(harvested) ? harvested : [];
  if (!list.length || !result) return '';
  const title = String(result.title || '').trim();
  if (!title) return '';
  const tokens = titleTokens(title);
  if (!tokens.length) return '';
  const keyTokens = stopTokens(tokens);
  const cite = (() => {
    try {
      const u = new URL(String(result.fallbackUrl || result.url || ''));
      return { host: u.hostname.toLowerCase(), segs: pathSegments(u.pathname) };
    } catch {
      return { host: '', segs: [] };
    }
  })();

  const scored = [];
  for (const h of list) {
    if (used && used.has(h.url)) continue;
    if (cite.host && h.host !== cite.host) continue;
    const hSegs = pathSegments(h.pathname || '');
    let score = 0;
    if (h.title) {
      const ht = titleTokens(h.title);
      const same = ht.join(' ') === tokens.join(' ');
      const contains = ht.join(' ').includes(tokens.join(' ')) || tokens.join(' ').includes(ht.join(' '));
      if (same) score = 1;
      else if (contains) score = 0.9;
      else {
        const hits = tokenHits(keyTokens.length ? keyTokens : tokens, ht);
        score = hits >= 3 ? titleSimilarity(keyTokens.length ? keyTokens : tokens, ht) : 0;
      }
    } else {
      // No title next to the URL: the path of the URL carries the words of the
      // title often enough to be usable, but only for a very strong match.
      const hits = tokenHits(keyTokens.length ? keyTokens : tokens, h.slugTokens);
      score = hits >= 4 ? titleSimilarity(keyTokens.length ? keyTokens : tokens, h.slugTokens) : 0;
      if (score < 0.9) score = 0;
    }
    // The display path of the result is part of the harvested path: the
    // harvested link is the complete version of the same address.
    if (!score && cite.segs.length && hSegs.length) {
      const n = Math.min(cite.segs.length, hSegs.length);
      const tail = cite.segs.slice(-n).join('/');
      const head = hSegs.slice(0, n).join('/');
      if (n >= 3 && tail === head) score = 0.8;
      else if (tail && hSegs.join('/').endsWith(tail)) score = 0.95;
    }
    if (!score) continue;
    // Without a known host the title is the only anchor, so it has to be a
    // strong one.
    if (!cite.host && score < 0.8) continue;
    scored.push({ url: h.url, score });
  }
  if (!scored.length) return '';
  scored.sort((a, b) => b.score - a.score);
  // The winner has to be clearly better than the runner up, otherwise the
  // destination stays unknown instead of being guessed.
  if (scored.length > 1 && scored[0].score - scored[1].score < 0.1) return '';
  if (scored[0].score < 0.6) return '';
  return scored[0].url;
}

// Replaces lossy display URLs with the clear-text destination when the page
// payload carries one for that result.
function applyPlainUrls(results, harvested) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length || !Array.isArray(harvested) || !harvested.length) return list;
  const used = new Set();
  return list.map((r) => {
    if (!r) return r;
    const current = String(r.url || '');
    const lossy = !/^https?:\/\//i.test(current) || (current === r.fallbackUrl && !isCompleteCite(r));
    if (!lossy) return r;
    const hit = matchPlainUrl(r, harvested, used);
    if (!hit) return r;
    used.add(hit);
    return { ...r, url: hit, plainUrl: true };
  });
}

// The page payload is read once per render, both enrichment steps work on it.
const htmlCache = new WeakMap();
const HTML_CACHE_MS = 5000;

async function pageHtml(page) {
  if (!page) return '';
  const hit = htmlCache.get(page);
  if (hit && Date.now() - hit.at < HTML_CACHE_MS) return hit.html;
  let html = '';
  try {
    html = await page.content();
  } catch {
    html = '';
  }
  if (html) htmlCache.set(page, { html, at: Date.now() });
  return html;
}

// The inline data is read inside the page: the payload of a result page is
// half a megabyte, and the transport of it costs more than the search itself.
const INLINE_HARVEST_IN_PAGE = () => {
  const re =
    /"((?:[^"\\]|\\.){3,250})",null,"(?:[^"\\]|\\.){0,800}","(https?:\/\/(?:[^"\\]|\\.)+)",\[[^\]]{0,400}\],"(https?:\/\/(?:[^"\\]|\\.)+)"/g;
  const decode = (s) =>
    String(s || '')
      .replace(/\\\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\\//g, '/')
      .replace(/\\"/g, '"');
  const text = document.documentElement ? document.documentElement.innerHTML : '';
  const out = [];
  const seen = new Set();
  if (!text) return out;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null && out.length < 80) {
    const title = decode(m[1]).trim();
    const url = decode(m[3]);
    if (!title || !/^https?:\/\//i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ title, url });
  }
  return out;
};

// Fills the lossy URLs of the results with the destinations that the inline
// data of the result page carries.
async function enrichInlineDestinations(page, results) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length || !page) return list;
  const lossy = list.some(
    (r) => r && (!/^https?:\/\//i.test(String(r.url || '')) || (r.url === r.fallbackUrl && !isCompleteCite(r)))
  );
  if (!lossy) return list;
  let raw = [];
  try {
    raw = await page.evaluate(INLINE_HARVEST_IN_PAGE);
  } catch {
    raw = [];
  }
  let inline = [];
  if (Array.isArray(raw) && raw.length) {
    inline = raw
      .map((h) => {
        const title = decodeEntities(String(h.title || '')).trim();
        const url = String(h.url || '');
        if (!title || !/^https?:\/\//i.test(url)) return null;
        let host = '';
        let pathname = '';
        try {
          const u = new URL(url);
          host = u.hostname.toLowerCase();
          pathname = u.pathname || '/';
        } catch {
          return null;
        }
        if (!host || NOT_TARGET_HOST.test(host)) return null;
        return {
          url,
          host,
          pathname,
          title,
          tokens: titleTokens(title),
          slugTokens: titleTokens(pathname.replace(/[-_/.]+/g, ' ')),
        };
      })
      .filter(Boolean);
  }
  if (!inline.length) {
    const html = await pageHtml(page);
    if (!html) return list;
    inline = harvestInlineDestinations(html);
  }
  return applyInlineDestinations(list, inline);
}

// Reads the page payload once and fills the lossy URLs of the results.
async function enrichPlainUrls(page, results) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length || !page) return list;
  const lossy = list.some(
    (r) => r && (!/^https?:\/\//i.test(String(r.url || '')) || (r.url === r.fallbackUrl && !isCompleteCite(r)))
  );
  if (!lossy) return list;
  const html = await pageHtml(page);
  if (!html) return list;
  return applyPlainUrls(list, harvestPlainUrls(html));
}

module.exports = {
  cleanUrl,
  unwrapGoogleHref,
  decodeGoogleHref,
  citeToUrl,
  googleRedirectHref,
  extractFromHtml,
  parseExtras,
  extrasComment,
  itemsToHtml,
  pagePack,
  buildTbs,
  formatTbsDate,
  harvestPlainUrls,
  applyPlainUrls,
  enrichPlainUrls,
  harvestInlineDestinations,
  applyInlineDestinations,
  enrichInlineDestinations,
  titleTokens,
  isCompleteCite,
  isPrefixUrl,
};
