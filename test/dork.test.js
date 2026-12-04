'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  parseDork,
  engineSupport,
  adaptQuery,
  canonicalUrl,
  unwrapTrackingUrl,
  dedupeResults,
  enforceDork,
  hostMatchesSite,
  isHostSiteTarget,
} = require('../api/lib/dork');

test('parseDork detects operators, phrases and exclusions', () => {
  const info = parseDork('site:example.com inurl:login intitle:"admin panel" "exact phrase" -word filetype:pdf');
  assert.equal(info.is_dork, true);
  assert.deepEqual(info.operators.site, ['example.com']);
  assert.deepEqual(info.operators.inurl, ['login']);
  assert.deepEqual(info.operators.intitle, ['admin panel']);
  assert.deepEqual(info.operators.filetype, ['pdf']);
  assert.ok(info.phrases.includes('admin panel'));
  assert.ok(info.phrases.includes('exact phrase'));
  assert.ok(info.exclusions.includes('word'));
  assert.deepEqual(info.site_targets, ['example.com']);
});

test('parseDork leaves plain queries alone', () => {
  const info = parseDork('open source database');
  assert.equal(info.is_dork, false);
  assert.equal(info.has_operators, false);
  assert.deepEqual(info.operators, {});
  assert.deepEqual(info.site_targets, []);
});

test('quoted phrases mark a dork but do not auto-enable dork mode', () => {
  const info = parseDork('"open source database"');
  assert.equal(info.is_dork, true);
  assert.equal(info.has_operators, false);
});

test('site targets are normalised to bare hosts', () => {
  const info = parseDork('site:https://www.Example.com/path inurl:x');
  assert.deepEqual(info.site_targets, ['example.com']);
});

test('negated site: is an exclusion, never a positive target', () => {
  const info = parseDork('best api -site:reddit.com -site:www.quora.com');
  assert.deepEqual(info.site_targets, []);
  assert.deepEqual(info.excluded_site_targets, ['reddit.com', 'quora.com']);
  assert.ok(info.exclusions.includes('site:reddit.com'));
});

test('stripping an operator never touches the negated one', () => {
  const { stripOperator, stripDeadGoogleOperators } = require('../api/lib/dork');
  assert.equal(
    stripOperator('site:github.com -site:reddit.com rust', 'site', 'github.com'),
    '-site:reddit.com rust',
    'the excluded host has to stay a constraint'
  );
  assert.equal(
    stripOperator('-site:reddit.com rust', 'site', 'github.com'),
    '-site:reddit.com rust',
    'a query without the target is left alone'
  );
  assert.equal(stripDeadGoogleOperators('cache:example.com rust'), 'rust');
});

test('enforceDork removes explicitly excluded sites', () => {
  const info = parseDork('best api -site:reddit.com');
  const rows = [
    { url: 'https://www.reddit.com/r/api', title: 'reddit' },
    { url: 'https://openai.com/api', title: 'openai' },
  ];
  assert.deepEqual(enforceDork(rows, info).map((r) => r.title), ['openai']);
});

test('engineSupport reports unsupported operators', () => {
  const info = parseDork('site:x.com inurl:login');
  // Bing honours both site: and inurl:, so nothing has to be taken away.
  assert.deepEqual(engineSupport('bing', info).unsupported, []);
  assert.deepEqual(engineSupport('google', info).unsupported, []);
  assert.deepEqual(engineSupport('wiby', info).unsupported, ['site', 'inurl']);
  assert.equal(engineSupport('bing', info).site_native, true);
  assert.equal(engineSupport('wiby', info).site_native, false);
});

test('adaptQuery maps operators for yandex only', () => {
  assert.equal(
    adaptQuery('inurl:login intitle:"admin" filetype:pdf', 'yandex'),
    'url:login title:"admin" mime:pdf'
  );
  assert.equal(adaptQuery('inurl:login', 'google'), 'inurl:login');
});

