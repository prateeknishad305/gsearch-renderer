'use strict';

// The environment profile: what this sandbox can do, measured once and used
// to order the chain, size the budget and explain a failure.

const test = require('node:test');
const assert = require('node:assert');

const capability = require('../api/lib/capability');
const search = require('../api/search');

function profile(overrides) {
  return Object.assign(
    {
      at: Date.now(),
      google: { mode: 'gated', ms: 200, reason: 'interstitial' },
      engines: {
        bing: { ok: true, ms: 160, count: 10 },
        duckduckgo: { ok: true, ms: 540, count: 20 },
        mojeek: { ok: false, ms: 280, count: 0, reason: 'no organic results' },
      },
      pool: { total: 10, residential: 0, datacenter: 10, unknown: 0, usable: 10 },
      chromium: { ok: true, at: Date.now() },
    },
    overrides || {},
  );
}

test.afterEach(() => capability.reset());

test('a fresh profile reports what the environment can do', () => {
  capability.setProfile(profile());
  const s = capability.summary();
  assert.equal(s.measured, true);
  assert.deepEqual(s.working, ['bing', 'duckduckgo']);
  assert.deepEqual(s.broken, ['mojeek']);
  assert.equal(s.google.mode, 'gated');
  assert.equal(s.nothing_works, false);
});

test('the engines that answer here come first, the fastest of them first', () => {
  capability.setProfile(profile());
  const ordered = capability.orderEngines(['mojeek', 'duckduckgo', 'bing']);
  assert.deepEqual(ordered, ['bing', 'duckduckgo', 'mojeek']);
});

test('an engine that was measured as broken does not hold the budget', () => {
  capability.setProfile(profile());
  // An engine that answers in 160ms does not need eight seconds.
  assert.ok(capability.engineBudgetMs('bing', 8000) <= 3000);
  // A broken engine gets the floor, not the whole budget.
  assert.ok(capability.engineBudgetMs('mojeek', 8000) <= 2500);
  // An engine nobody measured keeps the budget it was given.
  assert.equal(capability.engineBudgetMs('wiby', 8000), 8000);
});

test('a browser render keeps the time it needs to start', () => {
  capability.setProfile(profile());
  const slice = capability.engineBudgetMs('bing', 8000, 6000);
  assert.ok(slice >= 6000, `a render needs its launch time (${slice})`);
});

test('an environment where nothing answers is reported as such', () => {
  capability.setProfile(
    profile({
      engines: {
        bing: { ok: false, ms: 100, count: 0, reason: 'blocked' },
        mojeek: { ok: false, ms: 100, count: 0, reason: 'blocked' },
      },
      pool: { total: 4, residential: 0, datacenter: 4, unknown: 0, usable: 0 },
    }),
  );
  assert.equal(capability.nothingWorks(), true);
  assert.equal(capability.summary().nothing_works, true);
});

test('an environment where something answers is not reported as dead', () => {
  capability.setProfile(profile());
  assert.equal(capability.nothingWorks(), false);
});

test('a stale measurement is not trusted', () => {
  capability.setProfile(profile({ at: Date.now() - 10 * 60 * 1000 }));
  assert.equal(capability.isFresh(60000), false);
  assert.equal(capability.nothingWorks(), false);
});

test('the google mode follows what the environment offers', () => {
  capability.setProfile(profile());
  // The plain HTTP surface is gated here and there is no residential exit.
  // The browser passes the JavaScript gate, so the render is the way out:
  // a gated Google is not a dead Google.
  assert.equal(capability.googleMode(), 'browser');

  capability.setProfile(profile({ google: { mode: 'serp', ms: 100 } }));
  assert.equal(capability.googleMode(), 'direct');

  capability.setProfile(
    profile({ pool: { total: 10, residential: 4, datacenter: 6, unknown: 0, usable: 10 } }),
  );
  assert.equal(capability.googleMode(), 'exit');

  // Google does not answer at all and no exit can serve it: that is dead.
  capability.setProfile(profile({ google: { mode: 'unreachable', ms: 100, reason: 'refused' } }));
  assert.equal(capability.googleMode(), 'no');
});

