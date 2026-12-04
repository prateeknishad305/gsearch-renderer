'use strict';

// What this environment can actually do.
//
// Every sandbox is different. One has a clean IP that Google answers, the
// next only has a residential proxy pool, the next only has a browser, the
// next can reach bing and nothing else, and the last can reach nothing at
// all. The request path used to assume one fixed shape and paid the full
// timeout for every engine that does not work here.
//
// This module measures the environment once, keeps the measurement for a
// while, and lets the request path use it:
//
//   - engines that answer here are tried first, so the chain walks into the
//     answer instead of into the timeouts;
//   - an engine that answers fast gets a small slice of the request budget,
//     an engine that needs seconds gets a bigger one;
//   - the Google path does not spend a race on a surface that is known to
//     answer with an interstitial here;
//   - when nothing in this environment answers, the request says so at once
//     instead of burning the whole budget.
//
// The measurements are advisory: they order and size the work, they never
// refuse a request on their own.

const { ENDPOINTS, PARSERS } = require('./lite');

const TTL = Math.max(30000, parseInt(process.env.CAPABILITY_TTL_MS, 10) || 5 * 60 * 1000);
const PROBE_TIMEOUT = Math.max(500, parseInt(process.env.CAPABILITY_PROBE_MS, 10) || 2500);
const PROBE_TOTAL = Math.max(1000, parseInt(process.env.CAPABILITY_PROBE_TOTAL_MS, 10) || 6000);
// The engines worth measuring: the ones the fallback chain reaches for.
const PROBE_ENGINES = String(
  process.env.CAPABILITY_ENGINES || 'bing,duckduckgo,mojeek,brave,startpage,ecosia,qwant,yahoo',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

let profile = null;
let refreshing = null;
let chromium = null;

// ---------------------------------------------------------------- probing

async function fetchText(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      redirect: 'follow',
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      },
    });
    if (!res.ok) return { status: res.status, body: '' };
    return { status: res.status, body: await res.text() };
  } catch (err) {
    return { status: 0, body: '', error: err && err.name === 'AbortError' ? 'timeout' : err && err.message };
  } finally {
    clearTimeout(timer);
  }
}

// Measures one plain-HTTP engine.
async function probeEngine(name) {
  const build = ENDPOINTS[name];
  const parse = PARSERS[name];
  if (!build || !parse) return { ok: false, ms: 0, count: 0, reason: 'no lite endpoint' };
  const started = Date.now();
  let url;
  try {
    url = build({ q: 'open source project', num: 10, s: 0, kl: 'us-en', gl: 'us', hl: 'en' });
  } catch (err) {
    return { ok: false, ms: 0, count: 0, reason: 'bad endpoint' };
  }
  const res = await fetchText(url, PROBE_TIMEOUT);
  const ms = Date.now() - started;
  if (!res.body) {
    return { ok: false, ms, count: 0, reason: res.error || `status ${res.status}` };
  }
  let count = 0;
  try {
    const parsed = parse(res.body) || [];
    count = Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    count = 0;
  }
  return { ok: count > 0, ms, count, reason: count > 0 ? null : 'no organic results' };
}

// Measures the plain-HTTP Google path from this machine.
async function probeGoogle() {
  const googleLite = require('./googleLite');
  let url;
  try {
    url = googleLite.buildLiteUrl({ q: 'open source project', hl: 'en', gl: 'us', classic: true }).url;
  } catch {
    return { mode: 'unknown', ms: 0, reason: 'bad url' };
  }
  const started = Date.now();
  const res = await fetchText(url, PROBE_TIMEOUT);
  const ms = Date.now() - started;
  if (!res.body) return { mode: 'unreachable', ms, reason: res.error || `status ${res.status}` };
  if (googleLite.isGoogleBlocked(res.body, url)) return { mode: 'gated', ms, reason: 'interstitial' };
  if (!googleLite.looksLikeSerp(res.body)) return { mode: 'gated', ms, reason: 'no organic results' };
  return { mode: 'serp', ms, count: 0 };
}

// A snapshot of the proxy pool, without probing it.
function poolSnapshot() {
  try {
    const { getShardPool, googleProxyPool, partitionPool } = require('./proxyPool');
    const { getLivePool } = require('./proxyFetch');
    const exitState = require('./exitState');
    const live = getLivePool();
    const pool = (live.length ? live : googleProxyPool(getShardPool())).filter(Boolean);
    const { residential, unknown, datacenter } = partitionPool(pool);
    return {
      total: pool.length,
      residential: residential.length,
      datacenter: datacenter.length,
      unknown: unknown.length,
      usable: pool.filter((p) => exitState.canUse(p)).length,
    };
  } catch {
    return { total: 0, residential: 0, datacenter: 0, unknown: 0, usable: 0 };
  }
}

// Measures everything at once. The probes run in parallel and the whole
// refresh is bounded, so a hanging engine cannot hold it up.
async function refresh() {
  if (refreshing) return refreshing;
  const run = (async () => {
    const started = Date.now();
    const engines = {};
    const results = await Promise.all([
      probeGoogle(),
      ...PROBE_ENGINES.map(async (name) => [name, await probeEngine(name)]),
    ]);
    const google = results[0] || { mode: 'unknown', ms: 0 };
    for (const pair of results.slice(1)) {
      if (pair) engines[pair[0]] = pair[1];
    }
    const next = {
      at: started,
      duration_ms: Date.now() - started,
      google,
      engines,
      pool: poolSnapshot(),
      chromium,
    };
    profile = next;
    return next;
  })();
  refreshing = run;
  try {
    return await run;
  } finally {
    refreshing = null;
  }
}

// Starts a refresh in the background. Never throws, never blocks the caller,
// but it hands back the promise so a caller that wants to log the result can.
function refreshInBackground() {
  return refresh().catch(() => null);
}

