'use strict';

// Dork-aware helpers: operator detection, per-engine capability checks, query
// adaptation and canonical de-duplication.
//
// A "dork" here is simply a query that uses advanced search operators
// (site:, inurl:, intitle:, filetype:), quoted phrases or -exclusions. There
// is no special dork result format; these helpers only make sure operators are
// preserved and that we know which engines understand them.

// A leading "-" negates an operator (e.g. -site:reddit.com). The lookbehind
// keeps negated operators out of the positive operator map so they are never
// treated as a site/filetype target.
const OPERATORS = [
  ['site', /(?<!-)\bsite:\s*("[^"]+"|[^\s]+)/gi],
  ['inurl', /(?<!-)\binurl:\s*("[^"]+"|[^\s]+)/gi],
  ['intitle', /(?<!-)\bintitle:\s*("[^"]+"|[^\s]+)/gi],
  ['intext', /(?<!-)\bintext:\s*("[^"]+"|[^\s]+)/gi],
  ['allintext', /(?<!-)\ballintext:\s*("[^"]+"|[^\s]+)/gi],
  ['inbody', /(?<!-)\binbody:\s*("[^"]+"|[^\s]+)/gi],
  ['inanchor', /(?<!-)\binanchor:\s*("[^"]+"|[^\s]+)/gi],
  ['filetype', /(?<!-)\b(?:filetype|ext):\s*("[^"]+"|[^\s]+)/gi],
  ['related', /(?<!-)\brelated:\s*("[^"]+"|[^\s]+)/gi],
  ['cache', /(?<!-)\bcache:\s*("[^"]+"|[^\s]+)/gi],
  ['title', /(?<!-)\btitle:\s*("[^"]+"|[^\s]+)/gi],
  ['url', /(?<!-)\burl:\s*("[^"]+"|[^\s]+)/gi],
  ['mime', /(?<!-)\bmime:\s*("[^"]+"|[^\s]+)/gi],
];

const CAPABILITY = {
  google: ['site', 'inurl', 'intitle', 'intext', 'allintext', 'inbody', 'inanchor', 'filetype', 'related', 'cache'],
  google_lite: ['site', 'inurl', 'intitle', 'intext', 'allintext', 'inbody', 'inanchor', 'filetype', 'related', 'cache'],
  chrome: ['site', 'inurl', 'intitle', 'intext', 'allintext', 'inbody', 'inanchor', 'filetype', 'related', 'cache'],
  bing: ['site', 'intitle', 'intext', 'inbody', 'inanchor', 'filetype'],
  yahoo: ['site', 'intitle', 'inurl', 'filetype'],
  duckduckgo: ['site', 'intitle', 'inurl', 'filetype'],
  duckduckgo_lite: ['site', 'intitle', 'inurl', 'filetype'],
  brave: ['site', 'intitle', 'intext', 'filetype'],
  mojeek: ['site', 'intitle', 'inurl', 'filetype'],
  startpage: ['site', 'intitle', 'inurl', 'filetype'],
  ecosia: ['site', 'intitle', 'inurl', 'filetype'],
  qwant: ['site', 'intitle', 'inurl', 'filetype'],
  swisscows: ['site', 'filetype'],
  seznam: ['site', 'intitle', 'url'],
  yandex: ['site', 'title', 'url', 'mime'],
  marginalia: ['site', 'filetype'],
  wiby: [],
  github: [],
  wikipedia: [],
  archive: [],
  shodan: [],
};

function unquote(value) {
  const v = String(value || '').trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  return v;
}

function normalizeSite(value) {
  return unquote(value)
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/^\*\./, '.')
    .replace(/\/.*$/, '')
    .toLowerCase();
}

function parseDork(query) {
  const raw = String(query || '');
  const operators = {};
  let isDork = false;

  for (const [key, re] of OPERATORS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw))) {
      isDork = true;
      const value = unquote(m[1]);
      if (!value) continue;
      if (!operators[key]) operators[key] = [];
      if (!operators[key].includes(value)) operators[key].push(value);
    }
  }

  const phrases = Array.from(raw.matchAll(/"([^"]{2,})"/g)).map((m) => m[1]);
  const exclusions = Array.from(raw.matchAll(/(?:^|\s)-(\S+)/g)).map((m) => m[1]);
  if (phrases.length || exclusions.length) isDork = true;

  const siteTargets = (operators.site || [])
    .map(normalizeSite)
    .filter(Boolean);

  // -site:foo is a negative constraint. Keep it separate from site_targets so
  // callers never whitelist a host the user explicitly excluded.
  const excludedSiteTargets = exclusions
    .filter((e) => /^site:/i.test(e))
    .map((e) => normalizeSite(e.slice(5)))
    .filter(Boolean);

  return {
    is_dork: isDork,
    has_operators: Object.keys(operators).length > 0,
    operators,
    phrases,
    exclusions,
    site_targets: Array.from(new Set(siteTargets)),
    excluded_site_targets: Array.from(new Set(excludedSiteTargets)),
  };
}

function engineSupport(engine, dorkInfo) {
  const supported = new Set(CAPABILITY[engine] || ['site', 'filetype']);
  const used = Object.keys((dorkInfo && dorkInfo.operators) || {});
  return {
    supported: used.filter((k) => supported.has(k)),
    unsupported: used.filter((k) => !supported.has(k)),
  };
}

// Yandex uses different operator names. Other engines keep the query as-is;
// unsupported operators are reported instead of silently rewritten.
function adaptQuery(query, engine) {
  let q = String(query || '');
  if (engine === 'yandex') {
    q = q
      .replace(/\binurl:/gi, 'url:')
      .replace(/\bintitle:/gi, 'title:')
      .replace(/\bfiletype:/gi, 'mime:')
      .replace(/\bext:/gi, 'mime:');
  }
  return q.replace(/\s+/g, ' ').trim();
}

// Google honours its advanced-search parameters (as_sitesearch/as_filetype)
// even when it drops the matching operator from q on automated traffic, so
// callers move the operator into a parameter and strip it from the query.
//
// The lookbehind matters: a negated operator is a constraint, not a target.
// Stripping "-site:reddit.com" would leave "- reddit.com", which searches for
// the word "reddit.com" instead of excluding the host - the exact opposite of
// what the dork asks for.
const STRIP_PATTERNS = {
  site: /(?<!-)\bsite:\s*("[^"]+"|[^\s]+)/gi,
  filetype: /(?<!-)\b(?:filetype|ext):\s*("[^"]+"|[^\s]+)/gi,
};

// Google retired the cache: operator, so a query that still carries it only
// adds noise to the search. It is dropped from the query text while the dork
// report keeps listing it as an operator that was seen.
const DEAD_GOOGLE_OPERATORS = {
  cache: /(?<!-)\bcache:\s*("[^"]+"|[^\s]+)/gi,
};

function stripOperator(query, key, value) {
  const re = STRIP_PATTERNS[key];
  if (!re) return String(query || '');
  const src = String(query || '');
  re.lastIndex = 0;
  if (!value) {
    return src.replace(re, ' ').replace(/\s+/g, ' ').trim();
  }
  // Strip only the occurrence that carries this exact value, so a query with
  // two different site targets keeps the one that was not converted.
  const wanted = String(value).toLowerCase();
  let m;
  while ((m = re.exec(src))) {
    if (unquote(m[1]).toLowerCase() !== wanted) continue;
    return `${src.slice(0, m.index)} ${src.slice(m.index + m[0].length)}`
      .replace(/\s+/g, ' ')
      .trim();
  }
  return src;
}

// Google drops the "site:" operator from the query when the request comes
// from automated traffic: the SERP that comes back then holds the results of
// the remaining terms only. The host as a plain term is honoured in that
// traffic, so the operator is turned into a term and the dork filter keeps
// the hits on the requested hosts.
//
// The host stays unquoted: a quoted host makes Google answer with a page that
// carries no result links at all.
//
// The negated operator is left alone: "-site:reddit.com" is a constraint and
// the filter enforces it on the results.
function siteAsTerms(query, targets) {
  const src = String(query || '');
  const list = (targets || []).map((t) => normalizeSite(t)).filter(Boolean);
  if (!list.length) return src;
  const re = /(?<!-)\bsite:\s*("[^"]+"|[^\s]+)/gi;
  return src
    .replace(re, (match, raw) => {
      const value = normalizeSite(unquote(raw));
      if (!value) return match;
      return list.includes(value) ? value : match;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDeadGoogleOperators(query) {
  let out = String(query || '');
  for (const re of Object.values(DEAD_GOOGLE_OPERATORS)) {
    re.lastIndex = 0;
    out = out.replace(re, ' ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

const TRACKING_PARAM = /^(?:utm_[a-z0-9_]+|gclid|dclid|fbclid|yclid|msclkid|igshid|mc_cid|mc_eid|ref|ref_src|source|ved|usg|sa|sxsrf|ei|gs_lcp|sourceid|ie|oe)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function base64UrlDecode(value) {
  const b64 = String(value || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  try {
    return Buffer.from(pad, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

// Search engines wrap result links in click trackers. Unwrap the formats we can
// decode so site:/filetype: checks see the real destination host and path.
function unwrapTrackingUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return value;
  let u;
  try {
    u = new URL(value);
  } catch {
    return value;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const googleHost = /(?:^|\.)google\.[a-z.]+$/.test(host);
  if (googleHost && (u.pathname === '/url' || u.pathname === '/url/')) {
    const target = u.searchParams.get('q') || u.searchParams.get('url');
    if (target && /^https?:\/\//i.test(target)) return target;
  }
  if (/(?:^|\.)bing\.com$/.test(host) && /^\/ck\/a/.test(u.pathname)) {
    const wrapped = u.searchParams.get('u') || '';
    if (wrapped.startsWith('a1')) {
      const decoded = base64UrlDecode(wrapped.slice(2));
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
  }
  if (/(?:^|\.)duckduckgo\.com$/.test(host) && u.pathname === '/l/') {
    const target = u.searchParams.get('uddg');
    if (target && /^https?:\/\//i.test(target)) return target;
  }
  if (/(?:^|\.)search\.yahoo\.com$/.test(host)) {
    const m = u.pathname.match(/\/RU=([^/]+)/);
    if (m) {
      try {
        const target = decodeURIComponent(m[1]);
        if (/^https?:\/\//i.test(target)) return target;
      } catch {
        /* ignore malformed RU */
      }
    }
  }
  return value;
}

function canonicalUrl(url) {
  try {
    const u = new URL(unwrapTrackingUrl(String(url || '')));
    u.hash = '';
    const drop = [];
    for (const [key, val] of u.searchParams.entries()) {
      if (TRACKING_PARAM.test(key)) drop.push(key);
      else if (key === 't' && UUID_RE.test(String(val))) drop.push(key);
      else if (key === 'param' && /^\d{1,6}$/.test(String(val))) drop.push(key);
    }
    for (const key of drop) u.searchParams.delete(key);
    const path = u.pathname.replace(/\/+$/, '');
    u.pathname = path || '/';
    return u.toString().replace(/\/$/, '');
  } catch {
    return String(url || '');
  }
}

function isHostSiteTarget(target) {
  const t = String(target || '')
    .toLowerCase()
    .replace(/^www\./, '');
  return Boolean(t) && t.includes('.') && !t.startsWith('.');
}

function hostMatchesSite(host, target) {
  const h = String(host || '')
    .toLowerCase()
    .replace(/^www\./, '');
  const t = String(target || '')
    .toLowerCase()
    .replace(/^www\./, '');
  if (!h || !t) return false;
  if (t.startsWith('.')) return h === t.slice(1) || h.endsWith(t);
  return h === t || h.endsWith(`.${t}`);
}

function resultUrl(item) {
  return unwrapTrackingUrl(String((item && item.url) || ''));
}

// The address of a hit that the filters can read. A result whose redirect link
// is still open falls back to the display URL of the page.
function filterUrl(item) {
  const current = resultUrl(item);
  if (/^https?:\/\//i.test(current)) return current;
  const fallback = unwrapTrackingUrl(String((item && item.fallbackUrl) || ''));
  if (/^https?:\/\//i.test(fallback)) return fallback;
  const shown = String((item && item.displayedLink) || '');
  const m = shown.match(/^([^\s›>]+)/);
  if (!m) return current;
  return /^https?:\/\//i.test(m[1]) ? m[1] : `https://${m[1]}`;
}

// The host of a hit. A result whose redirect link is still open carries the
// host in the display URL of the page, so the filter can still tell whether
// the hit belongs to the requested site.
function hostOfResult(item) {
  const candidates = [
    (item && item.url) || '',
    (item && item.fallbackUrl) || '',
  ];
  for (const raw of candidates) {
    const url = unwrapTrackingUrl(String(raw || ''));
    if (!/^https?:\/\//i.test(url)) continue;
    try {
      const host = new URL(url).hostname;
      if (host) return host;
    } catch {
      /* the next candidate knows more */
    }
  }
  const shown = String((item && item.displayedLink) || '');
  const m = shown.match(/^([^\s›>]+)/);
  if (!m) return '';
  try {
    const raw = /^https?:\/\//i.test(m[1]) ? m[1] : `https://${m[1]}`;
    return new URL(raw).hostname;
  } catch {
    return '';
  }
}

// A filetype: dork must not drop document links that have no extension. Google
// already applied as_filetype on its side; on our side only a *different*
// alphabetic extension is proof the hit is not the requested type. Paths such
// as /download?id=42, /pdf/2301.00001 and /view?format=pdf are real matches.
function matchesFiletype(url, filetype) {
  const ext = String(filetype || '').replace(/^\./, '').toLowerCase();
  if (!ext) return true;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const path = u.pathname.toLowerCase();
  if (path.endsWith(`.${ext}`)) return true;
  for (const key of ['format', 'type', 'ext', 'filetype']) {
    const value = String(u.searchParams.get(key) || '').toLowerCase();
    if (value === ext) return true;
  }
  const extMatch = path.match(/\.([a-z]{2,5})$/);
  return !extMatch || extMatch[1] === ext;
}

function enforceDork(results, dorkInfo) {
  if (!Array.isArray(results) || !dorkInfo) return results;
  let out = results;

  // Negated site: constraints always win over a positive target.
  const excludedSites = dorkInfo.excluded_site_targets || [];
  if (excludedSites.length) {
    out = out.filter((r) => {
      const host = hostOfResult(r);
      return !host || !excludedSites.some((s) => hostMatchesSite(host, s));
    });
  }

  const sites = dorkInfo.site_targets || [];
  if (sites.length) {
    out = out.filter((r) => {
      const host = hostOfResult(r);
      return Boolean(host) && sites.some((s) => hostMatchesSite(host, s));
    });
  }

  const filetypes = []
    .concat(dorkInfo.operators && dorkInfo.operators.filetype)
    .concat(dorkInfo.operators && dorkInfo.operators.ext)
    .concat(dorkInfo.operators && dorkInfo.operators.mime)
    .filter(Boolean)
    .map((v) => String(v).replace(/^\./, '').toLowerCase());
  if (filetypes.length) {
    out = out.filter((r) => {
      const url = filterUrl(r);
      return Boolean(url) && filetypes.some((ext) => matchesFiletype(url, ext));
    });
  }

  const inurls = (dorkInfo.operators && dorkInfo.operators.inurl) || [];
  if (inurls.length) {
    out = out.filter((r) => {
      const u = filterUrl(r).toLowerCase();
      return inurls.every((tok) => u.includes(String(tok).toLowerCase()));
    });
  }

  return out;
}

function dedupeResults(list, cap) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const key = canonicalUrl(item && item.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (cap && out.length >= cap) break;
  }
  return out;
}

module.exports = {
  parseDork,
  engineSupport,
  adaptQuery,
  stripOperator,
  siteAsTerms,
  stripDeadGoogleOperators,
  canonicalUrl,
  unwrapTrackingUrl,
  matchesFiletype,
  dedupeResults,
  enforceDork,
  hostMatchesSite,
  isHostSiteTarget,
  hostOfResult,
  filterUrl,
  CAPABILITY,
};
