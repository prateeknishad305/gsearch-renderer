'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveGoogleRedirects } = require('../api/lib/engines');
const {
  googleRedirectHref,
  citeToUrl,
  harvestPlainUrls,
  applyPlainUrls,
  harvestInlineDestinations,
  applyInlineDestinations,
  isCompleteCite,
} = require('../api/lib/googleExtract');

function fakeContext(handler) {
  return {
    request: {
      get: async (url, options) => {
        const res = handler(url, options);
        return {
          status: () => res.status || 0,
          headers: () => res.headers || {},
          text: async () => res.body || '',
        };
      },
    },
  };
}

// The resolver works in rounds with a time budget: the tests keep both small
// so they stay fast.
function withSmallBudget(fn) {
  const prevBudget = process.env.GOTO_BUDGET_MS;
  const prevWait = process.env.GOTO_CHALLENGE_MAX_WAIT;
  process.env.GOTO_BUDGET_MS = '3000';
  process.env.GOTO_CHALLENGE_MAX_WAIT = '2000';
  return Promise.resolve(fn()).finally(() => {
    if (prevBudget === undefined) delete process.env.GOTO_BUDGET_MS;
    else process.env.GOTO_BUDGET_MS = prevBudget;
    if (prevWait === undefined) delete process.env.GOTO_CHALLENGE_MAX_WAIT;
    else process.env.GOTO_CHALLENGE_MAX_WAIT = prevWait;
  });
}

test('googleRedirectHref keeps only the google redirect links', () => {
  assert.equal(googleRedirectHref('/goto?url=CAESabc&gsessionid=x'), '/goto?url=CAESabc&gsessionid=x');
  assert.equal(googleRedirectHref('/url?q=https://example.com/'), '/url?q=https://example.com/');
  assert.equal(googleRedirectHref('https://example.com/'), '');
  assert.equal(googleRedirectHref('/search?q=test'), '');
  assert.equal(googleRedirectHref(''), '');
});

test('citeToUrl keeps the visible path segments of a truncated cite', () => {
  assert.equal(citeToUrl('https://github.com › RIOT › tree › master › examples › r...'), 'https://github.com/RIOT/tree/master/examples');
  assert.equal(citeToUrl('https://github.com › smol-rs › smol'), 'https://github.com/smol-rs/smol');
  assert.equal(citeToUrl('https://leapcell.io › blog › async-programming-in-rust-fu...'), 'https://leapcell.io/blog');
});

test('citeToUrl does not build a path from an elided cite', () => {
  assert.equal(citeToUrl('https://rust-lang.github.io › … › 08_ecosystem › 00_chapter'), 'https://rust-lang.github.io/');
  assert.equal(citeToUrl('https://rust-lang.github.io › ... › 08_ecosystem'), 'https://rust-lang.github.io/');
});

test('resolveGoogleRedirects follows the redirect of a google link', async () => {
  const context = fakeContext((url) => ({
    status: 302,
    headers: { location: 'https://example.com/deep/path' },
  }));
  const out = await withSmallBudget(() => resolveGoogleRedirects(context, [
    { title: 'hit', url: '/goto?url=CAESabc' },
    { title: 'plain', url: 'https://other.example/x' },
  ]));
  assert.equal(out.length, 2);
  assert.equal(out[0].url, 'https://example.com/deep/path');
  assert.equal(out[1].url, 'https://other.example/x');
});