// The measured profile, or null when nothing has been measured yet.
function get() {
  return profile;
}

// A profile is fresh when it was measured recently.
function isFresh(maxAgeMs) {
  if (!profile) return false;
  return Date.now() - profile.at <= (maxAgeMs || TTL);
}

// Records whether the browser works in this environment. The warmup already
// knows, and the answer changes what the Google path should try.
function noteChromium(ok) {
  chromium = { ok: !!ok, at: Date.now() };
  if (profile) profile.chromium = chromium;
  return chromium;
}

// ----------------------------------------------------------------- using it

// How the Google path can work here:
//   'direct'  - the plain HTTP surface answers from this machine
//   'exit'    - the plain HTTP surface is blocked here, but an exit may serve it
//   'browser' - the plain HTTP surface is blocked here, but the browser render
//                passes the JavaScript gate, so the render is the way out
//   'no'      - Google cannot be reached from here at all
//
// The measurement probes the plain HTTP surface, so 'gated' only says that
// surface is blocked. It does not say that Google is unreachable: the browser
// render executes the JavaScript the gate asks for, and the render is how
// this codebase reaches Google when the cheap surface is refused.
function googleMode() {
  if (!profile || !profile.google) return 'unknown';
  if (profile.google.mode === 'serp') return 'direct';
  // An exit that is not a datacenter IP may still serve a real SERP over plain
  // HTTP, and that is much cheaper than a render.
  if (profile.pool.residential > 0 || profile.pool.unknown > 0) return 'exit';
  // The plain HTTP surface answered with an interstitial. The browser passes
  // the JavaScript gate, so the render is the way out - not a dead end.
  if (profile.google.mode === 'gated') return 'browser';
  return 'no';
}

// The engines that answered here, fastest first.
function workingEngines() {
  if (!profile) return [];
  return Object.entries(profile.engines)
    .filter(([, v]) => v && v.ok)
    .sort((a, b) => a[1].ms - b[1].ms)
    .map(([name]) => name);
}

// The engines that did not answer here.
function brokenEngines() {
  if (!profile) return [];
  return Object.entries(profile.engines)
    .filter(([, v]) => v && !v.ok)
    .map(([name]) => name);
}

// Orders a list of engines by what this environment can do: the engines that
// answer first, the unknown ones next, the ones that failed last.
function orderEngines(list) {
  const input = (list || []).filter(Boolean);
  if (!profile) return input;
  const working = new Set(workingEngines());
  const broken = new Set(brokenEngines());
  const latency = (e) => {
    const p = profile.engines && profile.engines[e];
    return p && typeof p.ms === 'number' ? p.ms : Number.MAX_SAFE_INTEGER;
  };
  const rank = (e) => {
    if (working.has(e)) return 0;
    if (broken.has(e)) return 2;
    return 1;
  };
  return input
    .map((e, i) => ({ e, i, r: rank(e), ms: latency(e) }))
    // The engines that answer here come first, the fastest of them first.
    .sort((a, b) => (a.r - b.r) || (a.ms - b.ms) || (a.i - b.i))
    .map((x) => x.e);
}

// How long an engine may take here. An engine that answers in 120ms does not
// need eight seconds, and an engine that needs seconds should not be cut
// short after one.
function engineBudgetMs(engine, dflt, minMs) {
  const fallback = Math.max(1000, Number(dflt) || 3000);
  // A browser render needs time to start, a plain-HTTP engine does not.
  const floor = Math.max(1000, Number(minMs) || 2500);
  if (!profile || !profile.engines || !profile.engines[engine]) return fallback;
  const p = profile.engines[engine];
  // An engine that was measured as broken should not hold the budget.
  if (!p.ok) return Math.min(fallback, floor);
  // An engine that answers in 150ms does not need eight seconds. The margin
  // keeps a slow moment from turning into a failed request.
  return Math.max(floor, Math.min(fallback, p.ms * 4 + 2000));
}

// True when the last measurement found that nothing in this environment
// answers. The caller then fails fast with an honest reason instead of
// walking the whole chain.
function nothingWorks() {
  if (!profile || !isFresh(60000)) return false;
  const engines = Object.values(profile.engines || {});
  if (!engines.length) return false;
  if (engines.some((e) => e.ok)) return false;
  const g = profile.google || {};
  // The browser render is a path of its own: it passes the JavaScript gate,
  // so a gated Google is still an answer waiting to be rendered. Failing fast
  // here would throw away the only path that can still work.
  if (g.mode === 'gated' && chromium && chromium.ok) return false;
  return g.mode !== 'serp' && profile.pool.usable === 0;
}

// A short explanation of what this environment can do.
function summary() {
  if (!profile) return { measured: false };
  return {
    measured: true,
    at: profile.at,
    age_ms: Date.now() - profile.at,
    google: profile.google,
    google_mode: googleMode(),
    engines: profile.engines,
    working: workingEngines(),
    broken: brokenEngines(),
    pool: profile.pool,
    chromium: profile.chromium || chromium || null,
    nothing_works: nothingWorks(),
  };
}

// Replaces the measured profile. Used by the tests, and by an operator that
// wants to pin what the renderer believes about this environment.
function setProfile(next) {
  profile = next || null;
  return profile;
}

function reset() {
  profile = null;
  refreshing = null;
  chromium = null;
}

module.exports = {
  refresh,
  refreshInBackground,
  get,
  isFresh,
  noteChromium,
  googleMode,
  workingEngines,
  brokenEngines,
  orderEngines,
  engineBudgetMs,
  nothingWorks,
  summary,
  setProfile,
  reset,
  TTL,
  PROBE_TIMEOUT,
};
