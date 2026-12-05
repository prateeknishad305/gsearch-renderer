'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const reputation = require('../api/lib/exitReputation');

test('a clean address outranks a shared proxy and a hosting address', () => {
  assert.equal(reputation.classify({ status: 'success', mobile: false, proxy: false, hosting: false }), 'clean');
  assert.equal(reputation.classify({ status: 'success', mobile: false, proxy: true, hosting: false }), 'shared');
  assert.equal(reputation.classify({ status: 'success', mobile: false, proxy: false, hosting: true }), 'hosting');
  assert.equal(reputation.classify({ status: 'success', mobile: true, proxy: false, hosting: false }), 'mobile');
  assert.equal(reputation.classify({ status: 'fail' }), 'unknown');
  assert.equal(reputation.classify(null), 'unknown');
});

test('the reputation order keeps the order of the pool when nothing is known', () => {
  const pool = ['http://a:1', 'http://b:2', 'http://c:3'];
  assert.deepEqual(reputation.order(pool), pool);
});

test('the reputation order is a tie breaker, it never loses an exit', () => {
  const pool = ['http://a:1', 'http://b:2', 'http://c:3'];
  const ordered = reputation.order(pool);
  assert.equal(ordered.length, pool.length);
  for (const proxy of pool) assert.ok(ordered.includes(proxy));
});

test('a hosting address is only dropped while another address is left', () => {
  const prev = process.env.EXIT_REPUTATION_STRICT;
  process.env.EXIT_REPUTATION_STRICT = '1';
  assert.deepEqual(reputation.withoutHosting(['http://a:1']), ['http://a:1']);
  process.env.EXIT_REPUTATION_STRICT = '0';
  assert.deepEqual(reputation.withoutHosting(['http://a:1']), ['http://a:1']);
  if (prev === undefined) delete process.env.EXIT_REPUTATION_STRICT;
  else process.env.EXIT_REPUTATION_STRICT = prev;
});

test('the screen can be turned off', () => {
  const prev = process.env.EXIT_REPUTATION;
  process.env.EXIT_REPUTATION = '0';
  assert.equal(reputation.enabled(), false);
  process.env.EXIT_REPUTATION = '1';
  assert.equal(reputation.enabled(), true);
  if (prev === undefined) delete process.env.EXIT_REPUTATION;
  else process.env.EXIT_REPUTATION = prev;
});

test('the snapshot counts the exits it has seen', () => {
  const snap = reputation.snapshot();
  assert.equal(typeof snap.checked, 'number');
  assert.equal(typeof snap.clean, 'number');
  assert.equal(typeof snap.shared, 'number');
  assert.equal(typeof snap.hosting, 'number');
  assert.equal(typeof snap.unknown, 'number');
  assert.equal(typeof snap.entries, 'object');
});

test('the wanted classes are read from the environment', () => {
  const prev = process.env.EXIT_REPUTATION_CLASS;
  process.env.EXIT_REPUTATION_CLASS = 'clean, mobile';
  assert.deepEqual(reputation.wantedClasses(), ['clean', 'mobile']);
  process.env.EXIT_REPUTATION_CLASS = '';
  assert.deepEqual(reputation.wantedClasses(), []);
  if (prev === undefined) delete process.env.EXIT_REPUTATION_CLASS;
  else process.env.EXIT_REPUTATION_CLASS = prev;
});

test('the class filter never leaves the renderer without an exit', () => {
  const prev = process.env.EXIT_REPUTATION_CLASS;
  process.env.EXIT_REPUTATION_CLASS = 'clean,mobile';
  const pool = ['http://a:1', 'http://b:2'];
  assert.deepEqual(reputation.onlyClasses(pool), pool);
  if (prev === undefined) delete process.env.EXIT_REPUTATION_CLASS;
  else process.env.EXIT_REPUTATION_CLASS = prev;
});

test('the class filter falls back to the exits it has not looked at yet', () => {
  const prevClass = process.env.EXIT_REPUTATION_CLASS;
  const prevRep = process.env.EXIT_REPUTATION;
  process.env.EXIT_REPUTATION_CLASS = 'clean,mobile';
  process.env.EXIT_REPUTATION = '1';
  const pool = ['http://known-bad:1', 'http://not-looked-at:2'];
  const kinds = { 'http://known-bad:1': 'hosting' };
  const kept = reputation.onlyClasses(pool, (proxy) => kinds[proxy] || 'unknown');
  assert.deepEqual(kept, ['http://not-looked-at:2']);
  if (prevClass === undefined) delete process.env.EXIT_REPUTATION_CLASS;
  else process.env.EXIT_REPUTATION_CLASS = prevClass;
  if (prevRep === undefined) delete process.env.EXIT_REPUTATION;
  else process.env.EXIT_REPUTATION = prevRep;
});
