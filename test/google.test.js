'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const g = require('../api/lib/google');
const ip = require('../api/lib/googleIp');
const lock = require('../api/lib/googleLock');
const session = require('../api/lib/googleSession');
const { ENGINES } = require('../api/lib/engines');

test('google ships 100+ named fixes', () => {
  assert.ok(g.FIXES.length >= 100, `only ${g.FIXES.length} fixes`);
  assert.equal(new Set(g.FIXES).size, g.FIXES.length);
});

test('as_sitesearch is set for a single host site: target', () => {
  const u = g.buildSearchUrl({ q: 'site:example.com login', num: 10, start: 0, hl: 'en', gl: 'us' });
  assert.equal(new URL(u).searchParams.get('as_sitesearch'), 'example.com');
});

test('as_sitesearch is omitted for TLD site:.com', () => {
  const u = g.buildSearchUrl({
    q: 'site:.com USA online store "checkout"',
    num: 10,
    start: 0,
    hl: 'en',
    gl: 'us',
  });
  assert.equal(new URL(u).searchParams.get('as_sitesearch'), null);
});

test('the modern URL turns the site: operator into a host term', () => {
  const u = g.buildSearchUrl({ q: 'site:example.com login', num: 10, start: 0, hl: 'en', gl: 'us' });
  const p = new URL(u).searchParams;
  assert.equal(p.get('q'), 'example.com login');
  assert.equal(p.get('as_sitesearch'), 'example.com');
});

test('the modern URL keeps the site: operator when GOOGLE_SITE_OPERATOR is on', () => {
  process.env.GOOGLE_SITE_OPERATOR = '1';
  try {
    const u = g.buildSearchUrl({ q: 'site:example.com login', num: 10, start: 0, hl: 'en', gl: 'us' });
    const p = new URL(u).searchParams;
    assert.equal(p.get('q'), 'site:example.com login');
    assert.equal(p.get('as_sitesearch'), null);
  } finally {
    delete process.env.GOOGLE_SITE_OPERATOR;
  }
});

test('the modern URL keeps the filetype: operator in the query text', () => {
  const u = g.buildSearchUrl({ q: 'filetype:pdf report', num: 10, start: 0, hl: 'en', gl: 'us' });
  const p = new URL(u).searchParams;
  assert.equal(p.get('q'), 'filetype:pdf report');
  assert.equal(p.get('as_filetype'), 'pdf');
});

test('google URL is classic search and omits num=10', () => {
  const u = ENGINES.google.url({ q: 'hello world', num: 100, start: 10, hl: 'en', gl: 'us' });
  const p = new URL(u).searchParams;
  assert.equal(p.get('q'), 'hello world');
  assert.equal(p.get('num'), null);
  assert.equal(p.get('start'), '10');
  assert.equal(p.get('hl'), 'en');
  assert.equal(p.get('gl'), 'us');
  assert.equal(p.get('udm'), null);
  assert.equal(p.get('sourceid'), null);
  assert.match(u, /^https:\/\/www\.google\.com\/search\?/);
});

test('google geo matches proxy country=de', () => {
  const geo = g.resolveGeo({ gl: 'us', hl: 'en', proxy: 'http://user+country=de:x@host:80' });
  assert.equal(geo.gl, 'de');
  assert.equal(geo.tz, 'Europe/Berlin');
  assert.match(geo.acceptLanguage, /^de/);
});

test('uk gl normalizes to gb', () => {
  assert.equal(g.normalizeGl('uk'), 'gb');
});

test('query strips zwsp and extra spaces', () => {
  assert.equal(g.normalizeQuery('  a\u200B  b  '), 'a b');
});

