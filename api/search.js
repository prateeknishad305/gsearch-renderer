'use strict';

const { ENGINES, names } = require('./lib/engines');
const { fastLiteSearch, ENDPOINTS } = require('./lib/lite');
const { runQuery } = require('./lib/runner');
const {
  getShardPool,
  getUserProxies,
  poolInfo,
  intEnv,
  altProxy,
  chromiumProxyOk,
  toChromiumProxy,
  takeGoogleProxy,
  peekStickyGoogleProxy,
  setStickyGoogleProxy,
  dropStickyGoogleProxy,
  proxyIdentity,
  googleProxyPool,
  otherProxyPool,
  classifyProxy,
  partitionPool,
  uniqueHosts,
} = require('./lib/proxyPool');
const { getCache } = require('./lib/cache');
const { sweepIdle } = require('./lib/browserPool');
const { send, cors, authOk, unauthorized, maskProxy } = require('./lib/http');
const { parseShodanOptions, applyShodanOptions, active: shodanOptionsActive } = require('./lib/shodanQuery');
const { parseResultFilters, applyDomainFilters } = require('./lib/resultFilter');
const { parseDork, engineSupport, adaptQuery, dedupeResults, enforceDork, isHostSiteTarget } = require('./lib/dork');
const circuit = require('./lib/circuit');
const stats = require('./lib/stats');
const g = require('./lib/google');
const gotoPool = require('./lib/gotoPool');
const googleIp = require('./lib/googleIp');
const proxyRace = require('./lib/proxyRace');
const googleCse = require('./lib/googleCse');
const exitState = require('./lib/exitState');
const exitReputation = require('./lib/exitReputation');

const MAX_NUM = 100;
const MAX_PAGES = 10;
const MAX_QUERY_LEN = 512;
const GOOGLE_PAGE_SIZE = 10;
const FIXED_PAGE_SIZE = { google: 10, google_lite: 10, chrome: 10, yahoo: 10 };

// Google removed &num=100 (10 organic hits/page). Yahoo also ignores n>10 and
// serves ~7-10. Paginate those with start=0,10,20,... Other engines keep a
// higher per-page num.
function pageStep(engine, num) {
  if (FIXED_PAGE_SIZE[engine]) return FIXED_PAGE_SIZE[engine];
  return Math.max(1, num);
}

function perPageNum(engine, num) {
  if (FIXED_PAGE_SIZE[engine]) return FIXED_PAGE_SIZE[engine];
  return Math.min(MAX_NUM, Math.max(1, num));
}

function autoPageCount(engine, num) {
  if (!FIXED_PAGE_SIZE[engine]) return 1;
  const step = FIXED_PAGE_SIZE[engine];
  return Math.min(MAX_PAGES, Math.max(1, Math.ceil(Math.max(1, num) / step)));
}

// Engines that have a plain-HTTP fast path. Turn the whole feature off with
// env LITE_FAST=0, or skip per-engine with LITE_FAST_<ENGINE>=0.
const LITE_ENGINES = new Set(Object.keys(ENDPOINTS));
// Archive.org HTML SERP times out; Wikipedia OpenSearch is official JSON.
const SKIP_RENDER = new Set(['archive', 'wikipedia']);
function liteEnabled(engine) {
  return (
    LITE_ENGINES.has(engine) &&
    String(process.env.LITE_FAST || '1') !== '0' &&
    String(process.env[`LITE_FAST_${engine.toUpperCase()}`] || '1') !== '0'
  );
}
function skipRender(engine) {
  return (
    SKIP_RENDER.has(engine) &&
    String(process.env[`SKIP_RENDER_${engine.toUpperCase()}`] || '1') !== '0'
  );
}

// Builds the ordered list of proxies to try for one page: random pool members
// (bounded by PROXY_ATTEMPTS) followed by a direct attempt unless disabled.
function isNetFail(err) {
  const m = String((err && err.message) || err || '');
  return /ERR_EMPTY_RESPONSE|ERR_CONNECTION|ERR_TUNNEL|ERR_SOCKS|ERR_TIMED_OUT|ERR_PROXY|ERR_HTTP2|net::ERR_|Navigation timeout|Timeout|ECONNRESET|ENOTFOUND/i.test(m);
}

function isHardBlock(err) {
  const code = err && err.code;
  return code === 'BLOCKED' || code === 'SORRY';
}

// Ordered engines to try after the requested engine(s) fail, so a caller always
// gets usable results instead of a dead-end "unavailable" body. Override the
// order with env AUTO_FALLBACK_ENGINES, or turn the whole feature off with
// AUTO_FALLBACK=0.
const AUTO_FALLBACK_CHAIN = String(
  process.env.AUTO_FALLBACK_ENGINES || 'duckduckgo,bing'
)
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((e) => ENGINES[e]);

function autoFallbackEnabled() {
  return String(process.env.AUTO_FALLBACK || '1') !== '0';
}

// Per-request override: ?fallback=0 (or ?auto_fallback=0) disables the chain
// for this call only, leaving the process-wide default untouched.
function noFallbackRequested(query) {
  if (!query) return false;
  return (
    query.fallback === '0' ||
    query.fallback === 'false' ||
    query.auto_fallback === '0' ||
    query.auto_fallback === 'false'
  );
}

// GOOGLE_STANDALONE=1 makes Google engines (google, google_lite, chrome) only
// try themselves, without falling back to DuckDuckGo/Bing.
function googleStandalone() {
  return String(process.env.GOOGLE_STANDALONE || '0') !== '0';
}

function resolveTryList(engineList, query) {
  const noFallback = noFallbackRequested(query);
  if (noFallback) return { noFallback, tryList: engineList.slice() };
  if (googleStandalone() && engineList.length === 1 && isGoogleEngine(engineList[0])) {
    return { noFallback: true, tryList: engineList.slice() };
  }
  return { noFallback, tryList: withFallbacks(engineList) };
}

// Appends the fallback chain to an engine list, preserving order and dropping
// duplicates. With AUTO_FALLBACK=0 the list is returned untouched.
function fallbackDelayMs() {
  const v = parseInt(process.env.GOOGLE_FALLBACK_DELAY_MS, 10);
  if (Number.isFinite(v) && v >= 0) return v;
  return 1500;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Caps a transport that has no internal deadline of its own. Without this a
// slow Google attempt can consume the whole request budget and starve the
// fallback engines, so a dork that Google soft-blocks never reaches Bing/DDG.
function withDeadline(promise, ms, code) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(code || 'deadline exceeded');
      e.code = code || 'TIMEOUT';
      reject(e);
    }, Math.max(1, ms));
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function withGoogleLiteFallback(list) {
  // google_lite already renders with Chromium internally when the HTTP exits
  // fail, so a separate chrome attempt only duplicates the slowest path and
  // burns the request budget before the external engines get a turn.
  return list.slice();
}

