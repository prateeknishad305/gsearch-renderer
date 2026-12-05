'use strict';

// The reputation of an exit is the reputation of the address the traffic
// leaves from, not the name of the pool it came from.
//
// A public list of "residential" proxies is a list of addresses that are
// already known as proxies: the databases that Google uses to score an
// address have seen the same lists. An exit that answers Google once and is
// blocked on the second search is not a slow exit, it is an address with a
// bad history. The commercial residential networks do not have a magic
// address source: they have addresses that nobody else uses, and they know
// which of their addresses are clean because they check them.
//
// So the renderer checks too. Every exit is asked for the address it leaves
// from, that address is looked up in a reputation database, and the exits
// that are not known as proxies or hosting addresses are tried first. The
// lookup is a batch request for many addresses at once and the result is
// cached for hours, so the cost per request is a handful of small requests.

const { getViaProxy } = require('./proxyHttp');

const IP_ASK_URL = 'https://api.ipify.org?format=json';
const FIELDS = 'status,country,countryCode,isp,as,asname,mobile,proxy,hosting,query';
const BATCH_URL = `http://ip-api.com/batch?fields=${FIELDS}`;

const IP_TTL_MS = 30 * 60 * 1000;
const VERDICT_TTL_MS = 6 * 60 * 60 * 1000;
const REFRESH_GAP_MS = 10 * 60 * 1000;

const ipCache = new Map();
const verdictCache = new Map();
const byProxy = new Map();

let lastRefreshAt = 0;
let refreshInFlight = null;

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

function enabled() {
  return String(process.env.EXIT_REPUTATION || '1') !== '0';
}

function strict() {
  return String(process.env.EXIT_REPUTATION_STRICT || '0') === '1';
}

// The classes of address that are allowed in the pool. An empty list lets
// every address through. The list is only honoured while an exit of one of
// the wanted classes is known: a pool of wanted exits that cannot answer is
// worse than a pool of bad exits that can.
function wantedClasses() {
  const raw = String(process.env.EXIT_REPUTATION_CLASS || '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function hostOf(proxy) {
  try {
    return new URL(String(proxy || '')).hostname;
  } catch {
    return '';
  }
}

function isPublicIpv4(value) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(value || ''));
  if (!m) return false;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return false;
  if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return false;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
  if (parts[0] === 192 && parts[1] === 168) return false;
  if (parts[0] === 169 && parts[1] === 254) return false;
  return true;
}

// The address an exit leaves from. The exit is asked first, because a proxy
// address and the address the traffic leaves from are not always the same.
// When the exit cannot be asked, its own address is used as the address of
// the exit: an open proxy runs on the address of the subscriber it belongs
// to, and that is the address the reputation databases know.
async function resolveEgressIp(proxy, timeoutMs) {
  const key = String(proxy || '');
  const hit = ipCache.get(key);
  if (hit && Date.now() - hit.at < IP_TTL_MS) return hit.ip;
  let ip = null;
  let source = 'asked';
  try {
    const res = await getViaProxy(proxy, IP_ASK_URL, { timeoutMs: timeoutMs || 8000 });
    if (res && res.status === 200) {
      const parsed = JSON.parse(res.body || '{}');
      if (parsed && parsed.ip) ip = String(parsed.ip);
    }
  } catch {
    ip = null;
  }
  if (!ip) {
    const host = hostOf(proxy);
    if (isPublicIpv4(host)) {
      ip = host;
      source = 'host';
    }
  }
  if (!ip) return null;
  const entry = { ip, source, at: Date.now() };
  ipCache.set(key, entry);
  return ip;
}

function classify(verdict) {
  if (!verdict || verdict.status !== 'success') return 'unknown';
  if (verdict.mobile) return 'mobile';
  if (verdict.hosting) return 'hosting';
  if (verdict.proxy) return 'shared';
  return 'clean';
}

const SCORE = { clean: 4, mobile: 4, unknown: 3, shared: 2, hosting: 1 };

function scoreOf(kind) {
  return SCORE[kind] || 0;
}

async function lookupVerdicts(ips) {
  const list = (Array.isArray(ips) ? ips : []).filter(Boolean);
  const missing = [];
  const now = Date.now();
  for (const ip of list) {
    const hit = verdictCache.get(ip);
    if (!hit || now - hit.at >= VERDICT_TTL_MS) missing.push(ip);
  }
  if (!missing.length) return;
  const unique = [...new Set(missing)].slice(0, 100);
  try {
    const res = await fetch(BATCH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(unique),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return;
    const rows = await res.json();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || !row.query) continue;
      verdictCache.set(row.query, { at: Date.now(), verdict: row });
    }
  } catch {
    /* the screen stays as it was */
  }
}

function entryFor(proxy) {
  return byProxy.get(String(proxy || '')) || null;
}