test('a gated Google is not cut short, so google_lite answers instead of falling back', async () => {
  // The plain HTTP surface is gated here, but the browser render passes the
  // gate. Treating "gated" as "Google is dead here" cut the render short and
  // turned every google_lite request into a fallback answer.
  const http = require('http');
  const { handle } = require('../server');
  const googleLite = require('../api/lib/googleLite');
  const original = googleLite.fetchGoogleLite;
  const prevDead = process.env.LITE_GOOGLE_DEAD_MS;
  process.env.LITE_GOOGLE_DEAD_MS = '500';
  const srv = http.createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err && err.message));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  capability.setProfile(profile());
  googleLite.fetchGoogleLite = async () => {
    // Longer than the dead-environment cap (whose floor is 3s), so a cap
    // that still applies would kill the render before it can answer.
    await new Promise((r) => setTimeout(r, 3200));
    return {
      html:
        '<div class="g"><a href="https://www.python.org/3/"><h3>Python</h3></a>' +
        '<cite>https://www.python.org/3/</cite></div>',
      transport: 'chrome',
      proxy: null,
    };
  };
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/api/search?q=asyncio&engine=google_lite&fallback=0&nocache=1&explain=1`,
    );
    const body = await res.json();
    assert.equal(body.success, true, JSON.stringify(body));
    assert.equal(body.engine, 'google_lite');
    assert.equal(body.fallback, false);
    assert.ok(body.results.length >= 1, 'the render must deliver its results');
  } finally {
    googleLite.fetchGoogleLite = original;
    if (prevDead === undefined) delete process.env.LITE_GOOGLE_DEAD_MS;
    else process.env.LITE_GOOGLE_DEAD_MS = prevDead;
    capability.reset();
    await new Promise((r) => srv.close(r));
  }
});

test('the fallback chain follows the measured order', () => {
  capability.setProfile(profile());
  // The requested engine keeps its place, the generated fallback chain is
  // ordered by what this environment can do: bing answers here in 160ms,
  // duckduckgo in 540ms.
  const list = search.withFallbacks(['google_lite'], null);
  assert.equal(list[0], 'google_lite');
  assert.ok(list.indexOf('bing') < list.indexOf('duckduckgo'), list.join(', '));
});

test('a request fails fast when this environment can serve nothing', async () => {
  // The whole point of measuring the environment: an installation that
  // cannot reach any engine answers in milliseconds instead of burning the
  // whole request budget.
  const http = require('http');
  const { handle } = require('../server');
  const srv = http.createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err && err.message));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  capability.setProfile(
    profile({
      // Nothing answers, there is no usable exit and the browser does not
      // work either: there is no path left, so the answer is immediate.
      google: { mode: 'unreachable', ms: 50, reason: 'refused' },
      engines: {
        bing: { ok: false, ms: 50, count: 0, reason: 'blocked' },
        duckduckgo: { ok: false, ms: 50, count: 0, reason: 'blocked' },
        mojeek: { ok: false, ms: 50, count: 0, reason: 'blocked' },
      },
      pool: { total: 3, residential: 0, datacenter: 3, unknown: 0, usable: 0 },
      chromium: { ok: false, at: Date.now() },
    }),
  );
  try {
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/api/search?q=asyncio&engine=bing&explain=1`);
    const body = await res.json();
    const spent = Date.now() - started;
    assert.equal(body.success, false);
    assert.equal(body.code, 'NO_ENGINE_AVAILABLE');
    assert.ok(spent < 2000, `the answer must be immediate, took ${spent}ms`);
    assert.ok(body.diagnostics && body.diagnostics.environment, 'the environment must be reported');
  } finally {
    capability.reset();
    await new Promise((r) => srv.close(r));
  }
});