// True when the lite transport would have to render in a browser anyway. In
// that case the lite pass and the full Google render do the same work twice,
// so the full render is used directly.
function liteNeedsBrowser() {
  try {
    const gl = require('./lib/googleLite');
    const { getLivePool } = require('./lib/proxyFetch');
    return !gl.httpIsUseful(getLivePool());
  } catch {
    return false;
  }
}

function withFallbacks(list) {
  const out = withGoogleLiteFallback(list);
  if (!autoFallbackEnabled()) return out;
  if (googleStandalone() && list.length === 1 && isGoogleEngine(list[0])) return out;
  const seen = new Set(out);
  for (const e of AUTO_FALLBACK_CHAIN) {
    if (!seen.has(e)) {
      seen.add(e);
      out.push(e);
    }
  }
  return out;
}

// Codes that mean "this engine could not be fetched from here" rather than a
// programming error. They are never surfaced verbatim to API callers.
  const UNAVAILABLE_CODES = new Set(['BLOCKED', 'SORRY', 'CIRCUIT_OPEN', 'NO_ATTEMPT', 'QUEUE_TIMEOUT', 'TIMEOUT']);

function publicCode(code) {
  if (UNAVAILABLE_CODES.has(code)) return 'ENGINE_UNAVAILABLE';
  return code || 'ERROR';
}

function publicMessage(engine, err) {
  const code = err && err.code;
  if (UNAVAILABLE_CODES.has(code) || code === 'LITE_EMPTY') {
    return `Engine "${engine}" could not be reached from this network. No results were returned.`;
  }
  return (err && err.message) || 'Search failed';
}

function retryAttempts(dflt) {
  const raw = process.env.MAX_RETRIES;
  if (raw != null && raw !== '') {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0) return Math.max(1, n + 1);
  }
  return dflt;
}

function requestTimeoutMs() {
  const v = parseInt(process.env.REQUEST_TIMEOUT, 10);
  if (Number.isFinite(v) && v > 0) return v;
  return intEnv('PROXY_WINDOW_MS', 18000);
}

// The Google render path needs a browser launch, the SERP itself and the
// redirect resolution of the encrypted links, which does not fit in the short
// window the plain HTTP engines use.
function searchBudgetMs(engine) {
  const explicit = parseInt(process.env.SEARCH_BUDGET_MS, 10);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const requested = parseInt(process.env.REQUEST_TIMEOUT, 10);
  if (Number.isFinite(requested) && requested > 0) return requested;
  if (isGoogleEngine(engine)) return intEnv('GOOGLE_SEARCH_BUDGET_MS', 75000);
  return requestTimeoutMs();
}

// The key under which the exit of a request is remembered. A session id from
// the client wins over the query, so a client that walks through pages or
// dorks keeps one address for the whole walk.
function stickyKeyFor(engine, query, hl, gl, session) {
  if (!isGoogleEngine(engine)) return '';
  const id = String(session || '').trim();
  if (id) return `s:${id}`;
  return `g:${query}|${hl}|${gl}`;
}

// The pool the operator configured, kept even when every entry was put aside
// by the filters above.  A pool of consented exits is the only traffic the
// caller wants to see, so the request goes through one of those exits
// instead of leaving the machine on its own address.
function keptPoolProxies() {
  try {
    const raw = uniqueHosts(getShardPool().map(toChromiumProxy).filter((p) => p && chromiumProxyOk(p)));
    return raw.slice(0, 2);
  } catch {
    return [];
  }
}

// The exits of a request come in two kinds: the ones that are ready to answer
// and the ones that are cooling down after a failure. The ready ones are
// asked first and a cooling one is asked only when no other exit is left, so
// a cooldown never turns a request into a failure with no answer at all.
function splitCooling(candidates) {
  const ready = [];
  const cooling = [];
  for (const c of candidates || []) {
    if (c && googleIp.shouldSkip(c)) cooling.push(c);
    else ready.push(c);
  }
  return { ready, cooling };
}

function buildGoogleTries(explicitProxy, stickyKey, scoped) {
  if (explicitProxy) return [g.preferHttp(explicitProxy)];
  if (process.env.PROXY_SERVER === undefined) {
    try {
      const { getLivePool, refreshLivePool } = require('./lib/proxyFetch');
      if (!getLivePool().length) refreshLivePool().catch(() => {});
    } catch {
      /* ignore */
    }
  }
  const lines = uniqueHosts(googleProxyPool(getShardPool()).map((p) => g.preferHttp(p)));
  // An exit that is cooling down is not asked first, but it is not thrown
  // away either: when every exit of the pool is cooling, one of them is
  // still the answer the caller asked for.
  const coolingLines = lines.filter((p) => googleIp.shouldSkip(p));
  let pool = googleIp.pickOpen(lines);
  pool = exitState.sortByReliability(pool.filter((p) => exitState.canUse(p, 'browser')), 'browser');
  // The reputation of the address behind an exit decides which of two equally
  // reliable exits is asked first: an address that no database knows as a
  // proxy or a hosting address survives the second search, an address that
  // every database knows is a proxy does not.
  pool = exitReputation.withoutHosting(pool);
  pool = exitReputation.order(pool);
  exitReputation.schedule(pool);
  // An exit that answered a site dork with hits of that site is asked first
  // too: the other exits answer with a broad SERP, and the render of a broad
  // SERP is a render that is thrown away. The exits that rendered Google a
  // moment ago come next: Google blocks a fresh datacenter address faster
  // than it blocks an address that is already serving results.
  const scopedPool = [];
  const goodPool = [];
  const restPool = [];
  for (const p of pool) {
    if (scoped && googleIp.isScoped(p)) scopedPool.push(p);
    else if (googleIp.isGood(p)) goodPool.push(p);
    else restPool.push(p);
  }
  const ordered = scopedPool.concat(goodPool, restPool);
  const cooling = coolingLines.filter((p) => exitState.canUse(p, 'browser'));
  const tries = [];
  const seen = new Set();
  const sticky = peekStickyGoogleProxy(stickyKey);
  if (sticky && !googleIp.isOpen(sticky)) {
    const one = g.preferHttp(sticky);
    const kinds = partitionPool(pool);
    const dcSticky = classifyProxy(one) === 'datacenter' && kinds.residential.length > 0;
    if (!dcSticky) {
      tries.push(one);
      seen.add(proxyIdentity(one));
    }
  }
  const max = Math.min(ordered.length + cooling.length, retryAttempts(intEnv('GOOGLE_PROXY_ATTEMPTS', intEnv('PROXY_ATTEMPTS', 8))));
  while (tries.length < max) {
    let next = takeGoogleProxy(ordered, seen, goodPool);
    if (!next || seen.has(proxyIdentity(next))) {
      const cool = takeGoogleProxy(cooling, seen, []);
      if (!cool || seen.has(proxyIdentity(cool))) break;
      next = cool;
    }
    const id = proxyIdentity(next);
    seen.add(id);
    tries.push(next);
  }
  const usable = tries.map(toChromiumProxy).filter((p) => p == null || chromiumProxyOk(p));
  const user = getUserProxies().length > 0;
  const hasResi = usable.some((p) => classifyProxy(p) === 'residential') || partitionPool(pool).residential.length > 0;
  const fallbackDirect = String(process.env.PROXY_FALLBACK_DIRECT || '1') !== '0' && !user && !hasResi;
  if (fallbackDirect && !usable.includes(null)) usable.push(null);
  if (!usable.length) {
    const kept = keptPoolProxies();
    if (kept.length) return kept;
  }
  return usable.length ? usable : [null];
}

