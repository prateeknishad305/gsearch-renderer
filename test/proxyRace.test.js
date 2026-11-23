'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { batches, firstOk, raceWidth } = require('../api/lib/proxyRace');

test('batches splits proxies into race groups', () => {
  assert.deepEqual(batches(['a', 'b', 'c', 'd', 'e'], 2), [['a', 'b'], ['c', 'd'], ['e']]);
  assert.deepEqual(batches(['a'], 4), [['a']]);
  assert.deepEqual(batches([], 4), []);
});

test('firstOk returns the first successful attempt', async () => {
  const t0 = Date.now();
  const val = await firstOk([
    () => new Promise((_, rej) => setTimeout(() => rej(new Error('slow-fail')), 80)),
    () => new Promise((res) => setTimeout(() => res('win'), 20)),
    () => new Promise((res) => setTimeout(() => res('late'), 60)),
  ]);
  assert.equal(val, 'win');
  assert.ok(Date.now() - t0 < 70);
});

test('firstOk rejects when every attempt fails then rotates', async () => {
  await assert.rejects(
    () =>
      firstOk([
        () => Promise.reject(new Error('dead-a')),
        () => Promise.reject(new Error('dead-b')),
      ]),
    /dead-/
  );
});

test('raceWidth follows the core count and stays in 1..16', () => {
  const os = require('os');
  const prev = process.env.PROXY_RACE;
  delete process.env.PROXY_RACE;
  const cores = Math.max(1, os.cpus().length);
  assert.equal(raceWidth(), Math.max(1, Math.min(4, cores + 1)));
  assert.ok(raceWidth() >= 1 && raceWidth() <= 16);
  process.env.PROXY_RACE = '12';
  assert.equal(raceWidth(), 12);
  process.env.PROXY_RACE = '99';
  assert.equal(raceWidth(), 16);
  if (prev === undefined) delete process.env.PROXY_RACE;
  else process.env.PROXY_RACE = prev;
});