test('resolveGoogleRedirects never accepts a google redirect as destination', async () => {
  const context = fakeContext((url) => ({
    status: 302,
    headers: { location: 'https://www.google.com/goto?url=CAESabc' },
  }));
  const out = await withSmallBudget(() => resolveGoogleRedirects(context, [{ title: 'hit', url: '/goto?url=CAESabc' }]));
  assert.equal(out.length, 1);
  assert.ok(!/^https?:\/\//i.test(out[0].url), 'the google redirect is never the destination');
});

test('resolveGoogleRedirects falls back to the display url', async () => {
  const context = fakeContext(() => ({ status: 400, body: '<html>nope</html>' }));
  const out = await withSmallBudget(() => resolveGoogleRedirects(context, [
    { title: 'hit', url: '/goto?url=CAESabc', fallbackUrl: 'https://example.com/visible' },
  ]));
  assert.equal(out.length, 1);
  assert.equal(out[0].url, 'https://example.com/visible');
});

test('resolveGoogleRedirects retries a challenge with its fresh token', async () => {
  let calls = 0;
  const context = fakeContext((url) => {
    calls += 1;
    if (calls === 1) {
      return {
        status: 200,
        body: '<meta http-equiv="refresh" content="1;url=/goto?url=CAESfresh">',
      };
    }
    return { status: 302, headers: { location: 'https://example.com/fresh' } };
  });
  const out = await withSmallBudget(() => resolveGoogleRedirects(context, [{ title: 'hit', url: '/goto?url=CAESabc' }]));
  assert.equal(calls, 2);
  assert.equal(out[0].url, 'https://example.com/fresh');
});

test('harvestPlainUrls finds the clear text destinations of a SERP payload', () => {
  const html = [
    'x',
    '"https://corrode.dev/blog/async/","The State of Async Rust: Runtimes | corrode Rust Consulting",null',
    '"https://www.google.com/search?q=x",null',
  ].join('');
  const list = harvestPlainUrls(html);
  assert.equal(list.length, 1);
  assert.equal(list[0].url, 'https://corrode.dev/blog/async/');
  assert.equal(list[0].host, 'corrode.dev');
  assert.match(list[0].title, /The State of Async Rust/);
});

test('applyPlainUrls replaces a lossy display url with the harvested one', () => {
  const harvested = [
    { url: 'https://corrode.dev/blog/async/', host: 'corrode.dev', pathname: '/blog/async/', title: 'The State of Async Rust: Runtimes', tokens: [], slugTokens: [] },
  ];
  const out = applyPlainUrls(
    [
      { title: 'The State of Async Rust: Runtimes', url: 'https://corrode.dev/Blog', fallbackUrl: 'https://corrode.dev/Blog' },
      { title: 'Something else', url: '/goto?url=CAESabc', fallbackUrl: '' },
    ],
    harvested
  );
  assert.equal(out[0].url, 'https://corrode.dev/blog/async/');
  assert.equal(out[1].url, '/goto?url=CAESabc');
});

test('applyPlainUrls keeps a resolved url untouched', () => {
  const harvested = [
    { url: 'https://corrode.dev/other/', host: 'corrode.dev', pathname: '/other/', title: 'The State of Async Rust: Runtimes', tokens: [], slugTokens: [] },
  ];
  const out = applyPlainUrls(
    [{ title: 'The State of Async Rust: Runtimes', url: 'https://corrode.dev/blog/async/', fallbackUrl: 'https://corrode.dev/Blog' }],
    harvested
  );
  assert.equal(out[0].url, 'https://corrode.dev/blog/async/');
});

test('harvestInlineDestinations pairs a title with the exact destination', () => {
  const html = [
    '<script>window.x=[',
    '["Rust async runtime roadmap - GitHub",null,"https://www.google.com/favicon.ico","https://github.com",',
    '["GitHub"],"https://github.com/rust-lang/goals/blob/main/src/2026/roadmap.md",null,null,',
    '"https://github.com/rust-lang/goals/blob/main/src/2026/roadmap.md"]',
    ']</script>',
  ].join('');
  const list = harvestInlineDestinations(html);
  assert.equal(list.length, 1);
  assert.equal(list[0].url, 'https://github.com/rust-lang/goals/blob/main/src/2026/roadmap.md');
  assert.equal(list[0].host, 'github.com');
  assert.match(list[0].title, /Rust async runtime roadmap/);
});

test('applyInlineDestinations replaces the redirect with the exact destination', () => {
  const inline = [
    {
      url: 'https://github.com/rust-lang/goals/blob/main/src/2026/roadmap.md',
      host: 'github.com',
      pathname: '/rust-lang/goals/blob/main/src/2026/roadmap.md',
      title: 'Rust async runtime roadmap - GitHub',
      tokens: [],
      slugTokens: [],
    },
  ];
  const out = applyInlineDestinations(
    [
      {
        title: 'Rust async runtime roadmap',
        url: '/goto?url=CAESabc',
        gotoHref: '/goto?url=CAESabc',
        fallbackUrl: 'https://github.com/rust-lang/goals',
      },
    ],
    inline
  );
  assert.equal(out[0].url, 'https://github.com/rust-lang/goals/blob/main/src/2026/roadmap.md');
  assert.equal(out[0].resolved, true);
  assert.equal(out[0].plainUrl, true);
  assert.equal(out[0].gotoHref, undefined);
});

test('applyInlineDestinations does not guess a destination of another host', () => {
  const inline = [
    {
      url: 'https://example.com/other',
      host: 'example.com',
      pathname: '/other',
      title: 'Rust async runtime roadmap',
      tokens: [],
      slugTokens: [],
    },
  ];
  const out = applyInlineDestinations(
    [{ title: 'Rust async runtime roadmap', url: '/goto?url=CAESabc', fallbackUrl: 'https://github.com/rust-lang/goals' }],
    inline
  );
  assert.equal(out[0].url, '/goto?url=CAESabc');
});

test('a display url that is not cut short is the address of the hit', () => {
  assert.equal(isCompleteCite({ fallbackUrl: 'https://github.com/org/repo', citeTruncated: false }), true);
  assert.equal(isCompleteCite({ fallbackUrl: 'https://github.com/org/repo', citeTruncated: true }), false);
  assert.equal(isCompleteCite({ fallbackUrl: 'https://github.com/org/repo' }), false);
  assert.equal(isCompleteCite({ url: 'https://github.com/org/repo' }), false);
});