test('canonicalUrl strips fragments, tracking params and trailing slashes', () => {
  assert.equal(
    canonicalUrl('https://Example.com/a/?utm_source=x&gclid=1&id=2#frag'),
    'https://example.com/a?id=2'
  );
  assert.equal(canonicalUrl('not a url'), 'not a url');
});

test('unwrapTrackingUrl decodes Google, Bing, DuckDuckGo and Yahoo wrappers', () => {
  assert.equal(
    unwrapTrackingUrl('https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fa&sa=U'),
    'https://example.com/a'
  );
  assert.equal(
    unwrapTrackingUrl('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fb'),
    'https://example.com/b'
  );
  const bing = `https://www.bing.com/ck/a?!&&p=abc&u=a1${Buffer.from('https://example.com/c').toString('base64url')}`;
  assert.equal(unwrapTrackingUrl(bing), 'https://example.com/c');
  assert.equal(
    unwrapTrackingUrl(
      'https://r.search.yahoo.com/_ylt=x/RV=2/RE=1/RO=10/RU=https%3a%2f%2fexample.com%2fd/RK=2/RS=x-'
    ),
    'https://example.com/d'
  );
});

test('enforceDork sees through click trackers for site: and filetype:', () => {
  const info = parseDork('site:reddit.com filetype:pdf');
  const g = (u) => `https://www.google.com/url?q=${encodeURIComponent(u)}&sa=U`;
  const rows = [
    { url: g('https://www.reddit.com/r/x/document.pdf'), title: 'ok' },
    { url: g('https://www.reddit.com/r/x/page.html'), title: 'wrongext' },
    { url: g('https://openai.com/a.pdf'), title: 'offsite' },
  ];
  assert.deepEqual(enforceDork(rows, info).map((r) => r.title), ['ok']);
});

test('hostMatchesSite accepts subdomains of the target', () => {
  assert.equal(hostMatchesSite('pages.github.com', 'github.com'), true);
  assert.equal(hostMatchesSite('github.com', 'github.com'), true);
  assert.equal(hostMatchesSite('openai.com', 'github.com'), false);
  assert.equal(hostMatchesSite('notgithub.com', 'github.com'), false);
});

test('site:.com is a TLD suffix, not a host', () => {
  const info = parseDork('site:.com USA online store "checkout"');
  assert.deepEqual(info.site_targets, ['.com']);
  assert.deepEqual(parseDork('site:*.com checkout').site_targets, ['.com']);
  assert.equal(isHostSiteTarget('.com'), false);
  assert.equal(isHostSiteTarget('example.com'), true);
  assert.equal(isHostSiteTarget('com'), false);
  assert.equal(hostMatchesSite('shop.example.com', '.com'), true);
  assert.equal(hostMatchesSite('example.com', '.com'), true);
  assert.equal(hostMatchesSite('example.co.uk', '.com'), false);
  assert.equal(hostMatchesSite('notcom.example.net', '.com'), false);
});

test('enforceDork keeps .com hosts for site:.com', () => {
  const info = parseDork('site:.com "checkout"');
  const rows = [
    { url: 'https://shop.example.com/cart', title: 'ok' },
    { url: 'https://example.com/checkout', title: 'root' },
    { url: 'https://example.co.uk/checkout', title: 'uk' },
    { url: 'https://example.net/checkout', title: 'net' },
  ];
  assert.deepEqual(enforceDork(rows, info).map((r) => r.title), ['ok', 'root']);
});

test('enforceDork keeps in-site results but drops a wrong extension', () => {
  const info = parseDork('site:github.com filetype:md "readme"');
  const rows = [
    { url: 'https://github.com/org/repo/blob/main/README.md', title: 'ok' },
    { url: 'https://pages.github.com/x/README.md', title: 'sub' },
    { url: 'https://openai.com/index', title: 'offsite' },
    { url: 'https://github.com/org/repo', title: 'noext' },
    { url: 'https://github.com/org/repo/blob/main/index.html', title: 'wrongext' },
    { url: 'https://wikipedia.org/wiki/GitHub', title: 'wiki' },

    { url: 'https://github.com/org/repo/blob/main/page.html', title: 'otherext' },
  ];
  const out = enforceDork(rows, info);
  assert.deepEqual(out.map((r) => r.title), ['ok', 'sub', 'noext']);
});