function buildTries(explicitProxy, proxyless, engine, stickyKey, scoped) {
  const google = isGoogleEngine(engine);
  if (proxyless) return [null];
  if (google) return buildGoogleTries(explicitProxy, stickyKey, scoped);
  if (explicitProxy) return [explicitProxy];
  try {
    const { getLivePool, refreshLivePool } = require('./lib/proxyFetch');
    if (!getLivePool().length) refreshLivePool().catch(() => {});
  } catch {
    /* ignore */
  }
  const pool = uniqueHosts(otherProxyPool(getShardPool()).sort(() => Math.random() - 0.5));
  const user = getUserProxies().length > 0;
  const picks = Math.min(pool.length, retryAttempts(intEnv('PROXY_ATTEMPTS', user ? 8 : 4)));
  const tries = [];
  for (const p of pool.slice(0, picks)) {
    tries.push(p);
    const alt = altProxy(p);
    if (alt && !tries.includes(alt)) tries.push(alt);
  }
  const usable = tries.map(toChromiumProxy).filter((p) => p == null || chromiumProxyOk(p));
  const fallbackDirect = String(process.env.PROXY_FALLBACK_DIRECT || '1') !== '0';
  if (!fallbackDirect && !usable.length) {
    const kept = keptPoolProxies();
    if (kept.length) return kept;
  }
  if (fallbackDirect || usable.length === 0) usable.push(null);
  return usable;
}

