'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const gotoPool = require('../api/lib/gotoPool');
const { resolveRedirects, isGoogleRel, challengeOf } = require('../api/lib/gotoResolve');
const { tryAcquire } = require('../api/lib/googleLock');

test('isGoogleRel only accepts the google redirect links', () => {
  assert.equal(isGoogleRel('/goto?url=CAESabc'), true);
  assert.equal(isGoogleRel('/url?q=https://example.com/'), true);
  assert.equal(isGoogleRel('https://example.com/'), false);
  assert.equal(isGoogleRel(''), false);
});

test('challengeOf reads the delay and the fresh token of a challenge', () => {
  const c = challengeOf('<meta http-equiv="refresh" content="7;url=/goto?url=CAESfresh">');
  assert.equal(c.href, '/goto?url=CAESfresh');
  assert.equal(c.wait, 7000);
  assert.equal(challengeOf('<html>nothing</html>'), null);
});

test('resolveRedirects follows the redirect with the given transport', async () => {
  const calls = [];
  const out = await resolveRedirects(
    [
      { title: 'hit', url: '/goto?url=CAESabc' },
      { title: 'plain', url: 'https://other.example/x' },
    ],
    {
      limit: 10,
      budgetMs: 2000,
      fetchLink: async (href) => {
        calls.push(href);
        return { status: 302, headers: { location: 'https://example.com/deep/path' }, body: '' };
      },
    }
  );
  assert.equal(calls.length, 1);
  assert.equal(out[0].url, 'https://example.com/deep/path');
  assert.equal(out[1].url, 'https://other.example/x');
});

test('resolveRedirects keeps the redirect link of an unresolved hit', async () => {
  const out = await resolveRedirects([{ title: 'hit', url: '/goto?url=CAESabc' }], {
    limit: 10,
    budgetMs: 1200,
    fetchLink: async () => ({ status: 400, body: '<html>nope</html>' }),
  });
  assert.equal(out[0].url, '/goto?url=CAESabc');
  assert.equal(out[0].gotoHref, '/goto?url=CAESabc');
});

test('resolveRedirects retries a challenge with its fresh token', async () => {
  let calls = 0;
  const out = await resolveRedirects([{ title: 'hit', url: '/goto?url=CAESabc' }], {
    limit: 10,
    budgetMs: 3000,
    fetchLink: async () => {
      calls += 1;
      if (calls === 1) {
        return { status: 200, body: '<meta http-equiv="refresh" content="1;url=/goto?url=CAESfresh">' };
      }
      return { status: 302, headers: { location: 'https://example.com/fresh' }, body: '' };
    },
  });
  assert.equal(calls, 2);
  assert.equal(out[0].url, 'https://example.com/fresh');
});

test('gotoPool remembers the destination of a hit and fills it later', () => {
  gotoPool.reset();
  const key = gotoPool.queryKey({ query: 'pool test', hl: 'en', gl: 'us' });
  gotoPool.record(key, [
    {
      title: 'The Async Ecosystem',
      url: 'https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html',
      resolved: true,
    },
  ]);
  const filled = gotoPool.fill(key, [
    { title: 'The Async Ecosystem', url: 'https://rust-lang.github.io/08_ecosystem/00_chapter', fallbackUrl: 'https://rust-lang.github.io/08_ecosystem/00_chapter' },
  ]);
  assert.equal(filled[0].url, 'https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html');
});

test('gotoPool keeps a display url out of the pool', () => {
  gotoPool.reset();
  const key = gotoPool.queryKey({ query: 'pool lossy', hl: 'en', gl: 'us' });
  gotoPool.record(key, [
    {
      title: 'Unraveling Asynchronous Rust',
      url: 'https://leapcell.io/blog',
      fallbackUrl: 'https://leapcell.io/blog',
    },
  ]);
  const filled = gotoPool.fill(key, [
    { title: 'Unraveling Asynchronous Rust', url: 'https://leapcell.io/blog', fallbackUrl: 'https://leapcell.io/blog' },
  ]);
  assert.equal(filled[0].url, 'https://leapcell.io/blog');
  assert.equal(gotoPool.extra(key, [], 5).length, 0);
});

test('gotoPool tops the page up with the hits the page did not deliver', () => {
  gotoPool.reset();
  const key = gotoPool.queryKey({ query: 'pool topup', hl: 'en', gl: 'us' });
  gotoPool.record(key, [
    { title: 'one', url: 'https://example.com/one', resolved: true },
    { title: 'two', url: 'https://example.com/two', plainUrl: true },
  ]);
  const extra = gotoPool.extra(key, [{ title: 'one', url: 'https://example.com/one' }], 5);
  assert.equal(extra.length, 1);
  assert.equal(extra[0].url, 'https://example.com/two');
});

test('gotoPool collects the links that are still open', () => {
  gotoPool.reset();
  const items = gotoPool.pending([
    { title: 'open', url: '/goto?url=CAESabc' },
    { title: 'closed', url: 'https://example.com/done' },
    { title: 'lossy', url: 'https://example.com/visible', fallbackUrl: 'https://example.com/visible', gotoHref: '/goto?url=CAESdef' },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].href, '/goto?url=CAESabc');
  assert.equal(items[1].href, '/goto?url=CAESdef');
});

test('tryAcquire gives the lock back when it is free', async () => {
  const held = await tryAcquire('http://user:pass@127.0.0.1:9999', 100);
  assert.ok(held);
  held.release();
  const again = await tryAcquire('http://user:pass@127.0.0.1:9999', 100);
  assert.ok(again);
  again.release();
});

test('resolveRedirects marks a complete display url as exact', async () => {
  const out = await resolveRedirects(
    [
      {
        title: 'hit',
        url: '/goto?url=CAESabc',
        fallbackUrl: 'https://github.com/org/repo',
        citeTruncated: false,
      },
    ],
    {
      limit: 10,
      budgetMs: 1200,
      fetchLink: async () => ({ status: 400, body: '<html>nope</html>' }),
    }
  );
  assert.equal(out[0].url, 'https://github.com/org/repo');
  assert.equal(out[0].resolved, true);
  assert.equal(out[0].pending, undefined);
});

test('resolveRedirects keeps a cut short display url pending', async () => {
  const out = await resolveRedirects(
    [
      {
        title: 'hit',
        url: '/goto?url=CAESabc',
        fallbackUrl: 'https://github.com/org/repo',
        citeTruncated: true,
      },
    ],
    {
      limit: 10,
      budgetMs: 1200,
      fetchLink: async () => ({ status: 400, body: '<html>nope</html>' }),
    }
  );
  assert.equal(out[0].url, 'https://github.com/org/repo');
  assert.equal(out[0].resolved, undefined);
});

test('gotoPool keeps a complete display url out of the lossy list', () => {
  gotoPool.reset();
  const key = gotoPool.queryKey({ query: 'pool complete', hl: 'en', gl: 'us' });
  gotoPool.record(key, [
    { title: 'hit', url: 'https://github.com/org/repo', resolved: true },
  ]);
  const filled = gotoPool.fill(key, [
    {
      title: 'hit',
      url: 'https://github.com/org/repo',
      fallbackUrl: 'https://github.com/org/repo',
      citeTruncated: false,
    },
  ]);
  assert.equal(filled[0].url, 'https://github.com/org/repo');
  assert.equal(filled[0].pooled, undefined);
});
