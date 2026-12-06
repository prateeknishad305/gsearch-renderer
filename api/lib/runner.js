'use strict';

const { withPage } = require('./browserPool');
const { ENGINES, detectBlock, resolveGoogleRedirects } = require('./engines');
const gotoPool = require('./gotoPool');
const { resolveFanout } = require('./gotoFanout');
const { hrefOf } = require('./gotoResolve');
const { toShodanHost } = require('./shodanShape');
const { enrichShodanHosts } = require('./internetdb');
const g = require('./google');
const session = require('./googleSession');
const ip = require('./googleIp');
const lock = require('./googleLock');
const exitState = require('./exitState');

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

// A navigation timeout says the page did not load in time, not that the exit
// is gone. Residential exits are routinely slower than the render budget.
function isTimeoutError(err) {
  if (!err) return false;
  if (err.name === 'TimeoutError') return true;
  return /timed? ?out|timeout/i.test(String(err.message || ''));
}

const NAV_TIMEOUT_MS = intEnv('NAVIGATION_TIMEOUT', intEnv('GOOGLE_NAV_MS', 25000));
const READY_TIMEOUT_MS = intEnv('RESULT_TIMEOUT', intEnv('GOOGLE_READY_MS', 15000));

function unpackParse(raw) {
  if (Array.isArray(raw)) return { results: raw, extras: null };
  if (raw && typeof raw === 'object' && Array.isArray(raw.results)) {
    return { results: raw.results, extras: raw.extras || null };
  }
  return { results: [], extras: null };
}

// Reads the destinations of the encrypted Google redirect links.
//
// The links are spread over the exits of the pool: Google throttles the
// redirect endpoint per exit, so one exit for twenty links ends in a long
// challenge wait, while five exits for four links each answer in about a
// second. The links that stay open are handed to the browser context for a
// short attempt (it has the cookies of the render) and to the background pool
// for the rest, so the request never waits for a long challenge.
async function resolveGotoLinks({ context, proxy, results, num, deadlineAt }) {
  if (!g.followGoto()) return results;
  const list = Array.isArray(results) ? results : [];
  if (!list.length) return list;
  const limit = num * 2;

  const now = Date.now();
  // The links that the wave does not answer are handed to the background pool,
  // so the request only waits for the answers that are quick. A wave that
  // answers most of its links is done in a few hundred milliseconds, the
  // budget is the cap for the slow ones.
  const openLinks = list.filter((r) => hrefOf(r)).length;
  const fanoutBudget = openLinks >= 4 ? intEnv('GOTO_FANOUT_BUDGET_MS', 700) : 0;
  const fanoutDeadline = Math.min(
    Number.isFinite(deadlineAt) ? deadlineAt : now + fanoutBudget,
    now + fanoutBudget
  );
  let out = list;
  if (String(process.env.GOTO_DEBUG || '0') === '1') {
    const links = list.filter((r) => hrefOf(r)).length;
    console.error(`[goto] fanout start links=${links} budget=${fanoutBudget} proxy=${proxy ? 'yes' : 'no'}`);
  }
  const t0 = Date.now();
  if (fanoutBudget > 0) {
    out = await resolveFanout(out, {
      limit,
      primaryProxy: proxy,
      budgetMs: fanoutBudget,
      deadlineAt: fanoutDeadline,
    });
  }
  if (String(process.env.GOTO_DEBUG || '0') === '1') {
    const open = out.filter((r) => hrefOf(r)).length;
    console.error(`[goto] fanout done open=${open} in ${Date.now() - t0}ms`);
  }

  // The browser context still has a chance on the links that are open, but it
  // only gets a short window: a challenge that asks for more is not worth the
  // wait of the caller.
  const stillOpen = out.filter((r) => hrefOf(r)).length;
  const browserBudget = intEnv('GOTO_BROWSER_BUDGET_MS', 0);
  if (stillOpen && browserBudget > 0) {
    out = await resolveGoogleRedirects(context, out, limit, {
      deadlineAt: Math.min(
        Number.isFinite(deadlineAt) ? deadlineAt : Date.now() + browserBudget,
        Date.now() + browserBudget
      ),
      budgetMs: browserBudget,
      maxWait: intEnv('GOTO_BROWSER_MAX_WAIT', 1200),
      rounds: 2,
    });
  }
  return out;
}