// Runs one engine, optionally across multiple result pages, merging unique URLs.
// autoPages=true keeps fetching until `num` unique URLs (or MAX_PAGES).
async function searchEngine({ engine, query, num, pages = 1, start = 0, hl = 'en', gl = 'us', proxy, debug, autoPages = false, proxyless = false, liteOnly = false, renderOnly = false, browser, browserReq, deadlineAt, tbs, before, after, session }) {
  const pageCount = Math.min(Math.max(1, pages), MAX_PAGES);
  const step = pageStep(engine, num);
  const perPage = perPageNum(engine, num);
  const cap = Math.min(MAX_NUM, autoPages ? Math.max(num, 1) : num * pageCount);

  if (engine === 'google_lite' || engine === 'mojeek') liteOnly = true;
  if (engine === 'chrome') renderOnly = true;

  // Google renders through the same browser the lite path uses. Datacenter
  // exits get the interstitial from Chromium far more often, so the default is
  // picked from what is installed (Camoufox) unless the caller asked for a
  // specific flavour.
  const renderBrowser = isGoogleEngine(engine)
    ? require('./lib/googleLite').pickRenderBrowser(browserReq)
    : browser;

  // Started before the SERP request so the two run in parallel.
  const enrich = googleEnrich(engine, query, hl, gl);

  const deadline = Math.min(
    Date.now() + searchBudgetMs(engine),
    deadlineAt || Date.now() + searchBudgetMs(engine)
  );
  const dorkQuery = parseDork(query).has_operators;
  // Proxyless is opt-in per request and can be forced for Google with
  // GOOGLE_PROXYLESS=1. It renders on the host IP instead of the exit pool.
  const effectiveProxyless =
    proxyless || (isGoogleEngine(engine) && String(process.env.GOOGLE_PROXYLESS || '0') !== '0');

  // Official Google Custom Search JSON API: datacenter-friendly, no proxies.
  // Used as the primary Google path when GOOGLE_CSE_KEY + GOOGLE_CSE_CX are set.
  if (isGoogleEngine(engine) && !debug && googleCse.configured()) {
    try {
      const cse = await googleCse.cseSearch({ query, num: cap, hl, gl, start });
      if (cse.results && cse.results.length) {
        circuit.record(engine, 'OK');
        const enrichExtras = await attachEnrich(enrich);
        return {
          results: cse.results.slice(0, cap),
          duration_ms: cse.duration_ms,
          attempts: 1,
          proxy: null,
          source: 'google_cse',
          pages_fetched: Math.ceil(cse.results.length / GOOGLE_PAGE_SIZE) || 1,
          pages_requested: pageCount,
          extras: Object.keys(enrichExtras).length ? enrichExtras : null,
        };
      }
    } catch {
      // Quota exhausted / misconfigured -> fall through to free proxy + render.
    }
  }

  const tryLite =
    !renderOnly &&
    !(!liteOnly && isGoogleEngine(engine) && liteNeedsBrowser()) &&
    (liteOnly || (!debug && liteEnabled(engine)));
  let liteAttempted = false;
  if (tryLite && Date.now() + 2500 < deadline) {
    liteAttempted = true;
    try {
      const litePromise = fastLiteSearch({ engine, query, num: cap, hl, gl, start, tbs, before, after, proxyless: effectiveProxyless, browser: renderBrowser, deadlineAt: deadline });
      // Operator queries are soft-blocked by Google far more often, so they
      // get a shorter slice of the budget and hand the rest to DDG/Bing.
      // The lite path is only the fast fallback for the full Google engine, so
      // it never gets more than a part of the window: the browser render needs
      // the rest to launch and to resolve the encrypted links.
      const remaining = deadline - Date.now();
      const liteBudget = liteOnly
        ? remaining
        : Math.max(2500, Math.min(dorkQuery ? 9000 : 6000, Math.floor(remaining * 0.4)));
      const lite = await withDeadline(litePromise, liteBudget, 'TIMEOUT');
      if (lite.results && lite.results.length) {
        circuit.record(engine, 'OK');
        const enrichExtras = await attachEnrich(enrich);
        return {
          results: lite.results.slice(0, cap),
          duration_ms: lite.duration_ms,
          attempts: 1,
          proxy: null,
          source: 'lite',
          transport: lite.transport || null,
          pages_fetched: 1,
          pages_requested: pageCount,
          extras: Object.keys(lite.extras || {}).length || Object.keys(enrichExtras).length
            ? { ...(lite.extras || {}), ...enrichExtras }
            : null,
        };
      }
    } catch (err) {
      if (liteOnly || skipRender(engine) || (engine !== 'google' && isHardBlock(err))) {
        if (err && err.code) throw err;
        const e = new Error(`Engine "${engine}" lite path empty`);
        e.code = 'LITE_EMPTY';
        throw e;
      }
    }
  }
   if (liteOnly || skipRender(engine)) {
     const e = new Error(`Engine "${engine}" has no lite results`);
     e.code = 'LITE_EMPTY';
     throw e;
   }
   if (liteAttempted && engine === 'google') {
     const pause = fallbackDelayMs();
     if (pause && Date.now() + pause + 1500 < deadline) await sleep(pause);
   }

  if (!isGoogleEngine(engine) && circuit.isOpen(engine)) {
    const e = new Error(`Engine "${engine}" circuit open after repeated failures`);
    e.code = 'CIRCUIT_OPEN';
    throw e;
  }

  const merged = [];
  const seen = new Set();
  let attempts = 0;
  let pagesFetched = 0;
  let proxyUsed = null;
  let duration = 0;
  let extras = null;
  let lastErr = new Error('no search attempt could be made');
  let filteredOut = false;
  // A client that sends a session id gets the same exit for every query of
  // that session, the way a residential network keeps one address for one
  // session. Google reads a sequence of searches from one address as one
  // user; a session that changes its address every query reads as a crowd.
  const stickyKey = stickyKeyFor(engine, query, hl, gl, session);
  // Google drops the "site:" operator on automated traffic and answers with a
  // broad SERP. The render that comes back from such an exit is useless for a
  // site dork, so the race skips it and takes the answer of another exit
  // instead of spending a whole retry round on it.
  const dorkInfo = parseDork(query);
  const dorkScoped = isGoogleEngine(engine) && dorkInfo.site_targets.length > 0;
  // The batches that answered with a broad SERP are counted for the whole
  // request, not for every page: the pages run in parallel and share the
  // browser slots, so a second broad batch on every page would multiply the
  // renders of the request.
  let filteredBatches = 0;

  async function fetchPage(offset) {
    let pageResults = null;
    let used = null;
    let dur = 0;
    let localAttempts = 0;
    let err = lastErr;
    let pageExtras = null;
    let filteredResults = null;
    const candidates = buildTries(proxy, effectiveProxyless, engine, stickyKey, dorkScoped);
    if (!candidates.length) {
      const e = new Error('no usable proxy or direct exit');
      e.code = 'NO_ATTEMPT';
      return { pageResults: null, used: null, dur: 0, localAttempts: 0, err: e };
    }
    let skipProxies = false;
    // The pages of a request run in parallel, so every page needs fewer exits
    // of its own: the width of the race and the number of pages share the
    // browser slots.
    const width = Math.max(1, proxyRace.raceWidth() - (parallel ? pageCount - 1 : 0));
    // The exits that are ready to answer are asked first. The exits that are
    // cooling down are asked after them, and only when the ready ones did not
    // answer: a cooldown is a preference, not a veto.
    const { ready, cooling } = splitCooling(candidates);

    async function attempt(candidate, signal, allowCooling) {
      if (signal && signal.aborted) {
        const e = new Error('race lost');
        e.code = 'SKIP';
        throw e;
      }
      if (Date.now() > deadline) {
        const e = new Error('deadline');
        e.code = 'TIMEOUT';
        throw e;
      }
      if (skipProxies && candidate) {
        const e = new Error('skip proxy');
        e.code = 'SKIP';
        throw e;
      }
      if (candidate && googleIp.shouldSkip(candidate) && !allowCooling) {
        const e = new Error('exit cooling down');
        e.code = 'CIRCUIT_OPEN';
        throw e;
      }
      if (candidate && !chromiumProxyOk(candidate)) {
        const e = new Error('skip socks5 auth');
        e.code = 'SKIP';
        throw e;
      }
      if (isGoogleEngine(engine) && candidate) {
        // The probe is only a reachability check. An exit that rendered Google
        // a moment ago is known to work, so the extra request is skipped. An
        // exit that the feed verified against Google is known to work as well,
        // and it is often a slow residential line that the short probe
        // budget would throw away.
        const known = googleIp.isGood(candidate);
        const ok = known ? true : await g.probeLive(candidate);
        if (!ok) {
          googleIp.record(candidate, 'ERROR');
          const e = new Error('probe failed');
          e.code = 'ERROR';
          throw e;
        }
      }
      localAttempts += 1;
      const attemptStart = Date.now();
      try {
        const r = await runQuery({ engine, query, num: perPage, start: offset, hl, gl, proxy: candidate, debug, browser: renderBrowser, tbs, before, after, deadlineAt: deadline, signal, allowCooling });
        if (String(process.env.GOOGLE_TIMING || '0') === '1' && Date.now() - attemptStart >= 1000) {
          console.error(`[attempt] engine=${engine} took ${Date.now() - attemptStart}ms (render ${r.duration_ms}ms)`);
        }
        if (dorkScoped) {
          const kept = enforceDork(r.results || [], dorkInfo);
          googleIp.recordScoped(candidate, kept.length > 0);
          if (!kept.length && (r.results || []).length) {
            const e = new Error('site filter removed every hit of this exit');
            e.code = 'DORK_FILTERED';
            e.duration_ms = r.duration_ms;
            e.rawResults = r.results;
            throw e;
          }
        }
        if (candidate) googleIp.record(candidate, 'OK');
        return { pageResults: r.results, used: candidate, dur: r.duration_ms, extras: r.extras || null };
      } catch (caught) {
        if (candidate && !isGoogleEngine(engine)) googleIp.record(candidate, (caught && caught.code) || 'ERROR');
        if (caught && typeof caught === 'object' && caught.candidate === undefined) caught.candidate = candidate;
        throw caught;
      }
    }

    const rounds = [];
    for (const group of proxyRace.batches(ready, width)) rounds.push({ batch: group, allowCooling: false });
    for (const group of proxyRace.batches(cooling, width)) rounds.push({ batch: group, allowCooling: true });

    for (const round of rounds) {
      if (Date.now() > deadline) break;
      const batch = skipProxies ? round.batch.filter((c) => !c) : round.batch;
      if (!batch.length) continue;
      try {
        const win = await proxyRace.firstOk(batch.map((c) => (signal) => attempt(c, signal, round.allowCooling)));
        pageResults = win.pageResults;
        used = win.used;
        dur = win.dur;
        if (win.extras) pageExtras = win.extras;
        if (isGoogleEngine(engine) && used) setStickyGoogleProxy(stickyKey, used);
        break;
      } catch (caught) {
        err = caught;
        if (caught && caught.code === 'UNKNOWN_ENGINE') throw caught;
        if (caught && caught.code === 'DORK_FILTERED') {
          // The exit answered, but every hit was on another host. One more
          // batch of exits is asked; when that one is broad as well, the broad
          // answer is kept and reported as "filtered" instead of burning the
          // whole pool of exits.
          filteredOut = true;
          filteredBatches += 1;
          if (caught.duration_ms) dur = caught.duration_ms;
          if (caught.rawResults && caught.rawResults.length) filteredResults = caught.rawResults;
          if (filteredBatches >= 2) break;
        }
        if (String(process.env.GOOGLE_TIMING || '0') === '1') {
          const why = String((caught && caught.message) || caught).replace(/\s+/g, ' ').slice(0, 140);
          console.error(`[attempt] engine=${engine} code=${(caught && caught.code) || 'ERROR'} msg=${why}`);
        }
        if (isGoogleEngine(engine)) dropStickyGoogleProxy(stickyKey);
        // A block that came from an exit belongs to that exit: the next exits
        // have their own reputation with Google, so the pool is not thrown
        // away. A block without an exit is a block of the address this
        // machine has, and no other exit will do better.
        if (isHardBlock(caught) && !caught.candidate) {
          if (isGoogleEngine(engine)) skipProxies = true;
        }
      }
    }
    if (!pageResults && filteredResults) {
      // The exits answered, none of them with hits of the requested site. The
      // hits are returned as they are, the caller filters them and reports the
      // honest answer.
      pageResults = filteredResults;
      filteredOut = true;
    }
    if (!pageResults && effectiveProxyless && isNetFail(err) && String(process.env.PROXYLESS_STRICT || '0') !== '1') {
      for (const candidate of buildTries(null, false, engine, stickyKey)) {
        if (Date.now() > deadline) break;
        if (candidate == null) continue;
        localAttempts += 1;
        try {
        const r = await runQuery({ engine, query, num: perPage, start: offset, hl, gl, proxy: candidate, debug, browser: renderBrowser, tbs, before, after, deadlineAt: deadline, allowCooling: true });
          pageResults = r.results;
          dur = r.duration_ms;
          used = candidate;
          if (r.extras) pageExtras = r.extras;
          break;
        } catch (caught) {
          err = caught;
          if (caught && caught.code === 'UNKNOWN_ENGINE') throw caught;
        }
      }
    }
      if (!pageResults && localAttempts === 0) {
       const late = Date.now() > deadline;
       const e = new Error(late ? 'search budget exhausted' : 'no search attempt could be made');
       e.code = late ? 'TIMEOUT' : 'NO_ATTEMPT';
       err = e;
     }
      return { pageResults, used, dur, localAttempts, err, extras: pageExtras, filteredOut };
  }

  const parallel =
    pageCount > 1 &&
    String(process.env.PAGE_PARALLEL || '1') !== '0' &&
    (!isGoogleEngine(engine) || g.pageParallel());
  if (parallel) {
    const jobs = [];
    for (let i = 0; i < pageCount; i++) jobs.push(fetchPage(start + i * step));
    const settled = await Promise.all(jobs);
    for (const one of settled) {
      attempts += one.localAttempts;
      lastErr = one.err || lastErr;
      if (one.filteredOut) filteredOut = true;
      if (!one.pageResults) continue;
      pagesFetched += 1;
      duration += one.dur;
      if (one.used) proxyUsed = one.used;
      if (one.extras && !extras) extras = one.extras;
      for (const item of one.pageResults) {
        if (item && item.url && !seen.has(item.url)) {
          seen.add(item.url);
          merged.push(item);
        }
      }
    }
  } else {
    for (let i = 0; i < pageCount; i++) {
      if (Date.now() > deadline) break;
      const one = await fetchPage(start + i * step);
      attempts += one.localAttempts;
      lastErr = one.err || lastErr;
      if (one.filteredOut) filteredOut = true;
      if (!one.pageResults) {
        if (merged.length === 0) throw lastErr;
        break;
      }
      pagesFetched += 1;
      duration += one.dur;
      proxyUsed = one.used;
      if (one.extras && !extras) extras = one.extras;
      for (const item of one.pageResults) {
        if (item && item.url && !seen.has(item.url)) {
          seen.add(item.url);
          merged.push(item);
        }
      }
      if (one.pageResults.length === 0) break;
      if (autoPages && merged.length >= num) break;
    }
  }

  // The links of the previous render of this query may still have been open:
  // the pool holds their destinations and tops the page up.
  if (isGoogleEngine(engine) && merged.length < cap) {
    const poolKey = gotoPool.queryKey({ query, hl, gl });
    const pooled = gotoPool.extra(poolKey, merged, cap - merged.length);
    for (const item of pooled) {
      if (item.url && !seen.has(item.url)) {
        seen.add(item.url);
        merged.push(item);
      }
    }
  }

  if (merged.length === 0) {
    circuit.record(engine, lastErr && lastErr.code ? lastErr.code : 'ERROR');
    if (filteredOut) {
      const e = Object.assign(new Error('site filter removed every hit'), { code: 'DORK_FILTERED' });
      e.duration_ms = duration;
      throw e;
    }
    throw lastErr;
  }
  circuit.record(engine, 'OK');
  const enrichExtras = await attachEnrich(enrich);
  const mergedExtras = Object.keys(extras || {}).length || Object.keys(enrichExtras || {}).length
    ? { ...(extras || {}), ...(enrichExtras || {}) }
    : null;
  return {
    results: merged.slice(0, autoPages ? Math.min(MAX_NUM, merged.length) : cap),
    duration_ms: duration,
    attempts,
    proxy: proxyUsed,
    source: 'render',
    pages_fetched: pagesFetched,
    pages_requested: pageCount,
    extras: mergedExtras,
    filteredOut,
  };
}