function kindOf(proxy) {
  const entry = entryFor(proxy);
  return entry ? entry.kind : 'unknown';
}

function score(proxy) {
  return scoreOf(kindOf(proxy));
}

// Orders the exits by reputation without touching the order the caller
// chose: the reliability of the exit comes first, the reputation of its
// address is the tie breaker between exits that are equally reliable.
function order(pool) {
  const list = (Array.isArray(pool) ? pool : []).filter(Boolean);
  if (!enabled()) return list.slice();
  return list
    .map((proxy, index) => ({ proxy, index, score: score(proxy) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => row.proxy);
}

// Drops the exits that are known hosting addresses, but only while an exit
// with a clean or unknown address is left.
function withoutHosting(pool) {
  const list = (Array.isArray(pool) ? pool : []).filter(Boolean);
  if (!enabled() || !strict()) return list.slice();
  const keep = list.filter((p) => kindOf(p) !== 'hosting');
  return keep.length ? keep : list.slice();
}

// Keeps only the exits whose address is of a wanted class, for as long as
// there is at least one of them.
function onlyClasses(pool, kind = kindOf) {
  const list = (Array.isArray(pool) ? pool : []).filter(Boolean);
  const wanted = wantedClasses();
  if (!enabled() || !wanted.length) return list.slice();
  const keep = list.filter((p) => wanted.includes(kind(p)));
  if (keep.length) return keep;
  const unknown = list.filter((p) => kind(p) === 'unknown');
  return unknown.length ? unknown : list.slice();
}

async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx], idx);
    }
  }
  const n = Math.max(1, Math.min(limit, list.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

// Checks the exits of the pool: it asks each exit for its address and looks
// the addresses up. The check is expensive, so it runs on a timer in the
// background and never inside a request.
async function refresh(pool, options = {}) {
  if (!enabled()) return { checked: 0, clean: 0, shared: 0, hosting: 0, mobile: 0, unknown: 0 };
  if (refreshInFlight) return refreshInFlight;
  const list = (Array.isArray(pool) ? pool : []).filter(Boolean);
  if (!list.length) return { checked: 0, clean: 0, shared: 0, hosting: 0, mobile: 0, unknown: 0 };
  refreshInFlight = (async () => {
    const limit = options.limit || intEnv('EXIT_REPUTATION_LIMIT', 24);
    const timeoutMs = intEnv('EXIT_REPUTATION_TIMEOUT_MS', 8000);
    const targets = list.slice(0, limit);
    const ips = await mapLimit(targets, intEnv('EXIT_REPUTATION_WORKERS', 4), async (proxy) => {
      const ip = await resolveEgressIp(proxy, timeoutMs);
      if (!ip) return null;
      byProxy.set(String(proxy), { ip, at: Date.now(), kind: 'unknown', verdict: null });
      return ip;
    });
    await lookupVerdicts(ips.filter(Boolean));
    for (const [proxy, entry] of byProxy.entries()) {
      const hit = verdictCache.get(entry.ip);
      if (!hit) continue;
      entry.verdict = hit.verdict;
      entry.kind = classify(hit.verdict);
      entry.at = Date.now();
    }
    lastRefreshAt = Date.now();
    return summary();
  })();
  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

// Starts a background check of the pool. It is called from the request path,
// but it returns at once and the check runs on its own.
function schedule(pool) {
  if (!enabled()) return;
  const now = Date.now();
  const gap = intEnv('EXIT_REPUTATION_GAP_MS', REFRESH_GAP_MS);
  if (now - lastRefreshAt < gap) return;
  if (refreshInFlight) return;
  lastRefreshAt = now;
  setImmediate(() => {
    refresh(pool).catch(() => {});
  });
}

function summary() {
  const counts = { clean: 0, mobile: 0, shared: 0, hosting: 0, unknown: 0 };
  const entries = {};
  for (const [proxy, entry] of byProxy.entries()) {
    counts[entry.kind] = (counts[entry.kind] || 0) + 1;
    entries[proxy] = {
      ip: entry.ip,
      kind: entry.kind,
      country: entry.verdict ? entry.verdict.country : '',
      isp: entry.verdict ? entry.verdict.isp : '',
    };
  }
  return { checked: byProxy.size, ...counts, entries };
}

function snapshot() {
  const s = summary();
  return {
    checked: s.checked,
    clean: s.clean,
    mobile: s.mobile,
    shared: s.shared,
    hosting: s.hosting,
    unknown: s.unknown,
    last_refresh_ms: lastRefreshAt,
    entries: s.entries,
  };
}

module.exports = {
  enabled,
  strict,
  wantedClasses,
  refresh,
  schedule,
  order,
  withoutHosting,
  onlyClasses,
  score,
  kindOf,
  classify,
  snapshot,
  resolveEgressIp,
};
