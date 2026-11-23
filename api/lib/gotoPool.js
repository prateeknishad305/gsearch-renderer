'use strict';

// Pool of the destinations of the Google redirect links.
//
// The encrypted "/goto?url=..." links of a modern SERP can only be read one by
// one and Google throttles them, so a page usually answers with the full URL
// for the first hits only. The hits that are still open are handed to a
// background job that keeps asking for them through the same exit while the
// request is already answered.
//
// The destinations are kept per query: the title of a hit does not change
// between the renders of the same query, so the next request for that query
// gets the full URL of the hits that were still open before, and can be topped
// up with the hits the page did not manage to deliver.

const { isGoogleRel } = require('./gotoResolve');
const { isCompleteCite } = require('./googleExtract');

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

const TTL_MS = intEnv('GOTO_POOL_TTL_MS', 30 * 60 * 1000);
const MAX_QUERIES = intEnv('GOTO_POOL_MAX_QUERIES', 200);
const MAX_PER_QUERY = intEnv('GOTO_POOL_MAX_PER_QUERY', 40);
const MAX_JOBS = intEnv('GOTO_POOL_MAX_JOBS', 20);
const JOB_BUDGET_MS = intEnv('GOTO_BG_BUDGET_MS', 120000);

const queries = new Map();
const queue = [];
let running = false;
const counters = { hits: 0, misses: 0, jobs: 0, resolved: 0 };

function queryKey({ query, hl, gl } = {}) {
  const q = String(query || '').trim().toLowerCase();
  return `${q}|${String(hl || 'en')}|${String(gl || 'us')}`;
}

const STOP_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'how', 'why', 'what', 'when',
  'are', 'was', 'were', 'you', 'your', 'its', 'has', 'have', 'not', 'but', 'all',
  'can', 'will', 'does', 'into', 'out', 'about', 'more', 'most', 'some', 'any',
  'here', 'they', 'them', 'their', 'there', 'then', 'than', 'also', 'just', 'like',
  'part', 'using', 'use', 'used', 'make', 'made', 'get', 'got', 'new', 'one',
]);

// The identity of a hit between the renders of the same query.
//
// The title of a hit does not change, but the engines cut it differently (the
// lite path shortens it), so the key is built from the first words of the
// title and not from the whole string.
function titleKey(result) {
  const title = String((result && result.title) || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (title) {
    const tokens = title
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((t) => t.length > 2 && !STOP_TOKENS.has(t));
    if (tokens.length) return `t:${tokens.slice(0, 5).join(' ')}`;
    return `t:${title.slice(0, 60)}`;
  }
  const cite = String((result && (result.fallbackUrl || result.url)) || '');
  try {
    const u = new URL(cite);
    return `h:${u.hostname.toLowerCase()}${u.pathname}`.toLowerCase();
  } catch {
    return '';
  }
}

function bucket(key) {
  let entry = queries.get(key);
  if (!entry) {
    entry = { items: new Map(), at: Date.now() };
    queries.set(key, entry);
    while (queries.size > MAX_QUERIES) {
      const oldest = queries.keys().next();
      if (oldest.done) break;
      queries.delete(oldest.value);
    }
  }
  entry.at = Date.now();
  return entry;
}

function prune() {
  const now = Date.now();
  for (const [key, entry] of queries) {
    if (now - entry.at > TTL_MS) queries.delete(key);
  }
}

// Stores the destinations that are already known.
//
// Only the exact destinations belong in the pool: a display URL that was read
// from the cite of the result is cut short (the host alone, a part of the
// path), and a pool entry would pass that cut short URL on to the next
// request. A destination is exact when the redirect was read or when the
// clear-text payload carried it.
function record(key, results) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length || !key) return 0;
  let stored = 0;
  const entry = bucket(key);
  for (const r of list) {
    if (!r) continue;
    const url = String(r.url || '');
    if (!/^https?:\/\//i.test(url)) continue;
    if (!r.resolved && !r.plainUrl) continue;
    const tk = titleKey(r);
    if (!tk) continue;
    const existing = entry.items.get(tk);
    if (existing && existing.url === url) continue;
    entry.items.set(tk, { url, title: String(r.title || ''), at: Date.now() });
    stored += 1;
    if (String(process.env.GOTO_DEBUG || '0') === '1') {
      console.error(`[pool] + ${String(r.title || '').slice(0, 40)} -> ${url}`);
    }
  }
  while (entry.items.size > MAX_PER_QUERY) {
    const oldest = entry.items.keys().next();
    if (oldest.done) break;
    entry.items.delete(oldest.value);
  }
  return stored;
}