// Backwards-compatible single-engine entry point used by the gsearch-api
// integration and by callers that import renderSearch directly.
async function renderSearch(opts) {
  return searchEngine({ pages: 1, ...opts });
}

const ALL_SEARCH_ENGINES = ['google', 'duckduckgo', 'bing'];

function parseEngineList(req) {
  const raw = req.query.engines ? String(req.query.engines) : String(req.query.engine || 'google');
  if (raw.trim() === '*' || raw.trim().toLowerCase() === 'all') return ALL_SEARCH_ENGINES.slice();
  const list = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.length ? list.map(aliasEngine) : ['google'];
}

function aliasEngine(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'googlelite' || n === 'google-lite' || n === 'glite') return 'google_lite';
  if (n === 'chromium') return 'chrome';
  return n;
}

function isGoogleEngine(engine) {
  return engine === 'google' || engine === 'google_lite' || engine === 'chrome';
}

// Google Suggest and Google News are not behind the JavaScript gate, so they
// keep working from a datacenter IP where the SERP itself is gated. The
// Programmable Search JSON API offers neither, which makes these two surfaces
// a concrete quality win over GOOGLE_CSE_KEY / GOOGLE_CSE_CX.
//
// They are started before the SERP request and awaited after it, so they never
// add latency to a slow SERP fetch.
function googleEnrich(engine, query, hl, gl) {
  if (!isGoogleEngine(engine)) return null;
  if (String(process.env.GOOGLE_ENRICH || '1') === '0') return null;
  const suggest = require('./lib/googleSuggest');
  const wantSuggest = String(process.env.GOOGLE_SUGGEST || '1') !== '0';
  const wantNews = String(process.env.GOOGLE_NEWS || '1') !== '0';
  if (!wantSuggest && !wantNews) return null;
  const out = {};
  if (wantSuggest) {
    out.suggestions = suggest
      .suggest(query, { hl, gl, limit: intEnv('GOOGLE_SUGGEST_LIMIT', 10) })
      .catch(() => []);
  }
  if (wantNews) {
    out.news = suggest.news(query, { hl, gl, limit: intEnv('GOOGLE_NEWS_LIMIT', 10) }).catch(() => []);
  }
  return out;
}