async function renderOnPage({ engine, cfg, page, context, num, hl, gl, debug, proxy, start, deadlineAt, poolKey }) {
  const t0 = Date.now();
  const google = engine === 'google' || engine === 'google_lite' || engine === 'chrome';
  const timing = String(process.env.GOOGLE_TIMING || '0') === '1';
  const marks = {};
  const mark = (name, from) => {
    if (!timing) return;
    marks[name] = Date.now() - from;
  };

  if (google || process.env.VERCEL) await g.attachRoutes(page);

  if (cfg.cookies) {
    const sticky = google && session.get(proxy);
    const list = cfg.cookies({ hl, gl, sticky: !!sticky });
    if (list && list.length) await context.addCookies(list).catch(() => {});
    if (sticky && sticky.cookies && sticky.cookies.length) {
      await context.addCookies(sticky.cookies).catch(() => {});
    }
  }

  if (engine === 'google' && String(process.env.GOOGLE_HOME_WARMUP || '0') === '1' && !(cfg && cfg.skipHome)) {
    await page
      .goto(`https://www.google.com/?hl=${encodeURIComponent(hl)}&gl=${encodeURIComponent(gl)}`, {
        waitUntil: 'domcontentloaded',
        timeout: 8000,
      })
      .catch(() => {});
  }
  if (engine === 'mojeek' && String(process.env.MOJEEK_HOME_WARMUP || '1') !== '0' && !(cfg && cfg.skipHome)) {
    await page.goto('https://www.mojeek.com/', { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
  }

  if (google && start > 0) {
    await page.setExtraHTTPHeaders({ Referer: 'https://www.google.com/' }).catch(() => {});
  }

  const waitUntil = google ? g.navWaitUntil() : 'domcontentloaded';
  const navMs = google ? g.navTimeoutMs(proxy) : NAV_TIMEOUT_MS;
  const readyMs = google ? g.readyTimeoutMs(proxy) : READY_TIMEOUT_MS;
  const readyMin = google ? g.readyMinResults() : 1;

  let navError = null;
  let navStatus = 0;
  let sorryHandler = null;
  const navStart = Date.now();
  const sorryWatch = google
    ? new Promise((_, reject) => {
        sorryHandler = (frame) => {
          if (frame !== page.mainFrame()) return;
          if (!g.isSorryUrl(frame.url())) return;
          const e = new Error(`Engine "google" blocked the browser render: unusual traffic interstitial`);
          e.code = 'BLOCKED';
          reject(e);
        };
        page.on('framenavigated', sorryHandler);
      })
    : null;
  try {
    await Promise.race([
      page.goto(cfg.url, { waitUntil, timeout: navMs }).then((resp) => {
        navStatus = (resp && resp.status()) || 0;
      }),
      ...(sorryWatch ? [sorryWatch] : []),
    ]);
  } catch (err) {
    if (err && err.code === 'BLOCKED') throw err;
    navError = err;
  } finally {
    if (sorryHandler) page.off('framenavigated', sorryHandler);
  }
  mark('nav', navStart);

  if (!navError && (navStatus === 429 || navStatus === 403)) {
    const e = new Error(`Engine "${engine}" blocked the browser render: HTTP ${navStatus}`);
    e.code = 'BLOCKED';
    throw e;
  }

  if (google && g.isSorryUrl(page.url())) {
    const e = new Error(`Engine "google" blocked the browser render: unusual traffic interstitial`);
    e.code = 'BLOCKED';
    throw e;
  }

  if (!navError) {
    const readyStart = Date.now();
    await page
      .waitForFunction(
        (args) => {
          const readySel = args.sel;
          const min = args.min;
          if (min > 1) {
            const nodes = document.querySelectorAll(readySel);
            if (nodes.length >= min) return true;
          } else if (document.querySelector(readySel)) return true;
          const t = (document.body ? document.body.innerText : '').replace(/\s+/g, ' ');
          return /unusual traffic|automated queries|403\s*-\s*forbidden|access denied|prove you are human|verify you are human|went wrong during verification|enablejs|captcha|email us|drag the slider|not a bot|not yet available in your country|temporarily unavailable|service indisponible|verification required|protected by altcha|waiting for verification/i.test(
            t
          );
        },
        { sel: cfg.ready, min: readyMin },
        { timeout: readyMs }
      )
      .catch(() => {});
    if (google) {
      await g.dismissConsent(page);
      await g.settleResults(page);
      const hasH3 = await page.evaluate(() => !!document.querySelector('h3')).catch(() => false);
      const delay = g.postReadyDelayMs(hasH3);
      if (delay) await page.waitForTimeout(delay);
    } else {
      const jsWait = { brave: 1600, startpage: 900, qwant: 1600, ecosia: 1400, yandex: 1600, mojeek: 800 };
      await page.waitForTimeout(jsWait[engine] || 200);
    }
    mark('ready', readyStart);
  }

  const block = await page.evaluate(detectBlock, engine).catch(() => null);

  if (google && !navError) {
    const soft = await page
      .evaluate(() => ({
        h3: document.querySelectorAll('h3').length,
        textLen: (document.body ? document.body.innerText : '').length,
        url: location.href,
      }))
      .catch(() => ({ h3: 0, textLen: 0, url: '' }));
    if (g.isSoftBlock({ navStatus, h3: soft.h3, textLen: soft.textLen, url: soft.url })) {
      const e = new Error(`Engine "google" served a soft-block / empty SERP`);
      e.code = 'BLOCKED';
      throw e;
    }
  }

  let clean = [];
  let extras = null;
  let openGoto = [];
  if (!navError) {
    for (let pass = 0; pass <= (cfg.scroll || 0); pass++) {
      const parseStart = Date.now();
      const pack = unpackParse(await page.evaluate(cfg.parse).catch(() => []));
      mark('parse', parseStart);
      let results = pack.results;
      if (pack.extras && !extras) extras = pack.extras;
      if (google) {
        const inlineStart = Date.now();
        results = await require('./googleExtract').enrichInlineDestinations(page, results);
        mark('inline', inlineStart);
        const resolveStart = Date.now();
        results = await resolveGotoLinks({ context, proxy, results, num, deadlineAt });
        mark('resolve', resolveStart);
        results = g.filterResults(results);
        const enrichStart = Date.now();
        results = await require('./googleExtract').enrichPlainUrls(page, results);
        mark('enrich', enrichStart);
        results = gotoPool.fill(poolKey, results);
        openGoto = gotoPool.pending(results);
      }
      clean = (Array.isArray(results) ? results : []).filter(
        (r) => r && /^https?:\/\//i.test(r.url || '') && (r.title || '').trim()
      );
      if (clean.length === 0 && !block && engine !== 'mojeek' && !google) {
        const harvested = await page
          .evaluate((selfHost) => {
            const skip = new Set(['', 'javascript:void(0)']);
            const out = [];
            const seen = new Set();
            document.querySelectorAll('a[href^="http"]').forEach((a) => {
              if (a.closest('nav, header, footer, [role="navigation"]')) return;
              const url = a.getAttribute('href') || '';
              if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
              let host = '';
              try {
                host = new URL(url).hostname;
              } catch {
                return;
              }
              if (selfHost && (host === selfHost || host.endsWith('.' + selfHost))) return;
              if (/altcha\.org$/i.test(host)) return;
              const title = (a.textContent || '').replace(/\s+/g, ' ').trim();
              if (!title || title.length < 3) return;
              seen.add(url);
              out.push({ title, url, snippet: '' });
            });
            return out;
          }, (() => {
            try {
              return new URL(cfg.url).hostname.replace(/^www\./, '');
            } catch {
              return '';
            }
          })())
          .catch(() => []);
        if (Array.isArray(harvested) && harvested.length) clean = harvested;
      }
      if (clean.length > 0 || pass === (cfg.scroll || 0)) break;
      await page.evaluate(() => window.scrollBy(0, window.innerHeight * 2));
      await page.waitForTimeout(800);
    }
    if (google && clean.length === 0 && cfg.url && !/[?&]gbv=2/.test(cfg.url) && Date.now() - t0 < navMs) {
      const classic = cfg.url.includes('?') ? `${cfg.url}&gbv=2` : `${cfg.url}?gbv=2`;
      await page.goto(classic, { waitUntil: waitUntil, timeout: navMs }).catch(() => {});
      await g.dismissConsent(page);
      const delay = g.postReadyDelayMs(false);
      if (delay) await page.waitForTimeout(delay);
      const block2 = await page.evaluate(detectBlock, engine).catch(() => null);
      if (!block2) {
        const pack2 = unpackParse(await page.evaluate(cfg.parse).catch(() => []));
        let results = pack2.results;
        if (pack2.extras && !extras) extras = pack2.extras;
        results = await require('./googleExtract').enrichInlineDestinations(page, results);
        results = await resolveGotoLinks({ context, proxy, results, num, deadlineAt });
        results = g.filterResults(results);
        results = await require('./googleExtract').enrichPlainUrls(page, results);
        results = gotoPool.fill(poolKey, results);
        openGoto = gotoPool.pending(results);
        clean = (Array.isArray(results) ? results : []).filter(
          (r) => r && /^https?:\/\//i.test(r.url || '') && (r.title || '').trim()
        );
      }
    }
    clean = clean.slice(0, num);
  }

  if (engine === 'shodan') {
    clean = clean.map((r) => ({ ...r, host: toShodanHost(r) }));
    if (process.env.INTERNETDB !== '0') {
      await enrichShodanHosts(clean, {
        timeout: intEnv('INTERNETDB_TIMEOUT', 4000),
        limit: num,
      });
    }
  }

  if (clean.length === 0) {
    let excerpt = '';
    if (!navError) {
      try {
        excerpt = (
          await page.evaluate(() => (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim())
        ).slice(0, 240);
        if (engine === 'google') {
          const dom = await page.evaluate(() => {
            const el = document.querySelector('#search, #rso, #main');
            return el ? el.innerHTML.replace(/\s+/g, ' ').slice(0, 900) : '';
          });
          if (dom) excerpt += ` | dom: ${dom}`;
        }
      } catch {
        /* ignore */
      }
    }
    const navTimedOut = !!navError && isTimeoutError(navError);
    const reason = navError
      ? `navigation failed: ${navError.message}`
      : block
        ? `blocked: ${block}`
        : `no result nodes found after render${excerpt ? ` (page text: ${excerpt})` : ''}`;
    const e = new Error(`Engine "${engine}" returned no results after browser render (${reason}).`);
    e.code = navTimedOut ? 'TIMEOUT' : block ? 'BLOCKED' : 'EMPTY_RESULTS';
    throw e;
  }

  if (google) {
    const cookies = await context.cookies().catch(() => []);
    session.put(proxy, cookies, true);
    ip.record(proxy, 'OK');
    if (proxy) exitState.note(proxy, 'tunnel', 'browser');
  }

  let debugHtml = '';
  if (debug && !navError) {
    debugHtml = await page
      .evaluate((eng) => {
        if (eng === 'shodan') {
          const main = document.querySelector('#search, main, .container') || document.body;
          return (main ? main.innerHTML : '').replace(/\s+/g, ' ').slice(0, 6000);
        }
        const el = document.querySelector('#search, #rso, #main');
        if (!el) return '';
        const cards = [];
        const heads = el.querySelectorAll('h3, [role="heading"][aria-level="3"]');
        for (let i = 0; i < Math.min(heads.length, 3); i++) {
          const c = heads[i].closest('div[data-hveid], li, div.g');
          if (c) cards.push(c.outerHTML.replace(/\s+/g, ' ').slice(0, 5000));
        }
        return JSON.stringify({ full: el.innerHTML.replace(/\s+/g, ' ').slice(0, 4000), cards });
      }, engine)
      .catch(() => '');
  }

  if (timing) {
    const parts = Object.keys(marks)
      .map((k) => `${k}=${marks[k]}ms`)
      .join(' ');
    console.error(`[timing] ${engine} ${parts} total=${Date.now() - t0}ms results=${clean.length}`);
  }

  return { results: clean, duration_ms: Date.now() - t0, debugHtml, extras, openGoto };
}

async function runQuery(opts) {
  const { engine, query, num = 10, start = 0, hl = 'en', gl = 'us', proxy, debug, browser, tbs, before, after, deadlineAt, signal, allowCooling } = opts;
  const cfg = ENGINES[engine];
  if (!cfg) {
    const e = new Error(`Unknown engine "${engine}". Available: ${Object.keys(ENGINES).join(', ')}`);
    e.code = 'UNKNOWN_ENGINE';
    throw e;
  }
  const google = engine === 'google' || engine === 'google_lite' || engine === 'chrome';
  const url = cfg.url({ q: query, num, start, hl, gl, proxy, tbs, before, after });
  const navMs = google ? g.navTimeoutMs(proxy) : NAV_TIMEOUT_MS;
  const poolKey = google ? gotoPool.queryKey({ query, hl, gl }) : '';

  const exec = async () =>
    withPage({ proxy, hl, gl, google, navMs, browser }, async (page, context) => {
      // A race that already has a winner closes the page of the losers: their
      // render would keep a browser slot busy and slow the request down.
      let onAbort = null;
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          page.close().catch(() => {});
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        return await renderOnPage({
          engine,
          cfg: { ...cfg, url, skipHome: start > 0 },
          page,
          context,
          num,
          hl,
          gl,
          debug,
          proxy,
          start,
          deadlineAt,
          poolKey,
        });
      } finally {
        if (onAbort && signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      }
    });

  if (!google) return exec();

  // An exit that is cooling down is skipped while another exit can answer.
  // The request says so with allowCooling when the cooling exit is the last
  // one it has: a cooldown is a preference, not a veto.
  if (ip.shouldSkip(proxy) && !allowCooling) {
    const e = new Error(`Engine "google" skipped this exit for ${ip.remainingMs(proxy)}ms after repeated blocks`);
    e.code = 'CIRCUIT_OPEN';
    throw e;
  }

  const jitter = g.jitterMs();
  if (jitter) await new Promise((r) => setTimeout(r, jitter));

  // The tunnels of the exits are opened while the page renders: the handshake
  // is paid in the shadow of the render, so the redirects of the first wave are
  // answered without it.
  if (google && String(process.env.GOTO_PREWARM || '1') !== '0') {
    const { prewarmExits } = require('./gotoFanout');
    prewarmExits({ primaryProxy: proxy }).catch(() => {});
  }

  // An exit renders one query at a time: a second render on the same exit
  // gets a broader answer from Google. The request does not line up behind the
  // other render, it asks another exit instead.
  const held = await lock.tryAcquire(proxy, intEnv('GOOGLE_LOCK_WAIT_MS', 0));
  if (!held) {
    const e = new Error(`exit ${g.proxyKey(proxy)} is busy with another render`);
    e.code = 'SKIP';
    throw e;
  }
  let out = null;
  try {
    out = await exec();
  } catch (err) {
    // An exit that was skipped was never asked, so its record keeps the
    // failure it had instead of counting one more failure that never happened.
    if (!err || (err.code !== 'SKIP' && err.code !== 'CIRCUIT_OPEN')) ip.record(proxy, err && err.code ? err.code : 'ERROR');
    if (err && (err.code === 'BLOCKED' || err.code === 'CIRCUIT_OPEN')) session.drop(proxy);
    if (proxy && google) {
      if (err && err.code === 'BLOCKED') exitState.note(proxy, 'gated', 'browser');
      else if (err && err.code === 'TIMEOUT') exitState.note(proxy, 'slow', 'browser');
      else if (err && (err.code === 'EMPTY_RESULTS' || err.code === 'ERROR')) exitState.note(proxy, 'dead', 'browser');
    }
    throw err;
  } finally {
    held.release();
  }
  // The links that are still open keep being resolved in the background: the
  // destinations land in the pool and the next request for the same query
  // picks them up.
  if (out && out.openGoto && out.openGoto.length) {
    gotoPool.record(poolKey, out.results);
    gotoPool.schedule({ key: poolKey, items: out.openGoto, proxy });
  } else if (out && out.results && out.results.length) {
    gotoPool.record(poolKey, out.results);
  }
  return out;
}

module.exports = { runQuery, renderOnPage };