test('filetype:pdf keeps extensionless document URLs', () => {
  const info = parseDork('filetype:pdf rust language');
  const rows = [
    { url: 'https://arxiv.org/pdf/2301.00001', title: 'arxiv' },
    { url: 'https://example.com/download?id=42', title: 'download' },
    { url: 'https://example.com/view?format=pdf', title: 'query' },
    { url: 'https://example.com/paper.pdf', title: 'ext' },
    { url: 'https://example.com/page.html', title: 'html' },
  ];
  assert.deepEqual(enforceDork(rows, info).map((r) => r.title), [
    'arxiv',
    'download',
    'query',
    'ext',
  ]);
});

test('a negated site operator excludes instead of requiring', () => {
  const info = parseDork('site:python.org -site:evil.com');
  assert.deepEqual(info.site_targets, ['python.org']);
  assert.deepEqual(info.excluded_site_targets, ['evil.com']);
  const out = enforceDork(
    [
      { url: 'https://www.python.org/x', title: 'keep' },
      { url: 'https://evil.com/y', title: 'drop' },
      { url: 'https://docs.python.org/z', title: 'keep' },
    ],
    info,
  );
  assert.deepEqual(out.map((r) => r.title), ['keep', 'keep']);
});

test('a click tracker does not hide the destination from the site filter', () => {
  const info = parseDork('site:python.org');
  const tracked =
    'https://www.bing.com/ck/a?!&&p=7c8e1d697bb78e2b2df6ddce019599435d81d122e15d344f53e023c93447086a' +
    'JmltdHM9MTc5NTIxOTIwMA&ptn=3&ver=2&u=a1aHR0cHM6Ly93d3cucHl0aG9uLm9yZy8&ntb=1';
  const out = enforceDork([{ url: tracked }, { url: 'https://mybank.com/' }], info);
  assert.equal(out.length, 1);
  assert.equal(unwrapTrackingUrl(tracked), 'https://www.python.org/');
});

test('enforceDork keeps results when there is no site constraint', () => {
  const info = parseDork('intitle:admin');
  const rows = [{ url: 'https://example.com/login', title: 'x' }];
  assert.equal(enforceDork(rows, info).length, 1);
});

test('dedupeResults removes canonical duplicates and respects cap', () => {
  const list = [
    { url: 'https://a.com/x/' },
    { url: 'https://a.com/x?utm_source=t' },
    { url: 'https://b.com/y' },
  ];
  assert.deepEqual(dedupeResults(list).map((r) => r.url), ['https://a.com/x/', 'https://b.com/y']);
  assert.equal(dedupeResults(list, 1).length, 1);
});

test('hostOfResult falls back to the display URL of an open redirect', () => {
  const { hostOfResult, filterUrl } = require('../api/lib/dork');
  const row = {
    title: 'hit',
    url: '/goto?url=CAESabc',
    gotoHref: '/goto?url=CAESabc',
    displayedLink: 'https://github.com › org › repo',
  };
  assert.equal(hostOfResult(row), 'github.com');
  assert.equal(filterUrl(row), 'https://github.com');
});

test('hostOfResult prefers the display URL when the redirect is open', () => {
  const { hostOfResult } = require('../api/lib/dork');
  const row = {
    title: 'hit',
    url: '/goto?url=CAESabc',
    fallbackUrl: 'https://github.com/org/repo',
    displayedLink: 'https://github.com › org › repo',
  };
  assert.equal(hostOfResult(row), 'github.com');
});

test('siteAsTerms turns a site target into a plain host term', () => {
  const { siteAsTerms } = require('../api/lib/dork');
  assert.equal(siteAsTerms('site:github.com rust async', ['github.com']), 'github.com rust async');
  assert.equal(siteAsTerms('rust async', []), 'rust async');
  assert.equal(siteAsTerms('site:github.com rust', ['github.com']), 'github.com rust');
});