// The destination of a hit, if the pool knows one.
function lookup(key, result) {
  const entry = queries.get(key);
  if (!entry) return '';
  const tk = titleKey(result);
  if (!tk) return '';
  const hit = entry.items.get(tk);
  if (!hit) return '';
  if (Date.now() - hit.at > TTL_MS) {
    entry.items.delete(tk);
    return '';
  }
  counters.hits += 1;
  return hit.url;
}

// Fills the hits whose URL is still lossy with the destination of the pool.
function fill(key, results) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length || !key) return list;
  return list.map((r) => {
    if (!r) return r;
    const current = String(r.url || '');
    const lossy = !/^https?:\/\//i.test(current) || (current === r.fallbackUrl && !isCompleteCite(r));
    if (!lossy) return r;
    const known = lookup(key, r);
    if (!known || known === current) return r;
    counters.resolved += 1;
    return { ...r, url: known, pooled: true };
  });
}

// The hits of the pool that the page did not deliver.
function extra(key, results, limit) {
  const entry = queries.get(key);
  if (!entry) return [];
  const list = Array.isArray(results) ? results : [];
  const seen = new Set(list.map((r) => String((r && r.url) || '').replace(/[#?].*$/, '')));
  const out = [];
  for (const hit of entry.items.values()) {
    if (out.length >= limit) break;
    if (Date.now() - hit.at > TTL_MS) continue;
    const bare = hit.url.replace(/[#?].*$/, '');
    if (seen.has(bare)) continue;
    seen.add(bare);
    out.push({ title: hit.title, url: hit.url, snippet: '', pooled: true });
  }
  return out;
}

// The hits that still carry a redirect link.
function pending(results) {
  const list = Array.isArray(results) ? results : [];
  return list
    .filter((r) => r && (isGoogleRel(r.url) || r.gotoHref))
    .map((r) => ({
      title: String(r.title || ''),
      href: String(r.gotoHref || r.url || ''),
      fallbackUrl: r.fallbackUrl || '',
    }));
}

async function runJob(job) {
  const { resolveFanout } = require('./gotoFanout');
  const lock = require('./googleLock');
  const held = await lock.tryAcquire(job.proxy, 3000, 'goto');
  if (!held) return;
  try {
    const items = job.items.map((i) => ({ title: i.title, url: i.href, fallbackUrl: i.fallbackUrl }));
    const budgetMs = job.budgetMs || JOB_BUDGET_MS;
    const deadlineAt = Date.now() + budgetMs;
    // The links are spread over the whole pool: the redirect endpoint answers
    // the first request of an exit right away and punishes a burst, so one
    // link per exit and per wave is what fills the pool fastest.
    const out = await resolveFanout(items, {
      limit: items.length,
      primaryProxy: job.proxy,
      budgetMs,
      deadlineAt,
      // Nobody waits for the background job: a challenge may take longer here
      // than in the request, the destination is worth it.
      retryWaitMs: budgetMs,
      timeoutMs: intEnv('GOTO_BG_TIMEOUT_MS', 8000),
      // The background worker asks for minutes, the request asks for seconds,
      // and they share the same pool of exits. One exit per link keeps the
      // fresh exits for the request, which is the one that waits for them.
      redundancy: intEnv('GOTO_BG_REDUNDANCY', 1),
    });
    const known = out.filter((r) => r && /^https?:\/\//i.test(String(r.url || '')) && r.url !== r.fallbackUrl);
    if (known.length) record(job.key, known);
    counters.jobs += 1;
    counters.resolved += known.length;
  } finally {
    held.release();
  }
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      if (!job) break;
      try {
        await runJob(job);
      } catch {
        /* the exit is gone: the next request will ask again */
      }
    }
  } finally {
    running = false;
  }
}

// Hands the open links to the background worker. The request is not waiting
// for it: the destinations land in the pool and the next request for the same
// query picks them up.
function schedule({ key, items, proxy, budgetMs } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length || !key || !proxy) return 0;
  if (String(process.env.GOTO_POOL || '1') === '0') return 0;
  if (queue.length >= MAX_JOBS) return 0;
  queue.push({ key, proxy, items: list.slice(), budgetMs: budgetMs || JOB_BUDGET_MS, at: Date.now() });
  drain().catch(() => {});
  return list.length;
}

function stats() {
  prune();
  let items = 0;
  for (const entry of queries.values()) items += entry.items.size;
  return {
    queries: queries.size,
    items,
    queued: queue.length,
    running,
    ttl_ms: TTL_MS,
    counters: { ...counters },
  };
}

function reset() {
  queries.clear();
  queue.length = 0;
}

module.exports = {
  queryKey,
  record,
  lookup,
  fill,
  extra,
  pending,
  schedule,
  stats,
  reset,
};