async function attachEnrich(enrich) {
  if (!enrich) return {};
  const keys = Object.keys(enrich);
  const values = await Promise.all(keys.map((k) => enrich[k]));
  const out = {};
  keys.forEach((k, i) => {
    const v = values[i];
    if (Array.isArray(v) && v.length) out[k] = v;
  });
  return out;
}

function mergeUnique(lists, cap) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const item of list || []) {
      if (!item || !item.url || seen.has(item.url)) continue;
      seen.add(item.url);
      out.push(item);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

// Ranks are per page while a response can merge several pages and several
// engines, so they are renumbered once, at the end, to stay contiguous.
function withRanks(results) {
  return (results || []).map((r, i) => ({ ...r, rank: i + 1 }));
}

async function handleSearch(req, res) {
  if (req.method === 'OPTIONS') {
    cors(res);
    return res.status(204).end();
  }
  if (req.method === 'POST' || req.method === 'PUT') {
    return require('./serper')(req, res);
  }
  if (req.method !== 'GET') {
    return send(res, { error: 'Method not allowed', http_status: 405 });
  }
  if (!authOk(req)) return unauthorized(res);

  const q = String(req.query.q || '').trim();
  if (!q) {
    return send(res, {
      service: 'gsearch-renderer',
      ok: true,
      usage:
        'GET /api/search?q=<query>&engine=<name>  OR  engines=<name,name,...|&*>  mode=fallback|merge  num= pages= hl= gl= proxy= nocache= browser=chromium|firefox|edge|safari|brave|tor  fallback=0  explain=1  unique=1  exclude=social,dev  exclude_domains=a.com,b.com  dork=1  dedupe=1  token=  |  shodan: min_ports= has_vulns=1 sort=ports|vulns|ip fields=ip_str,port,hostnames  |  GET /api/shodan/ip?ips=1.2.3.4,5.6.7.8',
      engines: names(),
      pool: poolInfo(),
      note:
        'engines= fallback in order (default). mode=merge runs listed engines in parallel and unions unique URLs. engines=* tries every engine. Lite HTTP is used first when the engine serves static SERP HTML.',
    });
  }
  if (q.length > MAX_QUERY_LEN) {
    return send(res, { error: `Query too long (max ${MAX_QUERY_LEN} chars)`, http_status: 400 });
  }

  const engineList = parseEngineList(req);
  const unknown = engineList.filter((e) => !ENGINES[e]);
  if (unknown.length) {
    return send(res, {
      error: `Unknown engine(s) "${unknown.join(', ')}". Available: ${names().join(', ')}`,
      http_status: 400,
    });
  }

  const num = Math.min(Math.max(1, Number(req.query.num) || 10), MAX_NUM);
  const pagesGiven = req.query.pages !== undefined && req.query.pages !== '';
  const autoPages = !pagesGiven;
  const pages = pagesGiven
    ? Math.min(Math.max(1, Number(req.query.pages) || 1), MAX_PAGES)
    : Math.max(...engineList.map((e) => autoPageCount(e, num)));
  const start = Math.max(0, Number(req.query.start) || 0);
  const hl = String(req.query.hl || 'en').slice(0, 8);
  const gl = String(req.query.gl || 'us').slice(0, 8);
  const proxy = String(req.query.proxy || '').trim();
  const browser = require('./lib/browserFlavor').normalizeFlavor(req.query.browser || req.query.ua);
  // The raw flavour request is kept separately: the lite path decides on its
  // own browser (Camoufox survives datacenter blocks far better than
  // Chromium) unless the caller explicitly asked for one.
  const browserReq = String(req.query.browser || req.query.ua || '').trim();
  const debug = req.query.debug === '1';
  const explain = req.query.explain === '1';
  const proxyless = req.query.proxyless === '1' || req.query.proxyless === 'true';
  const liteOnly = req.query.lite === '1' || req.query.source === 'lite';
  const renderOnly = req.query.render === '1' || req.query.source === 'render';
  const tbs = String(req.query.tbs || '').trim();
  const before = String(req.query.before || '').trim();
  const after = String(req.query.after || '').trim();
  // One session id pins one exit for every query that carries it.
  const session = String(req.query.session || '').trim().slice(0, 64);
  const mode = String(req.query.mode || 'fallback').toLowerCase() === 'merge' ? 'merge' : 'fallback';
  const shodanOpts = parseShodanOptions(req.query);
  const dorkInfo = parseDork(q);
  const dorkMode = req.query.dork === '1' || (dorkInfo.has_operators && req.query.dork !== '0');
  const wantDedupe = dorkMode || req.query.dedupe === '1';
  const resultFilters = parseResultFilters(req.query);
  if (dorkMode) {
    if (resultFilters.social === undefined) resultFilters.social = true;
    if (resultFilters.dev === undefined) resultFilters.dev = true;
    if (resultFilters.ugc === undefined) resultFilters.ugc = true;
    if (resultFilters.forum === undefined) resultFilters.forum = true;
    if (resultFilters.blog === undefined) resultFilters.blog = true;
  }
  const hostSiteTargets = dorkInfo.site_targets.filter(isHostSiteTarget);
  if (hostSiteTargets.length) {
    resultFilters.allowDomains = Array.from(
      new Set([...(resultFilters.allowDomains || []), ...hostSiteTargets])
    );
  }
  const useCache = req.query.nocache !== '1' && !debug && !explain && !proxy && !proxyless;
  const t0 = Date.now();

  function dorkBody(engine) {
    if (!dorkMode) return undefined;
    return {
      enabled: true,
      operators: dorkInfo.operators,
      site_targets: dorkInfo.site_targets,
      engine_support: engineSupport(engine, dorkInfo),
    };
  }

  const cache = getCache();
  const cacheKey = JSON.stringify([
    'v11',
    engineList.join(','),
    mode,
    q,
    num,
    pagesGiven ? pages : 'auto',
    start,
    hl,
    gl,
    proxyless ? 1 : 0,
    liteOnly ? 1 : 0,
    renderOnly ? 1 : 0,
    browser,
    noFallbackRequested(req.query) ? 1 : 0,
    shodanOptionsActive(shodanOpts) ? shodanOpts : 0,
    dorkMode ? 1 : 0,
    wantDedupe ? 1 : 0,
    resultFilters,
    tbs || 0,
    before || 0,
    after || 0,
  ]);
  if (useCache) {
    const hit = cache.get(cacheKey);
    if (hit) {
      return send(res, { ...hit, cached: true, response_time_ms: Date.now() - t0 });
    }
  }

  if (mode === 'merge' && engineList.length > 1) {
    const settled = await Promise.all(
      engineList.map(async (engine) => {
        try {
          const engineQuery = dorkMode ? adaptQuery(q, engine) : q;
          const r = await searchEngine({ engine, query: engineQuery, num, pages, start, hl, gl, proxy, debug, autoPages, proxyless, liteOnly, renderOnly, browser, browserReq, deadlineAt: Date.now() + searchBudgetMs(engine), tbs, before, after, session });
          let results = shodanOptionsActive(shodanOpts)
            ? applyShodanOptions(r.results, shodanOpts)
            : r.results;
          results = applyDomainFilters(results, resultFilters);
          if (dorkMode) results = enforceDork(results, dorkInfo);
          results = withRanks(results);
          r.results = results;
          return { engine, ok: true, r };
        } catch (err) {
          return { engine, ok: false, err };
        }
      })
    );
    const ok = settled.filter((s) => s.ok && s.r && s.r.results && s.r.results.length);
    let results = mergeUnique(ok.map((s) => s.r.results), num);
    if (wantDedupe) results = dedupeResults(results, num);
    const duration = Math.max(0, ...ok.map((s) => s.r.duration_ms || 0));
    const body = {
      engine: ok.length ? ok.map((s) => s.engine).join(',') : engineList[0],
      engines_tried: engineList,
      engines_ok: ok.map((s) => s.engine),
      mode: 'merge',
      query: q,
      success: results.length > 0,
      count: results.length,
      results,
      duration_ms: duration,
      response_time_ms: Date.now() - t0,
      source: ok.map((s) => s.r.source).filter(Boolean).join(',') || 'none',
      browser,
      auto_fallback: autoFallbackEnabled() && !noFallbackRequested(req.query) && !googleStandalone(),
      dork: dorkBody(ok.length ? ok[0].engine : engineList[0]),
      dedupe: wantDedupe,
    };
    const mergeExtras = ok[0] && ok[0].r && ok[0].r.extras;
    if (mergeExtras) {
      if (mergeExtras.knowledgeGraph) body.knowledgeGraph = mergeExtras.knowledgeGraph;
      if (mergeExtras.peopleAlsoAsk) body.peopleAlsoAsk = mergeExtras.peopleAlsoAsk;
      if (mergeExtras.relatedSearches) body.relatedSearches = mergeExtras.relatedSearches;
      if (mergeExtras.answerBox) body.answerBox = mergeExtras.answerBox;
      if (mergeExtras.suggestions) body.suggestions = mergeExtras.suggestions;
      if (mergeExtras.news) body.news = mergeExtras.news;
    }
    if (explain) {
      body.diagnostics = {
        mode: 'merge',
        engines: settled.map((s) => ({
          engine: s.engine,
          success: !!(s.ok && s.r && s.r.results),
          code: s.ok ? (s.r && s.r.results.length ? 'OK' : 'EMPTY_RESULTS') : publicCode(s.err && s.err.code),
          duration_ms: s.ok && s.r ? s.r.duration_ms : null,
        })),
      };
    }
    stats.recordSearch({
      engine: body.engine,
      ok: body.success,
      source: ok[0] && ok[0].r.source,
      duration_ms: Date.now() - t0,
      code: body.success ? 'OK' : 'EMPTY_RESULTS',
    });
    if (useCache && results.length) cache.set(cacheKey, body);
    return send(res, body);
  }

  const requested = engineList[0];
  const { noFallback, tryList } = resolveTryList(engineList, req.query);
  const attemptsDetail = [];
  let lastErr = new Error('no engine produced a result');
  // Set when an engine returned hits that the dork/domain filters removed.
  let dorkFilteredOut = false;
  // The budget depends on the engine: the Google engines need a browser render
  // plus the resolution of the encrypted links, which does not fit in the short
  // window the plain HTTP engines use.
  const deadlineAt = Date.now() + searchBudgetMs(requested);
  let prevEngine = null;
  for (let ei = 0; ei < tryList.length; ei += 1) {
    const engine = tryList[ei];
    if (Date.now() >= deadlineAt - 1500) break;
    if (prevEngine === 'google_lite' && engine === 'chrome') {
      const pause = fallbackDelayMs();
      if (pause && Date.now() + pause + 1500 < deadlineAt) await sleep(pause);
    }
    prevEngine = engine;
    const startedAt = Date.now();
    // Reserve ~8s per remaining fallback engine so a slow first engine (Google
    // on datacenter IPs) cannot consume the whole budget and starve the chain.
    const remaining = tryList.length - ei - 1;
    const reserve = remaining > 0 ? Math.min(remaining * 4000, Math.max(0, deadlineAt - startedAt - 4000)) : 0;
    const engineDeadline = Math.min(deadlineAt, startedAt + Math.max(4000, deadlineAt - startedAt - reserve));
    try {
      const engineQuery = dorkMode ? adaptQuery(q, engine) : q;
      // Google drops the "site:" operator on automated traffic and answers
      // with a broad SERP, so every hit is on another host and the dork filter
      // empties the list. Another exit often answers with the filtered SERP,
      // so the engine is asked again before the chain moves on.
      const dorkRetries = isGoogleEngine(engine) && dorkMode ? intEnv('GOOGLE_DORK_RETRIES', 1) : 0;
      let r = null;
      let fetched = 0;
      let results = [];
      let filteredAny = false;
      for (let attempt = 0; attempt <= dorkRetries; attempt += 1) {
        r = await searchEngine({ engine, query: engineQuery, num, pages, start, hl, gl, proxy, debug, autoPages, proxyless, liteOnly, renderOnly, browser, browserReq, deadlineAt: engineDeadline, tbs, before, after, session });
        fetched = (r.results || []).length;
        results = shodanOptionsActive(shodanOpts)
          ? applyShodanOptions(r.results, shodanOpts)
          : r.results;
        results = applyDomainFilters(results, resultFilters);
        if (dorkMode) {
          const kept = enforceDork(results, dorkInfo);
          if (!kept.length && results.length) filteredAny = true;
          results = kept;
        }
        // The race already asked several exits when the site filter emptied
        // the list. Another round would only repeat the same broad SERP.
        if (r.filteredOut) {
          filteredAny = true;
          break;
        }
        if (results.length || fetched === 0 || attempt === dorkRetries) break;
        if (Date.now() >= engineDeadline - 2000) break;
      }
      if (wantDedupe) results = dedupeResults(results, num);
      results = withRanks(results);
      if (results.length === 0 && (fetched > 0 || filteredAny)) {
        // The engine did answer, every hit was dropped by the site:/filetype:
        // filter. That is a real answer, not an unreachable engine.
        dorkFilteredOut = true;
        attemptsDetail.push({
          engine,
          success: false,
          code: 'EMPTY_RESULTS',
          duration_ms: r.duration_ms,
        });
        lastErr = Object.assign(new Error('No results matched'), { code: 'EMPTY_RESULTS' });
        // A site: dork that Google answered with a broad SERP cannot be saved
        // by another engine: the plain HTTP engines do not honour the operator
        // on this traffic either, so the chain would burn the whole budget for
        // the same empty answer.
        if (dorkMode && isGoogleEngine(engine)) break;
        continue;
      }
      if (results.length === 0) {
        attemptsDetail.push({
          engine,
          success: false,
          code: 'EMPTY_RESULTS',
          duration_ms: r.duration_ms,
        });
        lastErr = Object.assign(new Error('No results matched'), { code: 'EMPTY_RESULTS' });
        continue;
      }
      attemptsDetail.push({
        engine,
        success: true,
        code: 'OK',
        duration_ms: r.duration_ms,
      });
      const body = {
        engine,
        requested_engine: requested,
        fallback: engine !== requested,
        engines_tried: tryList.slice(0, tryList.indexOf(engine) + 1),
        query: q,
        success: true,
        count: results.length,
        results,
        duration_ms: r.duration_ms,
        response_time_ms: Date.now() - t0,
        attempts: r.attempts,
        pages_fetched: r.pages_fetched,
        pages_requested: r.pages_requested,
        source: r.source,
        transport: r.transport || null,
        proxy: maskProxy(r.proxy),
        browser,
        auto_fallback: !noFallback && !googleStandalone(),
        dork: dorkBody(engine),
        dedupe: wantDedupe,
      };
      if (r.extras) {
        if (r.extras.knowledgeGraph) body.knowledgeGraph = r.extras.knowledgeGraph;
        if (r.extras.peopleAlsoAsk) body.peopleAlsoAsk = r.extras.peopleAlsoAsk;
        if (r.extras.relatedSearches) body.relatedSearches = r.extras.relatedSearches;
        if (r.extras.answerBox) body.answerBox = r.extras.answerBox;
        // Surfaced by the Google transport and by the Custom Search API path
        // alike, so both engines expose the same shape.
        if (r.extras.suggestions) body.suggestions = r.extras.suggestions;
        if (r.extras.news) body.news = r.extras.news;
      }
      if (debug && r.debugHtml) body.debug_html = r.debugHtml;
      if (String(process.env.GOOGLE_TIMING || '0') === '1') {
        console.error(
          `[timing] request engine=${engine} wall=${Date.now() - t0}ms engine=${r.duration_ms}ms attempts=${JSON.stringify(attemptsDetail)}`
        );
      }
      if (explain) {
        body.diagnostics = {
          mode: 'fallback',
          requested_engine: requested,
          auto_fallback: !noFallback && !googleStandalone(),
          engines: attemptsDetail,
        };
      }
      stats.recordSearch({ engine, ok: true, source: r.source, duration_ms: Date.now() - t0, code: 'OK' });
      // A fallback answer is not the answer the caller asked for: caching it
      // would serve another engine's results under the requested engine name.
      if (useCache && results.length && engine === requested) cache.set(cacheKey, body);
      return send(res, body);
    } catch (err) {
      if (err && err.code === 'DORK_FILTERED') {
        // The engine answered, but every hit was on another host. The race
        // tried several exits, so the answer is final: another engine does not
        // honour the operator on this traffic either.
        dorkFilteredOut = true;
        attemptsDetail.push({
          engine,
          success: false,
          code: 'EMPTY_RESULTS',
          error_code: 'DORK_FILTERED',
          duration_ms: err.duration_ms || Date.now() - startedAt,
        });
        lastErr = Object.assign(new Error('No results matched'), { code: 'EMPTY_RESULTS' });
        break;
      }
      attemptsDetail.push({
        engine,
        success: false,
        code: publicCode(err && err.code),
        error_code: (err && err.code) || 'ERROR',
        duration_ms: Date.now() - startedAt,
      });
      if (err && err.code === 'UNKNOWN_ENGINE') {
        return send(res, { error: err.message, http_status: 400, response_time_ms: Date.now() - t0 });
      }
      lastErr = err;
    }
  }

  stats.recordSearch({
    engine: requested,
    ok: false,
    source: null,
    duration_ms: Date.now() - t0,
    code: lastErr.code || 'ERROR',
  });
  // When an engine answered but every hit was removed by the dork filter, say
  // so instead of claiming the engine could not be reached.
  const filteredCode = dorkFilteredOut ? 'EMPTY_RESULTS' : publicCode(lastErr.code);
  const dorkOps = Object.keys(dorkInfo.operators || {});
  const filterLabel = dorkOps.length ? dorkOps.map((k) => `${k}:`).join('/') : 'dork';
  const failed = {
    engine: requested,
    requested_engine: requested,
    fallback: false,
    engines_tried: tryList,
    query: q,
    success: false,
    code: filteredCode,
    error: dorkFilteredOut
      ? `Search returned results, but none matched the ${filterLabel} filter for "${q}".`
      : publicMessage(requested, lastErr),
    count: 0,
    results: [],
    duration_ms: Date.now() - t0,
    response_time_ms: Date.now() - t0,
    auto_fallback: !noFallback && !googleStandalone(),
    dork: dorkBody(requested),
    dedupe: wantDedupe,
  };
  if (explain) {
    failed.diagnostics = {
      mode: 'fallback',
      requested_engine: requested,
      auto_fallback: !noFallback && !googleStandalone(),
      engines: attemptsDetail,
    };
  }
  return send(res, failed);
}

module.exports = async (req, res) => {
  try {
    return await handleSearch(req, res);
  } finally {
    const q = req && req.query ? String(req.query.q || '').trim() : '';
    if (q) await sweepIdle().catch(() => {});
  }
};

module.exports.config = { maxDuration: 60, memory: 1024 };
module.exports.renderSearch = renderSearch;
module.exports.searchEngine = searchEngine;
module.exports.pageStep = pageStep;
module.exports.perPageNum = perPageNum;
module.exports.autoPageCount = autoPageCount;
module.exports.GOOGLE_PAGE_SIZE = GOOGLE_PAGE_SIZE;
module.exports.MAX_PAGES = MAX_PAGES;
module.exports.withFallbacks = withFallbacks;
module.exports.autoFallbackEnabled = autoFallbackEnabled;
module.exports.resolveTryList = resolveTryList;
module.exports.noFallbackRequested = noFallbackRequested;
module.exports.AUTO_FALLBACK_CHAIN = AUTO_FALLBACK_CHAIN;
module.exports.publicCode = publicCode;
module.exports.publicMessage = publicMessage;
module.exports.aliasEngine = aliasEngine;
module.exports.isGoogleEngine = isGoogleEngine;
module.exports.parseEngineList = parseEngineList;
module.exports.ALL_SEARCH_ENGINES = ALL_SEARCH_ENGINES;
module.exports.withGoogleLiteFallback = withGoogleLiteFallback;
module.exports.fallbackDelayMs = fallbackDelayMs;
module.exports.stickyKeyFor = stickyKeyFor;
module.exports.buildGoogleTries = buildGoogleTries;
module.exports.keptPoolProxies = keptPoolProxies;
module.exports.splitCooling = splitCooling;
