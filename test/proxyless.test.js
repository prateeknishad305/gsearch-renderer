'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const chromeFetch = require('../api/lib/chromeFetch');
const googleLite = require('../api/lib/googleLite');
const lite = require('../api/lib/lite');

const SERP_HTML = `<!doctype html><html><body><div id="main">
<div class="g">
  <a href="/url?q=https://openai.com/research&amp;sa=U&amp;ved=2ahUKEwi&amp;usg=AOvVaw1"><h3 class="r">OpenAI research</h3></a>
  <div class="VwiC3b">Research from OpenAI.</div>
  <cite>openai.com/research</cite>
</div>
<div class="g">
  <a href="/url?q=https://openai.com/blog&amp;sa=U&amp;ved=2ahUKEwi&amp;usg=AOvVaw2"><h3 class="r">OpenAI blog</h3></a>
  <div class="VwiC3b">News from OpenAI.</div>
  <cite>openai.com/blog</cite>
</div>
<div class="g">
  <a href="/url?q=https://openai.com/about&amp;sa=U&amp;ved=2ahUKEwi&amp;usg=AOvVaw3"><h3 class="r">About OpenAI</h3></a>
  <div class="VwiC3b">Who we are.</div>
  <cite>openai.com/about</cite>
</div>
</div></body></html>`;

function stubChrome() {
  const calls = [];
  const origFetch = chromeFetch.fetchHtml;
  const origOn = chromeFetch.fetchOn;
  chromeFetch.fetchOn = () => true;
  chromeFetch.fetchHtml = async (url, opts) => {
    calls.push({ url, proxy: opts && opts.proxy });
    return { status: 200, finalUrl: url, html: SERP_HTML, extras: null };
  };
  return {
    calls,
    restore() {
      chromeFetch.fetchHtml = origFetch;
      chromeFetch.fetchOn = origOn;
    },
  };
}

function withEnv(key, value) {
  const prev = process.env[key];
  process.env[key] = value;
  return () => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  };
}

test('proxyless ignores supplied proxies and renders on the host IP', async () => {
  const stub = stubChrome();
  const restoreEnv = withEnv('LITE_GOOGLE_HTTP', '0');
  try {
    const out = await googleLite.fetchGoogleLite({
      url: 'https://www.google.com/search?q=openai&hl=en&gl=us&gbv=2',
      geo: { host: 'www.google.com', hl: 'en', gl: 'us' },
      proxies: ['http://127.0.0.1:9'],
      proxyless: true,
      timeoutMs: 600,
    });
    assert.equal(out.transport, 'chrome');
    assert.equal(out.proxy, null);
    assert.ok(stub.calls.length >= 1);
    assert.ok(stub.calls.every((c) => c.proxy === null));
  } finally {
    stub.restore();
    restoreEnv();
  }
});

test('proxyless google_lite dork sends as_sitesearch and never reads the proxy pool', async () => {
  const stub = stubChrome();
  const restoreEnv = withEnv('LITE_GOOGLE_HTTP', '0');
  const proxyPool = require('../api/lib/proxyPool');
  const proxyFetch = require('../api/lib/proxyFetch');
  const origUser = proxyPool.getUserProxies;
  const origLive = proxyFetch.getLivePool;
  proxyPool.getUserProxies = () => {
    throw new Error('proxy pool touched in proxyless mode');
  };
  proxyFetch.getLivePool = () => {
    throw new Error('live pool touched in proxyless mode');
  };
  try {
    const out = await lite.fastLiteSearch({
      engine: 'google_lite',
      query: 'site:openai.com',
      num: 3,
      proxyless: true,
      deadlineAt: Date.now() + 15000,
    });
    assert.ok(out.results.length >= 1);
    const url = decodeURIComponent(stub.calls[0].url);
    assert.match(url, /as_sitesearch=openai\.com/);
    assert.ok(!/site:openai\.com/.test(url));
  } finally {
    stub.restore();
    restoreEnv();
    proxyPool.getUserProxies = origUser;
    proxyFetch.getLivePool = origLive;
  }
});

test('proxyless google_lite reports a blocked host instead of pretending it timed out', async () => {
  const restoreEnv = withEnv('LITE_GOOGLE_HTTP', '0');
  const chromeFetchOrig = chromeFetch.fetchOn;
  const fetchOrig = chromeFetch.fetchHtml;
  chromeFetch.fetchOn = () => true;
  chromeFetch.fetchHtml = async () => {
    const err = new Error('chromium returned an interstitial');
    err.code = 'BLOCKED';
    throw err;
  };
  try {
    await assert.rejects(
      lite.fastLiteSearch({
        engine: 'google_lite',
        query: 'openai',
        num: 3,
        proxyless: true,
        deadlineAt: Date.now() + 15000,
      }),
      (err) => err.code === 'PROXYLESS_BLOCKED'
    );
  } finally {
    chromeFetch.fetchOn = chromeFetchOrig;
    chromeFetch.fetchHtml = fetchOrig;
    restoreEnv();
  }
});
