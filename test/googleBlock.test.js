'use strict';

// What Google answers instead of a result page, and how the renderer gets
// past it.
//
// A captcha cannot be solved from here and this module does not pretend
// otherwise. What it does is make sure a block costs one exit and a short
// cooldown instead of the whole request budget, and that the right way out
// is picked for each kind of block.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const googleBlock = require('../api/lib/googleBlock');
const exitState = require('../api/lib/exitState');
const googleLite = require('../api/lib/googleLite');

const JS_GATE_PAGE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'google_js_gate.html'),
  'utf8',
);

test('the javascript gate is recognised', () => {
  // A page Google captured from this machine.
  const block = googleBlock.classifyGoogleBlock(JS_GATE_PAGE, 'https://www.google.com/search?q=x');
  assert.ok(block, 'the gate must be recognised');
  assert.equal(block.kind, googleBlock.KIND.JS_GATE);
});

test('the javascript gate is passed by the browser, not by another exit', () => {
  const block = googleBlock.classifyGoogleBlock(JS_GATE_PAGE, 'https://www.google.com/search?q=x');
  assert.equal(googleBlock.needsBrowser(block), true);
  assert.equal(googleBlock.shouldRotate(block), false);
});

test('an abuse page is recognised and rotates the exit', () => {
  const block = googleBlock.classifyGoogleBlock(
    '<html><body>Our systems have detected unusual traffic from your computer network.</body></html>',
    'https://www.google.com/sorry/index?continue=x',
  );
  assert.equal(block.kind, googleBlock.KIND.ABUSE);
  assert.equal(googleBlock.shouldRotate(block), true);
  assert.equal(googleBlock.needsBrowser(block), false);
});

test('a challenge is recognised and rotates the exit', () => {
  const block = googleBlock.classifyGoogleBlock(
    '<html><body><script src="https://www.google.com/recaptcha/api.js"></script>' +
      '<div class="g-recaptcha" data-sitekey="k"></div></body></html>',
    'https://www.google.com/search?q=x',
  );
  assert.equal(block.kind, googleBlock.KIND.CAPTCHA);
  assert.equal(googleBlock.shouldRotate(block), true);
});

test('the old image challenge is recognised too', () => {
  const block = googleBlock.classifyGoogleBlock(
    '<html><body>To continue, please type the characters you see below</body></html>',
    'https://www.google.com/search?q=x',
  );
  assert.equal(block.kind, googleBlock.KIND.CAPTCHA);
});

test('a consent wall is recognised', () => {
  const block = googleBlock.classifyGoogleBlock(
    '<html><body>Before you continue to Google, please read the privacy policy.</body></html>',
    'https://consent.google.com/m?continue=x',
  );
  assert.equal(block.kind, googleBlock.KIND.CONSENT);
  assert.equal(googleBlock.needsBrowser(block), true);
});

test('a result page is not a block', () => {
  const serp = '<html><body><h3>Python</h3><cite>https://www.python.org/</cite></body></html>';
  assert.equal(googleBlock.classifyGoogleBlock(serp, 'https://www.google.com/search?q=x'), null);
  assert.equal(googleLite.isGoogleBlocked(serp, 'https://www.google.com/search?q=x'), false);
});

test('the block is described in words the caller can act on', () => {
  assert.match(googleBlock.describe({ kind: googleBlock.KIND.CAPTCHA }), /captcha/i);
  assert.match(googleBlock.describe({ kind: googleBlock.KIND.ABUSE }), /unusual traffic/i);
  assert.match(googleBlock.describe({ kind: googleBlock.KIND.JS_GATE }), /javascript/i);
  assert.match(googleBlock.describe({ kind: googleBlock.KIND.CONSENT }), /consent/i);
});

test('an exit that served a captcha is skipped until it cooled down', () => {
  exitState.reset();
  const proxy = 'http://user:pass@198.51.100.23:8080';
  assert.equal(exitState.canUse(proxy), true);
  exitState.note(proxy, 'captcha');
  assert.equal(exitState.canUse(proxy), false, 'a captcha exit must not be used again at once');
  const state = exitState.get(proxy);
  assert.equal(state.kind, 'captcha');
  assert.ok(exitState.TTL_BLOCKED > exitState.TTL_BAD, 'a captcha cools down longer than a dead exit');
  exitState.reset();
});

test('an exit that served an interstitial stays usable', () => {
  exitState.reset();
  const proxy = 'http://user:pass@198.51.100.24:8080';
  exitState.note(proxy, 'gated');
  assert.equal(exitState.canUse(proxy), true, 'a browser may still pass the gate');
  exitState.reset();
});

test('the plain http path carries the consent cookie', () => {
  const headers = googleLite.liteHeaders({ hl: 'en', gl: 'us', acceptLanguage: 'en-US' });
  assert.match(String(headers.cookie || ''), /CONSENT=YES/);
  assert.match(String(headers.cookie || ''), /SOCS=CAI/);
});

test('a captcha is reported as a captcha, not as an unreachable engine', async () => {
  const http = require('http');
  const { handle } = require('../server');
  const googleLite = require('../api/lib/googleLite');
  const original = googleLite.fetchGoogleLite;
  googleLite.fetchGoogleLite = async () => {
    const e = new Error('exit returned captcha');
    e.code = 'BLOCKED';
    e.blockKind = 'captcha';
    e.blockReason = 'challenge';
    throw e;
  };
  const srv = http.createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err && err.message));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/api/search?q=asyncio&engine=google_lite&fallback=0&explain=1`,
    );
    const body = await res.json();
    assert.equal(body.success, false);
    assert.ok(body.block, 'the block must be reported');
    assert.equal(body.block.kind, 'captcha');
    assert.match(String(body.error), /captcha/i);
    assert.match(String(body.error), /no results were returned/i);
  } finally {
    googleLite.fetchGoogleLite = original;
    await new Promise((r) => srv.close(r));
  }
});