test('preferHttp rewrites socks5', () => {
  assert.match(g.preferHttp('socks5://u:p@h:1082'), /^http:\/\//);
});

test('decodeHref reads /url?q= and /url?url=', () => {
  assert.equal(g.decodeHref('/url?q=https://example.com/a'), 'https://example.com/a');
  assert.equal(g.decodeHref('/url?url=https://example.com/b'), 'https://example.com/b');
  assert.equal(
    g.decodeHref('https://www.google.com/url?url=https://shop.example.com/cart/checkout&sa=t'),
    'https://shop.example.com/cart/checkout'
  );
});

test('junk urls drop imgres aclk webcache gstatic ads but keep /goto /url', () => {
  assert.equal(g.isJunkUrl('/goto?url=x'), false);
  assert.equal(g.isJunkUrl('/url?q=https://a.example/1'), false);
  assert.equal(g.isJunkUrl('/imgres?imgurl=x'), true);
  assert.equal(g.isJunkUrl('https://webcache.googleusercontent.com/search?q=cache:x'), true);
  assert.equal(g.isJunkUrl('https://www.gstatic.com/foo'), true);
  assert.equal(g.isJunkUrl('https://www.googleadservices.com/pagead'), true);
  assert.equal(g.isJunkUrl('https://example.com/ok'), false);
});

test('filterResults keeps unique http titles and google /url for followGoto', () => {
  const out = g.filterResults([
    { title: 'A', url: '/url?q=https://a.example/1' },
    { title: 'A2', url: 'https://a.example/1' },
    { title: '', url: 'https://b.example/' },
    { title: 'Ads', url: 'https://www.googleadservices.com/x' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].url, '/url?q=https://a.example/1');
  assert.equal(out[1].url, 'https://a.example/1');
});

test('asset blocker keeps document/script/stylesheet', () => {
  const prev = process.env.GOOGLE_BLOCK_ASSETS;
  process.env.GOOGLE_BLOCK_ASSETS = '1';
  assert.equal(g.shouldBlockRequest('https://www.google.com/search', 'document'), false);
  assert.equal(g.shouldBlockRequest('https://www.google.com/x.js', 'script'), false);
  assert.equal(g.shouldBlockRequest('https://www.google.com/x.css', 'stylesheet'), false);
  assert.equal(g.shouldBlockRequest('https://www.google.com/x.png', 'image'), true);
  assert.equal(g.shouldBlockRequest('https://www.googletagmanager.com/gtm.js', 'script'), true);
  if (prev === undefined) delete process.env.GOOGLE_BLOCK_ASSETS;
  else process.env.GOOGLE_BLOCK_ASSETS = prev;
});

test('Vercel defaults to blocking images without GOOGLE_BLOCK_ASSETS', () => {
  const prevV = process.env.VERCEL;
  const prevB = process.env.GOOGLE_BLOCK_ASSETS;
  process.env.VERCEL = '1';
  delete process.env.GOOGLE_BLOCK_ASSETS;
  assert.equal(g.assetBlockDefault(), true);
  assert.equal(g.shouldBlockRequest('https://www.google.com/x.png', 'image'), true);
  assert.equal(g.shouldBlockRequest('https://www.google.com/search', 'document'), false);
  if (prevV === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = prevV;
  if (prevB === undefined) delete process.env.GOOGLE_BLOCK_ASSETS;
  else process.env.GOOGLE_BLOCK_ASSETS = prevB;
});

test('sorry and soft-block detectors', () => {
  assert.equal(g.isSorryUrl('https://www.google.com/sorry/index?continue=x'), true);
  assert.equal(g.isSorryUrl('https://www.google.com/sorry/index?continue=x&q=unusual-traffic'), true);
  assert.equal(g.isSorryUrl('https://www.google.com/search?q=hello'), false);
  assert.equal(g.isSoftBlock({ navStatus: 200, h3: 8, textLen: 4000, url: 'https://www.google.com/search' }), false);
  assert.equal(g.isSoftBlock({ navStatus: 429, h3: 0, textLen: 10, url: 'https://www.google.com/search' }), true);
  assert.equal(g.isSoftBlock({ navStatus: 200, h3: 0, textLen: 40, url: 'https://www.google.com/search' }), true);
});

test('per-IP circuit opens and cools', () => {
  ip.reset();
  const p = 'http://u:p@exit.example:8080';
  assert.equal(ip.isOpen(p), false);
  for (let i = 0; i < ip.openAfter(); i++) ip.record(p, 'BLOCKED');
  assert.equal(ip.isOpen(p), true);
  ip.record(p, 'OK');
  assert.equal(ip.isOpen(p), false);
  ip.reset();
});

test('circuit does not skip the direct exit', () => {
  ip.reset();
  for (let i = 0; i < ip.openAfter(); i++) ip.record(null, 'BLOCKED');
  assert.equal(ip.isOpen(null), true);
  assert.equal(ip.shouldSkip(null), false);
  const p = 'http://u:p@skip.example:8080';
  for (let i = 0; i < ip.openAfter(); i++) ip.record(p, 'BLOCKED');
  assert.equal(ip.shouldSkip(p), true);
  ip.reset();
});

test('failing one port skips every port on that host', () => {
  ip.reset();
  const a = 'http://88.117.251.48:8080';
  const b = 'http://88.117.251.48:1080';
  const c = 'http://1.2.3.4:8080';
  for (let i = 0; i < ip.openAfter(); i++) ip.record(a, 'ERROR');
  assert.equal(ip.shouldSkip(a), true);
  assert.equal(ip.shouldSkip(b), true);
  assert.equal(ip.shouldSkip(c), false);
  assert.equal(g.proxyKey(a), g.proxyKey(b));
  assert.equal(g.proxyKey(a), '88.117.251.48');
  ip.reset();
});

test('an exit that keeps failing waits longer every time', () => {
  ip.reset();
  const p = 'http://u:p@dead.example:8080';
  for (let i = 0; i < ip.openAfter(); i++) ip.record(p, 'ERROR');
  const first = ip.remainingMs(p);
  assert.ok(first > 0);
  for (let i = 0; i < ip.openAfter(); i++) ip.record(p, 'ERROR');
  const second = ip.remainingMs(p);
  assert.ok(second > first, `expected ${second} to be longer than ${first}`);
  ip.reset();
});

test('an exit that answers again starts at the first cooldown again', () => {
  ip.reset();
  const p = 'http://u:p@back.example:8080';
  for (let i = 0; i < ip.openAfter(); i++) ip.record(p, 'ERROR');
  for (let i = 0; i < ip.openAfter(); i++) ip.record(p, 'ERROR');
  ip.record(p, 'OK');
  assert.equal(ip.remainingMs(p), 0);
  ip.reset();
});

test('an exit that answered a site dork with hits of that site is remembered', () => {
  ip.reset();
  const good = 'http://u:p@scoped.example:8080';
  const broad = 'http://u:p@broad.example:8080';
  ip.recordScoped(good, true);
  ip.recordScoped(broad, false);
  assert.equal(ip.isScoped(good), true);
  assert.equal(ip.isScoped(broad), false);
  const snap = ip.snapshot();
  assert.equal(snap['u@scoped.example'].scoped, true);
  assert.equal(snap['u@broad.example'].scoped, false);
  ip.reset();
});

test('two lines of one relay are two exits', () => {
  ip.reset();
  const home = 'http://op-43:secret@127.0.0.1:8897';
  const server = 'http://op-42:secret@127.0.0.1:8897';
  assert.notEqual(g.proxyKey(home), g.proxyKey(server));
  ip.record(home, 'ERROR');
  assert.equal(ip.shouldSkip(home), true);
  assert.equal(ip.shouldSkip(server), false);
  ip.reset();
});

test('session sticky expires after N uses', () => {
  session.reset();
  const p = 'http://u:p@exit.example:8080';
  assert.equal(session.get(p), null);
  session.put(p, [{ name: 'NID', value: '1' }], true);
  assert.equal(session.get(p).minted, true);
  const n = g.stickyLimit();
  for (let i = 0; i < n; i++) session.put(p, [], true);
  assert.equal(session.get(p), null);
  session.reset();
});

test('one-nav lock serializes per IP', async () => {
  const p = 'http://u:p@lock.example:8080';
  const a = await lock.acquire(p);
  let released = false;
  const bP = lock.acquire(p).then((h) => {
    released = true;
    h.release();
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(released, false);
  a.release();
  await bP;
  assert.equal(released, true);
});

test('cookies set CONSENT and SOCS like pre-102', () => {
  const list = ENGINES.google.cookies({ sticky: false });
  assert.equal(list.some((c) => c.name === 'CONSENT' && /YES\+cb/.test(c.value)), true);
  assert.equal(list.some((c) => c.name === 'SOCS' && c.value === 'CAI'), true);
});

test('pageParallel defaults on for google', () => {
  const prev = process.env.GOOGLE_PAGE_PARALLEL;
  delete process.env.GOOGLE_PAGE_PARALLEL;
  assert.equal(g.pageParallel(), true);
  if (prev === undefined) delete process.env.GOOGLE_PAGE_PARALLEL;
  else process.env.GOOGLE_PAGE_PARALLEL = prev;
});

test('google jitter defaults to 0', () => {
  const prev = process.env.GOOGLE_JITTER_MS;
  delete process.env.GOOGLE_JITTER_MS;
  assert.equal(g.jitterMs(), 0);
  if (prev === undefined) delete process.env.GOOGLE_JITTER_MS;
  else process.env.GOOGLE_JITTER_MS = prev;
});

test('NAVIGATION_TIMEOUT and RESULT_TIMEOUT alias google timeouts', () => {
  const prevNav = process.env.GOOGLE_NAV_MS;
  const prevReady = process.env.GOOGLE_READY_MS;
  const prevNt = process.env.NAVIGATION_TIMEOUT;
  const prevRt = process.env.RESULT_TIMEOUT;
  delete process.env.GOOGLE_NAV_MS;
  delete process.env.GOOGLE_READY_MS;
  process.env.NAVIGATION_TIMEOUT = '7000';
  process.env.RESULT_TIMEOUT = '2500';
  assert.equal(g.navTimeoutMs(), 7000);
  assert.equal(g.readyTimeoutMs(), 2500);
  process.env.GOOGLE_NAV_MS = '12000';
  assert.equal(g.navTimeoutMs(), 12000);
  for (const [k, v] of [
    ['GOOGLE_NAV_MS', prevNav],
    ['GOOGLE_READY_MS', prevReady],
    ['NAVIGATION_TIMEOUT', prevNt],
    ['RESULT_TIMEOUT', prevRt],
  ]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test('countryFromProxy reads plus and query forms', () => {
  assert.equal(g.countryFromProxy('http://user+country=de:pass@h:80'), 'de');
  assert.equal(g.countryFromProxy('http://u:p@h:80?cc=fr'), 'fr');
});

test('a slow exit is probed again with a longer budget', async () => {
  const net = require('node:net');
  const server = net.createServer((sock) => {
    setTimeout(() => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    }, 700);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const prevSlow = process.env.GOOGLE_PROBE_SLOW_MS;
  process.env.GOOGLE_PROBE_SLOW_MS = '3000';
  try {
    const ok = await g.probeProxy(`http://127.0.0.1:${port}`, 300);
    assert.equal(ok, true);
  } finally {
    if (prevSlow === undefined) delete process.env.GOOGLE_PROBE_SLOW_MS;
    else process.env.GOOGLE_PROBE_SLOW_MS = prevSlow;
    server.close();
  }
});

test('an exit that refuses the connection is not probed twice', async () => {
  const net = require('node:net');
  const server = net.createServer((sock) => sock.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const prevSlow = process.env.GOOGLE_PROBE_SLOW_MS;
  process.env.GOOGLE_PROBE_SLOW_MS = '3000';
  try {
    const ok = await g.probeProxy(`http://127.0.0.1:${port}`, 300);
    assert.equal(ok, false);
  } finally {
    if (prevSlow === undefined) delete process.env.GOOGLE_PROBE_SLOW_MS;
    else process.env.GOOGLE_PROBE_SLOW_MS = prevSlow;
    server.close();
  }
});
